import {
	BasicConsolidator,
	consolidateScope,
	importMemories,
	type ConsolidateDiff,
	type ConsolidateResult,
	type Consolidator,
	type ImportEntry,
	type ImportOutcome,
} from "./consolidate.ts";
import { createHash, randomUUID } from "node:crypto";
import { RECALL_BOOST } from "./decay.ts";
import { HeuristicExtractor, type ExtractMessage, type Extractor } from "./extract.ts";
import {
	EMBEDDING_MAX_BATCH,
	embeddingContentHash,
	normalizeForEmbedding,
	type EmbeddingProvider,
} from "./embedding.ts";
import { dedupeRecallHits, directlyRelevant, touchRecall, WeightedRetriever, type Retriever, type ScoreProfile } from "./recall.ts";
import { buildPromotionEvidencePayload, evaluatePromotionEvidence, type PromotionTargetKind } from "./promotion.ts";
import { dailyBuckets, deriveLayers, groupByLocalDay, renderDailyMarkdown, type DerivedLayers } from "./layers.ts";
import type { MemoryStore } from "./store.ts";
import {
	scopeKey,
	type BuiltMemoryContext,
	type InjectOptions,
	type InjectSection,
	type InjectedMemoryRecord,
	type MemoryDailyBucket,
	type MemoryDocument,
	type MemoryInjectSnapshot,
	type MemoryInjectTrace,
	type MemoryInjectTraceEntry,
	type MemoryKind,
	type MemoryProfile,
	type MemoryRecord,
	type MemoryScope,
	type ProfileCategory,
	type RecallHit,
	type RecallQuery,
	type RememberInput,
	type SemanticRecallContext,
	type Veracity,
} from "./types.ts";

/**
 * 记忆引擎 = 四层的装配点。
 *
 * 它只做编排，不含策略：换掉任何一个零件，其余三层不受影响。
 *
 *        ┌─────────┐   会话边界
 * 对话 ──▶│ Extract │──────────┐
 *        └─────────┘            ▼
 *                        ┌─────────────┐    ┌───────┐
 *                        │ Consolidate │───▶│ Store │
 *                        └─────────────┘    └───────┘
 *                                               ▲
 *        ┌─────────┐   每轮开头                  │
 * prompt◀─│ Inject  │◀── Recall ◀───────────────┘
 *        └─────────┘
 */

export interface MemoryEngineOptions {
	store: MemoryStore;
	extractor?: Extractor;
	consolidator?: Consolidator;
	retriever?: Retriever;
	/** 召回候选窗口下限（2026-11-04 批次一 A2-S）；不传 = WeightedRetriever 的默认 200。 */
	candidateFloor?: number;
	/**
	 * 日衰减系数（2026-11-08 扫尾批 6）：不传 / `0` = 不衰减（旧行为）。
	 * 打分用它算"这一刻的 importance"，召回命中时也用它把值衰减到此刻再强化。
	 */
	decayDaily?: number;
	/**
	 * 召回打分档（2026-12-05 W4）：不传 = `v2`（缺省）；`legacy` = 回滚到旧权重。
	 * env `MEMORY_SCORE_PROFILE` 由装配层读一次后传入，这一层不碰环境变量。
	 */
	scoreProfile?: ScoreProfile;
	/** 向量候选 TopN（2026-12-24 语义召回）。 */
	vectorTopN?: number;
	/** 语义相关阈值 cos（2026-12-24）；缺省 0.5。 */
	semanticThreshold?: number;
	/**
	 * 注入层「稳定类常驻」（2026-12-24 修订）：`preference` 按 `stableLimit` 从库里补足，
	 * 不吃普通 `limit` 的竞争。缺省 true；false = 回到 12-20 口径（无关问题注入为空）。
	 * env `MEMORY_STABLE_ALWAYS_INJECT` 由装配层读一次后传入（或直接传 `stableLimit`）。
	 *
	 * 2026-12-24（同日修订）：**召回层不再放行稳定类**——原先这个开关还让
	 * `contract` / `preference` 跳过关键词闸门与语义阈值，实测把 6 道无关问题各塞回 9 条偏好
	 * （bench50 检索层 0.9524 → 0.8571），已撤；现在它只管注入层这一处 top-up。
	 */
	stableAlwaysInject?: boolean;
	/**
	 * @deprecated `stableAlwaysInject` 的旧名（2026-12-24 之前它同时管召回层放行，那一道已撤）。
	 * 仍接受只为不破已有调用方（`createMemoryEngine` / `packages/memory/tests/selftest.ts`）；
	 * 两者都传时以 `stableAlwaysInject` 为准。
	 */
	stableKindsBypass?: boolean;
	/** 语义召回配置（2026-12-24）：总开关 + provider。 */
	embedding?: MemoryEngineEmbeddingOptions;
	/** 注入留痕最多保留多少条（2026-12-24 L1）；缺省 500。 */
	traceKeep?: number;
	now?: () => Date;
}

/** 语义召回配置（2026-12-24）。 */
export interface MemoryEngineEmbeddingOptions {
	/**
	 * 总开关（env `MEMORY_VECTOR_ENABLED`）。false = 纯字面，候选 / 打分 / 闸门
	 * 逐字节回到本票之前。
	 */
	enabled?: boolean;
	/** 向量提供者；不传 = 没有语义路（等同 enabled=false）。 */
	provider?: EmbeddingProvider;
	/** 向量候选 TopN；不传用 retriever 缺省。 */
	vectorTopN?: number;
	/** 语义相关阈值（cos）；不传用 retriever 缺省。 */
	semanticThreshold?: number;
}

const DAY_MS = 86_400_000;

export type PromoteResult =
	| { ok: true; record: MemoryRecord; supersededSourceId: string }
	| { ok: false; error: "not_found" | "not_eligible" | "write_failed" };

export interface PromoteOptions {
	confirmedAt?: Date;
	confirmedBy?: string;
	sourceIds?: string[];
	/** 可选备注（如复盘来源）；写入证据快照，不改门槛。 */
	note?: string;
}

/** 列表 / 分组排序：偏好 → 打算 → 事实 → 经验 → 人事物 → 经历 → 履历（2026-11-13 补 experience/work）。 */
const KIND_RANK: Record<string, number> = {
	contract: -1,
	preference: 0,
	intention: 1,
	fact: 2,
	experience: 3,
	entity: 4,
	episode: 5,
	work: 6,
};

function sortByKind(rows: MemoryRecord[]): MemoryRecord[] {
	return [...rows].sort((a, b) => {
		const rank = (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9);
		return rank !== 0 ? rank : a.createdAt < b.createdAt ? 1 : -1;
	});
}

/** 「也许值得提起」的上限：最多 2 条、每条 ≤80 字（2026-11-10 批 17 §二.1）。 */
const PROACTIVE_LIMIT = 2;
const PROACTIVE_MAX_CHARS = 80;
/** 进主动提起组的门槛：importance ≥ 0.7 且超过 7 天没被召回。 */
const PROACTIVE_MIN_IMPORTANCE = 0.7;
const PROACTIVE_STALE_DAYS = 7;

/**
 * 偏好单独条数上限的默认值（2026-12-06）。
 *
 * 偏好永不删除且排在最前；`MEMORY_INJECT_LIMIT` 一放宽，十几条偏好会把每轮预算
 * 全吃掉。前 6 条照旧全文注入，其余压成一行标题；0 / 负数 = 不限（旧行为）。
 * env 解析在 server 的 `memory-inject.ts`，这一层只收算好的值。
 */
export const DEFAULT_INJECT_PREF_MAX = 6;
/** 压缩标题的最大字数（含省略号）。 */
const PREF_TITLE_MAX_CHARS = 24;

/**
 * 偏好压缩标题：取第一段 / 首句，最长 24 字。被截断（含丢了 Why/How 或后续句子）
 * 时补省略号；完整短句原样返回，避免每行都以 `…` 结尾。
 */
function preferenceTitle(text: string): string {
	const firstParagraph = (text.split(/\r?\n/, 1)[0] ?? "").trim();
	const firstSentence =
		firstParagraph.split(/(?<=[。！？!?；;])/, 1)[0]?.trim() || firstParagraph;
	const one = firstSentence.replace(/\s+/g, " ").trim();
	const full = text.replace(/\s+/g, " ").trim();
	if (one.length >= PREF_TITLE_MAX_CHARS) return `${one.slice(0, PREF_TITLE_MAX_CHARS - 1)}…`;
	return one.length < full.length ? `${one}…` : one;
}

export class MemoryEngine {
	private readonly store: MemoryStore;
	private readonly extractor: Extractor;
	private readonly consolidator: Consolidator;
	private readonly retriever: Retriever;
	private readonly decayDaily: number;
	private readonly now: () => Date;
	/** 语义召回（2026-12-24）：总开关 + provider + 阈值。 */
	private readonly embedding: Required<Pick<MemoryEngineEmbeddingOptions, "enabled">> &
		MemoryEngineEmbeddingOptions;
	/** query 向量单槽缓存：按 `sha256(模型 + 规范化 query)` 命中，不命中就走纯字面。 */
	private queryVector: { hash: string; vector: number[] } | null = null;
	/** 向量这一路的失败只提示一次（不刷屏；AGENTS.md「不刷屏报错」）。 */
	private embeddingWarned = false;
	/** 留痕写入失败只提示一次。 */
	private traceWarned = false;
	private readonly traceKeep: number;
	/**
	 * 注入层「稳定类常驻」开关（2026-12-24 修订）：只管 `buildContextDetailed` 里
	 * 按 `stableLimit` 补足偏好那一处；关掉 = 无关问题注入为空（12-20 口径）。
	 * 召回层已不再放行稳定类，这个开关不再往 retriever 传。
	 */
	private readonly stableAlwaysInject: boolean;

	constructor(options: MemoryEngineOptions) {
		this.store = options.store;
		this.extractor = options.extractor ?? new HeuristicExtractor();
		this.consolidator = options.consolidator ?? new BasicConsolidator();
		this.decayDaily = options.decayDaily ?? 0;
		this.retriever =
			options.retriever ??
			new WeightedRetriever({
				candidateFloor: options.candidateFloor,
				decayDaily: this.decayDaily,
				...(options.scoreProfile === undefined ? {} : { scoreProfile: options.scoreProfile }),
				...(options.vectorTopN === undefined ? {} : { vectorTopN: options.vectorTopN }),
				...(options.semanticThreshold === undefined
					? {}
					: { semanticThreshold: options.semanticThreshold }),
			});
		this.now = options.now ?? (() => new Date());
		const embedding = options.embedding ?? {};
		this.embedding = {
			...embedding,
			// 没 provider 就等于没开关：避免"以为开了其实没开"。
			enabled: embedding.enabled !== false && Boolean(embedding.provider),
		};
		this.traceKeep = Math.max(0, Math.floor(options.traceKeep ?? 500));
		// 新名优先；旧名（已 deprecated）仍生效；都没传 = 开。
		const stable = options.stableAlwaysInject ?? options.stableKindsBypass;
		this.stableAlwaysInject = stable !== false;
	}

	/** 向量这一路失败时提示一次，之后静默（failopen 的可见性靠这一行，不靠刷屏）。 */
	private warnEmbeddingOnce(error: unknown): void {
		if (this.embeddingWarned) return;
		this.embeddingWarned = true;
		const reason = error instanceof Error ? error.message : String(error);
		console.warn(`[memory] 语义召回不可用，已回退纯字面（只提示一次）：${reason}`);
	}

	/** 直接写入一条记忆（用户明确要求"记住"时走这里，不经过抽取） */
	remember(input: RememberInput): MemoryRecord {
		const at = this.now();
		const record: MemoryRecord = {
			id: crypto.randomUUID(),
			kind: input.kind,
			scope: scopeKey(input.scope),
			content: input.content,
			importance: input.importance ?? 0.7,
			// 人自己说的，可信度最高
			veracity: input.veracity ?? "stated",
			source: input.source ?? "user",
			createdAt: at.toISOString(),
			validUntil: input.validUntil ?? null,
			supersededBy: null,
			recallCount: 0,
			lastRecalledAt: null,
			expiresAt: input.expiresAt ?? null,
			...(input.quote !== undefined ? { quote: input.quote } : {}),
			...(input.sourceRef !== undefined ? { sourceRef: input.sourceRef } : {}),
		};
		this.store.put(record);
		// 回读：store 在落盘前会做凭据打码（2026-11-09 T4 §2），
		// 调用方拿到的应是"真正入库的那份"，否则工具会把未打码原文再吐一遍。
		return this.store.get(record.id) ?? record;
	}

	/**
	 * 已存记忆导入（2026-11-08 扫尾批 6 §三）。
	 *
	 * 与 `ingestTurn` 的区别是**不抽取、不强化**：给什么存什么，
	 * 规范化等价的跳过并计数，绝不动已有行（"只增不改"）。
	 * scope 走 `scopeKey` 换算，与其它写入路径同一口径。
	 */
	importItems(input: {
		scope: MemoryScope;
		items: ImportEntry[];
		now?: Date;
		/** 跨 scope 去重池（2026-11-15 来源导入用；不传 = 只查本 scope）。 */
		dedupeScopes?: string[];
	}): ImportOutcome {
		return this.importItemsToScope(scopeKey(input.scope), input.items, {
			...(input.now ? { now: input.now } : {}),
			...(input.dedupeScopes ? { dedupeScopes: input.dedupeScopes } : {}),
		});
	}

	/**
	 * 已换算好的 scope key 直接导入（2026-11-16 原子拆分用）。
	 * 与 `importItems` 同一套校验 / 去重；拆分的 scope 已经是 store 里的 key。
	 */
	importItemsToScope(
		scope: string,
		items: ImportEntry[],
		options: { now?: Date; dedupeScopes?: string[] } = {},
	): ImportOutcome {
		return importMemories(this.store, scope, items, options.now ?? this.now(), {
			...(options.dedupeScopes ? { dedupeScopes: options.dedupeScopes } : {}),
		});
	}

	/**
	 * 归档一条记忆（2026-11-16 原子化）：不删，置 `archivedAt` 后不再进召回 / 默认列表。
	 * 原文由调用方先写进 `memory_documents`，这里只把原记录退役。
	 */
	archive(id: string, docId: string | null = null): MemoryRecord | null {
		const record = this.store.get(id);
		if (!record) return null;
		this.store.patch(id, {
			archivedAt: this.now().toISOString(),
			...(docId ? { docId } : {}),
		});
		this.store.markProfilesStaleByClaims(record.scope, [id]);
		return this.store.get(id) ?? null;
	}

	/**
	 * 会话边界调用：抽取 + 巩固。
	 *
	 * `preferenceScope`（2026-11-06；2026-11-10 起经验同待遇）：偏好与经验**不留在会话
	 * 作用域**——"我不喜欢被追问"、"这类活下次该怎么做"换个会话就失效，等于没记住。
	 * 凡是 `kind === "preference" || kind === "experience"` 的候选，写入前统一改挂到
	 * 这个更宽的 scope（主人在 `global`，执事在 `partner:<id>`）。
	 *
	 * 2026-12-23 记忆四层归属路由：装配层可传 `routeScope(candidate)` 决定每条候选的
	 * 归属（执事私有全部回落 `partner:<id>`；总管/主对话里用户明说的稳定事实回 `global`，
	 * 其余留在会话）。`routeScope` 返回 null/undefined 表示按默认。
	 *
	 * 这个"重挂"刻意在 `Extractor` 之外做：抽取器只回答"是不是这两类"，
	 * "该存哪"是装配层的知识（谁在跟谁说话）。接口不变。
	 */
	async ingestTurn(
		messages: ExtractMessage[],
		scope: MemoryScope,
		options: {
			preferenceScope?: MemoryScope;
			sourceRef?: string;
			routeScope?: (candidate: { kind: MemoryKind; veracity: Veracity; source: string; scope: string }) => MemoryScope | null | undefined;
		} = {},
	): Promise<ConsolidateResult> {
		const at = this.now();
		const candidates = await this.extractor.extract({ messages, scope, now: at });
		const preferenceScope = options.preferenceScope;
		const preferenceKey = preferenceScope ? scopeKey(preferenceScope) : null;
		for (const candidate of candidates) {
			if (options.routeScope) {
				const routed = options.routeScope({
					kind: candidate.kind,
					veracity: candidate.veracity,
					source: candidate.source,
					scope: candidate.scope,
				});
				if (routed) {
					candidate.scope = scopeKey(routed);
					continue;
				}
			}
			if (preferenceKey && (candidate.kind === "preference" || candidate.kind === "experience")) {
				candidate.scope = preferenceKey;
			}
		}
		// 出处指针（2026-12-23 记忆出处链）：整轮抽取的候选共享同一个来源轮次；
		// 抽取器自己带了 sourceRef 的不覆盖。没传 = 旧行为。
		if (options.sourceRef) {
			for (const candidate of candidates) {
				if (candidate.sourceRef === undefined) candidate.sourceRef = options.sourceRef;
			}
		}
		return this.consolidator.consolidate(candidates, this.store, at);
	}

	/**
	 * 显式取代一条记忆（2026-11-06）。
	 *
	 * 为什么不自动做语义冲突消解：判断"我住北京" vs "我搬到上海了"需要语义理解，
	 * 交给 LLM 会误杀、交给规则必然误杀。`supersededBy` 字段本来就是给显式取代留的：
	 * 人（设置页）或模型（`remember` 时明确说"这条过时了"）来点一下。
	 *
	 * 不删旧记录：`superseded_by IS NULL` 只影响召回候选，历史链仍然可查
	 * （传 byId = null 表示"仅下线，没有替代者"）。
	 *
	 * 2026-12-23 记忆出处链：顺手记 `supersededAt`（何时作废；restore 清回）。
	 * `options.at` 供测试注入时钟；不传 = 引擎的 now()。
	 */
	supersede(id: string, byId: string | null = null, options: { at?: Date } = {}): MemoryRecord | null {
		const record = this.store.get(id);
		if (!record) return null;
		if (byId) {
			// 替代者必须存在：指向一个不存在的 id 会让这条记忆永久消失且无从解释
			if (!this.store.get(byId)) return null;
			if (byId === id) return null;
		}
		const supersededAt = (options.at ?? this.now()).toISOString();
		this.store.patch(id, { supersededBy: byId ?? id, supersededAt });
		this.store.markProfilesStaleByClaims(record.scope, [id]);
		return { ...record, supersededBy: byId ?? id, supersededAt };
	}

	/**
	 * 恢复一条被标为过时的记忆（2026-12-20 纠错闭环）：把 `supersededBy` 清回 null。
	 * 不删记录、不改正文；记录不存在返回 null，已 active 幂等返回记录。
	 * 2026-12-23：`supersededAt` 一并清回 null（不留半个作废戳）。
	 */
	restore(id: string): MemoryRecord | null {
		const record = this.store.get(id);
		if (!record) return null;
		if (record.supersededBy === null && (record.supersededAt ?? null) === null) return record;
		this.store.patch(id, { supersededBy: null, supersededAt: null });
		this.store.markProfilesStaleByClaims(record.scope, [id]);
		return this.store.get(id) ?? null;
	}

	/**
	 * 晋升一条记忆（2026-12-20 阶段3.1）：先校验源记录仍 active 且满足确定性证据，
	 * 新建目标记录（source="promoted"，带 promotedFrom / promotionEvidence），再显式
	 * supersede 源记录（保留演化链、不删旧行）。second 步失败时把刚建的目标归档补偿，
	 * 不留下半写状态；可重试。不自动调用——必须由服务端在人工确认后触发。
	 */
	promote(recordId: string, targetKind: PromotionTargetKind = "contract", options: PromoteOptions = {}): PromoteResult {
		const source = this.store.get(recordId);
		if (!source) return { ok: false, error: "not_found" };
		const evaluation = evaluatePromotionEvidence(source, { targetKind });
		if (!evaluation.eligible) return { ok: false, error: "not_eligible" };
		const at = options.confirmedAt ?? this.now();
		const confirmedAt = at.toISOString();
		const evidencePayload = buildPromotionEvidencePayload({
			from: source.kind,
			to: targetKind,
			sourceId: source.id,
			confirmedAt,
			confirmedBy: options.confirmedBy ?? "user",
			evidence: evaluation.evidence,
			...(options.sourceIds ? { sourceIds: options.sourceIds } : {}),
			...(options.note ? { note: options.note } : {}),
		});
		const record: MemoryRecord = {
			id: crypto.randomUUID(),
			kind: targetKind,
			scope: source.scope,
			content: source.content,
			importance: source.importance,
			veracity: source.veracity,
			source: "promoted",
			createdAt: confirmedAt,
			validUntil: null,
			supersededBy: null,
			recallCount: 0,
			lastRecalledAt: null,
			usageCount: 0,
			lastUsedAt: null,
			expiresAt: null,
			archivedAt: null,
			mentionCount: 0,
			promotedFrom: source.id,
			promotionEvidence: JSON.stringify(evidencePayload),
			// 出处随晋升延续（2026-12-23）：契约/偏好仍能看到它当初依据的原话与轮次。
			...(source.quote ? { quote: source.quote } : {}),
			...(source.sourceRef ? { sourceRef: source.sourceRef } : {}),
		};
		try {
			this.store.put(record);
		} catch {
			return { ok: false, error: "write_failed" };
		}
		try {
			if (!this.supersede(source.id, record.id, { at })) throw new Error("supersede failed");
		} catch {
			// 补偿：新记录归档（不物理删），保留可查；源记录若已部分写入也尽量回滚。
			try {
				this.store.patch(record.id, { archivedAt: confirmedAt });
			} catch {
				/* 补偿失败只能留下归档外的行；调用方按失败回报，可人工清理 */
			}
			try {
				if (this.store.get(source.id)?.supersededBy === record.id) {
					this.store.patch(source.id, { supersededBy: null, supersededAt: null });
				}
			} catch {
				/* 同上 */
			}
			return { ok: false, error: "write_failed" };
		}
		return { ok: true, record: this.store.get(record.id) ?? record, supersededSourceId: source.id };
	}

	/**
	 * 每轮开头调用；命中即回写强化信息（`touch: false` 时不写回，见下）。
	 *
	 * `boostScopes`（2026-12-05 W4）：只点"会话绑定的项目" scope，命中记录分数 ×1.2；
	 * 不传 = 旧行为（`recall` 工具与其它调用方不走这条）。
	 *
	 * 2026-12-24：
	 * - `options.touch`（缺省 true）——注入路径传 false，改成渲染完只对真正注入的条目写回；
	 *   直接调本方法（`recall` 工具）仍是"被想起过"的旧语义。
	 * - `options.semantic`——不传就自动看 `prepareRecallQuery` 的单槽缓存；没缓存 = 纯字面。
	 */
	recall(
		query: RecallQuery,
		boostScopes?: string[],
		options: { touch?: boolean; semantic?: SemanticRecallContext } = {},
	): RecallHit[] {
		const at = this.now();
		// 意图过期降级（2026-11-09 T4 §3）：**读时惰性**，不建定时器。
		// 选读时而不是巩固入口：巩固只在会话边界触发，跨天回来打开应用可能先读后巩固；
		// 读时做，才能保证"看到的 kind 一定没过期"。降级 = 原地改 kind，不删记录。
		this.demoteExpiredIntentions(query.scopes, at);
		const hits = this.retriever.recall(
			query,
			this.store,
			at,
			boostScopes,
			options.semantic ?? this.semanticContext(query),
		);
		if (options.touch === false) return hits;
		for (const hit of hits) {
			// 衰减 + 使用强化同点落地（2026-11-08 扫尾批 6）：写回时锚点也推到 now，
			// 所以同一个值不会被反复衰减（见 decay.ts 头注）。
			// intention 不参与时间衰减（2026-11-09 T4 §3，与 work 同待遇）：到期由 expiresAt 管，
			// 不该再被 importance 衰减二次惩罚；命中强化照旧。
			// experience 同样不衰减（2026-11-10 批 17 §一.3）：经验不该过期。
			this.touchRecord(hit.record, at);
		}
		return hits;
	}

	// ── 语义召回（2026-12-24）────────────────────────────────

	/**
	 * 把 query 向量算好放进单槽缓存（同步 `recall` 只能用算好的向量）。
	 *
	 * 返回 true = 这一轮有语义路；false = 走纯字面（没配 / 关了 / 失败 / 空文本）。
	 * **任何失败都静默回字面**——不阻塞对话、不刷屏（只 `console.warn` 一次每进程）。
	 */
	async prepareRecallQuery(text: string): Promise<boolean> {
		const provider = this.embedding.provider;
		if (!this.embedding.enabled || !provider) return false;
		const normalized = normalizeForEmbedding(text ?? "");
		if (!normalized) return false;
		const hash = embeddingContentHash(normalized, provider.model);
		if (this.queryVector?.hash === hash) return true;
		try {
			const vectors = await provider.embed([normalized]);
			const vector = vectors[0];
			if (!vector || vector.length === 0) return false;
			this.queryVector = { hash, vector };
			return true;
		} catch (error) {
			this.warnEmbeddingOnce(error);
			return false;
		}
	}

	/** 单槽缓存命中才给语义上下文；query 文本 / 模型对不上就当没有（failopen）。 */
	private semanticContext(query: RecallQuery): SemanticRecallContext | undefined {
		const provider = this.embedding.provider;
		if (!this.embedding.enabled || !provider || !this.queryVector) return undefined;
		const normalized = normalizeForEmbedding(query.text ?? "");
		if (!normalized) return undefined;
		if (embeddingContentHash(normalized, provider.model) !== this.queryVector.hash) return undefined;
		return {
			vector: this.queryVector.vector,
			model: provider.model,
			...(this.embedding.vectorTopN === undefined
				? {}
				: { topN: this.embedding.vectorTopN }),
			...(this.embedding.semanticThreshold === undefined
				? {}
				: { threshold: this.embedding.semanticThreshold }),
		};
	}

	/**
	 * 回填向量：给 active 记录补上（或重算）过期向量。
	 *
	 * - 只补 `content_hash` 对不上的（正文改了 / 换了模型 / 压根没有）；
	 * - 按上游批量上限分批（dashscope 10 条/次），任一批失败只丢这一批并继续；
	 * - `work` / `impression` 不进召回，不浪费额度。
	 */
	async backfillEmbeddings(
		options: { scopes?: string[]; limit?: number } = {},
	): Promise<{ embedded: number; skipped: number; failed: number }> {
		const provider = this.embedding.provider;
		if (!this.embedding.enabled || !provider) return { embedded: 0, skipped: 0, failed: 0 };
		const limit = Math.max(1, Math.floor(options.limit ?? 500));
		const records = this.store.search({
			...(options.scopes?.length ? { scopes: options.scopes } : {}),
			excludeKinds: ["work", "impression"],
			limit,
		});
		const stored = new Map(
			this.store
				.listEmbeddingHashes({
					model: provider.model,
					ids: records.map((record) => record.id),
				})
				.map((row) => [row.memoryId, row.contentHash] as const),
		);
		const todo = records.filter(
			(record) => stored.get(record.id) !== embeddingContentHash(record.content, provider.model),
		);
		let embedded = 0;
		let failed = 0;
		for (let start = 0; start < todo.length; start += EMBEDDING_MAX_BATCH) {
			const chunk = todo.slice(start, start + EMBEDDING_MAX_BATCH);
			try {
				const vectors = await provider.embed(
					chunk.map((record) => normalizeForEmbedding(record.content)),
				);
				const at = this.now().toISOString();
				chunk.forEach((record, index) => {
					const vector = vectors[index];
					if (!vector || vector.length === 0) {
						failed += 1;
						return;
					}
					this.store.putEmbedding({
						memoryId: record.id,
						model: provider.model,
						dim: vector.length,
						vector,
						contentHash: embeddingContentHash(record.content, provider.model),
						updatedAt: at,
					});
					embedded += 1;
				});
			} catch (error) {
				failed += chunk.length;
				this.warnEmbeddingOnce(error);
			}
		}
		return { embedded, skipped: records.length - todo.length, failed };
	}

	/**
	 * `buildContextDetailed` 的异步版：先算 query 向量再注入。
	 *
	 * 装配层只要把调用换成这个就能拿到语义召回；同步版保留（没向量 = 纯字面）。
	 */
	async buildContextDetailedAsync(
		query: RecallQuery,
		options: InjectOptions = {},
	): Promise<BuiltMemoryContext> {
		await this.prepareRecallQuery(query.text);
		return this.buildContextDetailed(query, options);
	}

	/**
	 * 把 `expiresAt` 已过的 intention 原地降级为 fact（保留 id / 正文 / 时间）。
	 *
	 * 只扫 `kinds:["intention"]` 的窗口，规模是"当前没兑现的打算"，不会随记忆总量增长。
	 * 时间解析不了（坏数据）不降级——宁可让它继续被当意图，也不要误改。
	 */
	private demoteExpiredIntentions(scopes: string[], at: Date): void {
		const now = at.getTime();
		for (const record of this.store.search({
			...(scopes.length ? { scopes } : {}),
			kinds: ["intention"],
			limit: 10_000,
		})) {
			if (!record.expiresAt) continue;
			const expires = Date.parse(record.expiresAt);
			if (Number.isNaN(expires) || expires >= now) continue;
			this.store.patch(record.id, { kind: "fact", expiresAt: null });
		}
	}

	/**
	 * 把召回的片段拼成可以直接塞进 systemPrompt 的一段话。
	 * 没有记忆时返回空串 —— 调用方不需要判断"有没有"。
	 *
	 * 2026-11-06 起**偏好单独成段、排在最前**：偏好是稳定且高价值的东西，
	 * 不该跟"今天面试挂了"抢同一段预算的排序。注意这只是**渲染分组**：
	 * 召回算法、候选集、打分权重都没变，同一批 hits 按 kind 稳定分组而已
	 * （当时的改动没有动 `RecallQuery`；2026-12-05 W4 给 `Retriever.recall` 增加了
	 * 可选 `options`，旧调用形态不变）。
	 *
	 * 2026-12-20 阶段3.3：拆出 `buildContextDetailed`，注入文本一字不动，调用方只取 text。
	 */
	buildContext(query: RecallQuery, options: InjectOptions = {}): string {
		return this.buildContextDetailed(query, options).text;
	}

	/**
	 * 同 `buildContext`，但同时回**真正渲染成功**的条目（用于上下文页溯源）。
	 *
	 * records 口径：只收通过 `pushEntry` 整条放得下的条目（顺序=渲染顺序）；
	 * 预算截断的半截条目、`pushEntry` 返回 false 后 break 的、未进任何分组的都不算。
	 * 偏好被 prefMax 压成标题行仍走成功分支，因此算注入。记录里存完整正文，
	 * 不把 id 写进 prompt。
	 */
	buildContextDetailed(query: RecallQuery, options: InjectOptions = {}): BuiltMemoryContext {
		const maxChars = options.maxChars ?? 1200;
		const at = this.now();
		// 强化口径（2026-12-24）：默认召回阶段**不写回**，渲染完只对真正注入的条目写回。
		// 旧口径是"命中即强化"，被去重掉的 / 被预算截断的 / 闸门挡下的也各 +1 次召回 +0.05 重要性，
		// 噪声越查越重。`touchInjectedOnly: false` = 回到旧口径（回滚位）。
		const touchInjectedOnly = options.touchInjectedOnly !== false;
		// `boostScopes` 由装配层放进 InjectOptions（会话绑定项目 ×1.2），打分口径见 recall。
		const recalled = this.recall(query, options.boostScopes, { touch: !touchInjectedOnly });
		// 召回后去重（2026-11-15 上下文预算批）：同一件事的多种说法只留分数最高的那条，
		// 别让复读占掉名额。默认关（库层旧行为），server 装配处按开关传 true。
		const dedupedHits = options.dedupe ? dedupeRecallHits(recalled) : recalled;
		// 契约级记忆（2026-12-20 3.1）：每轮只取 active、scope 命中当前会话的 contract，
		// 全文置顶注入（不吃 prefMax 压缩、不进普通 kinds 分组）。开关关时跳过；
		// 无契约时下面的渲染顺序 / 文本与改动前逐字节一致。
		const contracts =
			options.promotionEnabled === false
				? []
				: this.store.search({
						...(query.scopes.length ? { scopes: query.scopes } : {}),
						kinds: ["contract"],
						limit: 500,
					});
		// 契约只走置顶分组，不再按普通条目出现在「其它」里（避免同一轮出现两次）。
		const hits = dedupedHits.filter((hit) => hit.record.kind !== "contract");
		// 稳定类常驻（2026-12-24 修订）：召回层**不再**放行 preference / contract——
		// 无关问题在召回那一层就已经是空的，"常驻"只剩这一处实现：
		// 召回没带回来的偏好按 importance 从库里补足到 stableLimit，不吃普通 limit 的竞争。
		// 契约本来就按 scope 直接取、全文置顶，天然必进，不走这一路。
		// 开关：env `MEMORY_STABLE_ALWAYS_INJECT`（装配层读；false = 传 `stableLimit: 0`
		// 或引擎 `stableAlwaysInject: false`），回到 12-20 口径——无关问题注入为空。
		const stableLimit = Math.floor(
			options.stableLimit ?? (this.stableAlwaysInject ? (query.limit ?? 8) : 0),
		);
		let preferences = hits.filter((hit) => hit.record.kind === "preference");
		if (stableLimit > 0 && preferences.length < stableLimit) {
			const have = new Set(preferences.map((hit) => hit.record.id));
			const extra = this.store
				.search({
					...(query.scopes.length ? { scopes: query.scopes } : {}),
					kinds: ["preference"],
					limit: stableLimit * 4,
				})
				.filter((record) => !have.has(record.id))
				.sort((a, b) =>
					a.importance !== b.importance
						? b.importance - a.importance
						: a.createdAt < b.createdAt
							? 1
							: -1,
				)
				.slice(0, stableLimit - preferences.length);
			preferences = [
				...preferences,
				// 补进来的没有召回分数：按 importance 当分数（只影响排序与留痕展示）。
				...extra.map((record) => ({ record, score: record.importance })),
			];
		}
		if (hits.length === 0 && contracts.length === 0 && preferences.length === 0) {
			return { text: "", records: [] };
		}
		// 未过期的 intention 紧随偏好单独成组（2026-11-09 T4 §3）：
		// 过期的那批已在 recall() 里降级为 fact，到不了这里。
		const intentions = hits.filter((hit) => hit.record.kind === "intention");
		let others = hits.filter(
			(hit) => hit.record.kind !== "preference" && hit.record.kind !== "intention",
		);

		// 「也许值得提起」（2026-11-10 批 17 §二）：命中但当前话题用不上的旧记忆。
		// 判据全部确定性：importance ≥ 0.7、距 lastRecalledAt ?? createdAt 超过 7 天、
		// 与当前话题没有任何关键词交集；最多 2 条、每条 ≤80 字。
		// 被挑中的从「其它」移走，避免同一条出现两次。
		const proactive = options.proactive
			? others
					.filter((hit) => {
						const record = hit.record;
						if (record.importance < PROACTIVE_MIN_IMPORTANCE) return false;
						const anchor = Date.parse(record.lastRecalledAt ?? record.createdAt);
						if (Number.isNaN(anchor)) return false;
						if ((at.getTime() - anchor) / DAY_MS <= PROACTIVE_STALE_DAYS) return false;
						return !directlyRelevant(record.content, query.text);
					})
					.slice(0, PROACTIVE_LIMIT)
			: [];
		if (proactive.length > 0) {
			const picked = new Set(proactive.map((hit) => hit.record.id));
			others = others.filter((hit) => !picked.has(hit.record.id));
		}

		const lines: string[] = [];
		const records: InjectedMemoryRecord[] = [];
		/** 真正整条注入的记录（写回强化用；半截的不算）。 */
		const injected: MemoryRecord[] = [];
		/** 留痕条目（2026-12-24 L1）：整条与半截都记，半截标 clipped。 */
		const traceEntries: MemoryInjectTraceEntry[] = [];
		let used = 0;
		/** 单条正文至少留这么多字才值得注入（低于它就停，别注入半截噪声）。 */
		const MIN_ENTRY_CHARS = 40;
		// 还没渲染的条目数（跨分组），决定截断一条时要不要给后面预留最小可读额度。
		let entriesLeft =
			contracts.length + preferences.length + intentions.length + others.length + proactive.length;
		const pushLine = (line: string): boolean => {
			if (used + line.length > maxChars) return false;
			lines.push(line);
			used += line.length;
			return true;
		};
		const traceRecord = (record: MemoryRecord): InjectedMemoryRecord => ({
			id: record.id,
			kind: record.kind,
			source: record.source,
			createdAt: record.createdAt,
			scope: record.scope,
			content: record.content,
		});
		/**
		 * 正文一条（2026-12-05 修复：一条超长不再 break 掉整组）。
		 *
		 * - 放得下：整条放；
		 * - 放不下：按剩余预算截断这一条（保留前缀 + `…`），而不是直接丢弃后续；
		 * - 后面还有条目时，截断预留 `MIN_ENTRY_CHARS`，保证超长那条不会把后面全挤没；
		 * - 剩余预算已不足最小可读长度：停止（返回 false，调用方 break）。
		 *
		 * 只有「整条放得下」才记入 records 与 injected（真正注入 → 写回强化）；
		 * 按预算截断的半截条目只进留痕（clipped=true），不算真正注入。
		 */
		const pushEntry = (line: string, record: MemoryRecord, score = 0): boolean => {
			const remaining = maxChars - used;
			entriesLeft -= 1;
			// 剩余预算已不足一个最小可读长度：到此为止（不再注入半截条目）。
			if (remaining < MIN_ENTRY_CHARS) return false;
			if (line.length <= remaining) {
				lines.push(line);
				used += line.length;
				records.push(traceRecord(record));
				injected.push(record);
				traceEntries.push({
					id: record.id,
					kind: record.kind,
					scope: record.scope,
					score,
					chars: line.length,
					clipped: false,
				});
				return true;
			}
			const reserve = entriesLeft > 0 ? MIN_ENTRY_CHARS : 0;
			const allowance = Math.max(MIN_ENTRY_CHARS, remaining - reserve);
			const clipped = `${line.slice(0, allowance - 1)}…`;
			lines.push(clipped);
			used += clipped.length;
			traceEntries.push({
				id: record.id,
				kind: record.kind,
				scope: record.scope,
				score,
				chars: clipped.length,
				clipped: true,
			});
			return true;
		};
		// 偏好里可能带 Why/How 两行：注入时压成一行（预算按整条算，别让换行白占额度）
		const flat = (text: string): string => text.replace(/\s*\n\s*/g, " ").trim();
		/** 主动提起组的一条：超 80 字截断（预算口径），并保留省略号。 */
		const clipped = (text: string): string => {
			const one = flat(text);
			return one.length <= PROACTIVE_MAX_CHARS
				? one
				: `${one.slice(0, PROACTIVE_MAX_CHARS - 1)}…`;
		};
		// 项目归属标注（2026-11-15 项目记忆多挂载）：project 来源的行带项目名，
		// 跨项目候选同池时模型才知道这条口径说的是哪个项目。不传 resolver /
		// 非 project scope 时用旧格式（逐字节兼容）。
		const labeled = (record: MemoryRecord, body: string): string | null => {
			const label =
				options.scopeLabel && record.scope.startsWith("project:")
					? options.scopeLabel(record.scope)
					: null;
			return label ? `- [${label} · ${record.kind}] ${body}` : null;
		};

		if (contracts.length > 0) {
			pushLine("【定下的规矩】");
			for (const record of contracts) {
				const body = flat(record.content);
				if (!pushEntry(labeled(record, body) ?? `- ${body}`, record)) break;
			}
		}
		if (preferences.length > 0) {
			pushLine("【用户偏好】");
			// 偏好单列上限（2026-12-06）：前 N 条全文，其余只留标题行。0 / 负数 =
			// 不限，回到旧行为（全部全文）。预算仍由 maxChars 统一约束。
			const prefMax = options.prefMax ?? DEFAULT_INJECT_PREF_MAX;
			const fullPrefCount = prefMax > 0 ? Math.floor(prefMax) : preferences.length;
			for (let index = 0; index < preferences.length; index += 1) {
				const hit = preferences[index]!;
				const body =
					index < fullPrefCount
						? flat(hit.record.content)
						: preferenceTitle(hit.record.content);
				if (!pushEntry(labeled(hit.record, body) ?? `- ${body}`, hit.record, hit.score)) break;
			}
		}
		if (intentions.length > 0) {
			pushLine("【打算】");
			for (const hit of intentions) {
				const body = flat(hit.record.content);
				if (!pushEntry(labeled(hit.record, body) ?? `- ${body}`, hit.record, hit.score)) break;
			}
		}
		if (others.length > 0) {
			// 只有偏好时不要空标题；只有其它时保持 2026-11-06 之前的形状（逐字节兼容）
			if (preferences.length > 0 || intentions.length > 0) pushLine("【其它】");
			for (const hit of others) {
				const body = flat(hit.record.content);
				if (
					!pushEntry(
						labeled(hit.record, body) ?? `- [${hit.record.kind}] ${body}`,
						hit.record,
						hit.score,
					)
				)
					break;
			}
		}
		// 固定放最后：主动提起是"顺带一句"，不该挤掉当轮真正相关的记忆。
		if (proactive.length > 0) {
			pushLine("【也许值得提起】");
			for (const hit of proactive) {
				const body = clipped(hit.record.content);
				if (
					!pushEntry(
						labeled(hit.record, body) ?? `- [${hit.record.kind}] ${body}`,
						hit.record,
						hit.score,
					)
				)
					break;
			}
		}
		if (lines.length === 0) return { text: "", records: [] };

		// 强化（2026-12-24）：只对**真正整条注入**的条目写回。被去重掉的、被预算截成半截的、
		// 被闸门挡下的，一律不强化——旧口径下它们也各 +1 次召回 +0.05 重要性，噪声越查越重。
		if (touchInjectedOnly) {
			for (const record of injected) this.touchRecord(record, at);
		}

		const text = [
			"以下是你记得的关于这个人的信息（按相关度排序）。自然使用，不要逐条复述，也不要提及「记忆」这个词。这一段是本轮已经自动想起来的，里面的条目不必再检索一遍：",
			...lines,
		].join("\n");
		const trace =
			options.trace === false
				? undefined
				: this.recordInjectTrace(query, recalled, {
						maxChars,
						usedChars: used,
						entries: traceEntries,
					});
		return trace ? { text, records, trace } : { text, records };
	}

	/** 召回命中后写回（衰减到此刻再强化）；recall 工具路径与注入路径共用。 */
	private touchRecord(record: MemoryRecord, at: Date): void {
		touchRecall(this.store, record, at, {
			...(this.decayDaily > 0 &&
			record.kind !== "intention" &&
			record.kind !== "experience" &&
			record.kind !== "contract"
				? { decayDaily: this.decayDaily }
				: {}),
			reinforce: RECALL_BOOST,
		});
	}

	/**
	 * L1 注入留痕（2026-12-24）：把这一轮**实际注入**的条目与预算落一行。
	 *
	 * 不存用户原话（AGENTS.md「日志不含对话内容」），只存 query 的 sha256 与字数；
	 * 留痕写不进去也不影响对话（只提示一次）。
	 */
	private recordInjectTrace(
		query: RecallQuery,
		recalled: RecallHit[],
		budget: { maxChars: number; usedChars: number; entries: MemoryInjectTraceEntry[] },
	): MemoryInjectTrace {
		const vectorUsed = recalled.some((hit) => (hit.semantic ?? 0) > 0);
		const trace: MemoryInjectTrace = {
			id: randomUUID(),
			at: this.now().toISOString(),
			scopes: [...query.scopes],
			queryHash: createHash("sha256")
				.update(query.text ?? "")
				.digest("hex"),
			queryChars: (query.text ?? "").length,
			limit: query.limit ?? 8,
			maxChars: budget.maxChars,
			usedChars: budget.usedChars,
			gate: query.requireKeyword === true ? (vectorUsed ? "semantic" : "keyword") : "none",
			vectorUsed,
			entries: budget.entries,
		};
		try {
			this.store.appendInjectTrace(trace);
			if (this.traceKeep > 0) this.store.pruneInjectTraces(this.traceKeep);
		} catch (error) {
			if (!this.traceWarned) {
				this.traceWarned = true;
				const reason = error instanceof Error ? error.message : String(error);
				console.warn(`[memory] 注入留痕写入失败（只提示一次）：${reason}`);
			}
		}
		return trace;
	}

	/** 最近的注入留痕（新→旧）。 */
	listInjectTraces(options: { scopes?: string[]; limit?: number } = {}): MemoryInjectTrace[] {
		return this.store.listInjectTraces(options);
	}

	/**
	 * 回放一条留痕：按 id 回读条目**当前**状态并重渲染。
	 *
	 * 留痕不含用户原话（隐私），所以**不能重跑召回**——回放口径是"当时注入了哪些 id、
	 * 它们现在还在不在、正文变没变"。记录已被取代 / 归档 / 删除的进 `missing`。
	 */
	replayInjectTrace(id: string): {
		trace: MemoryInjectTrace;
		text: string;
		records: InjectedMemoryRecord[];
		missing: string[];
	} | undefined {
		const trace = this.store.getInjectTrace(id);
		if (!trace) return undefined;
		const records: InjectedMemoryRecord[] = [];
		const missing: string[] = [];
		const lines: string[] = [];
		for (const entry of trace.entries) {
			const record = this.store.get(entry.id);
			if (!record || record.supersededBy || record.archivedAt) {
				missing.push(entry.id);
				continue;
			}
			records.push({
				id: record.id,
				kind: record.kind,
				source: record.source,
				createdAt: record.createdAt,
				scope: record.scope,
				content: record.content,
			});
			const body = record.content.replace(/\s*\n\s*/g, " ").trim();
			lines.push(`- [${record.kind}] ${body}`);
		}
		return { trace, text: lines.join("\n"), records, missing };
	}

	/**
	 * 巩固审计（2026-11-10 批 17 §三）：只读——算一份差异摘要，不改库、不删任何一条。
	 *
	 * `usageRanking=false`（`MEMORY_USAGE_RANKING` 回滚）= 按创建时间新旧决定保留优先级、
	 * 不给未用淘汰建议；diff 形状不变，`retired` 为空。
	 */
	auditConsolidation(scope: string, options: { usageRanking?: boolean } = {}): ConsolidateDiff {
		return consolidateScope(this.store, scope, {
			now: this.now(),
			usageRanking: options.usageRanking ?? true,
		});
	}

	stats(): { total: number; byScope: Record<string, number> } {
		const all = this.store.search({ includeSuperseded: true, limit: 100_000 });
		const byScope: Record<string, number> = {};
		for (const record of all) {
			byScope[record.scope] = (byScope[record.scope] ?? 0) + 1;
		}
		return { total: all.length, byScope };
	}

	/**
	 * 会话/伙伴作用域封顶修剪（2026-11-07）。
	 *
	 * 只认 `session:` / `partner:` 前缀的 scope：`global` 永不自动删（store 层也会拒），
	 * 事实/经历按最旧优先淘汰，偏好与被 `supersededBy` 引用的行一律保留。
	 * `cap <= 0`（含 `MEMORY_SESSION_CAP=0`）直接不动——一行回滚。
	 * 返回删除总条数，供调用方只记条数、不记正文（D8）。
	 */
	pruneSessionScopes(cap: number): number {
		if (!Number.isFinite(cap) || cap <= 0) return 0;
		let pruned = 0;
		for (const scope of this.store.listScopes()) {
			if (!scope.startsWith("session:") && !scope.startsWith("partner:")) continue;
			pruned += this.store.pruneOldest(scope, cap, {
				// intention 与 preference 同档保护（2026-11-09 T4 §3）：没兑现的打算
				// 不该因为会话记忆封顶被悄悄删掉；过期后它会自己降级为 fact，届时按普通规则走。
				// experience / work 同样保护（2026-11-10 批 17 §一.3）：经验不衰减；work 是
				// append-only 台账、有自己的 200 条封顶——都不该被这条通用修剪静默删掉。
				// impression（2026-11-15 批2）同待遇：它有自己的"单对象 20 条"封顶，
				// 通用修剪若插手会破坏"跨档要有事件记录"的可追溯性。
				protectKinds: ["contract", "preference", "intention", "experience", "work", "impression"],
				protectReferenced: true,
			});
		}
		return pruned;
	}

	/** 删一条（2026-11-06，设置页）。返回是否真的删掉了。 */
	forget(id: string): boolean {
		const record = this.store.get(id);
		if (!record) return false;
		const removed = this.store.remove(id);
		if (removed) this.store.markProfilesStaleByClaims(record.scope, [id]);
		return removed;
	}

	/**
	 * 整体改挂 scope（2026-11-17 项目合并/记忆迁移）。
	 *
	 * 这一层只拒绝"空 / 自己搬自己"，**不认 scope 白名单**：
	 * 哪些 scope 合法（项目必须已登记之类）只有服务端知道，判定留在 API 层。
	 */
	moveScope(from: string, to: string): { records: number; documents: number } {
		const source = from.trim();
		const target = to.trim();
		if (!source || !target || source === target) return { records: 0, documents: 0 };
		return this.store.moveScope(source, target);
	}

	/** 把一个 scope 全部软封存（写 archived_at）；返回封存条数。 */
	archiveScope(scope: string): number {
		return this.store.archiveScope(scope.trim());
	}

	/** 库里出现过的所有 scope（2026-11-17 孤儿识别：与登记项目求差集）。 */
	listScopes(): string[] {
		return this.store.listScopes();
	}

	/**
	 * 按 id 取一条（2026-11-08 扫尾批 6 整理建议的"应用"用）。
	 *
	 * 与 `list()` 的区别：不受列表窗口 / 条数上限影响，也**包含已被取代的**——
	 * 应用建议时要能回答"这条是不是已经被别的记录取代了"。
	 */
	getRecord(id: string): MemoryRecord | undefined {
		return this.store.get(id);
	}

	// ── 原文档案（2026-11-16 记忆原子化）──────────────────────

	/** 写入 / 更新一份原文档案。调用方负责先把 content 定好。 */
	putDocument(document: MemoryDocument): void {
		this.store.putDocument(document);
	}

	/** 按 id 取原文档案（含正文）。 */
	getDocument(id: string): MemoryDocument | undefined {
		return this.store.getDocument(id);
	}

	/** 原文档案列表；默认不带正文（列表页只需要 title / chars / 来源）。 */
	listDocuments(options: { scopes?: string[]; limit?: number; offset?: number; includeContent?: boolean } = {}): MemoryDocument[] {
		return this.store.searchDocuments({
			...(options.scopes?.length ? { scopes: options.scopes } : {}),
			limit: options.limit ?? 100,
			offset: options.offset ?? 0,
			...(options.includeContent === undefined ? {} : { includeContent: options.includeContent }),
		});
	}

	/** 某个 scope 的原文档案份数。 */
	countDocuments(scope: string): number {
		return this.store.countDocuments(scope);
	}

	/**
	 * 设置页的分页浏览（2026-11-13 记忆页 A 版）。
	 *
	 * 与 `list()` 的分工：`list` 是"取一窗给旧界面"；这里同时回**真实总数**，
	 * 支持正文精确子串（`q`）、kind 白/黑名单与 offset，列表页才能做分类计数、
	 * 搜索与"加载更多"，且不把 limit 之外的数据谎报成总数。
	 */
	browse(
		options: {
			scopes?: string[];
			kinds?: MemoryKind[];
			excludeKinds?: MemoryKind[];
			q?: string;
			offset?: number;
			limit?: number;
			includeSuperseded?: boolean;
			supersededOnly?: boolean;
		} = {},
	): { items: MemoryRecord[]; total: number } {
		this.demoteExpiredIntentions(options.scopes ?? [], this.now());
		const q = options.q?.trim();
		const filter = {
			...(options.scopes?.length ? { scopes: options.scopes } : {}),
			...(options.kinds?.length ? { kinds: options.kinds } : {}),
			...(options.excludeKinds?.length ? { excludeKinds: options.excludeKinds } : {}),
			...(q ? { contains: q } : {}),
			...(options.supersededOnly ? { supersededOnly: true } : {}),
			includeSuperseded: options.includeSuperseded ?? false,
		};
		const total = this.store.countMatching(filter);
		const limit =
			options.limit === undefined
				? 500
				: Math.max(0, Math.min(2000, Math.floor(options.limit)));
		const offset = Math.max(0, Math.floor(options.offset ?? 0));
		const items =
			limit <= 0 || total === 0
				? []
				: this.store.search({ ...filter, limit, offset });
		return { items: sortByKind(items), total };
	}

	/**
	 * 设置页的真实计数（2026-11-13）：`all` / 分 kind / 已被取代的条数。
	 *
	 * `byKind` 忽略调用方的 kind 过滤（分类片要显示每类有多少），但尊重 `q` 与
	 * `excludeKinds`——搜索时计数跟着搜索走，设置页不把 work 履历算进来。
	 */
	counts(
		options: { scopes?: string[]; q?: string; excludeKinds?: MemoryKind[] } = {},
	): { all: number; byKind: Record<string, number>; superseded: number } {
		this.demoteExpiredIntentions(options.scopes ?? [], this.now());
		const q = options.q?.trim();
		const base = {
			...(options.scopes?.length ? { scopes: options.scopes } : {}),
			...(options.excludeKinds?.length ? { excludeKinds: options.excludeKinds } : {}),
			...(q ? { contains: q } : {}),
			includeSuperseded: false,
		};
		const all = this.store.countMatching(base);
		const withSuperseded = this.store.countMatching({ ...base, includeSuperseded: true });
		const byKind = this.store.countByKind(base);
		return { all, byKind, superseded: Math.max(0, withSuperseded - all) };
	}

	/**
	 * 按 scope 列记忆（设置页列表 / 排查用）。
	 *
	 * 默认**不返回已被取代的记录**：页面上列出来的是"现在还算数的记忆"。
	 * 排序按 kind 分组、组内按时间倒序——偏好排最前，和注入的优先级一致。
	 * 不在这里做关键词搜索：千级规模先给滚动，真需要再加（同设置页不做全局搜索的口径）。
	 */
	list(options: { scopes?: string[]; limit?: number; includeSuperseded?: boolean } = {}): MemoryRecord[] {
		// 列表同样做惰性降级（2026-11-09 T4 §3）：设置页不该把过期的"打算"还挂在意图组里。
		this.demoteExpiredIntentions(options.scopes ?? [], this.now());
		const rows = this.store.search({
			...(options.scopes?.length ? { scopes: options.scopes } : {}),
			includeSuperseded: options.includeSuperseded ?? false,
			limit: Math.max(1, Math.min(2000, options.limit ?? 500)),
		});
		return sortByKind(rows);
	}

	close(): void {
		this.store.close();
	}

	// ── 四层派生（2026-12-23 记忆四层与归属）──────────────────

	/** 取某 scope 的全量记录（含已作废 / 已归档，供每日层与派生计算）。 */
	listAllRecords(scope: string): MemoryRecord[] {
		return this.store.search({
			scopes: [scope],
			includeSuperseded: true,
			includeArchived: true,
			limit: 0,
		});
	}

	/**
	 * 重算某 scope 的注入快照与主题画像（零模型、幂等）。
	 * 只从 active claim 派生；不写回 memories，不动 supersede 链。
	 */
	rebuildLayers(scope: string, options: { userProfile?: string; now?: Date } = {}): DerivedLayers {
		const records = this.listAllRecords(scope);
		const derived = deriveLayers(scope, records, options);
		this.store.replaceInjectSnapshots(scope, derived.snapshots);
		this.store.replaceProfiles(scope, derived.profiles);
		return derived;
	}

	listInjectSnapshots(scope: string, section?: InjectSection): MemoryInjectSnapshot[] {
		return this.store.listInjectSnapshots(scope, section);
	}

	listProfiles(scope: string, category?: ProfileCategory): MemoryProfile[] {
		return this.store.listProfiles(scope, category);
	}

	dailyBuckets(scope: string): MemoryDailyBucket[] {
		return dailyBuckets(this.listAllRecords(scope));
	}

	listDailyClaims(scope: string, date: string): MemoryRecord[] {
		const buckets = groupByLocalDay(this.listAllRecords(scope));
		return buckets.get(date) ?? [];
	}

	renderDaily(scope: string, date: string, generatedAt: Date = this.now()): string {
		return renderDailyMarkdown(scope, date, this.listDailyClaims(scope, date), generatedAt);
	}

	/** 检索统计（只读）：claim 数 / 活跃·作废·归档 / 派生层最近生成时间。 */
	ftsAvailable(): boolean {
		return this.store.ftsAvailable();
	}

	layerStats(scope: string): {
		claims: { total: number; active: number; superseded: number; archived: number; byKind: Record<string, number> };
		lastSnapshotAt: string | null;
		lastProfileAt: string | null;
		profiles: { active: number; stale: number };
	} {
		const records = this.listAllRecords(scope);
		const byKind: Record<string, number> = {};
		let active = 0;
		let superseded = 0;
		let archived = 0;
		for (const record of records) {
			byKind[record.kind] = (byKind[record.kind] ?? 0) + 1;
			if (record.supersededBy) superseded += 1;
			if (record.archivedAt) archived += 1;
			if (!record.supersededBy && !record.archivedAt) active += 1;
		}
		const snapshots = this.store.listInjectSnapshots(scope);
		const profiles = this.store.listProfiles(scope);
		return {
			claims: { total: records.length, active, superseded, archived, byKind },
			lastSnapshotAt: snapshots.map((item) => item.generatedAt).sort().at(-1) ?? null,
			lastProfileAt: profiles.map((item) => item.generatedAt).sort().at(-1) ?? null,
			profiles: {
				active: profiles.filter((item) => item.status === "active").length,
				stale: profiles.filter((item) => item.status === "stale").length,
			},
		};
	}

	/**
	 * 执事私有记忆手动提升为共享（2026-12-23 已拍板）。
	 *
	 * 按新 claim 落 `global`（`source="shared-promoted"`、`veracity="stated"`，沿用原
	 * quote / sourceRef / promotedFrom），**保留**原执事私有记录不删不 supersede；
	 * global 已有等价 active claim 时幂等返回已有那条。
	 */
	shareFromPrivate(
		recordId: string,
		options: { confirmedAt?: Date } = {},
	):
		| { ok: true; record: MemoryRecord; existing: boolean }
		| { ok: false; error: "not_found" | "not_private" | "not_active" | "write_failed" } {
		const source = this.store.get(recordId);
		if (!source) return { ok: false, error: "not_found" };
		if (!source.scope.startsWith("partner:")) return { ok: false, error: "not_private" };
		if (source.supersededBy || source.archivedAt) return { ok: false, error: "not_active" };
		const normalize = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();
		const existing = this.store
			.search({ scopes: ["global"], includeSuperseded: false, limit: 0 })
			.find((row) => row.kind === source.kind && normalize(row.content) === normalize(source.content));
		if (existing) return { ok: true, record: existing, existing: true };
		const confirmedAt = (options.confirmedAt ?? this.now()).toISOString();
		const record: MemoryRecord = {
			id: crypto.randomUUID(),
			kind: source.kind,
			scope: "global",
			content: source.content,
			importance: source.importance,
			veracity: "stated",
			source: "shared-promoted",
			createdAt: confirmedAt,
			validUntil: null,
			supersededBy: null,
			recallCount: 0,
			lastRecalledAt: null,
			usageCount: 0,
			lastUsedAt: null,
			expiresAt: null,
			archivedAt: null,
			mentionCount: 0,
			promotedFrom: source.id,
			promotionEvidence: JSON.stringify({
				from: "partner_private",
				fromScope: source.scope,
				sourceId: source.id,
				confirmedAt,
				confirmedBy: "user",
			}),
			...(source.quote ? { quote: source.quote } : {}),
			...(source.sourceRef ? { sourceRef: source.sourceRef } : {}),
		};
		try {
			this.store.put(record);
		} catch {
			return { ok: false, error: "write_failed" };
		}
		return { ok: true, record: this.store.get(record.id) ?? record, existing: false };
	}
}
