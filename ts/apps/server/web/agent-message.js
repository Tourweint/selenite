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

import { actionWordOf, bodyTextOf, rowPartsOf } from "./agent-message-model.js";
import { paintAvatar } from "./avatar.js";
import { el } from "./dom.js";
import { updateHomeMode } from "./shell.js";
import { openModal } from "./ui-atoms.js";

/** 整页「内部注入」折叠行的标题与条数（2026-12-15 从 task-thread-parse.js 迁入本文件）。 */
function taskInjectedSummary(injected) {
	const source = String(injected ?? "").trim();
	if (!source) return { title: "", count: 0 };
	const heading = /^##\s*([^（(\n]+)[（(]/.exec(source);
	const count = source.split("\n").filter((line) => /^\s*-\s*\[/.test(line)).length;
	return { title: (heading?.[1] || "内部注入").trim(), count };
}

const ARROW_IN = '<path d="M17 7 7 17"/><path d="M17 17H7V7"/>';
const ARROW_OUT = '<path d="M7 17 17 7"/><path d="M7 7h10v10"/>';
const WORKER = '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>';
const CHEVRON = '<path d="m6 9 6 6 6-6"/>';
const CORNER = '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-1"/>';

/** 超过这个字数才在展开体底部给「整页」入口（方案 §9）。 */
const FULL_PAGE_LIMIT = 4000;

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

/* ── 历史分页跨页去重 ─────────────────────────────────────── */

/**
 * 跨页后同一条消息只留第一条（2026-12-10 起不再画工人线程头：
 * 消息就是事实，不再挂「工人 · t-xxx / 状态 / 打开会话」那套工单皮）。
 * 页边界会各自渲染一次，插进 thread 后在这里按 messageId 收口。
 *
 * 2026-12-11：出站行会嵌进助手块内部，直接子节点已经扫不到它了；
 * 改成整棵子树按文档顺序扫（嵌套行也会在它所在的位置被访问到）。
 */
export function normalizeAgentThreadHeads(container) {
	if (!container) return;
	const seenMessages = new Set();
	for (const row of container.querySelectorAll(".agent-msg")) {
		const messageId = String(row.dataset.agentMessageId || "");
		if (!messageId) continue;
		if (seenMessages.has(messageId)) row.remove();
		else seenMessages.add(messageId);
	}
}

/* ── 出站行归位（2026-12-12 用户拍板 A 版，替换 2026-12-11 方案 a）──
 * 「发出去一条消息 → 目标」属于它前面那条回复：并进该助手块的**最后一段正文**
 * （`.body` 的末尾），成为回答正文的最后一截；收到的行不动。
 * A 版与旧行为的差别只有落点：从「助手块内、`.msg-foot` 之前」改到「正文 `.body` 内」。
 * 回滚开关（前端）：`localStorage["lifediary.outboundInBody"] = "0"` 回到旧落点。
 * 幂等：已经嵌在助手块里的行直接跳过，所以每条改 DOM 的路径都可以重复调用。
 * 2026-12-15：任务会话并入通用 `chat-open` 链后回答就是普通 `.msg.assistant`，
 * 旧 `.task-worker-view` 特判随工作视图一起删除；出站行照普通助手块归位。 */
function outboundRowsIntoBody() {
	try {
		return globalThis.localStorage?.getItem("lifediary.outboundInBody") !== "0";
	} catch {
		// 读不到 storage（隐私模式 / 非浏览器环境）就走新行为。
		return true;
	}
}

function lastBodyOf(assistant) {
	return [...assistant.querySelectorAll(":scope > .body, :scope > .flow > .body")].at(-1) || null;
}

export function nestOutboundRows(container) {
	if (!container) return;
	const intoBody = outboundRowsIntoBody();
	for (const row of container.querySelectorAll('.agent-msg[data-direction="out"]')) {
		const owner = row.parentElement?.closest(".msg.assistant") || null;
		if (owner) {
			// 已归位：不重复插入。A 版下若助手块后来又长出正文段（任务工作视图先建壳、
			// 后铺正文），把行挪到新的最后一段；回滚形态（助手块内旧落点）保持不动。
			if (!intoBody) continue;
			const body = lastBodyOf(owner);
			if (body && row.parentElement !== body) body.append(row);
			continue;
		}
		let assistant = null;
		for (let node = row.previousElementSibling; node; node = node.previousElementSibling) {
			if (node.classList.contains("msg") && node.classList.contains("assistant")) {
				assistant = node;
				break;
			}
			if (!node.classList.contains("msg")) continue; // 日期条 / 状态行等不是消息，跨过去
			if (node.classList.contains("user") || node.classList.contains("letter")) {
				// 回合边界：主人/来信说的那一句之前，不是这条回复的回合。
				break;
			}
			if (node.classList.contains("agent-msg")) {
				// 现场出站行压到 done 才画，期间收到的 Agent 消息会排在它前面
				//（DOM 顺序 ≠ transcript 顺序）。只有时间上更晚的那条可以跨过去；
				// 更早的就是回合边界，不往更早的回复里塞。
				const at = Number(row.dataset.at || 0);
				const nodeAt = Number(node.dataset.at || 0);
				if (at > 0 && nodeAt > 0 && nodeAt > at) continue;
				break;
			}
			// .msg.notice / .msg.stopped / .msg.error 等通知类节点不是边界，继续往前找。
		}
		// 找不到前一条回复（页边界把两半分开了）：先留在原位，整条线程插好后
		// 由调用方的容器级调用再收口。
		if (!assistant) continue;
		const foot = [...assistant.children].find((child) => child.classList.contains("msg-foot"));
		// A 版（2026-12-12）：并进最后一段正文。历史回读里一段话可能在 `.flow > .body`
		// （中间说过的话）或助手块的直接子 `.body`（收尾回答），取文档顺序的最后一段。
		const body = intoBody ? lastBodyOf(assistant) : null;
		if (body) body.append(row);
		// 空回复只有 steps（没有 `.body`）：回退旧落点，仍然属于这条回复。
		else if (foot) assistant.insertBefore(row, foot);
		else assistant.append(row);
	}
}

/* ── 行渲染 ───────────────────────────────────────────────── */

/** 旧调用方（chat-thread 的前缀分支）没有信封：按旧 payload 合成同形的一条。 */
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
 * - `forceDirection`：true 时 `direction` 压过 legacy 的 from 判定（任务专线入站用）；
 * - `showStatus`：默认 true；传 false 去掉行上的排队 / 失败徽标；
 *   工人线程头（工单状态 / 打开会话）2026-12-10 起一律不画，本函数不再收 `showThreadHead`；
 * - `synthesized`：true 时行内补一枚「外部运行时 · 无真实执行会话」浅色注记
 *   （2026-12-12 F 第 3 档；普通 pool / host 消息不传）；
 * - `fresh`：现场新到，播入场；
 * - `at` / `body` / `name` / `avatar` / `avatarOf` / `worker` / `injected`：兼容旧调用方。
 *
 * 同一个 `messageId` 在 host 里只出现一次（SSE / 轮询 / 回读三路去重）。
 */
export function renderAgentMessageRow(host, payload = {}) {
	if (!host) return { root: null, avatar: null, body: null, created: false };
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
	// `forceDirection`（2026-12-09）：任务专线按「相对本线程」判方向，入站的总管 / 执事消息
	// 即使 legacy 也不能被 from 判成发出——由调用方锁定 payload.direction。
	const payloadDirection = payload.direction === "out" ? "out" : payload.direction === "in" ? "in" : "";
	const direction =
		payload.forceDirection && payloadDirection
			? payloadDirection
			: rawAgent?.legacy
				? rawAgent.from?.kind === "worker"
					? "in"
					: "out"
				: payloadDirection === "out"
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

	// 2026-12-10 用户口径：不画工人线程头（工单状态 / 「打开会话」都不要）。
	// 一条消息就是一条消息；执行状态由任务中心与会话列表投影，不挂在消息上面。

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
	corner.innerHTML = svg(direction === "out" ? ARROW_OUT : CORNER, 13);
	line.append(corner);
	// 发出：不写发送者，顺序是「发出去一条消息 → 收件人」（2026-12-11 用户口径）；
	// 收到：发送者本身就是信息，保持「<发送者> 发来了一条消息」。
	for (const part of rowPartsOf(direction, from, agent.to)) {
		line.append(node("span", part.className, part.text));
	}

	if (payload.synthesized === true) {
		// 外部运行时终态合成（2026-12-12）：轻量注记，不改正文、不加大卡片；
		// 普通 pool / host 消息调用方不传这个字段，不会出现。
		const note = node("span", "agent-synth-note", "外部运行时 · 无真实执行会话");
		note.title = "这条终态报告由外部 CLI / ACP 合成，没有真实执行会话过程";
		line.append(note);
	}

	if (payload.showStatus !== false && (agent.status === "queued" || agent.status === "failed")) {
		const status = node("span", "agent-status", agent.status === "queued" ? "排队中" : "失败");
		status.dataset.state = agent.status;
		line.append(status);
	}

	const chevron = node("span", "agent-chevron");
	chevron.innerHTML = svg(CHEVRON, 14);
	line.append(chevron);

	const when = clockText(at);
	// 2026-12-13 用户口径：发出去的消息行不挂时刻。
	// 原来 hover 这一行，末尾会淡入「几点发的」；用户嫌多余——发消息的人关心它去了哪，
	// 不关心几点发的。要看时间点开这一行，抬头里仍有（下面的 agent-expand-meta）。
	if (when && direction !== "out") {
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
	// 2026-12-11 用户拍板：发出的消息属于这条回复，渲染完立刻归位到助手块里。
	nestOutboundRows(host);
	// 这张行也是线程里的一条「消息」：空会话的第一条若是工人来信 / 任务来信，
	// 不能一直停在首页态（居中、顶栏隐藏、输入框抬到中间）。
	updateHomeMode();
	return { root: wrap, avatar: avatarEl, body: text, created: true };
}

/** 兼容旧调用名（chat-thread.js 的既有 import 不断）。 */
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
