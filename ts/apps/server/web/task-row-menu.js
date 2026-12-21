/**
 * 侧栏任务行右键菜单项（2026-12-11；2026-12-15 加取消 / 重试）
 *
 * 用户口径：「侧面栏这个任务，右键它应该出现一个小菜单，归档和删除」
 * （2026-12-11 再收：「打开」与左键点行重复，右键只留归档 / 删除）。
 * 2026-12-15 执行抽屉删除：把「取消 / 重试」迁到侧栏任务行右键菜单——
 * 活跃票且取消开关开 → 取消；failed 票且取消开关开 → 重试；
 * 条件沿用原抽屉 `cancelEnabled` / `state.ticketsCancelEnabled` 与状态分档。
 * 任务行例外拦原生右键；其它会话行仍按 2026-11-16 口径（Web 不拦、壳内自绘）。
 * 本模块只拼菜单项，浮层 / 请求在 chats-list.js。
 */

const TERMINAL_STATUSES = new Set(["done", "canceled", "aborted"]);

/**
 * @param {{ hardDelete?: boolean, cancelEnabled?: boolean, status?: string }} [options]
 *   hardDelete = CHAT_HARD_DELETE 是否开着
 *   cancelEnabled = 服务端取消 / 重试开关（`GET /tickets` 的 `cancelEnabled`）
 *   status = 票状态（拿不到就不显示取消 / 重试）
 * @returns {{ action: "cancel" | "retry" | "archive" | "delete", label: string }[]}
 */
export function taskRowMenuPlan({ hardDelete = true, cancelEnabled = false, status = "" } = {}) {
	const items = [];
	const value = String(status || "").trim();
	if (cancelEnabled && value && value !== "failed" && !TERMINAL_STATUSES.has(value)) {
		items.push({ action: "cancel", label: "取消" });
	}
	if (cancelEnabled && value === "failed") {
		items.push({ action: "retry", label: "重试" });
	}
	items.push({ action: "archive", label: "归档" });
	// 与归档页 / 任务中心同口径：CHAT_HARD_DELETE 关着时不出现删除项。
	if (hardDelete) items.push({ action: "delete", label: "删除" });
	return items;
}
