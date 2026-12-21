import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { directionOfAgentMessage } from "../web/agent-message-model.js";
import { STEER_MARK, steerTextOf } from "../web/message-text.js";
import {
  alignTranscriptMessages,
  transcriptRenderOptions,
  transcriptSignature,
  transcriptVariantKey,
} from "../web/transcript-sync.js";

/**
 * 任务会话通用渲染 / 页面状态（2026-12-15）：
 * - `[插话]` 用户行与 assistant `dataset.messageId` / 分支 gating（chat-thread.addMessage）；
 * - 通用 `renderTranscriptMessage`：assistant 写 id、steps 走 tool-flow、agent 方向按 role、
 *   synthesized 注记透传、无 id 不挂分支；
 * - 任务会话来信（2026-12-16）：author=chief/partner 走 Agent 一行式来信行（不落 letter 卡），
 *   非任务会话的执事 relay 来信仍保留旧 letter 卡；
 * - `/messages` 响应顶层 `taskPlan` → 胶囊、`running` → 终态附加（task-transcript-state）；
 * - 方向判型与 `[插话]` 剥前缀纯函数。
 */

const chatOpenStubs = {
  "./agent-message.js":
    "data:text/javascript,export function nestOutboundRows(){} export function normalizeAgentThreadHeads(){} export function renderAgentMessageRow(host, payload){ globalThis.__rows.push({host, payload}); return { root: null }; }",
  "./agent-message-model.js":
    "data:text/javascript,export function agentEventToTranscript(message, direction, synthesized){ return { role: direction === 'in' ? 'user' : 'assistant', text: message.body, at: 0, agent: message, ...(synthesized ? { synthesized: true } : {}) }; } export function directionOfAgentMessage(agent, role){ if (agent?.legacy === true) return agent?.to?.kind === 'worker' ? 'out' : 'in'; if (role === 'user') return 'in'; if (role === 'assistant') return 'out'; return 'in'; }",
  "./branch.js":
    "data:text/javascript,export function canBranchHere(){ return globalThis.__canBranch !== false; } export function formatBranchOrigin(){ return null; }",
  "./chat-notice.js":
    "data:text/javascript,export function addError(){} export function attachUsage(root, usage, ms){ globalThis.__usage.push({root, ms}); } export function dismissCtxCard(){} export function scrollToEnd(){} export function showChatError(){ globalThis.__errors.push(...arguments); } export function syncCtxMeter(){}",
  "./chat-last-error.js":
    "data:text/javascript,export function lastErrorCardModel(){ return null; } export function retryTextFromMessages(){ return ''; }",
  "./chat-project.js":
    "data:text/javascript,export function clearChatProject(){} export function setChatWorkdir(){} export function syncChatProjectPill(){}",
  "./chat-thread.js":
    "data:text/javascript,export function addMessage(role, text, at, images, options){ globalThis.__adds.push({role, text, at, options}); const root = document.createElement('div'); root.className = `msg ${role}`; if (options && options.messageId) root.dataset.messageId = String(options.messageId); const body = document.createElement('div'); body.className = 'body'; if (text) root.append(body); return { root, body, foot: null, clock: null }; } export function clearThread(){} export function syncEditEntry(){}",
  "./chats-list.js": "data:text/javascript,export function renderChats(){}",
  "./composer-drafts.js":
    "data:text/javascript,export function chatDraftKey(){ return 'k'; } export const mainDrafts = { switchTo(){}, saveNow(){} };",
  "./dom.js": "data:text/javascript,export const KEY_CONV = 'lifediary.conversationId'; export const el = {};",
  "./hover-tip.js": "data:text/javascript,export function refreshModelPill(){}",
  "./groups-thread.js":
    "data:text/javascript,export function dayKeyOfAt(){ return ''; } export function dayLabelOf(){ return ''; }",
  "./net.js": "data:text/javascript,export function request(){ return Promise.resolve({ ok: true, json: async () => ({}) }); }",
  "./partner-sessions.js":
    "data:text/javascript,export function partnerSessionLabel(){ return ''; } export function parsePartnerExternalId(){ return null; }",
  "./partners-status.js":
    "data:text/javascript,export function chiefDisplayName(){ return '总管'; } export function partnerDisplayName(){ return ''; } export function syncChatHeadAvatar(){} export function syncEmptyMark(){}",
  "./plus-menu.js": "data:text/javascript,export function resize(){}",
  "./route.js":
    "data:text/javascript,export function currentRoute(){ return 'chat'; } export function go(){} export function syncRailCurrent(){} export function syncSideRowsCurrent(){}",
  "./shell.js":
    "data:text/javascript,export function beginHomeSettle(){} export function cancelHomeSettle(){} export function endHomeSettle(){}",
  "./state.js": "data:text/javascript,export const DRAFT_TASK_KEY = 'draft'; export const state = globalThis.__state;",
  "./task-transcript-state.js":
    "data:text/javascript,export function applyTaskTranscriptState(conv, data){ globalThis.__applied.push({conv, data}); return String(conv).startsWith('task-'); } export function resetTaskTranscriptState(options){ globalThis.__resets.push(options); }",
  "./live-turn.js":
    "data:text/javascript,export function adoptLiveTurn(){ return Promise.resolve({ adopted: false }); } export function decorateRunningFallback(){} export function stopLiveTurn(){}",
  "./live-turn-events.js":
    "data:text/javascript,export function runningFallbackShape(){ return { partialAssistant: null, unsettledLastStep: null }; }",
  "./surfaces.js":
    "data:text/javascript,export function flagOn(){ return true; } export function loadSurfaceFlags(){ return Promise.resolve(); }",
  "./tool-flow.js":
    "data:text/javascript,export function toolFlowFromSteps(root, steps, options){ globalThis.__flows.push({root, steps, options}); }",
  "./orchestration-groups.js":
    "data:text/javascript,export function mountGroupPanelsFromSteps(){}",
  "./task-actions.js":
    "data:text/javascript,export function isTaskConversation(id){ return String(id || '').startsWith('task-'); } export function consumePendingTaskUser(message){ return Boolean(globalThis.__consumeHook && globalThis.__consumeHook(message)); }",
  "./turn-reconcile.js": "data:text/javascript,export function loadPendingApprovals(){ return Promise.resolve(); }",
  "./ui-atoms.js": "data:text/javascript,export function toast(){ globalThis.__toasts.push(...arguments); }",
};

const chatThreadStubs = {
  "./approval-card.js": "data:text/javascript,export const approvalCards = new Map();",
  "./agent-message.js":
    "data:text/javascript,export function renderAgentMessage(host, payload){ globalThis.__letters.push(payload); return { root: null }; }",
  "./attachment-cards.js": "data:text/javascript,export function mountMessageAttachments(){}",
  "./attachments.js": "data:text/javascript,export function clearPendingAttachments(){}",
  "./branch.js": "data:text/javascript,export function canBranchHere(){ return globalThis.__canBranch !== false; }",
  "./chat-notice.js":
    "data:text/javascript,export function hideChatError(){} export function scrollToEnd(){}",
  "./chat-open.js": "data:text/javascript,export function openChat(){}",
  "./composer-send.js": "data:text/javascript,export function setSending(){}",
  "./dom.js": "data:text/javascript,export const el = globalThis.__threadEl;",
  "./markdown.js": "data:text/javascript,export function renderMarkdown(text){ return String(text); }",
  "./message-text.js":
    "data:text/javascript,export const STEER_MARK = '[插话]'; export function steerTextOf(text){ if (typeof text !== 'string' || !text.startsWith(STEER_MARK)) return null; return text.slice(STEER_MARK.length).replace(/^[ \\t]*\\r?\\n/, ''); }",
  "./msg-foot.js":
    "data:text/javascript,export function mountMessageFoot(wrap, options){ globalThis.__feet.push({wrap, options}); const foot = document.createElement('div'); foot.className = 'msg-foot'; wrap.append(foot); return { foot, copy: null, branch: null, clock: null }; } export async function resolveMessageId(root){ return root?.dataset?.messageId || ''; }",
  "./msg-context.js":
    "data:text/javascript,export function isSyntheticContextText(){ return false; } export function syntheticContextClean(){ return null; } export function taskReportBody(){ return null; } export function taskReportMirrorBody(){ return null; } export function taskTicketIdsOfText(){ return []; }",
  "./msg-clock.js": "data:text/javascript,export function setMessageClock(){}",
  "./net.js": "data:text/javascript,export function request(){ return Promise.resolve({ ok: true, json: async () => ({ messages: [] }) }); }",
  "./partners-status.js": "data:text/javascript,export function syncEmptyMark(){}",
  "./shell.js": "data:text/javascript,export function updateHomeMode(){}",
  "./state.js": "data:text/javascript,export const state = globalThis.__state;",
  "./tool-flow.js": "data:text/javascript,export function shouldMountBody(){ return true; }",
  "./ui-atoms.js": "data:text/javascript,export function toast(){}",
};

const stateStubs = {
  "./task-plan-capsule.js":
    "data:text/javascript,export function clearTaskPlanCapsule(){ globalThis.__stateCalls.push({ kind: 'clear' }); } export function updateTaskPlanCapsule(conv, plan){ globalThis.__stateCalls.push({ kind: 'capsule', conv, plan }); }",
  "./task-terminal-extras.js":
    "data:text/javascript,export function resetTaskTerminalExtras(){ globalThis.__stateCalls.push({ kind: 'resetExtras' }); } export function syncTaskTerminalExtras(conv, options){ globalThis.__stateCalls.push({ kind: 'extras', conv, options }); }",
};

const agentMessageStubs = {
  "./dom.js": "data:text/javascript,export const el = {};",
  "./shell.js": "data:text/javascript,export function updateHomeMode() {}",
  "./avatar.js": "data:text/javascript,export function paintAvatar() {}",
  "./ui-atoms.js": "data:text/javascript,export function openModal() {}",
};

const hooks = `
const CHAT_OPEN = ${JSON.stringify(chatOpenStubs)};
const CHAT_THREAD = ${JSON.stringify(chatThreadStubs)};
const STATE = ${JSON.stringify(stateStubs)};
const AGENT_MESSAGE = ${JSON.stringify(agentMessageStubs)};
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || "";
  const map = parent.indexOf("/web/chat-open.js") !== -1
    ? CHAT_OPEN
    : parent.indexOf("/web/chat-thread.js") !== -1
      ? CHAT_THREAD
      : parent.indexOf("/web/task-transcript-state.js") !== -1
        ? STATE
        : parent.indexOf("/web/agent-message.js") !== -1
          ? AGENT_MESSAGE
          : null;
  if (map && Object.hasOwn(map, specifier)) {
    return { url: map[specifier], shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

/* ── 最小 fake DOM ───────────────────────────────────────── */

function matches(node, selector) {
  if (!selector.startsWith(".")) return false;
  return selector
    .slice(1)
    .split(".")
    .every((name) => node.classList.contains(name));
}

class FakeEl {
  constructor(tag = "div", classes = "") {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
    this.hidden = false;
    this.innerHTML = "";
    this.textContent = "";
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
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node.parentElement) node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  dispatch(type, event = {}) {
    for (const handler of this.listeners.get(type) || []) handler(event);
  }
  prepend(...nodes) {
    for (const node of nodes.reverse()) {
      if (node.parentElement) node.remove();
      node.parentElement = this;
      this.children.unshift(node);
    }
  }
  remove() {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (matches(child, selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
  querySelectorAll(selector) {
    const selectors = String(selector).split(",").map((part) => part.trim());
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (selectors.some((part) => matches(child, part))) found.push(child);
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
globalThis.window = {
  addEventListener() {},
  setTimeout() {
    return 0;
  },
  clearTimeout() {},
};
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

globalThis.__state = {
  conversationId: "task-t-1",
  capabilities: { chatBranch: true, editResend: true },
  chatKind: "task",
  tickets: [],
  taskChats: [],
  sent: false,
  stick: false,
  history: {},
};
globalThis.__rows = [];
globalThis.__adds = [];
globalThis.__flows = [];
globalThis.__usage = [];
globalThis.__errors = [];
globalThis.__applied = [];
globalThis.__resets = [];
globalThis.__toasts = [];
globalThis.__feet = [];
globalThis.__letters = [];
globalThis.__canBranch = true;
globalThis.__threadEl = { thread: new FakeEl("div", "thread"), empty: null };

const { renderTranscriptMessage } = await import("../web/chat-open.js");
const { addMessage, syncEditEntry } = await import("../web/chat-thread.js");
const { renderAgentMessageRow } = await import("../web/agent-message.js");
const { applyTaskTranscriptState, resetTaskTranscriptState } = await import(
  "../web/task-transcript-state.js"
);

function resetChatOpenGlobals() {
  globalThis.__rows = [];
  globalThis.__adds = [];
  globalThis.__flows = [];
  globalThis.__usage = [];
  globalThis.__canBranch = true;
  globalThis.__state.conversationId = "task-t-1";
}

function resetChatThreadGlobals() {
  globalThis.__feet = [];
  globalThis.__canBranch = true;
  globalThis.__state.capabilities = { chatBranch: true, editResend: true };
  const thread = new FakeEl("div", "thread");
  // chat-thread 的 el 绑定是最初那个对象：原地换字段，别换引用。
  globalThis.__threadEl.thread = thread;
  globalThis.__threadEl.empty = null;
}

/* ── 纯函数 ─────────────────────────────────────────────── */

test("方向判型：新消息按 role（user→in / assistant→out）；legacy 仍按信封 to.kind", () => {
  const agent = { from: { kind: "chief", name: "总管" }, to: { kind: "worker", name: "工人" } };
  assert.equal(directionOfAgentMessage(agent, "user"), "in");
  assert.equal(directionOfAgentMessage(agent, "assistant"), "out");
  assert.equal(
    directionOfAgentMessage({ legacy: true, from: { kind: "worker" }, to: { kind: "chief" } }, "user"),
    "in",
  );
  assert.equal(
    directionOfAgentMessage({ legacy: true, from: { kind: "chief" }, to: { kind: "worker" } }, "assistant"),
    "out",
  );
});

test("插话文本：剥 [插话] 标记行，正文保留", () => {
  assert.equal(STEER_MARK, "[插话]");
  assert.equal(steerTextOf("[插话]\n改一下"), "改一下");
  assert.equal(steerTextOf("[插话] 改一下"), " 改一下");
  assert.equal(steerTextOf("普通消息"), null);
  assert.equal(steerTextOf(null), null);
});

/* ── chat-open 通用 transcript 渲染 ─────────────────────── */

test("assistant 回答：message.id 写进 dataset；有正文 + id + 能力才挂分支；steps 走通用灰块", () => {
  resetChatOpenGlobals();
  const shown = renderTranscriptMessage({
    role: "assistant",
    text: "做完了",
    at: 1000,
    endedAt: 1500,
    workMs: 500,
    id: "m-a",
    steps: [{ name: "read", ok: true }],
  });

  assert.equal(shown.root.dataset.messageId, "m-a", "assistant 也可寻址");
  const added = globalThis.__adds[0];
  assert.equal(added.role, "assistant");
  assert.equal(added.options.messageId, "m-a");
  assert.equal(added.options.canBranch, true);
  assert.equal(globalThis.__flows.length, 1);
  assert.equal(globalThis.__flows[0].steps[0].name, "read");
  assert.equal(globalThis.__usage[0].ms, 500);
});

test("assistant 无 id / 无分支能力：不挂分支按钮；user 带 id 也写 dataset", () => {  resetChatOpenGlobals();
  const noId = renderTranscriptMessage({ role: "assistant", text: "外部合成", at: 1000 });
  assert.equal(noId.root.dataset.messageId, undefined);
  assert.equal(globalThis.__adds[0].options.canBranch, false);

  globalThis.__canBranch = false;
  const disabled = renderTranscriptMessage({ role: "assistant", text: "答", at: 1000, id: "m-b" });
  assert.equal(disabled.root.dataset.messageId, "m-b");
  assert.equal(globalThis.__adds[1].options.canBranch, false);

  const user = renderTranscriptMessage({ role: "user", text: "问", at: 500, id: "m-u" });
  assert.equal(user.root.dataset.messageId, "m-u");
  assert.equal(globalThis.__adds[2].options.canBranch, false);
});

test("运行态 / 结束态渲染选项透传到 toolFlowFromSteps（live / phase）", () => {
  resetChatOpenGlobals();
  const steps = [{ name: "read", label: "A.md", ok: true }];
  renderTranscriptMessage({ role: "assistant", text: "", at: 1000, steps }, { live: true });
  assert.equal(globalThis.__flows[0].options?.live, true, "尾部半截 steps-only → live");
  renderTranscriptMessage({ role: "assistant", text: "", at: 2000, steps }, { stepsPhase: "done" });
  assert.equal(globalThis.__flows[1].options?.phase, "done", "结束后空正文步骤 → done");
  renderTranscriptMessage({ role: "assistant", text: "回答", at: 3000, steps });
  assert.equal(globalThis.__flows[2].options?.live, undefined);
  assert.equal(globalThis.__flows[2].options?.phase, undefined, "有正文 keep 默认 done 判定");
});

test("agent 消息：按 role 定方向，synthesized 注记透传；不铺成普通回答气泡", () => {
  resetChatOpenGlobals();
  const agent = {
    messageId: "am-1",
    from: { kind: "chief", name: "总管" },
    to: { kind: "worker", name: "工人" },
    messageKind: "request",
    body: "改一下",
    status: "delivered",
    createdAt: "2026-12-15T00:00:00.000Z",
  };
  renderTranscriptMessage({ role: "user", text: "改一下", at: 1000, agent, synthesized: true });
  assert.equal(globalThis.__adds.length, 0, "agent 消息不走 addMessage");
  assert.equal(globalThis.__rows.length, 1);
  assert.equal(globalThis.__rows[0].payload.direction, "in");
  assert.equal(globalThis.__rows[0].payload.forceDirection, true);
  assert.equal(globalThis.__rows[0].payload.synthesized, true);
  assert.equal(globalThis.__rows[0].payload.body, "改一下");

  renderTranscriptMessage({
    role: "assistant",
    text: "完成",
    at: 2000,
    agent: {
      messageId: "am-2",
      from: { kind: "worker", name: "工人" },
      to: { kind: "chief", name: "总管" },
      messageKind: "report",
      body: "完成",
      status: "delivered",
      createdAt: "2026-12-15T00:00:01.000Z",
    },
    synthesized: true,
  });
  assert.equal(globalThis.__rows[1].payload.direction, "out");
  assert.equal(globalThis.__rows[1].payload.synthesized, true);
  assert.equal(globalThis.__rows[1].payload.showStatus, false);
});

/* ── transcript-sync：实时轮询前缀比对（2026-12-17） ─────── */

test("transcriptRenderOptions：运行中尾部 steps-only → live；结束后后接报告 → done", () => {
  const steps = [{ name: "read", label: "TASK.md", ok: true }];
  const running = [
    { role: "user", text: "做" },
    { role: "assistant", text: "", at: 10, steps },
  ];
  assert.deepEqual(transcriptRenderOptions(running, 1, true), { live: true });
  assert.equal(transcriptVariantKey(transcriptRenderOptions(running, 1, true)), "live");

  const finished = [
    { role: "user", text: "做" },
    { role: "assistant", text: "", at: 10, steps },
    { role: "assistant", text: "报告", at: 20, agent: { messageId: "m1", body: "报告" } },
  ];
  assert.deepEqual(transcriptRenderOptions(finished, 1, false), { stepsPhase: "done" });
  assert.equal(transcriptVariantKey(transcriptRenderOptions(finished, 1, false)), "done");
  assert.deepEqual(transcriptRenderOptions(finished, 0, false), {}, "user 不参与");
  assert.deepEqual(
    transcriptRenderOptions([{ role: "assistant", text: "有正文", at: 10, steps }], 0, true),
    {},
    "有正文走原口径",
  );
  assert.deepEqual(
    transcriptRenderOptions([{ role: "assistant", text: "", at: 10, steps }], 0, false),
    {},
    "结束后最后一条空正文步骤保持旧口径（aborted 由 toolFlowFromSteps 判）",
  );
});

test("alignTranscriptMessages：半截 steps 增长只从变化点重画；纯新增追加；尾窗滑动保留旧节点", () => {
  const user = { role: "user", text: "做", at: 1 };
  const step = (name, at) => ({ role: "assistant", text: "", at, steps: [{ name, ok: true }] });
  const old = [user, step("read", 10)];
  const grown = [user, step("read", 10), step("write", 20)];
  // 同一 steps 消息在服务端是「末尾一条 steps 变多」：at 也变了 → 变化点在 1。
  assert.deepEqual(alignTranscriptMessages(old, [user, step("read+write", 20)], ["", "live"], ["", "live"]), {
    offset: 0,
    matched: 1,
  });
  // running 翻 false 后追加最终报告：步骤消息渲染态 live → done，从它重画并追加报告。
  assert.deepEqual(alignTranscriptMessages(old, [user, step("read", 10), { role: "assistant", text: "报告", at: 30 }], ["", "live"], ["", "done", ""]), {
    offset: 0,
    matched: 1,
  });
  // running 翻 false：消息没变但渲染态变了 → 从变化点重画尾巴。
  assert.deepEqual(alignTranscriptMessages(old, old, ["", "live"], ["", "done"]), {
    offset: 0,
    matched: 1,
  });
  // 尾窗向前滑动：旧 [u, a] → 新 [a, report]，滑出的 u 保留 DOM，a 复用，report 追加。
  assert.deepEqual(alignTranscriptMessages(old, [step("read", 10), { role: "assistant", text: "报告", at: 30 }], ["", "live"], ["live", ""]), {
    offset: 1,
    matched: 1,
  });
  assert.equal(transcriptSignature(old[1]) !== transcriptSignature(grown[2]), true);
  assert.equal(transcriptSignature(old[1]), transcriptSignature({ ...old[1] }));
});

/* ── chat-thread.addMessage：插话行 / messageId / 编辑禁用 ── */

test("用户行：[插话] 前缀剥掉并挂「插话」徽标，正文是干净的一句", () => {
  resetChatThreadGlobals();
  const shown = addMessage("user", "[插话]\n改一下", 1000);
  const mark = shown.root.querySelector(".msg-steer");
  assert.ok(mark, "插话徽标行存在");
  assert.equal(mark.children[0].textContent, "插话");
  assert.equal(shown.body.textContent, "改一下");
});

test("assistant 脚注：有正文默认挂分支，显式 canBranch=false 时不挂；messageId 落到根上", () => {
  resetChatThreadGlobals();
  const a = addMessage("assistant", "答", 1000, [], { messageId: "m-a" });
  assert.equal(a.root.dataset.messageId, "m-a");
  assert.equal(globalThis.__feet.at(-1).options.canBranch, true);

  const b = addMessage("assistant", "", 1000, [], { messageId: "m-empty", canBranch: false });
  assert.equal(b.root.dataset.messageId, "m-empty");
  assert.equal(globalThis.__feet.at(-1).options.canBranch, false, "空正文 / 显式关闭不挂分支");
});

test("编辑入口：task-* 会话不挂（服务端 400）；普通会话仍挂到最后一条 user", () => {
  resetChatThreadGlobals();
  globalThis.__state.conversationId = "task-t-1";
  addMessage("user", "问", 1000);
  syncEditEntry();
  assert.equal(globalThis.__threadEl.thread.querySelector(".msg-edit"), null);

  resetChatThreadGlobals();
  globalThis.__state.conversationId = "c-1";
  addMessage("user", "问", 1000);
  syncEditEntry();
  assert.ok(globalThis.__threadEl.thread.querySelector(".msg-edit"));
});

/* ── 任务会话来信：author=chief/partner → Agent 一行式来信行 ── */

function renderRowOf(payload) {
  const host = new FakeEl("div", "thread");
  return { host, shown: renderAgentMessageRow(host, payload) };
}

test("任务会话来信：author=chief → .msg.agent-msg[data-direction=in]，文字「总管 发来了一条消息」，不是 letter", () => {
  resetChatThreadGlobals();
  globalThis.__letters = [];
  globalThis.__state.conversationId = "task-t-1";
  const added = addMessage("user", "把登录超时改一下", 1000, [], {
    author: { kind: "chief", id: "chief", name: "总管" },
    messageId: "m-chief",
  });
  assert.equal(globalThis.__letters.length, 1, "走 renderAgentMessage");
  const payload = globalThis.__letters[0];
  assert.equal(payload.direction, "in");
  assert.equal(payload.forceDirection, true);
  assert.equal(payload.showStatus, false);
  assert.equal(payload.body, "把登录超时改一下");
  assert.equal(payload.agent.from.kind, "chief");
  assert.equal(payload.agent.from.name, "总管");
  assert.equal(payload.agent.messageId, "m-chief");
  assert.equal(added.root, null);
  assert.equal(globalThis.__threadEl.thread.querySelector(".letter-card"), null, "不再落旧来信卡");
  assert.equal(globalThis.__threadEl.thread.querySelector(".msg"), null, "不再建 .msg.letter");

  const { shown } = renderRowOf(payload);
  assert.equal(shown.root.classList.contains("msg"), true);
  assert.equal(shown.root.classList.contains("agent-msg"), true);
  assert.equal(shown.root.dataset.direction, "in");
  assert.equal(shown.root.classList.contains("letter"), false, "不是 .msg.letter 卡");
  assert.equal(shown.root.dataset.agentMessageId, "m-chief", "message.id 作锚点");
  const sender = shown.root.querySelector(".agent-sender");
  const generic = shown.root.querySelector(".agent-generic");
  assert.equal(`${sender.textContent} ${generic.textContent}`, "总管 发来了一条消息");
  const expandBody = shown.root.querySelector(".agent-expand-body");
  assert.equal(expandBody.textContent, "把登录超时改一下", "正文在展开体里");
  assert.equal(shown.root.querySelector(".agent-expand-action").textContent, "消息");
  const line = shown.root.querySelector(".agent-line");
  assert.equal(line.getAttribute("aria-expanded"), "false");
  line.dispatch("click");
  assert.equal(shown.root.dataset.expanded, "1", "点开一行展开正文");
  assert.equal(line.getAttribute("aria-expanded"), "true");
});

test("任务会话来信：author=partner（带 name/domain）→「<名字> 发来了一条消息」，点开见正文", () => {
  resetChatThreadGlobals();
  globalThis.__letters = [];
  globalThis.__state.conversationId = "task-t-2";
  addMessage("user", "执事派单", 2000, [], {
    author: { kind: "partner", id: "p-1", name: "信使甲", domain: "inbox" },
  });
  assert.equal(globalThis.__letters.length, 1);
  const payload = globalThis.__letters[0];
  assert.deepEqual(payload.agent.from, {
    kind: "partner",
    id: "p-1",
    name: "信使甲",
    domain: "inbox",
  });

  const { shown } = renderRowOf(payload);
  assert.equal(shown.root.dataset.direction, "in");
  assert.equal(shown.root.classList.contains("letter"), false);
  const sender = shown.root.querySelector(".agent-sender");
  const generic = shown.root.querySelector(".agent-generic");
  assert.equal(`${sender.textContent} ${generic.textContent}`, "信使甲 发来了一条消息");
  assert.equal(shown.root.querySelector(".agent-expand-body").textContent, "执事派单");
  shown.root.querySelector(".agent-line").dispatch("click");
  assert.equal(shown.root.dataset.expanded, "1");
});

test("非任务会话的执事 relay 来信仍走旧 letter 卡；普通用户消息仍是 .msg.user 气泡", () => {
  resetChatThreadGlobals();
  globalThis.__letters = [];
  globalThis.__state.conversationId = "partner-p-1";
  const relay = addMessage("user", "递话", 1000, [], {
    author: { kind: "partner", id: "p-1", name: "信使甲" },
  });
  assert.equal(globalThis.__letters.length, 0, "非任务会话不改走 Agent 一行式");
  assert.equal(relay.root.classList.contains("letter"), true);
  assert.ok(relay.root.querySelector(".letter-card"), "旧来信卡保留");

  resetChatThreadGlobals();
  globalThis.__state.conversationId = "task-t-1";
  const mine = addMessage("user", "我自己说的", 1000);
  assert.equal(mine.root.classList.contains("user"), true);
  assert.equal(mine.root.classList.contains("letter"), false, "普通用户消息仍 .msg.user");
  assert.equal(globalThis.__threadEl.thread.querySelector(".letter-card"), null);
});

/* ── task-transcript-state：taskPlan → 胶囊 / running → extras ── */

test("taskPlan 从 /messages 响应进入胶囊；running 转给终态附加；非 task 不处理", () => {
  globalThis.__stateCalls = [];
  const plan = { steps: [{ text: "读代码", status: "done" }, { text: "改实现", status: "doing" }] };
  assert.equal(applyTaskTranscriptState("task-t-1", { taskPlan: plan, running: false }), true);
  assert.deepEqual(globalThis.__stateCalls, [
    { kind: "capsule", conv: "task-t-1", plan },
    { kind: "extras", conv: "task-t-1", options: { running: false } },
  ]);

  globalThis.__stateCalls = [];
  applyTaskTranscriptState("task-t-1", {});
  assert.deepEqual(globalThis.__stateCalls, [
    { kind: "capsule", conv: "task-t-1", plan: null },
    { kind: "extras", conv: "task-t-1", options: { running: false } },
  ]);

  globalThis.__stateCalls = [];
  assert.equal(applyTaskTranscriptState("c-normal", { taskPlan: plan, running: true }), false);
  assert.deepEqual(globalThis.__stateCalls, []);

  resetTaskTranscriptState();
  assert.deepEqual(globalThis.__stateCalls, [{ kind: "clear" }, { kind: "resetExtras" }]);
  globalThis.__stateCalls = [];
  resetTaskTranscriptState({ keepCapsule: true });
  assert.deepEqual(globalThis.__stateCalls, [{ kind: "resetExtras" }]);
});

test("旧任务前端模块已删除，web/*.js 不再 import task-thread / task-work-view / task-work-state / task-thread-parse", () => {
  const webDir = resolve(dirname(fileURLToPath(import.meta.url)), "../web");
  for (const name of ["task-thread.js", "task-work-view.js", "task-work-state.js", "task-thread-parse.js"]) {
    assert.equal(existsSync(join(webDir, name)), false, `${name} 应已删除`);
  }
  const stale = [];
  for (const name of readdirSync(webDir).filter((file) => file.endsWith(".js"))) {
    const src = readFileSync(join(webDir, name), "utf8");
    if (/from\s+["']\.\/(?:task-thread|task-work-view|task-work-state|task-thread-parse)\.js["']/.test(src)) {
      stale.push(name);
    }
  }
  assert.deepEqual(stale, [], "不应再 import 已删任务模块");
});
