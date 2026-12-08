/**
 * 会话级错误的纯函数（2026-12-08 方案《会话错误持久化》§2.7 前端接线）。
 *
 * 服务端 `GET /messages` 带 `lastError`（会话最后一次失败，纯增量）：刷新 / 重开会话时
 * 前端据此恢复同一张错误卡。这里只做**判型**，DOM 与网络都在 chat-notice.js / chat-open.js。
 *
 * 为什么要单独一个模块：`chat-open.js` 在模块顶层就摸 `document`（dom.js 的 el），
 * node 单测 import 不了它；判型逻辑放这里才能被 `node --test` 直接覆盖。
 */

import { isSyntheticContextText } from "./msg-context.js";

/**
 * 从 `/messages` 回读的 messages 里取「重试要重发的那句话」。
 *
 * 规则（2026-12-08 用户口径：刷新后重试必须真重发，不能放一个点了没反应的按钮）：
 * - 只看 `role === "user"` 的条目；
 * - 跳过后台 / 定时 / 唤醒注入的合成上下文（`isSyntheticContextText`）——那不是主人说的话；
 * - 跳过带 `author` 的来信（执事递话 / 工人汇报镜像）：它们渲染成「来信」，不是输入框里的原话；
 * - 跳过正文为空（纯附件消息）：附件没法跟着重发，重试等于丢内容；
 * - 取**最后一条**合格的正文。
 *
 * `/messages` 永远不下发隐藏轮（`session-transcript.ts` 的 includeHidden 只给画板），
 * 所以「非隐藏」这一条由端点形状天然保证，这里不再判。
 *
 * 返回 `""` 表示拿不到可重发的原话——调用方据此**不显示**重试按钮。
 */
export function retryTextFromMessages(messages) {
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "user") continue;
    if (message.author && message.author.kind) continue;
    const text = typeof message.text === "string" ? message.text : "";
    if (!text.trim()) continue;
    if (isSyntheticContextText(text)) continue;
    return text;
  }
  return "";
}

/**
 * `lastError` 字段 → 错误卡入参；不是合法形状时返回 null（不渲染空卡）。
 * `at` 只用于日志/将来展示，卡片本身不显示时间，这里原样透传。
 */
export function lastErrorCardModel(lastError) {
  if (!lastError || typeof lastError !== "object") return null;
  const message = typeof lastError.message === "string" ? lastError.message.trim() : "";
  if (!message) return null;
  return {
    message,
    detail: typeof lastError.detail === "string" ? lastError.detail : "",
    code: typeof lastError.code === "string" ? lastError.code : "",
    at: typeof lastError.at === "number" ? lastError.at : 0,
  };
}
