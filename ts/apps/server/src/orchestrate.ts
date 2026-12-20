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

/** 对外可见的编排能力开关：apps 侧活读 flagEnabled，chancellor 侧读裸 env。 */
export type EnabledFn = () => boolean;

const TERMINAL = new Set<TicketStatus>(["done", "needs_you", "idle", "failed", "aborted"]);
const DONE = new Set<TicketStatus>(["done"]);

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
  phase: "blocked" | "deps_released" | "summarized" | "budget" | "queued" | "canceled",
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

/** 汇总轮证据整理：从子票的 REPORT.md 取摘要 + 证据；无证据字段直接标记 NO_EVIDENCE_MARK。 */
export interface SummaryInput {
  ticketId: string;
  summary: string;
  evidence: string[];
}
export function collectSummaryInputs(store: Store, parentId: string): SummaryInput[] {
  return store.childrenOf(parentId).map((child) => {
    const dir = store.ticketDir(child.id);
    let raw = "";
    try {
      raw = fs.readFileSync(path.join(dir, "REPORT.md"), "utf8");
    } catch {
      raw = "";
    }
    const artifacts = extractArtifacts(raw);
    const summary = extractSummary(raw) || child.lastAction || "(无摘要)";
    return {
      ticketId: child.id,
      summary: summary.slice(0, 240),
      evidence: artifacts.length > 0 ? artifacts : [NO_EVIDENCE_MARK],
    };
  });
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
  const lines = [
    `【编排汇总】父票 ${parentId} 的子票已全部终态，以下是各子票的汇报与证据。`,
    "请据此在父票会话里做一轮汇总；标注「无证据」的结论不得当作已证实事实。",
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

/** O2：判定是否超预算 + 该做什么动作。未超返回 none。 */
export function checkBudget(budget: TicketBudget, spent: TicketSpent): BudgetAction {
  const over =
    spent.tokens > budget.maxTokens ||
    spent.minutes > budget.maxMinutes ||
    spent.toolCalls > budget.maxToolCalls;
  return over ? budget.onExceed : "none";
}

/** O2：双闸计数。running = 非终态且非阻塞的票；queued = blockedReason="queue"。 */
export interface GateSnapshot {
  running: number;
  queued: number;
  maxTickets: number;
  maxProcesses: number;
}
export function gateSnapshot(store: Store, groupId: string): GateSnapshot {
  const all = groupTickets(store, groupId);
  const running = all.filter(
    (t) => !isTerminal(t) && !t.blockedReason && !t.dependsOn?.length,
  ).length;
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
  const running = all.filter(
    (t) =>
      t.id !== ticketId &&
      !isTerminal(t) &&
      !t.blockedReason &&
      !t.dependsOn?.length,
  ).length;
  const { maxTickets, maxProcesses } = orchLimits();
  // 一张票 = 一个执行进程（pool worker 或 host worker 1:1），两闸同源取严者；
  // 两个 env 都真正生效，避免配了 maxProcesses 却不生效的配置谎言。
  const limit = Math.min(maxTickets, maxProcesses);
  return running < limit ? "run" : "queue";
}

/** O2：从 queue 里取 FIFO 的一张（created_at 升序）。 */
export function nextQueued(store: Store, groupId: string): Ticket | null {
  const all = groupTickets(store, groupId);
  const queued = all
    .filter((t) => t.blockedReason === "queue")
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
  status: TicketStatus;
  parentTicketId?: string;
  groupId?: string;
  dependsOn: string[];
  blockedReason?: string;
  budget: TicketBudget | null;
  spent: TicketSpent;
  lastAction?: string;
  lastHeartbeat?: string;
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
 */
export function buildOrchestrationView(
  store: Store,
  groupId: string,
  enabled: boolean,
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
  const nodes: OrchestrationNode[] = all.map((t) => ({
    ticketId: t.id,
    prompt: t.prompt.slice(0, 200),
    status: t.status,
    ...(t.parentTicketId ? { parentTicketId: t.parentTicketId } : {}),
    ...(t.groupId ? { groupId: t.groupId } : {}),
    dependsOn: t.dependsOn ?? [],
    ...(t.blockedReason ? { blockedReason: t.blockedReason } : {}),
    budget: parseBudget(t.budgetJson),
    spent: parseSpent(t.spentJson),
    ...(t.lastAction ? { lastAction: t.lastAction } : {}),
    ...(t.lastHeartbeat ? { lastHeartbeat: t.lastHeartbeat } : {}),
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
}

/** 进程内唤醒去重：同一张票不重复唤醒（wake 结果回来后钩子会重入）。 */
const waking = new Set<string>();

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

/**
 * 单票进入终态后的编排钩子。放 settle 的 settled 守卫之后、canceled 早退之后调用——
 * canceled 的单不算 done，不参与依赖释放 / 父汇总。
 *
 * 顺序：先唤醒依赖已满足的兄弟票（O1/O2），再判父票是否收齐（O1 汇总）。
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
      // cancelled / non-done 不触发依赖释放；depsSatisfied 只认 done。
      const released = readyBlockedTickets(store, ticket.groupId);
      for (const ready of released) {
        const admission = decideAdmission(store, ticket.groupId, ready.id);
        if (admission === "queue") {
          ready.blockedReason = "queue";
          store.saveTicket(ready);
          emitOrchestrationState(ready.id, "queued", { group: ticket.groupId });
          continue;
        }
        // 仍保留 deps 标记（chancellor wakeTicket 要求阻塞态），靠进程内 Set 去重，
        // 防止 wake 结果回来后钩子重入造成无限唤醒。
        store.saveTicket(ready);
        emitOrchestrationState(ready.id, "deps_released", { group: ticket.groupId });
        wakeBlockedTicket(ready.id, runtime, enabled);
      }
      // 父票收齐 → 汇总标记（幂等：shouldSummarize 先写 event_log summarized 事件，
      // 这里再叠一层进程内占位，EVENT_LOG=off 时也能挡住并发终态重复触发）。
      if (ticket.parentTicketId) {
        const already = (parentId: string): boolean => summaryMarked(parentId);
        if (shouldSummarize(store, ticket.parentTicketId, already)) {
          summarizing.add(ticket.parentTicketId);
          runtime.log?.(`[orch] 父票收齐，触发汇总 ticket=${ticket.parentTicketId.slice(0, 12)}`);
          runParentSummary(ticket.parentTicketId, runtime, enabled, store);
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

/** 默认开关：chancellor 侧读裸 env（和 config.ts 同风格）。 */
export function enabledFromEnv(): boolean {
  return orchestrationEnabled();
}
