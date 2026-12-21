/**
 * 任务会话 `/messages` 响应的界面状态收口（2026-12-15）。
 *
 * chat-open 首屏与 live watch 每拍拿到响应后统一走这里：
 * - `taskPlan` → 目标卡胶囊（只对 task-*；无计划清空）；
 * - `running` → 任务终态附加（失败原因）的拉取与清理。
 *
 * 非 task 会话不碰（普通会话没有胶囊与任务附加）。
 */

import { clearTaskPlanCapsule, updateTaskPlanCapsule } from "./task-plan-capsule.js";
import { resetTaskTerminalExtras, syncTaskTerminalExtras } from "./task-terminal-extras.js";

/** 响应数据 → 胶囊 + 终态附加。返回是否处理（task-*）。 */
export function applyTaskTranscriptState(conversationId, data = {}) {
  const id = String(conversationId || "");
  if (!id.startsWith("task-")) return false;
  updateTaskPlanCapsule(id, data?.taskPlan || null);
  syncTaskTerminalExtras(id, { running: data?.running === true });
  return true;
}

/** 切会话 / 新建 / 离开任务页：清胶囊与终态附加（同会话刷新可只清附加）。 */
export function resetTaskTranscriptState({ keepCapsule = false } = {}) {
  if (!keepCapsule) clearTaskPlanCapsule();
  resetTaskTerminalExtras();
}
