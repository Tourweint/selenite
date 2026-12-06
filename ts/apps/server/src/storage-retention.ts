/**
 * 本地表保留策略与删前归档（2026-12-06 P2）。
 *
 * 设计口径见 `docs/设计方案/2026-12-06-本地存储改造（schema版本与迁移）.md` §5：
 * - `turn_timeline` 只留 30 天（`at < now - 30d`）；
 * - `event_log`（P3）同样只留 30 天，删前归档 `event_log-<yyyy-mm>.jsonl`；
 * - `reminder_runs` 保持"全局 500 条"上限（写入侧 prune），这里不再按提醒/天数清理；
 * - `wake_pending` 完成即删（调用方行为），`tool_usage` 很小，都不在这里清理；
 * - 删除前先把要删的行追加导出到 `.data/archive/<表>-<yyyy-mm>.jsonl`（一行一条 JSON），
 *   导出并核对字节数成功后才删；导出失败则本次一行不删，只 warn；
 * - 归档目录可用 `STORAGE_ARCHIVE_DIR` 覆盖；`STORAGE_RETENTION=off` 整体关闭。
 *
 * 调度：服务启动后延迟执行一次（不阻塞启动），之后每 24 小时一次；两个定时器都
 * `unref()`，不挡探针 / 测试退出。任何失败只 warn，不让清理拖垮服务。
 *
 * 日志纪律：只记表名 / 条数 / 文件路径，不落行内容。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, rmdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getStorageDb, storageTablesEnabled } from "./storage-tables.ts";
import { toolResultsBaseDir } from "@lifediary/agent/tool-result-spill.ts";

export const RETENTION_DAYS = 30;
/** 工具结果落盘（阶段 1.1）是模型可再生成的数据，删前不归档，留 7 天。 */
export const TOOL_RESULTS_RETENTION_DAYS = 7;
export const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1_000;
/** 启动后先等服务把恢复 / 播种跑完，再清一次。 */
export const RETENTION_START_DELAY_MS = 60_000;

const DAY_MS = 24 * 60 * 60 * 1_000;
const DELETE_CHUNK = 400;

/** `STORAGE_RETENTION`：默认开；`0` / `false` / `off`（大小写不敏感）才关。 */
export function storageRetentionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.STORAGE_RETENTION ?? "").trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off";
}

/** 归档目录：`STORAGE_ARCHIVE_DIR` 优先，默认 `.data/archive`（相对进程 cwd）。 */
export function storageArchiveDir(env: NodeJS.ProcessEnv = process.env): string {
	const custom = env.STORAGE_ARCHIVE_DIR?.trim();
	return custom ? resolve(custom) : resolve(".data/archive");
}

export interface RetentionResult {
	/** 是否真的执行了清理（关闭 / 表开关关闭 / 出错时为 false）。 */
	ran: boolean;
	/** 不执行的原因，便于日志与测试区分。 */
	reason?: "disabled" | "tables-off" | "error";
	cutoff: number;
	archived: number;
	deleted: number;
	archiveFile: string | null;
	/** 事件表（P3）：本次归档 / 删除条数与归档文件；无超期行时为 0 / null。 */
	eventArchived?: number;
	eventDeleted?: number;
	eventArchiveFile?: string | null;
	/** 工具结果落盘（阶段 1.1）：删除文件数 / 释放字节 / 根目录。 */
	toolResultsDeleted?: number;
	toolResultsFreedBytes?: number;
	toolResultsDir?: string;
	error?: string;
}

export interface RetentionOptions {
	now?: Date;
	retentionDays?: number;
	archiveDir?: string;
	/** 工具结果落盘目录；默认 `toolResultsBaseDir(env)`（可被 `TOOL_RESULT_SPILL_DIR` 覆盖）。 */
	toolResultsDir?: string;
	toolResultsRetentionDays?: number;
	env?: NodeJS.ProcessEnv;
	warn?: (line: string) => void;
}

interface TimelineRow {
	id: number;
	turn_id: string;
	kind: string;
	at: number;
	data: string | null;
}

/** event_log 行（P3）：归档要留全字段，删除按 id。 */
interface EventLogRow {
	id: number;
	at: number;
	scope: string;
	scope_id: string;
	kind: string;
	actor: string | null;
	data: string | null;
	turn_id: string | null;
}

function errorLine(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 200);
}

function parseData(raw: string | null): unknown {
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		// 坏 data 行也要能归档：原样保留字符串，不因旁路账丢掉证据。
		return raw;
	}
}

export interface ToolResultsCleanupResult {
	ran: boolean;
	deleted: number;
	freedBytes: number;
	dir: string;
	error?: string;
}

/**
 * 删 7 天前的 `tool-results` 文件（阶段 1.1 A 保留项）。
 *
 * - 模型可按需重新生成，删前不归档；
 * - 只删普通文件（不跟目录树之外的东西），删完顺手移除空的日期目录；
 * - 任何失败只记 `error`，不抛——清理不该拖垮服务，也不该影响数据库保留。
 */
export function runToolResultsCleanup(
	options: {
		now?: Date;
		retentionDays?: number;
		dir?: string;
		env?: NodeJS.ProcessEnv;
		warn?: (line: string) => void;
	} = {},
): ToolResultsCleanupResult {
	const env = options.env ?? process.env;
	const now = options.now ?? new Date();
	const retentionDays = options.retentionDays ?? TOOL_RESULTS_RETENTION_DAYS;
	const dir = options.dir ? resolve(options.dir) : toolResultsBaseDir(env);
	const warn = options.warn ?? ((line: string) => console.warn(line));
	const cutoff = now.getTime() - retentionDays * DAY_MS;
	const result: ToolResultsCleanupResult = { ran: false, deleted: 0, freedBytes: 0, dir };
	if (!existsSync(dir)) return { ...result, ran: true };

	try {
		const dayDirs: string[] = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) dayDirs.push(join(dir, entry.name));
		}
		for (const dayDir of dayDirs) {
			let files: string[];
			try {
				files = readdirSync(dayDir);
			} catch {
				continue;
			}
			for (const name of files) {
				const full = join(dayDir, name);
				try {
					const stat = statSync(full);
					if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
					rmSync(full, { force: true });
					result.deleted += 1;
					result.freedBytes += stat.size;
				} catch (error) {
					warn(`[storage] 工具结果删除失败：${name}: ${errorLine(error)}`);
				}
			}
			// 日期目录空了就移除；非空说明还有未超期文件，保留。
			try {
				rmdirSync(dayDir);
			} catch {
				/* ENOTEMPTY / 权限问题都忽略 */
			}
		}
		return { ...result, ran: true };
	} catch (error) {
		const message = errorLine(error);
		warn(`[storage] 工具结果清理失败（下次再试）：${message}`);
		return { ...result, ran: true, error: message };
	}
}

/** 运行时刻的 UTC 月份：`<表>-2026-12.jsonl`。 */
function archiveFileName(now: Date, env: NodeJS.ProcessEnv): string {
	const month = now.toISOString().slice(0, 7);
	return join(storageArchiveDir(env), `turn_timeline-${month}.jsonl`);
}

/** 事件表归档文件名（P3）：`event_log-<yyyy-mm>.jsonl`。 */
function eventArchiveFileName(now: Date, env: NodeJS.ProcessEnv, archiveDir?: string): string {
	const month = now.toISOString().slice(0, 7);
	const dir = archiveDir ? resolve(archiveDir) : storageArchiveDir(env);
	return join(dir, `event_log-${month}.jsonl`);
}

/**
 * 追加导出并核对文件确实长大。返回归档文件路径；任何一步失败抛错（调用方据此不删）。
 * 追加而非覆盖：同月多次运行各导各的批次；删后重跑不会重复导出（行已不在）。
 */
function appendJsonl(records: unknown[], file: string): void {
	const content = records.map((record) => JSON.stringify(record)).join("\n");
	const payload = `${content}\n`;
	mkdirSync(dirname(file), { recursive: true });
	const before = existsSync(file) ? statSync(file).size : 0;
	appendFileSync(file, payload, "utf8");
	const after = statSync(file).size;
	const expected = Buffer.byteLength(payload, "utf8");
	if (after !== before + expected) {
		throw new Error(`归档写入字节数不符（期望 ${expected}，实际 ${after - before}）`);
	}
}

function exportRows(rows: TimelineRow[], file: string): void {
	appendJsonl(
		rows.map((row) => ({
			id: row.id,
			turnId: row.turn_id,
			kind: row.kind,
			at: new Date(row.at).toISOString(),
			data: parseData(row.data),
		})),
		file,
	);
}

function exportEventRows(rows: EventLogRow[], file: string): void {
	appendJsonl(
		rows.map((row) => ({
			id: row.id,
			at: new Date(row.at).toISOString(),
			scope: row.scope,
			scopeId: row.scope_id,
			kind: row.kind,
			actor: row.actor,
			data: parseData(row.data),
			turnId: row.turn_id,
		})),
		file,
	);
}

function deleteByIds(db: DatabaseSync, rows: TimelineRow[]): number {
	let deleted = 0;
	db.exec("BEGIN IMMEDIATE");
	try {
		for (let start = 0; start < rows.length; start += DELETE_CHUNK) {
			const chunk = rows.slice(start, start + DELETE_CHUNK).map((row) => row.id);
			const placeholders = chunk.map(() => "?").join(", ");
			const result = db
				.prepare(`DELETE FROM turn_timeline WHERE id IN (${placeholders})`)
				.run(...chunk);
			deleted += Number(result.changes ?? 0);
		}
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* 事务可能没开起来 */
		}
		throw error;
	}
	return deleted;
}

function deleteEventRowsByIds(db: DatabaseSync, rows: EventLogRow[]): number {
	let deleted = 0;
	db.exec("BEGIN IMMEDIATE");
	try {
		for (let start = 0; start < rows.length; start += DELETE_CHUNK) {
			const chunk = rows.slice(start, start + DELETE_CHUNK).map((row) => row.id);
			const placeholders = chunk.map(() => "?").join(", ");
			const result = db
				.prepare(`DELETE FROM event_log WHERE id IN (${placeholders})`)
				.run(...chunk);
			deleted += Number(result.changes ?? 0);
		}
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* 事务可能没开起来 */
		}
		throw error;
	}
	return deleted;
}

/**
 * 执行一次保留清理。不抛错：失败只 warn 并返回 `reason: "error"`，保证调度器
 * 不会被一次磁盘抖动带崩。默认 30 天、默认 `.data/archive`，测试可全量注入。
 */
export function runStorageRetention(options: RetentionOptions = {}): RetentionResult {
	const env = options.env ?? process.env;
	const now = options.now ?? new Date();
	const retentionDays = options.retentionDays ?? RETENTION_DAYS;
	const cutoff = now.getTime() - retentionDays * DAY_MS;
	const warn = options.warn ?? ((line: string) => console.warn(line));
	const base: RetentionResult = {
		ran: false,
		cutoff,
		archived: 0,
		deleted: 0,
		archiveFile: null,
	};

	if (!storageRetentionEnabled(env)) return { ...base, reason: "disabled" };

	// 工具结果落盘不依赖四表开关：先删它，失败也不影响下面的数据库保留。
	const toolCleanup = runToolResultsCleanup({
		now,
		retentionDays: options.toolResultsRetentionDays,
		dir: options.toolResultsDir,
		env,
		warn,
	});
	base.toolResultsDeleted = toolCleanup.deleted;
	base.toolResultsFreedBytes = toolCleanup.freedBytes;
	base.toolResultsDir = toolCleanup.dir;

	if (!storageTablesEnabled(env)) return { ...base, reason: "tables-off" };

	try {
		const db = getStorageDb();
		let archived = 0;
		let deleted = 0;
		let archiveFile: string | null = null;

		const rows = db
			.prepare(
				"SELECT id, turn_id, kind, at, data FROM turn_timeline WHERE at < ? ORDER BY id ASC",
			)
			.all(cutoff) as unknown as TimelineRow[];
		if (rows.length > 0) {
			const file = options.archiveDir
				? join(resolve(options.archiveDir), `turn_timeline-${now.toISOString().slice(0, 7)}.jsonl`)
				: archiveFileName(now, env);
			try {
				exportRows(rows, file);
			} catch (error) {
				warn(`[storage] 归档失败，本次不删除：${file}: ${errorLine(error)}`);
				return { ...base, ran: true, reason: "error", error: errorLine(error) };
			}
			deleted = deleteByIds(db, rows);
			archived = rows.length;
			archiveFile = file;
		}

		// 事件表（P3）：同样留 30 天；删前归档到 event_log-<yyyy-mm>.jsonl。
		// 归档失败只跳过本次事件删除，不回滚已成功的时间线清理。
		const eventRows = db
			.prepare(
				"SELECT id, at, scope, scope_id, kind, actor, data, turn_id FROM event_log WHERE at < ? ORDER BY id ASC",
			)
			.all(cutoff) as unknown as EventLogRow[];
		let eventArchived = 0;
		let eventDeleted = 0;
		let eventArchiveFile: string | null = null;
		if (eventRows.length > 0) {
			const eventFile = eventArchiveFileName(now, env, options.archiveDir);
			try {
				exportEventRows(eventRows, eventFile);
			} catch (error) {
				warn(`[storage] 事件归档失败，本次不删除：${eventFile}: ${errorLine(error)}`);
				return {
					...base,
					ran: true,
					reason: "error",
					error: errorLine(error),
					archived,
					deleted,
					archiveFile,
				};
			}
			eventDeleted = deleteEventRowsByIds(db, eventRows);
			eventArchived = eventRows.length;
			eventArchiveFile = eventFile;
		}

		return {
			...base,
			ran: true,
			archived,
			deleted,
			archiveFile,
			eventArchived,
			eventDeleted,
			eventArchiveFile,
		};
	} catch (error) {
		const message = errorLine(error);
		warn(`[storage] 保留清理失败（下次再试）: ${message}`);
		return { ...base, reason: "error", error: message };
	}
}

export interface RetentionScheduler {
	/** 取消两个定时器（进程退出不依赖它；测试用）。 */
	stop(): void;
}

export interface RetentionSchedulerOptions {
	env?: NodeJS.ProcessEnv;
	delayMs?: number;
	intervalMs?: number;
	/** 测试注入口；默认调 `runStorageRetention`。 */
	run?: () => RetentionResult;
	log?: (line: string) => void;
	warn?: (line: string) => void;
}

/**
 * 启动后台清理：延迟一次 + 每 24 小时一次，全部 `unref()`。
 * `STORAGE_RETENTION=off` 时只打一行日志并返回 undefined。
 */
export function startStorageRetention(
	options: RetentionSchedulerOptions = {},
): RetentionScheduler | undefined {
	const env = options.env ?? process.env;
	const log = options.log ?? ((line: string) => console.log(line));
	const warn = options.warn ?? ((line: string) => console.warn(line));
	if (!storageRetentionEnabled(env)) {
		log("[storage] 保留策略已关闭（STORAGE_RETENTION=off）");
		return undefined;
	}

	const runOnce = (): void => {
		try {
			const result = options.run
				? options.run()
				: runStorageRetention({ env, warn });
			if (
				result.ran &&
				(result.deleted > 0 || (result.eventDeleted ?? 0) > 0 || (result.toolResultsDeleted ?? 0) > 0)
			) {
				log(
					`[storage] 保留清理：时间线导出 ${result.archived} 行 / 删除 ${result.deleted} 行 → ${result.archiveFile ?? "-"}；` +
						`事件导出 ${result.eventArchived ?? 0} 行 / 删除 ${result.eventDeleted ?? 0} 行 → ${result.eventArchiveFile ?? "-"}；` +
						`工具结果删除 ${result.toolResultsDeleted ?? 0} 个 / 释放 ${result.toolResultsFreedBytes ?? 0} 字节`,
				);
			}
		} catch (error) {
			warn(`[storage] 保留清理失败（不影响服务）: ${errorLine(error)}`);
		}
	};

	const first = setTimeout(runOnce, options.delayMs ?? RETENTION_START_DELAY_MS);
	first.unref();
	const timer = setInterval(runOnce, options.intervalMs ?? RETENTION_INTERVAL_MS);
	timer.unref();

	return {
		stop() {
			clearTimeout(first);
			clearInterval(timer);
		},
	};
}
