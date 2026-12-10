/**
 * ACP 雇员实现（2026-12-07 协议型工人 P1）。
 *
 * 与一次性外部 CLI 的区别只有三条：
 * - 过程步骤来自 `session/update`（tool_call / tool_call_update / plan）；
 * - 审批走 `session/request_permission` → `EmployeeTask.onEscalation` → 控制面答复；
 * - 运行中取消走 `session/cancel`，5 秒不退再杀进程树。
 *
 * 步骤映射严格按方案 §6：
 * - `tool_call` 按 toolCallId 缓存；pending / in_progress 发一条 state:"run" 起点
 *   （2026-12-09，同一 id 只发一次），completed / failed 仍等 `tool_call_update`；
 * - `tool_call_update` 在 completed / failed 各落一条终态，detail 只放路径末段 / 命令摘要 /
 *   失败原因，限 120 字；
 * - `plan` 落 type=plan（pending→todo、in_progress→doing、completed→done）；
 * - `agent_thought_chunk` / `agent_message_chunk` 不进步骤；message 文本聚合后作为
 *   REPORT.md 兜底（worker 自己写了就不覆盖）。
 *
 * 日志口径：这里不打印对话内容，也不打印原始错误；错误只回 EmployeeOutcome.error，
 * 由宿主按既有规则处理。
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { acpPermissionTimeoutMs, acpTurnTimeoutMs, resolveProfile } from "../../config.ts";
import type { EmployeeCapabilities } from "../../types.ts";
import type { WorkerEscalation } from "../../escalation-payload.ts";
import { readReportFile } from "../cli.ts";
import { compact, makeStep, stepRunEventsEnabled, toolDetail, type CliStepEvent, type PlanStep } from "../steps.ts";
import { buildResumePrompt, readTaskPrompt } from "../task-prompt.ts";
import type { Employee, EmployeeOutcome, EmployeeTask } from "../index.ts";
import {
  AcpClient,
  promptErrorOf,
  type AcpKillTree,
  type AcpPermissionDecision,
  type AcpPermissionRequest,
  type AcpPromptResult,
  type AcpSessionUpdate,
  type AcpSpawn,
} from "./client.ts";
import {
  PermissionGate,
  registerAcpControl,
  type AcpSessionControl,
} from "./control.ts";
import { resolveAcpLaunch, type AcpLaunchSpec, type AcpTargetKind } from "./targets.ts";

/** ACP 档的能力声明（chancellor 内部类型，不进 shared）。 */
export const ACP_CAPABILITIES: EmployeeCapabilities = {
  artifacts: "taskDir",
  canWriteFiles: true,
  resumeWithSession: true,
  liveSteps: true,
  interactiveCancel: true,
};

export interface AcpEmployeeDeps {
  /** 测试注入：假 spawn（不起真进程）。 */
  spawn?: AcpSpawn;
  /** 测试注入：假杀树。 */
  killTree?: AcpKillTree;
  /** 取消后等 `stopReason=cancelled` 的宽限；默认 5s。 */
  cancelGraceMs?: number;
  /** 正常关闭时等进程退出的宽限；默认 8s。 */
  shutdownGraceMs?: number;
  /** 逐帧调试钩子（探针用；生产不传）。 */
  onFrame?: (direction: "in" | "out", frame: unknown) => void;
}

/** 造一个 ACP 雇员；开关与允许列表在 createEmployee / capabilitiesOf 里判。 */
export function createAcpEmployee(
  kind: AcpTargetKind,
  deps: AcpEmployeeDeps = {},
): Employee {
  const runWithPrompt = (
    task: EmployeeTask,
    prompt: string | undefined,
    resume: { sessionId: string | null; answer: string } | undefined,
    signal?: AbortSignal,
  ): Promise<EmployeeOutcome> =>
    execute(task, kind, prompt, resume, deps, signal);

  return {
    kind,
    capabilities: ACP_CAPABILITIES,
    run: (task, signal) => runWithPrompt(task, undefined, undefined, signal),
    resume: (task, answer, signal) =>
      runWithPrompt(
        task,
        undefined,
        { sessionId: task.sessionId ?? null, answer },
        signal,
      ),
  };
}

async function execute(
  task: EmployeeTask,
  kind: AcpTargetKind,
  initialPrompt: string | undefined,
  resume: { sessionId: string | null; answer: string } | undefined,
  deps: AcpEmployeeDeps,
  signal?: AbortSignal,
): Promise<EmployeeOutcome> {
  if (signal?.aborted) return abortedOutcome();

  const ticketId = task.ticketId?.trim() ?? "";
  const cwd = task.workDir ?? task.dir;
  const profile = resolveProfile(kind, task.settings);

  let launch: AcpLaunchSpec | null = null;
  try {
    launch = resolveAcpLaunch(kind, { bin: profile.bin });
  } catch (error) {
    return errorOutcome(`起 ${kind} ACP 失败：${messageOf(error)}`);
  }
  if (!launch) return errorOutcome(`不支持的 ACP 执行器：${kind}`);

  let prompt =
    initialPrompt ??
    (resume?.sessionId
      ? buildResumePrompt(task, resume.answer, resume.sessionId)
      : readTaskPrompt(task));
  let loadedSessionId: string | null = resume?.sessionId ?? null;
  let notice: string | null = null;
  let messageText = "";
  let failure: string | null = null;
  let timedOut = false;
  let aborted = false;
  let cancelReason: "abort" | "timeout" | null = null;
  let updatesEnabled = false;
  const turnTimeoutMs = acpTurnTimeoutMs();

  const permissionGate = new PermissionGate();
  const mapper = new AcpStepMapper(task.onStep);
  const emit = (step: CliStepEvent): void => task.onStep?.(step);

  let cancelGrace: NodeJS.Timeout | null = null;
  let cancelTurn: (() => void) | null = null;
  const client = new AcpClient({
    launch,
    cwd,
    onUpdate: (update) => {
      if (!updatesEnabled) return;
      const text = messageTextOf(update);
      if (text) messageText += text;
      mapper.handle(update);
    },
    onPermission: (request) =>
      askPermission(task, launch, request, permissionGate, emit),
    ...(deps.spawn ? { spawn: deps.spawn } : {}),
    ...(deps.killTree ? { killTree: deps.killTree } : {}),
    ...(deps.onFrame ? { onFrame: deps.onFrame } : {}),
    ...(deps.shutdownGraceMs !== undefined
      ? { exitGraceMs: deps.shutdownGraceMs }
      : {}),
  });

  const requestCancel = (reason: "abort" | "timeout"): void => {
    if (cancelReason !== null) return;
    cancelReason = reason;
    permissionGate.cancelAll();
    try {
      client.cancel();
    } catch {
      // 进程还没起来 / 已经退出：交给后面的 kill。
    }
    cancelGrace = setTimeout(() => {
      client.kill();
    }, deps.cancelGraceMs ?? 5000);
  };
  cancelTurn = () => requestCancel("abort");

  let watchdog: NodeJS.Timeout | null = null;
  const onAbort = (): void => requestCancel("abort");
  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) requestCancel("abort");
  }

  const control: AcpSessionControl = {
    ticketId,
    deliverAnswer: (allow) => permissionGate.answer(allow),
    cancel: () => cancelTurn?.(),
    hasPendingPermission: () => permissionGate.pending > 0,
  };
  const unregister = ticketId === "" ? () => {} : registerAcpControl(ticketId, control);

  let promptResult: AcpPromptResult | null = null;
  try {
    client.start();
    await client.initialize();

    if (loadedSessionId) {
      if (!launch.supportsLoad) {
        notice = "该执行器不支持 ACP 会话续接，已重派新单，上一段上下文不延续";
        loadedSessionId = null;
        prompt = buildResumePrompt(task, resume?.answer ?? "", null);
      } else {
        try {
          const loaded = await client.loadSession(loadedSessionId, cwd);
          loadedSessionId = loaded.sessionId;
        } catch {
          // Qoder 对 active 会话 load 会 500；不假装续接，改用新会话 + 整份 TASK.md。
          notice = "ACP 会话续接失败，已重派新单，上一段上下文不延续";
          loadedSessionId = null;
          prompt = buildResumePrompt(task, resume?.answer ?? "", null);
        }
      }
    }

    if (!client.session) {
      await client.newSession(cwd);
    }

    // session/load 会先把历史会话当成 session/update 重放一遍；那些不是本轮过程，
    // 也不许混进最终文本。会话建立之前的更新一律忽略。
    updatesEnabled = true;

    watchdog = setTimeout(() => requestCancel("timeout"), turnTimeoutMs);
    promptResult = await client.prompt(prompt);
  } catch (error) {
    failure = messageOf(error);
  } finally {
    if (watchdog !== null) {
      clearTimeout(watchdog);
      watchdog = null;
    }
    if (signal) signal.removeEventListener("abort", onAbort);
    permissionGate.cancelAll();
  }

  if (cancelReason === "abort") {
    aborted = true;
    failure = "已停止";
  } else if (cancelReason === "timeout") {
    timedOut = true;
    failure = `超时（${Math.round(turnTimeoutMs / 1000)}s 未结束）`;
  } else if (promptResult) {
    const stopError = promptErrorOf(promptResult);
    if (stopError) {
      failure = stopError;
    } else if (promptResult.stopReason === "cancelled") {
      failure = "ACP 会话被取消（stopReason=cancelled）";
    } else if (promptResult.stopReason === "unknown") {
      failure = "ACP 没有返回 stopReason";
    }
  }

  unregister();
  if (cancelGrace !== null) {
    clearTimeout(cancelGrace);
    cancelGrace = null;
  }

  try {
    await client.shutdown();
  } catch {
    // shutdown 失败不改变本轮结论；进程退出情况已由 kill / close 覆盖。
  }

  // 最终文本兜底：worker 自己写了 REPORT.md 就不覆盖；只有本轮没有失败才写。
  let reportRaw = readReportFile(task.dir);
  if (reportRaw === null && failure === null && !timedOut && !aborted) {
    const text = messageText.trim();
    if (text !== "") {
      try {
        fs.writeFileSync(path.join(task.dir, "REPORT.md"), text, "utf8");
        reportRaw = text;
      } catch {
        reportRaw = null;
      }
    }
  }

  const processOk = failure === null && !timedOut && !aborted;
  return {
    processOk,
    exitCode: client.exitCode,
    timedOut,
    aborted,
    reportRaw,
    stderrTail: client.stderr,
    sessionId: client.session ?? loadedSessionId,
    error: failure,
    ...(notice ? { notice } : {}),
  };
}

/**
 * 审批桥：ACP permission 请求 → `onEscalation` → 控制面答复。
 *
 * - 用户只看到两个选项：`Allow once` / `Reject`（allow_always 本批不暴露）；
 * - 没有上报通道 → 立即拒绝（fail-closed）；
 * - 超时 → 回 cancelled，并落一条失败状态步骤；
 * - 本轮被取消 → gate 结算成 cancelled，不再落步骤（取消本身已有记录）。
 */
async function askPermission(
  task: EmployeeTask,
  launch: AcpLaunchSpec,
  request: AcpPermissionRequest,
  gate: PermissionGate,
  emit: (step: CliStepEvent) => void,
): Promise<AcpPermissionDecision> {
  if (!task.onEscalation) {
    emit(
      makeStep({
        type: "status",
        name: "approval",
        detail: "没有审批通道（onEscalation 未接线），已拒绝",
        failed: true,
      }),
    );
    return false;
  }

  const toolName = request.toolCall.name?.trim() || "tool";
  const detail =
    toolDetail(request.toolCall.name, request.toolCall.rawInput) ||
    compact(request.toolCall.title ?? "", 120);
  const context = compact(
    `${launch.label} 工具 ${toolName}${
      request.toolCall.kind ? `（${request.toolCall.kind}）` : ""
    }${detail ? `：${detail}` : ""}`,
    2000,
  );
  const question =
    compact(request.toolCall.title ?? "", 500) || `工具 ${toolName} 请求授权`;

  const escalation: WorkerEscalation = {
    escalationId: randomUUID(),
    question,
    context: context || `${launch.label} 请求工具授权`,
    options: ["Allow once", "Reject"],
    urgency: "normal",
  };

  const permissionTimeoutMs = acpPermissionTimeoutMs();
  const waited = gate.wait(permissionTimeoutMs);
  try {
    task.onEscalation(escalation);
  } catch {
    // 上报回调炸了等同于没人能答复：按拒绝结算。
    gate.answer(false);
  }

  const outcome = await waited;
  if (outcome === "timeout") {
    emit(
      makeStep({
        type: "status",
        name: "approval",
        detail: `审批超时（${Math.round(permissionTimeoutMs / 1000)}s），已拒绝`,
        failed: true,
      }),
    );
  }
  if (outcome === "timeout" || outcome === "cancelled") return "cancelled";
  return outcome === "allow";
}

/** session/update → CliStepEvent（§6 口径）。 */
class AcpStepMapper {
  private readonly tools = new Map<string, ToolState>();
  private readonly finished = new Set<string>();
  /** 已发过 state:"run" 的 toolCallId（2026-12-09）：pending 与后续 in_progress 只报一次开始。 */
  private readonly started = new Set<string>();

  constructor(private readonly emit: ((step: CliStepEvent) => void) | undefined) {}

  handle(update: AcpSessionUpdate): void {
    const payload = update.update;
    const kind = payload.sessionUpdate;
    if (kind === "tool_call" || kind === "tool_call_update") {
      this.handleTool(kind, payload);
      return;
    }
    if (kind === "plan") this.handlePlan(payload);
    // agent_thought_chunk / agent_message_chunk 不进步骤（steps.ts 既有口径）；
    // usage_update / config_option_update / available_commands_update / session_info_update 本批忽略。
  }

  private handleTool(
    kind: "tool_call" | "tool_call_update",
    update: Record<string, unknown>,
  ): void {
    const id = stringOf(update.toolCallId) ?? "";
    const existing = id === "" ? undefined : this.tools.get(id);
    const state: ToolState = {
      name: stringOf(update.name) ?? existing?.name ?? "tool",
      title: stringOf(update.title) ?? existing?.title ?? "",
      kind: stringOf(update.kind) ?? existing?.kind ?? "",
      rawInput: update.rawInput !== undefined ? update.rawInput : existing?.rawInput,
    };
    if (id !== "") this.tools.set(id, state);
    const status = stringOf(update.status);

    // 起点上报（2026-12-09）：tool_call 的 pending / in_progress，或首次
    // tool_call_update 的 in_progress 发一条 state:"run"。同一个 toolCallId 只发一次
    // （started）；空 id 无法与终态配对，不发。`session/load` 的回放仍由
    // execute 里的 updatesEnabled 挡在 mapper 之外。
    if (
      id !== "" &&
      stepRunEventsEnabled() &&
      !this.started.has(id) &&
      ((kind === "tool_call" && (status === "pending" || status === "in_progress")) ||
        (kind === "tool_call_update" && status === "in_progress"))
    ) {
      this.started.add(id);
      const detail = successDetailOf(state);
      if (this.emit) {
        this.emit(
          makeStep({
            type: "tool",
            id,
            state: "run",
            name: state.name,
            ...(detail ? { detail } : {}),
          }),
        );
      }
    }

    // tool_call 只缓存；落步骤等 completed / failed。
    if (kind === "tool_call") return;

    if (status !== "completed" && status !== "failed") return;
    if (id !== "" && this.finished.has(id)) return;
    if (id !== "") this.finished.add(id);

    const failed = status === "failed";
    const detail = failed ? failureDetailOf(update, state) : successDetailOf(state);
    if (!this.emit) return;
    this.emit(
      makeStep({
        type: "tool",
        ...(id !== "" ? { id } : {}),
        state: failed ? "failed" : "done",
        name: state.name,
        ...(detail ? { detail } : {}),
        ...(failed ? { failed: true } : {}),
      }),
    );
  }

  private handlePlan(update: Record<string, unknown>): void {
    if (!Array.isArray(update.entries)) return;
    const steps: PlanStep[] = [];
    for (const entry of update.entries) {
      if (!isRecord(entry)) continue;
      const text = compact(entry.content ?? entry.title ?? "", 200);
      if (text === "") continue;
      const rawStatus = stringOf(entry.status);
      const status: PlanStep["status"] =
        rawStatus === "completed" ? "done" : rawStatus === "in_progress" ? "doing" : "todo";
      steps.push({ text, status });
    }
    if (steps.length === 0 || !this.emit) return;
    this.emit(makeStep({ type: "plan", steps }));
  }
}

interface ToolState {
  name: string;
  title: string;
  kind: string;
  rawInput: unknown;
}

function successDetailOf(state: ToolState): string {
  return (
    toolDetail(state.name, state.rawInput) ||
    compact(state.title, 120) ||
    compact(state.kind, 40)
  );
}

function failureDetailOf(update: Record<string, unknown>, state: ToolState): string {
  const rawOutput = isRecord(update.rawOutput) ? update.rawOutput : null;
  const fromRaw =
    stringOf(rawOutput?.error) ??
    stringOf(rawOutput?.message) ??
    stringOf(update.error);
  if (fromRaw) return compact(fromRaw, 120);

  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!isRecord(item)) continue;
      const inner = isRecord(item.content) ? item.content : null;
      const text = stringOf(inner?.text) ?? stringOf(item.text);
      if (text) return compact(text, 120);
    }
  }
  return compact(state.title || "工具失败", 120);
}

/** 只聚合可见的 agent 文本；thought 不进最终文本。 */
function messageTextOf(update: AcpSessionUpdate): string {
  const payload = update.update;
  if (payload.sessionUpdate !== "agent_message_chunk") return "";
  return textOfContent(payload.content);
}

function textOfContent(content: unknown): string {
  if (!isRecord(content)) return "";
  if (content.type !== "text") return "";
  return typeof content.text === "string" ? content.text : "";
}

function abortedOutcome(): EmployeeOutcome {
  return {
    processOk: false,
    exitCode: null,
    timedOut: false,
    aborted: true,
    reportRaw: null,
    stderrTail: "",
    sessionId: null,
    error: "已停止",
  };
}

function errorOutcome(message: string): EmployeeOutcome {
  return {
    processOk: false,
    exitCode: null,
    timedOut: false,
    aborted: false,
    reportRaw: null,
    stderrTail: "",
    sessionId: null,
    error: message,
  };
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
