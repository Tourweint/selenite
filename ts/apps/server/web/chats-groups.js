/**
 * 侧栏智能体目录的挂载（2026-12-12 智能体目录统一 P1 / P4 分组）。
 *
 * 2026-11-15 的「其他 / 总管 / 执事」文件夹分组随任务中心收口退役：侧栏只有一个
 * 目录，一行一个任务。P4 起仍在同一份目录行上渲染，只按派发人分组（总管 /
 * 各执事 / 直接派出）；行怎么建在 chats-list.js（统一 buildChatRow），这里只负责
 * 组头 + 组内行 + 「查看更多」，并挂上编排观察面板（E 批 O4，形态不变、仍追加在末尾）。
 *
 * 组折叠与「查看更多」都是内存态，由 chats-list 传入；本模块不 import state。
 */

import { el } from "./dom.js";
import { chevSvg } from "./icons.js";
import { refreshOrchestrationPanel } from "./orchestration-panel.js";

/** 每组默认露出的行数（用户口径：任务多了先看前几条，想看全部点「查看更多」）。 */
export const GROUP_PREVIEW = 5;

/**
 * @param {{ key: string, label: string, rows: any[] }[]} groups 分组结果（directory-chats.js）
 * @param {{
 *   buildRow: (chat: any) => HTMLElement,
 *   isOpen?: (key: string) => boolean,
 *   isMore?: (key: string) => boolean,
 *   onToggle?: (key: string) => void,
 *   onMore?: (key: string) => void,
 * }} options
 */
export function renderGroupedChats(groups, options = {}) {
	const box = el.chats;
	if (!box) return;
	const { buildRow, isOpen = () => true, isMore = () => false, onToggle, onMore } = options;
	const nodes = [];
	for (const group of Array.isArray(groups) ? groups : []) {
		const rows = Array.isArray(group.rows) ? group.rows : [];
		if (!rows.length) continue;
		const open = isOpen(group.key);
		const expanded = isMore(group.key) && rows.length > GROUP_PREVIEW;

		const wrap = document.createElement("div");
		wrap.className = open ? "chat-folder" : "chat-folder is-closed";
		wrap.dataset.folder = group.key;

		// 组头只写组名（不加条数 / 解释字）；chevron 走全站统一的 .chev 旋转。
		const head = document.createElement("button");
		head.type = "button";
		head.className = "chat-folder-head";
		head.setAttribute("aria-expanded", open ? "true" : "false");
		head.innerHTML = `${chevSvg("chat-folder-chevron chev")}<span class="chat-folder-name"></span>`;
		head.querySelector(".chat-folder-name").textContent = group.label;
		head.addEventListener("click", () => onToggle?.(group.key));

		const fold = document.createElement("div");
		fold.className = "chat-folder-fold";
		const body = document.createElement("div");
		body.className = "chat-folder-body";
		for (const chat of expanded ? rows : rows.slice(0, GROUP_PREVIEW)) body.append(buildRow(chat));
		if (rows.length > GROUP_PREVIEW && !expanded) {
			const more = document.createElement("button");
			more.type = "button";
			more.className = "chat-folder-more-btn";
			more.innerHTML = '<span class="chat-folder-more-label">查看更多</span>';
			more.addEventListener("click", () => onMore?.(group.key));
			body.append(more);
		}
		fold.append(body);
		wrap.append(head, fold);
		nodes.push(wrap);
	}
	box.replaceChildren(...nodes);
	// 编排观察异步取数后自行追加；无群上下文 / 开关关 / 读失败都由面板归一成空态。
	void refreshOrchestrationPanel();
}
