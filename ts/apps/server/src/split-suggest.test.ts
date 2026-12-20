import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import {
	buildSplitSuggestUserPrompt,
	fauxSplitSuggestionRaw,
	generateSplitSuggestion,
	normalizeSplitSuggestion,
	parseSplitSuggestionJson,
	SPLIT_SUGGEST_SYSTEM_PROMPT,
} from "./split-suggest.ts";
import { validateSplitCommitItems } from "./split-suggest-commit.ts";
import type { ExecutionCheck } from "@lifediary/shared";
import {
	beginSplitCancel,
	beginSplitCommit,
	failSplitCommit,
	finishSplitCommit,
	insertSplitSuggestion,
	readSplitSuggestion,
	SPLIT_SUGGEST_TTL_MS,
} from "./split-suggest-store.ts";
import { getStorageDb, resetStorageDbForTest } from "./storage-tables.ts";

/**
 * 阶段 2.7 自动拆解单测（2026-12-20）：
 * 纯解析 / 机械校验 / 提示词结构 / faux 确定性两步建议 / 存储迁移 + CAS + TTL + token 校验。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-split-suggest-"));
let seq = 0;

function freshDb(): void {
	resetStorageDbForTest();
	process.env.LIFEDIARY_DB_PATH = join(root, `db-${++seq}.sqlite`);
}

after(() => {
	resetStorageDbForTest();
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		/* Windows 偶尔占用：留给系统清 */
	}
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validRaw(): Record<string, any> {
	return {
		items: [
			{
				ref: "a",
				title: "调研与方案",
				instruction: "先梳理需求范围与约束，产出方案要点",
				doneWhen: "列出要改的位置与验证方式",
				writes: [],
				dependsOn: [],
			},
			{
				ref: "b",
				title: "实现与验证",
				instruction: "按方案完成修改并运行验证",
				doneWhen: "改动完成且验证命令通过",
				writes: ["ts/a.ts"],
				dependsOn: ["a"],
			},
		],
		risks: ["假设项目已在本地"],
		estimatedConcurrency: 1,
	};
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

test("解析：容忍 ```json 围栏与前后废话；解析失败返回 null", () => {
	const raw = `好的，结果如下：\n\`\`\`json\n${JSON.stringify(validRaw())}\n\`\`\`\n结束`;
	const parsed = parseSplitSuggestionJson(raw);
	assert.ok(parsed && typeof parsed === "object");
	assert.equal(parseSplitSuggestionJson("不是 JSON"), null);
	assert.equal(parseSplitSuggestionJson(""), null);
	assert.equal(parseSplitSuggestionJson("[1,2]"), null, "最外层不是对象");
});

test("机械校验：合法建议规范化；draftId / suggestionId 为 uuid v4；依赖 ref 映射为前面项 draftId", () => {
	const normalized = normalizeSplitSuggestion(validRaw());
	assert.ok(normalized);
	assert.match(normalized!.suggestionId, UUID_RE);
	assert.equal(normalized!.items.length, 2);
	for (const item of normalized!.items) assert.match(item.draftId, UUID_RE);
	assert.deepEqual(normalized!.items[1]!.dependsOn, [normalized!.items[0]!.draftId]);
	assert.deepEqual(normalized!.risks, ["假设项目已在本地"]);
	assert.equal(normalized!.estimatedConcurrency, 1);
});

test("机械校验：条数越界 / 缺字段 / 长度超限 / 依赖指向自身·后面·未知 / 风险越界 一律判失败", () => {
	assert.equal(normalizeSplitSuggestion(null), null);
	assert.equal(normalizeSplitSuggestion([]), null);
	assert.equal(normalizeSplitSuggestion({ ...validRaw(), items: [] }), null, "0 条失败");
	const six = {
		...validRaw(),
		items: Array.from({ length: 6 }, (_, i) => ({
			ref: `r${i}`,
			title: `子任务 ${i}`,
			instruction: "做点事",
			doneWhen: "做完了",
			writes: [],
			dependsOn: [],
		})),
	};
	assert.equal(normalizeSplitSuggestion(six), null, "6 条失败");

	const missingTitle = validRaw();
	delete missingTitle.items[0]!.title;
	assert.equal(normalizeSplitSuggestion(missingTitle), null);

	const tooLongTitle = validRaw();
	tooLongTitle.items[0]!.title = "字".repeat(81);
	assert.equal(normalizeSplitSuggestion(tooLongTitle), null);

	const tooLongInstruction = validRaw();
	tooLongInstruction.items[0]!.instruction = "字".repeat(4001);
	assert.equal(normalizeSplitSuggestion(tooLongInstruction), null);

	const tooLongDone = validRaw();
	tooLongDone.items[0]!.doneWhen = "字".repeat(501);
	assert.equal(normalizeSplitSuggestion(tooLongDone), null);

	const selfDep = validRaw();
	selfDep.items[0]!.dependsOn = ["a"];
	assert.equal(normalizeSplitSuggestion(selfDep), null, "自依赖失败");

	const forwardDep = validRaw();
	forwardDep.items[0]!.dependsOn = ["b"];
	assert.equal(normalizeSplitSuggestion(forwardDep), null, "后向依赖失败");

	const unknownDep = validRaw();
	unknownDep.items[1]!.dependsOn = ["zzz"];
	assert.equal(normalizeSplitSuggestion(unknownDep), null, "未知 ref 失败");

	const duplicateRef = validRaw();
	duplicateRef.items[1]!.ref = "a";
	assert.equal(normalizeSplitSuggestion(duplicateRef), null);

	const tooManyWrites = validRaw();
	tooManyWrites.items[0]!.writes = Array.from({ length: 21 }, (_, i) => `f${i}.ts`);
	assert.equal(normalizeSplitSuggestion(tooManyWrites), null);

	const tooManyRisks = validRaw();
	tooManyRisks.risks = Array.from({ length: 9 }, (_, i) => `风险 ${i}`);
	assert.equal(normalizeSplitSuggestion(tooManyRisks), null);

	const badRisk = validRaw();
	badRisk.risks = [123];
	assert.equal(normalizeSplitSuggestion(badRisk), null);

	const badConcurrency = validRaw();
	badConcurrency.estimatedConcurrency = "1";
	assert.equal(normalizeSplitSuggestion(badConcurrency), null);
	const decimalConcurrency = validRaw();
	decimalConcurrency.estimatedConcurrency = 1.5;
	assert.equal(normalizeSplitSuggestion(decimalConcurrency), null);
});

test("机械校验：risks / writes trim 去空、截断 200 字；estimatedConcurrency 超界按 min(len, clamp(1..5)) 规范化", () => {
	const raw = validRaw();
	raw.risks = ["  有空格  ", "", "长".repeat(250)];
	raw.items[0]!.writes = ["  ts/a.ts  ", "", "   "];
	raw.items[1]!.writes = ["  ts/b.ts  "];
	raw.estimatedConcurrency = 9;
	const normalized = normalizeSplitSuggestion(raw);
	assert.ok(normalized);
	assert.equal(normalized!.estimatedConcurrency, 2, "不超过 items.length");
	assert.equal(normalized!.risks.length, 2, "空串丢弃");
	assert.equal(normalized!.risks[0], "有空格");
	assert.equal([...normalized!.risks[1]!].length, 200, "每条截断 200 字");
	assert.deepEqual(normalized!.items[0]!.writes, ["ts/a.ts"]);

	const zero = validRaw();
	zero.estimatedConcurrency = 0;
	assert.equal(normalizeSplitSuggestion(zero)!.estimatedConcurrency, 1);
	const big = validRaw();
	big.items = [big.items[0]!];
	big.estimatedConcurrency = 9;
	assert.equal(normalizeSplitSuggestion(big)!.estimatedConcurrency, 1);
});

test("提示词结构：系统提示词固定、不含用户内容；用户提示词只含本次输入（目标项目有则给）", () => {
	assert.match(SPLIT_SUGGEST_SYSTEM_PROMPT, /只输出严格 JSON/);
	assert.match(SPLIT_SUGGEST_SYSTEM_PROMPT, /estimatedConcurrency/);
	const withProject = buildSplitSuggestUserPrompt({
		requirement: "  把设置页改成深色  ",
		projectName: "demo",
	});
	assert.match(withProject, /^原始需求：\n把设置页改成深色/);
	assert.match(withProject, /目标项目：\ndemo/);
	const noProject = buildSplitSuggestUserPrompt({ requirement: "只做一件小事" });
	assert.match(noProject, /原始需求：\n只做一件小事/);
	assert.equal(noProject.includes("目标项目："), false);
	const long = buildSplitSuggestUserPrompt({ requirement: "长".repeat(20_005) });
	assert.equal(long.includes("长".repeat(20_001)), false, "需求截断到 20000 字");
});

test("faux：返回确定性两条建议（b 依赖 a），且不调用真实模型", async () => {
	const previous = process.env.LLM_PROVIDER;
	process.env.LLM_PROVIDER = "faux";
	try {
		let called = false;
		const result = await generateSplitSuggestion(
			{ requirement: "把 README 过一遍" },
			{
				complete: async () => {
					called = true;
					return "不应该被调用";
				},
			},
		);
		assert.equal(called, false, "faux 不请求真实模型");
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.equal(result.model, "faux/faux");
		assert.equal(result.suggestion.items.length, 2);
		assert.equal(result.suggestion.items[0]!.title, "调研与方案");
		assert.equal(result.suggestion.items[1]!.title, "实现与验证");
		assert.deepEqual(result.suggestion.items[1]!.dependsOn, [
			result.suggestion.items[0]!.draftId,
		]);
		assert.deepEqual(result.suggestion.risks, ["faux 占位建议：未调用真实模型"]);
		assert.equal(result.suggestion.estimatedConcurrency, 1);
		assert.match(result.suggestion.suggestionId, UUID_RE);
		assert.ok(JSON.parse(fauxSplitSuggestionRaw()).items.length === 2);
	} finally {
		if (previous === undefined) delete process.env.LLM_PROVIDER;
		else process.env.LLM_PROVIDER = previous;
	}
});

test("生成失败：模型解析 / 校验失败 / 上游返回空 → 502 suggestion_generation_failed；无模型 → 503 model_unavailable", async () => {
	const previousProvider = process.env.LLM_PROVIDER;
	const previousKey = process.env.LLM_API_KEY;
	const previousProviders = process.env.PROVIDERS_PATH;
	process.env.LLM_PROVIDER = "";
	process.env.LLM_API_KEY = "";
	process.env.PROVIDERS_PATH = join(root, "no-providers.json");
	try {
		const unavailable = await generateSplitSuggestion({ requirement: "做点事" });
		assert.equal(unavailable.ok, false);
		if (!unavailable.ok) {
			assert.equal(unavailable.status, 503);
			assert.equal(unavailable.error, "model_unavailable");
		}
		const invalid = await generateSplitSuggestion(
			{ requirement: "做点事" },
			{ complete: async () => "不是 JSON" },
		);
		assert.equal(invalid.ok, false);
		if (!invalid.ok) {
			assert.equal(invalid.status, 502);
			assert.equal(invalid.error, "suggestion_generation_failed");
		}
		const empty = await generateSplitSuggestion(
			{ requirement: "做点事" },
			{ complete: async () => null },
		);
		assert.equal(empty.ok, false);
		if (!empty.ok) assert.equal(empty.error, "suggestion_generation_failed");
		const thrown = await generateSplitSuggestion(
			{ requirement: "做点事" },
			{
				complete: async () => {
					throw new Error("upstream 500");
				},
			},
		);
		assert.equal(thrown.ok, false);
		if (!thrown.ok) assert.equal(thrown.status, 502);
	} finally {
		if (previousProvider === undefined) delete process.env.LLM_PROVIDER;
		else process.env.LLM_PROVIDER = previousProvider;
		if (previousKey === undefined) delete process.env.LLM_API_KEY;
		else process.env.LLM_API_KEY = previousKey;
		if (previousProviders === undefined) delete process.env.PROVIDERS_PATH;
		else process.env.PROVIDERS_PATH = previousProviders;
	}
});

function insertFixture(now: number) {
	const normalized = normalizeSplitSuggestion(validRaw())!;
	return insertSplitSuggestion({
		suggestionId: normalized.suggestionId,
		draftId: null,
		projectId: "proj-1",
		requirement: "原始需求",
		context: { executor: "pool", model: "m1", providerId: "p1" },
		items: normalized.items,
		risks: normalized.risks,
		estimatedConcurrency: normalized.estimatedConcurrency,
		now,
	});
}

test("存储：迁移 0006 建表；插入 pending；TTL 30 分钟；读取命中过期惰性置 expired", () => {
	freshDb();
	const db = getStorageDb();
	const table = db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'split_suggestions'")
		.get() as { name?: string } | undefined;
	assert.equal(table?.name, "split_suggestions");
	const versions = (db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map(
		(row) => row.version,
	);
	assert.ok(versions.includes(6), "迁移 0006 已执行");

	const now = 1_700_000_000_000;
	const created = insertFixture(now);
	assert.equal(created.status, "pending");
	assert.equal(created.expiresAt - created.createdAt, SPLIT_SUGGEST_TTL_MS);
	assert.equal(created.committedAt, null);
	assert.equal(created.result, null);
	assert.equal(created.error, null);
	assert.equal(created.projectId, "proj-1");

	const beforeExpiry = readSplitSuggestion(created.suggestionId, now + SPLIT_SUGGEST_TTL_MS - 1);
	assert.equal(beforeExpiry?.suggestion.status, "pending");
	const atExpiry = readSplitSuggestion(created.suggestionId, now + SPLIT_SUGGEST_TTL_MS);
	assert.equal(atExpiry?.suggestion.status, "expired");
	const rawStatus = getStorageDb()
		.prepare("SELECT status FROM split_suggestions WHERE suggestion_id = ?")
		.get(created.suggestionId) as { status: string };
	assert.equal(rawStatus.status, "expired", "惰性迁移已写回 expired");
});

test("存储 CAS：并发 commit 仅一个成功；失败时按状态区分 expired / already_committed / not_pending", () => {
	freshDb();
	const now = 1_700_000_100_000;
	const created = insertFixture(now);
	const first = beginSplitCommit(created.suggestionId, now + 1000, "token-a");
	assert.deepEqual(first, { kind: "won" });
	const second = beginSplitCommit(created.suggestionId, now + 1000, "token-b");
	assert.deepEqual(second, { kind: "already_committed" });

	const canceled = insertFixture(now);
	assert.deepEqual(beginSplitCancel(canceled.suggestionId, now + 1000), { kind: "won" });
	assert.deepEqual(beginSplitCommit(canceled.suggestionId, now + 2000, "token-c"), {
		kind: "not_pending",
		status: "canceled",
	});

	const expired = insertFixture(now);
	assert.deepEqual(beginSplitCommit(expired.suggestionId, now + SPLIT_SUGGEST_TTL_MS, "token-e"), {
		kind: "expired",
	});
	// 已被第一次 begin 置过期：再来一次仍是 expired
	assert.deepEqual(beginSplitCommit(expired.suggestionId, now + SPLIT_SUGGEST_TTL_MS + 1, "token-f"), {
		kind: "expired",
	});
});

test("存储 commit_token：不匹配不能写 result / failed；匹配才能写；失败回写 error_code 后终态", () => {
	freshDb();
	const now = 1_700_000_200_000;
	const one = insertFixture(now);
	assert.deepEqual(beginSplitCommit(one.suggestionId, now + 10, "token-1"), { kind: "won" });
	const result = {
		parentTicketId: "T-parent",
		tickets: [
			{
				draftId: one.items[0]!.draftId,
				ticketId: "T-child",
				parentTicketId: "T-parent",
				dependsOn: [],
			},
		],
	};
	assert.equal(finishSplitCommit(one.suggestionId, "wrong-token", result, now + 20), false);
	assert.equal(
		failSplitCommit(one.suggestionId, "wrong-token", "ticket_creation_failed", now + 20),
		false,
	);
	let record = readSplitSuggestion(one.suggestionId, now + 30)!;
	assert.equal(record.suggestion.status, "committed");
	assert.equal(record.suggestion.result, null);
	assert.equal(finishSplitCommit(one.suggestionId, "token-1", result, now + 30), true);
	record = readSplitSuggestion(one.suggestionId, now + 40)!;
	assert.deepEqual(record.suggestion.result, result);
	assert.equal(record.suggestion.committedAt, now + 10);

	const two = insertFixture(now);
	assert.deepEqual(beginSplitCommit(two.suggestionId, now + 10, "token-2"), { kind: "won" });
	assert.equal(failSplitCommit(two.suggestionId, "wrong-token", "ticket_creation_failed", now + 20), false);
	assert.equal(failSplitCommit(two.suggestionId, "token-2", "ticket_creation_failed", now + 20), true);
	const failed = readSplitSuggestion(two.suggestionId, now + 30)!;
	assert.equal(failed.suggestion.status, "failed");
	assert.equal(failed.suggestion.error, "ticket_creation_failed");
	assert.equal(finishSplitCommit(two.suggestionId, "token-2", result, now + 30), false);
});

test("存储 cancel：pending → canceled 幂等；committed 拒绝；过期置 expired", () => {
	freshDb();
	const now = 1_700_000_300_000;
	const one = insertFixture(now);
	assert.deepEqual(beginSplitCancel(one.suggestionId, now + 1), { kind: "won" });
	assert.deepEqual(beginSplitCancel(one.suggestionId, now + 2), { kind: "already_canceled" });

	const committed = insertFixture(now);
	assert.deepEqual(beginSplitCommit(committed.suggestionId, now + 1, "tok"), { kind: "won" });
	assert.deepEqual(beginSplitCancel(committed.suggestionId, now + 2), { kind: "already_committed" });

	const expired = insertFixture(now);
	assert.deepEqual(beginSplitCancel(expired.suggestionId, now + SPLIT_SUGGEST_TTL_MS), {
		kind: "expired",
	});
	const gone = beginSplitCancel("00000000-0000-4000-8000-000000000000", now + 2);
	assert.deepEqual(gone, { kind: "not_found" });
});

test("阶段 4.2 checks：拆解提交透传 checks / 非法 400 / 缺省不变 / 开关关忽略", () => {
	const prev = process.env.EXECUTION_CHECKS;
	try {
		process.env.EXECUTION_CHECKS = "true";
		const original = normalizeSplitSuggestion(validRaw())!;
		const items = original.items.map((item) => ({
			draftId: item.draftId,
			title: item.title,
			instruction: item.instruction,
			doneWhen: item.doneWhen,
			writes: item.writes,
			dependsOn: item.dependsOn,
			...(item === original.items[0]
				? {
						checks: [
							{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" },
						] as ExecutionCheck[],
					}
				: {}),
		}));
		const ok = validateSplitCommitItems(items, original.items);
		assert.equal(ok.ok, true);
		assert.equal(ok.ok && ok.items[0]?.checks?.length, 1);
		assert.equal(ok.ok && "checks" in ok.items[1]!, false);

		const bad = validateSplitCommitItems(
			items.map((item, i) =>
				i === 0
					? {
							...item,
							checks: [
								{ kind: "cmd", key: "x", argv: ["bash", "-c", "ls"] },
							] as unknown as ExecutionCheck[],
						}
					: item,
			),
			original.items,
		);
		assert.equal(bad.ok, false);
		assert.equal(bad.ok === false && bad.error, "bad_request");

		process.env.EXECUTION_CHECKS = "false";
		const off = validateSplitCommitItems(
			items.map((item, i) =>
				i === 0
					? {
							...item,
							checks: [
								{ kind: "cmd", key: "anything", argv: ["x;y"] },
							] as unknown as ExecutionCheck[],
						}
					: item,
			),
			original.items,
		);
		assert.equal(off.ok, true);
		assert.equal(off.ok && "checks" in off.items[0]!, false);
	} finally {
		if (prev === undefined) delete process.env.EXECUTION_CHECKS;
		else process.env.EXECUTION_CHECKS = prev;
	}
});
