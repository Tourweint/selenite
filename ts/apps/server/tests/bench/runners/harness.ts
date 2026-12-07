/**
 * bench runner（2026-12-06 测试体系重构 P0.1）
 *
 * 统一负责：condition 的环境变量快照/恢复 → runs → 并发（≤4）→ 单 case 超时 → 判分。
 * 失败策略（方案 §3.3）：判分低只记 passed=false；基础设施错误（setup/runCase 抛异常、
 * 未知 condition/grader、数据集坏）直接抛出，由 CLI 以非 0 退出，不把坏环境当"效果差"。
 */

import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getGrader } from "../graders/index.ts";
import type { BenchCase, BenchSuite, CaseOutput, CaseResult, Condition, Dataset, RunContext } from "./types.ts";

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_CONCURRENCY = 4;
/** 报告里保留的答案原文上限（字）。完整长文不进报告，避免体积失控。 */
export const TEXT_PREVIEW_CHARS = 800;

/** 截取答案原文前 `max` 字（按码点计，避免拆坏代理对；报告 `perCase.textPreview` 用）。 */
export function previewText(text: string, max: number = TEXT_PREVIEW_CHARS): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

export interface HarnessOptions {
  /** 只跑这些 condition（缺省全部） */
  conditions?: string[];
  /** 每个 case 重复次数，默认 1 */
  runs?: number;
  /** case 顺序随机种子，默认 1（固定 seed 可复现） */
  seed?: number;
  /** 并发 case 数，默认 1，最大 4 */
  concurrency?: number;
  /** 只跑这些 case id（缺省全部） */
  caseIds?: string[];
  onStart?(info: { condition: string; runIndex: number; total: number }): void;
  onResult?(result: CaseResult, ctx: RunContext): void;
}

/** 一次 (condition, runIndex) 的产物：CaseResult 不塞 runIndex，由外层配对。 */
export interface CaseRunResult {
  runIndex: number;
  result: CaseResult;
}

/** 一个 condition 跑完的全部结果（report.ts 据此出报告）。 */
export interface ConditionResults {
  condition: Condition;
  datasetVersion: number;
  runs: number;
  timeoutMs: number;
  startedAt: string;
  finishedAt: string;
  cases: CaseRunResult[];
}

/** 读数据集并做形状校验；坏数据在开跑前抛出，不静默跳过。 */
export async function loadDataset(file: string): Promise<Dataset> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err: any) {
    throw new Error(`dataset not readable: ${file} (${err?.message ?? err})`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new Error(`dataset is not valid JSON: ${file} (${err?.message ?? err})`);
  }

  const dataset = parsed as Dataset;
  if (!dataset || typeof dataset !== "object" || Array.isArray(dataset)) {
    throw new Error(`dataset must be an object: ${file}`);
  }
  if (!Number.isInteger(dataset.datasetVersion) || dataset.datasetVersion < 1) {
    throw new Error(`dataset.datasetVersion must be a positive integer: ${file}`);
  }
  if (typeof dataset.suite !== "string" || dataset.suite.length === 0) {
    throw new Error(`dataset.suite is required: ${file}`);
  }
  if (!Array.isArray(dataset.cases) || dataset.cases.length === 0) {
    throw new Error(`dataset.cases must be a non-empty array: ${file}`);
  }

  const seen = new Set<string>();
  for (const item of dataset.cases) {
    const c = item as BenchCase;
    if (!c || typeof c !== "object") throw new Error(`dataset has a non-object case: ${file}`);
    if (typeof c.id !== "string" || c.id.length === 0) throw new Error(`case without id: ${file}`);
    if (seen.has(c.id)) throw new Error(`duplicate case id "${c.id}": ${file}`);
    seen.add(c.id);
    if (typeof c.grader !== "string" || c.grader.length === 0) {
      throw new Error(`case "${c.id}": grader is required`);
    }
    if (!c.input || typeof c.input !== "object" || Array.isArray(c.input)) {
      throw new Error(`case "${c.id}": input must be an object`);
    }
    if (!c.expect || typeof c.expect !== "object" || Array.isArray(c.expect)) {
      throw new Error(`case "${c.id}": expect must be an object`);
    }
  }

  return dataset;
}

/** 按名字过滤 condition；请求了不存在的名字就抛（配置错误）。 */
export function selectConditions(all: Condition[], requested?: string[]): Condition[] {
  if (!requested || requested.length === 0) return all;
  const names = all.map((c) => c.name);
  for (const name of requested) {
    if (!names.includes(name)) {
      throw new Error(`unknown condition "${name}" (available: ${names.join(", ") || "none"})`);
    }
  }
  return all.filter((c) => requested.includes(c.name));
}

/** 按 id 过滤 case；请求了不存在的 id 就抛（多半是 --case 拼错）。 */
export function selectCases(all: BenchCase[], requested?: string[]): BenchCase[] {
  if (!requested || requested.length === 0) return all;
  const ids = all.map((c) => c.id);
  for (const id of requested) {
    if (!ids.includes(id)) {
      throw new Error(`unknown case id "${id}" (known: ${ids.join(", ") || "none"})`);
    }
  }
  return all.filter((c) => requested.includes(c.id));
}

/** 固定种子 PRNG（mulberry32），只用于打乱 case 顺序。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates，返回新数组。 */
export function shuffle<T>(items: T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

export type EnvSnapshot = Map<string, string | undefined>;

/** 写入 condition.env，返回被改键的旧值（只恢复这些键，不整体覆盖 process.env）。 */
export function applyEnv(env: Record<string, string>): EnvSnapshot {
  const previous: EnvSnapshot = new Map();
  for (const [key, value] of Object.entries(env ?? {})) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return previous;
}

export function restoreEnv(snapshot: EnvSnapshot): void {
  for (const [key, value] of snapshot) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** 跑一个 suite 的全部 condition；返回每个 condition 的完整结果。 */
export async function runSuite(suite: BenchSuite, options: HarnessOptions = {}): Promise<ConditionResults[]> {
  const dataset = await loadDataset(suite.datasetPath);
  if (dataset.suite !== suite.name) {
    throw new Error(`dataset suite "${dataset.suite}" does not match suite "${suite.name}"`);
  }

  const runs = normalizeRuns(options.runs);
  const concurrency = normalizeConcurrency(options.concurrency);
  const seed = options.seed ?? 1;
  const timeoutMs =
    typeof suite.timeoutMs === "number" && suite.timeoutMs > 0 ? suite.timeoutMs : DEFAULT_TIMEOUT_MS;
  const conditions = selectConditions(suite.conditions, options.conditions);
  const cases = selectCases(dataset.cases, options.caseIds);

  for (const c of cases) getGrader(c.grader); // 未知 grader 名字开跑前就炸

  const output: ConditionResults[] = [];

  for (const condition of conditions) {
    const startedAt = new Date().toISOString();
    const envSnapshot = applyEnv(condition.env);
    const records: CaseRunResult[] = [];

    try {
      for (let runIndex = 0; runIndex < runs; runIndex += 1) {
        const workDir = await fs.mkdtemp(
          join(tmpdir(), `lifediary-bench-${slug(suite.name)}-${slug(condition.name)}-r${runIndex}-`),
        );
        const ctx: RunContext = { condition: condition.name, runIndex, workDir };
        try {
          if (suite.setup) await suite.setup(ctx);
          const ordered = shuffle(cases, mulberry32(seed + runIndex));
          options.onStart?.({ condition: condition.name, runIndex, total: ordered.length });

          const batch = await runPool(
            ordered.map((c) => () => runOne(suite, c, ctx, timeoutMs)),
            concurrency,
          );
          for (const result of batch) {
            records.push({ runIndex, result });
            options.onResult?.(result, ctx);
          }
        } finally {
          if (suite.teardown) await suite.teardown(ctx);
          if (process.env.BENCH_KEEP_WORKDIR !== "1") {
            await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
          }
        }
      }
    } finally {
      restoreEnv(envSnapshot);
    }

    output.push({
      condition,
      datasetVersion: dataset.datasetVersion,
      runs,
      timeoutMs,
      startedAt,
      finishedAt: new Date().toISOString(),
      cases: records,
    });
  }

  return output;
}

const TIMEOUT = Symbol("bench.timeout");

async function runOne(
  suite: BenchSuite,
  c: BenchCase,
  ctx: RunContext,
  timeoutMs: number,
): Promise<CaseResult> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let output: CaseOutput;

  try {
    output = await Promise.race([
      suite.runCase(c, ctx),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(TIMEOUT), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch (err) {
    if (err === TIMEOUT) {
      return {
        id: c.id,
        passed: false,
        error: "timeout",
        latencyMs: Date.now() - started,
        detail: { timeoutMs },
      };
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `runCase failed (condition=${ctx.condition}, run=${ctx.runIndex}, case=${c.id}): ${reason}`,
      { cause: err },
    );
  } finally {
    if (timer) clearTimeout(timer);
  }

  const out: CaseOutput = output ?? {};
  const latencyMs = typeof out.latencyMs === "number" ? out.latencyMs : Date.now() - started;
  const base: CaseResult = { id: c.id, passed: false, latencyMs };
  if (out.text !== undefined) {
    base.text = out.text;
    base.textPreview = previewText(out.text);
  }
  if (out.list !== undefined) base.list = out.list;
  if (typeof out.tokens === "number") base.tokens = out.tokens;

  if (out.error) {
    return { ...base, passed: false, error: out.error, detail: { reason: "runCase returned error" } };
  }

  const grader = getGrader(c.grader);
  const graded = grader({ expect: c.expect, output: out });
  return { ...base, passed: graded.passed, detail: graded.detail };
}

/** 有界并发：首个基础设施错误后不再取新活，等在跑的收尾再抛。 */
async function runPool<T>(tasks: Array<() => Promise<T>>, concurrency: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  let firstError: unknown = null;

  const worker = async () => {
    while (true) {
      if (firstError) return;
      const index = next;
      next += 1;
      if (index >= tasks.length) return;
      try {
        results[index] = await tasks[index]();
      } catch (err) {
        if (!firstError) firstError = err;
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
  if (firstError) throw firstError;
  return results;
}

function normalizeRuns(value: number | undefined): number {
  const runs = value ?? 1;
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`--runs must be an integer >= 1 (got ${value})`);
  return runs;
}

function normalizeConcurrency(value: number | undefined): number {
  const concurrency = value ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new Error(`--concurrency must be an integer 1..${MAX_CONCURRENCY} (got ${value})`);
  }
  return concurrency;
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._+-]+/g, "_") || "x";
}
