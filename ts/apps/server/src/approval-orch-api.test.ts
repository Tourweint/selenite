import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * E 批 O3：GET /api/v1/agent/approvals/aggregate 只读投影。
 *
 * 真挂 Hono + 真开 faux 会话（externalChatIds 要 uuid 映射）+ 真临时 runs/ 写票，
 * 不碰仓库 .data/。env 在动态 import 之前设好（模块加载即读路径）。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-approval-orch-api-"));
const workRoot = join(root, "runs");
mkdirSync(workRoot, { recursive: true });
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHANCELLOR_WORK_ROOT = workRoot;
process.env.LLM_PROVIDER = "faux";
process.env.MEMORY_ENABLED = "false";
process.env.CHANCELLOR_ENABLED = "true";
process.env.ORCHESTRATION_ENABLED = "true";
process.env.COMPANIONS_ENABLED = "true";

const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { Hono } = await import("hono");
const { openOrCreateChat } = await import("@lifediary/agent/agent/session.ts");
const { Store } = await import("@lifediary/chancellor/store");
const { mountApprovalOrchApi } = await import("./approval-orch-api.ts");
const { mountOrchestrationApi } = await import("./orchestration-api.ts");
const { approvalStore } = await import("./approvals.ts");

function makeTicket(
	store: InstanceType<typeof Store>,
	id: string,
	groupId: string,
	extra: Record<string, unknown> = {},
): void {
	const ticket = {
		id,
		prompt: `任务 ${id}`,
		status: "received",
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
		options: { dry: false, maxTasks: 1, workRoot },
		employee: "pool",
		groupId,
		...extra,
	};
	mkdirSync(store.ticketDir(id), { recursive: true });
	writeFileSync(join(store.ticketDir(id), "ticket.json"), JSON.stringify(ticket), "utf8");
	store.saveTicket(ticket as never);
}

/** 写一张票 + 一条 task-<票号> 专线 pending 审批（真 durable 映射）。 */
async function seedTicketWithPending(store: InstanceType<typeof Store>, id: string, groupId: string, count: number) {
	makeTicket(store, id, groupId);
	const chat = await openOrCreateChat(`task-${id}`);
	assert.ok(chat);
	for (let i = 0; i < count; i += 1) {
		approvalStore().create({
			callId: `${id}-approval-${i}`,
			conversationId: chat.internalId,
			tool: "bash",
			args: "{}",
			timeoutMs: 60_000,
		});
	}
}

test("审批聚合：按票 pending 计数，只返回该 group 的票", async () => {
	const store = new Store(workRoot);
	try {
		await seedTicketWithPending(store, "agg-P", "grp-x", 0);
		await seedTicketWithPending(store, "agg-C1", "grp-x", 2);
		await seedTicketWithPending(store, "agg-C2", "grp-x", 1);
		await seedTicketWithPending(store, "agg-other", "grp-y", 3);

		const app = new Hono();
		mountApprovalOrchApi(app);
		const response = await app.request("/api/v1/agent/approvals/aggregate?group=grp-x");
		assert.equal(response.status, 200);
		const body = (await response.json()) as {
			enabled: boolean;
			groupId: string;
			tickets: Array<{ ticketId: string; pending: number }>;
		};
		assert.equal(body.enabled, true);
		assert.equal(body.groupId, "grp-x");
		const pending = new Map(body.tickets.map((t) => [t.ticketId, t.pending]));
		assert.equal(pending.get("agg-P"), 0);
		assert.equal(pending.get("agg-C1"), 2);
		assert.equal(pending.get("agg-C2"), 1);
		assert.equal(pending.has("agg-other"), false, "别的 group 不出现");
	} finally {
		store.close();
	}
});

test("审批聚合：缺 group → 200 最近模式（不再 400），补父票", async () => {
	const store = new Store(workRoot);
	try {
		makeTicket(store, "recent-parent", "", {});
		makeTicket(store, "recent-child", "", { parentTicketId: "recent-parent" });
		const app = new Hono();
		mountApprovalOrchApi(app);
		const response = await app.request("/api/v1/agent/approvals/aggregate");
		assert.equal(response.status, 200);
		const body = (await response.json()) as {
			enabled: boolean;
			groupId: string;
			tickets: Array<{ ticketId: string; pending: number }>;
		};
		assert.equal(body.enabled, true);
		assert.equal(body.groupId, "");
		const ids = body.tickets.map((t) => t.ticketId);
		assert.ok(ids.includes("recent-child"));
		assert.ok(ids.includes("recent-parent"));
	} finally {
		store.close();
	}
});

test("观察端点：group 可选，带 group 并集口径 / 不带 group 最近模式，响应形状不变", async () => {
	const store = new Store(workRoot);
	try {
		makeTicket(store, "obs-parent", "obs-batch", {});
		makeTicket(store, "obs-child", "", { parentTicketId: "obs-parent" });
		makeTicket(store, "obs-other", "other-batch", {});
		const app = new Hono();
		mountOrchestrationApi(app);

		const recent = await app.request("/api/v1/agent/orchestration");
		assert.equal(recent.status, 200);
		const recentBody = (await recent.json()) as {
			enabled: boolean;
			groupId: string;
			nodes: Array<{ ticketId: string }>;
			stats: { running: number; queued: number; failureRate: number };
			replay: { scope: string; ids: string[] };
		};
		assert.equal(recentBody.enabled, true);
		assert.equal(recentBody.groupId, "");
		const recentIds = recentBody.nodes.map((n) => n.ticketId);
		assert.ok(recentIds.includes("obs-parent"));
		assert.ok(recentIds.includes("obs-child"));
		assert.equal(typeof recentBody.stats.running, "number");
		assert.equal(recentBody.replay.scope, "ticket");

		const byBatch = await app.request("/api/v1/agent/orchestration?group=obs-batch");
		assert.equal(byBatch.status, 200);
		const batchBody = (await byBatch.json()) as { groupId: string; nodes: Array<{ ticketId: string }> };
		assert.equal(batchBody.groupId, "obs-batch");
		assert.deepEqual(batchBody.nodes.map((n) => n.ticketId).sort(), ["obs-child", "obs-parent"]);

		const byParent = await app.request("/api/v1/agent/orchestration?group=obs-parent");
		assert.equal(byParent.status, 200);
		const parentBody = (await byParent.json()) as { nodes: Array<{ ticketId: string }> };
		assert.deepEqual(parentBody.nodes.map((n) => n.ticketId).sort(), ["obs-child", "obs-parent"]);
	} finally {
		store.close();
	}
});

test("审批聚合：ORCHESTRATION_ENABLED 关 → 200 空态，不读票", async () => {
	const prev = process.env.ORCHESTRATION_ENABLED;
	process.env.ORCHESTRATION_ENABLED = "false";
	try {
		const app = new Hono();
		mountApprovalOrchApi(app);
		const response = await app.request("/api/v1/agent/approvals/aggregate?group=grp-x");
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { enabled: false, groupId: "grp-x", tickets: [] });
	} finally {
		if (prev === undefined) delete process.env.ORCHESTRATION_ENABLED;
		else process.env.ORCHESTRATION_ENABLED = prev;
	}
});

test("审批聚合：读取失败 → 200 空态，不 500", async () => {
	// 注入一个必抛的 pendingAll，模拟 durable 读失败：降级路径不能把服务打成 500。
	const store = approvalStore();
	const original = store.pendingAll.bind(store);
	(store as { pendingAll: () => unknown[] }).pendingAll = () => {
		throw new Error("injected durable failure");
	};
	try {
		const app = new Hono();
		mountApprovalOrchApi(app);
		const response = await app.request("/api/v1/agent/approvals/aggregate?group=grp-x");
		assert.equal(response.status, 200);
		const body = (await response.json()) as { enabled: boolean; tickets: unknown[] };
		assert.equal(body.enabled, true);
		assert.deepEqual(body.tickets, []);
	} finally {
		(store as { pendingAll: () => unknown[] }).pendingAll = original;
	}
});
