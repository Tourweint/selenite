import { mkdirSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 本地库 schema 版本与迁移执行器（2026-12-06 P0）。
 *
 * 只管我们自己新建的 `.data/lifediary.sqlite`：pi-durable 的 `agent.sqlite`
 * 与 memory 的库各有各的上游，不在这里动。P0 只建版本表、跑占位迁移，
 * 业务表留给 P1——先把目录与执行链路跑通，之后加 `NNN-*.sql` 即可。
 *
 * 规则：
 * - 文件名 `NNN-描述.sql`，按**数字**升序执行（001、002、010，不是字典序）；
 * - 已发布的迁移只增不改（改已发布的 = 换库）；
 * - 每个文件一个事务：SQL 与版本记录同进同退，失败回滚并拒绝继续；
 * - `LIFEDIARY_DB_MIGRATE=0|false|off` 跳过（排障用，库可能停在旧版本）。
 */

const DEFAULT_DB_PATH = ".data/lifediary.sqlite";

/**
 * 源码态 = apps/server/migrations。
 * 构建态 bundle 落 `dist/src/index.js`，`../migrations` 即 `dist/migrations`，
 * 需要 `scripts/build.mjs` 把目录一并复制过去（否则拒绝启动，见 index.ts）。
 */
export const DEFAULT_MIGRATIONS_DIR = resolve(import.meta.dirname, "..", "migrations");

export interface MigrateResult {
	/** 本次实际执行的版本号，按升序。 */
	applied: number[];
	/** 是否因 `LIFEDIARY_DB_MIGRATE` 关闭而整体跳过。 */
	skipped: boolean;
}

/** 迁移执行失败：带文件名；原始 SQLite 错误挂在 cause 上，只给日志，不进用户文案。 */
export class MigrationError extends Error {
	readonly file: string;
	readonly version: number;

	constructor(file: string, version: number, cause: unknown) {
		super(`迁移 ${file} 执行失败`, { cause });
		this.name = "MigrationError";
		this.file = file;
		this.version = version;
	}
}

/** `LIFEDIARY_DB_MIGRATE`：默认开；`0` / `false` / `off`（大小写不敏感）才关。 */
export function migrateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.LIFEDIARY_DB_MIGRATE ?? "").trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off";
}

/** 打开本地库：父目录不存在就建；WAL 与外键按方案 §3 的口径先开。 */
export function openLifediaryDb(
	path: string = process.env.LIFEDIARY_DB_PATH?.trim() || DEFAULT_DB_PATH,
): DatabaseSync {
	mkdirSync(dirname(resolve(path)), { recursive: true });
	const db = new DatabaseSync(path);
	// P0 没有表也先开：P1 的业务表关系要靠外键兜底，WAL 让读写不互斥。
	db.exec("PRAGMA journal_mode = WAL;");
	db.exec("PRAGMA foreign_keys = ON;");
	return db;
}

interface MigrationFile {
	version: number;
	name: string;
	file: string;
}

/** `001-init.sql` / `002-wake-events.sql`；前缀必须是整数。 */
const MIGRATION_FILE = /^(\d+)-(.+)\.sql$/i;

/**
 * 进程内防重：同一个 `DatabaseSync` 再调直接返回上一次结果（spec：多次调用直接返回
 * 上一次结果）。失败不缓存；换库 / 重开库走 `schema_migrations` 的正常幂等。
 */
const lastResult = new WeakMap<DatabaseSync, MigrateResult>();

function listMigrations(dir: string): MigrationFile[] {
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		throw new Error(`迁移目录不存在或不可读：${dir}`, { cause: error });
	}
	const files: MigrationFile[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".sql")) continue;
		const match = MIGRATION_FILE.exec(entry.name);
		if (!match) {
			throw new Error(`迁移文件名不合法：${entry.name}（要求 NNN-描述.sql，前缀是整数）`);
		}
		const version = Number(match[1]);
		if (!Number.isSafeInteger(version) || version < 0) {
			throw new Error(`迁移文件版本号不合法：${entry.name}`);
		}
		files.push({ version, name: entry.name, file: join(dir, entry.name) });
	}
	// 数字排序，不是字典序：010 必须排在 002 之后。
	files.sort((a, b) => a.version - b.version);
	for (let i = 1; i < files.length; i++) {
		if (files[i].version === files[i - 1].version) {
			throw new Error(`迁移版本号重复：${files[i - 1].name} 与 ${files[i].name}`);
		}
	}
	return files;
}

/**
 * 建版本表并按序执行未跑过的迁移。返回本次 applied 版本号（升序）。
 *
 * 失败语义：当前文件事务 `ROLLBACK` 后抛 `MigrationError`，函数不会继续跑后面的文件；
 * 调用方（启动流程）负责拒绝启动，不要吞掉错误继续以半新半旧的库提供服务。
 */
export function migrateLifediaryDb(
	db: DatabaseSync,
	dir: string = DEFAULT_MIGRATIONS_DIR,
): MigrateResult {
	const cached = lastResult.get(db);
	if (cached) return cached;

	if (!migrateEnabled()) {
		const raw = (process.env.LIFEDIARY_DB_MIGRATE ?? "").trim();
		console.warn(`[db] 已按 env 跳过迁移（LIFEDIARY_DB_MIGRATE=${raw}），库可能停在旧版本`);
		const skipped: MigrateResult = { applied: [], skipped: true };
		lastResult.set(db, skipped);
		return skipped;
	}

	// 并发保护：另一个进程正拿着写锁时最多等 5 秒；等不到就按失败处理。
	db.exec("PRAGMA busy_timeout = 5000;");

	db.exec(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version    INTEGER PRIMARY KEY,
			name       TEXT NOT NULL,
			applied_at TEXT NOT NULL
		);
	`);

	const applied = new Set(
		(db.prepare("SELECT version FROM schema_migrations").all() as { version: number }[]).map(
			(row) => row.version,
		),
	);
	const insert = db.prepare(
		"INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
	);
	const executed: number[] = [];

	for (const migration of listMigrations(dir)) {
		if (applied.has(migration.version)) continue;
		try {
			db.exec("BEGIN");
			db.exec(readFileSync(migration.file, "utf8"));
			insert.run(migration.version, migration.name, new Date().toISOString());
			db.exec("COMMIT");
		} catch (cause) {
			// BEGIN 之后任何一步失败都回滚；回滚本身再失败也不掩盖原始错误。
			try {
				db.exec("ROLLBACK");
			} catch {
				/* 事务可能没开起来 */
			}
			throw new MigrationError(migration.name, migration.version, cause);
		}
		executed.push(migration.version);
	}

	const result: MigrateResult = { applied: executed, skipped: false };
	lastResult.set(db, result);
	return result;
}
