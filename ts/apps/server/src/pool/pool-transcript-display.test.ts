/**
 * pool 读穿 Batch 2 / 2026-12-15 档 4：`readTaskTranscript` 的 pool 分发 / 合并 / 降级。
 *
 * 覆盖：
 * - 多 pool、多 task 按 at 合并；不再合并旧展示镜像；
 * - `[来源]` 归一化成总管来信，`[续行]` 隐藏、`[插话]` 保留；
 * - pool 开关关 / 总开关关 / 混合 / 外部 / 未知 / 部分缺失 / 库打开失败；
 * - 整体超时。
 *
 * 全部用临时目录，不碰真实 `.data`。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@lifediary/shared";
import {
	readTaskTranscript,
	resetHostTranscriptWarningsForTest,
	toTaskSessionMessages,
} from "../host-transcript.ts";

const CTX = BACKGROUND_CONTEXT;

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-pool-display-"));
	resetHostTranscriptWarningsForTest();
	try {
		await fn(dir);
	} finally {
		resetHostTranscriptWarningsForTest();
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// Windows 上 SQLite 句柄释放有延迟：留给系统清理。
		}
	}
}

async function withEnv(
	values: Record<string, string | undefined>,
	fn: () => Promise<void>,
): Promise<void> {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(values)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	resetHostTranscriptWarningsForTest();
	try {
		await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		resetHostTranscriptWarningsForTest();
	}
}

type FixtureEntry =
	| { kind: "user"; text: string; at: number }
	| { kind: "assistant"; text: string; at: number }
	| { kind: "toolCall"; name: string; at: number; callId: string }
	| { kind: "toolResult"; at: number; callId: string; text?: string }
	| { kind: "agent"; agent: AgentMessage; direction: "in" | "out"; at: number };

function rawEntry(entry: FixtureEntry): Record<string, unknown> {
	switch (entry.kind) {
		case "user":
			return { kind: "pi.user", model: [{ role: "user", content: entry.text, timestamp: entry.at }] };
		case "assistant":
			return {
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [{ type: "text", text: entry.text }],
						timestamp: entry.at,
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
		case "toolCall":
			return {
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [
							{ type: "toolCall", id: entry.callId, name: entry.name, arguments: {} },
						],
						timestamp: entry.at,
					},
				],
			};
		case "toolResult":
			return {
				kind: "pi.tool-result",
				model: [
					{
						role: "toolResult",
						content: [{ type: "text", text: entry.text ?? "ok" }],
						toolCallId: entry.callId,
						timestamp: entry.at,
					},
				],
			};
		case "agent":
			return {
				kind: "agent.message",
				data: { ...entry.agent, direction: entry.direction },
			};
	}
}

async function seedPoolDb(
	dbPath: string,
	conversations: ReadonlyArray<ReadonlyArray<FixtureEntry>>,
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
				await conversation.submit({ type: "write", entry: rawEntry(entry) as never }, CTX);
			}
		}
		return ids;
	} finally {
		await harness.close(CTX);
	}
}

function seedTicket(
	workRoot: string,
	ticketId: string,
	tasks: ReadonlyArray<{
		dir: string;
		session?: Record<string, unknown> | null;
	}>,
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

function agentMessage(
	messageId: string,
	messageKind: AgentMessage["messageKind"],
	body: string,
	at: number,
	from: AgentMessage["from"] = { kind: "worker", id: "t1", name: "工人" },
): AgentMessage {
	return {
		messageId,
		threadId: "t1",
		from,
		to: { kind: "chief", id: "chief", name: "总管" },
		messageKind,
		body,
		status: "delivered",
		createdAt: new Date(at).toISOString(),
	};
}

const POOL_ON = {
	TASK_SESSION_POOL_READ: "on",
	TASK_SESSION_UNIFY: "host-main",
	TASK_SESSION_POOL_READ_TIMEOUT_MS: undefined,
};

test("project pool：多 pool / 多 task 合并、不合并旧镜像、内部前缀归一化", async () => {
	await withTempDir(async (dir) => {
		const poolDir = join(dir, "worker-pool");
		mkdirSync(poolDir, { recursive: true });
		const pool0 = await seedPoolDb(join(poolDir, "pool-0.sqlite"), [
			[
				{ kind: "user", text: "[来源] 这条来自「总管」，不是主人本人输入。\n\n修登录", at: 1000 },
				{
					kind: "agent",
					agent: agentMessage("m-report", "report", "exec 版报告", 3400),
					direction: "out",
					at: 3400,
				},
				{ kind: "assistant", text: "A 完成", at: 4000 },
			],
			[
				{ kind: "user", text: "任务 2 开始", at: 2000 },
				{ kind: "assistant", text: "B 完成", at: 3000 },
			],
		]);
		const pool1 = await seedPoolDb(join(poolDir, "pool-1.sqlite"), [
			[
				{ kind: "user", text: "[续行]\n预算内自动接轮（第 2 段续轮）。", at: 2200 },
				{ kind: "user", text: "[插话]\n换一条路", at: 2300 },
				{ kind: "assistant", text: "C 完成", at: 2500 },
			],
		]);

		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-pool-display-a";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: pool0[0], poolIndex: 0 } },
			{ dir: "02-task", session: { conversationId: pool0[1], poolIndex: 0, store: "pool" } },
			{ dir: "03-task", session: { conversationId: pool1[0], poolIndex: 1, store: "pool" } },
		]);

		await withEnv(POOL_ON, async () => {
			const result = await readTaskTranscript({
				workRoot,
				ticketId,
				poolDbDir: poolDir,
				limit: 50,
			});
			assert.ok(result.ok);
			assert.equal(result.store, "pool");
			assert.equal(result.tasks, 3);
			assert.deepEqual(
				result.messages.map((message) => message.text),
				["修登录", "任务 2 开始", "[插话]\n换一条路", "C 完成", "B 完成", "exec 版报告", "A 完成"],
			);
			assert.equal(result.messages[0]!.author?.kind, "chief");
			assert.equal(result.messages[0]!.author?.name, "总管");
			assert.equal(
				result.messages.filter((message) => message.text.includes("[续行]")).length,
				0,
				"[续行] 隐藏",
			);
			assert.equal(result.messages.some((message) => message.text.includes("[来源]")), false);

			const detail = toTaskSessionMessages(result.messages, 200);
			assert.deepEqual(
				detail.map((message) => [message.direction, message.fromKind, message.body]),
				[
					["in", "chief", "修登录"],
					["out", "human", "任务 2 开始"],
					["out", "human", "[插话]\n换一条路"],
					["in", "worker", "C 完成"],
					["in", "worker", "B 完成"],
					["in", "worker", "exec 版报告"],
					["in", "worker", "A 完成"],
				],
			);
		});
	});
});

test("project pool：pool 开关关 / 总开关关 / 混合 / 外部 / 未知 / 部分缺失都给出原因码", async () => {
	await withTempDir(async (dir) => {
		const poolDir = join(dir, "worker-pool");
		mkdirSync(poolDir, { recursive: true });
		const ids = await seedPoolDb(join(poolDir, "pool-0.sqlite"), [
			[{ kind: "user", text: "只在 pool", at: 1000 }],
		]);
		const workRoot = join(dir, "runs");

		const poolTicket = "t-20261212-000000-pool-display-b";
		seedTicket(workRoot, poolTicket, [
			{ dir: "01-task", session: { conversationId: ids[0], poolIndex: 0 } },
		]);

		// TASK_SESSION_POOL_READ=off：pool 票不读池库 → pool_read_disabled。
		await withEnv(
			{ TASK_SESSION_POOL_READ: "off", TASK_SESSION_UNIFY: "host-main" },
			async () => {
				assert.deepEqual(
					await readTaskTranscript({ workRoot, ticketId: poolTicket, poolDbDir: poolDir }),
					{ ok: false, reason: "pool_read_disabled", tasks: 1 },
				);
			},
		);

		// 总开关 off 优先于 pool on。
		await withEnv({ TASK_SESSION_POOL_READ: "on", TASK_SESSION_UNIFY: "off" }, async () => {
			assert.deepEqual(
				await readTaskTranscript({ workRoot, ticketId: poolTicket, poolDbDir: poolDir }),
				{ ok: false, reason: "pool_read_disabled", tasks: 1 },
			);
		});

		const mixedTicket = "t-20261212-000000-pool-display-d";
		seedTicket(workRoot, mixedTicket, [
			{ dir: "01-task", session: { conversationId: 8, store: "host" } },
			{ dir: "02-task", session: { conversationId: ids[0], poolIndex: 0 } },
		]);
		const externalTicket = "t-20261212-000000-pool-display-e";
		seedTicket(workRoot, externalTicket, [
			{ dir: "01-task", session: { session_id: "sess-abc" } },
		]);
		const legacyTicket = "t-20261212-000000-pool-display-f";
		seedTicket(workRoot, legacyTicket, [
			{ dir: "01-task", session: { conversationId: 9 } },
		]);
		const partialTicket = "t-20261212-000000-pool-display-g";
		seedTicket(workRoot, partialTicket, [
			{ dir: "01-task", session: { conversationId: ids[0], poolIndex: 0 } },
			{ dir: "02-task" },
		]);

		await withEnv(POOL_ON, async () => {
			assert.deepEqual(
				await readTaskTranscript({ workRoot, ticketId: mixedTicket, poolDbDir: poolDir }),
				{ ok: false, reason: "mixed_store", tasks: 0 },
			);
			assert.deepEqual(
				await readTaskTranscript({ workRoot, ticketId: legacyTicket, poolDbDir: poolDir }),
				{ ok: false, reason: "unknown_store", tasks: 0 },
			);
			assert.deepEqual(
				await readTaskTranscript({ workRoot, ticketId: partialTicket, poolDbDir: poolDir }),
				{ ok: false, reason: "partial_session", tasks: 0 },
			);
			// external 读主库合成记录；主库没有 task-<id> 会话 → conversation_missing。
			assert.deepEqual(
				await readTaskTranscript({ workRoot, ticketId: externalTicket, poolDbDir: poolDir }),
				{ ok: false, reason: "conversation_missing", tasks: 0 },
			);
		});

		// 库打开失败：不是 SQLite 文件 → open_failed，不抛。
		writeFileSync(join(poolDir, "pool-2.sqlite"), "this is not sqlite", "utf8");
		const brokenTicket = "t-20261212-000000-pool-display-h";
		seedTicket(workRoot, brokenTicket, [
			{ dir: "01-task", session: { conversationId: 1, poolIndex: 2, store: "pool" } },
		]);
		await withEnv(POOL_ON, async () => {
			assert.deepEqual(
				await readTaskTranscript({ workRoot, ticketId: brokenTicket, poolDbDir: poolDir }),
				{ ok: false, reason: "open_failed", tasks: 1 },
			);
		});
	});
});

test("project pool：整体超时回退，不等待慢读", async () => {
	await withTempDir(async (dir) => {
		const poolDir = join(dir, "worker-pool");
		mkdirSync(poolDir, { recursive: true });
		const ids = await seedPoolDb(join(poolDir, "pool-0.sqlite"), [
			[{ kind: "assistant", text: "慢会话", at: 1000 }],
		]);
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-pool-display-i";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: ids[0], poolIndex: 0 } },
		]);

		await withEnv(
			{ ...POOL_ON, TASK_SESSION_POOL_READ_TIMEOUT_MS: "10" },
			async () => {
				const result = await readTaskTranscript({
					workRoot,
					ticketId,
					poolDbDir: poolDir,
					deps: {
						openStorage: async (dbPath) => {
							await new Promise((resolve) => setTimeout(resolve, 80));
							const { openReadOnlyStorage } = await import("../transcript-readonly.ts");
							return openReadOnlyStorage(dbPath);
						},
					},
				});
				assert.deepEqual(result, { ok: false, reason: "timeout", tasks: 1 });
				// 让后台读取收尾，避免临时目录删除时还持有句柄（结果已返回，不影响断言）。
				await new Promise((resolve) => setTimeout(resolve, 120));
			},
		);
	});
});
