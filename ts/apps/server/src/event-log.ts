/**
 * 事件表 event_log 的统一写入与查询（2026-12-06 P3）。
 *
 * 方案：`docs/设计方案/2026-12-06-本地存储改造（schema版本与迁移）.md` §5.5。
 *
 * 为什么有：四张本地表只回答"现在是什么状态"，event_log 回答"它是怎么变成这个状态的"。
 * **统一写入点**：所有模块只许走 `emitEvent()`，不许自己 INSERT——消毒、截断、脱敏、
 * 开关、失败计数都只在这一层做一次，否则漏一处就是一次密钥/正文落盘事故。
 *
 * 硬约束：
 * - `data` 只允许对象；字符串值先过 `redactSecrets` 再序列化；
 * - 单条序列化后上限 2KB，超了只留 `{ truncated: true, bytes }`（不留正文）；
 * - 禁止正文：调用方只许传枚举 / 数字 / 路径 / 耗时 / 结果大小，接口不替调用方保证语义；
 * - 写失败只 warn，不拖垮主链路；失败次数记在进程内计数器，随 query 统计返回；
 * - `EVENT_LOG=off`（兼容 0 / false，大小写不敏感）→ emit 空操作、query 空列表。
 */

import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { redactSecrets } from "@lifediary/memory";
import { getStorageDb } from "./storage-tables.ts";

export type EventScope =
	| "ticket"
	| "turn"
	| "delegation"
	| "approval"
	| "memory"
	| "tool"
	| "autonomy";

export type EventKind =
	| "created"
	| "state"
	| "tool_call"
	| "approval"
	| "error"
	| "settled"
	| "memory_write";

export interface EmitEventInput {
	scope: EventScope;
	scopeId: string;
	kind: EventKind;
	/** user | agent:<partnerId> | worker:<executor> | system；缺省不写。 */
	actor?: string;
	/** 只装枚举/计数/路径/耗时；字符串值会被 redactSecrets 处理。 */
	data?: Record<string, unknown>;
	turnId?: string;
}

export interface QueryEventsInput {
	scope: EventScope;
	scopeId?: string;
	/** epoch ms，含边界。 */
	since?: number;
	/** 默认 200，上限 1000。 */
	limit?: number;
}

export interface EventRow {
	at: number;
	scope: EventScope;
	scopeId: string;
	kind: EventKind;
	actor: string | null;
	data: Record<string, unknown> | null;
	turnId: string | null;
}

export interface EventLogStats {
	/** 进程内累计写入失败条数（只增不减，测试可 reset）。 */
	writeFailures: number;
}

export interface QueryEventsResult {
	events: EventRow[];
	stats: EventLogStats;
}

/** 单条 data 序列化后的字节上限（方案 §5.5）。 */
export const EVENT_DATA_MAX_BYTES = 2 * 1024;
export const EVENT_QUERY_DEFAULT_LIMIT = 200;
export const EVENT_QUERY_MAX_LIMIT = 1_000;

const MAX_SCOPE_ID = 200;
const MAX_ACTOR = 120;
const MAX_TURN_ID = 200;
const MAX_DEPTH = 4;
const MAX_ARRAY = 64;

const stats: EventLogStats = { writeFailures: 0 };

function errorLine(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);
}

/** `EVENT_LOG`：默认开；`0` / `false` / `off`（大小写不敏感）才关。 */
export function eventLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.EVENT_LOG ?? "").trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off";
}

/** 只读统计快照（query 返回值里也带一份）。 */
export function eventLogStats(): EventLogStats {
	return { ...stats };
}

/** 测试用：清零失败计数（生产不调用）。 */
export function resetEventLogStatsForTest(): void {
	stats.writeFailures = 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 递归消毒：字符串过 redactSecrets；只保留 JSON 安全值；限制深度 / 数组长度；
 * 循环引用与超深值换成固定占位符（不是正文）。
 */
function sanitizeValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
	if (typeof value === "string") return redactSecrets(value);
	if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
	if (typeof value !== "object") return undefined; // undefined / bigint / function / symbol 丢弃
	if (seen.has(value)) return "[circular]";
	if (depth >= MAX_DEPTH) return "[depth]";
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			return value
				.slice(0, MAX_ARRAY)
				.map((item) => sanitizeValue(item, seen, depth + 1))
				.filter((item) => item !== undefined);
		}
		const output: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			const clean = sanitizeValue(item, seen, depth + 1);
			if (clean !== undefined) output[key.slice(0, 100)] = clean;
		}
		return output;
	} finally {
		seen.delete(value);
	}
}

/**
 * data → JSON 字符串。非对象丢弃（warn，不写原文）；超 2KB 只留截断标记，
 * 保证落库的永远是合法、脱敏、有界的一行。
 */
function serializeData(data: unknown): string | null {
	if (data === undefined || data === null) return null;
	if (!isPlainObject(data)) {
		console.warn("[event-log] data 必须是对象，已丢弃");
		return null;
	}
	let json: string;
	try {
		json = JSON.stringify(sanitizeValue(data, new WeakSet(), 0));
	} catch (error) {
		console.warn(`[event-log] data 序列化失败，已丢弃: ${errorLine(error)}`);
		return null;
	}
	const bytes = Buffer.byteLength(json, "utf8");
	if (bytes > EVENT_DATA_MAX_BYTES) {
		return JSON.stringify({ truncated: true, bytes });
	}
	return json;
}

function clip(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	return text ? text.slice(0, max) : null;
}

/**
 * 统一写入点。失败只 warn + 计数；调用方不得依赖它抛错。
 */
export function emitEvent(input: EmitEventInput): void {
	if (!eventLogEnabled()) return;
	const scopeId = clip(input.scopeId, MAX_SCOPE_ID);
	if (!scopeId) {
		console.warn("[event-log] scopeId 为空，事件丢弃");
		return;
	}
	const actor = clip(input.actor, MAX_ACTOR);
	const turnId = clip(input.turnId, MAX_TURN_ID);
	const data = serializeData(input.data);
	try {
		getStorageDb()
			.prepare(
				"INSERT INTO event_log (at, scope, scope_id, kind, actor, data, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(Date.now(), input.scope, scopeId, input.kind, actor, data, turnId);
	} catch (error) {
		stats.writeFailures += 1;
		console.warn(`[event-log] 写入失败（不影响主链路）: ${errorLine(error)}`);
	}
}

function parseData(raw: string | null): Record<string, unknown> | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		return isPlainObject(parsed) ? parsed : null;
	} catch {
		// 坏行不把原文带出去：给一个可辨认的标记即可。
		return { malformed: true };
	}
}

/**
 * 按 scope（可选 scopeId / since）查，时间升序；默认 200 条、上限 1000。
 * 查询失败（库坏了 / 表没建）返回空列表 + 统计，不抛给回放接口。
 */
export function queryEvents(input: QueryEventsInput): QueryEventsResult {
	const snapshot = eventLogStats();
	if (!eventLogEnabled()) return { events: [], stats: snapshot };

	const rawLimit = Number(input.limit);
	const limit = Number.isFinite(rawLimit) && rawLimit > 0
		? Math.min(Math.floor(rawLimit), EVENT_QUERY_MAX_LIMIT)
		: EVENT_QUERY_DEFAULT_LIMIT;
	const where: string[] = ["scope = ?"];
	const params: Array<string | number> = [input.scope];
	const scopeId = clip(input.scopeId, MAX_SCOPE_ID);
	if (scopeId) {
		where.push("scope_id = ?");
		params.push(scopeId);
	}
	if (typeof input.since === "number" && Number.isFinite(input.since)) {
		where.push("at >= ?");
		params.push(Math.floor(input.since));
	}
	try {
		const rows = getStorageDb()
			.prepare(
				`SELECT at, scope, scope_id, kind, actor, data, turn_id
				 FROM event_log
				 WHERE ${where.join(" AND ")}
				 ORDER BY at ASC, id ASC
				 LIMIT ?`,
			)
			.all(...params, limit) as Array<{
			at: number;
			scope: string;
			scope_id: string;
			kind: string;
			actor: string | null;
			data: string | null;
			turn_id: string | null;
		}>;
		return {
			events: rows.map((row) => ({
				at: Number(row.at),
				scope: row.scope as EventScope,
				scopeId: row.scope_id,
				kind: row.kind as EventKind,
				actor: row.actor,
				data: parseData(row.data),
				turnId: row.turn_id,
			})),
			stats: snapshot,
		};
	} catch (error) {
		console.warn(`[event-log] 查询失败（回空）: ${errorLine(error)}`);
		return { events: [], stats: snapshot };
	}
}

/** 审计时间线 / 导出的对外投影：不带内部自增 id 与 scope_id。 */
export interface AuditLine {
	at: string;
	scope: EventScope;
	kind: EventKind;
	actor: string | null;
	data: Record<string, unknown> | null;
	turnId?: string;
}

/** EventRow → 审计投影（ISO 时间；不暴露 scopeId；turnId 仅有时带）。 */
export function projectAuditEvent(row: EventRow): AuditLine {
	return {
		at: new Date(row.at).toISOString(),
		scope: row.scope,
		kind: row.kind,
		actor: row.actor,
		data: row.data,
		...(row.turnId ? { turnId: row.turnId } : {}),
	};
}

export interface AuditRangeInput {
	from: number;
	to: number;
	scope?: EventScope;
	limit?: number;
}

export interface AuditRangeResult {
	events: EventRow[];
	truncated: boolean;
	stats: EventLogStats;
}

/**
 * 跨 scope 的时间范围查询（内部，失败抛错）：`[from, to]` 含边界，按 at 升序（同毫秒按 id）。
 * `limit` 不在这里夹紧；调用方负责给上限（导出用它判超限，失败不能静默缺行）。
 */
export function queryAuditRows(input: {
	from: number;
	to: number;
	scope?: EventScope;
	limit: number;
}): EventRow[] {
	const where: string[] = ["at >= ?", "at <= ?"];
	const params: Array<string | number> = [Math.floor(input.from), Math.floor(input.to)];
	if (input.scope) {
		where.push("scope = ?");
		params.push(input.scope);
	}
	const rows = getStorageDb()
		.prepare(
			`SELECT at, scope, scope_id, kind, actor, data, turn_id
			 FROM event_log
			 WHERE ${where.join(" AND ")}
			 ORDER BY at ASC, id ASC
			 LIMIT ?`,
		)
		.all(...params, Math.max(1, Math.floor(input.limit))) as Array<{
		at: number;
		scope: string;
		scope_id: string;
		kind: string;
		actor: string | null;
		data: string | null;
		turn_id: string | null;
	}>;
	return rows.map((row) => ({
		at: Number(row.at),
		scope: row.scope as EventScope,
		scopeId: row.scope_id,
		kind: row.kind as EventKind,
		actor: row.actor,
		data: parseData(row.data),
		turnId: row.turn_id,
	}));
}

/**
 * 审计时间线查询（安全口径：`EVENT_LOG=off` 或库读失败返回空列表 + 统计，不抛）。
 * 默认 200 条、上限 1000，与 `/agent/events` 同口径；多取一条判 `truncated`。
 */
export function queryAuditRange(input: AuditRangeInput): AuditRangeResult {
	const snapshot = eventLogStats();
	if (!eventLogEnabled()) return { events: [], truncated: false, stats: snapshot };
	const rawLimit = Number(input.limit);
	const limit =
		Number.isFinite(rawLimit) && rawLimit > 0
			? Math.min(Math.floor(rawLimit), EVENT_QUERY_MAX_LIMIT)
			: EVENT_QUERY_DEFAULT_LIMIT;
	try {
		const rows = queryAuditRows({
			from: input.from,
			to: input.to,
			...(input.scope ? { scope: input.scope } : {}),
			limit: limit + 1,
		});
		return {
			events: rows.slice(0, limit),
			truncated: rows.length > limit,
			stats: snapshot,
		};
	} catch (error) {
		console.warn(`[event-log] 审计范围查询失败（回空）: ${errorLine(error)}`);
		return { events: [], truncated: false, stats: snapshot };
	}
}

/** 回填失败：旧文件保持原名，调用方据此不删不改名。 */
export class EventBackfillError extends Error {
	readonly file: string;

	constructor(message: string, file: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "EventBackfillError";
		this.file = file;
	}
}

interface GateBlockLine {
	at: number;
	tool: string;
	reason: string;
	source: string;
}

function parseGateBlockLine(raw: string, file: string, lineNo: number): GateBlockLine {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (cause) {
		throw new EventBackfillError(`gate-blocks 第 ${lineNo} 行不是合法 JSON：${file}`, file, cause);
	}
	if (!isPlainObject(value)) {
		throw new EventBackfillError(`gate-blocks 第 ${lineNo} 行不是对象：${file}`, file);
	}
	const tool = typeof value.tool === "string" ? value.tool : "";
	const reason = typeof value.reason === "string" ? value.reason : "";
	if (!tool || !reason) {
		throw new EventBackfillError(`gate-blocks 第 ${lineNo} 行缺 tool/reason：${file}`, file);
	}
	const parsedAt = typeof value.at === "string" ? Date.parse(value.at) : Number.NaN;
	return {
		at: Number.isFinite(parsedAt) ? parsedAt : Date.now(),
		tool,
		reason,
		source: typeof value.source === "string" ? value.source : "",
	};
}

function backupLegacyFile(file: string): void {
	const backup = `${file}.migrated.bak`;
	try {
		if (existsSync(backup)) rmSync(backup, { force: true });
		renameSync(file, backup);
	} catch (error) {
		console.warn(`[event-log] 旧文件改名失败（数据已导入）: ${file}: ${errorLine(error)}`);
	}
}

/**
 * 把旧 `gate-blocks.jsonl` 逐行导入 event_log（scope=tool）：
 * `reason=approval` → kind=approval，其余 → kind=error；`tool` 作 scopeId，
 * data 只留 `{ reason, source }`（旧审计里的内部会话 id 不落新表、不对外）。
 *
 * 条数核对：任一行解析失败或插入条数对不上 → 回滚、抛 `EventBackfillError`，
 * 旧文件保持原名（不删不改名）。全部成功后才改名 `.migrated.bak`。
 * 文件不存在返回 0；`EVENT_LOG=off` 时不动任何东西。
 */
export function backfillGateBlocks(file: string): number {
	if (!eventLogEnabled()) return 0;
	if (!existsSync(file)) return 0;
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (cause) {
		throw new EventBackfillError(`读取旧 gate-blocks 失败：${file}`, file, cause);
	}
	const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
	if (lines.length === 0) return 0;

	const parsed = lines.map((line, index) => parseGateBlockLine(line, file, index + 1));
	const db = getStorageDb();
	const insert = db.prepare(
		"INSERT INTO event_log (at, scope, scope_id, kind, actor, data, turn_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
	);
	let imported = 0;
	db.exec("BEGIN");
	try {
		for (const entry of parsed) {
			const kind = entry.reason === "approval" ? "approval" : "error";
			const data = serializeData({ reason: entry.reason, source: entry.source });
			const result = insert.run(
				entry.at,
				"tool",
				entry.tool.slice(0, MAX_SCOPE_ID),
				kind,
				"system",
				data,
				null,
			);
			if (Number(result.changes ?? 0) !== 1) {
				throw new EventBackfillError(
					`gate-blocks 插入条数不符（已导入 ${imported} / 共 ${parsed.length}）：${file}`,
					file,
				);
			}
			imported += 1;
		}
		if (imported !== parsed.length) {
			throw new EventBackfillError(
				`gate-blocks 回填条数不一致（期望 ${parsed.length}，实际 ${imported}）：${file}`,
				file,
			);
		}
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* 事务可能没开起来 */
		}
		if (error instanceof EventBackfillError) throw error;
		throw new EventBackfillError(`gate-blocks 回填失败：${file}`, file, error);
	}

	backupLegacyFile(file);
	return imported;
}
