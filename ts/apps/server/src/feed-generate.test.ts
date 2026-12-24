import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MemoryEngine, MemoryRecord } from "@lifediary/memory";
import type { ChatIndexEntry } from "@lifediary/agent/agent/session-meta.ts";
import type { TaskChatDetail } from "./task-chat-index.ts";
import type { TaskTranscriptReadResult } from "./host-transcript.ts";
import type { TranscriptMessage } from "@lifediary/shared";
import { FeedStore, feedItemView } from "./feed-store.ts";
import type { FeedFeedbackRow } from "./feed-store.ts";
import { DEFAULT_FEED_INSTRUCTION } from "./feed-config.ts";
import type { PersonalGenerationInput, PersonalGenerationResult } from "./feed-personal.ts";
import type { FeedCandidate, FeedSourceBundle, FeedSourceDeps } from "./feed-sources.ts";
import {
	buildFeedbackSignal,
	createFeedRuntime,
	extractInterestKeywords,
	localCardFor,
	parseFeedLlmOutput,
	prepareCandidates,
	rankScoreFor,
	type FeedLlmDeps,
} from "./feed-generate.ts";

const NOW = new Date("2026-12-17T12:00:00.000Z");
const RECENT = "2026-12-16T12:00:00.000Z";

function tempStore(): FeedStore {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-gen-"));
	return new FeedStore(join(root, "feed.sqlite"));
}

function candidate(kind: FeedCandidate["kind"], overrides: Partial<FeedCandidate> = {}): FeedCandidate {
	const base: FeedCandidate = {
		kind,
		sourceRef: `${kind}:default`,
		dedupeKey: `${kind}:default`,
		title: `${kind} 标题`,
		detail: `${kind} 详细内容`,
		publishedAt: RECENT,
		tags: [`${kind}标签`],
		importance: 0.5,
		link: null,
	};
	if (kind === "memory") {
		base.memoryKind = "preference";
		base.title = "喜欢手冲咖啡";
		base.detail = "喜欢手冲咖啡，每周买豆子";
		base.tags = ["偏好"];
	}
	if (kind === "conversation") {
		base.title = "周报整理";
		base.detail = "最近在聊周报和会议安排";
		base.tags = ["对话"];
		base.importance = 0.4;
	}
	if (kind === "agent") {
		base.title = "找到 TODO 项";
		base.detail = "找到 TODO 项 3 个，整理成清单";
		base.taskTitle = "整理资料";
		base.agentSubkind = "step";
		base.tags = ["电脑活动", "任务"];
		base.importance = 0.7;
	}
	if (kind === "news") {
		base.title = "AI 芯片新进展";
		base.detail = "行业摘要内容";
		base.tags = ["资讯"];
		base.newsReason = "重要更新";
		base.category = "ai";
		base.sourceName = "机器之心";
		base.link = "https://example.com/a1";
		base.importance = 0.6;
	}
	return { ...base, ...overrides };
}

function bundleOf(candidates: FeedCandidate[], profileText = "咖啡 周报"): FeedSourceBundle {
	const stats = { memory: 0, conversation: 0, agent: 0, news: 0 };
	for (const c of candidates) {
		// 个人卡（kind=personal）由 feed-personal 独立生成，不走四路采集统计。
		if (c.kind === "personal") continue;
		stats[c.kind] += 1;
	}
	return { candidates, profileText, stats };
}

const DEFAULT_ENV: NodeJS.ProcessEnv = {
	FEED_MIN_REFRESH_SECONDS: "0",
	FEED_MAX_ITEMS_PER_REFRESH: "24",
	FEED_KEEP_ITEMS: "300",
	FEED_RETENTION_DAYS: "30",
	FEED_DISLIKE_SUPPRESS_DAYS: "14",
	FEED_LLM_TIMEOUT_MS: "200",
	// 2026-12-24：既有用例验证的是 2026-12-24 之前的行为，默认关掉个人卡；
	// 个人卡 / 分池 / 回滚用例各自显式打开。
	FEED_PERSONAL_AGENT: "false",
};

function makeRuntime(
	bundle: FeedSourceBundle | (() => Promise<FeedSourceBundle>),
	llm: FeedLlmDeps | undefined,
	envOverrides: NodeJS.ProcessEnv = {},
	existingStore?: FeedStore,
): { store: FeedStore; logs: string[]; runtime: ReturnType<typeof createFeedRuntime> } {
	const store = existingStore ?? tempStore();
	const logs: string[] = [];
	const collect =
		typeof bundle === "function"
			? async () => bundle()
			: async () => bundle;
	const runtime = createFeedRuntime({
		store,
		env: { ...DEFAULT_ENV, ...envOverrides },
		now: () => NOW,
		log: (line) => logs.push(line),
		collect,
		...(llm ? { llm } : {}),
	});
	return { store, logs, runtime };
}

const NO_LLM: FeedLlmDeps = { available: async () => false };

test("打分公式：recency / interest / importance / sourceWeight 按 §5.3", () => {
	const recentMemory = { kind: "memory" as const, title: "咖啡 茶 徒步", detail: "", publishedAt: NOW.toISOString(), importance: 1 };
	assert.equal(rankScoreFor(recentMemory, ["咖啡", "茶", "徒步"], NOW), 1);

	const newsOld = {
		kind: "news" as const,
		title: "无关键词",
		detail: "",
		publishedAt: new Date(NOW.getTime() - 7 * 86_400_000).toISOString(),
		importance: 0,
	};
	const score = rankScoreFor(newsOld, [], NOW);
	assert.ok(Math.abs(score - (0.4 * 0.5 + 0.15 * 0.7)) < 1e-9, `score=${score}`);

	const future = { ...recentMemory, publishedAt: "2027-01-01T00:00:00.000Z" };
	assert.equal(rankScoreFor(future, [], NOW), 0.4 + 0.2 + 0.15);

	const a = { kind: "memory" as const, title: "x", detail: "", publishedAt: RECENT, importance: 0.5 };
	const b = { kind: "news" as const, title: "x", detail: "", publishedAt: RECENT, importance: 0.5 };
	assert.ok(rankScoreFor(a, [], NOW) > rankScoreFor(b, [], NOW), "同条件 memory 权重高于 news");
	assert.ok(
		rankScoreFor({ ...a, title: "咖啡 茶 徒步" }, ["咖啡", "茶", "徒步"], NOW) >
			rankScoreFor(a, [], NOW),
		"命中兴趣关键词提高分数",
	);
});

test("兴趣关键词：确定性切词、停用词过滤、最多 40 个且最近优先", () => {
	const texts = [
		"我喜欢 Rust 和 徒步，周末拍照片",
		"今天 去 咖啡馆 写代码，我们 觉得 这个 很好",
	];
	const kws = extractInterestKeywords(texts);
	assert.ok(kws.includes("rust"));
	assert.ok(kws.includes("徒步"));
	assert.ok(kws.includes("咖啡馆"));
	assert.ok(!kws.includes("我们"));
	assert.ok(kws.includes("周末拍照片"), "按标点切出的 2–8 字短语保留");
	assert.deepEqual(extractInterestKeywords(texts), kws, "同输入结果一致");
	assert.ok(kws.length <= 40);

	const many = Array.from({ length: 60 }, (_, i) => `关键词${String.fromCharCode(0x4e00 + i)}${String.fromCharCode(0x4e00 + i + 1)}`).join(" ");
	const capped = extractInterestKeywords([many]);
	assert.equal(capped.length, 40);
});

test("本地生成：四类卡片标题/摘要/理由非空、确定性、符合模板与长度上限", () => {
	const keywords = ["咖啡", "周报", "整理"];
	const memory = candidate("memory");
	const conv = candidate("conversation");
	const step = candidate("agent");
	const report = candidate("agent", {
		sourceRef: "ticket:T1#report:0",
		dedupeKey: "ticket:T1#report:0",
		detail: "任务完成：已整理 3 个文件",
		agentSubkind: "report",
		importance: 0.8,
	});
	const news = candidate("news");
	const newsNoKw = candidate("news", { title: "与兴趣无关的资讯", detail: "摘要", newsReason: "" });
	const newsNoReason = candidate("news", { title: "纯标题资讯", detail: "", newsReason: "" });

	for (const item of [memory, conv, step, report, news, newsNoKw, newsNoReason]) {
		const card = localCardFor(item, keywords);
		assert.ok(card.title.trim().length > 0);
		assert.ok(card.summary.trim().length > 0);
		assert.ok(card.reason.trim().length > 0);
		assert.ok(Array.from(card.title).length <= 48);
		assert.ok(Array.from(card.summary).length <= 220);
		assert.ok(Array.from(card.reason).length <= 120);
		assert.ok(card.tags.length <= 5);
		for (const tag of card.tags) assert.ok(Array.from(tag).length <= 16);
		assert.deepEqual(localCardFor(item, keywords), card, "同输入结果完全相同");
	}

	const memCard = localCardFor(memory, keywords);
	assert.equal(memCard.title, "喜欢手冲咖啡，每周买豆子");
	assert.ok(memCard.summary.includes("喜欢手冲咖啡"));
	assert.equal(memCard.reason, "你提过偏好：咖啡");
	assert.ok(memCard.tags.includes("偏好"));
	assert.equal(memCard.link, null);

	const convCard = localCardFor(conv, keywords);
	assert.ok(convCard.title.startsWith("会话「"));
	assert.ok(convCard.summary.startsWith("最近聊过："));
	assert.equal(convCard.reason, "和你在意的「周报」有关");

	const stepCard = localCardFor(step, keywords);
	assert.ok(stepCard.title.startsWith("电脑上发现："));
	assert.equal(stepCard.reason, "来自你在电脑上的任务「整理资料」");
	assert.deepEqual(stepCard.tags, ["电脑活动", "任务"]);

	const reportCard = localCardFor(report, keywords);
	assert.ok(reportCard.title.startsWith("任务完成："));
	assert.equal(reportCard.reason, "你在电脑上派的那件事有了结果");
	assert.ok(reportCard.tags.includes("任务"));

	const newsCard = localCardFor(news, keywords);
	assert.equal(newsCard.reason, "今日 AI 精选：重要更新", "未命中兴趣词时用 AIHOT 自带推荐理由");
	assert.ok(newsCard.tags.includes("资讯"));
	assert.ok(newsCard.tags.includes("ai"));
	assert.ok(newsCard.tags.includes("机器之心"));
	assert.equal(newsCard.link, "https://example.com/a1");

	const kwNews = localCardFor(candidate("news", { title: "咖啡行业新资讯" }), keywords);
	assert.equal(kwNews.reason, "和你关注的「咖啡」有关");
	const reasonNews = localCardFor(newsNoKw, keywords);
	assert.equal(reasonNews.reason, "今天的 AI 资讯精选");
	const noReason = localCardFor(newsNoReason, keywords);
	assert.equal(noReason.reason, "今天的 AI 资讯精选");

	const long = candidate("memory", {
		detail: "很".repeat(300),
		title: "标题".repeat(40),
		memoryKind: "fact",
	});
	const longCard = localCardFor(long, []);
	assert.ok(Array.from(longCard.title).length <= 48);
	assert.ok(Array.from(longCard.summary).length <= 220);
	assert.ok(Array.from(longCard.reason).length <= 120);
});

test("候选预处理：已有去重键 / 不感兴趣抑制 / 同源留新 / 近似标题 / 每类与总数上限", () => {
	const now = NOW;
	const existing = new Set(["memory:exists"]);
	const suppressedRefs = new Set(["memory:sup"]);
	const suppressedKeys = new Set(["memory:supkey"]);
	const list: FeedCandidate[] = [
		candidate("memory", { sourceRef: "memory:exists", dedupeKey: "memory:exists" }),
		candidate("memory", { sourceRef: "memory:sup", dedupeKey: "memory:sup" }),
		candidate("memory", { sourceRef: "memory:supkey", dedupeKey: "memory:supkey" }),
		candidate("memory", {
			sourceRef: "conversation:same",
			dedupeKey: "conversation:same",
			kind: "conversation",
			title: "旧标题",
			publishedAt: "2026-12-15T00:00:00.000Z",
		}),
		candidate("memory", {
			sourceRef: "conversation:same",
			dedupeKey: "conversation:same",
			kind: "conversation",
			title: "新标题",
			publishedAt: "2026-12-16T00:00:00.000Z",
		}),
		candidate("news", { sourceRef: "aihot:1", dedupeKey: "news:aihot:1", title: "人工智能芯片新进展" }),
		candidate("news", { sourceRef: "aihot:2", dedupeKey: "news:aihot:2", title: "人工智能芯片新进展！" }),
	];
	const result = prepareCandidates(list, {
		keywords: [],
		now,
		maxItems: 24,
		existingDedupeKeys: existing,
		suppressedSourceRefs: suppressedRefs,
		suppressedDedupeKeys: suppressedKeys,
	});
	const keptKeys = result.selected.map((item) => item.dedupeKey);
	assert.ok(!keptKeys.includes("memory:exists"));
	assert.ok(!keptKeys.includes("memory:sup"));
	assert.ok(!keptKeys.includes("memory:supkey"));
	assert.ok(keptKeys.includes("conversation:same"));
	assert.equal(result.selected.find((item) => item.dedupeKey === "conversation:same")!.title, "新标题");
	assert.equal(result.selected.filter((item) => item.dedupeKey.includes("aihot")).length, 1, "近似标题去重只留一条");

	const memories = Array.from({ length: 13 }, (_, i) =>
		candidate("memory", {
			sourceRef: `memory:m${i}`,
			dedupeKey: `memory:m${i}`,
			title: `记忆主题${i}号`,
			detail: `不同于其他条目的详细内容 ${i} 号`,
		}),
	);
	const newsItems = Array.from({ length: 14 }, (_, i) =>
		candidate("news", {
			sourceRef: `aihot:n${i}`,
			dedupeKey: `news:aihot:${i}`,
			title: `资讯标题${i}号内容`,
			detail: `资讯详细内容 ${i}`,
		}),
	);
	const convs = Array.from({ length: 8 }, (_, i) =>
		candidate("conversation", {
			sourceRef: `conversation:c${i}`,
			dedupeKey: `conversation:c${i}`,
			title: `会话标题${i}号内容`,
			detail: `会话详细内容 ${i}`,
		}),
	);
	const agents = Array.from({ length: 8 }, (_, i) =>
		candidate("agent", {
			sourceRef: `ticket:T${i}#step:0`,
			dedupeKey: `ticket:T${i}#step:abc${i}`,
			title: `发现标题${i}号内容`,
			detail: `发现详细内容 ${i}`,
		}),
	);
	const capped = prepareCandidates([...memories, ...newsItems, ...convs, ...agents], {
		keywords: [],
		now,
		maxItems: 24,
	});
	assert.equal(capped.selected.length, 24, "总数截到 24");
	assert.ok(capped.selected.filter((item) => item.kind === "memory").length <= 10);
	assert.ok(capped.selected.filter((item) => item.kind === "news").length > 12, "资讯优先占位，超过旧 12 条上限");
	assert.ok(capped.selected.filter((item) => item.kind === "news").length <= 20);
	assert.ok(capped.selected.filter((item) => item.kind === "conversation").length <= 6);
	assert.ok(capped.selected.filter((item) => item.kind === "agent").length <= 6);
});

test("LLM 输出解析：容忍 code fence、拒绝非法 ref / 空字段、同一 ref 只留第一条、清洗 tags", () => {
	const raw = [
		"```json",
		JSON.stringify({
			items: [
				{ ref: "c1", title: "标题一", summary: "摘要一", reason: "理由一", tags: ["A", "A", " ", "很长很长很长很长很长的标签名啊啊啊", "B", "C", "D"] },
				{ ref: "c1", title: "重复 ref", summary: "x", reason: "y", tags: [] },
				{ ref: "c999", title: "非法 ref", summary: "x", reason: "y", tags: [] },
				{ ref: "c2", title: "", summary: "x", reason: "y", tags: [] },
				{ ref: "c3", title: "标题", summary: "", reason: "y", tags: [] },
				{ ref: "c4", title: "标题", summary: "x", reason: "", tags: [] },
			],
		}),
		"```",
	].join("\n");
	const parsed = parseFeedLlmOutput(raw, new Set(["c1", "c2", "c3", "c4"]));
	assert.equal(parsed?.length, 1);
	assert.equal(parsed![0]!.ref, "c1");
	assert.equal(parsed![0]!.title, "标题一");
	assert.ok(parsed![0]!.tags.length <= 5);
	assert.equal(new Set(parsed![0]!.tags).size, parsed![0]!.tags.length);
	for (const tag of parsed![0]!.tags) assert.ok(Array.from(tag).length <= 16);

	assert.equal(parseFeedLlmOutput("不是 JSON", new Set(["c1"])), null);
	assert.deepEqual(parseFeedLlmOutput("[]", new Set(["c1"])), []);
	for (let i = 0; i < 20; i += 1) {
		const entries = Array.from({ length: 20 }, (_, j) => ({ ref: `c${j}`, title: `t${j}`, summary: "s", reason: "r", tags: [] }));
		const many = parseFeedLlmOutput(JSON.stringify({ items: entries }), new Set(Array.from({ length: 20 }, (_, j) => `c${j}`)));
		assert.equal(many?.length, 12, "最多 12 条");
		break;
	}
});

test("刷新：无可用模型 / faux 走全量本地确定性生成，四类各出一张且日志不含内容", async () => {
	const candidates = [
		candidate("memory"),
		candidate("conversation"),
		candidate("agent"),
		candidate("news"),
	];
	const { store, logs, runtime } = makeRuntime(bundleOf(candidates), NO_LLM);
	const result = await runtime.refresh(false);
	assert.equal(result.ok, true);
	assert.equal(result.added, 4);
	assert.equal(result.skipped, 0);
	assert.equal(result.total, 4);
	assert.equal(result.generatedBy, "local");
	const listed = store.list({ limit: 20, includeDisliked: true });
	assert.equal(listed.total, 4);
	const views = listed.rows.map((row) => row);
	assert.ok(views.every((row) => row.generator === "local"));
	assert.ok(views.every((row) => row.title && row.summary && row.reason));
	assert.ok(views.every((row) => /^[0-9a-f-]{36}$/.test(row.id)));
	const newsRow = listed.rows.find((row) => row.kind === "news")!;
	assert.equal(newsRow.link, "https://example.com/a1");
	assert.match(logs.join("\n"), /\[feed\] refresh ok added=4 skipped=0 llm=off durationMs=\d+/);
	assert.ok(!logs.join("\n").includes("喜欢手冲咖啡"), "日志不含标题 / 正文");
	assert.ok(!logs.join("\n").includes("example.com"));
});

test("刷新：LLM 输入带动态版块说明、长期画像与近期记忆（未保存用默认，保存后用存储值），system 声明优先遵循", async () => {
	const captures: Array<{ system: string; user: string }> = [];
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			captures.push({ system: input.system, user: input.user });
			const parsed = JSON.parse(input.user) as {
				candidates: Array<{ ref: string; kind: string }>;
			};
			const mem = parsed.candidates.find((c) => c.kind === "memory")!;
			return JSON.stringify({
				items: [{ ref: mem.ref, title: "标题", summary: "摘要", reason: "理由", tags: ["记忆"] }],
			});
		},
	};

	// 未保存过：使用默认说明，且原有兴趣关键词仍在前面、说明关键词有上限
	const first = makeRuntime(bundleOf([candidate("memory")], "长期画像：关注自建工具与 UI 设计"), llm);
	await first.runtime.refresh(true);
	assert.equal(captures.length, 1);
	const firstUser = JSON.parse(captures[0]!.user) as {
		instruction: string;
		profile: string;
		recentMemories: string[];
		interests: string[];
		candidates: unknown[];
	};
	assert.equal(firstUser.instruction, DEFAULT_FEED_INSTRUCTION);
	assert.equal(firstUser.profile, "长期画像：关注自建工具与 UI 设计");
	assert.ok(firstUser.recentMemories.some((line) => line.includes("喜欢手冲咖啡")), "近期记忆摘要进入模型输入");
	assert.ok(
		firstUser.interests.some((keyword) => keyword.includes("咖啡")),
		"原有兴趣关键词不丢",
	);
	assert.ok(firstUser.interests.length <= 48, "40 个原有词 + 最多 8 个说明词");
	assert.ok(captures[0]!.system.includes("instruction"), "system 规则应提到 instruction");
	assert.ok(captures[0]!.system.includes("优先遵循"));
	assert.ok(captures[0]!.system.includes("profile"), "system 规则应提到长期画像");
	assert.ok(captures[0]!.system.includes("宁缺毋滥"), "system 规则声明不相关就不选");
	assert.ok(captures[0]!.system.includes("只输出 JSON"));

	// 保存过：使用存储值
	const custom = "优先展示 摄影 与 徒步 的内容";
	const second = makeRuntime(bundleOf([candidate("memory")]), llm);
	second.store.setInstruction(custom, NOW.toISOString());
	await second.runtime.refresh(true);
	assert.equal(captures.length, 2);
	const secondUser = JSON.parse(captures[1]!.user) as { instruction: string };
	assert.equal(secondUser.instruction, custom);
	assert.equal(second.store.getInstruction()?.instruction, custom);
});

test("刷新：本地降级时说明关键词参与打分/命中，日志不输出说明正文", async () => {
	const store = tempStore();
	store.setInstruction("机密说明 优先关注 摄影 与 徒步", NOW.toISOString());
	const photo = candidate("news", {
		sourceRef: "aihot:photo",
		dedupeKey: "news:aihot:photo",
		title: "摄影器材评测",
		detail: "全新相机体验",
		newsReason: "",
		category: "tech",
		sourceName: "相机杂志",
	});
	const weather = candidate("news", {
		sourceRef: "aihot:weather",
		dedupeKey: "news:aihot:weather",
		title: "城市天气变化",
		detail: "今天多云转晴",
		newsReason: "",
		category: "life",
		sourceName: "天气台",
	});
	const logs: string[] = [];
	const runtime = createFeedRuntime({
		store,
		env: { ...DEFAULT_ENV },
		now: () => NOW,
		log: (line) => logs.push(line),
		collect: async () => bundleOf([photo, weather], ""),
		llm: NO_LLM,
	});
	const result = await runtime.refresh(true);
	assert.equal(result.generatedBy, "local");
	const rows = store.list({ limit: 20 }).rows;
	const photoRow = rows.find((row) => row.dedupe_key === "news:aihot:photo")!;
	const weatherRow = rows.find((row) => row.dedupe_key === "news:aihot:weather")!;
	assert.ok(photoRow.rank_score > weatherRow.rank_score, "命中说明关键词的候选分更高");
	assert.equal(photoRow.reason, "和你关注的「摄影」有关");
	assert.equal(weatherRow.reason, "今天的 AI 资讯精选");
	const logText = logs.join("\n");
	assert.ok(!logText.includes("机密说明"), "日志不输出说明正文");
	assert.ok(!logText.includes("摄影"), "日志不输出说明关键词 / 候选正文");
});

test("刷新：LLM 成功使用模型文案，非法 ref / 空字段丢弃，链接只取候选", async () => {
	const memory = candidate("memory", { sourceRef: "memory:m1", dedupeKey: "memory:m1" });
	const news = candidate("news", { sourceRef: "aihot:n1", dedupeKey: "news:aihot:n1", link: "https://example.com/real" });
	let capturedUser = "";
	let capturedSystem = "";
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			capturedSystem = input.system;
			capturedUser = input.user;
			const parsed = JSON.parse(input.user) as {
				interests: string[];
				candidates: Array<{ ref: string; kind: string }>;
			};
			const memRef = parsed.candidates.find((c) => c.kind === "memory")!.ref;
			const newsRef = parsed.candidates.find((c) => c.kind === "news")!.ref;
			return [
				"```json",
				JSON.stringify({
					items: [
						{
							ref: memRef,
							title: "模型标题：咖啡",
							summary: "模型摘要：喜欢手冲咖啡。",
							reason: "模型理由：和你提过偏好有关",
							tags: ["咖啡", "咖啡", "  超长标签超过十六个字符啊啊啊啊  "],
						},
						{
							ref: newsRef,
							title: "模型资讯标题",
							summary: "模型资讯摘要",
							reason: "和你关注的咖啡有关",
							tags: ["资讯"],
							link: "https://evil.example.com/fake",
						},
						{ ref: "c999", title: "非法", summary: "非法", reason: "非法", tags: [] },
						{ ref: memRef, title: "重复", summary: "重复", reason: "重复", tags: [] },
						{ ref: newsRef, title: "", summary: "空标题", reason: "x", tags: [] },
					],
				}),
				"```",
			].join("\n");
		},
	};
	const { store, logs, runtime } = makeRuntime(bundleOf([memory, news], "咖啡"), llm);
	const result = await runtime.refresh(false);
	assert.equal(result.added, 2);
	assert.equal(result.generatedBy, "llm");
	assert.ok(capturedSystem.includes("只输出 JSON"));
	const userJson = JSON.parse(capturedUser) as {
		interests: string[];
		candidates: Array<{ ref: string; kind: string; detail: string }>;
	};
	assert.ok(Array.isArray(userJson.interests));
	assert.equal(userJson.candidates.length, 2);
	assert.ok(userJson.candidates.every((c) => c.detail.length <= 240));

	const rows = store.list({ limit: 20 }).rows;
	const memRow = rows.find((row) => row.kind === "memory")!;
	assert.equal(memRow.generator, "llm");
	assert.equal(memRow.title, "模型标题：咖啡");
	assert.equal(memRow.summary, "模型摘要：喜欢手冲咖啡。");
	assert.equal(memRow.reason, "模型理由：和你提过偏好有关");
	const tags: string[] = JSON.parse(memRow.tags_json);
	assert.equal(new Set(tags).size, tags.length);
	assert.ok(tags.length <= 5);
	for (const tag of tags) assert.ok(Array.from(tag).length <= 16);
	const newsRow = rows.find((row) => row.kind === "news")!;
	assert.equal(newsRow.generator, "llm");
	assert.equal(newsRow.link, "https://example.com/real", "模型不能改链接");
	assert.match(logs.join("\n"), /llm=ok/);
});

test("刷新：资讯卡 sourceName 独立落库、LLM 标签不覆盖来源名，本地降级同样写入", async () => {
	const fullName = "TechCrunch：AI（RSS 与官方博客聚合来源完整名称）";
	const news = candidate("news", {
		sourceRef: "aihot:src1",
		dedupeKey: "news:aihot:src1",
		sourceName: fullName,
		tags: ["资讯", "旧来源片段"],
	});
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			const parsed = JSON.parse(input.user) as { candidates: Array<{ ref: string; kind: string }> };
			const ref = parsed.candidates.find((c) => c.kind === "news")!.ref;
			return JSON.stringify({
				items: [
					{
						ref,
						title: "模型资讯标题",
						summary: "模型资讯摘要",
						reason: "模型理由",
						tags: ["AI芯片", "Nvidia", "出口管制", "行业资讯"],
					},
				],
			});
		},
	};
	const { store, runtime } = makeRuntime(bundleOf([news]), llm);
	const result = await runtime.refresh(true);
	assert.equal(result.added, 1);
	const llmRow = store.getByDedupeKey("news:aihot:src1")!;
	assert.equal(llmRow.source_name, fullName, "来源名取候选 sourceName");
	const llmView = feedItemView(llmRow);
	assert.equal(llmView.sourceName, fullName);
	assert.deepEqual(llmView.tags, ["AI芯片", "Nvidia", "出口管制", "行业资讯"]);
	assert.ok(!JSON.parse(llmRow.tags_json).includes(fullName), "模型标签不冒充来源名");

	const localNews = candidate("news", {
		sourceRef: "aihot:src2",
		dedupeKey: "news:aihot:src2",
		sourceName: "机器之心（完整来源名示例）",
	});
	const local = makeRuntime(bundleOf([localNews]), NO_LLM);
	await local.runtime.refresh(true);
	const localRow = local.store.getByDedupeKey("news:aihot:src2")!;
	assert.equal(localRow.source_name, "机器之心（完整来源名示例）");
	assert.equal(feedItemView(localRow).sourceName, "机器之心（完整来源名示例）");

	const mem = candidate("memory", { sourceRef: "memory:src", dedupeKey: "memory:src" });
	const memRun = makeRuntime(bundleOf([mem]), NO_LLM);
	await memRun.runtime.refresh(true);
	assert.equal(memRun.store.getByDedupeKey("memory:src")!.source_name, null, "非资讯不写 sourceName");
});

test("刷新：资讯 category 独立落库、LLM 标签不覆盖分类，本地降级同样写入，非资讯为空", async () => {
	const news = candidate("news", {
		sourceRef: "aihot:cat-llm",
		dedupeKey: "news:aihot:cat-llm",
		category: "ai-models",
		sourceName: "机器之心",
		tags: ["资讯", "旧标签"],
	});
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			const parsed = JSON.parse(input.user) as { candidates: Array<{ ref: string; kind: string }> };
			const ref = parsed.candidates.find((c) => c.kind === "news")!.ref;
			return JSON.stringify({
				items: [
					{
						ref,
						title: "模型资讯标题",
						summary: "模型资讯摘要",
						reason: "模型理由",
						tags: ["industry", "AI芯片", "Nvidia"],
					},
				],
			});
		},
	};
	const { store: llmStore, runtime: llmRuntime } = makeRuntime(bundleOf([news]), llm);
	await llmRuntime.refresh(true);
	const llmRow = llmStore.getByDedupeKey("news:aihot:cat-llm")!;
	assert.equal(llmRow.category, "ai-models", "分类取候选 category");
	assert.equal(feedItemView(llmRow).category, "ai-models");
	assert.deepEqual(JSON.parse(llmRow.tags_json), ["industry", "AI芯片", "Nvidia"]);
	assert.ok(!JSON.parse(llmRow.tags_json).includes("ai-models"), "模型标签不参与分类字段");

	const localNews = candidate("news", {
		sourceRef: "aihot:cat-local",
		dedupeKey: "news:aihot:cat-local",
		category: "paper",
	});
	const { store: localStore, runtime: localRuntime } = makeRuntime(bundleOf([localNews]), NO_LLM);
	await localRuntime.refresh(true);
	assert.equal(localStore.getByDedupeKey("news:aihot:cat-local")!.category, "paper");
	assert.equal(feedItemView(localStore.getByDedupeKey("news:aihot:cat-local")!).category, "paper");

	const noCategory = candidate("news", {
		sourceRef: "aihot:cat-none",
		dedupeKey: "news:aihot:cat-none",
	});
	delete noCategory.category;
	const noCatRun = makeRuntime(bundleOf([noCategory]), NO_LLM);
	await noCatRun.runtime.refresh(true);
	const noCatRow = noCatRun.store.getByDedupeKey("news:aihot:cat-none")!;
	assert.equal(noCatRow.category, null, "候选无 category 落 NULL");
	assert.equal(feedItemView(noCatRow).category, null);

	const mem = candidate("memory", {
		sourceRef: "memory:cat",
		dedupeKey: "memory:cat",
		category: "industry",
	});
	const memRun = makeRuntime(bundleOf([mem]), NO_LLM);
	await memRun.runtime.refresh(true);
	const memRow = memRun.store.getByDedupeKey("memory:cat")!;
	assert.equal(memRow.category, null, "非资讯不写 category");
	assert.equal(feedItemView(memRow).category, null);
});

test("刷新：LLM 正常返回只选部分类别时，其余类别不本地补位（模型未选即不推）", async () => {
	const candidates = [
		candidate("memory"),
		candidate("conversation"),
		candidate("agent"),
		candidate("news"),
	];
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			const parsed = JSON.parse(input.user) as { candidates: Array<{ ref: string; kind: string }> };
			const memRef = parsed.candidates.find((c) => c.kind === "memory")!.ref;
			return JSON.stringify({
				items: [{ ref: memRef, title: "模型记忆卡", summary: "模型摘要", reason: "模型理由", tags: ["记忆"] }],
			});
		},
	};
	const { store, runtime } = makeRuntime(bundleOf(candidates), llm);
	const result = await runtime.refresh(false);
	assert.equal(result.added, 1);
	assert.equal(result.skipped, 3);
	assert.equal(result.generatedBy, "llm");
	const rows = store.list({ limit: 20 }).rows;
	assert.equal(rows.length, 1);
	assert.equal(rows[0]!.kind, "memory");
	assert.equal(rows[0]!.generator, "llm");
	assert.equal(rows[0]!.title, "模型记忆卡");
	assert.equal(store.getByDedupeKey("news:aihot:default"), null, "模型没选的资讯不本地补位");
});

test("刷新：LLM 不可解析 / 抛错 / 超时均降级为本地生成，不崩不空转", async () => {
	for (const [name, complete] of [
		["non-json", async () => "这不是 JSON {oops"],
		["throw", async () => { throw new Error("upstream failed secret"); }],
		["empty", async () => ""],
		["hang", () => new Promise<string | null>(() => undefined)],
	] as Array<[string, (input: unknown) => Promise<string | null>]>) {
		const candidates = [candidate("memory"), candidate("news")];
		const { store, logs, runtime } = makeRuntime(bundleOf(candidates), {
			available: async () => true,
			complete: complete as FeedLlmDeps["complete"],
		}, { FEED_LLM_TIMEOUT_MS: "30" });
		const started = Date.now();
		const result = await runtime.refresh(false);
		assert.equal(result.generatedBy, "local", `${name} 应降级本地`);
		assert.equal(result.added, 2, `${name} 不应空转`);
		assert.ok(Date.now() - started < 1500, `${name} 不应挂住`);
		const rows = store.list({ limit: 20 }).rows;
		assert.ok(rows.every((row) => row.generator === "local"));
		assert.match(logs.join("\n"), /llm=fail/);
		assert.ok(!logs.join("\n").includes("upstream failed secret"), `${name} 日志不写原始错误`);
	}
});

test("刷新：去重键不重复入库、不覆盖已有反馈；不感兴趣默认只屏蔽这条、关掉反馈信号才同源硬屏蔽", async () => {
	const m1 = candidate("memory", { sourceRef: "memory:m1", dedupeKey: "memory:m1", title: "第一张" });
	const m2 = candidate("memory", { sourceRef: "memory:m2", dedupeKey: "memory:m2", title: "第二张", detail: "另一条不同内容" });
	const { store, runtime } = makeRuntime(bundleOf([m1, m2]), NO_LLM);
	const first = await runtime.refresh(false);
	assert.equal(first.added, 2);
	assert.equal(first.skipped, 0);
	const row1 = store.getByDedupeKey("memory:m1")!;
	const titleBefore = row1.title;
	store.setFeedback(row1.id, "like", NOW.toISOString());

	const second = await runtime.refresh(true);
	assert.equal(second.added, 0);
	assert.equal(second.skipped, 2);
	assert.equal(store.countAll(), 2);
	const after = store.getByDedupeKey("memory:m1")!;
	assert.equal(after.feedback, "like", "重复刷新不能覆盖已有反馈");
	assert.equal(after.title, titleBefore, "重复刷新不覆盖已有卡片");

	// 不感兴趣（默认反馈信号开）：只屏蔽被踩的那条，同来源的新候选照常入库（改为亲和度降权）
	const dislikedSeed = (target: FeedStore): string =>
		target.insertItem(
			{
				kind: "memory",
				category: null,
				dedupeKey: "seed:old-key",
				title: "被踩过的旧卡",
				summary: "旧摘要",
				reason: "旧理由",
				tags: [],
				link: null,
				sourceRef: "memory:suppressed",
				sourceName: null,
				publishedAt: RECENT,
				rankScore: 0.1,
				generator: "local",
			},
			NOW.toISOString(),
		)!;
	const sameSourceCandidate = candidate("memory", {
		sourceRef: "memory:suppressed",
		dedupeKey: "memory:suppressed",
		title: "同源新候选",
		detail: "新的内容不同",
	});

	const storeA = tempStore();
	const seedA = dislikedSeed(storeA);
	storeA.setFeedback(seedA, "dislike", NOW.toISOString());
	const runA = makeRuntime(bundleOf([sameSourceCandidate]), NO_LLM, {}, storeA);
	const resultA = await runA.runtime.refresh(true);
	assert.equal(resultA.added, 1, "默认只屏蔽被踩的那条，同来源新候选仍可入库");
	assert.ok(storeA.getByDedupeKey("memory:suppressed"));

	// 关掉反馈信号：回到 2026-12-23 之前的同源硬屏蔽，clear 后恢复
	const storeB = tempStore();
	const seedB = dislikedSeed(storeB);
	storeB.setFeedback(seedB, "dislike", NOW.toISOString());
	const runB = makeRuntime(
		bundleOf([sameSourceCandidate]),
		NO_LLM,
		{ FEED_FEEDBACK_SIGNAL: "false" },
		storeB,
	);
	const resultB = await runB.runtime.refresh(true);
	assert.equal(resultB.added, 0, "关掉反馈信号时同来源被硬屏蔽");
	assert.equal(resultB.skipped, 1);
	assert.equal(storeB.getByDedupeKey("memory:suppressed"), null);

	storeB.setFeedback(seedB, "clear", NOW.toISOString());
	const clearedResult = await runB.runtime.refresh(true);
	assert.equal(clearedResult.added, 1, "clear 后恢复");
	assert.ok(storeB.getByDedupeKey("memory:suppressed"));
});

test("刷新：并发单飞共用一次采集，60 秒内节流返回 throttled，force 放行但仍单飞", async () => {
	let calls = 0;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const logs: string[] = [];
	const store = tempStore();
	const runtime = createFeedRuntime({
		store,
		env: { ...DEFAULT_ENV, FEED_MIN_REFRESH_SECONDS: "60" },
		now: () => NOW,
		log: (line) => logs.push(line),
		collect: async () => {
			calls += 1;
			await gate;
			return bundleOf([candidate("memory")]);
		},
		llm: NO_LLM,
	});
	const p1 = runtime.refresh(false);
	const p2 = runtime.refresh(true);
	release();
	const [r1, r2] = await Promise.all([p1, p2]);
	assert.equal(calls, 1, "并发两次 refresh 只跑一次流水线");
	assert.deepEqual(r1, r2);
	assert.equal(r1.added, 1);
	assert.equal(r1.generatedBy, "local");

	const throttled = await runtime.refresh(false);
	assert.equal(calls, 1, "节流时不再采集");
	assert.equal(throttled.generatedBy, "throttled");
	assert.equal(throttled.throttled, true);
	assert.equal(throttled.added, 0);
	assert.equal(throttled.total, 1);

	const forced = await runtime.refresh(true);
	assert.equal(calls, 2, "force 绕过节流（单飞仍有效）");
	assert.equal(forced.added, 0, "同 dedupe_key 不重复入库");
});

test("刷新：候选输入有界（资讯优先、≤24 条、≤16000 字、摘要 ≤240），LLM 返回空数组时尊重零条不补位", async () => {
	const many = Array.from({ length: 30 }, (_, i) =>
		candidate(i % 2 === 0 ? "memory" : "news", {
			sourceRef: `${i % 2 === 0 ? "memory" : "aihot"}:${i}`,
			dedupeKey: `${i % 2 === 0 ? "memory" : "news:aihot"}:${i}`,
			title: `独特主题${i}号`,
			detail: `详细内容 ${i} ${"长".repeat(260)}`,
		}),
	);
	let captured = "";
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			captured = input.user;
			return JSON.stringify({ items: [] });
		},
	};
	const { runtime, store } = makeRuntime(bundleOf(many), llm);
	const result = await runtime.refresh(false);
	const userJson = JSON.parse(captured) as {
		interests: string[];
		candidates: Array<{ detail: string; kind: string }>;
	};
	assert.ok(userJson.candidates.length <= 24);
	assert.ok(captured.length <= 16_000);
	assert.ok(userJson.candidates.every((c) => c.detail.length <= 240));
	assert.equal(
		userJson.candidates.filter((c) => c.kind === "news").length,
		15,
		"15 条资讯全部进入模型输入，不被内部记忆候选挤掉",
	);
	assert.equal(result.generatedBy, "llm", "模型正常返回零条时由模型评审结果决定");
	assert.equal(result.added, 0, "模型返回空数组时不本地补位");
	assert.equal(store.countAll(), 0);

	const empty = makeRuntime(bundleOf([], ""), NO_LLM);
	const emptyResult = await empty.runtime.refresh(false);
	assert.equal(emptyResult.added, 0);
	assert.equal(emptyResult.total, 0);
	assert.equal(empty.store.countAll(), 0, "无候选不插入占位卡片");
});

test("刷新：模型未选中的资讯记入跳过表，不反复送模型；画像或动态版块说明变化后重新评估", async () => {
	const newsA = candidate("news", {
		sourceRef: "aihot:a",
		dedupeKey: "news:aihot:a",
		title: "Agent 记忆新工具发布",
		detail: "开源 Agent 长期记忆方案",
	});
	const newsB = candidate("news", {
		sourceRef: "aihot:b",
		dedupeKey: "news:aihot:b",
		title: "消费品牌融资消息",
		detail: "某消费品牌完成新融资",
	});
	let calls = 0;
	let pickedTitle = "Agent 记忆新工具发布";
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			calls += 1;
			const parsed = JSON.parse(input.user) as {
				candidates: Array<{ ref: string; title: string; kind: string }>;
			};
			const hit = parsed.candidates.find((c) => c.kind === "news" && c.title === pickedTitle);
			return JSON.stringify({
				items: hit
					? [{ ref: hit.ref, title: hit.title, summary: "摘要", reason: "匹配画像", tags: ["Agent"] }]
					: [],
			});
		},
	};
	const bundle = bundleOf([newsA, newsB], "长期关注 Agent 记忆与编程工具");
	const { store, runtime } = makeRuntime(bundle, llm);
	const first = await runtime.refresh(false);
	assert.equal(first.added, 1);
	assert.equal(first.skipped, 1);
	assert.equal(calls, 1);
	assert.equal(store.getByDedupeKey("news:aihot:a")?.title, "Agent 记忆新工具发布");
	assert.equal(store.getByDedupeKey("news:aihot:b"), null, "未选中的资讯不落库");

	// 同一份画像与说明：被淘汰的 B 不再送模型，其他都没新候选，不再调用模型
	const second = await runtime.refresh(true);
	assert.equal(second.added, 0);
	assert.equal(calls, 1, "已评估但未入选的资讯不重复送模型");

	// 改了动态版块说明：指纹变化，B 重新获得评估机会
	store.setInstruction("这次放宽到消费与商业新闻", NOW.toISOString());
	pickedTitle = "消费品牌融资消息";
	const third = await runtime.refresh(true);
	assert.equal(calls, 2, "说明变化后跳过记录失效，重新评估");
	assert.equal(third.added, 1);
	assert.equal(store.getByDedupeKey("news:aihot:b")?.title, "消费品牌融资消息");
});

test("刷新：每次刷新后按保留期清理旧卡（未点赞才删）", async () => {
	const store = tempStore();
	const old = "2026-11-01T00:00:00.000Z";
	const oldId = store.insertItem(
		{
			kind: "memory",
			category: null,
			dedupeKey: "memory:old",
			title: "过期未点赞",
			summary: "摘要",
			reason: "理由",
			tags: [],
			link: null,
			sourceRef: "memory:old",
			sourceName: null,
			publishedAt: old,
			rankScore: 0.9,
			generator: "local",
		},
		old,
	)!;
	const oldLikedId = store.insertItem(
		{
			kind: "memory",
			category: null,
			dedupeKey: "memory:old-liked",
			title: "过期但点赞",
			summary: "摘要",
			reason: "理由",
			tags: [],
			link: null,
			sourceRef: "memory:old-liked",
			sourceName: null,
			publishedAt: old,
			rankScore: 0.5,
			generator: "local",
		},
		old,
	)!;
	store.setFeedback(oldLikedId, "like", old);

	const { runtime } = makeRuntime(bundleOf([], ""), NO_LLM, { FEED_RETENTION_DAYS: "30" }, store);
	await runtime.refresh(true);
	assert.ok(!store.getById(oldId), "超保留期未点赞被清理");
	assert.ok(store.getById(oldLikedId), "点赞保留");
});

test("日志红线（端到端采集+降级）：不含标题/摘要/正文/工具输出/密钥/完整 URL", async () => {
	const now = NOW;
	const memoryRecord: MemoryRecord = {
		id: "mem-secret",
		kind: "preference",
		scope: "global",
		content: "秘密记忆内容 sk-secret1234567890 Bearer xxxxxxxxxxxx 访问 https://secret.example.com/v1/x?token=abc",
		importance: 0.9,
		veracity: "stated",
		source: "user",
		createdAt: RECENT,
		validUntil: null,
		supersededBy: null,
		recallCount: 0,
		lastRecalledAt: null,
	};
	const chat: ChatIndexEntry = {
		conversationId: "c-secret",
		createdAt: Date.parse(RECENT),
		lastAt: Date.parse(RECENT),
		firstText: "私密对话句子 token=abc 不应进日志",
		turns: 3,
		chatKind: "chief",
	};
	const task: TaskChatDetail = {
		conversationId: "task-T-secret",
		ticketId: "T-secret",
		title: "机密任务标题",
		status: "done",
		canceled: false,
		lastAt: Date.parse(RECENT),
		dispatchedBy: "chief",
		dispatchedByName: null,
		hostConversationId: null,
		firstText: "机密任务标题",
		createdAt: Date.parse(RECENT),
		ticketCreatedAt: Date.parse(RECENT),
		execution: {
			status: "done",
			error: null,
			lastAction: null,
			lastHeartbeat: null,
			waitingOn: null,
			groupId: null,
			parentConversationId: null,
			productDirs: [],
		},
	};
	const messages: TranscriptMessage[] = [
		{
			role: "assistant",
			text: "",
			at: Date.parse(RECENT),
			steps: [
				{
					name: "grep",
					ok: true,
					output: "工具输出含 Bash 绝对路径 C:\\Users\\alice\\secret.txt 与密钥 sk-tool1234567890",
				},
			],
		},
		{
			role: "assistant",
			text: "汇报私密内容 Bearer zzzzzzzzzzzz https://internal.example.com/path?token=abc",
			at: Date.parse(RECENT),
		},
	];
	let abortSignalSeen = false;
	const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const url = String(input);
		assert.ok(url.includes("aihot.secret.example.test"), "请求应发到测试注入源");
		void init;
		return {
			ok: true,
			status: 200,
			json: async () => ({
				items: [
					{
						id: "news-secret",
						title: "机密资讯标题",
						summary: "机密资讯摘要访问 https://example.com/secret/path?token=abc",
						reason: "机密推荐理由",
						source: { name: "来源名" },
						links: {
							aihot: "https://aihot.secret.example.test/items/1",
							original: "https://example.com/original?token=abc",
						},
						publishedAt: RECENT,
						category: "ai",
						score: 80,
						selected: true,
					},
				],
			}),
		} as Response;
	}) as typeof fetch;
	void abortSignalSeen;

	const store = tempStore();
	const logs: string[] = [];
	const sources: FeedSourceDeps = {
		memoryEnabled: () => true,
		memoryEngine: {
			browse() {
				return { items: [memoryRecord], total: 1 };
			},
		} as unknown as MemoryEngine,
		listChats: async () => [chat],
		listTaskChatDetails: async () => [task],
		readTaskTranscript: async (): Promise<TaskTranscriptReadResult> => ({
			ok: true,
			store: "main",
			messages,
			tasks: 1,
		}),
		chancellorWorkRoot: () => "/tmp/work",
		fetch: fakeFetch,
		userProfileEnabled: () => true,
		readUserProfile: () => "画像私密内容 sk-profile1234567890",
	};
	const runtime = createFeedRuntime({
		store,
		env: {
			...DEFAULT_ENV,
			FEED_AIHOT_ENABLED: "true",
			FEED_AIHOT_BASE_URL: "https://aihot.secret.example.test",
			FEED_AIHOT_TIMEOUT_MS: "500",
			FEED_AIHOT_CACHE_MINUTES: "10",
		},
		now: () => now,
		log: (line) => logs.push(line),
		sources,
		llm: NO_LLM,
	});
	const result = await runtime.refresh(true);
	assert.ok(result.added >= 4, "四路来源各至少一张");
	const logText = logs.join("\n");
	for (const line of logs) {
		assert.ok(line.startsWith("[feed] "), `日志行需带 [feed] 前缀：${line}`);
	}
	for (const forbidden of [
		"秘密记忆内容",
		"私密对话句子",
		"机密任务标题",
		"汇报私密内容",
		"工具输出含",
		"机密资讯标题",
		"机密资讯摘要",
		"机密推荐理由",
		"sk-secret",
		"sk-tool",
		"sk-profile",
		"Bearer",
		"token=abc",
		"https://",
		"secret.example",
		"/secret/path",
		"C:\\Users\\alice",
	]) {
		assert.ok(!logText.includes(forbidden), `日志不得包含 ${forbidden}`);
	}

	const rows = store.list({ limit: 20 }).rows;
	for (const row of rows) {
		const cardText = `${row.title}\n${row.summary}\n${row.reason}`;
		for (const forbidden of ["sk-secret", "sk-tool", "sk-profile", "Bearer", "token=abc", "C:\\Users\\alice", "https://secret.example.com/v1", "https://example.com/secret/path"]) {
			assert.ok(!cardText.includes(forbidden), `卡片文本不得包含 ${forbidden}`);
		}
	}
});

test("刷新：外部 AIHOT 失败（500 / 超时）时内部来源照常生成卡片，记错误时间且日志无正文", async () => {
	const store = tempStore();
	const logs: string[] = [];
	let fetchCalls = 0;
	const failingFetch = (async () => {
		fetchCalls += 1;
		return { ok: false, status: 500, json: async () => ({}) } as Response;
	}) as typeof fetch;
	const record: MemoryRecord = {
		id: "m-fallback",
		kind: "preference",
		scope: "global",
		content: "喜欢安静的工作环境",
		importance: 0.8,
		veracity: "stated",
		source: "user",
		createdAt: RECENT,
		validUntil: null,
		supersededBy: null,
		recallCount: 0,
		lastRecalledAt: null,
	};
	const runtime = createFeedRuntime({
		store,
		env: {
			...DEFAULT_ENV,
			FEED_AIHOT_ENABLED: "true",
			FEED_AIHOT_BASE_URL: "https://aihot.fail.example",
			FEED_AIHOT_TIMEOUT_MS: "100",
			FEED_AIHOT_CACHE_MINUTES: "10",
		},
		now: () => NOW,
		log: (line) => logs.push(line),
		sources: {
			memoryEnabled: () => true,
			memoryEngine: { browse: () => ({ items: [record], total: 1 }) } as unknown as MemoryEngine,
			listChats: async () => [],
			listTaskChatDetails: async () => [],
			readTaskTranscript: async () => ({ ok: false, reason: "no_ticket", tasks: 0 }),
			userProfileEnabled: () => false,
			fetch: failingFetch,
		},
		llm: NO_LLM,
	});
	const result = await runtime.refresh(true);
	assert.equal(fetchCalls, 1);
	assert.equal(result.added, 1, "外部源失败不应让内部候选空转");
	assert.equal(result.generatedBy, "local");
	assert.ok(store.getByDedupeKey("memory:m-fallback"));
	assert.ok(store.getMeta("last_aihot_error_at"));
	const text = logs.join("\n");
	assert.ok(!text.includes("喜欢安静的工作环境"), "日志不含正文");
	assert.ok(!text.includes("aihot.fail.example"), "日志不含 URL");
});

test("反馈信号：点赞样例进模型输入并加提示词段，无反馈 / clear 后不带（可完全回退）", async () => {
	const store = tempStore();
	const seedId = store.insertItem(
		{
			kind: "news",
			category: "ai-models",
			dedupeKey: "news:aihot:seed",
			title: "被赞的旧资讯",
			summary: "旧摘要",
			reason: "旧理由",
			tags: ["资讯", "Agent"],
			link: null,
			sourceRef: "aihot:seed",
			sourceName: "机器之心",
			publishedAt: RECENT,
			rankScore: 0.5,
			generator: "llm",
		},
		NOW.toISOString(),
	)!;

	let capturedUser = "";
	let capturedSystem = "";
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			capturedUser = input.user;
			capturedSystem = input.system;
			const parsed = JSON.parse(input.user) as {
				candidates: Array<{ ref: string; kind: string }>;
			};
			const ref = parsed.candidates.find((c) => c.kind === "news")?.ref;
			return JSON.stringify({
				items: ref
					? [{ ref, title: "模型标题", summary: "模型摘要", reason: "模型理由", tags: ["Agent"] }]
					: [],
			});
		},
	};
	const freshNews = (suffix: string) =>
		candidate("news", {
			sourceRef: `aihot:${suffix}`,
			dedupeKey: `news:aihot:${suffix}`,
			title: `Agent 记忆工具实测 ${suffix}`,
			detail: "长期记忆方案对比",
			sourceName: "机器之心",
			category: "ai-models",
			tags: ["资讯", "Agent"],
		});

	const cold = makeRuntime(bundleOf([freshNews("cold")]), llm, {}, store);
	await cold.runtime.refresh(true);
	const coldJson = JSON.parse(capturedUser) as Record<string, unknown>;
	assert.ok(!("likedExamples" in coldJson), "无反馈时不带 likedExamples");
	assert.ok(!("dislikedExamples" in coldJson), "无反馈时不带 dislikedExamples");
	assert.ok(!capturedSystem.includes("likedExamples"), "无反馈时提示词不加反馈段");

	store.setFeedback(seedId, "like", NOW.toISOString());
	const warm = makeRuntime(bundleOf([freshNews("warm")]), llm, {}, store);
	await warm.runtime.refresh(true);
	const warmJson = JSON.parse(capturedUser) as { likedExamples?: string[] };
	assert.equal(warmJson.likedExamples?.length, 1, "点赞样例进模型输入");
	assert.ok((warmJson.likedExamples?.[0] ?? "").length <= 120, "样例长度受限");
	assert.ok(capturedSystem.includes("likedExamples"), "有反馈时提示词加反馈段");

	store.setFeedback(seedId, "clear", NOW.toISOString());
	const cleared = makeRuntime(bundleOf([freshNews("cleared")]), llm, {}, store);
	await cleared.runtime.refresh(true);
	const clearedJson = JSON.parse(capturedUser) as Record<string, unknown>;
	assert.ok(!("likedExamples" in clearedJson), "clear 后样例消失");
});

test("反馈信号：亲和度按来源 / 分类 / 标签现算，小样本向中性收缩，零反馈时与现状一致", () => {
	const feedbackRow = (
		feedback: "like" | "dislike",
		sourceName: string,
		category: string | null = "ai-models",
		tags: string[] = ["资讯", "Agent"],
	): FeedFeedbackRow => ({
		id: `${feedback}:${sourceName}`,
		kind: "news",
		category,
		source_name: sourceName,
		tags_json: JSON.stringify(tags),
		title: "历史卡片标题",
		reason: "历史推荐理由",
		feedback,
		feedback_at: NOW.toISOString(),
		updated_at: NOW.toISOString(),
	});

	const liked = {
		kind: "news" as const,
		title: "无关键词",
		detail: "",
		publishedAt: NOW.toISOString(),
		importance: 0.5,
		sourceName: "机器之心",
		category: "ai-models",
		tags: ["Agent"],
	};
	const other = { ...liked, sourceName: "别的来源", category: "industry", tags: ["融资"] };
	const base = rankScoreFor(liked, [], NOW);
	assert.equal(rankScoreFor(other, [], NOW), base, "无反馈时同条件同分");

	const empty = buildFeedbackSignal([], NOW);
	assert.equal(empty.weight, 0);
	assert.equal(empty.fingerprint, "");
	assert.equal(empty.likedExamples.length, 0);
	assert.equal(
		rankScoreFor(liked, [], NOW, { weight: empty.weight, affinityFor: empty.affinityFor }),
		base,
		"零反馈时打分与现状一致",
	);

	const oneLike = buildFeedbackSignal([feedbackRow("like", "机器之心")], NOW);
	assert.ok(oneLike.weight > 0 && oneLike.weight < 0.1, `单条反馈权重未到顶：${oneLike.weight}`);
	const likedScore = rankScoreFor(liked, [], NOW, {
		weight: oneLike.weight,
		affinityFor: oneLike.affinityFor,
	});
	const otherScore = rankScoreFor(other, [], NOW, {
		weight: oneLike.weight,
		affinityFor: oneLike.affinityFor,
	});
	assert.ok(likedScore > otherScore, "赞过的来源得分高于未知来源");
	const affinity = oneLike.affinityFor(liked);
	assert.ok(affinity > 0.5 && affinity < 1, `小样本向中性收缩：${affinity}`);

	const oneDislike = buildFeedbackSignal([feedbackRow("dislike", "机器之心")], NOW);
	assert.ok(oneDislike.affinityFor(liked) < 0.5, "踩过的来源亲和度下降");
	assert.equal(oneDislike.dislikedExamples.length, 1);

	const five = buildFeedbackSignal(
		Array.from({ length: 5 }, (_, i) => feedbackRow("like", `来源${i}`)),
		NOW,
	);
	assert.ok(Math.abs(five.weight - 0.1) < 1e-9, "五条反馈权重到顶");
});

test("反馈信号：点赞后此前未入选的资讯重新评估（跳过表指纹随反馈失效）", async () => {
	const newsA = candidate("news", {
		sourceRef: "aihot:a",
		dedupeKey: "news:aihot:a",
		title: "Agent 记忆新工具发布",
		detail: "开源 Agent 长期记忆方案",
	});
	const newsB = candidate("news", {
		sourceRef: "aihot:b",
		dedupeKey: "news:aihot:b",
		title: "消费品牌融资消息",
		detail: "某消费品牌完成新融资",
	});
	let calls = 0;
	let pickedTitle = "Agent 记忆新工具发布";
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			calls += 1;
			const parsed = JSON.parse(input.user) as {
				candidates: Array<{ ref: string; title: string; kind: string }>;
			};
			const hit = parsed.candidates.find((c) => c.kind === "news" && c.title === pickedTitle);
			return JSON.stringify({
				items: hit
					? [{ ref: hit.ref, title: hit.title, summary: "摘要", reason: "匹配画像", tags: ["Agent"] }]
					: [],
			});
		},
	};
	const store = tempStore();
	const { runtime } = makeRuntime(bundleOf([newsA, newsB], "长期关注 Agent 记忆"), llm, {}, store);
	const first = await runtime.refresh(false);
	assert.equal(first.added, 1);
	assert.equal(calls, 1);

	const second = await runtime.refresh(true);
	assert.equal(calls, 1, "未入选资讯 24 小时内不重复送模型");

	const rowA = store.getByDedupeKey("news:aihot:a")!;
	store.setFeedback(rowA.id, "like", NOW.toISOString());
	pickedTitle = "消费品牌融资消息";
	const third = await runtime.refresh(true);
	assert.equal(calls, 2, "点赞后跳过表失效，未入选资讯重新评估");
	assert.equal(third.added, 1);
	assert.equal(store.getByDedupeKey("news:aihot:b")?.title, "消费品牌融资消息");
});

// ── 个人卡（2026-12-24）───────────────────────────────────────

function personalCandidate(index: number): FeedCandidate {
	const url = `https://example.com/p/${index}`;
	return candidate("personal", {
		sourceRef: url,
		dedupeKey: `personal:url:${index}`,
		title: `个人卡标题 ${index}`,
		detail: `个人卡摘要 ${index}`,
		publishedAt: NOW.toISOString(),
		tags: ["个人"],
		importance: 0.8,
		link: url,
		sourceName: "example.com",
		prewritten: {
			title: `个人卡标题 ${index}`,
			summary: `个人卡摘要 ${index}`,
			reason: `个人卡理由 ${index}`,
			tags: ["个人"],
		},
	});
}

function personalResult(
	drafts: PersonalGenerationResult["drafts"],
): PersonalGenerationResult {
	return {
		state: "ok",
		drafts,
		queries: ["检索式"],
		searched: 1,
		hits: drafts.length,
		recalled: 0,
		dropped: 0,
	};
}

function personalDraft(index: number): PersonalGenerationResult["drafts"][number] {
	const url = `https://example.com/p/${index}`;
	return {
		title: `个人卡标题 ${index}`,
		summary: `个人卡摘要 ${index}`,
		reason: `个人卡理由 ${index}`,
		tags: ["个人"],
		evidence: url,
		link: url,
		sourceName: "example.com",
	};
}

test("分池名额：热点 ≤14 / 个人 ≤6 / 内部 ≤4；未开分池 = 资讯优先占满", () => {
	const news = Array.from({ length: 20 }, (_, i) =>
		candidate("news", {
			sourceRef: `aihot:n${i}`,
			dedupeKey: `news:aihot:n${i}`,
			title: `资讯标题 ${i}`,
			detail: `资讯摘要 ${i}`,
			publishedAt: new Date(NOW.getTime() - i * 60_000).toISOString(),
		}),
	);
	const personal = Array.from({ length: 8 }, (_, i) => personalCandidate(i));
	const memory = Array.from({ length: 8 }, (_, i) =>
		candidate("memory", {
			sourceRef: `memory:m${i}`,
			dedupeKey: `memory:m${i}`,
			title: `记忆标题 ${i}`,
			detail: `记忆内容 ${i}`,
		}),
	);

	const pooled = prepareCandidates([...news, ...personal, ...memory], {
		keywords: [],
		now: NOW,
		maxItems: 24,
		pooled: true,
	});
	const count = (kind: string) => pooled.selected.filter((c) => c.kind === kind).length;
	assert.equal(count("news"), 14);
	assert.equal(count("personal"), 6);
	assert.equal(count("memory"), 4);
	assert.ok(pooled.selected.length <= 24);
	const newsTimes = pooled.selected
		.filter((c) => c.kind === "news")
		.map((c) => Date.parse(c.publishedAt));
	assert.deepEqual(newsTimes, [...newsTimes].sort((a, b) => b - a), "热点按时间取");

	const legacy = prepareCandidates([...news, ...personal, ...memory], {
		keywords: [],
		now: NOW,
		maxItems: 24,
	});
	assert.equal(legacy.selected.filter((c) => c.kind === "news").length, 20);
	assert.equal(legacy.selected.filter((c) => c.kind === "personal").length, 0);
	assert.equal(legacy.selected.filter((c) => c.kind === "memory").length, 4);
});

test("刷新：个人卡走独立文案（generator=agent），主筛选模型不改写，证据落库", async () => {
	const news = candidate("news", { sourceRef: "aihot:n1", dedupeKey: "news:aihot:n1" });
	let capturedSystem = "";
	let sawPersonalCandidate = false;
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			capturedSystem = input.system;
			const parsed = JSON.parse(input.user) as {
				candidates: Array<{ ref: string; kind: string }>;
			};
			sawPersonalCandidate = parsed.candidates.some((c) => c.kind === "personal");
			return JSON.stringify({
				items: parsed.candidates.map((c) => ({
					ref: c.ref,
					title: "模型改写的标题",
					summary: "模型改写的摘要",
					reason: "模型改写的理由",
					tags: ["模型"],
				})),
			});
		},
	};
	const store = tempStore();
	const logs: string[] = [];
	const runtime = createFeedRuntime({
		store,
		env: { ...DEFAULT_ENV, FEED_PERSONAL_AGENT: "true" },
		now: () => NOW,
		log: (line) => logs.push(line),
		collect: async () => bundleOf([news], "咖啡"),
		llm,
		personal: { generate: async () => personalResult([personalDraft(0)]) },
	});
	const result = await runtime.refresh(true);
	assert.equal(result.added, 2);
	assert.ok(sawPersonalCandidate, "个人卡进模型候选池");
	assert.ok(capturedSystem.includes("个人卡"), "开关开时第 9 条换成两类内容");
	assert.ok(capturedSystem.includes("原样照抄"), "明确个人卡文案不归主模型改写");

	const row = store.list({ limit: 20, kind: "personal" }).rows[0]!;
	assert.equal(row.generator, "agent");
	assert.equal(row.title, "个人卡标题 0", "主模型改写的文案被丢弃");
	assert.equal(row.summary, "个人卡摘要 0");
	assert.equal(row.reason, "个人卡理由 0");
	assert.equal(row.source_ref, "https://example.com/p/0", "证据 = 本轮检索命中的 url");
	assert.equal(row.link, "https://example.com/p/0");
	assert.equal(row.source_name, "example.com");
	assert.equal(row.category, null);
	const view = feedItemView(row);
	assert.equal(view.kind, "personal");
	assert.equal(view.generator, "agent");
	assert.match(logs.join("\n"), /personal=1\/1/);
});

test("刷新：主模型不可用时个人卡仍按独立文案出卡（generator=agent）", async () => {
	const store = tempStore();
	const runtime = createFeedRuntime({
		store,
		env: { ...DEFAULT_ENV, FEED_PERSONAL_AGENT: "true" },
		now: () => NOW,
		log: () => undefined,
		collect: async () => bundleOf([candidate("news")], "咖啡"),
		llm: NO_LLM,
		personal: { generate: async () => personalResult([personalDraft(0)]) },
	});
	const result = await runtime.refresh(true);
	assert.equal(result.generatedBy, "local");
	const row = store.list({ limit: 20, kind: "personal" }).rows[0]!;
	assert.equal(row.generator, "agent");
	assert.equal(row.title, "个人卡标题 0");
	assert.equal(row.reason, "个人卡理由 0", "个人卡不走本地文案模板");
});

test("刷新：个人卡每轮 ≤5 张，超出与未入选的证据记进个人跳过表，下一轮不再出题", async () => {
	const seenExclude: string[][] = [];
	let llmCalls = 0;
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			llmCalls += 1;
			const parsed = JSON.parse(input.user) as { candidates: Array<{ ref: string }> };
			return JSON.stringify({
				items: parsed.candidates.map((c) => ({
					ref: c.ref,
					title: "t",
					summary: "s",
					reason: "r",
					tags: [],
				})),
			});
		},
	};
	const store = tempStore();
	const runtime = createFeedRuntime({
		store,
		env: { ...DEFAULT_ENV, FEED_PERSONAL_AGENT: "true" },
		now: () => NOW,
		log: () => undefined,
		collect: async () => bundleOf([], "咖啡"),
		llm,
		personal: {
			generate: async (input: PersonalGenerationInput) => {
				seenExclude.push([...(input.excludeEvidence ?? [])]);
				return personalResult(
					Array.from({ length: 7 }, (_, i) => personalDraft(i)),
				);
			},
		},
	});
	await runtime.refresh(true);
	const rows = store.list({ limit: 20, kind: "personal" }).rows;
	assert.equal(rows.length, 5, "每轮最多 5 张个人卡");
	assert.equal(llmCalls, 1);

	const skipMeta = JSON.parse(store.getMeta("personal_evaluated_evidence") ?? "{}") as {
		items?: Record<string, number>;
	};
	const skippedEvidence = Object.keys(skipMeta.items ?? {});
	assert.equal(skippedEvidence.length, 2, "产出 7 张、入库 5 张 → 2 条证据记入跳过表");
	for (const evidence of skippedEvidence) {
		assert.match(evidence, /^https:\/\/example\.com\/p\/\d$/);
	}

	await runtime.refresh(true);
	assert.equal(llmCalls, 2);
	for (const evidence of skippedEvidence) {
		assert.ok(seenExclude[1]!.includes(evidence), "下一轮出题前就排除已评估过的证据");
	}
});

test("回滚：FEED_PERSONAL_AGENT=false 时不出个人卡、第 9 条回到旧文案、不跑三段式", async () => {
	let generated = 0;
	let capturedSystem = "";
	const llm: FeedLlmDeps = {
		available: async () => true,
		complete: async (input) => {
			capturedSystem = input.system;
			const parsed = JSON.parse(input.user) as { candidates: Array<{ ref: string }> };
			return JSON.stringify({
				items: parsed.candidates.map((c) => ({
					ref: c.ref,
					title: "t",
					summary: "s",
					reason: "r",
					tags: [],
				})),
			});
		},
	};
	const store = tempStore();
	const runtime = createFeedRuntime({
		store,
		env: { ...DEFAULT_ENV, FEED_PERSONAL_AGENT: "false" },
		now: () => NOW,
		log: () => undefined,
		collect: async () => bundleOf([candidate("news")], "咖啡"),
		llm,
		personal: {
			generate: async () => {
				generated += 1;
				return personalResult([personalDraft(0)]);
			},
		},
	});
	await runtime.refresh(true);
	assert.equal(generated, 0, "开关关 = 不跑三段式");
	assert.equal(store.list({ limit: 20, kind: "personal" }).rows.length, 0);
	assert.ok(capturedSystem.includes("优先筛选资讯"), "第 9 条回到 2026-12-24 之前的文案");
	assert.ok(!capturedSystem.includes("个人卡"));
});

test("刷新：开关开但三段式抛错 / 产出 0 张，都只影响个人卡这一池", async () => {
	const store = tempStore();
	const runtime = createFeedRuntime({
		store,
		env: { ...DEFAULT_ENV, FEED_PERSONAL_AGENT: "true" },
		now: () => NOW,
		log: () => undefined,
		collect: async () => bundleOf([candidate("news")], "咖啡"),
		llm: NO_LLM,
		personal: {
			generate: async () => {
				throw new Error("三段式坏了");
			},
		},
	});
	const thrown = await runtime.refresh(true);
	assert.equal(thrown.ok, true);
	assert.equal(store.list({ limit: 20, kind: "news" }).rows.length, 1);
	assert.equal(store.list({ limit: 20, kind: "personal" }).rows.length, 0);
});
