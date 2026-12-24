/**
 * 语义阈值实测（2026-12-24 语义召回接线）。
 *
 * 目的：阈值 0.5 是 memory 包里的缺省值，但**真实库上的分布没人量过**。
 * 这个脚本在真实库的**临时副本**上把向量补齐，然后用真实评测集量三件事：
 *   1. 纯语义排序（只按余弦）能把目标排到第几 —— 语义路本身有多强；
 *   2. 不同阈值下"字面 + 语义"合并排序的 Hit@5 / Hit@16，以及每题返回多少条（噪声体量）；
 *   3. 无关问题在真实库上的最大余弦 —— 阈值能不能把噪声挡在外面。
 *
 * **只读真实库**：先把 `.data/memory.db` 复制到系统临时目录，全部写入（回填向量、
 * 意图降级）都落在副本上；真实库一个字节都不改。
 *
 * 用法（在 `ts/apps/server` 下）：
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-vector-threshold.ts
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-vector-threshold.ts --thresholds=0.4,0.5,0.6
 */

import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	SqliteMemoryStore,
	cosineSimilarity,
	createMemoryEngine,
	normalizeForEmbedding,
	type EmbeddingProvider,
} from "@lifediary/memory";
import { memoryVectorModel, memoryVectorOptions, memoryVectorTopN } from "@lifediary/agent/memory-vector.ts";

interface Case {
	id: string;
	input: { query: string; scopes?: string[]; gatedScopes?: string[] };
	expect: { recordId?: string };
	grader: string;
}

const IRRELEVANT_QUERIES = [
	"量子比特退相干阈值怎么算",
	"低温超导临界温度怎么测量",
	"拜占庭将军容错的上限是多少",
	"火星土壤高氯酸盐含量多少",
	"巴洛克管风琴怎么调律",
	"秘鲁寒流大渔场怎么形成的",
];

function argValue(name: string, fallback: string): string {
	const hit = process.argv.find((token) => token.startsWith(`--${name}=`));
	return hit ? hit.slice(name.length + 3) : fallback;
}

/** 同一个文本只向上游要一次向量（阈值要跑多轮，query 向量复用）。 */
function memoize(provider: EmbeddingProvider): EmbeddingProvider {
	const cache = new Map<string, number[]>();
	return {
		model: provider.model,
		dimensions: provider.dimensions,
		async embed(texts, options) {
			const missing = texts.filter((text) => !cache.has(normalizeForEmbedding(text)));
			if (missing.length > 0) {
				const vectors = await provider.embed(missing, options);
				missing.forEach((text, index) => {
					const vector = vectors[index];
					if (vector) cache.set(normalizeForEmbedding(text), vector);
				});
			}
			return texts.map((text) => cache.get(normalizeForEmbedding(text)) ?? []);
		},
	};
}

async function main(): Promise<void> {
	const sourceDb = resolve(argValue("db", process.env.MEMORY_DB_PATH ?? ".data/memory.db"));
	const datasetPath = resolve(argValue("cases", "tests/bench/cases/memory-recall/v1.json"));
	const thresholds = argValue("thresholds", "0.3,0.4,0.5,0.6,0.7")
		.split(",")
		.map((item) => Number(item.trim()))
		.filter((value) => Number.isFinite(value));
	const topN = Number(argValue("topN", String(memoryVectorTopN()))) || memoryVectorTopN();

	const vector = memoryVectorOptions();
	if (!vector.embeddingProvider) {
		console.error("[threshold] 没有向量 provider（缺 DASHSCOPE_API_KEY 或 MEMORY_VECTOR_ENABLED=false），退出");
		process.exitCode = 2;
		return;
	}
	const provider = memoize(vector.embeddingProvider);
	const model = memoryVectorModel();

	const dir = mkdtempSync(join(tmpdir(), "memory-vector-threshold-"));
	const dbPath = join(dir, "memory.db");
	copyFileSync(sourceDb, dbPath);
	// WAL 模式下的未落盘内容在 -wal / -shm 里，只拷主文件会丢最近写入。
	for (const suffix of ["-wal", "-shm"]) {
		try {
			copyFileSync(`${sourceDb}${suffix}`, `${dbPath}${suffix}`);
		} catch {
			// 没有这两个文件 = 没有未落盘内容，正常。
		}
	}
	console.log(`[threshold] 源库=${sourceDb}`);
	console.log(`[threshold] 副本=${dbPath}`);
	console.log(`[threshold] 模型=${model} TopN=${topN} 阈值档=${thresholds.join(" / ")}`);

	// 1) 副本上补齐向量
	const fillEngine = createMemoryEngine({
		dbPath,
		vectorEnabled: true,
		embeddingProvider: provider,
		semanticThreshold: vector.semanticThreshold,
		vectorTopN: topN,
	});
	if (!fillEngine) {
		console.error("[threshold] 引擎没建起来");
		process.exitCode = 1;
		return;
	}
	let filled = 0;
	for (let round = 1; round <= 5; round += 1) {
		const result = await fillEngine.backfillEmbeddings({ limit: 1000 });
		filled += result.embedded;
		console.log(`[threshold] 回填第 ${round} 轮：补 ${result.embedded} / 跳过 ${result.skipped} / 失败 ${result.failed}`);
		if (result.embedded === 0) break;
	}
	console.log(`[threshold] 副本向量补齐合计 ${filled} 条`);

	const store = new SqliteMemoryStore(dbPath, { fts: true });
	try {
		const dataset = JSON.parse(readFileSync(datasetPath, "utf8")) as { cases: Case[] };
		const rankCases = dataset.cases.filter((item) => item.grader === "rank" && item.expect.recordId);
		const reachable: Case[] = [];
		const drift: string[] = [];
		for (const item of rankCases) {
			const record = store.search({ ids: [item.expect.recordId as string], limit: 1 })[0];
			const scopes = item.input.scopes ?? [];
			const gated = item.input.gatedScopes ?? [];
			if (!record || (!scopes.includes(record.scope) && !gated.includes(record.scope))) {
				drift.push(item.id);
				continue;
			}
			reachable.push(item);
		}
		console.log(`[threshold] rank 用例 ${rankCases.length}：可达 ${reachable.length}，scope 漂移/记录不可见 ${drift.length}`);
		if (drift.length > 0) console.log(`[threshold]   漂移：${drift.join(", ")}`);

		// 2) 纯语义排序 + 合并排序
		const queryVectors = new Map<string, number[]>();
		for (const item of reachable) {
			const [vectorOfQuery] = await provider.embed([normalizeForEmbedding(item.input.query)]);
			if (vectorOfQuery) queryVectors.set(item.id, vectorOfQuery);
		}

		let semanticHit5 = 0;
		let semanticHit16 = 0;
		for (const item of reachable) {
			const queryVector = queryVectors.get(item.id);
			if (!queryVector) continue;
			const scopes = [...(item.input.scopes ?? []), ...(item.input.gatedScopes ?? [])];
			const rows = store.listEmbeddings({ scopes, model });
			const scored = rows
				.map((row) => ({ id: row.memoryId, cos: cosineSimilarity(queryVector, row.vector) }))
				.sort((a, b) => (b.cos !== a.cos ? b.cos - a.cos : a.id < b.id ? -1 : 1));
			const rank = scored.findIndex((row) => row.id === item.expect.recordId) + 1;
			if (rank > 0 && rank <= 5) semanticHit5 += 1;
			if (rank > 0 && rank <= 16) semanticHit16 += 1;
		}
		console.log(
			`[threshold] 纯语义排序：Hit@5=${semanticHit5}/${reachable.length} Hit@16=${semanticHit16}/${reachable.length}`,
		);

		console.log("[threshold] 合并排序（字面 + 语义，requireKeyword=true）：");
		for (const threshold of thresholds) {
			const engine = createMemoryEngine({
				dbPath,
				vectorEnabled: true,
				embeddingProvider: provider,
				semanticThreshold: threshold,
				vectorTopN: topN,
			});
			if (!engine) continue;
			let hit5 = 0;
			let hit16 = 0;
			let absent = 0;
			let totalHits = 0;
			for (const item of reachable) {
				const queryVector = queryVectors.get(item.id);
				const scopes = item.input.scopes ?? [];
				const gated = item.input.gatedScopes ?? [];
				const hits = engine.recall(
					{
						text: item.input.query,
						scopes,
						...(gated.length ? { gatedScopes: gated } : {}),
						requireKeyword: true,
						limit: 200,
					},
					scopes.filter((scope) => scope.startsWith("project:")),
					{
						touch: false,
						...(queryVector ? { semantic: { vector: queryVector, model, topN, threshold } } : {}),
					},
				);
				totalHits += hits.length;
				const rank = hits.findIndex((hit) => hit.record.id === item.expect.recordId) + 1;
				if (rank === 0) absent += 1;
				if (rank > 0 && rank <= 5) hit5 += 1;
				if (rank > 0 && rank <= 16) hit16 += 1;
			}
			console.log(
				`[threshold]   阈值 ${threshold.toFixed(2)}：Hit@5=${hit5}/${reachable.length} Hit@16=${hit16}/${reachable.length} ` +
					`目标未出现=${absent} 平均返回=${(totalHits / Math.max(1, reachable.length)).toFixed(1)} 条`,
			);
		}

		// 3) 无关问题的噪声上界
		console.log("[threshold] 无关问题在真实库上的最大余弦（阈值要高于它才挡得住）：");
		const allRows = store.listEmbeddings({ model });
		for (const query of IRRELEVANT_QUERIES) {
			const [queryVector] = await provider.embed([normalizeForEmbedding(query)]);
			if (!queryVector) continue;
			let max = 0;
			let above = 0;
			for (const row of allRows) {
				const cos = cosineSimilarity(queryVector, row.vector);
				if (cos > max) max = cos;
				if (cos >= vector.semanticThreshold) above += 1;
			}
			console.log(
				`[threshold]   「${query}」最大余弦=${max.toFixed(3)}，≥默认阈值 ${vector.semanticThreshold} 的条数=${above}`,
			);
		}
	} finally {
		store.close();
		// 引擎自己持有的连接没法在这里关，Windows 上删临时目录可能 EBUSY：
		// 删不掉就留着（系统临时目录会自己清），绝不让收尾报错盖掉测量结果。
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			console.log(`[threshold] 临时副本没删掉（被占用），可手动清理：${dir}`);
		}
	}
}

await main();
