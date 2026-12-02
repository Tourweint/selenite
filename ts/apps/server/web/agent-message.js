/**
 * Agent 之间的消息行（2026-12-01 用户挑的 B 版）。
 *
 * 行里只有三件东西：小头像、头像右下角的方向徽章（↙ 收到 / ↗ 发出）、
 * 一枚「点击查看」的文档图标。名字、执行器、正文都不上墙；全文在整页弹层里。
 *
 * 三个落点共用这一份：
 *   - 工人会话收到的派活留言（总管 / 执事 → 工人，direction "in"）；
 *   - 工人会话发出的汇报（工人 → 总管，direction "out"）；
 *   - 总管 / 执事会话收到的工人汇报（工人 → 总管，direction "in"）。
 *
 * 行里保留一个 `hidden` 的 `.body`：chat-thread 的「唤醒汇报合并」按它读原文，
 * 视觉上不占位。头像元素随返回值交出，花名册晚到时由调用方补画。
 */

import { paintAvatar } from "./avatar.js";
import { el } from "./dom.js";
import { taskInjectedSummary } from "./task-thread-parse.js";
import { openModal } from "./ui-atoms.js";

const ARROW_IN = '<path d="M17 7 7 17"/><path d="M17 17H7V7"/>';
const ARROW_OUT = '<path d="M7 17 17 7"/><path d="M7 7h10v10"/>';
const DOC = '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>';
const WORKER = '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>';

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

/**
 * 往 host 里追加一行 Agent 消息。返回 `{ root, avatar, body }`：
 * root = 行节点（data-at / data-worker-report 由调用方补）；avatar = 头像元素（补画用）；
 * body = 隐藏的正文节点（合并汇报用）。
 */
export function renderAgentMessage(host, payload = {}) {
	if (!host) return { root: null, avatar: null, body: null };
	// 这条不是普通 addMessage 画出来的：首页那句「说吧，我在。」得自己收掉。
	if (el.empty && el.empty.isConnected) el.empty.remove();
	const {
		direction = "in",
		role = "person",
		avatar = null,
		name = "",
		body = "",
		at = 0,
		fresh = false,
	} = payload;

	const wrap = document.createElement("div");
	wrap.className = "msg agent-msg";
	wrap.dataset.direction = direction === "out" ? "out" : "in";
	if (at) wrap.dataset.at = String(at);
	if (fresh) {
		wrap.classList.add("is-new");
		wrap.addEventListener("animationend", () => wrap.classList.remove("is-new"), { once: true });
	}

	const avatarWrap = avatarWithBadge(role, avatar, name, direction);
	const avatarEl = avatarWrap.querySelector(".agent-avatar");

	const view = document.createElement("button");
	view.type = "button";
	view.className = "agent-view";
	view.setAttribute("aria-label", name ? `查看${name}的消息` : "查看消息");
	view.innerHTML = svg(DOC, 14);
	view.addEventListener("click", () => {
		// 头像可能在花名册回来之后才补上：点开时再取一次，别抱渲染那一刻的空值。
		const liveAvatar =
			typeof payload.avatarOf === "function" ? payload.avatarOf() : payload.avatar;
		openAgentMessagePage({ ...payload, avatar: liveAvatar });
	});

	// 隐藏正文：chat-thread 的唤醒汇报合并按 `.body` 读原文，视觉上不占位。
	const text = document.createElement("span");
	text.className = "body agent-body";
	text.hidden = true;
	text.textContent = String(body || "");

	wrap.append(avatarWrap, view, text);
	host.append(wrap);
	return { root: wrap, avatar: avatarEl, body: text };
}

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
