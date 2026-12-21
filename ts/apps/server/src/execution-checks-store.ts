/**
 * 阶段 4.2 可执行验收：三张新表（execution_checks / execution_verifications /
 * execution_check_results，迁移 0009）的读写。
 *
 * 纪律：
 * - 只在 `EXECUTION_CHECKS` 开着时读写；关着时三个函数族直接返回空 / false，不碰库；
 * - 对外只写枚举 / 数字 / 固定模板摘要，不落 stdout/stderr / REPORT / 对话正文；
 * - 对外 id 一律 uuid v4；
 * - 写失败只 warn，不拖垮主链路；读失败按空处理。
 */

import { randomUUID } from "node:crypto";
import type { ExecutionCheck } from "@lifediary/shared";
import { executionChecksRawEnabled } from "@lifediary/core/flags";
import { getStorageDb } from "./storage-tables.ts";

export type ExecutionSubjectType = "ticket" | "goal" | "milestone";
export type VerificationStatus =
	| "running"
	| "passed"
	| "failed"
	| "timeout"
	| "error"
	| "skipped"
	| "abandoned";
export type VerificationTrigger = "settle" | "rework";
export type CheckResultStatus = "passed" | "failed" | "timeout" | "error" | "skipped";

export type StoredCheckSpec = ExecutionCheck & { projectRoot?: string };

export interface StoredExecutionCheck {
	id: string;
	subjectType: ExecutionSubjectType;
	subjectId: string;
	taskSeq: number | null;
	checkKey: string;
	kind: "cmd" | "assert";
	spec: StoredCheckSpec;
	createdAt: number;
	updatedAt: number;
}

export interface StoredVerification {
	id: string;
	subjectType: ExecutionSubjectType;
	subjectId: string;
	attempt: number;
	trigger: VerificationTrigger;
	status: VerificationStatus;
	reworkScheduled: boolean;
	stopReason: string | null;
	startedAt: number;
	finishedAt: number | null;
}

export interface StoredCheckResult {
	id: string;
	verificationId: string;
	checkKey: string;
	kind: "cmd" | "assert";
	command: string;
	status: CheckResultStatus;
	exitCode: number | null;
	timeoutMs: number;
	durationMs: number;
	stdoutBytes: number;
	stderrBytes: number;
	summary: string;
	at: number;
}

const MAX_COMMAND = 512;
const MAX_SUMMARY = 160;

function errorLine(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 200);
}

function enabled(): boolean {
	return executionChecksRawEnabled();
}

function clip(value: unknown, max: number): string {
	return String(value ?? "").slice(0, max);
}

function parseSpec(raw: unknown): StoredCheckSpec | null {
	if (typeof raw !== "string" || !raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const obj = parsed as Record<string, unknown>;
		if (obj.kind === "cmd") {
			if (typeof obj.key !== "string" || !Array.isArray(obj.argv)) return null;
			return {
				kind: "cmd",
				key: obj.key,
				argv: obj.argv.filter((item): item is string => typeof item === "string"),
				...(typeof obj.cwd === "string" ? { cwd: obj.cwd } : {}),
				...(typeof obj.timeoutMs === "number" ? { timeoutMs: obj.timeoutMs } : {}),
				...(typeof obj.projectRoot === "string" ? { projectRoot: obj.projectRoot } : {}),
			};
		}
		if (obj.kind === "assert") {
			if (typeof obj.key !== "string" || typeof obj.op !== "string") return null;
			if (
				obj.op !== "path_exists" &&
				obj.op !== "file_nonempty" &&
				obj.op !== "report_artifacts_exist"
			) {
				return null;
			}
			return {
				kind: "assert",
				key: obj.key,
				op: obj.op,
				...(typeof obj.path === "string" ? { path: obj.path } : {}),
				...(typeof obj.projectRoot === "string" ? { projectRoot: obj.projectRoot } : {}),
			};
		}
		return null;
	} catch {
		return null;
	}
}

function toCheckRow(row: Record<string, unknown>): StoredExecutionCheck | null {
	const spec = parseSpec(row.spec_json);
	if (!spec) return null;
	return {
		id: String(row.id),
		subjectType: String(row.subject_type) as ExecutionSubjectType,
		subjectId: String(row.subject_id),
		taskSeq:
			row.task_seq === null || row.task_seq === undefined ? null : Number(row.task_seq),
		checkKey: String(row.check_key),
		kind: spec.kind,
		spec,
		createdAt: Number(row.created_at) || 0,
		updatedAt: Number(row.updated_at) || 0,
	};
}

export interface SaveCheckInput {
	check: ExecutionCheck;
	taskSeq?: number | null;
}

/**
 * 保存一个主体的检查定义（按 subject_type+subject_id+check_key 幂等 upsert）。
 * 调用方负责先做 schema 校验；这里只持久化。
 */
export function saveSubjectChecks(
	subjectType: ExecutionSubjectType,
	subjectId: string,
	checks: readonly SaveCheckInput[],
	options: { projectRoot?: string; now?: number } = {},
): boolean {
	if (!enabled()) return false;
	const sid = clip(subjectId, 200);
	if (!sid || checks.length === 0) return false;
	const now = options.now ?? Date.now();
	try {
		const db = getStorageDb();
		const stmt = db.prepare(
			`INSERT INTO execution_checks
			 (id, subject_type, subject_id, task_seq, check_key, kind, spec_json, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(subject_type, subject_id, check_key) DO UPDATE SET
			   task_seq = excluded.task_seq,
			   kind = excluded.kind,
			   spec_json = excluded.spec_json,
			   updated_at = excluded.updated_at`,
		);
		for (const input of checks) {
			const check = input.check;
			const spec: StoredCheckSpec = {
				...check,
				...(options.projectRoot ? { projectRoot: options.projectRoot } : {}),
			};
			const taskSeq =
				typeof input.taskSeq === "number" && Number.isInteger(input.taskSeq)
					? input.taskSeq
					: null;
			stmt.run(
				randomUUID(),
				subjectType,
				sid,
				taskSeq,
				check.key,
				check.kind,
				JSON.stringify(spec),
				now,
				now,
			);
		}
		return true;
	} catch (error) {
		console.warn(`[exec-checks] 保存检查定义失败（不影响主链路）: ${errorLine(error)}`);
		return false;
	}
}

export function hasSubjectChecks(
	subjectType: ExecutionSubjectType,
	subjectId: string,
): boolean {
	if (!enabled()) return false;
	try {
		const row = getStorageDb()
			.prepare(
				"SELECT COUNT(*) AS n FROM execution_checks WHERE subject_type = ? AND subject_id = ?",
			)
			.get(subjectType, clip(subjectId, 200)) as { n?: number } | undefined;
		return Number(row?.n ?? 0) > 0;
	} catch {
		return false;
	}
}

export function listSubjectChecks(
	subjectType: ExecutionSubjectType,
	subjectId: string,
): StoredExecutionCheck[] {
	if (!enabled()) return [];
	try {
		const rows = getStorageDb()
			.prepare(
				"SELECT * FROM execution_checks WHERE subject_type = ? AND subject_id = ? ORDER BY created_at ASC, rowid ASC",
			)
			.all(subjectType, clip(subjectId, 200)) as Array<Record<string, unknown>>;
		return rows.map(toCheckRow).filter((row): row is StoredExecutionCheck => row !== null);
	} catch (error) {
		console.warn(`[exec-checks] 读取检查定义失败（按空处理）: ${errorLine(error)}`);
		return [];
	}
}

export function deleteSubjectChecks(
	subjectType: ExecutionSubjectType,
	subjectId: string,
): boolean {
	if (!enabled()) return false;
	const sid = clip(subjectId, 200);
	if (!sid) return false;
	try {
		const db = getStorageDb();
		const verificationIds = (
			db
				.prepare(
					"SELECT id FROM execution_verifications WHERE subject_type = ? AND subject_id = ?",
				)
				.all(subjectType, sid) as Array<{ id?: unknown }>
		).map((row) => String(row.id ?? ""));
		for (const vid of verificationIds) {
			if (vid) {
				db.prepare("DELETE FROM execution_check_results WHERE verification_id = ?").run(vid);
			}
		}
		db.prepare(
			"DELETE FROM execution_verifications WHERE subject_type = ? AND subject_id = ?",
		).run(subjectType, sid);
		db.prepare(
			"DELETE FROM execution_checks WHERE subject_type = ? AND subject_id = ?",
		).run(subjectType, sid);
		return true;
	} catch (error) {
		console.warn(`[exec-checks] 清理检查记录失败（不影响主链路）: ${errorLine(error)}`);
		return false;
	}
}

function toVerificationRow(row: Record<string, unknown>): StoredVerification {
	return {
		id: String(row.id),
		subjectType: String(row.subject_type) as ExecutionSubjectType,
		subjectId: String(row.subject_id),
		attempt: Number(row.attempt) || 0,
		trigger: (String(row.trigger) === "rework" ? "rework" : "settle") as VerificationTrigger,
		status: String(row.status) as VerificationStatus,
		reworkScheduled: Number(row.rework_scheduled ?? 0) !== 0,
		stopReason:
			row.stop_reason === null || row.stop_reason === undefined
				? null
				: String(row.stop_reason),
		startedAt: Number(row.started_at) || 0,
		finishedAt:
			row.finished_at === null || row.finished_at === undefined
				? null
				: Number(row.finished_at) || 0,
	};
}

function toResultRow(row: Record<string, unknown>): StoredCheckResult {
	return {
		id: String(row.id),
		verificationId: String(row.verification_id),
		checkKey: String(row.check_key),
		kind: String(row.kind) === "cmd" ? "cmd" : "assert",
		command: clip(row.command, MAX_COMMAND),
		status: String(row.status) as CheckResultStatus,
		exitCode:
			row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
		timeoutMs: Number(row.timeout_ms) || 0,
		durationMs: Number(row.duration_ms) || 0,
		stdoutBytes: Number(row.stdout_bytes) || 0,
		stderrBytes: Number(row.stderr_bytes) || 0,
		summary: clip(row.summary, MAX_SUMMARY),
		at: Number(row.at) || 0,
	};
}

export function nextAttempt(subjectType: ExecutionSubjectType, subjectId: string): number {
	if (!enabled()) return 1;
	try {
		const row = getStorageDb()
			.prepare(
				"SELECT MAX(attempt) AS m FROM execution_verifications WHERE subject_type = ? AND subject_id = ?",
			)
			.get(subjectType, clip(subjectId, 200)) as { m?: number | null } | undefined;
		const max = Number(row?.m ?? 0);
		return Number.isFinite(max) && max > 0 ? Math.floor(max) + 1 : 1;
	} catch {
		return 1;
	}
}

/** 已用返工次数 = 已经 `rework_scheduled=1` 的验证次数。 */
export function reworkUsedCount(subjectType: ExecutionSubjectType, subjectId: string): number {
	if (!enabled()) return 0;
	try {
		const row = getStorageDb()
			.prepare(
				"SELECT COUNT(*) AS n FROM execution_verifications WHERE subject_type = ? AND subject_id = ? AND rework_scheduled = 1",
			)
			.get(subjectType, clip(subjectId, 200)) as { n?: number } | undefined;
		return Number(row?.n ?? 0);
	} catch {
		return 0;
	}
}

export function startVerification(
	subjectType: ExecutionSubjectType,
	subjectId: string,
	attempt: number,
	trigger: VerificationTrigger,
	now: number = Date.now(),
): string | null {
	if (!enabled()) return null;
	const sid = clip(subjectId, 200);
	if (!sid) return null;
	try {
		const db = getStorageDb();
		const existing = db
			.prepare(
				"SELECT id FROM execution_verifications WHERE subject_type = ? AND subject_id = ? AND attempt = ?",
			)
			.get(subjectType, sid, attempt) as { id?: unknown } | undefined;
		if (existing?.id) return String(existing.id);
		const id = randomUUID();
		db.prepare(
			`INSERT OR IGNORE INTO execution_verifications
			 (id, subject_type, subject_id, attempt, trigger, status, rework_scheduled, stop_reason, started_at, finished_at)
			 VALUES (?, ?, ?, ?, ?, 'running', 0, NULL, ?, NULL)`,
		).run(id, subjectType, sid, attempt, trigger, now);
		return id;
	} catch (error) {
		console.warn(`[exec-checks] 创建验证失败（不影响主链路）: ${errorLine(error)}`);
		return null;
	}
}

export function updateVerification(
	verificationId: string,
	patch: {
		status?: VerificationStatus;
		reworkScheduled?: boolean;
		stopReason?: string | null;
		finishedAt?: number | null;
	},
): boolean {
	if (!enabled()) return false;
	if (!verificationId) return false;
	const sets: string[] = [];
	const args: Array<string | number | null> = [];
	if (patch.status !== undefined) {
		sets.push("status = ?");
		args.push(patch.status);
	}
	if (patch.reworkScheduled !== undefined) {
		sets.push("rework_scheduled = ?");
		args.push(patch.reworkScheduled ? 1 : 0);
	}
	if (patch.stopReason !== undefined) {
		sets.push("stop_reason = ?");
		args.push(patch.stopReason === null ? null : clip(patch.stopReason, 60));
	}
	if (patch.finishedAt !== undefined) {
		sets.push("finished_at = ?");
		args.push(patch.finishedAt === null ? null : Math.floor(patch.finishedAt));
	}
	if (sets.length === 0) return false;
	try {
		const result = getStorageDb()
			.prepare(`UPDATE execution_verifications SET ${sets.join(", ")} WHERE id = ?`)
			.run(...args, verificationId);
		return Number(result.changes ?? 0) > 0;
	} catch (error) {
		console.warn(`[exec-checks] 更新验证失败（不影响主链路）: ${errorLine(error)}`);
		return false;
	}
}

export function recordCheckResult(input: {
	verificationId: string;
	checkKey: string;
	kind: "cmd" | "assert";
	command: string;
	status: CheckResultStatus;
	exitCode: number | null;
	timeoutMs: number;
	durationMs: number;
	stdoutBytes: number;
	stderrBytes: number;
	summary: string;
	at?: number;
}): boolean {
	if (!enabled()) return false;
	if (!input.verificationId) return false;
	try {
		getStorageDb()
			.prepare(
				`INSERT INTO execution_check_results
				 (id, verification_id, check_key, kind, command, status, exit_code, timeout_ms, duration_ms, stdout_bytes, stderr_bytes, summary, at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				randomUUID(),
				input.verificationId,
				clip(input.checkKey, 80),
				input.kind,
				clip(input.command, MAX_COMMAND),
				input.status,
				input.exitCode === null ? null : Math.floor(input.exitCode),
				Math.max(0, Math.floor(input.timeoutMs)),
				Math.max(0, Math.floor(input.durationMs)),
				Math.max(0, Math.floor(input.stdoutBytes)),
				Math.max(0, Math.floor(input.stderrBytes)),
				clip(input.summary, MAX_SUMMARY),
				Math.floor(input.at ?? Date.now()),
			);
		return true;
	} catch (error) {
		console.warn(`[exec-checks] 写入检查结果失败（不影响主链路）: ${errorLine(error)}`);
		return false;
	}
}

export function listVerifications(
	subjectType: ExecutionSubjectType,
	subjectId: string,
	limit = 20,
): StoredVerification[] {
	if (!enabled()) return [];
	const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
	try {
		const rows = getStorageDb()
			.prepare(
				`SELECT * FROM execution_verifications WHERE subject_type = ? AND subject_id = ?
				 ORDER BY attempt DESC LIMIT ?`,
			)
			.all(subjectType, clip(subjectId, 200), safeLimit) as Array<Record<string, unknown>>;
		return rows.map(toVerificationRow).reverse();
	} catch (error) {
		console.warn(`[exec-checks] 读取验证失败（按空处理）: ${errorLine(error)}`);
		return [];
	}
}

export function latestVerification(
	subjectType: ExecutionSubjectType,
	subjectId: string,
): StoredVerification | null {
	if (!enabled()) return null;
	try {
		const row = getStorageDb()
			.prepare(
				`SELECT * FROM execution_verifications WHERE subject_type = ? AND subject_id = ?
				 ORDER BY attempt DESC LIMIT 1`,
			)
			.get(subjectType, clip(subjectId, 200)) as Record<string, unknown> | undefined;
		return row ? toVerificationRow(row) : null;
	} catch {
		return null;
	}
}

export function listVerificationResults(verificationId: string): StoredCheckResult[] {
	if (!enabled()) return [];
	try {
		const rows = getStorageDb()
			.prepare(
				"SELECT * FROM execution_check_results WHERE verification_id = ? ORDER BY rowid ASC",
			)
			.all(verificationId) as Array<Record<string, unknown>>;
		return rows.map(toResultRow);
	} catch {
		return [];
	}
}

/**
 * 启动清扫：把上一次进程留下的 `running` 验证标 `abandoned`（stop_reason=restart），
 * 不自动重放。返回受影响主体，供调用方复审父票汇总。
 */
export function sweepStaleVerifications(
	now: number = Date.now(),
): Array<{ subjectType: ExecutionSubjectType; subjectId: string }> {
	if (!enabled()) return [];
	try {
		const db = getStorageDb();
		const rows = db
			.prepare(
				"SELECT DISTINCT subject_type, subject_id FROM execution_verifications WHERE status = 'running'",
			)
			.all() as Array<{ subject_type?: unknown; subject_id?: unknown }>;
		const affected = rows.map((row) => ({
			subjectType: String(row.subject_type) as ExecutionSubjectType,
			subjectId: String(row.subject_id ?? ""),
		}));
		if (affected.length === 0) return [];
		db.prepare(
			"UPDATE execution_verifications SET status = 'abandoned', stop_reason = 'restart', finished_at = ? WHERE status = 'running'",
		).run(Math.floor(now));
		return affected;
	} catch (error) {
		console.warn(`[exec-checks] 启动清扫失败（不影响启动）: ${errorLine(error)}`);
		return [];
	}
}

/** 验证是否已收口（用于父票汇总 barrier）：没有验证 / running / 待返工都算未收口。 */
export function verificationClosed(
	subjectType: ExecutionSubjectType,
	subjectId: string,
): boolean {
	if (!enabled()) return true;
	if (!hasSubjectChecks(subjectType, subjectId)) return true;
	const latest = latestVerification(subjectType, subjectId);
	if (!latest) return false;
	if (latest.status === "running") return false;
	if (latest.status === "failed" && latest.reworkScheduled) return false;
	return true;
}
