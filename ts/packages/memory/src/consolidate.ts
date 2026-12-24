import { IMPORTANCE_CEIL } from "./decay.ts";
import type { MemoryCandidate, MemoryKind, MemoryRecord, Veracity } from "./types.ts";
import type { MemoryStore } from "./store.ts";

/**
 * 巩固层：决定新候选怎么和已有记忆相处。
 *
 * 这是记忆系统真正的分水岭。没有这一层，库只会越写越大，
 * 最后召回出来的全是重复和过时信息。
 *
 * 当前做两件**确定性**的事（不碰语义）：
 *   1. 同 scope + 同 kind + **规范化后全等** → 不新增，只提升 importance（重复 = 更重要）
 *      "规范化" = trim / 空白折叠 / 全半角统一 / 句末标点剥除（2026-11-08 扫尾批 6）
 *   2. 其余 → 直接入库
 *
 * 加上 2026-11-08 的导入通道：`importMemories` 是"只增不改"的旁路，
 * 规范化等价的跳过并计数，绝不覆盖 / 删除已有记录。
 *
 * 刻意没有（D18，2026-11-08 复核）：语义去重、自动冲突消解、自动删除。
 * "意思相同但措辞不同"只走模型建议制（server 的 memory-consolidate.ts），人拍板才执行。
 */

export interface ConsolidateResult {
	added: MemoryRecord[];
	reinforced: MemoryRecord[];
	skipped: MemoryCandidate[];
}

export interface Consolidator {
	consolidate(
		candidates: MemoryCandidate[],
		store: MemoryStore,
		now?: Date,
	): ConsolidateResult;
}

/**
 * 记忆正文的规范化形式（2026-11-08 扫尾批 6 §一）。
 *
 * 四步，顺序有讲究：
 *   1. 全角 → 半角（含全角空格）：`ＡＢ，１２` 与 `AB,12` 是同一句话的两种输入法产物；
 *   2. 空白折叠：换行 / 多空格 / 制表符都算一个空格；
 *   3. 首尾去空白；
 *   4. 剥掉句末标点：同一句话带不带句号不该被当成两条。
 *
 * **不做**大小写折叠与小写化：英文里大小写可能承载专名信息，合并错了无法回退。
 * 也不剥括号 / 引号：那是正文的一部分，不是句末装饰。
 */
export function normalizeContent(text: string): string {
	const halfWidth = text
		.replace(/[\uFF01-\uFF5E]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
		.replace(/\u3000/g, " ");
	return halfWidth
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[。．.！!？?；;，,、…~～]+$/u, "")
		.trim();
}

function sameContent(left: string, right: string): boolean {
	return normalizeContent(left) === normalizeContent(right);
}

export class BasicConsolidator implements Consolidator {
	consolidate(
		candidates: MemoryCandidate[],
		store: MemoryStore,
		now: Date = new Date(),
	): ConsolidateResult {
		const added: MemoryRecord[] = [];
		const reinforced: MemoryRecord[] = [];
		const skipped: MemoryCandidate[] = [];

		for (const candidate of candidates) {
			const normalized = normalizeContent(candidate.content);
			if (!normalized) {
				skipped.push(candidate);
				continue;
			}

			// 事务对接点（2026-12-24，待票1）：下面的「search-then-put」目前不在事务里；
			// 票1 在 memory 包提供 `store.transaction(fn)` 后，把查重 + 写记录包进同一事务。
			// 本票不改 store 文件，先按现有接口实现。

			// 同 scope + 同 kind + 规范化全等才算"重复"（2026-11-08）：
			// kind 不同意味着用途不同（一条是偏好、一条是经历），正文撞车也不该合并。
			// work 是 append-only 履历（2026-11-08 刀二 E2）：正文撞车也是另一单，
			// 一律跳过查重直接 append，绝不合并 / 强化（"整理纪要"干十次是十条履历）。
			// intention（2026-11-09 T4 §3）同理：两次「打算」即使同文，也该保留各自的
			// 时间与有效期；合并会把其中一条的承诺吃掉。
			// impression（2026-11-15 批2）是带对象维度的事件账：两次被谢是两条事，
			// 合并会把"次数"吃成一条，温度规则就没法数了。
			// experience（2026-11-10 批 17 §一.3）反过来：同一套做法再出现一次是"确认"，
			// 照常合并 / 强化——这是经验层与 work 台账刻意相反的地方。
			// contract（2026-12-20 3.1）是规矩，同样不参与确定性合并 / 强化（同 MERGE_EXEMPT）。
			const existing = MERGE_EXEMPT.has(candidate.kind)
				? undefined
					: store
						.search({ scopes: [candidate.scope], limit: 200 })
						.find(
							(record) =>
								record.kind === candidate.kind && sameContent(record.content, candidate.content),
						);

			if (existing) {
				// 同类内容再次出现：说明这不是一次性事件，重要性上浮。
				// 上限用 10 而不是 1：召回强化可能已经把值推过 1，这里再 Math.min(1, …) 会把它按回去。
				const bumped = Math.min(IMPORTANCE_CEIL, existing.importance + 0.1);
				// 重复提及独立计数（2026-12-20 3.1 晋升证据）：不改写正文，不折进 importance。
				const mentionCount = (existing.mentionCount ?? 0) + 1;
				// 出处补全（2026-12-23 记忆出处链）：老条目没记过原话 / 来源时，用这次候选补上；
				// 已经有的一律不覆盖（第一条出处就是最原始的那次提及）。不参与重复计数之外的任何改动。
				const patch: Partial<Omit<MemoryRecord, "id">> = { importance: bumped, mentionCount };
				if (!existing.quote && candidate.quote) patch.quote = candidate.quote;
				if (!existing.sourceRef && candidate.sourceRef) patch.sourceRef = candidate.sourceRef;
				store.patch(existing.id, patch);
				reinforced.push({ ...existing, ...patch });
				continue;
			}

			const record: MemoryRecord = {
				id: crypto.randomUUID(),
				kind: candidate.kind,
				scope: candidate.scope,
				content: candidate.content,
				importance: candidate.importance,
				veracity: candidate.veracity,
				source: candidate.source,
				createdAt: now.toISOString(),
				validUntil: candidate.validUntil ?? null,
				supersededBy: null,
				recallCount: 0,
				lastRecalledAt: null,
				expiresAt: candidate.expiresAt ?? null,
				...(candidate.quote ? { quote: candidate.quote } : {}),
				...(candidate.sourceRef ? { sourceRef: candidate.sourceRef } : {}),
			};

			store.put(record);
			added.push(record);
		}

		return { added, reinforced, skipped };
	}
}

// ── 已存记忆导入（2026-11-08 扫尾批 6 §三）──────────────────

/** 原文档案（2026-11-16 原子化）：导入时随原子一起落库的长文。 */
export interface ImportDocument {
	title?: string;
	content: string;
	sourceRef?: string;
	sha256?: string;
}

/** 导入单条（已通过 API 层形状校验，这里再做内容校验）。 */
export interface ImportEntry {
	text: string;
	kind?: string;
	createdAt?: string;
	importance?: number;
	/**
	 * 来源记名（2026-11-15 项目记忆与外部导入区方案）：落 `record.source`。
	 * 缺省 `"imported"`（老调用零变化）；server 的来源导入传 `import:<sourceId>`，
	 * 外部导入区按这个前缀分组。
	 */
	source?: string;
	/**
	 * 原子化的出处（2026-11-16）：`docId` 指向原文档案，`quote` 是原文逐字依据。
	 * 不传 = 普通导入记录（旧行为）。
	 */
	docId?: string;
	quote?: string;
	quoteStart?: number;
	quoteEnd?: number;
	/** 随这条原子一起落库的原文档案（给新导入用；已存在文档时只传 docId）。 */
	document?: ImportDocument;
}

export interface ImportOutcome {
	added: MemoryRecord[];
	/** 跳过条数（空文本 / 认不出的 kind / 规范化等价）——调用方只报数，不报内容（D8）。 */
	skipped: number;
	total: number;
}

const IMPORT_KINDS: ReadonlySet<string> = new Set(["fact", "episode", "preference", "entity"]);
const IMPORT_DEFAULT_IMPORTANCE = 0.5;

/** 导入正文上限：记忆是短句，超长的一条多半是导错了文件。 */
const IMPORT_MAX_CHARS = 2000;

/**
 * 只增不改地把一批记忆并进某个 scope。
 *
 * 口径（方案 §三）：
 *   - 逐条走与 ingest 同一套校验：空文本 / 认不出的 kind 跳过；
 *   - **规范化等价 = 跳过并计数**，不提升 importance、不改任何已有行（import 不出去动别人）；
 *   - 被取代（superseded）的旧记录也算"已经存在"：不把用户明确标过时的内容重新捞回来；
 *   - 同一批内重复（规范化等价）同样跳过，防止一个文件自己踩自己；
	 *   - `veracity` 一律 `imported`；`source` 用 `entry.source`（缺省 `"imported"`），方便按来源审计。
 *
 * 返回值只带条数和新增的记录对象，不含任何日志输出。
 */
export function importMemories(
	store: MemoryStore,
	scope: string,
	entries: ImportEntry[],
	now: Date = new Date(),
	options: { dedupeScopes?: string[] } = {},
): ImportOutcome {
	const added: MemoryRecord[] = [];
	let skipped = 0;

	// 一次性把本 scope 的规范化键捞出来（含已被取代的）：导入是批处理，逐条查库会 O(n²)。
	// 2026-11-15：来源导入允许把 global / project 视作同一个"已有记忆池"，
	// 避免同一句话从全局和项目各进一份。默认仍只查本 scope，手工导入行为不变。
	const seenScopes = [...new Set([scope, ...(options.dedupeScopes ?? []).filter(Boolean)])];
	const seen = new Set<string>();
	for (const record of store.search({ scopes: seenScopes, includeSuperseded: true, limit: 100_000 })) {
		seen.add(`${record.kind}\u0000${normalizeContent(record.content)}`);
	}

	for (const entry of entries) {
		const text = typeof entry?.text === "string" ? entry.text.trim() : "";
		const kind = typeof entry?.kind === "string" ? entry.kind.trim() : "";
		if (!text || text.length > IMPORT_MAX_CHARS) {
			skipped += 1;
			continue;
		}
		const resolvedKind = (kind || "fact") as MemoryKind;
		if (!IMPORT_KINDS.has(resolvedKind)) {
			skipped += 1;
			continue;
		}
		const key = `${resolvedKind}\u0000${normalizeContent(text)}`;
		if (!normalizeContent(text) || seen.has(key)) {
			skipped += 1;
			continue;
		}
		seen.add(key);

		const importance =
			typeof entry.importance === "number" && Number.isFinite(entry.importance)
				? Math.min(1, Math.max(0.1, entry.importance))
				: IMPORT_DEFAULT_IMPORTANCE;
		const createdAt = resolveImportedTime(entry.createdAt, now);
		const source =
			typeof entry.source === "string" && entry.source.trim()
				? entry.source.trim().slice(0, 80)
				: "imported";

		// 原文档案：新导入随原子一起落；只有记录真的会新增时才写，避免重复导入留下孤儿文档。
		let docId = typeof entry.docId === "string" && entry.docId.trim() ? entry.docId.trim() : null;
		if (!docId && entry.document && entry.document.content.trim()) {
			docId = crypto.randomUUID();
			store.putDocument({
				id: docId,
				scope,
				title: entry.document.title?.trim() || text.slice(0, 40),
				content: entry.document.content,
				source,
				sourceRef: entry.document.sourceRef?.trim() || null,
				sha256: entry.document.sha256?.trim() || null,
				chars: entry.document.content.length,
				createdAt,
				updatedAt: null,
			});
		}

		const record: MemoryRecord = {
			id: crypto.randomUUID(),
			kind: resolvedKind,
			scope,
			content: text,
			importance,
			veracity: "imported" as Veracity,
			source,
			createdAt,
			validUntil: null,
			supersededBy: null,
			recallCount: 0,
			lastRecalledAt: null,
			expiresAt: null,
			docId,
			quote: typeof entry.quote === "string" && entry.quote.trim() ? entry.quote : null,
			quoteStart:
				typeof entry.quoteStart === "number" && Number.isFinite(entry.quoteStart)
					? Math.max(0, Math.floor(entry.quoteStart))
					: null,
			quoteEnd:
				typeof entry.quoteEnd === "number" && Number.isFinite(entry.quoteEnd)
					? Math.max(0, Math.floor(entry.quoteEnd))
					: null,
			archivedAt: null,
		};
		store.put(record);
		added.push(record);
	}

	return { added, skipped, total: entries.length };
}

/**
 * 导入时间：合法 ISO 就用（保留"这是哪年的记忆"），否则用 now。
 * 未来时间裁到 now —— 一条来自 2099 的记忆会把新近度打分打爆。
 */
function resolveImportedTime(raw: unknown, now: Date): string {
	if (typeof raw !== "string" || !raw.trim()) return now.toISOString();
	const parsed = Date.parse(raw);
	if (Number.isNaN(parsed)) return now.toISOString();
	const at = new Date(Math.min(parsed, now.getTime()));
	return at.toISOString();
}

// ── 巩固审计（2026-11-10 批 17 §三）────────────────────────
//
// 这是一个**只读**的确定性管线：给定一个 scope，算出「哪些可以合并 / 哪些建议淘汰 /
// 留下几条」，不写库、不删任何一条。与上面 `BasicConsolidator` 的分工：
//   - BasicConsolidator 回答"新候选怎么和已有记忆相处"（写入路径）；
//   - 这里回答"库现在长什么样、哪些该收拾"（审计路径，产出交给人看）。
// 语义去重仍然只走模型建议制（server 的 memory-consolidate.ts），这里只做规范化等价。

/** 未用淘汰的观察窗口：超过 90 天没被召回。 */
export const CONSOLIDATE_STALE_DAYS = 90;
/** 未用淘汰的重要性门槛：importance < 0.5 才建议。 */
export const CONSOLIDATE_RETIRE_IMPORTANCE = 0.5;
/** 摘要上限：只给一句可读的标签，不把正文整段抄进 diff 文件。 */
export const CONSOLIDATE_SUMMARY_CHARS = 40;

/** diff 里的一条（淘汰候选 / 保留项的标签）。 */
export interface ConsolidateDiffEntry {
	id: string;
	kind: MemoryKind;
	/** 正文摘要（≤40 字），只用于人读，不是正文 */
	summary: string;
}

export interface ConsolidateMergeSuggestion {
	/** 保留哪条（使用优先级更高） */
	keepId: string;
	/** 建议并进 keepId 的那条 */
	dropId: string;
	summary: string;
}

/**
 * 一次巩固的差异摘要（2026-11-10 批 17 §3.2）。
 *
 * `kept` = 审计后"仍然独立存在"的条数（总数 − 合并建议里被并掉的 − 淘汰建议）。
 * 三组都只是**建议**：调用方（server）只负责落盘给人看，不得据此自动删 / 自动 supersede。
 */
export interface ConsolidateDiff {
	scope: string;
	generatedAt: string;
	kept: number;
	merged: ConsolidateMergeSuggestion[];
	retired: ConsolidateDiffEntry[];
}

export interface ConsolidateScopeOptions {
	now?: Date;
	/**
	 * usage 排序（`MEMORY_USAGE_RANKING`，默认 true）：按 `usageCount` 降序、
	 * `lastUsedAt` 降序决定保留优先级，并产出未用淘汰建议。
	 * false = 回滚到"只看创建时间、不给淘汰建议"的旧口径（diff 形状不变）。
	 */
	usageRanking?: boolean;
}

/** 这些 kind 不参与"未用淘汰"建议：稳定属性 / 经验 / 台账 / 还有效的打算。 */
const RETIRE_EXEMPT: ReadonlySet<MemoryKind> = new Set([
	"preference",
	"experience",
	"work",
	"intention",
	"impression",
	"contract",
]);

/** 这些 kind 不参与确定性合并：work 是 append-only，intention 各自有承诺，impression 是可数的事件账，contract 是规矩。 */
const MERGE_EXEMPT: ReadonlySet<MemoryKind> = new Set(["work", "intention", "impression", "contract"]);

function diffSummary(content: string): string {
	const flat = content.replace(/\s+/g, " ").trim();
	return flat.length <= CONSOLIDATE_SUMMARY_CHARS
		? flat
		: `${flat.slice(0, CONSOLIDATE_SUMMARY_CHARS - 1)}…`;
}

/** 保留优先级：使用多的在前；usageRanking 关掉时退回创建时间倒序。 */
function keepOrder(usageRanking: boolean) {
	return (a: MemoryRecord, b: MemoryRecord): number => {
		if (usageRanking) {
			const usage = (b.usageCount ?? 0) - (a.usageCount ?? 0);
			if (usage !== 0) return usage;
			// 没被用过的排最后（null 不参与 Date.parse 的 0 值比较）
			const aUsed = a.lastUsedAt ? Date.parse(a.lastUsedAt) : 0;
			const bUsed = b.lastUsedAt ? Date.parse(b.lastUsedAt) : 0;
			const safeA = Number.isNaN(aUsed) ? 0 : aUsed;
			const safeB = Number.isNaN(bUsed) ? 0 : bUsed;
			if (safeB !== safeA) return safeB - safeA;
		}
		return a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;
	};
}

/**
 * 审计一个 scope：产出合并 / 淘汰 / 保留三组建议，**不改库**。
 *
 * 判据（全部确定性，不调模型）：
 *   - 合并：同 kind + 规范化等价（work / intention 除外），保留 usage 更高的一条；
 *   - 淘汰：`usageRanking` 开着、距 `lastUsedAt ?? lastRecalledAt ?? createdAt` > 90 天、
 *     `importance < 0.5`、kind 不在 preference / experience / work / intention；
 *   - 已被列为合并 drop 的条目不再重复列进淘汰。
 *
 * 上限刻意不设：审计只给人看，截断会让人误以为"剩下的都没问题"。
 */
export function consolidateScope(
	store: MemoryStore,
	scope: string,
	options: ConsolidateScopeOptions = {},
): ConsolidateDiff {
	const now = options.now ?? new Date();
	const usageRanking = options.usageRanking ?? true;
	const rows = [...store.search({ scopes: [scope], limit: 100_000 })].sort(keepOrder(usageRanking));

	const merged: ConsolidateMergeSuggestion[] = [];
	const mergedDropIds = new Set<string>();
	const seen = new Map<string, MemoryRecord>();
	for (const record of rows) {
		if (MERGE_EXEMPT.has(record.kind)) continue;
		const normalized = normalizeContent(record.content);
		if (!normalized) continue;
		const key = `${record.kind}\u0000${normalized}`;
		const keep = seen.get(key);
		if (!keep) {
			seen.set(key, record);
			continue;
		}
		merged.push({
			keepId: keep.id,
			dropId: record.id,
			summary: diffSummary(record.content),
		});
		mergedDropIds.add(record.id);
	}

	const retired: ConsolidateDiffEntry[] = [];
	if (usageRanking) {
		const threshold = now.getTime() - CONSOLIDATE_STALE_DAYS * 86_400_000;
		for (const record of rows) {
			if (RETIRE_EXEMPT.has(record.kind)) continue;
			if (mergedDropIds.has(record.id)) continue;
			if (record.importance >= CONSOLIDATE_RETIRE_IMPORTANCE) continue;
			// 从未被用过就退到创建时间：一条刚建的低重要度记忆不该马上被建议淘汰。
			const anchor = Date.parse(record.lastUsedAt ?? record.lastRecalledAt ?? record.createdAt);
			if (Number.isNaN(anchor) || anchor >= threshold) continue;
			retired.push({ id: record.id, kind: record.kind, summary: diffSummary(record.content) });
		}
	}

	return {
		scope,
		generatedAt: now.toISOString(),
		kept: Math.max(0, rows.length - merged.length - retired.length),
		merged,
		retired,
	};
}
