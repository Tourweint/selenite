/**
 * 阶段 4.3 复盘与改进存储（`retrospectives` / `retrospective_suggestions`，迁移 0010）。
 *
 * 读写口径：
 * - 落 `.data/lifediary.sqlite`，经 `getStorageDb()`（同一套版本迁移）；
 * - 触发去重由 `dedupe_key` 唯一约束保证（INSERT OR IGNORE）；
 * - 复盘状态：generating → ready / failed；failed → generating（重试）；ready/failed → dismissed；
 * - 建议状态：pending → confirmed / rejected / stale；终态不自动回 pending（确认失败回滚除外）；
 * - 本模块只读写结构化字段，不打印叙事 / 建议正文（日志纪律由调用方守）。
 */

import { randomUUID } from "node:crypto";
import type {
	Retrospective,
	RetrospectiveNarrative,
	RetrospectiveSuggestion,
	RetrospectiveSuggestionKind,
	RetrospectiveSuggestionPayload,
	RetrospectiveSuggestionResult,
	RetrospectiveSuggestionStatus,
	RetrospectiveStatus,
	RetrospectiveSubjectType,
	RetrospectiveTriggerKind,
} from "@lifediary/shared";
import { getStorageDb } from "./storage-tables.ts";

export type RetrospectiveEvidenceLike = object;

export interface StoredRetrospectiveSuggestion {
	id: string;
	retrospectiveId: string;
	ordinal: number;
	kind: RetrospectiveSuggestionKind;
	status: RetrospectiveSuggestionStatus;
	payload: RetrospectiveSuggestionPayload;
	sourceMemoryId: string | null;
	result: RetrospectiveSuggestionResult | null;
	createdAt: number;
	decidedAt: number | null;
}

export interface RetrospectiveRecord {
	id: string;
	dedupeKey: string;
	triggerKind: RetrospectiveTriggerKind;
	subjectType: RetrospectiveSubjectType;
	subjectId: string;
	projectId: string | null;
	windowStart: number | null;
	windowEnd: number | null;
	status: RetrospectiveStatus;
	errorCode: string | null;
	evidence: RetrospectiveEvidenceLike;
	narrative: RetrospectiveNarrative | null;
	model: string | null;
	createdAt: number;
	updatedAt: number;
	suggestions: StoredRetrospectiveSuggestion[];
}

export interface SuggestionDraft {
	kind: RetrospectiveSuggestionKind;
	payload: RetrospectiveSuggestionPayload;
	sourceMemoryId?: string | null;
}

interface RetrospectiveRow {
	id: string;
	dedupe_key: string;
	trigger_kind: string;
	subject_type: string;
	subject_id: string;
	project_id: string | null;
	window_start: number | null;
	window_end: number | null;
	status: string;
	error_code: string | null;
	evidence_json: string;
	narrative_json: string | null;
	model: string | null;
	created_at: number;
	updated_at: number;
}

interface SuggestionRow {
	id: string;
	retrospective_id: string;
	ordinal: number;
	kind: string;
	status: string;
	payload_json: string;
	source_memory_id: string | null;
	result_json: string | null;
	created_at: number;
	decided_at: number | null;
}

const RETRO_STATUSES = new Set<RetrospectiveStatus>(["generating", "ready", "dismissed", "failed"]);
const SUG_KINDS = new Set<RetrospectiveSuggestionKind>([
	"memory_preference",
	"memory_contract",
	"skill",
	"task_template",
]);
const SUG_STATUSES = new Set<RetrospectiveSuggestionStatus>(["pending", "confirmed", "rejected", "stale"]);
const TRIGGER_KINDS = new Set<RetrospectiveTriggerKind>([
	"milestone_end",
	"parent_summary_end",
	"periodic",
	"manual",
]);
const SUBJECT_TYPES = new Set<RetrospectiveSubjectType>(["milestone", "ticket_group", "period"]);

function parseJson<T>(raw: string | null, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function normalizeRetroStatus(raw: string): RetrospectiveStatus {
	return RETRO_STATUSES.has(raw as RetrospectiveStatus) ? (raw as RetrospectiveStatus) : "failed";
}

function normalizeSugStatus(raw: string): RetrospectiveSuggestionStatus {
	return SUG_STATUSES.has(raw as RetrospectiveSuggestionStatus)
		? (raw as RetrospectiveSuggestionStatus)
		: "pending";
}

function normalizeKind(raw: string): RetrospectiveSuggestionKind {
	return SUG_KINDS.has(raw as RetrospectiveSuggestionKind)
		? (raw as RetrospectiveSuggestionKind)
		: "memory_preference";
}

function normalizeTrigger(raw: string): RetrospectiveTriggerKind {
	return TRIGGER_KINDS.has(raw as RetrospectiveTriggerKind)
		? (raw as RetrospectiveTriggerKind)
		: "manual";
}

function normalizeSubjectType(raw: string): RetrospectiveSubjectType {
	return SUBJECT_TYPES.has(raw as RetrospectiveSubjectType)
		? (raw as RetrospectiveSubjectType)
		: "ticket_group";
}

function parseSuggestionResult(raw: string | null): RetrospectiveSuggestionResult | null {
	const value = parseJson<unknown>(raw, null);
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	if (record.type === "memory" && typeof record.recordId === "string") {
		return { type: "memory", recordId: record.recordId };
	}
	if (record.type === "skill" && typeof record.name === "string") {
		return { type: "skill", name: record.name };
	}
	if (record.type === "task_template" && typeof record.templateId === "string") {
		return { type: "task_template", templateId: record.templateId };
	}
	return null;
}

function parsePayload(raw: string, kind: RetrospectiveSuggestionKind): RetrospectiveSuggestionPayload {
	const value = parseJson<Record<string, unknown>>(raw, {});
	const withKind = value && typeof value === "object" && !Array.isArray(value) ? { ...value, kind } : { kind };
	return withKind as unknown as RetrospectiveSuggestionPayload;
}

function parseNarrative(raw: string | null): RetrospectiveNarrative | null {
	if (!raw) return null;
	const value = parseJson<unknown>(raw, null);
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const strings = (input: unknown): string[] =>
		Array.isArray(input) ? input.filter((item): item is string => typeof item === "string") : [];
	return {
		did: typeof record.did === "string" ? record.did : "",
		worked: strings(record.worked),
		failed: strings(record.failed),
		lessons: strings(record.lessons),
	};
}

const RETRO_COLUMNS =
	"id, dedupe_key, trigger_kind, subject_type, subject_id, project_id, window_start, window_end, status, error_code, evidence_json, narrative_json, model, created_at, updated_at";
const SUG_COLUMNS =
	"id, retrospective_id, ordinal, kind, status, payload_json, source_memory_id, result_json, created_at, decided_at";

function readSuggestionRows(retrospectiveId: string): SuggestionRow[] {
	return getStorageDb()
		.prepare(
			`SELECT ${SUG_COLUMNS} FROM retrospective_suggestions WHERE retrospective_id = ? ORDER BY ordinal ASC, created_at ASC`,
		)
		.all(retrospectiveId) as unknown as SuggestionRow[];
}

function rowToSuggestion(row: SuggestionRow): StoredRetrospectiveSuggestion {
	const kind = normalizeKind(row.kind);
	return {
		id: row.id,
		retrospectiveId: row.retrospective_id,
		ordinal: Number(row.ordinal) || 0,
		kind,
		status: normalizeSugStatus(row.status),
		payload: parsePayload(row.payload_json, kind),
		sourceMemoryId: row.source_memory_id ?? null,
		result: parseSuggestionResult(row.result_json),
		createdAt: Number(row.created_at) || 0,
		decidedAt: row.decided_at === null || row.decided_at === undefined ? null : Number(row.decided_at),
	};
}

function rowToRecord(row: RetrospectiveRow, withSuggestions = true): RetrospectiveRecord {
	return {
		id: row.id,
		dedupeKey: row.dedupe_key,
		triggerKind: normalizeTrigger(row.trigger_kind),
		subjectType: normalizeSubjectType(row.subject_type),
		subjectId: row.subject_id,
		projectId: row.project_id ?? null,
		windowStart: row.window_start === null || row.window_start === undefined ? null : Number(row.window_start),
		windowEnd: row.window_end === null || row.window_end === undefined ? null : Number(row.window_end),
		status: normalizeRetroStatus(row.status),
		errorCode: row.error_code ?? null,
		evidence: parseJson<RetrospectiveEvidenceLike>(row.evidence_json, {}),
		narrative: parseNarrative(row.narrative_json),
		model: row.model ?? null,
		createdAt: Number(row.created_at) || 0,
		updatedAt: Number(row.updated_at) || 0,
		suggestions: withSuggestions ? readSuggestionRows(row.id).map(rowToSuggestion) : [],
	};
}

export function projectionOfSuggestion(row: StoredRetrospectiveSuggestion): RetrospectiveSuggestion {
	return {
		suggestionId: row.id,
		kind: row.kind,
		status: row.status,
		payload: row.payload,
		createdAt: row.createdAt,
		decidedAt: row.decidedAt,
		result: row.result,
	};
}

export function projectionOfRetrospective(record: RetrospectiveRecord): Retrospective {
	return {
		retrospectiveId: record.id,
		triggerKind: record.triggerKind,
		subjectType: record.subjectType,
		subjectId: record.subjectId,
		projectId: record.projectId,
		windowStart: record.windowStart,
		windowEnd: record.windowEnd,
		status: record.status,
		errorCode: record.errorCode,
		narrative: record.narrative,
		suggestions: record.suggestions.map(projectionOfSuggestion),
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
	};
}

function readRow(id: string): RetrospectiveRow | null {
	const row = getStorageDb()
		.prepare(`SELECT ${RETRO_COLUMNS} FROM retrospectives WHERE id = ?`)
		.get(id) as RetrospectiveRow | undefined;
	return row ?? null;
}

function readRowByDedupe(dedupeKey: string): RetrospectiveRow | null {
	const row = getStorageDb()
		.prepare(`SELECT ${RETRO_COLUMNS} FROM retrospectives WHERE dedupe_key = ?`)
		.get(dedupeKey) as RetrospectiveRow | undefined;
	return row ?? null;
}

export function getRetrospective(id: string): RetrospectiveRecord | null {
	const row = readRow(id);
	return row ? rowToRecord(row) : null;
}

export function getRetrospectiveByDedupe(dedupeKey: string): RetrospectiveRecord | null {
	const row = readRowByDedupe(dedupeKey);
	return row ? rowToRecord(row) : null;
}

export function insertRetrospectivePlaceholder(input: {
	id?: string;
	dedupeKey: string;
	triggerKind: RetrospectiveTriggerKind;
	subjectType: RetrospectiveSubjectType;
	subjectId: string;
	projectId?: string | null;
	windowStart?: number | null;
	windowEnd?: number | null;
	evidence?: RetrospectiveEvidenceLike;
	now?: number;
}): { created: boolean; record: RetrospectiveRecord } {
	const now = Number.isFinite(input.now) ? Math.floor(input.now as number) : Date.now();
	const id = input.id ?? randomUUID();
	const result = getStorageDb()
		.prepare(
			`INSERT OR IGNORE INTO retrospectives
			 (id, dedupe_key, trigger_kind, subject_type, subject_id, project_id, window_start, window_end, status, error_code, evidence_json, narrative_json, model, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'generating', NULL, ?, NULL, NULL, ?, ?)`,
		)
		.run(
			id,
			input.dedupeKey,
			input.triggerKind,
			input.subjectType,
			input.subjectId.trim(),
			input.projectId ?? null,
			input.windowStart ?? null,
			input.windowEnd ?? null,
			JSON.stringify(input.evidence ?? {}),
			now,
			now,
		);
	const created = Number(result.changes ?? 0) > 0;
	const row = created ? readRow(id) : readRowByDedupe(input.dedupeKey);
	if (!row) throw new Error("retrospective insert failed");
	return { created, record: rowToRecord(row) };
}

export function updateRetrospectiveEvidence(
	id: string,
	evidence: RetrospectiveEvidenceLike,
	now: number = Date.now(),
): boolean {
	const result = getStorageDb()
		.prepare(
			"UPDATE retrospectives SET evidence_json = ?, updated_at = ? WHERE id = ? AND status = 'generating'",
		)
		.run(JSON.stringify(evidence), now, id);
	return Number(result.changes ?? 0) > 0;
}

export function markRetrospectiveReady(
	id: string,
	input: {
		evidence: RetrospectiveEvidenceLike;
		narrative: RetrospectiveNarrative;
		model: string | null;
		suggestions: SuggestionDraft[];
		now?: number;
	},
): boolean {
	const now = Number.isFinite(input.now) ? Math.floor(input.now as number) : Date.now();
	const db = getStorageDb();
	db.exec("BEGIN IMMEDIATE");
	try {
		const updated = db
			.prepare(
				`UPDATE retrospectives
				 SET status = 'ready', error_code = NULL, evidence_json = ?, narrative_json = ?, model = ?, updated_at = ?
				 WHERE id = ? AND status = 'generating'`,
			)
			.run(
				JSON.stringify(input.evidence),
				JSON.stringify(input.narrative),
				input.model,
				now,
				id,
			);
		if (Number(updated.changes ?? 0) !== 1) {
			db.exec("ROLLBACK");
			return false;
		}
		db.prepare("DELETE FROM retrospective_suggestions WHERE retrospective_id = ?").run(id);
		const insert = db.prepare(
			`INSERT INTO retrospective_suggestions
			 (id, retrospective_id, ordinal, kind, status, payload_json, source_memory_id, result_json, created_at, decided_at)
			 VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL, ?, NULL)`,
		);
		input.suggestions.forEach((draft, index) => {
			insert.run(
				randomUUID(),
				id,
				index,
				draft.kind,
				JSON.stringify(draft.payload),
				draft.sourceMemoryId ?? null,
				now,
			);
		});
		db.exec("COMMIT");
		return true;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* ignore */
		}
		throw error;
	}
}

export function markRetrospectiveFailed(
	id: string,
	input: { errorCode: string; evidence?: RetrospectiveEvidenceLike; now?: number },
): boolean {
	const now = Number.isFinite(input.now) ? Math.floor(input.now as number) : Date.now();
	const evidence = input.evidence;
	const result = evidence
		? getStorageDb()
				.prepare(
					`UPDATE retrospectives
					 SET status = 'failed', error_code = ?, evidence_json = ?, narrative_json = NULL, updated_at = ?
					 WHERE id = ? AND status = 'generating'`,
				)
				.run(input.errorCode, JSON.stringify(evidence), now, id)
		: getStorageDb()
				.prepare(
					`UPDATE retrospectives
					 SET status = 'failed', error_code = ?, narrative_json = NULL, updated_at = ?
					 WHERE id = ? AND status = 'generating'`,
				)
				.run(input.errorCode, now, id);
	return Number(result.changes ?? 0) === 1;
}

export function markRetrospectiveRetrying(id: string, now: number = Date.now()): boolean {
	const result = getStorageDb()
		.prepare(
			`UPDATE retrospectives
			 SET status = 'generating', error_code = NULL, narrative_json = NULL, updated_at = ?
			 WHERE id = ? AND status = 'failed'`,
		)
		.run(now, id);
	return Number(result.changes ?? 0) === 1;
}

export type DismissResult = "won" | "already" | "not_found";

export function dismissRetrospective(id: string, now: number = Date.now()): DismissResult {
	const row = readRow(id);
	if (!row) return "not_found";
	if (row.status === "dismissed") return "already";
	getStorageDb()
		.prepare("UPDATE retrospectives SET status = 'dismissed', updated_at = ? WHERE id = ?")
		.run(now, id);
	return "won";
}

export function listRetrospectives(
	options: {
		projectId?: string | null;
		status?: RetrospectiveStatus | null;
		includeDismissed?: boolean;
		limit?: number;
	} = {},
): RetrospectiveRecord[] {
	const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
	const where: string[] = [];
	const params: unknown[] = [];
	const projectId = typeof options.projectId === "string" ? options.projectId.trim() : "";
	if (projectId) {
		where.push("project_id = ?");
		params.push(projectId);
	}
	if (options.status) {
		where.push("status = ?");
		params.push(options.status);
	} else if (!options.includeDismissed) {
		where.push("status <> 'dismissed'");
	}
	const sql = `SELECT ${RETRO_COLUMNS} FROM retrospectives ${
		where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""
	} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
	params.push(limit);
	const rows = getStorageDb()
		.prepare(sql)
		.all(...(params as never[])) as unknown as RetrospectiveRow[];
	return rows.map((row) => rowToRecord(row));
}

export function getRetrospectiveSuggestionById(id: string): StoredRetrospectiveSuggestion | null {
	const row = getStorageDb()
		.prepare(`SELECT ${SUG_COLUMNS} FROM retrospective_suggestions WHERE id = ?`)
		.get(id) as SuggestionRow | undefined;
	return row ? rowToSuggestion(row) : null;
}

export function getSuggestionForRetrospective(
	retrospectiveId: string,
	suggestionId: string,
): StoredRetrospectiveSuggestion | null {
	const row = getStorageDb()
		.prepare(
			`SELECT ${SUG_COLUMNS} FROM retrospective_suggestions WHERE id = ? AND retrospective_id = ?`,
		)
		.get(suggestionId, retrospectiveId) as SuggestionRow | undefined;
	return row ? rowToSuggestion(row) : null;
}

export type ConfirmClaimResult =
	| { kind: "won" }
	| { kind: "not_found" }
	| { kind: "already_confirmed"; suggestion: StoredRetrospectiveSuggestion }
	| { kind: "in_progress" }
	| { kind: "rejected"; suggestion: StoredRetrospectiveSuggestion }
	| { kind: "stale"; suggestion: StoredRetrospectiveSuggestion };

/** CAS pending → confirmed（先占位，成功后写 result_json）。 */
export function claimSuggestionConfirm(
	retrospectiveId: string,
	suggestionId: string,
	now: number = Date.now(),
): ConfirmClaimResult {
	const result = getStorageDb()
		.prepare(
			`UPDATE retrospective_suggestions
			 SET status = 'confirmed', decided_at = ?, result_json = NULL
			 WHERE id = ? AND retrospective_id = ? AND status = 'pending'`,
		)
		.run(now, suggestionId, retrospectiveId);
	if (Number(result.changes ?? 0) === 1) return { kind: "won" };
	const current = getSuggestionForRetrospective(retrospectiveId, suggestionId);
	if (!current) return { kind: "not_found" };
	if (current.status === "confirmed") {
		return current.result ? { kind: "already_confirmed", suggestion: current } : { kind: "in_progress" };
	}
	if (current.status === "rejected") return { kind: "rejected", suggestion: current };
	if (current.status === "stale") return { kind: "stale", suggestion: current };
	return { kind: "in_progress" };
}

/** 写入确认结果（仅占位赢家、result_json 为空时）。 */
export function finishSuggestionConfirm(
	retrospectiveId: string,
	suggestionId: string,
	result: RetrospectiveSuggestionResult,
	now: number = Date.now(),
): boolean {
	const updated = getStorageDb()
		.prepare(
			`UPDATE retrospective_suggestions
			 SET result_json = ?, decided_at = ?
			 WHERE id = ? AND retrospective_id = ? AND status = 'confirmed' AND result_json IS NULL`,
		)
		.run(JSON.stringify(result), now, suggestionId, retrospectiveId);
	return Number(updated.changes ?? 0) === 1;
}

/** 确认写目标失败时回滚占位：confirmed（无结果）→ pending。 */
export function revertSuggestionConfirm(
	retrospectiveId: string,
	suggestionId: string,
	now: number = Date.now(),
): boolean {
	const updated = getStorageDb()
		.prepare(
			`UPDATE retrospective_suggestions
			 SET status = 'pending', decided_at = NULL, result_json = NULL
			 WHERE id = ? AND retrospective_id = ? AND status = 'confirmed' AND result_json IS NULL`,
		)
		.run(suggestionId, retrospectiveId);
	return Number(updated.changes ?? 0) === 1;
}

export type RejectResult = "won" | "already_rejected" | "already_confirmed" | "stale" | "not_found";

export function rejectSuggestionCas(
	retrospectiveId: string,
	suggestionId: string,
	now: number = Date.now(),
): RejectResult {
	const result = getStorageDb()
		.prepare(
			`UPDATE retrospective_suggestions SET status = 'rejected', decided_at = ?
			 WHERE id = ? AND retrospective_id = ? AND status = 'pending'`,
		)
		.run(now, suggestionId, retrospectiveId);
	if (Number(result.changes ?? 0) === 1) return "won";
	const current = getSuggestionForRetrospective(retrospectiveId, suggestionId);
	if (!current) return "not_found";
	if (current.status === "rejected") return "already_rejected";
	if (current.status === "confirmed") return "already_confirmed";
	if (current.status === "stale") return "stale";
	return "stale";
}

/** pending → stale（契约源失效 / 证据不满足等）。 */
export function markSuggestionStale(
	retrospectiveId: string,
	suggestionId: string,
	now: number = Date.now(),
): boolean {
	const result = getStorageDb()
		.prepare(
			`UPDATE retrospective_suggestions SET status = 'stale', decided_at = ?
			 WHERE id = ? AND retrospective_id = ? AND status = 'pending'`,
		)
		.run(now, suggestionId, retrospectiveId);
	return Number(result.changes ?? 0) === 1;
}

/** 重启清扫：上一次进程遗留的 generating 标 failed(error_code=interrupted)，不自动重放。 */
export function recoverInterruptedRetrospectives(now: number = Date.now()): number {
	const result = getStorageDb()
		.prepare(
			`UPDATE retrospectives
			 SET status = 'failed', error_code = 'interrupted', narrative_json = NULL, updated_at = ?
			 WHERE status = 'generating'`,
		)
		.run(now);
	return Number(result.changes ?? 0);
}
