import assert from "node:assert/strict";
import { test } from "node:test";
import {
	feedPersonalAgentEnabled,
	feedPersonalRecallEnabled,
	feedPersonalSearchEnabled,
} from "./feed-config.ts";
import {
	generatePersonalDrafts,
	parsePersonalCards,
	parsePersonalQueries,
	parseRecallOutput,
	personalDedupeKey,
	personalSourceName,
	PERSONAL_EMPTY_STREAK_KEY,
	PERSONAL_MAX_CARDS,
	PERSONAL_MAX_HITS_PER_QUERY,
	PERSONAL_MAX_QUERIES,
	PERSONAL_MAX_RECALL_QUERIES,
	PERSONAL_RECALL_EVIDENCE_PREFIX,
	PERSONAL_RECALL_LIMIT,
	PERSONAL_SKIP_UNTIL_KEY,
	recallEvidenceOf,
	type PersonalLlmDeps,
	type PersonalMetaDeps,
	type PersonalSearchHit,
} from "./feed-personal.ts";

const NOW = new Date("2026-12-24T02:00:00.000Z");

interface Meta extends PersonalMetaDeps {
	values: Map<string, string>;
}

function metaDeps(initial: Record<string, string> = {}): Meta {
	const values = new Map<string, string>(Object.entries(initial));
	return {
		values,
		get: (key) => values.get(key) ?? null,
		set: (key, value) => {
			values.set(key, value);
		},
	};
}

/** 按调用顺序回放模型输出；记录每次调用的 system / user / timeoutMs。 */
function llmDeps(outputs: string[], available = true): PersonalLlmDeps & { calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		available: () => available,
		complete: async (input) => {
			calls.push(input.system);
			assert.ok(input.timeoutMs > 0, "模型调用必须带超时");
			return outputs[calls.length - 1] ?? null;
		},
	};
}

function hitsOf(prefix: string, count: number): PersonalSearchHit[] {
	return Array.from({ length: count }, (_, index) => ({
		title: `${prefix} 标题 ${index}`,
		url: `https://example.com/${prefix}/${index}`,
		summary: `${prefix} 摘要 ${index}`,
	}));
}

const QUERY_JSON = JSON.stringify({
	queries: [
		{ q: "内蒙古师范大学 计算机 师范 招聘", why: "在准备就业" },
		{ q: "lifediary 个人记忆 项目", why: "在做的项目" },
	],
});

test("开关：FEED_PERSONAL_AGENT / FEED_PERSONAL_SEARCH / FEED_PERSONAL_RECALL 默认开，仅 false / 0 / off 关", () => {
	assert.equal(feedPersonalAgentEnabled({}), true);
	assert.equal(feedPersonalAgentEnabled({ FEED_PERSONAL_AGENT: "" }), true);
	assert.equal(feedPersonalAgentEnabled({ FEED_PERSONAL_AGENT: "on" }), true);
	assert.equal(feedPersonalAgentEnabled({ FEED_PERSONAL_AGENT: "false" }), false);
	assert.equal(feedPersonalAgentEnabled({ FEED_PERSONAL_AGENT: "0" }), false);
	assert.equal(feedPersonalAgentEnabled({ FEED_PERSONAL_AGENT: "OFF" }), false);

	assert.equal(feedPersonalSearchEnabled({}), true);
	assert.equal(feedPersonalSearchEnabled({ FEED_PERSONAL_SEARCH: "" }), true);
	assert.equal(feedPersonalSearchEnabled({ FEED_PERSONAL_SEARCH: "false" }), false);
	assert.equal(feedPersonalSearchEnabled({ FEED_PERSONAL_SEARCH: "off" }), false);

	assert.equal(feedPersonalRecallEnabled({}), true);
	assert.equal(feedPersonalRecallEnabled({ FEED_PERSONAL_RECALL: "" }), true);
	assert.equal(feedPersonalRecallEnabled({ FEED_PERSONAL_RECALL: "1" }), true);
	assert.equal(feedPersonalRecallEnabled({ FEED_PERSONAL_RECALL: "false" }), false);
	assert.equal(feedPersonalRecallEnabled({ FEED_PERSONAL_RECALL: "0" }), false);
	assert.equal(feedPersonalRecallEnabled({ FEED_PERSONAL_RECALL: "off" }), false);
});

test("三段式：出题 → 检索 → 写卡，卡片带本轮 url 证据，预算与条数受限", async () => {
	const llm = llmDeps([
		QUERY_JSON,
		JSON.stringify({
			items: [
				{
					title: "师范生就业新政策",
					summary: "内蒙古教师招聘放宽了专业限制",
					reason: "你在准备师范生就业",
					tags: ["就业", "师范"],
					evidence: "https://example.com/q0/1",
				},
				{
					title: "第二张",
					summary: "第二张摘要",
					reason: "第二条理由",
					tags: [],
					evidence: "https://example.com/q1/0",
				},
			],
		}),
	]);
	const searched: Array<{ query: string; count: number; timeoutMs: number }> = [];
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "计算机师范生",
		instruction: "就业与项目进展",
		memories: [{ id: "memory:1", text: "在准备教师招聘" }],
		llm,
		search: {
			configured: () => true,
			search: async (query, count, timeoutMs) => {
				searched.push({ query, count, timeoutMs });
				return hitsOf(query.startsWith("内蒙古") ? "q0" : "q1", count);
			},
		},
		state: metaDeps(),
	});

	assert.equal(result.state, "ok");
	assert.equal(result.drafts.length, 2);
	assert.equal(llm.calls.length, 2, "模型调用上限 = 2（出题 + 写卡）");
	assert.equal(searched.length, 2);
	for (const call of searched) {
		assert.equal(call.count, PERSONAL_MAX_HITS_PER_QUERY);
		assert.ok(call.timeoutMs > 0 && call.timeoutMs <= 20_000);
	}
	assert.equal(result.drafts[0]!.evidence, "https://example.com/q0/1");
	assert.equal(result.drafts[0]!.link, "https://example.com/q0/1");
	assert.equal(result.drafts[0]!.sourceName, "example.com");
	assert.deepEqual(result.drafts[0]!.tags, ["就业", "师范"]);
	assert.equal(result.searched, 2);
	assert.equal(result.dropped, 0);
});

test("证据硬校验：编造的 url / 空 evidence 一律不出卡", async () => {
	const llm = llmDeps([
		QUERY_JSON,
		JSON.stringify({
			items: [
				{
					title: "编造卡",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "https://made-up.example.com/x",
				},
				{
					title: "记忆当证据",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "memlab:not-recalled",
				},
				{ title: "缺证据", summary: "摘要", reason: "理由", tags: [], evidence: "" },
				{
					title: "真卡",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "https://example.com/q0/0",
				},
			],
		}),
	]);
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm,
		search: { configured: () => true, search: async () => hitsOf("q0", 3) },
		state: metaDeps(),
	});

	assert.equal(result.state, "ok");
	assert.equal(result.drafts.length, 1);
	assert.equal(result.drafts[0]!.title, "真卡");
	assert.equal(result.dropped, 2, "编造 url 与未召回的记忆 id 各丢一张（空 evidence 在解析阶段丢）");
});

test("证据归一化：末尾斜杠不同的同一 url 仍算命中", async () => {
	const llm = llmDeps([
		QUERY_JSON,
		JSON.stringify({
			items: [
				{
					title: "带斜杠",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "https://example.com/q0/0/",
				},
			],
		}),
	]);
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm,
		search: {
			configured: () => true,
			search: async () => [
				{ title: "t", url: "https://example.com/q0/0", summary: "s" },
			],
		},
		state: metaDeps(),
	});
	assert.equal(result.drafts.length, 1);
	assert.equal(result.drafts[0]!.evidence, "https://example.com/q0/0", "回库用本轮命中的原值");
});

test("出题为空：不搜索、不写卡（省预算）", async () => {
	const llm = llmDeps([JSON.stringify({ queries: [] })]);
	let searched = 0;
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm,
		search: {
			configured: () => true,
			search: async () => {
				searched += 1;
				return hitsOf("q", 1);
			},
		},
		state: metaDeps(),
	});
	assert.equal(result.state, "no-query");
	assert.equal(llm.calls.length, 1);
	assert.equal(searched, 0);
	assert.equal(result.drafts.length, 0);
});

test("检索无命中 / 全失败：不做写卡调用", async () => {
	const llm = llmDeps([QUERY_JSON]);
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm,
		search: {
			configured: () => true,
			search: async () => {
				throw new Error("搜索坏了");
			},
		},
		state: metaDeps(),
	});
	assert.equal(result.state, "no-hits");
	assert.equal(llm.calls.length, 1);
	assert.equal(result.drafts.length, 0);
});

test("模型不可用 / 输出不可解析 / 未配搜索：都只回到本轮不出卡，不抛错", async () => {
	const off = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm: llmDeps([QUERY_JSON], false),
		search: { configured: () => true, search: async () => hitsOf("q", 1) },
		state: metaDeps(),
	});
	assert.equal(off.state, "no-llm");

	const garbage = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm: llmDeps(["这不是 JSON"]),
		search: { configured: () => true, search: async () => hitsOf("q", 1) },
		state: metaDeps(),
	});
	assert.equal(garbage.state, "fail");

	const noSearch = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm: llmDeps([QUERY_JSON]),
		search: { configured: () => false, search: async () => hitsOf("q", 1) },
		state: metaDeps(),
	});
	assert.equal(noSearch.state, "no-search");
	assert.equal(noSearch.queries.length, 0, "没配搜索就不该出题");

	const searchOff = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm: llmDeps([QUERY_JSON]),
		search: { configured: () => true, search: async () => hitsOf("q", 1) },
		searchEnabled: false,
		state: metaDeps(),
	});
	assert.equal(searchOff.state, "off");
});

test("已看过的证据不再进检索结果、也不再出卡", async () => {
	const llm = llmDeps([
		QUERY_JSON,
		JSON.stringify({
			items: [
				{
					title: "旧卡",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "https://example.com/q0/0",
				},
				{
					title: "新卡",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "https://example.com/q0/1",
				},
			],
		}),
	]);
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		excludeEvidence: ["https://example.com/q0/0"],
		llm,
		search: { configured: () => true, search: async () => hitsOf("q0", 2) },
		state: metaDeps(),
	});
	assert.equal(result.state, "ok");
	assert.equal(result.hits, 1, "已看过的命中在进写卡输入前就过滤掉");
	assert.equal(result.drafts.length, 1);
	assert.equal(result.drafts[0]!.title, "新卡");
});

test("记忆召回（可注入接口）：只有本轮召回的 memlab:<id> 才能当证据", async () => {
	const llm = llmDeps([
		QUERY_JSON,
		JSON.stringify({
			items: [
				{
					title: "记忆卡",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "memlab:recalled-1",
				},
				{
					title: "没召回的",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "memlab:other",
				},
				{
					title: "harness 自己的记忆 id 不算",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "memory:recalled-1",
				},
			],
		}),
	]);
	const recalledQueries: string[] = [];
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		recallQueries: ["就业 师范", "lifediary 项目"],
		llm,
		search: { configured: () => false },
		recall: {
			configured: () => true,
			recall: async (query, limit) => {
				recalledQueries.push(`${query}|${limit}`);
				return [{ id: "recalled-1", text: "在准备教师招聘", kind: "segment", date: "2026-10-05" }];
			},
		},
		state: metaDeps(),
	});
	assert.equal(result.state, "ok");
	assert.equal(result.drafts.length, 1);
	assert.equal(result.drafts[0]!.evidence, `${PERSONAL_RECALL_EVIDENCE_PREFIX}recalled-1`);
	assert.equal(result.drafts[0]!.link, null);
	assert.equal(result.drafts[0]!.sourceName, "我的记忆");
	assert.equal(result.dropped, 2, "未召回的 memlab id 与 harness 的 memory: id 都不算证据");
	assert.equal(result.recalled, 1);
	assert.deepEqual(recalledQueries, [
		`就业 师范|${PERSONAL_RECALL_LIMIT}`,
		`lifediary 项目|${PERSONAL_RECALL_LIMIT}`,
	]);
	assert.equal(recallEvidenceOf("recalled-1"), "memlab:recalled-1");
});

test("召回：只按调用方给的查询跑（≤4 个），模型检索式不参与；失败只跳过这一路", async () => {
	const calls: string[] = [];
	const llm = llmDeps([
		QUERY_JSON,
		JSON.stringify({
			items: [
				{
					title: "真卡",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "https://example.com/q0/0",
				},
			],
		}),
	]);
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		recallQueries: ["a", "b", "c", "d", "e"],
		llm,
		search: { configured: () => true, search: async () => hitsOf("q0", 1) },
		recall: {
			configured: () => true,
			recall: async (query) => {
				calls.push(query);
				throw new Error("memory-lab 坏了");
			},
		},
		state: metaDeps(),
	});
	assert.equal(calls.length, PERSONAL_MAX_RECALL_QUERIES, "超出 4 个的查询直接截断");
	assert.deepEqual(calls, ["a", "b", "c", "d"]);
	assert.equal(result.state, "ok", "召回失败不影响检索与写卡");
	assert.equal(result.recalled, 0);
	assert.equal(result.drafts.length, 1);

	// 没给查询 = 本轮不召回（不碰 memory-lab）。
	const idle = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm: llmDeps([QUERY_JSON, JSON.stringify({ items: [] })]),
		search: { configured: () => true, search: async () => hitsOf("q0", 1) },
		recall: {
			configured: () => true,
			recall: async () => {
				throw new Error("不该被调用");
			},
		},
		state: metaDeps(),
	});
	assert.equal(idle.recalled, 0);
	assert.equal(idle.state, "ok");
});

test("召回开关关（FEED_PERSONAL_RECALL=false）：不跑 memory-lab", async () => {
	let called = 0;
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		recallQueries: ["就业"],
		recallEnabled: false,
		llm: llmDeps([QUERY_JSON, JSON.stringify({ items: [] })]),
		search: { configured: () => true, search: async () => hitsOf("q0", 1) },
		recall: {
			configured: () => true,
			recall: async () => {
				called += 1;
				return [{ id: "x", text: "t" }];
			},
		},
		state: metaDeps(),
	});
	assert.equal(called, 0);
	assert.equal(result.recalled, 0);
});

test("解析 memory-lab recall 输出：容忍前置日志行，脏输出 → null", () => {
	const payload = {
		tool: "recall",
		query: "q",
		scope: "all",
		mode: "hybrid",
		counts: { memory: 2, raw: 0 },
		evidence: [
			{ layer: "memory", source: "persona", kind: "segment", id: "seg-ai-1", date: "2026-10-05", score: 1, rank: 1, text: "片段一" },
			{ layer: "memory", source: "persona", kind: "memory_day", id: "mem-day-2026-10-11", date: "2026-10-11", score: 0.1, rank: 2, text: "片段二" },
			{ layer: "memory", id: "", text: "没 id 的丢掉" },
			"不是对象",
		],
	};
	const rows = parseRecallOutput(`[rerank] ok=1 n=25 elapsed_ms=428\n${JSON.stringify(payload)}`);
	assert.equal(rows?.length, 2);
	assert.equal(rows![0]!.id, "seg-ai-1");
	assert.equal(rows![0]!.kind, "segment");
	assert.equal(rows![0]!.date, "2026-10-05");
	assert.equal(rows![1]!.id, "mem-day-2026-10-11");

	assert.equal(parseRecallOutput(""), null);
	assert.equal(parseRecallOutput("不是 JSON"), null);
	assert.equal(parseRecallOutput(JSON.stringify({ tool: "recall", evidence: {} })), null);
});

test("每轮最多 5 张：超出的算评估过但丢弃", async () => {
	const items = Array.from({ length: 7 }, (_, index) => ({
		title: `卡 ${index}`,
		summary: "摘要",
		reason: "理由",
		tags: [],
		evidence: `https://example.com/q0/${index}`,
	}));
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm: llmDeps([QUERY_JSON, JSON.stringify({ items })]),
		search: { configured: () => true, search: async () => hitsOf("q0", 7) },
		state: metaDeps(),
	});
	assert.equal(result.drafts.length, PERSONAL_MAX_CARDS);
	assert.equal(result.dropped, 7 - PERSONAL_MAX_CARDS);
});

test("检索式最多 3 条、每条最多 5 条命中", async () => {
	const queries = Array.from({ length: 5 }, (_, index) => ({ q: `查询 ${index}`, why: "" }));
	const counts: number[] = [];
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm: llmDeps([JSON.stringify({ queries }), JSON.stringify({ items: [] })]),
		search: {
			configured: () => true,
			search: async (_query, count) => {
				counts.push(count);
				return hitsOf("q", count);
			},
		},
		state: metaDeps(),
	});
	assert.equal(result.queries.length, PERSONAL_MAX_QUERIES);
	assert.equal(counts.length, PERSONAL_MAX_QUERIES);
	assert.ok(counts.every((count) => count === PERSONAL_MAX_HITS_PER_QUERY));
	assert.equal(result.state, "ok");
	assert.equal(result.drafts.length, 0);
});

test("空结果冷却：连续两轮空 → 下一轮跳过 30 分钟；出一张卡清零", async () => {
	const meta = metaDeps();
	const empty = llmDeps([JSON.stringify({ queries: [] })]);
	const first = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm: empty,
		search: { configured: () => true, search: async () => hitsOf("q", 1) },
		state: meta,
	});
	assert.equal(first.state, "no-query");
	assert.equal(meta.values.get(PERSONAL_EMPTY_STREAK_KEY), "1");

	await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		llm: llmDeps([JSON.stringify({ queries: [] })]),
		search: { configured: () => true, search: async () => hitsOf("q", 1) },
		state: meta,
	});
	assert.equal(meta.values.get(PERSONAL_EMPTY_STREAK_KEY), "2");
	assert.ok(meta.values.get(PERSONAL_SKIP_UNTIL_KEY));

	// 冷却期内：一行模型都不发。
	const cooled = llmDeps([QUERY_JSON]);
	const third = await generatePersonalDrafts({
		now: new Date(NOW.getTime() + 5 * 60_000),
		profile: "画像",
		instruction: "说明",
		llm: cooled,
		search: { configured: () => true, search: async () => hitsOf("q", 1) },
		state: meta,
	});
	assert.equal(third.state, "cooldown");
	assert.equal(cooled.calls.length, 0);

	// 冷却期后恢复；出一张卡 → 计数清零。
	const fourth = await generatePersonalDrafts({
		now: new Date(NOW.getTime() + 40 * 60_000),
		profile: "画像",
		instruction: "说明",
		llm: llmDeps([
			QUERY_JSON,
			JSON.stringify({
				items: [
					{
						title: "卡",
						summary: "摘要",
						reason: "理由",
						tags: [],
						evidence: "https://example.com/q0/0",
					},
				],
			}),
		]),
		search: { configured: () => true, search: async () => hitsOf("q0", 1) },
		state: meta,
	});
	assert.equal(fourth.state, "ok");
	assert.equal(meta.values.get(PERSONAL_EMPTY_STREAK_KEY), "0");
	assert.equal(meta.values.get(PERSONAL_SKIP_UNTIL_KEY), "");
});

test("日志红线：只记计数，不记检索式 / 标题 / 摘要 / URL / 记忆原文", async () => {
	const logs: string[] = [];
	await generatePersonalDrafts({
		now: NOW,
		profile: "私密画像句子",
		instruction: "私密版块说明",
		memories: [{ id: "memory:secret", text: "秘密记忆内容" }],
		llm: llmDeps([
			JSON.stringify({ queries: [{ q: "秘密检索式", why: "秘密理由" }] }),
			JSON.stringify({
				items: [
					{
						title: "机密标题",
						summary: "机密摘要",
						reason: "机密理由",
						tags: [],
						evidence: "https://example.com/q0/0",
					},
				],
			}),
		]),
		search: { configured: () => true, search: async () => hitsOf("q0", 1) },
		state: metaDeps(),
		log: (line) => logs.push(line),
	});
	assert.equal(logs.length, 1);
	assert.ok(logs[0]!.startsWith("[feed] personal state=ok "));
	for (const forbidden of [
		"秘密检索式",
		"秘密理由",
		"机密标题",
		"机密摘要",
		"机密理由",
		"秘密记忆内容",
		"私密画像句子",
		"私密版块说明",
		"https://",
	]) {
		assert.ok(!logs.join("\n").includes(forbidden), `日志不得包含 ${forbidden}`);
	}
});

test("解析：查询与卡片 JSON 严格，脏条目丢弃、code fence 容忍", () => {
	assert.equal(parsePersonalQueries("不是 JSON"), null);
	assert.equal(parsePersonalQueries(JSON.stringify({ queries: "x" })), null);
	assert.deepEqual(parsePersonalQueries('```json\n{"queries":[{"q":"a"}]}\n```'), [{ q: "a", why: "" }]);
	assert.deepEqual(parsePersonalQueries(JSON.stringify({ queries: [{ q: "a" }, { q: "A" }, { q: "" }] })), [
		{ q: "a", why: "" },
	]);

	assert.equal(parsePersonalCards("不是 JSON"), null);
	assert.equal(parsePersonalCards(JSON.stringify({ items: {} })), null);
	const cards = parsePersonalCards(
		JSON.stringify({
			items: [
				{ title: "a", summary: "b", reason: "c", tags: ["x", "x", 42], evidence: "https://e/1" },
				{ title: "", summary: "b", reason: "c", tags: [], evidence: "https://e/2" },
				{ title: "a2", summary: "b", reason: "c", evidence: "https://e/3" },
			],
		}),
	);
	assert.equal(cards?.length, 2);
	assert.deepEqual(cards![0]!.tags, ["x"]);
	assert.equal(cards![1]!.evidence, "https://e/3");
});

test("去重键与来源名：记忆证据可读（memlab:），url 证据走哈希", () => {
	assert.equal(personalDedupeKey("memlab:abc"), "personal:memlab:abc");
	const key = personalDedupeKey("https://example.com/a");
	assert.match(key, /^personal:url:[0-9a-f]{12}$/);
	assert.equal(personalDedupeKey("https://example.com/a"), key);
	assert.notEqual(personalDedupeKey("https://example.com/b"), key);
	// harness 自己的 memory:<id> 不是个人卡的记忆证据：按 url 走哈希，不与 personal:memlab: 混。
	assert.match(personalDedupeKey("memory:abc"), /^personal:url:[0-9a-f]{12}$/);

	assert.equal(personalSourceName("memlab:abc"), "我的记忆");
	assert.equal(personalSourceName("https://www.example.com/a"), "www.example.com");
	assert.equal(personalSourceName("不是 url"), null);
});

test("个人池候选（推送入口）：url 逐字命中才算证据；已看过的 url 进模型前就过滤；回执 inboxIds", async () => {
	const llm = llmDeps([
		QUERY_JSON,
		JSON.stringify({
			items: [
				{
					title: "候选卡",
					summary: "摘要",
					reason: "理由",
					tags: ["个人"],
					evidence: "https://x.com/a/status/1",
				},
				{
					title: "编的链接",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "https://x.com/编的",
				},
				{
					title: "已看过的",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "https://x.com/seen",
				},
			],
		}),
	]);
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		excludeEvidence: ["https://x.com/seen"],
		inbox: [
			{
				id: "in-1",
				title: "推文一",
				url: "https://x.com/a/status/1",
				sourceName: "X / @a",
				text: "正文一",
				publishedAt: "2026-12-24T01:00:00.000Z",
			},
			{
				id: "in-2",
				title: "已看过",
				url: "https://x.com/seen",
				sourceName: "X / @b",
				text: "正文二",
				publishedAt: "2026-12-24T01:00:00.000Z",
			},
			{
				id: "in-3",
				title: "没链接",
				url: null,
				sourceName: "X / @c",
				text: "正文三",
				publishedAt: "2026-12-24T01:00:00.000Z",
			},
		],
		llm,
		search: { configured: () => true, search: async () => hitsOf("q0", 1) },
		state: metaDeps(),
	});
	assert.equal(result.state, "ok");
	assert.equal(result.drafts.length, 1);
	assert.equal(result.drafts[0]!.evidence, "https://x.com/a/status/1");
	assert.equal(result.drafts[0]!.link, "https://x.com/a/status/1");
	assert.equal(result.drafts[0]!.sourceName, "x.com", "来源名仍取 host");
	assert.equal(result.dropped, 2, "编的 url 与已看过的 url 都不算证据");
	assert.equal(result.inbox, 2, "已看过的候选进模型前就过滤（剩 in-1 与 in-3）");
	assert.deepEqual(result.inboxIds, ["in-1", "in-3"]);
	assert.ok(llm.calls[1]!.includes("pushed"), "写卡提示词带推送候选段");
});

test("个人池候选：联网关 + 无召回 + 出题为空，也能只凭候选写卡（不搜索）", async () => {
	const llm = llmDeps([
		JSON.stringify({ queries: [] }),
		JSON.stringify({
			items: [
				{
					title: "候选卡",
					summary: "摘要",
					reason: "理由",
					tags: [],
					evidence: "https://x.com/a/status/2",
				},
			],
		}),
	]);
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		inbox: [
			{
				id: "in-9",
				title: "推文",
				url: "https://x.com/a/status/2",
				sourceName: "X / @a",
				text: "正文",
				publishedAt: "",
			},
		],
		llm,
		search: { configured: () => true, search: async () => hitsOf("q0", 1) },
		searchEnabled: false,
		state: metaDeps(),
	});
	assert.equal(result.state, "ok");
	assert.equal(result.searched, 0, "没有检索式就不搜索");
	assert.equal(result.hits, 0);
	assert.equal(result.drafts.length, 1);
	assert.deepEqual(result.inboxIds, ["in-9"]);
});

test("个人池候选：写卡阶段模型失败时不回执已评估（留给下一轮）", async () => {
	const result = await generatePersonalDrafts({
		now: NOW,
		profile: "画像",
		instruction: "说明",
		inbox: [
			{
				id: "in-7",
				title: "推文",
				url: "https://x.com/a/status/3",
				sourceName: "X / @a",
				text: "正文",
				publishedAt: "",
			},
		],
		llm: llmDeps([QUERY_JSON, "不是 JSON"]),
		search: { configured: () => true, search: async () => hitsOf("q0", 1) },
		state: metaDeps(),
	});
	assert.equal(result.state, "fail");
	assert.equal(result.inboxIds, undefined, "没跑完写卡就不回执");
	assert.equal(result.drafts.length, 0);
});
