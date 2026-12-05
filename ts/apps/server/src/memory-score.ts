/**
 * 召回打分档开关（2026-12-05 W4，方案 `docs/设计方案/2026-12-05-记忆召回打分权重.md`）。
 *
 * 权重本体在 `@lifediary/memory` 的 `WeightedRetriever`：memory 包不碰环境变量，
 * 由装配层（`agent/assist.ts`）在创建引擎时读一次 `MEMORY_SCORE_PROFILE` 传下去。
 * 读法选择：与 `MEMORY_DECAY_DAILY` 同一条装配链（assist → createMemoryEngine →
 * WeightedRetriever）；这个文件只是把"env → 档位"的纯函数单独拎出来，方便单测
 * 直接喂对象、不用加载整个 assist 模块（同 `memory-inject.ts` / `memory-proactive.ts` 的做法）。
 *
 * 口径：
 *   - `v2`（缺省）：importance*0.30 + recency*0.15 + keyword*0.50 + timesRecalled*0.05；
 *   - `legacy`：旧公式 importance*0.45 + recency*0.30 + keyword*0.20 + timesRecalled*0.05
 *     —— 一行 env 回滚，不改代码；
 *   - 空 / 非 `legacy` 的值一律回落 `v2`：坏 env 不该把打分卡死。
 */

import type { ScoreProfile } from "@lifediary/memory";

/** 缺省档（改这里 = 改行为，必须进变更记录）。 */
export const MEMORY_SCORE_DEFAULT: ScoreProfile = "v2";

/** 读 `MEMORY_SCORE_PROFILE`：只有显式 `legacy` 才回滚，其余（含空串 / 乱填）= v2。 */
export function memoryScoreProfile(env: NodeJS.ProcessEnv = process.env): ScoreProfile {
	return (env.MEMORY_SCORE_PROFILE ?? "").trim().toLowerCase() === "legacy"
		? "legacy"
		: MEMORY_SCORE_DEFAULT;
}
