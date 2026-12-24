/**
 * 个人卡（`kind=personal`）主动生成（2026-12-24）。
 *
 * 方案：`docs/设计方案/2026-12-24-个人信息流（热点之外与我有关的推荐）.md` §1 / §2 / §3 / §7。
 * 「与我有关」不靠解析 RSS，而是**模型凭记忆主动推理 + 联网检索 + 自己写卡**，三段式：
 *   0. 召回（不开模型，2026-12-24 第 2 步）：按调用方给的 2–4 个确定性查询跑 memory-lab
 *      `python -m service.cli recall "<q>" --json`（每个 ≤12 条、单查询 ≤10s），失败只跳过召回；
 *   0.5 个人池候选（不开模型，2026-12-24 第 4 步）：推送入口 `POST /api/v1/agent/feed/ingest`
 *      收进来的条目（≤12 条，正文 ≤600 字进模型）——只当**可选输入**：出题当线索、写卡可引用（evidence = 它的 url）；
 *   1. 出题（模型调用 1）：画像 + 版块说明 + 近期记忆摘要 + 本轮召回 + 推送候选线索 + 已看过的证据 → ≤3 个检索式，
 *      没有值得看的就空数组（有推送候选时仍可只凭候选写卡）；
 *   2. 检索（不开模型）：每个检索式一次 `webSearch`（≤5 条），各路独立失败；
 *   3. 写卡（模型调用 2）：检索结果 + 本轮召回 + 推送候选 + 记忆 + 画像 → ≤5 张卡，每张必须带 evidence。
 *
 * 硬约束（防编造）：
 * - **每张卡必须有 evidence**，且 evidence 必须来自**本轮**：url 要逐字命中本轮检索结果，
 *   `memlab:<id>` 只能是本轮 memory-lab 召回回来的记忆 id（与 harness 自己的 `memory:<id>` 区分）。
 * - 缺证据 / 证据不在本轮 / 标题摘要理由为空 → 直接丢弃，计入 `dropped`，不许凑数。
 * - 记忆只作判断依据：提示词明确禁止把记忆原话写进卡片（服务端无法逐字校验，见「已知边界」）。
 * - 预算：模型 ≤2 次、搜索 ≤3 次（每次 ≤5 条）、单次搜索 ≤20s、召回 ≤4 次（每次 ≤12 条、单查询 ≤10s、
 *   整段 ≤20s）、整轮 ≤60s。
 * - 连续两轮空结果 → 下一轮跳过 30 分钟（`feed_meta` 两个键，不新增表）。
 *
 * 日志红线：只输出 `[feed] personal …` + 计数 / 耗时 / 枚举；不记检索式 / 标题 / 摘要 / URL / 记忆原文。
 *
 * 依赖注入：`llm` 由调用方给（`feed-generate` 复用它自己的模型依赖与默认值，本模块不重复实现，
 * 也因此不 import `feed-generate`，避免循环）；`search` / `recall` / `state` 可注入，缺省走
 * `@lifediary/llm` 的 `webSearch` / memory-lab CLI（读 `.data/mcp.json` 的 `memory_lab`）/ 无状态
 * （无状态 = 不做空结果冷却）。
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeFeedText, truncateChars } from "./feed-sources.ts";

/** 每轮最多几个检索式（= 最多几次搜索）。 */
export const PERSONAL_MAX_QUERIES = 3;
/** 每个检索式最多取几条命中。 */
export const PERSONAL_MAX_HITS_PER_QUERY = 5;
/** 每轮最多写几张个人卡。 */
export const PERSONAL_MAX_CARDS = 5;
/** 每轮最多几个召回查询（调用方给 2–4 个）。 */
export const PERSONAL_MAX_RECALL_QUERIES = 4;
/** 每个召回查询最多取几条（memory-lab 自己的 config 决定条数，这里再兜一层上限）。 */
export const PERSONAL_RECALL_LIMIT = 12;
/** 一轮最多收多少条召回进模型输入（防输入爆长）。 */
export const PERSONAL_MAX_RECALL_TOTAL = 24;
/** 一轮最多收多少条推送候选（个人池）进模型输入。 */
export const PERSONAL_MAX_INBOX = 12;
/** 记忆库召回证据前缀：与 harness 自己的 `memory:<id>` 区分。 */
export const PERSONAL_RECALL_EVIDENCE_PREFIX = "memlab:";

const MAX_QUERY_CHARS = 60;
const MAX_WHY_CHARS = 120;
const MAX_PROFILE_CHARS = 4000;
const MAX_INSTRUCTION_CHARS = 1000;
const MAX_MEMORY_HINTS = 12;
const MAX_MEMORY_HINT_CHARS = 160;
const MAX_AVOID_HINTS = 12;
const MAX_AVOID_CHARS = 80;
const MAX_HIT_TITLE_CHARS = 120;
const MAX_HIT_SUMMARY_CHARS = 400;
const MAX_INBOX_TEXT_CHARS = 600;
const MAX_INBOX_SOURCE_CHARS = 48;
const MAX_LLM_INPUT_CHARS = 16_000;
const DEFAULT_SEARCH_TIMEOUT_MS = 20_000;
const DEFAULT_MODEL_TIMEOUT_MS = 20_000;
const DEFAULT_RECALL_TIMEOUT_MS = 10_000;
/** 召回整段预算：再慢也不能把出题 / 检索 / 写卡的时间吃掉。 */
const RECALL_STAGE_BUDGET_MS = 20_000;
const DEFAULT_BUDGET_MS = 60_000;

/** 空结果冷却的 `feed_meta` 键（不新增表）。 */
export const PERSONAL_EMPTY_STREAK_KEY = "personal_empty_streak";
export const PERSONAL_SKIP_UNTIL_KEY = "personal_skip_until";
const EMPTY_STREAK_LIMIT = 2;
const EMPTY_COOLDOWN_MS = 30 * 60_000;

export interface PersonalSearchHit {
	title: string;
	url: string;
	summary: string;
}

export interface PersonalMemoryHint {
	/** 记忆 id（只用于排除已看过的证据，不进提示词、不当 evidence）。 */
	id: string;
	/** 脱敏后的记忆摘要（只作判断依据）。 */
	text: string;
}

export interface PersonalRecallHit {
	id: string;
	text: string;
	kind?: string;
	date?: string;
}

/**
 * 个人池候选（2026-12-24 推送入口 `POST /api/v1/agent/feed/ingest` 收进来的条目）：
 * 带正文，只当**可选输入**——出题时当线索、写卡时可以引用（evidence = 它的 url），
 * 不是主要来源。
 */
export interface PersonalInboxItem {
	/** 候选表里的 id（只用于回执「已评估」，不进提示词、不当 evidence）。 */
	id: string;
	title: string;
	/** http(s) 链接；没有链接的条目只能当线索，不能当证据。 */
	url: string | null;
	sourceName: string | null;
	text: string;
	publishedAt: string;
}

export interface PersonalLlmInput {
	system: string;
	user: string;
	timeoutMs: number;
}

export interface PersonalLlmDeps {
	available?: () => boolean | Promise<boolean>;
	complete?: (input: PersonalLlmInput) => Promise<string | null>;
}

export interface PersonalSearchDeps {
	configured?: () => boolean | Promise<boolean>;
	search?: (
		query: string,
		count: number,
		timeoutMs: number,
	) => Promise<PersonalSearchHit[] | null>;
}

/**
 * 记忆库召回（memory-lab 一路）的可注入接口。
 * 缺省实现 = 读 `.data/mcp.json` 的 `memory_lab`（command + cwd），跑
 * `python -m service.cli recall "<query>" --json`；`configured` 缺省 = 命令与目录都在。
 */
export interface PersonalRecallDeps {
	configured?: () => boolean | Promise<boolean>;
	recall?: (
		query: string,
		limit: number,
		timeoutMs: number,
	) => Promise<PersonalRecallHit[] | null>;
}

/** 空结果冷却用的读写口（生产 = `FeedStore.getMeta` / `setMeta`）。 */
export interface PersonalMetaDeps {
	get(key: string): string | null;
	set(key: string, value: string): void;
}

export interface PersonalDraft {
	title: string;
	summary: string;
	reason: string;
	tags: string[];
	/** 证据：本轮检索命中的 url，或本轮召回的 `memlab:<id>`。 */
	evidence: string;
	/** url 证据 → 该 url；记忆证据 → null。 */
	link: string | null;
	/** 来源名（url 证据 = 站点 host；记忆证据 = 「我的记忆」）。 */
	sourceName: string | null;
}

export type PersonalOutcome =
	| "off"
	| "cooldown"
	| "no-llm"
	| "no-search"
	| "no-query"
	| "no-hits"
	| "fail"
	| "ok";

export interface PersonalGenerationResult {
	state: PersonalOutcome;
	drafts: PersonalDraft[];
	queries: string[];
	/** 真发出去的搜索次数。 */
	searched: number;
	/** 收进写卡输入的命中条数（去重后）。 */
	hits: number;
	/** 收进写卡输入的召回条数（去重后）。 */
	recalled: number;
	/** 收进写卡输入的推送候选条数（个人池，去重后）。 */
	inbox?: number;
	/** 真进写卡输入的推送候选 id（调用方据此标记「已评估」）。 */
	inboxIds?: string[];
	/** 被证据校验 / 去重 / 截断丢掉的卡数。 */
	dropped: number;
}

export interface PersonalGenerationInput {
	now: Date;
	profile: string;
	instruction: string;
	/** 近期记忆摘要（判断依据；不当作 evidence、不进卡片）。 */
	memories?: readonly PersonalMemoryHint[];
	/** 已看过 / 已评估过的证据（url 或 `memlab:<id>`）：本轮不再出题、不再写卡。 */
	excludeEvidence?: readonly string[];
	/**
	 * 召回查询（2–4 个；来源 = 画像方向 + 最近会话 / 任务里的项目名与工具名）。
	 * 不给 = 本轮不召回。
	 */
	recallQueries?: readonly string[];
	/** 个人池候选（推送入口收进来的条目，带正文；只当可选输入）。 */
	inbox?: readonly PersonalInboxItem[];
	llm?: PersonalLlmDeps;
	search?: PersonalSearchDeps;
	recall?: PersonalRecallDeps;
	state?: PersonalMetaDeps;
	log?: (line: string) => void;
	/** 联网开关（`FEED_PERSONAL_SEARCH`）。 */
	searchEnabled?: boolean;
	/** 召回开关（`FEED_PERSONAL_RECALL`）。 */
	recallEnabled?: boolean;
	budgetMs?: number;
	searchTimeoutMs?: number;
	modelTimeoutMs?: number;
	recallTimeoutMs?: number;
}

const QUERY_SYSTEM_PROMPT = [
	"你在为一位用户判断「现在有什么值得他看的东西」。",
	"输入包含：他的长期画像 profile、动态版块说明 instruction、近期记忆摘要 memories、已经看过的证据 avoid。",
	"任务：想出最多 3 个联网检索式，每个附一句「为什么现在值得看」。",
	"规则：",
	"1. 检索式要具体、可检索（关键词组合，不是完整问句），每条 ≤ 60 字。",
	"2. 只能从 profile / memories / instruction 已经写明的方向出发，不得凭空编造他不关心的话题。",
	"3. avoid 里出现过的东西不要再围绕它出题。",
	"4. 没有值得看的就输出空数组，不要凑数。",
	"5. 不要输出 URL，不要输出记忆原文。",
	"",
	'输出严格 JSON：{"queries":[{"q":"…","why":"…"}]}',
	"只输出 JSON，不要解释，不要 markdown 围栏。",
].join("\n");

/** 出题阶段有召回结果时才追加的一段（没有召回时提示词与上面逐字一致）。 */
const QUERY_RECALL_PROMPT = [
	"输入还包含 recalledMemories（本轮从记忆库召回的片段：类型 / 日期 / 摘要）：它们是判断依据，",
	"可以据此判断他最近在关心什么、现在什么值得看；但不要输出记忆原文，也不要围绕已经过去太久的事出题。",
].join("\n");

const CARD_SYSTEM_PROMPT = [
	"你在为一位用户写「与我有关」的动态卡片。",
	"输入包含：他的长期画像 profile、动态版块说明 instruction、近期记忆摘要 memories、本轮联网检索结果 hits（title / url / summary）。",
	"任务：从 hits 里挑出最多 5 条真的对他有用、现在值得看的，写成卡片。",
	"规则：",
	"1. 只能使用 hits 里写明的事实；不得编造 hits 之外的信息、数字、结论或链接。",
	"2. 每张卡必须给 evidence：逐字照抄本轮 hits 里某一条的 url。",
	"3. title ≤ 48 字、summary ≤ 220 字、reason ≤ 120 字；中文、答案先行、简洁。",
	"4. reason 说明为什么推给这个人：点出与 profile / memories / instruction 中哪一点有关，要具体，不要空泛夸奖。",
	"5. tags 最多 5 个，每个 ≤ 16 字。",
	"6. 记忆只作判断依据：不得把 memories 里的私人原话写进卡片。",
	"7. 写不出来就少写或输出空数组，不许凑数。",
	"",
	'输出严格 JSON：{"items":[{"title":"…","summary":"…","reason":"…","tags":["…"],"evidence":"https://…"}]}',
	"只输出 JSON，不要解释，不要 markdown 围栏。",
].join("\n");

/** 写卡阶段有召回结果时才追加的一段（没有召回时提示词与上面逐字一致）。 */
const CARD_RECALL_PROMPT = [
	"输入还包含 recalledMemories（本轮从记忆库召回的片段：id / 类型 / 日期 / 摘要）。",
	"evidence 也可以写成 memlab:<id>（id 逐字照抄本轮 recalledMemories 里的某一条），",
	"但这种卡片只能写记忆指向的那件事本身，不得把记忆原话写进标题 / 摘要 / 理由；",
	"记忆里没有写明的时间、数字、结论一律不许补。",
].join("\n");

/** 出题阶段有推送候选时才追加的一段（没有候选时提示词与上面逐字一致）。 */
const QUERY_INBOX_PROMPT = [
	"输入还包含 pushed（我自己的信息源刚推来的条目：标题 / 来源）。",
	"它们只是线索：可以据此判断现在什么值得看，但不要围绕已经看过的东西出题。",
].join("\n");

/** 写卡阶段有推送候选时才追加的一段（没有候选时提示词与上面逐字一致）。 */
const CARD_INBOX_PROMPT = [
	"输入还包含 pushed（我自己的信息源推来的条目：title / url / sourceName / text 正文）。",
	"可以从 pushed 里写卡：evidence 逐字照抄其中某一条的 url（没有 url 的条目不能当证据）；",
	"只能使用该条正文里写明的事实，不得补正文之外的信息；也可以完全不用 pushed。",
].join("\n");

function stripCodeFence(raw: string): string {
	const text = raw.trim();
	const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
	return match ? match[1]!.trim() : text;
}

function sha256Short(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

function cleanTags(tags: readonly unknown[]): string[] {
	const out: string[] = [];
	for (const raw of tags) {
		if (typeof raw !== "string") continue;
		const tag = sanitizeFeedText(raw, 16);
		if (!tag || out.includes(tag)) continue;
		out.push(tag);
		if (out.length >= 5) break;
	}
	return out;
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

async function safeBool(fn: (() => boolean | Promise<boolean>) | undefined): Promise<boolean> {
	if (!fn) return false;
	try {
		return Boolean(await fn());
	} catch {
		return false;
	}
}

/** 证据归一化（只用于比对，不改写回库值）：去首尾空白、去掉结尾斜杠。 */
function normalizeEvidence(value: string): string {
	return value.trim().replace(/\/+$/, "");
}

/** 记忆库召回证据：`memlab:<id>`。 */
export function recallEvidenceOf(id: string): string {
	return `${PERSONAL_RECALL_EVIDENCE_PREFIX}${id.trim()}`;
}

export interface PersonalQuery {
	q: string;
	why: string;
}

/** 严格 JSON（容忍 markdown code fence）；`queries` 不是数组 → null（调用方按失败处理）。 */
export function parsePersonalQueries(raw: string): PersonalQuery[] | null {
	const text = stripCodeFence(raw);
	if (!text) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	let items: unknown;
	if (Array.isArray(parsed)) items = parsed;
	else if (parsed && typeof parsed === "object") {
		const obj = parsed as Record<string, unknown>;
		items = Array.isArray(obj.queries) ? obj.queries : undefined;
	}
	if (!Array.isArray(items)) return null;

	const out: PersonalQuery[] = [];
	const seen = new Set<string>();
	for (const entry of items) {
		if (out.length >= PERSONAL_MAX_QUERIES) break;
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const row = entry as Record<string, unknown>;
		const q = sanitizeFeedText(typeof row.q === "string" ? row.q : "", MAX_QUERY_CHARS);
		if (!q) continue;
		const key = q.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({
			q,
			why: sanitizeFeedText(typeof row.why === "string" ? row.why : "", MAX_WHY_CHARS),
		});
	}
	return out;
}

export interface PersonalRawCard {
	title: string;
	summary: string;
	reason: string;
	tags: string[];
	evidence: string;
}

/** 严格 JSON（容忍 code fence）；`items` 不是数组 → null。空字段的条目直接丢。 */
export function parsePersonalCards(raw: string): PersonalRawCard[] | null {
	const text = stripCodeFence(raw);
	if (!text) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	let items: unknown;
	if (Array.isArray(parsed)) items = parsed;
	else if (parsed && typeof parsed === "object") {
		const obj = parsed as Record<string, unknown>;
		items = Array.isArray(obj.items) ? obj.items : undefined;
	}
	if (!Array.isArray(items)) return null;

	const out: PersonalRawCard[] = [];
	for (const entry of items) {
		if (out.length >= PERSONAL_MAX_CARDS * 2) break;
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const row = entry as Record<string, unknown>;
		const title = sanitizeFeedText(typeof row.title === "string" ? row.title : "", 48);
		const summary = sanitizeFeedText(typeof row.summary === "string" ? row.summary : "", 220);
		const reason = sanitizeFeedText(typeof row.reason === "string" ? row.reason : "", 120);
		const evidence = typeof row.evidence === "string" ? row.evidence.trim() : "";
		if (!title || !summary || !reason || !evidence) continue;
		out.push({
			title,
			summary,
			reason,
			tags: cleanTags(Array.isArray(row.tags) ? row.tags : []),
			evidence,
		});
	}
	return out;
}

/**
 * 解析 memory-lab `service.cli recall --json` 的输出。
 * CLI 可能在 JSON 前打日志行（例如 `[rerank] ok=1 …`），所以从第一个以 `{` 开头的行起再试一次；
 * `evidence` 不是数组 → null（调用方按「本查询召回失败」处理）。
 */
export function parseRecallOutput(stdout: string): PersonalRecallHit[] | null {
	const text = (stdout ?? "").trim();
	if (!text) return null;
	const tryParse = (raw: string): unknown => {
		try {
			return JSON.parse(raw);
		} catch {
			return null;
		}
	};
	let parsed = tryParse(text);
	if (!parsed) {
		const lines = text.split(/\r?\n/);
		for (let index = 0; index < lines.length; index += 1) {
			if (!lines[index]!.trimStart().startsWith("{")) continue;
			parsed = tryParse(lines.slice(index).join("\n"));
			if (parsed) break;
		}
	}
	if (!parsed || typeof parsed !== "object") return null;
	const evidence = (parsed as { evidence?: unknown }).evidence;
	if (!Array.isArray(evidence)) return null;

	const out: PersonalRecallHit[] = [];
	for (const entry of evidence) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const row = entry as Record<string, unknown>;
		const id = typeof row.id === "string" ? row.id.trim() : "";
		if (!id) continue;
		out.push({
			id,
			text: typeof row.text === "string" ? row.text : "",
			kind: typeof row.kind === "string" ? row.kind : undefined,
			date: typeof row.date === "string" ? row.date : undefined,
		});
	}
	return out;
}

/** 个人卡去重键：记忆证据可读（`personal:memlab:<id>`），url 证据走哈希。 */
export function personalDedupeKey(evidence: string): string {
	const text = evidence.trim();
	if (text.startsWith(PERSONAL_RECALL_EVIDENCE_PREFIX)) return `personal:${text}`;
	return `personal:url:${sha256Short(text)}`;
}

/** 个人卡来源名：url 证据取站点 host，记忆证据固定「我的记忆」。 */
export function personalSourceName(evidence: string): string | null {
	const text = evidence.trim();
	if (text.startsWith(PERSONAL_RECALL_EVIDENCE_PREFIX)) return "我的记忆";
	try {
		const host = new URL(text).host;
		return sanitizeFeedText(host, 48) || null;
	} catch {
		return null;
	}
}

async function defaultSearchConfigured(): Promise<boolean> {
	try {
		const llm = await import("@lifediary/llm");
		return Boolean(llm.searchConfigured());
	} catch {
		return false;
	}
}

async function defaultSearch(
	query: string,
	count: number,
	timeoutMs: number,
): Promise<PersonalSearchHit[] | null> {
	try {
		const llm = await import("@lifediary/llm");
		const result = await llm.webSearch(query, count, { timeoutMs });
		if (!result.ok) return null;
		return result.hits.map((hit) => ({
			title: String(hit.title ?? ""),
			url: String(hit.url ?? ""),
			summary: String(hit.summary ?? ""),
		}));
	} catch {
		return null;
	}
}

interface MemoryLabConfig {
	command: string;
	cwd: string;
}

/** 读 `.data/mcp.json` 的 `memory_lab`（命令 + 工作目录）；读不到 / 被禁用 → null。 */
function readMemoryLabConfig(): MemoryLabConfig | null {
	try {
		const raw = readFileSync(join(process.cwd(), ".data", "mcp.json"), "utf8");
		const parsed = JSON.parse(raw) as { servers?: Record<string, unknown> };
		const server = parsed?.servers?.memory_lab as
			| { command?: unknown; cwd?: unknown; enabled?: unknown }
			| undefined;
		if (!server || server.enabled === false) return null;
		const command = typeof server.command === "string" ? server.command.trim() : "";
		const cwd = typeof server.cwd === "string" ? server.cwd.trim() : "";
		if (!command || !cwd) return null;
		return { command, cwd };
	} catch {
		return null;
	}
}

async function defaultRecallConfigured(): Promise<boolean> {
	const config = readMemoryLabConfig();
	if (!config) return false;
	try {
		return existsSync(config.command) && existsSync(config.cwd);
	} catch {
		return false;
	}
}

/**
 * 默认召回：memory-lab 只读 CLI（`python -m service.cli recall "<query>" --json`）。
 * CLI 只收 query + `--json`（scope / mode / 条数来自 memory-lab 自己的 config，这里不改它的配置）；
 * 超时 / 非零退出 / 输出不可解析 → null（调用方只跳过这一路召回）。
 */
async function defaultRecall(
	query: string,
	limit: number,
	timeoutMs: number,
): Promise<PersonalRecallHit[] | null> {
	const config = readMemoryLabConfig();
	if (!config) return null;
	const rows = await new Promise<PersonalRecallHit[] | null>((resolve) => {
		let settled = false;
		let stdout = "";
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(config.command, ["-m", "service.cli", "recall", query, "--json"], {
				cwd: config.cwd,
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch {
			resolve(null);
			return;
		}
		const done = (value: PersonalRecallHit[] | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
		};
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				/* 进程已退出 */
			}
			done(null);
		}, Math.max(1000, timeoutMs));
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", () => {
			/* 只丢弃：日志红线，不记召回原文 */
		});
		child.on("error", () => done(null));
		child.on("close", (code) => {
			if (code !== 0) {
				done(null);
				return;
			}
			done(parseRecallOutput(stdout));
		});
	});
	if (!rows) return null;
	return rows.slice(0, Math.max(1, limit));
}

function isHttpUrl(value: string): boolean {
	return /^https?:\/\//i.test(value.trim());
}

function memoryLines(memories: readonly PersonalMemoryHint[]): string[] {
	return memories
		.slice(0, MAX_MEMORY_HINTS)
		.map((memory) => truncateChars(sanitizeFeedText(memory.text, MAX_MEMORY_HINT_CHARS), MAX_MEMORY_HINT_CHARS))
		.filter(Boolean);
}

function avoidLines(excludeEvidence: readonly string[]): string[] {
	return excludeEvidence
		.slice(0, MAX_AVOID_HINTS)
		.map((item) => truncateChars(sanitizeFeedText(item, MAX_AVOID_CHARS), MAX_AVOID_CHARS))
		.filter(Boolean);
}

function emptyResult(state: PersonalOutcome): PersonalGenerationResult {
	return { state, drafts: [], queries: [], searched: 0, hits: 0, recalled: 0, dropped: 0 };
}

/** 空结果冷却：连续两轮空 → 下一轮跳过 30 分钟；出一张卡就清零。 */
function noteOutcome(meta: PersonalMetaDeps | undefined, nowMs: number, empty: boolean): void {
	if (!meta) return;
	try {
		if (!empty) {
			meta.set(PERSONAL_EMPTY_STREAK_KEY, "0");
			meta.set(PERSONAL_SKIP_UNTIL_KEY, "");
			return;
		}
		const raw = Number.parseInt(meta.get(PERSONAL_EMPTY_STREAK_KEY) ?? "0", 10);
		const streak = (Number.isFinite(raw) ? raw : 0) + 1;
		meta.set(PERSONAL_EMPTY_STREAK_KEY, String(streak));
		if (streak >= EMPTY_STREAK_LIMIT) {
			meta.set(PERSONAL_SKIP_UNTIL_KEY, new Date(nowMs + EMPTY_COOLDOWN_MS).toISOString());
		}
	} catch {
		/* 元数据写失败不影响本轮结果 */
	}
}

/** 三段式生成；任何一路坏掉都只回到「本轮不出个人卡」，不抛错。 */
export async function generatePersonalDrafts(
	input: PersonalGenerationInput,
): Promise<PersonalGenerationResult> {
	const started = Date.now();
	const nowMs = input.now.getTime();
	const log = input.log ?? (() => undefined);
	const meta = input.state;
	const budgetMs = input.budgetMs ?? DEFAULT_BUDGET_MS;
	const deadline = started + budgetMs;
	const searchTimeoutMs = input.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
	const modelTimeoutMs = input.modelTimeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
	const recallTimeoutMs = input.recallTimeoutMs ?? DEFAULT_RECALL_TIMEOUT_MS;
	const excluded = new Set((input.excludeEvidence ?? []).map(normalizeEvidence));

	const finish = (result: PersonalGenerationResult, countEmpty: boolean): PersonalGenerationResult => {
		noteOutcome(meta, nowMs, countEmpty && result.drafts.length === 0);
		log(
			`[feed] personal state=${result.state} queries=${result.queries.length} searched=${result.searched} ` +
				`hits=${result.hits} recalled=${result.recalled} inbox=${result.inbox ?? 0} cards=${result.drafts.length} ` +
				`dropped=${result.dropped} durationMs=${Date.now() - started}`,
		);
		return result;
	};

	// 冷却：连续两轮空结果后 30 分钟内不再出题（省模型与搜索）。
	const skipUntil = Date.parse(meta?.get(PERSONAL_SKIP_UNTIL_KEY) ?? "");
	if (Number.isFinite(skipUntil) && nowMs < skipUntil) {
		return finish(emptyResult("cooldown"), false);
	}

	const searchOn = input.searchEnabled !== false;
	const recallQueries = (input.recallQueries ?? [])
		.map((query) => truncateChars(sanitizeFeedText(String(query ?? ""), MAX_QUERY_CHARS), MAX_QUERY_CHARS))
		.filter(Boolean)
		.slice(0, PERSONAL_MAX_RECALL_QUERIES);
	const recallOn = input.recallEnabled !== false && recallQueries.length > 0;
	const inboxGiven = (input.inbox ?? []).length > 0;
	if (!searchOn && !recallOn && !inboxGiven) return finish(emptyResult("off"), false);

	if (!input.llm?.complete) return finish(emptyResult("no-llm"), false);
	if (!(await safeBool(input.llm.available))) return finish(emptyResult("no-llm"), false);

	const searchDeps = input.search ?? {};
	const searchConfigured = searchOn
		? input.search?.configured
			? await safeBool(input.search.configured)
			: await defaultSearchConfigured()
		: false;
	const recallDeps = input.recall ?? {};
	const recallConfigured = recallOn
		? recallDeps.configured
			? await safeBool(recallDeps.configured)
			: await defaultRecallConfigured()
		: false;
	const recallFn = recallConfigured ? (recallDeps.recall ?? defaultRecall) : undefined;
	if (!searchConfigured && !recallFn && !inboxGiven) return finish(emptyResult("no-search"), false);

	// ── 0. 记忆库召回（不开模型；失败只跳过这一路，不影响检索与写卡）────────────
	const recalled: PersonalRecallHit[] = [];
	const recalledIds = new Set<string>();
	if (recallFn) {
		const recallDeadline = Math.min(deadline, Date.now() + RECALL_STAGE_BUDGET_MS);
		for (const query of recallQueries) {
			const remaining = recallDeadline - Date.now();
			if (remaining <= 0) break;
			let rows: PersonalRecallHit[] | null = null;
			try {
				rows = await withTimeout(
					Promise.resolve().then(() =>
						recallFn(query, PERSONAL_RECALL_LIMIT, Math.min(recallTimeoutMs, remaining)),
					),
					Math.min(recallTimeoutMs, remaining),
					null,
				);
			} catch {
				rows = null;
			}
			if (!Array.isArray(rows)) continue;
			for (const row of rows) {
				if (recalled.length >= PERSONAL_MAX_RECALL_TOTAL) break;
				const id = String(row?.id ?? "").trim();
				if (!id || recalledIds.has(id)) continue;
				const evidence = recallEvidenceOf(id);
				if (excluded.has(evidence)) continue;
				recalledIds.add(id);
				recalled.push({
					id,
					text: truncateChars(
						sanitizeFeedText(String(row?.text ?? ""), MAX_MEMORY_HINT_CHARS),
						MAX_MEMORY_HINT_CHARS,
					),
					kind: typeof row?.kind === "string" ? row.kind : undefined,
					date: typeof row?.date === "string" ? row.date : undefined,
				});
			}
		}
	}

	// ── 0.5 个人池候选（推送入口收进来的条目；只当可选输入）──────────────
	const pushed: PersonalInboxItem[] = [];
	const pushedUrls = new Set<string>();
	for (const raw of input.inbox ?? []) {
		if (pushed.length >= PERSONAL_MAX_INBOX) break;
		const id = String(raw?.id ?? "").trim();
		const title = truncateChars(
			sanitizeFeedText(String(raw?.title ?? ""), MAX_HIT_TITLE_CHARS),
			MAX_HIT_TITLE_CHARS,
		);
		if (!id || !title) continue;
		const urlRaw = String(raw?.url ?? "").trim();
		const url = isHttpUrl(urlRaw) ? urlRaw : null;
		if (url) {
			const normalized = normalizeEvidence(url);
			if (pushedUrls.has(normalized) || excluded.has(normalized)) continue;
			pushedUrls.add(normalized);
		}
		pushed.push({
			id,
			title,
			url,
			sourceName:
				sanitizeFeedText(String(raw?.sourceName ?? ""), MAX_INBOX_SOURCE_CHARS) || null,
			text: truncateChars(
				sanitizeFeedText(String(raw?.text ?? ""), MAX_INBOX_TEXT_CHARS),
				MAX_INBOX_TEXT_CHARS,
			),
			publishedAt: String(raw?.publishedAt ?? ""),
		});
	}

	const memoryHintLines = memoryLines(input.memories ?? []);
	const basePayload: Record<string, unknown> = {
		instruction: truncateChars(input.instruction, MAX_INSTRUCTION_CHARS),
		profile: truncateChars(input.profile, MAX_PROFILE_CHARS),
	};
	if (memoryHintLines.length > 0) basePayload.memories = memoryHintLines;
	const avoid = avoidLines([...excluded]);
	if (avoid.length > 0) basePayload.avoid = avoid;
	// 出题只看召回的「类型 / 日期 / 摘要」，不给 id（出题不需要引用记忆）。
	const queryPayload: Record<string, unknown> = { ...basePayload };
	if (recalled.length > 0) {
		queryPayload.recalledMemories = recalled.map((memory) => ({
			kind: memory.kind ?? "",
			date: memory.date ?? "",
			text: memory.text,
		}));
	}
	// 出题只看推送候选的「标题 / 来源」，不给正文也不给 id（出题不需要引用它）。
	if (pushed.length > 0) {
		queryPayload.pushed = pushed.map((item) => ({
			title: item.title,
			sourceName: item.sourceName ?? "",
		}));
	}

	// ── 1. 出题 ────────────────────────────────────────────────
	const remainingForQuery = deadline - Date.now();
	if (remainingForQuery <= 0) return finish(emptyResult("fail"), true);
	const querySystem = [
		QUERY_SYSTEM_PROMPT,
		recalled.length > 0 ? QUERY_RECALL_PROMPT : "",
		pushed.length > 0 ? QUERY_INBOX_PROMPT : "",
	]
		.filter(Boolean)
		.join("\n");
	let queryRaw: string | null = null;
	try {
		queryRaw = await withTimeout(
			Promise.resolve().then(() =>
				input.llm!.complete!({
					system: querySystem,
					user: JSON.stringify(queryPayload),
					timeoutMs: Math.min(modelTimeoutMs, remainingForQuery),
				}),
			),
			Math.min(modelTimeoutMs, remainingForQuery),
			null,
		);
	} catch {
		queryRaw = null;
	}
	if (typeof queryRaw !== "string" || !queryRaw.trim()) return finish(emptyResult("fail"), true);
	const queries = parsePersonalQueries(queryRaw);
	if (!queries) return finish(emptyResult("fail"), true);
	if (queries.length === 0 && pushed.length === 0) return finish(emptyResult("no-query"), true);

	// ── 2. 检索（不开模型；各路独立失败）────────────────────────
	const search = searchDeps.search ?? defaultSearch;
	const hits: PersonalSearchHit[] = [];
	const hitUrls = new Set<string>();
	let searched = 0;
	if (searchConfigured) {
		for (const query of queries) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			searched += 1;
			let rows: PersonalSearchHit[] | null = null;
			try {
				rows = await withTimeout(
					Promise.resolve().then(() =>
						search(query.q, PERSONAL_MAX_HITS_PER_QUERY, Math.min(searchTimeoutMs, remaining)),
					),
					Math.min(searchTimeoutMs, remaining),
					null,
				);
			} catch {
				rows = null;
			}
			if (!Array.isArray(rows)) continue;
			for (const row of rows) {
				const url = String(row?.url ?? "").trim();
				if (!isHttpUrl(url)) continue;
				const normalized = normalizeEvidence(url);
				if (hitUrls.has(normalized) || excluded.has(normalized)) continue;
				hitUrls.add(normalized);
				hits.push({
					title: truncateChars(sanitizeFeedText(String(row?.title ?? ""), MAX_HIT_TITLE_CHARS), MAX_HIT_TITLE_CHARS),
					url,
					summary: truncateChars(
						sanitizeFeedText(String(row?.summary ?? ""), MAX_HIT_SUMMARY_CHARS),
						MAX_HIT_SUMMARY_CHARS,
					),
				});
			}
		}
	}

	if (hits.length === 0 && recalled.length === 0 && pushed.length === 0) {
		const result = emptyResult("no-hits");
		result.queries = queries.map((query) => query.q);
		result.searched = searched;
		return finish(result, true);
	}

	// ── 3. 写卡 ────────────────────────────────────────────────
	const cardPayload: Record<string, unknown> = { ...basePayload };
	if (hits.length > 0) cardPayload.hits = hits.map((hit) => ({ title: hit.title, url: hit.url, summary: hit.summary }));
	if (recalled.length > 0) {
		cardPayload.recalledMemories = recalled.map((memory) => ({
			id: memory.id,
			kind: memory.kind ?? "",
			date: memory.date ?? "",
			text: memory.text,
		}));
	}
	// 推送候选：进模型的只有 title / url / sourceName / text（id 只留在本地用于回执「已评估」）。
	const pushedEntries = pushed.map((item) => ({
		id: item.id,
		entry: {
			title: item.title,
			url: item.url ?? "",
			sourceName: item.sourceName ?? "",
			text: item.text,
		},
	}));
	if (pushedEntries.length > 0) {
		cardPayload.pushed = pushedEntries.map((row) => row.entry);
	}
	let cardUser = JSON.stringify(cardPayload);
	while (cardUser.length > MAX_LLM_INPUT_CHARS) {
		if (Array.isArray(cardPayload.hits) && cardPayload.hits.length > 1) {
			(cardPayload.hits as unknown[]).pop();
		} else if (Array.isArray(cardPayload.recalledMemories) && cardPayload.recalledMemories.length > 1) {
			(cardPayload.recalledMemories as unknown[]).pop();
		} else if (pushedEntries.length > 1) {
			pushedEntries.pop();
			cardPayload.pushed = pushedEntries.map((row) => row.entry);
		} else {
			break;
		}
		cardUser = JSON.stringify(cardPayload);
	}

	// 证据白名单按**最终进模型的输入**建：被裁掉的命中 / 召回 / 推送候选不能当证据（模型看不到它）。
	const allowed = new Map<string, string>();
	for (const hit of (Array.isArray(cardPayload.hits) ? cardPayload.hits : []) as Array<{ url?: unknown }>) {
		const url = String(hit?.url ?? "").trim();
		if (url) allowed.set(normalizeEvidence(url), url);
	}
	for (const memory of (Array.isArray(cardPayload.recalledMemories)
		? cardPayload.recalledMemories
		: []) as Array<{ id?: unknown }>) {
		const id = String(memory?.id ?? "").trim();
		if (!id) continue;
		const evidence = recallEvidenceOf(id);
		allowed.set(evidence, evidence);
	}
	for (const row of pushedEntries) {
		const url = row.entry.url.trim();
		if (url) allowed.set(normalizeEvidence(url), url);
	}

	const remainingForCards = deadline - Date.now();
	if (remainingForCards <= 0) {
		const result = emptyResult("fail");
		result.queries = queries.map((query) => query.q);
		result.searched = searched;
		result.hits = hits.length;
		result.recalled = recalled.length;
		return finish(result, true);
	}
	const system = [
		CARD_SYSTEM_PROMPT,
		recalled.length > 0 ? CARD_RECALL_PROMPT : "",
		pushedEntries.length > 0 ? CARD_INBOX_PROMPT : "",
	]
		.filter(Boolean)
		.join("\n");
	let cardRaw: string | null = null;
	try {
		cardRaw = await withTimeout(
			Promise.resolve().then(() =>
				input.llm!.complete!({
					system,
					user: cardUser,
					timeoutMs: Math.min(modelTimeoutMs, remainingForCards),
				}),
			),
			Math.min(modelTimeoutMs, remainingForCards),
			null,
		);
	} catch {
		cardRaw = null;
	}
	const base: PersonalGenerationResult = {
		state: "fail",
		drafts: [],
		queries: queries.map((query) => query.q),
		searched,
		hits: hits.length,
		recalled: recalled.length,
		dropped: 0,
	};
	if (typeof cardRaw !== "string" || !cardRaw.trim()) return finish(base, true);
	const parsedCards = parsePersonalCards(cardRaw);
	if (!parsedCards) return finish(base, true);

	const drafts: PersonalDraft[] = [];
	const usedEvidence = new Set<string>();
	let dropped = 0;
	for (const card of parsedCards) {
		if (drafts.length >= PERSONAL_MAX_CARDS) {
			dropped += 1;
			continue;
		}
		const normalized = normalizeEvidence(card.evidence);
		const evidence = allowed.get(normalized);
		if (!evidence) {
			// 证据不在本轮（模型编的 url / 记忆 id）→ 整张丢弃。
			dropped += 1;
			continue;
		}
		if (usedEvidence.has(normalized)) {
			dropped += 1;
			continue;
		}
		usedEvidence.add(normalized);
		drafts.push({
			title: card.title,
			summary: card.summary,
			reason: card.reason,
			tags: card.tags,
			evidence,
			link: evidence.startsWith(PERSONAL_RECALL_EVIDENCE_PREFIX) ? null : evidence,
			sourceName: personalSourceName(evidence),
		});
	}

	return finish(
		{
			...base,
			state: "ok",
			drafts,
			dropped,
			// 只有真跑完写卡这一段才回执「已评估」：模型没响应 / 输出不可解析时留给下一轮。
			inbox: pushedEntries.length,
			inboxIds: pushedEntries.map((row) => row.id),
		},
		true,
	);
}
