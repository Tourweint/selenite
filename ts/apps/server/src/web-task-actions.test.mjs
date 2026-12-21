import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

/**
 * 任务会话动作（task-actions.js，2026-12-15 从 task-thread.js 迁出）：
 * 地址判定、steer / say 分流、乐观气泡与 pendingUser 去重、失败回填、刷新流光。
 */

const STUBS = {
  "./chat-thread.js":
    "data:text/javascript,export function addMessage(role, text, at) { (globalThis.__testAdded ||= []).push({ role, text, at }); return { root: null }; }",
  "./net.js":
    "data:text/javascript,export function request(url, init) { return globalThis.__testRequest(url, init); }",
  "./state.js": "data:text/javascript,export const state = globalThis.__testState;",
  "./tool-chips-glow.js":
    "data:text/javascript,export function refreshRunGlow() { globalThis.__testGlow = (globalThis.__testGlow || 0) + 1; }",
  "./ui-atoms.js":
    "data:text/javascript,export function toast(text) { (globalThis.__testToasts ||= []).push(text); }",
};

const hooks = `
const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || "";
  if (parent.indexOf("/web/task-actions.js") !== -1 && Object.hasOwn(STUBS, specifier)) {
    return { url: STUBS[specifier], shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

globalThis.__testState = { conversationId: "task-t-1", tickets: [{ id: "t-1", status: "done" }], taskChats: [] };
globalThis.__testAdded = [];
globalThis.__testToasts = [];
globalThis.__testGlow = 0;
globalThis.__testRequest = async () => ({ ok: true, json: async () => ({ ok: true }) });

const {
  consumePendingTaskUser,
  isTaskConversation,
  refreshTaskCards,
  sendTaskMessage,
  taskTicketIdOf,
} = await import("../web/task-actions.js");

function resetGlobals(status = "done") {
  globalThis.__testState.conversationId = "task-t-1";
  globalThis.__testState.tickets = [{ id: "t-1", status }];
  globalThis.__testAdded = [];
  globalThis.__testToasts = [];
  globalThis.__testGlow = 0;
  globalThis.__testRequest = async () => ({ ok: true, json: async () => ({ ok: true }) });
}

test("任务地址判定：task- 前缀切片，非任务返回 false / 空串", () => {
  assert.equal(isTaskConversation("task-t-1"), true);
  assert.equal(isTaskConversation("c-1"), false);
  assert.equal(isTaskConversation(""), false);
  assert.equal(taskTicketIdOf("task-t-1"), "t-1");
  assert.equal(taskTicketIdOf("c-1"), "");
});

test("空闲 / 收尾后：走 /tickets/:id/say，补乐观用户气泡，pending 吃掉同文回读", async () => {
  resetGlobals("done");
  const calls = [];
  globalThis.__testRequest = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ ok: true }) };
  };

  const ok = await sendTaskMessage("再改一下");

  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/v1/tickets/t-1/say");
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: "再改一下" });
  assert.deepEqual(
    globalThis.__testAdded.map((item) => [item.role, item.text]),
    [["user", "再改一下"]],
  );
  assert.equal(consumePendingTaskUser({ role: "user", text: "别人的话" }), false, "非同一句不吞");
  assert.equal(consumePendingTaskUser({ role: "user", text: "再改一下" }), true, "同文 durable 回读跳过");
  assert.equal(consumePendingTaskUser({ role: "user", text: "再改一下" }), false, "只吞一次");
});

test("运行中：走 /delegations/:id/message（mode=steer），pending 兼容 [插话] 前缀", async () => {
  resetGlobals("running");
  const calls = [];
  globalThis.__testRequest = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ ok: true }) };
  };

  const ok = await sendTaskMessage("用 A 方案");

  assert.equal(ok, true);
  assert.equal(calls[0].url, "/api/v1/agent/delegations/t-1/message");
  assert.deepEqual(JSON.parse(calls[0].init.body), { mode: "steer", text: "用 A 方案" });
  assert.equal(
    consumePendingTaskUser({ role: "user", text: "[插话]\n用 A 方案" }),
    true,
    "服务端带 [插话] 标记行的同文条目也跳过",
  );
  assert.equal(consumePendingTaskUser({ role: "user", text: "[插话]\n用 A 方案" }), false);
});

test("失败：不补乐观气泡，返回 false 并把服务端说明 toast 出来", async () => {
  resetGlobals("done");
  globalThis.__testRequest = async () => ({
    ok: false,
    json: async () => ({ message: "票已作废，这句话没送出去" }),
  });

  const ok = await sendTaskMessage("再说一句");

  assert.equal(ok, false);
  assert.deepEqual(globalThis.__testAdded, []);
  assert.deepEqual(globalThis.__testToasts, ["票已作废，这句话没送出去"]);
  // 失败没有写 pending；之前测试里的 pending 已清，非任务 / 错误 role 不误触
  assert.equal(consumePendingTaskUser({ role: "assistant", text: "再说一句" }), false);
});

test("刷新任务卡片：同步一次运行流光（不再有旧工作视图状态）", () => {
  resetGlobals();
  refreshTaskCards();
  assert.equal(globalThis.__testGlow, 1);
});
