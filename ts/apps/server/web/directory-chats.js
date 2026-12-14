/**
 * 智能体目录行（2026-12-12 智能体目录统一 P1，纯函数）。
 *
 * `/api/v1/agent/chats` 是唯一列表数据源：普通会话与任务会话（`execution` 有值 /
 * `chatKind === "task"`）合成一个数组，侧栏、轨道浮卡都读这一份。P0 后端未重启时
 * 响应里只有旧的 `tasks` 键没有任务行，这里负责把它映射成同一形状——任何时刻
 * 列表都不空、不重复。
 *
 * 不碰 DOM / state，单测直接测（web-directory-chats.test.mjs）。
 */

/** 侧栏目录上限：一个数组、一个上限（方案 §5 P1「建议 60」）。 */
export const DIRECTORY_LIMIT = 60;

/** runState → 状态点语气；沿用 style-03 的 .task-lamp[data-lamp] 四档 + 完成绿。 */
const RUN_STATE_LAMP = {
	queued: "idle",
	running: "run",
	waiting: "ask",
	stopped: "done",
	failed: "fail",
};

/**
 * runState → 会话页执行头 / 侧栏共用的状态词（2026-12-12 P3 从 chats-list 收到这里）。
 * 侧栏任务行若票面 `status` 有更细的文案（派发中 / 验收中），仍优先 `TASK_STATUS`。
 */
export const RUN_STATE_LABEL = {
	queued: "排队中",
	running: "在跑",
	waiting: "等你回复",
	stopped: "已结束",
	failed: "失败待看",
};

/** runState → 状态词；未知档不冒充五态，落「任务」。 */
export function runStateLabelOf(runState) {
	return RUN_STATE_LABEL[String(runState || "")] || "任务";
}

/** 列表行有执行记录就是任务行（`execution` 是 P0 的纯增量投影）。 */
export function isTaskChat(chat) {
	return Boolean(chat) && (chat.chatKind === "task" || Boolean(chat.execution));
}

/**
 * 票面九态 → 会话 runState。与后端 `delegation-jobs.ts` 的 `runStateOf` 同一张表；
 * 只在「P0 未重启、只有 tasks 键」的兼容回退里用（新响应直接带 runState）。
 */
export function runStateOfStatus(status) {
	switch (String(status || "")) {
		case "received":
		case "planned":
			return "queued";
		case "planning":
		case "dispatching":
		case "reviewing":
		case "running":
			return "running";
		case "needs_you":
		case "idle":
			return "waiting";
		case "failed":
		case "aborted":
			return "failed";
		case "done":
		case "canceled":
		default:
			return "stopped";
	}
}

/** 旧 `tasks` 条目 → 目录行的最小 `execution` 投影（字段口径同 P0 `taskChatRowOf`）。 */
function executionOfLegacyTask(task) {
	const worker = task?.worker || null;
	const label = String(worker?.label || "").trim();
	const kind = String(worker?.kind || "").trim();
	const model = String(worker?.model || "").trim();
	return {
		ticketId: String(task?.ticketId || ""),
		runState: runStateOfStatus(task?.status),
		status: String(task?.status || ""),
		executor: kind || label ? { kind, label: label || kind } : null,
		model: model || null,
		lastAction: null,
		lastHeartbeat: null,
		waitingOn: null,
		error: null,
		groupId: null,
		parentConversationId: task?.hostConversationId || null,
		productDirs: [],
	};
}

/** 旧 `tasks` 条目 → 目录行（兼容 P0 代码未重启的服务端）。 */
export function taskRowFromLegacyTask(task) {
	return {
		conversationId: String(task?.conversationId || ""),
		title: String(task?.title || ""),
		firstText: String(task?.title || ""),
		createdAt: Number(task?.lastAt) || 0,
		lastAt: Number(task?.lastAt) || 0,
		turns: 1,
		pinned: false,
		archived: false,
		chatKind: "task",
		execution: executionOfLegacyTask(task),
	};
}

/**
 * 一次 `/agent/chats` 响应 → 一个目录数组。
 *
 * - `chats` 里已有任务行：只认 `chats`（新服务端；`tasks` 是过渡期冗余，忽略）。
 * - 否则：`chats` 普通行 + `tasks` 映射行合并（旧服务端；两边交叉的按任务行去重）。
 * - 统一按 `lastAt` 倒序，最多 `limit` 条。
 */
export function unifyDirectoryChats(data, limit = DIRECTORY_LIMIT) {
	const chats = Array.isArray(data?.chats) ? data.chats : [];
	const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
	const rows = [];
	if (chats.some(isTaskChat)) {
		for (const chat of chats) {
			if (!chat || !chat.conversationId) continue;
			rows.push({ ...chat, execution: chat.execution || null });
		}
	} else {
		for (const chat of chats) {
			if (!chat || !chat.conversationId) continue;
			rows.push({ ...chat, execution: null });
		}
		for (const task of tasks) {
			if (!task || !task.conversationId) continue;
			rows.push(taskRowFromLegacyTask(task));
		}
	}
	// 同一会话只留一行：任务行覆盖普通行（老服务端 chats 与 tasks 可能交叉）。
	const byId = new Map();
	for (const row of rows) {
		const id = String(row.conversationId || "");
		if (!id) continue;
		if (!byId.has(id) || isTaskChat(row)) byId.set(id, row);
	}
	const cap = Number.isFinite(limit) && limit > 0 ? limit : DIRECTORY_LIMIT;
	return [...byId.values()]
		.sort((a, b) => (Number(b.lastAt) || 0) - (Number(a.lastAt) || 0))
		.slice(0, cap);
}

/**
 * 侧栏/浮卡共用的过滤与排序：目录只放派出去的子智能体任务行（2026-12-12 用户口径
 * 「对话不要放在这里」——总管对话走顶部总管条目、执事对话走执事入口、群聊走群组）；
 * 执事专线（partner-）不进目录；任务行按 `lastAt` 倒序，最多 `limit` 条。
 */
export function directoryChatsOrdered(rows, limit = DIRECTORY_LIMIT) {
	const cap = Number.isFinite(limit) && limit > 0 ? limit : DIRECTORY_LIMIT;
	return (Array.isArray(rows) ? rows : [])
		.filter((chat) => isTaskChat(chat) && !String(chat?.conversationId || "").startsWith("partner-"))
		.sort(
			(a, b) =>
				Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
				(Number(b.lastAt) || 0) - (Number(a.lastAt) || 0),
		)
		.slice(0, cap);
}

/* ── 侧栏按派发人分组（2026-12-12 P4，纯函数）──────────────
   仍是同一份目录行、同一套行模板，只在渲染时分组。目录只收任务行，
   组顺序固定：总管 / 各执事（名册顺序）/ 直接派出；空组不渲染。
   `taskChats` 是旧服务端 `tasks` 键的兜底（新服务端 execution 直接带派发人）。 */

const GROUP_LABEL_CHIEF = "总管";
const GROUP_LABEL_DIRECT = "直接派出";

/** 任务行的派发者：execution 直给 → 旧 tasks 条目兜底 → 缺省归总管。 */
function dispatchedByOf(chat, legacyTasks) {
	const fromExecution = String(chat?.execution?.dispatchedBy || "").trim();
	if (fromExecution) return fromExecution;
	const conversationId = String(chat?.conversationId || "");
	const legacy = (Array.isArray(legacyTasks) ? legacyTasks : []).find(
		(task) => String(task?.conversationId || "") === conversationId,
	);
	return String(legacy?.dispatchedBy || "").trim() || "chief";
}

/** 执事组名：execution → 旧 tasks 条目 → 花名册 → 「执事」。 */
function dispatchedNameOf(chat, legacyTasks, partnerId, partnerNameOf) {
	const fromExecution = String(chat?.execution?.dispatchedByName || "").trim();
	if (fromExecution) return fromExecution;
	const conversationId = String(chat?.conversationId || "");
	const legacy = (Array.isArray(legacyTasks) ? legacyTasks : []).find(
		(task) => String(task?.conversationId || "") === conversationId,
	);
	const fromLegacy = String(legacy?.dispatchedByName || "").trim();
	if (fromLegacy) return fromLegacy;
	const fromPartner = String(partnerNameOf?.(partnerId) || "").trim();
	return fromPartner || "执事";
}

/** 组内顺序：按 lastAt 倒序（任务行没有置顶）。 */
function sortGroupRows(rows) {
	return rows.sort(
		(a, b) =>
			Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
			(Number(b.lastAt) || 0) - (Number(a.lastAt) || 0),
	);
}

/**
 * 目录行 → 固定顺序的分组。
 * @param {any[]} rows 已过滤 / 排序 / 截断的目录行（directoryChatsOrdered 之后）
 * @param {{ partnerNameOf?: (id: string) => string, partnerOrder?: string[], taskChats?: any[] }} [options]
 *   partnerOrder = 花名册顺序（执事 id 数组），未列出者排最后、按首次出现先后。
 * @returns {{ key: string, label: string, rows: any[] }[]}
 */
export function groupDirectoryChats(rows, { partnerNameOf, partnerOrder = [], taskChats = [] } = {}) {
	const chief = [];
	const direct = [];
	const partners = new Map();
	for (const chat of Array.isArray(rows) ? rows : []) {
		if (!chat || !isTaskChat(chat)) continue;
		const dispatchedBy = dispatchedByOf(chat, taskChats);
		if (dispatchedBy === "direct") {
			direct.push(chat);
			continue;
		}
		if (dispatchedBy === "chief") {
			chief.push(chat);
			continue;
		}
		let entry = partners.get(dispatchedBy);
		if (!entry) {
			entry = { rows: [], name: "" };
			partners.set(dispatchedBy, entry);
		}
		entry.rows.push(chat);
		if (!entry.name) entry.name = dispatchedNameOf(chat, taskChats, dispatchedBy, partnerNameOf);
	}

	const rank = new Map(
		(Array.isArray(partnerOrder) ? partnerOrder : []).map((id, index) => [String(id || ""), index]),
	);
	const rankOf = (partnerId) => rank.get(partnerId) ?? Number.MAX_SAFE_INTEGER;
	const partnerGroups = [...partners.entries()]
		.sort((a, b) => rankOf(a[0]) - rankOf(b[0]))
		.map(([partnerId, entry]) => ({
			key: `partner:${partnerId}`,
			label: entry.name || "执事",
			rows: sortGroupRows(entry.rows),
		}));

	return [
		{ key: "chief", label: GROUP_LABEL_CHIEF, rows: sortGroupRows(chief) },
		...partnerGroups,
		{ key: "direct", label: GROUP_LABEL_DIRECT, rows: sortGroupRows(direct) },
	].filter((group) => group.rows.length > 0);
}


/** 任务行副标题：执行器 · 模型；缺哪个省哪个，都没有就不显示。 */
export function executionSubtitle(chat) {
	const execution = chat?.execution;
	if (!execution) return "";
	const label = String(execution.executor?.label || "").trim();
	const model = String(execution.model || "").trim();
	return [label, model].filter(Boolean).join(" · ");
}

/** 任务行状态点语气；`stopped` 里「已完成」给绿，其余（作废 / 未知）给灰。 */
export function lampOfChat(chat) {
	const runState = String(chat?.execution?.runState || "");
	if (runState === "stopped") {
		return String(chat?.execution?.status || "") === "done" ? "done" : "idle";
	}
	return RUN_STATE_LAMP[runState] || "idle";
}

/** 右键菜单分支：有执行记录走任务菜单（归档/删除），否则走普通会话菜单。 */
export function rowMenuKind(chat) {
	return isTaskChat(chat) ? "task" : "chat";
}

/**
 * 目录行 → 旧的 ticket→conversation 查找表（chat-open / task-thread / task-work-view
 * 仍在用 `state.taskChats` 查宿主会话与票状态；侧栏列表不再读它）。
 * 2026-12-12 P0b：`tasks` 键退役后本函数是唯一构造口，`dispatchedBy`（来信头像）
 * 与 `worker.text`（工人行）从 `execution` 补齐；permission 没有事实源，不伪造。
 */
export function taskRowsOf(rows) {
	return (Array.isArray(rows) ? rows : []).filter(isTaskChat).map((chat) => {
		const execution = chat.execution || {};
		const label = String(execution.executor?.label || "").trim();
		const kind = String(execution.executor?.kind || "").trim();
		const model = String(execution.model || "").trim();
		const dispatchedBy = String(execution.dispatchedBy || "").trim();
		const dispatchedByName = String(execution.dispatchedByName || "").trim();
		return {
			conversationId: chat.conversationId,
			ticketId: String(execution.ticketId || ""),
			title: String(chat.title || chat.firstText || ""),
			status: String(execution.status || ""),
			canceled: String(execution.status || "") === "canceled",
			lastAt: Number(chat.lastAt) || 0,
			hostConversationId: execution.parentConversationId || null,
			dispatchedBy,
			dispatchedByName: dispatchedByName || null,
			worker:
				kind || label
					? {
							kind,
							label: label || kind,
							...(model ? { model } : {}),
							text: [label || kind, model ? `模型 ${model}` : ""].filter(Boolean).join(" · "),
						}
					: undefined,
		};
	});
}
