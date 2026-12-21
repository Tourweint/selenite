import path from "node:path";
import process from "node:process";
import {
  AMP_BIN,
  AMP_MODEL,
  AMP_PERMISSION,
  WORKER_IDLE_TIMEOUT_MS,
  WORKER_MAX_TIMEOUT_MS,
  WORKER_TIMEOUT_MS,
  resolveProfile,
} from "../config.ts";
import type {
  EmployeeCapabilities,
  EmployeePermission,
  ExternalCliResult,
} from "../types.ts";
import { compact, type CliStepEvent } from "./steps.ts";
import {
	createToolCallState,
	parseClaudeStyleStepLine,
	type ToolCallState,
} from "./claude-stream.ts";
import { emptyCliResult, readReportFile, resolveCliLauncher, runCliProcess } from "./cli.ts";
import type { Employee, EmployeeOutcome, EmployeeTask } from "./index.ts";
import { buildResumePrompt, readTaskPrompt } from "./task-prompt.ts";

/**
 * Amp 非交互适配器（2026-12-09 一次性执行器，不走 ACP）。
 *
 * 已核实口径（2026-12-09）：
 * - 命令：`amp -x [message]`，提示可走参数或 stdin；默认只打印最后一条 assistant 文本。
 * - 续跑：`amp last` / `amp threads continue <id>`；但 **`-x` 的输出不回传 thread id**，
 *   所以这里 `resumeWithSession: false`，续跑按重派处理（不假装续接）。
 * - 模型：`--model provider/name`；留空跟随 Amp 设置。
 * - 权限：Amp 用 settings 的 `amp.dangerouslyAllowAll`，**没有每调用的命令行开关**；
 *   这里不伪造权限参数，permission 只作声明，UI 侧写明「权限跟随 Amp 设置」。
 * - 本机 Amp 未登录 / 未接本地网关，`amp -x` 实测会挂起：本批只做单测与编译，不真跑。
 *
 * 成败口径：退出码 0 且正文（stdout 最后一段非空文本，去 ANSI）非空才算干成；
 * 空输出 / 非零退出码一律失败，不拿"退出码 0"顶替结果。
 */
export const AMP_CAPABILITIES: EmployeeCapabilities = {
  artifacts: "taskDir",
  canWriteFiles: true,
  resumeWithSession: false,
};

export interface AmpCall {
  prompt: string;
  cwd: string;
  timeoutMs: number;
  label: string;
  /** 不传 / 空串 = 不带 `--model`，跟随 Amp 自己的设置。 */
  model?: string;
  /** 仅用于对外声明：Amp 没有每调用的权限开关，这里不转成任何参数。 */
  permission?: EmployeePermission;
  /** 命令路径覆盖（2026-12-05）：优先于 env / 默认常量。 */
  bin?: string;
  signal?: AbortSignal;
  /**
   * 流式事件（2026-12-17）：给回调时加 `--stream-json`（Claude Code 兼容事件流）
   * 并逐行映射 tool_use / tool_result；不给保持旧的 `-x` 纯文本输出。
   */
  onStep?: (step: CliStepEvent) => void;
}

export interface AmpInvocation {
  args: string[];
  /** 提示永远走 stdin：长提示不撞命令行上限，长短统一一条通路。 */
  stdin: string;
}

export interface AmpReading {
  ok: boolean;
  sessionId: string | null;
  text: string;
  error: string | null;
}

/** 纯函数：参数与 stdin 的决定，便于单测。提示永远走 stdin，argv 里不重复。 */
export function buildAmpInvocation(call: AmpCall): AmpInvocation {
  const args: string[] = [];
  const model = call.model?.trim();
  // 有模型才带 `--model`；权限不落参数（跟随 Amp settings，不伪造开关）。
  if (model) args.push("--model", model);
  args.push("-x");
  if (call.onStep) args.push("--stream-json");
  return { args, stdin: call.prompt };
}

/** 去掉 ANSI 颜色 / 光标序列：Amp 的输出可能带终端装饰，正文判定不能被它干扰。 */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007]*\u0007/g, "");
}

/** stdout 最后一段非空文本：按空行切块，从后往前取第一个有内容的块。 */
export function lastTextBlock(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const blocks = normalized.split(/\n[ \t]*\n/);
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = (blocks[index] ?? "").trim();
    if (block !== "") return block;
  }
  return "";
}

/**
 * 解析 Amp stdout：`-x` 只打印最后一条 assistant 文本，所以正文 = 最后一段非空文本。
 * 会话号恒 null（`-x` 不回传 thread id，不许编造一个去假装续接）。
 */
export function parseAmpStdout(stdout: string, exitCode: number | null): AmpReading {
  const text = lastTextBlock(stripAnsi(stdout));
  if (exitCode !== 0) {
    return {
      ok: false,
      sessionId: null,
      text,
      error: `Amp 退出码 ${exitCode === null ? "null" : exitCode}`,
    };
  }
  if (text === "") {
    return { ok: false, sessionId: null, text, error: "Amp 没有返回结果" };
  }
  return { ok: true, sessionId: null, text, error: null };
}

/**
 * 解析 Amp `--stream-json`（Claude Code 兼容事件流，2026-12-17）：
 * 只认 `type=result` 的 result / is_error；会话号仍恒 null（`-x` 不支持续接）。
 * 工具步骤由 `parseAmpStepLine` 逐行消费。
 */
export function parseAmpStreamStdout(stdout: string, exitCode: number | null): AmpReading {
  let sawResult = false;
  let text = "";
  let isError = false;
  let errorMessage: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(event) || event.type !== "result") continue;
    sawResult = true;
    const result = event.result;
    if (typeof result === "string") text = result;
    else if (isRecord(result) && typeof result.content === "string") text = result.content;
    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    isError =
      event.is_error === true || subtype === "error" || subtype.startsWith("error");
    if (isError) {
      const error = event.error;
      const message =
        typeof error === "string"
          ? error
          : isRecord(error) && typeof error.message === "string"
            ? error.message
            : typeof event.message === "string"
              ? event.message
              : text;
      errorMessage = compact(message, 160) || "Amp 报告错误";
    }
  }
  const cleaned = stripAnsi(text).trim();
  if (exitCode !== 0) {
    return {
      ok: false,
      sessionId: null,
      text: cleaned,
      error: `Amp 退出码 ${exitCode === null ? "null" : exitCode}`,
    };
  }
  if (!sawResult) {
    return { ok: false, sessionId: null, text: cleaned, error: "Amp 没有返回结果" };
  }
  if (isError) {
    return {
      ok: false,
      sessionId: null,
      text: cleaned,
      error: errorMessage ?? "Amp 报告错误",
    };
  }
  if (cleaned === "") {
    return { ok: false, sessionId: null, text: cleaned, error: "Amp 没有返回结果" };
  }
  return { ok: true, sessionId: null, text: cleaned, error: null };
}

/** 流式步骤行（Claude 风格 stream-json）：tool_use 发 run，tool_result 收束同 id。 */
export function parseAmpStepLine(
  line: string,
  state: ToolCallState = createToolCallState(),
): CliStepEvent[] {
  return parseClaudeStyleStepLine(line, state);
}

/** 调一次 Amp；进程级超时与 abort 都走统一底座。 */
export async function runAmp(call: AmpCall): Promise<ExternalCliResult> {
  let launcher: { command: string; prefixArgs: string[] };
  try {
    launcher = resolveCliLauncher(call.bin?.trim() || AMP_BIN, process.env, "Amp");
  } catch (error) {
    return emptyCliResult({ error: messageOf(error) });
  }
  const invocation = buildAmpInvocation(call);
  const onStep = call.onStep;
  const stepState = createToolCallState();
  return runCliProcess({
    label: "amp",
    command: launcher.command,
    args: [...launcher.prefixArgs, ...invocation.args],
    stdin: invocation.stdin,
    cwd: call.cwd,
    // 旧的墙钟字段保留给还没迁移的调用方；给了 idleTimeoutMs 后它不参与判定。
    timeoutMs: call.timeoutMs,
    idleTimeoutMs: WORKER_IDLE_TIMEOUT_MS,
    maxTimeoutMs: WORKER_MAX_TIMEOUT_MS,
    signal: call.signal,
    ...(onStep
      ? {
          onLine: (line: string) => {
            for (const step of parseAmpStepLine(line, stepState)) onStep(step);
          },
        }
      : {}),
    interpret: (stdout, exitCode) => {
      const reading = onStep
        ? parseAmpStreamStdout(stdout, exitCode)
        : parseAmpStdout(stdout, exitCode);
      return {
        ok: reading.ok,
        sessionId: reading.sessionId,
        error: reading.error,
        result: reading.text,
      };
    },
  });
}

/**
 * Amp 作为执行者：产物仍只认任务目录里的 REPORT.md。
 *
 * 续跑：`-x` 不带会话号，能力字段声明 `resumeWithSession: false`，dispatch 一律
 * 判重派。`resume` 因此**只走重派形态**（整份 TASK.md + 人的回答），不传会话号、
 * 也不假装接上上一段——但人的回答必须递过去，不能静默丢上下文。
 */
export function createAmpEmployee(
  run: (call: AmpCall) => Promise<ExternalCliResult> = runAmp,
): Employee {
  const execute = async (
    task: EmployeeTask,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<EmployeeOutcome> => {
    const profile = resolveProfile("amp", task.settings);
    const response = await run({
      prompt,
      cwd: task.workDir ?? task.dir,
      model: profile.model ?? AMP_MODEL,
      permission: (profile.permission ?? AMP_PERMISSION) as EmployeePermission,
      ...(profile.bin ? { bin: profile.bin } : {}),
      timeoutMs: WORKER_TIMEOUT_MS,
      label: path.basename(task.dir),
      ...(task.onStep ? { onStep: task.onStep } : {}),
      signal,
    });
    return {
      processOk: response.ok,
      exitCode: response.exitCode,
      timedOut: response.timedOut,
      aborted: response.aborted,
      reportRaw: readReportFile(task.dir),
      stderrTail: response.stderrTail,
      sessionId: response.sessionId,
      error: response.error,
    };
  };

  return {
    kind: "amp",
    capabilities: AMP_CAPABILITIES,
    run: (task, signal) => execute(task, readTaskPrompt(task), signal),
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
