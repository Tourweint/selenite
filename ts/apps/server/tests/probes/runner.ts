/**
 * 探针 runner（2026-12-06 测试体系重构 P0.1 骨架）
 *
 * 扫描 `tests/probes/**\/*.probe.ts`，按 `--suite=<文件名去掉 .probe.ts>` 精确匹配，
 * 用 `node --import tsx <file>` 起子进程，透传退出码。
 *
 * 用法：
 *   pnpm probe --list
 *   pnpm probe --suite=http [--case=xxx] [-- <探针自己的参数>]
 *
 * 约定（方案 §3.5）：探针判分是确定性的、退出码即结论；`--case` 只做转发，
 * runner 不实现内部过滤。当前 probes/ 下有 53 个 `.probe.ts`，`--list` 逐个列出。
 */

import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROBES_DIR = HERE;
/** 探针原先从 apps/server 跑；保持同一 cwd，临时 DB / .data 的相对路径语义不变。 */
export const SERVER_DIR = path.resolve(HERE, "../..");
const PROBE_SUFFIX = ".probe.ts";

export interface ProbeEntry {
  /** 文件名去掉 .probe.ts */
  name: string;
  /** 绝对路径 */
  file: string;
}

export interface ProbeArgs {
  list: boolean;
  help: boolean;
  suite?: string;
  /** 透传给探针的 --case（统一成 --case=value 形式） */
  caseArgs: string[];
  /** `--` 之后的参数原样转发 */
  passthrough: string[];
}

/** 递归收集目录下的 *.probe.ts，按 name 排序。 */
export function collectProbes(dir: string = PROBES_DIR): ProbeEntry[] {
  const found: ProbeEntry[] = [];

  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry === "node_modules") continue;
      const full = path.join(current, entry);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(full);
      } else if (entry.endsWith(PROBE_SUFFIX)) {
        found.push({ name: entry.slice(0, -PROBE_SUFFIX.length), file: full });
      }
    }
  };

  walk(dir);
  return found.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
}

/** 精确匹配 suite 名；没找到返回 null，同名冲突抛错（--suite 无法消歧）。 */
export function findProbe(probes: ProbeEntry[], name: string): ProbeEntry | null {
  const hits = probes.filter((probe) => probe.name === name);
  if (hits.length === 0) return null;
  if (hits.length > 1) {
    throw new Error(`probe name "${name}" is ambiguous: ${hits.map((hit) => hit.file).join(", ")}`);
  }
  return hits[0];
}

export function parseArgs(argv: string[]): ProbeArgs {
  const args: ProbeArgs = { list: false, help: false, caseArgs: [], passthrough: [] };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (token === "--") {
      args.passthrough.push(...argv.slice(i + 1));
      break;
    }

    const parsed: [string, string | undefined] = token.startsWith("--")
      ? splitFlag(token)
      : [token, undefined];
    const flag = parsed[0];
    const inline = parsed[1];
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`missing value for ${flag}`);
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
      case "--suite":
        args.suite = value();
        break;
      case "--case":
        args.caseArgs.push(`--case=${value()}`);
        break;
      default:
        throw new Error(`unknown option: ${token} (put probe-specific args after --)`);
    }
  }

  return args;
}

function splitFlag(token: string): [string, string | undefined] {
  const at = token.indexOf("=");
  return at === -1 ? [token, undefined] : [token.slice(0, at), token.slice(at + 1)];
}

function main(): void {
  let args: ProbeArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[probe] ${errorMessage(err)}`);
    printUsage();
    process.exit(2);
  }

  if (args.help) {
    printUsage();
    return;
  }

  const probes = collectProbes();

  if (args.list) {
    console.log(probes.length > 0 ? probes.map((probe) => probe.name).join("\n") : "no probes");
    return;
  }

  if (!args.suite) {
    console.error("[probe] missing --suite (use --list to see available probes)");
    process.exit(2);
  }

  let probe: ProbeEntry | null;
  try {
    probe = findProbe(probes, args.suite);
  } catch (err) {
    console.error(`[probe] ${errorMessage(err)}`);
    process.exit(2);
  }

  if (!probe) {
    const known = probes.length > 0 ? probes.map((item) => item.name).join(", ") : "no probes";
    console.error(`[probe] probe not found: ${args.suite}\navailable: ${known}`);
    process.exit(2);
  }

  const forwarded = [...args.caseArgs, ...args.passthrough];
  const child = spawn(process.execPath, ["--import", "tsx", probe.file, ...forwarded], {
    cwd: SERVER_DIR,
    stdio: "inherit",
    env: process.env,
  });

  child.on("error", (err) => {
    console.error(`[probe] failed to start: ${err.message}`);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      console.error(`[probe] terminated by signal ${signal}`);
      process.exit(1);
    }
    process.exit(code ?? 1);
  });
}

function printUsage(): void {
  console.log(
    [
      "probe — 正确性探针 runner",
      "",
      "用法: pnpm probe --suite=<name> [--case=id] [-- <探针参数>]",
      "",
      "  --suite=<name>   跑 tests/probes/**/<name>.probe.ts（精确匹配文件名）",
      "  --case=id        透传给探针（runner 不做内部过滤）",
      "  --list           列出全部探针",
      "  --help           显示本帮助",
    ].join("\n"),
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) main();
