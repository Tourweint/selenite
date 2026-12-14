/**
 * pool 读穿 Batch 3：故障注入与端点降级。
 *
 * 覆盖：pool 库缺失 / 被删除 / schema 不兼容 / 会话缺失 / 打开失败 / 读失败 /
 * WAL hot / 整体超时 / 部分 session 缺失 / mixed store。
 *
 * 验收口径：
 * - 所有失败都返回明确原因码，调用方回退旧镜像，不抛、不 500；
 * - `/messages` 有展示会话时始终 200（回退展示镜像），无展示会话时 404（旧行为）；
 * - 日志只记原因码 + 任务数，不记票号 / 正文，同一票同一原因 warn-once。
 *
 * 临时目录 seed 真 durable 库；不碰真实 `.data`。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";

const root = mkdtempSync(join(tmpdir(), "lifediary-pool-faults-"));
const workRoot = join(root, "runs");
const poolDbDir = join(root, "worker-pool");
mkdirSync(workRoot, { recursive: true });
mkdirSync(poolDbDir, { recursive: true });

process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_GATE_AUDIT_PATH = join(root, "gate-blocks.jsonl");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.MEMORY_ENABLED = "false";
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHIEF_PARTNER = "false";
process.env.COMPANIONS_ENABLED = "false";
process.env.CHANCELLOR_ENABLED = "false";
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.LLM_PROVIDER = "faux";
process.env.CHANCELLOR_WORK_ROOT = workRoot;
process.env.WORKER_POOL_DB_DIR = poolDbDir;
process.env.TASK_SESSION_POOL_READ = "on";
delete process.env.TASK_SESSION_UNIFY;

const CTX = BACKGROUND_CONTEXT;

const { installRealAgentDelegationPort } = await import(
	"./agent-delegation-port.test-support.ts"
);
installRealAgentDelegationPort();

const { Hono } = await import("hono");
const { mountAgentChatReadApi } = await import("./agent-chat-api.ts");
const { ensureTaskConversation, appendTaskEvent } = await import(
	"./task-conversation.ts"
);
const {
	projectTaskTranscript,
	resetHostTranscriptWarningsForTest,
} = await import("./host-transcript.ts");
const {
	agentMessage,
	hashFile,
	rawEntry,
	seedDurableDb,
	seedTicket,
	withEnv,
	withTempDir,
} = await import("./pool-read.test-support.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 没开过 */
	}
	try {
		const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
		partnersStore().close();
	} catch {
		/* 没开过 */
	}
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	} catch {
		/* Windows 句柄延迟释放：留给系统清 */
	}
});

function makeApp(): InstanceType<typeof Hono> {
	const app = new Hono();
	mountAgentChatReadApi(app);
	return app;
}

async function seedDisplay(ticketId: string, text: string): Promise<void> {
	const chat = await ensureTaskConversation(ticketId);
	assert.ok(chat, "夹具应能建展示会话");
	await appendTaskEvent(ticketId, { kind: "notice", text });
}

async function getMessages(ticketId: string): Promise<{
	status: number;
	texts: string[];
}> {
	const app = makeApp();
	const response = await app.request(
		`/api/v1/agent/chat/task-${ticketId}/messages?limit=50`,
	);
	const payload = (await response.json()) as {
		messages?: Array<{ text?: string }>;
	};
	return {
		status: response.status,
		texts: (payload.messages ?? [])
			.map((message) => message.text ?? "")
			.filter((text) => text !== ""),
	};
}

async function getMessagesPayload(ticketId: string): Promise<{
	status: number;
	messages: Array<Record<string, unknown>>;
}> {
	const app = makeApp();
	const response = await app.request(
		`/api/v1/agent/chat/task-${ticketId}/messages?limit=50`,
	);
	const payload = (await response.json()) as {
		messages?: Array<Record<string, unknown>>;
	};
	return { status: response.status, messages: payload.messages ?? [] };
}

// ── 读取失败原因码矩阵 ────────────────────────────────────────────────────

test("故障矩阵：缺库 / 删库 / schema / 会话缺失 / 打开失败 / 读失败 → 原因码", async () => {
	await withTempDir(async (dir) => {
		const poolDir = join(dir, "worker-pool");
		mkdirSync(poolDir, { recursive: true });
		const work = join(dir, "runs");
		const project = (ticketId: string) =>
			projectTaskTranscript({
				workRoot: work,
				ticketId,
				poolDbDir: poolDir,
				displayMessages: [],
			});

		// 1. pool 进程从未启动 / 库缺失。
		const missing = "t-20261212-000000-ft-missing";
		seedTicket(work, missing, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: 1, poolIndex: 0 } }],
		});
		assert.deepEqual(await project(missing), {
			ok: false,
			reason: "db_missing",
			tasks: 1,
		});

		// 2. 库被删除（曾经 seed 过，读前文件消失）。
		const deleted = "t-20261212-000000-ft-deleted";
		const deletedDb = join(poolDir, "pool-6.sqlite");
		const deletedIds = await seedDurableDb(deletedDb, [
			[{ kind: "assistant", text: "将被删除", at: 1000 }],
		]);
		seedTicket(work, deleted, {
			employee: "pool",
			tasks: [
				{ dir: "01-task", session: { conversationId: deletedIds[0], poolIndex: 6 } },
			],
		});
		rmSync(deletedDb, { force: true });
		assert.deepEqual(await project(deleted), {
			ok: false,
			reason: "db_missing",
			tasks: 1,
		});

		// 3. schema 比当前新 / 比当前旧：只读 facade 拒绝真迁移。
		const newer = "t-20261212-000000-ft-newer";
		const newerDb = join(poolDir, "pool-7.sqlite");
		const newerRaw = new DatabaseSync(newerDb);
		newerRaw.exec(
			"CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL)",
		);
		newerRaw.exec("INSERT INTO durable_schema VALUES (1, 999)");
		newerRaw.close();
		seedTicket(work, newer, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: 1, poolIndex: 7 } }],
		});
		assert.deepEqual(await project(newer), {
			ok: false,
			reason: "schema_incompatible",
			tasks: 1,
		});

		const older = "t-20261212-000000-ft-older";
		const olderDb = join(poolDir, "pool-8.sqlite");
		const olderRaw = new DatabaseSync(olderDb);
		olderRaw.exec(
			"CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL)",
		);
		olderRaw.exec("INSERT INTO durable_schema VALUES (1, 1)");
		olderRaw.close();
		seedTicket(work, older, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: 1, poolIndex: 8 } }],
		});
		assert.deepEqual(await project(older), {
			ok: false,
			reason: "schema_incompatible",
			tasks: 1,
		});

		// 4. 库在、会话不在（pool 侧已回收 / 会话被清理）。
		const missingConversation = "t-20261212-000000-ft-conv";
		const liveDb = join(poolDir, "pool-0.sqlite");
		const liveIds = await seedDurableDb(liveDb, [
			[{ kind: "assistant", text: "真实会话", at: 1000 }],
		]);
		seedTicket(work, missingConversation, {
			employee: "pool",
			tasks: [
				{
					dir: "01-task",
					session: { conversationId: liveIds[0] + 100, poolIndex: 0 },
				},
			],
		});
		assert.deepEqual(await project(missingConversation), {
			ok: false,
			reason: "conversation_missing",
			tasks: 1,
		});

		// 5. 文件不是 SQLite：打开失败，不抛。
		const garbage = "t-20261212-000000-ft-garbage";
		writeFileSync(join(poolDir, "pool-9.sqlite"), "not a sqlite database", "utf8");
		seedTicket(work, garbage, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: 1, poolIndex: 9 } }],
		});
		assert.deepEqual(await project(garbage), {
			ok: false,
			reason: "open_failed",
			tasks: 1,
		});

		// 6. 打开成功、读会话时抛错。
		const readFailed = "t-20261212-000000-ft-read";
		seedTicket(work, readFailed, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: liveIds[0], poolIndex: 0 } }],
		});
		assert.deepEqual(
			await projectTaskTranscript({
				workRoot: work,
				ticketId: readFailed,
				poolDbDir: poolDir,
				displayMessages: [],
				deps: {
					openHarness: async () => ({
						conversation: async () => {
							throw new Error("boom");
						},
						close: async () => undefined,
					}),
				},
			}),
			{ ok: false, reason: "read_failed", tasks: 1 },
		);
	});
});

// ── WAL hot ───────────────────────────────────────────────────────────────

test("WAL hot：写进程还开着时只读投影成功，db / -wal 不变", async () => {
	await withTempDir(async (dir) => {
		const poolDir = join(dir, "worker-pool");
		mkdirSync(poolDir, { recursive: true });
		const dbPath = join(poolDir, "pool-0.sqlite");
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
			for (const entry of [
				{ kind: "user" as const, text: "[来源] 这条来自「总管」，不是主人本人输入。\n\n热读", at: 1000 },
				{ kind: "toolCall" as const, name: "bash", at: 2000, callId: "call-hot" },
				{ kind: "toolResult" as const, at: 2100, callId: "call-hot", text: "ok" },
				{ kind: "assistant" as const, text: "热读完成", at: 3000 },
			]) {
				await conversation.submit(
					{ type: "write", entry: rawEntry(entry) as never },
					CTX,
				);
			}

			const work = join(dir, "runs");
			const ticketId = "t-20261212-000000-ft-wal";
			seedTicket(work, ticketId, {
				employee: "pool",
				tasks: [
					{ dir: "01-task", session: { conversationId, poolIndex: 0 } },
				],
			});

			const before = { db: hashFile(dbPath), wal: hashFile(`${dbPath}-wal`) };
			assert.ok(before.wal, "写进程活着时 -wal 应存在");
			const result = await projectTaskTranscript({
				workRoot: work,
				ticketId,
				poolDbDir: poolDir,
				displayMessages: [],
			});
			assert.ok(result.ok, "WAL hot 应能读");
			assert.deepEqual(
				result.messages.map((message) => message.text),
				["热读", "热读完成"],
			);
			assert.equal(result.messages[0]!.author?.kind, "chief");
			assert.ok(
				result.messages[1]!.steps?.some((step) => step.name === "bash"),
				"工具步骤应保留",
			);
			assert.equal(hashFile(dbPath), before.db, "db 文件不变");
			assert.equal(hashFile(`${dbPath}-wal`), before.wal, "-wal 文件不变");
		} finally {
			await harness.close(CTX);
		}
	});
});

// ── 超时 / 部分缺失 / 混合 ────────────────────────────────────────────────

test("故障注入：超时 / 部分 session 缺失 / mixed store 全部回退且不阻塞", async () => {
	await withTempDir(async (dir) => {
		const poolDir = join(dir, "worker-pool");
		mkdirSync(poolDir, { recursive: true });
		const ids = await seedDurableDb(join(poolDir, "pool-0.sqlite"), [
			[{ kind: "assistant", text: "慢会话", at: 1000 }],
		]);
		const work = join(dir, "runs");

		const slow = "t-20261212-000000-ft-timeout";
		seedTicket(work, slow, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: ids[0], poolIndex: 0 } }],
		});
		await withEnv({ TASK_SESSION_POOL_READ_TIMEOUT_MS: "20" }, async () => {
			const started = Date.now();
			const result = await projectTaskTranscript({
				workRoot: work,
				ticketId: slow,
				poolDbDir: poolDir,
				displayMessages: [],
				deps: {
					openStorage: async (dbPath) => {
						await new Promise((resolve) => setTimeout(resolve, 80));
						const { openReadOnlyStorage } = await import("./transcript-readonly.ts");
						return openReadOnlyStorage(dbPath);
					},
				},
			});
			const elapsed = Date.now() - started;
			assert.deepEqual(result, { ok: false, reason: "timeout", tasks: 1 });
			assert.ok(elapsed < 300, `超时应快速回退，实际 ${elapsed}ms`);
			// 让后台读取收尾，避免临时目录删除时还持有句柄。
			await new Promise((resolve) => setTimeout(resolve, 120));
		});

		const partial = "t-20261212-000000-ft-partial";
		seedTicket(work, partial, {
			employee: "pool",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: ids[0], poolIndex: 0 } },
				{ dir: "02-task" },
			],
		});
		assert.deepEqual(
			await projectTaskTranscript({
				workRoot: work,
				ticketId: partial,
				poolDbDir: poolDir,
				displayMessages: [],
			}),
			{ ok: false, reason: "partial_session", tasks: 0 },
		);

		const mixed = "t-20261212-000000-ft-mixed";
		seedTicket(work, mixed, {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: 91, store: "host" } },
				{ dir: "02-task", session: { conversationId: ids[0], poolIndex: 0 } },
			],
		});
		assert.deepEqual(
			await projectTaskTranscript({
				workRoot: work,
				ticketId: mixed,
				poolDbDir: poolDir,
				displayMessages: [],
			}),
			{ ok: false, reason: "mixed_store", tasks: 0 },
		);
	});
});

// ── 日志口径 ──────────────────────────────────────────────────────────────

test("日志：只记 reason + tasks，不记票号 / 正文；同票同原因 warn-once", async () => {
	await withTempDir(async (dir) => {
		const poolDir = join(dir, "worker-pool");
		mkdirSync(poolDir, { recursive: true });
		const work = join(dir, "runs");
		const ticketId = "t-20261212-000000-ft-log";
		seedTicket(work, ticketId, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: 1, poolIndex: 0 } }],
		});

		const warnings: string[] = [];
		const original = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map((value) => String(value)).join(" "));
		};
		try {
			resetHostTranscriptWarningsForTest();
			await projectTaskTranscript({
				workRoot: work,
				ticketId,
				poolDbDir: poolDir,
				displayMessages: [],
			});
			await projectTaskTranscript({
				workRoot: work,
				ticketId,
				poolDbDir: poolDir,
				displayMessages: [],
			});
		} finally {
			console.warn = original;
		}
		assert.equal(warnings.length, 1, "同票同原因只告警一次");
		assert.match(warnings[0]!, /reason=db_missing/);
		assert.match(warnings[0]!, /tasks=1/);
		assert.equal(warnings[0]!.includes(ticketId), false, "不记票号");
		assert.equal(warnings[0]!.includes("01-task"), false, "不记任务目录");
		assert.equal(warnings[0]!.includes("消息"), false, "不记正文");

		// 正常形态不告警：main_store / pool_read_disabled / switch_off。
		const mainTicket = "t-20261212-000000-ft-log-main";
		seedTicket(work, mainTicket, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 2, store: "main" } }],
		});
		const quiet: string[] = [];
		console.warn = (...args: unknown[]) => {
			quiet.push(args.map((value) => String(value)).join(" "));
		};
		try {
			resetHostTranscriptWarningsForTest();
			await projectTaskTranscript({
				workRoot: work,
				ticketId: mainTicket,
				poolDbDir: poolDir,
				displayMessages: [],
			});
			await withEnv({ TASK_SESSION_POOL_READ: "off" }, async () => {
				await projectTaskTranscript({
					workRoot: work,
					ticketId,
					poolDbDir: poolDir,
					displayMessages: [],
				});
			});
			await withEnv({ TASK_SESSION_UNIFY: "off", TASK_SESSION_POOL_READ: "on" }, async () => {
				await projectTaskTranscript({
					workRoot: work,
					ticketId,
					poolDbDir: poolDir,
					displayMessages: [],
				});
			});
		} finally {
			console.warn = original;
		}
		assert.deepEqual(quiet, [], "main_store / pool_read_disabled / switch_off 不告警");
	});
});

// ── 端点降级：有展示会话就必须 200 ─────────────────────────────────────────

test("GET /messages 故障降级：缺库 / schema / 部分缺失 / mixed 都 200 回旧镜像", async () => {
	// 准备一个正常 pool 库（部分缺失用）。
	const liveIds = await seedDurableDb(join(poolDbDir, "pool-0.sqlite"), [
		[{ kind: "assistant", text: "pool 活会话", at: 1000 }],
	]);

	const missingTicket = "t-20261212-000000-api-missing";
	seedTicket(workRoot, missingTicket, {
		employee: "pool",
		tasks: [{ dir: "01-task", session: { conversationId: 1, poolIndex: 10 } }],
	});

	const schemaTicket = "t-20261212-000000-api-schema";
	const schemaDb = join(poolDbDir, "pool-11.sqlite");
	const rawSchema = new DatabaseSync(schemaDb);
	rawSchema.exec(
		"CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL)",
	);
	rawSchema.exec("INSERT INTO durable_schema VALUES (1, 999)");
	rawSchema.close();
	seedTicket(workRoot, schemaTicket, {
		employee: "pool",
		tasks: [{ dir: "01-task", session: { conversationId: 1, poolIndex: 11 } }],
	});

	const partialTicket = "t-20261212-000000-api-partial";
	seedTicket(workRoot, partialTicket, {
		employee: "pool",
		taskCount: 2,
		tasks: [
			{ dir: "01-task", session: { conversationId: liveIds[0], poolIndex: 0 } },
			{ dir: "02-task" },
		],
	});

	const mixedTicket = "t-20261212-000000-api-mixed";
	seedTicket(workRoot, mixedTicket, {
		employee: "host",
		taskCount: 2,
		tasks: [
			{ dir: "01-task", session: { conversationId: 92, store: "host" } },
			{ dir: "02-task", session: { conversationId: liveIds[0], poolIndex: 0 } },
		],
	});

	resetHostTranscriptWarningsForTest();
	for (const [ticketId, marker] of [
		[missingTicket, "旧镜像-缺库"],
		[schemaTicket, "旧镜像-schema"],
		[partialTicket, "旧镜像-部分"],
		[mixedTicket, "旧镜像-混合"],
	] as const) {
		await seedDisplay(ticketId, marker);
		const result = await getMessages(ticketId);
		assert.equal(result.status, 200, `${marker} 不能 500 / 白屏`);
		assert.ok(
			result.texts.some((text) => text.includes(marker)),
			`${marker} 应回退展示镜像`,
		);
	}

	// 没有展示会话：回到旧行为 404，不是 500。
	const noDisplayTicket = "t-20261212-000000-api-nodisplay";
	seedTicket(workRoot, noDisplayTicket, {
		employee: "pool",
		tasks: [{ dir: "01-task", session: { conversationId: 1, poolIndex: 12 } }],
	});
	assert.equal((await getMessages(noDisplayTicket)).status, 404);

	// 展示会话有 report 镜像时也只出现一次（回退不放大）。
	const reportTicket = "t-20261212-000000-api-report";
	seedTicket(workRoot, reportTicket, {
		employee: "pool",
		tasks: [{ dir: "01-task", session: { conversationId: 1, poolIndex: 13 } }],
	});
	await seedDisplay(reportTicket, "旧镜像-报告");
	await appendTaskEvent(reportTicket, {
		kind: "report",
		text: "报告正文",
		entryKind: "agent.message",
		data: {
			...agentMessage("m-fault-report", "report", "报告正文", 2000),
			direction: "out",
		},
	});
	const report = await getMessages(reportTicket);
	assert.equal(report.status, 200);
	assert.equal(
		report.texts.filter((text) => text.includes("报告正文")).length,
		1,
		"回退旧镜像也不能出现两遍报告",
	);
});

test("外部运行时合成：/messages 回退旧镜像时仍透传 synthesized，普通消息不带", async () => {
	// 外部 CLI 票（session_id）整单回退；对外合成的终态 report 只在展示镜像里。
	const synthesizedTicket = "t-20261212-000000-api-synth";
	seedTicket(workRoot, synthesizedTicket, {
		employee: "cli",
		tasks: [{ dir: "01-task", session: { session_id: "external-1" } }],
	});
	await appendTaskEvent(synthesizedTicket, {
		kind: "report",
		text: "外部报告",
		entryKind: "agent.message",
		data: {
			...agentMessage("m-synth", "report", "外部报告", 3000),
			direction: "out",
			synthesized: true,
		},
	});
	await appendTaskEvent(synthesizedTicket, {
		kind: "report",
		text: "普通报告",
		entryKind: "agent.message",
		data: {
			...agentMessage("m-plain", "report", "普通报告", 4000),
			direction: "out",
		},
	});
	const payload = await getMessagesPayload(synthesizedTicket);
	assert.equal(payload.status, 200);
	const synthesized = payload.messages.find(
		(message) => (message.agent as { messageId?: string } | undefined)?.messageId === "m-synth",
	);
	const plain = payload.messages.find(
		(message) => (message.agent as { messageId?: string } | undefined)?.messageId === "m-plain",
	);
	assert.equal(synthesized?.synthesized, true, "合成标记要透传到 /messages");
	assert.equal(plain?.synthesized, undefined, "普通消息不凭空带标记");
});
