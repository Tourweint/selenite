/**
 * 压缩摘要硬约束账本抽取（2026-12-05 P2a，方案 `docs/设计方案/2026-12-04-压缩摘要分层管理.md`「约束账本（P2）」）。
 *
 * 只做**确定性抽取**：从内核结构化摘要的 `## Constraints & Preferences` 段取 bullet，
 * 从 `## Critical Context` 段只取命中端口 / 路径 / 禁止词的行；不调模型，也不重新摘要。
 * 归一化 key 供账本按会话去重：同 key 新值取代旧值（`constraint_ledger.superseded_at`）。
 *
 * 边界（照方案）：
 *  - 单条 ≤120 字（按 Unicode 码点截断，不补省略号），空白压成单空格；
 *  - 同一句话稳定映射到同一个 key（FNV-1a 32 位，不引依赖）；
 *  - 一次抽取内同 key 只留**第一条**（摘要模板里先出现的是主约束）；
 *  - 只认 bullet 行（`-` / `*` / `+` / `1.`），段外内容与更深的子标题一律不看。
 *
 * 注入文本的格式化也在本文件（P2b `formatConstraintLedger`）；实际挂到请求尾部由
 * `agent/constraint-ledger-provider.ts` 负责，本文件不读库、不看开关。
 */

export interface ConstraintCandidate {
	/** 归一化键：`port` / `path:<basename>` / `forbid:<hash>` / `pref:<hash>` / `clause:<hash>`。 */
	key: string;
	/** 原文短句（≤120 字）；端口归一为 `端口 <n>`，路径只留路径本身。 */
	value: string;
}

/** 单条上限（字）。超长按码点截断，不补省略号（保证 ≤120）。 */
export const MAX_CONSTRAINT_VALUE_CHARS = 120;

/** 每会话 active 行上限（方案常量）。 */
export const MAX_ACTIVE_CONSTRAINTS = 12;

/** 尾部注入块的固定抬头（P2b；方案「注入」段原文）。 */
export const CONSTRAINT_LEDGER_HEADER = "【本会话硬约束（压缩后仍需遵守）】";

/** 注入总长上限（字，含抬头；方案常量）。 */
export const MAX_LEDGER_INJECTION_CHARS = 400;

/** 单次注入最多几条：active 最多 12 条，尾部小预算只取最近的 8 条（方案常量）。 */
export const MAX_LEDGER_INJECTION_ITEMS = 8;

const SECTION_CONSTRAINTS = "constraints & preferences";
const SECTION_CRITICAL = "critical context";

/**
 * 端口：中文「端口 8120」/「端口固定 8120」/「端口改成 8120」，或英文「port 8120」。
 * 数字前允许少量非数字字符（模板常写「端口固定」「端口是」），但不跨行。
 */
const PORT_PATTERNS: readonly RegExp[] = [
	/端口[^\d\n]{0,10}(\d{1,5})/,
	/\bport\b[^\d\n]{0,16}(\d{1,5})/i,
];

/** Windows 盘符路径：`D:\Projects\...` / `D:/Projects/...`。 */
const WINDOWS_PATH_RE = /[A-Za-z]:[\\/][^\s，。；;、）)】\]"'`<>|]+/;

/** POSIX 路径：至少两段，段只认 ASCII 文件名安全字符（避免把「禁止/不要」当路径）。 */
const POSIX_PATH_RE = /\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+/;

/**
 * 禁止 / 限制词。`别` 用否定后顾排除「特别 / 区别 / 分别 / 个别 / 类别 / 级别 / 性别 / 识别」
 * 这类普通词，否则几乎所有句子都会被归成 forbid。
 */
const FORBID_RE = /禁止|不要|不能|不准|一律|(?<![特分区个类级性识])别/;

/** 语言 / 汇报 / 格式偏好。 */
const PREF_RE = /用中文|用英文|汇报|格式|pdf|页/i;

/** `(none)` / 纯「无」这类占位 bullet 不算约束。 */
const NONE_VALUES = new Set(["(none)", "none", "无", "（无）", "(无)"]);

/**
 * FNV-1a 32 位（按 Unicode 码点逐字）。只用于稳定 key，不是安全哈希：
 * 同一句话（归一化后）永远同一个 key，不同句子理论上可能撞，但概率足够低。
 */
function fnv1a(text: string): string {
	let hash = 0x811c9dc5;
	for (const char of text) {
		hash ^= char.codePointAt(0) ?? 0;
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

/** 哈希前归一化：空白压成单空格、整体小写（英文大小写不应产生两个 key）。 */
function normalizedForHash(text: string): string {
	return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function hashKey(text: string): string {
	return fnv1a(normalizedForHash(text));
}

/** 压空白 + 按码点截到 120 字。 */
function clipValue(raw: string): string {
	const text = String(raw ?? "").replace(/\s+/g, " ").trim();
	if (!text) return "";
	const chars = [...text];
	return chars.length > MAX_CONSTRAINT_VALUE_CHARS
		? chars.slice(0, MAX_CONSTRAINT_VALUE_CHARS).join("")
		: text;
}

/** 去掉路径尾部可能粘上的句读（正则里保留了 `.` 给扩展名）。 */
function cleanPath(raw: string): string {
	return raw.replace(/[.,;:!?]+$/, "");
}

/** 取第一段命中的路径（Windows / POSIX 谁先出现用谁）。 */
function firstPath(text: string): string | null {
	const windows = WINDOWS_PATH_RE.exec(text);
	const posix = POSIX_PATH_RE.exec(text);
	if (windows && posix) {
		return cleanPath(windows.index <= posix.index ? windows[0] : posix[0]);
	}
	if (windows) return cleanPath(windows[0]);
	if (posix) return cleanPath(posix[0]);
	return null;
}

/** 路径 key 用 basename 去扩展名（小写，Windows 大小写不敏感）；`.env` 这种保留原名。 */
function pathKeyName(path: string): string {
	const base = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
	const dot = base.lastIndexOf(".");
	const stem = dot > 0 ? base.slice(0, dot) : base;
	return (stem || base).toLowerCase();
}

/** 段内 bullet：`- x` / `* x` / `+ x` / `1. x` / `1) x`。 */
function bulletText(line: string): string | null {
	const match = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
	return match?.[1] ?? null;
}

/** 标题归一：去掉行首 `##` 与尾部冒号，小写比较（中英文冒号都认）。 */
function normalizedHeading(text: string): string {
	return text.replace(/[:：]\s*$/, "").trim().toLowerCase();
}

/**
 * 取某个二级段里的 bullet。遇到下一个一 / 二级标题即结束；
 * `###` 这类子标题跳过（不是 bullet），但不会把段提前关掉。
 */
function sectionBullets(summary: string, heading: string): string[] {
	const out: string[] = [];
	let inside = false;
	for (const line of String(summary ?? "").split(/\r?\n/)) {
		const trimmed = line.trim();
		const topHeading = /^#{1,2}\s+(.*)$/.exec(trimmed);
		if (topHeading) {
			inside = normalizedHeading(topHeading[1] ?? "") === heading;
			continue;
		}
		if (!inside || !trimmed || /^#{3,}\s+/.test(trimmed)) continue;
		const bullet = bulletText(trimmed);
		if (bullet !== null) out.push(bullet);
	}
	return out;
}

/**
 * 单条 bullet → 候选。规则按顺序命中即止（port → path → forbid → pref → clause）：
 * 一句话同时含路径和禁止词时归 path，账本里只记一条，避免同一句出现两次。
 */
function classify(raw: string): ConstraintCandidate | null {
	const value = clipValue(raw);
	if (!value || NONE_VALUES.has(value.toLowerCase())) return null;

	for (const pattern of PORT_PATTERNS) {
		const match = pattern.exec(value);
		if (match?.[1]) return { key: "port", value: `端口 ${match[1]}` };
	}

	const path = firstPath(value);
	if (path) return { key: `path:${pathKeyName(path)}`, value: path };

	if (FORBID_RE.test(value)) return { key: `forbid:${hashKey(value)}`, value };
	if (PREF_RE.test(value)) return { key: `pref:${hashKey(value)}`, value };
	return { key: `clause:${hashKey(value)}`, value };
}

/** `## Critical Context` 只收命中端口 / 路径 / 禁止词的行（参考数据不整段进账本）。 */
function hasCriticalMarker(text: string): boolean {
	if (PORT_PATTERNS.some((pattern) => pattern.test(text))) return true;
	if (firstPath(text)) return true;
	return FORBID_RE.test(text);
}

/**
 * 从一份摘要正文抽取硬约束候选。
 *
 * - `## Constraints & Preferences`：整段 bullet 都收（`(none)` / 空 / 纯「无」跳过）；
 * - `## Critical Context`：只收命中端口 / 路径 / 禁止词的 bullet；
 * - 两段都按出现顺序处理，同 key 只留第一条（后面同 key 的丢弃，写清规则以便复核）。
 */
export function extractConstraints(summary: string): ConstraintCandidate[] {
	const out: ConstraintCandidate[] = [];
	const seen = new Set<string>();
	const push = (raw: string, critical: boolean): void => {
		const text = clipValue(raw);
		if (!text || NONE_VALUES.has(text.toLowerCase())) return;
		if (critical && !hasCriticalMarker(text)) return;
		const candidate = classify(text);
		if (!candidate || seen.has(candidate.key)) return;
		seen.add(candidate.key);
		out.push(candidate);
	};

	for (const bullet of sectionBullets(summary, SECTION_CONSTRAINTS)) push(bullet, false);
	for (const bullet of sectionBullets(summary, SECTION_CRITICAL)) push(bullet, true);
	return out;
}

/** 注入行只需要 value 与来源压缩序号；结构上兼容 `ConstraintRow`，避免反向 import store。 */
export interface ConstraintLedgerLineSource {
	value: string;
	/** 本会话第几次压缩（空 = 不带括注）。 */
	sourceSeq?: number | null;
}

/** 按 Unicode 码点计"字"，与抽取 / 截断口径一致。 */
function charCount(text: string): number {
	return [...text].length;
}

/**
 * 账本尾部注入文本（P2b）。
 *
 * 口径（方案「注入」）：
 *  - 抬头固定 `【本会话硬约束（压缩后仍需遵守）】`；
 *  - 每行 `- <value>（第 <sourceSeq> 次压缩前）`，来源序号缺失就不带括注；
 *  - 总长（含抬头与换行）≤ `maxChars`（默认 400 字），按**整行**截断，不截半行；
 *  - 最多 `maxItems` 条（默认 8）；空 / 全空值返回 `undefined`（不注入空块）。
 *
 * 纯函数：不读库、不看开关，方便单测直接打。
 */
export function formatConstraintLedger(
	rows: readonly ConstraintLedgerLineSource[],
	options: { maxChars?: number; maxItems?: number } = {},
): string | undefined {
	const maxChars = Math.max(1, Math.floor(options.maxChars ?? MAX_LEDGER_INJECTION_CHARS));
	const maxItems = Math.max(1, Math.floor(options.maxItems ?? MAX_LEDGER_INJECTION_ITEMS));
	if (charCount(CONSTRAINT_LEDGER_HEADER) > maxChars) return undefined;

	const lines: string[] = [];
	let used = charCount(CONSTRAINT_LEDGER_HEADER);
	for (const row of rows.slice(0, maxItems)) {
		const value = clipValue(row?.value ?? "");
		if (!value) continue;
		const seq = Number(row?.sourceSeq);
		const line =
			Number.isFinite(seq) && seq > 0
				? `- ${value}（第 ${Math.trunc(seq)} 次压缩前）`
				: `- ${value}`;
		const cost = 1 + charCount(line); // 行间换行也计入预算
		if (used + cost > maxChars) break;
		lines.push(line);
		used += cost;
	}
	if (lines.length === 0) return undefined;
	return [CONSTRAINT_LEDGER_HEADER, ...lines].join("\n");
}
