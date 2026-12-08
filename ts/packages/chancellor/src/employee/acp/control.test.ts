import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acpControlFor,
  cancel,
  deliverAnswer,
  hasAcpSession,
  parsePermissionAnswer,
  PermissionGate,
  registerAcpControl,
  type AcpSessionControl,
} from "./control.ts";

function fakeControl(ticketId: string, answers: boolean[]): AcpSessionControl {
  return {
    ticketId,
    deliverAnswer: (allow) => {
      answers.push(allow);
      return true;
    },
    cancel: () => {},
    hasPendingPermission: () => true,
  };
}

test("parsePermissionAnswer：allow/允许 → 允许；reject/拒绝 → 拒绝；缺省拒绝", () => {
  assert.equal(parsePermissionAnswer("Allow once"), true);
  assert.equal(parsePermissionAnswer("allow"), true);
  assert.equal(parsePermissionAnswer("允许"), true);
  assert.equal(parsePermissionAnswer("Reject"), false);
  assert.equal(parsePermissionAnswer("拒绝"), false);
  assert.equal(parsePermissionAnswer("不允许"), false, "否定词优先于允许");
  assert.equal(parsePermissionAnswer("你看着办"), false);
  assert.equal(parsePermissionAnswer(""), false);
  assert.equal(parsePermissionAnswer("not allowed"), false);
});

test("控制面：按 ticketId 注册 / 查询 / 投递 / 取消 / 注销", () => {
  const answers: boolean[] = [];
  let cancelled = 0;
  const control: AcpSessionControl = {
    ticketId: "T-ctl-1",
    deliverAnswer: (allow) => {
      answers.push(allow);
      return true;
    },
    cancel: () => {
      cancelled += 1;
    },
    hasPendingPermission: () => true,
  };
  const unregister = registerAcpControl("T-ctl-1", control);
  try {
    assert.equal(hasAcpSession("T-ctl-1"), true);
    assert.equal(acpControlFor("T-ctl-1"), control);
    assert.equal(deliverAnswer("T-ctl-1", "允许"), true);
    assert.equal(deliverAnswer("T-ctl-1", "拒绝"), true);
    assert.deepEqual(answers, [true, false]);
    assert.equal(cancel("T-ctl-1"), true);
    assert.equal(cancelled, 1);
  } finally {
    unregister();
  }
  assert.equal(hasAcpSession("T-ctl-1"), false);
  assert.equal(acpControlFor("T-ctl-1"), undefined);
  assert.equal(deliverAnswer("T-ctl-1", "允许"), false);
  assert.equal(cancel("T-ctl-1"), false);
});

test("控制面：旧轮注销不许误删新轮", () => {
  const answers: boolean[] = [];
  const first = fakeControl("T-ctl-2", answers);
  const second = fakeControl("T-ctl-2", answers);
  const unregisterFirst = registerAcpControl("T-ctl-2", first);
  const unregisterSecond = registerAcpControl("T-ctl-2", second);
  unregisterFirst();
  assert.equal(acpControlFor("T-ctl-2"), second, "旧注销不该摘掉新会话");
  unregisterSecond();
  assert.equal(acpControlFor("T-ctl-2"), undefined);
});

test("PermissionGate：先到先答；超时 / 取消都能结算，不留悬挂", async () => {
  const gate = new PermissionGate();

  const allowed = gate.wait(1000);
  assert.equal(gate.pending, 1);
  assert.equal(gate.answer(true), true);
  assert.equal(await allowed, "allow");
  assert.equal(gate.pending, 0);
  assert.equal(gate.answer(false), false, "没有等待时投递返回 false");

  const timed = gate.wait(10);
  assert.equal(await timed, "timeout");
  assert.equal(gate.pending, 0);

  const one = gate.wait(1000);
  const two = gate.wait(1000);
  assert.equal(gate.pending, 2);
  gate.cancelAll();
  assert.equal(await one, "cancelled");
  assert.equal(await two, "cancelled");
  assert.equal(gate.pending, 0);
});
