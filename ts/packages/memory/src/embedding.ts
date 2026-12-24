/**
 * 语义向量这一路的公共零件（2026-12-24 记忆语义召回）。
 *
 * 这里只有三样东西：**provider 契约**、**余弦**、**向量与字节的互转**。
 * 存哪、怎么召回、什么时候算相关，都在 store / recall / engine 里，本文件不做策略。
 *
 * 为什么自己算余弦：个人记忆千级规模，655 条 × 1024 维 Float32 ≈ 2.7MB，
 * 逐轮全量暴力余弦是毫秒级；引向量库 / sqlite 向量扩展换来的收益远小于多一个真相源的代价
 * （见 `docs/设计方案/2026-12-24-记忆语义召回与注入质量.md` §3.1）。
 */

import { createHash } from "node:crypto";

/**
 * 向量提供者：把文本变成向量。**实现必须是异步**（HTTP 上游），
 * 调用方（引擎）负责把结果缓存成同步可用的形态。
 *
 * 约定：抛错 = 这次没向量；调用方一律 failopen 回字面，不把错误抛给对话。
 */
export interface EmbeddingProvider {
	/** 上游模型名（与 `memory_embeddings.model` 对齐；换模型 = 旧向量作废）。 */
	readonly model: string;
	/** 期望维度；返回维度不符由调用方判作失败。 */
	readonly dimensions: number;
	/** 批量向量化；返回条数必须与入参一一对应。 */
	embed(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]>;
}

/** 一条已落库的向量（store 读出来的形状）。 */
export interface StoredEmbedding {
	memoryId: string;
	model: string;
	dim: number;
	/** 规范化正文 + 模型的 sha256：与正文对不上就是过期向量。 */
	contentHash: string;
	updatedAt: string;
}

/** 语义相关阈值的缺省值（2026-12-24 实测：同义改写 0.77–0.87，无关句 0.40–0.47）。 */
export const SEMANTIC_THRESHOLD_DEFAULT = 0.5;

/** 向量候选 TopN 的缺省值：与字面那一路同一个窗口量级。 */
export const VECTOR_TOP_N_DEFAULT = 40;

/** 上游批量上限（dashscope 实测 12 条报 `batch size ... not be larger than 10`）。 */
export const EMBEDDING_MAX_BATCH = 10;

/** 向量表与 trace 表的模型标记：维度对不上时用它判断"该重算"。 */
export function embeddingContentHash(content: string, model: string): string {
	return createHash("sha256")
		.update(`${model}\u0000${normalizeForEmbedding(content)}`)
		.digest("hex");
}

/**
 * 送进 embedding 的文本规范化：只压空白，不改字面。
 *
 * 刻意**不做** `normalizeContent`（巩固层那把"去标点比全等"的尺子）——
 * 标点与语气词对语义向量有用，压掉只会让"同一件事"和"语气不同的一件事"更不像。
 */
export function normalizeForEmbedding(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** 余弦相似度；任一侧为空 / 维度不等 / 全零向量都回 0（不当"相关"，也不抛错）。 */
export function cosineSimilarity(
	left: ArrayLike<number>,
	right: ArrayLike<number>,
): number {
	if (left.length === 0 || left.length !== right.length) return 0;
	let dot = 0;
	let leftNorm = 0;
	let rightNorm = 0;
	for (let index = 0; index < left.length; index += 1) {
		const a = left[index] as number;
		const b = right[index] as number;
		dot += a * b;
		leftNorm += a * a;
		rightNorm += b * b;
	}
	if (leftNorm === 0 || rightNorm === 0) return 0;
	const value = dot / Math.sqrt(leftNorm * rightNorm);
	return Number.isFinite(value) ? value : 0;
}

/** number[] → Float32 BLOB（落库用）。 */
export function vectorToBytes(vector: readonly number[]): Uint8Array {
	const floats = new Float32Array(vector.length);
	for (let index = 0; index < vector.length; index += 1) floats[index] = vector[index] as number;
	return new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength);
}

/** Float32 BLOB → Float32Array（读库用）；长度不是 4 的倍数回空数组（坏数据不当真）。 */
export function bytesToVector(bytes: Uint8Array | ArrayBuffer | null | undefined): Float32Array {
	if (!bytes) return new Float32Array(0);
	const view =
		bytes instanceof Uint8Array
			? bytes
			: new Uint8Array(bytes as ArrayBuffer);
	if (view.byteLength === 0 || view.byteLength % 4 !== 0) return new Float32Array(0);
	// 拷贝一份再解：库里给的是共享 buffer 的视图，直接建视图会跟着源 buffer 走。
	const copy = new Uint8Array(view.byteLength);
	copy.set(view);
	return new Float32Array(copy.buffer, 0, copy.byteLength / 4);
}
