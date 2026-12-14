import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildTicketTree,
  budgetLimited,
  eventTimeline,
  failureRatePercent,
  groupApprovalsByTicket,
  groupIdFromToolOutput,
  groupIdsFromSteps,
  groupIdsOfTickets,
  groupNodeSummary,
  groupSummaryOf,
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

test("父子会话组：只从 delegate_batch 结果认「组 <uuid>」，不认票号", () => {
  const groupId = "123e4567-e89b-12d3-a456-426614174000";
  assert.equal(
    groupIdFromToolOutput(
      "delegate_batch",
      `派活成功：本批 3 个子会话（新建 3、沿用 0，组 ${groupId}）。\n- #0 t-1`,
    ),
    groupId,
  );
  assert.equal(groupIdFromToolOutput("delegate", `组 ${groupId}`), "");
  assert.equal(groupIdFromToolOutput("delegate_batch", "没有组号"), "");
  assert.equal(groupIdFromToolOutput("delegate_batch", "t-123e4567-e89b-12d3-a456-426614174000"), "");
});

test("父子会话组：一轮里多个组保序去重，坏步骤跳过", () => {
  const a = "11111111-1111-4111-8111-111111111111";
  const b = "22222222-2222-4222-8222-222222222222";
  const steps = [
    { name: "delegate_batch", output: `派活成功（组 ${a}）` },
    null,
    { name: "read", output: "x" },
    { name: "delegate_batch", output: `重试（组 ${a}）` },
    { name: "delegate_batch", output: `派活成功（组 ${b}）` },
  ];
  assert.deepEqual(groupIdsFromSteps(steps), [a, b]);
  assert.deepEqual(groupIdsFromSteps(null), []);
});

test("预算超限：与 checkBudget 同口径（严格大于，任一项超即算）", () => {
  const budget = { maxTokens: 100, maxMinutes: 5, maxToolCalls: 10 };
  assert.equal(budgetLimited({ budget, spent: { tokens: 100, minutes: 5, toolCalls: 10 } }), false);
  assert.equal(budgetLimited({ budget, spent: { tokens: 101, minutes: 1, toolCalls: 1 } }), true);
  assert.equal(budgetLimited({ budget, spent: { tokens: 1, minutes: 6, toolCalls: 1 } }), true);
  assert.equal(budgetLimited({ budget, spent: { tokens: 1, minutes: 1, toolCalls: 11 } }), true);
  assert.equal(budgetLimited({ budget: null, spent: { tokens: 999 } }), false);
});

test("组行：预算超限的 done 票显示 budget_limited，不显示「已结束」", () => {
  const row = groupNodeSummary({
    ticketId: "T-1",
    prompt: "第一行\n第二行",
    status: "done",
    employee: "pool",
    profileName: "reviewer",
    budget: { maxTokens: 100, maxMinutes: 5, maxToolCalls: 10 },
    spent: { tokens: 120, minutes: 2, toolCalls: 3 },
  });
  assert.equal(row.title, "第一行");
  assert.equal(row.statusLabel, "预算超限");
  assert.equal(row.statusKey, "budget_limited");
  assert.equal(row.statusTone, "fail");
  assert.equal(row.budgetLimited, true);
  assert.equal(row.canCancel, false);
  assert.equal(row.canRetry, false);
  assert.match(row.configText, /进程外运行时/);
  assert.match(row.configText, /reviewer/);
  assert.equal(groupNodeSummary({ status: "done", prompt: "完成" }).statusLabel, "已结束");
});

test("组行：作废票显示已作废且可重试；失败票可重试；在跑票可取消", () => {
  assert.equal(groupNodeSummary({ status: "dispatching", canceled: true }).statusLabel, "已作废");
  assert.equal(groupNodeSummary({ status: "dispatching", canceled: true }).canRetry, true);
  assert.equal(groupNodeSummary({ status: "failed" }).canRetry, true);
  assert.equal(groupNodeSummary({ status: "failed" }).canCancel, false);
  assert.equal(groupNodeSummary({ status: "dispatching" }).canCancel, true);
});

test("组头：N 个子会话 + 组预算条；部分票未设预算如实标记", () => {
  const summary = groupSummaryOf([
    {
      ticketId: "A",
      status: "done",
      budget: { maxTokens: 100, maxMinutes: 5, maxToolCalls: 10 },
      spent: { tokens: 40, minutes: 1, toolCalls: 2 },
    },
    {
      ticketId: "B",
      status: "dispatching",
      budget: { maxTokens: 100, maxMinutes: 5, maxToolCalls: 10 },
      spent: { tokens: 20, minutes: 1, toolCalls: 1 },
    },
    { ticketId: "C", status: "dispatching", spent: { tokens: 5, minutes: 0, toolCalls: 0 } },
  ]);
  assert.equal(summary.count, 3);
  assert.equal(summary.totalBudget, 200);
  assert.equal(summary.totalSpent, 60);
  assert.equal(summary.percent, 30);
  assert.equal(summary.over, false);
  assert.equal(summary.partialBudget, true);
  assert.equal(summary.cancellable, true);
  const over = groupSummaryOf([
    {
      ticketId: "D",
      status: "dispatching",
      budget: { maxTokens: 100, maxMinutes: 5, maxToolCalls: 10 },
      spent: { tokens: 10, minutes: 6, toolCalls: 1 },
    },
  ]);
  assert.equal(over.over, true, "分钟超限也算组预算超限（与 checkBudget 同口径）");
  assert.equal(groupSummaryOf([]).count, 0);
});

test("任务中心按 orchGroupId 去重；fan-out groupId 不冒充编排组", () => {
  assert.deepEqual(
    groupIdsOfTickets([
      { id: "T-1", orchGroupId: "g-1", groupId: "fan-1" },
      { id: "T-2", orchGroupId: "g-1" },
      { id: "T-3", orchGroupId: "g-2" },
      { id: "T-4", orchGroupId: null, groupId: "fan-2" },
    ]),
    ["g-1", "g-2"],
  );
});
