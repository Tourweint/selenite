/**
 * 审批卡按 group 聚合（2026-12-07 E 批 O3，只改展示；2026-12-20 收口最近模式与范围）。
 *
 * 一张「按组汇总卡」→ 展开逐条 → 点条看原卡（复用 approval-pop.js 的 approvalPopupCard）。
 * 批准仍逐条走 decideGlobalApproval(callId, "approve")（= POST /approvals/:callId）；
 * 「全部批准」只对本卡票集合内的可见 callId 逐条串行调用，绝不新增批量放行语义。
 * 查询不带群聊 id（最近模式）；关开关（后端 enabled:false）时不画汇总卡，回旧的非聚合视图。
 */

import {
  approvalPopupCard,
  approvalPopItems,
  approvalPopVisible,
  decideGlobalApproval,
  renderApprovalPopups,
} from "./approval-pop.js";
import { chevSvg } from "./icons.js";
import { request } from "./net.js";
import { toast } from "./ui-atoms.js";
import { approvableItemsForGroup, groupApprovalsByTicket } from "./orchestration-view.js";

const HOST_ID = "approval-aggregate";
let aggregateEnabled = false;
let aggregateView = null;
let expanded = false;
let activeTicketId = "";

function host() {
  let node = document.getElementById(HOST_ID);
  if (!node) {
    node = document.createElement("div");
    node.id = HOST_ID;
    document.body.append(node);
  }
  return node;
}

/**
 * 只读 GET（最近模式，不带 group；2026-12-20 收口不再读群聊 id）；
 * 关开关 / 400 / 异常都回 enabled:false，退回非聚合视图，不弹 toast。
 */
export async function loadApprovalAggregate() {
  try {
    const response = await request("/api/v1/agent/approvals/aggregate", { cache: "no-store" });
    if (!response.ok) return { enabled: false, groupId: "", tickets: [] };
    const data = await response.json().catch(() => null);
    if (!data || data.enabled === false || !Array.isArray(data.tickets)) {
      return { enabled: false, groupId: "", tickets: [] };
    }
    return { enabled: true, groupId: data.groupId || "", tickets: data.tickets };
  } catch {
    return { enabled: false, groupId: "", tickets: [] };
  }
}

/** 汇总卡：一张卡列各票 pending 数；「全部批准」逐条串行调 decideGlobalApproval。 */
export function renderApprovalAggregate(view, items) {
  const box = host();
  box.replaceChildren();
  if (!view?.enabled) return null;
  const tickets = Array.isArray(view.tickets) ? view.tickets : [];
  const byTicket = groupApprovalsByTicket(items, tickets);
  const card = document.createElement("div");
  card.className = "approval-agg";
  const head = document.createElement("div");
  head.className = "approval-agg-head";
  head.innerHTML = `<span class="approval-agg-title">按组审批汇总</span>${chevSvg("approval-pop-caret chev")}`;
  head.setAttribute("role", "button");
  head.setAttribute("tabindex", "0");
  head.setAttribute("aria-expanded", expanded ? "true" : "false");
  head.addEventListener("click", () => {
    expanded = !expanded;
    head.setAttribute("aria-expanded", expanded ? "true" : "false");
    list.hidden = !expanded;
  });
  card.append(head);
  const list = document.createElement("div");
  list.className = "approval-agg-list";
  list.hidden = !expanded;
  for (const ticket of tickets) {
    const ticketId = String(ticket.ticketId || "");
    const rows = byTicket.get(ticketId) || [];
    const row = document.createElement("div");
    row.className = "approval-agg-row";
    const label = document.createElement("button");
    label.type = "button";
    label.className = "approval-agg-ticket";
    label.textContent = ticketId;
    label.title = "看这张票的审批明细";
    label.addEventListener("click", () => {
      activeTicketId = activeTicketId === ticketId ? "" : ticketId;
      renderApprovalAggregate(view, items);
    });
    const count = document.createElement("span");
    count.className = "approval-agg-pending";
    count.textContent = `待批 ${Number(ticket.pending) || 0}`;
    row.append(label, count);
    list.append(row);
    if (activeTicketId === ticketId) {
      for (const item of rows) list.append(approvalItemRow(item));
    }
  }
  const approveAll = document.createElement("button");
  approveAll.type = "button";
  approveAll.className = "approval-agg-approve-all";
  approveAll.textContent = "全部批准";
  approveAll.title = "逐条批准本卡票集合内的可见审批（不跳过任何一条）";
  approveAll.addEventListener("click", () => {
    const visible = Array.isArray(items) ? items.filter(approvalPopVisible) : [];
    // P3（2026-12-20）：只放行本卡返回票集合内的可见项，不把全局其它待办一起批掉。
    const approvable = approvableItemsForGroup(visible, tickets);
    void approveVisible(approvable);
  });
  card.append(list, approveAll);
  box.append(card);
  return card;
}

function approvalItemRow(item) {
  const wrap = document.createElement("div");
  wrap.className = "approval-pop-list";
  const row = document.createElement("button");
  row.type = "button";
  row.className = "approval-pop-item";
  row.dataset.callId = item.callId;
  row.textContent = `查看原卡 · ${item.callId}`;
  row.addEventListener("click", () => void showOriginalCard(item));
  wrap.append(row);
  return wrap;
}

/** 点条看原卡：复用 approval-pop.js 的卡片生成器，并在群里显示。 */
function showOriginalCard(item) {
  const card = approvalPopupCard(item);
  const box = host();
  box.replaceChildren(card);
  card.querySelector(".approval-pop-close")?.addEventListener("click", () => {
    activeTicketId = "";
    renderApprovalAggregate(aggregateView, approvalPopItems);
  });
}

/** 全部批准：只对当前可见 callId 逐条串行调用，绝不并发、绝不批量端点。 */
async function approveVisible(items) {
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.callId) continue;
    await decideGlobalApproval(item.callId, "approve");
  }
  toast("已逐条处理可见审批");
  renderApprovalPopups();
}

/** 侧栏刷新钩子：拉最近模式聚合视图（不带群聊 id）；关开关时清空汇总卡回旧视图。 */
export async function refreshApprovalAggregate() {
  const view = await loadApprovalAggregate();
  aggregateEnabled = view.enabled;
  aggregateView = view;
  if (!aggregateEnabled) {
    host().replaceChildren();
    return null;
  }
  return renderApprovalAggregate(view, approvalPopItems);
}

/* 纯副作用入口：与审批浮窗同频（5s）轮询；页面隐藏 / stopped 跳过，
 * 不改 approval-pop.js 的既有刷新路径（两个模块各自独立，避免循环依赖）。 */
const AGGREGATE_POLL_MS = 5000;
let aggregateTimer = 0;

function startAggregateWatch() {
  if (aggregateTimer) return;
  aggregateTimer = setInterval(() => {
    if (document.body.dataset.runtime === "stopped") {
      host().replaceChildren();
      return;
    }
    if (document.visibilityState === "hidden") return;
    void refreshApprovalAggregate();
  }, AGGREGATE_POLL_MS);
}

startAggregateWatch();
