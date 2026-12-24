/**
 * 语义召回的装配开关（2026-12-24 接线）。
 *
 * memory 包早就把向量这一路写完了（provider / 回填 / 语义闸门 / 留痕），但装配层一直没接：
 * 引擎建出来不带 embedding provider，每轮注入也不算 query 向量，所以线上一直是纯字面。
 * 这个模块只做一件事——**定配置、建 provider、给出引擎选项**，把那条路真正接上。
 *
 * 配置来源（优先级从高到低）：
 *   1. 进程 env（`MEMORY_VECTOR_*` / `MEMORY_SEMANTIC_THRESHOLD` / `MEMORY_EMBEDDING_*`）——
 *      排查与一行回滚用，显式写了就压过设置页；
 *   2. 设置页存下来的 `.data/embedding-model.json`（与 `agent-model-api.ts` 同一个文件，
 *      **只存变量名不存密钥**）；
 *   3. 内置默认（dashscope 兼容端点 / `text-embedding-v4` / 1024 维 / 阈值 0.5 / TopN 40）。
 *
 * 口径：
 *   - 没存过设置 = **默认开**（2026-12-24 用户明确要走阿里云向量）；存过设置就按设置里的 `enabled` 走；
 *   - 密钥只从进程 env 读（设置页给的是变量名），**不进日志、不进异常消息、不进文档**；
 *   - 阈值 / TopN / 维度 / 超时都能用 env 调，非法值回落默认，不因坏 env 卡死；
 *   - 引擎在进程启动时建 provider（早于 `.env` 载入），所以**改设置页后要重启服务**才生效；
 *     `GET /api/v1/agent/memory/vector-status` 能直接问活着的进程现在是什么配置。
 */

import { readFileSync } from "node:fs";
import { createOpenAiEmbeddingProvider, type EmbeddingProvider, type MemoryEngine } from "@lifediary/memory";
import { EmbeddingModelSettingsSchema, type EmbeddingModelSettings } from "@lifediary/shared";

/** 只作默认值与边界，改这里 = 改行为，必须进变更记录。 */
export const MEMORY_VECTOR_DEFAULTS = {
	/** 阿里云百炼（dashscope）OpenAI 兼容端点。 */
	baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
	/** 2026-12-24 实测可用；设置页缺省写的是 v3，两者都在上游可用。 */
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
const DIMENSIONS_BOUNDS = { min: 64, max: 8192 } as const;
const TIMEOUT_BOUNDS = { min: 500, max: 60000 } as const;

function envFlagOn(raw: string | undefined): boolean {
	const value = (raw ?? "").trim().toLowerCase();
	return value !== "false" && value !== "0" && value !== "off";
}

function envPresent(raw: string | undefined): boolean {
	return (raw ?? "").trim().length > 0;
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

/** 设置页存下来的向量模型设置（没有 / 不合法 = null，调用方回落 env 与默认值）。 */
export function memoryVectorSettings(env: NodeJS.ProcessEnv = process.env): EmbeddingModelSettings | null {
	const path = memoryVectorSettingsPath(env);
	try {
		const parsed = EmbeddingModelSettingsSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
		if (parsed.success) return parsed.data;
		console.warn("[memory] 向量模型设置不合法，忽略并回落 env / 默认值");
	} catch {
		// 没配过 = 没有设置文件
	}
	return null;
}

/** 设置文件落点：与设置页（`agent-model-api.ts`）同一个文件；`MEMORY_EMBEDDING_MODEL_CONFIG` 可改。 */
export function memoryVectorSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.MEMORY_EMBEDDING_MODEL_CONFIG?.trim() || ".data/embedding-model.json";
}

/**
 * 语义召回总开关。
 * env 显式写了就按 env；否则看设置页的 `enabled`；没存过设置 = 默认开。
 */
export function memoryVectorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	if (envPresent(env.MEMORY_VECTOR_ENABLED)) return envFlagOn(env.MEMORY_VECTOR_ENABLED);
	const settings = memoryVectorSettings(env);
	return settings ? settings.enabled : true;
}

/** 向量服务密钥；只读不外泄（调用方禁止把它写进日志 / 文档 / 异常）。 */
export function memoryVectorApiKey(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.MEMORY_EMBEDDING_API_KEY?.trim();
	if (explicit) return explicit;
	const settings = memoryVectorSettings(env);
	const fromSettings = settings ? env[settings.keyEnv]?.trim() : "";
	if (fromSettings) return fromSettings;
	return env.DASHSCOPE_API_KEY?.trim() ?? "";
}

export function memoryVectorBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.MEMORY_EMBEDDING_BASE_URL?.trim();
	if (explicit) return explicit;
	return memoryVectorSettings(env)?.baseUrl ?? MEMORY_VECTOR_DEFAULTS.baseUrl;
}

export function memoryVectorModel(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.MEMORY_EMBEDDING_MODEL?.trim();
	if (explicit) return explicit;
	return memoryVectorSettings(env)?.model ?? MEMORY_VECTOR_DEFAULTS.model;
}

export function memoryVectorDimensions(env: NodeJS.ProcessEnv = process.env): number {
	const fromEnv = readInt(env.MEMORY_EMBEDDING_DIMENSIONS, Number.NaN, DIMENSIONS_BOUNDS);
	if (Number.isFinite(fromEnv)) return fromEnv;
	const settings = memoryVectorSettings(env)?.dimensions;
	if (typeof settings === "number" && Number.isFinite(settings)) {
		return Math.min(DIMENSIONS_BOUNDS.max, Math.max(DIMENSIONS_BOUNDS.min, Math.round(settings)));
	}
	return MEMORY_VECTOR_DEFAULTS.dimensions;
}

/** 语义相关阈值 cos。`MEMORY_SEMANTIC_THRESHOLD` > 设置页 `threshold` > 0.5。 */
export function memorySemanticThreshold(env: NodeJS.ProcessEnv = process.env): number {
	const fromEnv = readFloat(env.MEMORY_SEMANTIC_THRESHOLD, Number.NaN, THRESHOLD_BOUNDS);
	if (Number.isFinite(fromEnv)) return fromEnv;
	const settings = memoryVectorSettings(env)?.threshold;
	if (typeof settings === "number" && Number.isFinite(settings)) {
		return Math.min(THRESHOLD_BOUNDS.max, Math.max(THRESHOLD_BOUNDS.min, settings));
	}
	return MEMORY_VECTOR_DEFAULTS.threshold;
}

/** 向量候选 TopN。`MEMORY_VECTOR_TOPN` > 设置页 `topN` > 40。 */
export function memoryVectorTopN(env: NodeJS.ProcessEnv = process.env): number {
	const fromEnv = readInt(env.MEMORY_VECTOR_TOPN, Number.NaN, TOP_N_BOUNDS);
	if (Number.isFinite(fromEnv)) return fromEnv;
	const settings = memoryVectorSettings(env)?.topN;
	if (typeof settings === "number" && Number.isFinite(settings)) {
		return Math.min(TOP_N_BOUNDS.max, Math.max(TOP_N_BOUNDS.min, Math.round(settings)));
	}
	return MEMORY_VECTOR_DEFAULTS.topN;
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
				"[memory] 未配置向量密钥（DASHSCOPE_API_KEY / MEMORY_EMBEDDING_API_KEY / 设置页 keyEnv 指向的变量），语义召回关闭，字面召回不受影响",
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
