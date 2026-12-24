import { decayedImportance, RECALL_BOOST, reinforcedImportance } from "./decay.ts";
import { normalizeContent } from "./consolidate.ts";
import {
	cosineSimilarity,
	SEMANTIC_THRESHOLD_DEFAULT,
	VECTOR_TOP_N_DEFAULT,
} from "./embedding.ts";
import type { MemoryRecord, RecallHit, RecallQuery, SemanticRecallContext } from "./types.ts";
import type { MemoryStore } from "./store.ts";

/**
 * 召回层：给定"这次要聊什么"，挑出该被记起来的东西。
 *
 * 打分当前是四路的加权和（重要性 / 新近度 / 关键词 / 语义），刻意保持可解释——
 * 以后加图召回，只要把新路数并进 score 即可，接口不变。
 *
 * 2026-12-24 语义召回落地：候选集 = 字面 FTS ∪ **向量 TopN** ∪ 最近窗口；
 * 闸门从"字面关键词交集"改成"语义相关 **或** 字面命中"；`contract` / `preference`
 * 不受闸门与语义阈值拦截（稳定类必进）。
 *
 * TODO(细节):
 *   - MMR 去冗余（mnemopi 有实现，召回 10 条里有 8 条说同一件事很浪费预算）
 *   - 时间感知（"上周说的"这类相对时间）
 */

export interface Retriever {
	recall(
		query: RecallQuery,
		store: MemoryStore,
		now?: Date,
		boostScopes?: string[],
		semantic?: SemanticRecallContext,
	): RecallHit[];
}

/**
 * 召回打分档（2026-12-05 W4，方案 `docs/设计方案/2026-12-05-记忆召回打分权重.md`；
 * 2026-12-24 加 `v3` 语义一路）：
 *
 *   - `v2`（缺省）：importance*0.30 + recency*0.15 + keyword*0.50 + timesRecalled*0.05
 *   - `v3`（有 query 向量时自动升档）：importance*0.25 + recency*0.10 + keyword*0.35
 *     + semantic*0.25 + timesRecalled*0.05
 *   - `legacy`：importance*0.45 + recency*0.30 + keyword*0.20 + timesRecalled*0.05（完整回滚位）
 *
 * 为什么调比例：真实库上 project 记忆 importance 普遍 0.5、global 有一簇 9–10，
 * 旧比例里 importance + recency 合计 0.75，字面命中满分也只值 0.2——目标记录进了候选池
 * 也排不进前 5。env 由装配层读一次（`MEMORY_SCORE_PROFILE`），memory 包不碰环境变量。
 *
 * `v3` 的分法：把 keyword 的 0.15 与 importance 的 0.05 让给语义——字面命中仍然最重，
 * 但"换说法"能靠语义进前排；没有 query 向量时 `semantic` 恒 0，等价于 v2 少 0.25 权重，
 * 所以**只有真的有向量时才升 v3**。
 */
export type ScoreProfile = "v2" | "v3" | "legacy";

const SCORE_WEIGHTS: Record<
	ScoreProfile,
	{
		importance: number;
		recency: number;
		keyword: number;
		semantic: number;
		timesRecalled: number;
	}
> = {
	v2: { importance: 0.3, recency: 0.15, keyword: 0.5, semantic: 0, timesRecalled: 0.05 },
	v3: { importance: 0.25, recency: 0.1, keyword: 0.35, semantic: 0.25, timesRecalled: 0.05 },
	legacy: { importance: 0.45, recency: 0.3, keyword: 0.2, semantic: 0, timesRecalled: 0.05 },
};

/** 稳定类（2026-12-24）：永远该在的东西，不受闸门与语义阈值拦截。 */
const STABLE_KINDS = new Set(["contract", "preference"]);

/**
 * scope boost（2026-12-05 W4）：只对调用方点名的 scope（会话绑定的项目）生效。
 * 乘在 kindBoost 之后——全是乘法，顺序不影响数值，但写成"先 kind 再 scope"便于和实验口径对齐。
 */
export const SCOPE_BOOST = 1.2;

const DAY_MS = 86_400_000;

/** 记忆的"保鲜期"：超过这个天数，新近度几乎归零 */
const RECENCY_HALFLIFE_DAYS = 21;

/**
 * 候选窗口下限的默认值（2026-11-04 批次一 A2-S）。
 *
 * 200 是 **global + 当前会话合并后**的总窗口：近期会话记忆多时，
 * 老 global 记忆仍可能被挤出窗口（真修复是文本检索入口，批次三）。
 */
const DEFAULT_CANDIDATE_FLOOR = 200;

export interface WeightedRetrieverOptions {
	/** 候选窗口下限；50 = A2-S 之前的旧行为。 */
	candidateFloor?: number;
	/**
	 * 日衰减系数（2026-11-08 扫尾批 6）：打分时把 importance 按距锚点的天数衰减。
	 * 不传 / `0` = 不衰减（旧行为）。锚点 = `lastRecallAt ?? createdAt`。
	 */
	decayDaily?: number;
	/** 打分档（2026-12-05 W4；2026-12-24 加 v3）：不传 = `v2`；`legacy` = 回滚到旧权重。 */
	scoreProfile?: ScoreProfile;
	/** 向量候选 TopN（2026-12-24）；不传 = `VECTOR_TOP_N_DEFAULT`。 */
	vectorTopN?: number;
	/** 语义相关阈值（cos，2026-12-24）；不传 = `SEMANTIC_THRESHOLD_DEFAULT`。 */
	semanticThreshold?: number;
	/**
	 * 稳定类（contract / preference）是否跳过关键词闸门与语义阈值（2026-12-24）。
	 * 缺省 true；false = 回到"稳定类也要字面 / 语义命中"的旧口径（回滚位，
	 * 对应 env `MEMORY_STABLE_ALWAYS_INJECT=false`）。
	 */
	stableKindsBypass?: boolean;
}

export class WeightedRetriever implements Retriever {
	private readonly candidateFloor: number;
	private readonly decayDaily: number;
	private readonly profile: ScoreProfile;
	private readonly weights: (typeof SCORE_WEIGHTS)[ScoreProfile];
	private readonly vectorTopN: number;
	private readonly semanticThreshold: number;
	private readonly stableKindsBypass: boolean;

	constructor(options: WeightedRetrieverOptions = {}) {
		this.candidateFloor = options.candidateFloor ?? DEFAULT_CANDIDATE_FLOOR;
		this.decayDaily = options.decayDaily ?? 0;
		// 非法 / 未知档一律回落 v2：坏 env 不该把打分卡死或退回旧口径。
		const profile = options.scoreProfile;
		this.profile = profile === "legacy" || profile === "v3" ? profile : "v2";
		this.weights = SCORE_WEIGHTS[this.profile];
		this.vectorTopN = Math.max(1, Math.floor(options.vectorTopN ?? VECTOR_TOP_N_DEFAULT));
		this.semanticThreshold = Number.isFinite(options.semanticThreshold)
			? (options.semanticThreshold as number)
			: SEMANTIC_THRESHOLD_DEFAULT;
		this.stableKindsBypass = options.stableKindsBypass !== false;
	}

	recall(
		query: RecallQuery,
		store: MemoryStore,
		now: Date = new Date(),
		boostScopes: string[] = [],
		semantic?: SemanticRecallContext,
	): RecallHit[] {
		const limit = query.limit ?? 8;
		// 多取一些再排序，避免 SQL 的 LIMIT 提前把高分项切掉
		const windowLimit = Math.max(limit * 5, this.candidateFloor);
		const text = query.text?.trim() ? query.text : undefined;

		// gated scopes（2026-11-15 项目记忆多挂载）：只从「字面命中」路径进候选、
		// 不吃最近窗口——"聊到才浮出"由这层保证，不是打分巧合。重复 key 以更严的 gated 为准。
		const gatedKeys = new Set(query.gatedScopes ?? []);
		const windowScopes = query.scopes.filter((scope) => !gatedKeys.has(scope));
		const allScopes = [...windowScopes, ...gatedKeys];

		// text 只是候选集来源提示（2026-11-04 批次三）：store 自己决定用不用，
		// 短查询 / 没有 FTS 时它会忽略 text 走原窗口 SQL。
		const baseSearch = {
			scopes: windowScopes,
			since: query.since,
			limit: windowLimit,
		};
		// 候选集 = 文本命中 ∪ 最近窗口（2026-11-04 验收修订）：FTS 捞回相关的老条目，
		// 窗口保住"最近的上下文"，两者都要——只用文本命中时，命中 1 条候选池就从 200 缩到 1。
		// 文本命中覆盖 gated scopes：能被文本捞回的本来就是"聊到了"。
		// 2026-12-05：文本这一路显式要求 `order:"relevance"`（按 bm25 取前 windowLimit 条，
		// 不再被 created_at DESC 窗口截断）；两路各取 windowLimit，合并去重后交给现有打分。
		const byId = new Map<string, MemoryRecord>();
		if (text) {
			for (const record of store.search({
				...baseSearch,
				scopes: allScopes,
				text,
				order: "relevance",
			}))
				byId.set(record.id, record);
		}
		for (const record of store.search(baseSearch)) byId.set(record.id, record);

		// ── 向量那一路（2026-12-24）：语义 TopN 候选 ──────────────
		// query 向量由引擎 `prepareRecallQuery` 算好放单槽缓存；没有向量 = 纯字面（failopen）。
		// 任何失败（表缺失 / 维度不符 / store 抛错）都静默清空这一路，绝不影响字面召回。
		const semanticThreshold = Number.isFinite(semantic?.threshold)
			? (semantic?.threshold as number)
			: this.semanticThreshold;
		const semanticActive = Boolean(semantic?.vector && semantic.vector.length > 0);
		const semanticScores = new Map<string, number>();
		if (semanticActive) {
			try {
				const rows = store.listEmbeddings({
					...(allScopes.length ? { scopes: allScopes } : {}),
					...(semantic?.model ? { model: semantic.model } : {}),
				});
				const scored: Array<{ id: string; cos: number }> = [];
				for (const row of rows) {
					const cos = cosineSimilarity(semantic?.vector as ArrayLike<number>, row.vector);
					if (cos >= semanticThreshold) scored.push({ id: row.memoryId, cos });
				}
				// 同分按 id 升序：向量这一路必须确定性，否则同一轮重跑结果会飘。
				scored.sort((a, b) => (b.cos !== a.cos ? b.cos - a.cos : a.id < b.id ? -1 : 1));
				const topN = Math.max(1, Math.floor(semantic?.topN ?? this.vectorTopN));
				const picked = scored.slice(0, topN);
				if (picked.length > 0) {
					for (const item of picked) semanticScores.set(item.id, item.cos);
					for (const record of store.search({
						ids: picked.map((item) => item.id),
						...(allScopes.length ? { scopes: allScopes } : {}),
						limit: picked.length,
					}))
						byId.set(record.id, record);
				}
			} catch {
				semanticScores.clear();
			}
		}
		// 有 query 向量且不是 legacy 回滚位 → 升 v3（多一路语义权重）。
		const weights =
			semanticActive && this.profile !== "legacy" ? SCORE_WEIGHTS.v3 : this.weights;

		const keywords = extractKeywords(query.text);
		// 关键词闸门（2026-11-26）：候选集里「最近窗口」那一路与 query 无关，只要库里有
		// 记忆就一定回满 limit 条——模型会把无关旧事当成"想起来的答案"，而且返回即
		// touchRecall（召回次数 +1、重要性 +0.05），噪声被越查越重。
		// requireKeyword = 只留与 text 有字面关键词交集**或语义相关**的候选；
		// text 切不出词（单个汉字 / 两字母英文）且没有 query 向量时不过滤：
		// 没证据就维持旧行为，不造新的假阴性。
		// 放在候选集这一层、打分与写回之前：被挡下的不占名额，也不被反向强化。
		const keywordGate = query.requireKeyword === true && keywords.length > 0;
		const semanticGate = query.requireKeyword === true && semanticActive;
		// gated 来源的候选再过一道相关过滤：FTS 不可用时 store 会静默回落窗口
		// SQL（text 变提示），gated 记录可能经那条路进来——这里兜住，闸门不留缝。
		// 2026-12-24：语义相关也算"聊到了"（gated 仍然拦无关项目记忆，稳定类也不豁免这一道）。
		const candidates = [...byId.values()].filter((record) => {
			if (record.kind === "work" || record.kind === "impression") return false;
			const semanticHit = (semanticScores.get(record.id) ?? 0) > 0;
			// 稳定类必进（2026-12-24）：contract / preference 不受关键词闸门与语义阈值拦截。
			// `stableKindsBypass: false` = 回滚位（回到"稳定类也要命中"的旧口径）。
			const stable = this.stableKindsBypass && STABLE_KINDS.has(record.kind);
			if (!stable && (keywordGate || semanticGate)) {
				if (keywordScore(record.content, keywords) === 0 && !semanticHit) return false;
			}
			if (gatedKeys.has(record.scope) && !directlyRelevant(record.content, query.text) && !semanticHit)
				return false;
			return true;
		});

		const hits: RecallHit[] = [];
		const boostedScopes = new Set(boostScopes);

		for (const record of candidates) {
			if (record.validUntil && record.validUntil < now.toISOString()) continue;

			const recency = recencyScore(record.createdAt, now);
			const keyword = keywordScore(record.content, keywords);
			const timesRecalled = Math.min(1, record.recallCount / 10);
			// 语义分（2026-12-24）：刚过阈值的不占满分，按 (cos - 阈值) / (1 - 阈值) 拉开。
			const rawSemantic = semanticScores.get(record.id) ?? 0;
			const semanticScore =
				rawSemantic > 0
					? Math.min(1, Math.max(0, (rawSemantic - semanticThreshold) / Math.max(1e-6, 1 - semanticThreshold)))
					: 0;
			// 衰减后的重要性参与打分（2026-11-08）：久未想起的旧事自然排后。
			// 打分按 0..1 归一一档——重要性可以涨过 1（使用强化），但那一维最多记满分。
			// intention 不参与时间衰减（2026-11-09 T4 §3）：它有自己的 expiresAt，
			// 未到期前不该因为"放了两周"被打低；到期由引擎降级为 fact。
			// experience 同理（2026-11-10 批 17 §一）：经验不该过期。
			const importance = Math.min(
				1,
				record.kind === "intention" || record.kind === "experience" || record.kind === "contract"
					? record.importance
					: decayedImportance(
							record.importance,
							record.lastRecalledAt ?? record.createdAt,
							now,
							this.decayDaily,
						),
			);

			// 权重是拍的，改了也不算错 —— 但要有理由地改，别随手调。
			// experience 与 fact 同组、权重略高（×1.08，2026-11-10 批 17 §一.3）：
			// 可复用的做法比一次性事实更值得先被想起。
			const kindBoost = record.kind === "experience" ? 1.08 : 1;
			// 2026-12-05 W4：权重档由装配层读 env 后传入（v2 缺省 / legacy 回滚）。
			// scope boost 乘在 kindBoost 之后，只认调用方点名的 scope（会话绑定项目）；
			// global / session / 其余挂载项目不传就不加成。
			const scopeBoost = boostedScopes.has(record.scope) ? SCOPE_BOOST : 1;
			const score =
				(importance * weights.importance +
					recency * weights.recency +
					keyword * weights.keyword +
					semanticScore * weights.semantic +
					timesRecalled * weights.timesRecalled) *
				kindBoost *
				scopeBoost;

			hits.push({ record, score, semantic: rawSemantic, keyword });
		}

		// 同分兜底（2026-12-24）：分数一样时新的在前、再按 id 升序——否则两路候选的
		// Map 插入顺序会决定并列名次，同一轮重跑 / 留痕回放对不上。
		hits.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			if (a.record.createdAt !== b.record.createdAt) {
				return a.record.createdAt < b.record.createdAt ? 1 : -1;
			}
			return a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0;
		});
		return hits.slice(0, limit);
	}
}

function recencyScore(createdAt: string, now: Date): number {
	const created = Date.parse(createdAt);
	if (Number.isNaN(created)) return 0;
	const ageDays = Math.max(0, (now.getTime() - created) / DAY_MS);
	return Math.exp((-Math.LN2 * ageDays) / RECENCY_HALFLIFE_DAYS);
}

/** 中文没有空格分词，这里退化为"双字片段"匹配，够用且不引入分词库 */
function extractKeywords(text: string): string[] {
	const cleaned = text.replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, " ").trim();
	if (!cleaned) return [];

	const words = new Set<string>();
	for (const chunk of cleaned.split(/\s+/)) {
		if (!chunk) continue;
		if (/\p{Script=Han}/u.test(chunk)) {
			for (let i = 0; i < chunk.length - 1; i++) words.add(chunk.slice(i, i + 2));
		} else if (chunk.length >= 3) {
			words.add(chunk.toLowerCase());
		}
	}
	return [...words].slice(0, 40);
}

function keywordScore(content: string, keywords: string[]): number {
	if (keywords.length === 0) return 0;
	const lower = content.toLowerCase();
	let matched = 0;
	for (const keyword of keywords) {
		if (lower.includes(keyword)) matched++;
	}
	return Math.min(1, matched / Math.max(3, keywords.length * 0.2));
}

/**
 * 这条记忆是否与当前话题**直接相关**（有任何一个双字片段命中）。
 *
 * 给注入层的「也许值得提起」分组用（2026-11-10 批 17 §二）：
 * 直接相关的进常规分组，不相关的旧记忆才进主动提起组。复用召回的打分口径，
 * 不另造一套"相关"定义。
 */
export function directlyRelevant(content: string, query: string): boolean {
	const keywords = extractKeywords(query);
	return keywords.length > 0 && keywordScore(content, keywords) > 0;
}

// ── 召回后去重（2026-11-15 上下文预算批）────────────────────
//
// 问题：同一件事被记过多次（"部署要跑探针" / "atlas 部署先跑探针" / "部署前记得探针"），
// 召回时按分数各占一个名额，注入出来像复读，还挤掉真正新的信息。
// 巩固层只在**入库时**合并"规范化后完全一样"的，措施辞不同的管不了；
// 这一层在**每轮召回之后**做一次轻量去重，只影响这一轮注入，不动库。
//
// 判重是纯规则的（不调模型、不能 async）：规范化全等 → 包含关系 → 二元组 Jaccard。
// 阈值取 0.8（2026-11-15 实测：中文只把"确认"改成"验证"两个字，Jaccard 就从 1 掉到 0.83，
// 0.85 会把同一件事判成两件）——仍偏保守：两条不同事实的长文本 Jaccard 通常远低于 0.5。
// 宁可漏掉一对近似重复，也不要把"两条相关但不同的事实"合并掉——合并错了，
// 模型这一轮就少知道一件事，而且不会有人发现。

/** 短于这个长度的正文不做"包含关系 / Jaccard"判重：太短则误杀率高。 */
const DEDUPE_MIN_CONTENT_CHARS = 12;

/** 长度比超过这个倍数的不可能是近似重复（Jaccard 上限被长度差压死），省一次集合运算。 */
const DEDUPE_MAX_LENGTH_RATIO = 2.5;

export interface DedupeOptions {
	/** Jaccard 阈值（0..1），默认 0.8。调低 = 更激进。 */
	similarity?: number;
}

export interface SimilarMemoryMatch {
	record: MemoryRecord;
	similarity: number;
}

export interface SimilarMemoryOptions {
	/** Jaccard 阈值（0..1），默认 0.5（只出建议不合并，比注入去重宽一些）。 */
	threshold?: number;
	/** 最多回几条，默认 3。 */
	limit?: number;
}

/** 文本的字符二元组集合（中文按字符天然适用，英文按字符也可用）。 */
function bigrams(text: string): Set<string> {
	const set = new Set<string>();
	for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2));
	return set;
}

function jaccard(left: Set<string>, right: Set<string>): number {
	if (left.size === 0 || right.size === 0) return 0;
	let shared = 0;
	const [small, large] = left.size <= right.size ? [left, right] : [right, left];
	for (const gram of small) if (large.has(gram)) shared += 1;
	return shared / (left.size + right.size - shared);
}

/**
 * 两条记忆算不算"同一件事"（**同 kind 才算**：fact 与 experience 撞正文时
 * 一条是结论、一条是做法，都要留）。
 */
function sameish(left: MemoryRecord, right: MemoryRecord, threshold: number): boolean {
	if (left.kind !== right.kind) return false;
	const a = normalizeContent(left.content);
	const b = normalizeContent(right.content);
	if (!a || !b) return false;
	if (a === b) return true;
	const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
	if (shorter.length < DEDUPE_MIN_CONTENT_CHARS) return false;
	// 一条整段被另一条包含：短的是长的摘要（导入的长条目常见）
	if (longer.includes(shorter)) return true;
	if (longer.length / shorter.length > DEDUPE_MAX_LENGTH_RATIO) return false;
	return jaccard(bigrams(a), bigrams(b)) >= threshold;
}

/**
 * 召回结果去重：保留分数更高的那条（`hits` 已按 score 降序）。
 *
 * 只影响本轮注入的那一批，**不改库、不删记录**。
 *
 * 2026-12-24：注入路径的强化顺序已修——`buildContextDetailed` 用 `touch:false` 召回，
 * 渲染完只对真正注入的条目写回，所以**被这里去掉的那条不再被强化**。
 * 直接调 `engine.recall()`（`recall` 工具路径）仍是"命中即写回"，那是"被想起过"的旧语义。
 */
export function dedupeRecallHits(hits: RecallHit[], options: DedupeOptions = {}): RecallHit[] {
	const threshold = Number.isFinite(options.similarity)
		? Math.min(1, Math.max(0, options.similarity as number))
		: 0.8;
	const kept: RecallHit[] = [];
	for (const hit of hits) {
		if (kept.some((existing) => sameish(existing.record, hit.record, threshold))) continue;
		kept.push(hit);
	}
	return kept;
}

/**
 * 确定性相似记忆扫描（2026-12-20 纠错闭环）：只用于**建议**，不改库、不合并。
 *
 * 口径比注入去重更克制也更窄：必须**同 scope + 同 kind**，且候选仍 active、未归档；
 * 相似度 = 规范化全等 / 包含（短串 ≥4 字）/ 字符二元组 Jaccard >= threshold（默认 0.5）。
 * 仅作为 `remember` / `recall` 的“可能重复/矛盾，可用 memory_supersede 下线旧条”线索，
 * 是否执行仍由模型或人显式决定（D18）。
 */
export function findSimilarMemories(
	target: Pick<MemoryRecord, "kind" | "scope" | "content"> & { id?: string },
	candidates: readonly MemoryRecord[],
	options: SimilarMemoryOptions = {},
): SimilarMemoryMatch[] {
	const threshold = Number.isFinite(options.threshold)
		? Math.min(1, Math.max(0, options.threshold as number))
		: 0.5;
	const limit = Math.max(1, Math.floor(options.limit ?? 3));
	const a = normalizeContent(target.content);
	if (!a) return [];
	const aGrams = bigrams(a);
	const matches: SimilarMemoryMatch[] = [];
	for (const record of candidates) {
		if (target.id && record.id === target.id) continue;
		if (record.kind !== target.kind || record.scope !== target.scope) continue;
		if (record.supersededBy !== null || record.archivedAt) continue;
		const b = normalizeContent(record.content);
		if (!b) continue;
		let similarity = 0;
		if (a === b) {
			similarity = 1;
		} else {
			const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
			if (longer.length / shorter.length > DEDUPE_MAX_LENGTH_RATIO) continue;
			if (shorter.length >= 4 && longer.includes(shorter)) {
				similarity = 0.9;
			} else {
				similarity = jaccard(aGrams, bigrams(b));
			}
		}
		if (similarity >= threshold) matches.push({ record, similarity });
	}
	matches.sort((left, right) => {
		if (right.similarity !== left.similarity) return right.similarity - left.similarity;
		return left.record.createdAt < right.record.createdAt ? 1 : -1;
	});
	return matches.slice(0, limit);
}

export interface TouchOptions {
	/** 日衰减系数；`0` / 不传 = 不衰减。 */
	decayDaily?: number;
	/** 每次命中加多少重要性；`0` = 只记召回次数（2026-11-08 之前的旧行为）。 */
	reinforce?: number;
}

/**
 * 召回命中后的写回（2026-11-08 扫尾批 6 扩展）。
 *
 * 三件事一次做完，顺序不能换：
 *   1. 先把 importance 衰减到**此刻**（从 `lastRecallAt ?? createdAt` 起算）；
 *   2. 再按命中加一次强化（默认 +0.05，封顶 10）；
 *   3. 最后把 `lastRecalledAt` 推到 now —— 锚点跟着值一起走，下一次衰减从新锚点起算，
 *      不会把已经衰减过的值重复乘。
 */
export function touchRecall(
	store: MemoryStore,
	record: MemoryRecord,
	now: Date,
	options: TouchOptions = {},
): void {
	const decayed = decayedImportance(
		record.importance,
		record.lastRecalledAt ?? record.createdAt,
		now,
		options.decayDaily ?? 0,
	);
	const importance = reinforcedImportance(decayed, options.reinforce ?? RECALL_BOOST);
	store.patch(record.id, {
		recallCount: record.recallCount + 1,
		lastRecalledAt: now.toISOString(),
		importance,
		// 使用账（2026-11-10 批 17 §三）：只服务巩固排序，与 recallCount 同点 +1。
		usageCount: (record.usageCount ?? 0) + 1,
		lastUsedAt: now.toISOString(),
	});
}
