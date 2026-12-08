/**
 * Agent 消息行（2026-12-08 双向消息，用户拍板 A 版：Cindy 胶囊）。
 *
 * 形状：
 *   [↩] 总管  发来了一条消息  ›
 *
 * 收起态**不露正文预览**：只说「发来/发出去一条消息」，动作词（派活/汇报/提问）
 * 和全文都在点开之后看。展开是左边框引文块 + 动作词/时间抬头，没有浮层卡片；
 * 高度 + 淡入 180ms。超过 4000 字在展开体底部给「整页」入口（仍走 openAgentMessagePage）。
 *
 * 三个落点共用这一份：总管会话（双向）、执事会话（入站）、任务专线（双向）。
 * 旧 `author` / letter 卡与旧 `【任务】/【汇报】/【留言】` 分支继续调用本模块，
 * 没有 `agent` 信封时按旧 payload 合成同形信封，仍走一行式（前缀不重复上墙）。
 *
 * 行里保留一个 `hidden` 的 `.body`：chat-thread 的「唤醒汇报合并」按它读原文，
 * 视觉上不占位。头像元素随返回值交出，花名册晚到时由调用方补画（收起行不画头像）。
 */

import { actionWordOf, bodyTextOf, collapsedLabelOf, partyLabel, threadHeadOf } from "./agent-message-model.js";
import { paintAvatar } from "./avatar.js";
import { el } from "./dom.js";
import { state } from "./state.js";
import { TASK_STATUS } from "./tasks-model.js";
import { taskInjectedSummary } from "./task-thread-parse.js";
import { openModal } from "./ui-atoms.js";

const ARROW_IN = '<path d="M17 7 7 17"/><path d="M17 17H7V7"/>';
const ARROW_OUT = '<path d="M7 17 17 7"/><path d="M7 7h10v10"/>';
const WORKER = '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>';
const CHEVRON = '<path d="m6 9 6 6 6-6"/>';
const CORNER = '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-1"/>';

/** 超过这个字数才在展开体底部给「整页」入口（方案 §9）。 */
const FULL_PAGE_LIMIT = 4000;

/** 任务中心主表没列的几个票状态（`running` 只在子任务表里），线程头补上中文。 */
const THREAD_STATUS_LABELS = { running: "进行中" };

function svg(paths, size = 14, stroke = 1.8) {
	return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

function node(tag, className, text) {
	const element = document.createElement(tag);
	if (className) element.className = className;
	if (text !== undefined) element.textContent = text;
	return element;
}

function clockText(at) {
	if (!at) return "";
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return "";
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function buildAvatar(role, avatar, name, className = "agent-avatar") {
	const host = document.createElement("span");
	host.className = `pt-avatar ${className}`;
	if (role === "worker") {
		host.classList.add("is-worker");
		host.innerHTML = svg(WORKER, 15);
	} else {
		paintAvatar(host, avatar || null, name || "");
	}
	return host;
}

function buildBadge(direction) {
	const badge = document.createElement("span");
	badge.className = "agent-badge";
	badge.dataset.dir = direction === "out" ? "out" : "in";
	badge.innerHTML = svg(direction === "out" ? ARROW_OUT : ARROW_IN, 8, 2.4);
	return badge;
}

function avatarWithBadge(role, avatar, name, direction, className) {
	const wrap = document.createElement("span");
	wrap.className = "agent-avatar-wrap";
	wrap.append(buildAvatar(role, avatar, name, className), buildBadge(direction));
	return wrap;
}

/* ── 线程头（同一 threadId 只出一次）──────────────────────── */

function ticketOf(threadId) {
	if (!threadId || !Array.isArray(state.tickets)) return null;
	return state.tickets.find((item) => item && item.id === threadId) || null;
}

/**
 * 只有真工单线程才出线程头。旧条目适配出来的 `legacy-…` 伪线程没有任务可打开，
 * 不出头也不给「打开任务」死链。
 */
function shouldShowThreadHead(agent) {
	const threadId = String(agent?.threadId || "");
	if (!threadId) return false;
	return threadId.startsWith("t-") || Boolean(ticketOf(threadId));
}

function buildThreadHead(info) {
	const threadId = String(info?.threadId || "");
	if (!threadId) return null;
	const head = document.createElement("div");
	head.className = "agent-thread-head";
	head.dataset.threadId = threadId;
	head.append(node("span", "agent-thread-worker", `工人 · ${info.workerLabel || threadId}`));

	const status = String(ticketOf(threadId)?.status || "");
	if (status) {
		const [label] = TASK_STATUS[status] || [THREAD_STATUS_LABELS[status] || status];
		const badge = node("span", "agent-thread-status", label);
		badge.dataset.state = status;
		head.append(badge);
	}

	const link = document.createElement("a");
	link.className = "agent-thread-link";
	link.href = `#/tasks?ticket=${encodeURIComponent(threadId)}`;
	link.textContent = "打开任务";
	head.append(link);
	return head;
}

/**
 * 往上看最近一条「消息」的 threadId；工作块 / 日期条这类脚手架不算断点。
 * 中间夹了主人 / 普通回答气泡就返回空串——线程头按连续消息出。
 */
function lastThreadIdOfRun(host) {
	let current = host?.lastElementChild || null;
	while (current) {
		if (current.classList?.contains("agent-thread-head")) {
			current = current.previousElementSibling;
			continue;
		}
		if (current.classList?.contains("agent-msg")) return String(current.dataset.threadId || "");
		if (current.classList?.contains("msg") || current.classList?.contains("msg-day")) return "";
		current = current.previousElementSibling;
	}
	return "";
}

/**
 * 历史分页跨页后去重线程头：同一条连续 threadId 只保留最上面那一个。
 * 页边界会各自渲染一个头（渲染时看不到另一页），插进 thread 后在这里收口。
 */
export function normalizeAgentThreadHeads(container) {
	if (!container) return;
	let pendingHead = null;
	const seenMessages = new Set();
	const seenThreads = new Set();
	for (const child of [...container.children]) {
		if (child.classList.contains("agent-thread-head")) {
			const headThread = String(child.dataset.threadId || "");
			// 同一 threadId 的第二个头直接删（工作块 / 普通回答不再算断点）。
			if (headThread && seenThreads.has(headThread)) {
				child.remove();
				continue;
			}
			if (headThread) seenThreads.add(headThread);
			if (pendingHead) pendingHead.remove();
			pendingHead = child;
			continue;
		}
		if (child.classList.contains("agent-msg")) {
			// 跨 fragment 拼接时同一 messageId 只留第一条（SSE / 轮询 / 回读三路去重）。
			const messageId = String(child.dataset.agentMessageId || "");
			if (messageId) {
				if (seenMessages.has(messageId)) {
					pendingHead?.remove();
					pendingHead = null;
					child.remove();
					continue;
				}
				seenMessages.add(messageId);
			}
			const threadId = String(child.dataset.threadId || "");
			if (!threadId) {
				pendingHead?.remove();
				pendingHead = null;
				continue;
			}
			// 当前消息自己的头（紧挨着它）要保留；别的 thread 的孤儿头才删。
			const ownHead = Boolean(
				pendingHead && String(pendingHead.dataset.threadId || "") === threadId,
			);
			if (!ownHead) pendingHead?.remove();
			if (!ownHead && !seenThreads.has(threadId) && child.__agentThread) {
				const head = buildThreadHead(child.__agentThread);
				if (head) child.before(head);
				seenThreads.add(threadId);
			}
			pendingHead = null;
			continue;
		}
		if (child.classList.contains("msg") || child.classList.contains("msg-day")) {
			pendingHead?.remove();
			pendingHead = null;
		}
	}
	pendingHead?.remove();
}

/* ── 行渲染 ───────────────────────────────────────────────── */

/** 旧调用方（chat-thread / task-thread 的前缀分支）没有信封：按旧 payload 合成同形的一条。 */
function agentOfLegacyPayload(payload, body) {
	const fromWorker = payload.role === "worker";
	const at = Number(payload.at);
	const threadId = String(
		payload.threadId || (/^t-/.test(String(payload.worker || "")) ? payload.worker : ""),
	).trim();
	return {
		messageId: "",
		threadId,
		from: {
			kind: fromWorker ? "worker" : "chief",
			id: "",
			name: String(payload.name || (fromWorker ? "工人" : "总管")),
		},
		to: { kind: fromWorker ? "chief" : "worker", id: "", name: fromWorker ? "总管" : "工人" },
		messageKind: fromWorker ? "report" : "request",
		body: String(body || ""),
		status: "delivered",
		createdAt: Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : "",
	};
}

function existingRowOf(host, messageId) {
	if (!messageId) return null;
	for (const row of host.querySelectorAll(".agent-msg[data-agent-message-id]")) {
		if (row.dataset.agentMessageId === messageId) return row;
	}
	return null;
}

function handlesOf(root) {
	return {
		root,
		avatar: root?.querySelector(".agent-avatar") || null,
		body: root?.querySelector(".agent-body") || null,
		created: false,
	};
}

/**
 * 往 host 里追加一行 Agent 消息。返回 `{ root, avatar, body }`：
 * root = 行节点（data-at / data-worker-report 由本函数补）；avatar = 头像元素（补画用）；
 * body = 隐藏的正文节点（合并汇报用）。
 *
 * payload：
 * - `agent`：完整的 AgentMessage 信封（P1 契约）；没有就按旧 payload 合成；
 * - `direction`：`in` / `out`（相对当前会话）；
 * - `fresh`：现场新到，播入场；
 * - `at` / `body` / `name` / `avatar` / `avatarOf` / `worker` / `injected`：兼容旧调用方。
 *
 * 同一个 `messageId` 在 host 里只出现一次（SSE / 轮询 / 回读三路去重）。
 */
export function renderAgentMessageRow(host, payload = {}) {
	if (!host) return { root: null, avatar: null, body: null, created: false };
	// 唤醒合并（takeReportMirrors）可能先把上一条汇报行摘走，留下孤立的线程头：
	// 末尾的头没有后随消息就是孤儿，清掉再决定这一条要不要新头。
	while (host.lastElementChild?.classList?.contains("agent-thread-head")) {
		host.lastElementChild.remove();
	}
	const rawAgent = payload.agent && typeof payload.agent === "object" ? payload.agent : null;
	// 正文优先信封里的 `agent.body`（2026-12-08 契约）；信封缺正文才用 payload.body。
	const body = rawAgent ? bodyTextOf(rawAgent, payload.body) : String(payload.body ?? "");
	const agent = rawAgent || agentOfLegacyPayload(payload, body);
	const messageId = String(agent.messageId || "");

	const existing = existingRowOf(host, messageId);
	if (existing) return handlesOf(existing);

	// 这条不是普通 addMessage 画出来的：首页那句「说吧，我在。」得自己收掉。
	if (el.empty && el.empty.isConnected) el.empty.remove();

	// 旧前缀适配是服务端从 `pi.assistant` 文本还原的：`【汇报】` 的 role 是 assistant，
	// 但语义是工人→总管（入站）。按 from 判方向，不按 role 判；调用方显式传方向时照旧。
	const direction = rawAgent?.legacy
		? rawAgent.from?.kind === "worker"
			? "in"
			: "out"
		: payload.direction === "out"
			? "out"
			: "in";
	const atPayload = Number(payload.at);
	const createdAt = Date.parse(String(agent.createdAt || ""));
	const at = Number.isFinite(atPayload) && atPayload > 0 ? atPayload : Number.isFinite(createdAt) ? createdAt : 0;
	const from = agent.from || {};
	const threadId = String(agent.threadId || "");

	const wrap = document.createElement("div");
	wrap.className = "msg agent-msg";
	wrap.dataset.direction = direction;
	if (at) wrap.dataset.at = String(at);
	if (messageId) wrap.dataset.agentMessageId = messageId;
	if (threadId) wrap.dataset.threadId = threadId;
	if (agent.from?.kind === "worker" && agent.messageKind === "report" && threadId) {
		wrap.dataset.workerReport = threadId;
	}
	if (payload.fresh) {
		wrap.classList.add("is-new");
		wrap.addEventListener("animationend", () => wrap.classList.remove("is-new"), { once: true });
	}

	if (shouldShowThreadHead(agent)) {
		const info = threadHeadOf(agent);
		wrap.__agentThread = info;
		// 同一 threadId 只出一个头：工作块 / 普通回答会把「连续」打断，但用户看到的
		// 还是同一张单，重复头只是噪音（2026-12-08 真页面验收发现）。
		const headSelector = `.agent-thread-head[data-thread-id="${String(threadId).replace(/"/g, '\\"')}"]`;
		if (lastThreadIdOfRun(host) !== threadId && !host.querySelector(headSelector)) {
			const head = buildThreadHead(info);
			if (head) host.append(head);
		}
	}

	const liveAvatar = () =>
		typeof payload.avatarOf === "function" ? payload.avatarOf() : payload.avatar;
	// 头像仍建出来交给调用方（花名册晚到补画），但收起行不画它——A 版是 Cindy 胶囊。
	const avatarEl = buildAvatar(
		from.kind === "worker" ? "worker" : "person",
		liveAvatar(),
		from.name || payload.name || "",
		"agent-avatar",
	);

	const line = document.createElement("div");
	line.className = "agent-line";
	line.tabIndex = 0;
	line.setAttribute("role", "button");
	line.setAttribute("aria-expanded", "false");

	const corner = node("span", "agent-corner");
	corner.innerHTML = svg(CORNER, 13);
	line.append(
		corner,
		node("span", "agent-sender", partyLabel(from)),
		node("span", "agent-generic", collapsedLabelOf(direction)),
	);

	if (agent.status === "queued" || agent.status === "failed") {
		const status = node("span", "agent-status", agent.status === "queued" ? "排队中" : "失败");
		status.dataset.state = agent.status;
		line.append(status);
	}

	const chevron = node("span", "agent-chevron");
	chevron.innerHTML = svg(CHEVRON, 14);
	line.append(chevron);

	const when = clockText(at);
	if (when) {
		const time = node("time", "agent-time", when);
		time.dateTime = new Date(at).toISOString();
		line.append(time);
	}

	const expand = document.createElement("div");
	expand.className = "agent-expand";
	const expandInner = node("div", "agent-expand-inner");
	const expandContent = node("div", "agent-expand-content");
	const meta = node("div", "agent-expand-meta");
	meta.append(node("span", "agent-expand-action", actionWordOf(agent.messageKind)));
	if (when) meta.append(node("span", "agent-expand-time", when));
	expandContent.append(meta, node("div", "agent-expand-body", body));
	if (body.length > FULL_PAGE_LIMIT) {
		const full = document.createElement("button");
		full.type = "button";
		full.className = "agent-full-page";
		full.textContent = "整页";
		full.addEventListener("click", () => {
			openAgentMessagePage({
				role: from.kind === "worker" ? "worker" : "person",
				direction,
				avatar: liveAvatar(),
				name: from.name || payload.name || "",
				worker: payload.worker || "",
				body,
				at,
				injected: payload.injected,
			});
		});
		expandContent.append(full);
	}
	expandInner.append(expandContent);
	expand.append(expandInner);

	const setExpanded = (open) => {
		if (open) {
			wrap.dataset.expanded = "1";
			line.setAttribute("aria-expanded", "true");
		} else {
			delete wrap.dataset.expanded;
			line.setAttribute("aria-expanded", "false");
		}
	};
	const toggle = () => setExpanded(wrap.dataset.expanded !== "1");
	line.addEventListener("click", toggle);
	line.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		event.preventDefault();
		toggle();
	});

	// 隐藏正文：chat-thread 的唤醒汇报合并按 `.body` 读原文，视觉上不占位。
	const text = node("span", "body agent-body", body);
	text.hidden = true;

	wrap.append(line, expand, text);
	host.append(wrap);
	return { root: wrap, avatar: avatarEl, body: text, created: true };
}

/** 兼容旧调用名（chat-thread.js / task-thread.js 的既有 import 不断）。 */
export { renderAgentMessageRow as renderAgentMessage };

/** 整页：头像 + 方向徽章 + 名字 / 执行器 + 时间 + 全文；注入段默认折叠。 */
export function openAgentMessagePage(payload = {}) {
	openModal("消息", (host) => {
		const page = document.createElement("div");
		page.className = "agent-page";

		const head = document.createElement("div");
		head.className = "agent-page-head";
		const avatarWrap = avatarWithBadge(
			payload.role === "worker" ? "worker" : "person",
			payload.avatar || null,
			payload.name || "",
			payload.direction || "in",
			"agent-page-avatar",
		);
		const who = node("div", "agent-page-who");
		if (payload.name) who.append(node("span", "agent-page-name", String(payload.name)));
		const worker = String(payload.worker || "").trim();
		if (worker) who.append(node("span", "agent-page-worker", worker));
		head.append(avatarWrap, who);
		const when = clockText(payload.at);
		if (when) head.append(node("time", "agent-page-when", when));

		const body = node("div", "agent-page-body", String(payload.body || ""));
		page.append(head, body);

		if (payload.injected) {
			const summary = taskInjectedSummary(payload.injected);
			const details = node("details", "agent-page-internal");
			const title = node(
				"summary",
				null,
				`内部注入 · ${summary.title}${summary.count ? `（${summary.count} 条）` : ""}`,
			);
			const pre = node("pre", "agent-page-internal-body", String(payload.injected));
			details.append(title, pre);
			page.append(details);
		}

		host.append(page);
	}, { className: "modal-wide" });
}
