/**
 * 记忆向量回填（2026-12-24 语义召回接线）。
 *
 * 为什么需要它：语义那一路在库里要求每条 active 记录都有**当前模型**的向量，
 * 否则那一路就是空的（failopen 回字面）。存量记录一条向量都没有，得先补一遍。
 *
 * 用法（在 `ts/apps/server` 下）：
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-embed-backfill.ts --dry-run
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-embed-backfill.ts
 *   node ../../node_modules/tsx/dist/cli.mjs scripts/memory-embed-backfill.ts --db=<副本路径> --rounds=5
 *
 * 口径：
 *   - 只补 active、且排除 `work` / `impression`（这两类不进召回，不浪费额度）；
 *   - 只补"没有 / 过期（正文或模型变了）"的向量，已有且对得上的跳过；
 *   - `--dry-run` 只报"要补多少条"，**一个字节都不写**；
 *   - 分批按上游上限（10 条/次）走，任一批失败只丢这一批，可重跑续上；
 *   - 密钥只从 env 读（`DASHSCOPE_API_KEY`），不落库、不进日志。
 */

import { resolve } from "node:path";
import {
	SqliteMemoryStore,
	createMemoryEngine,
	embeddingContentHash,
	type MemoryEngine,
} from "@lifediary/memory";
import { memoryVectorOptions, memoryVectorModel } from "@lifediary/agent/memory-vector.ts";

interface Args {
	db?: string;
	limit: number;
	rounds: number;
	dryRun: boolean;
	scopes?: string[];
}

function parseArgs(argv: string[]): Args {
	const args: Args = { limit: 500, rounds: 3, dryRun: false };
	for (const token of argv) {
		if (token === "--dry-run") args.dryRun = true;
		else if (token.startsWith("--db=")) args.db = token.slice("--db=".length);
		else if (token.startsWith("--limit=")) args.limit = Math.max(1, Number(token.slice("--limit=".length)) || 500);
		else if (token.startsWith("--rounds=")) args.rounds = Math.max(1, Number(token.slice("--rounds=".length)) || 3);
		else if (token.startsWith("--scopes=")) {
			args.scopes = token
				.slice("--scopes=".length)
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean);
		}
	}
	return args;
}

function countTodo(dbPath: string, model: string, limit: number, scopes?: string[]): { total: number; todo: number } {
	const store = new SqliteMemoryStore(dbPath, { fts: true });
	try {
		const records = store.search({
			...(scopes?.length ? { scopes } : {}),
			excludeKinds: ["work", "impression"],
			limit,
		});
		const stored = new Map(
			store
				.listEmbeddingHashes({ model, ids: records.map((record) => record.id) })
				.map((row) => [row.memoryId, row.contentHash] as const),
		);
		const todo = records.filter(
			(record) => stored.get(record.id) !== embeddingContentHash(record.content, model),
		).length;
		return { total: records.length, todo };
	} finally {
		store.close();
	}
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const dbPath = resolve(args.db ?? process.env.MEMORY_DB_PATH ?? ".data/memory.db");
	const vector = memoryVectorOptions();
	if (!vector.embeddingProvider) {
		console.error("[backfill] 没有向量 provider（缺 DASHSCOPE_API_KEY 或 MEMORY_VECTOR_ENABLED=false），退出");
		process.exitCode = 2;
		return;
	}
	const model = memoryVectorModel();
	console.log(`[backfill] 库=${dbPath}`);
	console.log(`[backfill] 模型=${model} 阈值=${vector.semanticThreshold} TopN=${vector.vectorTopN}`);

	const before = countTodo(dbPath, model, args.limit, args.scopes);
	console.log(`[backfill] 候选 ${before.total} 条，其中需要补向量 ${before.todo} 条`);
	if (args.dryRun) {
		console.log("[backfill] dry-run：未写入任何数据");
		return;
	}
	if (before.todo === 0) {
		console.log("[backfill] 没有要补的，直接结束");
		return;
	}

	const engine: MemoryEngine | null = createMemoryEngine({
		dbPath,
		vectorEnabled: true,
		embeddingProvider: vector.embeddingProvider,
		semanticThreshold: vector.semanticThreshold,
		vectorTopN: vector.vectorTopN,
	});
	if (!engine) {
		console.error("[backfill] 引擎没建起来，退出");
		process.exitCode = 1;
		return;
	}

	let embedded = 0;
	let failed = 0;
	for (let round = 1; round <= args.rounds; round += 1) {
		const result = await engine.backfillEmbeddings({
			...(args.scopes?.length ? { scopes: args.scopes } : {}),
			limit: args.limit,
		});
		embedded += result.embedded;
		failed += result.failed;
		console.log(
			`[backfill] 第 ${round} 轮：补 ${result.embedded} 条，跳过 ${result.skipped} 条，失败 ${result.failed} 条`,
		);
		if (result.embedded === 0) break;
	}

	const after = countTodo(dbPath, model, args.limit, args.scopes);
	console.log(
		`[backfill] 完成：共补 ${embedded} 条、失败 ${failed} 条；剩余未补 ${after.todo} 条（候选 ${after.total} 条）`,
	);
	if (after.todo > 0) process.exitCode = 1;
}

await main();
