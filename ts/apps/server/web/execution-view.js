/**
 * 会话页执行入口 / 执行抽屉的数据整形（2026-12-12 智能体目录统一 P3；2026-12-14 入口简化，纯函数）。
 *
 * 数据口径与侧栏 P1 同一份：
 * - 状态词 / 状态点直接复用 `directory-chats.js`（`lampOfChat`、`RUN_STATE_LABEL`）；
 * - 执行投影优先取 `/agent/chats` 的 `execution`；服务端还没重启（只有过渡期 `tasks` 键）时
 *   用 `state.taskChats` 的票状态 / worker 兜底，票面九态走同一张 `runStateOfStatus`；
 * - `GET /api/v1/tickets/:id` 的详情只补列表行没有的字段（最近动作、心跳、失败原因、产物目录）。
 *
 * 不碰 DOM / state，单测直接测（web-execution-view.test.mjs）。
 */

import {
	RUN_STATE_LABEL,
	executionSubtitle,
	lampOfChat,
	runStateLabelOf,
	runStateOfStatus,
} from "./directory-chats.js";
import { TASK_STATUS } from "./tasks-model.js";

/** 状态词与侧栏保持同一份表；从这里转出给执行头 / 测试用。 */
export { RUN_STATE_LABEL, runStateLabelOf };

/** `task-<票号>` → 票号；不是任务会话返回空串。 */
export function taskTicketIdOf(conversationId) {
	const id = String(conversationId || "");
	return id.startsWith("task-") ? id.slice("task-".length) : "";
}

/** 会话页地址是否带 `?exec=1`（hash 形如 `#/?exec=1`；其它路由的参数不算）。 */
export function execParamOn(hash = "") {
	const text = String(hash || "").replace(/^#/, "");
	if (!text.startsWith("/")) return false;
	const index = text.indexOf("?");
	if (index < 0) return false;
	if (text.slice(0, index) !== "/") return false;
	return new URLSearchParams(text.slice(index + 1)).get("exec") === "1";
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

/** 会话页地址：展开执行抽屉时带 `exec=1`，刷新后仍展开。 */
export function chatExecHash(on) {
	return on ? "#/?exec=1" : "#/";
}

function clean(value) {
	return typeof value === "string" ? value.trim() : "";
}

function uniqueSorted(values) {
	return [...new Set((Array.isArray(values) ? values : []).map((value) => clean(value)).filter(Boolean))].sort();
}

/**
 * 会话 id → 执行投影（P0 `execution` 形状）。
 * 新服务端直接从目录行取；旧服务端只有 `tasks` 键时按票状态 / worker 还原最小形状。
 */
export function executionOfConversation(conversationId, { directoryChats = [], taskChats = [] } = {}) {
	const conv = String(conversationId || "");
	const ticketId = taskTicketIdOf(conv);
	if (!ticketId) return null;
	const row = (Array.isArray(directoryChats) ? directoryChats : []).find(
		(chat) => chat && chat.conversationId === conv,
	);
	if (row?.execution) {
		return { ...row.execution, ticketId: clean(row.execution.ticketId) || ticketId };
	}
	const task = (Array.isArray(taskChats) ? taskChats : []).find(
		(item) => item && (item.conversationId === conv || item.ticketId === ticketId),
	);
	if (!task) return null;
	const worker = task.worker || null;
	const kind = clean(worker?.kind);
	const label = clean(worker?.label) || kind;
	const model = clean(worker?.model);
	return {
		ticketId: clean(task.ticketId) || ticketId,
		runState: runStateOfStatus(task.status),
		status: String(task.status || ""),
		executor: kind || label ? { kind, label } : null,
		model: model || null,
		lastAction: null,
		lastHeartbeat: null,
		waitingOn: null,
		error: null,
		groupId: null,
		parentConversationId: clean(task.hostConversationId) || null,
		productDirs: [],
	};
}

function heartbeatOf(execution, detail) {
	if (Number.isFinite(Number(execution?.lastHeartbeat)) && Number(execution.lastHeartbeat) > 0) {
		return Number(execution.lastHeartbeat);
	}
	const raw = detail?.ticket?.lastHeartbeat || detail?.lastHeartbeat || "";
	const stamp = typeof raw === "number" ? raw : Date.parse(String(raw));
	return Number.isFinite(stamp) && stamp > 0 ? stamp : null;
}

function subtitleOf(execution, detail) {
	const fromExecution = executionSubtitle({ execution });
	if (fromExecution) return fromExecution;
	const worker = detail?.worker || null;
	return [clean(worker?.label), clean(worker?.model)].filter(Boolean).join(" · ");
}

/**
 * 入口（状态 / 灯 / 执行器·模型）所需的字段；不是任务会话 / 定位不到票 → null（普通会话不显示）。
 *
 * `detail` 是 `GET /api/v1/tickets/:id` 的响应（可缺省）：列表行已有 runState / 执行器 /
 * 模型时不用等它；最近动作、心跳这类细节以详情为准。
 */
export function executionHeaderOf(conversationId, sources = {}, detail = null) {
	const execution = executionOfConversation(conversationId, sources);
	if (!execution) return null;
	const ticket = detail?.ticket || null;
	return {
		ticketId: clean(execution.ticketId) || taskTicketIdOf(conversationId),
		runState: String(execution.runState || ""),
		status: String(execution.status || ""),
		lamp: lampOfChat({ execution }),
		stateLabel: runStateLabelOf(execution.runState),
		subtitle: subtitleOf(execution, detail),
		lastAction: clean(ticket?.lastAction) || clean(detail?.lastAction) || clean(execution.lastAction),
		heartbeat: heartbeatOf(execution, detail),
		waitingOn: clean(ticket?.waitingOn) || clean(detail?.waitingOn) || clean(execution.waitingOn),
		error: clean(ticket?.error) || clean(execution.error),
	};
}

/**
 * 标题右侧的执行入口（2026-12-14 简化批）：状态点 + 状态词。
 * 只看会话 id 前缀——`task-` 一律给入口（还没有执行投影时是中性「执行详情」），
 * 普通会话 / 执事专线返回 null。有执行时点色 / 文案跟票面状态同一张 `TASK_STATUS`。
 */
export function executionEntryOf(conversationId, sources = {}, detail = null) {
	const ticketId = taskTicketIdOf(conversationId);
	if (!ticketId) return null;
	const header = executionHeaderOf(conversationId, sources, detail);
	const status = clean(detail?.ticket?.status) || clean(header?.status);
	const runState = status ? runStateOfStatus(status) : clean(header?.runState);
	const [statusLabel] = TASK_STATUS[status] || [];
	const active = runState === "queued" || runState === "running" || runState === "waiting";
	return {
		ticketId,
		status,
		runState,
		active,
		lamp: header || status ? lampOfChat({ execution: { runState, status } }) : "idle",
		label: statusLabel || (header ? header.stateLabel : "执行详情"),
	};
}

/**
 * 执行抽屉三档（2026-12-14）：失败 / 终态（完成 · 作废 · 中止）/ 活跃。
 * 终态与失败都是「不会再自己变」，活跃态才需要 4s 轮询。
 */
const TERMINAL_TICKET_STATUS = new Set(["done", "canceled", "aborted"]);

export function executionModeOf(detail) {
	const status = clean(detail?.ticket?.status);
	if (status === "failed") return "failed";
	return TERMINAL_TICKET_STATUS.has(status) ? "terminal" : "active";
}

/** 抽屉是否继续 4s 轮询：只有活跃态（排队 / 在跑 / 等人）会自己变。 */
export function executionPollingOf(detail) {
	return executionModeOf(detail) === "active";
}

/** 抽屉标题：任务名优先（会话标题），否则目标原文首行，最后才是票号。 */
export function executionTitleOf(detail, fallbackId = "") {
	const ticket = detail?.ticket || null;
	const named = clean(ticket?.conversationTitle);
	if (named) return named;
	const firstLine =
		clean(ticket?.prompt)
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find(Boolean) || "";
	return firstLine || clean(ticket?.id) || clean(fallbackId) || "执行详情";
}

/**
 * 产物目录：优先 P0 的 `execution.productDirs`（真实目录扫描），
 * 详情里没有这个字段时按 `tasks[].dir` 还原 `runs/<票号>/<dir>`（与 P0 同一展示口径）。
 */
export function productDirsOf(detail, execution) {
	const declared = uniqueSorted(
		(Array.isArray(execution?.productDirs) && execution.productDirs.length
			? execution.productDirs
			: detail?.productDirs) || [],
	);
	if (declared.length) return declared;
	const ticketId = clean(detail?.ticket?.id) || clean(execution?.ticketId);
	const tasks = Array.isArray(detail?.tasks) ? detail.tasks : [];
	if (!ticketId) return [];
	return uniqueSorted(
		tasks.map((task) => {
			const dir = clean(task?.dir).replace(/^\/+/, "");
			return dir ? `runs/${ticketId}/${dir}` : "";
		}),
	);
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

/**
 * 外部运行时终态合成标记（2026-12-12）：任务详情 `messages` 里是否有一条
 * `synthesized === true`。外部 CLI / ACP 没有真实执行 transcript，终态 report
 * 由入口层合成；抽屉只显示一行轻量注记，不把消息列表铺开。
 */
export function synthesizedNoteOf(detail) {
	const messages = Array.isArray(detail?.messages) ? detail.messages : [];
	return messages.some((message) => message && message.synthesized === true);
}

/**
 * 执行抽屉的数据整形：执行头字段 + 步骤/产物/失败需要的纯数据。
 * `detail` 为空（详情还没回来）时也给出一份可渲染的形状。
 */
export function executionDrawerOf(conversationId, sources = {}, detail = null) {
	const execution = executionOfConversation(conversationId, sources);
	if (!execution) return null;
	const header = executionHeaderOf(conversationId, sources, detail);
	const failures = failureNotesOf(detail, execution);
	return {
		...header,
		prompt: clean(detail?.ticket?.prompt),
		productDirs: productDirsOf(detail, execution),
		failures,
		hasFailure: Boolean(failures.error) || failures.taskFailures.length > 0,
		synthesizedNote: synthesizedNoteOf(detail),
	};
}
