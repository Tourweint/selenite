/**
 * 任务会话地址的最短模块（2026-12-15 档 4：旧任务专线会话 / 展示镜像已删）。
 *
 * 一张任务单的确定性对外会话地址恒为 `task-<ticketId>`：
 *   - 新 host 票 = 主 Harness 执行会话；pool / 旧 host 票 = 只读投影源；
 *   - external 票 = 主库合成记录；
 *   - 极老无 `session.json` 票 = 主库旧展示会话只读兼容。
 *
 * 这里只保留地址推导、详情接口的地址字段与详情消息的旧形状 `TaskSessionMessage`。
 */

import { TASK_CONVERSATION_PREFIX } from "@lifediary/agent/agent/shared.ts";

/** 对外会话 id：`task-` + 任务单号。确定性，重启后照样算得出来（回读靠 GET messages）。 */
export function taskConversationExternalId(ticketId: string): string {
	return `${TASK_CONVERSATION_PREFIX}${ticketId}`;
}

/**
 * 专线会话的对外 id（给前端回读用）。
 *
 * 刻意**不打开 durable**：外部 id 是确定性的 `task-<ticketId>`，未建过时
 * `GET /agent/chat/:id/messages` 按统一投影读执行源或返回明确原因码。
 */
export function getTaskConversation(ticketId: string): { conversationId: string } | null {
	return { conversationId: taskConversationExternalId(ticketId) };
}

/** 一条会话消息的只读投影（任务详情 / 兼容端点用；不落第二份账本）。 */
export interface TaskSessionMessage {
	direction: "out" | "in" | "system";
	fromKind: string;
	fromName: string;
	body: string;
	createdAt: string;
	/**
	 * 外部运行时终态合成标记（2026-12-12，纯增量）：外部 CLI / ACP 没有真实执行
	 * transcript，终态 report 由入口层合成。界面据此显示轻量注记；普通消息不带。
	 */
	synthesized?: true;
}
