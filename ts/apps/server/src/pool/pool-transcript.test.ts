/**
 * pool 读穿 Batch 1：定位器 / 只读读取 / 开关。
 *
 * 覆盖：
 * - 旧票 `{conversationId,poolIndex}`、新票 `store:"pool"`、外部 `session_id` 三种形态；
 * - 多个库、一个库多个 conversation 的合并顺序；
 * - 只读读取零 `Storage.commit`、库文件（db + 现存 -wal）hash 不变；
 * - 无 poolIndex / 未知 store / 外部 / 库缺失 / 会话缺失 / schema 不兼容 / 打开失败 / 读失败
 *   的明确原因码；
 * - `TASK_SESSION_POOL_READ` 缺省 on（2026-12-12 拍板，显式 off 回滚）、`TASK_SESSION_UNIFY=off` 总开关优先。
 *
 * 全部用临时目录，不碰真实 `.data`。
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { mergeTaskTranscript } from "../host-transcript.ts";
import { poolSessionReadEnabled } from "../task-session-unify.ts";
import {
	locatePoolSessions,
	poolDbDir,
	readPoolTranscripts,
	type PoolSessionRef,
} from "./pool-transcript.ts";

const CTX = BACKGROUND_CONTEXT;

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-pool-transcript-"));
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

/** 真 durable 库写若干会话，返回内部 id；写完关库（与产品读前状态一致）。 */
async function seedPoolDb(
	dbPath: string,
	conversations: ReadonlyArray<
		ReadonlyArray<{ role: "user" | "assistant"; text: string; at: number }>
	>,
): Promise<number[]> {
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
						entry: (entry.role === "user"
							? userEntry(entry.text, entry.at)
							: assistantEntry(entry.text, entry.at)) as never,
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

interface SessionFixture {
	conversationId?: number;
	poolIndex?: number;
	store?: string;
	runtime?: string;
	session_id?: string;
}

function seedTicket(
	workRoot: string,
	ticketId: string,
	tasks: ReadonlyArray<{ dir: string; session?: SessionFixture | null }>,
): void {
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
		if (task.session !== null && task.session !== undefined) {
			writeFileSync(join(dir, "session.json"), JSON.stringify(task.session), "utf8");
		}
	}
}

/** 在票目录里直接写坏 JSON / 留空 session。 */
function writeRawSession(workRoot: string, ticketId: string, dir: string, raw: string): void {
	const taskDir = join(workRoot, ticketId, dir);
	mkdirSync(taskDir, { recursive: true });
	writeFileSync(join(taskDir, "TASK.md"), "# fixture\n", "utf8");
	writeFileSync(join(taskDir, "session.json"), raw, "utf8");
}

function hash(file: string): string | null {
	if (!existsSync(file)) return null;
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

// ── 定位 ───────────────────────────────────────────────────────────────────

test("locate：旧票 / 新票都认领；外部 session_id、未知 store、host 不认领", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-pool-a";
		seedTicket(workRoot, ticketId, [
			// 真实旧 pool 票：只有 conversationId + poolIndex。
			{ dir: "01-task", session: { conversationId: 7, poolIndex: 0 } },
			// 新票：显式 store/runtime。
			{ dir: "02-task", session: { conversationId: 8, poolIndex: 1, store: "pool", runtime: "pool" } },
			// 外部 CLI：字符串 session_id。
			{ dir: "03-task", session: { session_id: "sess-abc" } },
			// 未知 store：不猜。
			{ dir: "04-task", session: { conversationId: 9, poolIndex: 0, store: "quantum" } },
			// host 票：不是 pool。
			{ dir: "05-task", session: { conversationId: 10, store: "host" } },
		]);
		const located = locatePoolSessions(workRoot, ticketId);
		assert.ok(located.ok);
		assert.deepEqual(located.sessions, [
			{ conversationId: 7, poolIndex: 0, dir: "01-task" },
			{ conversationId: 8, poolIndex: 1, dir: "02-task" },
		]);
	});
});

test("locate：三种 session.json 形态分别给出原因码", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");

		const legacyNoIndex = "t-20261212-000000-pool-b";
		seedTicket(workRoot, legacyNoIndex, [
			{ dir: "01-task", session: { conversationId: 11 } },
		]);
		assert.deepEqual(locatePoolSessions(workRoot, legacyNoIndex), {
			ok: false,
			reason: "no_pool_index",
		});

		const explicitNoIndex = "t-20261212-000000-pool-c";
		seedTicket(workRoot, explicitNoIndex, [
			{ dir: "01-task", session: { conversationId: 12, store: "pool" } },
		]);
		assert.deepEqual(locatePoolSessions(workRoot, explicitNoIndex), {
			ok: false,
			reason: "no_pool_index",
		});

		const external = "t-20261212-000000-pool-d";
		seedTicket(workRoot, external, [
			{ dir: "01-task", session: { session_id: "sess-xyz" } },
		]);
		assert.deepEqual(locatePoolSessions(workRoot, external), {
			ok: false,
			reason: "external_session",
		});

		const foreign = "t-20261212-000000-pool-e";
		seedTicket(workRoot, foreign, [
			{ dir: "01-task", session: { conversationId: 13, poolIndex: 0, store: "quantum" } },
		]);
		assert.deepEqual(locatePoolSessions(workRoot, foreign), {
			ok: false,
			reason: "foreign_store",
		});

		const hostOnly = "t-20261212-000000-pool-f";
		seedTicket(workRoot, hostOnly, [
			{ dir: "01-task", session: { conversationId: 14, store: "host" } },
			{ dir: "02-task", session: { conversationId: 15, store: "main" } },
		]);
		assert.deepEqual(locatePoolSessions(workRoot, hostOnly), {
			ok: false,
			reason: "no_pool_session",
		});

		const empty = "t-20261212-000000-pool-g";
		seedTicket(workRoot, empty, []);
		assert.deepEqual(locatePoolSessions(workRoot, empty), {
			ok: false,
			reason: "no_task_session",
		});

		assert.deepEqual(locatePoolSessions(workRoot, "t-nope"), {
			ok: false,
			reason: "no_ticket",
		});
	});
});

test("locate：有 TASK.md 缺 session.json → 整单 partial_session；坏 JSON → bad_session", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-pool-h";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: 21, poolIndex: 0 } },
			{ dir: "02-task" },
		]);
		assert.deepEqual(locatePoolSessions(workRoot, ticketId), {
			ok: false,
			reason: "partial_session",
		});

		const broken = "t-20261212-000000-pool-i";
		seedTicket(workRoot, broken, []);
		writeRawSession(workRoot, broken, "01-task", "{not json");
		assert.deepEqual(locatePoolSessions(workRoot, broken), {
			ok: false,
			reason: "bad_session",
		});

		// 显式 pool 但会话号不是正整数 → bad_session，不按 0 猜。
		const badId = "t-20261212-000000-pool-j";
		seedTicket(workRoot, badId, [
			{ dir: "01-task", session: { conversationId: 0, poolIndex: 0, store: "pool" } },
		]);
		assert.deepEqual(locatePoolSessions(workRoot, badId), {
			ok: false,
			reason: "bad_session",
		});
	});
});

// ── 读取 ───────────────────────────────────────────────────────────────────

test("read：两个库、一个库两个会话，按 poolIndex 分组各打开一次；跨 task 可按 at 合并", async () => {
	await withTempDir(async (dir) => {
		const poolDir = join(dir, "worker-pool");
		mkdirSync(poolDir, { recursive: true });
		const pool0 = await seedPoolDb(join(poolDir, "pool-0.sqlite"), [
			[
				{ role: "user", text: "任务1 开始", at: 1000 },
				{ role: "assistant", text: "任务1 完成", at: 4000 },
			],
			[
				{ role: "user", text: "任务2 开始", at: 2000 },
				{ role: "assistant", text: "任务2 完成", at: 3000 },
			],
		]);
		const pool1 = await seedPoolDb(join(poolDir, "pool-1.sqlite"), [
			[{ role: "assistant", text: "任务3 完成", at: 2500 }],
		]);

		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-pool-k";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: pool0[0]!, poolIndex: 0 } },
			{ dir: "02-task", session: { conversationId: pool0[1]!, poolIndex: 0 } },
			{ dir: "03-task", session: { conversationId: pool1[0]!, poolIndex: 1, store: "pool" } },
		]);
		const located = locatePoolSessions(workRoot, ticketId);
		assert.ok(located.ok);
		assert.equal(located.sessions.length, 3);

		const opened: string[] = [];
		const result = await readPoolTranscripts(located.sessions, {
			poolDbDir: poolDir,
			deps: {
				openStorage: async (dbPath) => {
					opened.push(dbPath);
					const { openReadOnlyStorage } = await import("../transcript-readonly.ts");
					return openReadOnlyStorage(dbPath);
				},
			},
		});
		assert.ok(result.ok);
		assert.equal(result.tasks, 3);
		assert.deepEqual(
			opened.map((file) => basename(file)),
			["pool-0.sqlite", "pool-1.sqlite"],
			"每个库只打开一次",
		);
		const merged = mergeTaskTranscript(result.messages, []);
		assert.deepEqual(
			merged.map((message) => message.text),
			["任务1 开始", "任务2 开始", "任务3 完成", "任务2 完成", "任务1 完成"],
		);
		assert.equal(
			result.messages.some((message) => message.agent !== undefined),
			false,
			"pool transcript 本身没有 agent.message（镜像在主库）",
		);
	});
});

test("read：写进程还开着时只读，db/-wal hash 不变、零 Storage.commit", async () => {
	await withTempDir(async (dir) => {
		const poolDir = join(dir, "worker-pool");
		mkdirSync(poolDir, { recursive: true });
		const dbPath = join(poolDir, "pool-0.sqlite");
		// 与真实 pool 一致：写连接保持打开（WAL 未 checkpoint），只读读同一份文件。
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
				{ role: "user" as const, text: "只读开始", at: 1000 },
				{ role: "assistant" as const, text: "只读完成", at: 2000 },
			]) {
				await conversation.submit(
					{
						type: "write",
						entry: (entry.role === "user"
							? userEntry(entry.text, entry.at)
							: assistantEntry(entry.text, entry.at)) as never,
					},
					CTX,
				);
			}
			const sessions: PoolSessionRef[] = [
				{ conversationId, poolIndex: 0, dir: "01-task" },
			];
			const before = { db: hash(dbPath), wal: hash(`${dbPath}-wal`) };
			assert.ok(before.wal, "写进程开着时 -wal 应存在");

			let commits = 0;
			const counted = async (file: string): Promise<Storage> => {
				const { openReadOnlyStorage } = await import("../transcript-readonly.ts");
				const opened = await openReadOnlyStorage(file);
				return new Proxy(opened, {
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

			const result = await readPoolTranscripts(sessions, {
				poolDbDir: poolDir,
				deps: { openStorage: counted },
			});
			assert.ok(result.ok);
			assert.deepEqual(result.messages.map((message) => message.text), [
				"只读开始",
				"只读完成",
			]);
			assert.equal(commits, 0, "只读读取不应调用 Storage.commit");
			assert.equal(hash(dbPath), before.db, "db 文件内容不应变化");
			assert.equal(hash(`${dbPath}-wal`), before.wal, "-wal 文件内容不应变化");
		} finally {
			await harness.close(CTX);
		}
	});
});

test("read：库缺失 / 会话缺失 / schema 不兼容 / 打开失败 / 读失败 → 明确原因码", async () => {
	await withTempDir(async (dir) => {
		const poolDir = join(dir, "worker-pool");
		mkdirSync(poolDir, { recursive: true });

		assert.deepEqual(
			await readPoolTranscripts([{ conversationId: 1, poolIndex: 7, dir: "01-task" }], {
				poolDbDir: poolDir,
			}),
			{ ok: false, reason: "db_missing", tasks: 1 },
		);

		const dbPath = join(poolDir, "pool-0.sqlite");
		const ids = await seedPoolDb(dbPath, [
			[{ role: "assistant", text: "只有这条", at: 1000 }],
		]);
		assert.deepEqual(
			await readPoolTranscripts([{ conversationId: ids[0]! + 100, poolIndex: 0, dir: "01-task" }], {
				poolDbDir: poolDir,
			}),
			{ ok: false, reason: "conversation_missing", tasks: 1 },
		);

		// schema 版本比当前新：只读 facade 拒绝真迁移，不猜。
		const newerPath = join(poolDir, "pool-1.sqlite");
		const { DatabaseSync } = await import("node:sqlite");
		const raw = new DatabaseSync(newerPath);
		raw.exec("CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL)");
		raw.exec("INSERT INTO durable_schema VALUES (1, 999)");
		raw.close();
		assert.deepEqual(
			await readPoolTranscripts([{ conversationId: 1, poolIndex: 1, dir: "01-task" }], {
				poolDbDir: poolDir,
			}),
			{ ok: false, reason: "schema_incompatible", tasks: 1 },
		);

		// 旧 schema 版本：真迁移语句被只读 facade 拒绝，不写库。
		const oldPath = join(poolDir, "pool-3.sqlite");
		const oldRaw = new DatabaseSync(oldPath);
		oldRaw.exec("CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL)");
		oldRaw.exec("INSERT INTO durable_schema VALUES (1, 1)");
		oldRaw.close();
		assert.deepEqual(
			await readPoolTranscripts([{ conversationId: 1, poolIndex: 3, dir: "01-task" }], {
				poolDbDir: poolDir,
			}),
			{ ok: false, reason: "schema_incompatible", tasks: 1 },
		);

		// 不是 SQLite 文件：打开失败，不抛。
		const garbagePath = join(poolDir, "pool-2.sqlite");
		writeFileSync(garbagePath, "this is not sqlite", "utf8");
		assert.deepEqual(
			await readPoolTranscripts([{ conversationId: 1, poolIndex: 2, dir: "01-task" }], {
				poolDbDir: poolDir,
			}),
			{ ok: false, reason: "open_failed", tasks: 1 },
		);

		// 注入假 harness：conversation 抛错 → read_failed。
		assert.deepEqual(
			await readPoolTranscripts([{ conversationId: 1, poolIndex: 0, dir: "01-task" }], {
				poolDbDir: poolDir,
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

		assert.deepEqual(await readPoolTranscripts([], { poolDbDir: poolDir }), {
			ok: false,
			reason: "no_task_session",
			tasks: 0,
		});
	});
});

// ── 开关 ───────────────────────────────────────────────────────────────────

test("开关：TASK_SESSION_POOL_READ 缺省 on（2026-12-12 拍板）；显式 off / 空串 / 拼错关；总开关 off 优先", () => {
	assert.equal(poolSessionReadEnabled({} as NodeJS.ProcessEnv), true);
	assert.equal(
		poolSessionReadEnabled({ TASK_SESSION_POOL_READ: undefined } as NodeJS.ProcessEnv),
		true,
		"整个变量没设 = 默认 on",
	);
	assert.equal(
		poolSessionReadEnabled({ TASK_SESSION_POOL_READ: "" } as NodeJS.ProcessEnv),
		false,
		"显式空串按 off（非法值不偷偷启用）",
	);
	assert.equal(poolSessionReadEnabled({ TASK_SESSION_POOL_READ: "off" } as NodeJS.ProcessEnv), false);
	assert.equal(poolSessionReadEnabled({ TASK_SESSION_POOL_READ: "on" } as NodeJS.ProcessEnv), true);
	assert.equal(poolSessionReadEnabled({ TASK_SESSION_POOL_READ: "1" } as NodeJS.ProcessEnv), true);
	assert.equal(poolSessionReadEnabled({ TASK_SESSION_POOL_READ: "true" } as NodeJS.ProcessEnv), true);
	assert.equal(poolSessionReadEnabled({ TASK_SESSION_POOL_READ: "nope" } as NodeJS.ProcessEnv), false);
	assert.equal(
		poolSessionReadEnabled({
			TASK_SESSION_POOL_READ: "on",
			TASK_SESSION_UNIFY: "off",
		} as NodeJS.ProcessEnv),
		false,
		"TASK_SESSION_UNIFY=off 是总开关",
	);
	assert.equal(
		poolSessionReadEnabled({
			TASK_SESSION_POOL_READ: "on",
			TASK_SESSION_UNIFY: "host-main",
		} as NodeJS.ProcessEnv),
		true,
	);
});

test("poolDbDir：默认 .data/worker-pool，WORKER_POOL_DB_DIR 覆盖（与 supervisor 同口径）", () => {
	const previous = process.env.WORKER_POOL_DB_DIR;
	try {
		delete process.env.WORKER_POOL_DB_DIR;
		assert.equal(poolDbDir(), join(process.cwd(), ".data", "worker-pool"));
		assert.equal(poolDbDir({ WORKER_POOL_DB_DIR: "custom/pool" } as NodeJS.ProcessEnv), join(process.cwd(), "custom", "pool"));
	} finally {
		if (previous === undefined) delete process.env.WORKER_POOL_DB_DIR;
		else process.env.WORKER_POOL_DB_DIR = previous;
	}
});
