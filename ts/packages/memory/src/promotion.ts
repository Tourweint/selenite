/**
 * 记忆晋升判定（2026-12-20 阶段3.1：两级晋升，global）。
 *
 * 全部是确定性纯函数：不调模型、不碰库、不读环境变量。证据只来自记录上现成的
 * 计数字段与 source 标记；预览 / 确认 / 拒绝由服务端按人点击驱动（不自动晋升）。
 *
 * 方向与源类型口径（照设计方案 §3.2）：
 *   - 情节 → 偏好（S2）：源 kind ∈ fact / episode / entity（非 preference / contract，
 *     也不收 work / intention / impression / experience）；scope=global、active；
 *   - 偏好 → 契约（S1）：源 kind = preference；scope=global、veracity=stated、active。
 *
 * 门槛（可单测注入覆盖）：
 *   - 被召回过：recallCount >= 3 或 usageCount >= 3（两级同口径）
 *   - 重复提及：mentionCount >= 2（两级同口径）
 *   - 用户明确说「记住」：source === "taught"，1 次即成立（仅偏好 → 契约；
 *     taught 本身已是偏好，情节 → 偏好不收这条）
 */

import type { MemoryKind, MemoryRecord } from "./types.ts";

export const PROMOTION_RECALL_MIN = 3;
export const PROMOTION_USAGE_MIN = 3;
export const PROMOTION_MENTION_MIN = 2;
export const PROMOTION_TAUGHT_MIN = 1;
/** 第一批契约只收 global scope（伙伴 / 项目规矩走各自文件 / 项目记忆）。 */
export const PROMOTION_SCOPE = "global";

export type PromotionTargetKind = "contract" | "preference";

/** 已启用的晋升方向（顺序 = 建议收集 / 展示顺序：先契约，后偏好）。 */
export const PROMOTION_TARGET_KINDS: readonly PromotionTargetKind[] = ["contract", "preference"];

/** 每个目标层接受的源 kind（确定性收集时按这张表选源，避免拿错类型凑候选）。 */
export const PROMOTION_SOURCE_KINDS: Record<PromotionTargetKind, readonly MemoryKind[]> = {
	contract: ["preference"],
	preference: ["fact", "episode", "entity"],
};

export interface PromotionEvidenceThresholds {
	/** 被召回过（recallCount）门槛；默认 3。 */
	recallMin?: number;
	/** 使用账（usageCount）门槛；默认 3。 */
	usageMin?: number;
	/** 重复提及（mentionCount）门槛；默认 2。 */
	mentionMin?: number;
	/** 用户明确说「记住」（taught）门槛；默认 1。 */
	taughtMin?: number;
}

/** 证据快照（只含枚举 / 计数 / 日期 / 记录 id，不含对话原文）。 */
export interface PromotionEvidenceSnapshot {
	taught: boolean;
	recallCount: number;
	usageCount: number;
	mentionCount: number;
	importance: number;
	createdAt: string;
	lastRecalledAt: string | null;
}

export interface PromotionEvaluation {
	eligible: boolean;
	/** 命中的证据项：taught / recall / usage / mention。 */
	triggers: string[];
	evidence: PromotionEvidenceSnapshot;
	/** 不满足的结构 / 证据原因（诊断 / 单测用）。 */
	reasons: string[];
}

export interface PromotionCandidate {
	source: MemoryRecord;
	targetKind: PromotionTargetKind;
	scope: string;
	evidence: PromotionEvidenceSnapshot;
	triggers: string[];
}

export interface EvaluatePromotionOptions {
	targetKind?: PromotionTargetKind;
	scope?: string;
	thresholds?: PromotionEvidenceThresholds;
	/**
	 * 「情节 → 偏好」是否只收用户明说的源（2026-12-23）。
	 *
	 * 默认 true。原先这一级**不限 veracity**，只看召回 / 使用 / 提及计数，结果当天把 8 条
	 * 导入的环境 / 项目事实（`import:*` + `veracity=imported`）升成了「偏好」并注入每轮上下文。
	 * 与「偏好 → 契约」对齐后：源必须是 `veracity=stated`，或 `source` 为 `user` / `taught`。
	 * 回滚：传 false（服务端读 `MEMORY_PROMOTION_SHARED_ONLY`）。
	 */
	requireSharedSource?: boolean;
}

export function promotionEvidenceOf(record: MemoryRecord): PromotionEvidenceSnapshot {
	return {
		taught: record.source === "taught",
		recallCount: Math.max(0, Math.floor(Number(record.recallCount) || 0)),
		usageCount: Math.max(0, Math.floor(Number(record.usageCount) || 0)),
		mentionCount: Math.max(0, Math.floor(Number(record.mentionCount) || 0)),
		importance: Number(record.importance) || 0,
		createdAt: record.createdAt,
		lastRecalledAt: record.lastRecalledAt ?? null,
	};
}

/**
 * 判定一条记录是否满足向 `targetKind` 晋升的条件。
 *
 * 结构性条件（不满足直接 eligible=false）：
 *   - 偏好 → 契约：kind=preference、scope=global、veracity=stated、active；
 *   - 情节 → 偏好：kind ∈ fact/episode/entity、scope=global、active，且源必须是用户明说
 *     （`veracity=stated` 或 `source` 为 `user` / `taught`；2026-12-23 起，`requireSharedSource=false` 可回滚）。
 * 证据条件（任一命中）：
 *   - 偏好 → 契约：taught 1 次 / recallCount≥3 / usageCount≥3 / mentionCount≥2；
 *   - 情节 → 偏好：recallCount≥3 / usageCount≥3 / mentionCount≥2（taught 已是偏好，不走此路）。
 */
export function evaluatePromotionEvidence(
	record: MemoryRecord,
	options: EvaluatePromotionOptions = {},
): PromotionEvaluation {
	const targetKind = options.targetKind ?? "contract";
	const scope = options.scope ?? PROMOTION_SCOPE;
	const thresholds = options.thresholds ?? {};
	const recallMin = thresholds.recallMin ?? PROMOTION_RECALL_MIN;
	const usageMin = thresholds.usageMin ?? PROMOTION_USAGE_MIN;
	const mentionMin = thresholds.mentionMin ?? PROMOTION_MENTION_MIN;
	const taughtMin = thresholds.taughtMin ?? PROMOTION_TAUGHT_MIN;
	const evidence = promotionEvidenceOf(record);
	const reasons: string[] = [];
	const triggers: string[] = [];

	const sourceKinds = PROMOTION_SOURCE_KINDS[targetKind];
	if (!sourceKinds.includes(record.kind)) reasons.push("kind");
	if (targetKind === "contract" && record.veracity !== "stated") reasons.push("veracity");
	// 公共语义闸门（2026-12-23）：「情节 → 偏好」也只收用户明说的源，见 EvaluatePromotionOptions。
	const requireShared = options.requireSharedSource ?? true;
	const sharedSource =
		record.source === "user" || record.source === "taught" || record.veracity === "stated";
	if (targetKind === "preference" && requireShared && !sharedSource) reasons.push("veracity");
	if (record.scope !== scope) reasons.push("scope");
	if (record.supersededBy !== null && record.supersededBy !== undefined) reasons.push("superseded");
	if (record.archivedAt) reasons.push("archived");

	if (targetKind === "contract" && evidence.taught && 1 >= taughtMin) {
		triggers.push("taught");
	}
	if (evidence.recallCount >= recallMin) triggers.push("recall");
	if (evidence.usageCount >= usageMin) triggers.push("usage");
	if (evidence.mentionCount >= mentionMin) triggers.push("mention");

	if (triggers.length === 0) reasons.push("no_evidence");
	return { eligible: reasons.length === 0, triggers, evidence, reasons };
}

/** 从一批记录里确定性收集满足门槛的晋升候选（默认只收偏好 → 契约；S2 传 targetKind="preference" 收情节 → 偏好）。 */
export function collectPromotionCandidates(
	records: readonly MemoryRecord[],
	options: EvaluatePromotionOptions = {},
): PromotionCandidate[] {
	const targetKind = options.targetKind ?? "contract";
	const scope = options.scope ?? PROMOTION_SCOPE;
	const out: PromotionCandidate[] = [];
	for (const source of records) {
		const evaluation = evaluatePromotionEvidence(source, { ...options, targetKind, scope });
		if (!evaluation.eligible) continue;
		out.push({
			source,
			targetKind,
			scope,
			evidence: evaluation.evidence,
			triggers: evaluation.triggers,
		});
	}
	return out;
}

/** 写入新记录的 `promotionEvidence` 字段形状（JSON 字符串化由调用方负责）。 */
export interface PromotionRecordEvidence {
	from: MemoryKind;
	to: MemoryKind;
	sourceId: string;
	confirmedAt: string;
	confirmedBy: string;
	evidence: PromotionEvidenceSnapshot;
	sourceIds: string[];
	/** 可选备注（如复盘确认来源 retrospective:<id>）；不改变门槛与门控。 */
	note?: string;
}

export function buildPromotionEvidencePayload(input: {
	from: MemoryKind;
	to: MemoryKind;
	sourceId: string;
	confirmedAt: string;
	confirmedBy: string;
	evidence: PromotionEvidenceSnapshot;
	sourceIds?: string[];
	note?: string;
}): PromotionRecordEvidence {
	return {
		from: input.from,
		to: input.to,
		sourceId: input.sourceId,
		confirmedAt: input.confirmedAt,
		confirmedBy: input.confirmedBy,
		evidence: input.evidence,
		sourceIds: input.sourceIds?.length ? [...input.sourceIds] : [input.sourceId],
		...(input.note ? { note: input.note } : {}),
	};
}
