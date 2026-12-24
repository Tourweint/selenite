/**
 * 每轮记忆注入的预算开关（2026-11-15 项目记忆多挂载之后追加的一小批）。
 *
 * 为什么单独成模块：这两个数原先**硬编码**在 `@lifediary/memory` 的 `buildContext`
 * 默认值里（`maxChars = 1200`、`limit = 8`），没有任何 env 能调。实际跑下来两个都偏紧，
 * 而且**条数比字数更卡**——偏好记忆永不删除且优先成段，攒满 8 条之后，其余记忆
 * （含项目记忆）一条都进不来，1200 字预算根本用不满。
 *
 * 口径：
 *   - 缺省 = 16 条 / 2000 字（比旧硬编码的 8 条 / 1200 字放宽）；
 *   - 显式 `MEMORY_INJECT_LIMIT=8` + `MEMORY_INJECT_MAX_CHARS=1200` = 逐字节回到旧形态（一行回滚）；
 *   - 非法值 / 负数 / 超界的值一律 clamp 到边界，**不关掉能力**（要关记忆是 `MEMORY_ENABLED=false`）；
 *   - 纯函数收 env，与 `memory-proactive.ts` 同款（单测直接喂对象，不碰进程环境）。
 *
 * 这层只管**自动注入**（`recallContext` 每轮那一批）。`recall` 工具的 limit 是模型自己
 * 按需取的，不受这里约束——主动查多查少由模型判断。
 */

import { flagEnabled } from "@lifediary/core/flags";
import { DEFAULT_INJECT_PREF_MAX } from "@lifediary/memory";

/** 只作边界与默认值，改这里 = 改行为，必须进变更记录。 */
export const MEMORY_INJECT_DEFAULTS = {
	/** 每轮注入的记忆条数上限（召回 `limit`）。 */
	limit: 16,
	/** 每轮注入的记忆总字符预算。 */
	maxChars: 2000,
	/** 偏好全文展开的条数上限；其余压成标题行。 */
	prefMax: DEFAULT_INJECT_PREF_MAX,
} as const;

const LIMIT_BOUNDS = { min: 1, max: 40 } as const;
const MAX_CHARS_BOUNDS = { min: 200, max: 8000 } as const;

function readInt(
	raw: string | undefined,
	fallback: number,
	bounds: { min: number; max: number },
): number {
	const text = (raw ?? "").trim();
	if (!text) return fallback;
	const value = Number(text);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(bounds.max, Math.max(bounds.min, Math.round(value)));
}

/** 每轮注入条数上限。`MEMORY_INJECT_LIMIT`。 */
export function memoryInjectLimit(env: NodeJS.ProcessEnv = process.env): number {
	return readInt(env.MEMORY_INJECT_LIMIT, MEMORY_INJECT_DEFAULTS.limit, LIMIT_BOUNDS);
}

/** 每轮注入字符预算。`MEMORY_INJECT_MAX_CHARS`。 */
export function memoryInjectMaxChars(env: NodeJS.ProcessEnv = process.env): number {
	return readInt(env.MEMORY_INJECT_MAX_CHARS, MEMORY_INJECT_DEFAULTS.maxChars, MAX_CHARS_BOUNDS);
}

/**
 * 偏好全文展开的条数上限（2026-12-06）：`MEMORY_INJECT_PREF_MAX`。
 *
 * 与上面两个开关不同，**0 / 负数 = 不限**（显式回到旧行为：全部偏好全文）；
 * 非法值 / 空值回落默认 6。不 clamp 到 `MEMORY_INJECT_LIMIT` 的 1..40 ——
 * 这里是"展开几条"的渲染口径，不是召回条数，0 必须保留"不限"语义。
 */
export function memoryInjectPrefMax(env: NodeJS.ProcessEnv = process.env): number {
	const text = (env.MEMORY_INJECT_PREF_MAX ?? "").trim();
	if (!text) return MEMORY_INJECT_DEFAULTS.prefMax;
	const value = Number(text);
	if (!Number.isFinite(value)) return MEMORY_INJECT_DEFAULTS.prefMax;
	return Math.round(value);
}

/**
 * 召回后去重总开关（2026-11-15 上下文预算批）：`MEMORY_INJECT_DEDUPE`。
 *
 * 默认**开**：同一件事的多种说法只留分数最高的一条进注入（判重是纯规则，
 * 阈值偏保守 0.85，见 memory 包的 `dedupeRecallHits`）。只影响本轮注入、不动库。
 * `false` / `0` / `off` = 关（回到"召回多少注多少"）。
 */
export function memoryInjectDedupeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return flagEnabled("MEMORY_INJECT_DEDUPE", env);
}

/**
 * 记忆注入溯源开关（2026-12-20 阶段3.3）：`MEMORY_INJECT_TRACE`。
 *
 * 默认**开**：每轮注入同时记下真正渲染成功的记录列表，上下文页可逐条展示与操作。
 * `false` / `0` / `off` = 关（records 恒空，页面退回一行注入文本）。
 *
 * 内部边界开关：直接读 process.env，不进 plugins.json（照 skills-api.ts 的
 * linkedSkillsEnabled 写法——未登记的 flag 经 flagEnabled 恒 false，不能走那条路）。
 */
export function memoryInjectTraceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = (env.MEMORY_INJECT_TRACE ?? "").trim().toLowerCase();
	return value !== "false" && value !== "0" && value !== "off";
}

function envFlagOn(raw: string | undefined): boolean {
	const value = (raw ?? "").trim().toLowerCase();
	return value !== "false" && value !== "0" && value !== "off";
}

/**
 * 自动注入关键词闸门（2026-12-20 记忆无关问题兜底）：`MEMORY_INJECT_KEYWORD_GATE`。
 *
 * 默认**开**：`recallContext` 自动注入和 `recall` 工具一样传 `requireKeyword: true`，
 * 只保留与当前 user 文本有字面关键词交集的候选；无关问题不再把「最近窗口」噪声
 * 当相关记忆塞进上下文。`false` / `0` / `off` = 关（回到只按时间窗口注入的旧行为）。
 *
 * 内部边界开关：直接读 env，不进 plugins.json（同 MEMORY_INJECT_TRACE）。
 */
export function memoryInjectKeywordGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return envFlagOn(env.MEMORY_INJECT_KEYWORD_GATE);
}

/**
 * 注入层「稳定类常驻」开关（2026-12-24）：`MEMORY_STABLE_ALWAYS_INJECT`。
 *
 * 默认**开**：注入时把召回没带回来的 `preference` 按 importance 从库里补足到 `stableLimit`
 * （缺省 = 每轮注入条数上限），偏好不吃普通条数的竞争——偏好是稳定且高价值的东西，
 * 攒满名额也不该把用户口味挤掉。
 *
 * `false` / `0` / `off` = 回到 12-20 口径：偏好与普通记忆同池竞争，无关问题注入为空。
 *
 * 边界（2026-12-24 修订）：**召回层不再放行稳定类**——`contract` / `preference` 在
 * `recall` 里与其它 kind 同一口径（字面命中或语义相关才进）。召回层放行那一版实测把
 * 6 道无关问题各塞回 9 条偏好（bench50 检索层 0.9524 → 0.8571），已撤；"常驻"只剩
 * 注入层这一处，所以这个开关管的是 `stableLimit`，不是闸门。
 *
 * 装配层用法：`stableLimit: memoryStableAlwaysInjectEnabled() ? memoryInjectLimit() : 0`。
 *
 * 内部边界开关：直接读 env，不进 plugins.json（同 MEMORY_INJECT_TRACE）。
 */
export function memoryStableAlwaysInjectEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return envFlagOn(env.MEMORY_STABLE_ALWAYS_INJECT);
}

/**
 * 注入 / 召回块的相关性口径提示（2026-12-20 记忆无关问题兜底）：`MEMORY_RELEVANCE_HINT`。
 *
 * 默认**开**：在注入的记忆块与 `recall` 返回的非空结果末尾补一句「可能相关、无关就忽略、
 * 没有就说记忆里没有、不要用通识冒充记忆」。只加提示文案，不改检索结果。
 * `false` / `0` / `off` = 关（回到旧文案）。
 *
 * 内部边界开关：直接读 env，不进 plugins.json（同 MEMORY_INJECT_TRACE）。
 */
export function memoryRelevanceHintEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return envFlagOn(env.MEMORY_RELEVANCE_HINT);
}

export const MEMORY_RELEVANCE_HINT =
	"以上是可能相关的记忆：与当前问题无关就忽略；如果记忆里没有相关信息，就如实说记忆里没有，不要用通识冒充记忆。";

/** 有正文才追加；空注入绝不造出一段空记忆块。 */
export function appendMemoryRelevanceHint(text: string, env: NodeJS.ProcessEnv = process.env): string {
	if (!text || !memoryRelevanceHintEnabled(env)) return text;
	return `${text}\n${MEMORY_RELEVANCE_HINT}`;
}
