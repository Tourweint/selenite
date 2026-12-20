/**
 * 阶段 2.7 自动拆解建议存储（`split_suggestions`，迁移 0006 / 2026-12-20）。
 *
 * 读写口径：
 * - 落 `.data/lifediary.sqlite`，经 `getStorageDb()`（同一套版本迁移）；
 * - 状态机：pending → committed / canceled / expired / failed；终态不再被 commit；
 * - TTL 30 分钟：不做后台清扫，读取 / commit / cancel 命中过期 pending 时惰性 CAS 置 expired；
 * - CAS 防重复建票：`UPDATE ... WHERE suggestion_id=? AND status='pending' AND expires_at > ?`；
 * - `commit_token` 只由抢锁成功者持有，写结果 / 置 failed 都必须匹配它；
 * - 本模块只读写结构化字段，不打印需求 / 建议正文（日志纪律由调用方守）。
 */

import type {
	SplitSuggestion,
	SplitSuggestionItem,
	SplitSuggestionResult,
	SplitSuggestionStatus,
	SplitSuggestionTicketResult,
} from "@lifediary/shared";
import { getStorageDb } from "./storage-tables.ts";

export const SPLIT_SUGGEST_TTL_MS = 30 * 60 * 1000;

export interface SplitSuggestionContext {
	executor?: string;
	model?: string;
	providerId?: string;
	projectName?: string;
}

export interface InsertSplitSuggestionInput {
	suggestionId: string;
	/** 前端草稿关联 id（可选） */
	draftId: string | null;
	projectId: string | null;
	requirement: string;
	context: SplitSuggestionContext;
	items: SplitSuggestionItem[];
	risks: string[];
	estimatedConcurrency: number;
	/** 缺省 = Date.now()；测试可注入过期时钟 */
	now?: number;
}

export interface SplitSuggestionRecord {
	suggestion: SplitSuggestion;
	projectId: string | null;
	draftId: string | null;
	context: SplitSuggestionContext;
}

export type CommitCasResult =
	| { kind: "won" }
	| { kind: "already_committed" }
	| { kind: "expired" }
	| { kind: "not_pending"; status: SplitSuggestionStatus }
	| { kind: "not_found" };

export type CancelCasResult =
	| { kind: "won" }
	| { kind: "already_canceled" }
	| { kind: "already_committed" }
	| { kind: "expired" }
	| { kind: "not_pending"; status: SplitSuggestionStatus }
	| { kind: "not_found" };

interface SplitSuggestionRow {
	suggestion_id: string;
	status: string;
	draft_id: string | null;
	project_id: string | null;
	requirement: string;
	context_json: string | null;
	items_json: string;
	risks_json: string;
	estimated_concurrency: number;
	created_at: number;
	expires_at: number;
	updated_at: number;
	committed_at: number | null;
	commit_token: string | null;
	result_json: string | null;
	error_code: string | null;
}

function parseJson<T>(raw: string | null, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function parseContext(raw: string | null): SplitSuggestionContext {
	const value = parseJson<unknown>(raw, null);
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const record = value as Record<string, unknown>;
	const out: SplitSuggestionContext = {};
	for (const key of ["executor", "model", "providerId", "projectName"] as const) {
		const text = record[key];
		if (typeof text === "string" && text.trim()) out[key] = text.trim();
	}
	return out;
}

function parseItems(raw: string): SplitSuggestionItem[] {
	const value = parseJson<unknown>(raw, []);
	return Array.isArray(value) ? (value as SplitSuggestionItem[]) : [];
}

function parseRisks(raw: string): string[] {
	const value = parseJson<unknown>(raw, []);
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parseResult(raw: string | null): SplitSuggestionResult | null {
	const value = parseJson<unknown>(raw, null);
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const parentTicketId =
		typeof record.parentTicketId === "string" ? record.parentTicketId : null;
	const tickets = Array.isArray(record.tickets)
		? (record.tickets as SplitSuggestionTicketResult[])
		: [];
	return { parentTicketId, tickets };
}

function normalizeStatus(raw: string): SplitSuggestionStatus {
	switch (raw) {
		case "committed":
		case "canceled":
		case "expired":
		case "failed":
			return raw;
		default:
			return "pending";
	}
}

function rowToSuggestion(row: SplitSuggestionRow): SplitSuggestion {
	return {
		suggestionId: row.suggestion_id,
		status: normalizeStatus(row.status),
		requirement: row.requirement,
		projectId: row.project_id,
		items: parseItems(row.items_json),
		risks: parseRisks(row.risks_json),
		estimatedConcurrency: Number(row.estimated_concurrency) || 1,
		createdAt: Number(row.created_at) || 0,
		expiresAt: Number(row.expires_at) || 0,
		committedAt: row.committed_at === null ? null : Number(row.committed_at),
		result: parseResult(row.result_json),
		error: row.error_code ?? null,
	};
}

function rowToRecord(row: SplitSuggestionRow): SplitSuggestionRecord {
	return {
		suggestion: rowToSuggestion(row),
		projectId: row.project_id,
		draftId: row.draft_id,
		context: parseContext(row.context_json),
	};
}

function readRow(suggestionId: string): SplitSuggestionRow | null {
	const row = getStorageDb()
		.prepare(
			"SELECT suggestion_id, status, draft_id, project_id, requirement, context_json, items_json, risks_json, estimated_concurrency, created_at, expires_at, updated_at, committed_at, commit_token, result_json, error_code FROM split_suggestions WHERE suggestion_id = ?",
		)
		.get(suggestionId) as SplitSuggestionRow | undefined;
	return row ?? null;
}

/** 惰性过期：pending 且 now ≥ expires_at 时 CAS pending → expired。返回是否刚置过期。 */
function expireIfDue(suggestionId: string, now: number): boolean {
	const result = getStorageDb()
		.prepare(
			"UPDATE split_suggestions SET status = 'expired', updated_at = ? WHERE suggestion_id = ? AND status = 'pending' AND expires_at <= ?",
		)
		.run(now, suggestionId, now);
	return Number(result.changes ?? 0) > 0;
}

/** 插入一条 pending 建议（TTL = 30 分钟）。返回对外投影。 */
export function insertSplitSuggestion(input: InsertSplitSuggestionInput): SplitSuggestion {
	const now = Number.isFinite(input.now) ? Math.floor(input.now as number) : Date.now();
	const expiresAt = now + SPLIT_SUGGEST_TTL_MS;
	const context: SplitSuggestionContext = {};
	for (const key of ["executor", "model", "providerId", "projectName"] as const) {
		const value = input.context[key];
		if (typeof value === "string" && value.trim()) context[key] = value.trim();
	}
	getStorageDb()
		.prepare(
			"INSERT INTO split_suggestions (suggestion_id, status, draft_id, project_id, requirement, context_json, items_json, risks_json, estimated_concurrency, created_at, expires_at, updated_at, committed_at, commit_token, result_json, error_code) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)",
		)
		.run(
			input.suggestionId,
			input.draftId,
			input.projectId,
			input.requirement,
			JSON.stringify(context),
			JSON.stringify(input.items),
			JSON.stringify(input.risks),
			Math.max(1, Math.floor(input.estimatedConcurrency)),
			now,
			expiresAt,
			now,
		);
	const row = readRow(input.suggestionId);
	if (!row) throw new Error("split_suggestion insert failed");
	return rowToSuggestion(row);
}

/** 读一条建议（惰性过期：pending 过期先置 expired 再返回 expired 行）。不存在返回 null。 */
export function readSplitSuggestion(
	suggestionId: string,
	now: number = Date.now(),
): SplitSuggestionRecord | null {
	const row = readRow(suggestionId);
	if (!row) return null;
	if (row.status === "pending" && Number(row.expires_at) <= now) {
		expireIfDue(suggestionId, now);
		const next = readRow(suggestionId);
		return next ? rowToRecord(next) : null;
	}
	return rowToRecord(row);
}

/**
 * CAS pending → committed。成功 = won；失败返回当前状态对应的分支。
 * 过期 pending 会惰性置 expired 并返回 expired。
 */
export function beginSplitCommit(
	suggestionId: string,
	now: number,
	commitToken: string,
): CommitCasResult {
	const result = getStorageDb()
		.prepare(
			"UPDATE split_suggestions SET status = 'committed', committed_at = ?, updated_at = ?, commit_token = ? WHERE suggestion_id = ? AND status = 'pending' AND expires_at > ?",
		)
		.run(now, now, commitToken, suggestionId, now);
	if (Number(result.changes ?? 0) === 1) return { kind: "won" };
	const row = readRow(suggestionId);
	if (!row) return { kind: "not_found" };
	if (row.status === "pending") {
		expireIfDue(suggestionId, now);
		return { kind: "expired" };
	}
	if (row.status === "committed") return { kind: "already_committed" };
	if (row.status === "expired") return { kind: "expired" };
	return { kind: "not_pending", status: normalizeStatus(row.status) };
}

/** committed → 写 result_json；仅 CAS 赢家（commit_token 匹配）可写。 */
export function finishSplitCommit(
	suggestionId: string,
	commitToken: string,
	result: SplitSuggestionResult,
	now: number = Date.now(),
): boolean {
	const row = getStorageDb()
		.prepare(
			"UPDATE split_suggestions SET result_json = ?, updated_at = ? WHERE suggestion_id = ? AND commit_token = ? AND status = 'committed'",
		)
		.run(JSON.stringify(result), now, suggestionId, commitToken);
	return Number(row.changes ?? 0) === 1;
}

/** committed → failed 并记录 error_code；仅 commit_token 匹配时可写。 */
export function failSplitCommit(
	suggestionId: string,
	commitToken: string,
	errorCode: string,
	now: number = Date.now(),
): boolean {
	const row = getStorageDb()
		.prepare(
			"UPDATE split_suggestions SET status = 'failed', error_code = ?, updated_at = ? WHERE suggestion_id = ? AND commit_token = ? AND status = 'committed'",
		)
		.run(errorCode, now, suggestionId, commitToken);
	return Number(row.changes ?? 0) === 1;
}

/** CAS pending → canceled；已 canceled 幂等返回 already_canceled。 */
export function beginSplitCancel(suggestionId: string, now: number): CancelCasResult {
	const result = getStorageDb()
		.prepare(
			"UPDATE split_suggestions SET status = 'canceled', updated_at = ? WHERE suggestion_id = ? AND status = 'pending' AND expires_at > ?",
		)
		.run(now, suggestionId, now);
	if (Number(result.changes ?? 0) === 1) return { kind: "won" };
	const row = readRow(suggestionId);
	if (!row) return { kind: "not_found" };
	if (row.status === "pending") {
		expireIfDue(suggestionId, now);
		return { kind: "expired" };
	}
	if (row.status === "expired") return { kind: "expired" };
	if (row.status === "committed") return { kind: "already_committed" };
	if (row.status === "canceled") return { kind: "already_canceled" };
	return { kind: "not_pending", status: normalizeStatus(row.status) };
}
