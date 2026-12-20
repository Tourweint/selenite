import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	InMemoryStore,
	MemoryEngine,
	SqliteMemoryStore,
	type MemoryKind,
	type MemoryRecord,
	type MemoryScope,
} from "@lifediary/memory";

/**
 * 记忆召回两处缺陷的定向回归（2026-12-05）。
 *
 *   1. FTS 命中路径被 `created_at DESC LIMIT` 的最近窗口切掉老记录；
 *   2. buildContext 遇到一条超长正文就 break，整组后面的记忆全丢；
 *   3. `remember` 工具对单条正文没有长度上限。
 *
 * FTS 用例用真 SQLite（`:memory:`，依赖本机 FTS5 trigram，pnpm memtest 已有同前提）；
 * 注入 / 工具用例用内存存储，不起服务、不落盘。
 */

const DAY_MS = 86_400_000;

function seed(
	id: string,
	scope: string,
	content: string,
	createdAt: string,
	overrides: Partial<MemoryRecord> = {},
): MemoryRecord {
	return {
		id,
		kind: "fact" as MemoryKind,
		scope,
		content,
		importance: 0.5,
		veracity: "stated",
		source: "test",
		createdAt,
		validUntil: null,
		supersededBy: null,
		recallCount: 0,
		lastRecalledAt: null,
		...overrides,
	};
}

// 工具用例：env 必须在动态 import tools.ts 之前设好（partners 库是模块级单例）。
// 动态 import 放在第一个 test() 之前：`tsx --test` 不会等注册晚于 test 声明的顶层 await。
const root = mkdtempSync(join(tmpdir(), "lifediary-memory-recall-fixes-"));
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.MEMORY_ENABLED = "false";
process.env.COMPANIONS_ENABLED = "false";

const { createTools, REMEMBER_MAX_CHARS } = await import("./tools.ts");

test("FTS 候选：字面相关的老记录不再被最近窗口截掉，且仍按相关度进打分", () => {
	const store = new SqliteMemoryStore(":memory:");
	assert.ok(store.ftsAvailable(), "本机 SQLite 应启用 FTS5 trigram");
	const scope = "session:fts-window";
	const now = new Date();
	const recentBase = now.getTime();

	// 最近窗口塞满 220 条都含 "alpha" 的记录：老记录按 created_at DESC LIMIT 200 必然出局。
	for (let index = 0; index < 220; index += 1) {
		store.put(
			seed(
				`r-${index}`,
				scope,
				`alpha 普通记录 ${index}`,
				new Date(recentBase - index * 1000).toISOString(),
				{ importance: 0.1 },
			),
		);
	}
	// 老记录命中 query 的全部词，bm25 应排第一。
	const oldAt = new Date(recentBase - 400 * DAY_MS).toISOString();
	store.put(
		seed("old", scope, "alpha beta gamma delta 的部署约定", oldAt, { importance: 1 }),
	);

	const query = "alpha beta gamma delta";

	// 旧路径（recency + FTS 布尔过滤）：220 条命中超过窗口 200，老记录被时间切掉。
	const byRecency = store.search({ text: query, scopes: [scope], limit: 200 });
	assert.ok(
		!byRecency.some((record) => record.id === "old"),
		"recency 路径应保持旧行为：老 FTS 命中仍被窗口切掉（对照组）",
	);

	// 新路径：单独按 bm25 取字面相关候选，不受最近窗口限制。
	const byRelevance = store.search({
		text: query,
		scopes: [scope],
		order: "relevance",
		limit: 200,
	});
	assert.equal(byRelevance[0]?.id, "old", "bm25 应把命中词最多的老记录排第一");
	assert.ok(byRelevance.length <= 200, "相关候选这一路仍受 limit 封顶");

	// 召回候选两路合并后，老记录能进打分并排到第一（新记录 importance 很低）。
	const engine = new MemoryEngine({ store, candidateFloor: 200, now: () => now });
	const hits = engine.recall({ text: query, scopes: [scope], limit: 10 });
	assert.equal(hits[0]?.record.id, "old", "FTS 命中的老记录应参与打分并排第一");
	store.close();
});

test("buildContext：一条超长只截断自己，后面的记忆不再整组丢失", () => {
	const store = new InMemoryStore();
	const at = new Date("2026-12-05T00:00:00.000Z");
	const scope = "global";
	store.put(
		seed("long", scope, "长".repeat(600), at.toISOString(), { importance: 0.9 }),
	);
	store.put(
		seed("second", scope, "第二条", at.toISOString(), { importance: 0.5 }),
	);
	store.put(
		seed("third", scope, "第三条", at.toISOString(), { importance: 0.4 }),
	);

	const engine = new MemoryEngine({ store, now: () => at });
	const context = engine.buildContext(
		{ text: "测试", scopes: [scope], limit: 10 },
		{ maxChars: 200 },
	);

	assert.match(context, /长+…/, "超长那条应按剩余预算截断并带省略标记");
	assert.match(context, /第二条/, "超长之后的下一条仍应注入");
	assert.doesNotMatch(context, /第三条/, "剩余预算不足最小可读长度后停止");
	// 预算只约束正文行；标题固定前缀不计入。旧用例同样按 +120 余量断言。
	assert.ok(context.length <= 200 + 120, "注入正文仍受预算约束");
});

test("buildContext：单条超长且是最后一条时按整段预算截断", () => {
	const store = new InMemoryStore();
	const at = new Date("2026-12-05T00:00:00.000Z");
	store.put(seed("only", "global", "超".repeat(600), at.toISOString(), { importance: 0.9 }));
	const engine = new MemoryEngine({ store, now: () => at });
	const context = engine.buildContext({ text: "测试", scopes: ["global"] }, { maxChars: 100 });
	const entry = context.split("\n").find((line) => line.includes("超"));
	assert.ok(entry, "应有正文行");
	assert.ok(entry!.endsWith("…"), "最后一条超长也截断而不是整条丢弃");
	assert.ok(entry!.length <= 100, "截断长度不超过预算");
});

test("buildContext：放得下的记忆保持原样，不出现省略标记", () => {
	const store = new InMemoryStore();
	const at = new Date("2026-12-05T00:00:00.000Z");
	store.put(seed("a", "global", "短记忆甲", at.toISOString(), { importance: 0.9 }));
	store.put(seed("b", "global", "短记忆乙", at.toISOString(), { importance: 0.5 }));
	const engine = new MemoryEngine({ store, now: () => at });
	const context = engine.buildContext({ text: "短记忆", scopes: ["global"] }, { maxChars: 400 });
	assert.match(context, /短记忆甲/);
	assert.match(context, /短记忆乙/);
	assert.doesNotMatch(context, /…/, "没有截断时不应出现省略标记");
});

async function runTool(
	name: string,
	args: Record<string, unknown>,
	memory: MemoryEngine,
	memoryBank: import("./tools.ts").MemoryBankAccess | null = null,
): Promise<{
	ok: boolean;
	data?: Record<string, unknown>;
	error?: { code?: string; message?: string; hint?: string };
}> {
	const tool = createTools({
		memory,
		scopeOf: () => ({ type: "global" }) as MemoryScope,
		memoryBank,
	}).find((entry) => entry.name === name);
	assert.ok(tool, `createTools 应包含 ${name}`);
	const result = await tool!.execute(args as never, { conversationId: 1 } as never, {} as never);
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text : ""))
		.join("");
	return JSON.parse(text) as {
		ok: boolean;
		data?: Record<string, unknown>;
		error?: { code?: string; message?: string; hint?: string };
	};
}

test("remember：正文超过 2000 字明确报错、不写入、不静默截断", async () => {
	const store = new InMemoryStore();
	const engine = new MemoryEngine({ store });
	const tooLong = "记".repeat(REMEMBER_MAX_CHARS + 1);
	const rejected = await runTool("remember", { content: tooLong }, engine);
	assert.equal(rejected.ok, false);
	assert.equal(rejected.error?.code, "content_too_long");
	assert.match(rejected.error?.message ?? "", new RegExp(`${REMEMBER_MAX_CHARS + 1} 字`));
	assert.equal(store.count(), 0, "超限时一条都不该落库");

	const atLimit = await runTool(
		"remember",
		{ content: "记".repeat(REMEMBER_MAX_CHARS) },
		engine,
	);
	assert.equal(atLimit.ok, true, "正好等于上限应照常写入");
	assert.equal(store.count(), 1);
	assert.equal(store.search({ scopes: ["global"], limit: 10 })[0]?.content.length, REMEMBER_MAX_CHARS);
});

test("remember：外部记忆库槽位同样先过长度上限", async () => {
	const store = new InMemoryStore();
	const engine = new MemoryEngine({ store });
	let wrote = false;
	const bank: import("./tools.ts").MemoryBankAccess = {
		active: () => "external",
		ask: async () => ({ ok: true, question: "q" }),
		write: async () => {
			wrote = true;
			return { ok: true };
		},
		writable: () => true,
	};
	const result = await runTool(
		"remember",
		{ content: "原".repeat(REMEMBER_MAX_CHARS + 1) },
		engine,
		bank,
	);
	assert.equal(result.ok, false);
	assert.equal(result.error?.code, "content_too_long");
	assert.equal(wrote, false, "超限时不应调用外部库写入");
});

test("remember / recall：返回条目 id；相似旧记忆只出建议，不自动改库（2026-12-20 纠错闭环）", async () => {
	const store = new InMemoryStore();
	const engine = new MemoryEngine({ store });

	const first = await runTool(
		"remember",
		{ content: "用户喜欢喝咖啡", kind: "preference" },
		engine,
	);
	assert.equal(first.ok, true);
	assert.equal(typeof first.data?.id, "string", "remember 应返回新建条目 id");
	const firstId = String(first.data?.id);
	assert.equal(first.data?.similar, undefined, "第一条没有相似旧条，不带建议");
	assert.equal(store.get(firstId)?.content, "用户喜欢喝咖啡");

	const second = await runTool(
		"remember",
		{ content: "用户不喜欢喝咖啡", kind: "preference" },
		engine,
	);
	assert.equal(second.ok, true);
	assert.equal(typeof second.data?.id, "string");
	const secondId = String(second.data?.id);
	const similar = second.data?.similar as Array<{ id: string; content: string }> | undefined;
	assert.ok(Array.isArray(similar) && similar.some((item) => item.id === firstId), "应带出相似旧条 id");
	assert.match(String(second.data?.suggestion ?? ""), /memory_supersede/, "建议里应指明用 memory_supersede");
	assert.match(String(second.data?.message ?? ""), /memory_supersede/, "message 末尾也应带一步纠正提示");
	// D18：只建议，不自动 supersede / 删除。
	assert.equal(store.get(firstId)?.supersededBy, null, "旧条不得被自动标过时");
	assert.equal(store.get(secondId)?.supersededBy, null, "新条保持 active");
	assert.equal(store.count(), 2, "两条都还在库里");

	const recalled = await runTool("recall", { query: "喝咖啡", limit: 5 }, engine);
	assert.equal(recalled.ok, true);
	const items = recalled.data?.items as Array<{ id: string; kind: string; content: string }> | undefined;
	assert.ok(Array.isArray(items) && items.length >= 2, "recall 应返回 items（每条带 id）");
	assert.ok(items!.some((item) => item.id === firstId) && items!.some((item) => item.id === secondId));
	const dups = recalled.data?.possibleDuplicates as
		| Array<{ keepId: string; dropId: string; similarity: number }>
		| undefined;
	assert.ok(Array.isArray(dups) && dups.length >= 1, "recall 应给出同范围同类型的相似对建议");
	assert.ok(dups!.some((pair) => pair.keepId === secondId && pair.dropId === firstId), "建议应保留更新的那条");
	assert.equal(store.get(firstId)?.supersededBy, null, "recall 建议不改库");
});

test("MEMORY_CORRECTION_HINTS=false：remember / recall 回旧返回形状", async () => {
	const store = new InMemoryStore();
	const engine = new MemoryEngine({ store });
	const one = await runTool("remember", { content: "用户喜欢喝咖啡", kind: "preference" }, engine);
	assert.equal(one.ok, true);
	const before = engine.list({ scopes: ["global"], limit: 10 });
	assert.ok(before.length === 1);

	process.env.MEMORY_CORRECTION_HINTS = "false";
	try {
		const second = await runTool(
			"remember",
			{ content: "用户不喜欢喝咖啡", kind: "preference" },
			engine,
		);
		assert.equal(second.ok, true);
		assert.equal("id" in (second.data ?? {}), false, "关开关后 remember 不返回 id");
		assert.equal("similar" in (second.data ?? {}), false, "关开关后 remember 不返回相似建议");

		const recalled = await runTool("recall", { query: "喝咖啡", limit: 5 }, engine);
		assert.equal(recalled.ok, true);
		assert.equal("items" in (recalled.data ?? {}), false, "关开关后 recall 不返回 items");
		assert.equal("possibleDuplicates" in (recalled.data ?? {}), false);
	} finally {
		delete process.env.MEMORY_CORRECTION_HINTS;
	}
});
