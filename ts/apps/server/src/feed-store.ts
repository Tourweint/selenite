/**
 * 个人动态（推荐流）独立 SQLite 存储（2026-12-17 E-2）。
 *
 * 方案：`docs/设计方案/2026-12-17-Muse式个人动态（推荐流）方案.md` §6。
 * - 独立旁路库 `FEED_DB_PATH`（默认 `.data/feed.sqlite`），不混入 `agent.sqlite` / `lifediary.sqlite`；
 *   可单独删除重建，`FEED_ENABLED=false` 时不必打开 / 不必跑迁移。
 * - 对外 id 一律 uuid v4（`crypto.randomUUID()`）；内部无自增 id 外泄。
 * - 老库补列照 `store-sqlite-memory-store.ts` 的 `PRAGMA table_info` + `ALTER TABLE` 先例；
 *   不做版本表。
 * - 只存最终卡片字段与 AIHOT 公开字段，不存对话原文 / 工具原始输出 / 画像原文。
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { FeedFeedback, FeedItem, FeedKind } from "@lifediary/shared";
import { feedDbPath } from "./feed-config.ts";

/** 生成方式：`llm` = 主筛选模型写文案；`local` = 确定性本地规则；`agent` = 个人卡独立流程（2026-12-24）。 */
export type FeedGenerator = "llm" | "local" | "agent";

export interface FeedRow {
	id: string;
	kind: string;
	category: string | null;
	dedupe_key: string;
	title: string;
	summary: string;
	reason: string;
	tags_json: string;
	link: string | null;
	source_ref: string | null;
	source_name: string | null;
	published_at: string;
	created_at: string;
	updated_at: string;
	rank_score: number;
	generator: string;
	feedback: string | null;
	feedback_at: string | null;
	read_at: string | null;
}

/** 反馈信号用的行视图（`recentFeedback`）：只取口味相关字段，不含摘要与链接。 */
export interface FeedFeedbackRow {
	id: string;
	kind: string;
	category: string | null;
	source_name: string | null;
	tags_json: string;
	title: string;
	reason: string;
	feedback: string;
	feedback_at: string | null;
	updated_at: string;
}

export interface FeedItemInsert {
	kind: FeedKind;
	/** 资讯分类（AIHOT category slug，如 `ai-models`）；非资讯 / 旧数据无值 = null。 */
	category: string | null;
	dedupeKey: string;
	title: string;
	summary: string;
	reason: string;
	tags: string[];
	link: string | null;
	sourceRef: string | null;
	sourceName: string | null;
	publishedAt: string;
	rankScore: number;
	generator: FeedGenerator;
}

export interface FeedCursor {
	s: number;
	p: string;
	i: string;
}

export interface FeedListOptions {
	limit: number;
	cursor?: FeedCursor | null;
	kind?: FeedKind | null;
	includeDisliked?: boolean;
}

export interface FeedListResult {
	rows: FeedRow[];
	hasMore: boolean;
	total: number;
}

export interface FeedNewsCacheRow {
	item_id: string;
	title: string;
	summary: string | null;
	reason: string | null;
	url: string | null;
	original_url: string | null;
	source_name: string | null;
	category: string | null;
	score: number | null;
	published_at: string | null;
	fetched_at: string;
}

export interface FeedNewsCacheInput {
	itemId: string;
	title: string;
	summary: string | null;
	reason: string | null;
	url: string | null;
	originalUrl: string | null;
	sourceName: string | null;
	category: string | null;
	score: number | null;
	publishedAt: string | null;
}

const FEED_KINDS: readonly FeedKind[] = ["memory", "conversation", "agent", "news", "personal"];

function asKind(value: unknown): FeedKind {
	return typeof value === "string" && (FEED_KINDS as readonly string[]).includes(value)
		? (value as FeedKind)
		: "memory";
}

function asFeedback(value: unknown): FeedFeedback | null {
	return value === "like" || value === "dislike" ? value : null;
}

function asGenerator(value: unknown): FeedGenerator {
	return value === "llm" || value === "agent" ? value : "local";
}

function parseTags(raw: unknown): string[] {
	if (typeof raw !== "string" || !raw.trim()) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((tag): tag is string => typeof tag === "string" && tag.length > 0);
	} catch {
		return [];
	}
}

/** 存储行 → API 视图（`FeedItem`）：坏行永不抛错，tags / feedback / generator 按安全值回落。 */
export function feedItemView(row: FeedRow): FeedItem {
	const kind = asKind(row.kind);
	const category =
		kind === "news" && typeof row.category === "string" && row.category.trim()
			? row.category.trim()
			: null;
	return {
		id: row.id,
		kind,
		category,
		title: row.title,
		summary: row.summary,
		reason: row.reason,
		tags: parseTags(row.tags_json),
		link: row.link && row.link.trim() ? row.link : null,
		sourceRef: row.source_ref && row.source_ref.trim() ? row.source_ref : null,
		sourceName:
			typeof row.source_name === "string" && row.source_name.trim()
				? row.source_name.trim()
				: null,
		publishedAt: row.published_at,
		createdAt: row.created_at,
		feedback: asFeedback(row.feedback),
		read: Boolean(row.read_at),
		generator: asGenerator(row.generator),
	};
}

function encodeCursorOf(row: FeedRow): string {
	const payload: FeedCursor = { s: Number(row.rank_score) || 0, p: row.published_at, i: row.id };
	return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function encodeFeedCursor(row: FeedRow): string {
	return encodeCursorOf(row);
}

/** 分页游标解码：任何非法形状都返回 null（调用方回 400 `bad_cursor`）。 */
export function decodeFeedCursor(raw: string | undefined | null): FeedCursor | null {
	const text = (raw ?? "").trim();
	if (!text || text.length > 1024) return null;
	let parsed: unknown;
	try {
		const json = Buffer.from(text, "base64url").toString("utf8");
		parsed = JSON.parse(json);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const obj = parsed as Record<string, unknown>;
	if (typeof obj.s !== "number" || !Number.isFinite(obj.s)) return null;
	if (typeof obj.p !== "string" || !obj.p.trim()) return null;
	if (typeof obj.i !== "string" || !obj.i.trim()) return null;
	return { s: obj.s, p: obj.p, i: obj.i };
}

const FEED_ITEMS_DDL = `
CREATE TABLE IF NOT EXISTS feed_items (
	id             TEXT PRIMARY KEY,
	kind           TEXT NOT NULL,
	dedupe_key     TEXT NOT NULL UNIQUE,
	title          TEXT NOT NULL,
	summary        TEXT NOT NULL,
	reason         TEXT NOT NULL,
	tags_json      TEXT NOT NULL DEFAULT '[]',
	category       TEXT,
	link           TEXT,
	source_ref     TEXT,
	source_name    TEXT,
	published_at   TEXT NOT NULL,
	created_at     TEXT NOT NULL,
	updated_at     TEXT NOT NULL,
	rank_score     REAL NOT NULL DEFAULT 0,
	generator      TEXT NOT NULL DEFAULT 'local',
	feedback       TEXT,
	feedback_at    TEXT,
	read_at        TEXT
);
`;

const FEED_NEWS_DDL = `
CREATE TABLE IF NOT EXISTS feed_news_cache (
	item_id      TEXT PRIMARY KEY,
	title        TEXT NOT NULL,
	summary      TEXT,
	reason       TEXT,
	url          TEXT,
	original_url TEXT,
	source_name  TEXT,
	category     TEXT,
	score        REAL,
	published_at TEXT,
	fetched_at   TEXT NOT NULL
);
`;

const FEED_META_DDL = `
CREATE TABLE IF NOT EXISTS feed_meta (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`;

/** 个人池候选（推送入口收进来的条目，2026-12-24）：只当候选，不是卡片。 */
const FEED_INBOX_DDL = `
CREATE TABLE IF NOT EXISTS feed_personal_inbox (
	id           TEXT PRIMARY KEY,
	dedupe_key   TEXT NOT NULL UNIQUE,
	source_key   TEXT NOT NULL,
	source_name  TEXT,
	external_id  TEXT,
	title        TEXT NOT NULL,
	text         TEXT NOT NULL DEFAULT '',
	url          TEXT,
	published_at TEXT NOT NULL,
	received_at  TEXT NOT NULL,
	consumed_at  TEXT
);
`;

export interface FeedInboxInput {
	sourceKey: string;
	sourceName: string | null;
	externalId: string | null;
	title: string;
	text: string;
	url: string | null;
	publishedAt: string;
	dedupeKey: string;
}

export interface FeedInboxRow {
	id: string;
	dedupe_key: string;
	source_key: string;
	source_name: string | null;
	external_id: string | null;
	title: string;
	text: string;
	url: string | null;
	published_at: string;
	received_at: string;
	consumed_at: string | null;
}

const FEED_ITEMS_COLUMNS: Array<[string, string]> = [
	["kind", "TEXT NOT NULL DEFAULT 'memory'"],
	["dedupe_key", "TEXT NOT NULL DEFAULT ''"],
	["title", "TEXT NOT NULL DEFAULT ''"],
	["summary", "TEXT NOT NULL DEFAULT ''"],
	["reason", "TEXT NOT NULL DEFAULT ''"],
	["tags_json", "TEXT NOT NULL DEFAULT '[]'"],
	["category", "TEXT"],
	["link", "TEXT"],
	["source_ref", "TEXT"],
	["source_name", "TEXT"],
	["published_at", "TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'"],
	["created_at", "TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'"],
	["updated_at", "TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'"],
	["rank_score", "REAL NOT NULL DEFAULT 0"],
	["generator", "TEXT NOT NULL DEFAULT 'local'"],
	["feedback", "TEXT"],
	["feedback_at", "TEXT"],
	["read_at", "TEXT"],
];

const FEED_NEWS_COLUMNS: Array<[string, string]> = [
	["title", "TEXT NOT NULL DEFAULT ''"],
	["summary", "TEXT"],
	["reason", "TEXT"],
	["url", "TEXT"],
	["original_url", "TEXT"],
	["source_name", "TEXT"],
	["category", "TEXT"],
	["score", "REAL"],
	["published_at", "TEXT"],
	["fetched_at", "TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'"],
];

export class FeedStore {
	private readonly db: DatabaseSync;
	readonly path: string;

	constructor(path: string = feedDbPath()) {
		this.path = path;
		mkdirSync(dirname(path), { recursive: true });
		this.db = new DatabaseSync(path);
		this.db.exec("PRAGMA journal_mode=WAL;");
		this.db.exec("PRAGMA foreign_keys=ON;");
		this.db.exec("PRAGMA busy_timeout=5000;");
		this.db.exec(FEED_ITEMS_DDL);
		this.db.exec(FEED_NEWS_DDL);
		this.db.exec(FEED_META_DDL);
		this.db.exec(FEED_INBOX_DDL);
		this.ensureColumns("feed_items", FEED_ITEMS_COLUMNS);
		this.ensureColumns("feed_news_cache", FEED_NEWS_COLUMNS);
		this.backfillNewsSourceNames();
		this.backfillNewsCategories();
		this.db.exec(
			`CREATE INDEX IF NOT EXISTS idx_feed_items_order
			 ON feed_items (rank_score DESC, published_at DESC, id DESC);`,
		);
		this.db.exec(
			`CREATE INDEX IF NOT EXISTS idx_feed_items_kind ON feed_items (kind);`,
		);
		this.db.exec(
			`CREATE INDEX IF NOT EXISTS idx_feed_inbox_pending
			 ON feed_personal_inbox (consumed_at, received_at DESC);`,
		);
	}

	/**
	 * 回填资讯来源名（2026-12-17）：旧库 `feed_items` 没有 `source_name`，从 `feed_news_cache`
	 * 按 `source_ref = 'aihot:' || item_id` 取完整来源名补上；只补 `kind='news'` 且为空的行，
	 * 无缓存行（`feed_news_cache` 里没有对应项 / source_name 为空）保持 NULL，幂等可重复执行。
	 */
	private backfillNewsSourceNames(): void {
		this.db.exec(
			`UPDATE feed_items
			 SET source_name = (
				SELECT trim(c.source_name) FROM feed_news_cache c
				WHERE 'aihot:' || c.item_id = feed_items.source_ref
			 )
			 WHERE kind = 'news'
			   AND (source_name IS NULL OR trim(source_name) = '')
			   AND source_ref LIKE 'aihot:%'
			   AND EXISTS (
				SELECT 1 FROM feed_news_cache c
				WHERE 'aihot:' || c.item_id = feed_items.source_ref
				  AND c.source_name IS NOT NULL
				  AND trim(c.source_name) <> ''
			 )`,
		);
	}

	/**
	 * 回填资讯分类（2026-12-18）：旧库 `feed_items` 没有 `category`，从 `feed_news_cache`
	 * 按 `source_ref = 'aihot:' || item_id` 取 AIHOT category 补上；只补 `kind='news'` 且为空的行，
	 * 无缓存行（`feed_news_cache` 里没有对应项 / category 为空）保持 NULL，幂等可重复执行。
	 */
	private backfillNewsCategories(): void {
		this.db.exec(
			`UPDATE feed_items
			 SET category = (
				SELECT trim(c.category) FROM feed_news_cache c
				WHERE 'aihot:' || c.item_id = feed_items.source_ref
			 )
			 WHERE kind = 'news'
			   AND (category IS NULL OR trim(category) = '')
			   AND source_ref LIKE 'aihot:%'
			   AND EXISTS (
				SELECT 1 FROM feed_news_cache c
				WHERE 'aihot:' || c.item_id = feed_items.source_ref
				  AND c.category IS NOT NULL
				  AND trim(c.category) <> ''
			 )`,
		);
	}

	/** 老库补列：一列一判，不做版本表。 */
	private ensureColumns(table: string, additions: Array<[string, string]>): void {
		const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
			name?: unknown;
		}>;
		const names = new Set(columns.map((column) => String(column.name)));
		for (const [name, ddl] of additions) {
			if (!names.has(name)) {
				this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
			}
		}
	}

	insertItem(input: FeedItemInsert, nowIso: string = new Date().toISOString()): string | null {
		const id = randomUUID();
		const result = this.db
			.prepare(
				`INSERT INTO feed_items (
					id, kind, category, dedupe_key, title, summary, reason, tags_json, link,
					source_ref, source_name, published_at, created_at, updated_at, rank_score,
					generator, feedback, feedback_at, read_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
				ON CONFLICT(dedupe_key) DO NOTHING`,
			)
			.run(
				id,
				input.kind,
				input.category,
				input.dedupeKey,
				input.title,
				input.summary,
				input.reason,
				JSON.stringify(input.tags),
				input.link,
				input.sourceRef,
				input.sourceName,
				input.publishedAt,
				nowIso,
				nowIso,
				input.rankScore,
				input.generator,
			);
		return Number(result.changes) > 0 ? id : null;
	}

	getById(id: string): FeedRow | null {
		const row = this.db.prepare(`SELECT * FROM feed_items WHERE id = ?`).get(id) as
			| FeedRow
			| undefined;
		return row ?? null;
	}

	getByDedupeKey(dedupeKey: string): FeedRow | null {
		const row = this.db
			.prepare(`SELECT * FROM feed_items WHERE dedupe_key = ?`)
			.get(dedupeKey) as FeedRow | undefined;
		return row ?? null;
	}

	existingDedupeKeys(keys: readonly string[]): Set<string> {
		const out = new Set<string>();
		if (keys.length === 0) return out;
		const select = this.db.prepare(`SELECT 1 AS hit FROM feed_items WHERE dedupe_key = ? LIMIT 1`);
		for (const key of keys) {
			if (select.get(key)) out.add(key);
		}
		return out;
	}

	list(options: FeedListOptions): FeedListResult {
		const where: string[] = [];
		const params: SQLInputValue[] = [];
		if (options.kind) {
			where.push("kind = ?");
			params.push(options.kind);
		}
		if (!options.includeDisliked) {
			where.push("(feedback IS NULL OR feedback <> 'dislike')");
		}
		const baseWhere = where.length ? `WHERE ${where.join(" AND ")}` : "";
		const totalRow = this.db
			.prepare(`SELECT COUNT(*) AS n FROM feed_items ${baseWhere}`)
			.get(...params) as { n?: number | bigint } | undefined;
		const total = Number(totalRow?.n ?? 0);

		const pageWhere = [...where];
		const pageParams: SQLInputValue[] = [...params];
		if (options.cursor) {
			pageWhere.push(
				"(rank_score < ? OR (rank_score = ? AND (published_at < ? OR (published_at = ? AND id < ?))))",
			);
			pageParams.push(
				options.cursor.s,
				options.cursor.s,
				options.cursor.p,
				options.cursor.p,
				options.cursor.i,
			);
		}
		const limit = Math.max(1, Math.min(50, Math.floor(options.limit)));
		const sql = `SELECT * FROM feed_items ${
			pageWhere.length ? `WHERE ${pageWhere.join(" AND ")}` : ""
		} ORDER BY rank_score DESC, published_at DESC, id DESC LIMIT ?`;
		const rows = this.db.prepare(sql).all(...pageParams, limit + 1) as unknown as FeedRow[];
		const hasMore = rows.length > limit;
		return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore, total };
	}

	setFeedback(
		id: string,
		action: "like" | "dislike" | "clear",
		nowIso: string = new Date().toISOString(),
	): FeedRow | null {
		const existing = this.getById(id);
		if (!existing) return null;
		const feedback = action === "clear" ? null : action;
		const feedbackAt = action === "clear" ? null : nowIso;
		this.db
			.prepare(
				`UPDATE feed_items SET feedback = ?, feedback_at = ?, updated_at = ? WHERE id = ?`,
			)
			.run(feedback, feedbackAt, nowIso, id);
		return this.getById(id);
	}

	/** 标记已读（幂等）：已有 `read_at` 原样返回，不覆盖、不重排。 */
	markRead(id: string, nowIso: string = new Date().toISOString()): FeedRow | null {
		const existing = this.getById(id);
		if (!existing) return null;
		if (!existing.read_at) {
			this.db.prepare(`UPDATE feed_items SET read_at = ? WHERE id = ?`).run(nowIso, id);
		}
		return this.getById(id);
	}

	/** 近 N 天被标不感兴趣的 sourceRef / dedupeKey（刷新时抑制同源）。 */
	recentDisliked(sinceIso: string): { sourceRefs: Set<string>; dedupeKeys: Set<string> } {
		const rows = this.db
			.prepare(
				`SELECT source_ref, dedupe_key FROM feed_items
				 WHERE feedback = 'dislike' AND COALESCE(feedback_at, updated_at) >= ?`,
			)
			.all(sinceIso) as Array<{ source_ref?: unknown; dedupe_key?: unknown }>;
		const sourceRefs = new Set<string>();
		const dedupeKeys = new Set<string>();
		for (const row of rows) {
			if (typeof row.source_ref === "string" && row.source_ref) sourceRefs.add(row.source_ref);
			if (typeof row.dedupe_key === "string" && row.dedupe_key) dedupeKeys.add(row.dedupe_key);
		}
		return { sourceRefs, dedupeKeys };
	}

	/**
	 * 当前仍生效的反馈（`like` / `dislike`），按反馈时间倒序，最多 `limit` 条。
	 * 只读现算、不落新表：`clear` 之后该行不再出现，所以下游影响可完全回退。
	 */
	recentFeedback(sinceIso: string, limit: number): FeedFeedbackRow[] {
		const rows = this.db
			.prepare(
				`SELECT id, kind, category, source_name, tags_json, title, reason, feedback,
				        feedback_at, updated_at
				 FROM feed_items
				 WHERE feedback IN ('like', 'dislike')
				   AND COALESCE(feedback_at, updated_at) >= ?
				 ORDER BY COALESCE(feedback_at, updated_at) DESC, id DESC
				 LIMIT ?`,
			)
			.all(sinceIso, Math.max(1, Math.floor(limit))) as unknown as FeedFeedbackRow[];
		return rows;
	}

	/**
	 * 清理（方案 §6）：
	 * 1. 删除超过保留期且未被点赞（`feedback IS NOT 'like'`）的条目；
	 * 2. 总数超过上限时，优先删未读、未点赞的低分 / 最旧条目，直到回到上限。
	 */
	prune(options: {
		nowIso: string;
		retentionDays: number;
		keepItems: number;
	}): { deletedExpired: number; deletedOverflow: number } {
		const cutoff = new Date(
			Date.parse(options.nowIso) - Math.max(1, options.retentionDays) * 86_400_000,
		).toISOString();
		const expired = this.db
			.prepare(
				`DELETE FROM feed_items
				 WHERE published_at < ? AND (feedback IS NULL OR feedback <> 'like')`,
			)
			.run(cutoff);
		let deletedExpired = Number(expired.changes) || 0;

		let totalRow = this.db.prepare(`SELECT COUNT(*) AS n FROM feed_items`).get() as
			| { n?: number | bigint }
			| undefined;
		let total = Number(totalRow?.n ?? 0);
		let deletedOverflow = 0;
		const keep = Math.max(1, options.keepItems);
		const deleteByIds = this.db.prepare(`DELETE FROM feed_items WHERE id = ?`);

		const pick = (unreadOnly: boolean, limit: number): string[] => {
			const rows = this.db
				.prepare(
					`SELECT id FROM feed_items
					 WHERE (feedback IS NULL OR feedback <> 'like')
					 ${unreadOnly ? "AND read_at IS NULL" : ""}
					 ORDER BY rank_score ASC, published_at ASC, id ASC
					 LIMIT ?`,
				)
				.all(limit) as Array<{ id?: unknown }>;
			return rows.map((row) => String(row.id));
		};

		if (total > keep) {
			for (const id of pick(true, total - keep)) {
				deleteByIds.run(id);
				deletedOverflow += 1;
			}
			totalRow = this.db.prepare(`SELECT COUNT(*) AS n FROM feed_items`).get() as
				| { n?: number | bigint }
				| undefined;
			total = Number(totalRow?.n ?? 0);
			if (total > keep) {
				for (const id of pick(false, total - keep)) {
					deleteByIds.run(id);
					deletedOverflow += 1;
				}
			}
		}
		return { deletedExpired, deletedOverflow };
	}

	// ── AIHOT 新闻缓存 ─────────────────────────────────────────────

	upsertNews(items: readonly FeedNewsCacheInput[], fetchedAt: string): void {
		if (items.length === 0) return;
		const stmt = this.db.prepare(
			`INSERT INTO feed_news_cache (
				item_id, title, summary, reason, url, original_url, source_name, category,
				score, published_at, fetched_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(item_id) DO UPDATE SET
				title=excluded.title, summary=excluded.summary, reason=excluded.reason,
				url=excluded.url, original_url=excluded.original_url,
				source_name=excluded.source_name, category=excluded.category,
				score=excluded.score, published_at=excluded.published_at,
				fetched_at=excluded.fetched_at`,
		);
		this.db.exec("BEGIN");
		try {
			for (const item of items) {
				stmt.run(
					item.itemId,
					item.title,
					item.summary,
					item.reason,
					item.url,
					item.originalUrl,
					item.sourceName,
					item.category,
					item.score,
					item.publishedAt,
					fetchedAt,
				);
			}
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	readNewsCache(fetchedAfterIso: string): FeedNewsCacheRow[] {
		const rows = this.db
			.prepare(
				`SELECT * FROM feed_news_cache WHERE fetched_at >= ?
				 ORDER BY COALESCE(published_at, fetched_at) DESC, item_id DESC`,
			)
			.all(fetchedAfterIso) as unknown as FeedNewsCacheRow[];
		return rows;
	}

	pruneNewsCache(beforeIso: string): number {
		const result = this.db
			.prepare(`DELETE FROM feed_news_cache WHERE fetched_at < ?`)
			.run(beforeIso);
		return Number(result.changes) || 0;
	}

	// ── 个人池候选（推送入口，2026-12-24）──────────────────────────

	/** 收候选：`dedupe_key` 冲突直接跳过（不覆盖、不复活已消费条目）。 */
	insertInbox(
		items: readonly FeedInboxInput[],
		nowIso: string = new Date().toISOString(),
	): { accepted: number; duplicates: number } {
		if (items.length === 0) return { accepted: 0, duplicates: 0 };
		const stmt = this.db.prepare(
			`INSERT INTO feed_personal_inbox (
				id, dedupe_key, source_key, source_name, external_id, title, text, url,
				published_at, received_at, consumed_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
			ON CONFLICT(dedupe_key) DO NOTHING`,
		);
		let accepted = 0;
		let duplicates = 0;
		this.db.exec("BEGIN");
		try {
			for (const item of items) {
				const result = stmt.run(
					randomUUID(),
					item.dedupeKey,
					item.sourceKey,
					item.sourceName,
					item.externalId,
					item.title,
					item.text,
					item.url,
					item.publishedAt,
					nowIso,
				);
				if (Number(result.changes) > 0) accepted += 1;
				else duplicates += 1;
			}
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		return { accepted, duplicates };
	}

	/** 未消费候选（最新收的在前），最多 `limit` 条。 */
	listInbox(limit: number): FeedInboxRow[] {
		const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
		const rows = this.db
			.prepare(
				`SELECT * FROM feed_personal_inbox
				 WHERE consumed_at IS NULL
				 ORDER BY received_at DESC, id DESC
				 LIMIT ?`,
			)
			.all(safeLimit) as unknown as FeedInboxRow[];
		return rows;
	}

	/** 标记已消费（送进模型评估过一次）；返回真正被标记的条数。 */
	markInboxConsumed(ids: readonly string[], nowIso: string = new Date().toISOString()): number {
		if (ids.length === 0) return 0;
		const stmt = this.db.prepare(
			`UPDATE feed_personal_inbox SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL`,
		);
		let changed = 0;
		for (const id of ids) {
			if (typeof id !== "string" || !id) continue;
			changed += Number(stmt.run(nowIso, id).changes) || 0;
		}
		return changed;
	}

	countInboxPending(): number {
		const row = this.db
			.prepare(`SELECT COUNT(*) AS n FROM feed_personal_inbox WHERE consumed_at IS NULL`)
			.get() as { n?: number | bigint } | undefined;
		return Number(row?.n ?? 0);
	}

	// ── meta ──────────────────────────────────────────────────────

	getMeta(key: string): string | null {
		const row = this.db.prepare(`SELECT value FROM feed_meta WHERE key = ?`).get(key) as
			| { value?: unknown }
			| undefined;
		return row && typeof row.value === "string" ? row.value : null;
	}

	setMeta(key: string, value: string): void {
		this.db
			.prepare(
				`INSERT INTO feed_meta (key, value) VALUES (?, ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			)
			.run(key, value);
	}

	/** 读取「动态版块说明」；未保存过（或存了空串）返回 null。 */
	getInstruction(): { instruction: string; updatedAt: string | null } | null {
		const instruction = this.getMeta("instruction");
		if (typeof instruction !== "string" || !instruction.trim()) return null;
		const updatedAt = this.getMeta("instruction_updated_at");
		return {
			instruction,
			updatedAt: updatedAt && updatedAt.trim() ? updatedAt : null,
		};
	}

	/** 保存「动态版块说明」与更新时间（`feed_meta` 两行，不改表结构）。 */
	setInstruction(instruction: string, updatedAtIso: string): void {
		this.setMeta("instruction", instruction);
		this.setMeta("instruction_updated_at", updatedAtIso);
	}

	countAll(): number {
		const row = this.db.prepare(`SELECT COUNT(*) AS n FROM feed_items`).get() as
			| { n?: number | bigint }
			| undefined;
		return Number(row?.n ?? 0);
	}

	close(): void {
		this.db.close();
	}
}
