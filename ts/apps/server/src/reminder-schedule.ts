import { nextReminderAt } from "./reminder.ts";

/**
 * 解析提醒的时间规则（2026-11-14）。
 *
 * 契约：`repeat` = none / daily / weekly / monthly。
 * - weekly 需要 `weekdays`（0 = 周日 … 6 = 周六，可多选）；
 * - monthly 需要 `dayOfMonth`（1–31，小月落到月末）；
 * - `until` 是区间结束（含当天），仅对周期提醒有意义；一次性提醒忽略。
 * 时间统一收成 epoch 毫秒，避免客户端和服务端时区口径分叉。
 */
export type ReminderScheduleBody = {
  at?: string | number;
  repeat?: unknown;
  weekdays?: unknown;
  dayOfMonth?: unknown;
  until?: unknown;
};

export function parseReminderTime(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function parseReminderSchedule(body: ReminderScheduleBody | null):
  | {
      at: number;
      repeat: "none" | "daily" | "weekly" | "monthly";
      weekdays?: number[];
      dayOfMonth?: number;
      until?: number;
    }
  | { error: string } {
  const rawAt = parseReminderTime(body?.at);
  if (rawAt === null) return { error: "at 需要 ISO 时间或毫秒时间戳" };

  const repeat = body?.repeat === undefined ? "none" : body.repeat;
  if (repeat !== "none" && repeat !== "daily" && repeat !== "weekly" && repeat !== "monthly") {
    return { error: "repeat 只能是 none / daily / weekly / monthly" };
  }

  let weekdays: number[] | undefined;
  if (repeat === "weekly") {
    if (!Array.isArray(body?.weekdays) || body.weekdays.length === 0) {
      return { error: "weekly 需要 weekdays（0 = 周日 … 6 = 周六）" };
    }
    const parsed = Array.from(
      new Set(
        body.weekdays
          .map((value) => (typeof value === "number" ? Math.trunc(value) : NaN))
          .filter((value) => Number.isInteger(value) && value >= 0 && value <= 6),
      ),
    ).sort();
    if (parsed.length === 0) return { error: "weekdays 只能是 0–6" };
    weekdays = parsed;
  }

  let dayOfMonth: number | undefined;
  if (repeat === "monthly") {
    const parsed = typeof body?.dayOfMonth === "number" ? Math.trunc(body.dayOfMonth) : NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 31) {
      return { error: "monthly 需要 dayOfMonth（1–31）" };
    }
    dayOfMonth = parsed;
  }

  let until: number | undefined;
  if (repeat !== "none" && body?.until !== undefined && body.until !== null) {
    const parsed = parseReminderTime(body.until);
    if (parsed === null) return { error: "until 需要 ISO 时间或毫秒时间戳" };
    until = parsed;
  }

  let at = rawAt;
  if (repeat === "none") {
    if (at <= Date.now()) return { error: "at 已经过去了" };
  } else {
    // at 是「几点」的锚点，不是周期提醒的首次日期：按规则推到 now 之后的第一跳。
    // 这样编辑一条今天已经响过的每日提醒、或 Agent 随手给个 at，也不会先错响一次。
    const next = nextReminderAt({ text: "", at: rawAt, repeat, weekdays, dayOfMonth });
    if (next === null) return { error: "这个重复规则找不到下一次触发时间" };
    if (until !== undefined && next > until) {
      return { error: "until 之前没有可触发的时间" };
    }
    at = next;
  }
  if (until !== undefined && until <= at) {
    return { error: "until 必须晚于第一次触发" };
  }

  return { at, repeat, weekdays, dayOfMonth, until };
}
