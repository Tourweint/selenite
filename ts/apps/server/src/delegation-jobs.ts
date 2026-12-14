/**
 * 票据后台任务与取消投影（状态表 / 位置 / 死信库）
 *
 * 2026-11-13 从 delegation-api.ts 的 L261–L366 整段切出；正文原文搬运，未改一行实现。
 */

import { Store } from "@lifediary/chancellor/store";
import { Ticket } from "@lifediary/chancellor/types";
import { agentMessageEnabled } from "@lifediary/agent/agent-message-write.ts";
import { DelegationReceipts } from "./delegation-receipts.ts";
import { projectTaskTranscript, hostTaskTranscriptEnabled, toTaskSessionMessages } from "./host-transcript.ts";
import { poolSessionReadEnabled } from "./task-session-unify.ts";
import { readTaskMessages } from "./task-conversation.ts";
import type { RunSource } from "./run-source.ts";
import { projectRunSource } from "./run-source.ts";

export function applyCancelProjection<T extends { status: string }>(
	view: T,
	canceled: boolean,
): T & { canceled: boolean; originStatus?: string } {
	if (!canceled) return Object.assign({}, view, { canceled: false as const });
	return Object.assign({}, view, {
		canceled: true as const,
		status: "canceled",
		originStatus: view.status,
	});
}

interface TicketLocation {
	ticket: Ticket;
	store: Store;
	domain: string | null;
}

let deadLetterStoreInstance: DelegationReceipts | null = null;

function deadLetterStore(): DelegationReceipts {
	deadLetterStoreInstance ??= new DelegationReceipts();
	return deadLetterStoreInstance;
}

function runSourceOfTicket(ticketId: string): RunSource | undefined {
	try {
		const receipt = deadLetterStore().lookupByTicket(ticketId);
		// 没有回执 → 不出现；有回执但列为 null（老数据）→ human；开关关着 → 不出现。
		return receipt ? projectRunSource(receipt.runSource) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 任务详情的消息投影（2026-12-10 任务即会话）。
 *
 * 直接读 `task-<ticketId>` 会话（Agent 消息 + 主人插话）。旧留言表随第二批退役，
 * 不再回退——存量单的历史消息不再从本接口展示（表与历史行原样留在库里）。
 *
 * 2026-12-12 切片 A：`TASK_SESSION_UNIFY=host-read` 时先尝试 host 执行 transcript
 * 的只读投影（与专线 `agent.message` 镜像合并）；任何失败都回退原投影，不挡详情。
 * 2026-12-12 Batch 2：pool 读穿开启时同一入口按票的 store 分发到 pool 只读库；
 * 混合 / 外部 / 未知来源整单回退。
 */
async function messagesOf(ticketId: string, workRoot: string): Promise<Array<{
	direction: string;
	fromKind: string;
	fromName: string;
	body: string;
	createdAt: string;
	/** 外部运行时终态合成（2026-12-12，纯增量）：界面显示轻量注记。 */
	synthesized?: true;
}>> {
	if (hostTaskTranscriptEnabled() || poolSessionReadEnabled()) {
		const projected = await projectTaskTranscript({ workRoot, ticketId, limit: 200 });
		if (projected.ok) return toTaskSessionMessages(projected.messages, 200);
	}
	if (!agentMessageEnabled()) return [];
	return readTaskMessages(ticketId);
}

/** 执行状态投影：只表示在跑 / 停了，不表示业务完成（完成看消息内容）。 */
export type SessionRunState = "queued" | "running" | "waiting" | "stopped" | "failed";

export function runStateOf(status: string): SessionRunState {
	switch (String(status || "")) {
		case "received":
		case "planned":
			return "queued";
		case "planning":
		case "dispatching":
		case "reviewing":
		case "running":
			return "running";
		case "needs_you":
		case "idle":
			return "waiting";
		case "failed":
		case "aborted":
			return "failed";
		case "done":
		case "canceled":
		default:
			return "stopped";
	}
}

import type { TaskWorkerView } from "./ticket-worker.ts";

interface TicketSummary {
	id: string;
	/** 会话 id（= ticket 号；2026-12-10 任务即会话）。 */
	sessionId: string;
	/** 执行状态；只表示在跑 / 停了，不表示业务完成。 */
	runState: SessionRunState;
	prompt: string;
	status: string;
	domain: string | null;
	project: string | null;
	total: number;
	passed: number;
	employee: string | null;
	updated_at: string;
	error: string | null;
	parentTicketId: string | null;
	lastAction: string | null;
	lastHeartbeat: string | null;
	waitingOn: string | null;
	/** 发起这张单的宿主对话（对外 uuid）；子单继承父单。查不到 → null。 */
	conversationId: string | null;
	/** 来源对话的显示标题：改过名用 chat-meta，否则首句 40 字。无来源/查不到 → null。 */
	conversationTitle: string | null;
	/** 负责这张单的总管名：ticket.options.domain → partners 表 name。直派/查不到 → null。 */
	chiefName: string | null;
	/**
	 * 派活人（2026-11-16 任务中心分人）：originConversationId → 执事专线；
	 * 前端直派单 → `{ id: null, name: "直接派出", kind: "direct" }`；
	 * 总管会话 / 查不到 → `{ id: null, name: "总管", kind: "chief" }`。
	 * 纯增量字段：老客户端忽略即可。
	 */
	dispatcher: { id: string | null; name: string; kind: "chief" | "partner" | "direct" };
	/** 作废位（扫尾批 1 A1）：harness 侧不再搬运这张单的结果。 */
	canceled: boolean;
	/** 多副本归并（批 19 §五）：同一 requestId 的单共用这个值；没有 requestId → null。 */
	groupId: string | null;
	/**
	 * 编排组号（2026-12-12 二期 E）：票面 `ticket.groupId`，与上面的 fan-out `groupId`
	 * 不是一回事。`ORCHESTRATION_ENABLED=false` / 老票 → null（纯增量）。
	 */
	orchGroupId: string | null;
	/** 命名工人配置名（票面快照，2026-12-12 二期 E）；未配 / 老票 → null。 */
	profileName: string | null;
	/** 作废单显示 status="canceled"，原始状态放在这里不丢事实。 */
	originStatus?: string;
	/**
	 * 派给谁（2026-11-30）：执行器 id / 展示名 / 模型 / 权限 + 拼好的 `text`
	 * （`执行器池 · 模型 X`）。老票连 `employee` 都没有时**不出现这个键**。
	 */
	worker?: TaskWorkerView;
}

export { deadLetterStore, deadLetterStoreInstance, messagesOf, runSourceOfTicket };
export type { TicketLocation, TicketSummary };
