/**
 * 对话错误自愈（2026-12-06，路径阶段 1.2）。
 *
 * 为什么落到**模型调用层**而不是对话轮次层：`chatStream` 拿到 `unanswered` 时，
 * 这一轮的 user 输入与失败 assistant 条目已经落盘（`generation.js` 的
 * `endFailedRun`）；在那一层"重试该轮"只能重新 submit，必然重复落盘。
 * 模型调用层重试的是**同一条请求**：不写 user / assistant 条目、不重放工具，
 * 天然满足"同一轮重试、不重复落盘"。
 *
 * 与 pi-durable 内置重试的关系（2026-12-06 实读 `pi-durable/dist/harness` 1.4.0）：
 *   - 内核 `GenerationTask` / `CompactionTask` 自带指数退避重试（默认 3 次 / 2s 起步），
 *     覆盖 rate limit、timeout、network、5xx、流截断；`classify()` 里还有一次
 *     context overflow 自动压缩后重发。
 *   - 那份重试没有抖动、没有单项开关、没有 event_log 留痕，且我们再加一层会变成 3+3 次。
 *     所以 `reliability.ts` 显式 `retry.enabled=false` 关掉内核 generation/compaction 重试，
 *     统一由本模块做；**判定口径复用内核同一份 `isRetryableAssistantError()`**，
 *     覆盖不缩水。context overflow 的内置"压缩一次再重发"保留（压缩不是模型调用重试）。
 *
 * 四件（路径 1.2 要求）：
 *   1. `rate_limited` → 指数退避 + ±20% 抖动，最多 3 次重试；
 *   2. `context_overflow` → 交给内核阻塞压缩一次再重发；压完仍超长由内核报错；
 *   3. 空完成 / 流截断 → 同一请求重试一次；
 *   4. 工具 schema 被上游拒 → 从本次请求的 tool 声明里摘掉该工具重试一次。
 *
 * 硬规则：本轮**已经执行过写工具**（`WRITE_TOOLS`）→ 不自动重试，直接失败结算。
 * 写工具记账在 `lifecycle-harness.ts` 的 beforeTool（与事件表写工具起点同一次判断）。
 *
 * 开关（默认开，值 `0` / `false` / `off` 关闭）：
 *   `CHAT_RETRY`（总闸）/ `CHAT_RETRY_RATE_LIMIT` / `CHAT_RETRY_CONTEXT` /
 *   `CHAT_RETRY_EMPTY` / `CHAT_RETRY_TOOL_SCHEMA`；`CHAT_RETRY_BASE_MS` 默认 800。
 */

import {
	createAssistantMessageEventStream,
	getCurrentTools,
	isContextOverflow,
	isRetryableAssistantError,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	type DeferredFetchOptions,
	type DeferredHandle,
	type Model,
	type Models,
	type SimpleStreamOptions,
	type StreamOptions,
	type Usage,
} from "@earendil-works/pi-ai";
import { describeStreamError } from "@lifediary/llm";
import { firstStackFrame } from "./agent/error-log.ts";
import { emitEvent } from "./agent-tools-port.ts";
import { readCompactionConfig } from "./compaction-settings.ts";

type Env = Record<string, string | undefined>;

export const DEFAULT_CHAT_RETRY_BASE_MS = 800;
export const MAX_RATE_LIMIT_RETRIES = 3;
/** 退避上限：再长就该让人看见错误卡，而不是后台闷等 */
export const CHAT_RETRY_MAX_DELAY_MS = 60_000;
/** 抖动幅度：±20%（`random()` 0..1 → 0.8..1.2） */
export const CHAT_RETRY_JITTER = 0.2;

export type RetryAction = "retry" | "compact_then_retry" | "drop_tool_then_retry" | "fail";

export type RetryCategory =
	| "rate_limited"
	| "context_overflow"
	| "empty_completion"
	| "stream_truncated"
	| "tool_schema"
	| "timeout"
	| "network"
	| "transient"
	| "auth"
	| "aborted"
	| "model_error"
	/** 本地会话库写入冲突（2026-12-07）：恒不重试 */
	| "storage_conflict";

export interface RetryDecision {
	action: RetryAction;
	category: RetryCategory;
	/** 这个类别最多允许几次重试；`fail` 为 0 */
	maxRetries: number;
	/** 下一次尝试前等多久（毫秒）；只有 `retry` / `drop_tool_then_retry` 有 */
	delayMs?: number;
	/** 要摘掉的工具名（上游错误文本里解析到的、且确实在本请求的 tool 声明里） */
	dropToolName?: string;
}

export interface RetryPolicyState {
	/** 每个类别已经重试过几次 */
	used: Partial<Record<RetryCategory, number>>;
	/** 这个 run 已经因为超长触发过几次压缩（内核每次 generation 只压一次，这里只做留痕判断） */
	overflowSeen: number;
	/** 这个 run 已经摘掉的工具（只摘一次；不同工具也按"已摘过"处理） */
	droppedTools: string[];
}

export function newRetryPolicyState(): RetryPolicyState {
	return { used: {}, overflowSeen: 0, droppedTools: [] };
}

function offValue(raw: string | undefined): boolean {
	const value = (raw ?? "").trim().toLowerCase();
	return value === "0" || value === "false" || value === "off";
}

/** `CHAT_RETRY`：默认开；显式 0 / false / off 才关。 */
export function chatRetryEnabled(env: Env = process.env): boolean {
	return !offValue(env.CHAT_RETRY);
}

function categorySwitch(category: RetryCategory): string | null {
	switch (category) {
		case "rate_limited":
			return "CHAT_RETRY_RATE_LIMIT";
		case "context_overflow":
			return "CHAT_RETRY_CONTEXT";
		case "empty_completion":
		case "stream_truncated":
			return "CHAT_RETRY_EMPTY";
		case "tool_schema":
			return "CHAT_RETRY_TOOL_SCHEMA";
		default:
			return null;
	}
}

/** 单项开关：没配 = 跟随总闸；显式 0 / false / off 才关。 */
export function chatRetryKindEnabled(category: RetryCategory, env: Env = process.env): boolean {
	if (!chatRetryEnabled(env)) return false;
	const key = categorySwitch(category);
	if (!key) return true;
	return !offValue(env[key]);
}

/** `CHAT_RETRY_BASE_MS`：正整数才认，否则 800；夹在 1..60000。 */
export function chatRetryBaseDelayMs(env: Env = process.env): number {
	const raw = (env.CHAT_RETRY_BASE_MS ?? "").trim();
	const value = Number(raw);
	if (!raw || !Number.isInteger(value) || value <= 0) return DEFAULT_CHAT_RETRY_BASE_MS;
	return Math.min(value, CHAT_RETRY_MAX_DELAY_MS);
}

/**
 * 第 `attempt` 次重试的等待时间：`base * 2^(attempt-1)`，再乘 `1 ± 20%` 抖动，封顶 60s。
 * `random` 可注入（测试钉住抖动边界）；生产用 `Math.random`。
 */
export function backoffDelayMs(
	attempt: number,
	baseMs: number = DEFAULT_CHAT_RETRY_BASE_MS,
	random: () => number = Math.random,
): number {
	const step = Math.max(0, Math.floor(attempt) - 1);
	const exponential = baseMs * 2 ** step;
	const safe = Number.isSafeInteger(exponential) ? exponential : Number.MAX_SAFE_INTEGER;
	const r = Math.min(1, Math.max(0, random()));
	const jittered = safe * (1 + CHAT_RETRY_JITTER * (2 * r - 1));
	return Math.min(Math.round(jittered), CHAT_RETRY_MAX_DELAY_MS);
}

/** 上游错误文本里像"工具 schema 被拒"的标志。仅作前置条件，名字还要单独解析。 */
const TOOL_SCHEMA_REJECTION =
	/(invalid[_\s-]*(?:json[_\s-]*)?schema|schema[_\s-]*(?:validation|invalid)|invalid[_\s-]*(?:tool|function)|tool[_\s-]*(?:schema|definition)|function[_\s-]*(?:schema|definition)|input_schema|additionalproperties)/i;

/** 流被上游截断（半路断连 / 提前结束）的措辞，命中才按"截断重试一次"处理。 */
const STREAM_TRUNCATED =
	/(stream (?:was )?(?:interrupted|disconnected|ended)|ended without|stream ended before|premature (?:close|end)|socket hang up|other side closed|http\/?2 stream failed|terminated)/i;

/**
 * 从上游错误文本里解析被拒的工具名。解析不出就返回 null（调用方按 fail 处理，不猜）。
 * 只认"名字写在引号里 / `function xxx`"这一类；`tools[0].function.parameters` 这种
 * 只有下标的，名字不可靠，刻意不认。
 */
function parseRejectedToolName(raw: string): string | null {
	const patterns = [
		/invalid[_\s-]*(?:json[_\s-]*)?schema[^\n]{0,60}?(?:for|of)?\s*(?:function|tool)\s*['"`]([^'"`\n]{1,120})['"`]/i,
		/(?:function|tool)\s*['"`]([^'"`\n]{1,120})['"`][^\n]{0,140}?(?:invalid|schema|parameters)/i,
		/(?:function|tool)\s+(?:named\s+)?([A-Za-z0-9_.:-]{1,120})[^\n]{0,140}?(?:invalid|schema|parameters)/i,
		/(?:tools|functions)\[\d+\][^\n]{0,140}?name[^\n]{0,40}?['"`]([^'"`\n]{1,120})['"`]/i,
	];
	for (const pattern of patterns) {
		const match = pattern.exec(raw);
		const name = match?.[1]?.trim();
		if (!name) continue;
		// 名字像句子里的普通词（schema / parameters / function）就不算
		if (/^(?:schema|parameters?|function|tool|tools|invalid|true|false)$/i.test(name)) continue;
		return name;
	}
	return null;
}

/** 把 `detail`（上游原文或 JsonValue）变成可分类的文本。 */
function detailText(detail: unknown): string {
	if (typeof detail === "string") return detail;
	if (detail === undefined || detail === null) return "";
	try {
		return JSON.stringify(detail) ?? String(detail);
	} catch {
		return String(detail);
	}
}

/** 用最小 AssistantMessage 形状复用 pi-ai 的内核判定（分类函数是纯的，只看 stopReason/errorMessage）。 */
function shapedError(text: string): AssistantMessage {
	return { stopReason: "error", errorMessage: text } as unknown as AssistantMessage;
}

/**
 * 纯分类：`reason` + `detail` → 该做什么。
 *
 * - `reason` 取内核 `SettledSubmissionRecord.reason`（`model_error` / `no_model` / `aborted` / …）；
 *   空完成没有上游 reason，用合成值 `"empty_completion"`；
 * - `detail` 是内核记录的上游原文（`detail` 字段），只用来看类别，**不回传、不落日志**；
 * - `options.attempt` 是第几次重试（1 起），用于算 `delayMs`；
 * - `options.offeredTools` 是本次请求实际带上的工具名：解析出的名字不在里面 → 不摘。
 */
export function classifyForRetry(
	reason: string,
	detail?: unknown,
	options: {
		attempt?: number;
		baseDelayMs?: number;
		random?: () => number;
		offeredTools?: readonly string[];
	} = {},
): RetryDecision {
	const attempt = options.attempt ?? 1;
	const base = options.baseDelayMs ?? DEFAULT_CHAT_RETRY_BASE_MS;
	const delay = () => backoffDelayMs(attempt, base, options.random);

	if (reason === "aborted" || reason === "reset") {
		return { action: "fail", category: "aborted", maxRetries: 0 };
	}
	if (reason === "no_model") {
		return { action: "fail", category: "auth", maxRetries: 0 };
	}
	if (reason === "empty_completion") {
		return { action: "retry", category: "empty_completion", maxRetries: 1, delayMs: delay() };
	}
	// 没见过的 reason 不猜：按失败处理
	if (reason !== "model_error" && reason !== "") {
		return { action: "fail", category: "model_error", maxRetries: 0 };
	}

	const raw = detailText(detail);
	if (!raw) return { action: "fail", category: "model_error", maxRetries: 0 };

	// 1) 上下文超长：交给内核压缩后重发，不在这一层重试请求（语法上重试也放不进去）
	if (isContextOverflow(shapedError(raw))) {
		return { action: "compact_then_retry", category: "context_overflow", maxRetries: 1 };
	}

	// 2) 工具 schema 被拒：先解析名字，名字不可靠就不摘、直接失败
	if (TOOL_SCHEMA_REJECTION.test(raw)) {
		const name = parseRejectedToolName(raw);
		if (!name) return { action: "fail", category: "tool_schema", maxRetries: 0 };
		if (options.offeredTools && !options.offeredTools.includes(name)) {
			return { action: "fail", category: "tool_schema", maxRetries: 0 };
		}
		return {
			action: "drop_tool_then_retry",
			category: "tool_schema",
			maxRetries: 1,
			delayMs: delay(),
			dropToolName: name,
		};
	}

	// 3) 其余按展示分类器同一套关键词；是否可重试以 pi-ai 的判定为准（配额/账单不算限流）
	const code = describeStreamError("model_error", raw)?.code ?? "model_error";
	const retryable = isRetryableAssistantError(shapedError(raw));

	if (code === "rate_limited") {
		if (!retryable) return { action: "fail", category: "rate_limited", maxRetries: 0 };
		return {
			action: "retry",
			category: "rate_limited",
			maxRetries: MAX_RATE_LIMIT_RETRIES,
			delayMs: delay(),
		};
	}
	if (code === "auth") return { action: "fail", category: "auth", maxRetries: 0 };
	// 本地会话库写入冲突（2026-12-07 会话库编号冲突 D4b）：号被另一个进程占着 / 库被别的进程打开，
	// 重发同一条请求照样撞，自动重试只会把冲突再刷一遍。显式归为不重试——不交给下面的
	// pi-ai 可重试判定（原文里的编号 / pid 是裸数字，可能撞上它的状态码关键词）。
	if (code === "storage_conflict") return { action: "fail", category: "storage_conflict", maxRetries: 0 };
	if (!retryable) return { action: "fail", category: "model_error", maxRetries: 0 };

	if (code === "timeout") {
		return { action: "retry", category: "timeout", maxRetries: 1, delayMs: delay() };
	}
	if (code === "network") {
		return { action: "retry", category: "network", maxRetries: 1, delayMs: delay() };
	}
	// 流截断 / 其他瞬时错误（5xx、overloaded）：同一请求重试一次
	if (STREAM_TRUNCATED.test(raw)) {
		return { action: "retry", category: "stream_truncated", maxRetries: 1, delayMs: delay() };
	}
	return { action: "retry", category: "transient", maxRetries: 1, delayMs: delay() };
}

function failAs(category: RetryCategory): RetryDecision {
	return { action: "fail", category, maxRetries: 0 };
}

export interface DecideRetryInput {
	reason: string;
	detail?: unknown;
	state: RetryPolicyState;
	env?: Env;
	/** 本轮是否已经执行过写工具（WRITE_TOOLS） */
	wroteTool?: boolean;
	/** 本次请求实际带上的工具名 */
	offeredTools?: readonly string[];
	/** 上下文压缩是否开着（决定 overflow 是否真能"压一次再试"） */
	compactionEnabled?: boolean;
	random?: () => number;
}

/**
 * 带状态与开关的决策：分类 → 单项开关 → 幂等边界 → 次数/只摘一次 → 压缩只压一次。
 * 返回 `fail` 时也不抛错；调用方把原始错误交回内核/前端。
 */
export function decideRetry(input: DecideRetryInput): RetryDecision {
	const env = input.env ?? process.env;
	const base = chatRetryBaseDelayMs(env);
	const initial = classifyForRetry(input.reason, input.detail, {
		attempt: 1,
		baseDelayMs: base,
		random: input.random,
		offeredTools: input.offeredTools,
	});
	const category = initial.category;

	if (!chatRetryEnabled(env)) return failAs(category);
	if (!chatRetryKindEnabled(category, env)) return failAs(category);
	// 上下文超长是内核阻塞压缩 + 重发，不是"重跑有副作用的轮次"；写工具边界不拦它
	if (category !== "context_overflow" && input.wroteTool === true) return failAs(category);

	if (category === "context_overflow") {
		if (input.compactionEnabled === false) return failAs(category);
		if (input.state.overflowSeen >= 1) return failAs(category);
		return { action: "compact_then_retry", category, maxRetries: 1 };
	}

	if (category === "tool_schema") {
		const name = initial.dropToolName;
		if (!name) return failAs(category);
		// 只摘一次：这个 run 已经摘过任何一个工具，就不再摘第二个
		if (input.state.droppedTools.length > 0) return failAs(category);
		if (input.offeredTools && !input.offeredTools.includes(name)) return failAs(category);
		const used = input.state.used.tool_schema ?? 0;
		if (used >= 1) return failAs(category);
		return {
			action: "drop_tool_then_retry",
			category,
			maxRetries: 1,
			delayMs: backoffDelayMs(1, base, input.random),
			dropToolName: name,
		};
	}

	const used = input.state.used[category] ?? 0;
	if (used >= initial.maxRetries) return failAs(category);
	// 次数确定后重算 delay（第 used+1 次重试的退避）
	const decision = classifyForRetry(input.reason, input.detail, {
		attempt: used + 1,
		baseDelayMs: base,
		random: input.random,
		offeredTools: input.offeredTools,
	});
	if (decision.maxRetries <= used) return failAs(category);
	return decision;
}

// ── 本轮写工具记账（幂等边界的事实源） ─────────────────────────────

export interface RetryTurnRef {
	conversationId: number;
	runKey: string;
}

const MAX_TRACKED = 1024;

/** provider sessionId → 当前 turn（sessionId 是会话级稳定的，见 pi-durable `ProviderDoc`） */
const turnBySession = new Map<string, RetryTurnRef>();
/** conversationId → 最近一次模型请求的 runKey（beforeTool 用它记账，不额外读 durable） */
const lastRunByConversation = new Map<number, string>();
/** runKey → 是否执行过写工具 */
const writeRuns = new Set<string>();

function capMap<K, V>(map: Map<K, V>): void {
	while (map.size > MAX_TRACKED) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) return;
		map.delete(oldest);
	}
}

function capSet(set: Set<string>): void {
	while (set.size > MAX_TRACKED) {
		const oldest = set.values().next().value;
		if (oldest === undefined) return;
		set.delete(oldest);
	}
}

/** `beforeRequest` 每轮调用：登记 sessionId ↔ 当前 run。 */
export function noteModelRequestTurn(
	conversationId: number,
	runKey: string,
	sessionId?: string,
): void {
	const ref: RetryTurnRef = { conversationId, runKey };
	lastRunByConversation.set(conversationId, runKey);
	capMap(lastRunByConversation);
	if (!sessionId) return;
	turnBySession.set(sessionId, ref);
	capMap(turnBySession);
	// 会话第一次请求时 ProviderDoc 还没建，模型调用层只能用 `session:<id>` 兜底；
	// 第二次请求拿到 sessionId 后把那份状态迁到正式的 run 键，避免"同一次修复
	// 第一次请求摘的工具、第二次请求又摘一遍"。
	const fallbackKey = `session:${sessionId}`;
	const runKeyOfState = `${conversationId}:${runKey}`;
	const fallback = runStates.get(fallbackKey);
	if (fallback && fallbackKey !== runKeyOfState) {
		runStates.set(runKeyOfState, fallback);
		runStates.delete(fallbackKey);
	}
}

/** `beforeTool` 命中 WRITE_TOOLS 时调用：本轮从此不许自动重试。 */
export function noteWriteToolExecuted(conversationId: number): void {
	const runKey = lastRunByConversation.get(conversationId);
	if (!runKey) return;
	writeRuns.add(runKey);
	capSet(writeRuns);
}

export function writeToolUsedInRun(ref: RetryTurnRef | undefined): boolean {
	return ref ? writeRuns.has(ref.runKey) : false;
}

export function turnRefForSession(sessionId: string | undefined): RetryTurnRef | undefined {
	return sessionId ? turnBySession.get(sessionId) : undefined;
}

/** 测试用：清空进程内记账（生产不调用）。 */
export function resetChatRetryStateForTest(): void {
	turnBySession.clear();
	lastRunByConversation.clear();
	writeRuns.clear();
	runStates.clear();
}

// ── 每 run 的重试状态 ──────────────────────────────────────────────

const runStates = new Map<string, RetryPolicyState>();

function stateKeyOf(
	ref: RetryTurnRef | undefined,
	sessionId: string | undefined,
	aux?: boolean,
): string | null {
	if (aux) return sessionId ? `aux:${sessionId}` : null;
	if (ref) return `${ref.conversationId}:${ref.runKey}`;
	return sessionId ? `session:${sessionId}` : null;
}

function stateFor(key: string | null): RetryPolicyState {
	if (!key) return newRetryPolicyState();
	const existing = runStates.get(key);
	if (existing) return existing;
	const state = newRetryPolicyState();
	runStates.set(key, state);
	capMap(runStates);
	return state;
}

/**
 * 重试留痕：scope=turn、kind=state（动作）或 error（放弃）。
 * data 只放枚举 / 次数 / 等待毫秒 / 工具名；**不放上游原文、不放对话正文**。
 */
function trace(
	key: string | null,
	decision: RetryDecision,
	attempt: number,
	sessionId: string | undefined,
): void {
	if (!key) return;
	emitEvent({
		scope: "turn",
		scopeId: key,
		kind: decision.action === "fail" ? "error" : "state",
		actor: "system",
		data: {
			retry: decision.action,
			category: decision.category,
			attempt,
			maxRetries: decision.maxRetries,
			...(decision.delayMs !== undefined ? { delayMs: decision.delayMs } : {}),
			...(decision.dropToolName ? { tool: decision.dropToolName } : {}),
			...(sessionId ? { session: sessionId } : {}),
		},
	});
}

// ── 请求级工具摘除 / 空完成判定 ───────────────────────────────────

function contextWithDroppedTools(context: Context, dropped: readonly string[]): Context {
	if (dropped.length === 0) return context;
	const removals = dropped.map((name) => ({
		role: "system" as const,
		content: "",
		timestamp: Date.now(),
		toolsRemoved: [{ name }],
	}));
	return { ...context, messages: [...context.messages, ...removals] };
}

export function isEmptyCompletion(message: AssistantMessage): boolean {
	if (message.stopReason !== "stop" && message.stopReason !== "length") return false;
	let hasText = false;
	let hasTool = false;
	for (const block of message.content) {
		if (block.type === "toolCall") hasTool = true;
		else if (block.type === "text" && block.text.trim().length > 0) hasText = true;
	}
	return !hasText && !hasTool;
}

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function errorMessageFor(model: Model<Api>, error: unknown): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage(),
		stopReason: "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}

function emptyAfterRetry(message: AssistantMessage): AssistantMessage {
	return {
		...message,
		content: [],
		stopReason: "error",
		errorMessage: "模型返回了空内容（空完成重试后仍为空）",
	};
}

/** 把成功结果按原协议交给调用方（不伪造 done 事件，`end(result)` 已足够）。 */
function finish(out: AssistantMessageEventStream, result: AssistantMessage): void {
	if (result.stopReason === "error") {
		out.push({ type: "error", reason: "error", error: result });
		out.end(result);
		return;
	}
	out.end(result);
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RetryCallDeps {
	env?: Env;
	sessionId?: string;
	offeredTools?: readonly string[];
	wroteTool?: boolean;
	compactionEnabled?: boolean;
	random?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** 辅助调用（压缩摘要 / deferred fetch）用独立的次数桶，不占对话轮的重试预算 */
	aux?: boolean;
}

function depsForCall(
	options: { sessionId?: string } | undefined,
	context: Context,
	applyWriteGuard: boolean,
	overrides?: Partial<RetryCallDeps>,
): RetryCallDeps {
	const sessionId = options?.sessionId;
	const ref = turnRefForSession(sessionId);
	return {
		env: process.env,
		sessionId,
		offeredTools: getCurrentTools(context.messages).map((tool) => tool.name),
		// 解析不到 turn 时按"没有写工具记录"处理：首次请求还没有 ProviderDoc / 还没有工具
		wroteTool: applyWriteGuard ? writeToolUsedInRun(ref) : false,
		compactionEnabled: readCompactionConfig(process.env).enabled,
		...overrides,
	};
}

/**
 * 流式调用的重试循环（generation 主路径）。
 * 只转发非终态事件；失败的那次尝试若已经吐过增量，客户端会看到一段旧增量再看到重试结果
 * （与内核自带重试的可见行为一致），但**不会**多写任何 durable 条目。
 */
function retryingStream(
	produce: (context: Context) => AssistantMessageEventStream,
	context: Context,
	model: Model<Api>,
	deps: RetryCallDeps,
): AssistantMessageEventStream {
	const out = createAssistantMessageEventStream();
	const state = stateFor(stateKeyOf(turnRefForSession(deps.sessionId), deps.sessionId, deps.aux));
	const key = stateKeyOf(turnRefForSession(deps.sessionId), deps.sessionId, deps.aux);
	const sleep = deps.sleep ?? defaultSleep;

	void (async () => {
		let ctx = contextWithDroppedTools(context, state.droppedTools);
		for (;;) {
			let result: AssistantMessage;
			try {
				const source = produce(ctx);
				let terminal: AssistantMessage | undefined;
				for await (const event of source) {
					if (event.type === "done") {
						terminal = event.message;
						break;
					}
					if (event.type === "error") {
						terminal = event.error;
						break;
					}
					out.push(event);
				}
				result = terminal ?? (await source.result());
			} catch (error) {
				// 2026-12-08：模型调用层抛出的异常会被转成 errorMessage（接下来按 model_error 记账），
				// 原文与栈第一帧只进服务端日志，方便把“看起来像上游错误”的崩溃钉到文件:行号。
				const frame = firstStackFrame(error);
				console.warn(
					`[agent] 模型调用抛错: ${error instanceof Error ? error.message : String(error)}${frame ? ` @ ${frame}` : ""}`,
				);
				result = errorMessageFor(model, error);
			}

			if (result.stopReason === "error") {
				const decision = decideRetry({
					reason: "model_error",
					detail: result.errorMessage ?? "",
					state,
					env: deps.env,
					wroteTool: deps.wroteTool,
					offeredTools: deps.offeredTools,
					compactionEnabled: deps.compactionEnabled,
					random: deps.random,
				});
				if (decision.action === "compact_then_retry") {
					// 内核会看到这条 overflow 错误，自己压一次再重发；这里只留痕
					state.overflowSeen += 1;
					trace(key, decision, 1, deps.sessionId);
					finish(out, result);
					return;
				}
				if (decision.action === "drop_tool_then_retry" && decision.dropToolName) {
					const used = state.used.tool_schema ?? 0;
					state.used.tool_schema = used + 1;
					state.droppedTools.push(decision.dropToolName);
					trace(key, decision, 1, deps.sessionId);
					if (decision.delayMs !== undefined) await sleep(decision.delayMs);
					ctx = contextWithDroppedTools(context, state.droppedTools);
					continue;
				}
				if (decision.action === "retry") {
					const used = (state.used[decision.category] ?? 0) + 1;
					state.used[decision.category] = used;
					trace(key, decision, used, deps.sessionId);
					if (decision.delayMs !== undefined) await sleep(decision.delayMs);
					continue;
				}
				trace(key, decision, state.used[decision.category] ?? 0, deps.sessionId);
				finish(out, result);
				return;
			}

			if (isEmptyCompletion(result)) {
				const decision = decideRetry({
					reason: "empty_completion",
					state,
					env: deps.env,
					wroteTool: deps.wroteTool,
					offeredTools: deps.offeredTools,
					compactionEnabled: deps.compactionEnabled,
					random: deps.random,
				});
				if (decision.action === "retry") {
					const used = (state.used.empty_completion ?? 0) + 1;
					state.used.empty_completion = used;
					trace(key, decision, used, deps.sessionId);
					if (decision.delayMs !== undefined) await sleep(decision.delayMs);
					continue;
				}
				trace(key, decision, state.used.empty_completion ?? 0, deps.sessionId);
				finish(out, emptyAfterRetry(result));
				return;
			}

			finish(out, result);
			return;
		}
	})();

	return out;
}

/** 非流式调用（压缩摘要 / deferred fetch）的重试循环。 */
async function retryMessage(
	produce: () => Promise<AssistantMessage>,
	deps: RetryCallDeps,
	applyWriteGuard: boolean,
): Promise<AssistantMessage> {
	const state = stateFor(stateKeyOf(turnRefForSession(deps.sessionId), deps.sessionId, deps.aux));
	const key = stateKeyOf(turnRefForSession(deps.sessionId), deps.sessionId, deps.aux);
	const sleep = deps.sleep ?? defaultSleep;
	const wroteTool = applyWriteGuard ? deps.wroteTool : false;
	for (;;) {
		let result: AssistantMessage;
		try {
			result = await produce();
		} catch (error) {
			throw error;
		}
		if (result.stopReason === "error") {
			const decision = decideRetry({
				reason: "model_error",
				detail: result.errorMessage ?? "",
				state,
				env: deps.env,
				wroteTool,
				offeredTools: deps.offeredTools,
				compactionEnabled: deps.compactionEnabled,
				random: deps.random,
			});
			if (decision.action === "compact_then_retry") {
				state.overflowSeen += 1;
				trace(key, decision, 1, deps.sessionId);
				return result;
			}
			if (decision.action === "retry") {
				const used = (state.used[decision.category] ?? 0) + 1;
				state.used[decision.category] = used;
				trace(key, decision, used, deps.sessionId);
				if (decision.delayMs !== undefined) await sleep(decision.delayMs);
				continue;
			}
			trace(key, decision, state.used[decision.category] ?? 0, deps.sessionId);
			return result;
		}
		if (isEmptyCompletion(result)) {
			const decision = decideRetry({
				reason: "empty_completion",
				state,
				env: deps.env,
				wroteTool,
				offeredTools: deps.offeredTools,
				compactionEnabled: deps.compactionEnabled,
				random: deps.random,
			});
			if (decision.action === "retry") {
				const used = (state.used.empty_completion ?? 0) + 1;
				state.used.empty_completion = used;
				trace(key, decision, used, deps.sessionId);
				if (decision.delayMs !== undefined) await sleep(decision.delayMs);
				continue;
			}
			trace(key, decision, state.used.empty_completion ?? 0, deps.sessionId);
			return emptyAfterRetry(result);
		}
		return result;
	}
}

/**
 * 给 Harness 用的 Models 装饰器：只包模型调用（`stream` / `streamSimple` /
 * `completeSimple` / deferred 两条），其余方法原样转发。
 *
 * 为什么要 Proxy 而不是重建 Models：provider 目录会整体换装（`currentModels()` 每次现取），
 * 代理保证永远看到最新目录；重建会丢掉 `setProvider` 的热更新。
 */
export function retryingModels(models: Models, overrides: Partial<RetryCallDeps> = {}): Models {
	const handler: ProxyHandler<Models> = {
		get(target, property) {
			if (property === "stream") {
				return (model: Model<Api>, context: Context, options?: StreamOptions) => {
					const deps = depsForCall(options, context, true, overrides);
					return retryingStream(
						(next) => target.stream(model, next, options as never),
						context,
						model,
						deps,
					);
				};
			}
			if (property === "streamSimple") {
				return (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
					const deps = depsForCall(options, context, true, overrides);
					return retryingStream(
						(next) => target.streamSimple(model, next, options),
						context,
						model,
						deps,
					);
				};
			}
			if (property === "completeSimple") {
				return async (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
					const deps = depsForCall(options, context, false, { ...overrides, aux: true });
					return retryMessage(() => target.completeSimple(model, context, options), deps, false);
				};
			}
			if (property === "streamDeferred") {
				return (model: Model<Api>, handle: DeferredHandle, options?: DeferredFetchOptions) => {
					const deps = depsForCall(undefined, { messages: [] }, true, { ...overrides, aux: true });
					return retryingStream(
						() => target.streamDeferred(model, handle, options),
						{ messages: [] },
						model,
						deps,
					);
				};
			}
			if (property === "fetchDeferred") {
				return async (model: Model<Api>, handle: DeferredHandle, options?: DeferredFetchOptions) => {
					const deps = depsForCall(undefined, { messages: [] }, true, overrides);
					return retryMessage(() => target.fetchDeferred(model, handle, options), deps, true);
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
		},
	};
	return new Proxy(models, handler) as Models;
}
