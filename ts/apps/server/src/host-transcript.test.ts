/**
 * host 真实执行 transcript 的只读投影（2026-12-12 切片 A）。
 *
 * 覆盖：多 task 合并顺序、messageId 去重、缺失 session.json 回退、只读不写、
 * 真 host 库（临时目录）只读读取。不碰 live `.data`。
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { foldTranscriptEntries, type TranscriptMessage } from "@lifediary/agent/agent/session.ts";
import {
	locateHostSessions,
	mergeTaskTranscript,
	normalizeExecutionUserText,
	openReadOnlyHostStorage,
	projectTaskTranscript,
	resetHostTranscriptWarningsForTest,
	toTaskSessionMessages,
} from "./host-transcript.ts";
import { taskTranscriptTimeoutMs } from "./task-session-unify.ts";

const CTX = BACKGROUND_CONTEXT;

// ── 临时目录 / 真库 ────────────────────────────────────────────────────────

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-host-transcript-"));
	try {
		await fn(dir);
	} finally {
		// Windows 上 SQLite 句柄释放有延迟：删不掉留给系统清理，不挡断言。
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// ignore
		}
	}
}

async function withUnifyMode(mode: string | undefined, fn: () => Promise<void>): Promise<void> {
	const previous = process.env.TASK_SESSION_UNIFY;
	if (mode === undefined) delete process.env.TASK_SESSION_UNIFY;
	else process.env.TASK_SESSION_UNIFY = mode;
	resetHostTranscriptWarningsForTest();
	try {
		await fn();
	} finally {
		if (previous === undefined) delete process.env.TASK_SESSION_UNIFY;
		else process.env.TASK_SESSION_UNIFY = previous;
		resetHostTranscriptWarningsForTest();
	}
}

function userEntry(text: string, at: number): Record<string, unknown> {
	return { kind: "pi.user", model: [{ role: "user", content: text, timestamp: at }] };
}

function assistantEntry(text: string, at: number): Record<string, unknown> {
	return {
		kind: "pi.assistant",
		model: [
			{
				role: "assistant",
				content: [{ type: "text", text }],
				timestamp: at,
				api: "test",
				provider: "test",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
			},
		],
	};
}

/** 真 durable 库写两条会话，返回内部 id；调用方负责临时目录。 */
async function seedHostDb(
	dbPath: string,
	conversations: ReadonlyArray<ReadonlyArray<{ role: "user" | "assistant"; text: string; at: number }>>,
): Promise<number[]> {
	const storage = await openNodeSqliteStorage(dbPath);
	const harness = await Harness.open(
		storage,
		{
			models: createModels(),
			registry: createRegistry(),
			settings: { retry: { enabled: false }, progress: { partialIntervalMs: 0, outputIntervalMs: 0 } },
		},
		CTX,
	);
	try {
		const ids: number[] = [];
		for (const entries of conversations) {
			const conversation = await harness.createConversation(
				{ ownership: { kind: "ownerless" } },
				CTX,
			);
			ids.push(Number(conversation.id));
			for (const entry of entries) {
				await conversation.submit(
					{
						type: "write",
						entry:
							entry.role === "user"
								? (userEntry(entry.text, entry.at) as never)
								: (assistantEntry(entry.text, entry.at) as never),
					},
					CTX,
				);
			}
		}
		return ids;
	} finally {
		await harness.close(CTX);
	}
}

interface TicketFixture {
	workRoot: string;
	ticketId: string;
}

function seedTicket(
	workRoot: string,
	ticketId: string,
	tasks: ReadonlyArray<{
		dir: string;
		session?: { conversationId: number; runtime?: string; store?: string };
	}>,
): TicketFixture {
	const ticketDir = join(workRoot, ticketId);
	mkdirSync(ticketDir, { recursive: true });
	writeFileSync(
		join(ticketDir, "ticket.json"),
		JSON.stringify({
			id: ticketId,
			prompt: "fixture",
			status: "running",
			created_at: new Date(0).toISOString(),
			updated_at: new Date(0).toISOString(),
		}),
		"utf8",
	);
	for (const task of tasks) {
		const dir = join(ticketDir, task.dir);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "TASK.md"), "# fixture\n", "utf8");
		if (task.session) {
			writeFileSync(join(dir, "session.json"), JSON.stringify(task.session), "utf8");
		}
	}
	return { workRoot, ticketId };
}

function agentOf(
	messageId: string,
	body: string,
	from: { kind: string; id: string; name: string },
): TranscriptMessage["agent"] {
	return {
		messageId,
		threadId: "t1",
		from: from as never,
		to: { kind: "chief", id: "chief", name: "总管" } as never,
		messageKind: "progress",
		body,
		status: "delivered",
		createdAt: new Date(2000).toISOString(),
	};
}

function textOf(message: TranscriptMessage): string {
	return message.text;
}

// ── 纯函数 ─────────────────────────────────────────────────────────────────

test("merge：跨 task 按 at 合并；同 messageId 保留镜像内容、位置跟执行 transcript", () => {
	const host: TranscriptMessage[] = [
		{ role: "user", text: "开始", at: 1000 },
		{
			role: "assistant",
			text: "host 版 m1",
			at: 2000,
			agent: agentOf("m1", "host 版 m1", { kind: "worker", id: "t1", name: "工人" }),
		},
		{ role: "assistant", text: "完成", at: 3000 },
	];
	const display: TranscriptMessage[] = [
		{
			role: "assistant",
			text: "镜像版 m1",
			at: 2500,
			agent: agentOf("m1", "镜像版 m1", { kind: "worker", id: "t1", name: "工人" }),
		},
		{
			role: "assistant",
			text: "工人提问",
			at: 1500,
			agent: agentOf("m2", "工人提问", { kind: "worker", id: "t1", name: "工人" }),
		},
		{
			role: "assistant",
			text: "重复的 m2",
			at: 1600,
			agent: agentOf("m2", "重复的 m2", { kind: "worker", id: "t1", name: "工人" }),
		},
	];

	const merged = mergeTaskTranscript(host, display);
	assert.deepEqual(merged.map(textOf), ["开始", "工人提问", "镜像版 m1", "完成"]);
	assert.equal(merged[2]!.at, 2000, "同 id 的位置取执行 transcript 的 at");
	assert.equal(merged.filter((message) => message.agent?.messageId === "m2").length, 1);
});

test("merge：host 内部同 messageId 也只留一条；展示非 agent.message 条目不入合并", () => {
	const host: TranscriptMessage[] = [
		{
			role: "assistant",
			text: "第一次",
			at: 1000,
			agent: agentOf("m1", "第一次", { kind: "worker", id: "t1", name: "工人" }),
		},
		{
			role: "assistant",
			text: "第二次",
			at: 1100,
			agent: agentOf("m1", "第二次", { kind: "worker", id: "t1", name: "工人" }),
		},
	];
	const display: TranscriptMessage[] = [
		{ role: "assistant", text: "【进度】纯镜像", at: 1200 },
		{ role: "user", text: "主人回话", at: 1300 },
	];
	const merged = mergeTaskTranscript(host, display);
	assert.deepEqual(merged.map(textOf), ["第一次"]);
});

test("normalizeExecutionUserText：[来源] 归一化、[插话]/[续行] 隐藏、普通文本不动", () => {
	assert.deepEqual(
		normalizeExecutionUserText(
			"[来源] 这条来自「总管」，不是主人本人输入。\n\n把登录超时改成 30s",
		),
		{
			kind: "agent",
			from: { kind: "chief", id: "chief", name: "总管" },
			text: "把登录超时改成 30s",
		},
	);
	assert.deepEqual(
		normalizeExecutionUserText(
			"[来源] 这条来自「总管」（chief），不是主人本人输入。\n\n第二段",
		),
		{
			kind: "agent",
			from: { kind: "chief", id: "chief", name: "总管" },
			text: "第二段",
		},
	);
	assert.deepEqual(normalizeExecutionUserText("[来源] 总管回话：\n\n按 A 方案继续"), {
		kind: "agent",
		from: { kind: "chief", id: "chief", name: "总管" },
		text: "按 A 方案继续",
	});
	assert.deepEqual(normalizeExecutionUserText("[插话]\n换成 A"), {
		kind: "hidden",
		text: "换成 A",
	});
	assert.deepEqual(
		normalizeExecutionUserText("[续行]\n预算内自动接轮（第 2 段续轮）。继续按 TASK.md 推进："),
		{
			kind: "hidden",
			text: "预算内自动接轮（第 2 段续轮）。继续按 TASK.md 推进：",
		},
	);
	assert.deepEqual(normalizeExecutionUserText("[来源] 这条来自「总管」，不是主人本人输入。\n\n"), {
		kind: "hidden",
		text: "",
	});
	assert.deepEqual(normalizeExecutionUserText("主人真的说了这句话"), {
		kind: "plain",
		text: "主人真的说了这句话",
	});
});

test("merge：执行侧 [来源] 变总管来信、[续行]/[插话] 不出现；入站 request/answer 镜像只留执行侧一份", () => {
	const execution: TranscriptMessage[] = [
		{ role: "user", text: "[来源] 这条来自「总管」，不是主人本人输入。\n\n修登录", at: 1000 },
		{ role: "assistant", text: "修好了", at: 2000 },
		{ role: "user", text: "[续行]\n预算内自动接轮", at: 2200 },
		{ role: "user", text: "[插话]\n换一条路", at: 2300 },
	];
	const display: TranscriptMessage[] = [
		{
			role: "user",
			text: "修登录",
			at: 900,
			agent: {
				...agentOf("m-request", "修登录", { kind: "chief", id: "chief", name: "总管" })!,
				messageKind: "request",
			},
		},
		{
			role: "user",
			text: "按 A 继续",
			at: 2400,
			agent: { ...agentOf("m-answer", "按 A 继续", { kind: "chief", id: "chief", name: "总管" })!, messageKind: "answer" },
		},
		{
			role: "assistant",
			text: "工人报告",
			at: 2100,
			agent: agentOf("m-report", "工人报告", { kind: "worker", id: "t1", name: "工人" }),
		},
	];
	const merged = mergeTaskTranscript(execution, display);
	assert.deepEqual(merged.map(textOf), ["修登录", "修好了", "工人报告"]);
	assert.equal(merged[0]!.author?.kind, "chief", "总管来信不显示成主人");
	assert.equal(merged[0]!.author?.name, "总管");
	assert.equal(merged.filter((message) => message.agent?.messageId === "m-report").length, 1);
	assert.equal(merged.some((message) => message.agent?.messageId === "m-request"), false);
	assert.equal(merged.some((message) => message.agent?.messageId === "m-answer"), false);
});

test("merge：跨 task 共用一张 messageId 表，执行侧同 id 只留第一条", () => {
	const execution: TranscriptMessage[] = [
		{
			role: "assistant",
			text: "task1 报告",
			at: 1000,
			agent: agentOf("m1", "task1 报告", { kind: "worker", id: "t1", name: "工人" }),
		},
		{
			role: "assistant",
			text: "task2 同 id",
			at: 2000,
			agent: agentOf("m1", "task2 同 id", { kind: "worker", id: "t2", name: "工人" }),
		},
	];
	const display: TranscriptMessage[] = [
		{
			role: "assistant",
			text: "镜像版",
			at: 1500,
			agent: agentOf("m1", "镜像版", { kind: "worker", id: "t1", name: "工人" }),
		},
	];
	const merged = mergeTaskTranscript(execution, display);
	assert.equal(merged.length, 1);
	assert.equal(merged[0]!.text, "镜像版", "同 id 用镜像正文");
	assert.equal(merged[0]!.at, 1000, "位置跟执行侧");
});

test("timeout 开关：缺省 1500；正数覆盖；非法 / 非正数回落缺省", () => {
	assert.equal(taskTranscriptTimeoutMs({} as NodeJS.ProcessEnv), 1500);
	assert.equal(
		taskTranscriptTimeoutMs({ TASK_SESSION_POOL_READ_TIMEOUT_MS: "80" } as NodeJS.ProcessEnv),
		80,
	);
	assert.equal(
		taskTranscriptTimeoutMs({ TASK_SESSION_POOL_READ_TIMEOUT_MS: "0" } as NodeJS.ProcessEnv),
		1500,
	);
	assert.equal(
		taskTranscriptTimeoutMs({ TASK_SESSION_POOL_READ_TIMEOUT_MS: "nope" } as NodeJS.ProcessEnv),
		1500,
	);
});

test("toTaskSessionMessages：总管来信标 in/chief；[续行]/[插话] 不冒充主人；report 只一条", () => {
	const messages: TranscriptMessage[] = [
		{ role: "user", text: "[来源] 这条来自「总管」，不是主人本人输入。\n\n修登录", at: 1000 },
		{ role: "user", text: "[续行]\n预算内自动接轮", at: 1200 },
		{ role: "assistant", text: "修好了", at: 2000 },
	];
	const merged = mergeTaskTranscript(messages, []);
	const out = toTaskSessionMessages(merged, 200);
	assert.deepEqual(
		out.map((message) => [message.direction, message.fromKind, message.fromName, message.body]),
		[
			["in", "chief", "总管", "修登录"],
			["in", "worker", "工人", "修好了"],
		],
	);
	assert.equal(out.some((message) => message.fromKind === "human"), false);
});

test("toTaskSessionMessages：user=主人 out、assistant=工人 in、agent 按发送者", () => {
	const messages: TranscriptMessage[] = [
		{ role: "user", text: "请修", at: 1000 },
		{ role: "assistant", text: "  ", at: 1500 },
		{ role: "assistant", text: "修好了", at: 2000 },
		{
			role: "assistant",
			text: "工人汇报",
			at: 3000,
			agent: agentOf("m1", "工人汇报", { kind: "worker", id: "t1", name: "工人" }),
		},
		{
			role: "user",
			text: "总管答复",
			at: 4000,
			agent: agentOf("m2", "总管答复", { kind: "chief", id: "chief", name: "总管" }),
		},
	];
	const out = toTaskSessionMessages(messages, 200);
	assert.deepEqual(
		out.map((message) => [message.direction, message.fromKind, message.body]),
		[
			["out", "human", "请修"],
			["in", "worker", "修好了"],
			["in", "worker", "工人汇报"],
			["out", "chief", "总管答复"],
		],
	);
});

test("toTaskSessionMessages：外部运行时合成的 synthesized 标记透传；普通消息不带", () => {
	const source = agentOf("m-syn", "外部报告", { kind: "worker", id: "t1", name: "工人" })!;
	const entries = [
		{
			id: 1,
			kind: "agent.message",
			data: { ...source, direction: "in", synthesized: true },
			model: [{ role: "user", content: "外部报告", timestamp: 1000 }],
		},
		{
			id: 2,
			kind: "agent.message",
			data: { ...source, messageId: "m-plain", direction: "in" },
			model: [{ role: "user", content: "普通报告", timestamp: 2000 }],
		},
	];
	const folded = foldTranscriptEntries("task-t", entries as never);
	assert.equal(folded[0]?.synthesized, true, "fold 层保留 synthesized");
	assert.equal(folded[1]?.synthesized, undefined, "普通消息不凭空标记");
	const detail = toTaskSessionMessages(folded, 200);
	assert.equal(detail[0]?.synthesized, true, "任务详情投影透传 synthesized");
	assert.equal(detail[1]?.synthesized, undefined);
});

// ── 定位 / 降级 ────────────────────────────────────────────────────────────

test("locate：多 task 部分缺失 session.json → partial_session，不投影半份", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-aaaa";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: 7, runtime: "host" } },
			{ dir: "02-task" },
		]);
		assert.deepEqual(locateHostSessions(workRoot, ticketId), {
			ok: false,
			reason: "partial_session",
		});
	});
});

test("locate：只跳非 host；一个 host 都没有 → no_task_session；未知票 → no_ticket", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-bbbb";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: 11, runtime: "host" } },
			{ dir: "02-task", session: { conversationId: 12, runtime: "host" } },
			{ dir: "03-task", session: { conversationId: 13, runtime: "pool" } },
		]);
		const located = locateHostSessions(workRoot, ticketId);
		assert.ok(located.ok);
		assert.deepEqual(
			located.sessions.map((session) => session.conversationId),
			[11, 12],
		);
		assert.deepEqual(locateHostSessions(workRoot, "t-nope"), {
			ok: false,
			reason: "no_ticket",
		});
	});

	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-cccc";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: 21, runtime: "pool" } },
		]);
		assert.deepEqual(locateHostSessions(workRoot, ticketId), {
			ok: false,
			reason: "no_task_session",
		});
	});
});

test("locate：store 标记优先——store:host 无 runtime 也投影；store:pool 盖过 runtime:host；纯旧票跳过", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-cccc";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: 51, store: "host" } },
			{ dir: "02-task", session: { conversationId: 52, store: "pool", runtime: "host" } },
			// 旧票：既没有 store 也没有 runtime —— 切片 A 的旧路径本来就不投影。
			{ dir: "03-task", session: { conversationId: 53 } },
		]);
		const located = locateHostSessions(workRoot, ticketId);
		assert.ok(located.ok);
		assert.deepEqual(
			located.sessions.map((session) => session.conversationId),
			[51],
			"显式 store 优先；legacy 旧票不猜",
		);
	});
});

test("locate：store:main = 主库执行会话，host 投影不适用（main_store）", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-cccc3";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: 61, store: "main", runtime: "host" } },
		]);
		assert.deepEqual(locateHostSessions(workRoot, ticketId), {
			ok: false,
			reason: "main_store",
		});
	});
});

test("project：store:main 直接返回 main_store，不打开 host 库", async () => {
	await withUnifyMode("host-main", async () => {
		await withTempDir(async (dir) => {
			const workRoot = join(dir, "runs");
			const ticketId = "t-20261212-000000-cccc4";
			seedTicket(workRoot, ticketId, [
				{ dir: "01-task", session: { conversationId: 62, store: "main", runtime: "host" } },
			]);
			const result = await projectTaskTranscript({
				workRoot,
				ticketId,
				displayMessages: [],
			});
			assert.deepEqual(result, { ok: false, reason: "main_store", tasks: 0 });
		});
	});
});

test("project：store:host（无 runtime）也能走只读投影", async () => {
	await withTempDir(async (dir) => {
		const hostDbDir = join(dir, "worker-host");
		mkdirSync(hostDbDir, { recursive: true });
		const ids = await seedHostDb(join(hostDbDir, "host.sqlite"), [
			[{ role: "user", text: "store 新票", at: 1000 }],
		]);
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-cccc2";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: ids[0]!, store: "host" } },
		]);
		await withUnifyMode("host-read", async () => {
			const result = await projectTaskTranscript({
				workRoot,
				ticketId,
				hostDbDir,
				displayMessages: [],
			});
			assert.ok(result.ok);
			assert.deepEqual(result.messages.map(textOf), ["store 新票"]);
		});
	});
});

test("project：开关关 / host 库缺失 / 部分缺失都回退 ok:false", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-dddd";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: 31, runtime: "host" } },
		]);
		await withUnifyMode("off", async () => {
			const result = await projectTaskTranscript({
				workRoot,
				ticketId,
				hostDbDir: join(dir, "worker-host"),
				displayMessages: [],
			});
			assert.deepEqual(result, { ok: false, reason: "switch_off", tasks: 0 });
		});
		await withUnifyMode("host-read", async () => {
			const missingDb = await projectTaskTranscript({
				workRoot,
				ticketId,
				hostDbDir: join(dir, "worker-host"),
				displayMessages: [],
			});
			assert.deepEqual(missingDb, { ok: false, reason: "db_missing", tasks: 1 });
		});
	});

	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-eeee";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: 41, runtime: "host" } },
			{ dir: "02-task" },
		]);
		const hostDbDir = join(dir, "worker-host");
		mkdirSync(hostDbDir, { recursive: true });
		const ids = await seedHostDb(join(hostDbDir, "host.sqlite"), [
			[{ role: "user", text: "开始", at: 1000 }],
		]);
		assert.equal(ids.length, 1);
		await withUnifyMode("host-read", async () => {
			const result = await projectTaskTranscript({
				workRoot,
				ticketId,
				hostDbDir,
				displayMessages: [],
			});
			assert.deepEqual(result, { ok: false, reason: "partial_session", tasks: 0 });
		});
	});
});

// ── 真 host 库只读 ─────────────────────────────────────────────────────────

test("真 host 库：多 task 按 at 合并；只读打开后库文件一个字节不变、零 commit", async () => {
	await withTempDir(async (dir) => {
		const hostDbDir = join(dir, "worker-host");
		mkdirSync(hostDbDir, { recursive: true });
		const dbPath = join(hostDbDir, "host.sqlite");
		const ids = await seedHostDb(dbPath, [
			[
				{ role: "user", text: "task1 开始", at: 1000 },
				{ role: "assistant", text: "task1 完成", at: 4000 },
			],
			[
				{ role: "user", text: "task2 开始", at: 2000 },
				{ role: "assistant", text: "task2 完成", at: 3000 },
			],
		]);
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-ffff";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: ids[0]!, runtime: "host" } },
			{ dir: "02-task", session: { conversationId: ids[1]!, runtime: "host" } },
		]);
		const before = createHash("sha256").update(readFileSync(dbPath)).digest("hex");

		await withUnifyMode("host-read", async () => {
			const first = await projectTaskTranscript({
				workRoot,
				ticketId,
				hostDbDir,
				displayMessages: [],
			});
			assert.ok(first.ok);
			assert.equal(first.tasks, 2);
			assert.deepEqual(first.messages.map(textOf), [
				"task1 开始",
				"task2 开始",
				"task2 完成",
				"task1 完成",
			]);

			// 假 storage（真实只读库外面套一层计数 Proxy）：证明投影链路零 commit。
			let commits = 0;
			let opened = 0;
			const counted = async (path: string): Promise<Storage> => {
				opened += 1;
				const storage = await openReadOnlyHostStorage(path);
				return new Proxy(storage, {
					get(target, property) {
						if (property === "commit") {
							return (...args: Parameters<Storage["commit"]>) => {
								commits += 1;
								return target.commit(...args);
							};
						}
						const value = Reflect.get(target, property, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				}) as Storage;
			};
			const second = await projectTaskTranscript({
				workRoot,
				ticketId,
				hostDbDir,
				displayMessages: [],
				deps: { openStorage: counted },
			});
			assert.ok(second.ok);
			assert.equal(opened, 1);
			assert.equal(commits, 0, "只读投影不应调用 Storage.commit");
		});

		const after = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
		assert.equal(after, before, "host 库文件内容不应变化");
	});
});

test("真 host 库：writer 还开着时，只读投影能读到新提交（WAL 读穿）", async () => {
	await withTempDir(async (dir) => {
		const hostDbDir = join(dir, "worker-host");
		mkdirSync(hostDbDir, { recursive: true });
		const dbPath = join(hostDbDir, "host.sqlite");
		const storage = await openNodeSqliteStorage(dbPath);
		const harness = await Harness.open(
			storage,
			{
				models: createModels(),
				registry: createRegistry(),
				settings: {
					retry: { enabled: false },
					progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
				},
			},
			CTX,
		);
		try {
			const conversation = await harness.createConversation(
				{ ownership: { kind: "ownerless" } },
				CTX,
			);
			const conversationId = Number(conversation.id);
			await conversation.submit(
				{ type: "write", entry: userEntry("第一段", 1000) as never },
				CTX,
			);
			const workRoot = join(dir, "runs");
			const ticketId = "t-20261212-000000-gggg";
			seedTicket(workRoot, ticketId, [
				{ dir: "01-task", session: { conversationId, runtime: "host" } },
			]);
			await withUnifyMode("host-read", async () => {
				const first = await projectTaskTranscript({
					workRoot,
					ticketId,
					hostDbDir,
					displayMessages: [],
				});
				assert.ok(first.ok);
				assert.deepEqual(first.messages.map(textOf), ["第一段"]);

				await conversation.submit(
					{ type: "write", entry: assistantEntry("第二段", 2000) as never },
					CTX,
				);
				const second = await projectTaskTranscript({
					workRoot,
					ticketId,
					hostDbDir,
					displayMessages: [],
				});
				assert.ok(second.ok);
				assert.deepEqual(second.messages.map(textOf), ["第一段", "第二段"]);
			});
		} finally {
			await harness.close(CTX);
		}
	});
});
