/**
 * pool 读穿 Batch 2：`projectTaskTranscript` 的按票分发 / 合并 / 降级。
 *
 * 覆盖：
 * - 多 pool、多 task 按 at 合并；pool transcript 与主库 `agent.message` 镜像合并；
 * - 同一 messageId 跨库只留一条、镜像正文取代执行侧、入站 request/answer 副本过滤；
 * - `[来源]` 归一化成总管来信，`[续行]` / `[插话]` 不出现；
 * - pool 开关关 / 总开关关 / main_store / 混合 / 外部 / 未知 / 部分缺失 / 库打开失败；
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
	projectTaskTranscript,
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

test("project pool：多 pool / 多 task 合并、镜像去重、内部前缀归一化", async () => {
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

		const display = [
			// 与执行侧同 id：正文用镜像，位置留在执行侧。
			{
				role: "assistant" as const,
				text: "A 报告",
				at: 3500,
				agent: agentMessage("m-report", "report", "A 报告", 3500),
			},
			// 同一 id 的重复镜像只取第一条。
			{
				role: "assistant" as const,
				text: "A 报告（重复）",
				at: 3600,
				agent: agentMessage("m-report", "report", "A 报告（重复）", 3600),
			},
			// 入站 request / answer 副本：正文已由执行侧 pi.user 承载。
			{
				role: "user" as const,
				text: "修登录",
				at: 900,
				agent: agentMessage("m-request", "request", "修登录", 900, {
					kind: "chief",
					id: "chief",
					name: "总管",
				}),
			},
			{
				role: "user" as const,
				text: "按 A 继续",
				at: 4100,
				agent: agentMessage("m-answer", "answer", "按 A 继续", 4100, {
					kind: "chief",
					id: "chief",
					name: "总管",
				}),
			},
			// 非 agent.message 的展示条目（主人回话）不并入。
			{ role: "user" as const, text: "主人回话", at: 4200 },
		];

		await withEnv(POOL_ON, async () => {
			const result = await projectTaskTranscript({
				workRoot,
				ticketId,
				poolDbDir: poolDir,
				displayMessages: display,
				limit: 50,
			});
			assert.ok(result.ok);
			assert.equal(result.tasks, 3);
			assert.deepEqual(
				result.messages.map((message) => message.text),
				["修登录", "任务 2 开始", "C 完成", "B 完成", "A 报告", "A 完成"],
			);
			assert.deepEqual(
				result.messages.map((message) => message.at),
				[1000, 2000, 2500, 3000, 3400, 4000],
			);
			assert.equal(result.messages[0]!.author?.kind, "chief");
			assert.equal(result.messages[0]!.author?.name, "总管");
			assert.equal(
				result.messages.filter((message) => message.agent?.messageId === "m-report").length,
				1,
				"同 messageId 只一条",
			);
			assert.equal(
				result.messages.some((message) => message.agent?.messageId === "m-request"),
				false,
				"入站 request 镜像不并入",
			);
			assert.equal(
				result.messages.some((message) => message.agent?.messageId === "m-answer"),
				false,
				"入站 answer 镜像不并入",
			);
			assert.equal(result.messages.some((message) => message.text.includes("[来源]")), false);
			assert.equal(result.messages.some((message) => message.text.includes("[续行]")), false);
			assert.equal(result.messages.some((message) => message.text.includes("[插话]")), false);
			assert.equal(result.messages.some((message) => message.text === "主人回话"), false);

			const detail = toTaskSessionMessages(result.messages, 200);
			assert.deepEqual(
				detail.map((message) => [message.direction, message.fromKind, message.body]),
				[
					["in", "chief", "修登录"],
					["out", "human", "任务 2 开始"],
					["in", "worker", "C 完成"],
					["in", "worker", "B 完成"],
					["in", "worker", "A 报告"],
					["in", "worker", "A 完成"],
				],
			);
		});
	});
});

test("project pool：pool 开关关 / 总开关关 / main_store / 混合 / 外部 / 未知 / 部分缺失都回退", async () => {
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

		// TASK_SESSION_POOL_READ=off：pool 票不投影，行为与 Batch 1 前一致。
		await withEnv(
			{ TASK_SESSION_POOL_READ: "off", TASK_SESSION_UNIFY: "host-main" },
			async () => {
				assert.deepEqual(
					await projectTaskTranscript({ workRoot, ticketId: poolTicket, poolDbDir: poolDir, displayMessages: [] }),
					{ ok: false, reason: "pool_read_disabled", tasks: 1 },
				);
			},
		);

		// 总开关 off 优先于 pool on。
		await withEnv({ TASK_SESSION_POOL_READ: "on", TASK_SESSION_UNIFY: "off" }, async () => {
			assert.deepEqual(
				await projectTaskTranscript({ workRoot, ticketId: poolTicket, poolDbDir: poolDir, displayMessages: [] }),
				{ ok: false, reason: "switch_off", tasks: 0 },
			);
		});

		const mainTicket = "t-20261212-000000-pool-display-c";
		seedTicket(workRoot, mainTicket, [
			{ dir: "01-task", session: { conversationId: 7, store: "main" } },
		]);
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
				await projectTaskTranscript({ workRoot, ticketId: mainTicket, poolDbDir: poolDir, displayMessages: [] }),
				{ ok: false, reason: "main_store", tasks: 0 },
			);
			assert.deepEqual(
				await projectTaskTranscript({ workRoot, ticketId: mixedTicket, poolDbDir: poolDir, displayMessages: [] }),
				{ ok: false, reason: "mixed_store", tasks: 0 },
			);
			assert.deepEqual(
				await projectTaskTranscript({ workRoot, ticketId: externalTicket, poolDbDir: poolDir, displayMessages: [] }),
				{ ok: false, reason: "external_session", tasks: 0 },
			);
			assert.deepEqual(
				await projectTaskTranscript({ workRoot, ticketId: legacyTicket, poolDbDir: poolDir, displayMessages: [] }),
				{ ok: false, reason: "unknown_store", tasks: 0 },
			);
			assert.deepEqual(
				await projectTaskTranscript({ workRoot, ticketId: partialTicket, poolDbDir: poolDir, displayMessages: [] }),
				{ ok: false, reason: "partial_session", tasks: 0 },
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
				await projectTaskTranscript({ workRoot, ticketId: brokenTicket, poolDbDir: poolDir, displayMessages: [] }),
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
				const result = await projectTaskTranscript({
					workRoot,
					ticketId,
					poolDbDir: poolDir,
					displayMessages: [],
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
