/**
 * ACP 目标档位（2026-12-07 协议型工人 P1；2026-12-09 扩到 6 档）。
 *
 * 只登记实测过的 CLI；qwen / kimi / minimax 是只走 ACP 的新档
 * （没有一次性实现），opencode / codebuddy / qoder-cn 是原有执行器换协议驱动。
 *
 * 启动参数（2026-12-09 本机实测）：
 * - `opencode acp`
 * - `codebuddy --acp`
 * - `qoderclicn --acp`
 * - `qwen --acp`（0.29.6）
 * - `kimi acp`（2.9.1）
 * - `mcode acp`（0.8.5）
 *
 * 关闭方式（三家实测都有 `agentCapabilities.loadSession=true`）：
 * - OpenCode / Qoder CN / Kimi / MiniMax：有 `session/close`，之后 stdin EOF 会自己退；
 * - CodeBuddy / Qwen：没有 `session/close`（Qwen 是 -32601），stdin EOF 也不退，必须保留 PID 杀进程树。
 *
 * Windows 上这些 CLI 可能是 npm shim（.cmd）或 0 字节壳；这里把壳解回真实 exe / node 脚本，
 * 绝不用 shell 拼命令行、也不 spawn `.cmd`。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import {
  CODEBUDDY_BIN,
  KIMI_BIN,
  MINIMAX_BIN,
  OPENCODE_BIN,
  QODER_CN_BIN,
  QWEN_BIN,
} from "../../config.ts";
import { buildCodeBuddyEnv, resolveCodeBuddyLauncher } from "../codebuddy.ts";
import { resolveCliLauncher, resolveExecutable, type CliLauncher } from "../cli.ts";
import { resolveQoderBinary } from "../qoder.ts";

export const ACP_TARGET_KINDS = [
  "opencode",
  "codebuddy",
  "qoder-cn",
  "qwen",
  "kimi",
  "minimax",
] as const;

export type AcpTargetKind = (typeof ACP_TARGET_KINDS)[number];

export interface AcpTarget {
  kind: AcpTargetKind;
  /** 展示名；只进错误信息与上报 context，不进契约。 */
  label: string;
  /** 有没有 `session/close`。 */
  supportsClose: boolean;
  /** 有没有 `session/load`（六家实测都有；字段留着，能力表不靠猜）。 */
  supportsLoad: boolean;
  /**
   * 关闭时是否必须杀进程树：true = 没有 close、stdin EOF 也退不了。
   * 仅 CodeBuddy / Qwen 为 true（2026-12-07 / 2026-12-09 实测）。
   */
  killProcessTreeOnClose: boolean;
  /** 协议层支持会话内 `session/cancel`（三家都支持，但 Qoder 上游错误可能不落地）。 */
  supportsCancel: boolean;
}

export interface AcpLaunchSpec extends AcpTarget {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

const TARGETS: Record<AcpTargetKind, AcpTarget> = {
  opencode: {
    kind: "opencode",
    label: "OpenCode",
    supportsClose: true,
    supportsLoad: true,
    killProcessTreeOnClose: false,
    supportsCancel: true,
  },
  codebuddy: {
    kind: "codebuddy",
    label: "CodeBuddy",
    // 2026-12-07 实测：initialize 不报 close，stdin EOF 后进程仍在，只能杀树。
    supportsClose: false,
    // CodeBuddy 报 loadSession:true；本批不把它放进默认允许列表（配额未复跑）。
    supportsLoad: true,
    killProcessTreeOnClose: true,
    supportsCancel: true,
  },
  "qoder-cn": {
    kind: "qoder-cn",
    label: "Qoder CN",
    supportsClose: true,
    supportsLoad: true,
    killProcessTreeOnClose: false,
    supportsCancel: true,
  },
  qwen: {
    kind: "qwen",
    label: "Qwen Code",
    // 2026-12-09 实测：session/close 返回 -32601，stdin EOF 也不退，只能杀树。
    supportsClose: false,
    supportsLoad: true,
    killProcessTreeOnClose: true,
    supportsCancel: true,
  },
  kimi: {
    kind: "kimi",
    label: "Kimi Code",
    supportsClose: true,
    supportsLoad: true,
    killProcessTreeOnClose: false,
    supportsCancel: true,
  },
  minimax: {
    kind: "minimax",
    label: "MiniMax Code",
    supportsClose: true,
    supportsLoad: true,
    killProcessTreeOnClose: false,
    supportsCancel: true,
  },
};

export function isAcpTargetKind(value: string): value is AcpTargetKind {
  return (ACP_TARGET_KINDS as readonly string[]).includes(value);
}

export function acpTargetFor(kind: string): AcpTarget | null {
  return isAcpTargetKind(kind) ? TARGETS[kind] : null;
}

export function acpTargetKinds(): readonly AcpTargetKind[] {
  return ACP_TARGET_KINDS;
}

export interface ResolveAcpLaunchOptions {
  /** 派单 profile 里的命令覆盖；优先于 env / 默认常量。 */
  bin?: string;
  env?: NodeJS.ProcessEnv;
}

/** 解析启动命令 + ACP 参数；不认识的 kind 返回 null（调用方回落到旧实现）。 */
export function resolveAcpLaunch(
  kind: string,
  options: ResolveAcpLaunchOptions = {},
): AcpLaunchSpec | null {
  const target = acpTargetFor(kind);
  if (!target) return null;
  const env = options.env ?? process.env;
  const bin = options.bin?.trim();
  const launcher = resolveAcpLauncher(target.kind, bin, env);
  return {
    ...target,
    command: launcher.command,
    args: [...launcher.prefixArgs, ...acpArgs(target.kind)],
    env: target.kind === "codebuddy" ? buildCodeBuddyEnv(env) : { ...env },
  };
}

function acpArgs(kind: AcpTargetKind): string[] {
  if (kind === "opencode") return ["acp"];
  if (kind === "kimi" || kind === "minimax") return ["acp"];
  return ["--acp"];
}

/**
 * 把 kind + 覆盖命令解析成真实可执行 + 前置参数（2026-12-09 导出给服务端体检复用）：
 * 体检必须与派活同源，qwen / minimax 的包装 .cmd 只有这里能解成 node 入口。
 * 解析不出抛错（与 `resolveCliLauncher` 同一套失败语义），不返回“看起来能用”的壳。
 */
export function resolveAcpLauncher(
  kind: AcpTargetKind,
  bin: string | undefined,
  env: NodeJS.ProcessEnv,
): CliLauncher {
  if (kind === "opencode") {
    return resolveCliLauncher(bin || OPENCODE_BIN, env, "OpenCode");
  }
  if (kind === "codebuddy") {
    return resolveCodeBuddyLauncher(bin || CODEBUDDY_BIN, env);
  }
  if (kind === "kimi") {
    // kimi 装的是真 exe（D:\ai-cli\kimi\bin\kimi.exe），仍走通用解析兜底 shim 情况。
    return resolveCliLauncher(bin || KIMI_BIN, env, "Kimi");
  }
  if (kind === "qwen") {
    return resolveQwenLauncher(bin || QWEN_BIN, env);
  }
  if (kind === "minimax") {
    return resolveMiniMaxLauncher(bin || MINIMAX_BIN, env);
  }
  // Qoder CN 目录里的 qoderclicn.exe 可能是 0 字节壳，先回退到带版本号真身。
  const resolved = resolveQoderBinary(bin || QODER_CN_BIN);
  return resolveCliLauncher(resolved, env, "Qoder CN");
}

/**
 * Qwen 的 npm shim 不按 node_modules 布局：
 * `D:\ai-cli\qwen\bin\qwen.cmd` → `D:\ai-cli\qwen\qwen-code\{node/node.exe, lib/cli-entry.js}`。
 * 两个候选基址（同级 qwen-code / 上一级目录）都试，找到成对的 node 与入口才用；
 * 否则回落到通用解析。绝不 spawn `.cmd`。
 */
function resolveQwenLauncher(bin: string, env: NodeJS.ProcessEnv): CliLauncher {
  const resolved = resolveExecutable(bin, env);
  if (!resolved || !resolved.toLowerCase().endsWith(".cmd")) {
    return resolveCliLauncher(bin, env, "Qwen");
  }
  const binDir = dirname(resolved);
  const bases = [join(dirname(binDir), "qwen-code"), dirname(binDir)];
  for (const base of bases) {
    const node = join(base, "node", "node.exe");
    const entry = join(base, "lib", "cli-entry.js");
    if (existsSync(node) && existsSync(entry)) return { command: node, prefixArgs: [entry] };
  }
  return resolveCliLauncher(resolved, env, "Qwen");
}

/**
 * MiniMax（mcode）是自更新安装器布局：
 * `D:\ai-cli\minimax\mcode.cmd` → `releases\<current>\node_modules\@minimax-ai\code\cli.js`。
 * `current` 文件写着版本号；找了才用宿主 node 起入口，否则回落通用解析。
 */
function resolveMiniMaxLauncher(bin: string, env: NodeJS.ProcessEnv): CliLauncher {
  const resolved = resolveExecutable(bin, env);
  if (!resolved || !resolved.toLowerCase().endsWith(".cmd")) {
    return resolveCliLauncher(bin, env, "MiniMax");
  }
  const root = dirname(resolved);
  const versionFile = join(root, "current");
  const version = existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : "";
  const entry = version
    ? join(root, "releases", version, "node_modules", "@minimax-ai", "code", "cli.js")
    : "";
  if (entry && existsSync(entry)) return { command: process.execPath, prefixArgs: [entry] };
  return resolveCliLauncher(resolved, env, "MiniMax");
}
