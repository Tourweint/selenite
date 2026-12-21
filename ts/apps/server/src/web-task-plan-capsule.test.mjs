import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

/**
 * 目标卡胶囊（2026-12-15）：ZCode 式「待办 · 完成/总数 + 状态词」+ 点开步骤列表。
 * 数据源为 `/messages` 响应顶层的 `taskPlan`（`{ steps: [{text,status}] }`）；
 * 用 loader hook 替换 dom/state，fake DOM 只实现胶囊用到的口。
 */

const hooks = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "./dom.js" && (context.parentURL || "").includes("/web/task-plan-capsule.js")) {
    return { url: "data:text/javascript,export const el = globalThis.__testEl;", shortCircuit: true };
  }
  if (specifier === "./state.js" && (context.parentURL || "").includes("/web/task-plan-capsule.js")) {
    return { url: "data:text/javascript,export const state = globalThis.__testState;", shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

class FakeEl {
  constructor(tag = "div", classes = "") {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.dataset = {};
    this.attributes = {};
    this.hidden = false;
    this._classes = new Set(String(classes).split(/\s+/).filter(Boolean));
    this._listeners = new Map();
    this.innerHTML = "";
    this.classList = {
      add: (...names) => names.forEach((name) => this._classes.add(name)),
      remove: (...names) => names.forEach((name) => this._classes.delete(name)),
      contains: (name) => this._classes.has(name),
    };
  }
  get className() {
    return [...this._classes].join(" ");
  }
  set className(value) {
    this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) {
    for (const fn of this._listeners.get(type) || []) fn({ ...event, target: event.target || this });
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node.parentElement) node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of [...this.children]) child.parentElement = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentElement;
    }
    return false;
  }
  matches(selector) {
    if (!selector.startsWith(".")) return false;
    return selector
      .slice(1)
      .split(".")
      .every((name) => this._classes.has(name));
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches?.(selector)) return child;
      const nested = child.querySelector?.(selector);
      if (nested) return nested;
    }
    return null;
  }
  scrollIntoView() {
    this.__scrolled = true;
  }
}

const wrap = new FakeEl("div", "task-plan-capsule-wrap");
const button = new FakeEl("button", "task-plan-capsule");
const label = new FakeEl("span", "task-plan-capsule-label");
const stateEl = new FakeEl("span", "task-plan-capsule-state");
const pop = new FakeEl("div", "composer-pop task-plan-pop");
button.append(label, stateEl);
wrap.append(button, pop);

const docListeners = new Map();
globalThis.document = {
  createElement(tag) {
    return new FakeEl(tag);
  },
  addEventListener(type, fn) {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
};
globalThis.__testEl = {
  taskPlanCapsuleWrap: wrap,
  taskPlanCapsule: button,
  taskPlanCapsuleLabel: label,
  taskPlanCapsuleState: stateEl,
  taskPlanCapsulePop: pop,
};
globalThis.__testState = { conversationId: "task-t1" };
globalThis.localStorage = { getItem: () => null };

const {
  clearTaskPlanCapsule,
  planCapsuleModel,
  taskPlanCapsuleEnabled,
  updateTaskPlanCapsule,
} = await import("../web/task-plan-capsule.js");

test("胶囊状态词：有 doing→处理中；全 done→已完成；否则→待处理", () => {
	assert.deepEqual(planCapsuleModel({ steps: [{ text: "a", status: "done" }, { text: "b", status: "doing" }] }), {
		steps: [
			{ text: "a", status: "done" },
			{ text: "b", status: "doing" },
		],
		total: 2,
		done: 1,
		statusWord: "处理中",
		label: "待办 · 1/2",
	});
	assert.equal(planCapsuleModel({ steps: [{ text: "a", status: "done" }, { text: "b", status: "done" }] }).statusWord, "已完成");
	assert.equal(planCapsuleModel({ steps: [{ text: "a", status: "done" }, { text: "b", status: "todo" }] }).statusWord, "待处理");
	assert.equal(planCapsuleModel({ steps: [] }).label, "");
});

test("只在 task-* 当前会话且 steps 非空时出现；清掉 / 换会话隐藏", () => {
	updateTaskPlanCapsule("task-t1", { steps: [{ text: "读代码", status: "done" }, { text: "改实现", status: "doing" }] });
	assert.equal(wrap.hidden, false);
	assert.equal(label.textContent, "待办 · 1/2");
	assert.equal(stateEl.textContent, "处理中");
	assert.equal(pop.hidden, true, "默认收起");

	updateTaskPlanCapsule("task-t1", { steps: [] });
	assert.equal(wrap.hidden, true, "空 plan 隐藏");

	updateTaskPlanCapsule("task-t1", { steps: [{ text: "x", status: "todo" }] });
	assert.equal(wrap.hidden, false);
	globalThis.__testState.conversationId = "c-normal";
	updateTaskPlanCapsule("c-normal", { steps: [{ text: "x", status: "todo" }] });
	assert.equal(wrap.hidden, true, "非 task-* 会话不显示");
	globalThis.__testState.conversationId = "task-t1";
	updateTaskPlanCapsule("task-t1", { steps: [{ text: "x", status: "todo" }] });
	assert.equal(wrap.hidden, false);
	clearTaskPlanCapsule();
	assert.equal(wrap.hidden, true, "清掉后隐藏");
});

test("点开向上列表：done 勾 / doing 转圈 / todo 空心圆，自动滚到进行中项", () => {
	updateTaskPlanCapsule("task-t1", {
		steps: [
			{ text: "读代码", status: "done" },
			{ text: "改实现", status: "doing" },
			{ text: "跑测试", status: "todo" },
		],
	});
	button.dispatch("click", { stopPropagation() {} });

	assert.equal(pop.hidden, false, "点开列表");
	assert.equal(button.getAttribute("aria-expanded"), "true");
	assert.equal(pop.children.length, 3);
	assert.ok(pop.children[0].matches(".task-plan-pop-item.is-done"));
	assert.ok(pop.children[0].children[0].innerHTML.includes("<svg"), "done 打勾");
	assert.ok(pop.children[1].matches(".task-plan-pop-item.is-doing"));
	assert.ok(pop.children[1].children[0].children[0].matches(".task-plan-pop-spin"), "doing 转圈");
	assert.ok(pop.children[2].matches(".task-plan-pop-item.is-todo"));
	assert.ok(pop.children[2].children[0].children[0].matches(".task-plan-pop-circle"), "todo 空心圆");
	assert.equal(pop.children[1].__scrolled, true, "自动滚到进行中项");

	button.dispatch("click", { stopPropagation() {} });
	assert.equal(pop.hidden, true, "再点收起");
	assert.equal(button.getAttribute("aria-expanded"), "false");
});

test("回滚开关 lifediary.taskPlanCapsule=0：胶囊隐藏且不开启", () => {
	assert.equal(taskPlanCapsuleEnabled(), true);
	globalThis.localStorage = {
		getItem(key) {
			return key === "lifediary.taskPlanCapsule" ? "0" : null;
		},
	};
	assert.equal(taskPlanCapsuleEnabled(), false);
	updateTaskPlanCapsule("task-t1", { steps: [{ text: "x", status: "doing" }] });
	assert.equal(wrap.hidden, true, "回滚时不显示胶囊");
	globalThis.localStorage = { getItem: () => null };
});

test("taskPlan 形态（/messages 顶层响应）：缺省 / null 清空胶囊；回滚只隐藏胶囊", () => {
	updateTaskPlanCapsule("task-t1", { steps: [{ text: "a", status: "todo" }] });
	assert.equal(wrap.hidden, false);
	updateTaskPlanCapsule("task-t1", null);
	assert.equal(wrap.hidden, true, "响应没有 taskPlan 时不显示");
	updateTaskPlanCapsule("task-t1", undefined);
	assert.equal(wrap.hidden, true);
	updateTaskPlanCapsule("task-t1", { steps: [{ text: "a", status: "todo" }] });
	globalThis.localStorage = { getItem: (key) => (key === "lifediary.taskPlanCapsule" ? "0" : null) };
	updateTaskPlanCapsule("task-t1", { steps: [{ text: "a", status: "doing" }] });
	assert.equal(wrap.hidden, true, "回滚隐藏胶囊（不恢复旧消息流目标卡）");
	globalThis.localStorage = { getItem: () => null };
});
