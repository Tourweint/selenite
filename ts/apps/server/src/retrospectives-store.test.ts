import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, after } from "node:test";
import { DEFAULT_MIGRATIONS_DIR, migrateLifediaryDb, openLifediaryDb } from "./db-migrate.ts";
import {
	claimSuggestionConfirm,
	dismissRetrospective,
	finishSuggestionConfirm,
	getRetrospective,
	getRetrospectiveByDedupe,
	getSuggestionForRetrospective,
	insertRetrospectivePlaceholder,
	listRetrospectives,
	markRetrospectiveFailed,
	markRetrospectiveReady,
	markRetrospectiveRetrying,
	markSuggestionStale,
	projectionOfRetrospective,
	recoverInterruptedRetrospectives,
	rejectSuggestionCas,
	revertSuggestionConfirm,
	type SuggestionDraft,
} from "./retrospectives-store.ts";
import { getStorageDb, resetStorageDbForTest } from "./storage-tables.ts";

/**
 * 阶段 4.3 复盘存储单测（2026-12-20）：
 * 迁移 0010 幂等 / 老库从 0009 升 0010 / dedupe_key 唯一 / CAS 状态迁移 / 重启清扫。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-retrospective-store-"));
let seq = 0;

function freshDb(): string {
	resetStorageDbForTest();
	const path = join(root, `db-${++seq}.sqlite`);
	process.env.LIFEDIARY_DB_PATH = path;
	process.env.LIFEDIARY_DB_MIGRATE = "1";
	return path;
}

after(() => {
	resetStorageDbForTest();
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		/* Windows 偶发占用 */
	}
});

function validRawSuggestion(): SuggestionDraft[] {
	return [
		{
			kind: "memory_preference",
			payload: { kind: "memory_preference", content: "复盘偏好：先给结论" },
		},
		{
			kind: "skill",
			payload: { kind: "skill", name: "retro-skill", summary: "摘要", content: "摘要\n\n正文" },
		},
	];
}

function seedRetro(overrides: Partial<Parameters<typeof insertRetrospectivePlaceholder>[0]> = {}) {
	return insertRetrospectivePlaceholder({
		dedupeKey: `manual:${Math.random()}`,
		triggerKind: "manual",
		subjectType: "ticket_group",
		subjectId: "P-1",
		projectId: "proj-1",
		evidence: { triggerKind: "manual" },
		now: 1000,
		...overrides,
	});
}

test("迁移 0010：建表且可重入；老库从 0009 升到 0010 可开", () => {
	const dbPath = freshDb();
	const db = getStorageDb();
	const tables = (
		db
			.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('retrospectives','retrospective_suggestions') ORDER BY name")
			.all() as Array<{ name: string }>
	).map((row) => row.name);
	assert.deepEqual(tables, ["retrospective_suggestions", "retrospectives"]);
	const version = db
		.prepare("SELECT name FROM schema_migrations WHERE version = 10")
		.get() as { name?: string } | undefined;
	assert.match(version?.name ?? "", /retrospectives/);
	assert.ok(dbPath.endsWith(".sqlite"));

	// 可重入：同一库重开再迁移不报错，版本不重复。
	resetStorageDbForTest();
	const reopened = getStorageDb();
	const count = (reopened
		.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 10")
		.get() as { n: number }).n;
	assert.equal(count, 1);

	// 老库：先只跑到 0009，再用真实迁移目录升到 0010。
	const oldDir = join(root, "old-migrations");
	mkdirSync(oldDir, { recursive: true });
	for (const name of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
		if (!name.endsWith(".sql")) continue;
		const num = Number(name.split("-")[0]);
		if (num <= 9) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(oldDir, name));
	}
	const oldDbPath = join(root, `old-${++seq}.sqlite`);
	const oldDb = openLifediaryDb(oldDbPath);
	try {
		const first = migrateLifediaryDb(oldDb, oldDir);
		assert.deepEqual(first.applied, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
		const hasTableBefore = oldDb
			.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='retrospectives'")
			.get();
		assert.equal(hasTableBefore, undefined);
		const upgraded = migrateLifediaryDb(oldDb, DEFAULT_MIGRATIONS_DIR);
		// WeakMap 防重缓存返回首次结果 [1..9]；重开同一库才是真实升级路径。
		assert.deepEqual(upgraded.applied, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
	} finally {
		oldDb.close();
	}
	const oldDb2 = openLifediaryDb(oldDbPath);
	try {
		const upgraded = migrateLifediaryDb(oldDb2, DEFAULT_MIGRATIONS_DIR);
		// 2026-12-20 阶段 4.1 新增 0011-milestones.sql：从 0009 升到最新会补跑 10 与 11。
		// 2026-12-21 合并：main 的 0005-drop-wake-pending 改号 0012，故再补 12。
		assert.deepEqual(upgraded.applied, [10, 11, 12, 13]);
		const hasTableAfter = oldDb2
			.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='retrospectives'")
			.get() as { name?: string } | undefined;
		assert.equal(hasTableAfter?.name, "retrospectives");
		const version10 = oldDb2
			.prepare("SELECT name FROM schema_migrations WHERE version = 10")
			.get() as { name?: string } | undefined;
		assert.match(version10?.name ?? "", /retrospectives/);
	} finally {
		oldDb2.close();
	}
});

test("dedupe_key 唯一：同键第二次创建返回第一次记录，不新增行", () => {
	freshDb();
	const first = seedRetro({ dedupeKey: "parent_summary_end:P-1" });
	assert.equal(first.created, true);
	assert.equal(first.record.dedupeKey, "parent_summary_end:P-1");
	const second = seedRetro({ dedupeKey: "parent_summary_end:P-1" });
	assert.equal(second.created, false);
	assert.equal(second.record.id, first.record.id);
	assert.equal(listRetrospectives().length, 1);
	assert.equal(getRetrospectiveByDedupe("parent_summary_end:P-1")?.id, first.record.id);
});

test("复盘 CAS：generating→ready/failed；failed→generating 重试；重启 generating→failed(interrupted)", () => {
	freshDb();
	const { record } = seedRetro({ dedupeKey: "manual:cas-1" });
	assert.equal(record.status, "generating");
	const ready = markRetrospectiveReady(record.id, {
		evidence: { triggerKind: "manual", tickets: { total: 2 } },
		narrative: { did: "完成", worked: ["a"], failed: [], lessons: ["x"] },
		model: "faux/faux",
		suggestions: validRawSuggestion(),
		now: 2000,
	});
	assert.equal(ready, true);
	let current = getRetrospective(record.id)!;
	assert.equal(current.status, "ready");
	assert.equal(current.suggestions.length, 2);
	assert.match(current.suggestions[0]!.id, /^[0-9a-f-]{36}$/);
	assert.equal(markRetrospectiveReady(record.id, {
		evidence: {},
		narrative: { did: "again", worked: [], failed: [], lessons: [] },
		model: null,
		suggestions: validRawSuggestion(),
	}), false, "ready 不能再被 CAS 覆盖");
	assert.equal(markRetrospectiveRetrying(record.id), false, "ready 不可重试");

	const failedSeed = seedRetro({ dedupeKey: "manual:cas-2" });
	assert.equal(markRetrospectiveFailed(failedSeed.record.id, { errorCode: "retrospective_generation_failed", now: 3000 }), true);
	current = getRetrospective(failedSeed.record.id)!;
	assert.equal(current.status, "failed");
	assert.equal(current.errorCode, "retrospective_generation_failed");
	assert.equal(current.narrative, null);
	assert.equal(markRetrospectiveRetrying(failedSeed.record.id, 4000), true);
	assert.equal(getRetrospective(failedSeed.record.id)!.status, "generating");
	assert.equal(getRetrospective(failedSeed.record.id)!.errorCode, null);

	const stranded = seedRetro({ dedupeKey: "manual:stranded" });
	assert.equal(recoverInterruptedRetrospectives(5000), 2, "重试中的 generating 与遗留 generating 一起收口");
	const recovered = getRetrospective(stranded.record.id)!;
	assert.equal(recovered.status, "failed");
	assert.equal(recovered.errorCode, "interrupted");
	assert.equal(getRetrospective(failedSeed.record.id)!.errorCode, "interrupted");
	assert.equal(recoverInterruptedRetrospectives(5001), 0, "二次清扫幂等");
});

test("建议 CAS：pending→confirmed/rejected/stale；重复确认幂等；失败回滚 pending", () => {
	freshDb();
	const { record } = seedRetro({ dedupeKey: "manual:sug-cas" });
	markRetrospectiveReady(record.id, {
		evidence: {},
		narrative: { did: "x", worked: [], failed: [], lessons: [] },
		model: null,
		suggestions: validRawSuggestion(),
		now: 1000,
	});
	const [first, second] = getRetrospective(record.id)!.suggestions;
	assert.ok(first && second);

	const claim = claimSuggestionConfirm(record.id, first.id, 1100);
	assert.equal(claim.kind, "won");
	assert.equal(getSuggestionForRetrospective(record.id, first.id)!.status, "confirmed");
	assert.equal(getSuggestionForRetrospective(record.id, first.id)!.result, null);
	// 未写结果时可回滚为 pending。
	assert.equal(revertSuggestionConfirm(record.id, first.id, 1150), true);
	assert.equal(getSuggestionForRetrospective(record.id, first.id)!.status, "pending");
	assert.equal(getSuggestionForRetrospective(record.id, first.id)!.decidedAt, null);

	const claim2 = claimSuggestionConfirm(record.id, first.id, 1200);
	assert.equal(claim2.kind, "won");
	const result = { type: "memory", recordId: "11111111-1111-4111-8111-111111111111" } as const;
	assert.equal(finishSuggestionConfirm(record.id, first.id, result, 1300), true);
	assert.equal(finishSuggestionConfirm(record.id, first.id, result, 1301), false, "结果只写一次");
	const again = claimSuggestionConfirm(record.id, first.id, 1400);
	assert.equal(again.kind, "already_confirmed");
	if (again.kind === "already_confirmed") {
		assert.deepEqual(again.suggestion.result, result);
	}
	assert.equal(revertSuggestionConfirm(record.id, first.id, 1500), false, "已有结果不能回滚");

	// reject：pending → rejected，重复幂等；confirmed 不可 reject。
	assert.equal(rejectSuggestionCas(record.id, second.id, 1600), "won");
	assert.equal(rejectSuggestionCas(record.id, second.id, 1601), "already_rejected");
	assert.equal(rejectSuggestionCas(record.id, first.id, 1602), "already_confirmed");

	const staleSeed = seedRetro({ dedupeKey: "manual:stale" });
	markRetrospectiveReady(staleSeed.record.id, {
		evidence: {},
		narrative: { did: "x", worked: [], failed: [], lessons: [] },
		model: null,
		suggestions: validRawSuggestion(),
		now: 1000,
	});
	const staleSug = getRetrospective(staleSeed.record.id)!.suggestions[0]!;
	assert.equal(markSuggestionStale(staleSeed.record.id, staleSug.id, 1700), true);
	assert.equal(markSuggestionStale(staleSeed.record.id, staleSug.id, 1701), false);
	const claimStale = claimSuggestionConfirm(staleSeed.record.id, staleSug.id, 1800);
	assert.equal(claimStale.kind, "stale");
});

test("忽略整卡：dismissed 幂等、列表默认隐藏、可选包含，已确认资产/历史保留", () => {
	freshDb();
	const { record } = seedRetro({ dedupeKey: "manual:dismiss", projectId: "proj-a" });
	markRetrospectiveReady(record.id, {
		evidence: {},
		narrative: { did: "完成", worked: [], failed: [], lessons: [] },
		model: null,
		suggestions: validRawSuggestion(),
		now: 1000,
	});
	const sug = getRetrospective(record.id)!.suggestions[0]!;
	claimSuggestionConfirm(record.id, sug.id, 1100);
	finishSuggestionConfirm(record.id, sug.id, { type: "memory", recordId: "22222222-2222-4222-8222-222222222222" }, 1200);

	assert.equal(dismissRetrospective(record.id, 1300), "won");
	assert.equal(dismissRetrospective(record.id, 1301), "already");
	const projection = projectionOfRetrospective(getRetrospective(record.id)!);
	assert.equal(projection.status, "dismissed");
	assert.equal(projection.suggestions[0]!.status, "confirmed", "已确认建议保留");
	assert.equal(listRetrospectives().length, 0, "默认列表隐藏 dismissed");
	assert.equal(listRetrospectives({ includeDismissed: true }).length, 1);
	assert.equal(listRetrospectives({ status: "dismissed" }).length, 1);
	assert.equal(listRetrospectives({ projectId: "proj-a", includeDismissed: true }).length, 1);
	assert.equal(listRetrospectives({ projectId: "proj-b", includeDismissed: true }).length, 0);
});
