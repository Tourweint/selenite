/**
 * 记忆晋升建议存储（`memory_promotion_suggestions`，迁移 0008 / 2026-12-20 3.1）。
 *
 * 读写口径：
 * - 落 `.data/lifediary.sqlite`，经 `getStorageDb()`（同一套版本迁移）；
 * - 状态机：pending → confirmed / rejected / stale；终态不自动回 pending；
 * - 唯一索引 `idx_mem_promo_pending` 保证同一 (source_id, target_kind) 最多一条 pending；
 * - 确认 / 拒绝用 CAS（UPDATE ... WHERE status='pending'）防并发重复；
 * - 本模块只读写结构化字段，不打印正文（日志纪律由调用方守）。
 */

import { randomUUID } from "node:crypto";
import { getStorageDb } from "./storage-tables.ts";

export type PromotionStatus = "confirmed" | "pending" | "rejected" | "stale";

export interface PromotionSuggestion {
	id: string;
	scope: string;
	sourceId: string;
	sourceKind: string;
	targetKind: string;
	content: string;
	evidence: Record<string, unknown>;
	status: PromotionStatus;
	createdAt: string;
	decidedAt: string | null;
	resultId: string | null;
}

interface PromotionRow {
	id: string;
	scope: string;
	source_id: string;
	source_kind: string;
	target_kind: string;
	content: string;
	evidence: string;
	status: string;
	created_at: string;
	decided_at: string | null;
	result_id: string | null;
}

function parseEvidence(raw: string): Record<string, unknown> {
	try {
		const value = JSON.parse(raw) as unknown;
		if (value && typeof value === "object" && !Array.isArray(value)) {
			return value as Record<string, unknown>;
		}
	} catch {
		/* 坏 JSON 当空证据，不把页面打挂 */
	}
	return {};
}

function normalizeStatus(raw: string): PromotionStatus {
	switch (raw) {
		case "confirmed":
		case "rejected":
		case "stale":
			return raw;
		default:
			return "pending";
	}
}

function rowToSuggestion(row: PromotionRow): PromotionSuggestion {
	return {
		id: row.id,
		scope: row.scope,
		sourceId: row.source_id,
		sourceKind: row.source_kind,
		targetKind: row.target_kind,
		content: row.content,
		evidence: parseEvidence(row.evidence),
		status: normalizeStatus(row.status),
		createdAt: row.created_at,
		decidedAt: row.decided_at ?? null,
		resultId: row.result_id ?? null,
	};
}

const SELECT_COLUMNS =
	"id, scope, source_id, source_kind, target_kind, content, evidence, status, created_at, decided_at, result_id";

export function getPromotionSuggestion(id: string): PromotionSuggestion | null {
	const row = getStorageDb()
		.prepare(`SELECT ${SELECT_COLUMNS} FROM memory_promotion_suggestions WHERE id = ?`)
		.get(id) as PromotionRow | undefined;
	return row ? rowToSuggestion(row) : null;
}

export function listPendingPromotions(scope: string): PromotionSuggestion[] {
	const rows = getStorageDb()
		.prepare(
			`SELECT ${SELECT_COLUMNS} FROM memory_promotion_suggestions WHERE scope = ? AND status = 'pending' ORDER BY created_at ASC, id ASC`,
		)
		.all(scope) as unknown as PromotionRow[];
	return rows.map(rowToSuggestion);
}

/** 全量建议行（2026-12-24 跨库引用一致性检查用）：含终态，用于核对 source_id / result_id 孤儿引用。 */
export function listAllPromotionSuggestions(): PromotionSuggestion[] {
	const rows = getStorageDb()
		.prepare(`SELECT ${SELECT_COLUMNS} FROM memory_promotion_suggestions ORDER BY created_at ASC, id ASC`)
		.all() as unknown as PromotionRow[];
	return rows.map(rowToSuggestion);
}

/** 同一源记录 / 目标 kind 是否已有 pending / rejected / confirmed 建议（stale 允许重新收集）。 */
export function hasBlockingPromotion(sourceId: string, targetKind: string): boolean {
	const row = getStorageDb()
		.prepare(
			"SELECT 1 AS hit FROM memory_promotion_suggestions WHERE source_id = ? AND target_kind = ? AND status IN ('pending', 'rejected', 'confirmed') LIMIT 1",
		)
		.get(sourceId, targetKind) as { hit?: number } | undefined;
	return row !== undefined;
}

export function insertPendingPromotion(input: {
	id?: string;
	scope: string;
	sourceId: string;
	sourceKind: string;
	targetKind: string;
	content: string;
	evidence: Record<string, unknown>;
	createdAt?: string;
}): string {
	const id = input.id ?? randomUUID();
	const createdAt = input.createdAt ?? new Date().toISOString();
	getStorageDb()
		.prepare(
			`INSERT OR IGNORE INTO memory_promotion_suggestions
			 (id, scope, source_id, source_kind, target_kind, content, evidence, status, created_at, decided_at, result_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`,
		)
		.run(
			id,
			input.scope,
			input.sourceId,
			input.sourceKind,
			input.targetKind,
			input.content,
			JSON.stringify(input.evidence),
			createdAt,
		);
	return id;
}

/** 惰性过期：pending → stale（源记录失效 / 证据不再满足 / 正文变更）。 */
export function markPromotionStale(id: string): boolean {
	const result = getStorageDb()
		.prepare(
			"UPDATE memory_promotion_suggestions SET status = 'stale', decided_at = ? WHERE id = ? AND status = 'pending'",
		)
		.run(new Date().toISOString(), id);
	return Number(result.changes ?? 0) > 0;
}

/** 确认 CAS：只有仍 pending 才能置 confirmed 并记 result_id。返回是否抢到。 */
export function markPromotionConfirmedCas(id: string, resultId: string, decidedAt: string): boolean {
	const result = getStorageDb()
		.prepare(
			"UPDATE memory_promotion_suggestions SET status = 'confirmed', decided_at = ?, result_id = ? WHERE id = ? AND status = 'pending'",
		)
		.run(decidedAt, resultId, id);
	return Number(result.changes ?? 0) > 0;
}

/** 拒绝 CAS：只有仍 pending 才能置 rejected。返回是否抢到。 */
export function markPromotionRejectedCas(id: string, decidedAt: string): boolean {
	const result = getStorageDb()
		.prepare(
			"UPDATE memory_promotion_suggestions SET status = 'rejected', decided_at = ? WHERE id = ? AND status = 'pending'",
		)
		.run(decidedAt, id);
	return Number(result.changes ?? 0) > 0;
}

/**
 * 永久删除会话记忆后，best-effort 清掉指向被删记忆 id 的晋升建议行
 * （`source_id` / `result_id` 命中）。按 id 分批删，避免超过 SQLite 参数上限。
 */
export function purgePromotionSuggestionsByMemoryIds(memoryIds: readonly string[]): number {
	const unique = [...new Set(memoryIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
	if (unique.length === 0) return 0;
	const db = getStorageDb();
	let removed = 0;
	const chunkSize = 400;
	for (let index = 0; index < unique.length; index += chunkSize) {
		const chunk = unique.slice(index, index + chunkSize);
		const placeholders = chunk.map(() => "?").join(", ");
		const result = db
			.prepare(
				`DELETE FROM memory_promotion_suggestions WHERE source_id IN (${placeholders}) OR result_id IN (${placeholders})`,
			)
			.run(...chunk, ...chunk);
		removed += Number(result.changes ?? 0);
	}
	return removed;
}
