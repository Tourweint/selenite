/**
 * bench CLI（2026-12-06 测试体系重构 P0.1）
 *
 *   pnpm bench --list
 *   pnpm bench --suite=<name> [--conditions=a,b] [--runs=N] [--seed=N] [--concurrency=1..4]
 *                          [--case=id1,id2] [--out=dir] [--dry-run]
 *
 * `--suite` 从 `tests/bench/suites/<name>.bench.ts` 动态 import（文件名 = suite 名）。
 * 退出码：0 成功；2 用法/找不到 suite/数据集或条件不合法；1 基础设施错误（setup/runCase 抛出）。
 */

import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve, dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { loadDataset, runSuite } from "./harness.ts";
import { buildReport, gitShortSha, writeReport } from "./report.ts";
import { getGrader } from "../graders/index.ts";
import type { BenchSuite } from "./types.ts";

const HERE = import.meta.dirname;
const SUITES_DIR = resolve(HERE, "../suites");
const DEFAULT_OUT_DIR = resolve(HERE, "../results");

class UsageError extends Error {}

interface CliArgs {
  list: boolean;
  help: boolean;
  dryRun: boolean;
  suite?: string;
  conditions: string[];
  caseIds: string[];
  runs: number;
  seed: number;
  concurrency: number;
  out?: string;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  if (args.list) {
    const suites = await listSuites();
    console.log(suites.length > 0 ? suites.join("\n") : "no suites");
    return;
  }

  if (!args.suite) throw new UsageError("missing --suite (use --list to see available suites)");

  const suites = await listSuites();
  if (!suites.includes(args.suite)) {
    throw new UsageError(
      `suite not found: ${args.suite}\navailable: ${suites.length > 0 ? suites.join(", ") : "no suites"}`,
    );
  }

  const suite = await loadSuite(args.suite);

  if (args.dryRun) {
    await dryRun(suite, args);
    return;
  }

  const startedAt = new Date();
  const results = await runSuite(suite, {
    conditions: args.conditions,
    runs: args.runs,
    seed: args.seed,
    concurrency: args.concurrency,
    caseIds: args.caseIds,
    onStart: ({ condition, runIndex, total }) =>
      console.log(`[bench] ${condition} run ${runIndex + 1}/${args.runs}: ${total} cases`),
    onResult: (result, ctx) => {
      const mark = result.passed ? "PASS" : "FAIL";
      const extra = result.error ? ` error=${result.error}` : "";
      console.log(`[bench]   ${mark} ${result.id} (${ctx.condition}#${ctx.runIndex})${extra}`);
    },
  });

  const gitSha = gitShortSha();
  const outDir = args.out ? resolve(args.out) : DEFAULT_OUT_DIR;
  for (const conditionRun of results) {
    const report = buildReport({ suite: suite.name, gitSha, conditionRun });
    const file = writeReport(report, { suite: suite.name, outDir, at: startedAt });
    const metrics = report.metrics;
    console.log(
      `[bench] ${report.condition}: accuracy=${fmt(metrics.accuracy)} p50=${fmt(metrics.p50)}ms ` +
        `hit5=${fmt(metrics.hit5)} hit16=${fmt(metrics.hit16)} tokens=${fmt(metrics.promptTokens)} ` +
        `cases=${report.perCase.length} -> ${file}`,
    );
  }
}

async function listSuites(): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(SUITES_DIR);
  } catch {
    return [];
  }
  return entries
    .filter((name) => name.endsWith(".bench.ts"))
    .map((name) => name.slice(0, -".bench.ts".length))
    .sort();
}

async function loadSuite(name: string): Promise<BenchSuite> {
  const file = join(SUITES_DIR, `${name}.bench.ts`);
  if (!existsSync(file)) {
    throw new UsageError(`suite file not found: ${file}`);
  }
  const mod = (await import(pathToFileURL(file).href)) as { default?: BenchSuite; suite?: BenchSuite };
  const suite = mod.default ?? mod.suite;
  if (!suite) throw new UsageError(`${file} must default-export a BenchSuite (or export "suite")`);
  if (typeof suite.runCase !== "function") throw new UsageError(`${file}: suite.runCase is required`);
  if (!Array.isArray(suite.conditions) || suite.conditions.length === 0) {
    throw new UsageError(`${file}: suite.conditions must be a non-empty array`);
  }
  if (typeof suite.datasetPath !== "string" || suite.datasetPath.length === 0) {
    throw new UsageError(`${file}: suite.datasetPath is required`);
  }
  return suite;
}

async function dryRun(suite: BenchSuite, args: CliArgs): Promise<void> {
  const dataset = await loadDataset(suite.datasetPath);
  if (dataset.suite !== suite.name) {
    throw new UsageError(`dataset suite "${dataset.suite}" does not match suite "${suite.name}"`);
  }

  const available = suite.conditions.map((c) => c.name);
  for (const name of args.conditions) {
    if (!available.includes(name)) {
      throw new UsageError(
        `unknown condition "${name}" for suite ${suite.name} (available: ${available.join(", ") || "none"})`,
      );
    }
  }

  for (const c of dataset.cases) getGrader(c.grader);

  const knownIds = dataset.cases.map((c) => c.id);
  for (const id of args.caseIds) {
    if (!knownIds.includes(id)) {
      throw new UsageError(`unknown case id "${id}" for suite ${suite.name}`);
    }
  }

  const selectedConditions = args.conditions.length > 0 ? args.conditions : available;
  const selectedCases = args.caseIds.length > 0 ? args.caseIds.length : dataset.cases.length;
  const datasetRel = relative(process.cwd(), suite.datasetPath) || suite.datasetPath;

  console.log(
    `[bench] dry-run ok: suite=${suite.name} dataset=${datasetRel} ` +
      `v${dataset.datasetVersion} cases=${selectedCases}/${dataset.cases.length} ` +
      `conditions=${selectedConditions.join(",")} runs=${args.runs} seed=${args.seed} ` +
      `concurrency=${args.concurrency}`,
  );
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    list: false,
    help: false,
    dryRun: false,
    conditions: [],
    caseIds: [],
    runs: 1,
    seed: 1,
    concurrency: 1,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const parsed: [string, string | undefined] = token.startsWith("--")
      ? splitFlag(token)
      : [token, undefined];
    const flag = parsed[0];
    const inline = parsed[1];
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`missing value for ${flag}`);
      i += 1;
      return next;
    };

    switch (flag) {
      case "--list":
        args.list = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--suite":
        args.suite = value();
        break;
      case "--conditions":
        args.conditions.push(...splitList(value()));
        break;
      case "--case":
        args.caseIds.push(...splitList(value()));
        break;
      case "--runs":
        args.runs = toInt("--runs", value());
        break;
      case "--seed":
        args.seed = toInt("--seed", value());
        break;
      case "--concurrency":
        args.concurrency = toInt("--concurrency", value());
        break;
      case "--out":
        args.out = value();
        break;
      default:
        throw new UsageError(`unknown option: ${token}`);
    }
  }

  if (args.runs < 1) throw new UsageError(`--runs must be >= 1 (got ${args.runs})`);
  if (args.seed < 0) throw new UsageError(`--seed must be >= 0 (got ${args.seed})`);
  if (args.concurrency < 1 || args.concurrency > 4) {
    throw new UsageError(`--concurrency must be 1..4 (got ${args.concurrency})`);
  }

  return args;
}

function splitFlag(token: string): [string, string | undefined] {
  const at = token.indexOf("=");
  return at === -1 ? [token, undefined] : [token.slice(0, at), token.slice(at + 1)];
}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function toInt(flag: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw new UsageError(`${flag} expects an integer (got "${value}")`);
  return parsed;
}

function fmt(value: number | null): string {
  return value === null ? "null" : String(value);
}

function printHelp(): void {
  console.log(
    [
      "bench — 效果测试 runner",
      "",
      "用法: pnpm bench --suite=<name> [options]",
      "",
      "  --suite=<name>          跑 tests/bench/suites/<name>.bench.ts",
      "  --conditions=a,b        只跑这些 condition（缺省全部）",
      "  --runs=N                每个 case 重复次数（默认 1）",
      "  --seed=N                case 顺序随机种子（默认 1；固定 seed 可复现）",
      "  --concurrency=N         case 并发数（默认 1，最大 4）",
      "  --case=id1,id2          只跑这些 case",
      "  --out=dir               报告输出目录（默认 tests/bench/results）",
      "  --dry-run               只校验数据集与 condition，不调模型",
      "  --list                  列出 suites/ 下的 suite",
      "  --help                  显示本帮助",
    ].join("\n"),
  );
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof UsageError) {
    console.error(`[bench] ${message}`);
    process.exit(2);
  }
  console.error(`[bench] ${message}`);
  process.exit(1);
});
