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
import { updateHomeMode } from "./shell.js";
import { state } from "./state.js";
import { createToolChips, createTurnWork } from "./tool-chips.js";
import { TOOL_ICON_PATHS, toolKindOf } from "./tool-meta.js";
import { taskChipState, taskIsExecuting } from "./task-work-state.js";

let view = null;
/** 历史回读时最后见到的来信 / 用户消息；等第一次轮询再建视图，避免每条历史消息各建一个空块。 */
let pendingAnchor = null;
let pendingLetter = false;
/** 汇报消息先于工作视图到达（历史回读）：等视图建好、事件铺完再补「汇报」灰块。 */
let pendingReport = false;
/** 同一张单跨多轮共用的事件游标：新视图接着上一轮拉，别把整段历史再铺一遍。 */
let lastCursor = 0;
/** 同一时刻只允许一个工作日志请求（openChat 的即时拉取与 1s 轮询会并发）。 */
let workPolling = false;
/** 批量铺历史事件时先别逐条滚动（一次刷新可能几百步，逐条 scrollToEnd 会卡）。 */
let batching = false;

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

	// 2026-12-12 用户口径：工作块紧贴它所属的来信行，不再吃 .thread 的 18px 消息间距。
	// 入站来信行（.agent-msg）本身就是这一轮的抬头，工作块挂进行内当它的下一截；
	// 用户气泡仍按原样挂在线程层（直接塞进 .msg.user 会跟着右对齐，版式不对）。
	if (anchor && anchor.isConnected) {
		if (anchor.classList.contains("agent-msg")) anchor.append(wrap);
		else anchor.after(wrap);
	} else if (el.thread) el.thread.append(wrap);
	else return null;
	// 工作视图本身也是线程里的一条「消息」：空会话（刷新后历史还没到 / 只有基线）
	// 不能因为它是 agent 行 / 工作块而一直停在首页态（居中、顶栏隐藏）。
	updateHomeMode();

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
		/** 最新一条真实工作事件的块（可能被标成 run）。 */
		lastChip: null,
		lastChipId: "",
		lastItemFailed: false,
		/**
		 * 已发 run、还没等到终态的工具块（2026-12-09）：id → { chips, chip }。
		 * 终态按同一 id 调 settle 合并进这枚块，不新增第二枚。
		 */
		runBlocks: new Map(),
		/** 当前正在承载运行动画的块（真实步骤或「执行中」状态块）。 */
		activeChip: null,
		activeId: "",
		/** 还没有任何工作事件时，用票的真实状态撑住动画。 */
		statusChip: null,
		statusVerb: "",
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

/**
 * 一条工作事件 → 一枚灰块 spec（2026-12-09 导出给总管 / 执事页的汇报工作块复用）。
 * 只做形状映射，不碰 DOM；任务专线的调用方式与输出不变。
 */
export function chipSpecOf(item, id, state = "ok") {
	// 失败步骤如实标红；其余按调用方给的状态（执行中的最新一步是 run）。
	const chipState = item.failed ? "err" : state;
	if (item.type === "thinking") {
		return {
			id,
			verb: "思考",
			iconSvg: toolIconSvg("think"),
			state: chipState,
			kind: "think",
			output: item.detail || "",
		};
	}
	if (item.type === "status") {
		return {
			id,
			verb: String(item.name || "状态").trim() || "状态",
			iconSvg: toolIconSvg("think"),
			state: chipState,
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
		state: chipState,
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

const STATUS_VERBS = {
	received: "已接单",
	planning: "规划中",
	dispatching: "派发中",
	running: "执行中",
};

function statusVerbOf(status) {
	return STATUS_VERBS[String(status || "")] || "执行中";
}

/** 票 / 任务线程里的真实状态（先看专线条目，再看任务看板）。 */
function taskStatusOf(ticketId) {
	const id = String(ticketId || "");
	if (!id) return "";
	const chat = Array.isArray(state.taskChats)
		? state.taskChats.find((item) => item.ticketId === id)
		: null;
	const ticket = Array.isArray(state.tickets)
		? state.tickets.find((item) => item.id === id)
		: null;
	return String(chat?.status || ticket?.status || "");
}

/** 还没有真实工作事件：用票的真实状态撑一枚「执行中」块，不伪造步骤。 */
function ensureStatusChip(status) {
	if (!view || !view.running) return null;
	const verb = statusVerbOf(status);
	if (view.statusChip?.isConnected) {
		if (view.statusVerb === verb) {
			view.statusChip.__setState?.("run");
			return view.statusChip;
		}
		// 状态换了档（规划中 → 执行中）：重建文案，不在一枚块上骗人。
		removeStatusChip();
	}
	const chip = ensureChips()?.push({
		id: "task-status",
		verb,
		iconSvg: toolIconSvg("think"),
		state: "run",
		output: "任务在执行，工作步骤还没到。",
	});
	if (!chip) return null;
	view.statusChip = chip;
	view.statusVerb = verb;
	view.activeChip = chip;
	view.activeId = "task-status";
	return chip;
}

function removeStatusChip() {
	if (!view?.statusChip) return;
	const chip = view.statusChip;
	if (view.activeChip === chip) {
		view.activeChip = null;
		view.activeId = "";
	}
	view.statusChip = null;
	view.statusVerb = "";
	view.chips?.remove("task-status");
}

/** 把当前承载动画的那一步落定；状态块直接撤掉。 */
function settleActive(state) {
	if (!view?.activeChip) return;
	const chip = view.activeChip;
	view.activeChip = null;
	view.activeId = "";
	if (view.statusChip === chip) {
		removeStatusChip();
		return;
	}
	chip.__setState?.(state);
}

/**
 * 让"最新一步"接住运行动画（2026-12-06）：
 * - 执行中：最新一条真实工作事件标 run；它本身失败就标 err，另起状态块接动画；
 * - 已落定：所有块回到 ok，状态块撤掉；
 * - 还没有工作事件：用票的真实状态撑住一枚 run 块。
 * 全程最多 one run 块（与全页单活跃流光层配合）。
 */
function syncTaskWorkRunning() {
	if (!view || !view.running) return;
	const status = taskStatusOf(view.ticketId);
	const executing = taskIsExecuting({
		status,
		lastEventAt: view.lastEventAt,
		running: view.running,
		live: view.live,
	});
	if (!executing) {
		settleActive("ok");
		removeStatusChip();
		return;
	}
	const last = view.lastChip;
	if (last?.isConnected) {
		const state = taskChipState({ executing: true, failed: view.lastItemFailed });
		if (state === "err") {
			// 失败的这一步自己标红；之前承载动画的那枚先落定，动画交给状态块。
			if (view.activeChip && view.activeChip !== last) settleActive("ok");
			if (view.activeChip === last) settleActive("err");
			ensureStatusChip(status);
			return;
		}
		removeStatusChip();
		if (view.activeChip !== last) settleActive("ok");
		if (last.dataset.state !== "run") last.__setState?.("run");
		view.activeChip = last;
		view.activeId = view.lastChipId;
		return;
	}
	ensureStatusChip(status);
}

function appendItem(item) {
	if (!view) return;
	if (item.type === "plan") {
		renderPlan({ steps: item.steps || [] });
	} else if (item.type === "text") {
		// 工人说的话就是页面上最正常的内容：直接铺正文，不折进详情。
		appendText(item.detail);
	} else {
		// 真实步骤到了：状态占位块该退场，不能和真实步骤并存。
		removeStatusChip();
		// 块 id 认服务端给的调用 id（2026-12-09）：同一次工具的 run 与终态共用一枚块；
		// 没有 id 的旧事件仍按 n 编块，行为不变。
		const id = `w${item.id ?? item.n}`;
		const runBlock = view.runBlocks.get(id);
		if (runBlock && (item.state === "done" || item.state === "failed")) {
			// 终态合并进已经开始的那枚：调 settle，不新增第二枚方块。
			view.runBlocks.delete(id);
			runBlock.chips.settle(id, {
				state: item.failed === true || item.state === "failed" ? "err" : "ok",
				output: item.detail || "",
				args: item.detail || "",
			});
			view.lastChip = runBlock.chip;
			view.lastChipId = id;
			view.lastItemFailed = item.failed === true || item.state === "failed";
		} else if (item.state === "run" && runBlock) {
			// 重复的起点（重试 / 重放）：已经在跑的那枚就是它，不再多铺一枚。
		} else {
			const state = item.state === "run" ? "run" : item.state === "failed" ? "err" : "ok";
			const chips = ensureChips();
			const chip = chips?.push(chipSpecOf(item, id, state));
			if (chip) {
				if (item.state === "run") view.runBlocks.set(id, { chips, chip });
				view.lastChip = chip;
				view.lastChipId = id;
				view.lastItemFailed = item.failed === true;
			}
		}
	}
	view.lastEventAt = Date.parse(item.at) || Date.now();
	if (!batching && view.live && state.stick) scrollToEnd();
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

/**
 * 汇报到达：先把这一轮收成「工作 N 步」，正文与步骤留着。
 * 2026-12-10 用户口径：不再补一枚「汇报」灰块——汇报本身就是会话里发出的
 * 那条消息，工单式的步骤 UI 到此为止。
 */
export function noteTaskWorkReport() {
	// 历史回读时汇报可能先于视图建好（视图要等第一次轮询才建）：先记下，建好再收。
	if (!view) {
		pendingReport = true;
		return;
	}
	// 还没拉过工作日志（历史回读：消息先到、步骤后到）：等第一拍拉完再收，
	// 否则收尾会早于真实步骤。
	if (!view.polled) {
		pendingReport = true;
		return;
	}
	// 汇报到达 = 这一轮在正常收尾：当前步先落定，别让 chips.finish 的 seal()
	// 把还在跑的那一枚误判成失败。
	settleActive("ok");
	removeStatusChip();
	// 票还在跑（settle / 续跑窗口）：「工作 N 步 · 进行中」不能因为一封汇报就掉，
	// 先挂回状态块，等票真到终态再由 syncTaskWorkStatus 收尾。
	if (taskIsExecuting({ status: taskStatusOf(view.ticketId), live: false })) {
		ensureStatusChip(taskStatusOf(view.ticketId));
		return;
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
	// 真实终态：当前步按成功落定（failed / aborted 才标 err），不能交给
	// chips.finish 的 seal() 一律判失败。
	const status = taskStatusOf(current.ticketId);
	settleActive(status === "failed" || status === "aborted" ? "err" : "ok");
	removeStatusChip();
	const keep = Boolean(
		current.planData || current.hasBody || (current.chips && current.chips.chipCount() > 0),
	);
	if (current.chips) {
		current.chips.finish({ collapse: true });
		current.chips = null;
	}
	// 什么工作事件都没有（老单 / 只回了话 / 只有状态占位）：这枚空壳别留在页面上。
	if (!keep) {
		current.wrap.remove();
		if (view === current) view = null;
	}
}

async function pollWork() {
	const ticketId = String(state.conversationId || "").replace(/^task-/, "");
	if (!ticketId) return;
	// 历史回读没建视图：等这里用最后一个锚点建一次，再把 0 之后的事件全拉回来。
	if (!view) {
		if (pendingAnchor?.isConnected) {
			createView(pendingAnchor, false, pendingLetter);
		} else if (taskIsExecuting({ status: taskStatusOf(ticketId), live: false })) {
			// 刷新后历史里还没有可锚定的消息（例如只有键控基线）：先挂在线程末尾，
			// 让「工作 N 步 · 进行中」立刻出现；下一封来信到达会另起一轮。
			createView(null, false, false);
		}
		if (!view) return;
	}
	if (view.ticketId !== ticketId) return;
	if (workPolling) return;
	workPolling = true;
	try {
		const response = await request(
			`/api/v1/tickets/${encodeURIComponent(ticketId)}/work?after=${view.lastN}`,
			{ cache: "no-store" },
		);
		if (!response.ok) return;
		const data = await response.json().catch(() => ({}));
		if (state.conversationId !== `task-${ticketId}`) return;
		const items = Array.isArray(data.items) ? data.items : [];
		// 一次可能补几百条（刷新 / 首开）：批量铺完再滚一次，别每条都量一次布局。
		batching = true;
		try {
			for (const item of items) appendItem(item);
		} finally {
			batching = false;
		}
		view.polled = true;
		view.lastN = Number(data.lastN) || view.lastN;
		lastCursor = view.lastN;
		// 增量轮询可能没带 plan（after 之后没有新 plan），但全量快照每次都在。
		if (data.plan) renderPlan(data.plan);
		// 最新一条工作事件/票状态决定哪一枚块接住运行动画。
		syncTaskWorkRunning();
		// 历史回读时汇报先到了：现在事件铺完，补上「汇报」灰块并收尾。
		if (pendingReport && view) {
			pendingReport = false;
			noteTaskWorkReport();
		}
		if (view?.live && items.length > 0 && state.stick) scrollToEnd();
	} catch {
		// 展示层轮询失败不打扰；下一拍再试
	} finally {
		workPolling = false;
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
	// 先把「最新一步是不是 run」与票状态对齐（现场续跑时状态可能滞后）。
	syncTaskWorkRunning();
	// 续跑刚发出去时，侧栏 / 任务徽标的 status 可能还停在上一轮的 done；
	// 最近 15 秒内还有工作事件就说明这一轮在跑，别急着收。
	if (view.lastEventAt > 0 && Date.now() - view.lastEventAt < 15_000) return;
	const status = taskStatusOf(view.ticketId);
	if (!status) return;
	if (status === "received" || status === "planning" || status === "dispatching" || status === "running") return;
	finishCurrent();
}

export { pollWork as pollTaskWork };
