/**
 * 执行端 SQLite 库的通用只读打开层（2026-12-12 pool 读穿 Batch 1）。
 *
 * 来源：`host-transcript.ts` 的只读 facade 原文提取，host 与 pool 共用；行为不变。
 *
 * 为什么需要 facade：`SqliteStorage.open` 打开时会无条件跑一次「建 schema 元数据表 +
 * INSERT OR IGNORE」的迁移，只读连接会因此报 `attempt to write a readonly database`。
 * 这里把这两条固定迁移语句视为 no-op，其它任何写语句立刻抛错；于是打开成功，且仍然
 * 一个字节都不写。库版本落后（需要真正迁移）或更新（schema 不兼容）时，`SqliteStorage.open`
 * 会抛错，由调用方按原因码回退——**绝不为了读而升级/改写执行端库**。
 *
 * 已知边界（2026-12-12 跨进程探针实测）：
 * - 只读连接取 WAL 读标记会改 `-shm`（锁/索引页），`-wal` 与主库文件不变；
 * - 写进程硬 kill 后 WAL 未 checkpoint，只读仍能读；
 * - 另一连接持 EXCLUSIVE 锁时，只读按 adapter 默认 busy timeout（5000ms）等待后报
 *   `database is locked`；真实 pool 写进程不持 EXCLUSIVE，正常并发读不阻塞。
 */

import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";
import type { Storage } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

// ── 只读 SQL facade ────────────────────────────────────────────────────────

/** 迁移里允许 no-op 的两条语句（只认默认 schema，执行端库没有前缀）。 */
const CREATE_SCHEMA_METADATA =
	/^\s*CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(?:"|`|\[)?durable_schema\b/i;
const INSERT_SCHEMA_VERSION =
	/^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+(?:"|`|\[)?durable_schema\b/i;

function isMigrationNoop(sql: string): boolean {
	return CREATE_SCHEMA_METADATA.test(sql) || INSERT_SCHEMA_VERSION.test(sql);
}

function readOnlyWriteRefused(): Error {
	return new Error("read_only_storage_write");
}

/** 事务执行器：迁移的两条 no-op 放行，其余写语句拒绝。 */
function readOnlyExecutor(executor: SqliteExecutor): SqliteExecutor {
	return new Proxy(executor, {
		get(target, property) {
			if (property === "exec" || property === "run" || property === "runCounted") {
				return async (sql: string) => {
					if (isMigrationNoop(sql)) return;
					throw readOnlyWriteRefused();
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** SQLite facade：transaction 里的执行器也换成同一套只读判据。 */
export function readOnlyDatabase(database: SqliteDatabase): SqliteDatabase {
	return new Proxy(database, {
		get(target, property) {
			if (property === "exec" || property === "run" || property === "runCounted") {
				return async (sql: string) => {
					if (isMigrationNoop(sql)) return;
					throw readOnlyWriteRefused();
				};
			}
			if (property === "transaction") {
				return async (callback: (transaction: SqliteExecutor) => Promise<unknown>) =>
					target.transaction((transaction) => callback(readOnlyExecutor(transaction)));
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/**
 * 只读打开一个 durable SQLite 库（host `host.sqlite` / pool `pool-<n>.sqlite` 共用）。
 *
 * 真实迁移语句（ALTER / UPDATE / 建业务表等）一律拒绝；库版本不兼容时抛错，
 * 调用方按原因码回退，不改写执行端库。
 */
export async function openReadOnlyStorage(dbPath: string): Promise<Storage> {
	// 读穿展示路径最多等 1s：执行端正常写入不持 EXCLUSIVE 锁，极端争用时宁可回退旧镜像，
	// 也不让任务页卡在 SQLite 的 5s 缺省 busy timeout 上（host / pool 同一口径，2026-12-12 Batch 2）。
	const database = await openNodeSqliteDatabase(dbPath, { mode: "read-only", busyTimeoutMs: 1000 });
	return SqliteStorage.open(readOnlyDatabase(database));
}
