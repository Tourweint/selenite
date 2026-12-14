import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	MessageMergeError,
	mergeFingerprint,
	planMessageMerge,
	readMergeLog,
	readStoredEntries,
	runMessageMerge,
	type StoredEntry,
} from "./message-merge.ts";

/**
 * 消息合并 + 去重单测（2026-12-14，方案 §6.7 / §9.2）。
 * 每个用例一个临时 SQLite，不碰 `.data/`；模型环境固定 faux（本模块不调模型）。
 */

process.env.LLM_PROVIDER = "faux";

const roots: string[] = [];

after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function createDb(): { db: DatabaseSync; dbPath: string; root: string } {
	const root = mkdtempSync(join(tmpdir(), "lifediary-message-merge-"));
	roots.push(root);
	const dbPath = join(root, "agent.sqlite");
	const db = new DatabaseSync(dbPath);
	db.exec(
		"CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL CHECK (json_valid(record)))",
	);
	return { db, dbPath, root };
}

interface EntryInput {
	id: number;
	conversationId: number;
	text: string;
	timestamp: number;
	role?: string;
	kind?: string;
	byTaskId?: number;
	head?: number | null;
	data?: unknown;
	tool?: { toolCallId: string; toolName: string; output: string };
}

function recordOf(input: EntryInput): Record<string, unknown> {
	const content = input.tool
		? [
				{
					type: "toolResult",
					toolCallId: input.tool.toolCallId,
					toolName: input.tool.toolName,
					output: input.tool.output,
				},
			]
		: [{ type: "text", text: input.text }];
	return {
		id: input.id,
		conversationId: input.conversationId,
		kind: input.kind ?? "pi.user",
		model: [
			{
				role: input.role ?? "user",
				content,
				timestamp: input.timestamp,
				...(input.tool
					? { toolCallId: input.tool.toolCallId, toolName: input.tool.toolName }
					: {}),
			},
		],
		...(input.byTaskId !== undefined ? { byTaskId: input.byTaskId } : {}),
		...(input.head !== undefined && input.head !== null ? { head: input.head } : {}),
		...(input.data !== undefined ? { data: input.data } : {}),
	};
}

function insert(db: DatabaseSync, input: EntryInput): void {
	db.prepare(
		"INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, ?, ?)",
	).run(
		input.id,
		input.conversationId,
		input.head ?? null,
		input.id,
		JSON.stringify(recordOf(input)),
	);
}

function idsOf(db: DatabaseSync, conversationId: number): number[] {
	const rows = db
		.prepare("SELECT id FROM entries WHERE conversation_id = ? ORDER BY id")
		.all(conversationId) as Array<{ id: number }>;
	return rows.map((row) => Number(row.id));
}

function countOf(db: DatabaseSync, conversationId: number): number {
	const rows = db
		.prepare("SELECT COUNT(*) AS count FROM entries WHERE conversation_id = ?")
		.all(conversationId) as Array<{ count: number }>;
	return Number(rows[0]?.count ?? 0);
}

const SOURCE = 4328;
const TARGET = 3971;

test("无重叠 → 全部移动，源清空、目标接在后面", () => {
	const { db, dbPath } = createDb();
	try {
		for (const id of [2001, 2002, 2003]) {
			insert(db, { id, conversationId: SOURCE, text: `任务结果 ${id}`, timestamp: id });
		}
		insert(db, { id: 100, conversationId: TARGET, text: "旧历史", timestamp: 100 });

		const result = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [2001, 2002, 2003],
		});
		assert.equal(result.status, "applied");
		assert.equal(result.changes, 3);
		assert.deepEqual(result.plan.moves, [2001, 2002, 2003]);
		assert.deepEqual(result.plan.duplicates, []);
		assert.deepEqual(idsOf(db, SOURCE), []);
		assert.deepEqual(idsOf(db, TARGET), [100, 2001, 2002, 2003]);
	} finally {
		db.close();
	}
});

test("移动同时改 record：其它字段/键顺序不变，目标会话读得到、源读不到；重跑 already-done", () => {
	const { db, dbPath } = createDb();
	try {
		insert(db, {
			id: 2001,
			conversationId: SOURCE,
			text: "要迁移的任务汇报",
			timestamp: 2001,
			role: "assistant",
			byTaskId: 55,
			data: { nested: { at: 2001, ok: true } },
		});
		insert(db, { id: 100, conversationId: TARGET, text: "旧历史", timestamp: 100 });
		const before = String(
			(db.prepare("SELECT record FROM entries WHERE id = 2001").get() as { record: string }).record,
		);

		const result = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [2001],
		});
		assert.equal(result.status, "applied");
		assert.equal(result.changes, 1);

		const row = db.prepare("SELECT conversation_id, record FROM entries WHERE id = 2001").get() as {
			conversation_id: number;
			record: string;
		};
		assert.equal(Number(row.conversation_id), TARGET, "列已改为目标");
		assert.equal(
			row.record,
			before.replace(`"conversationId":${SOURCE}`, `"conversationId":${TARGET}`),
			"json_set 只替换 conversationId，其它字段与键顺序原样保留",
		);

		const target = readStoredEntries(db, TARGET);
		assert.deepEqual(target.map((entry) => entry.id), [100, 2001], "按目标会话读得到");
		assert.equal(target[1]?.record.conversationId, TARGET, "record 与列一致");
		assert.deepEqual(
			{ ...target[1]?.record, conversationId: SOURCE },
			JSON.parse(before),
			"除 conversationId 外其它字段不变",
		);
		assert.deepEqual(readStoredEntries(db, SOURCE), [], "按源会话读不到");

		const again = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [2001],
		});
		assert.equal(again.status, "already-done", "日志幂等：重复跑不再移动");
	} finally {
		db.close();
	}
});

test("durable 读取路径：只改列会错乱；列与 record 同改后目标可读、源不可读", async () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-merge-durable-"));
	roots.push(root);
	const dbPath = join(root, "agent.sqlite");

	// 用 durable 自己的 schema 建库，再手工放两条会话/entry（等价 live 的 4328/3971 形状）。
	let storage = await openNodeSqliteStorage(dbPath);
	await storage.close({} as never);
	const seed = new DatabaseSync(dbPath);
	const insertConversation = seed.prepare("INSERT INTO conversations (id, record) VALUES (?, ?)");
	insertConversation.run(SOURCE, JSON.stringify({ id: SOURCE }));
	insertConversation.run(TARGET, JSON.stringify({ id: TARGET }));
	seed
		.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, ?, ?)")
		.run(
			2001,
			SOURCE,
			null,
			1,
			JSON.stringify({
				id: 2001,
				conversationId: SOURCE,
				kind: "pi.user",
				model: [{ role: "user", content: "任务触发" }],
			}),
		);
	// 目标会话里原有的一条 entry（两条 entry：源 1 条、目标 1 条）
	seed
		.prepare("INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, ?, ?, ?)")
		.run(
			2002,
			TARGET,
			null,
			2,
			JSON.stringify({
				id: 2002,
				conversationId: TARGET,
				kind: "pi.user",
				model: [{ role: "user", content: "目标旧历史" }],
			}),
		);
	// 1) 只改列（修复前的行为）
	seed.prepare("UPDATE entries SET conversation_id = ? WHERE id = ?").run(TARGET, 2001);
	seed.close();

	const ctx = {} as never;
	storage = await openNodeSqliteStorage(dbPath);
	assert.ok(await storage.entry(SOURCE as never, 2001 as never, ctx), "只改列：按源会话仍读得到（record 未改）");
	assert.equal(
		await storage.entry(TARGET as never, 2001 as never, ctx),
		undefined,
		"只改列：按目标会话读不到（durable 用 record.conversationId 校验）",
	);
	const scanned = await storage.scanEntries({ conversationId: TARGET as never }, 10, undefined, ctx);
	const moved = scanned.items.find((item) => Number(item.id) === 2001);
	assert.equal(moved?.conversationId, SOURCE, "按列扫到了目标，但 record 仍写源：不一致");
	await storage.close({} as never);

	// 2) 还原列，再走 message-merge（列 + record 同改）
	const reset = new DatabaseSync(dbPath);
	reset.prepare("UPDATE entries SET conversation_id = ? WHERE id = ?").run(SOURCE, 2001);
	reset.close();
	const applied = runMessageMerge({
		dbPath,
		sourceConversationId: SOURCE,
		targetConversationId: TARGET,
		allowlist: [2001],
	});
	assert.equal(applied.status, "applied");

	storage = await openNodeSqliteStorage(dbPath);
	const atTarget = await storage.entry(TARGET as never, 2001 as never, ctx);
	assert.ok(atTarget, "列+record 同改：按目标会话读得到");
	assert.equal(atTarget.entry.conversationId, TARGET, "record 与列一致");
	assert.equal(await storage.entry(SOURCE as never, 2001 as never, ctx), undefined, "按源会话读不到");
	await storage.close({} as never);
});

test("完全重叠 → 0 移动、duplicates 计数正确；重复跑 already-done", () => {
	const { db, dbPath } = createDb();
	try {
		const shape = (id: number, conversationId: number) => ({
			id,
			conversationId,
			text: "同一轮汇报",
			timestamp: 777,
			role: "assistant",
			byTaskId: 55,
		});
		insert(db, shape(1, SOURCE));
		insert(db, shape(2, SOURCE));
		insert(db, shape(100, TARGET));
		insert(db, shape(101, TARGET));

		const first = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [1, 2],
		});
		assert.equal(first.status, "applied");
		assert.equal(first.changes, 0);
		assert.deepEqual(first.plan.moves, []);
		assert.deepEqual(first.plan.duplicates, [1, 2]);
		assert.equal(first.plan.expectedCounts.duplicates, 2);
		assert.equal(countOf(db, TARGET), 2, "目标不变");

		const second = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [1, 2],
		});
		assert.equal(second.status, "already-done");
		assert.deepEqual(second.plan.moves, []);
	} finally {
		db.close();
	}
});

test("部分重叠 → 只移动缺失部分，多重集计数正确", () => {
	const { db, dbPath } = createDb();
	try {
		for (const [id, timestamp] of [
			[2001, 901],
			[2002, 902],
			[2003, 903],
		] as const) {
			insert(db, {
				id,
				conversationId: SOURCE,
				text: "相同汇报",
				timestamp,
				role: "assistant",
				byTaskId: 7,
			});
		}
		// 目标只有其中一条（同 timestamp / byTaskId / 正文）
		insert(db, {
			id: 100,
			conversationId: TARGET,
			text: "相同汇报",
			timestamp: 901,
			role: "assistant",
			byTaskId: 7,
		});

		const result = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [2001, 2002, 2003],
		});
		assert.equal(result.status, "applied");
		assert.equal(result.changes, 2);
		assert.deepEqual(result.plan.duplicates, [2001]);
		assert.deepEqual(result.plan.moves, [2002, 2003]);
		assert.deepEqual(idsOf(db, TARGET), [100, 2002, 2003]);
		assert.deepEqual(idsOf(db, SOURCE), [2001]);
	} finally {
		db.close();
	}
});

test("源内同正文不同时间戳（周触发形状）→ 全部保留、全部移动", () => {
	const { db, dbPath } = createDb();
	try {
		for (const [index, timestamp] of [
			[4334, 1000],
			[6238, 2000],
			[6997, 3000],
		] as const) {
			insert(db, {
				id: index,
				conversationId: SOURCE,
				text: "每周复盘一次，把本周做过的和没做的分开说。",
				timestamp,
			});
		}
		const result = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [4334, 6238, 6997],
		});
		assert.equal(result.status, "applied");
		assert.equal(result.changes, 3);
		assert.deepEqual(result.plan.duplicates, [], "时间戳不同，不能按正文合并");
		assert.deepEqual(idsOf(db, TARGET), [4334, 6238, 6997]);
	} finally {
		db.close();
	}
});

test("同任务空回复重试（4338-4341 形状）→ 不按正文合并", () => {
	const { db, dbPath } = createDb();
	try {
		for (const [index, timestamp] of [
			[4338, 4100],
			[4339, 4200],
			[4340, 4300],
			[4341, 4400],
		] as const) {
			insert(db, {
				id: index,
				conversationId: SOURCE,
				text: "",
				timestamp,
				role: "assistant",
				kind: "pi.assistant",
			});
		}
		const result = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [4338, 4339, 4340, 4341],
		});
		assert.equal(result.changes, 4);
		assert.deepEqual(result.plan.duplicates, []);
	} finally {
		db.close();
	}
});

test("跨任务隔离：allowlist 外的条目不动，目标计数不变", () => {
	const { db, dbPath } = createDb();
	try {
		insert(db, { id: 1, conversationId: SOURCE, text: "本任务", timestamp: 1 });
		insert(db, { id: 2, conversationId: SOURCE, text: "本任务 2", timestamp: 2 });
		insert(db, {
			id: 3,
			conversationId: SOURCE,
			text: "别的任务",
			timestamp: 3,
			byTaskId: 999,
		});
		insert(db, { id: 100, conversationId: TARGET, text: "旧历史", timestamp: 100 });

		const result = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [1, 2],
		});
		assert.equal(result.status, "applied");
		assert.deepEqual(result.plan.moves, [1, 2]);
		assert.deepEqual(idsOf(db, SOURCE), [3], "allowlist 外条目留在源");
		assert.equal(countOf(db, TARGET), 3);
	} finally {
		db.close();
	}
});

test("dry-run：计划与 apply 一致，数据库 0 变化", () => {
	const { db, dbPath } = createDb();
	try {
		for (let index = 1; index <= 2; index += 1) {
			insert(db, { id: index, conversationId: SOURCE, text: `任务 ${index}`, timestamp: index });
		}
		const before = { source: countOf(db, SOURCE), target: countOf(db, TARGET) };
		const plan = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [1, 2],
			dryRun: true,
		});
		assert.equal(plan.status, "planned");
		assert.deepEqual(plan.plan.moves, [1, 2]);
		assert.deepEqual(
			{ source: countOf(db, SOURCE), target: countOf(db, TARGET) },
			before,
			"dry-run 不写库",
		);

		const applied = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [1, 2],
		});
		assert.deepEqual(applied.plan.moves, plan.plan.moves, "计划与最终 apply 一致");
	} finally {
		db.close();
	}
});

test("失败注入：事务中途抛错 → 回滚，计数不变；重跑成功", () => {
	const { db, dbPath, root } = createDb();
	try {
		for (let index = 1; index <= 3; index += 1) {
			insert(db, { id: index, conversationId: SOURCE, text: `任务 ${index}`, timestamp: index });
		}
		const failed = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [1, 2, 3],
			logDir: join(root, "migrations"),
			beforeCommit: () => {
				throw new Error("injected failure");
			},
		});
		assert.equal(failed.status, "failed");
		assert.match(failed.reason ?? "", /injected failure/);
		assert.equal(countOf(db, SOURCE), 3, "回滚后源计数不变");
		assert.equal(countOf(db, TARGET), 0, "回滚后目标计数不变");
		const rolledBack = db
			.prepare(
				"SELECT COUNT(*) AS count FROM entries WHERE conversation_id = ? AND json_extract(record, '$.conversationId') = ?",
			)
			.get(SOURCE, SOURCE) as { count: number };
		assert.equal(Number(rolledBack.count), 3, "回滚后列与 record 都还在源");
		const failedLog = readMergeLog(join(root, "migrations"), failed.plan.mergeId);
		assert.equal(failedLog?.status, "failed");

		const retried = runMessageMerge({
			dbPath,
			sourceConversationId: SOURCE,
			targetConversationId: TARGET,
			allowlist: [1, 2, 3],
			logDir: join(root, "migrations"),
		});
		assert.equal(retried.status, "applied");
		assert.equal(retried.changes, 3);
		assert.deepEqual(idsOf(db, TARGET), [1, 2, 3]);
		const committed = db
			.prepare(
				"SELECT COUNT(*) AS count FROM entries WHERE conversation_id = ? AND json_extract(record, '$.conversationId') = ?",
			)
			.get(TARGET, TARGET) as { count: number };
		assert.equal(Number(committed.count), 3, "重跑后列与 record 都在目标");
	} finally {
		db.close();
	}
});

test("head 非空跨源 → 计划器拒绝并给出原因", () => {
	const { db } = createDb();
	try {
		insert(db, { id: 1, conversationId: SOURCE, text: "留在源的上下文", timestamp: 1 });
		insert(db, {
			id: 2,
			conversationId: SOURCE,
			text: "要移动的条目",
			timestamp: 2,
			head: 1,
		});
		const sourceEntries = readEntries(db, SOURCE);
		assert.throws(
			() =>
				planMessageMerge({
					sourceConversationId: SOURCE,
					targetConversationId: TARGET,
					sourceEntries,
					targetEntries: [],
					allowlist: [2],
				}),
			(error: unknown) =>
				error instanceof MessageMergeError && error.code === "head_cross_source",
		);
	} finally {
		db.close();
	}
});

test("源=目标 → 直接拒绝，不自我移动", () => {
	const { db } = createDb();
	try {
		insert(db, { id: 1, conversationId: SOURCE, text: "x", timestamp: 1 });
		assert.throws(
			() =>
				planMessageMerge({
					sourceConversationId: SOURCE,
					targetConversationId: SOURCE,
					sourceEntries: readEntries(db, SOURCE),
					targetEntries: readEntries(db, SOURCE),
					allowlist: [1],
				}),
			(error: unknown) =>
				error instanceof MessageMergeError && error.code === "source_equals_target",
		);
	} finally {
		db.close();
	}
});

test("指纹：工具字段 / byTaskId / timestamp 参与，正文相同也不碰撞", () => {
	const base: StoredEntry = {
		id: 1,
		conversationId: SOURCE,
		head: null,
		record: {
			kind: "pi.user",
			model: [{ role: "user", content: "同一句", timestamp: 10 }],
			byTaskId: 5,
		},
	};
	const later = mergeFingerprint({ ...base, record: { ...base.record, model: [{ role: "user", content: "同一句", timestamp: 11 }] } });
	const otherTask = mergeFingerprint({ ...base, record: { ...base.record, byTaskId: 6 } });
	const tool = mergeFingerprint({
		...base,
		record: {
			kind: "pi.tool.result",
			model: [
				{
					role: "tool",
					content: [{ type: "toolResult", toolCallId: "c1", toolName: "read", output: "ok" }],
					timestamp: 10,
				},
			],
			byTaskId: 5,
		},
	});
	assert.notEqual(mergeFingerprint(base), later);
	assert.notEqual(mergeFingerprint(base), otherTask);
	assert.notEqual(mergeFingerprint(base), tool);
});

function readEntries(db: DatabaseSync, conversationId: number): StoredEntry[] {
	const rows = db
		.prepare(
			"SELECT id, conversation_id, head, commit_seq, record FROM entries WHERE conversation_id = ? ORDER BY id",
		)
		.all(conversationId) as Array<Record<string, unknown>>;
	return rows.map((row) => ({
		id: Number(row.id),
		conversationId: Number(row.conversation_id),
		head: row.head === null || row.head === undefined ? null : Number(row.head),
		commitSeq: Number(row.commit_seq),
		record: JSON.parse(String(row.record)),
	}));
}
