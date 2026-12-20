/**
 * 压缩摘要硬约束账本的尾部注入 provider（2026-12-05 P2b）。
 *
 * 方案 `docs/设计方案/2026-12-04-压缩摘要分层管理.md`「约束账本（P2）」：账本随压缩变化，
 * **不进 system 固定前缀**（会打掉缓存），只在请求尾部 user 消息里追加一小块。
 *
 * 口径：
 *  - `CONSTRAINT_LEDGER_ENABLED=false` / 父闸关（`flagEnabled` 已含 requires）→ 不注；
 *  - store 未注入（测试 / 探针 / 坏库）→ 不注；
 *  - `conversationId` 不是有限数字 → 不注（账本按内部会话 id 隔离）；
 *  - 本会话没有 active 约束 → 不注（不造空块）；
 *  - 读库失败 fail-open：这一轮少一段背景，主对话照跑，日志不记正文。
 *
 * provider 必须同步（`collectInjections` 的契约）；`node:sqlite` 同步读，符合。
 * store 从 `compaction-archive-registry.ts` 取：本文件不能 import lifecycle-harness（会成环）。
 */

import type { ConstraintRow } from "../compaction-archive.ts";
import { formatConstraintLedger, MAX_LEDGER_INJECTION_ITEMS } from "../constraint-ledger.ts";
import { flagEnabled } from "@lifediary/core/flags";
import { getCompactionArchiveStore } from "./compaction-archive-registry.ts";
import { INJECTION_ORDER, type InjectionProvider } from "./injection.ts";

/** 注入 id（审计 / 去重 / 测试共用）。 */
export const CONSTRAINT_LEDGER_INJECTION_ID = "hard_constraint_ledger";

export const constraintLedgerProvider: InjectionProvider = (ctx) => {
	if (!flagEnabled("CONSTRAINT_LEDGER_ENABLED")) return undefined;
	const store = getCompactionArchiveStore();
	if (!store) return undefined;
	const conversationId = Number(ctx.conversationId);
	if (!Number.isFinite(conversationId)) return undefined;

	let rows: ConstraintRow[];
	try {
		rows = store.activeConstraints(conversationId, MAX_LEDGER_INJECTION_ITEMS);
	} catch {
		// 库坏了 / 被关了：账本是旁路，这一轮不注即可，不影响对话。
		return undefined;
	}
	if (rows.length === 0) return undefined;
	const text = formatConstraintLedger(rows);
	if (!text) return undefined;

	return {
		id: CONSTRAINT_LEDGER_INJECTION_ID,
		text,
		order: INJECTION_ORDER.hard_constraint_ledger,
		scope: "turn",
		channel: "message",
	};
};
