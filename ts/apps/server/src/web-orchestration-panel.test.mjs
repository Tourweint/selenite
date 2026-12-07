import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildTicketTree,
  eventTimeline,
  failureRatePercent,
  groupApprovalsByTicket,
  nodeSummary,
  resolveGroupId,
} from "../web/orchestration-view.js";

/**
 * 观察面板 / 审批聚合的纯函数口径（2026-12-07 E 批 O4 + O3）。
 * orchestration-view.js 刻意不碰 DOM / request，node --test 可直接 import。
 */

test("group 取值：当前群优先，无群上下文退回节点自带 groupId", () => {
  assert.equal(resolveGroupId("grp-current", [{ groupId: "grp-node" }]), "grp-current");
  assert.equal(resolveGroupId("  ", [{ groupId: "grp-node" }]), "grp-node");
  assert.equal(resolveGroupId(null, [{}, { groupId: "  grp-b  " }]), "grp-b");
  assert.equal(resolveGroupId("", []), "");
});

test("失败率：0–1 显示成百分比整数，无效值回 0%", () => {
  assert.equal(failureRatePercent(0), "0%");
  assert.equal(failureRatePercent(0.125), "13%");
  assert.equal(failureRatePercent(0.5), "50%");
  assert.equal(failureRatePercent(1), "100%");
  assert.equal(failureRatePercent("x"), "0%");
  assert.equal(failureRatePercent(-1), "0%");
});

test("票树：按 parentTicketId 铺成根在前、子紧跟父；父不在本组的当根", () => {
  const nodes = [
    { ticketId: "C2", parentTicketId: "P", prompt: "子二" },
    { ticketId: "P", prompt: "父" },
    { ticketId: "C1", parentTicketId: "P", prompt: "子一" },
    { ticketId: "ORPHAN", parentTicketId: "missing", prompt: "孤" },
  ];
  assert.deepEqual(
    buildTicketTree(nodes).map((n) => n.ticketId),
    ["P", "C2", "C1", "ORPHAN"],
  );
});

test("票树：多层父子顺序正确（孙挂在子下）", () => {
  const nodes = [
    { ticketId: "G", parentTicketId: "C1", prompt: "孙" },
    { ticketId: "C2", parentTicketId: "P", prompt: "子二" },
    { ticketId: "P", prompt: "父" },
    { ticketId: "C1", parentTicketId: "P", prompt: "子一" },
  ];
  assert.deepEqual(
    buildTicketTree(nodes).map((n) => n.ticketId),
    ["P", "C2", "C1", "G"],
  );
});

test("票元信息：需求首行 + 依赖 / 阻塞 / 预算 / 花销 / 最后动作", () => {
  const summary = nodeSummary({
    ticketId: "T-1",
    prompt: "第一行\n第二行",
    status: "dispatching",
    dependsOn: ["A", "B", null],
    blockedReason: "deps",
    budget: { maxTokens: 100, maxMinutes: 5, maxToolCalls: 10 },
    spent: { tokens: 20, minutes: 1, toolCalls: 2 },
    lastAction: "跑了一些步骤",
  });
  assert.equal(summary.title, "第一行");
  assert.deepEqual(summary.dependsOn, ["A", "B"]);
  assert.equal(summary.blockedReason, "deps");
  assert.match(summary.budget, /100 tokens/);
  assert.match(summary.spent, /20 tokens/);
  assert.equal(summary.lastAction, "跑了一些步骤");
  assert.equal(nodeSummary({}).title, "（没有说明）");
});

test("事件时间线：只留 {at,kind,actor,data}，坏值兜底", () => {
  assert.deepEqual(
    eventTimeline([{ at: "t1", kind: "dispatch", actor: "chief", data: { ok: true }, scope: "ticket" }]),
    [{ at: "t1", kind: "dispatch", actor: "chief", data: { ok: true } }],
  );
  assert.deepEqual(eventTimeline([null, "bad", undefined]), []);
  assert.deepEqual(eventTimeline(undefined), []);
});

test("审批按票归组：task- 会话映射回票；非 task- / 非本组忽略", () => {
  const tickets = [{ ticketId: "T-1", pending: 2 }, { ticketId: "T-2", pending: 0 }];
  const items = [
    { callId: "a", conversationId: "task-T-1" },
    { callId: "b", conversationId: "task-T-1" },
    { callId: "c", conversationId: "task-T-2" },
    { callId: "d", conversationId: "random-uuid" },
    { callId: "e", conversationId: "task-OTHER" },
  ];
  const grouped = groupApprovalsByTicket(items, tickets);
  assert.deepEqual(grouped.get("T-1").map((i) => i.callId), ["a", "b"]);
  assert.deepEqual(grouped.get("T-2").map((i) => i.callId), ["c"]);
  assert.equal(grouped.has("OTHER"), false);
});
