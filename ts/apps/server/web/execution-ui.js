/**
 * 会话页执行入口 + 执行抽屉（2026-12-12 智能体目录统一 P3；2026-12-14 简化批）。
 *
 * 入口不再是标题下面一整行执行头，而是标题右侧一个轻量小入口（状态点 + 状态词）：
 * - 只在 `task-` 会话出现；还没有执行投影时也是中性「执行详情」；
 * - 点开右侧抽屉（步骤、产物、失败原因、取消 / 重试 / 删除会话）；
 * - 旧深链 `#/tasks?ticket=` 与 `#/?exec=1` 仍展开抽屉。
 *
 * 抽屉按票状态分流（详见 tasks-detail.js）：
 * - done / canceled / aborted：结果摘要 + 产物 + 看工作过程 + 删除会话；
 * - failed：失败原因置顶 + 重试主按钮 + 产物 + 看工作过程；
 * - 活跃态：最近动作 / 心跳 / 极简阶段点 + 步骤 + 产物 + 取消。
 *
 * 4s 轮询只对活跃态开启；终态（含失败）打开即停，抽屉关闭也停。
 */

import { startNewChat } from "./chat-open.js";
import { el } from "./dom.js";
import {
	chatExecHash,
	executionDrawerOf,
	executionEntryOf,
	executionModeOf,
	executionPollingOf,
	executionTitleOf,
	productDirsOf,
	taskTicketIdOf,
} from "./execution-view.js";
import { request } from "./net.js";
import { currentRoute } from "./route.js";
import { state } from "./state.js";
import { openTaskDeleteModal } from "./task-delete.js";
import { executionDrawerHtml } from "./tasks-detail.js";
import { mountGroupPanel } from "./orchestration-groups.js";
import { confirmCancelTicket, performTicketAction } from "./tasks-live.js";
import { noMotion, toast } from "./ui-atoms.js";

const DRAWER_MS = 250;
const DRAWER_POLL_MS = 4000;

let drawerTicketId = "";
let drawerData = null;
let drawerError = "";
let drawerSignature = "";
let drawerFetching = false;
let drawerCloseTimer = 0;
let drawerPollTimer = 0;

function sources() {
	return {
		directoryChats: state.directoryChats,
		taskChats: state.taskChats,
	};
}

function drawerOpen() {
	return Boolean(el.execDrawer) && !el.execDrawer.hidden && !el.execDrawer.classList.contains("pop-closing");
}

/** 会话页地址带不带 `?exec=1`：只替换地址，不触发 hashchange（不重跑路由）。 */
function setExecHash(on) {
	if (currentRoute() !== "chat") return;
	const next = chatExecHash(on);
	if (location.hash === next) return;
	history.replaceState(null, "", next);
}

function setEntryExpanded(on) {
	el.execEntry?.setAttribute("aria-expanded", String(Boolean(on)));
}

/* ── 标题右侧入口 ───────────────────────────────────────── */

/**
 * 按当前会话重画入口：`task-` 会话显示状态点 + 状态词；普通会话整块 hidden。
 * 抽屉开着时用刚拉到的票详情当最新状态，关掉后回落到目录投影。
 */
export function syncExecutionEntry() {
	if (!el.execEntry) return;
	const conversationId = String(state.conversationId || "");
	const ticketId = taskTicketIdOf(conversationId);
	const detail = drawerData && drawerTicketId === ticketId ? drawerData : null;
	const model = ticketId ? executionEntryOf(conversationId, sources(), detail) : null;
	if (!model) {
		el.execEntry.hidden = true;
		delete el.execEntry.dataset.ticket;
		el.execEntryLabel.textContent = "";
		return;
	}
	el.execEntry.hidden = false;
	el.execEntry.dataset.ticket = model.ticketId;
	el.execEntryLamp.dataset.lamp = model.lamp;
	el.execEntryLabel.textContent = model.label;
	const hint = `查看执行详情：${model.label}`;
	el.execEntry.title = hint;
	el.execEntry.setAttribute("aria-label", hint);
	setEntryExpanded(drawerOpen());
}

/* ── 执行抽屉 ───────────────────────────────────────────── */

function drawerHead() {
	const data = drawerData;
	const ticket = data?.ticket || null;
	const title = executionTitleOf(data, drawerTicketId);
	const ticketId = String(ticket?.id || drawerTicketId || "").trim();
	const head = document.createElement("div");
	head.className = "cs-head ex-drawer-head";
	const id = document.createElement("div");
	id.className = "ex-drawer-id";
	const name = document.createElement("span");
	name.className = "ex-drawer-title";
	name.textContent = title;
	name.title = title;
	id.append(name);
	if (ticketId) {
		const no = document.createElement("span");
		no.className = "ex-drawer-ticket";
		no.textContent = `#${ticketId}`;
		no.title = "任务单号";
		id.append(no);
	}
	const close = document.createElement("button");
	close.type = "button";
	close.className = "cs-icon-btn";
	close.setAttribute("aria-label", "关闭");
	close.dataset.execClose = "1";
	close.innerHTML =
		'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
	head.append(id, close);
	return head;
}

function renderExecutionDrawer({ loading = false } = {}) {
	if (!el.execDrawer) return;
	const scroll = el.execDrawer.querySelector(".cs-body");
	const keepScroll = scroll ? scroll.scrollTop : 0;
	el.execDrawer.replaceChildren(drawerHead());
	const body = document.createElement("div");
	body.className = "cs-body exec-drawer-body";
	if (loading && !drawerData) {
		body.innerHTML = '<div class="td-note">正在读取执行记录…</div>';
	} else if (drawerError) {
		body.innerHTML = `<div class="ex-error">
            <p class="td-note" data-tone="fail">${drawerError}</p>
            <div class="ex-actions"><button class="tk-act" type="button" data-exec-retry>重试</button></div>
          </div>`;
	} else if (drawerData) {
		const model = executionDrawerOf(`task-${drawerTicketId}`, sources(), drawerData);
		body.innerHTML = executionDrawerHtml(drawerData, drawerTicketId, {
			productDirs: model?.productDirs || productDirsOf(drawerData, null),
			mode: executionModeOf(drawerData),
		});
		// 父子会话组（2026-12-12 二期 E）：任务详情 = 会话页执行抽屉，挂同一份组面板。
		const groupHost = body.querySelector("[data-orch-group-host]");
		if (groupHost) {
			void mountGroupPanel(groupHost, { groupId: groupHost.dataset.orchGroupHost });
		}
	} else {
		body.innerHTML = '<div class="td-note">还没读到执行记录。</div>';
	}
	el.execDrawer.append(body);
	if (scroll && body.scrollHeight > 0) body.scrollTop = keepScroll;
}

async function refreshExecutionDrawer() {
	const ticketId = drawerTicketId;
	if (!ticketId || drawerFetching) return;
	drawerFetching = true;
	try {
		const response = await request(`/api/v1/tickets/${encodeURIComponent(ticketId)}`, {
			cache: "no-store",
		});
		if (drawerTicketId !== ticketId) return;
		if (!response.ok) {
			drawerData = null;
			drawerError =
				response.status === 404
					? "找不到这张任务单，可能已经被清理了。"
					: `执行记录没读出来（HTTP ${response.status}）。`;
			renderExecutionDrawer();
			// 404 = 票没了，轮询只会一直空转；其它错误留给用户「重试」。
			if (response.status === 404) stopDrawerPoll();
			return;
		}
		const data = await response.json().catch(() => null);
		if (!data || drawerTicketId !== ticketId) return;
		drawerData = data;
		drawerError = "";
		// 4s 轮询大多拍到同一份数据：没变就不重画，别把用户正在看的抽屉重建一遍。
		const signature = JSON.stringify(data);
		if (signature !== drawerSignature) {
			drawerSignature = signature;
			renderExecutionDrawer();
		}
		syncExecutionEntry();
		syncDrawerPoll();
	} catch {
		if (drawerTicketId !== ticketId) return;
		drawerError = "执行记录没读出来，稍后再试一次。";
		renderExecutionDrawer();
	} finally {
		drawerFetching = false;
	}
}

function startDrawerPoll() {
	if (drawerPollTimer) return;
	drawerPollTimer = window.setInterval(() => {
		if (document.hidden || !drawerOpen()) return;
		void refreshExecutionDrawer();
	}, DRAWER_POLL_MS);
}

function stopDrawerPoll() {
	if (!drawerPollTimer) return;
	clearInterval(drawerPollTimer);
	drawerPollTimer = 0;
}

/** 只有活跃态才转 4s 轮询；终态 / 失败 / 抽屉关着一律停。 */
function syncDrawerPoll() {
	if (!drawerOpen() || !drawerData || !executionPollingOf(drawerData)) {
		stopDrawerPoll();
		return;
	}
	startDrawerPoll();
}

/** 打开（或切换）执行抽屉：地址栏带 `?exec=1`，刷新后仍展开。 */
export function openExecutionDrawer(ticketId) {
	const id = String(ticketId || "").trim();
	if (!id || !el.execDrawer) return;
	const wasOpen = drawerOpen();
	if (drawerTicketId !== id) {
		drawerData = null;
		drawerError = "";
		drawerSignature = "";
	}
	drawerTicketId = id;
	clearTimeout(drawerCloseTimer);
	el.execDrawer.classList.remove("pop-closing");
	el.execOverlay.classList.remove("pop-closing");
	el.execDrawer.hidden = false;
	el.execOverlay.hidden = false;
	setExecHash(true);
	setEntryExpanded(true);
	renderExecutionDrawer({ loading: !drawerData });
	void refreshExecutionDrawer();
	if (wasOpen || noMotion.matches) return;
	el.execDrawer.classList.remove("pop-open");
	el.execOverlay.classList.remove("pop-open");
	void el.execDrawer.offsetWidth;
	el.execDrawer.classList.add("pop-open");
	el.execOverlay.classList.add("pop-open");
}

/** 关闭执行抽屉；`clearHash` 时把地址恢复成 `#/`。 */
export function closeExecutionDrawer({ clearHash = true } = {}) {
	if (!el.execDrawer) return;
	if (clearHash) setExecHash(false);
	if (el.execDrawer.hidden) {
		setEntryExpanded(false);
		return;
	}
	stopDrawerPoll();
	clearTimeout(drawerCloseTimer);
	setEntryExpanded(false);
	const finish = () => {
		el.execDrawer.hidden = true;
		el.execOverlay.hidden = true;
		el.execDrawer.classList.remove("pop-open", "pop-closing");
		el.execOverlay.classList.remove("pop-open", "pop-closing");
		el.execDrawer.replaceChildren();
		drawerTicketId = "";
		drawerData = null;
		drawerError = "";
		drawerSignature = "";
		syncExecutionEntry();
	};
	if (noMotion.matches) {
		finish();
		return;
	}
	el.execDrawer.classList.remove("pop-open");
	el.execOverlay.classList.remove("pop-open");
	void el.execDrawer.offsetWidth;
	el.execDrawer.classList.add("pop-closing");
	el.execOverlay.classList.add("pop-closing");
	drawerCloseTimer = window.setTimeout(finish, DRAWER_MS);
}

/** 刷新后地址带 `?exec=1`：当前会话是任务会话就展开抽屉，否则把参数收掉。 */
export function maybeOpenExecutionDrawer() {
	const ticketId = taskTicketIdOf(state.conversationId);
	if (!ticketId) {
		setExecHash(false);
		return false;
	}
	openExecutionDrawer(ticketId);
	return true;
}

/** 关闭抽屉并把视口带到会话里的工作过程块；没有工作记录就只关抽屉。 */
function jumpToWork() {
	closeExecutionDrawer();
	const work = el.thread?.querySelector(".task-worker-view");
	if (!work) {
		toast("工作过程还没开始");
		return;
	}
	work.scrollIntoView({ block: "center" });
	work.classList.remove("is-jump-hit");
	void work.offsetWidth;
	work.classList.add("is-jump-hit");
	window.setTimeout(() => work.classList.remove("is-jump-hit"), 2800);
}

/**
 * 产物路径：能写剪贴板就写；不行（非安全上下文 / 权限拒绝）就选中文字，
 * 让用户自己 Ctrl+C，并说明发生了什么。
 */
async function copyProductPath(button) {
	const text = button.dataset.execCopy || "";
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			toast("路径已复制");
			return;
		}
	} catch {
		/* 落到选中文字 */
	}
	const code = button.querySelector("code") || button;
	const range = document.createRange();
	range.selectNodeContents(code);
	const selection = window.getSelection();
	selection?.removeAllRanges();
	selection?.addRange(range);
	toast("已选中路径，按 Ctrl+C 复制");
}

/* ── 事件 ───────────────────────────────────────────────── */

el.execEntry?.addEventListener("click", () => {
	const ticketId = el.execEntry.dataset.ticket || taskTicketIdOf(state.conversationId);
	if (ticketId) openExecutionDrawer(ticketId);
});

el.execOverlay?.addEventListener("click", () => closeExecutionDrawer());

el.execDrawer?.addEventListener("click", (event) => {
	const target = event.target;
	if (!(target instanceof Element)) return;
	if (target.closest("[data-exec-close]")) {
		closeExecutionDrawer();
		return;
	}
	if (target.closest("[data-exec-retry]")) {
		drawerError = "";
		renderExecutionDrawer({ loading: true });
		void refreshExecutionDrawer();
		return;
	}
	if (target.closest("[data-exec-work]")) {
		jumpToWork();
		return;
	}
	const copyButton = target.closest("[data-exec-copy]");
	if (copyButton) {
		void copyProductPath(copyButton);
		return;
	}
	const actionButton = target.closest("[data-ticket-action]");
	if (!actionButton) return;
	const ticketId = actionButton.dataset.ticket || drawerTicketId;
	const action = actionButton.dataset.ticketAction;
	if (!ticketId) return;
	if (action === "cancel") {
		confirmCancelTicket(ticketId);
	} else if (action === "retry") {
		void performTicketAction(ticketId, "retry").then((ok) => {
			if (!ok) return;
			// 新一次尝试可能还没落成活跃态：先转起轮询让下一拍接住状态变化，
			// 若服务端仍回失败，syncDrawerPoll 会立刻再停。
			startDrawerPoll();
			void refreshExecutionDrawer();
		});
	} else if (action === "delete-chat") {
		openTaskDeleteModal(
			{
				id: ticketId,
				title: actionButton.dataset.ticketTitle || "",
				status: actionButton.dataset.ticketStatus || "",
			},
			{
				stay: true,
				onDeleted: () => {
					closeExecutionDrawer();
					startNewChat();
				},
			},
		);
	}
});

window.addEventListener("keydown", (event) => {
	if (event.key !== "Escape" || !drawerOpen()) return;
	// 删除确认 / 作废确认等模态开着时，Esc 先归模态（ui-atoms 自己处理）。
	if (el.modal && !el.modal.hidden) return;
	closeExecutionDrawer();
});

/* 侧栏目录 / 任务事件刷新后：入口状态跟 P1 同一份数据走。 */
window.addEventListener("lifediary:chats-updated", () => syncExecutionEntry());

document.addEventListener("visibilitychange", () => {
	if (!document.hidden && drawerOpen()) void refreshExecutionDrawer();
});

export { drawerOpen };
