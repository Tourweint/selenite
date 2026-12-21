/**
 * 新定时任务的 owner 会话（2026-12-14，方案 §4.4 / §12 第 6 项）。
 *
 * 规则：在一条会话里建**第二个** live 定时任务时，新任务另开一条专用会话；
 * 原会话只留第一个任务，不混第二个任务的触发/结果。
 *
 * 判定“另一个 live 定时任务”：
 *   - 只认 durable 里未结束的 `lifediary.reminder` 任务（inspect 只返回 live 任务）；
 *   - 状态属于 pending / running / waiting / sleeping / completing；
 *   - `reminderId` 不同（同一任务的改时间/改内容走 `rescheduleReminder`，不算“另一个”）。
 *
 * 本模块只做“查 live 任务 + 决定要不要另开会话”，不负责建任务本身：
 *   - `set_reminder` 用它决定 `createTask` 的 `conversationId`；
 *   - HTTP 创建用它决定 `addReminder` 建在哪条会话。
 * 回滚开关 `SCHEDULED_TASK_SESSION=false` 时逐字回到旧形态（新任务仍落在目标会话）。
 */

import { REMINDER_TASK_NAME } from "@lifediary/core/reminder-types";
import { getHarness } from "./agent/lifecycle.ts";
import { CTX, type ResolvedChat } from "./agent/shared.ts";
import { CHIEF_PARTNER_ID } from "./partner-contract.ts";
import { partnersStore } from "./partner-rows.ts";
import {
	ensureScheduledTaskSession,
	scheduledTaskSessionEnabled,
} from "./scheduled-task-session.ts";

/** durable 里算“还在跑”的任务状态；`blocked` 是缺定义/迁移失败，不参与隔离判定。 */
const LIVE_TASK_STATES = new Set(["pending", "running", "waiting", "sleeping", "completing"]);

export interface LiveScheduledTaskRef {
	taskId: number;
	conversationId: number;
	reminderId: string;
}

interface ReminderTaskRecordShape {
	id: number;
	conversationId: number;
	input?: { reminderId?: string };
}

/** 某条会话里所有 live 定时任务（不含终态/blocked）；供创建侧判定与测试核对。 */
export async function liveScheduledTasksIn(
	conversationId: number,
): Promise<LiveScheduledTaskRef[]> {
	const harness = await getHarness();
	const inspection = await harness.inspect(CTX);
	const result: LiveScheduledTaskRef[] = [];
	for (const task of inspection.tasks) {
		if (task.record.kind !== REMINDER_TASK_NAME) continue;
		if (!LIVE_TASK_STATES.has(task.state.kind)) continue;
		const record = task.record as unknown as ReminderTaskRecordShape;
		if (Number(record.conversationId) !== conversationId) continue;
		const taskId = Number(record.id);
		result.push({
			taskId,
			conversationId: Number(record.conversationId),
			reminderId: record.input?.reminderId ?? `legacy-${taskId}`,
		});
	}
	return result;
}

/** 目标会话里是否已有**另一个** live 定时任务（reminderId 相同视为同一条，不算）。 */
export async function hasOtherLiveScheduledTask(
	conversationId: number,
	reminderId: string,
): Promise<boolean> {
	const tasks = await liveScheduledTasksIn(conversationId);
	return tasks.some((task) => task.reminderId !== reminderId);
}

export interface NewScheduledTaskOwner {
	/** 新任务 owner 会话的内部 id；没有另开时就是传入的 currentConversationId。 */
	conversationId: number;
	/** true = 为这个新任务另开了一条专用会话。 */
	created: boolean;
	/** 另开时返回那条会话（调用方可直接拿它建任务）；未另开为 undefined。 */
	chat?: ResolvedChat;
}

/**
 * 决定新任务建在哪条会话：
 *   目标会话已有另一个 live 任务 → 按 `ensureScheduledTaskSession` 建/复用专用会话；
 *   否则 / 回滚开关关 / 建会话失败 → 留在目标会话（旧行为）。
 * 失败只 warn、不阻断任务创建，和 `prepare` 的尽力而为口径一致。
 */
export async function resolveNewScheduledTaskOwner(
	currentConversationId: number,
	input: { reminderId: string; partnerId?: string | null; text?: string | null },
): Promise<NewScheduledTaskOwner> {
	const fallback: NewScheduledTaskOwner = {
		conversationId: currentConversationId,
		created: false,
	};
	if (!scheduledTaskSessionEnabled()) return fallback;
	const reminderId = input.reminderId.trim();
	if (!reminderId) return fallback;
	try {
		if (!(await hasOtherLiveScheduledTask(currentConversationId, reminderId))) {
			return fallback;
		}
		const owner =
			String(input.partnerId ?? "").trim() ||
			partnersStore().partnerIdOfSession(currentConversationId) ||
			CHIEF_PARTNER_ID;
		const chat = await ensureScheduledTaskSession(owner, reminderId, {
			originInternalId: currentConversationId,
			text: input.text ?? "",
		});
		if (!chat) return fallback;
		return { conversationId: chat.internalId, created: true, chat };
	} catch (error) {
		console.warn(
			`[scheduled-owner] 判定/新建任务会话失败（新任务留在原会话）: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return fallback;
	}
}
