import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { getStorageDb, resetStorageDbForTest } from "./storage-tables.ts";
import {
	deleteSubjectChecks,
	listSubjectChecks,
	listVerificationResults,
	listVerifications,
	nextAttempt,
	recordCheckResult,
	reworkUsedCount,
	saveSubjectChecks,
	startVerification,
	sweepStaleVerifications,
	updateVerification,
	verificationClosed,
} from "./execution-checks-store.ts";

const root = mkdtempSync(join(tmpdir(), "lifediary-exec-store-"));
let seq = 0;

function freshDb(): void {
	resetStorageDbForTest();
	process.env.LIFEDIARY_DB_PATH = join(root, `db-${++seq}.sqlite`);
}

after(() => {
	resetStorageDbForTest();
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test("迁移 0009 幂等：schema_migrations 记 9，三张表可重建；读写在开关关时不碰库", () => {
	freshDb();
	const prev = process.env.EXECUTION_CHECKS;
	try {
		delete process.env.EXECUTION_CHECKS;
		const db = getStorageDb();
		const row = db.prepare("SELECT version FROM schema_migrations WHERE version = 9").get() as
			| { version?: number }
			| undefined;
		assert.equal(Number(row?.version), 9);
		for (const table of [
			"execution_checks",
			"execution_verifications",
			"execution_check_results",
		]) {
			const found = db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
				.get(table) as { name?: string } | undefined;
			assert.equal(found?.name, table);
		}
		// 重开同一个库：迁移已应用，不报错、不重复记录。
		const path = process.env.LIFEDIARY_DB_PATH!;
		resetStorageDbForTest();
		process.env.LIFEDIARY_DB_PATH = path;
		const again = getStorageDb();
		const count = again
			.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 9")
			.get() as { n?: number };
		assert.equal(Number(count?.n), 1);

		process.env.EXECUTION_CHECKS = "false";
		assert.equal(
			saveSubjectChecks("ticket", "t-1", [
				{ check: { kind: "assert", key: "a", op: "path_exists", path: "x" } },
			]),
			false,
		);
		assert.deepEqual(listSubjectChecks("ticket", "t-1"), []);
		assert.equal(startVerification("ticket", "t-1", 1, "settle"), null);
		assert.deepEqual(sweepStaleVerifications(), []);
		assert.equal(verificationClosed("ticket", "t-1"), true);
	} finally {
		if (prev === undefined) delete process.env.EXECUTION_CHECKS;
		else process.env.EXECUTION_CHECKS = prev;
	}
});

test("读写 / 排序 / uuid / 无正文字段 / 幂等 upsert", () => {
	freshDb();
	const prev = process.env.EXECUTION_CHECKS;
	process.env.EXECUTION_CHECKS = "true";
	try {
		const saved = saveSubjectChecks(
			"ticket",
			"t-sort",
			[
				{ check: { kind: "assert", key: "b", op: "path_exists", path: "b" }, taskSeq: 2 },
				{ check: { kind: "cmd", key: "a", argv: ["pnpm", "test"] }, taskSeq: 1 },
			],
			{ now: 100 },
		);
		assert.equal(saved, true);
		// 幂等 upsert：同 key 覆盖 spec，不新增行
		saveSubjectChecks(
			"ticket",
			"t-sort",
			[{ check: { kind: "assert", key: "b", op: "file_nonempty", path: "b2" }, taskSeq: 3 }],
			{ now: 200 },
		);
		const rows = listSubjectChecks("ticket", "t-sort");
		assert.equal(rows.length, 2);
		assert.ok(UUID_RE.test(rows[0]!.id));
		assert.equal(rows[0]!.spec.kind, "assert");
		const b = rows.find((r) => r.checkKey === "b")!;
		assert.equal(b.taskSeq, 3);
		assert.equal(b.spec.kind === "assert" && b.spec.op, "file_nonempty");
		assert.equal(b.spec.kind === "assert" && b.spec.path, "b2");

		const vid = startVerification("ticket", "t-sort", 1, "settle", 1000)!;
		assert.ok(UUID_RE.test(vid));
		assert.equal(startVerification("ticket", "t-sort", 1, "settle", 1000), vid, "同 attempt 幂等");
		assert.equal(nextAttempt("ticket", "t-sort"), 2);
		assert.equal(reworkUsedCount("ticket", "t-sort"), 0);
		assert.equal(verificationClosed("ticket", "t-sort"), false, "running 视为未收口");

		const columns = (
			getStorageDb().prepare("PRAGMA table_info(execution_check_results)").all() as Array<{
				name?: string;
			}>
		).map((c) => String(c.name));
		assert.ok(columns.includes("summary"));
		assert.ok(!columns.some((name) => name === "stdout" || name === "stderr" || name === "body"));

		recordCheckResult({
			verificationId: vid,
			checkKey: "a",
			kind: "cmd",
			command: "pnpm test",
			status: "failed",
			exitCode: 1,
			timeoutMs: 1000,
			durationMs: 20,
			stdoutBytes: 12,
			stderrBytes: 3,
			summary: "status=failed; exit=1",
			at: 1100,
		});
		const results = listVerificationResults(vid);
		assert.equal(results.length, 1);
		assert.ok(UUID_RE.test(results[0]!.id));
		assert.equal(results[0]!.stdoutBytes, 12);

		updateVerification(vid, { status: "failed", finishedAt: 1200 });
		assert.equal(verificationClosed("ticket", "t-sort"), true);
		assert.equal(listVerifications("ticket", "t-sort").length, 1);
	} finally {
		if (prev === undefined) delete process.env.EXECUTION_CHECKS;
		else process.env.EXECUTION_CHECKS = prev;
	}
});

test("重启：running → abandoned（stop_reason=restart）不重放；清目标（goal clear）时一并删证据", () => {
	freshDb();
	const prev = process.env.EXECUTION_CHECKS;
	process.env.EXECUTION_CHECKS = "true";
	try {
		saveSubjectChecks("goal", "p-1", [
			{ check: { kind: "assert", key: "a", op: "path_exists", path: "package.json" } },
		]);
		const vid = startVerification("goal", "p-1", 1, "settle", 500)!;
		assert.equal(verificationClosed("goal", "p-1"), false);
		const affected = sweepStaleVerifications(900);
		assert.deepEqual(affected, [{ subjectType: "goal", subjectId: "p-1" }]);
		const rows = listVerifications("goal", "p-1");
		assert.equal(rows[0]!.status, "abandoned");
		assert.equal(rows[0]!.stopReason, "restart");
		assert.equal(rows[0]!.finishedAt, 900);
		// 不自动重跑：仍是 attempt 1，没有新 attempt
		assert.equal(nextAttempt("goal", "p-1"), 2);
		assert.equal(listVerifications("goal", "p-1").length, 1);
		assert.equal(verificationClosed("goal", "p-1"), true);

		deleteSubjectChecks("goal", "p-1");
		assert.deepEqual(listSubjectChecks("goal", "p-1"), []);
		assert.deepEqual(listVerifications("goal", "p-1"), []);
	} finally {
		if (prev === undefined) delete process.env.EXECUTION_CHECKS;
		else process.env.EXECUTION_CHECKS = prev;
	}
});
