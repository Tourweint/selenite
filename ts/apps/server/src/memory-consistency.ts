/**
 * 记忆一致性检查（2026-12-24 记忆闭环与一致性）。
 *
 * 两类只读核对（方案 §3.2 / §3.3 / §3.4）：
 * 1. 跨库引用：晋升建议表（lifediary.sqlite）的 `source_id` / `result_id` 指向主库
 *    （memory.db）记忆，无外键无校验。这里扫孤儿引用；默认只报告，清理需显式开关。
 *    **不引入跨库外键**（SQLite 跨库也没有 FK 能力）。
 * 2. 派生对齐：磁盘只读 md 与库内快照正文 hash 比对；缺失 / 损坏 / 不一致记 mismatch，
 *    重算由 `rebuildMemoryLayers` 负责（本模块只读，不写库、不写派生文件）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { contentHash, type MemoryEngine } from "@lifediary/memory";
import { INJECT_FILE, memoryScopeRenderDir } from "./memory-layers.ts";
import { listAllPromotionSuggestions, markPromotionStale } from "./promotion-store.ts";
import { recordHealth } from "./memory-json-cursor.ts";

function isOff(raw: string | undefined): boolean {
	const value = (raw ?? "").trim().toLowerCase();
	return value === "false" || value === "0" || value === "off";
}

/** 孤儿晋升建议是否置 stale（默认关：只报告；`MEMORY_PROMO_ORPHAN_CLEANUP=true` 才清理）。 */
export function promotionOrphanCleanupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.MEMORY_PROMO_ORPHAN_CLEANUP) && !isOff(env.MEMORY_PROMO_ORPHAN_CLEANUP);
}

/** 夜间派生 hash 校验是否开启（默认开；`MEMORY_LAYER_VERIFY=false` 跳过）。 */
export function layerVerifyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isOff(env.MEMORY_LAYER_VERIFY);
}

export interface OrphanReport {
	total: number;
	orphanSource: Array<{ id: string; sourceId: string; status: string }>;
	orphanResult: Array<{ id: string; resultId: string; status: string }>;
	cleaned: number;
}

/**
 * 扫描晋升建议孤儿引用。`cleanup` 为真时把指向已不存在记忆的 pending 建议置 stale；
 * 不删行（保留审计）。
 */
export function checkPromotionOrphans(
	engine: MemoryEngine,
	options: { cleanup?: boolean } = {},
): OrphanReport {
	const orphanSource: OrphanReport["orphanSource"] = [];
	const orphanResult: OrphanReport["orphanResult"] = [];
	let cleaned = 0;
	const rows = listAllPromotionSuggestions();
	for (const row of rows) {
		const sourceExists = Boolean(engine.getRecord(row.sourceId));
		if (!sourceExists) {
			orphanSource.push({ id: row.id, sourceId: row.sourceId, status: row.status });
		}
		if (row.resultId && !engine.getRecord(row.resultId)) {
			orphanResult.push({ id: row.id, resultId: row.resultId, status: row.status });
		}
		if (options.cleanup && row.status === "pending" && (!sourceExists || (row.resultId && !engine.getRecord(row.resultId)))) {
			if (markPromotionStale(row.id)) cleaned += 1;
		}
	}
	return { total: rows.length, orphanSource, orphanResult, cleaned };
}

export interface LayerMismatch {
	scope: string;
	section: string;
	reason: "missing" | "unreadable" | "hash_mismatch";
}

/** 从只读派生 md 里剥掉头部注释，还原正文（与 renderReadonlyMarkdown 对得上）。 */
function extractBody(markdown: string): string {
	const parts = markdown.split(/\n\n/);
	return parts.slice(1).join("\n\n").trim();
}

/**
 * 核对一个 scope 的注入快照磁盘文件与库内快照是否一致。
 * 只读：不一致只登记，不触发重算（调用方决定是否 rebuildMemoryLayers）。
 */
export function verifyLayersOnDisk(
	scope: string,
	engine: MemoryEngine,
	env: NodeJS.ProcessEnv = process.env,
): { checked: number; mismatches: LayerMismatch[] } {
	const snapshots = engine.listInjectSnapshots(scope);
	const dir = memoryScopeRenderDir(scope, env);
	const mismatches: LayerMismatch[] = [];
	for (const snapshot of snapshots) {
		const file = INJECT_FILE[snapshot.section];
		const path = join(dir, "inject", file);
		if (!existsSync(path)) {
			mismatches.push({ scope, section: snapshot.section, reason: "missing" });
			recordHealth("layer-missing", path, "派生 md 缺失");
			continue;
		}
		let markdown: string;
		try {
			markdown = readFileSync(path, "utf8");
		} catch (error) {
			mismatches.push({ scope, section: snapshot.section, reason: "unreadable" });
			recordHealth("layer-unreadable", path, `派生 md 读失败: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		const body = extractBody(markdown);
		if (contentHash(body) !== snapshot.hash) {
			mismatches.push({ scope, section: snapshot.section, reason: "hash_mismatch" });
			recordHealth("layer-mismatch", path, "派生 md 正文与库内快照 hash 不一致");
		}
	}
	return { checked: snapshots.length, mismatches };
}
