/**
 * 个人动态（推荐流）候选采集（2026-12-17 E-2）。
 *
 * 方案：`docs/设计方案/2026-12-17-Muse式个人动态（推荐流）方案.md` §3 / §4 / §5.2。
 * 四路来源（全部只读、各自隔离失败，任何一路坏都不让 refresh 抛错）：
 *   1. 个人记忆：`MemoryEngine.browse` 只读 `scope=global` 的偏好/事实/经历/打算/对象/经验；
 *   2. 会话摘要：`listChats(30)` 只取索引元数据（标题 / firstText / lastAt / turns），不读正文；
 *   3. 电脑活动：`listTaskChatDetails(30)` → 近 7 天最多 5 票 → `readTaskTranscript` 最后 8 条；
 *      抽成功且有输出的工具步骤（排除控制类，脱敏 + 去绝对路径）与每票最多一条汇报；
 *   4. 外部资讯：AIHOT 公开只读 API（匿名），带 `feed_news_cache` 缓存、超时与失败降级。
 * 另外读取 `user-profile.md`（上限 8192 字节的完整正文，脱敏后最多 8000 字），既用于确定性提取兴趣关键词，
 * 也作为 LLM 筛选的个人画像；不直接出卡、不落库。
 *
 * 日志红线：本模块只经注入的 `log` 输出 `[feed]` 前缀 + 计数 / 耗时 / 枚举，
 * 不输出标题 / 摘要 / 正文 / 工具输出 / 令牌 / URL（失败也不输出原始错误消息）。
 */

import { createHash } from "node:crypto";
import { flagEnabled } from "@lifediary/core/flags";
import { redactSecrets, type MemoryEngine, type MemoryKind } from "@lifediary/memory";
import type { FeedKind } from "@lifediary/shared";
import type { ChatIndexEntry } from "@lifediary/agent/agent/session-meta.ts";
import type { TaskChatDetail } from "./task-chat-index.ts";
import type { ReadTaskTranscriptInput, TaskTranscriptReadResult } from "./host-transcript.ts";
import type { TranscriptMessage, TranscriptStep } from "@lifediary/shared";
import type { FeedNewsCacheInput, FeedStore } from "./feed-store.ts";
import {
	feedAihotCacheMinutes,
	feedAihotEnabled,
	feedAihotTimeoutMs,
	feedNewsItemsPath,
	feedNewsSources,
	type FeedNewsSource,
} from "./feed-config.ts";

const DAY_MS = 86_400_000;

const MEMORY_KINDS: MemoryKind[] = [
	"preference",
	"fact",
	"episode",
	"intention",
	"entity",
	"experience",
];

const MEMORY_KIND_LABEL: Record<string, string> = {
	preference: "偏好",
	fact: "事实",
	episode: "经历",
	intention: "打算",
	entity: "对象",
	experience: "经验",
};

/** 不产出「发现」的控制 / 记忆 / 递话类工具。 */
const AGENT_EXCLUDED_TOOLS = new Set([
	"think",
	"write_plan",
	"ask_user",
	"remember",
	"recall",
	"delegate",
	"delegate_batch",
	"repeat_reminder",
	"set_reminder",
	"report_progress",
	"escalate",
	"reply",
	"send_to_agent",
	"skill",
	"tool_search",
]);

export interface FeedCandidate {
	kind: FeedKind;
	/** 可追溯来源引用（`memory:<id>` / `conversation:<id>` / `ticket:<id>#step:…` / `aihot:<id>`；个人卡 = evidence：本轮检索命中的 url 或 `memory:<id>`）。 */
	sourceRef: string;
	/** 稳定去重键（入库唯一约束）。 */
	dedupeKey: string;
	title: string;
	detail: string;
	publishedAt: string;
	tags: string[];
	importance: number;
	link: string | null;
	/** 记忆子类型（本地推荐理由按 kind 模板）。 */
	memoryKind?: MemoryKind;
	/** 电脑活动所属任务标题（本地生成用）。 */
	taskTitle?: string;
	/** 电脑活动是步骤还是汇报。 */
	agentSubkind?: "step" | "report";
	/** AIHOT 自带推荐理由（本地兜底 reason 用）。 */
	newsReason?: string | null;
	/** 资讯分类 / 来源名（本地 tags 与展示用）。 */
	category?: string;
	sourceName?: string;
	/**
	 * 个人卡（`kind=personal`，2026-12-24）由独立三段式流程已经写好的文案：
	 * 主筛选模型只决定它去留，不改写；本地降级也直接用它，不走 `localCardFor`。
	 */
	prewritten?: { title: string; summary: string; reason: string; tags: string[] };
}

export interface FeedSourceStats {
	memory: number;
	conversation: number;
	agent: number;
	news: number;
}

export interface FeedSourceDeps {
	now?: () => Date;
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
	/** 注入记忆引擎；undefined = 生产默认单例；null = 明确无记忆。 */
	memoryEngine?: MemoryEngine | null | (() => MemoryEngine | null);
	memoryEnabled?: () => boolean;
	readUserProfile?: () => string;
	userProfileEnabled?: () => boolean;
	listChats?: (limit: number) => Promise<ChatIndexEntry[]>;
	listTaskChatDetails?: (limit: number) => Promise<TaskChatDetail[]>;
	readTaskTranscript?: (input: ReadTaskTranscriptInput) => Promise<TaskTranscriptReadResult>;
	chancellorWorkRoot?: () => string;
	fetch?: typeof fetch;
	store?: FeedStore;
	transcriptTimeoutMs?: number;
}

export interface FeedSourceBundle {
	candidates: FeedCandidate[];
	profileText: string;
	stats: FeedSourceStats;
}

// ── 文本消毒（写卡 / 模型输入前）──────────────────────────────────

const URL_DETAIL = /https?:\/\/[^\s"'<>]+/gi;
const WIN_PATH = /[A-Za-z]:\\(?:[^\\\s"'<>|]+\\)*[^\\\s"'<>|]*/g;
const UNC_PATH = /\\\\[^\s"'<>|]+/g;
const POSIX_PATH = /(?:^|(?<=[\s(\[{"'=,:;]))\/(?:[^\s/'"]+\/)+[^\s/'"]+/g;

function pathLabel(path: string): string {
	const parts = path.split(/[\\/]+/).filter(Boolean);
	const base = parts.length ? parts[parts.length - 1]! : "";
	if (!base || base.length > 48) return "某文件";
	return base;
}

function stripUrlDetails(text: string): string {
	return text.replace(URL_DETAIL, (match) => {
		try {
			const url = new URL(match);
			return `${url.protocol}//${url.host}`;
		} catch {
			return "链接";
		}
	});
}

function stripPaths(text: string): string {
	return text
		.replace(WIN_PATH, (match) => pathLabel(match))
		.replace(UNC_PATH, (match) => pathLabel(match))
		.replace(POSIX_PATH, (match) => pathLabel(match));
}

function stripSecretLabels(text: string): string {
	return text
		.replace(
			/(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd)\s*[:=]\s*«redacted»/gi,
			"«redacted»",
		)
		.replace(/(?:密码|口令|令牌|密钥)\s*[:=：]\s*«redacted»/g, "«redacted»")
		.replace(/\bBearer\s+«redacted»/gi, "«redacted»");
}

/** 截断到 maxChars 个字符（按码点，不切坏代理对）。 */
export function truncateChars(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	const chars = Array.from(text);
	return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
}

/**
 * 写卡前的统一消毒：凭据打码 + 去掉完整 URL 细节 / 绝对路径，空白归一、截断。
 * 纯函数、确定性；相同输入得到相同输出。
 */
export function sanitizeFeedText(raw: string, maxChars: number): string {
	const text = String(raw ?? "");
	if (!text.trim()) return "";
	let out = redactSecrets(text);
	out = stripSecretLabels(out);
	out = stripUrlDetails(out);
	out = stripPaths(out);
	out = out.replace(/\s+/g, " ").trim();
	return truncateChars(out, maxChars);
}

function sha256Short(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(1, value));
}

function isoFromMs(ms: unknown): string | null {
	const value = typeof ms === "number" ? ms : Number(ms);
	if (!Number.isFinite(value) || value <= 0) return null;
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizeIso(raw: unknown): string | null {
	if (typeof raw !== "string" || !raw.trim()) return null;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function firstSentence(text: string): string {
	const first = text.split(/[。！？!?；;\n]/).map((part) => part.trim()).find(Boolean) ?? "";
	return first || text.trim();
}

export function memoryKindLabel(kind: string): string {
	return MEMORY_KIND_LABEL[kind] ?? "记忆";
}

// ── 默认依赖（生产；全部懒加载，测试不碰真实模块单例）──────────────

async function resolveMemoryEngine(
	deps: FeedSourceDeps,
): Promise<MemoryEngine | null> {
	if (typeof deps.memoryEngine === "function") return deps.memoryEngine();
	if (deps.memoryEngine !== undefined) return deps.memoryEngine;
	const mod = await import("@lifediary/agent/agent/assist.ts");
	return mod.memoryEngine;
}

async function resolveMemoryEnabled(deps: FeedSourceDeps): Promise<boolean> {
	if (deps.memoryEnabled) return deps.memoryEnabled();
	return flagEnabled("MEMORY_ENABLED", deps.env ?? process.env);
}

async function defaultListChats(limit: number): Promise<ChatIndexEntry[]> {
	const mod = await import("@lifediary/agent/agent/session-index.ts");
	return mod.listChats(limit);
}

async function defaultListTaskChatDetails(limit: number): Promise<TaskChatDetail[]> {
	const mod = await import("./task-chat-index.ts");
	return mod.listTaskChatDetails(limit);
}

async function defaultReadTaskTranscript(
	input: ReadTaskTranscriptInput,
): Promise<TaskTranscriptReadResult> {
	const mod = await import("./host-transcript.ts");
	return mod.readTaskTranscript(input);
}

async function defaultChancellorWorkRoot(env: NodeJS.ProcessEnv): Promise<string> {
	const mod = await import("./ticket-locate.ts");
	return mod.chancellorWorkRoot(env);
}

async function withTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
	if (!(ms > 0)) return work;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<T>((resolve) => {
		timer = setTimeout(() => resolve(fallback), ms);
	});
	void work.catch(() => undefined);
	try {
		return await Promise.race([work, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

// ── 1. 个人记忆 ───────────────────────────────────────────────

export async function collectMemoryCandidates(
	deps: FeedSourceDeps,
	now: Date,
): Promise<FeedCandidate[]> {
	if (!(await resolveMemoryEnabled(deps))) return [];
	const engine = await resolveMemoryEngine(deps);
	if (!engine) return [];
	const result = engine.browse({
		scopes: ["global"],
		kinds: MEMORY_KINDS,
		includeSuperseded: false,
		limit: 120,
	});
	const rows = Array.isArray(result?.items) ? result.items : [];
	const cutoff = now.getTime() - 30 * DAY_MS;
	const picked = rows
		.filter((record) => {
			if (!record || record.scope !== "global") return false;
			if (record.archivedAt) return false;
			if (!MEMORY_KINDS.includes(record.kind)) return false;
			const created = Date.parse(record.createdAt);
			return Number.isFinite(created) && created >= cutoff;
		})
		.sort((a, b) => {
			const at = Date.parse(a.createdAt);
			const bt = Date.parse(b.createdAt);
			return bt - at;
		})
		.slice(0, 12);

	const candidates: FeedCandidate[] = [];
	for (const record of picked) {
		const detail = sanitizeFeedText(record.content, 240);
		if (!detail) continue;
		const label = memoryKindLabel(record.kind);
		const title = truncateChars(firstSentence(detail), 48);
		candidates.push({
			kind: "memory",
			sourceRef: `memory:${record.id}`,
			dedupeKey: `memory:${record.id}`,
			title: title || `记忆：${label}`,
			detail,
			publishedAt: normalizeIso(record.createdAt) ?? now.toISOString(),
			tags: [label],
			importance: clamp01(Number(record.importance)),
			link: null,
			memoryKind: record.kind,
		});
	}
	return candidates;
}

// ── 2. 会话摘要（只读索引，不读正文）────────────────────────────

export async function collectConversationCandidates(
	deps: FeedSourceDeps,
	now: Date,
): Promise<FeedCandidate[]> {
	const list = deps.listChats ?? defaultListChats;
	const chats = await list(30);
	if (!Array.isArray(chats)) return [];
	const cutoff = now.getTime() - 14 * DAY_MS;
	const picked = chats
		.filter((chat) => {
			if (!chat) return false;
			if (!["chief", "worker", "partner"].includes(chat.chatKind)) return false;
			if (!(Number(chat.turns) >= 1)) return false;
			const last = Number(chat.lastAt);
			return Number.isFinite(last) && last >= cutoff;
		})
		.sort((a, b) => Number(b.lastAt) - Number(a.lastAt))
		.slice(0, 8);

	const candidates: FeedCandidate[] = [];
	for (const chat of picked) {
		const title = sanitizeFeedText(chat.title ?? "", 80) || sanitizeFeedText(chat.firstText ?? "", 80);
		if (!title) continue;
		const detailSource = (chat.firstText ?? "").trim() || (chat.title ?? "").trim();
		const detail = sanitizeFeedText(detailSource, 240) || title;
		candidates.push({
			kind: "conversation",
			sourceRef: `conversation:${chat.conversationId}`,
			dedupeKey: `conversation:${chat.conversationId}`,
			title: title.slice(0, 60),
			detail,
			publishedAt: isoFromMs(chat.lastAt) ?? now.toISOString(),
			tags: ["对话"],
			importance: clamp01(Number(chat.turns) / 10),
			link: null,
		});
	}
	return candidates;
}

// ── 3. Agent 发现 / 汇报（任务 transcript 只读）────────────────

function sanitizeAgentOutput(raw: string): string {
	return sanitizeFeedText(raw, 4000);
}

function isAssistantReportMessage(message: TranscriptMessage): boolean {
	return message.role === "assistant";
}

function reportTextOf(message: TranscriptMessage): string {
	if (message.agent && message.agent.body) return message.agent.body;
	return message.text ?? "";
}

/**
 * 只对**已完成**任务产出 agent 候选（2026-12-17 审查 P2）。
 *
 * `listTaskChatDetails` 会返回 running / needs_you / failed / aborted / canceled 等状态；
 * 只有 `status === "done"` 且未作废（`canceled` 为 false）的任务才可被称为「任务完成」/ 终态摘要。
 * 运行中、失败、作废（即便 `originStatus === "done"` 但已作废）一律不取，避免把中间 assistant 文本
 * 或失败场次写成「任务完成」。作废投影后的 `status` 已是 `canceled`，这里同时显式检查 `canceled`。
 */
function isCompletedTask(task: TaskChatDetail): boolean {
	if (!task || task.canceled === true) return false;
	return String(task.status ?? "").trim().toLowerCase() === "done";
}

export async function collectAgentCandidates(
	deps: FeedSourceDeps,
	now: Date,
): Promise<FeedCandidate[]> {
	const env = deps.env ?? process.env;
	const listTasks = deps.listTaskChatDetails ?? defaultListTaskChatDetails;
	const readTranscript = deps.readTaskTranscript ?? defaultReadTaskTranscript;
	const workRootFn = deps.chancellorWorkRoot
		? async () => deps.chancellorWorkRoot!()
		: () => defaultChancellorWorkRoot(env);
	const timeoutMs = deps.transcriptTimeoutMs ?? 2000;

	const tasks = await listTasks(30);
	if (!Array.isArray(tasks)) return [];
	const cutoff = now.getTime() - 7 * DAY_MS;
	const picked = tasks
		.filter((task) => {
			if (!task || typeof task.ticketId !== "string" || !task.ticketId.trim()) return false;
			if (!isCompletedTask(task)) return false;
			const at = Math.max(Number(task.lastAt) || 0, Number(task.ticketCreatedAt) || 0);
			return Number.isFinite(at) && at >= cutoff;
		})
		.sort((a, b) => {
			const at = Math.max(Number(a.lastAt) || 0, Number(a.ticketCreatedAt) || 0);
			const bt = Math.max(Number(b.lastAt) || 0, Number(b.ticketCreatedAt) || 0);
			return bt - at;
		})
		.slice(0, 5);
	if (picked.length === 0) return [];

	let workRoot: string;
	try {
		workRoot = await workRootFn();
	} catch {
		return [];
	}

	const candidates: FeedCandidate[] = [];
	for (const task of picked) {
		const ticketId = task.ticketId.trim();
		const taskTitle = sanitizeFeedText(task.title ?? "", 60) || "任务";
		const taskTime = isoFromMs(task.lastAt) ?? now.toISOString();
		try {
			const result = await withTimeout(
				Promise.resolve().then(() =>
					readTranscript({ workRoot, ticketId, limit: 8 }),
				),
				timeoutMs,
				{ ok: false, reason: "timeout", tasks: 0 } as TaskTranscriptReadResult,
			);
			if (!result || !result.ok) continue;
			const messages = Array.isArray(result.messages) ? result.messages.slice(-8) : [];

			// 工具发现：从最近往前的成功步骤，每票最多 2 条
			let stepsTaken = 0;
			for (let m = messages.length - 1; m >= 0 && stepsTaken < 2; m -= 1) {
				const message = messages[m]!;
				const steps: TranscriptStep[] = Array.isArray(message.steps) ? message.steps : [];
				for (let s = steps.length - 1; s >= 0 && stepsTaken < 2; s -= 1) {
					const step = steps[s]!;
					if (!step || step.ok !== true) continue;
					if (typeof step.name !== "string" || !step.name.trim()) continue;
					if (EXCLUDED_AGENT_TOOL(step.name)) continue;
					if (step.format === "md") continue;
					if (typeof step.output !== "string" || !step.output.trim()) continue;
					const sanitized = sanitizeAgentOutput(step.output);
					if (!sanitized) continue;
					const stepTitle = truncateChars(firstSentence(sanitized), 40);
					const publishedAt = isoFromMs(message.at) ?? taskTime;
					candidates.push({
						kind: "agent",
						sourceRef: `ticket:${ticketId}#step:${m}-${s}`,
						dedupeKey: `ticket:${ticketId}#step:${sha256Short(`${step.name}|${sanitized}`)}`,
						title: stepTitle || "电脑上的发现",
						detail: truncateChars(sanitized, 240),
						publishedAt,
						tags: ["电脑活动", "任务"],
						importance: 0.7,
						link: null,
						taskTitle,
						agentSubkind: "step",
					});
					stepsTaken += 1;
				}
			}

			// 汇报：已完成任务里优先取 agent 终态 report；没有则取不带 agent 信封的普通 assistant 文本。
			// 其它 agent 信封（progress / request / question…）不是终态汇报，不当「任务完成」。
			let reportMessageIndex = -1;
			for (let m = messages.length - 1; m >= 0; m -= 1) {
				const message = messages[m]!;
				if (!isAssistantReportMessage(message)) continue;
				if (!message.agent || message.agent.messageKind !== "report") continue;
				if (!sanitizeFeedText(reportTextOf(message), 200)) continue;
				reportMessageIndex = m;
				break;
			}
			if (reportMessageIndex < 0) {
				for (let m = messages.length - 1; m >= 0; m -= 1) {
					const message = messages[m]!;
					if (!isAssistantReportMessage(message)) continue;
					if (message.agent) continue;
					if (!sanitizeFeedText(reportTextOf(message), 200)) continue;
					reportMessageIndex = m;
					break;
				}
			}
			if (reportMessageIndex >= 0) {
				const message = messages[reportMessageIndex]!;
				const sanitized = sanitizeFeedText(reportTextOf(message), 200);
				if (sanitized) {
					candidates.push({
						kind: "agent",
						sourceRef: `ticket:${ticketId}#report:${reportMessageIndex}`,
						dedupeKey: `ticket:${ticketId}#report:${reportMessageIndex}`,
						title: truncateChars(`任务完成：${taskTitle}`, 48),
						detail: sanitized,
						publishedAt: isoFromMs(message.at) ?? taskTime,
						tags: ["任务"],
						importance: 0.8,
						link: null,
						taskTitle,
						agentSubkind: "report",
					});
				}
			}
		} catch {
			// 单票失败只跳过该票；不记录正文 / 错误消息
			continue;
		}
	}
	return candidates;
}

function EXCLUDED_AGENT_TOOL(name: string): boolean {
	return AGENT_EXCLUDED_TOOLS.has(name.trim());
}

// ── 4. 外部资讯（AIHOT 匿名只读 + 本地缓存）────────────────────

interface AihotItemLike {
	id?: unknown;
	title?: unknown;
	summary?: unknown;
	reason?: unknown;
	source?: { name?: unknown };
	links?: { original?: unknown; aihot?: unknown };
	publishedAt?: unknown;
	discoveredAt?: unknown;
	category?: unknown;
	score?: unknown;
	selected?: unknown;
}

/** 外部 HTTP 请求：AbortSignal + Promise.race 双层超时，timer 在 race 结束时清理。 */
async function fetchAihotJson(
	fetchImpl: typeof fetch,
	url: string,
	timeoutMs: number,
): Promise<{ ok: true; payload: unknown } | { ok: false }> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<{ ok: false }>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve({ ok: false });
		}, Math.max(1, timeoutMs));
	});
	const request = (async (): Promise<{ ok: true; payload: unknown } | { ok: false }> => {
		try {
			const response = await fetchImpl(url, {
				method: "GET",
				headers: { Accept: "application/json" },
				signal: controller.signal,
			});
			if (!response.ok) return { ok: false };
			const payload = await response.json();
			return { ok: true, payload };
		} catch {
			return { ok: false };
		}
	})();
	try {
		return await Promise.race([request, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function validHttpUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (!text || text.length > 2048) return null;
	if (!/^https?:\/\//i.test(text)) return null;
	return text;
}

function mapAihotItem(
	item: AihotItemLike,
	sourceKey: string,
	mode: "selected" | "all",
): FeedNewsCacheInput | null {
	if (!item || typeof item !== "object") return null;
	// 精选口径下对方只会给精选；全部动态口径下未精选的条目也要（分数由对方的下限把关）。
	if (mode === "selected" && item.selected === false) return null;
	const id = typeof item.id === "string" ? item.id.trim() : "";
	const title = typeof item.title === "string" ? item.title.trim() : "";
	if (!id || !title) return null;
	const summary = typeof item.summary === "string" && item.summary.trim() ? item.summary.trim() : null;
	const reason = typeof item.reason === "string" && item.reason.trim() ? item.reason.trim() : null;
	const sourceName =
		item.source && typeof item.source.name === "string" && item.source.name.trim()
			? item.source.name.trim()
			: null;
	const category =
		typeof item.category === "string" && item.category.trim() ? item.category.trim() : null;
	const score = typeof item.score === "number" && Number.isFinite(item.score) ? item.score : null;
	const published =
		normalizeIso(item.publishedAt) ?? normalizeIso(item.discoveredAt);
	return {
		itemId: sourceKey === "aihot" ? id : `${sourceKey}:${id}`,
		title,
		summary,
		reason,
		url: validHttpUrl(item.links?.aihot),
		originalUrl: validHttpUrl(item.links?.original),
		sourceName,
		category,
		score,
		publishedAt: published,
	};
}

function newsCandidateFromCache(row: {
	item_id: string;
	title: string;
	summary: string | null;
	reason: string | null;
	url: string | null;
	original_url: string | null;
	source_name: string | null;
	category: string | null;
	score: number | null;
	published_at: string | null;
	fetched_at: string;
}, now: Date): FeedCandidate | null {
	const title = sanitizeFeedText(row.title, 48);
	if (!title) return null;
	const detail = sanitizeFeedText(row.summary || row.title, 240);
	const link = validHttpUrl(row.original_url) ?? validHttpUrl(row.url);
	const publishedAt =
		normalizeIso(row.published_at) ?? normalizeIso(row.fetched_at) ?? now.toISOString();
	const category = sanitizeFeedText(row.category ?? "", 16);
	// 来源名保留完整可读名（2026-12-17）：此前截 16 字会把「TechCrunch：AI（RSS）」等
	// 切成半截；这里只控制极端长度（48 字）并统一脱敏，写入 feed_items.source_name。
	const sourceName = sanitizeFeedText(row.source_name ?? "", 48);
	const baseTags = ["资讯", category, sourceName].filter(Boolean);
	const tags = Array.from(new Set(baseTags)).slice(0, 3);
	const importance =
		row.score !== null && Number.isFinite(row.score) ? clamp01(row.score / 100) : 0.5;
	const newsReason = row.reason ? sanitizeFeedText(row.reason, 120) : null;
	return {
		kind: "news",
		sourceRef: `aihot:${row.item_id}`,
		dedupeKey: `news:aihot:${row.item_id}`,
		title,
		detail: detail || title,
		publishedAt,
		tags,
		importance,
		link,
		newsReason,
		category: category || undefined,
		sourceName: sourceName || undefined,
	};
}

/** 缓存 / 错误时间在 `feed_meta` 里的键：默认源沿用旧键，其它源按 key 分开。 */
function newsMetaKeys(key: string): { fetched: string; error: string } {
	return key === "aihot"
		? { fetched: "last_aihot_fetch_at", error: "last_aihot_error_at" }
		: { fetched: `last_news_fetch_at:${key}`, error: `last_news_error_at:${key}` };
}

/** 抓一路资讯源进共享缓存；失败只记该源自己的错误时间，不影响其它源。 */
async function fetchNewsFromSource(
	deps: FeedSourceDeps,
	now: Date,
	source: FeedNewsSource,
): Promise<void> {
	const env = deps.env ?? process.env;
	const store = deps.store;
	if (!store) return;

	const nowMs = now.getTime();
	const cacheMinutes = feedAihotCacheMinutes(env);
	const timeoutMs = feedAihotTimeoutMs(env);
	const meta = newsMetaKeys(source.key);
	const label = source.key === "aihot" ? "aihot" : `news source=${source.key}`;
	const log = deps.log ?? ((line: string) => console.log(line));

	const lastFetchMs = Date.parse(store.getMeta(meta.fetched) ?? "");
	const lastErrorMs = Date.parse(store.getMeta(meta.error) ?? "");
	const cacheFresh =
		Number.isFinite(lastFetchMs) &&
		nowMs - lastFetchMs < cacheMinutes * 60_000;
	const errorCooldown =
		Number.isFinite(lastErrorMs) &&
		(!Number.isFinite(lastFetchMs) || lastFetchMs <= lastErrorMs) &&
		nowMs - lastErrorMs < 5 * 60_000;

	if (!cacheFresh && !errorCooldown) {
		const fetchImpl = deps.fetch ?? globalThis.fetch;
		if (typeof fetchImpl === "function") {
			const started = Date.now();
			const url = `${source.baseUrl}${feedNewsItemsPath(source.mode)}`;
			let fetched = false;
			let rows: FeedNewsCacheInput[] = [];
			try {
				const outcome = await fetchAihotJson(fetchImpl, url, timeoutMs);
				if (outcome.ok) {
					const payload = outcome.payload;
					const items = Array.isArray(payload)
						? payload
						: payload &&
							  typeof payload === "object" &&
							  Array.isArray((payload as { items?: unknown }).items)
							? (payload as { items: unknown[] }).items
							: null;
					if (items) {
						rows = items
							.map((item) =>
								mapAihotItem(item as AihotItemLike, source.key, source.mode),
							)
							.filter((item): item is FeedNewsCacheInput => item !== null);
						const fetchedAt = now.toISOString();
						store.upsertNews(rows, fetchedAt);
						store.setMeta(meta.fetched, fetchedAt);
						store.pruneNewsCache(new Date(nowMs - 7 * DAY_MS).toISOString());
						fetched = true;
					}
				}
			} catch {
				fetched = false;
			}
			if (fetched) {
				log(
					`[feed] ${label} fetch ok items=${rows.length} durationMs=${Date.now() - started}`,
				);
			} else {
				try {
					store.setMeta(meta.error, now.toISOString());
				} catch {
					/* 存储失败不抛出到采集层 */
				}
				log(`[feed] ${label} fetch failed durationMs=${Date.now() - started}`);
			}
		}
	}

}

/**
 * 外部资讯候选（2026-12-23 多采集站）：按 `feedNewsSources()` 逐源抓取，各源独立失败 /
 * 独立冷却；再从共享缓存按发布时间取前 20 条（跨源合并，模型输入上限不变）。
 */
export async function collectNewsCandidates(
	deps: FeedSourceDeps,
	now: Date,
): Promise<FeedCandidate[]> {
	const env = deps.env ?? process.env;
	if (!feedAihotEnabled(env)) return [];
	const store = deps.store;
	if (!store) return [];

	for (const source of feedNewsSources(env)) {
		await fetchNewsFromSource(deps, now, source);
	}

	const nowMs = now.getTime();
	const cutoffIso = new Date(nowMs - 7 * DAY_MS).toISOString();
	const cacheRows = store.readNewsCache(cutoffIso);
	const picked = cacheRows
		.filter((row) => {
			const at = normalizeIso(row.published_at) ?? normalizeIso(row.fetched_at);
			if (!at) return false;
			return Date.parse(at) >= nowMs - 7 * DAY_MS;
		})
		.slice(0, 20);

	const candidates: FeedCandidate[] = [];
	for (const row of picked) {
		const candidate = newsCandidateFromCache(row, now);
		if (candidate) candidates.push(candidate);
	}
	return candidates;
}

// ── 画像文本（进入模型筛选与兴趣关键词，不出卡、不落库）──────────

/** 「关于我」正文上限 8192 字节；这里按字符留足余量，避免把中文长文截断。 */
const PROFILE_TEXT_MAX_CHARS = 8000;

export async function readFeedProfileText(deps: FeedSourceDeps): Promise<string> {
	const env = deps.env ?? process.env;
	try {
		if (deps.userProfileEnabled) {
			if (!deps.userProfileEnabled()) return "";
		} else {
			const mod = await import("@lifediary/agent/user-profile.ts");
			if (!mod.userProfileEnabled(env)) return "";
		}
		const raw = deps.readUserProfile
			? deps.readUserProfile()
			: await import("@lifediary/agent/user-profile.ts").then((mod) => mod.readUserProfile(env));
		return sanitizeFeedText(raw, PROFILE_TEXT_MAX_CHARS);
	} catch {
		return "";
	}
}

// ── 汇总采集 ──────────────────────────────────────────────────

export async function collectFeedSources(deps: FeedSourceDeps = {}): Promise<FeedSourceBundle> {
	const env = deps.env ?? process.env;
	const now = deps.now ? deps.now() : new Date();
	const log = deps.log ?? ((line: string) => console.log(line));
	const withDeps: FeedSourceDeps = { ...deps, env, now: () => now, log };

	const runGuarded = async <T,>(
		name: "memory" | "conversation" | "agent" | "news",
		run: () => Promise<T[]>,
	): Promise<T[]> => {
		const started = Date.now();
		try {
			const rows = await run();
			const count = Array.isArray(rows) ? rows.length : 0;
			log(`[feed] source=${name} ok count=${count} durationMs=${Date.now() - started}`);
			return Array.isArray(rows) ? rows : [];
		} catch {
			log(`[feed] source=${name} failed durationMs=${Date.now() - started}`);
			return [];
		}
	};

	const [memory, conversation, agent, news, profileText] = await Promise.all([
		runGuarded("memory", () => collectMemoryCandidates(withDeps, now)),
		runGuarded("conversation", () => collectConversationCandidates(withDeps, now)),
		runGuarded("agent", () => collectAgentCandidates(withDeps, now)),
		runGuarded("news", () => collectNewsCandidates(withDeps, now)),
		readFeedProfileText(withDeps),
	]);

	const candidates = [...memory, ...conversation, ...agent, ...news];
	return {
		candidates,
		profileText,
		stats: {
			memory: memory.length,
			conversation: conversation.length,
			agent: agent.length,
			news: news.length,
		},
	};
}
