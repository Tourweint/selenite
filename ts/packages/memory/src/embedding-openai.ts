/**
 * OpenAI 兼容的 `/embeddings` 客户端（2026-12-24）。
 *
 * 覆盖 dashscope 兼容模式（`https://dashscope.aliyuncs.com/compatible-mode/v1`），
 * 实测可用模型：`text-embedding-v3`（缺省 1024 维，可指定 dimensions）、
 * `text-embedding-v4`（1024 维）；**单次批量上限 10 条**。
 *
 * 口径：
 * - 密钥只在 `Authorization` 头里，**不进日志、不进异常消息**；
 * - 任何失败（无 key / 非 2xx / 超时 / 形状不对 / 维度不符）都抛错，
 *   由调用方 failopen 回字面——本文件不自己吞错，吞了会让"以为有向量其实没有"。
 */

import { EMBEDDING_MAX_BATCH, type EmbeddingProvider } from "./embedding.ts";

export interface OpenAiEmbeddingOptions {
	/** 形如 `https://dashscope.aliyuncs.com/compatible-mode/v1`（结尾斜杠会被去掉）。 */
	baseUrl: string;
	apiKey: string;
	model: string;
	/** 期望维度；传了就既发给上游（dimensions）也用于校验返回值。 */
	dimensions?: number;
	/** 单次 HTTP 超时（毫秒），缺省 15000。 */
	timeoutMs?: number;
	/** 注入用（测试 / 上层取消）；与内部超时取先到者。 */
	fetchImpl?: typeof fetch;
}

interface EmbeddingsResponse {
	data?: Array<{ embedding?: unknown; index?: unknown }>;
}

export function createOpenAiEmbeddingProvider(
	options: OpenAiEmbeddingOptions,
): EmbeddingProvider {
	const baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
	const apiKey = options.apiKey.trim();
	const model = options.model.trim();
	const timeoutMs = options.timeoutMs ?? 15_000;
	const doFetch = options.fetchImpl ?? fetch;

	async function embedOneBatch(
		texts: string[],
		signal?: AbortSignal,
	): Promise<number[][]> {
		if (!baseUrl || !apiKey || !model) {
			throw new Error("embedding provider 未配置完整（baseUrl / apiKey / model）");
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		const onAbort = (): void => controller.abort();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const response = await doFetch(`${baseUrl}/embeddings`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify({
					model,
					input: texts,
					...(options.dimensions ? { dimensions: options.dimensions } : {}),
				}),
				signal: controller.signal,
			});
			if (!response.ok) {
				// 只带状态码：上游错误体可能回显请求内容，不进日志 / 不进异常。
				throw new Error(`embeddings 上游返回 ${response.status}`);
			}
			const payload = (await response.json()) as EmbeddingsResponse;
			const rows = Array.isArray(payload.data) ? payload.data : [];
			if (rows.length !== texts.length) {
				throw new Error(`embeddings 返回条数不符（要 ${texts.length} 给 ${rows.length}）`);
			}
			// 上游不保证按入参顺序回：按 index 归位，index 缺失就按出现顺序。
			const ordered = rows
				.map((row, position) => ({
					index: typeof row.index === "number" ? row.index : position,
					embedding: row.embedding,
				}))
				.sort((a, b) => a.index - b.index);
			return ordered.map((row) => {
				if (!Array.isArray(row.embedding)) throw new Error("embeddings 返回形状不对");
				const vector = row.embedding.map((value) => Number(value));
				if (vector.some((value) => !Number.isFinite(value))) {
					throw new Error("embeddings 返回含非有限数值");
				}
				if (options.dimensions && vector.length !== options.dimensions) {
					throw new Error(
						`embeddings 维度不符（要 ${options.dimensions} 给 ${vector.length}）`,
					);
				}
				return vector;
			});
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	return {
		model,
		dimensions: options.dimensions ?? 0,
		async embed(texts: string[], embedOptions: { signal?: AbortSignal } = {}): Promise<number[][]> {
			if (texts.length === 0) return [];
			const out: number[][] = [];
			for (let start = 0; start < texts.length; start += EMBEDDING_MAX_BATCH) {
				const chunk = texts.slice(start, start + EMBEDDING_MAX_BATCH);
				out.push(...(await embedOneBatch(chunk, embedOptions.signal)));
			}
			return out;
		},
	};
}
