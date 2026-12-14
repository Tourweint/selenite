/**
 * 排程类工具工厂（2026-12-07 C 批：tools.ts 拆分 / scheduler 域）。
 *
 * 三个 handler 从 tools.ts 原文逐字搬来，改名不改 schema / 描述 / 行为。
 * 各自导出独立工厂，由 tools.ts 在**原注册位置**调用——注册顺序是缓存前缀资产，
 * 不能按本文件里的排列顺序注册。
 */
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { nextReminderAt, ReminderTask } from "./reminder.ts";
import { CHIEF_PARTNER_ID } from "@lifediary/agent/partner-contract.ts";
import { WORK_REVIEW_HINT } from "./delegation-delegation-kickoff.ts";
import { performRoutineAction, defaultRoutineManageContext, type RoutineManageAction, type RoutineManageResult } from "./routine-manage.ts";
import type { RoutineTrigger } from "@lifediary/agent/partner-types.ts";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import { SAVE_REMINDER_ADVICE_DESCRIPTION, type ReminderAdviceSaveResult } from "./reminder-advice.ts";
import { resolveNewScheduledTaskOwner } from "@lifediary/agent/scheduled-task-owner.ts";
import { encodeToolResult, err, ok, type ToolResult } from "@lifediary/tools";
import { textToolResult, writeToolResult } from "./tool-handler-common.ts";

export interface SchedulerToolDeps {
	/** 排 durable 闹钟；生产由 lifecycle 注入。 */
	scheduleRoutine?: (routineId: string) => Promise<void>;
	/** 自建规则标记（批 15 §三）。 */
	markSelfRoutine?: (routineId: string) => void;
	/** 提醒沉淀建议落盘；不传 = 工具不上架（由调用点闸门控制）。 */
	reminderAdviceSave?: ((items: string[]) => ReminderAdviceSaveResult) | null;
}

/** set_reminder：原名 remind（变量），注册名 set_reminder。 */
export function createSetReminderTool(): ToolRegistration {
	const setReminder = defineTool({
			name: "set_reminder",
			description:
				"定一个定时任务：到点让目标执事自己跑一轮、主动来说一句（触发指令对你隐藏，看起来像它主动开口）。" +
				"时间写 ISO 8601 带时区（如 2026-10-29T08:00:00+08:00）；任务落库，进程重启不丢。" +
				"要重复时补 `repeat`（daily / weekly+weekdays / monthly+dayOfMonth，格式见参数）；" +
				"此时 `at` 只定「几点」，服务端自动推到下一次符合规则的时间；区间结束用 `until`。",
			parameters: Type.Object({
				text: Type.String({ description: "到点要让执事做的事（它会据此现场说一句，不是照念这段）" }),
				at: Type.String({ description: "第一次触发时间，ISO 8601" }),
				repeat: Type.Optional(
					Type.Union(
						[
							Type.Literal("none"),
							Type.Literal("daily"),
							Type.Literal("weekly"),
							Type.Literal("monthly"),
						],
						{ description: "频率；缺省 = 一次性" },
					),
				),
				weekdays: Type.Optional(
					Type.Array(Type.Number(), {
						description: "weekly 用：0 = 周日，1 = 周一 … 6 = 周六，可多选",
					}),
				),
				dayOfMonth: Type.Optional(
					Type.Number({ description: "monthly 用：1–31；没有这一天的月份按月末算" }),
				),
				until: Type.Optional(
					Type.String({ description: "区间结束日期，ISO 8601（含当天）" }),
				),
			}),
			execute: async (args, api, context) => {
				const rawAt = Date.parse(args.at);
				if (Number.isNaN(rawAt)) {
					return textToolResult(
						err(
							"bad_at",
							`时间格式看不懂：${args.at}`,
							"写 ISO 8601（带时区），例如 2026-10-29T08:00:00+08:00。",
						),
					);
				}
				const now = api.now();
				const repeat = args.repeat ?? "none";
				const weekdays =
					repeat === "weekly"
						? Array.from(new Set((args.weekdays ?? []).map((value) => Math.trunc(value)))).filter(
								(value) => value >= 0 && value <= 6,
							)
						: undefined;
				if (repeat === "weekly" && (!weekdays || weekdays.length === 0)) {
					return textToolResult(
						err(
							"weekdays_required",
							"每周提醒需要 weekdays（0 周日 … 6 周六）",
							"weekdays 给 0（周日）到 6（周六）的数字，可多选。",
						),
					);
				}
				const dayOfMonth =
					repeat === "monthly" && typeof args.dayOfMonth === "number"
						? Math.trunc(args.dayOfMonth)
						: undefined;
				if (repeat === "monthly" && (!dayOfMonth || dayOfMonth < 1 || dayOfMonth > 31)) {
					return textToolResult(
						err(
							"day_of_month_required",
							"每月提醒需要 dayOfMonth（1–31）",
							"dayOfMonth 给 1 到 31 的数字；没有这一天的月份按月末算。",
						),
					);
				}
				const until = args.until ? Date.parse(args.until) : undefined;
				if (args.until && Number.isNaN(until)) {
					return textToolResult(
						err("bad_until", `until 时间格式看不懂：${args.until}`, "until 也写 ISO 8601，只取日期部分也行。"),
					);
				}
	
				// `at` 对周期提醒只是「几点」的锚点：按规则推到 now 之后的第一跳，
				// 否则每周/每月会先按一个不相干的日期错响一次。
				const at =
					repeat === "none"
						? rawAt
						: nextReminderAt({ text: args.text, at: rawAt, repeat, weekdays, dayOfMonth }, now);
				if (at === null) {
					return textToolResult(
						err("no_next_occurrence", "这个重复规则找不到下一次触发时间", "检查 repeat / weekdays / dayOfMonth 组合是否成立。"),
					);
				}
				if (at <= now) {
					return textToolResult(
						err("time_in_past", `这个时间已经过去了：${args.at}`, "给一个未来的时间，或检查时区。"),
					);
				}
				if (until !== undefined && until <= at) {
					return textToolResult(
						err("until_before_at", "until 必须晚于第一次触发", "把 until 改到第一次触发之后，或去掉 until。"),
					);
				}
	
				// 2026-12-07 签名：任务由谁发起就写谁；从普通会话发起兜底总管（与
				// scheduled-run-handler 的 resolvePartnerId 同序）。写入后执行直接用这个值，
				// 不再依赖任务会话之后的链接变化。reminderId 一并补上：没有它列表只能按
				// legacy-<taskId> 归组、执行历史也记不上（reminder.ts:108）。
				let partnerId: string = CHIEF_PARTNER_ID;
				try {
					partnerId =
						partnersStore().partnerIdOfSession(Number(api.conversationId)) ?? CHIEF_PARTNER_ID;
				} catch {
					// 读库失败按总管兜底；不把原始错误回给模型
				}
				const reminderId = randomUUID();
				// 2026-12-14 方案 §4.4 / §12-6：同一会话里已有另一个 live 定时任务时，
				// 新任务另开一条专用会话，别把两条任务的历史写进同一条会话。
				const owner = await resolveNewScheduledTaskOwner(Number(api.conversationId), {
					reminderId,
					partnerId,
					text: args.text,
				});
				await api.commit(
					(tx) =>
						tx.createTask(
							ReminderTask,
							{
								text: args.text,
								at,
								repeat,
								weekdays,
								dayOfMonth,
								until,
								partnerId,
								reminderId,
							},
							{
								ownership: { kind: "conversation" },
								...(owner.created
									? { conversationId: owner.conversationId as never }
									: {}),
							},
						),
					context,
				);
				const label =
					repeat === "daily"
						? "每天"
						: repeat === "weekly"
							? `每周${weekdays?.map((value) => "日一二三四五六"[value]).join("、") ?? ""}`
							: repeat === "monthly"
								? `每月 ${dayOfMonth} 号`
								: "";
				return textToolResult(
					ok({
						message: `好，${label ? `${label} ` : ""}${new Date(at).toLocaleString("zh-CN")} 提醒你：${args.text}${
							owner.created ? "（这条任务会单独开一条会话）" : ""
						}`,
					}),
				);
			},
		});
	
	return setReminder;
}

/** routine_manage。 */
export function createRoutineManageTool(deps: SchedulerToolDeps): ToolRegistration {
	const scheduleRoutine = deps.scheduleRoutine;
	const routineManage = defineTool({
					name: "routine_manage",
					description:
						"管理**你自己**的例行规则（到点自动跑一轮）：create 建、disable 停用、enable 启用、delete 删除。" +
						"只能动自己名下的规则，动别人的一律当找不到；每个执事最多 10 条活动规则。" +
						"create 的 name / prompt / triggers / sessionMode 与可选 untilNote、maxRuns 的格式见参数；其余动作带 id。" +
						"例：主人说「你每周五自己盘点」，就用 create 建一条 cron「0 18 * * 5」的周盘点规则。" +
						WORK_REVIEW_HINT,
					parameters: Type.Object({
						action: Type.Unsafe<RoutineManageAction>({
							type: "string",
							enum: ["create", "disable", "enable", "delete"],
							description: "create=建 / disable=停用 / enable=启用 / delete=删除",
						}),
						id: Type.Optional(Type.String({ description: "disable / enable / delete 必填：自己的规则 id" })),
						name: Type.Optional(Type.String({ description: "create 必填，规则名 ≤40 字" })),
						prompt: Type.Optional(Type.String({ description: "create 必填，每次触发要执行的指令正文" })),
						triggers: Type.Optional(
							Type.Unsafe<RoutineTrigger[]>({
								type: "array",
								items: { type: "object" },
								description:
									"create 必填，非空数组。cron={type:'cron',expr:'0 18 * * 5'} / " +
									"interval={type:'interval',seconds:3600} / once={type:'once',at:'ISO时间'} / " +
									"event={type:'event',kind:'delegation'|'tool'|'phase',match?:{}}",
							}),
						),
						sessionMode: Type.Optional(
							Type.Unsafe<"persistent" | "fresh">({
								type: "string",
								enum: ["persistent", "fresh"],
								description: "create 可选：persistent=复用主会话 / fresh=每轮全新（缺省 persistent）",
							}),
						),
						untilNote: Type.Optional(
							Type.String({
								description:
									"create 可选：完成条件的文字说明（≤200 字）。每轮跑完由你判断达成没有；" +
									"达成时在回复最后单独一行写 [[routine-done]]，规则会自动停用（不删）。",
							}),
						),
						maxRuns: Type.Optional(
							Type.Number({
								description: "create 可选：跑满 N 次自动停（1..1000）；不传 = 不限次数",
								minimum: 1,
								maximum: 1000,
							}),
						),
					}),
					execute: async (args, api) => {
						// partnerId 由**调用者会话**认出后绑定，绝不接受模型传进来的 partnerId
						// （防越权改别人的规则）。主人 / 总管会话没有执事链接 → 明确拒绝。
						let partnerId: string | null = null;
						try {
							partnerId = partnersStore().partnerIdOfSession(Number(api.conversationId));
						} catch {
							// 读库失败按"不属于任何执事"处理，不把原始错误回给模型
						}
						if (!partnerId) {
							return textToolResult(
								err(
									"not_partner_session",
									"这个会话不属于任何执事，不能自建巡逻（只有执事能给自己建规则）。",
									"让执事在自己的会话里建；主对话不代建。",
								),
							);
						}
						let result: RoutineManageResult;
						try {
							result = performRoutineAction(
								{
									action: args.action,
									...(args.id !== undefined ? { id: args.id } : {}),
									...(args.name !== undefined ? { name: args.name } : {}),
									...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
									...(args.triggers !== undefined ? { triggers: args.triggers } : {}),
									...(args.sessionMode !== undefined ? { sessionMode: args.sessionMode } : {}),
									...(args.untilNote !== undefined ? { untilNote: args.untilNote } : {}),
									...(args.maxRuns !== undefined ? { maxRuns: args.maxRuns } : {}),
								},
								defaultRoutineManageContext(partnerId),
							);
						} catch (error) {
							const detail = error instanceof Error ? error.message : String(error);
							return textToolResult(err("failed", `操作失败：${detail.slice(0, 200)}`));
						}
						// 自建标记：这条规则的首轮 runSource 记 routine_self（批 15 §三）。
						if (result.ok && args.action === "create" && result.routineId) {
							deps.markSelfRoutine?.(result.routineId);
						}
						// 失败码直接用核心层的稳定枚举（bad_request / not_found / limit）。
						if (!result.ok) return textToolResult(err(result.code, result.message));
						// create / enable 要排 durable 闹钟；排不上只 warn + 在回话里如实说，
						// 规则已经落库（revision / 防自环由 routines.ts 既有机制照常生效）。
						if (result.schedule && result.routineId && scheduleRoutine) {
							try {
								await scheduleRoutine(result.routineId);
							} catch (error) {
								const detail = error instanceof Error ? error.message : String(error);
								console.warn(`[routine_manage] 排定时链失败（规则已建）: ${detail.slice(0, 200)}`);
								// 规则已落库，这是"部分成功"不是失败：message 保留旧文案，
								// scheduled=false 让模型知道闹钟没排上。
								return writeToolResult(
									`${result.message}（定时链没排上，需主人检查会话：${detail.slice(0, 80)}）`,
									{ scheduled: false },
								);
							}
						}
						return writeToolResult(result.message);
					},
				});
	return routineManage;
}

/** save_reminder_advice。 */
export function createSaveReminderAdviceTool(deps: SchedulerToolDeps): ToolRegistration {
	const saveReminderAdvice = deps.reminderAdviceSave!;
	const saveReminderAdviceTool = defineTool({
					name: "save_reminder_advice",
					description: SAVE_REMINDER_ADVICE_DESCRIPTION,
					parameters: Type.Object({
						items: Type.Array(Type.String(), {
							minItems: 1,
							maxItems: 30,
							description:
								"蒸馏后的教诲条目，每条一句规矩（做什么 / 不做什么），≤200 字；" +
								"同一个意思已合并、一次性语境已去掉",
						}),
					}),
					execute: async (args) => {
						const result = saveReminderAdvice(args.items);
						if (!result.ok) {
							return textToolResult(err(result.error, result.message, result.hint));
						}
						return textToolResult(
							ok({
								saved: result.saved,
								message: `已存 ${result.saved} 条沉淀建议。主人会回设置 → 记忆页逐条采纳；采纳之前不会写进偏好。`,
							}),
						);
					},
				});
	return saveReminderAdviceTool;
}
