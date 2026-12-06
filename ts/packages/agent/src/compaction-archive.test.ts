/**
 * 压缩摘要归档 P0 单测（2026-12-04）。
 *
 * 覆盖方案 §「验证」P0 段：解析（含外壳剥离）、幂等、seq / 范围、
 * 500 条上限、按会话隔离、按会话删除、坏路径 fail-open。
 * 只用临时文件库，不碰 `.data`。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable";
import {
	CompactionArchiveStore,
	MAX_ROWS_PER_CONVERSATION,
	buildFtsMatchQuery,
	parseCompactionEntry,
	stripSummaryWrapper,
} from "./compaction-archive.ts";

const CTX = {} as never;

const SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

function tempDir(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "compaction-archive-"));
	return {
		dir,
		cleanup: () => {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				/* Windows 上偶发文件占用：留临时目录给系统清理 */
			}
		},
	};
}

/** 造一条最小 `pi.compaction` entry（真实结构见 entries.d.ts CompactionEntry）。 */
function compactionEntry(
	options: {
		id: number;
		conversationId: number;
		summary: string;
		head?: number;
		reason?: string;
		timestamp?: number;
		wrap?: boolean;
	} = { id: 1, conversationId: 1, summary: "摘要" },
): EntryRecord {
	const text = options.wrap === false
		? options.summary
		: `${SUMMARY_PREFIX}${options.summary}${SUMMARY_SUFFIX}`;
	return {
		id: options.id,
		conversationId: options.conversationId,
		kind: "pi.compaction",
		model: [
			{
				role: "user",
				content: [{ type: "text", text }],
				timestamp: options.timestamp ?? 1_760_000_000_000,
			},
		],
		data: { reason: options.reason ?? "threshold" },
		head: options.head,
	} as unknown as EntryRecord;
}

/** 造一条非压缩 entry（回填只筛 `pi.compaction`，它只负责推进水位）。 */
function userEntry(id: number, conversationId = 1): EntryRecord {
	return {
		id,
		conversationId,
		kind: "pi.user",
		model: [{ role: "user", content: [{ type: "text", text: `消息 ${id}` }] }],
	} as unknown as EntryRecord;
}

/**
 * 只实现回填要用的 `{ id, entries }`：游标记"上一页最后一条 id"，翻页时按它继续，
 * 不因 watermark 推进而重复过滤；同时记录每次 query，用来断言"第二次回填从 watermark+1 起扫"。
 */
function fakeConversation(id: number, entries: readonly EntryRecord[]): {
	conversation: Pick<Conversation, "id" | "entries">;
	queries: Array<{ minEntryId?: number }>;
} {
	const rows = [...entries].sort((a, b) => a.id - b.id);
	const queries: Array<{ minEntryId?: number }> = [];
	const conversation = {
		id,
		entries: async (
			query: { minEntryId?: number },
			limit: number,
			cursor?: { afterId?: number },
			_context?: unknown,
		) => {
			queries.push({ minEntryId: query.minEntryId });
			const filtered = rows.filter((entry) => entry.id >= (query.minEntryId ?? 0));
			let start = 0;
			if (cursor?.afterId !== undefined) {
				const index = filtered.findIndex((entry) => entry.id > Number(cursor.afterId));
				start = index === -1 ? filtered.length : index;
			}
			const items = filtered.slice(start, start + limit);
			const next =
				start + limit < filtered.length && items.length > 0
					? { afterId: Number(items.at(-1)?.id) }
					: undefined;
			return { items, next };
		},
	};
	return {
		conversation: conversation as unknown as Pick<Conversation, "id" | "entries">,
		queries,
	};
}


test("摘要外壳剥离：完整壳 / 无壳 / 只有半壳都保留正文", () => {
	assert.equal(stripSummaryWrapper(`${SUMMARY_PREFIX}正文${SUMMARY_SUFFIX}`), "正文");
	assert.equal(stripSummaryWrapper("裸摘要，没有被包"), "裸摘要，没有被包");
	assert.equal(stripSummaryWrapper(`${SUMMARY_PREFIX}只有前缀`), "只有前缀");
	assert.equal(stripSummaryWrapper(`只有后缀${SUMMARY_SUFFIX}`), "只有后缀");
});

test("解析：kind 不对 / 空正文返回 null；reason 与 head 落到字段", () => {
	assert.equal(parseCompactionEntry({ ...compactionEntry(), kind: "pi.user" } as EntryRecord), null);
	const noModel = { ...compactionEntry(), model: undefined } as unknown as EntryRecord;
	assert.equal(parseCompactionEntry(noModel), null);

	const parsed = parseCompactionEntry(compactionEntry({ id: 3, conversationId: 1, summary: "压缩后的摘要", head: 9, reason: "manual", timestamp: 1234 }));
	assert.ok(parsed);
	assert.equal(parsed.summary, "压缩后的摘要");
	assert.equal(parsed.reason, "manual");
	assert.equal(parsed.firstKeptEntryId, 9);
	assert.equal(parsed.createdAt, 1234);
});

test("归档：幂等、seq 递增、from 接上一份 head、range 字段完整", () => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		const first = store.archiveEntry(compactionEntry({ id: 10, conversationId: 1, summary: "第一份", head: 8 }));
		assert.equal(first.inserted, true);
		assert.equal(first.seq, 1);

		// 同一条再写一次：不新增行
		const again = store.archiveEntry(compactionEntry({ id: 10, conversationId: 1, summary: "第一份", head: 8 }));
		assert.equal(again.inserted, false);
		assert.equal(store.countOf(1), 1);

		const second = store.archiveEntry(compactionEntry({ id: 20, conversationId: 1, summary: "第二份", head: 18 }));
		assert.equal(second.inserted, true);
		assert.equal(second.seq, 2);

		const rows = store.listByConversation(1);
		assert.equal(rows.length, 2);
		assert.deepEqual(rows.map((row) => row.summary), ["第一份", "第二份"]);
		assert.equal(rows[0]?.fromEntryId, null, "第一份从会话开头开始");
		assert.equal(rows[0]?.firstKeptEntryId, 8);
		assert.equal(rows[1]?.fromEntryId, 8, "第二份接着第一份的 head");
		assert.equal(rows[1]?.firstKeptEntryId, 18);
		assert.equal(rows[1]?.reason, "threshold");
	} finally {
		store.close();
		cleanup();
	}
});

test("上限：单会话超过 500 条后删最旧，seq 保持递增", () => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		const total = MAX_ROWS_PER_CONVERSATION + 3;
		for (let index = 0; index < total; index += 1) {
			store.archiveEntry(compactionEntry({ id: index + 1, conversationId: 7, summary: `第${index + 1}份`, head: index }));
		}
		assert.equal(store.countOf(7), MAX_ROWS_PER_CONVERSATION);
		const rows = store.listByConversation(7);
		assert.equal(rows[0]?.seq, 4, "最旧的 3 条被删");
		assert.equal(rows[0]?.summary, "第4份");
		assert.equal(rows.at(-1)?.seq, total);
	} finally {
		store.close();
		cleanup();
	}
});

test("按会话隔离：两个会话互不影响，删除只清指定会话", () => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		store.archiveEntry(compactionEntry({ id: 1, conversationId: 1, summary: "会话一" }));
		store.archiveEntry(compactionEntry({ id: 2, conversationId: 2, summary: "会话二" }));
		assert.equal(store.countOf(1), 1);
		assert.equal(store.countOf(2), 1);

		const deleted = store.deleteByConversationIds([1]);
		assert.equal(deleted, 1);
		assert.equal(store.countOf(1), 0);
		assert.equal(store.countOf(2), 1, "别的会话不受牵连");
		assert.equal(store.watermarkOf(1), 0, "水位一起清");
	} finally {
		store.close();
		cleanup();
	}
});

test("坏路径 fail-open：构造抛错，调用方 catch 后整块不启用", () => {
	const { dir, cleanup } = tempDir();
	try {
		const blocker = join(dir, "not-a-dir");
		writeFileSync(blocker, "x");
		assert.throws(() => new CompactionArchiveStore(join(blocker, "archive.sqlite")));
	} finally {
		cleanup();
	}
});

/** 6 条原始 entry，其中 id=2、5 是压缩条目：回填/乱序/失败重试三条用例共用。 */
function sixEntries(): EntryRecord[] {
	return [
		userEntry(1),
		compactionEntry({ id: 2, conversationId: 1, summary: "第一次", head: 1 }),
		userEntry(3),
		userEntry(4),
		compactionEntry({ id: 5, conversationId: 1, summary: "第二次", head: 3 }),
		userEntry(6),
	];
}

test("回填：两条压缩条目都归档，seq/from 按历史顺序，水位推到 6 且二次回填 no-op", async () => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		const { conversation, queries } = fakeConversation(1, sixEntries());
		const first = await store.backfillConversation(conversation, CTX);
		assert.equal(first.scanned, 6);
		assert.equal(first.archived, 2);
		assert.equal(first.skipped, 0);
		assert.equal(first.failed, 0);
		assert.equal(first.truncated, false);
		assert.equal(first.watermark, 6);

		const rows = store.listByConversation(1);
		assert.deepEqual(rows.map((row) => row.entryId), [2, 5]);
		assert.deepEqual(rows.map((row) => row.seq), [1, 2]);
		assert.deepEqual(rows.map((row) => row.fromEntryId), [null, 1], "第二份接第一份的 head");
		assert.deepEqual(rows.map((row) => row.firstKeptEntryId), [1, 3]);

		const second = await store.backfillConversation(conversation, CTX);
		assert.equal(second.scanned, 0, "已到末尾，没有新条目");
		assert.equal(second.archived, 0);
		assert.equal(second.watermark, 6, "水位不回退");
		assert.equal(queries.at(-1)?.minEntryId, 7, "第二次从 watermark+1 起扫");
		assert.equal(store.countOf(1), 2, "没有重复行");
	} finally {
		store.close();
		cleanup();
	}
});

test("回填乱序：实时先归档 entry 5，回填补 entry 2 后按 entry_id 重排 seq/from", async () => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		// 模拟实时订阅：新条目 entry 5 先落库，seq=1、from=null。
		store.archiveEntry(compactionEntry({ id: 5, conversationId: 1, summary: "第二次", head: 3 }));
		assert.equal(store.listByConversation(1)[0]?.seq, 1);

		const { conversation } = fakeConversation(1, sixEntries());
		const result = await store.backfillConversation(conversation, CTX);
		assert.equal(result.archived, 1);
		assert.equal(result.skipped, 1, "entry 5 命中幂等键");
		assert.equal(result.watermark, 6);

		const rows = store.listByConversation(1);
		assert.deepEqual(rows.map((row) => row.entryId), [2, 5], "按 entry_id 排序");
		assert.deepEqual(rows.map((row) => row.seq), [1, 2], "旧条目重排到前面");
		assert.deepEqual(rows.map((row) => row.fromEntryId), [null, 1], "from 跟着重排");
		assert.equal(rows[1]?.fromEntryId, rows[0]?.firstKeptEntryId);
	} finally {
		store.close();
		cleanup();
	}
});

test("回填失败：水位停在失败条目前一条，恢复后重试能补齐", async () => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		const { conversation } = fakeConversation(1, sixEntries());
		let failOnId2 = true;
		const realArchiveEntry = store.archiveEntry.bind(store);
		const patched = store as unknown as { archiveEntry: typeof store.archiveEntry };
		patched.archiveEntry = (entry, options) => {
			if (failOnId2 && Number(entry.id) === 2) throw new Error("模拟写库失败");
			return realArchiveEntry(entry, options);
		};

		const first = await store.backfillConversation(conversation, CTX);
		assert.equal(first.scanned, 2, "扫到 entry 2 就停");
		assert.equal(first.archived, 0);
		assert.equal(first.failed, 1);
		assert.equal(first.watermark, 1, "水位停在失败条目前一条");
		assert.equal(store.watermarkOf(1), 1, "水位已落库");
		assert.equal(store.countOf(1), 0);

		// 恢复原方法后从同一个水位再回填：失败条目会被重试。
		failOnId2 = false;
		delete (patched as { archiveEntry?: unknown }).archiveEntry;
		const second = await store.backfillConversation(conversation, CTX);
		assert.equal(second.archived, 2);
		assert.equal(second.failed, 0);
		assert.equal(second.watermark, 6);
		assert.equal(store.watermarkOf(1), 6);
		assert.deepEqual(store.listByConversation(1).map((row) => row.entryId), [2, 5]);
	} finally {
		store.close();
		cleanup();
	}
});

test("500 条上限与重排共存：补旧条目后它自己被淘汰，seq 仍唯一且连续", async () => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		// 实时路径先灌满：entry 2..501 → seq 1..500。
		for (let id = 2; id <= MAX_ROWS_PER_CONVERSATION + 1; id += 1) {
			store.archiveEntry(compactionEntry({ id, conversationId: 9, summary: `第${id}份`, head: id - 1 }));
		}
		assert.equal(store.countOf(9), MAX_ROWS_PER_CONVERSATION);

		// 隔离夹具：只回填更旧的 entry 1（插入后超上限 → 按 entry_id 删掉它自己 → 重排）。
		const { conversation } = fakeConversation(9, [
			compactionEntry({ id: 1, conversationId: 9, summary: "第1份", head: 0 }),
		]);
		const result = await store.backfillConversation(conversation, CTX);
		assert.equal(result.archived, 1, "插入成功，但随即被 trim 淘汰");
		assert.equal(result.watermark, 1);

		const rows = store.listByConversation(9);
		assert.equal(rows.length, MAX_ROWS_PER_CONVERSATION);
		assert.equal(new Set(rows.map((row) => row.seq)).size, MAX_ROWS_PER_CONVERSATION, "seq 不重复");
		assert.deepEqual(
			rows.map((row) => row.seq),
			Array.from({ length: MAX_ROWS_PER_CONVERSATION }, (_, index) => index + 1),
			"seq 连续 1..N",
		);
		assert.equal(rows.some((row) => row.entryId === 1), false, "旧条目不在保留集合里");
		assert.equal(rows[0]?.entryId, 2, "保留窗口从 entry 2 起");
		assert.equal(rows[0]?.fromEntryId, null);
		assert.equal(rows.at(-1)?.entryId, MAX_ROWS_PER_CONVERSATION + 1);
		assert.equal(rows.at(-1)?.fromEntryId, rows.at(-2)?.firstKeptEntryId);
	} finally {
		store.close();
		cleanup();
	}
});

test("上限：整段历史重扫时补旧条目不会挤掉较新的行，保留最新 500 条", async () => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		// 实时路径先落 entry 2..501（正是"最新 500 条"），watermark 还是 0（没回填过）。
		for (let id = 2; id <= MAX_ROWS_PER_CONVERSATION + 1; id += 1) {
			store.archiveEntry(compactionEntry({ id, conversationId: 3, summary: `第${id}份`, head: id - 1 }));
		}
		assert.equal(store.countOf(3), MAX_ROWS_PER_CONVERSATION);

		// 整段历史 1..501 重扫：entry 1 是更旧的一条（durable entry id 从 1 起，
		// 用 1 代替任务描述里的 0，分页 minEntryId=1 才能扫到）。
		const entries: EntryRecord[] = [];
		for (let id = 1; id <= MAX_ROWS_PER_CONVERSATION + 1; id += 1) {
			entries.push(compactionEntry({ id, conversationId: 3, summary: `第${id}份`, head: id - 1 }));
		}
		const { conversation } = fakeConversation(3, entries);
		const result = await store.backfillConversation(conversation, CTX);
		assert.equal(result.archived, 1, "只有 entry 1 是新插入的，其余命中幂等键");
		assert.equal(result.skipped, MAX_ROWS_PER_CONVERSATION);
		assert.equal(result.watermark, MAX_ROWS_PER_CONVERSATION + 1);

		const rows = store.listByConversation(3);
		assert.equal(rows.length, MAX_ROWS_PER_CONVERSATION);
		assert.equal(rows.some((row) => row.entryId === 1), false, "更旧的 entry 1 不在库里");
		assert.deepEqual(
			rows.map((row) => row.entryId),
			Array.from({ length: MAX_ROWS_PER_CONVERSATION }, (_, index) => index + 2),
			"保留的正是 entry 2..501",
		);
		assert.deepEqual(
			rows.map((row) => row.seq),
			Array.from({ length: MAX_ROWS_PER_CONVERSATION }, (_, index) => index + 1),
			"seq 连续 1..500",
		);
		assert.equal(rows[0]?.fromEntryId, null);
	} finally {
		store.close();
		cleanup();
	}
});

/* ────────────────────────────────────────────────────────────────────────────
 * P1 检索（2026-12-05）：FTS5 trigram 词项、命中、无命中回落、跨会话隔离、
 * invalidated_at 过滤、<3 字 LIKE 回落。
 * ──────────────────────────────────────────────────────────────────────────── */

test("FTS 词项：中文取重叠 3-gram、英文取 ≥3 字符词、OR 连接、最多 24 项", () => {
	assert.equal(buildFtsMatchQuery("压缩摘要"), '"压缩摘" OR "缩摘要"');
	assert.equal(buildFtsMatchQuery("EADDRINUSE error"), '"eaddrinuse" OR "error"');
	assert.equal(buildFtsMatchQuery("ab 端"), null, "全 <3 字没有可用词项");
	const many = Array.from({ length: 40 }, (_, index) => `word${index}`).join(" ");
	const built = buildFtsMatchQuery(many);
	assert.ok(built);
	assert.equal(built.split(" OR ").length, 24, "词项上限 24");
});

/** 检索用例共用：会话 1 三份摘要（第 1、3 份含端口/报错），会话 2 一份同关键词摘要。 */
function seededStore(): { dir: string; cleanup: () => void; store: CompactionArchiveStore } {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	store.archiveEntry(
		compactionEntry({
			id: 1,
			conversationId: 1,
			summary: "第一份：端口改成 8120，改了 compaction-settings.ts，报错 EADDRINUSE",
			head: 0,
		}),
	);
	store.archiveEntry(
		compactionEntry({ id: 2, conversationId: 1, summary: "第二份：只是普通聊天记录", head: 1 }),
	);
	store.archiveEntry(
		compactionEntry({ id: 3, conversationId: 1, summary: "第三份：端口是 9000", head: 2 }),
	);
	store.archiveEntry(
		compactionEntry({ id: 4, conversationId: 2, summary: "别的会话：EADDRINUSE", head: 0 }),
	);
	return { dir, cleanup, store };
}

test("检索：英文关键词走 FTS 命中，只回本会话且 matched=true", () => {
	const { cleanup, store } = seededStore();
	try {
		const hits = store.search(1, "EADDRINUSE", 5);
		assert.equal(hits.length, 1);
		assert.equal(hits[0]?.seq, 1);
		assert.equal(hits[0]?.matched, true);
		assert.match(hits[0]?.summary ?? "", /EADDRINUSE/);
	} finally {
		store.close();
		cleanup();
	}
});

test("检索：中文 3-gram 命中（≥3 字走 FTS）", () => {
	const { cleanup, store } = seededStore();
	try {
		const hits = store.search(1, "端口改", 5);
		assert.equal(hits.length, 1);
		assert.equal(hits[0]?.seq, 1, "只有第一份含「端口改」");
		assert.equal(hits[0]?.matched, true);
	} finally {
		store.close();
		cleanup();
	}
});

test("检索：FTS 按 3-gram 词项 OR 命中（精确子串不在也能中）", (t) => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		if (!store.ftsAvailable) {
			t.skip("本机 SQLite 没有 FTS5 trigram，只走 LIKE 回落");
			return;
		}
		// 「端口改」与「口改成」两个 3-gram 都有，但整串「端口改成」不在正文里：
		// FTS 的 OR 词项能中，LIKE '%端口改成%' 不会中——这条用例专门守 trigram 路径。
		store.archiveEntry(
			compactionEntry({ id: 1, conversationId: 1, summary: "端口改写；接口改成异步", head: 0 }),
		);
		const hits = store.search(1, "端口改成", 5);
		assert.equal(hits.length, 1);
		assert.equal(hits[0]?.matched, true);
	} finally {
		store.close();
		cleanup();
	}
});

test("检索：<3 字回落 LIKE，按 seq 降序、limit 生效", () => {
	const { cleanup, store } = seededStore();
	try {
		const hits = store.search(1, "端口", 1);
		assert.equal(hits.length, 1);
		assert.equal(hits[0]?.seq, 3, "最近一份优先");
		assert.equal(hits[0]?.matched, true);

		const all = store.search(1, "端口", 5);
		assert.deepEqual(all.map((hit) => hit.seq), [3, 1], "seq 降序");
	} finally {
		store.close();
		cleanup();
	}
});

test("检索：没有关键词命中返回最近 limit 条，matched=false", () => {
	const { cleanup, store } = seededStore();
	try {
		const hits = store.search(1, "zzzznothing", 2);
		assert.deepEqual(hits.map((hit) => hit.seq), [3, 2], "最近两份，seq 降序");
		assert.ok(hits.every((hit) => hit.matched === false));
	} finally {
		store.close();
		cleanup();
	}
});

test("检索：跨会话隔离，查不到别的会话", () => {
	const { cleanup, store } = seededStore();
	try {
		assert.deepEqual(store.search(1, "EADDRINUSE", 5).map((hit) => hit.seq), [1]);
		assert.deepEqual(store.search(2, "EADDRINUSE", 5).map((hit) => hit.seq), [1]);
		// 会话 2 无关键词命中时只回自己的最近行（seq=1），不串会话 1。
		assert.deepEqual(store.search(2, "zzzznothing", 5).map((hit) => hit.seq), [1]);
	} finally {
		store.close();
		cleanup();
	}
});

test("检索：invalidated_at 非空的行不返回（命中与回落都过滤）", () => {
	const { dir, cleanup, store } = seededStore();
	const path = join(dir, "archive.sqlite");
	try {
		const side = new DatabaseSync(path);
		side.prepare("UPDATE compaction_archives SET invalidated_at = ? WHERE conversation_id = 1 AND seq = 1").run(Date.now());
		side.close();

		const hits = store.search(1, "EADDRINUSE", 5);
		assert.equal(hits.some((hit) => hit.seq === 1), false, "失效行不复活");
		assert.ok(hits.every((hit) => hit.matched === false), "只剩兜底的最近行，不算命中");
		assert.deepEqual(hits.map((hit) => hit.seq), [3, 2], "最近回落跳过失效行");
		const recent = store.search(1, "zzzznothing", 5);
		assert.deepEqual(recent.map((hit) => hit.seq), [3, 2], "最近回落也跳过失效行");
		const rows = store.listByConversation(1);
		assert.notEqual(rows.find((row) => row.seq === 1)?.invalidatedAt, null, "失效位确实落库");
	} finally {
		store.close();
		cleanup();
	}
});

/** 编辑失效用例共用：会话 1 三段连续区间 [开头,5) / [5,10) / [10,15)。 */
function invalidationStore(): { cleanup: () => void; store: CompactionArchiveStore } {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	store.archiveEntry(
		compactionEntry({ id: 10, conversationId: 1, summary: "第一段：报错 EADDRINUSE", head: 5 }),
	);
	store.archiveEntry(
		compactionEntry({ id: 20, conversationId: 1, summary: "第二段：普通内容", head: 10 }),
	);
	store.archiveEntry(
		compactionEntry({ id: 30, conversationId: 1, summary: "第三段：普通内容", head: 15 }),
	);
	return { cleanup, store };
}

test("编辑失效：target 落在 [from, first_kept) 内失效，右界 first_kept 不含", () => {
	const { cleanup, store } = invalidationStore();
	try {
		const at = 1_760_000_000_000;
		assert.equal(store.invalidateByTargets(1, [5], at), 1, "5 属于第二段 [5,10)");
		const afterFirst = store.listByConversation(1);
		assert.equal(afterFirst[0]?.invalidatedAt, null, "第一段右界是 5，target=5 不失效");
		assert.equal(afterFirst[1]?.invalidatedAt, at);
		assert.equal(afterFirst[2]?.invalidatedAt, null);

		assert.equal(store.invalidateByTargets(1, [10], at), 1, "10 属于第三段 [10,15)");
		const afterSecond = store.listByConversation(1);
		assert.equal(afterSecond[1]?.invalidatedAt, at, "已失效行不变");
		assert.equal(afterSecond[2]?.invalidatedAt, at);
		assert.equal(store.search(1, "EADDRINUSE", 5).some((hit) => hit.seq === 1), true, "未失效段仍可检索");
	} finally {
		store.close();
		cleanup();
	}
});

test("编辑失效：范围内命中、左界外不命中、失效后检索过滤", () => {
	const { cleanup, store } = invalidationStore();
	try {
		assert.equal(store.invalidateByTargets(1, [3]), 1, "3 落在第一段 [开头,5)");
		const rows = store.listByConversation(1);
		assert.notEqual(rows[0]?.invalidatedAt, null, "第一段含 3，失效");
		assert.equal(rows[1]?.invalidatedAt, null, "第二段 from=5 > 3，不失效");

		const hits = store.search(1, "EADDRINUSE", 5);
		assert.equal(hits.some((hit) => hit.summary.includes("EADDRINUSE") && hit.matched), false, "失效段不复活");
		assert.ok(hits.every((hit) => hit.matched === false), "只剩兜底");
	} finally {
		store.close();
		cleanup();
	}
});

test("编辑失效：多个 target 去重、连续后缀每段都失效、重复调用幂等", () => {
	const { cleanup, store } = invalidationStore();
	try {
		const at = 1_760_000_111_000;
		assert.equal(store.invalidateByTargets(1, [6, 6, 12], at), 2, "重复 6 只算一次；6、12 各一段");
		const rows = store.listByConversation(1);
		assert.equal(rows[0]?.invalidatedAt, null, "第一段不在后缀里");
		assert.equal(rows[1]?.invalidatedAt, at);
		assert.equal(rows[2]?.invalidatedAt, at);

		assert.equal(store.invalidateByTargets(1, [6, 12], at + 5_000), 0, "已失效不再计数");
		const again = store.listByConversation(1);
		assert.equal(again[1]?.invalidatedAt, at, "时间戳不被重复调用改写");
		assert.equal(again[2]?.invalidatedAt, at);
	} finally {
		store.close();
		cleanup();
	}
});

test("编辑失效：连续后缀跨多段时每段都失效（不只看最小 target）", () => {
	const { cleanup, store } = invalidationStore();
	try {
		assert.equal(store.invalidateByTargets(1, [6, 7, 12, 13]), 2, "6/7 在第二段，12/13 在第三段");
		const rows = store.listByConversation(1);
		assert.equal(rows[0]?.invalidatedAt, null);
		assert.notEqual(rows[1]?.invalidatedAt, null);
		assert.notEqual(rows[2]?.invalidatedAt, null);
	} finally {
		store.close();
		cleanup();
	}
});

test("编辑失效：只动指定会话", () => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		store.archiveEntry(compactionEntry({ id: 1, conversationId: 1, summary: "会话一", head: 5 }));
		store.archiveEntry(compactionEntry({ id: 2, conversationId: 2, summary: "会话二", head: 5 }));
		assert.equal(store.invalidateByTargets(1, [3]), 1);
		assert.notEqual(store.listByConversation(1)[0]?.invalidatedAt, null);
		assert.equal(store.listByConversation(2)[0]?.invalidatedAt, null, "别的会话不受牵连");
	} finally {
		store.close();
		cleanup();
	}
});


/* ────────────────────────────────────────────────────────────────────────────
 * FTS 不可用回落（2026-12-05 正确性补测）：索引表被删 / MATCH 抛错时，
 * 检索必须走 LIKE 回落，功能不消失（方案「风险与未决 · FTS5 可用性」）。
 * ──────────────────────────────────────────────────────────────────────────── */

test("检索：FTS 索引表被删后回落到 LIKE，仍命中且不抛", () => {
	const { dir, cleanup } = tempDir();
	const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
	try {
		store.archiveEntry(
			compactionEntry({
				id: 1,
				conversationId: 1,
				summary: "第一份：报错 EADDRINUSE，端口改成 8120",
				head: 0,
			}),
		);
		store.archiveEntry(
			compactionEntry({ id: 2, conversationId: 1, summary: "第二份：普通聊天记录", head: 1 }),
		);
		assert.equal(store.search(1, "EADDRINUSE", 5)[0]?.seq, 1, "删表前 FTS 能命中");

		// 模拟老 SQLite / 索引损坏：把 FTS 镜像表删掉，store 手里的连接照样能读主表。
		const side = new DatabaseSync(join(dir, "archive.sqlite"));
		try {
			side.exec("DROP TABLE compaction_archives_fts");
		} finally {
			side.close();
		}

		let hits: ReturnType<CompactionArchiveStore["search"]> = [];
		assert.doesNotThrow(() => {
			hits = store.search(1, "EADDRINUSE", 5);
		}, "FTS 表不在时检索不得抛错");
		assert.equal(hits.length, 1, "回落 LIKE 仍命中同一行");
		assert.equal(hits[0]?.seq, 1);
		assert.equal(hits[0]?.matched, true);
		assert.match(hits[0]?.summary ?? "", /EADDRINUSE/);

		const miss = store.search(1, "zzz-not-present", 5);
		assert.equal(miss.length, 2, "无关键词命中仍回落最近 2 条");
		assert.equal(miss.every((hit) => hit.matched === false), true);
	} finally {
		store.close();
		cleanup();
	}
});
