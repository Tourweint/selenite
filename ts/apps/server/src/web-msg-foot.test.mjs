import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

/**
 * 助手回答脚注（2026-12-15 从 chat-thread.js 拆到 msg-foot.js，总管 / 执事与任务会话共用）。
 *
 * 用 loader hook 替换 msg-foot.js 的重依赖（DOM / 网络 / 打开会话 / toast），fake DOM
 * 只实现脚注用到的口；验证：复制整轮正文段并排除 .agent-msg、分支 POST 与成功 / 失败、
 * 任务会话只认 dataset.messageId（不反查 /messages）、时刻与回滚无关的形态。
 */

const STUBS = {
  "./chat-open.js": "data:text/javascript,export function openChat(id) { (globalThis.__testOpenChat ||= []).push(id); }",
  "./chats-list.js": "data:text/javascript,export function loadChats() { return Promise.resolve(); }",
  "./dom.js": "data:text/javascript,export const el = globalThis.__testEl;",
  "./net.js": "data:text/javascript,export function request(path, init) { return globalThis.__testRequest(path, init); }",
  "./state.js": "data:text/javascript,export const state = globalThis.__testState;",
  "./ui-atoms.js": "data:text/javascript,export function toast(text) { (globalThis.__testToasts ||= []).push(text); }",
};

const hooks = `
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || "";
  if (parent.indexOf("/web/msg-foot.js") !== -1 && Object.hasOwn(STUBS, specifier)) {
    return { url: STUBS[specifier], shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

/* ── 最小 fake DOM ───────────────────────────────────────── */

function matches(node, selector) {
  const attr = /^\.([\w-]+)\[data-([\w-]+)="([^"]*)"\]$/.exec(selector);
  if (attr) {
    return node.classList.contains(attr[1]) && node.dataset[attr[2]] === attr[3];
  }
  if (!selector.startsWith(".")) return false;
  return selector
    .slice(1)
    .split(".")
    .every((name) => node.classList.contains(name));
}

function matchesScoped(node, selector, scope) {
  const parts = selector.split(">").map((part) => part.trim());
  if (parts.shift() !== ":scope") return false;
  let current = node;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (!current || !matches(current, parts[index])) return false;
    current = current.parentElement;
  }
  return current === scope;
}

class FakeEl {
  constructor(tag = "div", classes = "") {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.type = "";
    this.innerHTML = "";
    this.textContent = "";
    this._attrs = new Map();
    this._listeners = new Map();
    this._classes = new Set(String(classes).split(/\s+/).filter(Boolean));
    this.classList = {
      add: (...names) => names.forEach((name) => this._classes.add(name)),
      remove: (...names) => names.forEach((name) => this._classes.delete(name)),
      contains: (name) => this._classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !this._classes.has(name) : Boolean(force);
        if (on) this._classes.add(name);
        else this._classes.delete(name);
        return on;
      },
    };
  }

  get className() {
    return [...this._classes].join(" ");
  }

  set className(value) {
    this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }

  get innerText() {
    if (this.hidden || this.style.display === "none") return "";
    const own = this.textContent || "";
    const childText = this.children.map((child) => child.innerText).filter(Boolean);
    return [own, ...childText].filter(Boolean).join("\n");
  }

  get previousElementSibling() {
    if (!this.parentElement) return null;
    const index = this.parentElement.children.indexOf(this);
    return index > 0 ? this.parentElement.children[index - 1] : null;
  }

  append(...nodes) {
    for (const node of nodes) this.insertBefore(node, null);
  }

  insertBefore(node, reference) {
    if (node.parentElement) {
      const index = node.parentElement.children.indexOf(node);
      if (index >= 0) node.parentElement.children.splice(index, 1);
    }
    node.parentElement = this;
    const at = reference ? this.children.indexOf(reference) : -1;
    if (at < 0) this.children.push(node);
    else this.children.splice(at, 0, node);
    return node;
  }

  remove() {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }

  setAttribute(name, value) {
    this._attrs.set(name, String(value));
  }

  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }

  addEventListener(type, listener) {
    const list = this._listeners.get(type) || [];
    list.push(listener);
    this._listeners.set(type, list);
  }

  async click() {
    if (this.disabled) return;
    const list = this._listeners.get("click") || [];
    for (const listener of list) await listener({ target: this });
  }

  closest(selector) {
    let node = this;
    while (node) {
      if (matches(node, selector)) return node;
      node = node.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const selectors = String(selector)
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        const hit = selectors.some((part) =>
          part.startsWith(":scope") ? matchesScoped(child, part, this) : matches(child, part),
        );
        if (hit) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
}

globalThis.document = {
  createElement(tag) {
    return new FakeEl(tag);
  },
};
globalThis.__testEl = { thread: new FakeEl("div", "thread") };
globalThis.__testState = { conversationId: "task-t-1", capabilities: { chatBranch: true } };
globalThis.__testRequest = async () => ({ ok: true, json: async () => ({ messages: [] }) });
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    clipboard: {
      writeText: async (text) => {
        globalThis.__copied = text;
      },
    },
  },
});

const { mountMessageFoot, resolveMessageId } = await import("../web/msg-foot.js");

function resetGlobals() {
  Object.assign(globalThis.__testState, {
    conversationId: "task-t-1",
    capabilities: { chatBranch: true },
  });
  globalThis.__testToasts = [];
  globalThis.__testOpenChat = [];
  globalThis.__copied = "";
  globalThis.__testEl.thread = new FakeEl("div", "thread");
}

test("挂载：有分支能力时给复制 / 分支 / 时刻，节点顺序与总管同形", () => {
  resetGlobals();
  const wrap = new FakeEl("div", "msg assistant");
  const mounted = mountMessageFoot(wrap, { canBranch: true, clockAt: Date.now() });
  assert.equal(wrap.children[0], mounted.foot);
  assert.equal(mounted.foot.className, "msg-foot");
  assert.equal(mounted.foot.children[0], mounted.copy);
  assert.equal(mounted.foot.children[1], mounted.branch);
  assert.equal(mounted.foot.children[2], mounted.clock);
  assert.equal(mounted.copy.className, "copy-btn");
  assert.equal(mounted.branch.className, "branch-btn");
  assert.equal(mounted.clock.className, "msg-clock");
  assert.equal(mounted.clock.hidden, false, "传了 clockAt 就落时刻");
  assert.match(mounted.clock.textContent, /^\d{2}:\d{2}$/);
});

test("挂载：canBranch=false 时只有复制 / 时刻，不挂分支", () => {
  resetGlobals();
  const wrap = new FakeEl("div", "msg assistant");
  const mounted = mountMessageFoot(wrap, { canBranch: false });
  assert.equal(mounted.branch, null);
  assert.equal(mounted.foot.children.some((child) => child.classList.contains("branch-btn")), false);
  assert.equal(mounted.clock.hidden, true);
});

test("复制：拼整轮所有正文段，排除 .agent-msg 行，临时隐藏后恢复", async () => {
  resetGlobals();
  const wrap = new FakeEl("div", "msg assistant task-worker-view");
  const flow = new FakeEl("div", "flow");
  const first = new FakeEl("div", "body task-worker-text");
  first.textContent = "第一段";
  const outbound = new FakeEl("div", "agent-msg");
  outbound.dataset.direction = "out";
  outbound.textContent = "发出去的一条消息";
  first.append(outbound);
  const second = new FakeEl("div", "body task-worker-text");
  second.textContent = "第二段";
  flow.append(first, second);
  wrap.append(flow);
  const mounted = mountMessageFoot(wrap, { canBranch: true });

  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = () => 0;
  try {
    await mounted.copy.click();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }

  assert.equal(globalThis.__copied, "第一段\n\n第二段");
  assert.equal(outbound.style.display, undefined, "复制后恢复出站行的显示");
  assert.equal(mounted.copy.classList.contains("is-done"), true);
});

test("分支：总管 / 执行工作视图拿 resolveMessageId → POST branches 并打开新会话", async () => {
  resetGlobals();
  globalThis.__testState.conversationId = "c-1";
  const requests = [];
  globalThis.__testRequest = async (path, init) => {
    requests.push({ path, init });
    return { ok: true, json: async () => ({ conversationId: "c-2" }) };
  };
  const wrap = new FakeEl("div", "msg assistant");
  const mounted = mountMessageFoot(wrap, {
    canBranch: true,
    resolveMessageId: async () => "m-a",
  });

  await mounted.branch.click();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/api/v1/agent/chat/c-1/branches");
  assert.equal(requests[0].init.method, "POST");
  assert.deepEqual(JSON.parse(requests[0].init.body), { atMessageId: "m-a" });
  assert.deepEqual(globalThis.__testOpenChat, ["c-2"]);
  assert.deepEqual(globalThis.__testToasts, ["已另开一支"]);
});

test("分支：任务会话直接用 root.dataset.messageId，不拉 /messages 反查", async () => {
  resetGlobals();
  globalThis.__testState.conversationId = "task-t-1";
  const requests = [];
  globalThis.__testRequest = async (path, init) => {
    requests.push({ path, init });
    return { ok: true, json: async () => ({ conversationId: "c-worker" }) };
  };
  const wrap = new FakeEl("div", "msg assistant");
  wrap.dataset.messageId = "m-task-answer";
  const mounted = mountMessageFoot(wrap, { canBranch: true });

  await mounted.branch.click();

  assert.equal(requests.length, 1, "只发分支 POST，没有 /messages 对齐请求");
  assert.equal(requests[0].path, "/api/v1/agent/chat/task-t-1/branches");
  assert.deepEqual(JSON.parse(requests[0].init.body), { atMessageId: "m-task-answer" });
  assert.deepEqual(globalThis.__testOpenChat, ["c-worker"]);
});

test("分支：服务端拒绝时 toast 错误码文案，不打开会话", async () => {
  resetGlobals();
  globalThis.__testState.conversationId = "c-1";
  globalThis.__testRequest = async () => ({
    ok: false,
    json: async () => ({ error: "branch_point_not_found" }),
  });
  const wrap = new FakeEl("div", "msg assistant");
  const mounted = mountMessageFoot(wrap, {
    canBranch: true,
    resolveMessageId: async () => "m-a",
  });

  await mounted.branch.click();

  assert.deepEqual(globalThis.__testToasts, ["分支失败，稍后再试"]);
  assert.deepEqual(globalThis.__testOpenChat, []);
});

test("分支：拿不到 id 时按总管同款失败提示，不发 POST", async () => {
  resetGlobals();
  globalThis.__testState.conversationId = "task-t-1";
  const requests = [];
  globalThis.__testRequest = async (path, init) => {
    requests.push({ path, init });
    return { ok: true, json: async () => ({ messages: [] }) };
  };
  const wrap = new FakeEl("div", "msg assistant task-work task-worker-view");
  const mounted = mountMessageFoot(wrap, { canBranch: true });

  await mounted.branch.click();

  assert.deepEqual(requests, [], "任务工作日志正文没有可寻址 messageId，不去伪造 POST");
  assert.deepEqual(globalThis.__testToasts, ["这条回答还没落盘，稍后再试"]);
});

test("resolveMessageId：task- 会话不按 /messages 反查，其余会话照旧末尾对齐", async () => {
  resetGlobals();
  globalThis.__testState.conversationId = "task-t-1";
  let calls = 0;
  globalThis.__testRequest = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ messages: [] }) };
  };
  const workerRoot = new FakeEl("div", "msg assistant task-worker-view");
  assert.equal(await resolveMessageId(workerRoot), "");
  assert.equal(calls, 0, "task- 会话连 /messages 都不拉，不贴无关 id");

  globalThis.__testState.conversationId = "c-1";
  const root = new FakeEl("div", "msg assistant");
  globalThis.__testEl.thread = new FakeEl("div", "thread");
  globalThis.__testEl.thread.append(root);
  globalThis.__testRequest = async () => ({
    ok: true,
    json: async () => ({
      messages: [
        { id: "m-u", role: "user", text: "问" },
        { id: "m-a", role: "assistant", text: "答" },
      ],
    }),
  });
  assert.equal(await resolveMessageId(root), "m-a");
  assert.equal(root.dataset.messageId, "m-a");
});
