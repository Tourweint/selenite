/**
 * 执行抽屉数据整形（2026-12-12 智能体目录统一 P3；2026-12-15 执行入口 / 抽屉已删除）。
 *
 * 2026-12-15：抽屉与入口相关整形（执行头 / 分档 / 标题 / 轮询）随抽屉删除，
 * 这里只保留仍在用的纯函数：
 * - `legacyTicketOf`：旧深链 `#/tasks?ticket=<id>` 只跳会话（route.js）；
 * - `failureNotesOf`：任务终态附加显示失败原因（task-work-extras.js）。
 * 2026-12-16：产物目录（`productDirsOf`）随任务会话底部产物区块删除。
 */

function clean(value) {
	return typeof value === "string" ? value.trim() : "";
}

/** 旧任务中心深链 `#/tasks?ticket=<id>` → 票号；不是这条路由返回空串。 */
export function legacyTicketOf(hash = "") {
	const text = String(hash || "").replace(/^#/, "");
	if (!text.startsWith("/tasks")) return "";
	const path = text.split("?")[0];
	if (path !== "/tasks") return "";
	const index = text.indexOf("?");
	if (index < 0) return "";
	return new URLSearchParams(text.slice(index + 1)).get("ticket") || "";
}

/**
 * 失败原因：票面 `error` + 各任务 `attempt-<n>.json` 投出的 `failureClass`。
 * 只列真实失败，成功的任务不带失败类（与 `/tickets/:id` 的投影口径一致）。
 */
export function failureNotesOf(detail, execution) {
	const ticket = detail?.ticket || null;
	const error = clean(ticket?.error) || clean(execution?.error);
	const tasks = Array.isArray(detail?.tasks) ? detail.tasks : [];
	const taskFailures = tasks
		.filter((task) => clean(task?.failureClass))
		.map((task) => ({
			seq: Number.isFinite(Number(task?.seq)) ? Number(task.seq) : null,
			title: clean(task?.title) || clean(task?.slug) || clean(task?.dir),
			failureClass: clean(task.failureClass),
			attempt: Number.isFinite(Number(task?.attempt)) ? Number(task.attempt) : null,
		}));
	return { error, taskFailures };
}
