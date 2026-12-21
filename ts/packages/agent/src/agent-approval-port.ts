/**
 * agent → 审批 store 的端口。
 *
 * agent 聚合不直接 import `apps/server/src/approvals.ts`：审批 store 是有状态、
 * 落盘 `.data/approvals.json` 的实现，留在 server；agent 只认这里的结构接口，
 * 装配层（index.ts）启动早期注入真实 store。
 */

import type { ApprovalCreateInput, ApprovalGrant, ApprovalOutcome, ApprovalRecord, PendingApproval } from "@lifediary/core/approval-types";

export interface AgentApprovalStore {
	load(options?: { expireLeftover?: boolean }): void;
	pendingRecords(): ApprovalRecord[];
	create(input: ApprovalCreateInput): PendingApproval;
	expire(callId: string, status: ApprovalOutcome): boolean;
	expireAll(conversationId: number, status: ApprovalOutcome): number;
	pendingOf(conversationId: number): ApprovalRecord[];
	recordOf(callId: string): ApprovalRecord | undefined;
	findPending(
		conversationId: number,
		tool: string,
		argsHash: string,
	): ApprovalRecord | undefined;
	consumeGrantEntry(
		conversationId: number,
		tool: string,
		argsHash: string,
	): ApprovalGrant | null;
	isRemembered(conversationId: number, tool: string): boolean;
}

export interface AgentApprovalPort {
	approvalStore(): AgentApprovalStore;
}

let port: AgentApprovalPort | null = null;

export function setAgentApprovalPort(next: AgentApprovalPort): void {
	port = next;
}

export function getAgentApprovalPort(): AgentApprovalPort {
	if (!port) {
		throw new Error(
			"[agent] 装配层未注入 AgentApprovalPort：请在 index.ts 启动早期调用 setAgentApprovalPort()",
		);
	}
	return port;
}

/** 与 approvals.ts 的 `approvalStore()` 同名同形，调用方只改 import 路径。 */
export function approvalStore(): AgentApprovalStore {
	return getAgentApprovalPort().approvalStore();
}
