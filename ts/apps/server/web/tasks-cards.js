/**
 * 任务单字段读取（今日回顾 / 执行抽屉共用）
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 2026-12-10「任务即会话」收口：旧看板的对话卡 / 派活行 / 聚合灯渲染删除。
 * 2026-12-12 P2 拆任务中心：侧栏徽标、加载/空/失败页与分组聚合一并删除，
 * 只留今日回顾仍在用的三个字段口。
 */

import { EMPLOYEE_LABEL } from "./tasks-model.js";

/** 来源对话（L1 新字段）：缺失 / null / 非字符串一律当「无来源对话」 */
function ticketConversationId(ticket) {
  const value = ticket && ticket.conversationId;
  return typeof value === "string" ? value.trim() : "";
}

/** L1 新字段的取值口：不是非空字符串就当没有——老服务端不带字段也照常渲染 */
function ticketText(ticket, key) {
  const value = ticket ? ticket[key] : null;
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 执行者名（2026-12-05）：优先票面 `worker.label`——自定义 CLI 的展示名只有票面知道；
 * 其次内置固定表，最后原样 id。空 → 「默认」，别把新雇员藏起来。
 * 第一个参数也兼容传对象（`{kind,label}` / 整张票），调用方不必先拼字符串。
 */
function employeeName(kind, worker = null) {
  if (kind && typeof kind === "object") {
    const source = kind;
    worker = source.worker && typeof source.worker === "object" ? source.worker : source;
    kind = source.kind ?? source.employee ?? worker?.kind ?? "";
  }
  const label = typeof worker?.label === "string" ? worker.label.trim() : "";
  if (label) return label;
  const key = String(kind || "").trim();
  if (!key) return "默认";
  return EMPLOYEE_LABEL[key] || key;
}

export { employeeName, ticketConversationId, ticketText };
