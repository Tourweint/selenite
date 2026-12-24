/**
 * memory-recall 效果 suite（2026-12-06 测试体系重构 P0.2）。
 *
 * 来源：`scripts/memory-effect-bench.ts` 的 8 套打分条件 + 20 条 case。
 * - 数据集：`cases/memory-recall/v1.json`；query 取 `memory-catalog-ab-result-20261205.json`
 *   的 cached `queryA`（2026-12-04 真模型生成），dataset 里另存 `question` 供追溯。
 * - 只读 `.data/memory.db`：setup 一次 `VACUUM INTO` 基准快照，每个 case 再复制独立副本，
 *   召回写回只落副本。
 * - 时钟固定为 `PINNED_NOW`（2026-12-04T18:25:42.026Z），与 2026-12-05 两轮结果同口径。
 * - 单次召回 limit=200（候选窗口 1000），返回完整有序 id 列表；grader `rank` 判 Hit@5，
 *   报告 `hit16` 由同一 rank 派生。原脚本另跑一遍 limit=5 取 top5，此处省掉第二次召回，
 *   `latencyMs` 因此略高于原脚本的 "limit=5 召回"（含最多 200 条 touchRecall 写回），
 *   但仍只计召回本身，不含快照复制 / store 打开。
 *
 * 条件与真实 env 的关系（不许假装是 env）：
 * - `MEMORY_SCORE_PROFILE`（v2/legacy）与 `MEMORY_DECAY_DAILY`（0.99/0）是**产品真 env**，
 *   由装配层 `src/agent/assist.ts` 读取后传给引擎；本 suite 也按同一口径从 process.env 读，
 *   由 runner 的 `condition.env` 注入。
 * - **boost 没有产品 env**：产品里是"会话绑定项目"在调用 `recall(query, boostScopes)` 时按次传入。
 *   `condition.env` 无法表达 per-case scope，所以用 suite 私有键 `BENCH_SCOPE_BOOST=on|off`；
 *   它不是产品 env，只在本 suite 内解释，并会出现在报告 `envSnapshot` 里以标明条件参数。
 */

import { existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BenchCase, BenchSuite, CaseOutput, Condition, RunContext } from "../runners/types.ts";
import {
  MEMORY_DB_PATH,
  PINNED_NOW,
  parseDecayDaily,
  recallOnce,
  snapshotBase,
} from "./_memory-bench-lib.ts";
import { memoryScoreProfile } from "@lifediary/agent/memory-score.ts";

const HERE = import.meta.dirname;
const DATASET = resolve(HERE, "../cases/memory-recall/v1.json");

/**
 * 原脚本 8 套条件，语义 1:1 保留；condition 名改成可单跑的短名（`--conditions=v2` 要能用），
 * 原 key 记进 `BENCH_MEMORY_CONDITION` 并随报告 envSnapshot 落盘，便于和 2026-12-05 的历史结果对照。
 *
 *   短名                     原脚本 key
 *   v2                       v2+boost/decay0.99
 *   legacy                   legacy+boost/decay0.99
 *   v2-no-boost              v2/decay0.99
 *   legacy-no-boost          legacy/decay0.99
 *   v2+boost/decay0          v2+boost/decay0
 *   legacy+boost/decay0      legacy+boost/decay0
 *   v2-no-boost/decay0       v2/decay0
 *   legacy-no-boost/decay0   legacy/decay0
 */
const CONDITIONS: Condition[] = [
  { name: "v2", env: cond("v2", "on", "0.99", "v2+boost/decay0.99") },
  { name: "legacy", env: cond("legacy", "on", "0.99", "legacy+boost/decay0.99") },
  { name: "v2-no-boost", env: cond("v2", "off", "0.99", "v2/decay0.99") },
  { name: "legacy-no-boost", env: cond("legacy", "off", "0.99", "legacy/decay0.99") },
  { name: "v2+boost/decay0", env: cond("v2", "on", "0", "v2+boost/decay0") },
  { name: "legacy+boost/decay0", env: cond("legacy", "on", "0", "legacy+boost/decay0") },
  { name: "v2-no-boost/decay0", env: cond("v2", "off", "0", "v2/decay0") },
  { name: "legacy-no-boost/decay0", env: cond("legacy", "off", "0", "legacy/decay0") },
];

function cond(profile: string, boost: "on" | "off", decay: string, original: string): Record<string, string> {
  return {
    MEMORY_SCORE_PROFILE: profile,
    MEMORY_DECAY_DAILY: decay,
    BENCH_SCOPE_BOOST: boost,
    BENCH_MEMORY_CONDITION: original,
  };
}

/** workDir → 基准快照路径（setup 建一次，teardown 删）。 */
const baseByWorkDir = new Map<string, string>();

const suite: BenchSuite = {
  name: "memory-recall",
  datasetPath: DATASET,
  conditions: CONDITIONS,

  async setup(ctx: RunContext): Promise<void> {
    if (!existsSync(MEMORY_DB_PATH)) throw new Error(`记忆库不存在: ${MEMORY_DB_PATH}`);
    const base = join(ctx.workDir, "memory-base.db");
    snapshotBase(base);
    baseByWorkDir.set(ctx.workDir, base);
  },

  async runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput> {
    const base = baseByWorkDir.get(ctx.workDir);
    if (!base) throw new Error("setup 未生成基准快照");

    const query = c.input?.query;
    const scopes = c.input?.scopes;
    const gatedScopes = c.input?.gatedScopes;
    if (typeof query !== "string" || query.length === 0) {
      throw new Error(`case ${c.id}: input.query 必须是非空字符串`);
    }
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new Error(`case ${c.id}: input.scopes 必须是非空数组`);
    }
    if (gatedScopes !== undefined && !Array.isArray(gatedScopes)) {
      throw new Error(`case ${c.id}: input.gatedScopes 必须是数组`);
    }

    const boost = (process.env.BENCH_SCOPE_BOOST ?? "").trim() === "on";
    const targetScope = (scopes as string[]).find((scope) => scope !== "global") ?? "";
    const { list, latencyMs } = recallOnce({
      baseSnapshot: base,
      snapshotPath: join(ctx.workDir, `${slug(c.id)}-${slug(ctx.condition)}-full.db`),
      query,
      scopes: scopes as string[],
      ...(Array.isArray(gatedScopes) && gatedScopes.length > 0 ? { gatedScopes: gatedScopes as string[] } : {}),
      boostScopes: boost ? [targetScope] : undefined,
      limit: 200,
      scoreProfile: memoryScoreProfile(process.env),
      decayDaily: parseDecayDaily(process.env),
      now: PINNED_NOW,
    });
    return { list, latencyMs };
  },

  async teardown(ctx: RunContext): Promise<void> {
    const base = baseByWorkDir.get(ctx.workDir);
    baseByWorkDir.delete(ctx.workDir);
    if (!base) return;
    try {
      unlinkSync(base);
    } catch {
      // runner 还会整目录删除
    }
  },
};

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._+-]+/g, "_") || "x";
}

export default suite;
