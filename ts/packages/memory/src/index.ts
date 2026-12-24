export * from "./types.ts";
export * from "./store.ts";
export * from "./redact.ts";
export * from "./extract.ts";
export * from "./consolidate.ts";
export * from "./decay.ts";
export * from "./recall.ts";
export * from "./embedding.ts";
export * from "./embedding-openai.ts";
export * from "./engine.ts";
export * from "./promotion.ts";
export * from "./layers.ts";

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { EmbeddingProvider } from "./embedding.ts";
import { MemoryEngine } from "./engine.ts";
import type { Extractor } from "./extract.ts";
import type { ScoreProfile } from "./recall.ts";
import { SqliteMemoryStore } from "./store.ts";

/**
 * 按环境变量装配一个默认引擎。KEY 之外的东西都给默认值，
 * 目标是"不配置也能跑，配置了才花心思"。
 */
export function createMemoryEngine(options: {
	dbPath?: string;
	enabled?: boolean;
	/** 召回候选窗口下限（2026-11-04 批次一 A2-S）；env 由调用方读取，这一层不碰。 */
	candidateFloor?: number;
	/** FTS5 trigram 候选集开关（2026-11-04 批次三）；默认 true，false = 回到批次一行为。 */
	fts?: boolean;
	/**
	 * 抽取器（2026-11-06）。不传 = `HeuristicExtractor`（原行为）；
	 * 装配策略（用哪个模型、回滚开关）在 server 的 `memory-extract.ts`，这一层只收实现。
	 */
	extractor?: Extractor;
	/** 日衰减系数（2026-11-08 扫尾批 6）；不传 = 不衰减（旧行为）。 */
	decayDaily?: number;
	/** 召回打分档（2026-12-05 W4）；不传 = `v2`；env 由调用方读取，这一层不碰。 */
	scoreProfile?: ScoreProfile;
	/** 向量候选 TopN（2026-12-24）。 */
	vectorTopN?: number;
	/** 语义相关阈值 cos（2026-12-24）。 */
	semanticThreshold?: number;
	/**
	 * 语义召回总开关（2026-12-24，env `MEMORY_VECTOR_ENABLED`）；false = 纯字面。
	 * 真正的 provider 由装配层用 `createOpenAiEmbeddingProvider` 建好传进来
	 * （memory 包不读环境变量、不碰密钥）。
	 */
	vectorEnabled?: boolean;
	/** 向量提供者（2026-12-24）；不传 = 没有语义路。 */
	embeddingProvider?: EmbeddingProvider;
	/** 注入留痕保留条数（2026-12-24 L1）；不传 = 500。 */
	traceKeep?: number;
	/**
	 * 稳定类常驻（2026-12-24 修订）：只管**注入层** top-up——contract / preference 不再在召回层跳过闸门与语义阈值（那一版实测把无关问题各塞回 9 条偏好，已撤）。
	 * 缺省 true；false = 不做注入层补足（env `MEMORY_STABLE_ALWAYS_INJECT=false`，装配层传 `stableLimit: 0`）。旧名已 @deprecated，正式名是 `stableAlwaysInject`。
	 */
	stableKindsBypass?: boolean;
	/** 稳定类常驻（注入层 top-up）的正式名；不传 = 缺省开。 */
	stableAlwaysInject?: boolean;
}): MemoryEngine | null {
	if (options.enabled === false) return null;

	const dbPath = options.dbPath ?? process.env.MEMORY_DB_PATH ?? ".data/memory.db";
	// SQLite 不会自己建目录，先兜住
	mkdirSync(dirname(dbPath), { recursive: true });
	return new MemoryEngine({
		store: new SqliteMemoryStore(dbPath, { fts: options.fts }),
		...(options.candidateFloor === undefined ? {} : { candidateFloor: options.candidateFloor }),
		...(options.extractor === undefined ? {} : { extractor: options.extractor }),
		...(options.decayDaily === undefined ? {} : { decayDaily: options.decayDaily }),
		...(options.scoreProfile === undefined ? {} : { scoreProfile: options.scoreProfile }),
		...(options.vectorTopN === undefined ? {} : { vectorTopN: options.vectorTopN }),
		...(options.semanticThreshold === undefined
			? {}
			: { semanticThreshold: options.semanticThreshold }),
		...(options.traceKeep === undefined ? {} : { traceKeep: options.traceKeep }),
		...(options.stableKindsBypass === undefined
			? {}
			: { stableKindsBypass: options.stableKindsBypass }),
		...(options.stableAlwaysInject === undefined
			? {}
			: { stableAlwaysInject: options.stableAlwaysInject }),
		...(options.embeddingProvider === undefined && options.vectorEnabled === undefined
			? {}
			: {
					embedding: {
						...(options.vectorEnabled === undefined
							? {}
							: { enabled: options.vectorEnabled }),
						...(options.embeddingProvider === undefined
							? {}
							: { provider: options.embeddingProvider }),
					},
				}),
	});
}
