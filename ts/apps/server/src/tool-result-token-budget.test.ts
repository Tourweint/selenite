import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { contentText } from "@earendil-works/pi-ai";
import { estimateTokens } from "@lifediary/core/token-estimate";
import { spillToolResult } from "@lifediary/agent/tool-result-spill.ts";
import {
	TOOL_RESULT_TOKEN_BUDGET_DEFAULT_TOKENS,
	applyToolResultTokenBudget,
	toolResultTokenBudgetEnabled,
	toolResultTokenBudgetLimit,
	truncateToTokenBudget,
} from "@lifediary/agent/tool-result-token-budget.ts";

/**
 * 工具结果大小预算（按 token 计，2026-12-20 阶段 1.1 第三项）：
 * 预算内同引用、超预算落盘 + 指针、开关关逐字节透传、估算器口径与现有 spill 协同。
 * 每个用例一份临时目录，不碰真实 `.data/`。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-tool-budget-"));

test.after(() => {
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function textResult(text: string, extra: Partial<ToolExecutionResult> = {}): ToolExecutionResult {
	return { output: [{ type: "text", text }], ...extra };
}

function rendered(result: ToolExecutionResult): string {
	return contentText(result.output as Parameters<typeof contentText>[0]);
}

test("预算内不变：同引用透传，不建落盘目录", async () => {
	const dir = join(root, "within");
	const text = `开头-${"汉".repeat(96)}`;
	const result = textResult(text, { structuredOutput: { ok: true }, details: { id: 1 } });
	const outcome = await applyToolResultTokenBudget(result, {
		env: { TOOL_RESULT_TOKEN_BUDGET_TOKENS: "100" },
		dir,
	});
	assert.equal(estimateTokens(text), 99);
	assert.equal(outcome.truncated, false);
	assert.equal(outcome.result, result, "预算内必须原引用返回");
	assert.equal(outcome.tokens, 99);
	assert.equal(existsSync(dir), false);
});

test("估算器口径：CJK 1 token/字，其它 1 token/4 字符（与上下文页同一份）", () => {
	assert.equal(estimateTokens("汉".repeat(100)), 100);
	assert.equal(estimateTokens("a".repeat(400)), 100);
	assert.equal(estimateTokens("汉字abc"), 3);
});

test("超预算（CJK 密度）：完整内容落盘，短桩不超预算且带路径指针，结构化字段不动", async () => {
	const dir = join(root, "budget-cjk");
	const text = `开头-${"汉".repeat(300)}-结尾`;
	const result = textResult(text, { structuredOutput: { n: 2 }, details: { d: true } });
	const outcome = await applyToolResultTokenBudget(result, {
		env: { TOOL_RESULT_TOKEN_BUDGET_TOKENS: "150" },
		dir,
		now: new Date("2026-12-20T10:00:00.000Z"),
	});

	assert.equal(outcome.truncated, true);
	assert.ok(outcome.file && existsSync(outcome.file), "落盘文件必须存在");
	assert.equal(readFileSync(outcome.file as string, "utf8"), text, "落盘必须是完整内容");
	assert.match(outcome.file as string, /budget-cjk[\\/]2026-12-20[\\/][\w-]+\.txt$/);
	assert.equal((outcome.result.structuredOutput as { n: number }).n, 2);
	assert.deepEqual(outcome.result.details, { d: true });
	assert.equal(outcome.result.isError, undefined);

	const stub = rendered(outcome.result);
	assert.ok(stub.startsWith("开头-"), "短桩保留预算内的前缀");
	assert.match(stub, /【超出 token 预算】完整内容 306 字符（约 305 token）/);
	assert.ok(stub.includes(outcome.file as string), "短桩必须包含绝对路径");
	assert.match(stub, /read 工具带 offset\/limit/);
	assert.ok(
		estimateTokens(stub) <= 150,
		`短桩自身也必须落在预算内（实际 ${estimateTokens(stub)}）`,
	);
});

test("超预算（ASCII 口径）：按 4 字符/token 判定并截断，完整内容可读", async () => {
	const dir = join(root, "budget-ascii");
	const text = "A".repeat(1_000);
	const outcome = await applyToolResultTokenBudget(textResult(text), {
		env: { TOOL_RESULT_TOKEN_BUDGET_TOKENS: "120" },
		dir,
		now: new Date(2026, 11, 20, 12, 0, 0),
	});
	assert.equal(outcome.truncated, true);
	assert.equal(outcome.tokens, 250);
	assert.ok(outcome.file && existsSync(outcome.file));
	assert.equal(readFileSync(outcome.file, "utf8"), text);
	assert.ok(estimateTokens(rendered(outcome.result)) <= 120);
	assert.match(rendered(outcome.result), /完整内容 1,000 字符（约 250 token）/);
});

test("开关关闭（大小写不敏感）：原引用逐字节透传，不落盘", async () => {
	const dir = join(root, "off");
	const text = "汉".repeat(10_000);
	const result = textResult(text);
	for (const value of ["off", "OFF", "0", "false"]) {
		const outcome = await applyToolResultTokenBudget(result, {
			env: { TOOL_RESULT_TOKEN_BUDGET: value, TOOL_RESULT_TOKEN_BUDGET_TOKENS: "10" },
			dir,
		});
		assert.equal(outcome.truncated, false, `${value} 必须关闭`);
		assert.equal(outcome.result, result, `${value} 必须原引用透传`);
	}
	assert.equal(existsSync(dir), false);
});

test("失败结果（isError）不处理，原样返回", async () => {
	const dir = join(root, "error");
	const result = textResult("错".repeat(500), { isError: true });
	const outcome = await applyToolResultTokenBudget(result, {
		env: { TOOL_RESULT_TOKEN_BUDGET_TOKENS: "10" },
		dir,
	});
	assert.equal(outcome.truncated, false);
	assert.equal(outcome.result, result);
	assert.equal(existsSync(dir), false);
});

test("read 工具超预算不处理（防止读落盘文件再落盘）", async () => {
	const dir = join(root, "read");
	const result = textResult("甲".repeat(500));
	const outcome = await applyToolResultTokenBudget(result, {
		env: { TOOL_RESULT_TOKEN_BUDGET_TOKENS: "10" },
		dir,
		toolName: "read",
	});
	assert.equal(outcome.truncated, false);
	assert.equal(outcome.result, result);
	assert.equal(existsSync(dir), false);
});

test("带图片的结果不处理（不把附件换成文本）", async () => {
	const dir = join(root, "image");
	const result: ToolExecutionResult = {
		output: [
			{ type: "text", text: "图".repeat(500) },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		],
	};
	const outcome = await applyToolResultTokenBudget(result, {
		env: { TOOL_RESULT_TOKEN_BUDGET_TOKENS: "10" },
		dir,
	});
	assert.equal(outcome.truncated, false);
	assert.equal(outcome.result, result);
	assert.equal(existsSync(dir), false);
});

test("结果文本已含落盘目录路径时不处理（防再套一层）", async () => {
	const dir = join(root, "nested");
	const result = textResult(`${"长".repeat(500)}\n旧文件：${join(dir, "2026-12-20", "old.txt")}`);
	const outcome = await applyToolResultTokenBudget(result, {
		env: { TOOL_RESULT_TOKEN_BUDGET_TOKENS: "10" },
		dir,
		toolName: "bash",
	});
	assert.equal(outcome.truncated, false);
	assert.equal(outcome.result, result);
	assert.equal(existsSync(dir), false);
});

test("写文件失败：保留原结果 + warn，不抛错", async () => {
	const blocker = join(root, "blocker-file-budget");
	writeFileSync(blocker, "not a dir", "utf8");
	const dir = join(blocker, "sub");
	const result = textResult("乙".repeat(500));
	const warnings: string[] = [];
	const outcome = await applyToolResultTokenBudget(result, {
		env: { TOOL_RESULT_TOKEN_BUDGET_TOKENS: "10" },
		dir,
		warn: (line) => warnings.push(line),
	});
	assert.equal(outcome.truncated, false);
	assert.equal(outcome.result, result, "落盘失败必须保留原结果");
	assert.equal(outcome.error !== undefined, true);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0] ?? "", /\[tool-budget\] 落盘失败/);
});

test("与现有 spill 协同：先 spill 的短桩不再被 token 预算二次落盘", async () => {
	const dir = join(root, "synergy");
	const env = {
		TOOL_RESULT_SPILL_DIR: dir,
		TOOL_RESULT_SPILL_CHARS: "100",
		TOOL_RESULT_TOKEN_BUDGET_TOKENS: "10",
	};
	const result = textResult("x".repeat(500));
	const spilled = await spillToolResult(result, {
		env,
		toolName: "bash",
		now: new Date(2026, 11, 20, 12, 0, 0),
	});
	assert.equal(spilled.spilled, true);
	const budgeted = await applyToolResultTokenBudget(spilled.result, {
		env,
		toolName: "bash",
		now: new Date(2026, 11, 20, 12, 0, 0),
	});
	assert.equal(budgeted.truncated, false, "已含落盘目录的结果不能再落盘");
	assert.equal(budgeted.result, spilled.result);
	const dayDir = join(dir, "2026-12-20");
	assert.equal(readdirSync(dayDir).length, 1, "只应有一份 spills 落盘文件");
});

test("极小预算：只留指针（仍给路径，不无限切）", async () => {
	const dir = join(root, "tiny");
	const outcome = await applyToolResultTokenBudget(textResult("汉".repeat(500)), {
		env: { TOOL_RESULT_TOKEN_BUDGET_TOKENS: "1" },
		dir,
	});
	assert.equal(outcome.truncated, true);
	const stub = rendered(outcome.result);
	assert.match(stub, /^【超出 token 预算】/);
	assert.ok(stub.includes(outcome.file as string));
});

test("截断工具不劈开代理对", () => {
	const text = "😀".repeat(10);
	const cut = truncateToTokenBudget(text, 1);
	assert.equal(cut, "😀".repeat(4));
	assert.equal(cut.length % 2, 0, "UTF-16 长度应为偶数，没有半个代理对");
	assert.equal(truncateToTokenBudget(text, 0), "");
});

test("预算 / 开关解析", () => {
	assert.equal(TOOL_RESULT_TOKEN_BUDGET_DEFAULT_TOKENS, 4_000);
	assert.equal(toolResultTokenBudgetLimit({}), TOOL_RESULT_TOKEN_BUDGET_DEFAULT_TOKENS);
	assert.equal(toolResultTokenBudgetLimit({ TOOL_RESULT_TOKEN_BUDGET_TOKENS: "1234" }), 1234);
	assert.equal(toolResultTokenBudgetLimit({ TOOL_RESULT_TOKEN_BUDGET_TOKENS: "abc" }), 4_000);
	assert.equal(toolResultTokenBudgetLimit({ TOOL_RESULT_TOKEN_BUDGET_TOKENS: "-1" }), 4_000);
	assert.equal(toolResultTokenBudgetEnabled({}), true);
	assert.equal(toolResultTokenBudgetEnabled({ TOOL_RESULT_TOKEN_BUDGET: "Off" }), false);
	assert.equal(toolResultTokenBudgetEnabled({ TOOL_RESULT_TOKEN_BUDGET: "1" }), true);
});

test("接线：lifecycle-harness afterTool 顺序 read-state → spill → token budget", () => {
	const source = readFileSync(
		fileURLToPath(new URL("../../../packages/agent/src/agent/lifecycle-harness.ts", import.meta.url)),
		"utf8",
	);
	const statePos = source.indexOf("await applyReadFileState(");
	const spillPos = source.indexOf("await spillToolResult(");
	const budgetPos = source.indexOf("await applyToolResultTokenBudget(");
	assert.ok(statePos > 0 && spillPos > 0 && budgetPos > 0, "三个结果后处理都必须接线");
	assert.ok(statePos < spillPos && spillPos < budgetPos, "顺序必须是 read-state → spill → token budget");
});
