/**
 * bench 报告（2026-12-06 测试体系重构 P0.1）
 *
 * 形状按方案 §3.4：字段齐全、不适用的写 null；perCase 多 run 时加 runIndex。
 * 文件名 `<suite>-<gitSha短>-<condition>-<时戳>.json`（条件名保留 `C+L` 里的 `+`）。
 * 新报告写 tests/bench/results/（gitignore）；历史报告进 fixtures/archive/ 才提交。
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConditionResults } from "./harness.ts";

export interface ReportMetrics {
  accuracy: number | null;
  hit5: number | null;
  hit16: number | null;
  p50: number | null;
  promptTokens: number | null;
}

export interface ReportCase {
  id: string;
  /** 只在 runs > 1 时出现（方案 §3.4） */
  runIndex?: number;
  passed: boolean;
  rank: number | null;
  tokens: number | null;
  latencyMs: number | null;
  error: string | null;
  detail: any | null;
  /** 答案原文前 800 字；没有文本输出（如 rank/超时）时为 null。 */
  textPreview: string | null;
}

export interface BenchReport {
  runId: string;
  gitSha: string;
  startedAt: string;
  model: string | null;
  datasetVersion: number;
  condition: string;
  runs: number;
  metrics: ReportMetrics;
  perCase: ReportCase[];
  envSnapshot: Record<string, string>;
}

/** `git rev-parse --short HEAD`；失败写 "nogit"（不是错误路径，报告仍可产出）。 */
export function gitShortSha(cwd: string = process.cwd()): string {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return sha || "nogit";
  } catch {
    return "nogit";
  }
}

/** 2026-12-06T10:15:00.000Z → 20261206T101500Z */
export function compactTimestamp(at: Date = new Date()): string {
  return at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** condition.env 的落报告版本：疑似密钥的值打码，其余原样（方案 §3.3「脱敏后的 envSnapshot」）。 */
export function snapshotEnv(env: Record<string, string>): Record<string, string> {
  const secret = /(api[_-]?key|token|secret|password)/i;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    out[key] = secret.test(key) ? "***" : value;
  }
  return out;
}

export function buildReport(input: {
  suite: string;
  gitSha: string;
  conditionRun: ConditionResults;
  model?: string | null;
}): BenchReport {
  const { suite, gitSha, conditionRun } = input;
  const at = new Date();
  const perCase: ReportCase[] = conditionRun.cases.map(({ runIndex, result }) => {
    const rank = typeof result.detail?.rank === "number" ? result.detail.rank : null;
    const entry: ReportCase = {
      id: result.id,
      passed: result.passed,
      rank,
      tokens: typeof result.tokens === "number" ? result.tokens : null,
      latencyMs: typeof result.latencyMs === "number" ? result.latencyMs : null,
      error: result.error ?? null,
      detail: result.detail ?? null,
      textPreview: typeof result.textPreview === "string" ? result.textPreview : null,
    };
    if (conditionRun.runs > 1) entry.runIndex = runIndex;
    return entry;
  });

  return {
    runId: `${compactTimestamp(at)}-${randomBytes(3).toString("hex")}`,
    gitSha,
    startedAt: conditionRun.startedAt,
    model: input.model ?? process.env.LLM_MODEL ?? null,
    datasetVersion: conditionRun.datasetVersion,
    condition: conditionRun.condition.name,
    runs: conditionRun.runs,
    metrics: computeMetrics(perCase),
    perCase,
    envSnapshot: snapshotEnv(conditionRun.condition.env),
  };
}

export function computeMetrics(perCase: ReportCase[]): ReportMetrics {
  if (perCase.length === 0) {
    return { accuracy: null, hit5: null, hit16: null, p50: null, promptTokens: null };
  }

  const passed = perCase.filter((c) => c.passed).length;
  const ranked = perCase.filter((c) => typeof c.rank === "number");
  const tokens = perCase.filter((c) => typeof c.tokens === "number");
  const latencies = perCase.filter((c) => typeof c.latencyMs === "number");

  return {
    accuracy: round(passed / perCase.length),
    hit5: ranked.length === 0 ? null : round(ranked.filter((c) => (c.rank as number) <= 5).length / ranked.length),
    hit16: ranked.length === 0 ? null : round(ranked.filter((c) => (c.rank as number) <= 16).length / ranked.length),
    p50: latencies.length === 0 ? null : median(latencies.map((c) => c.latencyMs as number)),
    promptTokens:
      tokens.length === 0 ? null : tokens.reduce((sum, c) => sum + (c.tokens as number), 0),
  };
}

/** 落盘并返回绝对路径；outDir 不存在会创建。 */
export function writeReport(
  report: BenchReport,
  options: { suite: string; outDir: string; at?: Date },
): string {
  mkdirSync(options.outDir, { recursive: true });
  const file = join(
    options.outDir,
    `${slug(options.suite)}-${slug(report.gitSha)}-${slug(report.condition)}-${compactTimestamp(
      options.at ?? new Date(),
    )}.json`,
  );
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return file;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

function round(value: number, digits = 4): number {
  const base = 10 ** digits;
  return Math.round(value * base) / base;
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._+-]+/g, "_") || "x";
}
