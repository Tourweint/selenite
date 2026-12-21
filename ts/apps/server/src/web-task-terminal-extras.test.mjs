import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

/**
 * 任务终态附加（task-terminal-extras.js，2026-12-15）：
 * running=true 不拉并清掉上一轮；running=false 每轮终态只拉一次 GET /tickets/:id，
 * 把 workExtrasHtml 挂到线程尾；切会话 reset 撤节点；非 task 会话不碰。
 */

const STUBS = {
  "./dom.js": "data:text/javascript,export const el = globalThis.__testEl;",
  "./net.js":
    "data:text/javascript,export function request(url) { globalThis.__testRequests.push(url); return globalThis.__testRequest(url); }",
  "./state.js": "data:text/javascript,export const state = globalThis.__testState;",
  "./ui-atoms.js": "data:text/javascript,export function toast() { globalThis.__testToasts.push(...arguments); }",
};

const hooks = `
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || "";
  if (parent.indexOf("/web/task-terminal-extras.js") !== -1 && Object.hasOwn(STUBS, specifier)) {
    return { url: STUBS[specifier], shortCircuit: true };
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
    this.hidden = false;
    this.innerHTML = "";
    this._classes = new Set(String(classes).split(/\s+/).filter(Boolean));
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
  append(...nodes) {
    for (const node of nodes) {
      if (node.parentElement) node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }
  remove() {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }
  addEventListener() {}
}

globalThis.__testEl = { thread: new FakeEl("div", "thread") };
globalThis.__testState = { conversationId: "task-t-1" };
globalThis.__testRequests = [];
globalThis.__testToasts = [];
globalThis.__testDetail = {
  ticket: { id: "t-1", status: "failed", error: "上游超时" },
  tasks: [{ seq: 2, title: "跑测试", status: "failed", failureClass: "timeout", attempt: 2, dir: "02-test" }],
};
globalThis.__testRequest = async () => ({
  ok: true,
  json: async () => globalThis.__testDetail,
});
globalThis.document = {
  createElement(tag) {
    return new FakeEl(tag);
  },
  body: new FakeEl("body"),
};

const { resetTaskTerminalExtras, syncTaskTerminalExtras } = await import(
  "../web/task-terminal-extras.js"
);

function flushAsync() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function extrasNodes() {
  return globalThis.__testEl.thread.children.filter((child) =>
    child.className.includes("task-terminal-extras"),
  );
}

test("运行中不拉详情；终态拉一次并挂到线程尾，重复 tick 不再拉", async () => {
  globalThis.__testEl.thread = new FakeEl("div", "thread");
  globalThis.__testState.conversationId = "task-t-1";
  globalThis.__testRequests = [];
  resetTaskTerminalExtras();

  syncTaskTerminalExtras("task-t-1", { running: true });
  await flushAsync();
  assert.deepEqual(globalThis.__testRequests, [], "running=true 不拉票详情");

  syncTaskTerminalExtras("task-t-1", { running: false });
  await flushAsync();
  assert.deepEqual(globalThis.__testRequests, ["/api/v1/tickets/t-1"]);
  const nodes = extrasNodes();
  assert.equal(nodes.length, 1, "挂出一个终态附加节点");
  assert.ok(nodes[0].innerHTML.includes("失败原因"));
  assert.ok(nodes[0].innerHTML.includes("上游超时"));
  assert.ok(!nodes[0].innerHTML.includes("产物"), "不再渲染产物区块");
  assert.ok(!nodes[0].innerHTML.includes("runs/t-1/02-test"), "不再渲染产物目录");

  syncTaskTerminalExtras("task-t-1", { running: false });
  await flushAsync();
  assert.equal(globalThis.__testRequests.length, 1, "同一终态不重复拉取");
  assert.equal(extrasNodes().length, 1);
});

test("重新运行（running=true）清掉上一轮附加；再次终态重新拉一次", async () => {
  globalThis.__testEl.thread = new FakeEl("div", "thread");
  globalThis.__testState.conversationId = "task-t-1";
  globalThis.__testRequests = [];
  resetTaskTerminalExtras();

  syncTaskTerminalExtras("task-t-1", { running: false });
  await flushAsync();
  assert.equal(extrasNodes().length, 1);

  syncTaskTerminalExtras("task-t-1", { running: true });
  assert.equal(extrasNodes().length, 0, "又跑起来后撤掉旧附加");

  syncTaskTerminalExtras("task-t-1", { running: false });
  await flushAsync();
  assert.equal(globalThis.__testRequests.length, 2, "新一轮终态重新拉一次");
  assert.equal(extrasNodes().length, 1);
});

test("切会话 / reset：撤节点与状态；迟到响应不挂到别的会话", async () => {
  globalThis.__testEl.thread = new FakeEl("div", "thread");
  globalThis.__testState.conversationId = "task-t-1";
  globalThis.__testRequests = [];
  resetTaskTerminalExtras();

  syncTaskTerminalExtras("task-t-1", { running: false });
  await flushAsync();
  assert.equal(extrasNodes().length, 1);

  resetTaskTerminalExtras();
  assert.equal(extrasNodes().length, 0, "reset 后撤节点");

  // 迟到响应：请求发出后切到别的会话，detail 回来不应挂上
  let release;
  globalThis.__testRequest = (url) => {
    globalThis.__testRequests.push(url);
    return new Promise((resolve) => {
      release = () => resolve({ ok: true, json: async () => globalThis.__testDetail });
    });
  };
  syncTaskTerminalExtras("task-t-1", { running: false });
  await flushAsync();
  globalThis.__testState.conversationId = "task-t-2";
  syncTaskTerminalExtras("task-t-2", { running: true });
  release();
  await flushAsync();
  assert.equal(extrasNodes().length, 0, "迟到响应不挂到新会话");
});

test("非 task 会话不拉详情；详情没有失败原因时不挂空节点（产物目录不再出现）", async () => {
  globalThis.__testEl.thread = new FakeEl("div", "thread");
  globalThis.__testState.conversationId = "c-normal";
  globalThis.__testRequests = [];
  resetTaskTerminalExtras();

  syncTaskTerminalExtras("c-normal", { running: false });
  await flushAsync();
  assert.deepEqual(globalThis.__testRequests, []);
  assert.equal(extrasNodes().length, 0);

  globalThis.__testState.conversationId = "task-t-9";
  globalThis.__testDetail = { ticket: { id: "t-9", status: "done" }, tasks: [] };
  globalThis.__testRequest = async (url) => {
    globalThis.__testRequests.push(url);
    return { ok: true, json: async () => globalThis.__testDetail };
  };
  syncTaskTerminalExtras("task-t-9", { running: false });
  await flushAsync();
  assert.equal(extrasNodes().length, 0, "无内容不挂空节点");
});
