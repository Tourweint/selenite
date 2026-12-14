/**
 * 侧栏任务行右键菜单项（2026-12-11）
 *
 * 用户口径：「侧面栏这个任务，右键它应该出现一个小菜单，归档和删除」。
 * 2026-12-11 再收：「打开」与左键点行重复，右键只留归档 / 删除。
 * 任务行例外拦原生右键；其它会话行仍按 2026-11-16 口径（Web 不拦、壳内自绘）。
 * 本模块只拼菜单项，浮层 / 请求在 chats-groups.js。
 */

/**
 * @param {{ hardDelete?: boolean }} [options] CHAT_HARD_DELETE 是否开着
 * @returns {{ action: "archive" | "delete", label: string }[]}
 */
export function taskRowMenuPlan({ hardDelete = true } = {}) {
	const items = [{ action: "archive", label: "归档" }];
	// 与归档页 / 任务中心同口径：CHAT_HARD_DELETE 关着时不出现删除项。
	if (hardDelete) items.push({ action: "delete", label: "删除" });
	return items;
}
