import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { contentText } from "@earendil-works/pi-ai";
import {
	TOOL_RESULT_SPILL_DEFAULT_CHARS,
	spillToolResult,
	toolResultSpillCharLimit,
	toolResultSpillEnabled,
	toolResultsBaseDir,
} from "@lifediary/agent/tool-result-spill.ts";

/**
 * 大结果落盘（阶段 1.1 A）：超限落盘 + 短桩、失败不落盘、写失败保留原结果、
 * 开关关闭时零动作。每个用例一份临时目录，不碰真实 `.data/`。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-tool-spill-"));

test.after(() => {
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function textResult(text: string, extra: Partial<ToolExecutionResult> = {}): ToolExecutionResult {
	return { output: [{ type: "text", text }], ...extra };
}

function rendered(result: ToolExecutionResult): string {
	return contentText(result.output as Parameters<typeof contentText>[0]);
}

test("超限：完整内容落盘，返回「前 2000 + 路径」短桩，结构化字段不动", async () => {
	const text = `HEAD-${"a".repeat(300)}-TAIL`;
	const dir = join(root, "spill-ok");
	const result = textResult(text, { structuredOutput: { n: 1 }, details: { d: true } });
	const outcome = await spillToolResult(result, {
		env: { TOOL_RESULT_SPILL_CHARS: "100" },
		dir,
		now: new Date("2026-12-06T10:00:00.000Z"),
	});

	assert.equal(outcome.spilled, true);
	assert.ok(outcome.file && existsSync(outcome.file), "落盘文件必须存在");
	assert.equal(readFileSync(outcome.file as string, "utf8"), text, "落盘必须是完整内容");
	assert.match(outcome.file as string, /spill-ok[\\/]2026-12-06[\\/][\w-]+\.txt$/);
	assert.equal((outcome.result.structuredOutput as { n: number }).n, 1);
	assert.deepEqual(outcome.result.details, { d: true });
	assert.equal(outcome.result.isError, undefined);

	const stub = rendered(outcome.result);
	assert.ok(stub.startsWith(text.slice(0, 2_000)), "短桩必须保留前 2000 字符");
	assert.match(stub, /【结果过大】完整内容 310 字符/);
	assert.ok(stub.includes(outcome.file as string), "短桩必须包含绝对路径");
	assert.match(stub, /read 工具带 offset\/limit/);
});

test("失败结果（isError）不落盘，原样返回", async () => {
	const dir = join(root, "spill-error");
	const result = textResult("x".repeat(500), { isError: true });
	const outcome = await spillToolResult(result, {
		env: { TOOL_RESULT_SPILL_CHARS: "10" },
		dir,
	});
	assert.equal(outcome.spilled, false);
	assert.equal(outcome.result, result);
	assert.equal(existsSync(dir), false, "失败结果不该创建落盘目录");
});

test("写文件失败：保留原结果 + warn，不抛错", async () => {
	const blocker = join(root, "blocker-file");
	writeFileSync(blocker, "not a dir", "utf8");
	const dir = join(blocker, "sub");
	const result = textResult("y".repeat(500));
	const warnings: string[] = [];
	const outcome = await spillToolResult(result, {
		env: { TOOL_RESULT_SPILL_CHARS: "10" },
		dir,
		warn: (line) => warnings.push(line),
	});
	assert.equal(outcome.spilled, false);
	assert.equal(outcome.result, result, "落盘失败必须保留原结果");
	assert.equal(outcome.error !== undefined, true);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0] ?? "", /\[tool-spill\] 落盘失败/);
});

test("开关关闭（大小写不敏感）时行为不变", async () => {
	const dir = join(root, "spill-off");
	const result = textResult("z".repeat(500));
	for (const value of ["off", "OFF", "0", "false"]) {
		const outcome = await spillToolResult(result, {
			env: { TOOL_RESULT_SPILL: value, TOOL_RESULT_SPILL_CHARS: "1" },
			dir,
		});
		assert.equal(outcome.spilled, false, `${value} 必须关闭落盘`);
		assert.equal(outcome.result, result);
	}
	assert.equal(existsSync(dir), false);
});

test("未超阈值不落盘", async () => {
	const dir = join(root, "spill-small");
	const result = textResult("small");
	const outcome = await spillToolResult(result, { env: { TOOL_RESULT_SPILL_CHARS: "1000" }, dir });
	assert.equal(outcome.spilled, false);
	assert.equal(existsSync(dir), false);
});

test("带图片的结果不落盘（不把附件换成文本）", async () => {
	const dir = join(root, "spill-image");
	const result: ToolExecutionResult = {
		output: [
			{ type: "text", text: "w".repeat(500) },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		],
	};
	const outcome = await spillToolResult(result, { env: { TOOL_RESULT_SPILL_CHARS: "10" }, dir });
	assert.equal(outcome.spilled, false);
	assert.equal(outcome.result, result);
});

test("read 工具超限不落盘（防止读落盘文件再落盘）", async () => {
	const dir = join(root, "spill-read");
	const result = textResult("r".repeat(500));
	const outcome = await spillToolResult(result, {
		env: { TOOL_RESULT_SPILL_CHARS: "10" },
		dir,
		toolName: "read",
	});
	assert.equal(outcome.spilled, false);
	assert.equal(outcome.result, result);
	assert.equal(existsSync(dir), false);
});

test("结果文本已含落盘目录路径时不落盘（防再套一层）", async () => {
	const dir = join(root, "spill-nested");
	const result = textResult(`${"b".repeat(50)}\ncat: ${join(dir, "2026-12-06", "old.txt")}`);
	const outcome = await spillToolResult(result, {
		env: { TOOL_RESULT_SPILL_CHARS: "10" },
		dir,
		toolName: "bash",
	});
	assert.equal(outcome.spilled, false);
	assert.equal(outcome.result, result);
	assert.equal(existsSync(dir), false);
});

test("阈值 / 目录 / 开关解析", () => {
	assert.equal(toolResultSpillCharLimit({}), TOOL_RESULT_SPILL_DEFAULT_CHARS);
	assert.equal(toolResultSpillCharLimit({ TOOL_RESULT_SPILL_CHARS: "1234" }), 1234);
	assert.equal(toolResultSpillCharLimit({ TOOL_RESULT_SPILL_CHARS: "abc" }), TOOL_RESULT_SPILL_DEFAULT_CHARS);
	assert.equal(toolResultSpillCharLimit({ TOOL_RESULT_SPILL_CHARS: "-1" }), TOOL_RESULT_SPILL_DEFAULT_CHARS);
	assert.equal(toolResultSpillEnabled({}), true);
	assert.equal(toolResultSpillEnabled({ TOOL_RESULT_SPILL: "Off" }), false);
	assert.equal(toolResultSpillEnabled({ TOOL_RESULT_SPILL: "1" }), true);
	assert.equal(toolResultsBaseDir({}), join(process.cwd(), ".data", "tool-results"));
	assert.equal(toolResultsBaseDir({ TOOL_RESULT_SPILL_DIR: join(root, "custom") }), join(root, "custom"));
});

test("落盘目录按日期建子目录", async () => {
	const dir = join(root, "spill-days");
	const outcome = await spillToolResult(textResult("d".repeat(50)), {
		env: { TOOL_RESULT_SPILL_CHARS: "10" },
		dir,
		now: new Date(2026, 11, 6, 23, 59, 59),
	});
	assert.equal(outcome.spilled, true);
	const days = readdirSync(dir);
	assert.deepEqual(days, ["2026-12-06"]);
});
