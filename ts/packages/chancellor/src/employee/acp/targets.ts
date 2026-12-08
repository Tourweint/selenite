/**
 * ACP 目标档位（2026-12-07 协议型工人 P1）。
 *
 * 只登记实测过的三个 CLI；不新增 worker kind——opencode / codebuddy / qoder-cn
 * 仍是原有执行器，只是开关打开后换成协议驱动。
 *
 * 启动参数（2026-12-07 本机实测）：
 * - `opencode acp`
 * - `codebuddy --acp`
 * - `qoderclicn --acp`
 *
 * 关闭方式：
 * - OpenCode / Qoder CN：有 `session/close`，之后 stdin EOF 会自己退；
 * - CodeBuddy：没有 `session/close`，stdin EOF 也不退，必须保留 PID 杀进程树。
 *
 * Windows 上三个 CLI 都可能是 npm shim（.cmd）或 0 字节壳；这里复用既有启动器解析，
 * 把壳解回真实 exe / node 脚本，绝不用 shell 拼命令行、也不 spawn `.cmd`。
 */

import process from "node:process";
import { CODEBUDDY_BIN, OPENCODE_BIN, QODER_CN_BIN } from "../../config.ts";
import { buildCodeBuddyEnv, resolveCodeBuddyLauncher } from "../codebuddy.ts";
import { resolveCliLauncher, type CliLauncher } from "../cli.ts";
import { resolveQoderBinary } from "../qoder.ts";

export const ACP_TARGET_KINDS = ["opencode", "codebuddy", "qoder-cn"] as const;

export type AcpTargetKind = (typeof ACP_TARGET_KINDS)[number];

export interface AcpTarget {
  kind: AcpTargetKind;
  /** 展示名；只进错误信息与上报 context，不进契约。 */
  label: string;
  /** 有没有 `session/close`。 */
  supportsClose: boolean;
  /** 有没有 `session/load`（三家实测都有；字段留着，能力表不靠猜）。 */
  supportsLoad: boolean;
  /**
   * 关闭时是否必须杀进程树：true = 没有 close、stdin EOF 也退不了。
   * 仅 CodeBuddy 为 true（2026-12-07 实测）。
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
  const launcher = resolveLauncher(target.kind, bin, env);
  return {
    ...target,
    command: launcher.command,
    args: [...launcher.prefixArgs, ...acpArgs(target.kind)],
    env: target.kind === "codebuddy" ? buildCodeBuddyEnv(env) : { ...env },
  };
}

function acpArgs(kind: AcpTargetKind): string[] {
  if (kind === "opencode") return ["acp"];
  return ["--acp"];
}

function resolveLauncher(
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
  // Qoder CN 目录里的 qoderclicn.exe 可能是 0 字节壳，先回退到带版本号真身。
  const resolved = resolveQoderBinary(bin || QODER_CN_BIN);
  return resolveCliLauncher(resolved, env, "Qoder CN");
}
