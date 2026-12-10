import type { HarnessSettings } from "@earendil-works/pi-durable";
import { compactionSettings, readCompactionConfig } from "@lifediary/agent/compaction-settings.ts";
import { bashTimeoutSeconds as hostBashTimeoutSeconds } from "@lifediary/agent/reliability.ts";

/**
 * 池进程的上下文管理档位（设计文档 §5.9「上下文管理补齐」，P2 骨架）。
 *
 * 纯函数：不读文件、不起进程、不碰 Harness。装配层（P2 池进程入口）每票算一次——
 * `HarnessOptions.settings` 允许传函数（"Run settings, or a function returning the current
 * ones; read at each use either way"），所以要传 `() => poolHarnessSettings(...)`，
 * 这样同一进程串行跑下一票时才会按那一票的模型窗口重算。
 *
 * 与宿主的分工：换算逻辑一律复用 `compaction-settings.ts` 与 `reliability.ts`，
 * 这里只做"池内只有一个模型 / 只算一个窗口"这一层收口，不重写第二套换算。
 *
 * 刻意**不用** `modelOverrides: { "*": ... }`：内核 `compactionPolicy()`（实读
 * `pi-durable/dist/harness/compaction.js:195-204`）按 `${provider}/${modelId}` 精确查表，
 * 没有通配档——`"*"` 能通过类型检查，但永远命中不了，等于一条静默失效的配置。
 * 所以这里把同一个值**同时**写进全局 `reserveTokens` 与 `modelOverrides[modelKey]`：
 * 全局那份保证"这一票实际选的模型与传进来的 key 不一致时也生效"。
 */

type Env = Record<string, string | undefined>;

/**
 * 池工具调用上限缺省值：**0 = 不限**（2026-12-10 用户口径「工具调用上限不要限制了」）。
 *
 * 不再继承宿主 `AGENT_MAX_TURNS`：那条是给宿主模型循环压轮次用的（探针常压到 1），
 * 池跟着被压会在干活干一半时被拦。要设上限只认 `WORKER_POOL_MAX_TURNS`。
 */
export const POOL_MAX_TURNS_DEFAULT = 0;

/**
 * 等上报答复的上限（2026-11-23 M4 收口）：默认 10 分钟。
 *
 * 为什么要有：池进程一条活跃会话，等答复期间仍然占着一口锅。人可能几小时后才回，
 * 不能让它无限期占槽。超时后把 REPORT 改成 blocked 并退场（槽位释放），
 * 用户回来在任务线程回话走既有 resume 链路续跑。
 *
 * `WORKER_POOL_ESCALATION_WAIT_MS`；0 / 负数 = 无限等（旧行为）。
 */
export function poolEscalationWaitMs(env: Env = process.env): number {
	const raw = env.WORKER_POOL_ESCALATION_WAIT_MS;
	if (raw === undefined || raw.trim() === "") return 10 * 60_000;
	const value = Number(raw);
	if (!Number.isFinite(value)) return 10 * 60_000;
	return Math.floor(value) > 0 ? Math.floor(value) : 0;
}

/** reserve 的下限，与 `compaction-settings.ts` 的 `MIN_RESERVE` 同值：再小等于每轮都压。 */
const MIN_RESERVE_TOKENS = 1024;

/**
 * 单轮工具回合上限（只认 `WORKER_POOL_MAX_TURNS`；不设 = 0 = 不限，非法或 <0 也回落 0）。
 *
 * 2026-12-10 起默认不限：实测一张 UI 检查单用了 97 条命令就被 100 次上限拦在
 * REPORT 之前，宿主按 report_missing 判失败——上限挡掉的是正常干活的单，不是失控。
 * 要防失控（无人值守的成本兜底）就显式给 `WORKER_POOL_MAX_TURNS`，例如 300。
 *
 * 这是宿主 `turn-gate.ts` **自己实现**的机制：内核 1.4.0 没有 `maxTurns`，
 * 所以这里只导出读数，由 `beforeTool` 的 hook 数回合用，
 * 不许塞进 `Harness.open` 的 agent 配置（塞了会被无声忽略）。
 */
export function poolMaxTurns(env: Env = process.env): number {
	const rawText = env.WORKER_POOL_MAX_TURNS;
	if (rawText === undefined || rawText.trim() === "") return POOL_MAX_TURNS_DEFAULT;
	const raw = Number(rawText);
	if (!Number.isFinite(raw) || raw < 0) return POOL_MAX_TURNS_DEFAULT;
	return Math.floor(raw);
}

/**
 * 模块级常量：装配层直接读它（进程启动时冻结）。
 * 要按 env 夹具算（比如单测）就用 `poolMaxTurns(env)`。
 */
export const POOL_MAX_TURNS: number = poolMaxTurns();

/**
 * 工人提问 / 上报是否「结束本轮」（2026-12-10 收敛，`WORKER_QUESTION_ENDS_TURN`）。
 *
 * 默认开：`reply(question)` / `escalate` 走「发消息 + 结束本轮」，run 立即收尾、
 * 写 blocked REPORT（needs_you）、释放池槽位；答复由宿主投回后在同一会话新起一轮。
 * 关（false / 0 / off）= 回到旧形态：worker 挂起等答复（占槽位，`WORKER_POOL_ESCALATION_WAIT_MS` 兜底）。
 *
 * 为什么默认开：等待是执行事实，不该用进程内状态表达——占槽位、重启即丢；
 * 改成「本轮结束 + REPORT blocked」后状态全在会话与 REPORT 里（2026-12-10 A/B 结论）。
 */
export function questionEndsTurn(env: Env = process.env): boolean {
	const raw = env.WORKER_QUESTION_ENDS_TURN?.trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * bash 默认超时（秒，`AGENT_BASH_TIMEOUT_S`，默认 300；2026-12-01 起由 900 降到 300）。
 * 直接复用宿主 `reliability.ts` 的同名函数，两边走同一套判据：
 * 未设 = 300；`0` / 负数 / 非法值 = 0（= 不注入默认超时，保持内核"无限等"的原语义）。
 */
export function bashTimeoutSeconds(env: Env = process.env): number {
	return hostBashTimeoutSeconds(env);
}

/**
 * 距阻塞压缩触发点还给回答留的白（token）：`contextWindow - 触发点`，
 * 由 `compaction-settings.ts` 按 `AGENT_COMPACT_TRIGGER_PERCENT`（默认 70%）换算并夹边界。
 *
 * 窗口 ≤0 时返回 `undefined` = 不覆盖，回落内核 16384（窗口不可信的模型就该吃默认）。
 */
export function poolReserveTokens(
	env: Env,
	contextWindow: number,
	modelKey: string,
): number | undefined {
	if (!(contextWindow > 0)) return undefined;
	const config = readCompactionConfig(env);
	const settings = compactionSettings(config, new Map([[modelKey, contextWindow]]));
	const computed = settings.modelOverrides?.[modelKey]?.reserveTokens;
	if (computed !== undefined) return computed;
	// `AGENT_COMPACT_TRIGGER_MODE=tokens` 且没填 K 时，换算不产出按窗口的值：
	// 按"70% 触发"的本阶段口径兜底，保证不出现 0 / 负数。
	return Math.max(MIN_RESERVE_TOKENS, Math.round((contextWindow * (100 - config.percent)) / 100));
}

/**
 * 池内 `HarnessSettings`：只装压缩这一件事。
 *
 * `modelKey` 必须是 `${provider}/${modelId}`，与这一票真正要用的模型同源；
 * 万一不一致，全局 `reserveTokens` 那份仍然生效（override 命中不了也不会退回内核默认）。
 * 触发点落在窗口 70%：内核默认 `reserveTokens=16384` 在窗口 131072 时是 87.5% 才压，太晚。
 */
export function poolHarnessSettings(
	env: Env,
	contextWindow: number,
	modelKey: string,
): HarnessSettings {
	const config = readCompactionConfig(env);
	if (!config.enabled) return { compaction: { enabled: false } };
	const reserve = poolReserveTokens(env, contextWindow, modelKey);
	if (reserve === undefined) return { compaction: { enabled: true } };
	return {
		compaction: {
			enabled: true,
			reserveTokens: reserve,
			modelOverrides: { [modelKey]: { reserveTokens: reserve } },
		},
	};
}
