/**
 * store-sqlite-memory-store
 *
 * 2026-11-14 从 store.ts 的 L221–L595 整段切出；正文原文搬运，未改一行实现。
 * 内含：SqliteMemoryStore
 */

import { memoryRedactEnabled, redactSecrets } from "./redact.ts";
import { MemoryDocument, MemoryInjectSnapshot, MemoryInjectTrace, MemoryProfile, MemoryRecord, ProfileCategory, InjectSection } from "./types.ts";
import { bytesToVector, vectorToBytes } from "./embedding.ts";
import { DatabaseSync } from "node:sqlite";
import { COLUMNS, FTS_SCHEMA, SCHEMA, buildFtsMatch, rowToDocument, rowToEmbeddingRow, rowToInjectSnapshot, rowToInjectTrace, rowToProfile, rowToRecord } from "./store-memory-store.ts";
import type { EmbeddingFilter, EmbeddingRow, EmbeddingVectorRow, MemoryStore, PruneOptions, SearchFilter, SqliteMemoryStoreOptions } from "./store-memory-store.ts";

export class SqliteMemoryStore implements MemoryStore {
	private readonly db: DatabaseSync;
	private readonly ftsEnabled: boolean;
	private readonly redact: boolean;
	/** 事务嵌套深度（0 = 不在事务里；>0 = 当前在 SAVEPOINT 里）。 */
	private txDepth = 0;

	constructor(path: string, options: SqliteMemoryStoreOptions = {}) {
		this.db = new DatabaseSync(path);
		this.db.exec(SCHEMA);
		this.ensureColumns();
		this.redact = options.redact ?? memoryRedactEnabled();
		this.ftsEnabled = options.fts !== false && this.initFts();
	}

	/**
	 * 老库补列（2026-11-09 T4 §3；2026-11-10 批 17 §三补 usage 两列）：`CREATE TABLE IF NOT EXISTS`
	 * 只对新库生效，已有 `memory.db` 不会因为 SCHEMA 改了长出新列。个人记忆量级，ALTER 瞬时完成；
	 * 不做版本表——一列一判，比半成品的迁移框架更稳。
	 */
	private ensureColumns(): void {
		const columns = this.db.prepare("PRAGMA table_info(memories)").all() as Array<{
			name?: unknown;
		}>;
		const names = new Set(columns.map((column) => String(column.name)));
		const additions: Array<[string, string]> = [
			["expires_at", "TEXT"],
			["usage_count", "INTEGER NOT NULL DEFAULT 0"],
			["last_used_at", "TEXT"],
			["doc_id", "TEXT"],
			["quote", "TEXT"],
			["quote_start", "INTEGER"],
			["quote_end", "INTEGER"],
			["archived_at", "TEXT"],
			["mention_count", "INTEGER NOT NULL DEFAULT 0"],
			["promoted_from", "TEXT"],
			["promotion_evidence", "TEXT"],
			["source_ref", "TEXT"],
			["superseded_at", "TEXT"],
		];
		for (const [name, ddl] of additions) {
			if (!names.has(name)) this.db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${ddl}`);
		}
	}

	/**
	 * 建镜像虚表 + 对账。探测失败（SQLite 没编 FTS5 / 没有 trigram）返回 false，
	 * 全链路静默退回窗口路径 —— 记忆检索不该让服务起不来。
	 */
	private initFts(): boolean {
		try {
			this.db.exec(FTS_SCHEMA);
			const mirrored = this.db.prepare("SELECT COUNT(*) AS n FROM memory_fts").get() as {
				n: number;
			};
			const stored = this.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as {
				n: number;
			};
			// 批次三之前的旧库没有镜像行：行数对不上就整表重灌，不需要迁移脚本。
			if (Number(mirrored.n) !== Number(stored.n)) this.rebuildFts();
			return true;
		} catch {
			return false;
		}
	}

	/** 清空重灌。只在构造对账时调用（个人记忆量级，几毫秒）。 */
	private rebuildFts(): void {
		this.db.exec("DELETE FROM memory_fts");
		this.db
			.prepare("INSERT INTO memory_fts (content, content_id) SELECT content, id FROM memories")
			.run();
	}

	ftsAvailable(): boolean {
		return this.ftsEnabled;
	}

	put(record: MemoryRecord): void {
		// 隐私收口点（2026-11-09 T4 §2）：所有写入方（remember / 抽取 / 导入 / 巩固 /
		// 日记摄入）最终都走这里。只改 content，其余字段原样落库。
		const content = this.redact ? redactSecrets(record.content) : record.content;
		// 正文变了旧向量就作废（2026-12-24）：先看一眼旧正文，避免"没变也白删一次向量"。
		const previous = this.db
			.prepare("SELECT content FROM memories WHERE id = ?")
			.get(record.id) as { content?: unknown } | undefined;
		this.db
			.prepare(
				`INSERT INTO memories (${COLUMNS.join(", ")})
				 VALUES (${COLUMNS.map(() => "?").join(", ")})
				 ON CONFLICT(id) DO UPDATE SET
				   kind=excluded.kind, scope=excluded.scope, content=excluded.content,
				   importance=excluded.importance, veracity=excluded.veracity,
				   source=excluded.source, valid_until=excluded.valid_until,
				   superseded_by=excluded.superseded_by, expires_at=excluded.expires_at,
				   doc_id=excluded.doc_id, quote=excluded.quote,
				   quote_start=excluded.quote_start, quote_end=excluded.quote_end,
				   archived_at=excluded.archived_at,
				   mention_count=excluded.mention_count,
				   promoted_from=excluded.promoted_from,
				   promotion_evidence=excluded.promotion_evidence,
				   source_ref=excluded.source_ref,
				   superseded_at=excluded.superseded_at`,
			)
			.run(
				record.id,
				record.kind,
				record.scope,
				content,
				record.importance,
				record.veracity,
				record.source,
				record.createdAt,
				record.validUntil,
				record.supersededBy,
				record.recallCount,
				record.lastRecalledAt,
				record.expiresAt ?? null,
				record.usageCount ?? 0,
				record.lastUsedAt ?? null,
				record.docId ?? null,
				record.quote ?? null,
				record.quoteStart ?? null,
				record.quoteEnd ?? null,
				record.archivedAt ?? null,
				record.mentionCount ?? 0,
				record.promotedFrom ?? null,
				record.promotionEvidence ?? null,
				record.sourceRef ?? null,
				record.supersededAt ?? null,
			);
		// 镜像维护：put 一律 delete+insert（upsert 可能换了 content）
		if (this.ftsEnabled) this.replaceFtsRow(record.id, content);
		// 向量维护（2026-12-24）：正文变了就删旧向量，等回填重算；没变则保留。
		if (!previous || String(previous.content) !== content) this.deleteEmbedding(record.id);
	}

	private replaceFtsRow(id: string, content: string): void {
		this.db.prepare("DELETE FROM memory_fts WHERE content_id = ?").run(id);
		this.db
			.prepare("INSERT INTO memory_fts (content, content_id) VALUES (?, ?)")
			.run(content, id);
	}

	get(id: string): MemoryRecord | undefined {
		const row = this.db
			.prepare("SELECT * FROM memories WHERE id = ?")
			.get(id) as Record<string, unknown> | undefined;
		return row ? rowToRecord(row) : undefined;
	}

	search(filter: SearchFilter): MemoryRecord[] {
		// text 只是"候选集来源提示"（2026-11-04 批次三）：切不出 3-gram 就当没给。
		if (this.ftsEnabled && filter.text) {
			const match = buildFtsMatch(filter.text);
			if (match) {
				try {
					// relevance（2026-12-05）：FTS 命中单独按 bm25 取，不吃最近窗口的 LIMIT；
					// recency 是默认旧行为，不动。
					return this.searchRows(
						filter,
						match,
						filter.order === "relevance" ? "relevance" : "recency",
					);
				} catch {
					// MATCH 抛错（极端输入 / 老版本 SQLite）→ 静默回落窗口路径
				}
			}
		}
		return this.searchRows(filter);
	}

	/**
	 * 窗口 SQL 的 where 收口（2026-11-13）：搜索 / 计数 / 分页共用同一套条件，
	 * 避免"列表算一套、计数算另一套"漂移。
	 */
	private whereOf(
		filter: SearchFilter,
		ftsMatch?: string,
		alias?: string,
	): { sql: string; params: (string | number)[] } {
		const where: string[] = [];
		const params: (string | number)[] = [];
		// relevance 查询要 JOIN `memory_fts`，两张表都有 `content`：所有正表列统一加别名前缀。
		const p = alias ? `${alias}.` : "";

		if (ftsMatch) {
			where.push(`${p}id IN (SELECT content_id FROM memory_fts WHERE memory_fts MATCH ?)`);
			params.push(ftsMatch);
		}
		if (filter.scopes?.length) {
			where.push(`${p}scope IN (${filter.scopes.map(() => "?").join(", ")})`);
			params.push(...filter.scopes);
		}
		if (filter.kinds?.length) {
			where.push(`${p}kind IN (${filter.kinds.map(() => "?").join(", ")})`);
			params.push(...filter.kinds);
		}
		if (filter.excludeKinds?.length) {
			where.push(`${p}kind NOT IN (${filter.excludeKinds.map(() => "?").join(", ")})`);
			params.push(...filter.excludeKinds);
		}
		if (filter.contains) {
			// 精确子串（不是 FTS 词袋候选）：设置页搜索要"搜什么有什么"。
			where.push(`instr(lower(${p}content), lower(?)) > 0`);
			params.push(filter.contains);
		}
		if (filter.since) {
			where.push(`${p}created_at >= ?`);
			params.push(filter.since);
		}
		if (filter.ids?.length) {
			where.push(`${p}id IN (${filter.ids.map(() => "?").join(", ")})`);
			params.push(...filter.ids);
		}
		if (filter.minChars !== undefined) {
			where.push(`length(${p}content) >= ?`);
			params.push(filter.minChars);
		}
		if (filter.maxChars !== undefined) {
			where.push(`length(${p}content) <= ?`);
			params.push(filter.maxChars);
		}
		if (filter.supersededOnly) {
			where.push(`${p}superseded_by IS NOT NULL`);
		} else if (!filter.includeSuperseded) {
			where.push(`${p}superseded_by IS NULL`);
		}
		if (!filter.includeArchived) {
			where.push(`${p}archived_at IS NULL`);
		}

		return {
			sql: where.length ? ` WHERE ${where.join(" AND ")}` : "",
			params,
		};
	}

	/**
	 * 窗口 SQL。传了 [ftsMatch] 就用镜像虚表先把候选 id 圈出来。
	 *
	 * superseded 的过滤在外层 `superseded_by IS NULL` —— 被取代的记录即使进了镜像也不进候选。
	 * FTS 命中 0 时这里返回空数组，**回落窗口路径是 retriever 的事**（它知道"0 命中"不是"没记忆"）。
	 */
	private searchRows(
		filter: SearchFilter,
		ftsMatch?: string,
		order: "recency" | "relevance" = "recency",
	): MemoryRecord[] {
		// limit / offset 用参数绑定，别把用户输入拼进 SQL。
		const limit =
			filter.limit === undefined ? 0 : Math.max(0, Math.floor(filter.limit));
		const offset = Math.max(0, Math.floor(filter.offset ?? 0));
		const params: (string | number)[] = [];
		let sql: string;

		if (order === "relevance" && ftsMatch) {
			// 字面相关候选（2026-12-05）：JOIN 虚表按 bm25 排序，LIMIT 只约束这一路，
			// 不再被 `created_at DESC` 的最近窗口切掉老记录。
			// `bm25()` 越小越相关，ASC = 最相关在前；同分再按时间新→旧保证确定性。
			const where = this.whereOf(filter, undefined, "m");
			params.push(ftsMatch, ...where.params);
			const extra = where.sql ? where.sql.replace(/^ WHERE /, " AND ") : "";
			sql =
				"SELECT m.* FROM memories m JOIN memory_fts ON memory_fts.content_id = m.id" +
				` WHERE memory_fts MATCH ?${extra} ORDER BY bm25(memory_fts) ASC, m.created_at DESC`;
		} else {
			const where = this.whereOf(filter, ftsMatch);
			params.push(...where.params);
			sql = `SELECT * FROM memories${where.sql} ORDER BY created_at DESC`;
		}

		if (limit > 0) {
			sql += " LIMIT ? OFFSET ?";
			params.push(limit, offset);
		} else if (offset > 0) {
			sql += " LIMIT -1 OFFSET ?";
			params.push(offset);
		}

		const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
		return rows.map(rowToRecord);
	}

	countMatching(filter: SearchFilter): number {
		const match = this.ftsEnabled && filter.text ? buildFtsMatch(filter.text) : null;
		const run = (withMatch: boolean): number => {
			const where = this.whereOf(filter, withMatch ? match ?? undefined : undefined);
			const row = this.db
				.prepare(`SELECT COUNT(*) AS n FROM memories${where.sql}`)
				.get(...where.params) as { n: number };
			return Number(row.n);
		};
		try {
			return run(Boolean(match));
		} catch {
			// MATCH 抛错 → 静默回落无 FTS 条件（与 searchRows 同口径）
			return run(false);
		}
	}

	countByKind(filter: SearchFilter): Record<string, number> {
		const match = this.ftsEnabled && filter.text ? buildFtsMatch(filter.text) : null;
		const run = (withMatch: boolean): Record<string, number> => {
			const where = this.whereOf(filter, withMatch ? match ?? undefined : undefined);
			const rows = this.db
				.prepare(`SELECT kind, COUNT(*) AS n FROM memories${where.sql} GROUP BY kind`)
				.all(...where.params) as Array<{ kind: string; n: number }>;
			const out: Record<string, number> = {};
			for (const row of rows) out[String(row.kind)] = Number(row.n);
			return out;
		};
		try {
			return run(Boolean(match));
		} catch {
			return run(false);
		}
	}

	patch(id: string, patch: Partial<Omit<MemoryRecord, "id">>): void {
		const map: Record<string, string> = {
			kind: "kind",
			scope: "scope",
			content: "content",
			importance: "importance",
			veracity: "veracity",
			source: "source",
			createdAt: "created_at",
			validUntil: "valid_until",
			supersededBy: "superseded_by",
			recallCount: "recall_count",
			lastRecalledAt: "last_recalled_at",
			expiresAt: "expires_at",
			usageCount: "usage_count",
			lastUsedAt: "last_used_at",
			docId: "doc_id",
			quote: "quote",
			quoteStart: "quote_start",
			quoteEnd: "quote_end",
			archivedAt: "archived_at",
			mentionCount: "mention_count",
			promotedFrom: "promoted_from",
			promotionEvidence: "promotion_evidence",
			sourceRef: "source_ref",
			supersededAt: "superseded_at",
		};

		const sets: string[] = [];
		const params: (string | number | null)[] = [];
		for (const [key, value] of Object.entries(patch)) {
			const column = map[key];
			if (!column) continue;
			// content 也是写入：同一把打码尺子，避免"改一条就漏一次"
			const stored =
				key === "content" && this.redact && typeof value === "string"
					? redactSecrets(value)
					: value;
			sets.push(`${column} = ?`);
			params.push(stored as string | number | null);
		}
		if (sets.length === 0) return;

		params.push(id);
		this.db.prepare(`UPDATE memories SET ${sets.join(", ")} WHERE id = ?`).run(...params);
		// 镜像维护：只有 content 变了才需要重灌这一行
		if (this.ftsEnabled && patch.content !== undefined) {
			const row = this.get(id);
			if (row) this.replaceFtsRow(id, row.content);
		}
		// 向量维护（2026-12-24）：正文变了旧向量作废。
		if (patch.content !== undefined) this.deleteEmbedding(id);
	}

	count(scope?: string): number {
		const row = scope
			? (this.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE scope = ?").get(scope) as {
					n: number;
				})
			: (this.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number });
		return Number(row.n);
	}

	countByScope(scope: string): number {
		const row = this.db
			.prepare("SELECT COUNT(*) AS n FROM memories WHERE scope = ? AND archived_at IS NULL")
			.get(scope) as { n: number };
		return Number(row.n);
	}

	listScopes(): string[] {
		const rows = this.db.prepare("SELECT DISTINCT scope FROM memories").all() as Array<
			Record<string, unknown>
		>;
		return rows.map((row) => String(row.scope));
	}

	/**
	 * 封顶修剪（2026-11-07）：一条 DELETE 子查询把最旧的、可删的行一次删掉。
	 *
	 * 两条 `DELETE` 共用同一个子查询（确定性 ORDER BY created_at, rowid）：先清 FTS 镜像、
	 * 再删正表，中间不动 `memories`，所以两次选中的行完全一致。全程同步、无 await，
	 * 单进程里不会被别的写入插进来。
	 */
	pruneOldest(scope: string, keep: number, options: PruneOptions = {}): number {
		if (scope === "global") {
			throw new Error("global scope 不做自动修剪：偏好与长期事实永不淘汰");
		}
		const cap = Math.max(0, Math.floor(keep));

		// 计数条件 = scope +（可选）kind 专属；删除条件在这之上再加保护项。
		// 不传 kinds 时 countParts 只有 scope = ?，与改动前 countByScope 等价。
		const countParts: string[] = ["scope = ?", "archived_at IS NULL"];
		const countParams: (string | number)[] = [scope];
		const kinds = options.kinds;
		if (kinds?.length) {
			countParts.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
			countParams.push(...kinds);
		}
		const total = Number(
			(
				this.db
					.prepare(`SELECT COUNT(*) AS n FROM memories WHERE ${countParts.join(" AND ")}`)
					.get(...countParams) as { n: number }
			).n,
		);
		const excess = total - cap;
		if (excess <= 0) return 0;

		const conditions: string[] = [...countParts];
		const params: (string | number)[] = [...countParams];
		const protectKinds = options.protectKinds ?? [];
		if (protectKinds.length) {
			conditions.push(`kind NOT IN (${protectKinds.map(() => "?").join(", ")})`);
			params.push(...protectKinds);
		}
		if (options.protectReferenced) {
			conditions.push(
				"id NOT IN (SELECT superseded_by FROM memories WHERE superseded_by IS NOT NULL)",
			);
		}
		const subquery =
			`SELECT id FROM memories WHERE ${conditions.join(" AND ")}` +
			" ORDER BY created_at ASC, rowid ASC LIMIT ?";
		const allParams = [...params, excess];

		if (this.ftsEnabled) {
			this.db
				.prepare(`DELETE FROM memory_fts WHERE content_id IN (${subquery})`)
				.run(...allParams);
		}
		// 向量同口径先删（子查询还指得到正表）。
		this.db
			.prepare(`DELETE FROM memory_embeddings WHERE memory_id IN (${subquery})`)
			.run(...allParams);
		const result = this.db
			.prepare(`DELETE FROM memories WHERE id IN (${subquery})`)
			.run(...allParams);
		return Number(result.changes);
	}

	remove(id: string): boolean {
		const existing = this.get(id);
		if (!existing) return false;
		this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
		// 镜像同步：不删的话下次 count 对账会把整表重灌（能自愈，但白做一次全表扫）
		if (this.ftsEnabled) this.db.prepare("DELETE FROM memory_fts WHERE content_id = ?").run(id);
		this.deleteEmbedding(id);
		return true;
	}

	/**
	 * 硬删一个 scope 的记忆 / 原文档案 / FTS 镜像（2026-12-21 永久删除真删）。
	 * 先查 id 供调用方清晋升建议引用；FTS 用子查询先删再删正表（同 pruneOldest 口径）。
	 */
	purgeScope(scope: string): { records: number; documents: number; memoryIds: string[] } {
		if (!scope) return { records: 0, documents: 0, memoryIds: [] };
		const rows = this.db.prepare("SELECT id FROM memories WHERE scope = ?").all(scope) as Array<{
			id?: unknown;
		}>;
		const memoryIds = rows.map((row) => String(row.id));
		if (memoryIds.length > 0 && this.ftsEnabled) {
			this.db
				.prepare("DELETE FROM memory_fts WHERE content_id IN (SELECT id FROM memories WHERE scope = ?)")
				.run(scope);
		}
		// 向量先删（子查询还指得到正表）；正表删完就查不到了（2026-12-24）。
		this.db
			.prepare("DELETE FROM memory_embeddings WHERE memory_id IN (SELECT id FROM memories WHERE scope = ?)")
			.run(scope);
		const records = Number(
			(this.db.prepare("DELETE FROM memories WHERE scope = ?").run(scope) as { changes?: number })
				.changes ?? 0,
		);
		const documents = Number(
			(this.db
				.prepare("DELETE FROM memory_documents WHERE scope = ?")
				.run(scope) as { changes?: number }).changes ?? 0,
		);
		return { records, documents, memoryIds };
	}

	/**
	 * 整体改挂 scope（2026-11-17 项目合并/记忆迁移）。
	 *
	 * 刻意用两条 `UPDATE ... SET scope` 而不是"读出来逐条 put"：
	 * - `memory_fts` 只镜像 content / content_id，不含 scope → 不需要重灌；
	 * - 逐条 put 会按新默认值重写缺省列，等于借搬家改数据。
	 * `superseded_by` 存的是记录 id，同一 scope 整体搬走后引用仍然有效。
	 */
	moveScope(from: string, to: string): { records: number; documents: number } {
		if (!from || !to || from === to) return { records: 0, documents: 0 };
		const records = Number(
			this.db.prepare("UPDATE memories SET scope = ? WHERE scope = ?").run(to, from).changes,
		);
		const documents = Number(
			this.db.prepare("UPDATE memory_documents SET scope = ? WHERE scope = ?").run(to, from).changes,
		);
		return { records, documents };
	}

	/** 软封存一个 scope（写 archived_at）：行还在，默认列表与召回都看不到。 */
	archiveScope(scope: string): number {
		if (!scope) return 0;
		const result = this.db
			.prepare("UPDATE memories SET archived_at = ? WHERE scope = ? AND archived_at IS NULL")
			.run(new Date().toISOString(), scope);
		return Number(result.changes);
	}

	// ── 原文档案（2026-11-16 记忆原子化）──────────────────────

	putDocument(document: MemoryDocument): void {
		// 原文同样过凭据打码：导入文件的正文可能含密钥，不能借"档案"绕开收口点。
		const content = this.redact ? redactSecrets(document.content) : document.content;
		const chars = content.length;
		this.db
			.prepare(
				`INSERT INTO memory_documents (id, scope, title, content, source, source_ref, sha256, chars, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   scope=excluded.scope, title=excluded.title, content=excluded.content,
				   source=excluded.source, source_ref=excluded.source_ref, sha256=excluded.sha256,
				   chars=excluded.chars, updated_at=excluded.updated_at`,
			)
			.run(
				document.id,
				document.scope,
				document.title,
				content,
				document.source,
				document.sourceRef,
				document.sha256,
				chars,
				document.createdAt,
				document.updatedAt,
			);
	}

	getDocument(id: string): MemoryDocument | undefined {
		const row = this.db
			.prepare("SELECT * FROM memory_documents WHERE id = ?")
			.get(id) as Record<string, unknown> | undefined;
		return row ? rowToDocument(row) : undefined;
	}

	searchDocuments(filter: SearchFilter & { includeContent?: boolean }): MemoryDocument[] {
		const where: string[] = [];
		const params: (string | number)[] = [];
		if (filter.scopes?.length) {
			where.push(`scope IN (${filter.scopes.map(() => "?").join(", ")})`);
			params.push(...filter.scopes);
		}
		const sql =
			`SELECT id, scope, title, ${filter.includeContent === false ? "''" : "content"} AS content, ` +
			"source, source_ref, sha256, chars, created_at, updated_at " +
			`FROM memory_documents${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ` +
			"ORDER BY created_at DESC LIMIT ? OFFSET ?";
		const limit = Math.max(0, Math.floor(filter.limit ?? 100));
		const offset = Math.max(0, Math.floor(filter.offset ?? 0));
		const rows = this.db.prepare(sql).all(...params, limit, offset) as Record<string, unknown>[];
		return rows.map(rowToDocument);
	}

	countDocuments(scope: string): number {
		const row = this.db
			.prepare("SELECT COUNT(*) AS n FROM memory_documents WHERE scope = ?")
			.get(scope) as { n: number };
		return Number(row.n);
	}

	// ── 四层派生（2026-12-23）────────────────────────────────

	replaceInjectSnapshots(scope: string, snapshots: MemoryInjectSnapshot[]): void {
		this.db.prepare("DELETE FROM memory_inject_snapshots WHERE owner_scope = ?").run(scope);
		const insert = this.db.prepare(
			`INSERT INTO memory_inject_snapshots (owner_scope, section, content_md, source_claim_ids, generated_at, hash)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		);
		for (const snapshot of snapshots) {
			insert.run(
				scope,
				snapshot.section,
				snapshot.contentMd,
				JSON.stringify(snapshot.sourceClaimIds),
				snapshot.generatedAt,
				snapshot.hash,
			);
		}
	}

	listInjectSnapshots(scope: string, section?: InjectSection): MemoryInjectSnapshot[] {
		const rows = section
			? (this.db
					.prepare("SELECT * FROM memory_inject_snapshots WHERE owner_scope = ? AND section = ?")
					.all(scope, section) as Record<string, unknown>[])
			: (this.db
					.prepare("SELECT * FROM memory_inject_snapshots WHERE owner_scope = ? ORDER BY section")
					.all(scope) as Record<string, unknown>[]);
		return rows.map(rowToInjectSnapshot);
	}

	replaceProfiles(scope: string, profiles: MemoryProfile[]): void {
		this.db.prepare("DELETE FROM memory_profiles WHERE owner_scope = ?").run(scope);
		const insert = this.db.prepare(
			`INSERT INTO memory_profiles (owner_scope, category, subject_key, content_md, derived_from, generated_at, status)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const profile of profiles) {
			insert.run(
				scope,
				profile.category,
				profile.subjectKey,
				profile.contentMd,
				JSON.stringify(profile.derivedFrom),
				profile.generatedAt,
				profile.status,
			);
		}
	}

	listProfiles(scope: string, category?: ProfileCategory): MemoryProfile[] {
		const rows = category
			? (this.db
					.prepare("SELECT * FROM memory_profiles WHERE owner_scope = ? AND category = ? ORDER BY category, subject_key")
					.all(scope, category) as Record<string, unknown>[])
			: (this.db
					.prepare("SELECT * FROM memory_profiles WHERE owner_scope = ? ORDER BY category, subject_key")
					.all(scope) as Record<string, unknown>[]);
		return rows.map(rowToProfile);
	}

	markProfilesStaleByClaims(scope: string, claimIds: string[]): number {
		if (!scope || claimIds.length === 0) return 0;
		const wanted = new Set(claimIds);
		const rows = this.db
			.prepare("SELECT category, subject_key, derived_from FROM memory_profiles WHERE owner_scope = ? AND status = 'active'")
			.all(scope) as Array<{ category?: unknown; subject_key?: unknown; derived_from?: unknown }>;
		let changed = 0;
		const update = this.db.prepare(
			"UPDATE memory_profiles SET status = 'stale' WHERE owner_scope = ? AND category = ? AND subject_key = ?",
		);
		for (const row of rows) {
			const ids = (() => {
				try {
					const parsed = JSON.parse(String(row.derived_from ?? "[]"));
					return Array.isArray(parsed) ? parsed.map(String) : [];
				} catch {
					return [];
				}
			})();
			if (!ids.some((id) => wanted.has(id))) continue;
			update.run(scope, String(row.category), String(row.subject_key));
			changed += 1;
		}
		return changed;
	}

	// ── 语义向量（2026-12-24）────────────────────────────────

	putEmbedding(row: {
		memoryId: string;
		model: string;
		dim: number;
		vector: ArrayLike<number>;
		contentHash: string;
		updatedAt: string;
	}): void {
		const bytes = vectorToBytes(Array.from(row.vector));
		this.db
			.prepare(
				`INSERT INTO memory_embeddings (memory_id, model, dim, vector, content_hash, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(memory_id) DO UPDATE SET
				   model=excluded.model, dim=excluded.dim, vector=excluded.vector,
				   content_hash=excluded.content_hash, updated_at=excluded.updated_at`,
			)
			.run(row.memoryId, row.model, row.dim, bytes, row.contentHash, row.updatedAt);
	}

	/** 向量查询的 where 收口：默认只看 active 记录（被取代 / 已归档的不参与相似度）。 */
	private embeddingWhere(filter: EmbeddingFilter): { sql: string; params: (string | number)[] } {
		const where = ["m.superseded_by IS NULL", "m.archived_at IS NULL"];
		const params: (string | number)[] = [];
		if (filter.scopes?.length) {
			where.push(`m.scope IN (${filter.scopes.map(() => "?").join(", ")})`);
			params.push(...filter.scopes);
		}
		if (filter.model) {
			where.push("e.model = ?");
			params.push(filter.model);
		}
		if (filter.ids?.length) {
			where.push(`e.memory_id IN (${filter.ids.map(() => "?").join(", ")})`);
			params.push(...filter.ids);
		}
		return { sql: ` WHERE ${where.join(" AND ")}`, params };
	}

	listEmbeddings(filter: EmbeddingFilter): EmbeddingVectorRow[] {
		const { sql, params } = this.embeddingWhere(filter);
		const rows = this.db
			.prepare(
				`SELECT e.memory_id, e.model, e.dim, e.vector, e.content_hash, e.updated_at
				 FROM memory_embeddings e JOIN memories m ON m.id = e.memory_id${sql}`,
			)
			.all(...params) as Record<string, unknown>[];
		return rows.map((row) => ({
			...rowToEmbeddingRow(row),
			vector: bytesToVector(row.vector as Uint8Array),
		}));
	}

	listEmbeddingHashes(filter: EmbeddingFilter): EmbeddingRow[] {
		const { sql, params } = this.embeddingWhere(filter);
		const rows = this.db
			.prepare(
				`SELECT e.memory_id, e.model, e.dim, e.content_hash, e.updated_at
				 FROM memory_embeddings e JOIN memories m ON m.id = e.memory_id${sql}`,
			)
			.all(...params) as Record<string, unknown>[];
		return rows.map(rowToEmbeddingRow);
	}

	deleteEmbedding(memoryId: string): void {
		this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(memoryId);
	}

	countEmbeddings(model?: string): number {
		const row = model
			? (this.db
					.prepare("SELECT COUNT(*) AS n FROM memory_embeddings WHERE model = ?")
					.get(model) as { n: number })
			: (this.db.prepare("SELECT COUNT(*) AS n FROM memory_embeddings").get() as { n: number });
		return Number(row.n);
	}

	// ── L1 注入留痕（2026-12-24）─────────────────────────────

	appendInjectTrace(trace: MemoryInjectTrace): void {
		this.db
			.prepare(
				`INSERT INTO memory_inject_traces
				   (id, at, scopes, query_hash, query_chars, limit_n, max_chars, used_chars, gate, vector_used, entries)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   at=excluded.at, scopes=excluded.scopes, query_hash=excluded.query_hash,
				   query_chars=excluded.query_chars, limit_n=excluded.limit_n,
				   max_chars=excluded.max_chars, used_chars=excluded.used_chars,
				   gate=excluded.gate, vector_used=excluded.vector_used, entries=excluded.entries`,
			)
			.run(
				trace.id,
				trace.at,
				JSON.stringify(trace.scopes),
				trace.queryHash,
				trace.queryChars,
				trace.limit,
				trace.maxChars,
				trace.usedChars,
				trace.gate,
				trace.vectorUsed ? 1 : 0,
				JSON.stringify(trace.entries),
			);
	}

	listInjectTraces(options: { scopes?: string[]; limit?: number } = {}): MemoryInjectTrace[] {
		// 留痕有上限（pruneInjectTraces），整表读出来在 JS 里过滤 scope 交集最省事：
		// scopes 是 JSON 列，SQL 侧做交集要么 json_each 要么 LIKE，都不如这里直观。
		const rows = this.db
			.prepare("SELECT * FROM memory_inject_traces ORDER BY at DESC, rowid DESC LIMIT 2000")
			.all() as Record<string, unknown>[];
		const wanted = options.scopes?.length ? new Set(options.scopes) : null;
		const traces = rows
			.map(rowToInjectTrace)
			.filter((trace) => !wanted || trace.scopes.some((scope) => wanted.has(scope)));
		const limit = Math.max(1, Math.floor(options.limit ?? 50));
		return traces.slice(0, limit);
	}

	getInjectTrace(id: string): MemoryInjectTrace | undefined {
		const row = this.db
			.prepare("SELECT * FROM memory_inject_traces WHERE id = ?")
			.get(id) as Record<string, unknown> | undefined;
		return row ? rowToInjectTrace(row) : undefined;
	}

	pruneInjectTraces(keep: number): number {
		const cap = Math.max(0, Math.floor(keep));
		const result = this.db
			.prepare(
				`DELETE FROM memory_inject_traces WHERE id NOT IN (
				   SELECT id FROM memory_inject_traces ORDER BY at DESC, rowid DESC LIMIT ?
				 )`,
			)
			.run(cap) as { changes?: number };
		return Number(result.changes ?? 0);
	}

	// ── 事务（2026-12-24）───────────────────────────────────

	transaction<T>(fn: () => T): T {
		const depth = this.txDepth;
		// 顶层用 IMMEDIATE：写者立刻拿锁，避免"先读后写"升级成死锁。
		if (depth === 0) this.db.exec("BEGIN IMMEDIATE");
		else this.db.exec(`SAVEPOINT sp_${depth}`);
		this.txDepth = depth + 1;
		try {
			const result = fn();
			this.txDepth = depth;
			if (depth === 0) this.db.exec("COMMIT");
			else this.db.exec(`RELEASE sp_${depth}`);
			return result;
		} catch (error) {
			this.txDepth = depth;
			try {
				if (depth === 0) this.db.exec("ROLLBACK");
				else this.db.exec(`ROLLBACK TO sp_${depth}`);
			} catch {
				// 回滚本身失败不掩盖原始错误：调用方要看到的是"为什么失败"。
			}
			throw error;
		}
	}

	close(): void {
		this.db.close();
	}
}
