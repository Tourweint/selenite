/**
 * 自主轮标记（2026-11-05 批次B/C 的接缝）。
 *
 * 只做标记，**没有总开关**（2026-12-02 随观察层整块退役）：标记的用途只剩
 * 审批 `origin` 审计、递话结构性拦截、无人值守判定；这些都不该被一个开关关掉。
 *
 * 进程内 Set 是**事实源**：例行任务/事件唤醒的轮次在跑的时候登记。
 * 文本里的 `turnAuthority: autonomous` 只是给模型看的透明性说明，没有判定效力——
 * 判定必须代码生效，不靠提示词。
 *
 * 单独成文件的原因：partner-runtime（写）与 agent.ts（读）都要 import 它，
 * 而这两个互相不能依赖（装配方向 partner-runtime → agent.ts）。
 */

import { auditTimelineEnabled } from "@lifediary/core/flags";

const autonomyTurns = new Set<number>();

export function markAutonomyTurn(conversationId: number): void {
	autonomyTurns.add(conversationId);
}

export function unmarkAutonomyTurn(conversationId: number): void {
	autonomyTurns.delete(conversationId);
}

export function isAutonomyTurn(conversationId: number): boolean {
	return autonomyTurns.has(conversationId);
}

/** 审计（阶段 4.5）：自主轮里的写工具事件带 `auto: true`；普通轮 / 开关关时不带这个键。 */
export function writeToolAuditAuto(conversationId: number): { auto?: true } {
	return auditTimelineEnabled() && isAutonomyTurn(conversationId) ? { auto: true } : {};
}
