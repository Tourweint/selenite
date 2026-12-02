/**
 * 工人工作视图（2026-12-01，方案《工人工作可见与续跑》Phase 1；2026-12-02 改灰块流）
 *
 * 数据来自 `GET /api/v1/tickets/:id/work`（宿主 `.data/task-work/<ticketId>.jsonl`），
 * 不来自任务专线消息：思考 / 工具 / 正文 / 目标卡只给人看，不进任何模型上下文。
 *
 * 形状复用总管那一轮的工具流（`tool-chips.js` 的 `createToolChips`）：
 * 正文段直接铺在页面上，思考 / 工具 / 状态各是一枚小灰块；一轮收成一枚
 * 「工作 N 步」折叠条，点开就是一排真实的灰块（不是详情表格行）。
 * 目标卡常显在块上方；汇报到达或票到终态后收成折叠条。
 */

import { scrollToEnd } from "./chat-notice.js";
import { el } from "./dom.js";
import { renderMarkdown } from "./markdown.js";
import { request } from "./net.js";
import { state } from "./state.js";
import { createToolChips, createTurnWork } from "./tool-chips.js";
import { TOOL_ICON_PATHS, toolKindOf } from "./tool-meta.js";

const REPORT_ICON = TOOL_ICON_PATHS.say;

let view = null;
/** 历史回读时最后见到的来信 / 用户消息；等第一次轮询再建视图，避免每条历史消息各建一个空块。 */
let pendingAnchor = null;
let pendingLetter = false;
/** 汇报消息先于工作视图到达（历史回读）：等视图建好、事件铺完再补「汇报」灰块。 */
let pendingReport = false;
/** 同一张单跨多轮共用的事件游标：新视图接着上一轮拉，别把整段历史再铺一遍。 */
let lastCursor = 0;

function node(tag, className, text) {
	const element = document.createElement(tag);
	if (className) element.className = className;
	if (text !== undefined) element.textContent = text;
	return element;
}

function toolIconSvg(kind) {
	return (
		`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ` +
		`stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
		`${TOOL_ICON_PATHS[kind] || TOOL_ICON_PATHS.tool}</svg>`
	);
}

function planCounts(steps) {
	const total = steps.length;
	const done = steps.filter((step) => step.status === "done").length;
	return { total, done };
}

function planMarkup(plan) {
	const steps = Array.isArray(plan?.steps) ? plan.steps : [];
	if (steps.length === 0) return null;
	const wrap = node("div", "task-plan");
	const head = node("div", "task-plan-head");
	const { done, total } = planCounts(steps);
	head.append(node("span", "task-plan-title", "目标"), node("span", "task-plan-count", `${done}/${total}`));
	const list = node("ol", "task-plan-list");
	for (const step of steps) {
		const row = node("li", `task-plan-item is-${step.status || "todo"}`);
		const box = node("span", "task-plan-box");
		if (step.status === "done") {
			box.innerHTML =
				'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m20 6-11 11-5-5"/></svg>';
		} else if (step.status === "doing") {
			box.classList.add("is-doing");
		}
		row.append(box, node("span", "task-plan-text", step.text || ""));
		list.append(row);
	}
	wrap.append(head, list);
	return wrap;
}

function buildView(anchor, ticketId, live, lettered) {
	const wrap = node("div", "msg assistant task-work task-worker-view");
	if (lettered) wrap.classList.add("is-lettered");
	const plan = node("div", "task-worker-plan");
	plan.hidden = true;
	const flow = node("div", "flow");
	wrap.append(plan, flow);

	if (anchor && anchor.isConnected) anchor.after(wrap);
	else if (el.thread) el.thread.append(wrap);
	else return null;

	return {
		ticketId,
		anchor,
		wrap,
		plan,
		flow,
		live,
		turn: createTurnWork(),
		chips: null,
		sealed: false,
		lastN: lastCursor,
		/** 第一次拉过工作日志没有：汇报要等这一轮的真实步骤铺完再补。 */
		polled: false,
		planData: null,
		running: true,
		lastEventAt: 0,
		hasBody: false,
	};
}

function resetView() {
	if (view?.wrap) view.wrap.remove();
	view = null;
	pendingAnchor = null;
	pendingLetter = false;
	pendingReport = false;
	lastCursor = 0;
}

function createView(anchor, fresh, lettered) {
	const ticketId = String(state.conversationId || "").replace(/^task-/, "");
	if (!ticketId) return null;
	if (view && fresh) finishCurrent();
	// 新一轮开张：上一轮没等到的汇报不该挂到这一轮身上。
	if (fresh) pendingReport = false;
	view = buildView(anchor || null, ticketId, fresh, lettered);
	if (view) {
		pendingAnchor = null;
		pendingLetter = false;
	}
	return view;
}

function renderPlan(plan) {
	if (!view) return;
	view.planData = plan;
	view.plan.replaceChildren();
	const card = plan ? planMarkup(plan) : null;
	if (card) view.plan.append(card);
	view.plan.hidden = !card;
}

/** 这一步要动手 / 动脑：正文段到此为止，后面的内容接一组新的灰块。 */
function ensureChips() {
	if (!view) return null;
	if (!view.chips || view.sealed) {
		view.chips = createToolChips(view.flow, { live: view.live, turn: view.turn });
		view.sealed = false;
	}
	return view.chips;
}

function chipSpecOf(item, id) {
	if (item.type === "thinking") {
		return {
			id,
			verb: "思考",
			iconSvg: toolIconSvg("think"),
			state: "ok",
			kind: "think",
			output: item.detail || "",
		};
	}
	if (item.type === "status") {
		return {
			id,
			verb: String(item.name || "状态").trim() || "状态",
			iconSvg: toolIconSvg("think"),
			state: item.failed ? "err" : "ok",
			output: item.detail || "",
			args: item.detail || "",
		};
	}
	const name = String(item.name || "");
	const kind = toolKindOf(name);
	return {
		id,
		verb: kind.verb || name || "工具",
		target: item.detail || "",
		iconSvg: toolIconSvg(kind.icon),
		state: item.failed ? "err" : "ok",
		output: item.detail || "",
		args: item.detail || "",
	};
}

function appendText(text) {
	const body = String(text || "").trim();
	if (!body || !view) return;
	if (view.chips) {
		// 封住这一组（后面这段正文不属于工具流水），但留着引用：
		// 整轮收尾要由它来收（finish 作用于整轮），否则正文结尾的轮永远收不成折叠条。
		view.chips.seal();
		view.sealed = true;
	}
	const segment = node("div", "body task-worker-text");
	segment.innerHTML = renderMarkdown(body);
	view.flow.append(segment);
	view.hasBody = true;
}

function appendItem(item) {
	if (!view) return;
	if (item.type === "plan") {
		renderPlan({ steps: item.steps || [] });
	} else if (item.type === "text") {
		// 工人说的话就是页面上最正常的内容：直接铺正文，不折进详情。
		appendText(item.detail);
	} else {
		ensureChips()?.push(chipSpecOf(item, `w${item.n || view.lastN + 1}`));
	}
	view.lastEventAt = Date.parse(item.at) || Date.now();
	if (view.live && state.stick) scrollToEnd();
}

/**
 * 任务线程渲染来信 / 用户消息时告诉本模块锚点。
 * fresh=false（历史回读）只记最后一个锚点，等第一次轮询再建视图；
 * fresh=true（现场新到）立即另起一轮，上一轮定格。
 */
export function noteTaskWorkAnchor(anchor, fresh = false, lettered = false) {
	if (!anchor?.isConnected) return;
	if (fresh) createView(anchor, true, lettered);
	else {
		pendingAnchor = anchor;
		pendingLetter = lettered;
	}
}

function hasContent() {
	return Boolean(view && (view.planData || view.hasBody || view.chips));
}

/** 汇报到达：最后补一枚「汇报」灰块（发消息给派活人），再把这一轮收成「工作 N 步」。 */
export function noteTaskWorkReport() {
	// 历史回读时汇报可能先于视图建好（视图要等第一次轮询才建）：先记下，建好再补。
	if (!view) {
		pendingReport = true;
		return;
	}
	// 还没拉过工作日志（历史回读：消息先到、步骤后到）：等第一拍拉完再收，
	// 否则「汇报」会卡在真实步骤前面，后面的步骤反而排在它下面。
	if (!view.polled) {
		pendingReport = true;
		return;
	}
	if (hasContent()) {
		ensureChips()?.push({
			id: "report",
			verb: "汇报",
			iconSvg: REPORT_ICON,
			state: "ok",
			output: "已把汇报发给派活人。",
		});
	}
	finishCurrent();
}

/** 票到终态 / 汇报到达：收成「工作 N 步」，正文段与目标卡留着。 */
export function finishTaskWorkView() {
	finishCurrent();
}

function finishCurrent() {
	if (!view?.running) return;
	const current = view;
	current.running = false;
	const hadChips = Boolean(current.chips);
	if (current.chips) {
		current.chips.finish({ collapse: true });
		current.chips = null;
	}
	// 什么工作事件都没有（老单 / 只回了话）：这枚空壳别留在页面上。
	if (!current.planData && !current.hasBody && !hadChips) {
		current.wrap.remove();
		if (view === current) view = null;
	}
}

async function pollWork() {
	const ticketId = String(state.conversationId || "").replace(/^task-/, "");
	if (!ticketId) return;
	// 历史回读没建视图：等这里用最后一个锚点建一次，再把 0 之后的事件全拉回来。
	if (!view) {
		if (!pendingAnchor?.isConnected) return;
		createView(pendingAnchor, false, pendingLetter);
		if (!view) return;
	}
	if (view.ticketId !== ticketId) return;
	try {
		const response = await request(
			`/api/v1/tickets/${encodeURIComponent(ticketId)}/work?after=${view.lastN}`,
			{ cache: "no-store" },
		);
		if (!response.ok) return;
		const data = await response.json().catch(() => ({}));
		if (state.conversationId !== `task-${ticketId}`) return;
		const items = Array.isArray(data.items) ? data.items : [];
		for (const item of items) appendItem(item);
		view.polled = true;
		view.lastN = Number(data.lastN) || view.lastN;
		lastCursor = view.lastN;
		// 增量轮询可能没带 plan（after 之后没有新 plan），但全量快照每次都在。
		if (data.plan) renderPlan(data.plan);
		// 历史回读时汇报先到了：现在事件铺完，补上「汇报」灰块并收尾。
		if (pendingReport && view) {
			pendingReport = false;
			noteTaskWorkReport();
		}
	} catch {
		// 展示层轮询失败不打扰；下一拍再试
	}
}

/** 会话切换：清掉旧视图与游标。 */
export function resetTaskWorkView() {
	resetView();
	// 上一轮多段视图可能还挂在线程里（同会话多封来信）；换会话时整族撤掉，
	// 留到 clearThread 也行，但这里清一次更稳。
	el.thread?.querySelectorAll(".task-worker-view").forEach((node) => node.remove());
}

/** 票状态到终态但可能没有汇报时，别让一轮一直进行。 */
export function syncTaskWorkStatus() {
	if (!view?.running) return;
	// 续跑刚发出去时，侧栏 / 任务徽标的 status 可能还停在上一轮的 done；
	// 最近 15 秒内还有工作事件就说明这一轮在跑，别急着收。
	if (view.lastEventAt > 0 && Date.now() - view.lastEventAt < 15_000) return;
	const ticketId = view.ticketId;
	const chat = Array.isArray(state.taskChats)
		? state.taskChats.find((item) => item.ticketId === ticketId)
		: null;
	const ticket = Array.isArray(state.tickets)
		? state.tickets.find((item) => item.id === ticketId)
		: null;
	const status = String(chat?.status || ticket?.status || "");
	if (!status) return;
	if (status === "received" || status === "planning" || status === "dispatching" || status === "running") return;
	finishCurrent();
}

export { pollWork as pollTaskWork };
