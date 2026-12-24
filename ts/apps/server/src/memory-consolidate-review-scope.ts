/**
 * memory-consolidate-review-scope
 *
 * 2026-11-14 从 memory-consolidate.ts 的 L343–L656 整段切出；正文原文搬运，未改一行实现。
 * 内含：reviewScope / ApplyResult / applyProposal / MAX_IMPORT_ITEMS …
 */

import { memoryEngine } from "@lifediary/agent/agent/assist.ts";
import { supersedeMemory } from "@lifediary/agent/agent/session.ts";
import { projectsStore } from "@lifediary/agent/projects.ts";
import { CONSOLIDATE_PROMPT, MAX_REVIEW_RECORDS, generateReview, parseProposalJson, proposalsPath, readPending, renderReviewInput, reviewModelAvailable, scopeOf, sideOf, validTargetScope, writePending } from "./memory-consolidate-parse-proposal-json.ts";
import type { ConsolidateProposal, PendingEntry, ReviewGenerator, ReviewResult } from "./memory-consolidate-parse-proposal-json.ts";

export async function reviewScope(
	scope: string,
	options: { generate?: ReviewGenerator } = {},
): Promise<ReviewResult> {
	if (!memoryEngine) {
		return { ok: false, status: 404, error: "memory_disabled", message: "记忆未启用（MEMORY_ENABLED=false）" };
	}
	if (!validTargetScope(scope)) {
		return { ok: false, status: 400, error: "bad_request", message: "scope 只能是 global 或 partner:<id>" };
	}

	// work 是 append-only 履历台账（2026-11-08 刀二 E2）：语义去重不作用于履历，
	// 同正文的不同单是两条历史，合并=篡改。整理建议的输入里直接剔除。
	const records = memoryEngine
		.list({ scopes: [scope], limit: MAX_REVIEW_RECORDS })
		.filter((record) => record.kind !== "work");
	const generatedAt = new Date().toISOString();
	if (records.length < 2) {
		// 一条（或零条）记忆没有"重复"可谈：不打这一枪模型，也不写待决文件。
		return { ok: true, scope, total: records.length, generatedAt, proposals: [] };
	}

	const generate = options.generate ?? (reviewModelAvailable() ? generateReview : null);
	if (!generate) {
		return {
			ok: false,
			status: 503,
			error: "llm_not_configured",
			message: "当前没有可用模型（未配置 LLM_API_KEY 或 LLM_PROVIDER=faux）",
		};
	}

	const started = Date.now();
	let raw: string | null = null;
	try {
		raw = await generate({ system: CONSOLIDATE_PROMPT, user: renderReviewInput(records) });
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`[memory] 整理建议调用异常: ${detail.slice(0, 200)}`);
		raw = null;
	}
	if (!raw) {
		return { ok: false, status: 502, error: "llm_failed", message: "模型调用失败或超时，请稍后重试" };
	}

	const drafts = parseProposalJson(raw);
	if (!drafts) {
		return { ok: false, status: 502, error: "llm_failed", message: "模型输出不是可解析的建议 JSON" };
	}

	// 按清单复核 id：模型编造的 id 一律丢掉（宁可少建议，不可指向不存在的记录）。
	const byId = new Map(records.map((record) => [record.id, record]));

	// 落盘不覆盖（2026-12-24）：新一轮建议只替换已失效的旧 pending；两条记录都仍在 active 的
	// 旧建议保留，避免模型这轮返回空就把上一轮还有效的建议清掉。其它 scope 的条目不动。
	//
	// 同一对记录只留一张卡（2026-12-24 修）：以前先解析新建议、后读旧建议，`seen` 里没有旧对，
	// 于是每晚整理都会把同一对再追加一张——12-24 实测 global 28 条待决里只有 13 对。
	// 现在先把上一轮仍然有效的读出来（两个方向算同一对，只留最后一条），再解析新建议。
	const path = proposalsPath();
	const pending = readPending(path);
	const previous = pending[scope]?.proposals ?? [];
	const pairKey = (keepId: string, dropId: string): string => `${keepId}\u0000${dropId}`;
	const retained: ConsolidateProposal[] = [];
	const retainedPairs = new Set<string>();
	for (let index = previous.length - 1; index >= 0; index -= 1) {
		const old = previous[index];
		const keep = byId.get(old.keepId);
		const drop = byId.get(old.dropId);
		if (!keep || !drop || keep.id === drop.id) continue;
		const unordered = [old.keepId, old.dropId].sort().join("\u0000");
		if (retainedPairs.has(unordered)) continue;
		retainedPairs.add(unordered);
		retained.unshift(old);
	}
	const seen = new Set<string>();
	for (const old of retained) {
		seen.add(pairKey(old.keepId, old.dropId));
		seen.add(pairKey(old.dropId, old.keepId));
	}

	const proposals: ConsolidateProposal[] = [];
	for (const draft of drafts) {
		const keep = byId.get(draft.keepId);
		const drop = byId.get(draft.dropId);
		if (!keep || !drop || keep.id === drop.id) continue;
		const key = pairKey(keep.id, drop.id);
		// 已挂起的一对（哪怕方向相反）不再出第二张卡：人还没点，就不该又冒一张反过来的。
		if (seen.has(key)) continue;
		seen.add(key);
		seen.add(pairKey(drop.id, keep.id));
		proposals.push({
			keepId: keep.id,
			dropId: drop.id,
			reason: draft.reason,
			keep: sideOf(keep),
			drop: sideOf(drop),
		});
	}

	// 证据引文已退役（2026-11-17，方案 docs/设计方案/2026-11-17-整理建议证据引文退役.md）：
	// 原子化后 drop 端正文与对话原话不再逐字对应，逐字反查条条落空；不再扫跨会话记录。

	const mergedProposals = [...retained, ...proposals];
	pending[scope] = {
		generatedAt,
		proposals: mergedProposals.map((proposal) => ({
			keepId: proposal.keepId,
			dropId: proposal.dropId,
			reason: proposal.reason,
			keep: proposal.keep,
			drop: proposal.drop,
		})),
	};
	writePending(path, pending);

	// 只记条数 / 耗时，不记正文（D8）
	console.log(
		`[memory] 整理建议 scope=${scope} 输入=${records.length} 建议=${proposals.length} ${Date.now() - started}ms`,
	);

	return { ok: true, scope, total: records.length, generatedAt, proposals };
}

export type ApplyResult =
	| { ok: true; scope: string; keepId: string; dropId: string; alreadyApplied: boolean }
	| { ok: false; status: number; error: string; message: string };

export function applyProposal(scope: string, keepId: string, dropId: string): ApplyResult {
	if (!memoryEngine) {
		return { ok: false, status: 404, error: "memory_disabled", message: "记忆未启用（MEMORY_ENABLED=false）" };
	}
	if (!validTargetScope(scope)) {
		return { ok: false, status: 400, error: "bad_request", message: "scope 只能是 global 或 partner:<id>" };
	}
	if (!keepId || !dropId || keepId === dropId) {
		return { ok: false, status: 400, error: "bad_request", message: "需要两个不同的记忆 id" };
	}

	const keep = memoryEngine.getRecord(keepId);
	const drop = memoryEngine.getRecord(dropId);
	if (!keep || !drop || keep.scope !== scope || drop.scope !== scope) {
		return { ok: false, status: 404, error: "not_found", message: "记忆不存在，或不属于这个 scope" };
	}
	// 防御：整理建议的输入已剔除 work，但人手工把 work id 传进来也不能合并履历。
	if (keep.kind === "work" || drop.kind === "work") {
		return { ok: false, status: 400, error: "bad_request", message: "工作履历不参与整理（append-only）" };
	}
	if (drop.supersededBy === keepId) {
		return { ok: true, scope, keepId, dropId, alreadyApplied: true };
	}
	if (drop.supersededBy) {
		return { ok: false, status: 400, error: "already_superseded", message: "这条记忆已经被别的记录取代了" };
	}
	if (keep.supersededBy) {
		return { ok: false, status: 400, error: "bad_request", message: "保留的那条已经被取代了，不能再收编别的记录" };
	}

	if (!supersedeMemory(dropId, keepId)) {
		return { ok: false, status: 404, error: "not_found", message: "记忆不存在" };
	}

	// 应用过的建议从**内存结果**里摘掉，页面不必等下一轮 state 才消失。
	forgetProposalInMemory(scope, keepId, dropId);

	// 应用过的建议从待决文件里摘掉：刷新页面再点"整理"不会重复弹同一张卡。
	// 失败不挡主流程（建议是易失的，取代已经落库）。
	try {
		const path = proposalsPath();
		const pending = readPending(path);
		const entry = pending[scope];
		if (entry) {
			entry.proposals = entry.proposals.filter(
				(item) => !(item.keepId === keepId && item.dropId === dropId),
			);
			writePending(path, pending);
		}
	} catch (error) {
		console.warn(
			`[memory] 待决建议清理失败: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	return { ok: true, scope, keepId, dropId, alreadyApplied: false };
}

export interface ApplyAllResult {
	ok: true;
	scope: string;
	total: number;
	applied: number;
	skipped: number;
	failed: Array<{ keepId: string; dropId: string; error: string; message: string }>;
	remaining: number;
}

/**
 * 一键应用一个 scope 下全部待决整理建议（2026-12-23 用户拍板）：
 * 逐条走同一个 applyProposal（只做 supersede，旧条保留可追溯；失败不挡其余条）。
 * 已应用过（drop 已指向 keep）计入 skipped 并顺手从待决里摘除；失败条目留在待决里等重试。
 */
export function applyAllProposals(
	scope: string,
): ApplyAllResult | { ok: false; status: number; error: string; message: string } {
	if (!memoryEngine) {
		return { ok: false, status: 404, error: "memory_disabled", message: "记忆未启用（MEMORY_ENABLED=false）" };
	}
	if (!validTargetScope(scope)) {
		return { ok: false, status: 400, error: "bad_request", message: "scope 只能是 global 或 partner:<id>" };
	}
	const entry = readPendingProposals(scope);
	const proposals = entry?.proposals ?? [];
	let applied = 0;
	let skipped = 0;
	const failed: ApplyAllResult["failed"] = [];
	for (const proposal of proposals) {
		const result = applyProposal(scope, proposal.keepId, proposal.dropId);
		if (result.ok) {
			if (result.alreadyApplied) skipped += 1;
			else applied += 1;
			continue;
		}
		failed.push({ keepId: proposal.keepId, dropId: proposal.dropId, error: result.error, message: result.message });
	}
	// alreadyApplied 在 applyProposal 里提前返回、不会自己从待决里摘掉：这里统一清一次。
	try {
		const path = proposalsPath();
		const pending = readPending(path);
		const current = pending[scope];
		if (current) {
			const before = current.proposals.length;
			current.proposals = current.proposals.filter((item) => {
				const drop = memoryEngine!.getRecord(item.dropId);
				return !(drop && drop.supersededBy === item.keepId);
			});
			if (current.proposals.length !== before) writePending(path, pending);
		}
	} catch (error) {
		console.warn(`[memory] 待决建议清理失败: ${error instanceof Error ? error.message : String(error)}`);
	}
	return { ok: true, scope, total: proposals.length, applied, skipped, failed, remaining: pendingProposalCount(scope) };
}

export const MAX_IMPORT_ITEMS = 5000;

export type ImportResult =
	| { ok: true; scope: string; added: number; skipped: number; total: number }
	| { ok: false; status: number; error: string; message: string };

export function importMemory(
	scope: string,
	items: unknown,
	options: { dedupeScopes?: string[] } = {},
): ImportResult {
	if (!memoryEngine) {
		return { ok: false, status: 404, error: "memory_disabled", message: "记忆未启用（MEMORY_ENABLED=false）" };
	}
	const parsedScope = validTargetScope(scope) ? scopeOf(scope) : null;
	if (!parsedScope) {
		return { ok: false, status: 400, error: "bad_request", message: "scope 只能是 global、partner:<id> 或 project:<uuid>" };
	}
	// 项目 scope 的 uuid 必须是登记项目（2026-11-15 项目记忆方案）：不认识的项目 400，
	// 防止拼写错误造出一批永远召不回的孤儿记录。
	if (parsedScope.type === "project") {
		const known = projectsStore()
			.listProjects(true)
			.some((project) => project.id === parsedScope.id);
		if (!known) {
			return { ok: false, status: 400, error: "bad_request", message: "project:<uuid> 不是登记的项目" };
		}
	}
	if (!Array.isArray(items)) {
		return { ok: false, status: 400, error: "bad_request", message: "items 必须是数组" };
	}
	if (items.length > MAX_IMPORT_ITEMS) {
		return {
			ok: false,
			status: 400,
			error: "too_many_items",
			message: `单次最多导入 ${MAX_IMPORT_ITEMS} 条，请拆成多份`,
		};
	}

	const entries = items.map((item) => {
		const row = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
		const doc =
			row.document && typeof row.document === "object"
				? (row.document as Record<string, unknown>)
				: null;
		return {
			text: typeof row.text === "string" ? row.text : "",
			...(typeof row.kind === "string" ? { kind: row.kind } : {}),
			...(typeof row.createdAt === "string" ? { createdAt: row.createdAt } : {}),
			...(typeof row.importance === "number" ? { importance: row.importance } : {}),
			// 来源记名（2026-11-15）：来源导入传 import:<sourceId>，外部导入区按它分组
			...(typeof row.source === "string" ? { source: row.source } : {}),
			// 原子化（2026-11-16）：摘要 + 原文档案 + 逐字引文
			...(typeof row.docId === "string" ? { docId: row.docId } : {}),
			...(typeof row.quote === "string" ? { quote: row.quote } : {}),
			...(typeof row.quoteStart === "number" ? { quoteStart: row.quoteStart } : {}),
			...(typeof row.quoteEnd === "number" ? { quoteEnd: row.quoteEnd } : {}),
			...(doc && typeof doc.content === "string"
				? {
						document: {
							...(typeof doc.title === "string" ? { title: doc.title } : {}),
							content: doc.content,
							...(typeof doc.sourceRef === "string" ? { sourceRef: doc.sourceRef } : {}),
							...(typeof doc.sha256 === "string" ? { sha256: doc.sha256 } : {}),
						},
					}
				: {}),
		};
	});

	const result = memoryEngine.importItems({
		scope: parsedScope,
		items: entries,
		...(options.dedupeScopes?.length ? { dedupeScopes: options.dedupeScopes } : {}),
	});
	// 只记条数（D8）
	console.log(
		`[memory] 导入 scope=${scope} 新增=${result.added.length} 跳过=${result.skipped} 共=${result.total}`,
	);
	return {
		ok: true,
		scope,
		added: result.added.length,
		skipped: result.skipped,
		total: result.total,
	};
}

export function pendingProposalCount(scope: string): number {
	return readPending(proposalsPath())[scope]?.proposals.length ?? 0;
}

export function readPendingProposals(scope: string): PendingEntry | null {
	const entry = readPending(proposalsPath())[scope];
	if (!entry) return null;
	return { generatedAt: entry.generatedAt, proposals: entry.proposals };
}

interface ActiveReview {
	startedAt: string;
	promise: Promise<ReviewResult>;
}

interface LastReview {
	generatedAt: string;
	proposals: ConsolidateProposal[];
}

export interface ReviewState {
	scope: string;
	running: boolean;
	startedAt: string | null;
	generatedAt: string | null;
	proposals: ConsolidateProposal[];
	/** live = 本次进程结果；pending = 从待决文件读回；none = 没有。 */
	source: "live" | "pending" | "none";
	error: { at: string; error: string; message: string } | null;
}

const activeReviews = new Map<string, ActiveReview>();

const lastResults = new Map<string, LastReview>();

const lastErrors = new Map<string, { at: string; error: string; message: string }>();

function forgetProposalInMemory(scope: string, keepId: string, dropId: string): boolean {
	const last = lastResults.get(scope);
	if (!last) return false;
	const before = last.proposals.length;
	last.proposals = last.proposals.filter(
		(item) => !(item.keepId === keepId && item.dropId === dropId),
	);
	return last.proposals.length !== before;
}

export interface StartReviewOptions {
	generate?: ReviewGenerator;
	/** 成功后跑一次确定性审计（API 层注入，避免本模块 import pass 造成层次反转）。 */
	onSuccess?: (result: Extract<ReviewResult, { ok: true }>) => void;
}

export interface ReviewJobHandle {
	running: true;
	alreadyRunning: boolean;
	startedAt: string;
	promise: Promise<ReviewResult> | null;
}

export { activeReviews, forgetProposalInMemory, lastErrors, lastResults };
export type { ActiveReview, LastReview };
