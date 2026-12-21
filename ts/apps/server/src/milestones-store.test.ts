import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import { DatabaseSync } from "node:sqlite";

/**
 * 阶段 4.1 里程碑存储单测（2026-12-20）：
 * - 迁移 0011 从 0010 老库升级可开、可重入、只新增三表；
 * - 同一事务写实体 + milestone_changes；变更记录写入失败 → 实体变更回滚；
 * - 变更历史按 created_at / 写入顺序升序；软归档不物理删。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-milestones-store-"));
let seq = 0;

process.env.LIFEDIARY_DB_MIGRATE = "1";
process.env.LIFEDIARY_DB_PATH = join(root, "initial.sqlite");
process.env.GOAL_MODE = "true";
process.env.COMPANIONS_ENABLED = "true";
process.env.MILESTONES_ENABLED = "true";

const {
	DEFAULT_MIGRATIONS_DIR,
	migrateLifediaryDb,
	openLifediaryDb,
} = await import("./db-migrate.ts");
const { resetStorageDbForTest, getStorageDb } = await import("./storage-tables.ts");
const {
	countMilestoneRows,
	getMilestoneRow,
	insertMilestoneWithChange,
	listMilestoneChangeRows,
	updateMilestoneWithChange,
} = await import("./milestones-store.ts");

after(() => {
	resetStorageDbForTest();
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		/* Windows 偶发占用 */
	}
});

function freshDb(): string {
	resetStorageDbForTest();
	const path = join(root, `db-${++seq}.sqlite`);
	process.env.LIFEDIARY_DB_PATH = path;
	return path;
}

function tableNames(db: DatabaseSync): string[] {
	return (
		db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
			.all() as Array<{ name: string }>
	).map((row) => row.name);
}

test("迁移 0011：从 0010 老库升到目标号可开；三张新表只新增；再次迁移 no-op", () => {
	const dir = join(root, `old-migrations-${++seq}`);
	mkdirSync(dir, { recursive: true });
	const oldFiles = readdirSync(DEFAULT_MIGRATIONS_DIR).filter(
		(name) => name.endsWith(".sql") && Number(name.slice(0, 4)) <= 10,
	);
	for (const name of oldFiles) {
		copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
	}
	const dbPath = join(root, `old-db-${++seq}.sqlite`);
	const oldDb = openLifediaryDb(dbPath);
	try {
		const first = migrateLifediaryDb(oldDb, dir);
		assert.deepEqual(
			first.applied,
			oldFiles.map((name) => Number(name.slice(0, 4))).sort((a, b) => a - b),
		);
		const before = tableNames(oldDb);
		assert.equal(before.includes("milestones"), false);
	} finally {
		oldDb.close();
	}

	const upgraded = openLifediaryDb(dbPath);
	try {
		const result = migrateLifediaryDb(upgraded, DEFAULT_MIGRATIONS_DIR);
		// 2026-12-21 合并：main 的 0005-drop-wake-pending 改号 0012（proud 占 0005–0011），
		// 从 0010 老库升到最新会补跑 11 与 12。
		assert.deepEqual(result, { applied: [11, 12, 13], skipped: false });
		const tables = tableNames(upgraded);
		for (const name of ["milestones", "milestone_ticket_links", "milestone_changes"]) {
			assert.ok(tables.includes(name), `缺表 ${name}`);
		}
		const version = upgraded
			.prepare("SELECT version FROM schema_migrations WHERE version = 11")
			.get() as { version?: number } | undefined;
		assert.equal(version?.version, 11);
	} finally {
		upgraded.close();
	}

	// 重开同一库：已应用过，重入 no-op。
	const reopened = openLifediaryDb(dbPath);
	try {
		assert.deepEqual(migrateLifediaryDb(reopened, DEFAULT_MIGRATIONS_DIR), {
			applied: [],
			skipped: false,
		});
	} finally {
		reopened.close();
	}
});

test("变更记录写入失败 → 实体创建 / 更新整体回滚（同事务留痕）", () => {
	freshDb();
	const row = {
		id: "11111111-1111-4111-8111-111111111111",
		partnerId: "partner-1",
		goalHash: "hash-a",
		title: "原始标题",
		description: "",
		status: "planned" as const,
		sortOrder: 10,
		projectId: null,
		createdBy: "user",
		createdAt: 1000,
		updatedAt: 1000,
		completedAt: null,
	};
	const change = {
		milestoneId: row.id,
		partnerId: row.partnerId,
		changeKind: "created" as const,
		actorKind: "user" as const,
		source: "api" as const,
		before: null,
		after: { title: row.title },
		createdAt: 1000,
	};
	insertMilestoneWithChange(row, change);
	assert.equal(countMilestoneRows("partner-1"), 1);
	assert.equal(listMilestoneChangeRows(row.id).length, 1);

	const db = getStorageDb();
	db.exec(`CREATE TRIGGER fail_milestone_change BEFORE INSERT ON milestone_changes
		BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
	try {
		assert.throws(() =>
			updateMilestoneWithChange(
				{ ...row, title: "不该落库", updatedAt: 2000 },
				{ kind: "notArchived" },
				{
					...change,
					changeKind: "updated",
					before: { title: row.title },
					after: { title: "不该落库" },
					createdAt: 2000,
				},
			),
		);
		assert.equal(getMilestoneRow(row.id)?.title, "原始标题", "更新回滚");
		assert.equal(listMilestoneChangeRows(row.id).length, 1, "没有半截记录");

		assert.throws(() =>
			insertMilestoneWithChange(
				{ ...row, id: "22222222-2222-4222-8222-222222222222", title: "新建不该落库" },
				{ ...change, milestoneId: "22222222-2222-4222-8222-222222222222" },
			),
		);
		assert.equal(countMilestoneRows("partner-1"), 1, "创建回滚");
	} finally {
		db.exec("DROP TRIGGER IF EXISTS fail_milestone_change");
	}

	const ok = updateMilestoneWithChange(
		{ ...row, title: "触发器移除后可写", updatedAt: 3000 },
		{ kind: "notArchived" },
		{
			...change,
			changeKind: "updated",
			before: { title: row.title },
			after: { title: "触发器移除后可写" },
			createdAt: 3000,
		},
	);
	assert.deepEqual(ok, { ok: true });
	assert.equal(getMilestoneRow(row.id)?.title, "触发器移除后可写");
	assert.deepEqual(
		listMilestoneChangeRows(row.id).map((entry) => entry.changeKind),
		["created", "updated"],
	);
});

test("变更历史同毫秒按写入顺序升序；limit 取最近 N 条仍升序返回", () => {
	freshDb();
	const row = {
		id: "33333333-3333-4333-8333-333333333333",
		partnerId: "partner-2",
		goalHash: "hash-b",
		title: "排序测试",
		description: "",
		status: "planned" as const,
		sortOrder: 10,
		projectId: null,
		createdBy: "user",
		createdAt: 1000,
		updatedAt: 1000,
		completedAt: null,
	};
	insertMilestoneWithChange(row, {
		milestoneId: row.id,
		partnerId: row.partnerId,
		changeKind: "created",
		actorKind: "user",
		source: "api",
		before: null,
		after: { n: 1 },
		createdAt: 1000,
	});
	let current = row;
	for (let i = 2; i <= 4; i += 1) {
		const next = { ...current, updatedAt: 1000 };
		updateMilestoneWithChange(next, { kind: "notArchived" }, {
			milestoneId: row.id,
			partnerId: row.partnerId,
			changeKind: "updated",
			actorKind: "user",
			source: "api",
			before: { n: i - 1 },
			after: { n: i },
			createdAt: 1000,
		});
		current = next;
	}
	const all = listMilestoneChangeRows(row.id, 50);
	assert.deepEqual(
		all.map((entry) => entry.after?.n),
		[1, 2, 3, 4],
	);
	const last2 = listMilestoneChangeRows(row.id, 2);
	assert.deepEqual(
		last2.map((entry) => entry.after?.n),
		[3, 4],
	);
});
