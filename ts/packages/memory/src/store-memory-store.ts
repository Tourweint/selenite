/**
 * store-memory-store
 *
 * 2026-11-14 从 store.ts 的 L12–L214 整段切出；正文原文搬运，未改一行实现。
 * 内含：SearchFilter / PruneOptions / MemoryStore / COLUMNS …
 */

import {
	MemoryDocument,
	MemoryInjectSnapshot,
	MemoryInjectTrace,
	MemoryKind,
	MemoryProfile,
	MemoryRecord,
	ProfileCategory,
	InjectSection,
} from "./types.ts";
import type { StoredEmbedding } from "./embedding.ts";

/** 向量表的查询条件（2026-12-24 语义召回）。 */
export interface EmbeddingFilter {
	/** 只看这些 scope 下的记录（JOIN memories；默认排除已取代 / 已归档）。 */
	scopes?: string[];
	/** 只看这个模型的向量（换模型 = 旧向量不该被用）。 */
	model?: string;
	/** 只看这些记录 id。 */
	ids?: string[];
}

/** 向量行（不含向量本体；回填对账用，省得为了看 hash 把 2.7MB 全读出来）。 */
export interface EmbeddingRow extends StoredEmbedding {}

/** 向量行（含向量本体；召回算余弦用）。 */
export interface EmbeddingVectorRow extends StoredEmbedding {
	vector: Float32Array;
}

export interface SearchFilter {
	/** 只在这些 scope 里找 */
	scopes?: string[];
	kinds?: MemoryKind[];
	/** 排除的 kind（2026-11-13 记忆页：设置页不把 work 履历混进"我的记忆"）。 */
	excludeKinds?: MemoryKind[];
	/**
	 * 候选集来源提示（2026-11-04 批次三 A2-F）——**用不用由 store 自己决定**。
	 *
	 * FTS 可用且查询能切出 3-gram → 走 trigram 词袋 OR 捞候选；
	 * 短查询（切不出 3-gram）/ FTS 不可用 → 静默忽略 text，走原来的窗口 SQL。
	 * 这是"批次一窗口语义不动"的开关点。
	 */
	text?: string;
	/**
	 * 排序口径（2026-12-05 召回修复）。
	 *
	 * - `"recency"`（默认 / 不传）= 现有窗口语义：`ORDER BY created_at DESC LIMIT`，
	 *   `text` 只是布尔过滤；
	 * - `"relevance"` = FTS 字面相关候选：按 `bm25()` 排序后取前 N 条，**不受最近窗口截断**。
	 *   召回层用它单独取「与 query 字面相关的候选」，再与最近窗口两路合并。
	 *   FTS 不可用 / query 切不出 3-gram / MATCH 抛错时仍回落窗口路径。
	 */
	order?: "recency" | "relevance";
	/**
	 * 正文子串过滤（2026-11-13 记忆页搜索）。
	 *
	 * 与 `text` 的区别：`text` 是 FTS 候选集提示（可能召回词袋噪声），
	 * `contains` 是**精确子串**约束（`instr(lower(content), lower(?)) > 0`），
	 * 给人在设置页搜"猫 / 汇报 / 跑步"用。CJK 不受大小写影响；ASCII 走 lower。
	 */
	contains?: string;
	since?: string;
	/**
	 * 只取这些 id（2026-12-24 语义召回）：向量那一路捞回来的候选用它换成记录。
	 * 与 scopes / kinds 等条件是"且"的关系；不传 = 不限。
	 */
	ids?: string[];
	/** 是否返回已被取代的记录。默认 false —— 历史链要能查，但不该污染召回 */
	includeSuperseded?: boolean;
	/** 只返回已被取代的记录（2026-12-20 记忆页「已作废」折叠块）；优先于 includeSuperseded。 */
	supersededOnly?: boolean;
	/**
	 * 是否返回已归档（2026-11-16 原子化：长记录拆开后原记录 archived）。
	 * 默认 false = 召回与默认列表都看不到；原文去 `memory_documents` 看。
	 */
	includeArchived?: boolean;
	/** 正文字数下限（拆分候选扫描用；`>=`）。 */
	minChars?: number;
	/** 正文字数上限（拆分候选扫描用；`<=`）。 */
	maxChars?: number;
	limit?: number;
	/** 分页偏移（与 limit 同用；0 = 从头）。 */
	offset?: number;
}

export interface PruneOptions {
	/** 这些 kind 一律不删（偏好是稳定属性，换个会话也该在）。 */
	protectKinds?: MemoryKind[];
	/**
	 * 只统计 / 删除这些 kind 的行（2026-11-08 刀二 E2：work 履历按 scope 专属封顶）。
	 * 不传 = 按整个 scope 计数删除（改动前行为，§11 用例守护）。
	 */
	kinds?: MemoryKind[];
	/** 被别的记录 `supersededBy` 指向的行不删，避免留下悬空引用。 */
	protectReferenced?: boolean;
}

export interface MemoryStore {
	put(record: MemoryRecord): void;
	get(id: string): MemoryRecord | undefined;
	search(filter: SearchFilter): MemoryRecord[];
	patch(id: string, patch: Partial<Omit<MemoryRecord, "id">>): void;
	/**
	 * 物理删除一条（2026-11-06，设置页"删掉这条"）。
	 *
	 * 刻意是硬删而不是软删：记忆是私人物，用户按了删除就是删除；
	 * 留一份"已删除但还在库里"的副本，等于在别处又存了一份对话内容。
	 * 需要保留演化链时走 `patch(supersededBy)`（取代），不是删除。
	 */
	remove(id: string): boolean;
	count(scope?: string): number;
	/** 某个 scope 的条数（2026-11-07 封顶修剪）。 */
	countByScope(scope: string): number;
	/**
	 * 满足过滤条件的条数（2026-11-13 记忆页真实计数）。
	 * 与 search 同一套 where 条件；不含 limit/offset。
	 */
	countMatching(filter: SearchFilter): number;
	/** 按 kind 分组的条数（同 countMatching 条件；给分类计数片用）。 */
	countByKind(filter: SearchFilter): Record<string, number>;
	/** 库里出现过的所有 scope（按前缀挑要修剪的作用域用）。 */
	listScopes(): string[];
	/**
	 * 把某个 scope 修剪到至多 `keep` 条：按 `created_at` 最旧优先删，
	 * 保护 `protectKinds` 与被 `supersededBy` 引用的行；`global` 拒绝修剪（抛错）。
	 * 返回实际删除条数（只给调用方记数用，不含任何正文）。
	 */
	pruneOldest(scope: string, keep: number, options?: PruneOptions): number;
	/**
	 * 硬删一个 scope 的全部记忆 + 原文档案 + FTS 镜像（2026-12-21 永久删除真删）。
	 * 会话作用域（`session:<内部会话 id>`）随会话永久删除；调用方只传要删的 scope。
	 * 返回删除条数与被删记忆 id（供清理指向它们的晋升建议行，不返回正文）。
	 */
	purgeScope(scope: string): { records: number; documents: number; memoryIds: string[] };
	/**
	 * 把 `from` 的全部记忆与原文档案整体改挂到 `to`（2026-11-17 项目合并/记忆迁移）。
	 *
	 * 纯搬家：不合并重复、不改 kind、不动 superseded 引用（引用存的是记录 id）。
	 * **FTS 不用重灌**：`memory_fts` 只镜像 content 与 content_id，不含 scope。
	 * 返回搬走的行数，供调用方如实回报（不做"搬了 0 条算成功"的掩盖）。
	 */
	moveScope(from: string, to: string): { records: number; documents: number };
	/** 把某个 scope 的全部记忆软封存（写 archived_at；行还在，可再被 move 取走）。 */
	archiveScope(scope: string): number;
	/** 是否真的能做文本检索（2026-11-04 批次三）；内存实现恒 false。 */
	ftsAvailable(): boolean;
	/** 原文档案：写入一份（按 id upsert）。 */
	putDocument(document: MemoryDocument): void;
	/** 原文档案：按 id 取。 */
	getDocument(id: string): MemoryDocument | undefined;
	/** 原文档案：按 scope / 时间列；`includeContent=false` 时 content 置空（列表页省流量）。 */
	searchDocuments(filter: SearchFilter & { includeContent?: boolean }): MemoryDocument[];
	/** 原文档案：某个 scope 的份数。 */
	countDocuments(scope: string): number;
	// ── 四层派生（2026-12-23）：注入快照 / 主题画像 ──
	/** 整体替换某 scope 的注入快照（重算幂等；同一 scope 一个 section 一行）。 */
	replaceInjectSnapshots(scope: string, snapshots: MemoryInjectSnapshot[]): void;
	listInjectSnapshots(scope: string, section?: InjectSection): MemoryInjectSnapshot[];
	/** 整体替换某 scope 的主题画像（重算幂等）。 */
	replaceProfiles(scope: string, profiles: MemoryProfile[]): void;
	listProfiles(scope: string, category?: ProfileCategory): MemoryProfile[];
	/** 来源 claim 被作废 / 归档 / 删除时把引用它的画像标 stale；返回受影响条数。 */
	markProfilesStaleByClaims(scope: string, claimIds: string[]): number;
	// ── 语义向量（2026-12-24）────────────────────────────────
	/**
	 * 写入 / 覆盖一条记录的向量（按 memoryId upsert）。
	 * `contentHash` 与正文对不上时由调用方重算——store 不做"正文变了就删向量"的判断，
	 * 但 `put` / `patch(content)` 改了正文会**主动删掉**旧向量，避免拿过期向量算相似度。
	 */
	putEmbedding(row: {
		memoryId: string;
		model: string;
		dim: number;
		vector: ArrayLike<number>;
		contentHash: string;
		updatedAt: string;
	}): void;
	/** 读向量本体（召回算余弦；默认只给 active 记录）。 */
	listEmbeddings(filter: EmbeddingFilter): EmbeddingVectorRow[];
	/** 只读向量元信息（回填对账用，不加载向量本体）。 */
	listEmbeddingHashes(filter: EmbeddingFilter): EmbeddingRow[];
	deleteEmbedding(memoryId: string): void;
	countEmbeddings(model?: string): number;
	// ── L1 注入留痕（2026-12-24）─────────────────────────────
	/** 追加一条注入留痕（每轮一行）。 */
	appendInjectTrace(trace: MemoryInjectTrace): void;
	/** 最近的注入留痕（按时间新→旧）。 */
	listInjectTraces(options?: { scopes?: string[]; limit?: number }): MemoryInjectTrace[];
	getInjectTrace(id: string): MemoryInjectTrace | undefined;
	/** 只保留最近 `keep` 条留痕，返回删掉几条。 */
	pruneInjectTraces(keep: number): number;
	/**
	 * 事务（2026-12-24）：把 `fn` 里的多次写入包成一个原子单元。
	 *
	 * sqlite 用 `BEGIN IMMEDIATE`（写者立刻拿锁，避免升级死锁），嵌套用 `SAVEPOINT`；
	 * 内存实现没有并发语义，直接执行。本票只提供能力，巩固 / 晋升由票2 接入。
	 * `fn` 抛错 → 回滚并把错误原样抛给调用方。
	 */
	transaction<T>(fn: () => T): T;
	close(): void;
}

const COLUMNS = [
	"id",
	"kind",
	"scope",
	"content",
	"importance",
	"veracity",
	"source",
	"created_at",
	"valid_until",
	"superseded_by",
	"recall_count",
	"last_recalled_at",
	"expires_at",
	"usage_count",
	"last_used_at",
	"doc_id",
	"quote",
	"quote_start",
	"quote_end",
	"archived_at",
	"mention_count",
	"promoted_from",
	"promotion_evidence",
	"source_ref",
	"superseded_at",
] as const;

function rowToRecord(row: Record<string, unknown>): MemoryRecord {
	return {
		id: String(row.id),
		kind: String(row.kind) as MemoryKind,
		scope: String(row.scope),
		content: String(row.content),
		importance: Number(row.importance),
		veracity: String(row.veracity) as MemoryRecord["veracity"],
		source: String(row.source),
		createdAt: String(row.created_at),
		validUntil: row.valid_until === null ? null : String(row.valid_until),
		supersededBy: row.superseded_by === null ? null : String(row.superseded_by),
		recallCount: Number(row.recall_count),
		lastRecalledAt:
			row.last_recalled_at === null ? null : String(row.last_recalled_at),
		expiresAt: row.expires_at === null || row.expires_at === undefined ? null : String(row.expires_at),
		usageCount: row.usage_count === null || row.usage_count === undefined ? 0 : Number(row.usage_count),
		lastUsedAt:
			row.last_used_at === null || row.last_used_at === undefined ? null : String(row.last_used_at),
		docId: row.doc_id === null || row.doc_id === undefined ? null : String(row.doc_id),
		quote: row.quote === null || row.quote === undefined ? null : String(row.quote),
		quoteStart:
			row.quote_start === null || row.quote_start === undefined ? null : Number(row.quote_start),
		quoteEnd: row.quote_end === null || row.quote_end === undefined ? null : Number(row.quote_end),
		archivedAt:
			row.archived_at === null || row.archived_at === undefined ? null : String(row.archived_at),
		mentionCount:
			row.mention_count === null || row.mention_count === undefined ? 0 : Number(row.mention_count),
		promotedFrom:
			row.promoted_from === null || row.promoted_from === undefined ? null : String(row.promoted_from),
		promotionEvidence:
			row.promotion_evidence === null || row.promotion_evidence === undefined
				? null
				: String(row.promotion_evidence),
		sourceRef: row.source_ref === null || row.source_ref === undefined ? null : String(row.source_ref),
		supersededAt:
			row.superseded_at === null || row.superseded_at === undefined ? null : String(row.superseded_at),
	};
}

function rowToDocument(row: Record<string, unknown>): MemoryDocument {
	return {
		id: String(row.id),
		scope: String(row.scope),
		title: row.title === null || row.title === undefined ? "" : String(row.title),
		content: row.content === null || row.content === undefined ? "" : String(row.content),
		source: String(row.source),
		sourceRef: row.source_ref === null || row.source_ref === undefined ? null : String(row.source_ref),
		sha256: row.sha256 === null || row.sha256 === undefined ? null : String(row.sha256),
		chars: Number(row.chars ?? 0),
		createdAt: String(row.created_at),
		updatedAt: row.updated_at === null || row.updated_at === undefined ? null : String(row.updated_at),
	};
}

function parseIdArray(raw: unknown): string[] {
	try {
		const parsed = JSON.parse(String(raw ?? "[]"));
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

function rowToInjectSnapshot(row: Record<string, unknown>): MemoryInjectSnapshot {
	return {
		ownerScope: String(row.owner_scope),
		section: String(row.section) as InjectSection,
		contentMd: String(row.content_md),
		sourceClaimIds: parseIdArray(row.source_claim_ids),
		generatedAt: String(row.generated_at),
		hash: String(row.hash),
	};
}

function rowToProfile(row: Record<string, unknown>): MemoryProfile {
	return {
		ownerScope: String(row.owner_scope),
		category: String(row.category) as ProfileCategory,
		subjectKey: String(row.subject_key),
		contentMd: String(row.content_md),
		derivedFrom: parseIdArray(row.derived_from),
		generatedAt: String(row.generated_at),
		status: row.status === "stale" ? "stale" : "active",
	};
}

function rowToEmbeddingRow(row: Record<string, unknown>): EmbeddingRow {
	return {
		memoryId: String(row.memory_id),
		model: String(row.model),
		dim: Number(row.dim),
		contentHash: String(row.content_hash),
		updatedAt: String(row.updated_at),
	};
}

/** 留痕的 entries / scopes 是 JSON 列；坏 JSON 一律当空数组（留痕不该让读库炸掉）。 */
function parseJsonArray<T>(raw: unknown, guard: (item: unknown) => item is T): T[] {
	try {
		const parsed = JSON.parse(String(raw ?? "[]"));
		return Array.isArray(parsed) ? parsed.filter(guard) : [];
	} catch {
		return [];
	}
}

function isTraceEntry(item: unknown): item is MemoryInjectTrace["entries"][number] {
	return Boolean(item) && typeof item === "object" && typeof (item as { id?: unknown }).id === "string";
}

function rowToInjectTrace(row: Record<string, unknown>): MemoryInjectTrace {
	const gate = String(row.gate);
	return {
		id: String(row.id),
		at: String(row.at),
		scopes: parseJsonArray(row.scopes, (item): item is string => typeof item === "string"),
		queryHash: String(row.query_hash),
		queryChars: Number(row.query_chars ?? 0),
		limit: Number(row.limit_n ?? 0),
		maxChars: Number(row.max_chars ?? 0),
		usedChars: Number(row.used_chars ?? 0),
		gate: gate === "keyword" || gate === "semantic" ? gate : "none",
		vectorUsed: Number(row.vector_used ?? 0) === 1,
		entries: parseJsonArray(row.entries, isTraceEntry),
	};
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
	id               TEXT PRIMARY KEY,
	kind             TEXT NOT NULL,
	scope            TEXT NOT NULL,
	content          TEXT NOT NULL,
	importance       REAL NOT NULL,
	veracity         TEXT NOT NULL,
	source           TEXT NOT NULL,
	created_at       TEXT NOT NULL,
	valid_until      TEXT,
	superseded_by    TEXT,
	recall_count     INTEGER NOT NULL DEFAULT 0,
	last_recalled_at TEXT,
	expires_at       TEXT,
	usage_count      INTEGER NOT NULL DEFAULT 0,
	last_used_at     TEXT,
	doc_id           TEXT,
	quote            TEXT,
	quote_start      INTEGER,
	quote_end        INTEGER,
	archived_at      TEXT,
	mention_count    INTEGER NOT NULL DEFAULT 0,
	promoted_from    TEXT,
	promotion_evidence TEXT,
	source_ref       TEXT,
	superseded_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_memories_scope   ON memories(scope);
CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at);

CREATE TABLE IF NOT EXISTS memory_documents (
	id          TEXT PRIMARY KEY,
	scope       TEXT NOT NULL,
	title       TEXT,
	content     TEXT NOT NULL,
	source      TEXT NOT NULL,
	source_ref  TEXT,
	sha256      TEXT,
	chars       INTEGER NOT NULL DEFAULT 0,
	created_at  TEXT NOT NULL,
	updated_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_documents_scope ON memory_documents(scope, created_at);

CREATE TABLE IF NOT EXISTS memory_inject_snapshots (
	owner_scope      TEXT NOT NULL,
	section          TEXT NOT NULL,
	content_md       TEXT NOT NULL,
	source_claim_ids TEXT NOT NULL DEFAULT '[]',
	generated_at     TEXT NOT NULL,
	hash             TEXT NOT NULL,
	PRIMARY KEY (owner_scope, section)
);

CREATE TABLE IF NOT EXISTS memory_profiles (
	owner_scope  TEXT NOT NULL,
	category     TEXT NOT NULL,
	subject_key  TEXT NOT NULL,
	content_md   TEXT NOT NULL,
	derived_from TEXT NOT NULL DEFAULT '[]',
	generated_at TEXT NOT NULL,
	status       TEXT NOT NULL DEFAULT 'active',
	PRIMARY KEY (owner_scope, category, subject_key)
);

-- 语义向量（2026-12-24）：Float32 BLOB，不引向量库；千级规模暴力余弦。
CREATE TABLE IF NOT EXISTS memory_embeddings (
	memory_id    TEXT PRIMARY KEY,
	model        TEXT NOT NULL,
	dim          INTEGER NOT NULL,
	vector       BLOB NOT NULL,
	content_hash TEXT NOT NULL,
	updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_model ON memory_embeddings(model);

-- L1 注入留痕（2026-12-24）：每轮一行，只记 id / 预算 / 字数，不记用户原话。
CREATE TABLE IF NOT EXISTS memory_inject_traces (
	id          TEXT PRIMARY KEY,
	at          TEXT NOT NULL,
	scopes      TEXT NOT NULL DEFAULT '[]',
	query_hash  TEXT NOT NULL,
	query_chars INTEGER NOT NULL DEFAULT 0,
	limit_n     INTEGER NOT NULL DEFAULT 0,
	max_chars   INTEGER NOT NULL DEFAULT 0,
	used_chars  INTEGER NOT NULL DEFAULT 0,
	gate        TEXT NOT NULL DEFAULT 'none',
	vector_used INTEGER NOT NULL DEFAULT 0,
	entries     TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_memory_inject_traces_at ON memory_inject_traces(at);
`;

const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
	content,
	content_id UNINDEXED,
	tokenize='trigram'
);
`;

const MAX_FTS_GRAMS = 24;

function buildFtsMatch(text: string): string | null {
	const cleaned = text.replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, " ").trim();
	if (!cleaned) return null;

	const grams = new Set<string>();
	outer: for (const chunk of cleaned.split(/\s+/)) {
		if (!chunk) continue;
		const normalized = /\p{Script=Han}/u.test(chunk) ? chunk : chunk.toLowerCase();
		for (let index = 0; index + 3 <= normalized.length; index += 1) {
			grams.add(normalized.slice(index, index + 3));
			if (grams.size >= MAX_FTS_GRAMS) break outer;
		}
	}
	if (grams.size === 0) return null;

	// FTS5 字符串字面量：整体双引号，内部双引号转义成两个。
	return [...grams].map((gram) => `"${gram.replace(/"/g, '""')}"`).join(" OR ");
}

export interface SqliteMemoryStoreOptions {
	/** 是否启用 FTS5 trigram 候选集（2026-11-04 批次三）。默认 true；false = 回到批次一行为。 */
	fts?: boolean;
	/**
	 * 落盘前凭据打码（2026-11-09 T4 §2）。不传 = 读 `MEMORY_REDACT`（默认开）；
	 * 传 false = 直通（回滚）。唯一收口点在 `put()` / `patch(content)`：
	 * 工具、抽取、导入、巩固、日记摄入全都走这里。
	 */
	redact?: boolean;
}

export interface InMemoryStoreOptions {
	redact?: boolean;
}

export { COLUMNS, FTS_SCHEMA, MAX_FTS_GRAMS, SCHEMA, buildFtsMatch, rowToDocument, rowToEmbeddingRow, rowToInjectSnapshot, rowToInjectTrace, rowToProfile, rowToRecord };
