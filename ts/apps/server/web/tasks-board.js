/**
 * 任务单共享件：侧栏空态、总管计数、操作按钮
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 2026-11-21 随 TASKS_REDESIGN_ENABLED 退役删去旧三列看板专属的渲染函数。
 * 2026-12-10「任务即会话」收口：旧看板行（workRow / 子单折叠 / 派活次数）一并删除。
 * 2026-12-12 P2 拆任务中心：侧栏「任务」分区徽标删除；任务行状态已由智能体目录的
 * 状态灯表达，这里只留总管条目右侧的活跃单计数与详情操作按钮（执行抽屉复用）。
 */

import { el } from "./dom.js";
import { attr } from "./markdown.js";
import { state } from "./state.js";
import { TASK_BADGE_STATUSES } from "./tasks-model.js";

function renderSideListEmpty() {
  if (!el.chats) return;
  el.chats.querySelector(".chats-empty")?.remove();
  // 普通对话行与任务行都为零才出现（2026-11-15 设计口径；实现当时漏了任务行，2026-11-21 补上）
  if (el.chats.querySelector(".chat, .task-row")) return;
  const hint = document.createElement("div");
  hint.className = "chats-empty";
  hint.textContent = "还没有对话。点「会话」右边的 ⋯ 新建一条。";
  el.chats.append(hint);
}

/**
 * 总管条目右侧的活跃单计数（E5）：无 domain 的活跃单 = 总管直接派给无主工人的活。
 * 任务中心拆除后这是 `/tickets` 唯一的侧栏消费点；不可点击，为 0 时不显示。
 */
function syncChiefCount() {
  if (!el.chiefCount) return;
  const chiefActive = state.tickets.filter(
    (ticket) => !ticket.domain && TASK_BADGE_STATUSES.has(ticket.status),
  ).length;
  el.chiefCount.hidden = chiefActive === 0;
  el.chiefCount.textContent = chiefActive > 99 ? "99+ 单" : `${chiefActive} 单`;
}

/** 取消/重试（扫尾批 1 A1）：只在该单可操作时渲染；开关关着一律不渲染。 */
const RETRYABLE_TICKET_STATUS = new Set(["failed", "aborted", "canceled"]);
// 服务端 cancel 只对这三个终态回 400，其余（含 needs_you / idle）都能作废。
const CANCEL_BLOCKED_STATUS = new Set(["done", "failed", "aborted"]);
function ticketActionButtons(ticket, enabled = state.ticketsCancelEnabled) {
  if (!enabled) return "";
  const status = String(ticket.status || "");
  const canceled = Boolean(ticket.canceled) || status === "canceled";
  const id = attr(ticket.id || "");
  if (canceled || RETRYABLE_TICKET_STATUS.has(status)) {
    return `<span class="tk-row-actions"><button class="tk-act" type="button" data-ticket-action="retry" data-ticket="${id}">重试</button></span>`;
  }
  if (!CANCEL_BLOCKED_STATUS.has(status)) {
    return `<span class="tk-row-actions"><button class="tk-act" type="button" data-ticket-action="cancel" data-ticket="${id}">取消</button></span>`;
  }
  return "";
}

export { renderSideListEmpty, syncChiefCount, ticketActionButtons };
