import type { HarnessSettings } from "@earendil-works/pi-durable";
import { compactionSettings, readCompactionConfig } from "./compaction-settings.ts";

/**
 * 可靠性旋钮（2026-11-04 批次一，A4）。
 *
 * 单独成模块而不是塞进 agent.ts：agent.ts 模块加载即建 memoryEngine / skillStore，
 * 单测 import 它会有副作用。这里只做 env → 内核 settings 的纯转换。
 *
 * 内核默认值（实读 `pi-durable/dist/harness/agent.js:41-61`，2026-11-04）：
 *   retry      enabled / 3 次 / 2s 起步 / 60s 封顶
 *   compaction 16384 / 20000 / 32768
 *   toolExecution "parallel"
 *   steeringMode / followUpMode "one-at-a-time"
 *   afterFailedRun "keep"
 *   restartLimit 5
 * 这些本次不传，吃内核默认；只把两个旋钮显式化（调研方案 §四 A4 的处置表）。
 *
 * 2026-12-06（路径 1.2 错误自愈）：`retry` **恒定显式关闭**——模型调用重试改由
 * `chat-retry.ts` 统一做（抖动 / 单项开关 / event_log 留痕，内核那份都没有；
 * 两层叠加会变成 3+3 次）。判定口径仍复用内核同一份 `isRetryableAssistantError()`。
 * context overflow 的内置"压缩一次再重发"不受影响（压缩不是模型调用重试）。
 *
 * 2026-11-14：compaction 也进这一层 —— 但它不是又一个 env 直读，而是
 * `compaction-settings.ts` 的换算结果（百分比 / 绝对 K 要按各模型窗口落地成
 * `modelOverrides`），这里只负责和 stream / afterFailedRun 拼成一个 HarnessSettings。
 */

type Env = Record<string, string | undefined>;

export interface ReliabilitySummary {
	bashTimeoutS: number;
	streamTimeoutMs?: number;
	afterFailedRun?: "keep" | "continue" | "withdraw";
}

/**
 * 模型请求超时（毫秒）。不设 = 走 OpenAI SDK 默认 10 分钟。
 *
 * 该超时对流式请求主要约束连接 / 响应头等待，响应头到达后即清除
 * （`openai/client.js:1008-1025, 543-547`，SDK 7.19.0 实读），
 * 因此它**不约束整段生成时长**。
 */
function streamTimeoutMs(env: Env): number | undefined {
	const raw = Number(env.AGENT_STREAM_TIMEOUT_MS?.trim());
	return Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

function afterFailedRun(env: Env): "keep" | "continue" | "withdraw" | undefined {
	const value = (env.AGENT_AFTER_FAILED_RUN ?? "").trim().toLowerCase();
	return value === "keep" || value === "continue" || value === "withdraw" ? value : undefined;
}

/**
 * bash 工具默认超时（秒）。默认 300（5 分钟，2026-12-01 用户拍板从 900 降到 300）：
 * 超时后按工具策略默认转后台（`tools.bash.onTimeout=background`），慢构建 / 长命令不会丢；
 * 只是对话不再被一条卡住的命令占满 15 分钟。
 * `0` 或非法值 = `0` = 不做默认超时（保持内核"no default timeout"）。
 */
export function bashTimeoutSeconds(env: Env): number {
	const raw = env.AGENT_BASH_TIMEOUT_S?.trim();
	if (!raw) return 300;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * 插话消费模式（2026-11-19 插话统一 批1）：缺省 `"all"`——同一轮的多条插话全部生效
 * （用户拍板：多条插话都要生效）。回滚 env：`AGENT_STEERING_MODE=one-at-a-time`
 * → 回内核缺省的单条消费。认不出 / 未设都按 "all"。
 */
export function steeringMode(env: Env): "all" | "one-at-a-time" {
	const value = (env.AGENT_STEERING_MODE ?? "").trim().toLowerCase();
	return value === "one-at-a-time" ? "one-at-a-time" : "all";
}

/**
 * env → 内核 settings。
 *
 * 2026-11-14 起压缩默认就是"按百分比 70%"（用户拍板），所以 `compaction` **总是**在结果里，
 * 不再有"全空 → undefined"那条路径；只有 stream / afterFailedRun 仍是"不设就不传"。
 * 2026-11-19 起 `steeringMode` 也总是带着：插话统一后缺省 "all"（多条全生效）。
 *
 * `windows`（2026-11-14）：`${provider}/${modelId} → contextWindow`，压缩的百分比 /
 * 绝对 K 要按各模型的窗口换算（见 `compaction-settings.ts`）。传空表 = 只有全局 `enabled`，
 * 百分比 / 绝对 K 都不落地——调用方（装配层）每轮现取，才能"改完下一轮生效"。
 */
export function buildHarnessSettings(
	env: Env,
	windows: ReadonlyMap<string, number> = new Map(),
): HarnessSettings {
	const stream = streamTimeoutMs(env);
	const failed = afterFailedRun(env);
	return {
		...(stream === undefined ? {} : { stream: { timeoutMs: stream } }),
		...(failed === undefined ? {} : { afterFailedRun: failed }),
		steeringMode: steeringMode(env),
		compaction: compactionSettings(readCompactionConfig(env), windows),
		// 2026-12-06：内核 generation / compaction 重试关掉，统一走 chat-retry.ts。
		// 不是"少一层"——chat-retry 复用了同一份可重试判定，只是补上抖动 / 开关 / 留痕。
		retry: { enabled: false },
	};
}

/** 启动日志用：打印实际解析值（不是原始 env 文本）。 */
export function reliabilitySummary(env: Env): ReliabilitySummary {
	const stream = streamTimeoutMs(env);
	const failed = afterFailedRun(env);
	return {
		bashTimeoutS: bashTimeoutSeconds(env),
		...(stream === undefined ? {} : { streamTimeoutMs: stream }),
		...(failed === undefined ? {} : { afterFailedRun: failed }),
	};
}
