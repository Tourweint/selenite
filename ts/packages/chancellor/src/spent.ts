import type { Ticket, TicketSpent } from "./types.ts";

/**
 * E 批 O2（2026-12-20 缺陷修复）：票面消耗口径。
 *
 * - minutes：用 created_at → now 的时间戳区间直接算，**不每轮累加**（旧实现每轮把
 *   now-created_at 再加到 previous.minutes，续跑/重跑会翻倍膨胀）；
 * - tokens：本轮收到执行器 bill.usage 事件时用真实 token 累加；外部 CLI 等没有
 *   usage 回传的路径才回落到工具事件数近似（已知边界，汇报行标 token≈）；
 * - toolCalls：有 bill.tool 事件用真实调用数，否则同样回落工具事件数。
 */
export interface RoundUsage {
  tokens: number;
  toolCalls: number;
  usageSeen: boolean;
  toolSeen: boolean;
}

export function emptyRoundUsage(): RoundUsage {
  return { tokens: 0, toolCalls: 0, usageSeen: false, toolSeen: false };
}

export function addBillUsage(round: RoundUsage, bill: {
  kind: "usage" | "tool";
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}): void {
  if (bill.kind === "usage") {
    const num = (n: unknown) =>
      typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    round.tokens += num(bill.input) + num(bill.output) + num(bill.cacheRead) + num(bill.cacheWrite);
    round.usageSeen = true;
    return;
  }
  if (bill.kind === "tool") {
    round.toolCalls += 1;
    round.toolSeen = true;
  }
}

export function computeSpent(
  ticket: Ticket,
  round: RoundUsage,
  fallbackToolEvents: number,
  now: number = Date.now(),
): TicketSpent {
  const previous = ticket.spentJson ?? { tokens: 0, minutes: 0, toolCalls: 0 };
  const createdMs = Date.parse(ticket.created_at);
  const elapsedMinutes = Number.isFinite(createdMs)
    ? Math.max(0, Math.floor((now - createdMs) / 60_000))
    : previous.minutes;
  const fallback = Number.isFinite(fallbackToolEvents)
    ? Math.max(0, Math.floor(fallbackToolEvents))
    : 0;
  return {
    tokens: previous.tokens + (round.usageSeen ? round.tokens : fallback),
    minutes: Math.max(previous.minutes, elapsedMinutes),
    // 有 bill 回传（usage 或 tool 任一出现）就走真实口径：只收到 usage 时工具调用
    // 记 0，不再回落工具事件数近似（两者是替代口径，不能叠加）。
    toolCalls:
      previous.toolCalls +
      (round.usageSeen || round.toolSeen ? round.toolCalls : fallback),
  };
}
