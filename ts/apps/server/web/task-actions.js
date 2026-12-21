/**
 * 任务会话（`task-*`）的前端动作（2026-12-15 从 task-thread.js 迁出）。
 *
 * 任务线程不再是专用渲染器 / 轮询器：会话本身由 chat-open 通用链渲染与 live watch
 * 轮询（`/messages` 的 `taskPlan` 交给目标卡胶囊）。这里只剩三件小事：
 *   1. `isTaskConversation` / `taskTicketIdOf`：地址判定；
 *   2. `sendTaskMessage`：跑动中走插话（`/delegations/:id/message`），等回答 / 收尾后
 *      走 `/tickets/:id/say`，成功补乐观用户气泡，失败让调用方把原文放回输入框；
 *   3. `consumePendingTaskUser`：live watch 读到同文用户条目时跳过，避免乐观气泡显示两遍。
 */

import { addMessage } from "./chat-thread.js";
import { request } from "./net.js";
import { state } from "./state.js";
import { refreshRunGlow } from "./tool-chips-glow.js";
import { toast } from "./ui-atoms.js";

const TASK_PREFIX = "task-";
const ACTIVE_STATUSES = new Set(["received", "planning", "dispatching", "running"]);

export function isTaskConversation(conversationId) {
  return typeof conversationId === "string" && conversationId.startsWith(TASK_PREFIX);
}

export function taskTicketIdOf(conversationId) {
  return isTaskConversation(conversationId) ? conversationId.slice(TASK_PREFIX.length) : "";
}

function ticketStatus(ticketId) {
  const ticket = Array.isArray(state.tickets)
    ? state.tickets.find((item) => item.id === ticketId)
    : null;
  if (ticket?.status) return String(ticket.status);
  const chat = Array.isArray(state.taskChats)
    ? state.taskChats.find((item) => item.ticketId === ticketId)
    : null;
  return String(chat?.status || "");
}

/** 乐观气泡与 durable 回读去重：say / steer 会落一条同文 user 条目，别显示两遍。 */
let pendingUser = null;

function pendingBodyMatches(text) {
  if (text === pendingUser.text) return true;
  // 忙时插话在服务端带 `[插话]` 标记行；前端 addMessage 会剥掉标记显示正文。
  const mark = "[插话]";
  if (!text.startsWith(mark)) return false;
  return text.slice(mark.length).replace(/^[ \t]*\r?\n/, "") === pendingUser.text;
}

/**
 * live watch 收到一条 transcript 用户消息时调用：命中刚发出那句的 durable 回读就吃掉
 * （返回 true，调用方跳过渲染），否则 false。过期自动清掉，不永久屏蔽。
 */
export function consumePendingTaskUser(message) {
  if (!pendingUser) return false;
  if (Date.now() > pendingUser.until) {
    pendingUser = null;
    return false;
  }
  if (message?.role !== "user") return false;
  if (!pendingBodyMatches(String(message.text ?? ""))) return false;
  pendingUser = null;
  return true;
}

/** 发一句话给这张单的执行端；返回 false = 没送出去（调用方把原文放回输入框）。 */
export async function sendTaskMessage(text) {
  const conversationId = state.conversationId;
  const ticketId = taskTicketIdOf(conversationId);
  const body = String(text || "").trim();
  if (!ticketId || !body) return false;
  const active = ACTIVE_STATUSES.has(ticketStatus(ticketId));
  const endpoint = active
    ? `/api/v1/agent/delegations/${encodeURIComponent(ticketId)}/message`
    : `/api/v1/tickets/${encodeURIComponent(ticketId)}/say`;
  try {
    const response = await request(endpoint, {
      method: "POST",
      body: JSON.stringify(active ? { mode: "steer", text: body } : { text: body }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data?.message || (active ? "工人这会儿没在跑，收不到插话" : "这句话没送出去"));
      return false;
    }
    // 乐观气泡：steer 不进 durable 的线程消息，靠这一条给用户回执；
    // say / steer 落同文 user 条目时由 live watch 按 pendingUser 跳过，避免两遍。
    addMessage("user", body, Date.now());
    pendingUser = { text: body, until: Date.now() + 15000 };
    return true;
  } catch (error) {
    toast(`没送出去：${error.message === "forbidden" ? "鉴权失败" : error.message}`);
    return false;
  }
}

/**
 * 侧栏任务清单 / 工单列表刷新后同步运行流光（旧 task-thread 的工作视图刷新已退役）。
 * 保留旧调用名，tickets-data / chats-list 不再依赖 task-thread。
 */
export function refreshTaskCards() {
  refreshRunGlow();
}
