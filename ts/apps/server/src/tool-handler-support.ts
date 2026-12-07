/**
 * 工具 handler 共用支撑（2026-12-07 C 批：tools.ts 拆分）。
 *
 * 这里只放从 tools.ts 原样搬来的 helper / 类型 / 常量，不含任何 handler 工厂。
 * tools.ts 通过 export ... from "./tool-handler-support.ts" 对外保持原导出面不变
 * （memory-bank-tools.test.ts / web-search.test.ts / projects.test.ts 等按原路径 import）。
 */
import type { SearchHit } from "@lifediary/llm";

// ── persona-metric 检索结果的形状（2026-11-09 persona 接入批一）──────
// 刻意不在本文件 import `bank-types.ts`：工具只收注入函数，单测/探针不需要
// 真实外部库也能构造替身。字段与那边 `PersonaAskResult` 结构一致即可。
export type PersonaRecallGroup = "memory_day" | "event" | "segment" | "fact" | "entity" | "tension";

export interface PersonaRecallHit {
	id: string;
	date?: string;
	title?: string;
	text?: string;
	kind?: string;
	source?: string;
	why?: string;
	/** 外接库的原始组名（组名不固定）；内置六组不填。 */
	group?: string;
}

export interface PersonaRecallResult {
	ok: boolean;
	question: string;
	qtype?: string;
	groups?: Partial<Record<PersonaRecallGroup, PersonaRecallHit[]>>;
	/** 外接库的扁平命中（anyGroups 模式总会给，空库 = []）。 */
	hits?: PersonaRecallHit[];
	unknown?: string;
	coverage?: {
		not_searched?: string[];
		not_indexed?: string[];
		gaps?: string[];
		gap_months?: string[];
	};
	error?: string;
	/** 超时标记（2026-11-24）：只有超时置 true；工具层只对它透传 error 原文。 */
	timedOut?: boolean;
	/**
	 * 历史字段：库不认向量检索时曾置 true；MCP 形态下不再产生，保留兼容。
	 * 不是失败，只在日志里留痕；工具描述与返回结构不变。
	 */
	vectorUnsupported?: boolean;
}

/**
 * 记忆库槽位的最小访问面（2026-11-23）。
 *
 * 结构同 lifecycle 注入的实现（memory-bank.ts）：active 决定这一次 `recall` / `remember`
 * 走哪个库；ask / write 只在 external 时被调用。`writable()` 供 remember 在起进程前
 * 先回「写入未开启」，不必真的调 repair.py。
 */
export interface MemoryBankAccess {
	active(): "builtin" | "external";
	ask(question: string, options?: { limit?: number }): Promise<PersonaRecallResult>;
	write(input: {
		body: string;
		why: string;
		about?: string;
		tag?: string;
	}): Promise<{ ok: boolean; line?: string; statementId?: string; error?: string }>;
	writable(): boolean;
}

// ── 外接库检索结果的六组渲染（2026-11-09 persona 接入批一；recall 外部槽复用）──
const PERSONA_GROUP_LABELS: Record<PersonaRecallGroup, string> = {
	memory_day: "日记忆",
	event: "事件",
	segment: "片段",
	fact: "事实",
	entity: "人物",
	tension: "张力",
};
const PERSONA_GROUP_ORDER: PersonaRecallGroup[] = [
	"memory_day",
	"event",
	"fact",
	"segment",
	"entity",
	"tension",
];
/** 单条正文摘要上限（任务书 §2.3）。 */
const PERSONA_HIT_MAX_CHARS = 160;

function clipPersonaText(value: string): string {
	return value.length > PERSONA_HIT_MAX_CHARS ? `${value.slice(0, PERSONA_HIT_MAX_CHARS)}…` : value;
}

/**
 * 按组列条目：`- [组名] 日期｜标题：正文摘要（出处 id）`，组间空行。
 * `unknown` 是 ask.py 的"查不到 ≠ 没有这回事"说明，**必须原文透传**；
 * coverage 的 gaps / gap_months 提醒哪些时段没有记录。
 */
export function renderPersonaAsk(result: PersonaRecallResult): string {
	const blocks: string[] = [];
	for (const group of PERSONA_GROUP_ORDER) {
		const hits = result.groups?.[group];
		if (!hits || hits.length === 0) continue;
		const lines = hits.map((hit) => {
			const when = hit.date?.trim();
			const title = hit.title?.trim();
			const body = hit.text?.trim();
			const detail = [title, body ? clipPersonaText(body) : ""].filter(Boolean).join("：");
			const head = [when, detail || "（无摘要）"].filter(Boolean).join("｜");
			return `- [${PERSONA_GROUP_LABELS[group]}] ${head}（${hit.id}）`;
		});
		blocks.push(lines.join("\n"));
	}

	let out = blocks.length > 0 ? blocks.join("\n\n") : "个人记忆库里没有查到相关记录。";
	if (result.unknown?.trim()) out += `\n\n注意：${result.unknown.trim()}`;
	const gaps = [...(result.coverage?.gaps ?? []), ...(result.coverage?.gap_months ?? [])];
	if (gaps.length > 0) {
		out += `\n\n记忆库在这些时段没有记录：${[...new Set(gaps)].join("、")}`;
	}
	return out;
}

/**
 * 外接库的扁平命中渲染（2026-11-23）：组名不固定，直接用 `hit.group` 做标签；
 * 其余预算 / unknown / coverage 口径与 `renderPersonaAsk` 一致。
 */
export function renderExternalBankAsk(result: PersonaRecallResult): string {
	const hits = result.hits ?? [];
	const lines = hits.map((hit) => {
		const group = hit.group?.trim();
		const when = hit.date?.trim();
		const title = hit.title?.trim();
		const body = hit.text?.trim();
		const detail = [title, body ? clipPersonaText(body) : ""].filter(Boolean).join("：");
		const head = [when, detail || "（无摘要）"].filter(Boolean).join("｜");
		return `- ${group ? `[${group}] ` : ""}${head}（${hit.id}）`;
	});
	let out = lines.length > 0 ? lines.join("\n") : "当前外部记忆库里没有查到相关记录。";
	if (result.unknown?.trim()) out += `\n\n注意：${result.unknown.trim()}`;
	const gaps = [...(result.coverage?.gaps ?? []), ...(result.coverage?.gap_months ?? [])];
	if (gaps.length > 0) {
		out += `\n\n记忆库在这些时段没有记录：${[...new Set(gaps)].join("、")}`;
	}
	return out;
}

/**
 * `web_search` 结果总量上限（2026-11-25 上下文瘦身）：按 `hits` 序列化后的字符数算。
 *
 * 实测单次搜索 39,349 字符、`message` 又把命中抄一遍（19,484）——两处都在烧上下文。
 * 这里只裁条数：超上限时从排名最后的命中开始丢，至少保留 1 条；每条 title / url / summary
 * 的结构与内容都不动。32K 是「宁大勿小」的估算（CJK 最多 1 token/字）。
 */
export const WEB_SEARCH_MAX_RESULT_CHARS = 32_000;

export function shapeWebSearchHits(hits: readonly SearchHit[]): SearchHit[] {
	const kept = [...hits];
	while (kept.length > 1 && JSON.stringify(kept).length > WEB_SEARCH_MAX_RESULT_CHARS) {
		kept.pop();
	}
	return kept;
}

/** 交接话长度上限（2026-11-30）：它是给新线的一段开场交接，不是转贴长文。 */
export const SELF_SESSION_MESSAGE_LIMIT = 2000;
/**
 * `remember` 单条正文上限（2026-12-05）：与导入通道 `IMPORT_MAX_CHARS` 同一把尺子。
 * 超限明确报错、不静默截断——一条写不进去，模型要能改写而不是以为记住了。
 */
export const REMEMBER_MAX_CHARS = 2000;
/** 交接话正文的来源标记：新线是同一个执事，不标就会看起来像主人说的。 */
export function selfSessionHandoffBody(partnerName: string, message: string): string {
	return `[来自 ${partnerName} 的另一条线] ${message}`;
}
/** 没给 title 时用交接话首行当标题（≤40 字，与 renameChat 的 80 字口径同一把尺）。 */
export function titleFromMessage(message: string): string {
	const first =
		message
			.split(/\r?\n/)
			.map((line) => line.replace(/^[#>*\s]+/, "").trim())
			.find((line) => line !== "") ?? "";
	return [...first].slice(0, 40).join("");
}

/**
 * 执行器 / MCP 管理工具的总闸（2026-12-05）。
 *
 * 默认开；`false / 0 / off` 时这 7 个工具整批不注册。刻意用本地 helper 而不是
 * `flagEnabled()`：后者只认 plugins.json 清单里登记过的键，未登记的键一律返回 false，
 * 会把默认开的开关误判成关。
 */
function settingsAdminToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.SETTINGS_ADMIN_TOOLS ?? "").trim().toLowerCase();
	return !["false", "0", "off"].includes(raw);
}


export { settingsAdminToolsEnabled };
