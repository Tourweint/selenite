/**
 * 审批记录的纯类型（2026-12-06 从 apps/server/src/approvals.ts 抽出）。
 *
 * 为什么放 core：agent 包通过 `AgentApprovalPort` 读审批记录，store 实现留在
 * server；两边需要同一份记录形状。这里只有类型，没有 IO / 状态。
 */

import type { WorldFingerprint } from "./world-state.ts";

export type ApprovalStatus =
	| "pending"
	| "approved"
	| "rejected"
	| "timeout"
	| "aborted"
	/** ask_user 的答复（2026-11-09）：问题被回答，不是批准也不是拒绝。 */
	| "answered";
/** 结算后的状态（不再有 pending） */
export type ApprovalOutcome = Exclude<ApprovalStatus, "pending">;
export type ApprovalDecision = "approve" | "reject";

export interface ApprovalRecord {
	/** 内核的工具调用 id；答复端点的主键 */
	callId: string;
	/** durable 内部会话 id（不对外；对外查询先由 uuid 换过来） */
	conversationId: number;
	tool: string;
	/** 工具参数 JSON，按 toolArgs 口径截断 1200 字符 */
	args: string;
	/**
	 * 参数指纹（2026-11-08 扫尾批 8c）：稳定序列化后的 sha256。
	 * 放行清单只认它；老记录读回来没有这个字段（缺省 = 批准后不生成放行，重新问一次）。
	 */
	argsHash?: string;
	createdAt: number;
	/** ISO 时间。新形态下**只是展示用**（不据此结算）；blocking 形态才是倒计时 */
	deadlineAt: string;
	status: ApprovalStatus;
	decidedAt?: number;
	/**
	 * 自主轮标记（2026-11-05 批次C C2）：例行任务/事件唤醒的轮次产生的审批。
	 * 客户端据此把卡片标注为「例行任务」；纯增量字段，老客户端忽略。
	 */
	origin?: "autonomous";
	/**
	 * 这条 pending 是什么（2026-11-09）：缺省 `approval`（旧记录都是它）。
	 * `ask_user` = 模型向人提问，答复正文走 `answer()`，不是 approve/reject。
	 */
	kind?: "approval" | "ask_user";
	/**
	 * 拒绝时人给的一句指导语（2026-11-09 §4）：≤500 字，回给模型代替默认拒绝理由。
	 * 只有 `rejected` 记录可能有；不带 = 旧文案逐字节不变。
	 */
	feedback?: string;
	/** ask_user 的答复正文（≤1000 字）；只有 `answered` 记录可能有。 */
	answer?: string;
	/**
	 * 批准时的目标文件指纹（2026-11-10 批 19 §七）：只对 write / edit，
	 * 开关 `AGENT_CONFIRM_WORLD_STATE` 打开时才写。缺省 = 不重验（逐字节回到改动前）。
	 */
	worldState?: WorldFingerprint;
}

export interface ApprovalCreateInput {
	callId: string;
	conversationId: number;
	tool: string;
	args: string;
	/** 参数指纹（8c）；调用方拿原始 arguments 算，不要拿截断后的 args */
	argsHash?: string;
	timeoutMs: number;
	/** 自主轮标记（批次C C2）：例行轮的审批卡带 origin，纯增量字段 */
	origin?: "autonomous";
	/** 这条 pending 的形态；缺省 approval（ask_user 见 §3） */
	kind?: "approval" | "ask_user";
	/** 批准时的目标文件指纹（批 19 §七）；缺省 = 不重验。 */
	worldState?: WorldFingerprint;
}

/**
 * 一次性放行（2026-11-08 扫尾批 8c）。
 *
 * `callId` 只用来排障（这条放行是哪次审批给的）；**匹配不靠它**——模型重发时 callId 是新的。
 */
export interface ApprovalGrant {
	callId: string;
	conversationId: number;
	tool: string;
	argsHash: string;
	grantedAt: number;
	/** 批准那一刻的目标文件指纹（批 19 §七）；缺省 = 这条放行不重验。 */
	worldState?: WorldFingerprint;
}

export interface PendingApproval {
	record: ApprovalRecord;
	/** pending → 终态时结算（approved / rejected / timeout / aborted） */
	promise: Promise<ApprovalOutcome>;
}
