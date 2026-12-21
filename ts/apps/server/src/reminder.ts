import { defineTask } from "@earendil-works/pi-durable";
import { flagEnabled } from "@lifediary/core/flags";
import { recordReminderRun } from "./reminder-runs.ts";
import {
	invokeScheduledRun,
	resolveScheduledLanding,
	type ScheduledLanding,
} from "./scheduled-run-deliverer.ts";

/**
 * 定时提醒。
 *
 * 关键不是"定时器"，而是**睡眠状态要落库**：进程重启、手机断线、机器关机，
 * 醒来之后仍然到点触发。这正是 durable 的 `sleepUntil()` 提供的东西 ——
 * 自己用 setTimeout 做不到（进程一挂就没了），cron 也只能做到"每分钟扫一次库"。
 *
 * 触发时写一条 entry 进会话：客户端下次拉会话就能看到，不需要 push 通道。
 */

export type { ReminderInput, ReminderRepeat, ReminderVisibility } from "@lifediary/core/reminder-types";
export { REMINDER_ENTRY_KIND, reminderEnabledOf, reminderVisibilityOf, nextReminderAt, nextDailyAt } from "@lifediary/core/reminder-types";
import { REMINDER_ENTRY_KIND, REMINDER_TASK_NAME, nextDailyAt, nextReminderAt, reminderEnabledOf, reminderVisibilityOf, type ReminderInput, type ReminderRepeat, type ReminderVisibility } from "@lifediary/core/reminder-types";

/**
 * 到点的「开口」钩子（2026-11-13）。
 *
 * 用户口径：这不是提醒，是**定时任务**——到点执事主动来找你、跟你说一句话，你点开就聊。
 * 实际写消息的 `sayInConversation` 在 agent 层；这里用注册回调，避免
 * `reminder.ts ↔ lifecycle.ts` 的循环 import（lifecycle 静态 import 本文件）。
 */
export type ReminderDeliverer = (conversationId: number, text: string) => Promise<void>;
let deliverer: ReminderDeliverer | null = null;

export function setReminderDeliverer(fn: ReminderDeliverer | null): void {
	deliverer = fn;
}

export const ReminderTask = defineTask<
	ReminderInput,
	{ phase: "wait" } | { phase: "deliver" },
	string
>({
	name: REMINDER_TASK_NAME,
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		// 睡到点为止。返回时睡眠状态已经提交，进程这期间可以死。
		wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, context),
		deliver: async (task, runtime, context) => {
			// 2026-11-17 定时主动轮：默认到点让目标执事跑一轮模型（触发消息对用户隐藏）。
			// SCHEDULED_TASK_MODEL_RUN=false 逐字节回到旧闹钟：写提醒 entry + 写死消息。
			const runModel = flagEnabled("SCHEDULED_TASK_MODEL_RUN");
			// 2026-11-17 定时任务重做：暂停 = 到点只续排，不跑模型、不写旧提醒。
			// 一次性任务没有下一跳，暂停后会静默终止（UI 不提供一次性暂停）。
			const enabled = reminderEnabledOf(task.input.enabled);
			const visible = reminderVisibilityOf(task.input.visibility) === "visible";
			// 旧任务可能没有 reminderId：没有稳定 id 就不派生会话（否则每周换一条），继续走旧链路。
			const reminderId = task.input.reminderId ?? "";
			// 2026-12-14 定时任务专用会话：先解析/建会话，再把下一次任务行绑到它，最后才跑模型。
			// 回滚开关关 / 解析失败都得到 null，下一次任务行保持原 owner（旧行为）。
			let landing: ScheduledLanding | null = null;
			if (runModel && enabled) {
				try {
					landing = await resolveScheduledLanding({
						conversationId: runtime.conversationId,
						partnerId: task.input.partnerId,
						text: task.input.text,
						visible,
						reminderId,
					});
				} catch (error) {
					console.warn(
						`[reminder] 会话 ${runtime.conversationId} 解析任务落点失败: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
			}
			await runtime.commit(
				async (tx) => {
					// 旧形态才写提醒 entry（回滚分支）；新形态的"开口"由模型回复承担。
					if (!runModel && enabled) {
						await tx.appendEntry(runtime.conversationId, {
							kind: REMINDER_ENTRY_KIND,
							data: { text: task.input.text, at: task.input.at },
						});
					}
					// 周期提醒：同事务里排下一次（先排再终态，崩在中间最多漏一次，不会断链）。
					// 有落点就显式把下一次任务行绑过去；`reminderId` / `input` 不变，任务分组不变。
					const next = nextReminderAt(task.input, Date.now());
					if (next !== null) {
						await tx.createTask(
							ReminderTask,
							{ ...task.input, at: next },
							{
								ownership: { kind: "conversation" },
								...(landing ? { conversationId: landing.internalId as never } : {}),
							},
						);
					}
					return {
						status: "terminal",
						outcome: { status: "completed", result: task.input.text },
					};
				},
				context,
			);
			if (!enabled) return;
			if (runModel) {
				// 新形态：跑一轮模型（实现由 index.ts 注入，解环）。失败只 warn，不影响续排链。
				try {
					const result = await invokeScheduledRun({
						conversationId: runtime.conversationId,
						partnerId: task.input.partnerId,
						text: task.input.text,
						visible,
						...(reminderId ? { reminderId } : {}),
						...(landing ? { landing } : {}),
						// deliver 已经尝试过解析了；handler 不要再解析一遍。
						landingResolved: true,
					});
					if (result && task.input.reminderId) {
						recordReminderRun({
							reminderId: task.input.reminderId,
							partnerId: task.input.partnerId ?? null,
							conversationId: result.conversationId ?? null,
							trigger: "scheduled",
							status: result.ok ? "success" : "failed",
							at: task.input.at,
							summary: result.ok ? result.text : "这一轮没跑完（详情看服务端日志）",
						});
					}
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					console.warn(`[reminder] 会话 ${runtime.conversationId} 到点跑模型失败: ${detail}`);
					if (task.input.reminderId) {
						recordReminderRun({
							reminderId: task.input.reminderId,
							partnerId: task.input.partnerId ?? null,
							conversationId: null,
							trigger: "scheduled",
							status: "failed",
							at: task.input.at,
							summary: "这一轮没跑完（详情看服务端日志）",
						});
					}
				}
			} else if (deliverer) {
				// 回滚形态（2026-11-13）：在会话里写一条 assistant 消息，客户端一打开就看到
				// “执事来找你了”；失败不影响已落的提醒记录与手机本地通知。
				try {
					await deliverer(runtime.conversationId, task.input.text);
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					console.warn(`[reminder] 会话 ${runtime.conversationId} 到点开口失败: ${detail}`);
				}
			}
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});
