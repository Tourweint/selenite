import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	appendTimelineRow,
	getStorageDb,
	resetStorageDbForTest,
} from "./storage-tables.ts";
import {
	RETENTION_DAYS,
	TOOL_RESULTS_RETENTION_DAYS,
	runStorageRetention,
	runToolResultsCleanup,
	startStorageRetention,
	storageArchiveDir,
	storageRetentionEnabled,
} from "./storage-retention.ts";

/**
 * P2 保留策略与归档（2026-12-06）：只删超期行、删前先归档、开关关闭时零动作。
 * 每个用例一份临时库 + 临时归档目录，不碰真实 `.data/`。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-storage-retention-"));
const DAY_MS = 24 * 60 * 60 * 1_000;
let seq = 0;

process.env.LIFEDIARY_DB_MIGRATE = "1";
process.env.STORAGE_SQLITE_TABLES = "1";
process.env.STORAGE_RETENTION = "1";

function freshDb(): void {
	resetStorageDbForTest();
	const path = join(root, `db-${++seq}.sqlite`);
	process.env.LIFEDIARY_DB_PATH = path;
}

function addRow(turnId: string, at: Date, kind = "start"): void {
	appendTimelineRow({ at: at.toISOString(), turnId, kind });
}

function countTimeline(): number {
	const row = getStorageDb().prepare("SELECT COUNT(*) AS n FROM turn_timeline").get() as { n: number };
	return Number(row.n);
}

function archiveLines(file: string): Array<Record<string, unknown>> {
	return readFileSync(file, "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

test.after(() => {
	resetStorageDbForTest();
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

test("40 天前的行被归档后删除，今天的行保留", () => {
	freshDb();
	const now = new Date("2026-12-06T12:00:00.000Z");
	const old = new Date(now.getTime() - 40 * DAY_MS);
	const today = new Date(now.getTime() - 1 * DAY_MS);
	addRow("old-turn", old, "tool");
	addRow("today-turn", today, "done");
	assert.equal(countTimeline(), 2);

	const archiveDir = join(root, "archive");
	const result = runStorageRetention({ now, archiveDir, env: process.env });

	assert.equal(result.ran, true);
	assert.equal(result.archived, 1);
	assert.equal(result.deleted, 1);
	assert.equal(countTimeline(), 1);
	assert.equal(
		(getStorageDb().prepare("SELECT turn_id FROM turn_timeline").get() as { turn_id: string }).turn_id,
		"today-turn",
	);

	assert.ok(result.archiveFile, "应返回归档文件路径");
	assert.equal(result.archiveFile, join(archiveDir, `turn_timeline-${now.toISOString().slice(0, 7)}.jsonl`));
	assert.ok(existsSync(result.archiveFile), "归档文件应存在");
	const lines = archiveLines(result.archiveFile);
	assert.equal(lines.length, 1, "归档行数应等于删除行数");
	assert.equal(lines[0]?.turnId, "old-turn");
	assert.equal(lines[0]?.kind, "tool");
	assert.equal(lines[0]?.at, old.toISOString());
});

test("无超期行：不建归档文件、不删行", () => {
	freshDb();
	const now = new Date("2026-12-06T12:00:00.000Z");
	addRow("today-turn", new Date(now.getTime() - DAY_MS));
	const archiveDir = join(root, "archive-empty");

	const result = runStorageRetention({ now, archiveDir, env: process.env });
	assert.equal(result.ran, true);
	assert.equal(result.deleted, 0);
	assert.equal(result.archiveFile, null);
	assert.equal(countTimeline(), 1);
	assert.equal(existsSync(archiveDir), false);
});

test("STORAGE_RETENTION=off：一行不删", () => {
	freshDb();
	const now = new Date("2026-12-06T12:00:00.000Z");
	addRow("old-turn", new Date(now.getTime() - 40 * DAY_MS));
	addRow("today-turn", new Date(now.getTime() - DAY_MS));

	const result = runStorageRetention({
		now,
		archiveDir: join(root, "archive-off"),
		env: { ...process.env, STORAGE_RETENTION: "off" },
	});
	assert.equal(result.ran, false);
	assert.equal(result.reason, "disabled");
	assert.equal(result.deleted, 0);
	assert.equal(countTimeline(), 2);
});

test("STORAGE_SQLITE_TABLES=off：保留策略同样不动表", () => {
	freshDb();
	const now = new Date("2026-12-06T12:00:00.000Z");
	addRow("old-turn", new Date(now.getTime() - 40 * DAY_MS));

	const result = runStorageRetention({
		now,
		archiveDir: join(root, "archive-tables-off"),
		env: { ...process.env, STORAGE_SQLITE_TABLES: "off" },
	});
	assert.equal(result.ran, false);
	assert.equal(result.reason, "tables-off");
	assert.equal(countTimeline(), 1);
});

test("归档失败：本次不删，只返回 error", () => {
	freshDb();
	const now = new Date("2026-12-06T12:00:00.000Z");
	addRow("old-turn", new Date(now.getTime() - 40 * DAY_MS));
	// 用一个普通文件占住目录位置：mkdir 必然失败，模拟磁盘 / 权限故障。
	const blocked = join(root, `blocked-${++seq}`);
	rmSync(blocked, { recursive: true, force: true });
	writeFileSync(blocked, "not a directory");

	const warnings: string[] = [];
	const result = runStorageRetention({
		now,
		archiveDir: join(blocked, "archive"),
		env: process.env,
		warn: (line) => warnings.push(line),
	});
	assert.equal(result.ran, true);
	assert.equal(result.reason, "error");
	assert.equal(result.deleted, 0);
	assert.equal(countTimeline(), 1, "导出失败时不得删除");
	assert.ok(warnings.some((line) => line.includes("归档失败")));
});

test("开关与目录：默认开；STORAGE_ARCHIVE_DIR 覆盖归档目录", () => {
	assert.equal(storageRetentionEnabled({}), true);
	assert.equal(storageRetentionEnabled({ STORAGE_RETENTION: "OFF" }), false);
	assert.equal(storageRetentionEnabled({ STORAGE_RETENTION: "false" }), false);
	assert.equal(storageArchiveDir({ STORAGE_ARCHIVE_DIR: join(root, "custom") }), join(root, "custom"));
});

test("调度器：off 时不启动；启动后延迟执行并可 stop", async () => {
	const off = startStorageRetention({
		env: { ...process.env, STORAGE_RETENTION: "off" },
		run: () => {
			throw new Error("不应该执行");
		},
	});
	assert.equal(off, undefined);

	let runs = 0;
	const scheduler = startStorageRetention({
		env: { ...process.env, STORAGE_RETENTION: "1" },
		delayMs: 1,
		intervalMs: 60_000,
		run: () => {
			runs += 1;
			return { ran: true, cutoff: 0, archived: 0, deleted: 0, archiveFile: null };
		},
	});
	assert.ok(scheduler);
	await new Promise((resolve) => setTimeout(resolve, 30));
	scheduler.stop();
	assert.equal(runs, 1);
	assert.equal(RETENTION_DAYS, 30);
});

test("工具结果：只删 7 天前的文件，未超期保留，空目录移除", () => {
	assert.equal(TOOL_RESULTS_RETENTION_DAYS, 7);
	const dir = join(root, "tool-results-clean");
	const oldDay = join(dir, "2026-11-01");
	const freshDay = join(dir, "2026-12-06");
	mkdirSync(oldDay, { recursive: true });
	mkdirSync(freshDay, { recursive: true });
	const oldFile = join(oldDay, "old.txt");
	const freshFile = join(freshDay, "new.txt");
	writeFileSync(oldFile, "old", "utf8");
	writeFileSync(freshFile, "new", "utf8");
	const oldTime = new Date("2026-11-01T00:00:00.000Z");
	utimesSync(oldFile, oldTime, oldTime);

	const result = runToolResultsCleanup({ now: new Date("2026-12-06T12:00:00.000Z"), dir, env: {}, warn: () => {} });
	assert.equal(result.deleted, 1);
	assert.equal(result.freedBytes, 3);
	assert.equal(existsSync(oldFile), false, "超期文件要删");
	assert.equal(existsSync(freshFile), true, "未超期文件保留");
	assert.equal(existsSync(oldDay), false, "空日期目录要移除");
	assert.equal(existsSync(freshDay), true);
});

