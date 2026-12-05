/**
 * 记忆库槽位的窄类型（2026-12-05 改走 MCP 后从已退役的一读一写模块迁出）。
 *
 * 为什么不放 memory-bank.ts：`tools.ts` / `persona-inject.ts` / `memory-api.ts` 都要用
 * 这些形状，但不该为此 import 整个槽位实现（配置 / 连接 / 生命周期）。这里只有纯类型
 * 与一个展示顺序常量，没有 IO、没有进程。
 *
 * 外部库的命中仍然是**扁平**的：MCP `recall` 返回 evidence[]，映射成 `PersonaHit[]`
 * （组名放在 `hit.group` 里），与 2026-11-23 的 anyGroups 形态一致。
 */

export type PersonaGroup = "memory_day" | "event" | "segment" | "fact" | "entity" | "tension";

/** 六组的展示顺序（内置 persona 口径；外部库组名不固定，但排序仍可用）。 */
export const PERSONA_GROUP_ORDER: readonly PersonaGroup[] = [
	"memory_day",
	"event",
	"fact",
	"segment",
	"entity",
	"tension",
];

export interface PersonaHit {
	id: string;
	date?: string;
	title?: string;
	text?: string;
	/** segment 的 kind（question / reflection / …），外部库即 evidence.kind。 */
	kind?: string;
	/** segment 的 module（diary / wechat_self / ai_dialog / …），外部库即 evidence.source。 */
	source?: string;
	/** 命中理由（内置 persona 用；外部库目前不提供）。 */
	why?: string;
	/** 命中所属组名：外部库固定等于 evidence.kind。 */
	group?: string;
}

export interface PersonaCoverage {
	not_searched?: string[];
	not_indexed?: string[];
	gaps?: string[];
	gap_months?: string[];
}

export interface PersonaAskResult {
	ok: boolean;
	question: string;
	qtype?: string;
	/** 内置 persona 六组；外部库不再产出（历史形状保留给旧调用方）。 */
	groups?: Partial<Record<PersonaGroup, PersonaHit[]>>;
	/** 外接库的扁平命中：成功时总是给（空库 = []）。 */
	hits?: PersonaHit[];
	unknown?: string;
	coverage?: PersonaCoverage;
	/** ok=false 时的失败原因（不含 stderr 原文 / 上游地址）。 */
	error?: string;
	/** 只有超时分支置 true；工具层据此透传可行动文案。 */
	timedOut?: boolean;
	/** 历史字段：库不认向量检索时曾置 true；MCP 形态下不再产生，保留兼容。 */
	vectorUnsupported?: boolean;
}

export interface PersonaWriteInput {
	/** 主人原话，不改写不总结。 */
	body: string;
	/** 为什么写这条（进 change_log 的 reason）。 */
	why: string;
	/** 这件事发生在什么时候（YYYY-MM / YYYY-MM-DD），不知道就不给。 */
	about?: string;
	/** 小标签（如「时间修正」「错认主体」）。 */
	tag?: string;
}

export interface PersonaWriteResult {
	ok: boolean;
	/** 确认行（成功时）或失败原因（不含上游原文）。 */
	line?: string;
	/** MCP remember 返回的 proposal_id，方便日后对账。 */
	statementId?: string;
	error?: string;
}

/** body / why 的长度上限（一条口述纠正不该是长文；超了直接拒绝，不静默截断）。 */
export const PERSONA_WRITE_BODY_MAX = 500;
export const PERSONA_WRITE_WHY_MAX = 200;
