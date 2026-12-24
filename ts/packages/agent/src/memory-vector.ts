/**
 * 语义召回的装配开关（2026-12-24 接线）。
 *
 * memory 包早就把向量这一路写完了（provider / 回填 / 语义闸门 / 留痕），但装配层一直没接：
 * 引擎建出来不带 embedding provider，每轮注入也不算 query 向量，所以线上一直是纯字面。
 * 这个模块只做一件事——**读 env、建 provider、给出引擎选项**，把那条路真正接上。
 *
 * 口径：
 *   - 默认**开**（`MEMORY_VECTOR_ENABLED`）；缺 key 自动降级成纯字面，只 warn 一次，
 *     绝不因为没配密钥把记忆整体搞哑；
 *   - 密钥只从 env 读（`DASHSCOPE_API_KEY`，兼容 `MEMORY_EMBEDDING_API_KEY`），
 *     **不进日志、不进异常消息、不进文档**；
 *   - 阈值 / TopN / 维度 / 超时都能用 env 调，非法值回落默认，不因坏 env 卡死；
 *   - 纯函数收 env（单测直接喂对象），与 `memory-inject.ts` 同款。
 */

import { createOpenAiEmbeddingProvider, type EmbeddingProvider, type MemoryEngine } from "@lifediary/memory";

/** 只作默认值与边界，改这里 = 改行为，必须进变更记录。 */
export const MEMORY_VECTOR_DEFAULTS = {
	/** 阿里云百炼（dashscope）OpenAI 兼容端点。 */
	baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
	model: "text-embedding-v4",
	dimensions: 1024,
	/** 语义相关阈值 cos；memory 包实测同义改写 0.77–0.87、无关句 0.40–0.47。 */
	threshold: 0.5,
	/** 向量候选 TopN；与字面那一路同一个窗口量级（memory 包默认 40）。 */
	topN: 40,
	/** 单次 embeddings HTTP 超时。 */
	timeoutMs: 8000,
	/** 每轮注入前预热 query 向量的硬上限：超了就当没有向量（failopen），不让一轮对话等上游。 */
	warmTimeoutMs: 3000,
} as const;

const THRESHOLD_BOUNDS = { min: 0, max: 1 } as const;
const TOP_N_BOUNDS = { min: 1, max: 200 } as const;
const DIMENSIONS_BOUNDS = { min: 64, max: 4096 } as const;
const TIMEOUT_BOUNDS = { min: 500, max: 60000 } as const;

function envFlagOn(raw: string | undefined): boolean {
	const value = (raw ?? "").trim().toLowerCase();
	return value !== "false" && value !== "0" && value !== "off";
}

function readInt(
	raw: string | undefined,
	fallback: number,
	bounds: { min: number; max: number },
): number {
	const text = (raw ?? "").trim();
	if (!text) return fallback;
	const value = Number(text);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(bounds.max, Math.max(bounds.min, Math.round(value)));
}

function readFloat(
	raw: string | undefined,
	fallback: number,
	bounds: { min: number; max: number },
): number {
	const text = (raw ?? "").trim();
	if (!text) return fallback;
	const value = Number(text);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(bounds.max, Math.max(bounds.min, value));
}

/** 语义召回总开关。`MEMORY_VECTOR_ENABLED=false` = 纯字面（一行回滚）。 */
export function memoryVectorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return envFlagOn(env.MEMORY_VECTOR_ENABLED);
}

/** 向量服务密钥；只读不外泄（调用方禁止把它写进日志 / 文档 / 异常）。 */
export function memoryVectorApiKey(env: NodeJS.ProcessEnv = process.env): string {
	return (env.MEMORY_EMBEDDING_API_KEY ?? env.DASHSCOPE_API_KEY ?? "").trim();
}

export function memoryVectorBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
	const raw = (env.MEMORY_EMBEDDING_BASE_URL ?? "").trim();
	return raw || MEMORY_VECTOR_DEFAULTS.baseUrl;
}

export function memoryVectorModel(env: NodeJS.ProcessEnv = process.env): string {
	const raw = (env.MEMORY_EMBEDDING_MODEL ?? "").trim();
	return raw || MEMORY_VECTOR_DEFAULTS.model;
}

export function memoryVectorDimensions(env: NodeJS.ProcessEnv = process.env): number {
	return readInt(env.MEMORY_EMBEDDING_DIMENSIONS, MEMORY_VECTOR_DEFAULTS.dimensions, DIMENSIONS_BOUNDS);
}

/** 语义相关阈值 cos。`MEMORY_SEMANTIC_THRESHOLD`，默认 0.5。 */
export function memorySemanticThreshold(env: NodeJS.ProcessEnv = process.env): number {
	return readFloat(env.MEMORY_SEMANTIC_THRESHOLD, MEMORY_VECTOR_DEFAULTS.threshold, THRESHOLD_BOUNDS);
}

/** 向量候选 TopN。`MEMORY_VECTOR_TOPN`，默认 40。 */
export function memoryVectorTopN(env: NodeJS.ProcessEnv = process.env): number {
	return readInt(env.MEMORY_VECTOR_TOPN, MEMORY_VECTOR_DEFAULTS.topN, TOP_N_BOUNDS);
}

export function memoryVectorTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	return readInt(env.MEMORY_EMBEDDING_TIMEOUT_MS, MEMORY_VECTOR_DEFAULTS.timeoutMs, TIMEOUT_BOUNDS);
}

/** 每轮预热 query 向量的硬上限。`MEMORY_VECTOR_WARM_TIMEOUT_MS`，默认 3000。 */
export function memoryVectorWarmTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	return readInt(env.MEMORY_VECTOR_WARM_TIMEOUT_MS, MEMORY_VECTOR_DEFAULTS.warmTimeoutMs, TIMEOUT_BOUNDS);
}

let warnedMissingKey = false;

/**
 * 建向量 provider；不该开 / 没密钥时回 null（调用方按"没有语义路"处理）。
 *
 * 缺 key 只 warn 一次：语义路是增强项，不该每轮刷屏。
 */
export function memoryVectorProvider(env: NodeJS.ProcessEnv = process.env): EmbeddingProvider | null {
	if (!memoryVectorEnabled(env)) return null;
	const apiKey = memoryVectorApiKey(env);
	if (!apiKey) {
		if (!warnedMissingKey) {
			warnedMissingKey = true;
			console.warn(
				"[memory] 未配置向量密钥（DASHSCOPE_API_KEY / MEMORY_EMBEDDING_API_KEY），语义召回关闭，字面召回不受影响",
			);
		}
		return null;
	}
	return createOpenAiEmbeddingProvider({
		baseUrl: memoryVectorBaseUrl(env),
		apiKey,
		model: memoryVectorModel(env),
		dimensions: memoryVectorDimensions(env),
		timeoutMs: memoryVectorTimeoutMs(env),
	});
}

/** 直接摊给 `createMemoryEngine` 的向量相关选项。 */
export function memoryVectorOptions(env: NodeJS.ProcessEnv = process.env): {
	vectorEnabled: boolean;
	embeddingProvider?: EmbeddingProvider;
	semanticThreshold: number;
	vectorTopN: number;
} {
	const provider = memoryVectorProvider(env);
	return {
		vectorEnabled: provider !== null,
		...(provider ? { embeddingProvider: provider } : {}),
		semanticThreshold: memorySemanticThreshold(env),
		vectorTopN: memoryVectorTopN(env),
	};
}

/**
 * 每轮注入前预热 query 向量（注入 provider 契约是同步的，向量必须先算好）。
 *
 * - 没引擎 / 没语义路 / 空文本：直接回 false，不产生任何上游请求；
 * - 超时（`MEMORY_VECTOR_WARM_TIMEOUT_MS`）当没有向量，**绝不抛错、绝不拖住这一轮**；
 * - 返回值只用于观测，注入路径不依赖它（引擎按单槽缓存命中与否自行 failopen）。
 */
export async function warmMemoryQueryVector(
	engine: MemoryEngine | null,
	text: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
	if (!engine || !text.trim()) return false;
	if (!memoryVectorEnabled(env) || !memoryVectorApiKey(env)) return false;
	const timeoutMs = memoryVectorWarmTimeoutMs(env);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeout = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), timeoutMs);
		});
		return await Promise.race([engine.prepareRecallQuery(text), timeout]);
	} catch {
		// prepareRecallQuery 自己就 failopen；这里再兜一层，任何异常都不许影响对话。
		return false;
	} finally {
		if (timer) clearTimeout(timer);
	}
}
