import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
	DEFAULT_MIGRATIONS_DIR,
	MigrationError,
	migrateEnabled,
	migrateLifediaryDb,
	openLifediaryDb,
} from "./db-migrate.ts";

/**
 * 本地库迁移执行器单测（2026-12-06 P0）。
 *
 * 每个用例独立 `mkdtempSync` 临时目录；结束先 close 再 rm（Windows 上
 * 打开中的 sqlite 文件删不掉）。不碰 `.data/`。
 */

function tempCase(): {
	dir: string;
	dbPath: string;
	cleanup: (db?: DatabaseSync) => void;
} {
	const dir = mkdtempSync(join(tmpdir(), "db-migrate-test-"));
	return {
		dir,
		dbPath: join(dir, "lifediary.sqlite"),
		cleanup: (db) => {
			try {
				db?.close();
			} catch {
				/* 已关过就算了 */
			}
			try {
				rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
			} catch {
				/* Windows 偶发占用：留临时目录给系统清理 */
			}
		},
	};
}

function writeMigration(dir: string, name: string, sql: string): void {
	writeFileSync(join(dir, name), sql, "utf8");
}

function versionRows(db: DatabaseSync): number[] {
	const rows = db
		.prepare("SELECT version FROM schema_migrations ORDER BY version")
		.all() as { version: number }[];
	return rows.map((row) => row.version);
}

function tableExists(db: DatabaseSync, name: string): boolean {
	const row = db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(name) as { name: string } | undefined;
	return row !== undefined;
}

test("openLifediaryDb：父目录不存在会建；WAL 与外键已开", () => {
	const dir = mkdtempSync(join(tmpdir(), "db-migrate-test-"));
	const dbPath = join(dir, "nested", "deeper", "lifediary.sqlite");
	const db = openLifediaryDb(dbPath);
	try {
		const journal = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
		const foreignKeys = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
		assert.equal(journal.journal_mode, "wal");
		assert.equal(foreignKeys.foreign_keys, 1);
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	}
});

test("空库：建版本表、按序执行并返回 applied", () => {
	const { dir, dbPath, cleanup } = tempCase();
	const db = openLifediaryDb(dbPath);
	try {
		writeMigration(dir, "001-create-a.sql", "CREATE TABLE a (id INTEGER); INSERT INTO a (id) VALUES (1);");
		writeMigration(dir, "002-create-b.sql", "CREATE TABLE b (id INTEGER);");
		writeMigration(dir, "003-seed-b.sql", "INSERT INTO b (id) VALUES (2);");

		const result = migrateLifediaryDb(db, dir);
		assert.deepEqual(result, { applied: [1, 2, 3], skipped: false });
		assert.deepEqual(versionRows(db), [1, 2, 3]);
		assert.equal((db.prepare("SELECT id FROM a").get() as { id: number }).id, 1);
		assert.equal((db.prepare("SELECT id FROM b").get() as { id: number }).id, 2);

		// 同一进程、同一个 db：直接复用上一次结果（防重，不重跑）。
		assert.deepEqual(migrateLifediaryDb(db, dir), result);
	} finally {
		cleanup(db);
	}
});

test("重复执行（重开同一库）：幂等，applied 为空，版本不重复", () => {
	const { dir, dbPath, cleanup } = tempCase();
	writeMigration(dir, "001-create-a.sql", "CREATE TABLE a (id INTEGER);");
	writeMigration(dir, "002-create-b.sql", "CREATE TABLE b (id INTEGER);");

	const first = openLifediaryDb(dbPath);
	try {
		assert.deepEqual(migrateLifediaryDb(first, dir).applied, [1, 2]);
	} finally {
		first.close();
	}

	const second = openLifediaryDb(dbPath);
	try {
		const again = migrateLifediaryDb(second, dir);
		assert.deepEqual(again, { applied: [], skipped: false });
		assert.deepEqual(versionRows(second), [1, 2]);
		assert.equal((second.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get() as { n: number }).n, 2);
	} finally {
		cleanup(second);
	}
});

test("中途坏 SQL：抛 MigrationError、回滚、版本不前进、库仍可打开", () => {
	const { dir, dbPath, cleanup } = tempCase();
	writeMigration(dir, "001-create-a.sql", "CREATE TABLE a (id INTEGER);");
	writeMigration(
		dir,
		"002-bad.sql",
		"CREATE TABLE should_rollback (id INTEGER); INSERT INTO no_such_table VALUES (1);",
	);
	writeMigration(dir, "003-late.sql", "CREATE TABLE c (id INTEGER);");

	const db = openLifediaryDb(dbPath);
	let error: unknown;
	try {
		migrateLifediaryDb(db, dir);
	} catch (caught) {
		error = caught;
	}
	if (!(error instanceof MigrationError)) {
		cleanup(db);
		assert.fail(`应抛 MigrationError，实际：${String(error)}`);
	}
	assert.equal(error.file, "002-bad.sql");
	assert.equal(error.version, 2);
	assert.match(error.message, /002-bad\.sql/);
	assert.ok(error.cause instanceof Error, "原始 SQLite 错误要挂在 cause 上");
	assert.deepEqual(versionRows(db), [1], "失败文件不记版本，后续文件也不执行");
	assert.equal(tableExists(db, "should_rollback"), false, "失败事务里的建表要回滚");
	assert.equal(tableExists(db, "c"), false, "失败即停，后面的迁移不跑");
	// 库还能继续用（不是坏库）。
	db.exec("CREATE TABLE still_usable (id INTEGER);");
	db.close();

	const reopened = openLifediaryDb(dbPath);
	try {
		assert.deepEqual(versionRows(reopened), [1]);
	} finally {
		cleanup(reopened);
	}
});

test("0012：旧 wake_pending 删三列（含 idx_wake_next），保留其余列与行", () => {
	const { dbPath, cleanup } = tempCase();
	const db = openLifediaryDb(dbPath);
	try {
		db.exec(`
			CREATE TABLE schema_migrations (
				version    INTEGER PRIMARY KEY,
				name       TEXT NOT NULL,
				applied_at TEXT NOT NULL
			);
			INSERT INTO schema_migrations (version, name, applied_at) VALUES
				(1, '0001-init.sql', '2026-12-06'),
				(2, '0002-storage-tables.sql', '2026-12-06'),
				(3, '0003-event-log.sql', '2026-12-06'),
				(4, '0004-reminder-runs-conversation.sql', '2026-12-07'),
				(5, '0005-task-bill-events.sql', '2026-12-20'),
				(6, '0006-split-suggestions.sql', '2026-12-20'),
				(7, '0007-task-templates.sql', '2026-12-20'),
				(8, '0008-memory-promotions.sql', '2026-12-20'),
				(9, '0009-execution-checks.sql', '2026-12-20'),
				(10, '0010-retrospectives.sql', '2026-12-20'),
				(11, '0011-milestones.sql', '2026-12-20');
			CREATE TABLE wake_pending (
				id                     TEXT PRIMARY KEY,
				source                 TEXT NOT NULL,
				target_partner_id      TEXT,
				target_conversation_id INTEGER,
				queue_key              INTEGER NOT NULL,
				payload                TEXT NOT NULL,
				attempts               INTEGER NOT NULL DEFAULT 0,
				next_at                INTEGER NOT NULL,
				created_at             INTEGER NOT NULL
			);
			CREATE INDEX idx_wake_next ON wake_pending(next_at);
			CREATE INDEX idx_wake_queue ON wake_pending(queue_key);
			INSERT INTO wake_pending
				(id, source, target_partner_id, target_conversation_id, queue_key, payload, attempts, next_at, created_at)
			VALUES ('w1', 'bgjob', NULL, 7, 7, '{"a":1}', 3, 100, 50);
		`);

		// 只跑 0012（真实迁移目录；1-11 已记账）。
		const result = migrateLifediaryDb(db, DEFAULT_MIGRATIONS_DIR);
		assert.deepEqual(result, { applied: [12, 13], skipped: false });

		const cols = (
			db.prepare("PRAGMA table_info(wake_pending)").all() as Array<{ name: string }>
		).map((column) => column.name);
		assert.deepEqual(cols, [
			"id",
			"source",
			"target_partner_id",
			"target_conversation_id",
			"queue_key",
			"payload",
		]);
		const indexes = (
			db.prepare("PRAGMA index_list(wake_pending)").all() as Array<{ name: string }>
		)
			.map((index) => index.name)
			.sort();
		assert.deepEqual(indexes, ["idx_wake_queue", "sqlite_autoindex_wake_pending_1"]);
		const rows = db
			.prepare(
				"SELECT id, source, target_partner_id, target_conversation_id, queue_key, payload FROM wake_pending",
			)
			.all()
			.map((row) => ({ ...row }));
		assert.deepEqual(rows, [
			{
				id: "w1",
				source: "bgjob",
				target_partner_id: null,
				target_conversation_id: 7,
				queue_key: 7,
				payload: '{"a":1}',
			},
		]);
	} finally {
		cleanup(db);
	}
});

test("真实迁移目录：空库一路跑到 0013，wake_pending 只剩六列", () => {
	const { dbPath, cleanup } = tempCase();
	const db = openLifediaryDb(dbPath);
	try {
		const result = migrateLifediaryDb(db, DEFAULT_MIGRATIONS_DIR);
		assert.deepEqual(result, {
			applied: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
			skipped: false,
		});
		const cols = (
			db.prepare("PRAGMA table_info(wake_pending)").all() as Array<{ name: string }>
		).map((column) => column.name);
		assert.deepEqual(cols, [
			"id",
			"source",
			"target_partner_id",
			"target_conversation_id",
			"queue_key",
			"payload",
		]);
		assert.equal(tableExists(db, "task_bill_events"), true);
	} finally {
		cleanup(db);
	}
});

// 2026-12-22：合并前已经跑过旧 0005（drop-wake）的老库——version 5 被占，
// 0012 会重跑且不能报「no such column」，0013 把被同号吃掉的 task_bill_events 补上。
test("0012/0013：合并前跑过旧 0005 的老库能接着跑（幂等重建 + 补建 task_bill_events）", () => {
	const { dbPath, cleanup } = tempCase();
	const db = openLifediaryDb(dbPath);
	try {
		db.exec(`
			CREATE TABLE schema_migrations (
				version    INTEGER PRIMARY KEY,
				name       TEXT NOT NULL,
				applied_at TEXT NOT NULL
			);
			INSERT INTO schema_migrations (version, name, applied_at) VALUES
				(1, '0001-init.sql', '2026-12-06'),
				(2, '0002-storage-tables.sql', '2026-12-06'),
				(3, '0003-event-log.sql', '2026-12-06'),
				(4, '0004-reminder-runs-conversation.sql', '2026-12-07'),
				(5, '0005-drop-wake-pending-unused-columns.sql', '2026-12-13'),
				(6, '0006-split-suggestions.sql', '2026-12-21'),
				(7, '0007-task-templates.sql', '2026-12-21'),
				(8, '0008-memory-promotions.sql', '2026-12-21'),
				(9, '0009-execution-checks.sql', '2026-12-21'),
				(10, '0010-retrospectives.sql', '2026-12-21'),
				(11, '0011-milestones.sql', '2026-12-21');
			-- 旧 0005 已经删过列：只剩六列
			CREATE TABLE wake_pending (
				id                     TEXT PRIMARY KEY,
				source                 TEXT NOT NULL,
				target_partner_id      TEXT,
				target_conversation_id INTEGER,
				queue_key              INTEGER NOT NULL,
				payload                TEXT NOT NULL
			);
			CREATE INDEX idx_wake_queue ON wake_pending(queue_key);
			INSERT INTO wake_pending (id, source, queue_key, payload)
				VALUES ('w1', 'bgjob', 7, '{"a":1}');
		`);

		const result = migrateLifediaryDb(db, DEFAULT_MIGRATIONS_DIR);
		assert.deepEqual(result, { applied: [12, 13], skipped: false });
		assert.equal(tableExists(db, "task_bill_events"), true);
		const rows = db.prepare("SELECT id, payload FROM wake_pending").all().map((row) => ({ ...row }));
		assert.deepEqual(rows, [{ id: "w1", payload: '{"a":1}' }]);
	} finally {
		cleanup(db);
	}
});

test("开关：0 / false / off（大小写不敏感）才关", () => {
	assert.equal(migrateEnabled({}), true);
	assert.equal(migrateEnabled({ LIFEDIARY_DB_MIGRATE: "" }), true);
	assert.equal(migrateEnabled({ LIFEDIARY_DB_MIGRATE: "on" }), true);
	for (const value of ["0", "false", "off", "OFF", "False"]) {
		assert.equal(migrateEnabled({ LIFEDIARY_DB_MIGRATE: value }), false, value);
	}
});

test("LIFEDIARY_DB_MIGRATE=off：跳过迁移，不执行任何文件", () => {
	const { dir, dbPath, cleanup } = tempCase();
	writeMigration(dir, "001-create-a.sql", "CREATE TABLE a (id INTEGER);");
	const previous = process.env.LIFEDIARY_DB_MIGRATE;
	const db = openLifediaryDb(dbPath);
	try {
		process.env.LIFEDIARY_DB_MIGRATE = "OFF";
		const result = migrateLifediaryDb(db, dir);
		assert.deepEqual(result, { applied: [], skipped: true });
		assert.equal(tableExists(db, "schema_migrations"), false, "跳过硬跳过，连版本表都不建");
		assert.equal(tableExists(db, "a"), false);
	} finally {
		if (previous === undefined) delete process.env.LIFEDIARY_DB_MIGRATE;
		else process.env.LIFEDIARY_DB_MIGRATE = previous;
		cleanup(db);
	}
});

test("文件名乱序（010、002、001）：按数字顺序执行", () => {
	const { dir, dbPath, cleanup } = tempCase();
	const db = openLifediaryDb(dbPath);
	try {
		// 先建一张记账表，用插入顺序证明执行顺序，而不只是 applied 列表。
		writeMigration(
			dir,
			"010-ten.sql",
			"INSERT INTO order_log (v) VALUES (10);",
		);
		writeMigration(
			dir,
			"002-two.sql",
			"INSERT INTO order_log (v) VALUES (2);",
		);
		// 不定宽前缀：字典序会排在 010 之后，数字序应排在 002 之后。
		writeMigration(
			dir,
			"3-three.sql",
			"INSERT INTO order_log (v) VALUES (3);",
		);
		writeMigration(
			dir,
			"001-one.sql",
			"CREATE TABLE order_log (v INTEGER); INSERT INTO order_log (v) VALUES (1);",
		);

		const result = migrateLifediaryDb(db, dir);
		assert.deepEqual(result.applied, [1, 2, 3, 10]);
		const order = (db.prepare("SELECT v FROM order_log ORDER BY rowid").all() as { v: number }[]).map(
			(row) => row.v,
		);
		assert.deepEqual(order, [1, 2, 3, 10]);
		assert.deepEqual(versionRows(db), [1, 2, 3, 10]);
	} finally {
		cleanup(db);
	}
});

test("文件名前缀解析不了：直接报错并指名文件", () => {
	const { dir, dbPath, cleanup } = tempCase();
	writeMigration(dir, "init.sql", "CREATE TABLE a (id INTEGER);");
	const db = openLifediaryDb(dbPath);
	try {
		assert.throws(
			() => migrateLifediaryDb(db, dir),
			/迁移文件名不合法：init\.sql/,
		);
		assert.deepEqual(versionRows(db), [], "没跑任何迁移");
	} finally {
		cleanup(db);
	}
});

test("真实迁移目录：空库跑 0008，建 memory_promotion_suggestions；重开重跑幂等", () => {
	const { dbPath, cleanup } = tempCase();
	const db = openLifediaryDb(dbPath);
	try {
		const result = migrateLifediaryDb(db);
		assert.equal(result.skipped, false);
		assert.ok(result.applied.includes(8), `applied 应含 0008，实际 ${result.applied.join(",")}`);
		assert.equal(tableExists(db, "memory_promotion_suggestions"), true);
		const indexNames = (
			db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'memory_promotion_suggestions'").all() as {
				name: string;
			}[]
		).map((row) => row.name);
		assert.ok(indexNames.includes("idx_mem_promo_scope_status"));
		assert.ok(indexNames.includes("idx_mem_promo_pending"));
	} finally {
		db.close();
	}
	const reopened = openLifediaryDb(dbPath);
	try {
		assert.deepEqual(migrateLifediaryDb(reopened).applied, [], "重跑幂等");
	} finally {
		cleanup(reopened);
	}
});

test("不连续编号：旧库 0001–0005 → 补 0008；稍后放 0006 照常补跑（版本集合不乱）", () => {
	const { dir, dbPath, cleanup } = tempCase();
	const copy = (name: string) => writeMigration(dir, name, readFileSync(join(DEFAULT_MIGRATIONS_DIR, name), "utf8"));
	for (const name of [
		"0001-init.sql",
		"0002-storage-tables.sql",
		"0003-event-log.sql",
		"0004-reminder-runs-conversation.sql",
		"0005-task-bill-events.sql",
	]) copy(name);

	let db = openLifediaryDb(dbPath);
	try {
		assert.deepEqual(migrateLifediaryDb(db, dir).applied, [1, 2, 3, 4, 5]);
		assert.equal(tableExists(db, "memory_promotion_suggestions"), false);
	} finally {
		db.close();
	}

	copy("0008-memory-promotions.sql");
	db = openLifediaryDb(dbPath);
	try {
		assert.deepEqual(migrateLifediaryDb(db, dir).applied, [8]);
		assert.equal(tableExists(db, "memory_promotion_suggestions"), true);
		assert.equal(tableExists(db, "split_suggestions"), false, "0006 尚未补跑");
	} finally {
		db.close();
	}

	copy("0006-split-suggestions.sql");
	db = openLifediaryDb(dbPath);
	try {
		assert.deepEqual(migrateLifediaryDb(db, dir).applied, [6], "后补 0006 仍会执行");
		assert.equal(tableExists(db, "split_suggestions"), true);
		assert.deepEqual(versionRows(db), [1, 2, 3, 4, 5, 6, 8]);
	} finally {
		db.close();
	}

	db = openLifediaryDb(dbPath);
	try {
		assert.deepEqual(migrateLifediaryDb(db, dir).applied, [], "再跑一次幂等");
	} finally {
		cleanup(db);
	}
});
