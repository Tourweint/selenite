/**
 * pool 读穿 Batch 2：`GET /agent/chat/task-<票号>/messages` 的端点接线。
 *
 * 真挂 Hono + 真 Harness + 临时 SQLite（不碰 live `.data`）：验的是路由把
 * `projectTaskTranscript` 按票分发接上了，而不是只测纯函数。用 faux 模型，
 * 零上游调用。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@lifediary/shared";

const CTX = BACKGROUND_CONTEXT;
const root = mkdtempSync(join(tmpdir(), "lifediary-pool-transcript-api-"));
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

const { installRealAgentDelegationPort } = await import("../agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { Hono } = await import("hono");
const { mountAgentChatReadApi } = await import("../agent-chat-api.ts");
const { ensureTaskConversation, appendTaskEvent } = await import("../task-conversation.ts");
const { messagesOf } = await import("../delegation-jobs.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 已关 */
	}
	try {
		const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
		partnersStore().close();
	} catch {
		/* 没开过 */
	}
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* Windows 句柄延迟释放：留给 OS 清 */
	}
});

function makeApp(): InstanceType<typeof Hono> {
	const app = new Hono();
	mountAgentChatReadApi(app);
	return app;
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
						durationMs: 10,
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
			return { kind: "agent.message", data: { ...entry.agent, direction: entry.direction } };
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
	ticketId: string,
	tasks: ReadonlyArray<{ dir: string; session?: Record<string, unknown> | null }>,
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

function reportMessage(messageId: string, body: string, at: number): AgentMessage {
	return {
		messageId,
		threadId: "t1",
		from: { kind: "worker", id: "t1", name: "工人" },
		to: { kind: "chief", id: "chief", name: "总管" },
		messageKind: "report",
		body,
		status: "delivered",
		createdAt: new Date(at).toISOString(),
	};
}

type MessagesPayload = {
	conversationId: string;
	chatKind?: string;
	messages: Array<{
		role: string;
		text: string;
		author?: { kind: string; name: string };
		steps?: Array<{ name: string; ok: boolean }>;
		agent?: { messageId: string };
	}>;
	hasMore?: boolean;
	nextBefore?: string;
	events?: unknown[];
};

test("GET /messages?limit=50：无展示会话也 200，工具步骤与总管来信都来自 pool 执行 transcript", async () => {
	const ticketId = "t-20261212-000000-pool-api-a";
	const ids = await seedPoolDb(join(poolDbDir, "pool-0.sqlite"), [
		[
			{ kind: "user", text: "[来源] 这条来自「总管」，不是主人本人输入。\n\n修登录", at: 1000 },
			{ kind: "toolCall", name: "bash", at: 2000, callId: "call-1" },
			{ kind: "toolResult", at: 2100, callId: "call-1", text: "ok" },
			{ kind: "assistant", text: "修好了", at: 3000 },
		],
	]);
	seedTicket(ticketId, [
		{ dir: "01-task", session: { conversationId: ids[0]!, poolIndex: 0 } },
	]);

	const app = makeApp();
	const response = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?limit=50`);
	assert.equal(response.status, 200);
	const payload = (await response.json()) as MessagesPayload;
	assert.equal(payload.chatKind, "task");
	assert.deepEqual(
		payload.messages.map((message) => message.text),
		["修登录", "修好了"],
	);
	assert.equal(payload.messages[0]!.author?.kind, "chief", "总管来信不显示成主人");
	assert.equal(payload.messages[0]!.author?.name, "总管");
	const final = payload.messages[1]!;
	assert.ok(final.steps?.some((step) => step.name === "bash" && step.ok));
});

test("GET /messages：report agent.message 只出现一次；分页 / sinceSeq 仍走旧镜像", async () => {
	const ticketId = "t-20261212-000000-pool-api-b";
	const ids = await seedPoolDb(join(poolDbDir, "pool-1.sqlite"), [
		[
			{ kind: "user", text: "开始", at: 1000 },
			{ kind: "user", text: "[续行]\n预算内自动接轮", at: 1500 },
			{
				kind: "agent",
				agent: reportMessage("m-report", "exec 版报告", 2000),
				direction: "out",
				at: 2000,
			},
			{ kind: "assistant", text: "收尾", at: 3000 },
		],
	]);
	seedTicket(ticketId, [
		{ dir: "01-task", session: { conversationId: ids[0]!, poolIndex: 1, store: "pool" } },
	]);

	const chat = await ensureTaskConversation(ticketId);
	assert.ok(chat, "夹具应能建展示会话");
	await appendTaskEvent(ticketId, {
		kind: "report",
		text: "镜像版报告",
		entryKind: "agent.message",
		data: { ...reportMessage("m-report", "镜像版报告", 2100), direction: "out" },
	});

	const app = makeApp();
	const response = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?limit=50`);
	assert.equal(response.status, 200);
	const payload = (await response.json()) as MessagesPayload;
	assert.equal(
		payload.messages.filter((message) => message.agent?.messageId === "m-report").length,
		1,
		"同 messageId 只一条",
	);
	assert.equal(
		payload.messages.filter((message) => message.text === "镜像版报告").length,
		1,
		"镜像正文取代执行侧，只出现一次",
	);
	assert.equal(payload.messages.some((message) => message.text === "exec 版报告"), false);

	// 任务详情（`messagesOf`）：同一份投影，report 只一次；`[续行]` 不冒充主人。
	const detail = await messagesOf(ticketId, workRoot);
	assert.equal(detail.filter((message) => message.body === "镜像版报告").length, 1);
	assert.equal(detail.some((message) => message.body.includes("[续行]")), false);
	assert.equal(
		detail.some((message) => message.fromKind === "human" && message.body.includes("续行")),
		false,
	);

	// 分页：旧镜像路径，不投影 pool 会话（展示会话里没有「收尾」）。
	const paged = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?page=1&limit=10`);
	assert.equal(paged.status, 200);
	const pagePayload = (await paged.json()) as MessagesPayload;
	assert.equal(typeof pagePayload.hasMore, "boolean");
	assert.equal(pagePayload.messages.some((message) => message.text === "收尾"), false);

	// sinceSeq 补帧：同样走旧路径，响应形状不变。
	const since = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?sinceSeq=0`);
	assert.equal(since.status, 200);
	const sincePayload = (await since.json()) as MessagesPayload;
	assert.equal(sincePayload.conversationId, `task-${ticketId}`);
	assert.equal(sincePayload.messages.some((message) => message.text === "收尾"), false);
	assert.ok(Array.isArray(sincePayload.events), "sinceSeq 响应仍带 events");
});

test("TASK_SESSION_POOL_READ=off / TASK_SESSION_UNIFY=off：行为回到旧镜像，pool 票无展示会话仍 404", async () => {
	const ticketId = "t-20261212-000000-pool-api-c";
	const ids = await seedPoolDb(join(poolDbDir, "pool-2.sqlite"), [
		[{ kind: "assistant", text: "只在 pool", at: 1000 }],
	]);
	seedTicket(ticketId, [
		{ dir: "01-task", session: { conversationId: ids[0]!, poolIndex: 2 } },
	]);
	const app = makeApp();

	const previousPool = process.env.TASK_SESSION_POOL_READ;
	const previousUnify = process.env.TASK_SESSION_UNIFY;
	try {
		process.env.TASK_SESSION_POOL_READ = "off";
		delete process.env.TASK_SESSION_UNIFY;
		const off = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?limit=50`);
		assert.equal(off.status, 404, "pool 开关关 = 旧行为（无展示会话 404）");

		process.env.TASK_SESSION_POOL_READ = "on";
		process.env.TASK_SESSION_UNIFY = "off";
		const unifyOff = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?limit=50`);
		assert.equal(unifyOff.status, 404, "总开关 off 优先");

		process.env.TASK_SESSION_POOL_READ = "on";
		delete process.env.TASK_SESSION_UNIFY;
		const on = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?limit=50`);
		assert.equal(on.status, 200);
	} finally {
		if (previousPool === undefined) delete process.env.TASK_SESSION_POOL_READ;
		else process.env.TASK_SESSION_POOL_READ = previousPool;
		if (previousUnify === undefined) delete process.env.TASK_SESSION_UNIFY;
		else process.env.TASK_SESSION_UNIFY = previousUnify;
	}
});
