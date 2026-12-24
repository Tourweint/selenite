import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
	FeedStore,
	decodeFeedCursor,
	encodeFeedCursor,
	feedItemView,
	type FeedRow,
} from "./feed-store.ts";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function newStore(): { store: FeedStore; root: string } {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-store-"));
	return { store: new FeedStore(join(root, "feed.sqlite")), root };
}

function insertBasic(
	store: FeedStore,
	overrides: Partial<Parameters<FeedStore["insertItem"]>[0]> & { dedupeKey: string },
): string {
	const id = store.insertItem(
		{
			kind: "memory",
			category: null,
			title: "默认标题",
			summary: "默认摘要",
			reason: "默认理由",
			tags: ["记忆"],
			link: null,
			sourceRef: overrides.dedupeKey,
			publishedAt: "2026-12-16T00:00:00.000Z",
			rankScore: 0.5,
			generator: "local",
			...overrides,
			sourceName: overrides.sourceName ?? null,
		},
		"2026-12-17T00:00:00.000Z",
	);
	assert.ok(id, "应插入成功");
	return id!;
}

test("存储：新库建表、uuid 对外 id、重复 dedupe_key 不重复入库且不覆盖反馈", () => {
	const { store } = newStore();
	const id = insertBasic(store, {
		dedupeKey: "memory:m1",
		title: "第一张",
		summary: "摘要一",
		reason: "理由一",
		tags: ["偏好", "咖啡"],
		rankScore: 0.9,
	});
	assert.match(id, UUID_V4);
	assert.equal(store.insertItem(
			{
				kind: "memory",
				category: null,
				dedupeKey: "memory:m1",
				title: "覆盖尝试",
			summary: "不应覆盖",
			reason: "不应覆盖",
			tags: [],
			link: null,
			sourceRef: "memory:m1",
			sourceName: null,
			publishedAt: "2026-12-16T00:00:00.000Z",
			rankScore: 0.99,
			generator: "llm",
		},
		"2026-12-17T01:00:00.000Z",
	), null, "同 dedupe_key 第二次应被唯一约束挡掉");

	store.setFeedback(id, "like", "2026-12-17T02:00:00.000Z");
	const again = store.insertItem(
			{
				kind: "memory",
				category: null,
				dedupeKey: "memory:m1",
				title: "再次尝试",
			summary: "x",
			reason: "y",
			tags: [],
			link: null,
			sourceRef: "memory:m1",
			sourceName: null,
			publishedAt: "2026-12-16T00:00:00.000Z",
			rankScore: 0.99,
			generator: "llm",
		},
		"2026-12-17T03:00:00.000Z",
	);
	assert.equal(again, null);
	assert.equal(store.countAll(), 1);
	const row = store.getById(id)!;
	assert.equal(row.title, "第一张");
	assert.equal(row.feedback, "like");
	assert.equal(row.generator, "local");
	const view = feedItemView(row);
	assert.equal(view.id, id);
	assert.deepEqual(view.tags, ["偏好", "咖啡"]);
	assert.equal(view.feedback, "like");
	assert.equal(view.read, false);
	assert.equal(view.generator, "local");
});

test("存储：旧库缺列补列后不丢旧数据，且新列可读写", () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-migrate-"));
	const path = join(root, "feed.sqlite");
	const old = new DatabaseSync(path);
	old.exec(`
		CREATE TABLE feed_items (
			id TEXT PRIMARY KEY,
			dedupe_key TEXT NOT NULL UNIQUE,
			title TEXT NOT NULL,
			summary TEXT NOT NULL,
			reason TEXT NOT NULL,
			published_at TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE feed_news_cache (
			item_id TEXT PRIMARY KEY,
			title TEXT NOT NULL
		);
	`);
	old.prepare(
		`INSERT INTO feed_items (id, dedupe_key, title, summary, reason, published_at, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
	).run(
		"11111111-1111-4111-8111-111111111111",
		"memory:old",
		"旧卡片",
		"旧摘要",
		"旧理由",
		"2026-12-01T00:00:00.000Z",
		"2026-12-01T00:00:00.000Z",
	);
	old.prepare(`INSERT INTO feed_news_cache (item_id, title) VALUES (?, ?)`).run(
		"old-item",
		"旧资讯",
	);
	old.close();

	const store = new FeedStore(path);
	const columns = (
		new DatabaseSync(path).prepare(`PRAGMA table_info(feed_items)`).all() as Array<{
			name?: string;
		}>
	).map((column) => String(column.name));
	for (const name of ["kind", "tags_json", "category", "link", "source_ref", "rank_score", "generator", "feedback", "feedback_at", "read_at", "updated_at"]) {
		assert.ok(columns.includes(name), `补列应包含 ${name}`);
	}
	const row = store.getById("11111111-1111-4111-8111-111111111111")!;
	assert.equal(row.title, "旧卡片", "旧数据不能丢");
	assert.equal(row.kind, "memory");
	assert.deepEqual(feedItemView(row).tags, []);

	store.markRead(row.id, "2026-12-17T00:00:00.000Z");
	assert.equal(store.getById(row.id)!.read_at, "2026-12-17T00:00:00.000Z");

	const inserted = insertBasic(store, { dedupeKey: "memory:new", title: "新卡片" });
	assert.match(inserted, UUID_V4);
	assert.equal(store.countAll(), 2);

	const oldNews = store.readNewsCache("1970-01-01T00:00:00.000Z");
	assert.equal(oldNews.length, 1);
	assert.equal(oldNews[0]!.item_id, "old-item");
});

test("存储：sourceName 写入读取；旧行空值返回 null，非资讯为空", () => {
	const { store } = newStore();
	const longName = "TechCrunch：AI（RSS 与官方博客聚合来源完整名称）";
	const newsId = insertBasic(store, {
		dedupeKey: "news:aihot:src",
		kind: "news",
		sourceRef: "aihot:src",
		sourceName: longName,
	});
	const row = store.getById(newsId)!;
	assert.equal(row.source_name, longName);
	assert.equal(feedItemView(row).sourceName, longName);
	const memId = insertBasic(store, { dedupeKey: "memory:no-src" });
	assert.equal(store.getById(memId)!.source_name, null);
	assert.equal(feedItemView(store.getById(memId)!).sourceName, null);
});

test("存储：category 写入读取；仅资讯暴露 category，非资讯 / 空值返回 null", () => {
	const { store } = newStore();
	const newsId = insertBasic(store, {
		dedupeKey: "news:aihot:cat",
		kind: "news",
		sourceRef: "aihot:cat",
		category: "ai-models",
	});
	const row = store.getById(newsId)!;
	assert.equal(row.category, "ai-models");
	assert.equal(feedItemView(row).category, "ai-models");

	const blankId = insertBasic(store, {
		dedupeKey: "news:aihot:blank-cat",
		kind: "news",
		sourceRef: "aihot:blank-cat",
		category: "   ",
	});
	assert.equal(feedItemView(store.getById(blankId)!).category, null, "空白分类按 null");

	const memId = insertBasic(store, {
		dedupeKey: "memory:no-cat",
		category: "industry",
	});
	assert.equal(feedItemView(store.getById(memId)!).category, null, "非资讯不暴露 category");
});

test("存储：旧库补 category 列并从 feed_news_cache 回填资讯分类（无缓存 / 空值安全、不覆盖、幂等）", () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-cat-backfill-"));
	const path = join(root, "feed.sqlite");
	const old = new DatabaseSync(path);
	old.exec(`
		CREATE TABLE feed_items (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			dedupe_key TEXT NOT NULL UNIQUE,
			title TEXT NOT NULL,
			summary TEXT NOT NULL,
			reason TEXT NOT NULL,
			tags_json TEXT NOT NULL DEFAULT '[]',
			link TEXT,
			source_ref TEXT,
			source_name TEXT,
			published_at TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			rank_score REAL NOT NULL DEFAULT 0,
			generator TEXT NOT NULL DEFAULT 'local',
			feedback TEXT,
			feedback_at TEXT,
			read_at TEXT
		);
		CREATE TABLE feed_news_cache (
			item_id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			source_name TEXT,
			category TEXT,
			fetched_at TEXT NOT NULL
		);
	`);
	const insertOld = old.prepare(`
		INSERT INTO feed_items
			(id, kind, dedupe_key, title, summary, reason, source_ref, published_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, '', '', ?, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')
	`);
	insertOld.run("11111111-1111-4111-8111-111111111111", "news", "news:aihot:a1", "有缓存", "aihot:a1");
	insertOld.run("22222222-2222-4222-8222-222222222222", "news", "news:aihot:missing", "无缓存", "aihot:missing");
	insertOld.run("33333333-3333-4333-8333-333333333333", "news", "news:aihot:blank", "缓存空分类", "aihot:blank");
	insertOld.run("44444444-4444-4444-8444-444444444444", "memory", "memory:plain", "非资讯", "aihot:a1");
	const insertCache = old.prepare(
		`INSERT INTO feed_news_cache (item_id, title, source_name, category, fetched_at)
		 VALUES (?, ?, ?, ?, '2026-12-16T00:00:00.000Z')`,
	);
	insertCache.run("a1", "资讯一", "机器之心", "ai-models");
	insertCache.run("blank", "资讯三", "来源三", "   ");
	old.close();

	const store = new FeedStore(path);
	assert.equal(store.getById("11111111-1111-4111-8111-111111111111")!.category, "ai-models");
	assert.equal(
		feedItemView(store.getById("11111111-1111-4111-8111-111111111111")!).category,
		"ai-models",
	);
	assert.equal(store.getById("22222222-2222-4222-8222-222222222222")!.category, null, "无缓存行保持 NULL");
	assert.equal(store.getById("33333333-3333-4333-8333-333333333333")!.category, null, "缓存空分类不写入");
	assert.equal(store.getById("44444444-4444-4444-8444-444444444444")!.category, null, "非资讯不写");

	// 已有显式 category 不被回填覆盖；重复打开幂等
	const explicitId = insertBasic(store, {
		dedupeKey: "news:aihot:a1b",
		kind: "news",
		sourceRef: "aihot:a1",
		category: "tip",
	});
	store.close();
	const reopened = new FeedStore(path);
	assert.equal(reopened.getById(explicitId)!.category, "tip");
	assert.equal(reopened.getById("11111111-1111-4111-8111-111111111111")!.category, "ai-models");
	reopened.close();
});

test("存储：旧库补 source_name 列并从 feed_news_cache 回填完整来源名（无缓存 / 空名安全、幂等）", () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-backfill-"));
	const path = join(root, "feed.sqlite");
	const old = new DatabaseSync(path);
	old.exec(`
		CREATE TABLE feed_items (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			dedupe_key TEXT NOT NULL UNIQUE,
			title TEXT NOT NULL,
			summary TEXT NOT NULL,
			reason TEXT NOT NULL,
			tags_json TEXT NOT NULL DEFAULT '[]',
			link TEXT,
			source_ref TEXT,
			published_at TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			rank_score REAL NOT NULL DEFAULT 0,
			generator TEXT NOT NULL DEFAULT 'local',
			feedback TEXT,
			feedback_at TEXT,
			read_at TEXT
		);
		CREATE TABLE feed_news_cache (
			item_id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			source_name TEXT,
			fetched_at TEXT NOT NULL
		);
	`);
	const insertOld = old.prepare(`
		INSERT INTO feed_items
			(id, kind, dedupe_key, title, summary, reason, source_ref, published_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, '', '', ?, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')
	`);
	const fullName = "TechCrunch：AI（RSS 与官方博客聚合来源完整名称）";
	insertOld.run("11111111-1111-4111-8111-111111111111", "news", "news:aihot:a1", "有缓存", "aihot:a1");
	insertOld.run("22222222-2222-4222-8222-222222222222", "news", "news:aihot:missing", "无缓存", "aihot:missing");
	insertOld.run("33333333-3333-4333-8333-333333333333", "news", "news:aihot:blank", "缓存空名", "aihot:blank");
	insertOld.run("44444444-4444-4444-8444-444444444444", "memory", "memory:plain", "非资讯", "memory:plain");
	const insertCache = old.prepare(
		`INSERT INTO feed_news_cache (item_id, title, source_name, fetched_at)
		 VALUES (?, ?, ?, '2026-12-16T00:00:00.000Z')`,
	);
	insertCache.run("a1", "资讯一", fullName);
	insertCache.run("blank", "资讯三", "   ");
	old.close();

	const store = new FeedStore(path);
	assert.equal(store.getById("11111111-1111-4111-8111-111111111111")!.source_name, fullName);
	assert.equal(
		feedItemView(store.getById("11111111-1111-4111-8111-111111111111")!).sourceName,
		fullName,
	);
	assert.equal(store.getById("22222222-2222-4222-8222-222222222222")!.source_name, null, "无缓存行保持 NULL");
	assert.equal(store.getById("33333333-3333-4333-8333-333333333333")!.source_name, null, "缓存空名不写入");
	assert.equal(store.getById("44444444-4444-4444-8444-444444444444")!.source_name, null, "非资讯不写");

	// 已有显式 source_name 不被回填覆盖；重复打开幂等
	const explicitId = insertBasic(store, {
		dedupeKey: "news:aihot:a1b",
		kind: "news",
		sourceRef: "aihot:a1",
		sourceName: "手工来源名",
	});
	store.close();
	const reopened = new FeedStore(path);
	assert.equal(reopened.getById(explicitId)!.source_name, "手工来源名");
	assert.equal(reopened.getById("11111111-1111-4111-8111-111111111111")!.source_name, fullName);
	reopened.close();
});

test("存储：反馈 / 已读持久化、默认过滤不感兴趣、clear 与幂等", () => {
	const { store } = newStore();
	const id = insertBasic(store, { dedupeKey: "memory:f1", title: "反馈卡" });
	const other = insertBasic(store, { dedupeKey: "memory:f2", title: "另一张", rankScore: 0.4 });

	let row = store.setFeedback(id, "like", "2026-12-17T01:00:00.000Z")!;
	assert.equal(row.feedback, "like");
	assert.equal(feedItemView(row).feedback, "like");
	assert.equal(store.list({ limit: 20 }).total, 2, "like 默认仍列出");

	row = store.setFeedback(id, "dislike", "2026-12-17T02:00:00.000Z")!;
	assert.equal(row.feedback, "dislike");
	const defaultList = store.list({ limit: 20 });
	assert.equal(defaultList.total, 1, "dislike 默认列表不显示");
	assert.deepEqual(defaultList.rows.map((item) => item.id), [other]);
	const withDisliked = store.list({ limit: 20, includeDisliked: true });
	assert.equal(withDisliked.total, 2);
	assert.ok(withDisliked.rows.some((item) => item.id === id && item.feedback === "dislike"));

	const cleared = store.setFeedback(id, "clear", "2026-12-17T03:00:00.000Z")!;
	assert.equal(cleared.feedback, null);
	assert.equal(cleared.feedback_at, null);
	assert.equal(store.list({ limit: 20 }).total, 2, "clear 后恢复列出");

	assert.equal(store.setFeedback("missing", "like"), null);
	assert.equal(store.markRead("missing"), null);

	const first = store.markRead(id, "2026-12-17T04:00:00.000Z")!;
	assert.equal(first.read_at, "2026-12-17T04:00:00.000Z");
	const second = store.markRead(id, "2026-12-17T05:00:00.000Z")!;
	assert.equal(second.read_at, "2026-12-17T04:00:00.000Z", "重复 markRead 幂等，不覆盖首次时间");
	assert.equal(feedItemView(second).read, true);
});

test("存储：分页游标按 rank/published/id 稳定，新插入不破坏下一页，坏游标解码为 null", () => {
	const { store } = newStore();
	const ids: string[] = [];
	for (let i = 0; i < 30; i += 1) {
		ids.push(
			insertBasic(store, {
				dedupeKey: `memory:p${String(i).padStart(2, "0")}`,
				title: `第 ${i} 张`,
				publishedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
				rankScore: Math.round((0.2 + i * 0.02) * 100) / 100,
			}),
		);
	}
	const first = store.list({ limit: 10 });
	assert.equal(first.total, 30);
	assert.equal(first.hasMore, true);
	assert.equal(first.rows.length, 10);
	const seen = new Set(first.rows.map((row) => row.id));
	let cursor = encodeFeedCursor(first.rows[first.rows.length - 1]!);
	assert.ok(decodeFeedCursor(cursor), "生成的游标应能解码");

	// 翻第一页后插入一张分数更高的新卡：下一页游标仍只取旧数据，不重复不漏
	insertBasic(store, {
		dedupeKey: "memory:new-high",
		title: "新插入的高分卡",
		publishedAt: "2026-12-17T00:00:00.000Z",
		rankScore: 0.99,
	});

	let hasMore = true;
	for (let guard = 0; guard < 5 && hasMore; guard += 1) {
		const page = store.list({ limit: 10, cursor: decodeFeedCursor(cursor) });
		for (const row of page.rows) {
			assert.ok(!seen.has(row.id), "翻页不能重复");
			seen.add(row.id);
		}
		hasMore = page.hasMore;
		if (hasMore) cursor = encodeFeedCursor(page.rows[page.rows.length - 1]!);
	}
	assert.equal(seen.size, 30, "原 30 张恰好各出现一次（新插入的不闯入下一页）");

	const all = store.list({ limit: 50 });
	for (let i = 1; i < all.rows.length; i += 1) {
		const prev = all.rows[i - 1]!;
		const cur = all.rows[i]!;
		assert.ok(
			prev.rank_score > cur.rank_score ||
				(prev.rank_score === cur.rank_score && prev.published_at >= cur.published_at),
			"排序应为 rank_score DESC, published_at DESC",
		);
	}

	assert.equal(decodeFeedCursor("not-a-cursor"), null);
	assert.equal(decodeFeedCursor(Buffer.from("{}").toString("base64url")), null);
	assert.equal(decodeFeedCursor(Buffer.from(JSON.stringify({ s: 1, p: "", i: "x" })).toString("base64url")), null);
});

test("存储：清理过期与超上限条目，保留点赞与优先删未读低分", () => {
	const { store } = newStore();
	const now = new Date("2026-12-17T00:00:00.000Z");
	const old = new Date(now.getTime() - 40 * 86_400_000).toISOString();
	const recent = now.toISOString();
	const expiredUnliked = insertBasic(store, {
		dedupeKey: "memory:expired",
		title: "过期未点赞",
		publishedAt: old,
		rankScore: 0.9,
	});
	const expiredLiked = insertBasic(store, {
		dedupeKey: "memory:expired-like",
		title: "过期但点赞",
		publishedAt: old,
		rankScore: 0.1,
	});
	store.setFeedback(expiredLiked, "like", recent);
	const fresh = insertBasic(store, {
		dedupeKey: "memory:fresh",
		title: "新卡片",
		publishedAt: recent,
		rankScore: 0.8,
	});
	const prune = store.prune({
		nowIso: now.toISOString(),
		retentionDays: 30,
		keepItems: 100,
	});
	assert.equal(prune.deletedExpired, 1);
	assert.ok(!store.getById(expiredUnliked));
	assert.ok(store.getById(expiredLiked), "点赞的过期卡片保留");
	assert.ok(store.getById(fresh));

	// 超上限：插入 5 条低分未读 + 一条高分已读，keep=3
	const root2 = mkdtempSync(join(tmpdir(), "lifediary-feed-prune-"));
	const store2 = new FeedStore(join(root2, "feed.sqlite"));
	const keptLiked = insertBasic(store2, {
		dedupeKey: "memory:liked",
		title: "点赞低分",
		publishedAt: recent,
		rankScore: 0.05,
	});
	store2.setFeedback(keptLiked, "like", recent);
	const made: string[] = [];
	for (let i = 0; i < 5; i += 1) {
		made.push(
			insertBasic(store2, {
				dedupeKey: `memory:o${i}`,
				title: `溢出 ${i}`,
				publishedAt: new Date(now.getTime() - i * 1000).toISOString(),
				rankScore: 0.1 + i * 0.1,
			}),
		);
	}
	const readHigh = insertBasic(store2, {
		dedupeKey: "memory:read-high",
		title: "已读高分",
		publishedAt: recent,
		rankScore: 0.95,
	});
	store2.markRead(readHigh, recent);
	const overflow = store2.prune({
		nowIso: now.toISOString(),
		retentionDays: 30,
		keepItems: 3,
	});
	assert.ok(overflow.deletedOverflow >= 3);
	assert.ok(store2.countAll() <= 4, "点赞保留之外的未读低分被删到上限附近");
	assert.ok(store2.getById(keptLiked), "点赞卡片不能删");
	assert.ok(store2.getById(readHigh), "已读高分卡片保留");
	assert.ok(!store2.getById(made[0]!), "最低分未读先被删");
});

test("存储：新闻缓存写入 / 读取 / 裁剪与 meta", () => {
	const { store } = newStore();
	const fetchedAt = "2026-12-17T00:00:00.000Z";
	store.upsertNews(
		[
			{
				itemId: "a1",
				title: "资讯一",
				summary: "摘要一",
				reason: "理由一",
				url: "https://aihot.news/items/a1",
				originalUrl: "https://example.com/a1",
				sourceName: "来源一",
				category: "ai",
				score: 88,
				publishedAt: "2026-12-16T12:00:00.000Z",
			},
			{
				itemId: "a2",
				title: "资讯二",
				summary: null,
				reason: null,
				url: null,
				originalUrl: null,
				sourceName: null,
				category: null,
				score: null,
				publishedAt: null,
			},
		],
		fetchedAt,
	);
	let rows = store.readNewsCache("2026-12-01T00:00:00.000Z");
	assert.equal(rows.length, 2);
	const a1 = rows.find((row) => row.item_id === "a1")!;
	assert.equal(a1.title, "资讯一");
	assert.equal(a1.original_url, "https://example.com/a1");
	assert.equal(a1.score, 88);

	store.upsertNews(
		[
			{
				itemId: "a1",
				title: "资讯一更新",
				summary: "新摘要",
				reason: null,
				url: "https://aihot.news/items/a1",
				originalUrl: null,
				sourceName: "来源一",
				category: "ai",
				score: 90,
				publishedAt: "2026-12-17T09:00:00.000Z",
			},
		],
		"2026-12-17T09:00:00.000Z",
	);
	rows = store.readNewsCache("2026-12-01T00:00:00.000Z");
	assert.equal(rows.length, 2);
	assert.equal(rows.find((row) => row.item_id === "a1")!.title, "资讯一更新");

	assert.equal(store.pruneNewsCache("2026-12-17T08:00:00.000Z"), 1);
	rows = store.readNewsCache("2026-12-01T00:00:00.000Z");
	assert.equal(rows.length, 1);
	assert.equal(rows[0]!.item_id, "a1");

	store.setMeta("last_refresh_at", "2026-12-17T10:00:00.000Z");
	assert.equal(store.getMeta("last_refresh_at"), "2026-12-17T10:00:00.000Z");
	assert.equal(store.getMeta("missing"), null);
	store.setMeta("last_refresh_at", "2026-12-17T11:00:00.000Z");
	assert.equal(store.getMeta("last_refresh_at"), "2026-12-17T11:00:00.000Z");
});

test("存储：坏行视图永不抛错（tags/feedback/generator/kind 回落安全值）", () => {
	const bad: FeedRow = {
		id: "bad",
		kind: "unknown-kind",
		category: 123 as unknown as string,
		dedupe_key: "k",
		title: "t",
		summary: "s",
		reason: "r",
		tags_json: "{bad json",
		link: "  ",
		source_ref: "",
		source_name: null,
		published_at: "2026-12-17T00:00:00.000Z",
		created_at: "2026-12-17T00:00:00.000Z",
		updated_at: "2026-12-17T00:00:00.000Z",
		rank_score: 0,
		generator: "weird",
		feedback: "meh",
		feedback_at: null,
		read_at: null,
	};
	const view = feedItemView(bad);
	assert.equal(view.kind, "memory");
	assert.equal(view.category, null);
	assert.deepEqual(view.tags, []);
	assert.equal(view.link, null);
	assert.equal(view.sourceRef, null);
	assert.equal(view.sourceName, null);
	assert.equal(view.feedback, null);
	assert.equal(view.generator, "local");
	assert.equal(view.read, false);
});

test("存储（2026-12-24）：个人卡 kind=personal / generator=agent 往返，坏行仍回落安全值", () => {
	const { store } = newStore();
	const id = store.insertItem(
		{
			kind: "personal",
			category: null,
			dedupeKey: "personal:url:abc",
			title: "个人卡标题",
			summary: "个人卡摘要",
			reason: "个人卡理由",
			tags: ["个人"],
			link: "https://example.com/p/1",
			sourceRef: "https://example.com/p/1",
			sourceName: "example.com",
			publishedAt: "2026-12-24T00:00:00.000Z",
			rankScore: 0.8,
			generator: "agent",
		},
		"2026-12-24T00:00:00.000Z",
	);
	assert.ok(id);
	const row = store.getByDedupeKey("personal:url:abc")!;
	assert.equal(row.kind, "personal");
	assert.equal(row.generator, "agent");
	const view = feedItemView(row);
	assert.equal(view.kind, "personal");
	assert.equal(view.generator, "agent");
	assert.equal(view.sourceName, "example.com");
	assert.equal(view.category, null);
});
