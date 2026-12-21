/**
 * 个人动态（推荐流）生成、打分与刷新（2026-12-17 E-2）。
 *
 * 方案：`docs/设计方案/2026-12-17-Muse式个人动态（推荐流）方案.md` §5。
 * - 一次 refresh：采集（`feed-sources`）→ 去重 / 抑制 → 预排截断（≤24）→ 有界 LLM 生成
 *   （≤1 次调用、maxTokens 1500、temperature 0.2、可注入超时）→ 缺失类别走确定性本地生成 →
 *   按 `dedupe_key` 唯一去重入库 → 清理。
 * - 无 LLM key / `isFaux()` / 调用失败 / 超时 / 输出不可解析：全部走确定性本地生成，不空转、
 *   不造假卡。只要候选非空，本次刷新至少产出 1 张卡。
 * - 排序：`0.40*recency + 0.25*interest + 0.20*importance + 0.15*sourceWeight`；
 *   列表按 `rank_score DESC, published_at DESC, id DESC`；模型可选哪些候选、怎么写文案，
 *   但排序仍用确定公式。
 * - 单飞 + 节流：并发 refresh 共用一个 Promise；距上次成功刷新不足
 *   `FEED_MIN_REFRESH_SECONDS` 且非 `force` 返回 `generatedBy:"throttled"`。
 * - 日志红线：只记 `[feed]` 前缀 + 计数 / 耗时 / 枚举；不记标题 / 摘要 / 理由 / 正文 /
 *   工具输出 / 令牌 / 完整 URL。
 */

import type { FeedKind, FeedRefreshResponse } from "@lifediary/shared";
import {
	DEFAULT_FEED_INSTRUCTION,
	feedDislikeSuppressDays,
	feedKeepItems,
	feedLlmTimeoutMs,
	feedMaxItemsPerRefresh,
	feedMinRefreshSeconds,
	feedRetentionDays,
} from "./feed-config.ts";
import {
	collectFeedSources,
	memoryKindLabel,
	sanitizeFeedText,
	truncateChars,
	type FeedCandidate,
	type FeedSourceBundle,
	type FeedSourceDeps,
} from "./feed-sources.ts";
import type { FeedGenerator, FeedItemInsert, FeedStore } from "./feed-store.ts";

const DAY_MS = 86_400_000;
const MAX_LLM_CANDIDATES = 24;
const MAX_LLM_CARDS = 12;
const MAX_LLM_INPUT_CHARS = 8000;
/** 说明文字最多补充的关键词数（避免默认说明里的长短语 / 怪词泛滥）。 */
const MAX_INSTRUCTION_KEYWORDS = 8;

const KIND_CAP: Record<FeedKind, number> = {
	memory: 10,
	conversation: 6,
	agent: 6,
	news: 12,
};

const SOURCE_WEIGHT: Record<FeedKind, number> = {
	memory: 1.0,
	conversation: 0.8,
	agent: 0.85,
	news: 0.7,
};

// ── 确定性本地生成 ────────────────────────────────────────────

const STOPWORDS = new Set([
	"我们",
	"你们",
	"他们",
	"她们",
	"这个",
	"那个",
	"这些",
	"那些",
	"什么",
	"怎么",
	"为什么",
	"可以",
	"不能",
	"不是",
	"没有",
	"就是",
	"然后",
	"因为",
	"所以",
	"但是",
	"不过",
	"还有",
	"以及",
	"或者",
	"如果",
	"虽然",
	"一个",
	"一些",
	"一点",
	"一下",
	"自己",
	"觉得",
	"知道",
	"时候",
	"现在",
	"今天",
	"昨天",
	"明天",
	"最近",
	"其实",
	"可能",
	"应该",
	"需要",
	"希望",
	"想要",
	"打算",
	"之前",
	"以后",
	"已经",
	"一直",
	"比较",
	"非常",
	"有点",
	"这样",
	"那样",
	"这里",
	"那里",
	"东西",
	"事情",
	"问题",
	"the",
	"and",
	"for",
	"with",
	"that",
	"this",
	"from",
	"have",
	"will",
	"your",
	"you",
	"are",
	"was",
	"but",
	"not",
	"about",
]);

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(1, value));
}

/** 按标点 / 空白切词，保留 2–8 字、非停用词，去重后取前 40 个（按出现顺序 = 最近优先）。 */
export function extractInterestKeywords(texts: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of texts) {
		const text = String(raw ?? "");
		if (!text.trim()) continue;
		const parts = text.split(/[\s\p{P}\p{S}]+/u);
		for (const rawPart of parts) {
			const part = rawPart.trim();
			if (!part) continue;
			const pieces: string[] = [];
			const regex = /[A-Za-z][A-Za-z0-9+#._-]{1,15}|[\u4e00-\u9fff]{2,}/g;
			let match: RegExpExecArray | null;
			while ((match = regex.exec(part)) !== null) pieces.push(match[0]);
			for (const piece of pieces) {
				let chunks = [piece];
				if (/^[A-Za-z]/.test(piece)) {
					const ascii = piece.toLowerCase();
					chunks = [ascii];
				} else if (Array.from(piece).length > 8) {
					// 长中文串按常见虚词切断，只取 2–8 字的片段
					chunks = piece
						.split(/[的了和与是在我你他她它这那就也都很不吗呢吧啊着过把被给对从到为以于及并或但而且所以因]/)
						.filter(Boolean);
				}
				for (const chunk of chunks) {
					const word = chunk.trim();
					if (!word) continue;
					const length = Array.from(word).length;
					if (length < 2 || length > 8) continue;
					if (/^\d+$/.test(word)) continue;
					if (STOPWORDS.has(word.toLowerCase())) continue;
					if (seen.has(word)) continue;
					seen.add(word);
					out.push(word);
					if (out.length >= 40) return out;
				}
			}
		}
	}
	return out;
}

/** 返回文本里命中的兴趣关键词（大小写不敏感、按关键词顺序）。 */
export function matchedKeywords(text: string, keywords: readonly string[]): string[] {
	const haystack = text.toLowerCase();
	const out: string[] = [];
	for (const keyword of keywords) {
		const needle = keyword.toLowerCase();
		if (!needle) continue;
		if (haystack.includes(needle)) out.push(keyword);
	}
	return out;
}

/** 合并说明文字关键词：保留原有顺序，只追加未见过的词，最多 `limit` 个。 */
function mergeInstructionKeywords(
	base: readonly string[],
	extra: readonly string[],
	limit: number,
): string[] {
	const out = [...base];
	const seen = new Set(out);
	let added = 0;
	for (const keyword of extra) {
		if (added >= limit) break;
		if (!keyword || seen.has(keyword)) continue;
		seen.add(keyword);
		out.push(keyword);
		added += 1;
	}
	return out;
}

function publishedMs(iso: string): number {
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : 0;
}

/** 方案 §5.3 打分公式（0..1）。 */
export function rankScoreFor(
	candidate: Pick<FeedCandidate, "kind" | "title" | "detail" | "publishedAt" | "importance">,
	keywords: readonly string[],
	now: Date,
): number {
	const at = publishedMs(candidate.publishedAt);
	const ageDays = at > 0 ? Math.max(0, (now.getTime() - at) / DAY_MS) : 0;
	const recency = clamp01(1 - ageDays / 14);
	const hits = matchedKeywords(`${candidate.title} ${candidate.detail}`, keywords).length;
	const interest = Math.min(1, hits / 3);
	const importance = clamp01(candidate.importance);
	const sourceWeight = SOURCE_WEIGHT[candidate.kind] ?? 0.7;
	return 0.4 * recency + 0.25 * interest + 0.2 * importance + 0.15 * sourceWeight;
}

function firstSentence(text: string): string {
	const first = text.split(/[。！？!?；;\n]/).map((part) => part.trim()).find(Boolean) ?? "";
	return first || text.trim();
}

function cleanTags(tags: readonly unknown[]): string[] {
	const out: string[] = [];
	for (const raw of tags) {
		if (typeof raw !== "string") continue;
		const tag = sanitizeFeedText(raw, 16);
		if (!tag) continue;
		if (out.includes(tag)) continue;
		out.push(tag);
		if (out.length >= 5) break;
	}
	return out;
}

export interface LocalCardText {
	title: string;
	summary: string;
	reason: string;
	tags: string[];
	link: string | null;
}

/** 确定性本地文案（方案 §5.2）：只用候选真实字段，不调用模型、不编造。 */
export function localCardFor(
	candidate: FeedCandidate,
	keywords: readonly string[],
): LocalCardText {
	const matched = matchedKeywords(`${candidate.title} ${candidate.detail}`, keywords);
	const kw = matched[0];
	const tags = (base: string[], extras: string[]): string[] =>
		cleanTags([...base, ...extras.slice(0, 2)]);

	if (candidate.kind === "memory") {
		const label = memoryKindLabel(candidate.memoryKind ?? "");
		const content = candidate.detail || candidate.title;
		const title =
			truncateChars(firstSentence(content), 40) ||
			`记忆：${label}`;
		const summary = truncateChars(sanitizeFeedText(content, 180), 180);
		let reason: string;
		switch (candidate.memoryKind) {
			case "preference":
				reason = kw ? `你提过偏好：${kw}` : "你之前写下的偏好";
				break;
			case "fact":
				reason = kw ? `你记过这件事，和「${kw}」有关` : "你记过这件事";
				break;
			case "episode":
				reason = "你之前提过的经历";
				break;
			case "intention":
				reason = "你说过打算做这件事";
				break;
			case "entity":
				reason = "你记过的对象";
				break;
			case "experience":
				reason = "之前总结过的做法";
				break;
			default:
				reason = "你记下的一件小事";
		}
		return {
			title: truncateChars(title, 48),
			summary,
			reason: truncateChars(reason, 120),
			tags: tags([label], matched),
			link: null,
		};
	}

	if (candidate.kind === "conversation") {
		const label = truncateChars(candidate.title || candidate.detail, 24);
		const summaryBody = truncateChars(candidate.detail || candidate.title, 120);
		return {
			title: truncateChars(`会话「${label}」`, 48),
			summary: truncateChars(`最近聊过：${summaryBody}`, 220),
			reason: truncateChars(
				kw ? `和你在意的「${kw}」有关` : "你最近在聊的话题",
				120,
			),
			tags: tags(["对话"], matched),
			link: null,
		};
	}

	if (candidate.kind === "agent") {
		const taskTitle = truncateChars(candidate.taskTitle || "任务", 32);
		if (candidate.agentSubkind === "report") {
			const summary = truncateChars(
				candidate.detail || `任务「${truncateChars(taskTitle, 20)}」已完成`,
				160,
			);
			return {
				title: truncateChars(`任务完成：${taskTitle}`, 48),
				summary,
				reason: "你在电脑上派的那件事有了结果",
				tags: tags(["任务"], matched),
				link: null,
			};
		}
		const find = truncateChars(
			firstSentence(candidate.detail) || candidate.title,
			32,
		);
		return {
			title: truncateChars(`电脑上发现：${find || "一个结果"}`, 48),
			summary: truncateChars(candidate.detail || `任务「${taskTitle}」里的一个发现`, 160),
			reason: truncateChars(`来自你在电脑上的任务「${truncateChars(taskTitle, 20)}」`, 120),
			tags: cleanTags(["电脑活动", "任务"]),
			link: null,
		};
	}

	// news
	const title = truncateChars(candidate.title, 48);
	const summary = truncateChars(candidate.detail || candidate.title, 180);
	let reason: string;
	if (kw) {
		reason = `和你关注的「${kw}」有关`;
	} else if (candidate.newsReason && candidate.newsReason.trim()) {
		reason = `今日 AI 精选：${truncateChars(candidate.newsReason, 80)}`;
	} else {
		reason = "今天的 AI 资讯精选";
	}
	return {
		title,
		summary,
		reason: truncateChars(reason, 120),
		tags: cleanTags(["资讯", candidate.category ?? "", candidate.sourceName ?? ""]),
		link: candidate.link,
	};
}

// ── 候选预处理（去重 / 抑制 / 截断）────────────────────────────

interface ScoredCandidate extends FeedCandidate {
	rankScore: number;
}

function normalizeTitleForDedupe(title: string): string {
	return title.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function bigramSet(text: string): Set<string> {
	const chars = Array.from(text);
	const set = new Set<string>();
	if (chars.length < 2) {
		if (text) set.add(text);
		return set;
	}
	for (let i = 0; i < chars.length - 1; i += 1) {
		set.add(`${chars[i]}${chars[i + 1]}`);
	}
	return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 && b.size === 0) return 0;
	let intersection = 0;
	for (const item of a) if (b.has(item)) intersection += 1;
	const union = a.size + b.size - intersection;
	return union > 0 ? intersection / union : 0;
}

function compareScored(a: ScoredCandidate, b: ScoredCandidate): number {
	if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
	const at = publishedMs(a.publishedAt);
	const bt = publishedMs(b.publishedAt);
	if (bt !== at) return bt - at;
	return a.dedupeKey < b.dedupeKey ? -1 : a.dedupeKey > b.dedupeKey ? 1 : 0;
}

export function prepareCandidates(
	candidates: readonly FeedCandidate[],
	options: {
		keywords: readonly string[];
		now: Date;
		maxItems: number;
		existingDedupeKeys?: ReadonlySet<string>;
		suppressedSourceRefs?: ReadonlySet<string>;
		suppressedDedupeKeys?: ReadonlySet<string>;
	},
): { selected: ScoredCandidate[]; skipped: number } {
	const existing = options.existingDedupeKeys ?? new Set<string>();
	const supRefs = options.suppressedSourceRefs ?? new Set<string>();
	const supKeys = options.suppressedDedupeKeys ?? new Set<string>();
	let skipped = 0;

	const filtered: FeedCandidate[] = [];
	for (const candidate of candidates) {
		if (!candidate || !candidate.dedupeKey || !candidate.sourceRef) {
			skipped += 1;
			continue;
		}
		if (existing.has(candidate.dedupeKey)) {
			skipped += 1;
			continue;
		}
		if (supRefs.has(candidate.sourceRef) || supKeys.has(candidate.dedupeKey)) {
			skipped += 1;
			continue;
		}
		filtered.push(candidate);
	}

	// 同一 sourceRef 只留最新一条
	const bySourceRef = new Map<string, ScoredCandidate>();
	for (const candidate of filtered) {
		const scored: ScoredCandidate = {
			...candidate,
			rankScore: rankScoreFor(candidate, options.keywords, options.now),
		};
		const current = bySourceRef.get(candidate.sourceRef);
		if (!current) {
			bySourceRef.set(candidate.sourceRef, scored);
			continue;
		}
		skipped += 1;
		const newer =
			publishedMs(scored.publishedAt) > publishedMs(current.publishedAt) ||
			(publishedMs(scored.publishedAt) === publishedMs(current.publishedAt) &&
				scored.rankScore > current.rankScore);
		if (newer) bySourceRef.set(candidate.sourceRef, scored);
	}

	// 近似标题去重（bigram Jaccard ≥ 0.85，保留分数高者）
	const titleSorted = [...bySourceRef.values()].sort(compareScored);
	const uniqueByTitle: ScoredCandidate[] = [];
	const titleBigrams = new Map<string, Set<string>>();
	for (const candidate of titleSorted) {
		const normalized = normalizeTitleForDedupe(candidate.title);
		const grams = bigramSet(normalized);
		let duplicate = false;
		for (const kept of uniqueByTitle) {
			const keptGrams = titleBigrams.get(kept.dedupeKey)!;
			if (jaccard(grams, keptGrams) >= 0.85) {
				duplicate = true;
				break;
			}
		}
		if (duplicate) {
			skipped += 1;
			continue;
		}
		uniqueByTitle.push(candidate);
		titleBigrams.set(candidate.dedupeKey, grams);
	}

	// 每类上限 + 合并后上限
	const perKind: Record<FeedKind, ScoredCandidate[]> = {
		memory: [],
		conversation: [],
		agent: [],
		news: [],
	};
	for (const candidate of uniqueByTitle) {
		const bucket = perKind[candidate.kind];
		if (!bucket) {
			skipped += 1;
			continue;
		}
		if (bucket.length < KIND_CAP[candidate.kind]) bucket.push(candidate);
		else skipped += 1;
	}
	const merged = (Object.values(perKind) as ScoredCandidate[][])
		.flat()
		.sort(compareScored);
	const cap = Math.max(1, Math.min(MAX_LLM_CANDIDATES, options.maxItems));
	if (merged.length > cap) skipped += merged.length - cap;
	return { selected: merged.slice(0, cap), skipped };
}

// ── LLM 生成（有界一次调用）───────────────────────────────────

export interface FeedLlmInput {
	system: string;
	user: string;
	timeoutMs: number;
}

export interface FeedLlmDeps {
	available?: () => boolean | Promise<boolean>;
	complete?: (input: FeedLlmInput) => Promise<string | null>;
}

const FEED_LLM_SYSTEM_PROMPT = [
	"你在为一位用户生成「个人动态」推荐卡片。",
	"只根据给定的候选素材，从候选里挑出最多 12 条值得看的，输出每条的标题、摘要、推荐理由与标签。",
	"",
	"规则：",
	"1. 只能使用候选里写明的事实；不得编造候选之外的信息、链接或来源。",
	"2. ref 必须原样来自输入候选的 ref，不得新增 ref。",
	"3. 不要输出 link 字段；链接由服务端按候选带入。",
	"4. title ≤ 48 字、summary ≤ 220 字、reason ≤ 120 字；中文、答案先行、简洁。",
	"5. reason 说明为什么推给这个用户：点出与用户兴趣关键词或近期活动的关联。",
	"6. tags 最多 5 个，每个 ≤ 16 字。",
	"7. 每个 ref 最多出现一次；没有值得推的就输出空数组。",
	"8. 输入里的 instruction 是用户的动态版块说明：在不违反以上规则的前提下优先遵循；仍只能从候选里选，不得编造候选之外的信息。",
	"",
	'输出严格 JSON：{"items":[{"ref":"c1","title":"…","summary":"…","reason":"…","tags":["…"]}]}',
	"只输出 JSON，不要解释，不要 markdown 围栏。",
].join("\n");

function stripCodeFence(raw: string): string {
	const text = raw.trim();
	const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
	return match ? match[1]!.trim() : text;
}

export interface ParsedLlmCard {
	ref: string;
	title: string;
	summary: string;
	reason: string;
	tags: string[];
}

/** 严格 JSON（容忍 markdown code fence）；字段非法 / ref 不存在 / 空字段的条目丢弃。 */
export function parseFeedLlmOutput(
	raw: string,
	validRefs: ReadonlySet<string>,
): ParsedLlmCard[] | null {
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

	const seenRefs = new Set<string>();
	const out: ParsedLlmCard[] = [];
	for (const entry of items) {
		if (out.length >= MAX_LLM_CARDS) break;
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const row = entry as Record<string, unknown>;
		const ref = typeof row.ref === "string" ? row.ref.trim() : "";
		if (!ref || !validRefs.has(ref) || seenRefs.has(ref)) continue;
		const title = sanitizeFeedText(typeof row.title === "string" ? row.title : "", 48);
		const summary = sanitizeFeedText(typeof row.summary === "string" ? row.summary : "", 220);
		const reason = sanitizeFeedText(typeof row.reason === "string" ? row.reason : "", 120);
		if (!title || !summary || !reason) continue;
		const rawTags = Array.isArray(row.tags) ? row.tags : [];
		const tags = cleanTags(rawTags);
		seenRefs.add(ref);
		out.push({ ref, title, summary, reason, tags });
	}
	return out;
}

async function defaultLlmAvailable(): Promise<boolean> {
	try {
		const llm = await import("@lifediary/llm");
		return Boolean(llm.readLlmConfig()) && !llm.isFaux();
	} catch {
		return false;
	}
}

async function defaultLlmComplete(input: FeedLlmInput): Promise<string | null> {
	try {
		const llm = await import("@lifediary/llm");
		const pi = await import("@earendil-works/pi-ai");
		const config = llm.readLlmConfig();
		if (!config || llm.isFaux()) return null;
		const ref = llm.auxiliaryModel("extract", { current: config.model }) ?? config.model;
		const models = llm.currentModels();
		const model = models.getModel(ref.provider, ref.modelId);
		if (!model) return null;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), input.timeoutMs);
		const call = models
			.completeSimple(
				model,
				{
					systemPrompt: input.system,
					messages: [{ role: "user", content: input.user, timestamp: Date.now() }],
				},
				{ signal: controller.signal, maxTokens: 1500, temperature: 0.2 },
			)
			.then((response) => {
				if (response.stopReason === "error" || response.stopReason === "aborted") return null;
				return pi.contentText(response.content) || null;
			})
			.catch(() => null)
			.finally(() => clearTimeout(timer));
		return await withTimeout(call, input.timeoutMs, null);
	} catch {
		return null;
	}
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

interface LlmGenerationResult {
	state: "ok" | "fail" | "off";
	cards: Array<{
		candidate: ScoredCandidate;
		title: string;
		summary: string;
		reason: string;
		tags: string[];
	}>;
}

async function generateWithLlm(
	prepared: readonly ScoredCandidate[],
	keywords: readonly string[],
	instruction: string,
	llm: FeedLlmDeps | undefined,
	timeoutMs: number,
): Promise<LlmGenerationResult> {
	if (prepared.length === 0) return { state: "off", cards: [] };
	const available = llm?.available ?? defaultLlmAvailable;
	let isAvailable = false;
	try {
		isAvailable = Boolean(await available());
	} catch {
		isAvailable = false;
	}
	if (!isAvailable) return { state: "off", cards: [] };

	const complete = llm?.complete ?? defaultLlmComplete;
	const refMap = new Map<string, ScoredCandidate>();
	const entries: Array<Record<string, unknown>> = [];
	const sorted = [...prepared].sort(compareScored);
	for (const candidate of sorted) {
		const ref = `c${entries.length + 1}`;
		const attempt = {
			ref,
			kind: candidate.kind,
			title: truncateChars(candidate.title, 48),
			detail: truncateChars(candidate.detail, 240),
			time: candidate.publishedAt,
			tags: candidate.tags.slice(0, 5),
			importance: candidate.importance,
		};
		const trialEntries = [...entries, attempt];
		const trialUser = JSON.stringify({
			instruction,
			interests: keywords,
			candidates: trialEntries,
		});
		if (trialUser.length > MAX_LLM_INPUT_CHARS && entries.length > 0) break;
		entries.push(attempt);
		refMap.set(ref, candidate);
	}
	if (entries.length === 0) return { state: "fail", cards: [] };

	const user = JSON.stringify({ instruction, interests: keywords, candidates: entries });
	let raw: string | null = null;
	try {
		raw = await withTimeout(
			Promise.resolve().then(() =>
				complete({ system: FEED_LLM_SYSTEM_PROMPT, user, timeoutMs }),
			),
			timeoutMs,
			null,
		);
	} catch {
		raw = null;
	}
	if (typeof raw !== "string" || !raw.trim()) return { state: "fail", cards: [] };
	const parsed = parseFeedLlmOutput(raw, new Set(refMap.keys()));
	if (!parsed) return { state: "fail", cards: [] };
	const cards: LlmGenerationResult["cards"] = [];
	for (const item of parsed) {
		const candidate = refMap.get(item.ref);
		if (!candidate) continue;
		cards.push({
			candidate,
			title: item.title,
			summary: item.summary,
			reason: item.reason,
			tags: item.tags,
		});
	}
	return { state: "ok", cards };
}

// ── 刷新主流程 ────────────────────────────────────────────────

export interface FeedRuntimeOptions {
	store: FeedStore;
	env?: NodeJS.ProcessEnv;
	now?: () => Date;
	log?: (line: string) => void;
	sources?: FeedSourceDeps;
	/** 测试注入：替换 `collectFeedSources`（默认走真实四路采集）。 */
	collect?: (deps: FeedSourceDeps) => Promise<FeedSourceBundle>;
	llm?: FeedLlmDeps;
	minRefreshSeconds?: number;
}

export interface FeedRuntime {
	refresh(force?: boolean): Promise<FeedRefreshResponse>;
}

function buildInterestTexts(bundle: FeedSourceBundle): string[] {
	const texts: string[] = [];
	const memories = bundle.candidates
		.filter((c) => c.kind === "memory")
		.sort((a, b) => publishedMs(b.publishedAt) - publishedMs(a.publishedAt));
	for (const candidate of memories) texts.push(candidate.detail);
	const conversations = bundle.candidates
		.filter((c) => c.kind === "conversation")
		.sort((a, b) => publishedMs(b.publishedAt) - publishedMs(a.publishedAt));
	for (const candidate of conversations) texts.push(`${candidate.title} ${candidate.detail}`);
	if (bundle.profileText) texts.push(bundle.profileText);
	return texts;
}

export function createFeedRuntime(options: FeedRuntimeOptions): FeedRuntime {
	const env = options.env ?? process.env;
	const log = options.log ?? ((line: string) => console.log(line));
	let inFlight: Promise<FeedRefreshResponse> | null = null;

	const runRefresh = async (force: boolean): Promise<FeedRefreshResponse> => {
		const started = Date.now();
		const now = options.now ? options.now() : new Date();
		const nowIso = now.toISOString();
		const store = options.store;

		const minSeconds =
			options.minRefreshSeconds ?? feedMinRefreshSeconds(env);
		if (!force && minSeconds > 0) {
			const lastRaw = store.getMeta("last_refresh_at");
			const lastMs = Date.parse(lastRaw ?? "");
			if (Number.isFinite(lastMs) && now.getTime() - lastMs < minSeconds * 1000) {
				return {
					ok: true,
					added: 0,
					skipped: 0,
					total: store.countAll(),
					generatedBy: "throttled",
					throttled: true,
					at: nowIso,
				};
			}
		}

		const sourceDeps: FeedSourceDeps = {
			...options.sources,
			store,
			env,
			now: () => now,
			log,
		};
		const collector = options.collect ?? collectFeedSources;
		const bundle = await collector(sourceDeps);
		const instruction = store.getInstruction()?.instruction ?? DEFAULT_FEED_INSTRUCTION;
		const baseKeywords = extractInterestKeywords(buildInterestTexts(bundle));
		const instructionKeywords = extractInterestKeywords([instruction]);
		const keywords = mergeInstructionKeywords(
			baseKeywords,
			instructionKeywords,
			MAX_INSTRUCTION_KEYWORDS,
		);

		const existingKeys = store.existingDedupeKeys(
			bundle.candidates.map((candidate) => candidate.dedupeKey),
		);
		const suppressDays = feedDislikeSuppressDays(env);
		const suppressed = store.recentDisliked(
			new Date(now.getTime() - suppressDays * DAY_MS).toISOString(),
		);
		const maxItems = feedMaxItemsPerRefresh(env);
		const prepared = prepareCandidates(bundle.candidates, {
			keywords,
			now,
			maxItems,
			existingDedupeKeys: existingKeys,
			suppressedSourceRefs: suppressed.sourceRefs,
			suppressedDedupeKeys: suppressed.dedupeKeys,
		});
		let skipped = prepared.skipped;

		const timeoutMs = feedLlmTimeoutMs(env);
		const llmResult = await generateWithLlm(
			prepared.selected,
			keywords,
			instruction,
			options.llm,
			timeoutMs,
		);

		const kindHasLlm = new Set<FeedKind>();
		for (const card of llmResult.cards) kindHasLlm.add(card.candidate.kind);

		const cards: Array<{
			candidate: ScoredCandidate;
			title: string;
			summary: string;
			reason: string;
			tags: string[];
			generator: FeedGenerator;
		}> = llmResult.cards.map((card) => ({
			...card,
			generator: "llm" as FeedGenerator,
		}));
		let localUsed = false;

		const kindsInPrepared = new Set<FeedKind>(
			prepared.selected.map((candidate) => candidate.kind),
		);
		const missingKinds = new Set<FeedKind>();
		for (const kind of kindsInPrepared) {
			if (!kindHasLlm.has(kind)) missingKinds.add(kind);
		}

		if (missingKinds.size > 0) {
			for (const candidate of prepared.selected) {
				if (!missingKinds.has(candidate.kind)) continue;
				const local = localCardFor(candidate, keywords);
				if (!local.title || !local.summary || !local.reason) {
					skipped += 1;
					continue;
				}
				cards.push({
					candidate,
					title: local.title,
					summary: local.summary,
					reason: local.reason,
					tags: local.tags,
					generator: "local",
				});
				localUsed = true;
			}
		}

		// LLM 成功但某类有 LLM 卡片时，其余未选中候选视为 skipped
		for (const candidate of prepared.selected) {
			if (!kindHasLlm.has(candidate.kind)) continue;
			const picked = llmResult.cards.some(
				(card) => card.candidate.dedupeKey === candidate.dedupeKey,
			);
			if (!picked) skipped += 1;
		}

		cards.sort((a, b) => compareScored(a.candidate, b.candidate));

		let added = 0;
		const insertedKeys = new Set<string>();
		for (const card of cards.slice(0, maxItems)) {
			if (insertedKeys.has(card.candidate.dedupeKey)) {
				skipped += 1;
				continue;
			}
			insertedKeys.add(card.candidate.dedupeKey);
			const insert: FeedItemInsert = {
				kind: card.candidate.kind,
				category:
					card.candidate.kind === "news" ? card.candidate.category ?? null : null,
				dedupeKey: card.candidate.dedupeKey,
				title: card.title,
				summary: card.summary,
				reason: card.reason,
				tags: card.tags,
				link: card.candidate.link,
				sourceRef: card.candidate.sourceRef,
				sourceName:
					card.candidate.kind === "news" ? card.candidate.sourceName ?? null : null,
				publishedAt: card.candidate.publishedAt,
				rankScore: card.candidate.rankScore,
				generator: card.generator,
			};
			const id = store.insertItem(insert, nowIso);
			if (id) added += 1;
			else skipped += 1;
		}

		store.prune({
			nowIso,
			retentionDays: feedRetentionDays(env),
			keepItems: feedKeepItems(env),
		});
		store.setMeta("last_refresh_at", nowIso);

		let generatedBy: FeedRefreshResponse["generatedBy"];
		if (llmResult.cards.length === 0) generatedBy = "local";
		else if (localUsed) generatedBy = "mixed";
		else generatedBy = "llm";
		store.setMeta("last_generator", generatedBy);

		const total = store.countAll();
		log(
			`[feed] refresh ok added=${added} skipped=${skipped} llm=${llmResult.state} durationMs=${Date.now() - started}`,
		);
		return {
			ok: true,
			added,
			skipped,
			total,
			generatedBy,
			at: nowIso,
		};
	};

	return {
		refresh(force = false): Promise<FeedRefreshResponse> {
			if (inFlight) return inFlight;
			const run = runRefresh(force).finally(() => {
				if (inFlight === run) inFlight = null;
			});
			inFlight = run;
			return run;
		},
	};
}
