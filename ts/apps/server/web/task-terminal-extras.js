/**
 * 任务会话（`task-*`）终态附加信息挂载（2026-12-15，从已删除的 task-work-view.js 迁出）。
 *
 * 数据仍来自 `GET /api/v1/tickets/:id`，纯 HTML 由 `task-work-extras.js` 的
 * `workExtrasHtml(detail)` 生成（失败原因；2026-12-16 移除产物目录）。挂载点从旧工作块改成线程末尾：
 * - 只在 task-* 会话生效；运行中先清掉上一轮附加，等 `running=false`（终态 / 空闲）后
 *   拉一次详情，挂到最后一条消息下面；
 * - 同一会话同一次终态只拉一次（不重复请求）；下一轮重新跑起来（running=true）再重置；
 * - 切会话 / 清线程时 `resetTaskTerminalExtras()` 撤节点与状态，迟到响应按会话 + 令牌丢弃。
 */

import { el } from "./dom.js";
import { request } from "./net.js";
import { state } from "./state.js";
import { workExtrasHtml } from "./task-work-extras.js";

const TASK_PREFIX = "task-";

let current = {
  conversationId: "",
  ticketId: "",
  requested: false,
  node: null,
};

/** 清掉挂载节点与游标（切会话 / 新建 / 离开任务页）。 */
export function resetTaskTerminalExtras() {
  if (current.node) current.node.remove();
  current = { conversationId: "", ticketId: "", requested: false, node: null };
}

function ensureConversation(conversationId) {
  if (current.conversationId === conversationId) return;
  resetTaskTerminalExtras();
  current.conversationId = conversationId;
  current.ticketId = conversationId.slice(TASK_PREFIX.length);
}

function mountExtras(html) {
  if (current.node) current.node.remove();
  const node = document.createElement("div");
  node.className = "task-worker-extras task-terminal-extras";
  node.innerHTML = html;
  (el.thread || document.body)?.append(node);
  current.node = node;
}

/**
 * 每次拿到 `/messages` 响应（首屏 / live watch tick）调用。
 * @param {string} conversationId
 * @param {{ running?: boolean }} data 响应里的 running（true = 票/会话仍在执行）
 */
export function syncTaskTerminalExtras(conversationId, { running = false } = {}) {
  const conv = String(conversationId || "");
  if (!conv.startsWith(TASK_PREFIX)) {
    resetTaskTerminalExtras();
    return;
  }
  ensureConversation(conv);
  if (running === true) {
    // 又开始 / 还在跑：上一轮终态附加不再成立，清节点并允许下一轮终态重新拉一次。
    if (current.node) {
      current.node.remove();
      current.node = null;
    }
    current.requested = false;
    return;
  }
  if (!current.ticketId || current.requested) return;
  current.requested = true;
  const owner = current;
  const ticketId = owner.ticketId;
  void request(`/api/v1/tickets/${encodeURIComponent(ticketId)}`, { cache: "no-store" })
    .then((response) => {
      if (!response?.ok) return null;
      return response.json().catch(() => null);
    })
    .then((detail) => {
      if (current !== owner || state.conversationId !== conv) return;
      if (!detail) return;
      const html = workExtrasHtml(detail);
      if (!html) return;
      mountExtras(html);
    })
    .catch(() => {
      /* 展示层失败不打扰；下次进入终态再试 */
    });
}
