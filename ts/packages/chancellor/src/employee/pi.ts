import path from "node:path";
import process from "node:process";
import {
  PI_BIN,
  PI_MODEL,
  PI_PERMISSION,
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
 * PI Coding Agent 非交互适配器（2026-12-09 一次性执行器）。
 *
 * 实测口径（pi 0.73.1）：
 * - `pi [--session <id>] [--model <provider/id>] [--tools a,b] -p --mode json`，
 *   提示从 stdin 读；
 * - JSONL 事件：`session`（顶层 `id`）、`message_end`（`message.role=assistant` +
 *   `content[]` 里 `type=text`）、`agent_end`（收尾，带 `messages`）；
 * - 权限：`--tools read,grep,find,ls,edit,write` = 可改；全权不加 `--tools`（默认全开）。
 *   没有真正的只读档，read 按 edit 处理。
 *
 * 成败不能只看退出码：没有 `agent_end`、有 error 事件、空正文一律判失败。
 */
export const PI_CAPABILITIES: EmployeeCapabilities = {
  artifacts: "taskDir",
  canWriteFiles: true,
  resumeWithSession: true,
};

/** 可改档允许的工具清单（不带 shell，避免绕过写入边界）。 */
export const PI_EDIT_TOOLS = "read,grep,find,ls,edit,write";

export interface PiCall {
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
   * 流式事件（2026-12-17）：`--mode json` 本身就是实时 JSONL，
   * 给回调时逐行消费 `tool_execution_start` / `tool_execution_end`。
   */
  onStep?: (step: CliStepEvent) => void;
}

export interface PiInvocation {
  args: string[];
  /** 提示永远走 stdin；argv 里不出现提示。 */
  stdin: string;
}

export interface PiReading {
  ok: boolean;
  sessionId: string | null;
  text: string;
  error: string | null;
}

/** 权限档 → PI 参数；read 不提供，按 edit 处理。 */
export function piPermissionArgs(permission: EmployeePermission): string[] {
  return permission === "full" ? [] : ["--tools", PI_EDIT_TOOLS];
}

/** 纯函数：参数与 stdin 的决定，便于单测。提示永远走 stdin。 */
export function buildPiInvocation(call: PiCall): PiInvocation {
  const args: string[] = [];
  if (call.resumeSessionId) args.push("--session", call.resumeSessionId);
  const model = call.model?.trim();
  if (model) args.push("--model", model);
  args.push(...piPermissionArgs(call.permission));
  args.push("-p", "--mode", "json");
  return { args, stdin: call.prompt };
}

/**
 * 解析 PI `--mode json` 的 JSONL。
 *
 * 成功 = 见到 `agent_end` 且没有 error 事件；退出码非 0 / 有 error 事件 /
 * 没有 `agent_end` / 空正文 → 失败。
 */
export function parsePiStdout(stdout: string, exitCode: number | null): PiReading {
  let sessionId: string | null = null;
  let text = "";
  let sawAgentEnd = false;
  let sawJson = false;
  let errorEvent: string | null = null;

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

    if (type === "session") {
      sessionId = stringOf(event.id) ?? sessionId;
      continue;
    }
    if (type === "message_end") {
      const message = isRecord(event.message) ? event.message : null;
      if (message && message.role === "assistant") {
        const content = assistantTextOf(message.content);
        if (content !== null && content.trim() !== "") text = content;
      }
      continue;
    }
    if (type === "agent_end") {
      sawAgentEnd = true;
      // 兜底：没有可用的 message_end 时，从收尾快照里取最后一条 assistant 正文。
      if (text.trim() === "") {
        const messages = Array.isArray(event.messages) ? event.messages : [];
        for (const item of messages) {
          if (!isRecord(item) || item.role !== "assistant") continue;
          const content = assistantTextOf(item.content);
          if (content !== null && content.trim() !== "") text = content;
        }
      }
      continue;
    }
    if (type === "error") {
      errorEvent = errorMessageOf(event) ?? "PI 报告 error 事件";
      continue;
    }
  }

  if (errorEvent) return { ok: false, sessionId, text, error: errorEvent };
  if (exitCode !== 0) {
    return {
      ok: false,
      sessionId,
      text,
      error: `PI 退出码 ${exitCode === null ? "null" : exitCode}`,
    };
  }
  if (!sawJson) {
    return { ok: false, sessionId, text, error: "PI 没有返回结果" };
  }
  if (!sawAgentEnd) {
    return { ok: false, sessionId, text, error: "PI 没有返回结果" };
  }
  if (text.trim() === "") {
    return { ok: false, sessionId, text, error: "PI 没有返回结果" };
  }
  return { ok: true, sessionId, text, error: null };
}

/**
 * 把 PI `--mode json` 的一行映射成步骤（2026-12-17）：
 * - `tool_execution_start {toolCallId, toolName, args}` → 工具开始（id + run）；
 * - `tool_execution_end {toolCallId, isError}` → 同 id 的 done/failed；
 * - session / message_update / agent_end 等不产生工具事件。
 */
export function parsePiStepLine(
  line: string,
  state = createToolCallState(),
): CliStepEvent[] {
  const event = parseJsonObject(line);
  if (!event) return [];
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "tool_execution_start") {
    const id = firstString(event.toolCallId, event.tool_call_id, event.id);
    const name = firstString(event.toolName, event.tool_name, event.name) || "tool";
    const input = event.args ?? event.arguments ?? event.input;
    return toolStartEvents(state, id, name, toolInputDetail(name, input));
  }
  if (type === "tool_execution_end") {
    const id = firstString(event.toolCallId, event.tool_call_id, event.id);
    const failed = event.isError === true || event.is_error === true;
    const name = firstString(event.toolName, event.tool_name, event.name) || "工具";
    return toolFinishEvents(state, id, failed, { name });
  }
  return [];
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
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

/** 调一次 PI；进程级超时与 abort 都走统一底座。 */
export async function runPi(call: PiCall): Promise<ExternalCliResult> {
  let launcher: { command: string; prefixArgs: string[] };
  try {
    launcher = resolveCliLauncher(call.bin?.trim() || PI_BIN, process.env, "PI");
  } catch (error) {
    return emptyCliResult({ error: messageOf(error) });
  }
  const invocation = buildPiInvocation(call);
  const onStep = call.onStep;
  const stepState = createToolCallState();
  return runCliProcess({
    label: "pi",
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
            for (const step of parsePiStepLine(line, stepState)) onStep(step);
          },
        }
      : {}),
    interpret: (stdout, exitCode) => {
      const reading = parsePiStdout(stdout, exitCode);
      return {
        ok: reading.ok,
        sessionId: reading.sessionId,
        error: reading.error,
        result: reading.text,
      };
    },
  });
}

/** PI 作为执行者：产物仍只认任务目录里的 REPORT.md。 */
export function createPiEmployee(
  run: (call: PiCall) => Promise<ExternalCliResult> = runPi,
): Employee {
  const execute = async (
    task: EmployeeTask,
    prompt: string,
    sessionId: string | null,
    signal?: AbortSignal,
  ): Promise<EmployeeOutcome> => {
    const profile = resolveProfile("pi", task.settings);
    const response = await run({
      prompt,
      cwd: task.workDir ?? task.dir,
      model: profile.model ?? "",
      permission: (profile.permission ?? PI_PERMISSION) as EmployeePermission,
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
    kind: "pi",
    capabilities: PI_CAPABILITIES,
    run: (task, signal) => execute(task, readTaskPrompt(task), null, signal),
    resume: (task, answer, signal) => {
      const sessionId = task.sessionId ?? null;
      return execute(task, buildResumePrompt(task, answer, sessionId), sessionId, signal);
    },
  };
}

/** `content[]` 里只取 `type=text` 的片段；其它类型（工具调用）不进正文。 */
function assistantTextOf(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return null;
  const parts = raw
    .map((part) => {
      if (!isRecord(part)) return "";
      return part.type === "text" && typeof part.text === "string" ? part.text : "";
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

function errorMessageOf(value: Record<string, unknown>): string | null {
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
