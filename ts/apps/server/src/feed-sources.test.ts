import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MemoryEngine, MemoryRecord } from "@lifediary/memory";
import type { ChatIndexEntry } from "@lifediary/agent/agent/session-meta.ts";
import type { TaskChatDetail } from "./task-chat-index.ts";
import type { ReadTaskTranscriptInput, TaskTranscriptReadResult } from "./host-transcript.ts";
import type { TranscriptMessage } from "@lifediary/shared";
import { FeedStore } from "./feed-store.ts";
import {
	collectAgentCandidates,
	collectConversationCandidates,
	collectFeedSources,
	collectMemoryCandidates,
	collectNewsCandidates,
	readFeedProfileText,
	sanitizeFeedText,
	type FeedSourceDeps,
} from "./feed-sources.ts";

const NOW = new Date("2026-12-17T12:00:00.000Z");
const RECENT = "2026-12-16T10:00:00.000Z";

function memoryRecord(overrides: Partial<MemoryRecord> & { id: string; kind: MemoryRecord["kind"] }): MemoryRecord {
	return {
		scope: "global",
		content: "默认内容",
		importance: 0.6,
		veracity: "stated",
		source: "user",
		createdAt: RECENT,
		validUntil: null,
		supersededBy: null,
		recallCount: 0,
		lastRecalledAt: null,
		...overrides,
	};
}

function chatEntry(overrides: Partial<ChatIndexEntry> & { conversationId: string }): ChatIndexEntry {
	return {
		createdAt: Date.parse(RECENT),
		lastAt: Date.parse(RECENT),
		firstText: "默认首句",
		turns: 3,
		chatKind: "chief",
		...overrides,
	};
}

function taskDetail(overrides: Partial<TaskChatDetail> & { ticketId: string }): TaskChatDetail {
	const at = Date.parse(RECENT);
	return {
		conversationId: `task-${overrides.ticketId}`,
		title: `任务 ${overrides.ticketId}`,
		status: "done",
		canceled: false,
		lastAt: at,
		dispatchedBy: "chief",
		dispatchedByName: null,
		hostConversationId: null,
		firstText: `任务 ${overrides.ticketId}`,
		createdAt: at,
		ticketCreatedAt: at,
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
		...overrides,
	};
}

function assistantMessage(at: number, overrides: Partial<TranscriptMessage> = {}): TranscriptMessage {
	return {
		role: "assistant",
		text: "",
		at,
		...overrides,
	};
}

test("来源·记忆：只取 global 近 30 天允许 kind，排除归档/旧条，密钥脱敏且不读正文之外", async () => {
	let browseOptions: unknown = null;
	const records: MemoryRecord[] = [
		memoryRecord({
			id: "m1",
			kind: "preference",
			content: "我喜欢手冲咖啡 Bearer abcdefgh12345678 sk-12345678abcd",
			importance: 0.9,
		}),
		memoryRecord({ id: "m-old", kind: "fact", createdAt: "2026-10-01T00:00:00.000Z" }),
		memoryRecord({ id: "m-arch", kind: "fact", content: "归档", archivedAt: RECENT }),
		memoryRecord({ id: "m-work", kind: "work", content: "履历" }),
		memoryRecord({ id: "m-scope", kind: "fact", scope: "day:2026-12-16", content: "别的 scope" }),
		memoryRecord({ id: "m2", kind: "intention", content: "打算下周去杭州", createdAt: "2026-12-15T00:00:00.000Z" }),
	];
	const fakeEngine = {
		browse(options: unknown) {
			browseOptions = options;
			return { items: records, total: records.length };
		},
	} as unknown as MemoryEngine;

	const deps: FeedSourceDeps = {
		env: {},
		now: () => NOW,
		memoryEngine: fakeEngine,
		memoryEnabled: () => true,
	};
	const rows = await collectMemoryCandidates(deps, NOW);
	assert.deepEqual(browseOptions, {
		scopes: ["global"],
		kinds: ["preference", "fact", "episode", "intention", "entity", "experience"],
		includeSuperseded: false,
		limit: 120,
	});
	assert.deepEqual(rows.map((row) => row.sourceRef), ["memory:m1", "memory:m2"]);
	const first = rows[0]!;
	assert.equal(first.dedupeKey, "memory:m1");
	assert.equal(first.kind, "memory");
	assert.equal(first.memoryKind, "preference");
	assert.equal(first.sourceRef, "memory:m1");
	assert.ok(first.detail.includes("手冲咖啡"));
	assert.ok(!first.detail.includes("abcdefgh12345678"), "Bearer 令牌不能留在卡片文本");
	assert.ok(!first.detail.includes("sk-12345678abcd"), "sk- key 不能留在卡片文本");
	assert.ok(!first.detail.includes("Bearer "), "Bearer 字样被剥掉");
	assert.equal(first.link, null);

	assert.deepEqual(await collectMemoryCandidates({ ...deps, memoryEnabled: () => false }, NOW), []);
});

test("来源·会话：只取允许 chatKind / turns≥1 / 近 14 天，只用索引元数据", async () => {
	const chats: ChatIndexEntry[] = [
		chatEntry({ conversationId: "c1", firstText: "最近在聊 Rust", turns: 4, lastAt: Date.parse(RECENT) }),
		chatEntry({ conversationId: "c-old", lastAt: Date.parse("2026-11-01T00:00:00.000Z") }),
		chatEntry({ conversationId: "c-task", chatKind: "task" }),
		chatEntry({ conversationId: "c-zero", turns: 0 }),
		chatEntry({ conversationId: "c-empty", title: "  ", firstText: "  " }),
		chatEntry({ conversationId: "c-title", title: "家庭记账", firstText: "首句", chatKind: "partner" }),
	];
	const rows = await collectConversationCandidates(
		{
			listChats: async () => chats,
			now: () => NOW,
		},
		NOW,
	);
	assert.deepEqual(rows.map((row) => row.sourceRef), [
		"conversation:c1",
		"conversation:c-title",
	]);
	const first = rows[0]!;
	assert.equal(first.kind, "conversation");
	assert.equal(first.dedupeKey, "conversation:c1");
	assert.ok(first.detail.includes("最近在聊 Rust"));
	assert.equal(first.importance, 0.4);
	assert.equal(first.link, null);
	assert.equal(rows[1]!.title, "家庭记账");
});

test("来源·Agent：抽成功工具步骤（排除控制类、脱敏/去路径、每票最多 2 步 + 1 汇报）", async () => {
	const logs: string[] = [];
	const warnings: string[] = [];
	const messages: TranscriptMessage[] = [
		assistantMessage(Date.parse("2026-12-16T10:00:00.000Z"), {
			text: "中间说明",
			steps: [
				{
					name: "read",
					ok: true,
					output: "读取 C:\\Users\\me\\secret\\notes.txt token=abc123 Bearer abcdefgh12345678 内容完成",
				},
				{ name: "think", ok: true, output: "内部思考不应出卡" },
				{ name: "bash", ok: false, output: "失败步骤不应出卡" },
				{ name: "report_progress", ok: true, output: "进度播报不应出卡" },
				{ name: "grep", ok: true, output: "找到 TODO 项 3 个 in /home/me/project/app.ts" },
				{ name: "edit", ok: true, output: "另一个成功步骤（第 3 个，应被每票 2 条上限截掉）" },
			],
		}),
		assistantMessage(Date.parse("2026-12-16T10:05:00.000Z"), {
			text: "任务完成：已整理 3 个文件，见 C:\\Users\\me\\secret\\notes.txt",
		}),
	];
	const tasks: TaskChatDetail[] = [
		taskDetail({ ticketId: "T1", title: "整理资料任务" }),
		taskDetail({ ticketId: "T2", title: "读坏了" }),
		taskDetail({ ticketId: "T-old", lastAt: Date.parse("2026-11-01T00:00:00.000Z"), ticketCreatedAt: Date.parse("2026-11-01T00:00:00.000Z") }),
	];
	const readCalls: ReadTaskTranscriptInput[] = [];
	const deps: FeedSourceDeps = {
		env: {},
		now: () => NOW,
		log: (line) => logs.push(line),
		listTaskChatDetails: async () => tasks,
		chancellorWorkRoot: () => "/tmp/fake-work",
		readTaskTranscript: async (input): Promise<TaskTranscriptReadResult> => {
			readCalls.push(input);
			if (input.ticketId === "T2") throw new Error("boom secret text");
			return { ok: true, store: "main", messages, tasks: 1 };
		},
	};
	const rows = await collectAgentCandidates(deps, NOW);
	assert.deepEqual(readCalls.map((call) => call.ticketId), ["T1", "T2"], "只读近 7 天最多 5 票，旧票不读");
	assert.equal(readCalls[0]!.limit, 8);
	assert.equal(readCalls[0]!.workRoot, "/tmp/fake-work");

	const steps = rows.filter((row) => row.agentSubkind === "step");
	const reports = rows.filter((row) => row.agentSubkind === "report");
	assert.equal(steps.length, 2, "每票最多 2 条步骤");
	assert.equal(reports.length, 1, "每票最多 1 条汇报");
	assert.ok(steps.every((row) => /^ticket:T1#step:\d+-\d+$/.test(row.sourceRef)));
	assert.ok(steps.every((row) => /^ticket:T1#step:[0-9a-f]{12}$/.test(row.dedupeKey)));
	assert.ok(steps.some((row) => row.detail.includes("app.ts") || row.detail.includes("某文件")));
	for (const row of rows) {
		assert.ok(!row.detail.includes("C:\\Users\\me"), "绝对路径不能进候选正文");
		assert.ok(!row.detail.includes("/home/me"), "POSIX 绝对路径不能进候选正文");
		assert.ok(!row.detail.includes("abc123"), "token= 值不能进候选正文");
		assert.ok(!row.detail.includes("abcdefgh12345678"), "Bearer 值不能进候选正文");
		assert.ok(!row.detail.includes("内部思考"), "think 步骤被排除");
		assert.ok(!row.detail.includes("失败步骤"), "失败步骤被排除");
		assert.ok(!row.detail.includes("进度播报"), "report_progress 被排除");
		assert.equal(row.taskTitle, "整理资料任务");
		assert.equal(row.link, null);
	}
	assert.equal(reports[0]!.importance, 0.8);
	assert.ok(reports[0]!.detail.includes("任务完成"));
	assert.ok(!reports[0]!.detail.includes("C:\\Users\\me"));
	assert.ok(steps.every((row) => row.importance === 0.7));
	assert.deepEqual(logs, [], "单票异常不打印原始错误 / 正文");
	void warnings;
});

test("来源·Agent：transcript 超时被跳过，不挂住整次采集", async () => {
	const started = Date.now();
	const rows = await collectAgentCandidates(
		{
			env: {},
			now: () => NOW,
			listTaskChatDetails: async () => [taskDetail({ ticketId: "T-hang", title: "卡住" })],
			chancellorWorkRoot: () => "/tmp/fake-work",
			transcriptTimeoutMs: 30,
			readTaskTranscript: () => new Promise<TaskTranscriptReadResult>(() => undefined),
		},
		NOW,
	);
	assert.deepEqual(rows, []);
	assert.ok(Date.now() - started < 1000, "超时后应尽快返回");
});

test("来源·资讯：来源名保留完整可读名（不再截断至 16 字），候选 sourceName 与 tags 同源", async () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-news-source-"));
	const store = new FeedStore(join(root, "feed.sqlite"));
	const fullName = "TechCrunch：AI（RSS 与官方博客聚合来源完整名称）";
	const fakeFetch = (async () => ({
		ok: true,
		status: 200,
		json: async () => ({
			items: [
				{
					id: "long-src-1",
					title: "一条资讯",
					summary: "摘要",
					source: { name: fullName },
					links: { original: "https://techcrunch.com/x", aihot: "https://aihot.news/items/long-src-1" },
					publishedAt: "2026-12-16T08:00:00.000Z",
					category: "ai",
					score: 80,
					selected: true,
				},
			],
		}),
	})) as unknown as typeof fetch;
	const rows = await collectNewsCandidates(
		{
			env: { FEED_AIHOT_ENABLED: "true", FEED_AIHOT_BASE_URL: "https://aihot.example.test" },
			store,
			fetch: fakeFetch,
			log: () => {},
			now: () => NOW,
		},
		NOW,
	);
	assert.equal(rows.length, 1);
	assert.equal(rows[0]!.sourceName, fullName);
	assert.ok(Array.from(rows[0]!.sourceName ?? "").length > 16, "来源名不再截断至 16 字");
	assert.equal(rows[0]!.tags[2], fullName);
});

test("来源·资讯：AIHOT 成功写缓存、缓存期内不再请求、失败降级用缓存并记错误时间", async () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-news-"));
	const store = new FeedStore(join(root, "feed.sqlite"));
	const logs: string[] = [];
	let fetchCalls = 0;
	let mode: "ok" | "fail" = "ok";
	let seenUrl = "";
	const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		fetchCalls += 1;
		seenUrl = String(input);
		if (init?.signal?.aborted) throw new Error("aborted");
		if (mode === "fail") {
			return { ok: false, status: 500, json: async () => ({}) } as Response;
		}
		return {
			ok: true,
			status: 200,
			json: async () => ({
				items: [
					{
						id: "a1",
						title: "AI 芯片新进展",
						summary: "摘要含 https://example.com/secret/path?token=abc",
						reason: "行业重要更新",
						source: { name: "机器之心" },
						links: { aihot: "https://aihot.news/items/a1", original: "https://example.com/a1" },
						publishedAt: "2026-12-16T08:00:00.000Z",
						discoveredAt: "2026-12-16T09:00:00.000Z",
						category: "ai",
						score: 87,
						selected: true,
					},
					{
						id: "a2",
						title: "未选中的不应该进入",
						selected: false,
					},
				],
			}),
		} as Response;
	}) as typeof fetch;

	const env = {
		FEED_AIHOT_ENABLED: "true",
		FEED_AIHOT_BASE_URL: "https://aihot.example.test/",
		FEED_AIHOT_TIMEOUT_MS: "500",
		FEED_AIHOT_CACHE_MINUTES: "10",
	};
	const deps: FeedSourceDeps = {
		env,
		store,
		fetch: fakeFetch,
		log: (line) => logs.push(line),
		now: () => NOW,
	};

	const first = await collectNewsCandidates(deps, NOW);
	assert.equal(fetchCalls, 1);
	assert.equal(
		seenUrl,
		"https://aihot.example.test/api/v1/items?mode=selected&window=24h&limit=100",
	);
	assert.equal(first.length, 1);
	const card = first[0]!;
	assert.equal(card.kind, "news");
	assert.equal(card.sourceRef, "aihot:a1");
	assert.equal(card.dedupeKey, "news:aihot:a1");
	assert.equal(card.link, "https://example.com/a1", "原链优先");
	assert.equal(card.importance, 0.87);
	assert.equal(card.newsReason, "行业重要更新");
	assert.equal(card.title, "AI 芯片新进展");
	assert.deepEqual(card.tags, ["资讯", "ai", "机器之心"]);
	assert.ok(!card.detail.includes("token=abc"), "摘要里的链接细节被剥掉");
	assert.ok(!card.detail.includes("/secret/path"), "完整路径不进候选正文");
	assert.equal(store.getMeta("last_aihot_fetch_at"), NOW.toISOString());
	for (const line of logs) {
		assert.ok(!line.includes("AI 芯片新进展"), "日志不能含标题");
		assert.ok(!line.includes("https://"), "日志不能含完整 URL");
		assert.ok(!line.includes("token=abc"), "日志不能含密钥片段");
	}

	// 10 分钟内再取：缓存命中，不再 HTTP
	const secondAt = new Date(NOW.getTime() + 5 * 60_000);
	const second = await collectNewsCandidates({ ...deps, now: () => secondAt }, secondAt);
	assert.equal(fetchCalls, 1, "缓存期内不应再次请求");
	assert.equal(second.length, 1);

	mode = "fail";
	const failedAt = new Date(NOW.getTime() + 11 * 60_000);
	const third = await collectNewsCandidates({ ...deps, now: () => failedAt }, failedAt);
	assert.equal(fetchCalls, 2, "缓存过期后重试一次");
	assert.equal(third.length, 1, "失败时用 7 天内缓存兜底");
	assert.equal(store.getMeta("last_aihot_error_at"), failedAt.toISOString());
	for (const line of logs) {
		assert.ok(!line.includes("https://"), "失败日志也不能含完整 URL");
		assert.ok(!line.includes("AI 芯片新进展"));
		assert.ok(!line.includes("boom"));
	}

	// 失败后 5 分钟内不重试（即使 fetch 已恢复）
	mode = "ok";
	const cooldownAt = new Date(failedAt.getTime() + 2 * 60_000);
	const fourth = await collectNewsCandidates({ ...deps, now: () => cooldownAt }, cooldownAt);
	assert.equal(fetchCalls, 2, "失败后 5 分钟内不重试");
	assert.equal(fourth.length, 1, "仍用缓存");
});

test("来源·资讯：无缓存失败 / 超时 / 开关关闭时不崩且不出假资讯", async () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-news-fail-"));
	const store = new FeedStore(join(root, "feed.sqlite"));
	const logs: string[] = [];
	let calls = 0;
	const failingFetch = (async () => {
		calls += 1;
		return { ok: false, status: 502, json: async () => ({}) } as Response;
	}) as typeof fetch;
	const env = {
		FEED_AIHOT_ENABLED: "true",
		FEED_AIHOT_BASE_URL: "https://aihot.example.test",
		FEED_AIHOT_TIMEOUT_MS: "100",
		FEED_AIHOT_CACHE_MINUTES: "10",
	};
	const rows = await collectNewsCandidates(
		{ env, store, fetch: failingFetch, log: (line) => logs.push(line), now: () => NOW },
		NOW,
	);
	assert.deepEqual(rows, []);
	assert.equal(calls, 1);
	assert.ok(store.getMeta("last_aihot_error_at"));
	assert.ok(logs.every((line) => line.startsWith("[feed] ") && !line.includes("http")));

	// 超时：fetch 挂起直到 abort；用 no-cache 的新库
	const root2 = mkdtempSync(join(tmpdir(), "lifediary-feed-news-timeout-"));
	const store2 = new FeedStore(join(root2, "feed.sqlite"));
	let abortSeen = false;
	const hangingFetch = ((_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		return new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => {
				abortSeen = true;
				reject(new Error("aborted"));
			});
		});
	}) as typeof fetch;
	const timeoutRows = await collectNewsCandidates(
		{
			env: { ...env, FEED_AIHOT_TIMEOUT_MS: "30" },
			store: store2,
			fetch: hangingFetch,
			log: () => undefined,
			now: () => NOW,
		},
		NOW,
	);
	assert.deepEqual(timeoutRows, []);
	assert.equal(abortSeen, true, "超时应 abort 请求");

	// 开关关闭：不发请求、不读缓存
	let disabledCalls = 0;
	const disabledRows = await collectNewsCandidates(
		{
			env: { ...env, FEED_AIHOT_ENABLED: "off" },
			store,
			fetch: (async () => {
				disabledCalls += 1;
				return { ok: false, status: 500, json: async () => ({}) } as Response;
			}) as typeof fetch,
			log: () => undefined,
			now: () => NOW,
		},
		NOW,
	);
	assert.deepEqual(disabledRows, []);
	assert.equal(disabledCalls, 0);
});

test("来源·汇总：内部源坏 / 画像读取失败只影响该路，其他路照常产出", async () => {
	const logs: string[] = [];
	const goodChat = chatEntry({ conversationId: "c-ok", firstText: "只靠会话也能出候选" });
	const bundle = await collectFeedSources({
		env: {},
		now: () => NOW,
		log: (line) => logs.push(line),
		memoryEnabled: () => true,
		memoryEngine: {
			browse() {
				throw new Error("memory db broken secret content");
			},
		} as unknown as MemoryEngine,
		listChats: async () => [goodChat],
		listTaskChatDetails: async () => {
			throw new Error("task index broken");
		},
		userProfileEnabled: () => true,
		readUserProfile: () => {
			throw new Error("profile broken");
		},
		store: undefined,
	});
	assert.equal(bundle.stats.memory, 0);
	assert.equal(bundle.stats.agent, 0);
	assert.equal(bundle.stats.news, 0);
	assert.equal(bundle.candidates.length, 1);
	assert.equal(bundle.candidates[0]!.sourceRef, "conversation:c-ok");
	assert.equal(bundle.profileText, "");
	for (const line of logs) {
		assert.ok(line.startsWith("[feed] "));
		assert.ok(!line.includes("broken"), "原始错误不进日志");
		assert.ok(!line.includes("secret content"));
	}
});

test("来源·画像：读取完整正文（不再截 1200 字），秘密内容仍脱敏", async () => {
	const tail = "尾部偏好：关注 Agent 记忆与自建工具";
	const raw = `开头 密码：hunter2 ${"画".repeat(1300)} ${tail}`;
	const text = await readFeedProfileText({
		env: {},
		userProfileEnabled: () => true,
		readUserProfile: () => raw,
	});
	assert.ok(text.length > 1300, "超过 1200 字的画像正文保留");
	assert.ok(text.includes(tail), "尾部内容不被截掉");
	assert.ok(!text.includes("hunter2"), "秘密标签被脱敏");
});

test("来源·文本消毒：路径只留文件名，URL 只留 origin，秘密标签去掉", () => {
	const text =
		"读 C:\\Users\\alice\\Documents\\report.docx 和 /home/alice/app/src/main.ts " +
		"访问 https://api.example.com/v1/chat?token=xyz&x=1 密码：hunter2 Bearer abcdefgh12345678";
	const sanitized = sanitizeFeedText(text, 500);
	assert.ok(!sanitized.includes("C:\\Users\\alice"));
	assert.ok(!sanitized.includes("/home/alice"));
	assert.ok(sanitized.includes("report.docx"));
	assert.ok(sanitized.includes("main.ts"));
	assert.ok(sanitized.includes("https://api.example.com"));
	assert.ok(!sanitized.includes("/v1/chat"));
	assert.ok(!sanitized.includes("token=xyz"));
	assert.ok(!sanitized.includes("hunter2"));
	assert.ok(!sanitized.includes("abcdefgh12345678"));
});

test("来源·Agent：只对已完成终态任务产出候选，running / canceled / failed / aborted / needs_you 一律跳过", async () => {
	const tasks: TaskChatDetail[] = [
		taskDetail({ ticketId: "T-done", status: "done", canceled: false, title: "完成的任务" }),
		taskDetail({ ticketId: "T-running", status: "running", canceled: false, title: "跑着呢" }),
		taskDetail({ ticketId: "T-canceled", status: "canceled", canceled: true, originStatus: "done", title: "作废了" }),
		taskDetail({ ticketId: "T-failed", status: "failed", canceled: false, title: "失败了" }),
		taskDetail({ ticketId: "T-aborted", status: "aborted", canceled: false, title: "中断了" }),
		taskDetail({ ticketId: "T-needs", status: "needs_you", canceled: false, title: "等你答" }),
		taskDetail({ ticketId: "T-flag", status: "done", canceled: true, title: "标记作废" }),
	];
	const readCalls: string[] = [];
	const rows = await collectAgentCandidates(
		{
			env: {},
			now: () => NOW,
			listTaskChatDetails: async () => tasks,
			chancellorWorkRoot: () => "/tmp/fake-work",
			readTaskTranscript: async (input): Promise<TaskTranscriptReadResult> => {
				readCalls.push(input.ticketId);
				return {
					ok: true,
					store: "main",
					tasks: 1,
					messages: [
						assistantMessage(Date.parse(RECENT), {
							text: "任务完成：已处理完毕",
							steps: [{ name: "grep", ok: true, output: "找到 2 条线索" }],
						}),
					],
				};
			},
		},
		NOW,
	);
	assert.deepEqual(readCalls, ["T-done"], "非完成态任务不应读取 transcript / 生成候选");
	assert.ok(rows.length > 0);
	assert.ok(rows.every((row) => row.sourceRef.startsWith("ticket:T-done#")));
	const reports = rows.filter((row) => row.agentSubkind === "report");
	assert.equal(reports.length, 1);
	assert.ok(reports[0]!.title.startsWith("任务完成："));
	for (const title of ["跑着呢", "作废了", "失败了", "中断了", "等你答", "标记作废"]) {
		assert.ok(
			!rows.some((row) => row.taskTitle === title),
			`${title} 不应产生任务完成/发现候选`,
		);
		assert.ok(!rows.some((row) => row.title.includes(title)));
	}
});

test("来源·Agent：done 任务优先取 agent 终态 report，不把 progress 信封当任务完成", async () => {
	const tasks: TaskChatDetail[] = [
		taskDetail({ ticketId: "T-kind", status: "done", canceled: false, title: "带信封的任务" }),
	];
	const envelope = {
		threadId: "T-kind",
		from: { kind: "worker" as const, id: "T-kind", name: "工人" },
		to: { kind: "chief" as const, id: "c1", name: "总管" },
		status: "delivered" as const,
		createdAt: RECENT,
	};
	const messages: TranscriptMessage[] = [
		assistantMessage(Date.parse(RECENT), {
			text: "",
			agent: { ...envelope, messageId: "m1", messageKind: "report", body: "终态汇报正文" },
		}),
		assistantMessage(Date.parse(RECENT) + 1000, {
			text: "进度正文不该入选",
			agent: { ...envelope, messageId: "m2", messageKind: "progress", body: "进度正文不该入选" },
		}),
	];
	const rows = await collectAgentCandidates(
		{
			env: {},
			now: () => NOW,
			listTaskChatDetails: async () => tasks,
			chancellorWorkRoot: () => "/tmp/fake-work",
			readTaskTranscript: async (): Promise<TaskTranscriptReadResult> => ({
				ok: true,
				store: "main",
				tasks: 1,
				messages,
			}),
		},
		NOW,
	);
	const reports = rows.filter((row) => row.agentSubkind === "report");
	assert.equal(reports.length, 1);
	assert.ok(reports[0]!.detail.includes("终态汇报正文"));
	assert.ok(!reports[0]!.detail.includes("进度正文"));
	assert.ok(reports[0]!.title.startsWith("任务完成："));
});

test("来源·资讯：fetch 不响应 signal 且永不 settle 时仍按 Promise.race 超时返回并清理", async () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-news-ignore-signal-"));
	const store = new FeedStore(join(root, "feed.sqlite"));
	let calls = 0;
	let seenSignal: AbortSignal | null | undefined;
	const stubbornFetch = ((
		_input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => {
		calls += 1;
		seenSignal = init?.signal;
		return new Promise<Response>(() => undefined);
	}) as typeof fetch;
	const logs: string[] = [];
	const started = Date.now();
	const rows = await collectNewsCandidates(
		{
			env: {
				FEED_AIHOT_ENABLED: "true",
				FEED_AIHOT_BASE_URL: "https://aihot.example.test",
				FEED_AIHOT_TIMEOUT_MS: "30",
				FEED_AIHOT_CACHE_MINUTES: "10",
			},
			store,
			fetch: stubbornFetch,
			log: (line) => logs.push(line),
			now: () => NOW,
		},
		NOW,
	);
	assert.deepEqual(rows, []);
	assert.equal(calls, 1);
	assert.ok(Date.now() - started < 1000, "fetch 忽略 signal 也不能挂住采集");
	assert.equal(seenSignal?.aborted, true, "超时后应 abort signal");
	assert.equal(store.getMeta("last_aihot_error_at"), NOW.toISOString());
	assert.ok(logs.some((line) => line.includes("aihot fetch failed")));
	assert.ok(logs.every((line) => line.startsWith("[feed] ") && !line.includes("http")));
});

test("来源·资讯：多采集站（FEED_NEWS_SOURCES）逐源抓取、失败隔离、缓存主键带命名空间", async () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-news-multi-"));
	const store = new FeedStore(join(root, "feed.sqlite"));
	const seenUrls: string[] = [];
	const logs: string[] = [];
	const fakeFetch = (async (input: Parameters<typeof fetch>[0]) => {
		const url = String(input);
		seenUrls.push(url);
		if (url.startsWith("http://127.0.0.1:3001")) {
			return {
				ok: true,
				status: 200,
				json: async () => ({
					items: [
						{
							id: "L1",
							title: "本地站的一条",
							summary: "摘要",
							source: { name: "本地站" },
							links: { original: "https://local.example/l1", aihot: "http://127.0.0.1:3001/items/L1" },
							publishedAt: "2026-12-17T10:00:00.000Z",
							category: "ai",
							score: 70,
							selected: true,
						},
					],
				}),
			} as Response;
		}
		return { ok: false, status: 500, json: async () => ({}) } as Response;
	}) as typeof fetch;

	const rows = await collectNewsCandidates(
		{
			env: {
				FEED_AIHOT_ENABLED: "true",
				FEED_NEWS_SOURCES: "local=http://127.0.0.1:3001,official=https://aihot.news",
				FEED_AIHOT_TIMEOUT_MS: "500",
				FEED_AIHOT_CACHE_MINUTES: "10",
			},
			store,
			fetch: fakeFetch,
			log: (line) => logs.push(line),
			now: () => NOW,
		},
		NOW,
	);

	assert.deepEqual(seenUrls, [
		"http://127.0.0.1:3001/api/v1/items?mode=selected&window=24h&limit=100",
		"https://aihot.news/api/v1/items?mode=selected&window=24h&limit=100",
	]);
	assert.equal(rows.length, 1, "失败的那一路不影响成功的那一路");
	assert.equal(rows[0]!.sourceRef, "aihot:local:L1");
	assert.equal(rows[0]!.dedupeKey, "news:aihot:local:L1");
	assert.equal(rows[0]!.sourceName, "本地站");
	assert.equal(store.getMeta("last_news_fetch_at:local"), NOW.toISOString());
	assert.equal(store.getMeta("last_news_error_at:official"), NOW.toISOString());
	assert.equal(store.getMeta("last_aihot_fetch_at"), null, "多源时不再写默认单源键");
	assert.ok(logs.some((line) => line.includes("news source=local fetch ok")));
	assert.ok(logs.some((line) => line.includes("news source=official fetch failed")));
	assert.ok(logs.every((line) => line.startsWith("[feed] ") && !line.includes("http")));
});

test("来源·资讯：未配 FEED_NEWS_SOURCES 时仍走单源（缓存主键与 meta 键不变）", async () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-news-single-"));
	const store = new FeedStore(join(root, "feed.sqlite"));
	const fakeFetch = (async () => ({
		ok: true,
		status: 200,
		json: async () => ({
			items: [
				{
					id: "s1",
					title: "单源一条",
					summary: "摘要",
					source: { name: "官方站" },
					links: { original: "https://example.com/s1", aihot: "https://aihot.news/items/s1" },
					publishedAt: "2026-12-17T09:00:00.000Z",
					category: "ai",
					score: 60,
					selected: true,
				},
			],
		}),
	})) as unknown as typeof fetch;

	const rows = await collectNewsCandidates(
		{
			env: { FEED_AIHOT_ENABLED: "true", FEED_AIHOT_BASE_URL: "https://aihot.example.test" },
			store,
			fetch: fakeFetch,
			log: () => {},
			now: () => NOW,
		},
		NOW,
	);
	assert.equal(rows.length, 1);
	assert.equal(rows[0]!.sourceRef, "aihot:s1", "默认源不加命名空间，旧缓存与回填 SQL 不受影响");
	assert.equal(rows[0]!.dedupeKey, "news:aihot:s1");
	assert.equal(store.getMeta("last_aihot_fetch_at"), NOW.toISOString());
});

test("来源·资讯：某一路带 ;all 时取全部公开动态，未精选条目也进候选", async () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-news-all-"));
	const store = new FeedStore(join(root, "feed.sqlite"));
	const seenUrls: string[] = [];
	const fakeFetch = (async (input: Parameters<typeof fetch>[0]) => {
		const url = String(input);
		seenUrls.push(url);
		const local = url.startsWith("http://127.0.0.1:3001");
		return {
			ok: true,
			status: 200,
			json: async () => ({
				items: [
					{
						id: local ? "A1" : "B1",
						title: local ? "本地未精选的一条" : "官方未精选的一条",
						summary: "摘要",
						source: { name: local ? "本地站" : "官方站" },
						links: {
							original: local ? "https://local.example/a1" : "https://aihot.news/b1",
							aihot: local ? "http://127.0.0.1:3001/items/A1" : "https://aihot.news/items/B1",
						},
						publishedAt: "2026-12-17T10:00:00.000Z",
						category: "ai",
						score: 41,
						selected: false,
					},
				],
			}),
		} as Response;
	}) as typeof fetch;

	const rows = await collectNewsCandidates(
		{
			env: {
				FEED_AIHOT_ENABLED: "true",
				FEED_NEWS_SOURCES: "local=http://127.0.0.1:3001;all,official=https://aihot.news",
				FEED_AIHOT_TIMEOUT_MS: "500",
				FEED_AIHOT_CACHE_MINUTES: "10",
			},
			store,
			fetch: fakeFetch,
			log: () => {},
			now: () => NOW,
		},
		NOW,
	);

	assert.deepEqual(seenUrls, [
		"http://127.0.0.1:3001/api/v1/items?mode=all&window=24h&limit=100",
		"https://aihot.news/api/v1/items?mode=selected&window=24h&limit=100",
	]);
	assert.equal(rows.length, 1, "全部动态口径收未精选条目；精选口径仍只收精选");
	assert.equal(rows[0]!.sourceRef, "aihot:local:A1");
});
