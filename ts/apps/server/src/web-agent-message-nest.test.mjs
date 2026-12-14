import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

/**
 * 出站行归位 post-pass 的最小 fake-DOM 单测（2026-12-12 用户拍板 A 版）。
 *
 * agent-message.js 直接 import 会把整个 UI 图（dom → net → chat-open → …）拉进来，
 * 在 Node 里触发浏览器副作用。这里沿用 font-weight-tokens.test.mjs 的 loader hook：
 * 只替换 agent-message.js 的五个重依赖，agent-message-model / task-thread-parse 用真的。
 * fake DOM 只实现 post-pass 用到的那几个口：children / parentElement /
 * previousElementSibling / classList / dataset / querySelectorAll / closest /
 * insertBefore / append / remove；选择器额外支持 `:scope > .a, :scope > .b > .c`
 * （实现取最后一段正文时要用）。项目没有 jsdom，不为这条测试引入依赖。
 */

const STATE_URL = "data:text/javascript,export const state = { conversationId: '' };";
const STUBS = {
  "./state.js": STATE_URL,
  "./dom.js": "data:text/javascript,export const el = {};",
  "./shell.js": "data:text/javascript,export function updateHomeMode() {}",
  "./avatar.js": "data:text/javascript,export function paintAvatar() {}",
  "./ui-atoms.js": "data:text/javascript,export function openModal() {}",
};

const hooks = `
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || "";
  if (parent.indexOf("/web/agent-message.js") !== -1 && Object.hasOwn(STUBS, specifier)) {
    return { url: STUBS[specifier], shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

const { state } = await import(STATE_URL);
const { nestOutboundRows, normalizeAgentThreadHeads } = await import("../web/agent-message.js");

/* 前端回滚开关：localStorage["lifediary.outboundInBody"] === "0" → 旧落点。 */
let outboundInBodyFlag = null;
globalThis.localStorage = {
  getItem(key) {
    return key === "lifediary.outboundInBody" ? outboundInBodyFlag : null;
  },
  setItem(key, value) {
    if (key === "lifediary.outboundInBody") outboundInBodyFlag = String(value);
  },
  removeItem(key) {
    if (key === "lifediary.outboundInBody") outboundInBodyFlag = null;
  },
};
function setOutboundInBody(value) {
  outboundInBodyFlag = value === null || value === undefined ? null : String(value);
}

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

/** `:scope > .body` / `:scope > .flow > .body`：node 是否在 scope 的这条链上。 */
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
    this._classes = new Set(String(classes).split(/\s+/).filter(Boolean));
    this.classList = {
      add: (...names) => names.forEach((name) => this._classes.add(name)),
      remove: (...names) => names.forEach((name) => this._classes.delete(name)),
      contains: (name) => this._classes.has(name),
    };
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

function msg(classes, { id = "", direction = "", at = 0 } = {}) {
  const node = new FakeEl("div", `msg ${classes}`);
  if (id) node.dataset.agentMessageId = id;
  if (direction) node.dataset.direction = direction;
  if (at) node.dataset.at = String(at);
  return node;
}

/** 一条没有 flow 的助手块：`.body` + `.msg-foot`（chat-thread.addMessage 的同形）。 */
function assistant() {
  const node = msg("assistant");
  node.append(new FakeEl("div", "body"), new FakeEl("div", "msg-foot"));
  return node;
}

/** 一轮里说过多次话：`.flow > .body` 多段；可选末尾再接一段收尾正文（历史回读形状）。 */
function assistantWithFlow(segments, { finalBody = false } = {}) {
  const node = msg("assistant");
  const flow = new FakeEl("div", "flow");
  for (let index = 0; index < segments; index += 1) {
    flow.append(new FakeEl("div", "body"));
  }
  node.append(flow);
  if (finalBody) node.append(new FakeEl("div", "body"));
  node.append(new FakeEl("div", "msg-foot"));
  return node;
}

function outbound(id = "m-out", at = 0) {
  return msg("agent-msg", { id, direction: "out", at });
}

function inbound(id = "m-in", at = 0) {
  return msg("agent-msg", { id, direction: "in", at });
}

function footOf(node) {
  return node.children.find((child) => child.classList.contains("msg-foot"));
}

function bodyOf(node) {
  return node.children.find((child) => child.classList.contains("body")) || null;
}

function lastBodyOf(node) {
  return [...node.querySelectorAll(":scope > .body, :scope > .flow > .body")].at(-1) || null;
}

/* ── 归位 ─────────────────────────────────────────────────── */

test("出站行并进前一条助手块的正文末尾，收信行不动", () => {
  const thread = new FakeEl("div", "thread");
  const reply = assistant();
  const body = bodyOf(reply);
  const sent = outbound();
  const received = inbound();
  thread.append(msg("user"), reply, sent, received);

  nestOutboundRows(thread);

  assert.equal(sent.parentElement, body, "发出的消息成为回答正文的最后一截");
  assert.equal(body.children.at(-1), sent, "排在最后一段正文的末尾");
  assert.equal(reply.children.at(-1), footOf(reply), "msg-foot 仍是助手块的最后一个子节点");
  assert.equal(received.parentElement, thread, "收到的消息行保持在线程层");
});

test("幂等：已经归位的行再跑一次不动（不重复插入、不换位置）", () => {
  const thread = new FakeEl("div", "thread");
  const reply = assistant();
  const body = bodyOf(reply);
  const sent = outbound();
  thread.append(reply, sent);

  nestOutboundRows(thread);
  const snapshot = [...reply.children];
  const bodySnapshot = [...body.children];
  nestOutboundRows(thread);

  assert.equal(sent.parentElement, body);
  assert.deepEqual(reply.children, snapshot);
  assert.deepEqual(body.children, bodySnapshot);
  assert.equal(thread.children.filter((child) => child === sent).length, 0, "线程层不再留一份");
});

test("中间隔着日期条 / 通知 / 已中断痕迹：仍归位到前一条回复的正文", () => {
  const thread = new FakeEl("div", "thread");
  const reply = assistant();
  const day = msg("msg-day");
  const notice = msg("notice");
  const stopped = msg("stopped");
  const live = new FakeEl("div", "chat-live");
  const sent = outbound();
  thread.append(reply, day, notice, stopped, live, sent);

  nestOutboundRows(thread);

  assert.equal(sent.parentElement, bodyOf(reply));
});

test("不跨回合：前一条是主人消息时，不为出站行找更早的助手块", () => {
  const thread = new FakeEl("div", "thread");
  const olderReply = assistant();
  const user = msg("user");
  const sent = outbound();
  thread.append(olderReply, user, sent);

  nestOutboundRows(thread);

  assert.equal(sent.parentElement, thread, "保持原位，不塞进上一轮");
});

test("不跨过另一条 Agent 消息找助手块（时间不明时按边界处理）", () => {
  const thread = new FakeEl("div", "thread");
  const olderReply = assistant();
  const received = inbound();
  const sent = outbound();
  thread.append(olderReply, received, sent);

  nestOutboundRows(thread);

  assert.equal(sent.parentElement, thread);
});

test("现场顺序：收信行在出站行之后到达（时间更晚）时，仍归位到本轮正文", () => {
  const thread = new FakeEl("div", "thread");
  const reply = assistant();
  const sent = outbound("m-out", 1_000);
  const receivedLater = inbound("m-in", 2_000);
  // 现场：出站行压到 done 才画，期间收到的消息先落了 DOM。
  thread.append(msg("user", { at: 900 }), reply, receivedLater, sent);

  nestOutboundRows(thread);

  assert.equal(sent.parentElement, bodyOf(reply), "更晚的收信行不挡本轮出站行");
  assert.equal(receivedLater.parentElement, thread);
});

test("时间更早的 Agent 消息仍是边界", () => {
  const thread = new FakeEl("div", "thread");
  const olderReply = assistant();
  const sent = outbound("m-out", 2_000);
  const receivedEarlier = inbound("m-in", 1_000);
  thread.append(olderReply, receivedEarlier, sent);

  nestOutboundRows(thread);

  assert.equal(sent.parentElement, thread);
});

test("同一回复的多条出站消息按原顺序排进正文，foot 仍在最后", () => {
  const thread = new FakeEl("div", "thread");
  const reply = assistant();
  const body = bodyOf(reply);
  const first = outbound("m-1");
  const second = outbound("m-2");
  thread.append(reply, first, second);

  nestOutboundRows(thread);

  assert.deepEqual(
    body.children
      .filter((child) => child.classList.contains("agent-msg"))
      .map((child) => child.dataset.agentMessageId),
    ["m-1", "m-2"],
  );
  assert.equal(reply.children.at(-1).classList.contains("msg-foot"), true);
});

test("多段 .flow > .body：只进最后一段正文", () => {
  const thread = new FakeEl("div", "thread");
  const reply = assistantWithFlow(3);
  const sent = outbound();
  thread.append(reply, sent);

  nestOutboundRows(thread);

  const bodies = reply.querySelectorAll(":scope > .flow > .body");
  assert.equal(sent.parentElement, bodies.at(-1));
  assert.equal(bodies[0].children.length, 0, "前面的话段不挂行");
  assert.equal(bodies[1].children.length, 0);
});

test("历史回读形状：flow 里的中间话段 + 助手块直属的收尾正文，进后者", () => {
  const thread = new FakeEl("div", "thread");
  const reply = assistantWithFlow(2, { finalBody: true });
  const sent = outbound();
  thread.append(reply, sent);

  nestOutboundRows(thread);

  assert.equal(sent.parentElement, bodyOf(reply), "文档顺序最后的一段是收尾回答");
  assert.equal(reply.querySelectorAll(":scope > .flow > .agent-msg").length, 0);
});

test("没有正文（只有 steps）：回退旧落点，仍在 .msg-foot 之前", () => {
  const thread = new FakeEl("div", "thread");
  const bareReply = msg("assistant");
  const flow = new FakeEl("div", "flow");
  bareReply.append(flow, new FakeEl("div", "msg-foot"));
  const sent = outbound();
  thread.append(bareReply, sent);

  nestOutboundRows(thread);

  assert.equal(sent.parentElement, bareReply);
  assert.deepEqual(bareReply.children, [flow, sent, footOf(bareReply)], "flow → 行 → foot");
});

test("回滚开关 lifediary.outboundInBody=0：回到 .msg-foot 之前", () => {
  setOutboundInBody("0");
  try {
    const thread = new FakeEl("div", "thread");
    const reply = assistant();
    const body = bodyOf(reply);
    const sent = outbound();
    thread.append(reply, sent);

    nestOutboundRows(thread);

    assert.equal(sent.parentElement, reply, "旧落点：助手块内部");
    assert.equal(body.children.includes(sent), false, "不进正文");
    assert.deepEqual(reply.children, [body, sent, footOf(reply)], "body → 行 → foot");
  } finally {
    setOutboundInBody(null);
  }
});

test("没有前一条助手块 / 没有 foot：前者保持原位，后者仍成为最后一截", () => {
  const lone = new FakeEl("div", "thread");
  const orphan = outbound();
  lone.append(msg("user"), orphan);
  nestOutboundRows(lone);
  assert.equal(orphan.parentElement, lone, "找不到前一条回复就保持原位");

  const thread = new FakeEl("div", "thread");
  const reply = assistant();
  const body = bodyOf(reply);
  reply.children = reply.children.filter((child) => !child.classList.contains("msg-foot"));
  const sent = outbound();
  thread.append(reply, sent);
  nestOutboundRows(thread);
  assert.equal(sent.parentElement, body);
  assert.equal(body.children.at(-1), sent, "没有 foot 时仍 append 到正文末尾");
});

test("页边界：先渲染出的行在助手块前插进线程后归位", () => {
  const thread = new FakeEl("div", "thread");
  const sent = outbound();
  thread.append(sent, msg("user"));
  nestOutboundRows(thread);
  assert.equal(sent.parentElement, thread, "助手块还没来时先不动");

  const olderReply = assistant();
  thread.insertBefore(olderReply, sent);
  nestOutboundRows(thread);
  assert.equal(sent.parentElement, bodyOf(olderReply), "旧页插到上面后再跑一次就收口");
});

test("任务专线不改结构（行留给 task-thread 的工作块语义）", () => {
  state.conversationId = "task-t-1";
  try {
    const thread = new FakeEl("div", "thread");
    const reply = assistant();
    const sent = outbound();
    thread.append(reply, sent);
    nestOutboundRows(thread);
    assert.equal(sent.parentElement, thread);
  } finally {
    state.conversationId = "";
  }
});

/* ── 跨页去重 ─────────────────────────────────────────────── */

test("normalizeAgentThreadHeads：嵌套行也扫得到，按文档顺序保留第一条", () => {
  const thread = new FakeEl("div", "thread");
  const reply = assistant();
  const nested = outbound("dup");
  reply.insertBefore(nested, footOf(reply));
  const duplicate = outbound("dup");
  const tailReply = assistant();
  thread.append(reply, duplicate, tailReply);

  normalizeAgentThreadHeads(thread);

  const rows = thread.querySelectorAll(".agent-msg");
  assert.equal(rows.length, 1);
  assert.equal(rows[0], nested, "保留先出现的那条（真正的位置）");
  assert.equal(duplicate.parentElement, null);
});

test("normalizeAgentThreadHeads：没有 messageId 的旧行不参与去重", () => {
  const thread = new FakeEl("div", "thread");
  const a = msg("agent-msg", { direction: "in" });
  const b = msg("agent-msg", { direction: "in" });
  thread.append(a, b);

  normalizeAgentThreadHeads(thread);

  assert.deepEqual(thread.querySelectorAll(".agent-msg"), [a, b]);
});
