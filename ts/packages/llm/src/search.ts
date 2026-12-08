/**
 * 搜索编排（2026-11-07 单一 DeepSeek；2026-11-12 多供应商）。
 *
 * 配置在 `search-config.ts`，单源请求/回包在 `search-vendors.ts`。
 * 本文件只做三件事：
 *   1. 「有没有可用的搜索」= `web_search` 工具能不能真查（未配源返回引导错误）；
 *   2. 按配置顺序问源，失败 / 零命中就试下一个，第一个有结果的说了算；
 *   3. 把稳定枚举错误交给 `web_search` 工具与设置页。
 *
 * 纪律（沿用 2026-11-07）：
 *   - 没配时返回 `search_not_configured`，**不许返回假结果、不许空转**；
 *   - 日志最多记 query 字数、源 id、结果条数，绝不打印 key / URL / 响应体；
 *   - 上游报错的 message 只写状态码或稳定说明，不带上游返回原文。
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
	callSearchVendor,
	type SearchErrorCode,
	type SearchHit,
	type SearchVendor,
	type VendorCallResult,
} from "./search-vendors.ts";
import {
	searchConfigPath,
	searchSourceStates,
	usableSearchSources,
	type SearchSourceState,
} from "./search-config.ts";

export type { SearchHit } from "./search-vendors.ts";
export { SEARCH_VENDORS, searchVendorOf } from "./search-vendors.ts";

/**
 * 单次源调用记录（审计用，additive）。
 *
 * `retried=true` 表示**同一个源**因暂时性故障被重试过一次（本记录聚合两跳的结果与耗时）；
 * `ok` / `hits` / `error` 是重试后**最终**那一跳的结论。
 */
export interface SearchAttempt {
	vendor: string;
	ok: boolean;
	hits: number;
	error?: string;
	retried: boolean;
	elapsed_ms: number;
}

export type SearchResult =
	| { ok: true; hits: SearchHit[]; attempts: SearchAttempt[]; vendor?: string }
	| {
			ok: false;
			error: "search_not_configured" | SearchErrorCode;
			message: string;
			attempts: SearchAttempt[];
	  };

const DEFAULT_COUNT = 5;
const MAX_COUNT = 10;
/** 暂时性故障（超时 / 网络 / 5xx）同源重试前的等待 */
const RETRY_DELAY_MS = 300;
/** 有整次预算时，剩余不足这个数就不重试，避免把预算耗光 */
const RETRY_MIN_BUDGET_MS = 500;

export const NOT_CONFIGURED_MESSAGE =
	"搜索还没配置：去 设置 → 模型 → 搜索 添加一个搜索源。";

/** 搜索 key 的 env 变量名（只回变量名，给设置页 / 文档展示用，绝不回值）。 */
export function searchKeyEnv(): string {
	return searchSourceStates()[0]?.keyEnv ?? "DEEPSEEK_SEARCH_API_KEY";
}

/** 搜索是否可用：任一源「该有 key 的有 key、该有地址的有地址」。 */
export function searchConfigured(): boolean {
	return usableSearchSources().length > 0;
}

/** 把 count 收敛到 1..10；非数字 / 缺省走默认 5。 */
function normalizeCount(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_COUNT;
	return Math.min(MAX_COUNT, Math.max(1, Math.floor(value)));
}

async function askSource(
	source: SearchSourceState,
	query: string,
	count: number,
	remainingMs?: number,
): Promise<VendorCallResult> {
	const key = process.env[source.keyEnv]?.trim() ?? "";
	return callSearchVendor({
		vendor: source.vendorInfo,
		baseUrl: source.baseUrl,
		key,
		query,
		count,
		...(remainingMs === undefined ? {} : { timeoutMs: remainingMs }),
	});
}

/** 整次调用预算（2026-11-24 M1）：policy.tools.web_search.timeoutMs；不传 = 旧的每源 20s。 */
export interface WebSearchOptions {
	timeoutMs?: number;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SourceRun {
	vendor: string;
	result: VendorCallResult;
	retried: boolean;
	elapsedMs: number;
}

/**
 * 问一个源：暂时性故障（`retryable === true`）时**同源重试一次**再交给编排层决定是否换源。
 *
 * 有整次预算时，重试前剩余不足 `RETRY_MIN_BUDGET_MS` 就放弃重试；即使已经开始等 300ms，
 * 等待期间预算耗尽也不再发第二跳。永久性错误（4xx / 形状异常 / 云厂商 200 内错误）不重试。
 */
async function runSource(
	source: SearchSourceState,
	query: string,
	count: number,
	remainingMs: number | undefined,
	deadlineAt: number | null,
): Promise<SourceRun> {
	const startedAt = Date.now();
	let result = await askSource(source, query, count, remainingMs);
	let retried = false;
	if (!result.ok && result.retryable === true) {
		const budgetLeft = deadlineAt === null ? null : deadlineAt - Date.now();
		if (budgetLeft === null || budgetLeft >= RETRY_MIN_BUDGET_MS) {
			await sleep(RETRY_DELAY_MS);
			const retryRemaining = deadlineAt === null ? undefined : deadlineAt - Date.now();
			if (deadlineAt === null || (retryRemaining !== undefined && retryRemaining > 0)) {
				retried = true;
				result = await askSource(source, query, count, retryRemaining);
			}
		}
	}
	return { vendor: source.vendor, result, retried, elapsedMs: Date.now() - startedAt };
}

function attemptOf(run: SourceRun): SearchAttempt {
	const { result } = run;
	return {
		vendor: run.vendor,
		ok: result.ok,
		hits: result.ok ? result.hits.length : 0,
		...(result.ok ? {} : { error: result.error }),
		retried: run.retried,
		elapsed_ms: run.elapsedMs,
	};
}

/** 审计关掉时不算路径；`SEARCH_AUDIT=off`（大小写不敏感） */
function auditDisabled(): boolean {
	return (process.env.SEARCH_AUDIT ?? "").trim().toLowerCase() === "off";
}

function auditPath(): string {
	const override = process.env.SEARCH_AUDIT_PATH?.trim();
	return override || `${searchConfigPath()}.audit.jsonl`;
}

let auditWarned = false;

/**
 * 每次搜索结束写一行 JSONL 审计：只记时间、结论、源、条数、错误枚举与逐源尝试。
 * **绝不写 query / URL / key / 正文**（与日志纪律一致）。写失败只告警一次，不影响搜索。
 */
function writeAudit(result: SearchResult): void {
	if (auditDisabled()) return;
	const record: Record<string, unknown> = {
		at: new Date().toISOString(),
		ok: result.ok,
		hits: result.ok ? result.hits.length : 0,
		attempts: result.attempts,
	};
	if (result.ok) {
		if (result.vendor) record.vendor = result.vendor;
	} else {
		record.error = result.error;
	}
	try {
		const path = auditPath();
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
	} catch (error) {
		if (!auditWarned) {
			auditWarned = true;
			console.warn(
				`[search] 审计写入失败（不影响搜索）: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

function complete(result: SearchResult): SearchResult {
	writeAudit(result);
	return result;
}

/**
 * 查一次公开网络资料：按配置顺序试源。
 *
 * 返回结构化结果而不是抛错：调用方（web_search 工具 / 研究回合）要把
 * "没配搜索" 这种可引导的状态原样交给模型，让模型去提示用户配置。
 *
 * 2026-11-24：`options.timeoutMs` = **整次调用**的总预算（墙钟）。每到一源先算剩余，
 * 单源请求的 `AbortSignal` 取 `min(20s, 剩余)`；预算耗尽返回稳定 `timeout` 错误。
 * 不传 = 与改动前逐字节同形（每源 20s、无总预算）。
 */
export async function webSearch(
	query: string,
	count?: number,
	options: WebSearchOptions = {},
): Promise<SearchResult> {
	const attempts: SearchAttempt[] = [];
	const keyword = query.trim();
	if (!keyword) {
		return complete({ ok: false, error: "bad_response", message: "query 不能为空", attempts });
	}
	const limit = normalizeCount(count);
	const sources = usableSearchSources();
	if (!sources.length) {
		return complete({
			ok: false,
			error: "search_not_configured",
			message: NOT_CONFIGURED_MESSAGE,
			attempts,
		});
	}

	const budgetMs =
		typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? Math.round(options.timeoutMs)
			: null;
	const deadlineAt = budgetMs === null ? null : Date.now() + budgetMs;

	let sawEmpty = false;
	let timedOut = false;
	let lastFailure: { ok: false; error: SearchErrorCode; message: string } | null = null;
	for (const source of sources) {
		let remainingMs: number | undefined;
		if (deadlineAt !== null) {
			remainingMs = deadlineAt - Date.now();
			if (remainingMs <= 0) {
				timedOut = true;
				break;
			}
		}
		const run = await runSource(source, keyword, limit, remainingMs, deadlineAt);
		attempts.push(attemptOf(run));
		const result = run.result;
		if (result.ok) {
			// 只记条数 / 字数 / 源 id，不记 query 原文与 URL（2026-11-07 日志纪律）。
			console.log(`[search] vendor=${source.vendor} q=${keyword.length}字 hits=${result.hits.length}`);
			if (result.hits.length > 0) {
				return complete({ ok: true, hits: result.hits, attempts, vendor: source.vendor });
			}
			sawEmpty = true;
			continue;
		}
		if (result.error === "timeout") timedOut = true;
		lastFailure = result;
		console.warn(
			`[search] vendor=${source.vendor} error=${result.error}${run.retried ? " retried" : ""}`,
		);
	}
	// 有一次真超时就不再把它当「合法空结果」：很可能只是没等够。
	if (timedOut) {
		return complete({
			ok: false,
			error: "timeout",
			message: `搜索超时（${Math.round((budgetMs ?? 0) / 1000)}s）：没有拿到结果，可以换更短的关键词再试一次。`,
			attempts,
		});
	}
	// 所有源都合法答了但都没命中：这不是错误，如实回空。
	if (sawEmpty) return complete({ ok: true, hits: [], attempts });
	return complete(
		lastFailure
			? { ok: false, error: lastFailure.error, message: lastFailure.message, attempts }
			: { ok: false, error: "search_not_configured", message: NOT_CONFIGURED_MESSAGE, attempts },
	);
}

/**
 * 连接测试：指定源就测它，不指定就测第一个可用源。
 * 与 webSearch 共用适配层；UI 的「测试」按钮走这里，不污染正式搜索的回退顺序。
 */
export async function testSearchVendor(vendorId?: string): Promise<SearchResult> {
	const states = searchSourceStates();
	const source = vendorId
		? states.find((state) => state.vendor === vendorId) ?? null
		: states.find((state) => state.usable) ?? null;
	if (!source) {
		return {
			ok: false,
			error: "search_not_configured",
			message: NOT_CONFIGURED_MESSAGE,
			attempts: [],
		};
	}
	if (!source.usable) {
		const missing = source.vendorInfo.needsUrl && !source.baseUrl ? "地址" : "Key";
		return {
			ok: false,
			error: "search_not_configured",
			message: `${source.vendorInfo.name} 还缺${missing}。`,
			attempts: [],
		};
	}
	const startedAt = Date.now();
	const result = await askSource(source, "连接测试", 1);
	const attempt = attemptOf({
		vendor: source.vendor,
		result,
		retried: false,
		elapsedMs: Date.now() - startedAt,
	});
	if (result.ok) return { ok: true, hits: result.hits, attempts: [attempt] };
	return { ok: false, error: result.error, message: result.message, attempts: [attempt] };
}

/** 工具层注入的形状：测试可替换实现，生产用上面的真函数。 */
export interface SearchModule {
	searchConfigured: () => boolean;
	searchKeyEnv: () => string;
	webSearch: (query: string, count?: number, options?: WebSearchOptions) => Promise<SearchResult>;
}

export const searchModule: SearchModule = {
	searchConfigured,
	searchKeyEnv,
	webSearch,
};

/** 给设置页的源状态（不含任何 key 值）。 */
export function searchSourceSummary(): Array<{
	vendor: string;
	name: string;
	keyEnv: string;
	hasKey: boolean;
	baseUrl: string;
	usable: boolean;
	keyOptional: boolean;
	needsUrl: boolean;
	keyUrl: string;
	note: string;
}> {
	return searchSourceStates().map((state) => ({
		vendor: state.vendor,
		name: state.vendorInfo.name,
		keyEnv: state.keyEnv,
		hasKey: state.hasKey,
		baseUrl: state.baseUrl,
		usable: state.usable,
		keyOptional: state.vendorInfo.keyOptional === true,
		needsUrl: state.vendorInfo.needsUrl === true,
		keyUrl: state.vendorInfo.keyUrl,
		note: state.vendorInfo.note ?? "",
	}));
}

export type { SearchVendor };
