import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import {
  WORKER_IDLE_TIMEOUT_MS,
  WORKER_MAX_TIMEOUT_MS,
  WORKER_TIMEOUT_MS,
  resolveProfile,
} from "../config.ts";
import type {
  CustomEmployeeSpec,
  EmployeeCapabilities,
  EmployeePermission,
  ExternalCliResult,
} from "../types.ts";
import {
  emptyCliResult,
  readReportFile,
  resolveCliLauncher,
  runCliProcess,
  type CliInterpretation,
} from "./cli.ts";
import type { Employee, EmployeeOutcome, EmployeeTask } from "./index.ts";
import { buildResumePrompt, readTaskPrompt } from "./task-prompt.ts";

/**
 * 通用 CLI 执行器（2026-12-05 可插拔执行器）。
 *
 * 用户定义的 `command + args + permissions + output`，走与内置外部 CLI 同一条底座
 * （`runCliProcess`：超时 / 取消 / stderr 尾部 / stdout 落文件）。刻意只取最终回答：
 * - 不做会话续跑（`resumeWithSession: false`，`decideResume` 一律重派）；
 * - 不解析工具过程 / 流式事件；
 * - 成功口径 = 退出码 0 且最终回答非空。
 *
 * argv 直传、不经过 shell；占位符只做字面替换：
 * - `{prompt}`：任务书；`promptMode:"stdin"` 时不进 argv，整个含它的参数项被丢弃；
 * - `{model}`：本次派单模型；模型为空时，整个含它的参数项被丢弃。
 */
export const CUSTOM_CAPABILITIES: EmployeeCapabilities = {
  artifacts: "taskDir",
  canWriteFiles: true,
  note: "自定义 CLI：只取最终回答",
  resumeWithSession: false,
};

export interface CustomCall {
  spec: CustomEmployeeSpec;
  prompt: string;
  cwd: string;
  timeoutMs: number;
  label: string;
  /** 不传 / 空串 = 不带模型参数（`modelArgs` 整组丢弃）。 */
  model?: string;
  permission?: EmployeePermission;
  signal?: AbortSignal;
}

export interface CustomInvocation {
  args: string[];
  /** 非 null 表示提示走 stdin；argv 里不再重复。 */
  stdin: string | null;
}

/** 纯函数：把定义与本次派单参数翻成 argv / stdin，便于单测。 */
export function buildCustomInvocation(
  spec: CustomEmployeeSpec,
  prompt: string,
  model: string | undefined,
  permission: EmployeePermission | undefined,
): CustomInvocation {
  const pickedModel = model?.trim() ?? "";
  const args: string[] = [];

  for (const raw of spec.args) {
    let item: string | null = raw;
    if (item.includes("{prompt}")) {
      // stdin 模式提示走标准输入，不在 argv 里再放一份。
      if (spec.promptMode === "stdin") item = null;
      else item = item.split("{prompt}").join(prompt);
    }
    if (item !== null && item.includes("{model}")) {
      if (!pickedModel) item = null;
      else item = item.split("{model}").join(pickedModel);
    }
    if (item !== null) args.push(item);
  }

  if (pickedModel) {
    for (const raw of spec.modelArgs ?? []) {
      args.push(raw.split("{model}").join(pickedModel));
    }
  }

  // 权限参数只在命中定义里那一档时追加；未定义 / 未命中一律不加。
  if (permission) {
    const extra = spec.permissions?.[permission];
    if (extra) args.push(...extra);
  }

  return { args, stdin: spec.promptMode === "stdin" ? prompt : null };
}

/**
 * 输出解析：
 * - text：stdout trim 即最终回答；
 * - json：先试最后一个非空行，失败再整段；读 `output.field`，必须是字符串。
 * 成功 = 退出码 0 + 最终回答非空；会话号固定 null（自定义 CLI 不做续接）。
 */
export function interpretCustomOutput(
  spec: CustomEmployeeSpec,
  stdout: string,
  exitCode: number | null,
): CliInterpretation {
  if (spec.output.format === "text") {
    const answer = stdout.trim();
    return customReading(answer, exitCode);
  }

  const field = spec.output.field?.trim() ?? "";
  if (field === "") {
    return { ok: false, sessionId: null, error: "自定义 CLI 输出字段（output.field）为空" };
  }
  const parsed = parseJsonCandidate(stdout);
  if (!parsed.ok) {
    return { ok: false, sessionId: null, error: parsed.error };
  }
  if (!isRecord(parsed.value)) {
    return { ok: false, sessionId: null, error: "自定义 CLI 输出不是 JSON 对象" };
  }
  const value = parsed.value[field];
  if (typeof value !== "string") {
    return {
      ok: false,
      sessionId: null,
      error: `自定义 CLI 输出字段 ${field} 缺失或不是字符串`,
    };
  }
  return customReading(value.trim(), exitCode);
}

function customReading(answer: string, exitCode: number | null): CliInterpretation {
  const ok = exitCode === 0 && answer !== "";
  return {
    ok,
    sessionId: null,
    result: answer,
    error: ok
      ? null
      : exitCode !== 0
        ? `自定义 CLI 退出码 ${exitCode === null ? "null" : exitCode}`
        : "自定义 CLI 输出为空",
  };
}

/** 先按「最后一个非空行」解析（多数 CLI 会先打日志），失败再整段解析。 */
function parseJsonCandidate(
  stdout: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const lines = stdout.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? "";
    if (line === "") continue;
    try {
      return { ok: true, value: JSON.parse(line) };
    } catch {
      break;
    }
  }
  try {
    return { ok: true, value: JSON.parse(stdout.trim()) };
  } catch {
    return {
      ok: false,
      error: "自定义 CLI 输出不是 JSON（最后一个非空行与整段都解析失败）",
    };
  }
}

/** 调一次自定义 CLI；进程级超时 / 取消 / stdout 落文件都走统一底座。 */
export async function runCustom(call: CustomCall): Promise<ExternalCliResult> {
  let launcher: { command: string; prefixArgs: string[] };
  try {
    launcher = resolveCliLauncher(
      call.spec.command,
      process.env,
      call.spec.label || call.spec.id,
    );
  } catch (error) {
    return emptyCliResult({ error: messageOf(error) });
  }

  const invocation = buildCustomInvocation(
    call.spec,
    call.prompt,
    call.model,
    call.permission,
  );
  // stdout 落文件（照豆包 2026-11-23 的写法）：部分 CLI 在 Windows 上接匿名管道会炸。
  const outDir =
    call.spec.stdout === "file"
      ? fs.mkdtempSync(path.join(os.tmpdir(), "custom-cli-out-"))
      : null;
  const stdoutFile = outDir ? path.join(outDir, "stdout.txt") : undefined;
  try {
    const result = await runCliProcess({
      label: call.spec.id,
      command: launcher.command,
      args: [...launcher.prefixArgs, ...invocation.args],
      stdin: invocation.stdin,
      cwd: call.cwd,
      timeoutMs: call.timeoutMs,
      // 外部 CLI 统一活动超时：持续有输出就不会被墙钟误杀。
      idleTimeoutMs: WORKER_IDLE_TIMEOUT_MS,
      maxTimeoutMs: WORKER_MAX_TIMEOUT_MS,
      env: process.env,
      ...(stdoutFile ? { stdoutFile } : {}),
      interpret: (stdout, exitCode) =>
        interpretCustomOutput(call.spec, stdout, exitCode),
      signal: call.signal,
    });
    return {
      ok: result.ok,
      result: result.result,
      sessionId: null,
      isError: result.isError,
      permissionDenials: result.permissionDenials,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      aborted: result.aborted,
      stderrTail: result.stderrTail,
      error: result.error,
    };
  } finally {
    if (outDir) {
      try {
        fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // Windows 上子进程刚退出时目录可能仍被占用；清理失败不影响本次结果。
      }
    }
  }
}

/** 自定义 CLI 作为执行者：产物仍只认任务目录里的 REPORT.md。 */
export function createCustomEmployee(spec: CustomEmployeeSpec): Employee {
  const execute = async (
    task: EmployeeTask,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<EmployeeOutcome> => {
    const profile = resolveProfile(spec.id, task.settings, spec);
    const response = await runCustom({
      spec,
      prompt,
      cwd: task.workDir ?? task.dir,
      timeoutMs: spec.timeoutS ? spec.timeoutS * 1000 : WORKER_TIMEOUT_MS,
      label: path.basename(task.dir),
      model: profile.model,
      permission: profile.permission,
      signal,
    });

    // 非 agent 型 CLI 不一定写 REPORT.md：本次成功且最终回答非空时，用它兜底落一份。
    let reportRaw = readReportFile(task.dir);
    const answer = response.result.trim();
    if (response.ok && answer !== "" && reportRaw === null) {
      try {
        fs.writeFileSync(path.join(task.dir, "REPORT.md"), answer, "utf8");
      } catch {
        // 写不进去也不改判定：reportRaw 仍按 null 回报，上层如实显示报告缺失。
      }
      reportRaw = readReportFile(task.dir);
    }

    return {
      processOk: response.ok,
      exitCode: response.exitCode,
      timedOut: response.timedOut,
      aborted: response.aborted,
      reportRaw,
      stderrTail: response.stderrTail,
      sessionId: null,
      error: response.error,
    };
  };

  return {
    kind: spec.id,
    capabilities: CUSTOM_CAPABILITIES,
    run: (task, signal) => execute(task, readTaskPrompt(task), signal),
    // 能力声明 resumeWithSession=false，dispatch 一律重派；这里保留回答不丢：
    // 重派形态 = 整份 TASK.md + 人的回答（与内置外部 CLI 无会话号时同形）。
    resume: (task, answer, signal) =>
      execute(task, buildResumePrompt(task, answer, null), signal),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
