/**
 * 提醒的纯模型（2026-12-06 从 apps/server/src/reminder.ts 抽出）。
 *
 * 为什么放 core：agent 包要读提醒任务（session-transcript 的列表与创建）与
 * 周期计算，scheduler 实现留在 server；两边共享同一份频率 / 可见性 / 下一次触发口径。
 * 这里没有 IO、没有 durable 任务实例。
 */

import { resolve } from "node:path";
import { flagEnabled } from "./flags.ts";

/** 频率（2026-11-14）：none = 一次性；daily = 每天；weekly = 每周几；monthly = 每月几号。 */
export type ReminderRepeat = "none" | "daily" | "weekly" | "monthly";

/**
 * 触发指令的可见性（2026-11-17 定时任务重做）。
 *
 * hidden = 默认/旧行为：触发指令带 `[lifediary.proactive]` 标记，回读时整条对用户隐藏，
 * 会话里只见模型回复（"像 TA 主动找我"）。
 * visible = 触发指令就是用户写的那段话，回读时保留（技术透明头另由展示层剥掉）。
 */
export type ReminderVisibility = "hidden" | "visible";

export function reminderVisibilityOf(value: unknown): ReminderVisibility {
	return value === "visible" ? "visible" : "hidden";
}

/** 缺省 = 启用；只有显式 false 才是暂停（旧数据没有这个字段）。 */
export function reminderEnabledOf(value: unknown): boolean {
	return value !== false;
}

export interface ReminderInput {
	/** 提醒内容 */
	text: string;
	/** 首次触发时间，epoch 毫秒 */
	at: number;
	/** 频率；缺省按一次性处理 */
	repeat?: ReminderRepeat;
	/** 每周重复的日子：0 = 周日，6 = 周六（可多选） */
	weekdays?: number[];
	/** 每月重复的日子：1–31；没有这一天的月份按月末算 */
	dayOfMonth?: number;
	/** 区间结束（含当天最后一毫秒）；到点续排时超过它就停。仅 daily 区间用 */
	until?: number;
	/**
	 * 稳定提醒 id（2026-11-12）：续排沿用同一个值；列表按它归组，
	 * 不会因为每天换任务而堆出一串"已结束"。
	 */
	reminderId?: string;
	/** 目标执事（2026-11-12）：任务建在该执事会话；仅作展示与追溯。 */
	partnerId?: string | null;
	/**
	 * 暂停（2026-11-17 定时任务重做）：false = 到点只续排、不跑模型也不写旧提醒。
	 * 缺省 = 启用。一次性任务没有可恢复的持久定义，UI 不提供暂停。
	 */
	enabled?: boolean;
	/** 触发指令可见性（2026-11-17）；缺省 hidden，保持旧行为。 */
	visibility?: ReminderVisibility;
}

/** 提醒写进会话时用的 entry 类型，客户端按它渲染 */
export const REMINDER_ENTRY_KIND = "lifediary.reminder";

/** durable 任务 kind（reminder.ts 的 defineTask 用它；agent 侧过滤任务也用它）。 */
export const REMINDER_TASK_NAME = "lifediary.reminder";

/** 例行任务 kind（routines.ts 的 defineTask 用它）。 */
export const ROUTINE_TASK_NAME = "lifediary.routine";

const DAY_MS = 24 * 60 * 60 * 1000;

function atTimeOf(day: Date, reference: number): number {
	const time = new Date(reference);
	return new Date(
		day.getFullYear(),
		day.getMonth(),
		day.getDate(),
		time.getHours(),
		time.getMinutes(),
		time.getSeconds(),
		time.getMilliseconds(),
	).getTime();
}

function dayOfMonthFor(day: Date, dayOfMonth: number): number {
	const last = new Date(day.getFullYear(), day.getMonth() + 1, 0).getDate();
	return Math.min(dayOfMonth, last);
}

/** 每天的下一次：先看今天（或 at 当天），不晚于 now 就往后推一天。 */
function nextDailyOccurrence(input: ReminderInput, now: number): number | null {
	let next =
		input.at > now
			? input.at
			: atTimeOf(new Date(now), input.at);
	while (next <= now) next = atTimeOf(new Date(next + DAY_MS), input.at);
	return next;
}

/** 每周的下一次：在 now 之后的 7 天里找第一个选中的星期几。 */
function nextWeeklyAt(input: ReminderInput, now: number): number | null {
	const weekdays = (input.weekdays ?? [])
		.map((value) => Math.trunc(value))
		.filter((value) => value >= 0 && value <= 6);
	if (weekdays.length === 0) return null;
	for (let offset = 0; offset <= 7; offset += 1) {
		const day = new Date(now);
		day.setDate(day.getDate() + offset);
		if (!weekdays.includes(day.getDay())) continue;
		const candidate = atTimeOf(day, input.at);
		if (candidate > now) return candidate;
	}
	return null;
}

/** 每月的下一次：按锚定的几号算（31 号遇到小月落到月末），过了就翻到下个月。 */
function nextMonthlyAt(input: ReminderInput, now: number): number | null {
	const anchor = Math.trunc(input.dayOfMonth ?? new Date(input.at).getDate());
	if (anchor < 1 || anchor > 31) return null;
	for (let offset = 0; offset <= 13; offset += 1) {
		const month = new Date(now);
		month.setDate(1);
		month.setMonth(month.getMonth() + offset);
		const day = dayOfMonthFor(month, anchor);
		const candidate = atTimeOf(
			new Date(month.getFullYear(), month.getMonth(), day),
			input.at,
		);
		if (candidate > now) return candidate;
	}
	return null;
}

/**
 * 计算下一次触发；一次性或已经超出区间（`until`）返回 null。
 *
 * 为什么按「now 之后」而不是「at + 一个周期」：进程可能睡过头几天，
 * 跳过已经错过的那些次，不能补发一串。
 */
export function nextReminderAt(input: ReminderInput, now = Date.now()): number | null {
	const repeat = input.repeat ?? "none";
	if (repeat === "none") return null;
	let next: number | null = null;
	if (repeat === "daily") next = nextDailyOccurrence(input, now);
	else if (repeat === "weekly") next = nextWeeklyAt(input, now);
	else if (repeat === "monthly") next = nextMonthlyAt(input, now);
	if (next === null) return null;
	if (input.until !== undefined && next > input.until) return null;
	return next;
}

/** 兼容旧导出：每天的下一次触发（2026-11-12 起的调用点）。 */
export function nextDailyAt(at: number, now: number): number {
	let next = at + DAY_MS;
	while (next <= now) next += DAY_MS;
	return next;
}

/** 提醒沉淀建议的落点（纯 env）。 */
export function reminderAdvicePath(env: NodeJS.ProcessEnv = process.env): string {
	return resolve(env.AGENT_REMINDER_ADVICE_PATH?.trim() || ".data/reminder-advice.json");
}

/** 回滚开关：与收集端点 / 入口同一个 ，一行退回改动前。 */
export function reminderAdviceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return flagEnabled("REMINDER_DISTILL_ENABLED", env);
}
