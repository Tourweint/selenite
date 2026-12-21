import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  assertMcpConfigured,
  DELEGATION_RESUME_POLICY,
  EMPLOYEE,
  externalReportSynthEnabled,
  MAX_TASKS_DEFAULT,
  orchestrationEnabled,
  resolveProfile,
} from "./config.ts";
import {
  decideResume,
  isExternalCli,
  isWorkerReportMessage,
  parseWorkerReport,
  readSessionId,
  taskDirName,
} from "./dispatch.ts";
import {
  synthesizedReportMessageOf,
  synthesizedTerminalReportBodyOf,
} from "./terminal-report.ts";
import { assertPhoneConfigured } from "./employee/index.ts";
import { formatStatsLine, mergeToolStats, stepLineOf } from "./employee/steps.ts";
import type { CliStepEvent, ToolStats } from "./employee/steps.ts";
import { intake } from "./intake.ts";
import { listManagers } from "./manager/registry.ts";
import { acquireAdmission, type AdmissionLease } from "./admission.ts";
import { classifyRunFailure, failureIsRetryable } from "./failure-class.ts";
import { isPidAlive, releaseStaleLeases } from "./lease.ts";
import { resolveRequestTasks } from "./plan.ts";
import {
  renderAbortedLine,
  renderAttentionLine,
  renderDroppedLine,
  renderDryLine,
  renderErrorLine,
  renderIdleLine,
  renderPlanFailureLine,
  renderResultLine,
  sanitizeLine,
} from "./report.ts";
import { classifyRun, decideOutcome, runReason } from "./stage.ts";
import { runScheduledTasks, runSingleTask } from "./scheduler.ts";
import { readJson, readText, Store, writeJson, type TicketProgress } from "./store.ts";
import { POOL_TOOL_NAMES } from "./work-task-profile.ts";
import { addBillUsage, computeSpent, emptyRoundUsage, type RoundUsage } from "./spent.ts";
import { BUILTIN_EMPLOYEE_KINDS } from "./types.ts";
import type {
  ChancellorEvent,
  ChancellorOptions,
  ChancellorRequest,
  ChancellorTaskResult,
  CustomEmployeeSpec,
  EmployeePermission,
  EventSink,
  PlannedTask,
  PlannedTaskInfo,
  ProjectRef,
  ProjectRootRef,
  Task,
  TaskIsolation,
  TaskRun,
  TaskStatus,
  Ticket,
  TicketOutcomeStatus,
  TicketResult,
  TicketStage,
  TicketStatus,
  WorkerAttention,
  WorkerKind,
  WorkerProfileSnapshot,
} from "./types.ts";

export type {
  ChancellorEvent,
  ChancellorOptions,
  ChancellorRequest,
  ChancellorTaskResult,
  PlannedTaskInfo,
  TicketResult,
} from "./types.ts";

export type { PhoneResult, PhoneTask, PhoneTransport } from "./employee/index.ts";
export {
  createPhoneEmployee,
  PhoneTaskTimeoutError,
  registerPhoneTransport,
} from "./employee/index.ts";

// 内部质检（拆单 / 验收 / 目标核对）的模型注入缝（2026-11-16）：
// 宿主启动时注入核心模型调用；不注入 = 回 Qoder（standalone / 旧测试）。
export { setInternalAsk, type InternalAsk } from "./internal.ts";

import {
  clearInflight,
  inflightPath,
  readInflight,
  startInflight,
  type InflightRecord,
} from "./inflight.ts";

/**
 * 事件 → 落盘的进度字段（2026-11-04）：最近动作就是事件里那句话，
 * 「等哪个文件」只在 task-waiting 时写，其它事件一律清掉（任务已经继续跑了）。
 * 只是展示用的近况，落盘由 Store.saveTicketProgress 节流。
 */
function progressOfEvent(event: ChancellorEvent): TicketProgress {
  const action = sanitizeLine(
    event.message?.trim() ||
      (event.slug
        ? `${event.type === "task-done" ? "完成" : "进行"}：${event.slug}`
        : ""),
    120,
  );
  return {
    ...(action !== "" ? { action } : {}),
    waitingOn: event.type === "task-waiting" ? (event.waitingOn ?? action) : null,
    heartbeat: new Date().toISOString(),
  };
}

/**
 * chancellor 的唯一入口。纯库：不含 CLI 副作用，进度只走 onEvent。
 * line 是唯一给人看的一句话。
 */
export async function runChancellor(
  req: ChancellorRequest,
  opts: ChancellorOptions = {},
): Promise<TicketResult> {
  const resumeTicketId =
    typeof req.resumeTicketId === "string" ? req.resumeTicketId.trim() : "";
  if (resumeTicketId !== "") return resumeTicket(req, resumeTicketId, opts);
  const wakeTicketId =
    typeof req.wakeTicketId === "string" ? req.wakeTicketId.trim() : "";
  if (wakeTicketId !== "") return wakeTicket(req, wakeTicketId, opts);

  const requirement = typeof req.requirement === "string" ? req.requirement.trim() : "";
  if (!requirement) {
    throw new Error("requirement 不能为空（续跑请提供 resumeTicketId + answer）");
  }
  // 2026-11-16 多 CLI：派单可以点名 worker；不点名就按全局 CHANCELLOR_EMPLOYEE。
  // 2026-12-05：自定义 CLI 的 id 只要匹配请求里的定义同样放行（只有 custom 命中才放行）。
  const employee = workerKindOf(req.employee, req.customEmployee) ?? EMPLOYEE;
  // 模型 / 权限按「显式请求 > 该 CLI 的 env 缺省」合并；建单时快照进 ticket.options。
  const employeeProfile = resolveProfile(employee, req.employeeProfile, req.customEmployee);
  const storedProfile =
    employeeProfile.model ||
    employeeProfile.permission ||
    employeeProfile.bin ||
    employeeProfile.providerId
      ? employeeProfile
      : undefined;
  // 配置不全必须在收单前报错；静默退回原生会让人以为活派到手机上了。
  if (employee === "mcp") assertMcpConfigured();
  if (employee === "phone") assertPhoneConfigured();

  const maxTasks = clamp(req.maxTasks ?? MAX_TASKS_DEFAULT, 1, 5);
  const dry = req.dry === true;
  const workRoot = path.resolve(
    req.workRoot && req.workRoot.trim() !== ""
      ? req.workRoot
      : path.join(process.cwd(), "runs"),
  );

  const store = new Store(workRoot);
  // 主路径从建库到返回的每个出口都要关 sqlite 句柄（2026-12-14）：
  // 幂等命中 / 拒单 / 依赖阻塞 / 正常 / 抛错都走这个 finally。
  // 不关 = Windows 上每派一单泄漏一个句柄，临时目录删不掉（EPERM）。
  try {
  const notify: EventSink = opts.onEvent ?? (() => {});
  const signal = opts.signal;
  const idempotencyKey =
    typeof req.idempotencyKey === "string" ? req.idempotencyKey.trim() : "";

  if (idempotencyKey !== "") {
    const existingId = store.ticketIdByIdempotencyKey(idempotencyKey);
    const existing = existingId
      ? readJson<Ticket>(path.join(store.ticketDir(existingId), "ticket.json"))
      : null;
    if (existing) {
      const result = resultFromExistingTicket(store, existing);
      if (opts.onEvent) {
        opts.onEvent({ type: "finished", ticketId: existing.id, message: result.line });
      }
      return result;
    }
    // 索引和明文都没有：这是该 key 第一次收单。
  }

  // 2026-12-05 C2-2：分管已删除。domain 只作标签落在票上（ticket.options.domain），
  // 不建领域、不起 manager、不参与路由。
  const domain = typeof req.domain === "string" ? req.domain.trim() : "";
  // 项目由总管校验并下发；这里只做形状收敛，不猜路径。
  const project = normalizeProject(req.project);
  // 命名工人模板（2026-12-11）：宿主已解析；这里只按 7 件白名单收敛工具名。
  const workerProfile = normalizeWorkerProfileSnapshot(req.workerProfile);

  const ticket = intake(
    store,
    requirement,
    {
      dry,
      maxTasks,
      workRoot,
      ...(domain !== "" ? { domain } : {}),
      ...(project ? { project } : {}),
      ...(storedProfile ? { employeeProfile: storedProfile } : {}),
      // 自定义 CLI 执行器快照（2026-12-05）：整份定义随票落盘，续跑 / 崩溃恢复不读当前配置。
      ...(req.customEmployee ? { customEmployee: req.customEmployee } : {}),
      // 派给谁（2026-11-30）：只落盘给人看，不参与路由；不传 = 旧 ticket 形状。
      ...(req.worker && typeof req.worker.kind === "string" && req.worker.kind.trim() !== ""
        ? {
            worker: {
              kind: req.worker.kind.trim(),
              label:
                typeof req.worker.label === "string" && req.worker.label.trim() !== ""
                  ? req.worker.label.trim()
                  : req.worker.kind.trim(),
              ...(typeof req.worker.model === "string" && req.worker.model.trim() !== ""
                ? { model: req.worker.model.trim() }
                : {}),
              ...(ticketPermissionOf(req.worker.permission)
                ? { permission: ticketPermissionOf(req.worker.permission) }
                : {}),
            },
          }
        : {}),
      // 工作目录（2026-11-17）：宿主已校验；空串 / 非字符串一律当没传，旧 ticket 形状不变
      ...(typeof req.workDir === "string" && req.workDir.trim() !== ""
        ? { workDir: req.workDir.trim() }
        : {}),
      // 按单隔离（2026-11-23）：auto / 不传不落键，跟随全局 CHANCELLOR_TASK_ISOLATION。
      ...(ticketIsolationOf(req.isolation)
        ? { isolation: ticketIsolationOf(req.isolation) }
        : {}),
      ...(workerProfile ? { workerProfile } : {}),
    },
    employee,
    idempotencyKey || undefined,
    typeof req.parentTicketId === "string" && req.parentTicketId.trim() !== ""
      ? req.parentTicketId.trim()
      : undefined,
    // 宿主对话标识只透传：原样落盘，不解析、不参与路由（2026-11-05 跨仓契约）。
    typeof req.originConversationId === "string" && req.originConversationId.trim() !== ""
      ? req.originConversationId.trim()
      : undefined,
    // 计划附件（2026-11-09 §2）：宿主已校验；空数组不落键，旧 ticket 形状不变。
    Array.isArray(req.steps) && req.steps.length > 0 ? req.steps : undefined,
    // 预分配单号（2026-11-22 前端直派任务）：宿主先建专线再落单。
    typeof req.ticketId === "string" && req.ticketId.trim() !== ""
      ? req.ticketId.trim()
      : undefined,
    // E 批 O1/O2：编排字段只在新字段出现时落盘；老调用方 ticket 形状一字不变。
    typeof req.groupId === "string" && req.groupId.trim() !== ""
      ? req.groupId.trim()
      : undefined,
    Array.isArray(req.dependsOn) && req.dependsOn.length > 0 ? req.dependsOn : undefined,
    req.budgetJson,
  );
  // 进行中标记：进程被杀后靠它判断这张单断在哪一步；dry 单不派活、已终态的幂等命中也不记。
  if (!dry && !FINAL_TICKET_STATUSES.has(ticket.status)) {
    startInflight(store.ticketDir(ticket.id), ticket.id);
  }
  // 事件出口统一在这里接一层：先落进度，再照原样推给宿主。
  const emit: EventSink = (event) => {
    store.saveTicketProgress(ticket, progressOfEvent(event));
    notify(event);
  };
  const emitFor = (
    type: ChancellorEvent["type"],
    extra: { seq?: number; slug?: string; message?: string; total?: number } = {},
  ): void => {
    emit({ type, ticketId: ticket.id, ...extra });
  };

  // 单号必须在第一个 await 之前同步发出：宿主 startDelegation 的 launch 靠同步段拿到
  // ticketId（「立即受理」），否则 delegate 工具会先返回空单号。排队 / 拒绝都是之后的事。
  emitFor("ticket", { message: "收单，开始拆单" });

  // ticket 准入闸（2026-11-22 M1b）：intake 之后、拆单之前。
  // dry 不派活，也不该占名额；单号已经发出，排队 / 拒绝都能立刻回报宿主。
  let admission: AdmissionLease | null = null;
  if (!dry) {
    admission = await acquireAdmission({
      priority: req.priority ?? 5,
      ...(signal ? { signal } : {}),
      onWait: (info) =>
        emitFor("ticket", { message: `排队中：前面 ${Math.max(0, info.position - 1)} 单` }),
    });
    if (!admission.granted) {
      if (admission.reason === "queue_full") {
        // 队列满是业务拒绝：明确失败，别让单子停在 received 里等一个不会来的槽。
        ticket.stage = "failed";
        store.setTicketStatus(ticket, "failed", "排队已满，稍后再试");
        const line = "排队已满，稍后再试";
        emitFor("finished", { message: line });
        return { ticketId: ticket.id, status: "failed", line, tasks: [] };
      }
      // 排队中被取消：setTicketStatus 到终态会顺手清 inflight，不留僵尸在跑。
      ticket.stage = "aborted";
      store.setTicketStatus(ticket, "aborted", "已停止");
      const line = renderAbortedLine(0);
      emitFor("finished", { message: line });
      return { ticketId: ticket.id, status: "aborted", line, tasks: [] };
    }
  }

  try {
  // E 批 O1：依赖未满足的票不进 runRound，落 received + blockedReason="deps" 直接返回。
  // 开关关掉时（req.groupId / dependsOn 为空）这段整个跳过 = 旧行为（子票立刻跑）。
  if (ticket.blockedReason === "deps") {
    store.setTicketStatus(ticket, "received");
    const line = `等待依赖：${(ticket.dependsOn ?? []).join("、") || "兄弟票"}`;
    emitFor("finished", { message: line });
    return { ticketId: ticket.id, status: "idle", line, tasks: [] };
  }
  const ticketDir = store.ticketDir(ticket.id);
  const roundUsage = emptyRoundUsage();

  /** 一轮 = 拆单 → 执行 → 收口（2026-11-19 起没有验收 / 返工）。 */
  const runRound = async (roundRequirement: string): Promise<TicketResult> => {
    store.setTicketStatus(ticket, "planning");
    // 2026-11-23 调度简化：不再有拆单器。调用方（总管）直接给 tasks；
    // 没给（前端直派 / 手机 / 远端设备）退化成整单一个任务。修复轮不再重拆。
    const resolved = resolveRequestTasks({
      raw: req.tasks,
      maxTasks,
      requirement: roundRequirement,
      ...(ticket.steps ? { steps: ticket.steps } : {}),
      employee,
    });
    const planResult = resolved.ok
      ? {
          ok: true as const,
          tasks: resolved.tasks,
          droppedDeps: resolved.droppedDeps,
          attempts: [],
          error: null,
          raw: "",
          source: resolved.source,
        }
      : {
          ok: false as const,
          tasks: [],
          droppedDeps: [],
          attempts: [],
          error: resolved.error,
          raw: "",
          source: "dispatcher" as const,
        };
    writeJson(path.join(ticketDir, "plan.json"), {
      ticket: ticket.id,
      employee,
      ok: planResult.ok,
      tasks: planResult.tasks,
      droppedDeps: planResult.droppedDeps,
      error: planResult.error,
      attempts: planResult.attempts,
      source: planResult.source,
      created_at: new Date().toISOString(),
    });

    if (!planResult.ok) {
      if (signal?.aborted) {
        ticket.stage = "aborted";
        store.setTicketStatus(ticket, "aborted", "已停止");
        const line = renderAbortedLine(0);
        emitFor("finished", { message: line });
        return { ticketId: ticket.id, status: "aborted", line, tasks: [] };
      }
      ticket.stage = "person/blocked";
      store.setTicketStatus(ticket, "needs_you", planResult.error);
      const line = renderPlanFailureLine(ticket.id, planResult.error ?? "拆单失败");
      emitFor("planned", { message: planResult.error ?? "拆单失败" });
      emitFor("finished", { message: line });
      return { ticketId: ticket.id, status: "needs_you", line, tasks: [] };
    }

    const taskRows: Task[] = planResult.tasks.map((task, index) => {
      const seq = index + 1;
      return {
        ticket_id: ticket.id,
        seq,
        slug: task.slug,
        title: task.title,
        dir: taskDirName(seq, task.slug),
        status: "pending",
        employee,
        updated_at: new Date().toISOString(),
      };
    });
    for (const row of taskRows) store.saveTask(row);
    emitFor("planned", {
      total: planResult.tasks.length,
      message: `拆出 ${planResult.tasks.length} 个任务：${planResult.tasks
        .map((task) => task.slug)
        .join("、")}`,
    });

    if (dry) {
      store.setTicketStatus(ticket, "planned");
      const line = renderDryLine(planResult.tasks.map((task) => task.title));
      const plannedTasks: PlannedTaskInfo[] = planResult.tasks.map((task, index) => ({
        seq: index + 1,
        slug: task.slug,
        title: task.title,
        done_when: task.done_when,
        dependsOn: task.dependsOn,
      }));
      emitFor("finished", { message: line });
      return { ticketId: ticket.id, status: "done", line, tasks: [], plannedTasks };
    }

    store.setTicketStatus(ticket, "dispatching");
    // 工人回话 / 外部终态合成共用同一个事件口（2026-12-12 F 第 3 档）：
    // `workerReported` 只用于票级去重——已有 reply(report) 就不再合成第二条。
    let workerReported = false;
    const forwardAgentMessage = (agentMessage: unknown): void => {
      if (isWorkerReportMessage(agentMessage)) workerReported = true;
      emit({ type: "agent_message", ticketId: ticket.id, agentMessage });
    };
    const scheduled = await runScheduledTasks({
      ticket,
      store,
      tasks: planResult.tasks,
      rows: taskRows,
      project,
      signal,
      employeeKind: employee,
      ...(storedProfile ? { employeeProfile: storedProfile } : {}),
      ...(req.inputAuthor ? { inputAuthor: req.inputAuthor } : {}),
      // 按单隔离（2026-11-23）：建单快照优先；缺省 = scheduler 里的全局缺省。
      ...(ticket.options.isolation ? { isolation: ticket.options.isolation } : {}),
      emit: (event) => emit({ ...event, ticketId: ticket.id }),
      // 决策上报（2026-11-19 批2）：worker 跑动中的 escalation 原样包成事件推给宿主；
      // 路由 / 限流 / 答复都在宿主侧，chancellor 只透传。
      onEscalation: (escalation) =>
        emit({
          type: "escalation",
          ticketId: ticket.id,
          escalation,
        }),
      // 工人回话（2026-12-08 P2-A）：池 / host 的 reply 消息原样上送，宿主决定落点。
      onAgentMessage: forwardAgentMessage,
      // 任务账单（2026-12-20）：池 / host 的用量与工具调用原样上送，宿主落库；
      // 同时在本轮累加，供 finishRuns 写正确的 spentJson（真实 usage 优先）。
      onBill: (bill) => {
        addBillUsage(roundUsage, bill);
        emit({ type: "bill", ticketId: ticket.id, bill });
      },
      // 流式步骤（2026-11-23）：只进任务事件 / 任务中心，不拼进任何模型上下文。
      onStep: (seq, slug, step: CliStepEvent) =>
        emit({
          type: "step",
          ticketId: ticket.id,
          seq,
          slug,
          message: stepLineOf(step),
          step,
        }),
    });

    return await finishRuns({
      ticket,
      store,
      taskRows,
      runs: scheduled.runs,
      emitFor,
      signal,
      onAgentMessage: forwardAgentMessage,
      hasWorkerReport: () => workerReported,
      roundUsage,
    });
  };

  try {
    return await runRound(requirement);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      ticket.stage = "failed";
      store.setTicketStatus(ticket, "failed", message);
    } catch {
      /* 记录失败不能覆盖原始错误 */
    }
    const line = renderErrorLine(ticket.id, message);
    emitFor("finished", { message: line });
    return { ticketId: ticket.id, status: "failed", line, tasks: [] };
  }
  } finally {
    // 所有 return（含 runRound 的 catch）都经过这里，名额不会漏还。
    admission?.release();
  }
  } finally {
    // admission 的内层 finally 先执行；这里再关库。Store.close 幂等（内部 db 置空），
    // 与 recovery / wake 路径的 finally 一致，重复调用不会抛。
    store.close();
  }
}


interface FinishRunsContext {
  ticket: Ticket;
  store: Store;
  taskRows: Task[];
  runs: TaskRun[];
  emitFor: (
    type: ChancellorEvent["type"],
    extra?: { seq?: number; slug?: string; message?: string; total?: number },
  ) => void;
  signal?: AbortSignal;
  /**
   * 工人回话事件口（与 scheduler 用的是同一个回调）：外部运行时终态合成也走这里，
   * 主链路不需要为 external 另写一条镜像（2026-12-12 F 第 3 档）。
   * 不传（崩溃恢复等没有宿主连接的路径）= 不合成。
   */
  onAgentMessage?: (message: unknown) => void;
  /**
   * 本轮是否已经有工人 `reply(report)`：有就不再合成终态，避免会话里两条 report
   * （2026-12-11 的 reusedReport 口径在票级提前判断一次，省一次事件）。
   */
  hasWorkerReport?: () => boolean;
  /** E 批 O2（2026-12-20）：本轮 bill 累加（真实 token / 工具调用）；缺省回落工具事件近似。 */
  roundUsage?: RoundUsage;
}

/**
 * 外部运行时（外部 CLI / ACP / 自定义一次性 CLI）才做终态合成。
 * pool / host / mcp / phone 的展示路径不在这一档里改。
 */
function isExternalRuntime(ticket: Ticket, kind: string): boolean {
  if (isExternalCli(kind as WorkerKind)) return true;
  const custom = ticket.options.customEmployee;
  return custom !== undefined && custom.id === kind;
}

/**
 * 票级终态合成一条 report（2026-12-12 F 第 3 档）。
 *
 * 只在**整张票**的终态调用一次：retry 的中间 attempt、多 task 的中间结果都不会
 * 各自造一条；正文取最终 runs 的 `REPORT.md` / 最终输出（多 task 按 seq 分段）。
 * 事件走 `onAgentMessage` → `agent_message` → owner + task，与工人 `reply` 同一条
 * 投影链；`synthesized: true` 由写入端放进 `agent.message.data`。
 */
function maybeSynthesizeExternalReport(
  ctx: FinishRunsContext,
  ticket: Ticket,
  runs: readonly TaskRun[],
): void {
  if (!ctx.onAgentMessage) return;
  if (!externalReportSynthEnabled()) return;
  if (ctx.hasWorkerReport?.() === true) return;
  if (runs.length === 0) return;
  if (!runs.every((run) => isExternalRuntime(ticket, run.employee))) return;
  const body = synthesizedTerminalReportBodyOf(runs);
  if (body === null) return;
  try {
    ctx.onAgentMessage(synthesizedReportMessageOf({ ticketId: ticket.id, body }));
  } catch {
    // 消息是旁路：合成 / 派发失败不改变票的结算结论；不打正文。
    console.warn(
      `[delegate] 外部终态合成消息发送失败（不影响结算） ticket=${ticket.id.slice(0, 12)}`,
    );
  }
}


/**
 * 派活之后的统一收口（2026-11-19 删掉验收层）：
 * 任务终态只认执行事实（classifyRun），不再有验收 / 返工 / 裁判 / 目标核对。
 */
async function finishRuns(ctx: FinishRunsContext): Promise<TicketResult> {
  const { ticket, store, taskRows, runs, emitFor, signal, roundUsage } = ctx;
  // 失败分类（2026-11-22 M3）：每个 run 都填一份，供任务中心 / 后续重试看。
  // 成功执行是 unknown（"unknown" 兼作「没认出发败因」），不新增对外状态。
  for (const run of runs) run.failureClass = classifyRunFailure(run);
  const aborted = signal?.aborted === true || runs.some((run) => run.aborted);
  const decision = aborted ? { kind: "aborted" as const } : decideOutcome(runs);

  for (const row of taskRows) {
    row.status = taskRowStatusOf(runs.find((item) => item.seq === row.seq));
    row.updated_at = new Date().toISOString();
    store.saveTask(row);
  }

  const resultTasks: ChancellorTaskResult[] = taskRows.map((row) => {
    const run = runs.find((item) => item.seq === row.seq);
    return {
      status: taskResultStatusOf(run),
      dir: path.join(store.ticketDir(ticket.id), row.dir),
      ...(run?.report?.attention ? { attention: run.report.attention } : {}),
    };
  });
  const ticketAttention = resultTasks.find((item) => item.attention)?.attention;
  // 终止回执（2026-11-23）：把失败/中止的结构化信息交给派活人，不再只有一句话。
  const timedOut = runs.some((run) => run.timedOut);
  const failedRun = runs.find((run) => classifyRun(run) === "failed") ??
    runs.find((run) => run.failureClass && run.failureClass !== "unknown");
  const failureClass = failedRun?.failureClass ?? "unknown";
  const failure = aborted
    ? {
        class: "aborted",
        retryable: false,
        canceled: true,
        ...(timedOut ? { timedOut: true } : {}),
      }
    : failedRun
      ? {
          class: failureClass,
          retryable: failureIsRetryable(failureClass),
          ...(timedOut ? { timedOut: true } : {}),
        }
      : undefined;

  if (decision.kind === "aborted") {
    ticket.stage = "aborted";
    store.setTicketStatus(ticket, "aborted", "已停止");
    const line = renderAbortedLine(resultTasks.filter((task) => task.status === "passed").length);
    emitFor("finished", { message: line });
    return {
      ticketId: ticket.id,
      status: "aborted",
      line,
      tasks: resultTasks,
      ...(ticketAttention ? { attention: ticketAttention } : {}),
      ...(failure ? { failure } : {}),
    };
  }

  let status: TicketOutcomeStatus;
  let stage: TicketStage;
  let line: string;
  let error: string | null;

  if (decision.kind === "failed") {
    status = "failed";
    stage = "failed";
    line = renderResultLine({ total: runs.length, runs });
    error = decision.runs[0] ? runReason(decision.runs[0]) : "有 task 失败";
  } else if (decision.kind === "needs_you") {
    status = "needs_you";
    stage = decision.stage;
    if (decision.stage === "person/answer") {
      line = renderAttentionLine(decision.runs);
      error = ticketAttention
        ? `需要你（${ticketAttention.kind}）：${ticketAttention.question}`
        : "有 task 在等人回话";
    } else {
      line = renderResultLine({ total: runs.length, runs });
      error = decision.runs[0] ? runReason(decision.runs[0]) : "有 task 卡住了";
    }
  } else if (decision.kind === "idle") {
    status = "idle";
    stage = "idle";
    line = renderIdleLine(decision.runs);
    error = `等下一个触发：${decision.runs
      .map((run) => run.report?.summary ?? "等下一个触发")
      .join("；")}`;
  } else {
    status = "done";
    stage = "done";
    const allDropped = runs.every((run) => classifyRun(run) === "dropped");
    line = allDropped
      ? renderDroppedLine(runs)
      : renderResultLine({ total: runs.length, runs });
    error = null;
  }

  // 过程统计（2026-11-23 流式事件 D1）：结果回写最多加一行，例如
  // 「（过程：读了 3 个文件、跑了 1 条命令、改了 2 个文件；1 次失败）」。
  // 只统计工具事件，不含任何结果全文；没采集到事件就不加。
  if (status !== "idle") {
    const statsLine = formatStatsLine(
      mergeToolStats(
        runs
          .map((run) => run.toolStats)
          .filter((stats): stats is ToolStats => stats !== undefined),
      ),
    );
    if (statsLine) line = `${line}${statsLine}`;
  }

  ticket.stage = stage;
  // E 批 O2：真实结算路径写 spentJson（token / 时长 / 工具调用数）。
  // 开关关着时完全跳过——不读也不写新列，逐字节回到改动前。
  // 2026-12-20 缺陷修复：minutes 用时间戳区间直接算（不每轮累加）；tokens 优先用
  // 执行器 bill.usage 的真实值，没有 usage 的路径才回落工具事件数近似。
  if (orchestrationEnabled() && (ticket.groupId || ticket.dependsOn || ticket.budgetJson)) {
    const merged = mergeToolStats(
      runs
        .map((run) => run.toolStats)
        .filter((stats): stats is ToolStats => stats !== undefined),
    );
    ticket.spentJson = computeSpent(ticket, roundUsage ?? emptyRoundUsage(), merged.total);
    // 超预算只记事件（emitEvent 在 apps 层，这里只落到数据 + 汇报行），动作由宿主钩子执行。
    // 见 orchestrate.checkBudget / onTicketTerminal。
    if (ticket.budgetJson) {
      const b = ticket.budgetJson;
      const s = ticket.spentJson;
      if (
        s.tokens > b.maxTokens ||
        s.minutes > b.maxMinutes ||
        s.toolCalls > b.maxToolCalls
      ) {
        emitFor("ticket", { message: `超预算（${b.onExceed}）：token≈${s.tokens}/${b.maxTokens}` });
      }
    }
  }
  store.setTicketStatus(ticket, status, error);
  // 外部运行时终态合成（2026-12-12 F 第 3 档）：一条票级 report，先于 settled 事件
  // 到达宿主；settle 会按同一 messageId 复用，不再另造一条。取消 / 中止的单不做。
  if (!aborted) maybeSynthesizeExternalReport(ctx, ticket, runs);
  emitFor("finished", { message: line });
  return {
    ticketId: ticket.id,
    status,
    line,
    tasks: resultTasks,
    ...(ticketAttention ? { attention: ticketAttention } : {}),
    ...(failure ? { failure } : {}),
  };
}


function taskResultStatusOf(run: TaskRun | undefined): ChancellorTaskResult["status"] {
  if (!run) return "blocked";
  switch (classifyRun(run)) {
    case "ready":
      return "passed";
    case "dropped":
      return "dropped";
    case "idle":
      return "waiting";
    case "failed":
      return "failed";
    case "aborted":
    case "person/answer":
    case "person/blocked":
      return "blocked";
  }
}

function taskRowStatusOf(run: TaskRun | undefined): TaskStatus {
  if (!run) return "blocked";
  switch (classifyRun(run)) {
    case "ready":
      return "passed";
    case "dropped":
      return "dropped";
    case "idle":
      return "waiting";
    case "failed":
      return "failed";
    case "aborted":
    case "person/answer":
    case "person/blocked":
      return "blocked";
  }
}


const FINAL_TICKET_STATUSES = new Set<TicketStatus>([
  "done",
  "needs_you",
  "failed",
  "idle",
  "aborted",
]);

/**
 * 幂等命中：不重跑，把已有单从明文记录还原成 TicketResult。
 * 汇报行优先用 plan.json 里存下的原句；还原不出就明说命中了旧单。
 */
function resultFromExistingTicket(store: Store, ticket: Ticket): TicketResult {
  const dir = store.ticketDir(ticket.id);
  const plan = readJson<{
    tasks?: Array<{ title: string; slug: string }>;
    /** 旧分管单留下的结论行（C2-2 后不再产生）；只用于历史幂等命中时还原汇报。 */
    manager?: { line?: string };
  }>(path.join(dir, "plan.json"));
  const planned = plan?.tasks ?? [];

  // 单还在跑（或上一次进程死在半路）时，5 个对外状态里没有「进行中」；
  // 用 idle 表示「现在不用你做任何事」，并在行里说清没有重复执行。
  const running = !FINAL_TICKET_STATUSES.has(ticket.status) && ticket.status !== "planned";
  const status: TicketOutcomeStatus = running
    ? "idle"
    : ticket.status === "planned"
      ? "done"
      : (ticket.status as string) === "blocked"
        ? "needs_you"
        : (ticket.status as TicketOutcomeStatus);

  const tasks: ChancellorTaskResult[] = planned.map((task, index) => {
    const seq = index + 1;
    return {
      status: status === "done" ? "passed" : status === "idle" ? "waiting" : "blocked",
      dir: path.join(dir, taskDirName(seq, task.slug)),
    };
  });

  let line: string;
  if (running) {
    line = `⏸ 同一 idempotencyKey 的单还在处理（${ticket.id}），未重复执行。`;
  } else if (ticket.status === "aborted") {
    line = renderAbortedLine(0);
  } else if (ticket.error?.startsWith("需要你（")) {
    // attention 的 question 可能带路径，不能再过 sanitizeLine。
    line = `⚠ ${ticket.error.slice(0, 240)}`;
  } else if (plan?.manager?.line) {
    line = plan.manager.line;
  } else if (planned.length > 0) {
    line =
      status === "done"
        ? `✓ ${planned.length} 个任务已完成（幂等命中 ${ticket.id}）。`
        : `↩ 幂等命中：${ticket.id}（${status}）${ticket.error ? `：${ticket.error}` : ""}。`;
  } else if (ticket.error) {
    line = renderPlanFailureLine(ticket.id, ticket.error);
  } else {
    line = `↩ 幂等命中：返回已有单 ${ticket.id}（${status}），未重复执行。`;
  }

  return { ticketId: ticket.id, status, line, tasks };
}

/**
 * 启动时的崩溃恢复（2026-11-03 方案 §5.7）。
 *
 * 只扫「还留着 inflight.json」的单，按四类结算：
 * - still_running：pid 还活着，不动；
 * - finished_with_result：单已终态，只清标记；
 * - cut_off：进程没了；没跨过合并点且策略允许时自动续一次，否则转「待你处理」；
 * - unknown：连 ticket.json 都没有，写 recovery.json 留证后清标记。
 *
 * 每进程每个 workRoot 只跑一次；不阻塞新派单以外的任何事，但不主动打扰用户。
 */
export interface RecoverySummary {
  scanned: number;
  stillRunning: number;
  finished: number;
  resumed: number;
  needsYou: number;
  unknown: number;
  lines: string[];
}

/**
 * 逐单结算结果（2026-11-04，A3b）。
 *
 * 宿主拿它把「上一进程留下的单最后怎么了」写回原对话。status 复用对外 5 态，
 * 不另造词；`still_running` / `unknown` 只是内部占位，由宿主按 5 态过滤后丢弃。
 */
export interface RecoveredTicket {
  ticketId: string;
  /** 现成对外语汇（types.ts 的 TicketOutcomeStatus）；另两个是内部占位 */
  status: TicketOutcomeStatus | "still_running" | "unknown";
  projectId?: string;
  /** ticket.error；needs_you 的 reason 已由 markRecoveredNeedsYou 写进这里 */
  error?: string;
}

type TicketCallback = (entry: RecoveredTicket) => void | Promise<void>;

const recoveredRoots = new Set<string>();

export async function recoverDelegations(
  workRoot: string,
  opts: { log?: (line: string) => void; onTicket?: TicketCallback } = {},
): Promise<RecoverySummary> {
  const root = path.resolve(workRoot);
  const summary: RecoverySummary = {
    scanned: 0,
    stillRunning: 0,
    finished: 0,
    resumed: 0,
    needsYou: 0,
    unknown: 0,
    lines: [],
  };
  const key = root.toLowerCase();
  if (recoveredRoots.has(key)) return summary;
  recoveredRoots.add(key);

  const log = (line: string): void => {
    summary.lines.push(line);
    opts.log?.(line);
  };

  for (const scanRoot of recoveryRoots(root)) {
    for (const dir of ticketDirsWithInflight(scanRoot)) {
      summary.scanned += 1;
      // 集中打点（S8）：每个目录只在循环尾把结果交出去一次，不在各结算分支里逐处插桩。
      const entry = await settleTicketDir(scanRoot, dir, summary, log, opts.onTicket);
      if (entry) await notifyTicket(entry, opts.onTicket);
    }
  }

  return summary;
}

/**
 * 结算一个带 inflight 标记的目录。返回要回传给宿主的单条结果；
 * `null` = 已在 autoResumeTicket 内部上报过，循环尾别再报一次。
 */
async function settleTicketDir(
  scanRoot: string,
  dir: string,
  summary: RecoverySummary,
  log: (line: string) => void,
  onTicket?: TicketCallback,
): Promise<RecoveredTicket | null> {
  const dirName = path.basename(dir);
  const record = readInflight(dir);
  if (!record) {
    summary.unknown += 1;
    log(`[恢复] ${dirName}：inflight 不可读，已跳过`);
    clearInflight(dir);
    return { ticketId: dirName, status: "unknown" };
  }
  const ticket = readJson<Ticket>(path.join(dir, "ticket.json"));
  if (!ticket) {
    summary.unknown += 1;
    writeJson(path.join(dir, "recovery.json"), {
      at: new Date().toISOString(),
      status: "unknown",
      reason: "缺 ticket.json",
    });
    clearInflight(dir);
    log(`[恢复] ${dirName}：缺 ticket.json，已标未知`);
    return { ticketId: dirName, status: "unknown" };
  }
  if (FINAL_TICKET_STATUSES.has(ticket.status)) {
    summary.finished += 1;
    clearInflight(dir);
    log(`[恢复] ${ticket.id}：已终态（${ticket.status}），清理进行中标记`);
    return recoveredEntry(ticket);
  }
  if (isPidAlive(record.pid)) {
    summary.stillRunning += 1;
    log(`[恢复] ${ticket.id}：原进程 ${record.pid} 仍在跑，不接管`);
    return { ...recoveredEntry(ticket), status: "still_running" };
  }

  releaseTicketLeases(ticket);

  if (record.merged) {
    summary.needsYou += 1;
    markRecoveredNeedsYou(rootOf(scanRoot), ticket, "已合并进项目，需人工确认是否继续");
    log(`[恢复] ${ticket.id}：已跨过合并点，转待你处理`);
    return recoveredEntry(ticket);
  }
  if (DELEGATION_RESUME_POLICY === "never") {
    summary.needsYou += 1;
    markRecoveredNeedsYou(rootOf(scanRoot), ticket, "中断：策略为不自动续跑");
    log(`[恢复] ${ticket.id}：DELEGATION_RESUME_POLICY=never，转待你处理`);
    return recoveredEntry(ticket);
  }
  if (DELEGATION_RESUME_POLICY === "always-ask") {
    summary.needsYou += 1;
    markRecoveredNeedsYou(rootOf(scanRoot), ticket, "中断：需要确认后继续");
    log(`[恢复] ${ticket.id}：策略为等人确认，转待你处理`);
    return recoveredEntry(ticket);
  }
  if (record.resumeCount >= 1) {
    summary.needsYou += 1;
    markRecoveredNeedsYou(rootOf(scanRoot), ticket, "中断：已自动续跑过一次，仍中断");
    log(`[恢复] ${ticket.id}：已自动续跑过一次，转待你处理`);
    return recoveredEntry(ticket);
  }

  const resumed = await autoResumeTicket(rootOf(scanRoot), dir, ticket, record, onTicket);
  if (resumed) {
    summary.resumed += 1;
    log(`[恢复] ${ticket.id}：断在半路，已自动续跑`);
    // 续跑是 await 跑完的，这里 ticket.status 已是真实终态。
    return recoveredEntry(ticket);
  }
  summary.needsYou += 1;
  log(`[恢复] ${ticket.id}：无法自动续跑，转待你处理`);
  // 两个失败出口已在 autoResumeTicket 里上报（含真实 status / error）。
  return null;
}

/** 结算结果 → 回传形状。终态单的 status 直接取 ticket 上的值。 */
function recoveredEntry(ticket: Ticket): RecoveredTicket {
  const projectId = ticket.options.project?.id;
  return {
    ticketId: ticket.id,
    status: ticket.status as RecoveredTicket["status"],
    ...(projectId ? { projectId } : {}),
    ...(ticket.error ? { error: ticket.error } : {}),
  };
}

/** 回调允许异步；异常吞掉——宿主写回失败不能反过来影响结算。 */
async function notifyTicket(entry: RecoveredTicket, onTicket?: TicketCallback): Promise<void> {
  if (!onTicket) return;
  try {
    await onTicket(entry);
  } catch {
    // 回调异常只影响回灌本身；恢复计数与本地状态已经落好。
  }
}

/** 顶层 workRoot + 旧分管领域自己的 runs 目录（历史单仍要参与崩溃恢复扫描）。 */
function recoveryRoots(root: string): string[] {
  const roots = [root];
  for (const manager of listManagers(root)) {
    const runs = manager.meta?.runs_dir;
    if (runs && path.resolve(runs) !== root) roots.push(path.resolve(runs));
  }
  return roots;
}

function ticketDirsWithInflight(root: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, entry.name))
    .filter((dir) => fs.existsSync(inflightPath(dir)));
}

/**
 * ticket 所在的 workRoot：顶层单就是扫描根；旧分管单的扫描根是 runs_dir，
 * 它的 data/ 与 tickets 都在 runs_dir 同级规则下，直接用扫描根即可。
 */
function rootOf(scanRoot: string): string {
  return path.resolve(scanRoot);
}

function releaseTicketLeases(ticket: Ticket): void {
  const project = ticket.options.project;
  if (!project?.dataDir) return;
  try {
    releaseStaleLeases(path.join(project.dataDir, "leases", project.id));
  } catch {
    // 清租约失败不影响恢复判定；下次启动还会再清。
  }
}

function markRecoveredNeedsYou(workRoot: string, ticket: Ticket, reason: string): void {
  const store = new Store(workRoot);
  try {
    ticket.stage = "person/blocked";
    store.setTicketStatus(ticket, "needs_you", `需要你（崩溃恢复）：${reason}`);
  } finally {
    store.close();
  }
}

async function autoResumeTicket(
  workRoot: string,
  ticketDir: string,
  ticket: Ticket,
  record: InflightRecord,
  onTicket?: TicketCallback,
): Promise<boolean> {
  const store = new Store(workRoot);
  try {
    const plan = readJson<{ tasks?: PlannedTask[] }>(path.join(ticketDir, "plan.json"));
    const tasks = plan?.tasks ?? [];
    if (tasks.length === 0) {
      ticket.stage = "person/blocked";
      store.setTicketStatus(ticket, "needs_you", "需要你（崩溃恢复）：没有可续跑的 task 计划");
      // 续跑没跑起来，这张单的结论只能在这里上报；成功续跑由循环尾按真实终态上报。
      await notifyTicket(recoveredEntry(ticket), onTicket);
      return false;
    }
    const kind =
      workerKindOf(ticket.employee, ticket.options.customEmployee) ?? EMPLOYEE;
    // 崩溃恢复没有请求参数：沿用建单时的模型 / 权限快照（老单没有就回 env 缺省）。
    const profile = ticket.options.employeeProfile;
    const stored = store.tasksOf(ticket.id);
    // 已做完的任务行不重跑（2026-11-19：任务行状态就是唯一事实，没有 review.json）。
    const doneSeqs = new Set(
      stored
        .filter((row) => row.status === "passed" || row.status === "dropped")
        .map((row) => row.seq),
    );
    const taskRows: Task[] = tasks.map((task, index) => {
      const seq = index + 1;
      return (
        stored.find((row) => row.seq === seq) ?? {
          ticket_id: ticket.id,
          seq,
          slug: task.slug,
          title: task.title,
          dir: taskDirName(seq, task.slug),
          status: "reported",
          employee: kind,
          updated_at: new Date().toISOString(),
        }
      );
    });
    const runs = tasks
      .map((task, index) => runFromDisk(ticket, task, index + 1, ticketDir, kind))
      .filter((run) => doneSeqs.has(run.seq));
    // 先把续跑次数记上：再崩一次就不会无限续。
    startInflight(ticketDir, ticket.id, { resumeCount: record.resumeCount + 1 });
    store.setTicketStatus(ticket, "dispatching");
    const scheduled = await runScheduledTasks({
      ticket,
      store,
      tasks,
      rows: taskRows,
      project: ticket.options.project,
      employeeKind: kind,
      ...(profile ? { employeeProfile: profile } : {}),
      // 崩溃恢复沿用原单快照（2026-11-23）：不跟当前全局缺省走。
      ...(ticket.options.isolation ? { isolation: ticket.options.isolation } : {}),
      // 自动续跑没有宿主连接，但进度仍要落盘：重启后的看板才知道它跑到哪。
      emit: (event) => {
        store.saveTicketProgress(ticket, progressOfEvent(event));
      },
      initialRuns: runs,
      onlySeqs: tasks
        .map((_, index) => index + 1)
        .filter((seq) => !doneSeqs.has(seq)),
      resumeWorktrees: new Map(record.worktrees.map((item) => [item.seq, item.path])),
    });
    await finishRuns({
      ticket,
      store,
      taskRows,
      runs: scheduled.runs,
      emitFor: (type, extra) => {
        store.saveTicketProgress(
          ticket,
          progressOfEvent({ type, ticketId: ticket.id, ...extra }),
        );
      },
    });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      ticket.stage = "person/blocked";
      store.setTicketStatus(ticket, "needs_you", `需要你（崩溃恢复）：续跑失败：${message}`);
    } catch {
      // 记录失败不能覆盖原始错误。
    }
    await notifyTicket(recoveredEntry(ticket), onTicket);
    return false;
  } finally {
    store.close();
  }
}

/**
 * E 批 O1/O2：唤醒一张被依赖 / 双闸阻塞的票，复用原单号跑起来。
 * 与 resumeTicket 的区别：不是回答「需要你」的问题，而是依赖满足 / 槽位空出来了，
 * 从 received + blockedReason 状态直接进规划 / 执行。requirement 走原票 prompt。
 */
async function wakeTicket(
  req: ChancellorRequest,
  wakeTicketId: string,
  opts: ChancellorOptions,
): Promise<TicketResult> {
  const workRoot = path.resolve(
    req.workRoot && req.workRoot.trim() !== ""
      ? req.workRoot
      : path.join(process.cwd(), "runs"),
  );
  const store = new Store(workRoot);
  // 全局并发闸（2026-12-20 缺陷修复）：wake 也是执行入口，与新派 / 续跑共用同一道
  // TicketAdmissionGate；此前漏了这一步，唤醒路径能绕过 CHANCELLOR_MAX_ACTIVE_TICKETS。
  // 声明放 try 外：finally 里要还名额（try 块内 const 在 finally 不可见）。
  let admission: AdmissionLease | null = null;
  // 建库后的所有出口（含下面两张 throw）都要关 sqlite 句柄（2026-12-14 续修）。
  try {
  const ticketDir = store.ticketDir(wakeTicketId);
  const ticket = readJson<Ticket>(path.join(ticketDir, "ticket.json"));
  if (!ticket) throw new Error(`找不到要唤醒的单：${wakeTicketId}`);
  if (ticket.blockedReason !== "deps" && ticket.blockedReason !== "queue") {
    throw new Error(`这张单不在阻塞态，不能唤醒：${wakeTicketId}（${ticket.blockedReason ?? "无阻塞"}）`);
  }

  const kind = workerKindOf(ticket.employee, ticket.options.customEmployee) ?? EMPLOYEE;
  if (kind === "mcp") assertMcpConfigured();
  if (kind === "phone") assertPhoneConfigured();
  const profile = ticket.options.employeeProfile;

  const notify = opts.onEvent ?? (() => {});
  const signal = opts.signal;
  const emit: EventSink = (event) => {
    store.saveTicketProgress(ticket, progressOfEvent(event));
    notify(event);
  };
  const emitFor = (
    type: ChancellorEvent["type"],
    extra: { seq?: number; slug?: string; message?: string; total?: number } = {},
  ): void => {
    emit({ type, ticketId: ticket.id, ...extra });
  };
  emitFor("ticket", { message: "依赖就绪，开始拆单" });
  const roundUsage = emptyRoundUsage();

  admission = await acquireAdmission({
    priority: req.priority ?? 5,
    ...(signal ? { signal } : {}),
    onWait: (info) =>
      emitFor("ticket", { message: `排队中：前面 ${Math.max(0, info.position - 1)} 单` }),
  });
  if (!admission.granted) {
    delete ticket.blockedReason;
    if (admission.reason === "queue_full") {
      ticket.stage = "failed";
      store.setTicketStatus(ticket, "failed", "排队已满，稍后再试");
      const line = "排队已满，稍后再试";
      emitFor("finished", { message: line });
      store.close();
      return { ticketId: ticket.id, status: "failed", line, tasks: [] };
    }
    ticket.stage = "aborted";
    store.setTicketStatus(ticket, "aborted", "已停止");
    const line = renderAbortedLine(0);
    emitFor("finished", { message: line });
    store.close();
    return { ticketId: ticket.id, status: "aborted", line, tasks: [] };
  }
  // 拿到全局名额后才清阻塞标记并记进行中：等待准入期间票仍保持阻塞态，
  // 不会被观察面板/组内双闸误当成在跑。
  delete ticket.blockedReason;
  store.saveTicket(ticket);
  startInflight(ticketDir, ticket.id);

  try {
    store.setTicketStatus(ticket, "planning");
    const resolved = resolveRequestTasks({
      raw: req.tasks,
      maxTasks: req.maxTasks ?? MAX_TASKS_DEFAULT,
      requirement: ticket.prompt,
      ...(ticket.steps ? { steps: ticket.steps } : {}),
      employee: kind,
    });
    if (!resolved.ok) {
      ticket.stage = "person/blocked";
      store.setTicketStatus(ticket, "needs_you", resolved.error);
      const line = renderPlanFailureLine(ticket.id, resolved.error ?? "拆单失败");
      emitFor("finished", { message: line });
      return { ticketId: ticket.id, status: "needs_you", line, tasks: [] };
    }
    writeJson(path.join(ticketDir, "plan.json"), {
      ticket: ticket.id,
      employee: kind,
      ok: true,
      tasks: resolved.tasks,
      droppedDeps: resolved.droppedDeps,
      error: null,
      attempts: [],
      source: resolved.source,
      created_at: new Date().toISOString(),
    });
    const taskRows: Task[] = resolved.tasks.map((task, index) => {
      const seq = index + 1;
      return {
        ticket_id: ticket.id,
        seq,
        slug: task.slug,
        title: task.title,
        dir: taskDirName(seq, task.slug),
        status: "pending",
        employee: kind,
        updated_at: new Date().toISOString(),
      };
    });
    for (const row of taskRows) store.saveTask(row);
    emitFor("planned", { total: resolved.tasks.length, message: `唤醒后拆出 ${resolved.tasks.length} 个任务` });
    store.setTicketStatus(ticket, "dispatching");
    // 与主路径同一份回话 / 终态合成事件口（2026-12-12 F 第 3 档）。
    let workerReported = false;
    const forwardAgentMessage = (agentMessage: unknown): void => {
      if (isWorkerReportMessage(agentMessage)) workerReported = true;
      emit({ type: "agent_message", ticketId: ticket.id, agentMessage });
    };
    const scheduled = await runScheduledTasks({
      ticket,
      store,
      tasks: resolved.tasks,
      rows: taskRows,
      project: ticket.options.project,
      signal,
      employeeKind: kind,
      ...(profile ? { employeeProfile: profile } : {}),
      ...(req.inputAuthor ? { inputAuthor: req.inputAuthor } : {}),
      ...(req.resumeAuthor ? { resumeAuthor: req.resumeAuthor } : {}),
      ...(ticket.options.isolation ? { isolation: ticket.options.isolation } : {}),
      emit: (event) => emit({ ...event, ticketId: ticket.id }),
      onEscalation: (escalation) => emit({ type: "escalation", ticketId: ticket.id, escalation }),
      // 工人回话（2026-12-08 P2-A）：与主路径同一份透传。
      onAgentMessage: forwardAgentMessage,
      // 任务账单（2026-12-20）：与主路径同一份透传 + 本轮累加。
      onBill: (bill) => {
        addBillUsage(roundUsage, bill);
        emit({ type: "bill", ticketId: ticket.id, bill });
      },
      onStep: (seq, slug, step: CliStepEvent) =>
        emit({ type: "step", ticketId: ticket.id, seq, slug, message: stepLineOf(step), step }),
    });
    return await finishRuns({
      ticket,
      store,
      taskRows,
      runs: scheduled.runs,
      emitFor,
      signal,
      onAgentMessage: forwardAgentMessage,
      hasWorkerReport: () => workerReported,
      roundUsage,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      ticket.stage = "failed";
      store.setTicketStatus(ticket, "failed", message);
    } catch {
      /* 记录失败不能覆盖原始错误 */
    }
    const line = renderErrorLine(ticket.id, message);
    emitFor("finished", { message: line });
    return { ticketId: ticket.id, status: "failed", line, tasks: [] };
  }
  } finally {
    // 唤醒路径的所有出口（提前 throw / 正常 / 异常兜底）都还名额、关库。
    admission?.release();
    store.close();
  }
}

async function resumeTicket(
  req: ChancellorRequest,
  resumeTicketId: string,
  opts: ChancellorOptions,
): Promise<TicketResult> {
  const answer = typeof req.answer === "string" ? req.answer.trim() : "";
  if (!answer) throw new Error("resume 需要非空的 answer");

  const workRoot = path.resolve(
    req.workRoot && req.workRoot.trim() !== ""
      ? req.workRoot
      : path.join(process.cwd(), "runs"),
  );
  const store = new Store(workRoot);
  // 建库后的所有出口（含找不到单 / 没有计划 / 没有可续跑任务三个 throw）都要关 sqlite
  // 句柄（2026-12-14 续修）。Store.close 幂等，admission 的内层 finally 先执行。
  try {
  const ticketDir = store.ticketDir(resumeTicketId);
  const ticket = readJson<Ticket>(path.join(ticketDir, "ticket.json"));
  if (!ticket) throw new Error(`找不到要续跑的单：${resumeTicketId}`);
  // 续跑也是开工：重新记进行中；如果上次留下副本，接着用。
  const previousInflight = readInflight(ticketDir);
  startInflight(ticketDir, ticket.id);


  const kind =
    workerKindOf(ticket.employee, ticket.options.customEmployee) ?? EMPLOYEE;
  // 续跑沿用建单时的模型 / 权限快照；老单没有就回 env 缺省。
  const profile = ticket.options.employeeProfile;
  if (kind === "mcp") assertMcpConfigured();
  if (kind === "phone") assertPhoneConfigured();

  const plan = readJson<{ tasks?: PlannedTask[] }>(path.join(ticketDir, "plan.json"));
  const tasks = plan?.tasks ?? [];
  if (tasks.length === 0) {
    throw new Error(`这单没有可续跑的 task 计划：${resumeTicketId}`);
  }

  const notify = opts.onEvent ?? (() => {});
  const signal = opts.signal;
  // 续跑同样先把进度落到原单上，宿主断开也能从 ticket.json 看到。
  const emit: EventSink = (event) => {
    store.saveTicketProgress(ticket, progressOfEvent(event));
    notify(event);
  };
  const emitFor = (
    type: ChancellorEvent["type"],
    extra: { seq?: number; slug?: string; message?: string; total?: number } = {},
  ): void => {
    emit({ type, ticketId: ticket.id, ...extra });
  };

  const stored = store.tasksOf(ticket.id);
  const taskRows: Task[] = tasks.map((task, index) => {
    const seq = index + 1;
    return (
      stored.find((row) => row.seq === seq) ?? {
        ticket_id: ticket.id,
        seq,
        slug: task.slug,
        title: task.title,
        dir: taskDirName(seq, task.slug),
        status: "reported",
        employee: kind,
        updated_at: new Date().toISOString(),
      }
    );
  });
  const runs = tasks.map((task, index) =>
    runFromDisk(ticket, task, index + 1, ticketDir, kind),
  );

  let blockedIndex = runs.findIndex((run) => run.report?.status === "blocked");
  if (blockedIndex < 0 && req.continueDone === true && runs.length > 0) {
    // 返工（2026-12-02）：done / failed / aborted 的单没有 blocked 任务，取最后一轮。
    // 先清掉上一轮的 REPORT：池 / 外部 CLI 结束时都按 task 目录里的 REPORT.md 认结果，
    // 不删的话这一轮可能把旧结论再交一遍。
    blockedIndex = runs.length - 1;
    const previous = runs[blockedIndex];
    if (previous) {
      fs.rmSync(path.join(previous.dir, "REPORT.md"), { force: true });
      runs[blockedIndex] = {
        ...previous,
        report: null,
        reportExists: false,
        reportError: "返工中（等待本轮 REPORT）",
      };
    }
  }
  if (blockedIndex < 0) {
    throw new Error(`这单没有可续跑的任务：${resumeTicketId}（当前 ${ticket.status}）`);
  }
  const task = tasks[blockedIndex]!;
  const row = taskRows[blockedIndex]!;

  // 分档要在开跑前定：真续接还是重派，必须先算出来，重派时好如实回报（2026-11-08 8f）。
  // 自定义 CLI（2026-12-05）传票面快照：一律重派，不看当前配置。
  const resumeDecision = decideResume(
    kind,
    readSessionId(path.join(ticketDir, row.dir)),
    ticket.options.customEmployee,
  );

  // 单号必须同步发出（同新单路径）：startDelegation 用「同步段有没有拿到 ticketId」
  // 区分「续跑被拒」与「在排队」；先 await 准入会被误判成续跑被拒，进而改派新单。
  emitFor("ticket", { message: `续跑原单，回答 [${row.dir}] 的问题` });

  // ticket 准入（2026-11-22 M1b）：续跑 / 重试也走同一入口，否则重启恢复能绕过所有上限。
  // 排队中被取消时不占名额。
  const admission = await acquireAdmission({
    priority: req.priority ?? 5,
    ...(signal ? { signal } : {}),
    onWait: (info) =>
      emitFor("ticket", { message: `排队中：前面 ${Math.max(0, info.position - 1)} 单` }),
  });
  if (!admission.granted) {
    if (admission.reason === "queue_full") {
      ticket.stage = "failed";
      store.setTicketStatus(ticket, "failed", "排队已满，稍后再试");
      const line = "排队已满，稍后再试";
      emitFor("finished", { message: line });
      return { ticketId: ticket.id, status: "failed", line, tasks: [] };
    }
    ticket.stage = "aborted";
    store.setTicketStatus(ticket, "aborted", "已停止");
    const line = renderAbortedLine(0);
    emitFor("finished", { message: line });
    return { ticketId: ticket.id, status: "aborted", line, tasks: [] };
  }

  const roundUsage = emptyRoundUsage();
  try {
  // 重派就是丢了上一段上下文：模型和人都得知道，不许静默（方案 §一.1）。
  if (resumeDecision.notice) emitFor("ticket", { message: resumeDecision.notice });
  store.setTicketStatus(ticket, "dispatching");
  row.employee = kind;
  row.status = "running";
  row.updated_at = new Date().toISOString();
  store.saveTask(row);
  emitFor("task-start", {
    seq: row.seq,
    slug: task.slug,
    message: `续跑 ${row.dir}`,
  });

  // 续跑也共用回话 / 终态合成事件口（2026-12-12 F 第 3 档）。
  let workerReported = false;
  const forwardAgentMessage = (agentMessage: unknown): void => {
    if (isWorkerReportMessage(agentMessage)) workerReported = true;
    emit({ type: "agent_message", ticketId: ticket.id, agentMessage });
  };

  try {
    const resumedResult = await runSingleTask({
      ticket,
      store,
      task,
      seq: row.seq,
      project: ticket.options.project,
      signal,
      employeeKind: kind,
      ...(profile ? { employeeProfile: profile } : {}),
      // 续跑沿用原单的隔离快照（2026-11-23）：worktree 单接着用副本，direct 单不再起。
      ...(ticket.options.isolation ? { isolation: ticket.options.isolation } : {}),
      completedRuns: runs,
      resumeAnswer: answer,
      ...(req.resumeAuthor ? { resumeAuthor: req.resumeAuthor } : {}),
      // 续跑的单也要能上报（批2）：同一张单的宿主连接还在。
      onEscalation: (escalation) =>
        emit({
          type: "escalation",
          ticketId: ticket.id,
          escalation,
        }),
      // 续跑的单也能发回消息（2026-12-08 P2-A）。
      onAgentMessage: forwardAgentMessage,
      // 任务账单（2026-12-20）：续跑同样透传任务账单事件（2026-12-20）+ 本轮累加。
      onBill: (bill) => {
        addBillUsage(roundUsage, bill);
        emit({ type: "bill", ticketId: ticket.id, bill });
      },
      // 续跑也要能看到过程（2026-11-23 流式事件）。
      onStep: (seq, slug, step: CliStepEvent) =>
        emit({
          type: "step",
          ticketId: ticket.id,
          seq,
          slug,
          message: stepLineOf(step),
          step,
        }),
      ...(previousInflight?.worktrees.find((item) => item.seq === row.seq)
        ? {
            resumeWorktreePath: previousInflight.worktrees.find(
              (item) => item.seq === row.seq,
            )!.path,
          }
        : {}),
    });
    if (resumedResult.waitingOn) {
      row.status = "waiting";
      row.updated_at = new Date().toISOString();
      store.saveTask(row);
      ticket.stage = "idle";
      store.setTicketStatus(ticket, "idle", `等待文件：${resumedResult.waitingOn}`);
      const line = sanitizeLine(`[${ticket.id}] 等待文件：${resumedResult.waitingOn}，稍后再续`);
      emitFor("finished", { message: line });
      return withResumeNotice(
        { ticketId: ticket.id, status: "idle", line, tasks: [] },
        resumeDecision.notice,
      );
    }
    const resumed = resumedResult.run!;
    runs[blockedIndex] = resumed;
    row.employee = resumed.employee;
    row.status = resumed.aborted || resumed.timedOut
      ? "blocked"
      : resumed.exitCode !== 0
        ? "failed"
        : resumed.reportExists
          ? "reported"
          : "failed";
    row.updated_at = new Date().toISOString();
    store.saveTask(row);
    emitFor("task-done", {
      seq: row.seq,
      slug: task.slug,
      message: `退出码=${resumed.exitCode === null ? "null" : resumed.exitCode}，报告=${
        resumed.reportExists ? (resumed.report?.status ?? "无法解析") : "缺失"
      }`,
    });

    return withResumeNotice(
      await finishRuns({
        ticket,
        store,
        taskRows,
        runs,
        emitFor,
        signal,
        onAgentMessage: forwardAgentMessage,
        hasWorkerReport: () => workerReported,
        roundUsage,
      }),
      resumeDecision.notice,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      ticket.stage = "failed";
      store.setTicketStatus(ticket, "failed", message);
    } catch {
      /* 记录失败不能覆盖原始错误 */
    }
    const line = renderErrorLine(ticket.id, message);
    emitFor("finished", { message: line });
    return withResumeNotice(
      { ticketId: ticket.id, status: "failed", line, tasks: [] },
      resumeDecision.notice,
    );
  }
  } finally {
    // 续跑的所有出口（idle / 成功 / 失败 / 抛错）都要还名额。
    admission.release();
  }
  } finally {
    // admission 先还（内层 finally），再关库；所有 return / throw 都经过这里。
    store.close();
  }
}

/**
 * 重派时把「上下文没接上」写进汇报行：line 是模型和人唯一都能看到的一句话，
 * 不能只在事件流里说（2026-11-08 扫尾批 8f）。
 */
function withResumeNotice(result: TicketResult, notice: string | null): TicketResult {
  if (!notice) return result;
  return { ...result, line: `${result.line}${notice}。` };
}

/** 续跑时把没重跑的 task 从磁盘 REPORT 还原成 TaskRun，供重新验收。 */
function runFromDisk(
  ticket: Ticket,
  task: PlannedTask,
  seq: number,
  ticketDir: string,
  kind: WorkerKind,
): TaskRun {
  const dirName = taskDirName(seq, task.slug);
  const dir = path.join(ticketDir, dirName);
  const raw = readText(path.join(dir, "REPORT.md"));
  const parsed = raw !== null
    ? parseWorkerReport(raw)
    : { report: null, error: "REPORT.md 缺失（续跑时从磁盘还原）" };
  return {
    ticketId: ticket.id,
    seq,
    task,
    dir,
    dirName,
    employee: kind,
    exitCode: raw !== null ? 0 : null,
    timedOut: false,
    aborted: false,
    processOk: raw !== null,
    processError: raw !== null ? null : "REPORT.md 缺失（续跑时从磁盘还原）",
    // 会话号同样从落盘读：重启后续跑才有 -r 可用（2026-11-08 8f）。
    sessionId: readSessionId(dir),
    reportExists: raw !== null,
    report: parsed.report,
    reportError: parsed.error,
    stderrTail: "",
    // 2026-11-17：单子指定过目录就沿用它，否则回到项目根。
    ...(() => {
      const dir = ticket.options.workDir ?? ticket.options.project?.rootPath;
      return dir ? { workDir: dir } : {};
    })(),
  };
}

function workerKindOf(
  kind: string | undefined,
  custom?: CustomEmployeeSpec,
): WorkerKind | null {
  // 2026-11-23：native（每票一个裸子进程）退役；历史 ticket.json 里的值映射到 pool，
  // 避免老单恢复时被当前 CHANCELLOR_EMPLOYEE（可能已是外部 CLI）带走。
  if (kind === "native") return "pool";
  // 2026-11-22：池执行器也是宿主可点名的 worker；漏掉这一档会让 req.employee="pool"
  // 静默回落 EMPLOYEE（实测：前端直派任务全跑成 native）。
  // 2026-12-05：host 运行时也是宿主可点名的 worker（CHANCELLOR_EMPLOYEE=host）。
  if (
    kind !== undefined &&
    (BUILTIN_EMPLOYEE_KINDS as readonly string[]).includes(kind)
  ) {
    return kind;
  }
  // 2026-12-05 自定义 CLI：只有请求里带了同 id 的定义才放行；其余未知 id 仍回落。
  if (kind !== undefined && custom && custom.id === kind) return kind;
  return null;
}

function clamp(value: number, min: number, max: number): number {
  const rounded = Math.floor(value);
  if (!Number.isFinite(rounded)) return max;
  return Math.min(max, Math.max(min, rounded));
}

/** 按单隔离只认落到快照的两个值；auto / 非法值一律当没传（走全局缺省）。 */
function ticketIsolationOf(raw: unknown): TaskIsolation | undefined {
  return raw === "worktree" || raw === "direct" ? raw : undefined;
}

/** 派单目标里的权限档只收三档；其它值当没给（不把拼错的值写进票据）。 */
function ticketPermissionOf(raw: unknown): EmployeePermission | undefined {
  return raw === "read" || raw === "edit" || raw === "full" ? raw : undefined;
}

/**
 * 工人模板快照收敛（2026-12-11）：宿主已校验，这里只防旧客户端 / 手写 ticket
 * 把 7 件之外的工具名塞进快照。tools 按 canonical 顺序去重；缺 tools = 全 7 件。
 */
function normalizeWorkerProfileSnapshot(raw: unknown): WorkerProfileSnapshot | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  const name = typeof row.name === "string" ? row.name.trim() : "";
  if (!name) return undefined;
  const known = new Set<string>(POOL_TOOL_NAMES);
  const wanted = new Set(
    Array.isArray(row.tools)
      ? row.tools.filter((item): item is string => typeof item === "string" && known.has(item))
      : [...POOL_TOOL_NAMES],
  );
  return {
    name,
    description: typeof row.description === "string" ? row.description.trim() : "",
    persona: typeof row.persona === "string" ? row.persona.trim() : "",
    tools: POOL_TOOL_NAMES.filter((tool) => wanted.has(tool)),
    ...(ticketPermissionOf(row.permission) ? { permission: ticketPermissionOf(row.permission) } : {}),
  };
}

/** 总管下发的项目只收敛形状：id/rootPath 缺一不可，其余字段能省就省。 */
function normalizeProject(raw: ProjectRef | undefined): ProjectRef | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const rootPath = typeof raw.rootPath === "string" ? raw.rootPath.trim() : "";
  if (!id || !rootPath) return undefined;
  const roots = normalizeProjectRoots(raw.roots);
  return {
    id,
    name: typeof raw.name === "string" ? raw.name.trim() : "",
    rootPath,
    ...(raw.vcs === "git" || raw.vcs === "none" ? { vcs: raw.vcs } : {}),
    ...(typeof raw.head === "string" && raw.head.trim() !== ""
      ? { head: raw.head.trim() }
      : {}),
    ...(typeof raw.dataDir === "string" && raw.dataDir.trim() !== ""
      ? { dataDir: raw.dataDir.trim() }
      : {}),
    ...(roots ? { roots } : {}),
  };
}

/**
 * 项目文件夹列表的收敛（2026-11-24）：只收绝对路径；label 缺省用目录名；role 只认两值。
 * 服务端已经校验过，这里只是防旧客户端 / 手写 ticket 塞进垃圾字段。
 */
function normalizeProjectRoots(raw: unknown): ProjectRootRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const roots: ProjectRootRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const rootPath = typeof row.path === "string" ? row.path.trim() : "";
    if (!rootPath || !path.isAbsolute(rootPath)) continue;
    const id = typeof row.id === "string" && row.id.trim() ? row.id.trim() : undefined;
    const label =
      typeof row.label === "string" && row.label.trim()
        ? row.label.trim()
        : path.basename(rootPath);
    roots.push({
      ...(id ? { id } : {}),
      label,
      path: rootPath,
      role: row.role === "primary" ? "primary" : "extra",
    });
  }
  return roots.length > 0 ? roots : undefined;
}
