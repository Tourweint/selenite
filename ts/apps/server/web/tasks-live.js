/**
 * 取消 / 重试 / 任务事件
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 2026-12-12 P2 拆任务中心：列表页轮询 / 列表重绘 / 任务页按钮代理删除；
 * 这里只留 SSE 事件落到 state.tickets、取消 / 重试动作（会话页执行抽屉复用）
 * 与目录刷新。`/tickets` 不再驱动任何列表。
 */

import { el } from "./dom.js";
import { request } from "./net.js";
import { syncChatLiveIndicator } from "./chat-open.js";
import { refreshChatsIfChanged } from "./chats-list.js";
import { openAddProjectModal, openCreateProjectModal, setModalHint } from "./project-modal.js";
import { currentRoute } from "./route.js";
import { openSecMenu } from "./sec-menu.js";
import { state } from "./state.js";
import { syncChiefCount } from "./tasks-board.js";
import { loadTickets } from "./tickets-data.js";
import { refreshRunGlow, setBackgroundRunResolver } from "./tool-chips-glow.js";
import { BADGE_POLL_MS, PHASE_STATUS, TASKS_POLL_MS } from "./tasks-model.js";
import { renderReview } from "./tasks-review.js";
import { closeModal, openModal, toast } from "./ui-atoms.js";

/**
 * 派单跨轮（2026-12-06）：主对话那一轮结束后，delegate 块标成「已转后台」，
 * 但只要票还在执行，全页流光层仍把 `data-bg-ticket` 块当活跃载体——
 * 用户在总管页就看到「工作 N 步」折叠条上还有一份动画，而不是任务在跑却满屏静止。
 * 票到终态（或取消）后 resolver 返回 false，流光自动落定。
 */
const BACKGROUND_ACTIVE = new Set(["received", "planning", "dispatching", "running"]);
setBackgroundRunResolver((ticketId) => {
  const ticket = Array.isArray(state.tickets)
    ? state.tickets.find((item) => item.id === ticketId)
    : null;
  return Boolean(ticket && BACKGROUND_ACTIVE.has(String(ticket.status || "")));
});

/* ── 取消 / 重试（扫尾批 1 A1）─────────────────────────────
 * 作废 = harness 侧不再汇报、不写回对话；执行端可能继续跑完、产物照常落盘。
 * 取消不可逆所以走确认弹窗；重试直接调端点。操作后本地立即置态 + 刷新列表缓存。 */
async function performTicketAction(ticketId, action) {
  try {
    const response = await request(`/api/v1/tickets/${encodeURIComponent(ticketId)}/${action}`, {
      method: "POST",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data?.message || `没成功：HTTP ${response.status}`);
      return false;
    }
    const ticket = state.tickets.find((item) => item.id === ticketId);
    if (ticket && action === "cancel") {
      ticket.canceled = true;
      ticket.status = "canceled";
    }
    toast(action === "cancel" ? "已作废" : "已重派新单");
    await loadTickets({ force: true });
    return true;
  } catch (error) {
    if (error.message !== "forbidden") toast(`没成功：${error.message}`);
    return false;
  }
}

function confirmCancelTicket(ticketId) {
  openModal("作废这张任务单", (body) => {
    body.innerHTML = `
      <p class="modal-desc">作废后，执行端可能继续跑完、产物照常落盘，但它不再汇报、也不会把结果写回对话。此操作不可逆。</p>
      <p class="modal-hint" id="tk-cancel-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>暂不作废</button>
        <button class="modal-danger" type="button" id="tk-cancel-confirm">确认作废</button>
      </div>`;
    const hint = body.querySelector("#tk-cancel-hint");
    const confirm = body.querySelector("#tk-cancel-confirm");
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
    confirm?.addEventListener("click", async () => {
      if (confirm.disabled) return;
      confirm.disabled = true;
      const ok = await performTicketAction(ticketId, "cancel");
      if (ok) closeModal();
      else {
        setModalHint(hint, "作废没成功，稍后再试一次");
        confirm.disabled = false;
      }
    });
  });
}

let chatsSyncTimer = 0;
/**
 * 智能体目录（`/agent/chats` 的 chats[]，2026-12-12 P1）不会随 delegate 事件自己刷新：
 * 新单派出去后要等页面重载才看得见（2026-12-10 用户实测：「只能看到派发中」，
 * 左侧找不到这张任务的会话）。新单 / 终态时通知 chats-list 轻量重拉一次。
 */
function scheduleChatsSync(delay = 900) {
  clearTimeout(chatsSyncTimer);
  chatsSyncTimer = setTimeout(() => {
    chatsSyncTimer = 0;
    window.dispatchEvent(new Event("lifediary:refresh-chats"));
  }, delay);
}

function applyTicketEvent(event) {
  const ticketId = event.ticketId;
  if (!ticketId) return;
  const status = PHASE_STATUS[event.phase];
  if (!status) return;
  const now = new Date().toISOString();
  let ticket = state.tickets.find((item) => item.id === ticketId);
  const isNew = !ticket;
  if (!ticket) {
    // 新单：先放一张临时单，完整字段由目录 / 回顾页的后续拉取补齐。
    ticket = {
      id: ticketId,
      prompt: event.message || "刚派出去的任务单",
      status,
      domain: event.domain || null,
      project: event.project || null,
      total: 0,
      passed: 0,
      employee: null,
      updated_at: now,
      error: null,
      parentTicketId: null,
      conversationId: event.conversationId || null,
    };
    state.tickets.unshift(ticket);
  }
  ticket.status = status;
  if (Number.isFinite(event.done)) ticket.passed = event.done;
  if (Number.isFinite(event.total)) ticket.total = event.total;
  if (event.domain) ticket.domain = event.domain;
  if (event.project) ticket.project = event.project;
  if (event.lastAction) ticket.lastAction = event.lastAction;
  if (event.lastHeartbeat) ticket.lastHeartbeat = event.lastHeartbeat;
  if (event.waitingOn) ticket.waitingOn = event.waitingOn;
  if (event.conversationId) ticket.conversationId = event.conversationId;
  ticket.updated_at = event.lastHeartbeat || now;
  syncChiefCount();
  // 派单跨轮的主对话动画跟着票状态走：running → 继续亮，done/失败 → 立刻落定。
  refreshRunGlow();
  // 新单刚建的任务会话要出现在左侧；终态要让侧栏的灯从"在跑"落到 done/failed。
  const terminalPhase =
    event.phase === "done" ||
    event.phase === "failed" ||
    event.phase === "needs_you" ||
    event.phase === "aborted";
  if (isNew || terminalPhase) scheduleChatsSync(isNew ? 1_500 : 600);
}

function autoSyncTick() {
  if (document.hidden || state.ticketsLoading) return;
  const route = currentRoute();
  if (route === "settings") return;
  // 会话实时视图（2026-12-10）：状态行按最新任务清单重算；侧栏任务灯 / 会话行
  // 在票状态变化时轻量重拉（8s 节流在 refreshChatsIfChanged 内）。
  syncChatLiveIndicator();
  void refreshChatsIfChanged();
  // 正在对话且 SSE 在流：delegate / attention 会增量更新，不叠加请求
  if (state.sending && route === "chat") return;
  // 今日回顾按票分日，20s 一拍；其它页面只维护总管活跃单计数与会话内执行状态，
  // 走 60s 低频兜底。任务中心列表已拆，这里不再有任何列表重绘。
  const gap = route === "review" ? TASKS_POLL_MS : BADGE_POLL_MS;
  if (state.ticketsFetchedAt && Date.now() - state.ticketsFetchedAt < gap) return;
  const pending = loadTickets({ force: true });
  if (route === "review") {
    void pending.then(() => {
      if (currentRoute() === "review") renderReview();
    });
  }
}

/* 切回页面立刻补一拍（2026-12-05 从领域概览页迁来：该页删除后这条监听无别处承载）。 */
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) autoSyncTick();
});

/* 项目 ⋯（2026-11-14 由 ＋ 改）：两个入口——新建项目 / 添加已有项目。
   菜单只留动作本身（2026-11-22 用户口径：不要解释行）；两个动作的差别在各自弹窗里看。 */
el.secProjectsMore?.addEventListener("click", () => {
  openSecMenu(el.secProjectsMore, [
    { label: "新建项目", run: () => openCreateProjectModal() },
    { label: "添加项目", run: () => openAddProjectModal() },
  ]);
});

export { applyTicketEvent, autoSyncTick, confirmCancelTicket, performTicketAction };
