/**
 * 任务单拉取（今日回顾 / 删除确认 / 取消重试共用）
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出时叫 tasks-kanban.js；
 * 2026-12-12 P2 拆任务中心：列表页 / 路由入口 / 错误页删除后看板已不存在，
 * 模块只剩这一份数据拉取，随职能改名。`/tickets` 不再驱动任何列表。
 */

import { request } from "./net.js";
import { state } from "./state.js";
import { refreshTaskCards } from "./task-actions.js";
import { syncChiefCount } from "./tasks-board.js";

async function loadTickets({ force = false } = {}) {
  if (state.ticketsLoading) return;
  if (!force && state.ticketsFetchedAt && Date.now() - state.ticketsFetchedAt < 4000) return;
  state.ticketsLoading = true;
  try {
    const response = await request("/api/v1/tickets?limit=200", { cache: "no-store" });
    if (!response.ok) return;
    const data = await response.json();
    state.tickets = Array.isArray(data.tickets) ? data.tickets : [];
    state.ticketsFetchedAt = Date.now();
    refreshTaskCards();
    // 开关随列表下发：DELEGATION_CANCEL=false 时服务端不挂端点，前端也不渲染按钮。
    // 只认显式 true——老版本服务端没这个字段时按「不渲染」处理，避免点了 404。
    state.ticketsCancelEnabled = data.cancelEnabled === true;
    syncChiefCount();
  } catch {
    // 静默：没有列表页要报错；下一拍轮询 / 打开今日回顾会再试一次。
  } finally {
    state.ticketsLoading = false;
  }
}

export { loadTickets };
