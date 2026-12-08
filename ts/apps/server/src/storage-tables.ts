/**
 * 本地 SQLite 业务表访问层（2026-12-06 P1）。
 *
 * 只服务 `.data/lifediary.sqlite` 的四张表：
 *   wake_pending / tool_usage / reminder_runs / turn_timeline
 *
 * 设计口径见 `docs/设计方案/2026-12-06-本地存储改造（schema版本与迁移）.md` §4：
 * - 手写 SQL，不引 ORM；
 * - 库由 `openLifediaryDb()` 打开、`migrateLifediaryDb()` 迁移（P0 的 WeakMap 防重）；
 * - 回填只在该表为空且旧文件存在时执行，导入后旧文件改名 `.migrated.bak`；
 * - 条数不一致：事务回滚、抛 `StorageBackfillError`，旧文件不删不改名；
 * - 开关 `STORAGE_SQLITE_TABLES=off|0|false`（大小写不敏感）由各模块读取后完全走旧路径。
 *
 * 消毒口径与旧 JSON 写入侧一致：只保留各形状认识的字段、字符串截断、数值取整；
 * 未知字段丢弃。日志纪律：这里只 warn 文件路径与条数，不落正文。
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { migrateLifediaryDb, openLifediaryDb } from "./db-migrate.ts";

// ── 开关与库单例 ────────────────────────────────────────────────

/** `STORAGE_SQLITE_TABLES`：默认开；`0` / `false` / `off`（大小写不敏感）才关。 */
export function storageTablesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.STORAGE_SQLITE_TABLES ?? "").trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off";
}

let storageDb: DatabaseSync | null = null;

/**
 * 懒加载单例：第一次访问时打开并迁移。P0 的 `migrateLifediaryDb` 对同一个
 * `DatabaseSync` 有 WeakMap 防重，这里只保证进程内不重复开库。
 */
export function getStorageDb(): DatabaseSync {
	if (storageDb) return storageDb;
	const db = openLifediaryDb();
	migrateLifediaryDb(db);
	storageDb = db;
	return db;
}

/** 测试用：关掉并丢弃单例（生产不调用；换临时库时用）。 */
export function resetStorageDbForTest(): void {
	if (!storageDb) return;
	try {
		storageDb.close();
	} catch {
		/* 已关或坏句柄都不该挡住测试清理 */
	}
	storageDb = null;
}

/** 回填失败：旧文件保持原名，调用方按"读失败当空"处理并 warn。 */
export class StorageBackfillError extends Error {
	readonly file: string;

	constructor(message: string, file: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "StorageBackfillError";
		this.file = file;
	}
}

function errorLine(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);
}

/** 表名是内部常量，不拼用户输入。 */
function tableCount(db: DatabaseSync, table: string): number {
	const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number } | undefined;
	return Number(row?.n ?? 0);
}

function rollbackQuietly(db: DatabaseSync): void {
	try {
		db.exec("ROLLBACK");
	} catch {
		/* 事务可能没开起来 */
	}
}

/**
 * 导入成功后改名。先删同名旧 `.bak` 再 rename：Windows 上目标存在时 rename 可能报错，
 * 而旧 `.bak` 只是上一次导入的证据，不影响本次数据。
 */
function backupLegacyFile(file: string): void {
	const backup = `${file}.migrated.bak`;
	try {
		if (existsSync(backup)) rmSync(backup, { force: true });
		renameSync(file, backup);
	} catch (error) {
		console.warn(`[storage] 旧文件改名失败（数据已导入）: ${file}: ${errorLine(error)}`);
	}
}

/** 读旧文件；不存在返回 null。解析失败抛 StorageBackfillError（不吞，旧文件保持原样）。 */
function readLegacyFile(file: string): string | null {
	if (!existsSync(file)) return null;
	try {
		return readFileSync(file, "utf8");
	} catch (cause) {
		throw new StorageBackfillError(`读取旧存储文件失败：${file}`, file, cause);
	}
}

// ── 消毒工具 ──────────────────────────────────────────────────

const MAX_TOOL_NAME = 120;
const MAX_TURN_ID = 200;
const MAX_TIMELINE_NAME = 80;
const MAX_SUMMARY = 200;
const MAX_REMINDER_ID = 200;
const MAX_PARTNER_ID = 200;
/** 对外会话 id（如 partner-chief），不是 durable 内部自增 id。 */
const MAX_CONVERSATION_ID = 200;
const MAX_WAKE_TEXT = 4_000;
const MAX_WAKE_TAIL = 400;
const MAX_COMMAND_SUMMARY = 500;
const MAX_PRODUCT_DIR = 500;
const MAX_OPTION = 500;
const MAX_OPTIONS = 8;

function text(value: unknown, limit: number): string | undefined {
	return typeof value === "string" ? value.slice(0, limit) : undefined;
}

function requiredText(value: unknown, limit: number): string | null {
	if (typeof value !== "string") return null;
	return value.slice(0, limit);
}

function finiteInt(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.floor(value);
}

function nonNegativeInt(value: unknown): number | undefined {
	const out = finiteInt(value);
	return out === undefined ? undefined : Math.max(0, out);
}

function positiveInt(value: unknown): number | undefined {
	const out = finiteInt(value);
	return out === undefined || out <= 0 ? undefined : out;
}

function isoNow(now: Date): string {
	return now.toISOString();
}

function normalizeIso(value: unknown, fallback: string): string {
	if (typeof value === "string") {
		const ms = Date.parse(value);
		if (Number.isFinite(ms)) return new Date(ms).toISOString();
	}
	return fallback;
}

function clampSummary(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const flat = value.replace(/\s+/g, " ").trim();
	if (!flat) return undefined;
	return flat.slice(0, MAX_SUMMARY);
}

// ── wake_pending ──────────────────────────────────────────────

const WAKE_SOURCES = new Set(["delegation", "bgjob", "agent-message"]);

export interface StoredWakeEntry {
	conversationId: number;
	/** 形状与各 source 的信封一致；由调用方按 `isEnvelopeLike` 再校验。 */
	envelopes: unknown[];
}

interface SanitizedWakeEnvelope {
	source: "delegation" | "bgjob" | "agent-message";
	targetPartnerId: string;
	targetConversationId?: number;
	payload: Record<string, unknown>;
}

function sanitizeDelegationPayload(payload: Record<string, unknown>): Record<string, unknown> | null {
	const ticketId = text(payload.ticketId, MAX_REMINDER_ID);
	const body = text(payload.text, MAX_WAKE_TEXT);
	if (ticketId === undefined || body === undefined) return null;
	const out: Record<string, unknown> = {
		ticketId,
		domain: text(payload.domain, 100) ?? "",
		phase: text(payload.phase, 40) ?? "done",
		text: body,
	};
	if (Array.isArray(payload.productDirs)) {
		const dirs = payload.productDirs
			.filter((item): item is string => typeof item === "string")
			.slice(0, 3)
			.map((item) => item.slice(0, MAX_PRODUCT_DIR));
		if (dirs.length > 0) out.productDirs = dirs;
	}
	const resume = payload.resume;
	if (resume && typeof resume === "object" && !Array.isArray(resume)) {
		const value = resume as Record<string, unknown>;
		const id = text(value.id, MAX_REMINDER_ID);
		const conversationId = text(value.conversationId, MAX_REMINDER_ID);
		const partialReport = text(value.partialReport, MAX_WAKE_TEXT);
		if (id !== undefined && conversationId !== undefined && partialReport !== undefined) {
			out.resume = { id, conversationId, partialReport };
		}
	}
	const failure = payload.failure;
	if (failure && typeof failure === "object" && !Array.isArray(failure)) {
		const value = failure as Record<string, unknown>;
		const failureClass = text(value.class, 100);
		if (failureClass !== undefined && typeof value.retryable === "boolean") {
			out.failure = {
				class: failureClass,
				retryable: value.retryable,
				...(typeof value.canceled === "boolean" ? { canceled: value.canceled } : {}),
				...(typeof value.timedOut === "boolean" ? { timedOut: value.timedOut } : {}),
			};
		}
	}
	const deliveryMessageId = nonNegativeInt(payload.deliveryMessageId);
	if (deliveryMessageId !== undefined) out.deliveryMessageId = deliveryMessageId;
	return out;
}

function sanitizeBgJobPayload(payload: Record<string, unknown>): Record<string, unknown> | null {
	const jobId = text(payload.jobId, MAX_REMINDER_ID);
	const commandSummary = text(payload.commandSummary, MAX_COMMAND_SUMMARY);
	const tail = text(payload.tail, MAX_WAKE_TEXT);
	const status = payload.status;
	if (
		jobId === undefined ||
		commandSummary === undefined ||
		tail === undefined ||
		(status !== "done" && status !== "failed" && status !== "running")
	) {
		return null;
	}
	const exitCode = typeof payload.exitCode === "number" && Number.isFinite(payload.exitCode)
		? Math.floor(payload.exitCode)
		: null;
	return {
		jobId,
		commandSummary,
		status,
		exitCode,
		// 尾部保留末尾 400 字（与 tailForWake 同口径）。
		tail: tail.length > MAX_WAKE_TAIL ? tail.slice(-MAX_WAKE_TAIL) : tail,
	};
}

function sanitizeAgentMessagePayload(payload: Record<string, unknown>): Record<string, unknown> | null {
	const fromName = text(payload.fromName, 200);
	const body = text(payload.text, MAX_WAKE_TEXT);
	if (fromName === undefined || body === undefined) return null;
	const out: Record<string, unknown> = {
		fromPartnerId: text(payload.fromPartnerId, MAX_PARTNER_ID) ?? "",
		fromName,
		fromDomain: typeof payload.fromDomain === "string" ? payload.fromDomain.slice(0, 200) : null,
		text: body,
	};
	if (payload.kind === "escalation") out.kind = "escalation";
	const escalationId = text(payload.escalationId, MAX_REMINDER_ID);
	if (escalationId !== undefined) out.escalationId = escalationId;
	const ticketId = text(payload.ticketId, MAX_REMINDER_ID);
	if (ticketId !== undefined) out.ticketId = ticketId;
	const question = text(payload.question, MAX_WAKE_TEXT);
	if (question !== undefined) out.question = question;
	const context = text(payload.context, MAX_WAKE_TEXT);
	if (context !== undefined) out.context = context;
	if (Array.isArray(payload.options)) {
		const options = payload.options
			.filter((item): item is string => typeof item === "string")
			.slice(0, MAX_OPTIONS)
			.map((item) => item.slice(0, MAX_OPTION));
		if (options.length > 0) out.options = options;
	}
	if (payload.urgency === "low" || payload.urgency === "normal" || payload.urgency === "high") {
		out.urgency = payload.urgency;
	}
	return out;
}

function sanitizeWakeEnvelope(value: unknown): SanitizedWakeEnvelope | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const envelope = value as Record<string, unknown>;
	const source = envelope.source;
	if (typeof source !== "string" || !WAKE_SOURCES.has(source)) return null;
	const targetPartnerId = text(envelope.targetPartnerId, MAX_PARTNER_ID) ?? "";
	const targetConversationId = positiveInt(envelope.targetConversationId);
	if (envelope.targetConversationId !== undefined && targetConversationId === undefined) return null;
	// 空 targetPartnerId 且无会话目标只允许 delegation（批3 前的 reports 旧形状）；
	// 其它来源必须二选一，免得脏数据被当成合法信封。
	if (targetConversationId === undefined && targetPartnerId.length === 0 && source !== "delegation") {
		return null;
	}
	const payload = envelope.payload;
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
	const record = payload as Record<string, unknown>;
	const sanitized =
		source === "delegation"
			? sanitizeDelegationPayload(record)
			: source === "bgjob"
				? sanitizeBgJobPayload(record)
				: sanitizeAgentMessagePayload(record);
	if (!sanitized) return null;
	return {
		source: source as SanitizedWakeEnvelope["source"],
		targetPartnerId,
		...(targetConversationId !== undefined ? { targetConversationId } : {}),
		payload: sanitized,
	};
}

/**
 * 整表替换：先删全部再按传入顺序插入（保留旧 JSON"每次全量写"的语义）。
 * 一个事务内完成，同一 key 后到的覆盖（整表替换天然如此）。
 */
export function saveWakePending(list: Array<{ conversationId: number; envelopes: unknown[] }>): void {
	const db = getStorageDb();
	const rows: Array<{ queueKey: number; envelope: SanitizedWakeEnvelope }> = [];
	for (const entry of list) {
		if (!entry || typeof entry !== "object") continue;
		const queueKey = finiteInt(entry.conversationId);
		if (queueKey === undefined) continue;
		if (!Array.isArray(entry.envelopes)) continue;
		for (const raw of entry.envelopes) {
			const envelope = sanitizeWakeEnvelope(raw);
			if (envelope) rows.push({ queueKey, envelope });
		}
	}
	db.exec("BEGIN IMMEDIATE");
	try {
		db.exec("DELETE FROM wake_pending");
		const insert = db.prepare(
			"INSERT INTO wake_pending (id, source, target_partner_id, target_conversation_id, queue_key, payload, attempts, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		);
		const now = Date.now();
		for (const row of rows) {
			insert.run(
				randomUUID(),
				row.envelope.source,
				row.envelope.targetPartnerId,
				row.envelope.targetConversationId ?? null,
				row.queueKey,
				JSON.stringify(row.envelope.payload),
				0,
				now,
				now,
			);
		}
		db.exec("COMMIT");
	} catch (error) {
		rollbackQuietly(db);
		throw error;
	}
}

/**
 * 读回待唤醒队列：按 `queue_key`（旧 JSON 的会话桶键）分组，组内按插入顺序。
 * `target_conversation_id` 只表示信封自己的目标会话，canonical 信封读回仍是 NULL。
 */
export function listWakePending(): StoredWakeEntry[] {
	const db = getStorageDb();
	const rows = db
		.prepare(
			"SELECT queue_key, source, target_partner_id, target_conversation_id, payload FROM wake_pending ORDER BY rowid ASC",
		)
		.all() as Array<{
		queue_key: number;
		source: string;
		target_partner_id: string | null;
		target_conversation_id: number | null;
		payload: string;
	}>;
	const grouped = new Map<number, unknown[]>();
	for (const row of rows) {
		const queueKey = finiteInt(row.queue_key);
		if (queueKey === undefined) continue;
		const targetConversationId = row.target_conversation_id === null
			? undefined
			: finiteInt(row.target_conversation_id);
		let payload: unknown;
		try {
			payload = JSON.parse(row.payload);
		} catch {
			continue;
		}
		const envelope = sanitizeWakeEnvelope({
			source: row.source,
			targetPartnerId: row.target_partner_id ?? "",
			...(targetConversationId !== undefined ? { targetConversationId } : {}),
			payload,
		});
		if (!envelope) continue;
		const bucket = grouped.get(queueKey);
		if (bucket) bucket.push(envelope);
		else grouped.set(queueKey, [envelope]);
	}
	return [...grouped.entries()].map(([conversationId, envelopes]) => ({
		conversationId,
		envelopes,
	}));
}

/**
 * 删除待唤醒行。数字 = 队列桶键 `queue_key`（删该桶全部待唤醒）；字符串 = 表主键 id（删单行）。
 * 模块当前用整表替换，不需要这个函数；保留给运维与测试。
 */
export function deleteWakePending(id: string | number): void {
	const db = getStorageDb();
	if (typeof id === "number") {
		const queueKey = finiteInt(id);
		if (queueKey === undefined) return;
		db.prepare("DELETE FROM wake_pending WHERE queue_key = ?").run(queueKey);
		return;
	}
	if (typeof id === "string" && id.length > 0) {
		db.prepare("DELETE FROM wake_pending WHERE id = ?").run(id);
	}
}

/**
 * 旧 `wake-pending.json` 回填。表非空或文件不存在 → 0（幂等）。
 * 返回导入的信封条数；成功后旧文件改名 `.migrated.bak`，失败时事务回滚、文件原样。
 */
export function backfillWakePending(file: string): number {
	const db = getStorageDb();
	// 表已有数据：不再读旧文件（幂等，也避免旧文件坏掉时把已迁移的读路径带崩）。
	if (tableCount(db, "wake_pending") > 0) return 0;
	const content = readLegacyFile(file);
	if (content === null) return 0;
	let parsed: { entries?: unknown };
	try {
		parsed = JSON.parse(content) as { entries?: unknown };
	} catch (cause) {
		throw new StorageBackfillError(`旧唤醒队列不是合法 JSON：${file}`, file, cause);
	}
	if (!Array.isArray(parsed.entries)) {
		throw new StorageBackfillError(`旧唤醒队列缺少 entries 数组：${file}`, file);
	}

	// 先解析成待插入行；条数核对用"源文件里的条目数"（含被消毒丢弃的脏条目）。
	const rows: Array<{ queueKey: number; envelope: SanitizedWakeEnvelope }> = [];
	let expected = 0;
	for (const rawEntry of parsed.entries) {
		if (!rawEntry || typeof rawEntry !== "object") continue;
		const entry = rawEntry as { conversationId?: unknown; envelopes?: unknown; reports?: unknown };
		const queueKey = finiteInt(entry.conversationId);
		if (queueKey === undefined) continue;
		if (Array.isArray(entry.envelopes)) {
			expected += entry.envelopes.length;
			for (const raw of entry.envelopes) {
				const envelope = sanitizeWakeEnvelope(raw);
				if (envelope) rows.push({ queueKey, envelope });
			}
			continue;
		}
		if (Array.isArray(entry.reports)) {
			expected += entry.reports.length;
			for (const raw of entry.reports) {
				const envelope = sanitizeWakeEnvelope({
					source: "delegation",
					targetPartnerId: "",
					payload: raw,
				});
				// 旧 reports 形状没有 targetConversationId（该列存 NULL），
				// 保持批3 前"flush 时按 canonical 复查 / 回落会话"的语义。
				if (envelope) rows.push({ queueKey, envelope });
			}
		}
	}

	db.exec("BEGIN IMMEDIATE");
	try {
		if (tableCount(db, "wake_pending") > 0) {
			db.exec("COMMIT");
			return 0;
		}
		const insert = db.prepare(
			"INSERT INTO wake_pending (id, source, target_partner_id, target_conversation_id, queue_key, payload, attempts, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		);
		const now = Date.now();
		for (const row of rows) {
			insert.run(
				randomUUID(),
				row.envelope.source,
				row.envelope.targetPartnerId,
				row.envelope.targetConversationId ?? null,
				row.queueKey,
				JSON.stringify(row.envelope.payload),
				0,
				now,
				now,
			);
		}
		const total = tableCount(db, "wake_pending");
		if (total !== expected) {
			throw new StorageBackfillError(
				`回填条数不一致（源 ${expected}，库 ${total}）：${file}`,
				file,
			);
		}
		db.exec("COMMIT");
	} catch (error) {
		rollbackQuietly(db);
		throw error;
	}
	backupLegacyFile(file);
	return expected;
}

// ── tool_usage ───────────────────────────────────────────────

export interface StoredToolUsageEntry {
	count: number;
	err: number;
	loads: number;
	lastUsedAt: string | null;
}

function sanitizeToolName(tool: unknown): string | null {
	if (typeof tool !== "string") return null;
	const name = tool.slice(0, MAX_TOOL_NAME);
	return name.length > 0 ? name : null;
}

function sanitizeToolUsageEntry(value: unknown): StoredToolUsageEntry | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const entry = value as { count?: unknown; err?: unknown; loads?: unknown; lastUsedAt?: unknown };
	if (typeof entry.count !== "number" || !Number.isFinite(entry.count)) return null;
	return {
		count: Math.max(0, Math.floor(entry.count)),
		err: nonNegativeInt(entry.err) ?? 0,
		loads: nonNegativeInt(entry.loads) ?? 0,
		lastUsedAt: typeof entry.lastUsedAt === "string" ? entry.lastUsedAt.slice(0, 40) : null,
	};
}

/** 记一次真实执行：count +1，失败再 err +1，lastUsedAt 跟随。 */
export function bumpToolUsage(tool: string, opts: { ok: boolean }, now: Date = new Date()): void {
	const name = sanitizeToolName(tool);
	if (name === null) return;
	const db = getStorageDb();
	db.prepare(
		"INSERT INTO tool_usage (tool, count, err, loads, last_used_at) VALUES (?, 1, ?, 0, ?) " +
			"ON CONFLICT(tool) DO UPDATE SET count = count + 1, err = err + excluded.err, last_used_at = excluded.last_used_at",
	).run(name, opts.ok ? 0 : 1, isoNow(now));
}

/** 记一次 tool_search 按需加载：loads +1，不动 count / lastUsedAt。 */
export function noteToolLoad(tool: string): void {
	const name = sanitizeToolName(tool);
	if (name === null) return;
	const db = getStorageDb();
	db.prepare(
		"INSERT INTO tool_usage (tool, count, err, loads, last_used_at) VALUES (?, 0, 0, 1, NULL) " +
			"ON CONFLICT(tool) DO UPDATE SET loads = loads + 1",
	).run(name);
}

export function listToolUsage(): Record<string, StoredToolUsageEntry> {
	const db = getStorageDb();
	const rows = db
		.prepare("SELECT tool, count, err, loads, last_used_at FROM tool_usage ORDER BY rowid ASC")
		.all() as Array<{
		tool: string;
		count: number;
		err: number;
		loads: number;
		last_used_at: string | null;
	}>;
	const out: Record<string, StoredToolUsageEntry> = {};
	for (const row of rows) {
		const entry = sanitizeToolUsageEntry({
			count: row.count,
			err: row.err,
			loads: row.loads,
			lastUsedAt: row.last_used_at,
		});
		if (entry) out[row.tool] = entry;
	}
	return out;
}

/**
 * 旧 `tool-usage.json` 回填。表非空或文件不存在 → 0（幂等）。
 * 条数核对：源 `usage` 的键数必须等于插入行数；不一致回滚、不删不改名。
 */
export function backfillToolUsage(file: string): number {
	const db = getStorageDb();
	if (tableCount(db, "tool_usage") > 0) return 0;
	const content = readLegacyFile(file);
	if (content === null) return 0;
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch (cause) {
		throw new StorageBackfillError(`旧工具用量不是合法 JSON：${file}`, file, cause);
	}
	const usage = (parsed as { usage?: unknown } | null)?.usage;
	if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
		throw new StorageBackfillError(`旧工具用量缺少 usage 对象：${file}`, file);
	}
	const entries = Object.entries(usage as Record<string, unknown>);
	const rows: Array<{ tool: string; entry: StoredToolUsageEntry }> = [];
	for (const [name, value] of entries) {
		const tool = sanitizeToolName(name);
		const entry = sanitizeToolUsageEntry(value);
		if (tool !== null && entry) rows.push({ tool, entry });
	}

	db.exec("BEGIN IMMEDIATE");
	try {
		if (tableCount(db, "tool_usage") > 0) {
			db.exec("COMMIT");
			return 0;
		}
		const insert = db.prepare(
			"INSERT INTO tool_usage (tool, count, err, loads, last_used_at) VALUES (?, ?, ?, ?, ?)",
		);
		for (const row of rows) {
			insert.run(row.tool, row.entry.count, row.entry.err, row.entry.loads, row.entry.lastUsedAt);
		}
		const total = tableCount(db, "tool_usage");
		if (total !== entries.length) {
			throw new StorageBackfillError(
				`回填条数不一致（源 ${entries.length}，库 ${total}）：${file}`,
				file,
			);
		}
		db.exec("COMMIT");
	} catch (error) {
		rollbackQuietly(db);
		throw error;
	}
	backupLegacyFile(file);
	return entries.length;
}

// ── reminder_runs ────────────────────────────────────────────

export type StoredReminderTrigger = "scheduled" | "manual";
export type StoredReminderStatus = "success" | "failed";

export interface StoredReminderRun {
	id: string;
	reminderId: string;
	partnerId: string | null;
	/** 这一轮实际回复落在哪条会话（对外 id，如 partner-chief）；旧记录为 null。 */
	conversationId: string | null;
	trigger: StoredReminderTrigger;
	status: StoredReminderStatus;
	/** 计划触发时刻（epoch 毫秒） */
	at: number;
	/** 这一轮结束时间（ISO） */
	endedAt: string;
	/** ≤200 字摘要；失败时是一句人话，不含原始错误。 */
	summary?: string;
}

function sanitizeReminderRun(value: unknown): StoredReminderRun | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const reminderId = text(record.reminderId, MAX_REMINDER_ID);
	const at = finiteInt(record.at);
	if (reminderId === undefined || reminderId.length === 0 || at === undefined) return null;
	if (record.trigger !== "scheduled" && record.trigger !== "manual") return null;
	if (record.status !== "success" && record.status !== "failed") return null;
	const id = text(record.id, MAX_REMINDER_ID) ?? "";
	const partnerId = typeof record.partnerId === "string" ? record.partnerId.slice(0, MAX_PARTNER_ID) : null;
	const conversationId =
		typeof record.conversationId === "string" && record.conversationId.length > 0
			? record.conversationId.slice(0, MAX_CONVERSATION_ID)
			: null;
	const endedAt = normalizeIso(record.endedAt, new Date().toISOString());
	const summary = clampSummary(record.summary);
	return {
		id: id.length > 0 ? id : randomUUID(),
		reminderId,
		partnerId,
		conversationId,
		trigger: record.trigger,
		status: record.status,
		at,
		endedAt,
		...(summary ? { summary } : {}),
	};
}

/**
 * 追加一笔执行记录；全局最多 500 条，超出删最旧（按插入顺序，与旧 JSON 一致）。
 * 失败抛 SQLite 错误，由模块按"记账失败不挡执行"吞掉。
 */
export function appendReminderRun(record: StoredReminderRun): void {
	const sanitized = sanitizeReminderRun(record);
	if (!sanitized) return;
	const db = getStorageDb();
	const finishedAt = Date.parse(sanitized.endedAt);
	db.exec("BEGIN IMMEDIATE");
	try {
		db.prepare(
			"INSERT INTO reminder_runs (id, reminder_id, partner_id, conversation_id, trigger, status, at, finished_at, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			sanitized.id,
			sanitized.reminderId,
			sanitized.partnerId,
			sanitized.conversationId,
			sanitized.trigger,
			sanitized.status,
			sanitized.at,
			Number.isFinite(finishedAt) ? finishedAt : Date.now(),
			sanitized.summary ?? null,
		);
		db.prepare(
			"DELETE FROM reminder_runs WHERE rowid NOT IN (SELECT rowid FROM reminder_runs ORDER BY rowid DESC LIMIT 500)",
		).run();
		db.exec("COMMIT");
	} catch (error) {
		rollbackQuietly(db);
		throw error;
	}
}

/**
 * 执行历史：`reminderId` 省略 = 全局；新的在前，≤limit 条（模块口径 1..100）。
 */
export function listReminderRuns(reminderId?: string, limit = 20): StoredReminderRun[] {
	const db = getStorageDb();
	const rawLimit = finiteInt(limit);
	const safeLimit = Math.max(1, Math.min(rawLimit === undefined ? 20 : rawLimit, 100));
	const select =
		"SELECT id, reminder_id, partner_id, conversation_id, trigger, status, at, finished_at, summary FROM reminder_runs";
	const rows = (
		reminderId === undefined
			? db.prepare(`${select} ORDER BY rowid DESC LIMIT ?`).all(safeLimit)
			: db
					.prepare(`${select} WHERE reminder_id = ? ORDER BY rowid DESC LIMIT ?`)
					.all(reminderId.slice(0, MAX_REMINDER_ID), safeLimit)
	) as Array<{
		id: string;
		reminder_id: string;
		partner_id: string | null;
		conversation_id: string | null;
		trigger: string;
		status: string;
		at: number;
		finished_at: number | null;
		summary: string | null;
	}>;
	const out: StoredReminderRun[] = [];
	for (const row of rows) {
		const run = sanitizeReminderRun({
			id: row.id,
			reminderId: row.reminder_id,
			partnerId: row.partner_id,
			conversationId: row.conversation_id,
			trigger: row.trigger,
			status: row.status,
			at: row.at,
			endedAt: row.finished_at === null ? new Date(row.at).toISOString() : new Date(row.finished_at).toISOString(),
			summary: row.summary ?? undefined,
		});
		if (run) out.push(run);
	}
	return out;
}

/**
 * 旧 `reminder-runs.json` 回填。表非空或文件不存在 → 0（幂等）。
 * 条数核对在 prune 之前做；成功后旧文件改名 `.migrated.bak`。
 */
export function backfillReminderRuns(file: string): number {
	const db = getStorageDb();
	if (tableCount(db, "reminder_runs") > 0) return 0;
	const content = readLegacyFile(file);
	if (content === null) return 0;
	let parsed: { version?: unknown; runs?: unknown };
	try {
		parsed = JSON.parse(content) as { version?: unknown; runs?: unknown };
	} catch (cause) {
		throw new StorageBackfillError(`旧执行历史不是合法 JSON：${file}`, file, cause);
	}
	if (parsed.version !== 1 || !Array.isArray(parsed.runs)) {
		throw new StorageBackfillError(`旧执行历史形状不对（需要 version=1 + runs 数组）：${file}`, file);
	}
	const rows: StoredReminderRun[] = [];
	for (const raw of parsed.runs) {
		const run = sanitizeReminderRun(raw);
		if (run) rows.push(run);
	}

	db.exec("BEGIN IMMEDIATE");
	try {
		if (tableCount(db, "reminder_runs") > 0) {
			db.exec("COMMIT");
			return 0;
		}
		const insert = db.prepare(
			"INSERT INTO reminder_runs (id, reminder_id, partner_id, conversation_id, trigger, status, at, finished_at, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		);
		for (const run of rows) {
			const finishedAt = Date.parse(run.endedAt);
			insert.run(
				run.id,
				run.reminderId,
				run.partnerId,
				run.conversationId,
				run.trigger,
				run.status,
				run.at,
				Number.isFinite(finishedAt) ? finishedAt : Date.now(),
				run.summary ?? null,
			);
		}
		const total = tableCount(db, "reminder_runs");
		if (total !== parsed.runs.length) {
			throw new StorageBackfillError(
				`回填条数不一致（源 ${parsed.runs.length}，库 ${total}）：${file}`,
				file,
			);
		}
		db.prepare(
			"DELETE FROM reminder_runs WHERE rowid NOT IN (SELECT rowid FROM reminder_runs ORDER BY rowid DESC LIMIT 500)",
		).run();
		db.exec("COMMIT");
	} catch (error) {
		rollbackQuietly(db);
		throw error;
	}
	backupLegacyFile(file);
	return parsed.runs.length;
}

// ── turn_timeline ────────────────────────────────────────────

const TIMELINE_KINDS = new Set(["start", "round", "tool", "gate", "usage", "done", "error"]);

export interface StoredTimelineRow {
	/** 读出时用自增 id 填，保证同一轮内稳定排序。 */
	n?: number;
	at: string;
	turnId: string;
	/** 内部自增会话 id，仅排障用；不对外投影。 */
	conversationId?: number;
	kind: string;
	name?: string;
	ok?: boolean;
	count?: number;
	ms?: number;
	chars?: number;
}

function sanitizeTimelineRow(value: unknown): StoredTimelineRow | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const row = value as Record<string, unknown>;
	const turnId = text(row.turnId, MAX_TURN_ID);
	if (turnId === undefined || turnId.length === 0) return null;
	if (typeof row.kind !== "string" || !TIMELINE_KINDS.has(row.kind)) return null;
	const at = normalizeIso(row.at, new Date().toISOString());
	const out: StoredTimelineRow = { at, turnId, kind: row.kind };
	const conversationId = finiteInt(row.conversationId);
	if (conversationId !== undefined) out.conversationId = conversationId;
	const name = text(row.name, MAX_TIMELINE_NAME);
	if (name !== undefined) out.name = name;
	if (typeof row.ok === "boolean") out.ok = row.ok;
	const count = finiteInt(row.count);
	if (count !== undefined) out.count = count;
	const ms = finiteInt(row.ms);
	if (ms !== undefined) out.ms = ms;
	const chars = finiteInt(row.chars);
	if (chars !== undefined) out.chars = chars;
	return out;
}

function timelineData(row: StoredTimelineRow): string | null {
	const data: Record<string, unknown> = {};
	if (row.conversationId !== undefined) data.conversationId = row.conversationId;
	if (row.name !== undefined) data.name = row.name;
	if (row.ok !== undefined) data.ok = row.ok;
	if (row.count !== undefined) data.count = row.count;
	if (row.ms !== undefined) data.ms = row.ms;
	if (row.chars !== undefined) data.chars = row.chars;
	return Object.keys(data).length > 0 ? JSON.stringify(data) : null;
}

/** 追加一行时间线；未知字段丢弃，字符串截断，数值取整。 */
export function appendTimelineRow(row: StoredTimelineRow): void {
	const sanitized = sanitizeTimelineRow(row);
	if (!sanitized) return;
	const at = Date.parse(sanitized.at);
	const db = getStorageDb();
	db.prepare("INSERT INTO turn_timeline (turn_id, kind, at, data) VALUES (?, ?, ?, ?)").run(
		sanitized.turnId,
		sanitized.kind,
		Number.isFinite(at) ? at : Date.now(),
		timelineData(sanitized),
	);
}

/** 按单号读时间线，按自增 id 升序（等价旧 JSONL 的 n 序号顺序）。 */
export function listTimelineByTurn(turnId: string): StoredTimelineRow[] {
	if (typeof turnId !== "string" || turnId.length === 0) return [];
	const db = getStorageDb();
	const rows = db
		.prepare("SELECT id, turn_id, kind, at, data FROM turn_timeline WHERE turn_id = ? ORDER BY id ASC")
		.all(turnId.slice(0, MAX_TURN_ID)) as Array<{
		id: number;
		turn_id: string;
		kind: string;
		at: number;
		data: string | null;
	}>;
	const out: StoredTimelineRow[] = [];
	for (const row of rows) {
		let data: Record<string, unknown> = {};
		if (row.data) {
			try {
				const parsed = JSON.parse(row.data) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					data = parsed as Record<string, unknown>;
				}
			} catch {
				// 坏 data 当空对象，行本身照读（旁路账，坏了不挡查询）
			}
		}
		const sanitized = sanitizeTimelineRow({
			...data,
			turnId: row.turn_id,
			kind: row.kind,
			at: new Date(row.at).toISOString(),
		});
		if (!sanitized) continue;
		out.push({ ...sanitized, n: row.id });
	}
	return out;
}

/**
 * 旧 `turn-timeline.jsonl` 回填。表非空或文件不存在 → 0（幂等）。
 * 坏 JSON 行按旧读路径跳过；能解析但消毒不过的行计入源条数 → 条数不一致回滚。
 * 成功后旧文件改名 `.migrated.bak`。
 */
export function backfillTimeline(file: string): number {
	const db = getStorageDb();
	if (tableCount(db, "turn_timeline") > 0) return 0;
	const content = readLegacyFile(file);
	if (content === null) return 0;
	const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
	const parsedRows: unknown[] = [];
	for (const line of lines) {
		try {
			parsedRows.push(JSON.parse(line));
		} catch {
			// 半行 / 坏 JSON：旧读路径也跳过，不挡回填
		}
	}
	if (lines.length > 0 && parsedRows.length === 0) {
		throw new StorageBackfillError(`旧时间线没有可解析的行：${file}`, file);
	}
	const rows: StoredTimelineRow[] = [];
	for (const raw of parsedRows) {
		const row = sanitizeTimelineRow(raw);
		if (row) rows.push(row);
	}

	db.exec("BEGIN IMMEDIATE");
	try {
		if (tableCount(db, "turn_timeline") > 0) {
			db.exec("COMMIT");
			return 0;
		}
		const insert = db.prepare("INSERT INTO turn_timeline (turn_id, kind, at, data) VALUES (?, ?, ?, ?)");
		for (const row of rows) {
			const at = Date.parse(row.at);
			insert.run(row.turnId, row.kind, Number.isFinite(at) ? at : Date.now(), timelineData(row));
		}
		const total = tableCount(db, "turn_timeline");
		if (total !== parsedRows.length) {
			throw new StorageBackfillError(
				`回填条数不一致（源 ${parsedRows.length}，库 ${total}）：${file}`,
				file,
			);
		}
		db.exec("COMMIT");
	} catch (error) {
		rollbackQuietly(db);
		throw error;
	}
	backupLegacyFile(file);
	return parsedRows.length;
}
