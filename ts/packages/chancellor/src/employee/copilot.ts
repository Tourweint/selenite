import path from "node:path";
import process from "node:process";
import {
  COPILOT_BIN,
  COPILOT_MODEL,
  COPILOT_PERMISSION,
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
import type { CliStepEvent } from "./steps.ts";
import {
	createToolCallState,
	toolFinishEvents,
	toolInputDetail,
	toolStartEvents,
} from "./claude-stream.ts";
import { emptyCliResult, readReportFile, resolveCliLauncher, runCliProcess } from "./cli.ts";
import type { Employee, EmployeeOutcome, EmployeeTask } from "./index.ts";
import { buildResumePrompt, readTaskPrompt } from "./task-prompt.ts";

/**
 * Copilot CLI 非交互适配器（2026-12-09 一次性执行器）。
 *
 * 实测口径（copilot 1.0.122）：
 * - `copilot [--resume <id>] [--model <m>] <权限参数> -p <提示> --output-format json`；
 *   **提示必须走 `-p` 参数**：`-p -` 会被当成字面提示 `-`，piped stdin 只是上下文
 *   （2026-12-09 真机复验，施工单里「`-p -` 读 stdin」的假设是错的）。
 * - JSONL 事件：`session.start`（`data.sessionId`）、`assistant.message`（`data.content`）、
 *   `result`（顶层 `sessionId` + `exitCode`）；
 * - 权限：`--allow-all` = 全权；`--allow-all-tools --allow-all-paths` = 可改。
 *   非交互模式不能等确认，没有真正的只读档，read 按 edit 处理。
 *
 * 成败不能只看退出码：`result.exitCode` 非 0、`session.error`、没有任何 JSON 事件、
 * 空正文一律判失败。
 */
export const COPILOT_CAPABILITIES: EmployeeCapabilities = {
  artifacts: "taskDir",
  canWriteFiles: true,
  resumeWithSession: true,
};

export interface CopilotCall {
  prompt: string;
  cwd: string;
  model: string;
  permission: EmployeePermission;
  timeoutMs: number;
  label: string;
  resumeSessionId?: string | null;
  /** 命令路径覆盖（2026-12-05）：优先于 env / 默认常量。 */
  bin?: string;
  signal?: AbortSignal;
  /**
   * 流式事件（2026-12-17）：`--output-format json` 本身就是实时 JSONL，
   * 给回调时逐行消费 `tool.execution_start` / `tool.execution_complete`。
   */
  onStep?: (step: CliStepEvent) => void;
}

export interface CopilotInvocation {
  args: string[];
  /** 本适配器不用 stdin；字段保留与其它 CLI 同形。 */
  stdin: string | null;
}

export interface CopilotReading {
  ok: boolean;
  sessionId: string | null;
  text: string;
  error: string | null;
}

/** 权限档 → Copilot 参数；read 不提供，按 edit 处理。 */
export function copilotPermissionArgs(permission: EmployeePermission): string[] {
  return permission === "full"
    ? ["--allow-all"]
    : ["--allow-all-tools", "--allow-all-paths"];
}

/** 纯函数：参数的决定，便于单测。提示走 `-p` 参数（stdin 只是上下文，不能当提示）。 */
export function buildCopilotInvocation(call: CopilotCall): CopilotInvocation {
  const args: string[] = [];
  if (call.resumeSessionId) args.push("--resume", call.resumeSessionId);
  const model = call.model?.trim();
  if (model) args.push("--model", model);
  args.push(...copilotPermissionArgs(call.permission));
  args.push("-p", call.prompt, "--output-format", "json");
  return { args, stdin: null };
}

/**
 * 解析 Copilot `--output-format json` 的 JSONL。
 *
 * 成功 = `result.exitCode === 0`，或见到 `assistant.turn_end` 且没有 `session.error`。
 * `result.exitCode !== 0` / `session.error` / 进程退出码非 0 / 没有 JSON 事件 /
 * 空正文 → 失败。
 */
export function parseCopilotStdout(stdout: string, exitCode: number | null): CopilotReading {
  let sessionId: string | null = null;
  let text = "";
  let sawJson = false;
  let sawResult = false;
  let resultExitCode: number | null = null;
  let sawTurnEnd = false;
  let sessionError: string | null = null;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    sawJson = true;

    const type = typeof event.type === "string" ? event.type : "";
    const data = isRecord(event.data) ? event.data : null;

    if (type === "session.start") {
      sessionId = stringOf(data?.sessionId) ?? sessionId;
      continue;
    }
    if (type === "assistant.message") {
      const content = messageContentOf(data?.content);
      if (content !== null && content.trim() !== "") text = content;
      continue;
    }
    if (type === "assistant.turn_end") {
      sawTurnEnd = true;
      continue;
    }
    if (type === "session.error") {
      sessionError =
        errorMessageOf(data) ?? errorMessageOf(event) ?? "Copilot 报告 session.error";
      continue;
    }
    if (type === "result") {
      sawResult = true;
      sessionId = stringOf(event.sessionId) ?? stringOf(data?.sessionId) ?? sessionId;
      resultExitCode =
        typeof event.exitCode === "number"
          ? event.exitCode
          : typeof data?.exitCode === "number"
            ? data.exitCode
            : resultExitCode;
      continue;
    }
  }

  if (sessionError) return { ok: false, sessionId, text, error: sessionError };
  if (sawResult && resultExitCode !== null && resultExitCode !== 0) {
    return {
      ok: false,
      sessionId,
      text,
      error: `Copilot 退出码 ${resultExitCode}`,
    };
  }
  if (exitCode !== 0) {
    return {
      ok: false,
      sessionId,
      text,
      error: `Copilot 退出码 ${exitCode === null ? "null" : exitCode}`,
    };
  }
  if (!sawJson) {
    return { ok: false, sessionId, text, error: "Copilot 没有返回结果" };
  }
  if (text.trim() === "") {
    return { ok: false, sessionId, text, error: "Copilot 没有返回结果" };
  }
  const completed = resultExitCode === 0 || sawTurnEnd;
  if (!completed) {
    return { ok: false, sessionId, text, error: "Copilot 没有返回结果" };
  }
  return { ok: true, sessionId, text, error: null };
}

/**
 * 把 Copilot `--output-format json` 的一行映射成步骤（2026-12-17）：
 * - `tool.execution_start {toolCallId, toolName, arguments}` → 工具开始（id + run）；
 * - `tool.execution_complete {toolCallId, success}` → 同 id 的 done/failed；
 * - `assistant.tool_call_delta` / `assistant.message` 不另出工具事件，避免重复；
 * - 解析不到开始事件的失败保持旧行为（发 status）。
 */
export function parseCopilotStepLine(
  line: string,
  state = createToolCallState(),
): CliStepEvent[] {
  const event = parseJsonObject(line);
  if (!event) return [];
  const type = typeof event.type === "string" ? event.type : "";
  const data = isRecord(event.data) ? event.data : event;
  const steps: CliStepEvent[] = [];
  if (type === "tool.execution_start") {
    const id = firstString(data.toolCallId, data.callId, data.id, event.toolCallId, event.id);
    const name =
      firstString(data.toolName, data.tool_name, data.name, data.tool, event.toolName, event.name) ||
      "tool";
    const input =
      data.arguments ?? data.args ?? data.input ?? event.arguments ?? event.args ?? event.input;
    steps.push(...toolStartEvents(state, id, name, toolInputDetail(name, input)));
    return steps;
  }
  if (type === "tool.execution_complete") {
    const id = firstString(data.toolCallId, data.callId, data.id, event.toolCallId, event.id);
    const failed =
      data.success === false ||
      data.isError === true ||
      hasErrorValue(data.error) ||
      event.success === false ||
      event.isError === true ||
      hasErrorValue(event.error);
    const name =
      firstString(data.toolName, data.tool_name, data.name, event.toolName, event.name) || "工具";
    steps.push(...toolFinishEvents(state, id, failed, { name }));
  }
  return steps;
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

function hasErrorValue(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === "string") return value.trim() !== "";
  return isRecord(value);
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** 调一次 Copilot；进程级超时与 abort 都走统一底座。 */
export async function runCopilot(call: CopilotCall): Promise<ExternalCliResult> {
  let launcher: { command: string; prefixArgs: string[] };
  try {
    launcher = resolveCliLauncher(call.bin?.trim() || COPILOT_BIN, process.env, "Copilot");
  } catch (error) {
    return emptyCliResult({ error: messageOf(error) });
  }
  const invocation = buildCopilotInvocation(call);
  const onStep = call.onStep;
  const stepState = createToolCallState();
  return runCliProcess({
    label: "copilot",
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
            for (const step of parseCopilotStepLine(line, stepState)) onStep(step);
          },
        }
      : {}),
    interpret: (stdout, exitCode) => {
      const reading = parseCopilotStdout(stdout, exitCode);
      return {
        ok: reading.ok,
        sessionId: reading.sessionId,
        error: reading.error,
        result: reading.text,
      };
    },
  });
}

/** Copilot 作为执行者：产物仍只认任务目录里的 REPORT.md。 */
export function createCopilotEmployee(
  run: (call: CopilotCall) => Promise<ExternalCliResult> = runCopilot,
): Employee {
  const execute = async (
    task: EmployeeTask,
    prompt: string,
    sessionId: string | null,
    signal?: AbortSignal,
  ): Promise<EmployeeOutcome> => {
    const profile = resolveProfile("copilot", task.settings);
    const response = await run({
      prompt,
      cwd: task.workDir ?? task.dir,
      model: profile.model ?? "",
      permission: (profile.permission ?? COPILOT_PERMISSION) as EmployeePermission,
      ...(profile.bin ? { bin: profile.bin } : {}),
      timeoutMs: WORKER_TIMEOUT_MS,
      label: path.basename(task.dir),
      ...(sessionId ? { resumeSessionId: sessionId } : {}),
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
    kind: "copilot",
    capabilities: COPILOT_CAPABILITIES,
    run: (task, signal) => execute(task, readTaskPrompt(task), null, signal),
    resume: (task, answer, signal) => {
      const sessionId = task.sessionId ?? null;
      return execute(task, buildResumePrompt(task, answer, sessionId), sessionId, signal);
    },
  };
}

/** `data.content` 可能是字符串，也可能是 `[{type:"text",text}]`。 */
function messageContentOf(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return null;
  const parts = raw
    .map((part) => {
      if (!isRecord(part)) return "";
      return typeof part.text === "string" ? part.text : "";
    })
    .filter((part) => part !== "");
  return parts.length === 0 ? null : parts.join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function errorMessageOf(value: Record<string, unknown> | null): string | null {
  if (!value) return null;
  const direct = stringOf(value.message);
  if (direct) return direct;
  const error = value.error;
  if (typeof error === "string" && error.trim() !== "") return error.trim();
  if (isRecord(error)) {
    const nested = stringOf(error.message);
    if (nested) return nested;
  }
  return null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
