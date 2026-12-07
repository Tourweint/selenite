/**
 * 审批卡按 group 聚合的只读 API（E 批 O3）。
 *
 * GET /api/v1/agent/approvals/aggregate?group=<id> → { enabled, groupId, tickets:[{ticketId, pending}] }
 *
 * 只做"展示聚合"：不改审批库（ApprovalRecord 没有 group_id），批准仍逐条走
 * POST /api/v1/agent/approvals/:callId。这里只把 prepareApprovalAggregate 准备好的数据吐出去，
 * pendingByTicket 由本文件用 approvalStore().pendingAll + 对外会话 id 反查补齐。
 *
 * 形状仿 orchestration-api.ts：挂在 /api/v1/* 同一道鉴权之内，只读、无副作用；
 * 关开关 / 读失败都回 200 空态，不把服务打成 500。
 */

import type { Hono } from "hono";
import { flagEnabled } from "@lifediary/core";
import { TASK_CONVERSATION_PREFIX } from "@lifediary/agent/agent/shared.ts";
import { externalChatIds } from "@lifediary/agent/agent/session.ts";
import { Store } from "@lifediary/chancellor/store";
import { approvalStore } from "./approvals.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { prepareApprovalAggregate } from "./orchestrate.ts";

export function mountApprovalOrchApi(app: Hono): void {
	app.get("/api/v1/agent/approvals/aggregate", async (c) => {
		const groupId = (c.req.query("group") ?? "").trim();
		if (!groupId) {
			return c.json({ error: "bad_request", message: "缺少 group" }, 400);
		}
		if (!flagEnabled("ORCHESTRATION_ENABLED")) {
			return c.json({ enabled: false, groupId, tickets: [] });
		}
		try {
			// pendingByTicket 是同步回调，而对外会话 id 的映射是异步的：
			// 先把 pending 反查成 ticketId → 计数，再交给同步聚合函数按 group 过滤。
			const pendingByTicket = await buildPendingByTicket();
			const store = new Store(chancellorWorkRoot());
			try {
				const aggregate = prepareApprovalAggregate(store, groupId, (ticketId) =>
					pendingByTicket.get(ticketId) ?? 0,
				);
				return c.json({ enabled: true, ...aggregate });
			} finally {
				store.close();
			}
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			console.warn(`[orch] 审批聚合读取失败（返回空态）: ${detail.slice(0, 160)}`);
			return c.json({ enabled: true, groupId, tickets: [] });
		}
	});
}

/**
 * 把每条 pending 的内部 conversationId 反查成对外 `task-<ticketId>`，按 ticketId 计数。
 * 映射口径同 approval-api.ts 的全局待办：externalChatIds() 拿 internal → external，
 * 只认 task- 前缀的专线会话（taskConversationExternalId 的约定），其余一律忽略。
 */
async function buildPendingByTicket(): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	const records = approvalStore().pendingAll();
	if (records.length === 0) return counts;
	const external = await externalChatIds();
	for (const record of records) {
		const externalId = external.get(record.conversationId);
		if (!externalId || !externalId.startsWith(TASK_CONVERSATION_PREFIX)) continue;
		const ticketId = externalId.slice(TASK_CONVERSATION_PREFIX.length);
		if (!ticketId) continue;
		counts.set(ticketId, (counts.get(ticketId) ?? 0) + 1);
	}
	return counts;
}
