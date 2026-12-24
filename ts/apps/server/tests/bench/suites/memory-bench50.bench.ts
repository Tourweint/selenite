/**
 * memory-bench50 效果 suite（2026-12-20 阶段3.5 记忆效果基准 · 检索层）。
 *
 * 目的：把记忆效果基准从 20 题（`memory-recall`，只读真实 `.data/memory.db`）扩到
 * **63 题 / 120 条合成记忆**，覆盖单会话内召回、跨会话召回、该召回的偏好/事实/项目约定、
 * 以及**不该召回**的已 superseded / archived / 过期 / 无关问题，并带噪声干扰。
 *
 * - 数据集：`cases/memory-bench50/v1.json`（63 题；40 正例 `rank`，23 负例 `absent`）。
 * - 夹具：`fixtures/memory-bench50/seed-v1.json`（全部合成，零真实用户数据）。
 * - 不调模型、不读 `.data`；setup 在 runner workDir 落临时 SQLite，每个 case 复制独立副本。
 * - 两种条件（都是检索层，不花钱）：
 *   - `inject`：自动注入路径同款（2026-12-20 起默认也走 `requireKeyword=true`，与产品同口径）；
 *   - `recall-gate`：`recall` 工具路径同款（`requireKeyword=true`，2026-11-26 关键词闸门）。
 *   两者默认都过关键词闸门；要求对比旧行为时显式设 `MEMORY_INJECT_KEYWORD_GATE=false` 对应的
 *   `BENCH_RECALL_REQUIRE_KEYWORD=off` 即可。报告 `envSnapshot` 记录条件参数。
 * - 打分档 / 衰减 / 时钟与 `memory-recall` 同口径（v2 / 0.99 / PINNED_NOW）；会话绑定项目
 *   scope 走 ×1.2 boost（product 装配同款），其余挂载项目走 `gatedScopes`。
 * - 2026-12-24（同日修订）：**召回层不再放行稳定类**——`contract` / `preference` 与其它 kind
 *   同一口径（字面命中或语义相关才进候选）。本 suite 只测检索层（`engine.recall`），不经过
 *   注入层的 `stableLimit` top-up，所以无关问题（`neg-irr-01..06`）重新回到 absent：
 *   检索层准确率 0.9524（60/63）。撤之前（召回层放行稳定类）实测 0.8571（54/63），
 *   6 道无关题每题被塞回 9 条偏好。"稳定类常驻"现在只在注入层实现
 *   （`MEMORY_STABLE_ALWAYS_INJECT`，默认开），不在这套基准的测量范围内。
 */

import { existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BenchCase, BenchSuite, CaseOutput, Condition, RunContext } from "../runners/types.ts";
import { memoryScoreProfile } from "@lifediary/agent/memory-score.ts";
import { parseDecayDaily, PINNED_NOW } from "./_memory-bench-lib.ts";
import { recallFixtureOnce, seedFixtureDb } from "./_memory-bench50-lib.ts";

const HERE = import.meta.dirname;
const DATASET = resolve(HERE, "../cases/memory-bench50/v1.json");
const SEED = resolve(HERE, "../fixtures/memory-bench50/seed-v1.json");

const CONDITIONS: Condition[] = [
  {
    name: "inject",
    env: {
      MEMORY_SCORE_PROFILE: "v2",
      MEMORY_DECAY_DAILY: "0.99",
      BENCH_RECALL_REQUIRE_KEYWORD: "on",
    },
  },
  {
    name: "recall-gate",
    env: {
      MEMORY_SCORE_PROFILE: "v2",
      MEMORY_DECAY_DAILY: "0.99",
      BENCH_RECALL_REQUIRE_KEYWORD: "on",
    },
  },
];

const baseByWorkDir = new Map<string, string>();

const suite: BenchSuite = {
  name: "memory-bench50",
  datasetPath: DATASET,
  conditions: CONDITIONS,

  async setup(ctx: RunContext): Promise<void> {
    if (!existsSync(SEED)) throw new Error(`合成夹具不存在: ${SEED}`);
    const base = join(ctx.workDir, "memory-bench50-base.db");
    seedFixtureDb(base, SEED);
    baseByWorkDir.set(ctx.workDir, base);
  },

  async runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput> {
    const base = baseByWorkDir.get(ctx.workDir);
    if (!base) throw new Error("setup 未生成基准快照");

    const query = c.input?.query;
    const scopes = c.input?.scopes;
    if (typeof query !== "string" || query.length === 0) {
      throw new Error(`case ${c.id}: input.query 必须是非空字符串`);
    }
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new Error(`case ${c.id}: input.scopes 必须是非空数组`);
    }
    const gatedScopes = Array.isArray(c.input?.gatedScopes) ? (c.input.gatedScopes as string[]) : [];
    const boostScopes = (scopes as string[]).filter((scope) => scope.startsWith("project:"));
    const requireKeyword = (process.env.BENCH_RECALL_REQUIRE_KEYWORD ?? "").trim() === "on";

    const { list, latencyMs } = recallFixtureOnce({
      baseSnapshot: base,
      snapshotPath: join(ctx.workDir, `${slug(c.id)}-${slug(ctx.condition)}.db`),
      query,
      scopes: scopes as string[],
      gatedScopes,
      boostScopes,
      requireKeyword,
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
