/**
 * 任务中心 = 会话列表（2026-12-10）
 *
 * 一个任务就是一条 Agent 会话：列表只读 GET /api/v1/tickets（服务端把票号当 sessionId 下发），
 * 一行 = 一个会话；点行打开 `task-<票号>` 会话，点「详情」才进任务单执行详情。
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；旧看板（等你回话 / 在跑 / 打手 /
 * 今日回顾 / 已完结）于 2026-12-10 随「任务即会话」收口删除，只剩调度排队数与今日回顾页
 * 仍在用的小工具。模块顶层只做声明与事件监听注册，启动代码在入口 app.js 文末。
 */

import { openConversation } from "./chat-open.js";
import { el } from "./dom.js";
import { attr, esc } from "./markdown.js";
import { request } from "./net.js";
import { currentRoute, currentTicketId, go, tasksHash } from "./route.js";
import { state } from "./state.js";
import { employeeName, hideTasksState } from "./tasks-cards.js";
import { loadTickets } from "./tasks-kanban.js";
import { TASK_STATUS, employeeText, relativeTime } from "./tasks-model.js";
import { renderReview, shiftDayKey, todayKey } from "./tasks-review.js";
import { billBriefLine } from "./task-bill-model.js";

const SCHEDULER_POLL_MS = 10_000; // 调度状态最快 10s 拉一次（跟随 autoSyncTick 的 5s 心跳节流）

/** 压空格 + 截断；空串原样返回，让调用方自己兜底文案 */
function briefText(value, max) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 头像首字：按码点取，别把 emoji / 生僻字切成半个 */
function firstChar(value, fallback = "对") {
  const text = String(value || "").trim();
  return text ? [...text][0] : fallback;
}

/**
 * 运行时开关（2026-11-13）：GET /api/v1/agent/flags 只拉一次，按 key 记在 state 里。
 * 端点不可用 / 没这个键 → 用调用方给的 fallback；不同开关各自决定默认形态。
 */
async function ensureFlag(key, fallback) {
  if (!state.flagsCache) {
    try {
      const response = await request("/api/v1/agent/flags", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const data = await response.json().catch(() => ({}));
      const list = Array.isArray(data.flags) ? data.flags : [];
      state.flagsCache = new Map(
        list
          .filter((item) => item && typeof item.key === "string")
          .map((item) => [item.key, item]),
      );
    } catch {
      state.flagsCache = new Map();
    }
  }
  const flag = state.flagsCache.get(key);
  return flag ? (flag.effectiveValue ?? flag.value) !== "false" : fallback;
}

/* ── 调度状态（2026-11-22 M2b）─────────────────────────────
 * GET /api/v1/scheduler 是宿主内部只读投影：ticket 准入队列 + 车道 + 池。
 * 任务中心只消费 tickets.queued（「排队 N」）；端点不存在 / 断网 / 鉴权失败都静默，
 * 观测数据不该把任务中心带成报错页。
 * 轮询跟随 autoSyncTick（既有 5s 心跳，任务中心可见时才走到这里），函数内再做 10s 节流；
 * 不新开全局定时器，也就没有离开页面后还在跑的定时器要清。 */

let schedulerFetchedAt = 0;
let schedulerLoading = false;

/** 排队数口径：ticket 准入队列（跨单总闸）；没有数据 / 非数字都当 0。 */
function queuedOfScheduler(status) {
  const queued = status && status.tickets ? Number(status.tickets.queued) : 0;
  return Number.isFinite(queued) && queued > 0 ? Math.floor(queued) : 0;
}

/** 拉一次调度状态；queued 变了才重绘（排队数没变不动整页，避免每轮轮询闪一下）。 */
async function refreshSchedulerStatus({ force = false } = {}) {
  if (document.hidden) return; // 看不见就不拉（与 autoSyncTick 同口径）
  if (schedulerLoading) return;
  if (!force && schedulerFetchedAt && Date.now() - schedulerFetchedAt < SCHEDULER_POLL_MS) return;
  schedulerLoading = true;
  try {
    const response = await request("/api/v1/scheduler", { cache: "no-store" });
    if (!response.ok) return;
    const data = await response.json().catch(() => null);
    if (!data || data.ok !== true) return;
    const before = queuedOfScheduler(state.scheduler);
    state.scheduler = data;
    schedulerFetchedAt = Date.now();
    if (queuedOfScheduler(data) !== before && currentRoute() === "tasks" && !currentTicketId()) {
      renderTasksView();
    }
  } catch {
    // 静默：旧服务没有这个端点、断网、令牌被拒（request 自己会处理门）都不影响任务列表。
  } finally {
    schedulerLoading = false;
  }
}

/** 视图入口：任务中心只有会话列表（旧看板 2026-12-10 删除） */
function renderTasksView() {
  el.tasksRedesign.hidden = false;
  renderTasksRedesign();
}

/* ── 打手徽章（今日回顾页仍在用）────────────────────────────
 * 跟 TASK_HITTERS 一样是固定表（不改成动态，那是另一个立项）。 */
const HITTER_BADGE = {
  codebuddy: ["CB", "cb"],
  "qoder-intl": ["QI", "qi"],
  "qoder-cn": ["QC", "qc"],
  "claude-code": ["CC", "cb"],
  codex: ["CX", "qi"],
  opencode: ["OC", "qc"],
  doubao: ["DB", "cb"],
  // 2026-12-09 一次性三档：样式只是首字兜底，tone 复用已有的四套配色。
  copilot: ["CP", "qi"],
  pi: ["PI", "cb"],
  amp: ["AM", "mg"],
  // 2026-12-09 ACP 三档：样式只是首字兜底，tone 复用已有的四套配色。
  qwen: ["QW", "qi"],
  kimi: ["KM", "cb"],
  minimax: ["MM", "mg"],
  phone: ["手", "mg"],
};

function hitterBadge(employee) {
  return (HITTER_BADGE[employee] || [firstChar(employeeName(employee), "手"), "cb"])[0];
}

function hitterTone(employee) {
  return (HITTER_BADGE[employee] || ["", "cb"])[1];
}

/* ── 任务中心 = 会话列表（2026-12-10）──────────────────────
   一个任务就是一条 Agent 会话。列表只读 state.tickets（服务端已把票号
   当 sessionId 下发）；点行直接开 `task-<票号>` 会话，右侧「详情」才进
   执行详情（步骤 / 任务 / 取消 / 重试）。不再按状态分区。
   状态片是 ticket.status 的展示文案；副行计数用服务端算好的 runState
   （queued/running/waiting/stopped/failed），前端不再自己推一遍在跑口径。 */

function sessionStampOf(ticket) {
  const stamp = Date.parse(String(ticket?.updated_at || ticket?.lastHeartbeat || ""));
  return Number.isFinite(stamp) ? stamp : 0;
}

function sessionRowHtml(ticket) {
  const id = String(ticket?.id || "");
  if (!id) return "";
  const [label, tone] = TASK_STATUS[ticket.status] || [ticket.status || "未知", "idle"];
  const title = briefText(ticket.prompt || ticket.conversationTitle || id, 80) || id;
  const worker = String(ticket.worker?.text || employeeText(ticket.worker || ticket.employee || "")).trim();
  const project = String(ticket.project || "").trim();
  const last = briefText(ticket.lastAction || "", 60);
  const meta = [worker, project, last].filter(Boolean).join(" · ");
  const billLine = ticket.brief ? billBriefLine(ticket.brief) : "";
  const at = ticket.updated_at || ticket.lastHeartbeat || "";
  return `<div class="tk2-session-row" data-session-open="${attr(id)}" role="button" tabindex="0">
    <span class="tk-chip" data-tone="${attr(tone)}">${esc(label)}</span>
    <span class="tk2-session-main">
      <span class="tk2-session-title">${esc(title)}</span>
      ${meta ? `<span class="tk2-session-meta">${esc(meta)}</span>` : ""}
      ${billLine ? `<span class="tk2-session-bill">${esc(billLine)}</span>` : ""}
    </span>
    <span class="tk2-session-time">${esc(relativeTime(at))}</span>
    <a class="tk2-session-detail" href="${attr(tasksHash({ ticket: id }))}" data-ticket-detail>详情</a>
  </div>`;
}

/** 新主视图渲染：自动刷新会反复进来，先记滚动位置，重排后放回去 */
function renderTasksRedesign() {
  const scrollTop = el.tasksScroll.scrollTop;
  hideTasksState();
  el.tasksDetail.hidden = true;
  el.tasksBack.hidden = true;
  el.tasksTitleText.textContent = "任务中心";

  const rows = [...state.tickets].sort((a, b) => sessionStampOf(b) - sessionStampOf(a));
  const countOf = (runState) => rows.filter((ticket) => ticket.runState === runState).length;
  const running = countOf("running");
  const waiting = countOf("waiting");
  // 排队数沿用准入队列口径（跨单总闸）；端点没数据时为 0，尾巴不显示。
  const queued = queuedOfScheduler(state.scheduler);
  el.tasksTitleSub.textContent = rows.length
    ? `${rows.length} 个会话 · ${running} 个在跑${queued > 0 ? ` · 排队 ${queued}` : ""}${waiting > 0 ? ` · ${waiting} 个等你` : ""}`
    : "";

  el.tasksRedesign.innerHTML = `<div class="tk2 tk2-sessions">
    <div class="tk2-sec-h"><span>会话</span><span class="tk2-sec-cnt">${rows.length}</span><span class="tk2-sec-ln"></span></div>
    ${
      rows.length
        ? rows.map(sessionRowHtml).join("")
        : `<p class="tk2-sessions-empty">还没有会话。派出去的任务会以会话的形式出现在这里。</p>`
    }
  </div>`;

  el.tasksScroll.scrollTop = scrollTop;
}

/* 行点击：整行打开会话；「详情」是真链接，让它自己改 hash（#/tasks?ticket=…）。 */
el.tasksRedesign?.addEventListener("click", (event) => {
  if (event.target.closest("[data-ticket-detail]")) return;
  const row = event.target.closest("[data-session-open]");
  if (!row) return;
  const ticketId = row.dataset.sessionOpen || "";
  if (ticketId) void openConversation(`task-${ticketId}`);
});

// div[role=button] 的键盘等价行为：Enter / 空格等同点一下（真按钮自带语义，跳过）
el.tasksRedesign?.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const target = event.target.closest("[data-session-open]");
  if (!target || event.target !== target || target.tagName === "BUTTON") return;
  event.preventDefault();
  target.click();
});

/* 今日回顾（2026-11-13 批 1）：日期切换 + 时间线条目回原对话。
   任务中心页头的「今日回顾」是唯一入口（原右列回顾卡 2026-12-10 随旧看板删除）。 */
el.tasksReviewOpen?.addEventListener("click", () => go("review"));
el.reviewBack.addEventListener("click", () => go("tasks"));
el.reviewRefresh.addEventListener("click", () => {
  void loadTickets({ silent: true, force: true, render: false }).then(() => {
    if (currentRoute() === "review") renderReview();
  });
});
el.reviewBody?.addEventListener("click", (event) => {
  const shift = event.target.closest("[data-day-shift]");
  if (shift) {
    const delta = Number(shift.dataset.dayShift || 0);
    if (!delta) return;
    state.reviewDay = shiftDayKey(state.reviewDay || todayKey(), delta);
    renderReview();
    el.reviewScroll.scrollTop = 0; // 换了一天就从头看，别停在昨天的位置
    return;
  }
  if (event.target.closest("[data-day-today]")) {
    state.reviewDay = todayKey();
    renderReview();
    el.reviewScroll.scrollTop = 0;
    return;
  }
  const conversation = event.target.closest("[data-open-conv]");
  if (conversation) {
    const conversationId = conversation.dataset.openConv || "";
    if (conversationId) void openConversation(conversationId);
  }
});
el.reviewBody?.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const target = event.target.closest("[data-open-conv]");
  if (!target || event.target !== target || target.tagName === "BUTTON") return;
  event.preventDefault();
  target.click();
});

export { briefText, ensureFlag, hitterBadge, hitterTone, refreshSchedulerStatus, renderTasksRedesign, renderTasksView };
