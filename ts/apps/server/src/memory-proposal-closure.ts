/**
 * 建议收口与确定性合并（2026-12-24 记忆闭环与一致性）。
 *
 * 口径（方案 §3.6）：
 * - **确定性重复自动合并**：规范化全等的重复组，保留高引用 / 较新一条，其余归档并留原文档案；
 *   只作用于审计已判定的全等组（`auditConsolidation().merged`），不做语义判断。
 * - **矛盾条目不自动裁决**：语义冲突只进人工队列，本模块不碰。
 * - **超期建议收口**：pending 超过 30 天仍未处理，按「较旧且低引用者」归档，留审计。
 * - 软归档 / 取代，不删行；每条被收编记录的正文先写原文档案（memory_documents）。
 *
 * 回滚开关（一行 env，跟随 MEMORY_ENABLED 总闸）：
 * - `MEMORY_AUTO_MERGE=false`：全等重复只出审计建议，不自动收编；
 * - `MEMORY_PROPOSAL_AGING=false`：超期 pending 挂起不动。
 */

import { randomUUID } from "node:crypto";
import type { MemoryEngine, MemoryRecord } from "@lifediary/memory";
import { proposalsPath, readPending, writePending, type PendingEntry } from "./memory-consolidate-parse-proposal-json.ts";

function isOff(raw: string | undefined): boolean {
	const value = (raw ?? "").trim().toLowerCase();
	return value === "false" || value === "0" || value === "off";
}

export function autoMergeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isOff(env.MEMORY_AUTO_MERGE);
}

export function proposalAgingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isOff(env.MEMORY_PROPOSAL_AGING);
}

/** 超期窗口（天）：pending 建议超过这个天数未处理即收口。 */
export const PROPOSAL_AGING_DAYS = 30;

/** 不参与确定性合并的 kind（与记忆包 MERGE_EXEMPT 对齐：台账 / 承诺 / 事件账 / 规矩）。 */
const MERGE_EXEMPT = new Set(["work", "intention", "impression", "contract"]);

export interface ClosureResult {
	/** 本次收编（归档 / 取代）的记录 id。 */
	archived: string[];
	/** 跳过的条目数（记录已失效 / 类型豁免 / 两端不属于同 scope）。 */
	skipped: number;
	/** 留档的原文档案 id。 */
	documents: string[];
}

function emptyResult(): ClosureResult {
	return { archived: [], skipped: 0, documents: [] };
}

function isActive(record: MemoryRecord | undefined): record is MemoryRecord {
	return Boolean(record && !record.supersededBy && !record.archivedAt);
}

/** 保留优先级：使用 / 召回多者优先；平票取较新。与审计 keepOrder 同口径。 */
function usageRank(record: MemoryRecord): number {
	return (record.usageCount ?? 0) + (record.recallCount ?? 0);
}

function writeArchiveDocument(engine: MemoryEngine, record: MemoryRecord): string {
	const docId = record.docId ?? randomUUID();
	if (!record.docId) {
		engine.putDocument({
			id: docId,
			scope: record.scope,
			title: record.content.replace(/\s+/g, " ").trim().slice(0, 40) || "记忆原文档案",
			content: record.content,
			source: "auto-closure",
			sourceRef: record.sourceRef ?? null,
			sha256: null,
			chars: record.content.length,
			createdAt: record.createdAt,
			updatedAt: null,
		});
	}
	return docId;
}

/**
 * 跑一次确定性合并收口。审计 `merged` 组里 keep 已是使用优先 / 较新的一条；
 * 这里把 drop 取代到 keep 名下，正文先留档。
 */
export function applyDeterministicMerges(
	engine: MemoryEngine,
	scope: string,
	options: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): ClosureResult {
	const env = options.env ?? process.env;
	if (!autoMergeEnabled(env)) return emptyResult();
	const result = emptyResult();
	const diff = engine.auditConsolidation(scope, { usageRanking: true });
	for (const pair of diff.merged) {
		const keep = engine.getRecord(pair.keepId);
		const drop = engine.getRecord(pair.dropId);
		if (!isActive(keep) || !isActive(drop)) {
			result.skipped += 1;
			continue;
		}
		if (keep.scope !== scope || drop.scope !== scope) {
			result.skipped += 1;
			continue;
		}
		if (MERGE_EXEMPT.has(keep.kind) || MERGE_EXEMPT.has(drop.kind)) {
			result.skipped += 1;
			continue;
		}
		const docId = writeArchiveDocument(engine, drop);
		const superseded = engine.supersede(drop.id, keep.id, { at: options.now });
		if (!superseded) {
			result.skipped += 1;
			continue;
		}
		result.archived.push(drop.id);
		result.documents.push(docId);
	}
	return result;
}

/**
 * 超期 pending 建议收口：把较旧且低引用的一端归档，建议从待决账里摘掉。
 * 只处理本 scope；两端都失效的条目直接清账。
 */
export function applyAgingProposals(
	engine: MemoryEngine,
	scope: string,
	options: { now?: Date; maxDays?: number; env?: NodeJS.ProcessEnv } = {},
): ClosureResult {
	const env = options.env ?? process.env;
	const result = emptyResult();
	if (!proposalAgingEnabled(env)) return result;
	const now = options.now ?? new Date();
	const maxDays = options.maxDays ?? PROPOSAL_AGING_DAYS;
	const path = proposalsPath();
	const pending = readPending(path);
	const entry: PendingEntry | undefined = pending[scope];
	if (!entry || entry.proposals.length === 0) return result;

	const anchor = entry.generatedAt ? Date.parse(entry.generatedAt) : NaN;
	const ageDays = Number.isNaN(anchor) ? Infinity : (now.getTime() - anchor) / 86_400_000;
	if (ageDays <= maxDays) return result;

	const kept: typeof entry.proposals = [];
	for (const proposal of entry.proposals) {
		const keep = engine.getRecord(proposal.keepId);
		const drop = engine.getRecord(proposal.dropId);
		if (!keep || !drop) {
			// 两端已失效：清账，不再占人工队列。
			continue;
		}
		const archiveTarget = pickOlderLowerUsage(keep, drop);
		const docId = writeArchiveDocument(engine, archiveTarget);
		const archived = engine.archive(archiveTarget.id, docId);
		if (!archived) {
			kept.push(proposal);
			result.skipped += 1;
			continue;
		}
		result.archived.push(archiveTarget.id);
		result.documents.push(docId);
	}
	pending[scope] = { generatedAt: entry.generatedAt, proposals: kept };
	writePending(path, pending);
	return result;
}

/** 较旧且低引用者优先归档；平票取旧的那条。 */
function pickOlderLowerUsage(left: MemoryRecord, right: MemoryRecord): MemoryRecord {
	const leftRank = usageRank(left);
	const rightRank = usageRank(right);
	if (leftRank !== rightRank) return leftRank < rightRank ? left : right;
	return left.createdAt <= right.createdAt ? left : right;
}
