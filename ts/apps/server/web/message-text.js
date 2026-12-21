/**
 * 消息正文的展示判定（纯函数；2026-12-15 从 chat-thread.js 提出来供单测）。
 */

/** 插话标记：忙时 steer 提交的文本，服务端在内核进输入前加在最前面。 */
export const STEER_MARK = "[插话]";

/**
 * `[插话]\n正文` → `正文`；没有该前缀返回 null。
 * 只剥标记与紧跟的那一个换行（兼容行尾空白），正文其余部分原样保留。
 */
export function steerTextOf(text) {
	if (typeof text !== "string" || !text.startsWith(STEER_MARK)) return null;
	return text.slice(STEER_MARK.length).replace(/^[ \t]*\r?\n/, "");
}
