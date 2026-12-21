/**
 * 多智能体编排内核（E 批 O1–O4；方案 2026-12-06）。
 *
 * 这是 apps/server 层的编排数据/调度模块：**不 import apps 之外的东西**（chancellor
 * 包不反向依赖本仓 apps）。依赖方向：chancellor 的 Store / types 是纯库，本模块
 * 只调用它们；事件写入走 apps 层的 emitEvent，不进 chancellor。
 *
 * 职责：
 * - O1 环检测（建票前 DFS）、就绪判定（依赖全 done）、阻塞/唤醒、父票汇总去重；
 * - O2 预算（默认 + onExceed 动作）、双闸（票数 + 进程数，FIFO 排队）；
 * - O3 级联取消（先子后父）、审批聚合的数据准备（按 group_id 分组）；
 * - O4 观察面板数据查询（票树 + 状态 + 预算 + 最后动作）。
 *
 * 回滚：ORCHESTRATION_ENABLED=false 时所有入口直接走旧行为（子票立刻跑、不分依赖、
 * 不排队、不汇总），连新列的读写都不发生。
 */

import fs from "node:fs";
import path from "node:path";
import { readJson, Store } from "@lifediary/chancellor/store";
import type {
  ChancellorRequest,
  Ticket,
  TicketBudget,
  TicketSpent,
  TicketStatus,
} from "@lifediary/chancellor/types";
import {
  defaultOrchBudget,
  orchLimits,
  orchestrationEnabled,
} from "@lifediary/chancellor/config";
import { emitEvent, queryEvents } from "./event-log.ts";
import { executionChecksEnabled, stopLossEnabled } from "@lifediary/core/flags";
import { stopLossDeduper, ticketBudgetLine } from "@lifediary/core/stop-loss";
import {
	hasSubjectChecks,
	latestVerification,
	listVerificationResults,
	verificationClosed,
} from "./execution-checks-store.ts";
import { maybeAutoAcceptanceCheck, type AcceptanceRunDeps } from "./acceptance-inspect.ts";
import { requestRetrospective } from "./retrospectives.ts";

/** 对外可见的编排能力开关：apps 侧活读 flagEnabled，chancellor 侧读裸 env。 */
export type EnabledFn = () => boolean;

const TERMINAL = new Set<TicketStatus>(["done", "needs_you", "idle", "failed", "aborted"]);
const DONE = new Set<TicketStatus>(["done"]);

/** 进程内唤醒去重/占槽：同一张票不重复唤醒；wake 异步清盘期间也计入 running。 */
const waking = new Set<string>();

function isTerminal(t: Ticket): boolean {
  return TERMINAL.has(t.status);
}
function isDone(t: Ticket): boolean {
  return DONE.has(t.status);
}

/** 读 group 内全部票；老库迁移前没有 group_id 列时返回空数组。 */
function groupTickets(store: Store, groupId: string): Ticket[] {
  try {
    return store.ticketsInGroup(groupId);
  } catch {
    return [];
  }
}

/**
 * 观察/审批聚合读口径（2026-12-20 收口）：
 * - group 非空：ticketsInGroup(group) ∪ childrenOf（递归后代）∪ 票号=group 的父票；
 * - group 为空：最近 50 张带编排痕迹的票（Store 只读查询已补缺父票）。
 * 仅服务只读观察/聚合，不改变调度/预算/汇总用的 groupTickets 语义。
 */
const RECENT_ORCHESTRATION_LIMIT = 50;
function observationTickets(
  store: Store,
  groupId: string,
  limit = RECENT_ORCHESTRATION_LIMIT,
): Ticket[] {
  const group = typeof groupId === "string" ? groupId.trim() : "";
  if (!group) {
    let ids: string[] = [];
    try {
      ids = store.recentOrchestrationTicketIds(limit);
    } catch {
      return [];
    }
    const recent: Ticket[] = [];
    for (const id of ids) {
      const ticket = readTicket(store, id);
      if (ticket) recent.push(ticket);
    }
    return recent;
  }
  const map = new Map<string, Ticket>();
  const add = (ticket: Ticket | null | undefined): void => {
    if (ticket && !map.has(ticket.id)) map.set(ticket.id, ticket);
  };
  try {
    for (const ticket of store.ticketsInGroup(group)) add(ticket);
  } catch {
    // 老库缺列当空，观察接口仍能靠父票/子票兜底。
  }
  add(readTicket(store, group));
  const walked = new Set<string>();
  const walkChildren = (id: string): void => {
    if (!id || walked.has(id)) return;
    walked.add(id);
    let children: Ticket[] = [];
    try {
      children = store.childrenOf(id);
    } catch {
      children = [];
    }
    for (const child of children) {
      add(child);
      walkChildren(child.id);
    }
  };
  walkChildren(group);
  // group 命中其他根票时，把它们的后代也并进同一观察树。
  for (const id of [...map.keys()]) walkChildren(id);
  return [...map.values()];
}

// ---------------------------------------------------------------------------
// O1：环检测 + 就绪判定 + 父票汇总
// ---------------------------------------------------------------------------

/**
 * 建票前 DFS 环检测。graph: 票 id → 依赖的票 id 列表。
 * 有环返回环路径（诊断用），无环返回 null。
 *
 * 只判依赖图本身，不看票是否已经存在——建票时把要建的那张也算进 graph 一起判定。
 */
export function findDependencyCycle(
  graph: Map<string, string[]>,
): string[] | null {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const stack: string[] = [];

  const visit = (node: string): string[] | null => {
    color.set(node, GRAY);
    stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      const c = color.get(dep) ?? WHITE;
      if (c === GRAY) {
        const at = stack.indexOf(dep);
        return [...stack.slice(at), dep];
      }
      if (c === WHITE) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(node, BLACK);
    return null;
  };

  for (const id of graph.keys()) {
    if ((color.get(id) ?? WHITE) === WHITE) {
      const found = visit(id);
      if (found) return found;
    }
  }
  return null;
}

/**
 * 建票前判定「新票 dependsOn 会不会和现有票构成环」。
 * existing: 同组已建的票（含 parent/其他兄弟）；newId: 要建的票 id；
 * newDeps: 要建的票依赖的兄弟票 id。
 *
 * 返回 null = 无环（可建）；否则返回环路径（拒绝建票）。
 */
export function cycleIfCreate(
  existing: Ticket[],
  newId: string,
  newDeps: string[],
): string[] | null {
  const graph = new Map<string, string[]>();
  for (const t of existing) graph.set(t.id, t.dependsOn ?? []);
  graph.set(newId, newDeps);
  return findDependencyCycle(graph);
}

/** 一张票的依赖是否全部 done。空依赖 = 就绪。 */
export function depsSatisfied(ticket: Ticket, siblings: Ticket[]): boolean {
  const deps = ticket.dependsOn ?? [];
  if (deps.length === 0) return true;
  const byId = new Map(siblings.map((t) => [t.id, t]));
  return deps.every((id) => {
    const dep = byId.get(id);
    return dep ? isDone(dep) : false;
  });
}

/**
 * O1/O2：遍历 group，把「依赖已满足且仍 blocking 的票」挑出来准备唤醒。
 * 只返回需要唤醒的票 id，实际启动由 apps 层用 startDelegation(wakeTicketId) 完成。
 */
export function readyBlockedTickets(store: Store, groupId: string): Ticket[] {
  const all = groupTickets(store, groupId);
  return all.filter(
    (t) =>
      (t.blockedReason === "deps" || t.blockedReason === "queue") &&
      depsSatisfied(t, all),
  );
}

/** 在票上写一条 state 事件（kind 固定，phase 是 data 里的枚举，不动 EventKind 联合）。 */
export function emitOrchestrationState(
  ticketId: string,
  phase:
    | "blocked"
    | "deps_released"
    | "summarized"
    | "budget"
    | "queued"
    | "canceled"
    | "check_passed"
    | "check_failed"
    | "check_rework"
    | "check_stopped",
  data: Record<string, string | number | boolean> = {},
): void {
  if (!ticketId) return;
  emitEvent({
    scope: "ticket",
    scopeId: ticketId,
    kind: "state",
    actor: "system",
    data: { phase, ...data },
  });
}

/**
 * 父票是否应当触发汇总。条件：有父票、有子票、全部子票终态、且尚未 summarized。
 * 用 event_log 里 scope=ticket, scopeId=parentId, phase=summarized 去重（幂等）。
 * 本函数只返回 true/false + 是否写过事件；真正的汇总轮由 apps 层执行。
 */
export function shouldSummarize(
  store: Store,
  parentId: string,
  alreadySummarized: (parentId: string) => boolean,
): boolean {
  const children = store.childrenOf(parentId);
  if (children.length === 0) return false;
  if (!children.every(isTerminal)) return false;
  if (alreadySummarized(parentId)) return false;
  // 先写 summarized 标记再交给上层：同一父票只汇总一次（先占位的语义）。
  emitOrchestrationState(parentId, "summarized", { children: children.length });
  return true;
}

/** 无证据子票的统一标记；含「不得当已证实结论」，模型不得把这类结论当事实（方案 §6）。 */
export const NO_EVIDENCE_MARK = "无证据（不得当作已证实结论）";
/** 阶段 4.2：可执行检查未通过（停时）的统一标记，与 NO_EVIDENCE_MARK 并列。 */
export const CHECK_FAILED_MARK = "检查未通过（不得当作已完成）";

/** 汇总轮证据整理：从子票的 REPORT.md 取摘要 + 证据；无证据字段直接标记 NO_EVIDENCE_MARK。 */
export interface SummaryInput {
  ticketId: string;
  summary: string;
  evidence: string[];
}
export function collectSummaryInputs(store: Store, parentId: string): SummaryInput[] {
  const checksOn = executionChecksEnabled();
  return store.childrenOf(parentId).map((child) => {
    const dir = store.ticketDir(child.id);
    let raw = "";
    try {
      raw = fs.readFileSync(path.join(dir, "REPORT.md"), "utf8");
    } catch {
      raw = "";
    }
    let summary = "";
    let artifacts: string[] = [];
    let usedJson = false;
    if (checksOn) {
      const contract = parseReportContract(raw);
      if (contract) {
        usedJson = true;
        summary = contract.summary;
        artifacts = contract.artifacts;
      }
    }
    if (!usedJson) {
      summary = extractSummary(raw);
      artifacts = extractArtifacts(raw);
    }
    summary = summary || child.lastAction || "(无摘要)";
    let evidence: string[];
    if (checksOn && hasSubjectChecks("ticket", child.id)) {
      const latest = latestVerification("ticket", child.id);
      if (latest?.status === "passed") {
        const rows = listVerificationResults(latest.id);
        const lines = rows.map((row) => `检查 ${row.checkKey} 通过`);
        evidence = lines.length > 0 ? lines : ["检查 通过"];
      } else {
        const rows = latest ? listVerificationResults(latest.id) : [];
        const lines = rows
          .filter((row) => row.status !== "passed")
          .map(
            (row) =>
              `检查 ${row.checkKey} ${row.status}${row.exitCode !== null ? ` exit=${row.exitCode}` : ""}`,
          );
        evidence = [CHECK_FAILED_MARK, ...lines];
      }
    } else {
      evidence = artifacts.length > 0 ? artifacts : [NO_EVIDENCE_MARK];
    }
    return {
      ticketId: child.id,
      summary: summary.slice(0, 240),
      evidence,
    };
  });
}

/** 阶段 4.2：解析 REPORT.md 的 ```json 契约块（修正父汇总只认中文行的错位）。 */
function parseReportContract(
  raw: string,
): { summary: string; artifacts: string[] } | null {
  if (!raw) return null;
  const match = /```json\s*([\s\S]*?)```/i.exec(raw);
  if (!match || match[1] === undefined) return null;
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const summary = typeof obj.summary === "string" ? obj.summary.trim().slice(0, 240) : "";
    const artifactsRaw = Array.isArray(obj.artifacts) ? obj.artifacts : [];
    const artifacts = artifactsRaw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 12);
    if (!summary && artifacts.length === 0 && !("status" in obj)) return null;
    return { summary, artifacts };
  } catch {
    return null;
  }
}

function hasEvidence(input: SummaryInput): boolean {
  return input.evidence.length > 0 && !input.evidence.includes(NO_EVIDENCE_MARK);
}

/**
 * 用 collectSummaryInputs 的输出构造父票会话的汇总消息。
 * 每张子票一段：摘要原样带，证据逐条列；没有证据字段的按 §6 强制标注，
 * 让模型不得把这类子票结论当已证实事实。
 */
export function buildSummaryMessage(parentId: string, inputs: SummaryInput[]): string {
  const checkFailed = inputs.some((input) => input.evidence.includes(CHECK_FAILED_MARK));
  const lines = [
    `【编排汇总】父票 ${parentId} 的子票已全部终态，以下是各子票的汇报与证据。`,
    checkFailed
      ? "请据此在父票会话里做一轮汇总；标注「无证据」或「检查未通过」的结论不得当作已证实事实。"
      : "请据此在父票会话里做一轮汇总；标注「无证据」的结论不得当作已证实事实。",
    "",
  ];
  for (const input of inputs) {
    lines.push(`- 子票 ${input.ticketId}：${input.summary}`);
    if (hasEvidence(input)) {
      for (const ev of input.evidence) lines.push(`    证据：${ev}`);
    } else {
      lines.push(`    证据：${NO_EVIDENCE_MARK}`);
    }
  }
  return lines.join("\n");
}

/**
 * 在父票会话里跑汇总轮：复用 startDelegation 的续跑通道（resumeTicketId +
 * continueDone=true），即终态单返工的同一条现成路径，不另写执行器、不新起进程。
 *
 * - 父票是 chancellor 票：ticket.json 在 store.ticketDir(parentId)，有 plan.json 可续跑；
 *   子票从父票继承 originConversationId（宿主内部会话 id），汇总消息作为 answer 注入。
 * - 幂等由调用方 shouldSummarize 先写 summarized 事件 + 进程内占位保证；这里只负责发起。
 * - 失败只 warn + error 事件（不含正文），绝不拖垮子票结算。
 */
export function runParentSummary(
  parentId: string,
  runtime: OrchestrationRuntime,
  enabled: boolean,
  store?: Store,
): void {
  if (!enabled || !parentId) return;
  try {
    // 复用调用方已打开的 Store；独立调用时才自己开一个。
    const own = !store;
    const active = store ?? new Store(runtime.workRoot);
    let inputs: SummaryInput[];
    try {
      inputs = collectSummaryInputs(active, parentId);
    } finally {
      if (own) active.close();
    }
    const message = buildSummaryMessage(parentId, inputs);
    // fire-and-forget：钩子是同步的，不 await 执行结果；失败在这里收口。
    void runtime
      .run(
        {
          resumeTicketId: parentId,
          answer: message,
          continueDone: true,
          workRoot: runtime.workRoot,
        },
        {},
      )
      .then(() => {
        runtime.log?.(`[orch] 父票汇总轮完成 ticket=${parentId.slice(0, 12)}`);
        // 阶段 2.3 可选验收人（2026-12-20）：开关开时在汇总成功之后旁路跑一次只读检查；
        // fire-and-forget，失败只 warn + error 事件（不含正文），不影响结算与终态。
        void maybeAutoAcceptanceCheck(parentId, runtime).catch((error) => {
          const detail = error instanceof Error ? error.message : String(error);
          runtime.log?.(
            `[acceptance] 父票 ${parentId.slice(0, 8)} 自动检查调用异常（不影响结算）: ${detail.slice(0, 160)}`,
          );
          emitEvent({
            scope: "ticket",
            scopeId: parentId,
            kind: "error",
            actor: "system",
            data: { phase: "acceptance_failed", trigger: "auto", reason: "session_failed" },
          });
        });
        // 阶段 4.3 复盘与改进（2026-12-20）：父票汇总成功后旁路触发一次复盘（fire-and-forget，
        // 不 await、不计入 shouldSummarize 占位链路、不改汇总 / 结算语义；失败只记枚举）。
        try {
          void requestRetrospective({
            triggerKind: "parent_summary_end",
            subjectType: "ticket_group",
            subjectId: parentId,
          })
            .then((result) => {
              if (!result.ok) {
                runtime.log?.(
                  `[retrospective] 父票 ${parentId.slice(0, 8)} 复盘生成失败（不影响结算）: ${result.error}`,
                );
              }
            })
            .catch((error) => {
              const detail = error instanceof Error ? error.message : String(error);
              runtime.log?.(
                `[retrospective] 父票 ${parentId.slice(0, 8)} 复盘触发异常（不影响结算）: ${detail.slice(0, 120)}`,
              );
            });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          runtime.log?.(
            `[retrospective] 父票 ${parentId.slice(0, 8)} 复盘触发异常（不影响结算）: ${detail.slice(0, 120)}`,
          );
        }
      })
      .catch((error) => {
        const detail = error instanceof Error ? error.message : String(error);
        runtime.log?.(`[orch] 父票汇总轮失败（不影响结算） ticket=${parentId.slice(0, 12)}: ${detail.slice(0, 160)}`);
        emitEvent({
          scope: "ticket",
          scopeId: parentId,
          kind: "error",
          actor: "system",
          data: { phase: "summary_failed", children: inputs.length },
        });
      });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    runtime.log?.(`[orch] 父票汇总轮发起异常（不影响结算） ticket=${parentId.slice(0, 12)}: ${detail.slice(0, 160)}`);
    emitEvent({
      scope: "ticket",
      scopeId: parentId,
      kind: "error",
      actor: "system",
      data: { phase: "summary_failed" },
    });
  }
}

function extractSummary(raw: string): string {
  const m = raw.match(/结果[：:]\s*(.+)/);
  return m?.[1]?.trim() ?? "";
}
function extractArtifacts(raw: string): string[] {
  const m = raw.match(/证据[：:]\s*(.+)/);
  if (!m?.[1]) return [];
  return m[1]
    .split(/[,，、;；]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 12);
}

// ---------------------------------------------------------------------------
// O2：预算 + 双闸
// ---------------------------------------------------------------------------

/** O2：默认预算（chancellor config 读 env 的封装，保持两处口径一致）。 */
export function defaultBudget(): TicketBudget {
  const b = defaultOrchBudget();
  return {
    maxTokens: b.maxTokens,
    maxMinutes: b.maxMinutes,
    maxToolCalls: b.maxToolCalls,
    onExceed: b.onExceed,
  };
}

/** O2：解析坏 budget_json / spent_json 的容错：坏数据当空，不抛。 */
export function parseBudget(raw: string | TicketBudget | undefined | null): TicketBudget | null {
  if (!raw) return null;
  try {
    const v = (typeof raw === "string" ? JSON.parse(raw) : raw) as Partial<TicketBudget>;
    if (!v || typeof v !== "object") return null;
    const onExceed = v.onExceed === "degrade" || v.onExceed === "escalate" ? v.onExceed : "pause";
    const num = (n: unknown, d: number) =>
      typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
    return {
      maxTokens: num(v.maxTokens, 200_000),
      maxMinutes: num(v.maxMinutes, 30),
      maxToolCalls: num(v.maxToolCalls, 200),
      onExceed,
    };
  } catch {
    return null;
  }
}
export function parseSpent(raw: string | TicketSpent | undefined | null): TicketSpent {
  const empty: TicketSpent = { tokens: 0, minutes: 0, toolCalls: 0 };
  if (!raw) return empty;
  try {
    const v = (typeof raw === "string" ? JSON.parse(raw) : raw) as Partial<TicketSpent>;
    if (!v || typeof v !== "object") return empty;
    const num = (n: unknown) =>
      typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
    return { tokens: num(v.tokens), minutes: num(v.minutes), toolCalls: num(v.toolCalls) };
  } catch {
    return empty;
  }
}

export type BudgetAction = "none" | "pause" | "degrade" | "escalate";

/**
 * O2：判定是否超预算 + 该做什么动作。未超返回 none。
 *
 * **目前只做记录 / 展示，不执行**（2026-12-13 核实）：本函数只有单测调用，
 * `onExceed`（pause / degrade / escalate）只进日志与观察面板，不会暂停、降级
 * 或升级任何票；`budget_json` / `spent_json` 仍用于展示（ticket.json 是事实源）。
 * 未来要真正执行，需接入调度（准入 / 续跑 / 取消链），另写方案。
 */
export function checkBudget(budget: TicketBudget, spent: TicketSpent): BudgetAction {
  const over =
    spent.tokens > budget.maxTokens ||
    spent.minutes > budget.maxMinutes ||
    spent.toolCalls > budget.maxToolCalls;
  return over ? budget.onExceed : "none";
}

export interface BudgetExceeded {
  action: Exclude<BudgetAction, "none">;
  budget: TicketBudget;
  spent: TicketSpent;
}

/**
 * O2（2026-12-20 缺陷修复）：读票面预算/消耗并判超限。
 * 真实结算钩子 onTicketTerminal 用它在结算后执行 onExceed；坏数据按缺省/空容错。
 */
export function evaluateTicketBudget(ticket: Ticket): BudgetExceeded | null {
  const budget = parseBudget(ticket.budgetJson);
  if (!budget) return null;
  const spent = parseSpent(ticket.spentJson);
  const action = checkBudget(budget, spent);
  if (action === "none") return null;
  return { action, budget, spent };
}

/** 预算超限上报行（只含数字与枚举，不含正文；append 到终态汇报）。 */
export function budgetNoticeLine(
  action: Exclude<BudgetAction, "none">,
  budget: TicketBudget,
  spent: TicketSpent,
  groupEffect = false,
): string {
  return ticketBudgetLine(action, budget, spent, groupEffect);
}

/**
 * O2：在跑判定（2026-12-20 缺陷修复）。
 * 非终态且未阻塞；正在 wake（waking 占槽）的票也算在跑——wake 异步清盘期间
 * blockedReason 还在磁盘上，不先占槽会让同批/并发终态重复放行。
 * 不再看 dependsOn：它是票的静态依赖字段，唤醒后仍在，不能当"没在跑"。
 */
function isRunningTicket(t: Ticket): boolean {
  return !isTerminal(t) && (!t.blockedReason || waking.has(t.id));
}

/** O2：双闸计数。running = 非终态且未阻塞（或正在 wake）；queued = blockedReason="queue"。 */
export interface GateSnapshot {
  running: number;
  queued: number;
  maxTickets: number;
  maxProcesses: number;
}
export function gateSnapshot(store: Store, groupId: string): GateSnapshot {
  const all = groupTickets(store, groupId);
  const running = all.filter(isRunningTicket).length;
  const queued = all.filter((t) => t.blockedReason === "queue").length;
  const limits = orchLimits();
  return { running, queued, ...limits };
}

/**
 * O2：判断一张就绪票是立刻启动还是排队。
 * 返回 "run" / "queue"。排队不失败——上层把票置 received + blockedReason="queue"。
 */
export function decideAdmission(
  store: Store,
  groupId: string,
  ticketId: string,
): "run" | "queue" {
  const all = groupTickets(store, groupId);
  const running = all.filter((t) => t.id !== ticketId && isRunningTicket(t)).length;
  const { maxTickets, maxProcesses } = orchLimits();
  // 一张票 = 一个执行进程（pool worker 或 host worker 1:1），两闸同源取严者；
  // 两个 env 都真正生效，避免配了 maxProcesses 却不生效的配置谎言。
  const limit = Math.min(maxTickets, maxProcesses);
  return running < limit ? "run" : "queue";
}

/**
 * O2：从 queue 里取 FIFO 的一张（created_at 升序）。
 * exclude：本轮已处理集合（wake 异步清盘前同一张会被反复查到，出队循环用它跳过）。
 */
export function nextQueued(
  store: Store,
  groupId: string,
  exclude?: ReadonlySet<string>,
): Ticket | null {
  const all = groupTickets(store, groupId);
  const queued = all
    .filter((t) => t.blockedReason === "queue" && !exclude?.has(t.id))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  return queued[0] ?? null;
}

// ---------------------------------------------------------------------------
// O3：级联取消 + 审批聚合
// ---------------------------------------------------------------------------

/**
 * O3：取一个父票的全部后代（递归 childrenOf）。顺序：子在前、父在后——
 * 取消时先停子票、再把自己置终态，避免"父已终态但子还在跑"。
 */
export function cancellationOrder(store: Store, parentId: string): string[] {
  const out: string[] = [];
  const visit = (id: string): void => {
    for (const child of store.childrenOf(id)) {
      visit(child.id);
      out.push(child.id);
    }
  };
  visit(parentId);
  out.push(parentId);
  // 去重保序：一张票理论上只有一个父；防御异常数据造成的重复中止。
  return [...new Set(out)];
}

/** O3：审批聚合的数据准备——把一个 group 的票按 ticketId 分组，供 API 返回聚合视图。 */
export interface ApprovalAggregate {
  groupId: string;
  tickets: Array<{ ticketId: string; pending: number }>;
}
export function prepareApprovalAggregate(
  store: Store,
  groupId: string,
  pendingByTicket: (ticketId: string) => number,
): ApprovalAggregate {
  const tickets = observationTickets(store, groupId).map((t) => ({
    ticketId: t.id,
    pending: pendingByTicket(t.id),
  }));
  return { groupId, tickets };
}

// ---------------------------------------------------------------------------
// O4：观察面板
// ---------------------------------------------------------------------------

export interface OrchestrationNode {
  ticketId: string;
  prompt: string;
  /** 建票时间（ISO）；模板映射按它排子票顺序（2026-12-20 阶段 2.6）。 */
  createdAt?: string;
  status: TicketStatus;
  parentTicketId?: string;
  groupId?: string;
  dependsOn: string[];
  blockedReason?: string;
  budget: TicketBudget | null;
  spent: TicketSpent;
  lastAction?: string;
  lastHeartbeat?: string;
  /** 执行器 id（2026-12-12 二期 E）：组行显示「执行器 / 配置」用；老票没有就不出现。 */
  employee?: Ticket["employee"];
  /** 命名工人配置名（票面快照，2026-12-12 二期 E）；未配 / 老票不出现。 */
  profileName?: string;
  /** 本组内直接子票数（2026-12-12 二期 E，纯增量）。 */
  childrenCount: number;
  /** 已作废位（2026-12-12 二期 E）：只投影服务端簿记，不改原始 status。 */
  canceled?: boolean;
}
export interface OrchestrationView {
  groupId: string;
  enabled: boolean;
  nodes: OrchestrationNode[];
  /** 三个数：在跑 / 排队 / 今日失败率（0–1）。 */
  stats: { running: number; queued: number; failureRate: number };
  /** 事件回放入口参数：前端拿它调 /api/v1/agent/events?scope=ticket&id=... */
  replay: { scope: "ticket"; ids: string[] };
}

/**
 * O4：构造观察面板数据。enabled=false 时节点列表为空（等于能力未启用），
 * 不读新列——回滚路径连新列都不碰。
 *
 * `canceledIds` 是任务中心同一本作废簿记（2026-12-12 二期 E）：组取消后票面 status
 * 未必立刻变，但「已作废」是服务端事实，观察视图按同一口径投影，前端不本地造。
 */
export function buildOrchestrationView(
  store: Store,
  groupId: string,
  enabled: boolean,
  canceledIds: Set<string> = new Set(),
): OrchestrationView {
  const empty: OrchestrationView = {
    groupId,
    enabled,
    nodes: [],
    stats: { running: 0, queued: 0, failureRate: 0 },
    replay: { scope: "ticket", ids: [] },
  };
  if (!enabled) return empty;
  const all = observationTickets(store, groupId);
  const childCount = new Map<string, number>();
  for (const ticket of all) {
    if (!ticket.parentTicketId) continue;
    childCount.set(
      ticket.parentTicketId,
      (childCount.get(ticket.parentTicketId) ?? 0) + 1,
    );
  }
  const nodes: OrchestrationNode[] = all.map((t) => ({
    ticketId: t.id,
    prompt: t.prompt.slice(0, 200),
    ...(t.created_at ? { createdAt: t.created_at } : {}),
    status: t.status,
    ...(t.parentTicketId ? { parentTicketId: t.parentTicketId } : {}),
    ...(t.groupId ? { groupId: t.groupId } : {}),
    dependsOn: t.dependsOn ?? [],
    ...(t.blockedReason ? { blockedReason: t.blockedReason } : {}),
    budget: parseBudget(t.budgetJson),
    spent: parseSpent(t.spentJson),
    ...(t.lastAction ? { lastAction: t.lastAction } : {}),
    ...(t.lastHeartbeat ? { lastHeartbeat: t.lastHeartbeat } : {}),
    ...(t.employee ? { employee: t.employee } : {}),
    ...(t.options?.workerProfile?.name
      ? { profileName: String(t.options.workerProfile.name).trim() }
      : {}),
    childrenCount: childCount.get(t.id) ?? 0,
    ...(canceledIds.has(t.id) ? { canceled: true } : {}),
  }));
  const running = nodes.filter(
    (n) => !isTerminalLike(n.status) && !n.blockedReason,
  ).length;
  const queued = nodes.filter((n) => n.blockedReason === "queue").length;
  const today = new Date().toISOString().slice(0, 10);
  const todayNodes = all.filter((t) => t.created_at.startsWith(today));
  const failed = todayNodes.filter((t) => t.status === "failed" || t.status === "aborted").length;
  const finished = todayNodes.filter((t) => isTerminal(t)).length;
  return {
    groupId,
    enabled: true,
    nodes,
    stats: {
      running,
      queued,
      failureRate: finished > 0 ? failed / finished : 0,
    },
    replay: { scope: "ticket", ids: nodes.map((n) => n.ticketId) },
  };
}
function isTerminalLike(status: TicketStatus): boolean {
  return TERMINAL.has(status);
}

/**
 * O2：把预算/消耗写回票面（spent_json 落盘，ticket.json 是事实源）。
 * 纯数据函数：实际写库由上层用 store.saveTicket 完成。
 */
export function withSpend(ticket: Ticket, spent: TicketSpent): Ticket {
  return { ...ticket, spentJson: spent };
}

/** O2：构造 wake 请求（复用 startDelegation 的 wakeTicketId 路径，不另写执行器）。 */
export function wakeRequest(
  ticket: Ticket,
  workRoot: string,
): ChancellorRequest {
  return {
    wakeTicketId: ticket.id,
    requirement: ticket.prompt,
    workRoot,
    ...(ticket.options.maxTasks ? { maxTasks: ticket.options.maxTasks } : {}),
  };
}

/**
 * O1/O2 运行时桥（由 startDelegation 的 settle 钩子调用）。
 *
 * 依赖注入：runtime.run 就是 startDelegation 用的同一个 chancellor 入口，
 * wake 请求通过 ChancellorRequest.wakeTicketId 复用原票、不新建。
 */
export interface OrchestrationRuntime {
  run: (
    request: ChancellorRequest,
    options: { signal?: AbortSignal },
  ) => Promise<{ ticketId: string; status: string; line: string }>;
  workRoot: string;
  log?: (line: string) => void;
  /**
   * O2 预算超限上报（2026-12-20）：由宿主接到终态汇报，让总管/用户看见；
   * 不传 = 只落 state 事件（单测与旧调用方零改动）。
   */
  notifyBudget?: (
    ticket: Ticket,
    action: Exclude<BudgetAction, "none">,
    budget: TicketBudget,
    spent: TicketSpent,
    /** 阶段 4.4：STOP_LOSS 开时为 true，宿主给行追加组效果（旧假件忽略第 5 参不影响） */
    groupEffect?: boolean,
  ) => void;
  /** 阶段 2.3 验收检查的测试注入（生产不传）。 */
  acceptanceDeps?: AcceptanceRunDeps;
}

/** 唤醒单张阻塞票（依赖满足 / 槽位空出），跑完后递归触发下一轮释放。 */
export function wakeBlockedTicket(
  ticketId: string,
  runtime: OrchestrationRuntime,
  enabled: boolean,
): void {
  if (!enabled || !ticketId || waking.has(ticketId)) return;
  waking.add(ticketId);
  void runtime
    .run(
      {
        wakeTicketId: ticketId,
        requirement: "", // chancellor 从 ticket.json 读原始 prompt
        workRoot: runtime.workRoot,
      },
      {},
    )
    .then((result) => {
      onTicketTerminal(ticketId, result.status, runtime, enabled);
    })
    .catch((error) => {
      const detail = error instanceof Error ? error.message : String(error);
      runtime.log?.(`[orch] 唤醒失败（不影响主链路） ticket=${ticketId.slice(0, 12)}: ${detail.slice(0, 160)}`);
    })
    .finally(() => {
      waking.delete(ticketId);
    });
}

/** 子票检查是否全部收口（功能关 / 无检查 / 已收口验证）。 */
function childrenChecksClosed(store: Store, children: Ticket[]): boolean {
  return children.every((child) => verificationClosed("ticket", child.id));
}

function maybeSummarizeParent(
  store: Store,
  parentId: string,
  runtime: OrchestrationRuntime,
  enabled: boolean,
): void {
  const children = store.childrenOf(parentId);
  if (children.length === 0) return;
  if (!children.every(isTerminal)) return;
  if (!childrenChecksClosed(store, children)) return;
  if (shouldSummarize(store, parentId, summaryMarked)) {
    summarizing.add(parentId);
    runtime.log?.(`[orch] 父票收齐，触发汇总 ticket=${parentId.slice(0, 12)}`);
    runParentSummary(parentId, runtime, enabled, store);
  }
}

/**
 * 子票检查收口（或启动清扫 abandoned）后复审父票汇总：幂等（summarized 事件 +
 * 进程内占位）。只复审直接父票，不触发其它终态钩子动作。
 */
export function reviewParentSummaryForTicket(
  ticketId: string,
  runtime: OrchestrationRuntime,
  enabled: boolean,
): void {
  if (!enabled || !ticketId) return;
  try {
    const store = new Store(runtime.workRoot);
    try {
      const ticket = readTicket(store, ticketId);
      if (!ticket?.parentTicketId) return;
      maybeSummarizeParent(store, ticket.parentTicketId, runtime, enabled);
    } finally {
      store.close();
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    runtime.log?.(`[orch] 汇总复审异常（不影响主链路）: ${detail.slice(0, 160)}`);
  }
}

/**
 * 单票进入终态后的编排钩子（2026-12-20 缺陷修复后：canceled/failed 也调用）。
 *
 * 顺序：
 * 1. 预算止损：读 budget/spent 跑 checkBudget；pause 置组暂停标记不调度新票，
 *    degrade 跳过父汇总，escalate 上报；写 state phase=budget 并通知宿主；
 * 2. 失败依赖传播：failed/aborted/canceled 的票让依赖它的未终态兄弟明确 failed；
 * 3. 依赖释放 + 队列 FIFO 出队：pause 时不调度；双闸超限改 blockedReason=queue；
 * 4. 父票收齐 → 汇总（pause/degrade 跳过）。
 * 全程 try/catch 包住，失败只 warn，绝不拖垮结算主流程。
 */
export function onTicketTerminal(
  ticketId: string,
  status: string,
  runtime: OrchestrationRuntime,
  enabled: boolean,
): void {
  if (!enabled || !ticketId) return;
  try {
    const store = new Store(runtime.workRoot);
    try {
      const ticket = readTicket(store, ticketId);
      if (!ticket?.groupId) return;
      const groupId = ticket.groupId;
      const effectiveStatus = status === "canceled" ? "aborted" : status;
      // canceled/failed 也把票面补到终态：父汇总（childrenOf 按状态判终态）与
      // 依赖传播都读磁盘 ticket.json，不能停在 received/dispatching。
      if (
        (effectiveStatus === "failed" || effectiveStatus === "aborted") &&
        !isTerminal(ticket)
      ) {
        delete ticket.blockedReason;
        store.setTicketStatus(
          ticket,
          effectiveStatus as TicketStatus,
          ticket.error ?? (status === "canceled" ? "已取消" : "未完成"),
        );
      }

      // 1) 预算止损（checkBudget 的真实执行方；阶段 4.4：同组去重 + escalate 每票一次）
      const exceeded = evaluateTicketBudget(ticket);
      if (exceeded) {
        const alreadyMarked =
          ticket.blockedReason === "budget" || ticket.blockedReason === "budget_degraded";
        if (!alreadyMarked) {
          const stopOn = stopLossEnabled();
          let report = true;
          let mark = exceeded.action === "pause" || exceeded.action === "degrade";
          let groupEffect = false;
          if (stopOn) {
            if (mark) {
              const marker = exceeded.action === "pause" ? "budget" : "budget_degraded";
              // 同组已有任一票带同一预算标记 → 不再报，也不再给本票写标记（状态层去重）。
              const groupMarked = groupTickets(store, groupId).some(
                (t) => t.id !== ticketId && t.blockedReason === marker,
              );
              if (
                groupMarked ||
                !stopLossDeduper.shouldReport(
                  `ticket-group:${groupId}:budget:${exceeded.action}`,
                )
              ) {
                report = false;
                mark = false;
              } else {
                groupEffect = true;
              }
            } else if (exceeded.action === "escalate") {
              // escalate 不写 blockedReason、不阻断调度，仍每票只报一次。
              report = stopLossDeduper.shouldReport(`ticket:${ticketId}:escalate`);
              groupEffect = report;
            }
          }
          if (report) {
            emitOrchestrationState(ticketId, "budget", {
              action: exceeded.action,
              tokens: exceeded.spent.tokens,
              minutes: exceeded.spent.minutes,
              toolCalls: exceeded.spent.toolCalls,
              maxTokens: exceeded.budget.maxTokens,
              maxMinutes: exceeded.budget.maxMinutes,
              maxToolCalls: exceeded.budget.maxToolCalls,
            });
            if (mark) {
              ticket.blockedReason = exceeded.action === "pause" ? "budget" : "budget_degraded";
              store.saveTicket(ticket);
            }
            try {
              runtime.notifyBudget?.(
                ticket,
                exceeded.action,
                exceeded.budget,
                exceeded.spent,
                groupEffect,
              );
            } catch {
              /* 上报钩子异常不影响结算 */
            }
          }
        }
      }
      const before = groupTickets(store, groupId);
      const paused = before.some((t) => t.blockedReason === "budget");
      const degraded = before.some((t) => t.blockedReason === "budget_degraded");

      // 2) 失败依赖传播（canceled/failed/aborted 不永久卡住兄弟）
      let propagated: Ticket[] = [];
      if (status === "canceled" || status === "failed" || status === "aborted") {
        const failedIds = new Set<string>([ticketId]);
        propagated = propagateFailedDependencies(store, groupId, failedIds);
      }

      // 3) 依赖释放 + 队列 FIFO 出队（pause 时不调度新票）
      if (!paused) {
        const all = groupTickets(store, groupId);
        const depsReady = all
          .filter((t) => t.blockedReason === "deps" && depsSatisfied(t, all))
          .sort((a, b) => a.created_at.localeCompare(b.created_at));
        const attempted = new Set<string>();
        let depIndex = 0;
        while (true) {
          const depNext =
            depIndex < depsReady.length && !attempted.has(depsReady[depIndex]!.id)
              ? depsReady[depIndex]!
              : null;
          const queueNext = nextQueued(store, groupId, attempted);
          let candidate: Ticket | null = null;
          if (depNext && queueNext) {
            candidate = queueNext.created_at < depNext.created_at ? queueNext : depNext;
          } else {
            candidate = queueNext ?? depNext;
          }
          if (!candidate) break;
          attempted.add(candidate.id);
          if (depNext && candidate.id === depNext.id) depIndex += 1;
          if (!depsSatisfied(candidate, all)) continue;
          const admission = decideAdmission(store, groupId, candidate.id);
          if (admission === "queue") {
            if (candidate.blockedReason !== "queue") {
              candidate.blockedReason = "queue";
              store.saveTicket(candidate);
              emitOrchestrationState(candidate.id, "queued", { group: groupId });
            }
            continue;
          }
          // 仍保留 deps/queue 标记（chancellor wakeTicket 要求阻塞态），靠 waking 占槽 +
          // 去重，防止同批 / 并发终态重入一起放行。
          store.saveTicket(candidate);
          emitOrchestrationState(candidate.id, "deps_released", { group: groupId });
          wakeBlockedTicket(candidate.id, runtime, enabled);
        }
      }

      // 4) 父票收齐 → 汇总（pause/degrade 不发起新模型轮；阶段 4.2：还要等子票检查收口）
      if (!paused && !degraded) {
        const parentIds = new Set<string>();
        if (ticket.parentTicketId) parentIds.add(ticket.parentTicketId);
        for (const child of propagated) {
          if (child.parentTicketId) parentIds.add(child.parentTicketId);
        }
        for (const parentId of parentIds) {
          maybeSummarizeParent(store, parentId, runtime, enabled);
        }
      }
    } finally {
      store.close();
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    runtime.log?.(`[orch] 终态钩子异常（不影响结算）: ${detail.slice(0, 160)}`);
  }
}

/**
 * 失败依赖传播：把依赖 failed/aborted/canceled 票的未终态兄弟置 failed 终态，
 * 递归到不动点。只处理 blockedReason=deps|queue 的等待票；不唤醒、不启动。
 */
function propagateFailedDependencies(
  store: Store,
  groupId: string,
  failedIds: Set<string>,
): Ticket[] {
  const changed: Ticket[] = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    const all = groupTickets(store, groupId);
    const byId = new Map(all.map((t) => [t.id, t]));
    for (const ticket of all) {
      if (isTerminal(ticket)) continue;
      if (ticket.blockedReason !== "deps" && ticket.blockedReason !== "queue") continue;
      const deps = ticket.dependsOn ?? [];
      if (deps.length === 0) continue;
      let badDep: string | null = null;
      for (const depId of deps) {
        if (failedIds.has(depId)) {
          badDep = depId;
          break;
        }
        const dep = byId.get(depId);
        if (dep && (dep.status === "failed" || dep.status === "aborted")) {
          badDep = depId;
          break;
        }
      }
      if (!badDep) continue;
      delete ticket.blockedReason;
      store.setTicketStatus(ticket, "failed", `依赖未完成：${badDep}`);
      emitOrchestrationState(ticket.id, "blocked", {
        reason: "deps_failed",
        dep: badDep,
      });
      failedIds.add(ticket.id);
      changed.push(ticket);
      progressed = true;
    }
  }
  return changed;
}

function readTicket(store: Store, ticketId: string): Ticket | null {
  return readJson<Ticket>(path.join(store.ticketDir(ticketId), "ticket.json"));
}

/**
 * 进程内汇总占位：shouldSummarize 写 summarized 事件之后立即加入，
 * 用于挡住「同一父票的多个子票并发终态」以及 EVENT_LOG=off（emitEvent 空操作）时的重复触发。
 * 占位不回滚——汇总轮失败也只记 error 事件，不重试，避免无限重跑（幂等优先）。
 */
const summarizing = new Set<string>();

/** summarize 去重标记：进程内占位 + event_log 的 summarized 事件，任一命中即视为已汇总。 */
function summaryMarked(parentId: string): boolean {
  if (summarizing.has(parentId)) return true;
  try {
    const result = queryEvents({ scope: "ticket", scopeId: parentId, limit: 1000 });
    return result.events.some(
      (e) => e.kind === "state" && (e.data as Record<string, unknown> | null)?.phase === "summarized",
    );
  } catch {
    return false;
  }
}

/** 测试用：清掉进程内汇总占位（生产不调用）。 */
export function resetSummarizingForTest(): void {
  summarizing.clear();
}

/** 测试用：清掉进程内唤醒占槽（生产不调用）。 */
export function resetWakingForTest(): void {
  waking.clear();
}

/** 默认开关：chancellor 侧读裸 env（和 config.ts 同风格）。 */
export function enabledFromEnv(): boolean {
  return orchestrationEnabled();
}
