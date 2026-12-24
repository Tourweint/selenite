/**
 * store-in-memory-store
 *
 * 2026-11-14 从 store.ts 的 L598–L723 整段切出；正文原文搬运，未改一行实现。
 * 内含：InMemoryStore
 */

import { memoryRedactEnabled, redactSecrets } from "./redact.ts";
import { MemoryDocument, MemoryInjectSnapshot, MemoryInjectTrace, MemoryProfile, MemoryRecord, ProfileCategory, InjectSection } from "./types.ts";
import type { EmbeddingFilter, EmbeddingRow, EmbeddingVectorRow, InMemoryStoreOptions, MemoryStore, PruneOptions, SearchFilter } from "./store-memory-store.ts";

export class InMemoryStore implements MemoryStore {
	private readonly rows = new Map<string, MemoryRecord>();
	private readonly documents = new Map<string, MemoryDocument>();
	private readonly snapshots = new Map<string, MemoryInjectSnapshot>();
	private readonly profiles = new Map<string, MemoryProfile>();
	/** 语义向量（2026-12-24）：与 sqlite 版同口径，存 Float32。 */
	private readonly embeddings = new Map<string, EmbeddingVectorRow>();
	/** L1 注入留痕（2026-12-24）。 */
	private readonly traces = new Map<string, MemoryInjectTrace>();
	private readonly redact: boolean;

	constructor(options: InMemoryStoreOptions = {}) {
		this.redact = options.redact ?? memoryRedactEnabled();
	}

	private snapshotMapKey(scope: string, section: string): string {
		return `${scope}\u0000${section}`;
	}

	private profileMapKey(scope: string, category: string, subjectKey: string): string {
		return `${scope}\u0000${category}\u0000${subjectKey}`;
	}

	/**
	 * 没有索引，`filter.text` 一律忽略（2026-11-04 批次三的刻意行为）。
	 * 批次一的窗口用例（"灯塔"）就靠这一点原样成立。
	 */
	ftsAvailable(): boolean {
		return false;
	}

	put(record: MemoryRecord): void {
		const content = this.redact ? redactSecrets(record.content) : record.content;
		const previous = this.rows.get(record.id);
		// 与 SQLite 版同口径：这两列有默认值，缺省按 0 / null 落，读出来形状一致。
		this.rows.set(record.id, {
			...record,
			content,
			usageCount: record.usageCount ?? 0,
			lastUsedAt: record.lastUsedAt ?? null,
			docId: record.docId ?? null,
			quote: record.quote ?? null,
			quoteStart: record.quoteStart ?? null,
			quoteEnd: record.quoteEnd ?? null,
			archivedAt: record.archivedAt ?? null,
			mentionCount: record.mentionCount ?? 0,
			promotedFrom: record.promotedFrom ?? null,
			promotionEvidence: record.promotionEvidence ?? null,
			sourceRef: record.sourceRef ?? null,
			supersededAt: record.supersededAt ?? null,
		});
		// 正文变了旧向量作废（2026-12-24，与 sqlite 版同口径）。
		if (!previous || previous.content !== content) this.embeddings.delete(record.id);
	}

	get(id: string): MemoryRecord | undefined {
		const row = this.rows.get(id);
		return row ? { ...row } : undefined;
	}

	private matchesFilter(record: MemoryRecord, filter: SearchFilter): boolean {
		if (filter.scopes?.length && !filter.scopes.includes(record.scope)) return false;
		if (filter.kinds?.length && !filter.kinds.includes(record.kind)) return false;
		if (filter.excludeKinds?.length && filter.excludeKinds.includes(record.kind)) return false;
		if (filter.contains) {
			const needle = filter.contains.toLowerCase();
			if (!record.content.toLowerCase().includes(needle)) return false;
		}
		if (filter.since && record.createdAt < filter.since) return false;
		if (filter.ids?.length && !filter.ids.includes(record.id)) return false;
		if (filter.minChars !== undefined && record.content.length < filter.minChars) return false;
		if (filter.maxChars !== undefined && record.content.length > filter.maxChars) return false;
		if (filter.supersededOnly) {
			if (record.supersededBy === null) return false;
		} else if (!filter.includeSuperseded && record.supersededBy !== null) return false;
		if (!filter.includeArchived && record.archivedAt) return false;
		return true;
	}

	search(filter: SearchFilter): MemoryRecord[] {
		let rows = [...this.rows.values()].filter((row) => this.matchesFilter(row, filter));
		rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
		const offset = Math.max(0, Math.floor(filter.offset ?? 0));
		if (offset > 0) rows = rows.slice(offset);
		return filter.limit ? rows.slice(0, filter.limit) : rows;
	}

	countMatching(filter: SearchFilter): number {
		let count = 0;
		for (const row of this.rows.values()) {
			if (this.matchesFilter(row, filter)) count += 1;
		}
		return count;
	}

	countByKind(filter: SearchFilter): Record<string, number> {
		const out: Record<string, number> = {};
		for (const row of this.rows.values()) {
			if (!this.matchesFilter(row, filter)) continue;
			out[row.kind] = (out[row.kind] ?? 0) + 1;
		}
		return out;
	}

	patch(id: string, patch: Partial<Omit<MemoryRecord, "id">>): void {
		const row = this.rows.get(id);
		if (!row) return;
		const next = { ...row, ...patch };
		if (this.redact && patch.content !== undefined) next.content = redactSecrets(next.content);
		this.rows.set(id, next);
		if (patch.content !== undefined) this.embeddings.delete(id);
	}

	remove(id: string): boolean {
		this.embeddings.delete(id);
		return this.rows.delete(id);
	}

	purgeScope(scope: string): { records: number; documents: number; memoryIds: string[] } {
		if (!scope) return { records: 0, documents: 0, memoryIds: [] };
		const memoryIds: string[] = [];
		for (const [id, row] of this.rows) {
			if (row.scope === scope) memoryIds.push(id);
		}
		for (const id of memoryIds) {
			this.rows.delete(id);
			this.embeddings.delete(id);
		}
		let documents = 0;
		for (const [id, document] of this.documents) {
			if (document.scope !== scope) continue;
			this.documents.delete(id);
			documents += 1;
		}
		return { records: memoryIds.length, documents, memoryIds };
	}

	count(scope?: string): number {
		if (!scope) return this.rows.size;
		return [...this.rows.values()].filter((r) => r.scope === scope).length;
	}

	countByScope(scope: string): number {
		return [...this.rows.values()].filter((r) => r.scope === scope && !r.archivedAt).length;
	}

	listScopes(): string[] {
		return [...new Set([...this.rows.values()].map((r) => r.scope))];
	}

	pruneOldest(scope: string, keep: number, options: PruneOptions = {}): number {
		if (scope === "global") {
			throw new Error("global scope 不做自动修剪：偏好与长期事实永不淘汰");
		}
		const cap = Math.max(0, Math.floor(keep));
		const kinds = options.kinds;
		const inScope = [...this.rows.values()].filter(
			(r) => r.scope === scope && !r.archivedAt && (!kinds?.length || kinds.includes(r.kind)),
		);
		const excess = inScope.length - cap;
		if (excess <= 0) return 0;

		const referenced = new Set<string>();
		if (options.protectReferenced) {
			for (const row of this.rows.values()) {
				if (row.supersededBy) referenced.add(row.supersededBy);
			}
		}
		const protectKinds = new Set(options.protectKinds ?? []);
		const deletable = inScope
			.filter((r) => !protectKinds.has(r.kind) && !referenced.has(r.id))
			.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
		const victims = deletable.slice(0, excess);
		for (const victim of victims) {
			this.rows.delete(victim.id);
			this.embeddings.delete(victim.id);
		}
		return victims.length;
	}

	moveScope(from: string, to: string): { records: number; documents: number } {
		if (!from || !to || from === to) return { records: 0, documents: 0 };
		let records = 0;
		for (const [id, row] of this.rows) {
			if (row.scope !== from) continue;
			this.rows.set(id, { ...row, scope: to });
			records += 1;
		}
		let documents = 0;
		for (const [id, document] of this.documents) {
			if (document.scope !== from) continue;
			this.documents.set(id, { ...document, scope: to });
			documents += 1;
		}
		return { records, documents };
	}

	archiveScope(scope: string): number {
		if (!scope) return 0;
		const at = new Date().toISOString();
		let archived = 0;
		for (const [id, row] of this.rows) {
			if (row.scope !== scope || row.archivedAt) continue;
			this.rows.set(id, { ...row, archivedAt: at });
			archived += 1;
		}
		return archived;
	}

	// ── 原文档案（2026-11-16 记忆原子化）──────────────────────

	putDocument(document: MemoryDocument): void {
		const content = this.redact ? redactSecrets(document.content) : document.content;
		this.documents.set(document.id, {
			...document,
			content,
			chars: content.length,
		});
	}

	getDocument(id: string): MemoryDocument | undefined {
		const document = this.documents.get(id);
		return document ? { ...document } : undefined;
	}

	searchDocuments(filter: SearchFilter & { includeContent?: boolean }): MemoryDocument[] {
		let rows = [...this.documents.values()].filter(
			(document) => !filter.scopes?.length || filter.scopes.includes(document.scope),
		);
		rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
		const offset = Math.max(0, Math.floor(filter.offset ?? 0));
		if (offset > 0) rows = rows.slice(offset);
		const limit = filter.limit === undefined ? rows.length : Math.max(0, Math.floor(filter.limit));
		rows = rows.slice(0, limit);
		return filter.includeContent === false
			? rows.map((document) => ({ ...document, content: "" }))
			: rows.map((document) => ({ ...document }));
	}

	countDocuments(scope: string): number {
		return [...this.documents.values()].filter((document) => document.scope === scope).length;
	}

	// ── 四层派生（2026-12-23）────────────────────────────────

	replaceInjectSnapshots(scope: string, snapshots: MemoryInjectSnapshot[]): void {
		for (const [key, value] of [...this.snapshots]) {
			if (value.ownerScope === scope) this.snapshots.delete(key);
		}
		for (const snapshot of snapshots) {
			this.snapshots.set(this.snapshotMapKey(scope, snapshot.section), { ...snapshot, ownerScope: scope });
		}
	}

	listInjectSnapshots(scope: string, section?: InjectSection): MemoryInjectSnapshot[] {
		return [...this.snapshots.values()]
			.filter((snapshot) => snapshot.ownerScope === scope && (!section || snapshot.section === section))
			.sort((a, b) => a.section.localeCompare(b.section))
			.map((snapshot) => ({ ...snapshot, sourceClaimIds: [...snapshot.sourceClaimIds] }));
	}

	replaceProfiles(scope: string, profiles: MemoryProfile[]): void {
		for (const [key, value] of [...this.profiles]) {
			if (value.ownerScope === scope) this.profiles.delete(key);
		}
		for (const profile of profiles) {
			this.profiles.set(this.profileMapKey(scope, profile.category, profile.subjectKey), {
				...profile,
				ownerScope: scope,
				derivedFrom: [...profile.derivedFrom],
			});
		}
	}

	listProfiles(scope: string, category?: ProfileCategory): MemoryProfile[] {
		return [...this.profiles.values()]
			.filter((profile) => profile.ownerScope === scope && (!category || profile.category === category))
			.sort((a, b) => a.category.localeCompare(b.category) || a.subjectKey.localeCompare(b.subjectKey))
			.map((profile) => ({ ...profile, derivedFrom: [...profile.derivedFrom] }));
	}

	markProfilesStaleByClaims(scope: string, claimIds: string[]): number {
		if (!scope || claimIds.length === 0) return 0;
		const wanted = new Set(claimIds);
		let changed = 0;
		for (const [key, profile] of this.profiles) {
			if (profile.ownerScope !== scope || profile.status !== "active") continue;
			if (!profile.derivedFrom.some((id) => wanted.has(id))) continue;
			this.profiles.set(key, { ...profile, status: "stale" });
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
		const vector = new Float32Array(row.vector.length);
		for (let index = 0; index < row.vector.length; index += 1) {
			vector[index] = row.vector[index] as number;
		}
		this.embeddings.set(row.memoryId, {
			memoryId: row.memoryId,
			model: row.model,
			dim: row.dim,
			contentHash: row.contentHash,
			updatedAt: row.updatedAt,
			vector,
		});
	}

	/** 与 sqlite 版同口径：默认只看 active 记录。 */
	private embeddingRows(filter: EmbeddingFilter): EmbeddingVectorRow[] {
		const out: EmbeddingVectorRow[] = [];
		for (const row of this.embeddings.values()) {
			const record = this.rows.get(row.memoryId);
			if (!record || record.supersededBy !== null || record.archivedAt) continue;
			if (filter.scopes?.length && !filter.scopes.includes(record.scope)) continue;
			if (filter.model && row.model !== filter.model) continue;
			if (filter.ids?.length && !filter.ids.includes(row.memoryId)) continue;
			out.push(row);
		}
		return out;
	}

	listEmbeddings(filter: EmbeddingFilter): EmbeddingVectorRow[] {
		return this.embeddingRows(filter).map((row) => ({ ...row, vector: new Float32Array(row.vector) }));
	}

	listEmbeddingHashes(filter: EmbeddingFilter): EmbeddingRow[] {
		return this.embeddingRows(filter).map((row) => ({
			memoryId: row.memoryId,
			model: row.model,
			dim: row.dim,
			contentHash: row.contentHash,
			updatedAt: row.updatedAt,
		}));
	}

	deleteEmbedding(memoryId: string): void {
		this.embeddings.delete(memoryId);
	}

	countEmbeddings(model?: string): number {
		let count = 0;
		for (const row of this.embeddings.values()) {
			if (!model || row.model === model) count += 1;
		}
		return count;
	}

	// ── L1 注入留痕（2026-12-24）─────────────────────────────

	appendInjectTrace(trace: MemoryInjectTrace): void {
		this.traces.set(trace.id, {
			...trace,
			scopes: [...trace.scopes],
			entries: trace.entries.map((entry) => ({ ...entry })),
		});
	}

	listInjectTraces(options: { scopes?: string[]; limit?: number } = {}): MemoryInjectTrace[] {
		const wanted = options.scopes?.length ? new Set(options.scopes) : null;
		const limit = Math.max(1, Math.floor(options.limit ?? 50));
		return [...this.traces.values()]
			.filter((trace) => !wanted || trace.scopes.some((scope) => wanted.has(scope)))
			.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
			.slice(0, limit)
			.map((trace) => ({
				...trace,
				scopes: [...trace.scopes],
				entries: trace.entries.map((entry) => ({ ...entry })),
			}));
	}

	getInjectTrace(id: string): MemoryInjectTrace | undefined {
		const trace = this.traces.get(id);
		return trace
			? { ...trace, scopes: [...trace.scopes], entries: trace.entries.map((entry) => ({ ...entry })) }
			: undefined;
	}

	pruneInjectTraces(keep: number): number {
		const cap = Math.max(0, Math.floor(keep));
		const ordered = [...this.traces.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
		const victims = ordered.slice(cap);
		for (const victim of victims) this.traces.delete(victim.id);
		return victims.length;
	}

	/** 内存版没有并发语义：直接执行，失败照抛（与 sqlite 版"回滚"等价于"没落库"）。 */
	transaction<T>(fn: () => T): T {
		return fn();
	}

	close(): void {
		this.rows.clear();
		this.documents.clear();
		this.snapshots.clear();
		this.profiles.clear();
		this.embeddings.clear();
		this.traces.clear();
	}
}
