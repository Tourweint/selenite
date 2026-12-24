/**
 * 巩固审计的装配与落盘（2026-11-10 批 17 §三）。
 *
 * 记忆包里的 `consolidateScope()` 是纯函数：只算建议、不改库。这里做两件服务端的事：
 *   - 读 `MEMORY_USAGE_RANKING`（默认开）决定保留优先级；
 *   - 把差异摘要原子写到 `.data/memory-consolidate-diff.json`，供界面查询。
 *
 * **红线**：淘汰只出建议，绝不自动删。本模块只写一个 JSON 文件，从不调用
 * `store.remove()` / `supersede()`。diff 里只存 id、kind 与 ≤40 字摘要，不存正文
 * （日志与导出纪律，同 D8）。
 */
import { dirname, resolve } from "node:path";
import type { ConsolidateDiff } from "@lifediary/memory";
import { memoryEngine } from "@lifediary/agent/agent/assist.ts";
import { readJsonCursor, writeJsonCursor } from "./memory-json-cursor.ts";

/** 未用淘汰排序开关（默认开）：false = 只看创建时间、不给未用淘汰建议（一行回滚）。 */
export function memoryUsageRankingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.MEMORY_USAGE_RANKING ?? "").trim().toLowerCase();
	return raw !== "false" && raw !== "0";
}

/**
 * diff 落点；探针用 env 与真实 `.data` 隔离。
 *
 * 2026-12-24：显式 env 优先，否则跟记忆库同目录（以前写死 `.data/…`，副本演练会写进真实目录）。
 */
export function consolidateDiffPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.MEMORY_CONSOLIDATE_DIFF_PATH?.trim();
	if (override) return resolve(override);
	const dbPath = env.MEMORY_DB_PATH?.trim() || ".data/memory.db";
	return resolve(dirname(dbPath), "memory-consolidate-diff.json");
}

type DiffFile = Record<string, ConsolidateDiff>;

function readDiffFile(env: NodeJS.ProcessEnv): DiffFile {
	const { data } = readJsonCursor<DiffFile>(consolidateDiffPath(env), {}, (parsed) => {
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const out: DiffFile = {};
		for (const [scope, value] of Object.entries(parsed as Record<string, unknown>)) {
			const row = value as Partial<ConsolidateDiff> | null;
			if (!row || typeof row.scope !== "string") continue;
			out[scope] = {
				scope: row.scope,
				generatedAt: String(row.generatedAt ?? ""),
				kept: Number(row.kept ?? 0),
				merged: Array.isArray(row.merged) ? row.merged : [],
				retired: Array.isArray(row.retired) ? row.retired : [],
			};
		}
		return out;
	}, "consolidate-diff");
	return data;
}

/**
 * 跑一次确定性巩固审计并落盘。返回 null = 记忆未启用 / 库不可用（调用方按 404 处理）。
 *
 * **不 await、不重试**：审计是只读快照，失败只影响这份文件，不该影响请求主流程。
 * 2026-12-24：diff 按 scope 分片存储，避免末位 scope 覆盖其它 scope 的审计快照。
 */
export function runConsolidatePass(scope: string): ConsolidateDiff | null {
	if (!memoryEngine) return null;
	const diff = memoryEngine.auditConsolidation(scope, {
		usageRanking: memoryUsageRankingEnabled(),
	});
	try {
		const env = process.env;
		const file = readDiffFile(env);
		file[scope] = diff;
		writeJsonCursor(consolidateDiffPath(env), file);
	} catch (error) {
		// 只记错误摘要（可能含路径），不记记忆正文
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`[memory] 巩固 diff 落盘失败: ${detail.slice(0, 200)}`);
	}
	return diff;
}

/**
 * 读上次审计结果；`scope` 缺省取文件里第一条。文件不存在 / 坏 JSON → null（界面按"还没跑过"处理）。
 * 兼容旧版单 scope 裸形状文件（2026-12-24 之前落盘的整份即一条 diff）。
 */
export function readConsolidateDiff(
	env: NodeJS.ProcessEnv = process.env,
	scope?: string,
): ConsolidateDiff | null {
	const file = readDiffFile(env);
	if (scope) return file[scope] ?? null;
	const first = Object.values(file)[0];
	return first ?? null;
}
