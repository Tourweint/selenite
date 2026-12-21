/**
 * 档 1 端点：`GET /messages` 任务会话统一投影（main 分页 / 非分页、host/pool 只读尾部、
 * `taskPlan` 顶层字段、`running` 按票状态推导）与 `/tickets/:id` `messagesOf` 同源。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AgentMessage } from "@lifediary/shared";

const CTX = BACKGROUND_CONTEXT;
const root = mkdtempSync(join(tmpdir(), "lifediary-task-transcript-api-"));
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
delete process.env.TASK_SESSION_UNIFY;
process.env.TASK_SESSION_POOL_READ = "on";

const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { Hono } = await import("hono");
const { mountAgentChatReadApi } = await import("./agent-chat-api.ts");
const { messagesOf } = await import("./delegation-jobs.ts");
const { seedDurableDb, seedTicket } = await import("./pool-read.test-support.ts");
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
		/* Windows 句柄延迟释放 */
	}
});

function makeApp(): InstanceType<typeof Hono> {
	const app = new Hono();
	mountAgentChatReadApi(app);
	return app;
}

function setTicketStatus(ticketId: string, status: string): void {
	writeFileSync(
		join(workRoot, ticketId, "ticket.json"),
		JSON.stringify({
			id: ticketId,
			prompt: "fixture",
			status,
			created_at: new Date(0).toISOString(),
			updated_at: new Date(0).toISOString(),
		}),
		"utf8",
	);
}

async function seedMainExecution(
	ticketId: string,
	entries: Array<Record<string, unknown>>,
): Promise<void> {
	const session = await import("@lifediary/agent/agent/session.ts");
	const chat = await session.openOrCreateChat(`task-${ticketId}`, undefined, "task");
	for (const entry of entries) {
		await chat.conversation.submit({ type: "write", entry: entry as never }, CTX);
	}
}

function agentMessage(
	messageId: string,
	kind: "progress" | "report" | "question",
	body: string,
	at: number,
): AgentMessage {
	return {
		messageId,
		threadId: "t1",
		from: { kind: "worker", id: "t1", name: "工人" },
		to: { kind: "chief", id: "chief", name: "总管" },
		messageKind: kind,
		body,
		status: "delivered",
		createdAt: new Date(at).toISOString(),
	};
}

type Payload = {
	conversationId?: string;
	messages?: Array<{
		role: string;
		text: string;
		id?: string;
		steps?: Array<{ name: string; ok: boolean }>;
		author?: { kind: string; name: string };
		agent?: { messageId: string };
	}>;
	taskPlan?: { steps: Array<{ text: string; status: string }> };
	hasMore?: boolean;
	running?: boolean;
	reason?: string;
};

test("main 任务会话：/messages 返回执行 transcript + taskPlan；分页保留；running 按票状态推导", async () => {
	const ticketId = "t-20261215-000000-api-main";
	seedTicket(workRoot, ticketId, {
		employee: "host",
		tasks: [{ dir: "01-task", session: { conversationId: 1, store: "main" } }],
	});
	const steps = Array.from({ length: 30 }, (_, index) => ({
		text: `步骤 ${index + 1}：${"完整结果".repeat(30)}`,
		status: index === 0 ? "done" : "todo",
	}));
	assert.ok(JSON.stringify({ steps }).length > 1200);
	await seedMainExecution(ticketId, [
		{ kind: "pi.user", model: [{ role: "user", content: "直派需求", timestamp: 1000 }] },
		{
			kind: "pi.assistant",
			model: [
				{
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call-bash",
							name: "bash",
							arguments: { command: "echo ok" },
						},
					],
					timestamp: 1100,
				},
			],
		},
		{
			kind: "pi.tool-result",
			model: [
				{
					role: "toolResult",
					content: [{ type: "text", text: "ok" }],
					toolCallId: "call-bash",
					timestamp: 1200,
				},
			],
		},
		{
			kind: "pi.assistant",
			model: [
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "call-plan", name: "write_plan", arguments: { steps } }],
					timestamp: 1300,
				},
			],
		},
		{
			kind: "agent.message",
			data: { ...agentMessage("m-api-report", "report", "完成结论", 2000), direction: "out" },
		},
		{
			kind: "pi.assistant",
			model: [
				{
					role: "assistant",
					content: [{ type: "text", text: "收尾正文" }],
					timestamp: 2100,
				},
			],
		},
	]);

	const app = makeApp();
	const response = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?limit=50`);
	assert.equal(response.status, 200);
	const payload = (await response.json()) as Payload;
	assert.equal(payload.conversationId, `task-${ticketId}`);
	assert.equal(payload.taskPlan?.steps.length, 30, "顶层 taskPlan 完整 30 步");
	assert.equal(payload.taskPlan?.steps[29]?.text, `步骤 30：${"完整结果".repeat(30)}`);
	assert.ok(payload.messages?.some((message) => message.text === "直派需求"));
	const assistant = payload.messages?.find((message) => message.text === "收尾正文");
	assert.ok(assistant?.id, "assistant 带可寻址 id");
	assert.ok(assistant?.steps?.some((step) => step.name === "bash" && step.ok));
	const report = payload.messages?.find((message) => message.agent?.messageId === "m-api-report");
	assert.equal(report?.id, "m-api-report");
	assert.equal(payload.running, true, "票 status=running → running=true");

	setTicketStatus(ticketId, "done");
	const done = (await (await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?limit=50`)).json()) as Payload;
	assert.equal(done.running, false, "票终态后 running=false");

	// 主库任务会话仍支持分页（page=1 / limit），响应带 hasMore。
	const paged = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?page=1&limit=2`);
	assert.equal(paged.status, 200);
	const pagePayload = (await paged.json()) as Payload;
	assert.equal(typeof pagePayload.hasMore, "boolean");
	assert.equal(pagePayload.taskPlan?.steps.length, 30, "分页响应同样带 taskPlan");
	assert.ok((pagePayload.messages?.length ?? 0) > 0, "分页返回这一页消息");
});

test("外部票运行中（无 session.json / partial_session）：/messages 返回 200 + steps 只读投影，不 404", async () => {
	const ticketId = "t-20261217-000000-api-ext-live";
	seedTicket(workRoot, ticketId, {
		employee: "claude-code",
		tasks: [{ dir: "01-task", session: null }],
	});
	const taskDir = join(workRoot, ticketId, "01-task");
	writeFileSync(
		join(taskDir, "steps.jsonl"),
		[
			JSON.stringify({
				type: "tool",
				id: "call-1",
				state: "run",
				name: "read",
				detail: "TASK.md",
				at: "2026-12-17T00:00:01.000Z",
			}),
			JSON.stringify({
				type: "tool",
				id: "call-1",
				state: "done",
				name: "read",
				detail: "TASK.md",
				at: "2026-12-17T00:00:02.000Z",
			}),
			"{坏行",
		].join("\n") + "\n",
		"utf8",
	);
	const app = makeApp();
	const response = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?limit=50`);
	assert.equal(response.status, 200, "运行中外部票不再 404（前端不跳空白新会话）");
	const payload = (await response.json()) as {
		running?: boolean;
		messages?: Array<{
			role: string;
			text: string;
			id?: string;
			at?: number;
			steps?: Array<{ name: string; label?: string; ok: boolean }>;
		}>;
	};
	assert.equal(payload.running, true, "票 status=running → running=true");
	const stepsMessage = payload.messages?.find((message) => (message.steps?.length ?? 0) > 0);
	assert.ok(stepsMessage, "steps.jsonl 投影成一条 assistant 消息");
	assert.equal(stepsMessage!.role, "assistant");
	assert.equal(stepsMessage!.text, "");
	assert.equal(stepsMessage!.id, undefined, "步骤投影不带可寻址 id");
	assert.equal(stepsMessage!.at, Date.parse("2026-12-17T00:00:02.000Z"));
	assert.deepEqual(stepsMessage!.steps, [{ name: "read", label: "TASK.md", ok: true }]);
});

test("host / pool 只读投影：分页参数不生效但返回非分页尾部；不合并主库镜像；messagesOf 同源", async () => {
	const poolIds = await seedDurableDb(join(poolDbDir, "pool-0.sqlite"), [
		[
			{ kind: "user", text: "[来源] 这条来自「总管」，不是主人本人输入。\n\n修登录", at: 1000 },
			{ kind: "user", text: "[插话]\n换一条路", at: 1500 },
			{ kind: "assistant", text: "修好了", at: 2000 },
			{
				kind: "agent",
				agent: agentMessage("m-pool-report", "report", "池票结论", 2500),
				direction: "out",
				at: 2500,
			},
		],
	]);
	const ticketId = "t-20261215-000000-api-pool";
	seedTicket(workRoot, ticketId, {
		employee: "pool",
		tasks: [{ dir: "01-task", session: { conversationId: poolIds[0]!, poolIndex: 0, store: "pool" } }],
	});
	// 主库若有旧展示镜像，单一事实源下不得并入。
	await seedMainExecution(ticketId, [
		{ kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "旧展示镜像" }], timestamp: 1200 }] },
	]);

	const app = makeApp();
	const response = await app.request(`/api/v1/agent/chat/task-${ticketId}/messages?page=1&limit=2`);
	assert.equal(response.status, 200);
	const payload = (await response.json()) as Payload;
	assert.equal(payload.hasMore, undefined, "只读投影不做分页");
	assert.deepEqual(
		payload.messages?.map((message) => message.text),
		["修好了", "池票结论"],
		"只取最后 2 条执行 transcript，无旧镜像",
	);
	assert.equal(payload.running, true);
	assert.equal(payload.taskPlan, undefined);

	const detail = await messagesOf(ticketId, workRoot);
	assert.deepEqual(
		detail.map((message) => message.body),
		["修登录", "[插话]\n换一条路", "修好了", "池票结论"],
		"详情 messages 与 /messages 同源（同一投影）",
	);
	assert.equal(detail.filter((message) => message.body === "池票结论").length, 1);
});
