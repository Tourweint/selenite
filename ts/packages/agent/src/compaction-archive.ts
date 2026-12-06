/**
 * 压缩摘要归档库（2026-12-04 P0，方案 `docs/设计方案/2026-12-04-压缩摘要分层管理.md`）。
 *
 * 内核每次压缩只留一份**滚动摘要**：新摘要把旧摘要合并进去，旧的不再独立存在。
 * 这个库在每次 `pi.compaction` entry 落盘时另存一份快照（明文摘要 + 压缩范围 + 时点 + 序号），
 * 按会话隔离——P1 的 `history_recall` 就查这里。
 *
 * 边界（照方案）：
 *  - **只存内核给的摘要，不重新摘要**；原文仍在 durable `entries`。
 *  - **独立 SQLite**（默认 `.data/compaction-archive.sqlite`，`COMPACTION_ARCHIVE_DB_PATH` 可覆盖），
 *    与 `chat-events` / 回执库同一个先例：生命周期、删除、检索语义都跟记忆库不同，不混库。
 *  - 每会话最多 `MAX_ROWS_PER_CONVERSATION` 条，超出按 `seq` 删最旧并同步删 FTS。
 *  - **全部 fail-open**：写失败只记枚举 / 条数 / 耗时，绝不抛到对话主链路，也绝不记正文。
 *  - 实时写入与回填共用 `(conversation_id, entry_id)` 幂等键；回填只在调用方显式触发，
 *    不做启动全库扫描（方案「明确不做」）。
 *
 * 检索（`search`）与编辑失效（`invalidateByTargets`）是 P1；硬约束账本（`constraint_ledger`）是 P2a，
 * 抽取规则在 `constraint-ledger.ts`，本文件只负责建表、写账本与按会话清理。
 * 编辑失效只置 `invalidated_at`，检索按它过滤。
 */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { contentText } from "@earendil-works/pi-ai";
import type { Conversation, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import {
	extractConstraints,
	MAX_ACTIVE_CONSTRAINTS,
	type ConstraintCandidate,
} from "./constraint-ledger.ts";

/** 默认落点：跟会话库 / 事件库同级，`.data` 已在 .gitignore。 */
const DEFAULT_DB_PATH = ".data/compaction-archive.sqlite";

/** 每会话保留多少条压缩摘要（方案常量，不做界面旋钮）。 */
export const MAX_ROWS_PER_CONVERSATION = 500;

/** 单次回填最多扫多少条原始 entry（约 25 页 × 200）。超出只记截断，下次接着扫。 */
export const DEFAULT_BACKFILL_MAX_ENTRIES = 5000;

/** 回填分页大小：与方案一致，200 一页。 */
const DEFAULT_BACKFILL_PAGE_SIZE = 200;

/**
 * 内核摘要的固定外壳（`pi-durable@1.4.0` `harness/compaction.js:12-13`）。
 * 摘要是 `SUMMARY_PREFIX + summary + SUMMARY_SUFFIX` 包在一条 user 消息里。
 * 文案变了也只影响剥离——剥不掉就整段保留，不丢数据。
 */
const SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

/** `pi.compaction` 的 kind 常量（`entries.d.ts` 的 CompactionEntry）。 */
const COMPACTION_KIND = "pi.compaction";

export interface ParsedCompactionEntry {
	/** 去掉外壳的摘要正文；剥不掉就是原文（trim 过）。 */
	summary: string;
	/** manual / threshold / overflow；拿不到为 null。 */
	reason: string | null;
	/** 压缩时点（entry.model[0].timestamp）；缺失回落写入时刻。 */
	createdAt: number;
	/** entry.head：压缩范围右界（不含）；缺失为 null。 */
	firstKeptEntryId: number | null;
}

export interface ArchiveEntryResult {
	inserted: boolean;
	/** 本会话第几次压缩（inserted 时有效）。 */
	seq?: number;
	/** 归档行 id（inserted 时有效）。 */
	id?: number;
}

export interface ArchiveRow {
	id: number;
	conversationId: number;
	conversationUuid: string | null;
	entryId: number;
	seq: number;
	summary: string;
	reason: string | null;
	firstKeptEntryId: number | null;
	fromEntryId: number | null;
	createdAt: number;
	invalidatedAt: number | null;
}

/**
 * 检索命中（P1 `history_recall` 用）。`matched=false` 表示查询没有关键词命中，
 * 返回的是"最近几条"兜底；`summary` 原样，长度截断交给工具层。
 */
export interface ArchiveSearchHit {
	seq: number;
	createdAt: number;
	reason: string | null;
	summary: string;
	matched: boolean;
}

/** 单次 MATCH 最多拼多少个词项（方案「检索质量」：最多 24 项）。 */
export const MAX_FTS_TERMS = 24;

/** FTS5 trigram 只索引 ≥3 字的片段；更短的查询直接走 LIKE。 */
const MIN_FTS_QUERY_CHARS = 3;

/** 检索查询的列形状；`matched` 由调用方按"命中的哪一路"补上。 */
interface ArchiveSearchRow {
	seq: number;
	createdAt: number;
	reason: string | null;
	summary: string;
}

export interface BackfillOptions {
	/** 单次最多扫多少条，默认 5000。 */
	maxEntries?: number;
	/** 分页大小，默认 200。 */
	pageSize?: number;
	/**
	 * 是否同步抽硬约束账本（P2a）。`false` = 只归档摘要；
	 * 不传按 `archiveEntry` 的默认走（写账本），生产调用方显式传开关值。
	 */
	ledger?: boolean;
}

/** 硬约束账本行（P2a；注入是 P2b，这里只给测试 / 探针 / 排障读回）。 */
export interface ConstraintRow {
	id: number;
	conversationId: number;
	key: string;
	value: string;
	sourceEntryId: number | null;
	sourceSeq: number | null;
	updatedAt: number;
	supersededAt: number | null;
}

/** 一条约束来自哪次压缩：entry / seq 只做追溯，回填 renumber 后允许偏差。 */
export interface ConstraintSource {
	entryId: number;
	seq: number;
	at: number;
}

export interface BackfillResult {
	/** 扫过的 entry 条数（含非压缩条目）。 */
	scanned: number;
	/** 新归档条数。 */
	archived: number;
	/** 命中幂等键、本来就在库里的条数。 */
	skipped: number;
	/**
	 * 失败次数：单条归档失败即**停止本页后续处理**（水位停在上一条成功处理的 entry，
	 * 下次从那里继续、重试失败条目）；整页读取失败也只记一次。
	 */
	failed: number;
	/** 到 maxEntries 上限还有下一页 = true。 */
	truncated: boolean;
	/** 回填结束时的 watermark（下次从这里继续）。 */
	watermark: number;
}

/** 摘要外壳剥离。没有外壳 = 原样返回（失败就整段保留）。 */
export function stripSummaryWrapper(text: string): string {
	let out = text;
	if (out.startsWith(SUMMARY_PREFIX)) out = out.slice(SUMMARY_PREFIX.length);
	else if (out.includes("<summary>")) out = out.slice(out.indexOf("<summary>") + "<summary>".length);
	if (out.endsWith(SUMMARY_SUFFIX)) out = out.slice(0, -SUMMARY_SUFFIX.length);
	else if (out.includes("</summary>")) out = out.slice(0, out.indexOf("</summary>"));
	return out.trim();
}

/** CJK（含扩展 A / 兼容表意 / 扩展 B 以后）：中文按 3-gram 切词。 */
function isCjkCodePoint(codePoint: number): boolean {
	return (
		(codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
		(codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
		(codePoint >= 0xf900 && codePoint <= 0xfaff) ||
		(codePoint >= 0x20000 && codePoint <= 0x2fa1f)
	);
}

/**
 * 关键词 → FTS5 trigram 的 MATCH 串（方案「检索质量」）：
 *  - CJK 连续段取全部 3-gram（重叠、去重）；
 *  - 英文 / 数字 / 下划线连续段取 ≥3 字符的词（小写，trigram 本身不区分大小写）；
 *  - 词项用双引号包住（引号双写转义），`OR` 连接，最多 `MAX_FTS_TERMS` 项。
 *
 * 没有可用词项（全 <3 字）返回 null，调用方回落 LIKE。
 */
export function buildFtsMatchQuery(query: string, maxTerms = MAX_FTS_TERMS): string | null {
	const terms: string[] = [];
	const seen = new Set<string>();
	const push = (term: string): void => {
		if (!term || seen.has(term) || terms.length >= maxTerms) return;
		seen.add(term);
		terms.push(term);
	};

	let cjkRun = "";
	let latinRun = "";
	const flushCjk = (): void => {
		const chars = [...cjkRun];
		cjkRun = "";
		if (chars.length < MIN_FTS_QUERY_CHARS) return;
		for (let index = 0; index + MIN_FTS_QUERY_CHARS <= chars.length; index += 1) {
			push(chars.slice(index, index + MIN_FTS_QUERY_CHARS).join(""));
		}
	};
	const flushLatin = (): void => {
		const token = latinRun;
		latinRun = "";
		if ([...token].length >= MIN_FTS_QUERY_CHARS) push(token.toLowerCase());
	};

	for (const char of [...String(query ?? "")]) {
		const codePoint = char.codePointAt(0) ?? 0;
		if (isCjkCodePoint(codePoint)) {
			flushLatin();
			cjkRun += char;
		} else if (/[A-Za-z0-9_]/.test(char)) {
			flushCjk();
			latinRun += char;
		} else {
			flushCjk();
			flushLatin();
		}
	}
	flushCjk();
	flushLatin();

	if (terms.length === 0) return null;
	return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
}

/**
 * `pi.compaction` entry → 归档字段。kind 不对 / 没有消息 / 正文为空都返回 null（不硬造空行）。
 */
export function parseCompactionEntry(entry: EntryRecord): ParsedCompactionEntry | null {
	if (entry.kind !== COMPACTION_KIND) return null;
	const message = entry.model?.[0];
	if (!message) return null;
	const text = contentText(message.content as Parameters<typeof contentText>[0]);
	if (!text.trim()) return null;
	const data = entry.data as { reason?: unknown } | undefined;
	const reason = typeof data?.reason === "string" ? data.reason : null;
	const timestamp = (message as { timestamp?: unknown }).timestamp;
	const createdAt = typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : Date.now();
	const head = entry.head as EntryId | undefined;
	const firstKeptEntryId =
		typeof head === "number" && Number.isFinite(Number(head)) ? Number(head) : null;
	return { summary: stripSummaryWrapper(text), reason, createdAt, firstKeptEntryId };
}

/**
 * 归档库。构造失败（坏路径 / 无权限）由调用方 catch——拿不到 store 就整块不启用。
 *
 * `:memory:` 只给单测；生产默认落 `.data`。
 */
export class CompactionArchiveStore {
	readonly path: string;

	private readonly db: DatabaseSync;

	/** FTS5 trigram 建不起来时降级：只写主表（P0 不读 FTS，功能不消失，只是检索变慢）。 */
	private fts = false;

	constructor(path: string = process.env.COMPACTION_ARCHIVE_DB_PATH?.trim() || DEFAULT_DB_PATH) {
		this.path = resolve(path);
		mkdirSync(dirname(this.path), { recursive: true });
		this.db = new DatabaseSync(this.path);
		// 服务器长期开着库、探针要旁读断言：WAL 让读写互不阻塞（建不起来也不影响主表）。
		try {
			this.db.exec("PRAGMA journal_mode = WAL");
		} catch {
			/* 不支持 WAL 的文件系统：退回默认日志模式 */
		}
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS compaction_archives (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				conversation_id INTEGER NOT NULL,
				conversation_uuid TEXT,
				entry_id INTEGER NOT NULL,
				seq INTEGER NOT NULL,
				summary TEXT NOT NULL,
				reason TEXT,
				first_kept_entry_id INTEGER,
				from_entry_id INTEGER,
				created_at INTEGER NOT NULL,
				invalidated_at INTEGER,
				UNIQUE(conversation_id, entry_id)
			);
			CREATE INDEX IF NOT EXISTS idx_compaction_archives_conv
				ON compaction_archives(conversation_id, seq);
			CREATE TABLE IF NOT EXISTS compaction_archive_sync (
				conversation_id INTEGER PRIMARY KEY,
				last_entry_id INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS constraint_ledger (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				conversation_id INTEGER NOT NULL,
				key TEXT NOT NULL,
				value TEXT NOT NULL,
				source_entry_id INTEGER,
				source_seq INTEGER,
				updated_at INTEGER NOT NULL,
				superseded_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS idx_constraint_ledger_active
				ON constraint_ledger(conversation_id, superseded_at, updated_at);
			CREATE UNIQUE INDEX IF NOT EXISTS uniq_constraint_ledger_active
				ON constraint_ledger(conversation_id, key) WHERE superseded_at IS NULL;
		`);
		try {
			this.db.exec(`
				CREATE VIRTUAL TABLE IF NOT EXISTS compaction_archives_fts USING fts5(
					summary,
					content_id UNINDEXED,
					tokenize='trigram'
				);
			`);
			this.fts = true;
		} catch {
			// 老 SQLite / 裁掉 FTS5 的构建：主表照写，P1 检索时再按能力降级。
		}
	}

	get ftsAvailable(): boolean {
		return this.fts;
	}

	/**
	 * 归档一条 `pi.compaction` entry。幂等：`(conversation_id, entry_id)` 已存在就什么都不写。
	 * 调用方负责 fail-open（实时 flush 与回填都会 catch）；这里只做真实的库操作。
	 *
	 * `ledger !== false` 时顺手抽硬约束账本（P2a）。账本失败只吞掉：摘要是主数据，
	 * 账本下次压缩还能再抽；调用方开关关着时显式传 `false`。
	 */
	archiveEntry(
		entry: EntryRecord,
		options: { conversationUuid?: string; ledger?: boolean } = {},
	): ArchiveEntryResult {
		const conversationId = Number(entry.conversationId);
		if (!Number.isFinite(conversationId)) return { inserted: false };
		const parsed = parseCompactionEntry(entry);
		if (!parsed) return { inserted: false };

		const entryId = Number(entry.id);
		const seq = this.nextSeq(conversationId);
		// from = 上一份压缩的 head（= 上一份的 first_kept_entry_id）；第一份为 NULL（会话开头）。
		const fromEntryId = this.lastFirstKept(conversationId);
		const result = this.db
			.prepare(
				`INSERT OR IGNORE INTO compaction_archives
					(conversation_id, conversation_uuid, entry_id, seq, summary, reason,
					 first_kept_entry_id, from_entry_id, created_at, invalidated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
			)
			.run(
				conversationId,
				options.conversationUuid ?? null,
				entryId,
				seq,
				parsed.summary,
				parsed.reason,
				parsed.firstKeptEntryId,
				fromEntryId,
				parsed.createdAt,
			);
		if (Number(result.changes) === 0) return { inserted: false, seq };
		const id = Number(result.lastInsertRowid);
		this.insertFts(id, parsed.summary);
		this.trim(conversationId);
		if (options.ledger !== false) {
			try {
				this.recordConstraints(conversationId, extractConstraints(parsed.summary), {
					entryId,
					seq,
					at: parsed.createdAt,
				});
			} catch {
				// 账本是旁路：抽取 / 写库失败不挡摘要归档，也不记正文。
			}
		}
		return { inserted: true, seq, id };
	}

	/**
	 * 按会话回填：分页扫**原始历史**（不按 head 过滤，能看到被新 head 覆盖的旧压缩条目），
	 * 过滤 `pi.compaction` 落库，成功后推进 watermark。
	 *
	 * 水位口径（2026-12-05 修正）：
	 *  - 只有**处理完**的 entry 才推进 watermark。某条归档失败就停在本页，
	 *    水位留在它前一条，下次从那里继续，失败条目还能重试。
	 *  - 整页 `entries()` 抛错时水位停在上一页末尾，不越过这一页。
	 *  - 回填插入过新行后按 `entry_id ASC` 重排 seq / from（`renumberConversation`）：
	 *    实时路径可能先归档了新条目，回填补旧条目时不能按写入顺序编号。
	 *
	 * 回填是旁路，绝不抛给调用方（整轮兜底 catch 后返回部分结果）。
	 * 已归档的条目直接命中幂等键（skipped），所以实时写入后再回填不会重复。
	 */
	async backfillConversation(
		conversation: Pick<Conversation, "id" | "entries">,
		context: Parameters<Conversation["entries"]>[3],
		options: BackfillOptions = {},
	): Promise<BackfillResult> {
		const conversationId = Number(conversation.id);
		const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_BACKFILL_MAX_ENTRIES));
		const pageSize = Math.max(1, Math.floor(options.pageSize ?? DEFAULT_BACKFILL_PAGE_SIZE));
		const startedAt = Date.now();
		let watermark = this.watermarkOf(conversationId);
		let scanned = 0;
		let archived = 0;
		let insertedTotal = 0;
		let skipped = 0;
		let failed = 0;
		let truncated = false;
		/** 本页遇到归档失败：水位已停在最后一条成功处理的 entry，后面的不再看。 */
		let stopped = false;
		let cursor: Parameters<Conversation["entries"]>[2];

		try {
			while (scanned < maxEntries && !stopped) {
				const page = await conversation.entries(
					{ order: "ascending", minEntryId: (watermark + 1) as EntryId },
					pageSize,
					cursor,
					context,
				);
				for (const entry of page.items) {
					scanned += 1;
					const id = Number(entry.id);
					if (!Number.isFinite(id) || id <= watermark) continue;
					if (entry.kind === COMPACTION_KIND) {
						let result: ArchiveEntryResult;
						try {
							result = this.archiveEntry(entry, { ledger: options.ledger });
						} catch {
							// 归档失败：本页后续条目都不碰，水位停在最后一条成功的 entry。
							// 下次从 watermark+1 重扫，这条会被重试（幂等键挡重复）。
							failed += 1;
							stopped = true;
							break;
						}
						if (result.inserted) {
							archived += 1;
							insertedTotal += 1;
						} else {
							skipped += 1;
						}
					}
					// 非压缩条目不会进归档，扫到它等于"处理完了"，照常推进水位。
					watermark = id;
				}
				// 每页推进一次：中途断了也不会把已扫的条目重新扫一遍。
				if (watermark > 0) this.setWatermark(conversationId, watermark);
				if (stopped) break;
				if (!page.next) break;
				cursor = page.next;
				if (scanned >= maxEntries) truncated = true;
			}
		} catch {
			// 整页读取失败（存储被关 / 会话失效）：本页一条都没处理，
			// 水位保持上一页末尾（循环内的 setWatermark 已落过），不回退也不越过。
			failed += 1;
		}

		// 只有回填会制造"旧 entry 后写"，实时路径的 entry 总是更新的；插过行才重排。
		if (insertedTotal > 0) {
			try {
				this.renumberConversation(conversationId);
			} catch {
				// 重排失败不挡回填结果：行都在，只是 seq / from 暂时还是写入顺序。
				failed += 1;
			}
		}

		if (archived > 0 || failed > 0 || truncated) {
			console.log(
				`[archive] 回填会话 ${conversationId}：扫描=${scanned} 归档=${archived} ` +
					`跳过=${skipped} 失败=${failed} 截断=${truncated} 耗时=${Date.now() - startedAt}ms`,
			);
		}
		return { scanned, archived, skipped, failed, truncated, watermark };
	}

	/**
	 * 删会话时清归档（独立库，不能和 durable 删除同事务，best-effort）。
	 * 同一事务里清该会话的归档行、FTS 镜像、回填水位与硬约束账本（P2a）。
	 * 返回删掉的归档行数；任何失败都吞掉——漏了只是留孤儿，不影响会话本身已删。
	 */
	deleteByConversationIds(conversationIds: readonly number[]): number {
		let deleted = 0;
		try {
			for (const raw of conversationIds) {
				const conversationId = Number(raw);
				if (!Number.isFinite(conversationId)) continue;
				this.db.exec("BEGIN IMMEDIATE");
				try {
					const rows = this.db
						.prepare("SELECT id FROM compaction_archives WHERE conversation_id = ?")
						.all(conversationId) as { id: number }[];
					for (const row of rows) {
						this.deleteFts(Number(row.id));
						this.db
							.prepare("DELETE FROM compaction_archives WHERE id = ?")
							.run(Number(row.id));
						deleted += 1;
					}
					this.db
						.prepare("DELETE FROM compaction_archive_sync WHERE conversation_id = ?")
						.run(conversationId);
					this.db
						.prepare("DELETE FROM constraint_ledger WHERE conversation_id = ?")
						.run(conversationId);
					this.db.exec("COMMIT");
				} catch (error) {
					try {
						this.db.exec("ROLLBACK");
					} catch {
						// 事务已结束 / 已回滚：外层统一吞掉。
					}
					throw error;
				}
			}
		} catch {
			// fail-open：删会话是主流程，归档库坏了也不能让它失败。
		}
		return deleted;
	}

	/**
	 * 写硬约束账本（P2a）。
	 *
	 * 口径：
	 *  - 同 key 的 active 行 value 相同 → 跳过（不刷新 updated_at，避免每轮压缩都把顺序打乱）；
	 *  - 同 key 不同 value → 旧行 `superseded_at = at`，插新行（不物理删，留追溯）；
	 *  - 每会话 active 最多 `MAX_ACTIVE_CONSTRAINTS` 条，超出把 `updated_at` 最旧的置 superseded；
	 *  - `source_seq` 记插入时的 seq，回填 `renumberConversation` 后可能与归档行的 seq 有偏差
	 *    （只做追溯，不参与任何判定）。
	 *
	 * 返回新插入的行数；库错误照常抛，由 `archiveEntry` / 调用方 catch。
	 */
	recordConstraints(
		conversationId: number,
		candidates: readonly ConstraintCandidate[],
		source: ConstraintSource,
	): number {
		const id = Number(conversationId);
		if (!Number.isFinite(id) || candidates.length === 0) return 0;
		const entryId = Number.isFinite(source.entryId) ? Math.trunc(source.entryId) : null;
		const seq = Number.isFinite(source.seq) ? Math.trunc(source.seq) : null;
		const at = Number.isFinite(source.at) ? Math.floor(source.at) : Date.now();
		const findActive = this.db.prepare(
			`SELECT id, value FROM constraint_ledger
			 WHERE conversation_id = ? AND key = ? AND superseded_at IS NULL
			 ORDER BY id DESC LIMIT 1`,
		);
		const supersede = this.db.prepare("UPDATE constraint_ledger SET superseded_at = ? WHERE id = ?");
		const insert = this.db.prepare(
			`INSERT INTO constraint_ledger
				(conversation_id, key, value, source_entry_id, source_seq, updated_at, superseded_at)
			 VALUES (?, ?, ?, ?, ?, ?, NULL)`,
		);
		let changed = 0;
		this.db.exec("BEGIN IMMEDIATE");
		try {
			for (const candidate of candidates) {
				const key = String(candidate?.key ?? "").trim();
				const value = String(candidate?.value ?? "").trim();
				if (!key || !value) continue;
				const active = findActive.get(id, key) as { id: number; value: string } | undefined;
				if (active && String(active.value) === value) continue;
				if (active) supersede.run(at, Number(active.id));
				insert.run(id, key, value, entryId, seq, at);
				changed += 1;
			}
			const over = this.countConstraints(id) - MAX_ACTIVE_CONSTRAINTS;
			if (over > 0) {
				const rows = this.db
					.prepare(
						`SELECT id FROM constraint_ledger
						 WHERE conversation_id = ? AND superseded_at IS NULL
						 ORDER BY updated_at ASC, id ASC LIMIT ?`,
					)
					.all(id, over) as { id: number }[];
				for (const row of rows) supersede.run(at, Number(row.id));
			}
			this.db.exec("COMMIT");
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// 同上：回滚失败不掩盖原始错误。
			}
			throw error;
		}
		return changed;
	}

	/**
	 * 从已归档摘要**补建**本会话硬约束账本（P2b，2026-12-05）。
	 *
	 * 场景：P0/P2a 之前产生的旧归档、或账本开关曾关过的会话，账本为空但摘要还在。
	 * 不启动全库扫描（方案「明确不做」），由调用方在第一次 `history_recall` 时按会话触发。
	 *
	 * 口径：
	 *  - 按 `entry_id ASC`（历史顺序）读本会话归档行，逐条 `extractConstraints` + `recordConstraints`；
	 *  - `source` 用归档行自己的 entry / seq / created_at，追溯口径与实时路径一致；
	 *  - 同 key 同值跳过、不同值 supersede（由 `recordConstraints` 保证），所以最终 active 是最新值；
	 *  - 返回新增（含 supersede 后新插）的行数；库错误照常抛，由调用方 catch。
	 */
	rebuildConstraints(conversationId: number): number {
		const id = Number(conversationId);
		if (!Number.isFinite(id)) return 0;
		const rows = this.db
			.prepare(
				`SELECT entry_id, seq, summary, created_at FROM compaction_archives
				 WHERE conversation_id = ?
				 ORDER BY entry_id ASC, id ASC`,
			)
			.all(id) as Array<Record<string, unknown>>;
		let added = 0;
		for (const row of rows) {
			const candidates = extractConstraints(String(row.summary ?? ""));
			if (candidates.length === 0) continue;
			added += this.recordConstraints(id, candidates, {
				entryId: Number(row.entry_id),
				seq: Number(row.seq),
				at: Number(row.created_at),
			});
		}
		return added;
	}

	/** 本会话 active（`superseded_at IS NULL`）约束，按更新时间倒序；注入侧（P2b）也走这里。 */
	activeConstraints(conversationId: number, limit = MAX_ACTIVE_CONSTRAINTS): ConstraintRow[] {
		const id = Number(conversationId);
		if (!Number.isFinite(id)) return [];
		const count = Math.max(1, Math.floor(limit));
		const rows = this.db
			.prepare(
				`SELECT id, conversation_id, key, value, source_entry_id, source_seq, updated_at, superseded_at
				 FROM constraint_ledger
				 WHERE conversation_id = ? AND superseded_at IS NULL
				 ORDER BY updated_at DESC, id DESC
				 LIMIT ?`,
			)
			.all(id, count) as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			id: Number(row.id),
			conversationId: Number(row.conversation_id),
			key: String(row.key),
			value: String(row.value),
			sourceEntryId: row.source_entry_id === null ? null : Number(row.source_entry_id),
			sourceSeq: row.source_seq === null ? null : Number(row.source_seq),
			updatedAt: Number(row.updated_at),
			supersededAt: row.superseded_at === null ? null : Number(row.superseded_at),
		}));
	}

	/** 本会话 active 约束条数（测试 / 探针 / 排障）。 */
	countConstraints(conversationId: number): number {
		const id = Number(conversationId);
		if (!Number.isFinite(id)) return 0;
		const row = this.db
			.prepare(
				"SELECT COUNT(*) AS n FROM constraint_ledger WHERE conversation_id = ? AND superseded_at IS NULL",
			)
			.get(id) as { n: number } | undefined;
		return Number(row?.n ?? 0);
	}

	/** 最小读回（单测 / 探针 / 排障）；不是检索接口，P1 的 `history_recall` 另写。 */
	listByConversation(conversationId: number): ArchiveRow[] {
		const rows = this.db
			.prepare(
				`SELECT id, conversation_id, conversation_uuid, entry_id, seq, summary, reason,
					first_kept_entry_id, from_entry_id, created_at, invalidated_at
				 FROM compaction_archives WHERE conversation_id = ?
				 ORDER BY seq ASC, id ASC`,
			)
			.all(conversationId) as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			id: Number(row.id),
			conversationId: Number(row.conversation_id),
			conversationUuid: row.conversation_uuid === null ? null : String(row.conversation_uuid),
			entryId: Number(row.entry_id),
			seq: Number(row.seq),
			summary: String(row.summary),
			reason: row.reason === null ? null : String(row.reason),
			firstKeptEntryId: row.first_kept_entry_id === null ? null : Number(row.first_kept_entry_id),
			fromEntryId: row.from_entry_id === null ? null : Number(row.from_entry_id),
			createdAt: Number(row.created_at),
			invalidatedAt: row.invalidated_at === null ? null : Number(row.invalidated_at),
		}));
	}

	/**
	 * 编辑失效（2026-12-05 P1）：把**覆盖到任一 target** 的归档行置 `invalidated_at`。
	 *
	 * 覆盖范围是 `[from_entry_id, first_kept_entry_id)`：`from_entry_id` 为 NULL = 会话开头，
	 * 右界不含（`target === first_kept_entry_id` 属于下一段 / 保留区，不失效）。
	 * `targets` 来自 `edits.omit` / `edits.replace`；一次编辑的 targets 是"从被编辑消息到 tail"
	 * 的连续后缀，逐个判定会失效其中**每一段**覆盖行（只按最小 target 判会漏掉后面的段）。
	 * 任意不连续 targets 也照此处理，宁可多失效，不复活已删内容。
	 *
	 * 只置位、不删行 / 不删 FTS（检索已按 `invalidated_at IS NULL` 过滤）；已失效的行
	 * 不再重复计数（重复调用幂等）。返回本次新失效的行数。
	 */
	invalidateByTargets(conversationId: number, targets: readonly number[], at = Date.now()): number {
		const id = Number(conversationId);
		if (!Number.isFinite(id)) return 0;
		const unique = [...new Set(targets.map(Number).filter((value) => Number.isFinite(value)))];
		if (unique.length === 0) return 0;
		const timestamp = Number.isFinite(at) ? Math.floor(at) : Date.now();
		// `first_kept_entry_id IS NULL`（异常 / 老行）按"右界未知"处理：宁可失效，不让旧摘要复活。
		const update = this.db.prepare(
			`UPDATE compaction_archives SET invalidated_at = ?
			 WHERE conversation_id = ? AND invalidated_at IS NULL
			   AND (first_kept_entry_id IS NULL OR first_kept_entry_id > ?)
			   AND (from_entry_id IS NULL OR ? >= from_entry_id)`,
		);
		let invalidated = 0;
		for (const target of unique) {
			invalidated += Number(update.run(timestamp, id, target, target).changes);
		}
		return invalidated;
	}

	/**
	 * 检索本会话已归档的压缩摘要（P1，`history_recall` 的唯一读口）。
	 *
	 * 口径（方案「检索工具」）：
	 *  - 只查 `invalidated_at IS NULL`、`conversation_id = ?`；
	 *  - 查询 ≥3 字且 FTS5 可用 → trigram `MATCH`，按 `bm25` 升序、`seq` 降序；
	 *  - 查询 <3 字 / 没有可用词项 / FTS 不可用或抛错 → `LIKE '%query%'`（同样 seq 降序）；
	 *  - 没有关键词命中 → 返回最近 `limit` 条，`matched=false`（让模型自己判断，不直接说"没有"）；
	 *  - 有命中 → `matched=true`。`summary` 原样返回，截断 / 打码交给工具层。
	 */
	search(conversationId: number, query: string, limit: number): ArchiveSearchHit[] {
		const id = Number(conversationId);
		if (!Number.isFinite(id)) return [];
		const count = Math.max(1, Math.floor(limit));
		const text = String(query ?? "").trim();

		const hits = this.searchMatched(id, text, count);
		if (hits.length > 0) return hits.map((hit) => ({ ...hit, matched: true }));
		return this.searchRecent(id, count).map((hit) => ({ ...hit, matched: false }));
	}

	/** 关键词命中一路：先 FTS（≥3 字且可用），不行再 LIKE；都没有返回空。 */
	private searchMatched(conversationId: number, query: string, limit: number): ArchiveSearchRow[] {
		if ([...query].length >= MIN_FTS_QUERY_CHARS && this.fts) {
			const match = buildFtsMatchQuery(query);
			if (match) {
				try {
					// FTS5 的 MATCH / bm25 都要求用真实表名（别名不行），所以这里不设别名。
					const rows = this.db
						.prepare(
							`SELECT a.seq AS seq, a.created_at AS created_at, a.reason AS reason,
								a.summary AS summary
							 FROM compaction_archives_fts
							 JOIN compaction_archives a ON a.id = compaction_archives_fts.rowid
							 WHERE compaction_archives_fts MATCH ?
							   AND a.conversation_id = ?
							   AND a.invalidated_at IS NULL
							 ORDER BY bm25(compaction_archives_fts) ASC, a.seq DESC, a.id DESC
							 LIMIT ?`,
						)
						.all(match, conversationId, limit) as Array<Record<string, unknown>>;
					return rows.map((row) => this.searchRowOf(row));
				} catch {
					// FTS 查询抛错（索引损坏 / 老 SQLite）：退回 LIKE，功能不消失，只是变慢。
				}
			}
		}
		return this.searchByLike(conversationId, query, limit);
	}

	/** LIKE 回落：短查询 / FTS 不可用的唯一路径；`%` `_` `\` 按字面转义。 */
	private searchByLike(conversationId: number, query: string, limit: number): ArchiveSearchRow[] {
		if (!query) return [];
		const escaped = query.replace(/[\\%_]/g, (char) => `\\${char}`);
		const rows = this.db
			.prepare(
				`SELECT seq, created_at, reason, summary FROM compaction_archives
				 WHERE conversation_id = ? AND invalidated_at IS NULL
				   AND summary LIKE ? ESCAPE '\\'
				 ORDER BY seq DESC, id DESC
				 LIMIT ?`,
			)
			.all(conversationId, `%${escaped}%`, limit) as Array<Record<string, unknown>>;
		return rows.map((row) => this.searchRowOf(row));
	}

	/** 无关键词命中时的兜底：最近 `limit` 条（同样过滤失效行）。 */
	private searchRecent(conversationId: number, limit: number): ArchiveSearchRow[] {
		const rows = this.db
			.prepare(
				`SELECT seq, created_at, reason, summary FROM compaction_archives
				 WHERE conversation_id = ? AND invalidated_at IS NULL
				 ORDER BY seq DESC, id DESC
				 LIMIT ?`,
			)
			.all(conversationId, limit) as Array<Record<string, unknown>>;
		return rows.map((row) => this.searchRowOf(row));
	}

	private searchRowOf(row: Record<string, unknown>): ArchiveSearchRow {
		return {
			seq: Number(row.seq),
			createdAt: Number(row.created_at),
			reason: row.reason === null ? null : String(row.reason),
			summary: String(row.summary),
		};
	}

	/** 该会话已归档条数。 */
	countOf(conversationId: number): number {
		const row = this.db
			.prepare("SELECT COUNT(*) AS n FROM compaction_archives WHERE conversation_id = ?")
			.get(conversationId) as { n: number } | undefined;
		return Number(row?.n ?? 0);
	}

	/** 回填水位：0 = 从会话开头扫。 */
	watermarkOf(conversationId: number): number {
		const row = this.db
			.prepare("SELECT last_entry_id FROM compaction_archive_sync WHERE conversation_id = ?")
			.get(conversationId) as { last_entry_id: number } | undefined;
		return row ? Number(row.last_entry_id) : 0;
	}

	/** 关库（进程退出 / 单测清理）。 */
	close(): void {
		try {
			this.db.close();
		} catch {
			// 已经关了 / 文件被抢：不抛，退出路径上没人接得住。
		}
	}

	private nextSeq(conversationId: number): number {
		const row = this.db
			.prepare("SELECT MAX(seq) AS max_seq FROM compaction_archives WHERE conversation_id = ?")
			.get(conversationId) as { max_seq: number | null } | undefined;
		return Number(row?.max_seq ?? 0) + 1;
	}

	private lastFirstKept(conversationId: number): number | null {
		const row = this.db
			.prepare(
				"SELECT first_kept_entry_id AS head FROM compaction_archives WHERE conversation_id = ? ORDER BY seq DESC, id DESC LIMIT 1",
			)
			.get(conversationId) as { head: number | null } | undefined;
		return row?.head === null || row?.head === undefined ? null : Number(row.head);
	}

	/**
	 * 按 `entry_id ASC` 重排本会话的 seq / from_entry_id（2026-12-05 修正）。
	 *
	 * 触发场景只有回填：实时订阅可能已经归档了 entry 100，进程重启后回填才补上 entry 10。
	 * 按写入顺序编号会把旧条目排到后面、from 接到新条目上；这里按真实历史顺序重编：
	 * `seq = 1..N`，`from_entry_id` = 上一行的 `first_kept_entry_id`，第一行 NULL。
	 *
	 * 只动这两列、只动本会话；行数受 `MAX_ROWS_PER_CONVERSATION` 约束，同步循环即可。
	 * 不碰 FTS（摘要正文没变，rowid 也没变）。
	 */
	private renumberConversation(conversationId: number): void {
		const rows = this.db
			.prepare(
				`SELECT id, first_kept_entry_id FROM compaction_archives
				 WHERE conversation_id = ?
				 ORDER BY entry_id ASC, id ASC`,
			)
			.all(conversationId) as Array<{ id: number; first_kept_entry_id: number | null }>;
		const update = this.db.prepare(
			"UPDATE compaction_archives SET seq = ?, from_entry_id = ? WHERE id = ?",
		);
		let previousHead: number | null = null;
		let seq = 0;
		for (const row of rows) {
			seq += 1;
			update.run(seq, previousHead, Number(row.id));
			previousHead = row.first_kept_entry_id === null ? null : Number(row.first_kept_entry_id);
		}
	}

	private setWatermark(conversationId: number, lastEntryId: number): void {
		this.db
			.prepare(
				`INSERT INTO compaction_archive_sync (conversation_id, last_entry_id, updated_at)
				 VALUES (?, ?, ?)
				 ON CONFLICT(conversation_id) DO UPDATE SET
					last_entry_id = excluded.last_entry_id,
					updated_at = excluded.updated_at`,
			)
			.run(conversationId, lastEntryId, Date.now());
	}

	/**
	 * 每会话 500 条上限：超出按 **entry_id 升序**删最旧，FTS 同步删。
	 *
	 * 不能按 `seq` 删（2026-12-05 修正）：回填插入的旧条目拿到的 seq 是写入顺序（看起来最新），
	 * 按 seq 删会把更**新**的行挤出去。entry_id 才是历史顺序；插入旧条目后超窗口，
	 * 被删的正是它自己，保留集合始终是 entry_id 最大的 500 条。
	 */
	private trim(conversationId: number): void {
		const over = this.countOf(conversationId) - MAX_ROWS_PER_CONVERSATION;
		if (over <= 0) return;
		const rows = this.db
			.prepare(
				`SELECT id FROM compaction_archives WHERE conversation_id = ?
				 ORDER BY entry_id ASC, id ASC LIMIT ?`,
			)
			.all(conversationId, over) as { id: number }[];
		for (const row of rows) {
			this.deleteFts(Number(row.id));
			this.db.prepare("DELETE FROM compaction_archives WHERE id = ?").run(Number(row.id));
		}
	}

	/** FTS 镜像：rowid = 主表 id，content_id 也存主表 id（P1 检索时用来回表）。 */
	private insertFts(id: number, summary: string): void {
		if (!this.fts) return;
		try {
			this.db
				.prepare("INSERT INTO compaction_archives_fts (rowid, summary, content_id) VALUES (?, ?, ?)")
				.run(id, summary, id);
		} catch {
			// 镜像失败不挡主表；P1 检索缺这行最多漏召回。
		}
	}

	private deleteFts(id: number): void {
		if (!this.fts) return;
		try {
			this.db.prepare("DELETE FROM compaction_archives_fts WHERE rowid = ?").run(id);
		} catch {
			/* 同上：镜像清不掉不挡删除 */
		}
	}
}
