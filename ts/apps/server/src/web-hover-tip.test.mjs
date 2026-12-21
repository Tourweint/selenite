import assert from "node:assert/strict";
import { register } from "node:module";
import { afterEach, beforeEach, test, mock } from "node:test";

/**
 * 全局悬停提示（hover-tip.js）事件链路（2026-12-16）：
 * - 无关嵌套滚动（聊天流式贴底）不再清掉 450ms 计时器；锚点真移动/脱链才收起；
 * - 450ms 到点原锚点脱链时，按最后鼠标坐标 elementFromPoint 重解析当前 [data-tip]；
 * - 同一锚点内部子节点挪动不重置计时，换锚点才重置；
 * - pressedAnchor 只压制被点的那个锚点自身，带自己 data-tip 的子控件照常弹。
 *
 * 项目没有 jsdom：这里用最小假 DOM + 模块导入桩，直接跑真实 hover-tip.js 的事件处理。
 */

const HOVER_STUBS = {
	"./dom.js": "data:text/javascript,export const el = globalThis.__hoverEl;",
	"./net.js": "data:text/javascript,export function request(){ return Promise.resolve({ ok: true, json: async () => ({}) }); }",
	"./providers.js": "data:text/javascript,export function formatTokenCount(value){ return String(value); }",
	"./shell.js":
		"data:text/javascript,export const KEY_MODEL_PROVIDER = 'k-provider'; export const KEY_THINKING = 'k-thinking'; export const THINKING_LABELS = {}; export const THINKING_LEVELS = []; export function clampThinking(value){ return value; } export function currentThinking(){ return 'off'; } export function setThinkingLevel(){ return Promise.resolve(); }",
	"./state.js": "data:text/javascript,export const state = globalThis.__hoverState;",
	"./thinking-slider.js": "data:text/javascript,export function createThinkingSlider(){ return { slider: null }; }",
	"./ui-atoms.js":
		"data:text/javascript,export function closePopover(){} export function markNativePopupsBroken(){ globalThis.__nativeBroken = true; } export function nativePopupsReady(){ return Boolean(globalThis.__nativeReady); } export function openPopover(){} export function popoverOpen(){ return false; } export function toast(){}",
};

const hooks = `
const HOVER = ${JSON.stringify(HOVER_STUBS)};
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || "";
  if (parent.indexOf("/web/hover-tip.js") !== -1 && Object.hasOwn(HOVER, specifier)) {
    return { url: HOVER[specifier], shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

/* ── 最小假 DOM ─────────────────────────────────────────── */

function matchesSelector(node, selector) {
	return String(selector)
		.split(",")
		.some((part) => {
			const s = part.trim();
			if (!s) return false;
			if (s.startsWith("#")) return node.id === s.slice(1);
			if (s.startsWith(".")) {
				return String(node.className || "")
					.split(/\s+/)
					.includes(s.slice(1));
			}
			if (s.startsWith("[") && s.endsWith("]")) {
				return node.hasAttribute(s.slice(1, -1).split("=")[0]);
			}
			return false;
		});
}

class FakeElement {
	constructor(tag = "div", attrs = {}, id = "") {
		this.tagName = String(tag).toUpperCase();
		this.attrs = { ...attrs };
		this.id = id;
		this.className = "";
		this.parentElement = null;
		this.children = [];
		this.connected = true;
		this.dataset = {};
		this.style = {};
		this.hidden = false;
		this.textContent = "";
		this.rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
	}
	get isConnected() {
		return this.connected;
	}
	hasAttribute(name) {
		return Object.hasOwn(this.attrs, name);
	}
	getAttribute(name) {
		return this.hasAttribute(name) ? this.attrs[name] : null;
	}
	setAttribute(name, value) {
		this.attrs[name] = String(value);
	}
	removeAttribute(name) {
		delete this.attrs[name];
	}
	getBoundingClientRect() {
		return this.rect;
	}
	append(...nodes) {
		for (const node of nodes) {
			if (node.parentElement) node.remove();
			node.parentElement = this;
			this.children.push(node);
		}
		return this;
	}
	remove() {
		if (!this.parentElement) return;
		const index = this.parentElement.children.indexOf(this);
		if (index >= 0) this.parentElement.children.splice(index, 1);
		this.parentElement = null;
	}
	contains(node) {
		for (let current = node; current; current = current.parentElement) {
			if (current === this) return true;
		}
		return false;
	}
	closest(selector) {
		for (let current = this; current; current = current.parentElement) {
			if (matchesSelector(current, selector)) return current;
		}
		return null;
	}
	querySelectorAll() {
		return [];
	}
}

const docListeners = new Map();
const winListeners = new Map();
function addListener(map, type, handler) {
	if (!map.has(type)) map.set(type, []);
	map.get(type).push(handler);
}

const tipEl = new FakeElement("div", {}, "hover-tip");
tipEl.hidden = true;
tipEl.rect = { left: 0, top: 0, width: 120, height: 24, right: 120, bottom: 24 };

globalThis.__hoverEl = { hoverTip: tipEl };
globalThis.__hoverState = { conversationId: "", modelCatalog: null, pendingModel: null };

const fakeDocument = {
	body: new FakeElement("body"),
	hidden: false,
	elementFromPoint: () => null,
	addEventListener(type, handler) {
		addListener(docListeners, type, handler);
	},
};
const fakeWindow = {
	innerWidth: 1024,
	mygo: undefined,
	addEventListener(type, handler) {
		addListener(winListeners, type, handler);
	},
};
globalThis.document = fakeDocument;
globalThis.window = fakeWindow;
globalThis.Element = FakeElement;
globalThis.getComputedStyle = (node) => ({ pointerEvents: node?.style?.pointerEvents || "auto" });
globalThis.MutationObserver = class {
	observe() {}
	disconnect() {}
};
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

const { hideHoverTip, hoverTipState, showHoverTip } = await import("../web/hover-tip.js");

/* ── 测试辅助 ───────────────────────────────────────────── */

function makeAnchor(tip, box = { left: 0, top: 0, width: 100, height: 20 }, attrs = {}) {
	const node = new FakeElement(
		"div",
		tip === undefined ? attrs : { ...attrs, "data-tip": tip },
	);
	node.rect = {
		left: box.left,
		top: box.top,
		width: box.width,
		height: box.height,
		right: box.right ?? box.left + box.width,
		bottom: box.bottom ?? box.top + box.height,
	};
	return node;
}

function moveNode(node, dx, dy) {
	node.rect = {
		...node.rect,
		left: node.rect.left + dx,
		right: node.rect.right + dx,
		top: node.rect.top + dy,
		bottom: node.rect.bottom + dy,
	};
}

function dispatchDocument(type, event) {
	for (const handler of docListeners.get(type) || []) handler(event);
}

function dispatchWindow(type, event = {}) {
	for (const handler of winListeners.get(type) || []) handler(event);
}

function mouseover(target, x, y) {
	dispatchDocument("mouseover", { target, clientX: x, clientY: y });
}

beforeEach(() => {
	mock.timers.reset();
	mock.timers.enable({ apis: ["setTimeout"] });
	Object.assign(hoverTipState, {
		timer: 0,
		anchor: null,
		pendingAnchor: null,
		anchorRect: null,
		pendingRect: null,
		x: null,
		y: null,
		pointerDownAt: 0,
		pressedAnchor: null,
		nativeShown: false,
	});
	tipEl.hidden = true;
	tipEl.textContent = "";
	tipEl.style = {};
	fakeDocument.hidden = false;
	fakeDocument.elementFromPoint = () => null;
	fakeWindow.mygo = undefined;
	globalThis.__nativeReady = false;
	globalThis.__nativeBroken = false;
});

afterEach(() => {
	mock.timers.reset();
});

/* ── 1. 滚动 ────────────────────────────────────────────── */

test("滚动：无关容器滚动保留 450ms 计时器，锚点移动超过 1px 才收起", () => {
	const anchor = makeAnchor("侧栏提示", { left: 100, top: 100, width: 120, height: 24 });
	mouseover(anchor, 140, 110);
	const timer = hoverTipState.timer;
	assert.ok(timer, "起 450ms 计时器");
	assert.equal(hoverTipState.pendingAnchor, anchor, "pending 阶段记录目标");
	assert.ok(hoverTipState.pendingRect, "pending 阶段记录位置快照");

	// 无关嵌套容器滚动（如 #scroll 流式贴底）：锚点矩形没变，计时器必须保留
	dispatchWindow("scroll", { target: new FakeElement("div") });
	assert.equal(hoverTipState.timer, timer, "无关 scroll 不清定时器");
	assert.equal(hoverTipState.pendingAnchor, anchor);
	mock.timers.tick(449);
	assert.equal(hoverTipState.anchor, null, "449ms 未到点");
	mock.timers.tick(1);
	assert.equal(hoverTipState.anchor, anchor, "450ms 到点正常显示");
	assert.equal(tipEl.hidden, false);
	assert.equal(tipEl.textContent, "侧栏提示");

	// 已显示后，无关滚动也不收
	dispatchWindow("scroll", { target: new FakeElement("div") });
	assert.equal(hoverTipState.anchor, anchor);
	assert.equal(tipEl.hidden, false);

	// 锚点真的被滚走（> 1px）才收起
	moveNode(anchor, 2, 0);
	dispatchWindow("scroll");
	assert.equal(hoverTipState.anchor, null);
	assert.equal(tipEl.hidden, true);
});

test("滚动：pending 目标移动超过容差清计时，1px 容差内保留", () => {
	const anchor = makeAnchor("设置提示", { left: 80, top: 60, width: 100, height: 20 });
	mouseover(anchor, 90, 70);
	assert.ok(hoverTipState.timer);

	moveNode(anchor, 1, 0);
	dispatchWindow("scroll");
	assert.ok(hoverTipState.timer, "恰好 1px 不算移动");
	assert.equal(hoverTipState.pendingAnchor, anchor);

	moveNode(anchor, 1.5, 0);
	dispatchWindow("scroll");
	assert.equal(hoverTipState.timer, 0, "超过 1px 收起并清计时");
	assert.equal(hoverTipState.pendingAnchor, null);
	mock.timers.tick(450);
	assert.equal(hoverTipState.anchor, null);
	assert.equal(tipEl.hidden, true);
});

test("滚动：pending 目标脱链时收起并清计时", () => {
	const anchor = makeAnchor("待显示", { left: 10, top: 10, width: 80, height: 20 });
	mouseover(anchor, 20, 20);
	anchor.connected = false;
	dispatchWindow("scroll");
	assert.equal(hoverTipState.timer, 0);
	assert.equal(hoverTipState.pendingAnchor, null);
	mock.timers.tick(450);
	assert.equal(hoverTipState.anchor, null);
});

/* ── 2. 等待期脱链重解析 ────────────────────────────────── */

test("等待期满原锚点脱链：按最后鼠标坐标 elementFromPoint 重解析并显示", () => {
	const oldAnchor = makeAnchor("旧提示", { left: 100, top: 100, width: 120, height: 24 });
	const newAnchor = makeAnchor("新提示", { left: 200, top: 200, width: 120, height: 24 });
	const child = new FakeElement("span");
	newAnchor.append(child);
	let asked = null;
	fakeDocument.elementFromPoint = (x, y) => {
		asked = { x, y };
		return child;
	};

	mouseover(oldAnchor, 320, 240);
	oldAnchor.connected = false; // 模拟轮询/重绘整块换掉，不派发 mouseout
	mock.timers.tick(450);

	assert.deepEqual(asked, { x: 320, y: 240 });
	assert.equal(hoverTipState.anchor, newAnchor, "重解析命中带 data-tip 的祖先");
	assert.equal(hoverTipState.pendingAnchor, null);
	assert.equal(tipEl.textContent, "新提示");
	assert.equal(tipEl.hidden, false);
});

test("等待期满原锚点脱链：重解析落在退役页或无命中时静默不出", () => {
	const oldAnchor = makeAnchor("旧提示", { left: 10, top: 10, width: 80, height: 20 });
	const viewChat = new FakeElement("div", {}, "view-chat");
	const suppressed = makeAnchor("对话页提示", { left: 10, top: 10, width: 80, height: 20 });
	viewChat.append(suppressed);
	fakeDocument.elementFromPoint = () => suppressed;

	mouseover(oldAnchor, 15, 15);
	oldAnchor.connected = false;
	assert.doesNotThrow(() => mock.timers.tick(450));
	assert.equal(hoverTipState.anchor, null, "退役页 tipSuppressed 生效");
	assert.equal(tipEl.hidden, true);

	const oldAnchor2 = makeAnchor("旧提示2", { left: 30, top: 30, width: 80, height: 20 });
	fakeDocument.elementFromPoint = () => null;
	mouseover(oldAnchor2, 35, 35);
	oldAnchor2.connected = false;
	assert.doesNotThrow(() => mock.timers.tick(450));
	assert.equal(hoverTipState.anchor, null, "无命中静默返回");
	assert.equal(tipEl.hidden, true);
});

test("等待期满原锚点脱链：坐标非有限或 elementFromPoint 抛错都不报错", () => {
	const oldAnchor = makeAnchor("旧提示", { left: 10, top: 10, width: 80, height: 20 });
	let calls = 0;
	fakeDocument.elementFromPoint = () => {
		calls += 1;
		return makeAnchor("不该显示", { left: 0, top: 0, width: 10, height: 10 });
	};
	mouseover(oldAnchor, 50, 50);
	hoverTipState.x = Number.NaN;
	hoverTipState.y = null;
	oldAnchor.connected = false;
	assert.doesNotThrow(() => mock.timers.tick(450));
	assert.equal(calls, 0, "坐标非有限不调用 elementFromPoint");
	assert.equal(hoverTipState.anchor, null);

	const oldAnchor2 = makeAnchor("旧提示2", { left: 10, top: 10, width: 80, height: 20 });
	fakeDocument.elementFromPoint = () => {
		throw new Error("boom");
	};
	mouseover(oldAnchor2, 60, 60);
	oldAnchor2.connected = false;
	assert.doesNotThrow(() => mock.timers.tick(450));
	assert.equal(hoverTipState.anchor, null);
});

/* ── 3. 同锚点不重置计时 ────────────────────────────────── */

test("同一锚点内部子节点挪动不重置 450ms；换锚点才重置并重新计时", () => {
	const anchor = makeAnchor("卡片提示", { left: 100, top: 100, width: 200, height: 40 });
	const child = new FakeElement("span");
	anchor.append(child);

	mouseover(anchor, 110, 110);
	const firstTimer = hoverTipState.timer;
	const firstRect = hoverTipState.pendingRect;
	assert.ok(firstTimer);
	mock.timers.tick(300);

	// 等待期间从锚点挪到同一锚点内部子节点：不重置计时器
	mouseover(child, 150, 120);
	assert.equal(hoverTipState.timer, firstTimer, "同锚点子元素不重置计时器");
	assert.equal(hoverTipState.pendingAnchor, anchor);
	assert.deepEqual(hoverTipState.pendingRect, firstRect);
	assert.equal(hoverTipState.x, 150);
	assert.equal(hoverTipState.y, 120);

	mock.timers.tick(149);
	assert.equal(hoverTipState.anchor, null, "累计 449ms 仍未显示");
	mock.timers.tick(1);
	assert.equal(hoverTipState.anchor, anchor, "累计 450ms 正常显示");

	// 已显示后，同一锚点内部挪动也不重起计时
	mouseover(child, 160, 125);
	assert.equal(hoverTipState.timer, 0);
	assert.equal(hoverTipState.anchor, anchor);

	// 切到另一个锚点：重置并重新等 450ms
	const other = makeAnchor("另一个提示", { left: 300, top: 300, width: 100, height: 20 });
	mouseover(other, 310, 310);
	assert.equal(hoverTipState.pendingAnchor, other);
	assert.notEqual(hoverTipState.timer, firstTimer);
	mock.timers.tick(449);
	assert.equal(hoverTipState.anchor, anchor, "新锚点未到 450ms 不替换旧提示");
	mock.timers.tick(1);
	assert.equal(hoverTipState.anchor, other);
	assert.equal(tipEl.textContent, "另一个提示");
});

/* ── 4. pressedAnchor 只压自身 ──────────────────────────── */

test("pressedAnchor 只压制被点锚点自身，带自己 data-tip 的子控件照常弹", () => {
	const row = makeAnchor("整行提示", { left: 50, top: 50, width: 300, height: 40 });
	const control = makeAnchor("开关提示", { left: 60, top: 55, width: 24, height: 24 });
	row.append(control);
	const outside = makeAnchor("别处", { left: 500, top: 500, width: 100, height: 20 });

	dispatchDocument("pointerdown", { target: row });
	assert.equal(hoverTipState.pressedAnchor, row);
	assert.equal(hoverTipState.timer, 0);

	// 指针仍停在被点的行上：不弹
	mouseover(row, 70, 60);
	assert.equal(hoverTipState.timer, 0);
	assert.equal(hoverTipState.pendingAnchor, null);

	// 行内带自己 data-tip 的子控件：正常弹
	mouseover(control, 70, 65);
	assert.equal(hoverTipState.pendingAnchor, control);
	mock.timers.tick(450);
	assert.equal(hoverTipState.anchor, control);
	assert.equal(tipEl.textContent, "开关提示");

	// 离开整行后恢复；再悬停被点行本身也能正常弹
	dispatchDocument("mouseout", { target: control, relatedTarget: outside });
	assert.equal(hoverTipState.pressedAnchor, null);
	assert.equal(hoverTipState.anchor, null);
	mouseover(row, 80, 70);
	assert.equal(hoverTipState.pendingAnchor, row);
	mock.timers.tick(450);
	assert.equal(hoverTipState.anchor, row);
	assert.equal(tipEl.textContent, "整行提示");
});

test("pressedAnchor：hideHoverTip 保留已连接锚点，脱链/路由切换后清理", () => {
	const row = makeAnchor("整行提示", { left: 50, top: 50, width: 200, height: 40 });
	dispatchDocument("pointerdown", { target: row });
	hideHoverTip();
	assert.equal(hoverTipState.pressedAnchor, row, "click 收提示不能清掉刚按下的锚点");

	const other = makeAnchor("其他提示", { left: 10, top: 10, width: 80, height: 20 });
	row.connected = false;
	mouseover(other, 20, 20);
	assert.equal(hoverTipState.pressedAnchor, null, "脱链锚点不泄漏");
	assert.equal(hoverTipState.pendingAnchor, other);

	const row2 = makeAnchor("另一行", { left: 50, top: 50, width: 200, height: 40 });
	dispatchDocument("pointerdown", { target: row2 });
	row2.connected = false;
	hideHoverTip();
	assert.equal(hoverTipState.pressedAnchor, null, "收口时清掉已脱链的 pressedAnchor");

	// 路由收起（hashchange）也清，避免旧页面的按下锚点带到新页面
	const row3 = makeAnchor("路由前", { left: 50, top: 50, width: 200, height: 40 });
	dispatchDocument("pointerdown", { target: row3 });
	dispatchWindow("hashchange");
	assert.equal(hoverTipState.pressedAnchor, null);
});

/* ── 5. 启动清理 / 页面卸载收口（2026-12-16）────────────── */

test("无 bridge：启动兜底与离开收口静默跳过不报错", () => {
	assert.equal(fakeWindow.mygo, undefined);
	assert.doesNotThrow(() => {
		dispatchWindow("pageshow");
		dispatchWindow("load");
		dispatchDocument("DOMContentLoaded", {});
		dispatchWindow("pagehide");
		dispatchWindow("beforeunload");
	});
	// 老壳/坏桥（没有 call 方法）同样静默
	fakeWindow.mygo = undefined;
	dispatchWindow("pageshow"); // 重置离开收口标记（此时桥仍缺失）
	fakeWindow.mygo = {};
	assert.doesNotThrow(() => {
		dispatchWindow("load");
		dispatchDocument("DOMContentLoaded", {});
		dispatchWindow("pagehide");
	});
});

test("启动清理：桥就绪后 pageshow/load 兜底调用一次 Shell.HideTip", () => {
	const calls = [];
	fakeWindow.mygo = {
		call(method, payload) {
			calls.push({ method, payload });
			return Promise.resolve();
		},
	};
	dispatchWindow("pageshow");
	assert.deepEqual(calls.map((item) => item.method), ["Shell.HideTip"], "桥就绪时启动兜底收一次残留浮签");
	assert.equal(calls[0].payload, undefined);
	dispatchWindow("load");
	dispatchDocument("DOMContentLoaded", {});
	assert.equal(calls.length, 1, "启动清理只发一次，不随 load/DOMContentLoaded 重复");
});

test("离开页面：pagehide 无条件收原生浮签并清理 DOM 提示，beforeunload 不重复发", () => {
	dispatchWindow("pageshow"); // 重置离开收口标记（此时 beforeEach 已把桥设空，不会发 HideTip）
	const calls = [];
	fakeWindow.mygo = {
		call(method) {
			calls.push(method);
			return Promise.resolve();
		},
	};
	const anchor = makeAnchor("离开前提示", { left: 10, top: 10, width: 80, height: 20 });
	showHoverTip(anchor);
	assert.equal(tipEl.hidden, false, "离开前 DOM 提示可见");
	assert.equal(hoverTipState.nativeShown, false);

	dispatchWindow("pagehide");
	assert.deepEqual(calls, ["Shell.HideTip"], "nativeShown=false 也发一次 HideTip");
	assert.equal(hoverTipState.anchor, null, "离开时清理悬停状态");
	assert.equal(tipEl.hidden, true, "离开时收起 DOM 提示");

	dispatchWindow("beforeunload");
	assert.equal(calls.length, 1, "beforeunload 不重复发");
});

/* ── 现有行为回归 ───────────────────────────────────────── */

test("主对话页退役保持：普通节点不弹，白名单图标放行", () => {
	const viewChat = new FakeElement("div", {}, "view-chat");
	const inside = makeAnchor("对话页提示", { left: 10, top: 10, width: 80, height: 20 });
	viewChat.append(inside);
	mouseover(inside, 20, 20);
	assert.equal(hoverTipState.timer, 0);

	const allow = makeAnchor("会话地图", { left: 30, top: 30, width: 20, height: 20 }, {});
	allow.id = "chat-map-btn";
	viewChat.append(allow);
	mouseover(allow, 35, 35);
	assert.ok(hoverTipState.timer);
	mock.timers.tick(450);
	assert.equal(hoverTipState.anchor, allow);
});

test("原生壳路径保持：Shell.ShowTip / Shell.HideTip 照常走", () => {
	globalThis.__nativeReady = true;
	const calls = [];
	fakeWindow.mygo = {
		call(method, payload) {
			calls.push({ method, payload });
			return Promise.resolve();
		},
	};
	const anchor = makeAnchor("壳提示", { left: 40, top: 40, width: 80, height: 20 });
	showHoverTip(anchor);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].method, "Shell.ShowTip");
	assert.equal(calls[0].payload.tip, "壳提示");
	assert.equal(hoverTipState.nativeShown, true);
	hideHoverTip();
	assert.equal(calls.length, 2);
	assert.equal(calls[1].method, "Shell.HideTip");
	assert.equal(hoverTipState.nativeShown, false);
});

test("模块初始化：桥已注入时直接调用一次 Shell.HideTip", async () => {
	const calls = [];
	fakeWindow.mygo = {
		call(method) {
			calls.push(method);
			return Promise.resolve();
		},
	};
	await import(`../web/hover-tip.js?startup=${Date.now()}`);
	assert.deepEqual(calls, ["Shell.HideTip"], "模块求值时桥已就绪，直接清理残留原生浮签");
});
