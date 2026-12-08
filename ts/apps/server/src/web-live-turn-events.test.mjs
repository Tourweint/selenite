/**
 * 刷新续看纯事件归并的单测（2026-12-07 P2）。
 *
 * 覆盖三件事：找最后一个 start 帧、滑窗 / 缺帧判定、工具 start/end 配对与 seq 去重。
 * 不碰 DOM——渲染在 web/live-turn.js，测试只钉归并口径。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { buildTurnOps, findLastStartIndex, hasSeqGap, planLiveReplay, runningFallbackShape } from "../web/live-turn-events.js";

function start(seq, id = "turn") {
  return { type: "start", id, conversationId: "c1", seq };
}

function replay(events) {
  return events.map((event) => ({ event }));
}

test("findLastStartIndex 取最后一个 start（两轮之间还有上一轮的事件）", () => {
  const rows = replay([
    start(1, "a"),
    { type: "delta", text: "旧回答", seq: 2 },
    { type: "done", id: "a", finishReason: "stop", seq: 3 },
    start(4, "b"),
    { type: "delta", text: "新回答", seq: 5 },
  ]);
  assert.equal(findLastStartIndex(rows), 3);
  const onlyEvents = rows.map((row) => row.event);
  assert.equal(findLastStartIndex(onlyEvents), 3);
  assert.equal(findLastStartIndex([]), -1);
});

test("planLiveReplay：正常窗口从最后一个 start 起只取本轮", () => {
  const rows = replay([
    start(1, "a"),
    { type: "delta", text: "旧", seq: 2 },
    { type: "done", id: "a", finishReason: "stop", seq: 3 },
    start(4, "b"),
    { type: "delta", text: "新", seq: 5 },
  ]);
  const plan = planLiveReplay({ rows, fromSeq: 1, sinceSeq: 0 });
  assert.equal(plan.degraded, false);
  assert.equal(plan.startIndex, 3);
  assert.equal(plan.startSeq, 4);
  assert.equal(plan.lastSeq, 5);
  assert.deepEqual(
    plan.turnEvents.map((event) => event.type),
    ["start", "delta"],
  );
});

test("planLiveReplay：窗口滑过 → degraded window（哪怕队列里还有 start）", () => {
  const rows = replay([start(10), { type: "delta", text: "x", seq: 11 }]);
  const plan = planLiveReplay({ rows, fromSeq: 10, sinceSeq: 2 });
  assert.deepEqual(plan, { degraded: true, reason: "window" });
});

test("planLiveReplay：没有 start 帧 / 没有事件数组 / seq 缺口都判 degraded", () => {
  assert.deepEqual(planLiveReplay({ rows: replay([{ type: "delta", text: "x", seq: 2 }]) }), {
    degraded: true,
    reason: "no-start",
  });
  assert.deepEqual(planLiveReplay({ rows: undefined }), { degraded: true, reason: "no-events" });
  const gapped = replay([start(1), { type: "delta", text: "x", seq: 3 }]);
  assert.deepEqual(planLiveReplay({ rows: gapped, fromSeq: 1, sinceSeq: 0 }), {
    degraded: true,
    reason: "gap",
  });
  assert.equal(hasSeqGap([{ seq: 1 }, { seq: 2 }, { seq: 4 }]), true);
  assert.equal(hasSeqGap([{ seq: 1 }, { seq: 2 }, { seq: 3 }]), false);
});

test("buildTurnOps：思考 → 正文 → 工具 → 正文 → done，顺序与现场分发一致", () => {
  const result = buildTurnOps([
    start(1),
    { type: "thinking", text: "先想", seq: 2 },
    { type: "delta", text: "我看下", seq: 3 },
    { type: "tool", name: "read", status: "start", label: "a.md", args: "{}", seq: 4 },
    { type: "tool", name: "read", status: "end", ok: true, output: "ok", seq: 5 },
    { type: "delta", text: "好了", seq: 6 },
    { type: "done", id: "t", finishReason: "stop", seq: 7 },
  ]);
  assert.deepEqual(
    result.ops.map((op) => op.type),
    ["think", "say", "tool-start", "tool-end", "say", "done"],
  );
  assert.equal(result.ops[0].text, "先想");
  assert.equal(result.ops[1].text, "我看下");
  assert.equal(result.ops[2].label, "a.md");
  assert.equal(result.ops[4].text, "好了");
  assert.equal(result.sawDone, true);
  assert.equal(result.lastSeq, 7);
  assert.deepEqual(result.pendingTools, []);
});

test("buildTurnOps：没等到 end 的工具保持运行中（不造失败结果）", () => {
  const result = buildTurnOps([
    start(1),
    { type: "tool", name: "bash", status: "start", label: "sleep 6", seq: 2 },
    { type: "tool", name: "read", status: "start", label: "b.md", seq: 3 },
  ]);
  assert.deepEqual(
    result.ops.map((op) => op.type),
    ["tool-start", "tool-start"],
  );
  assert.deepEqual(result.pendingTools, [
    { key: "bash#0", name: "bash" },
    { key: "read#1", name: "read" },
  ]);
});

test("buildTurnOps：同名工具按先进先出配对；end 带上 start 的 label", () => {
  const result = buildTurnOps([
    start(1),
    { type: "tool", name: "read", status: "start", label: "a.md", seq: 2 },
    { type: "tool", name: "read", status: "start", label: "b.md", seq: 3 },
    { type: "tool", name: "read", status: "end", ok: true, output: "A", seq: 4 },
    { type: "tool", name: "read", status: "end", ok: false, output: "B", seq: 5 },
  ]);
  const ends = result.ops.filter((op) => op.type === "tool-end");
  assert.equal(ends.length, 2);
  assert.equal(ends[0].key, "read#0");
  assert.equal(ends[0].label, "a.md");
  assert.equal(ends[0].output, "A");
  assert.equal(ends[1].key, "read#1");
  assert.equal(ends[1].ok, false);
});

test("buildTurnOps：没有 start 的 end 被忽略，不会凭空多一步", () => {
  const result = buildTurnOps([
    start(1),
    { type: "tool", name: "read", status: "end", ok: true, output: "x", seq: 2 },
  ]);
  assert.deepEqual(result.ops, []);
});

test("buildTurnOps：同一 seq 重复到达只处理一次（轮询合流去重）", () => {
  const result = buildTurnOps([
    start(1),
    { type: "delta", text: "你", seq: 2 },
    { type: "delta", text: "你", seq: 2 },
    { type: "delta", text: "好", seq: 3 },
  ]);
  assert.deepEqual(result.ops, [{ type: "say", text: "你好" }]);
});

test("buildTurnOps：纯空白 delta 保留（段落 / 换行靠它），空字符串不产 op", () => {
  const result = buildTurnOps([
    start(1),
    { type: "delta", text: "第一段", seq: 2 },
    { type: "delta", text: "\n\n", seq: 3 },
    { type: "delta", text: "第二段", seq: 4 },
    { type: "delta", text: "", seq: 5 },
  ]);
  assert.deepEqual(result.ops, [{ type: "say", text: "第一段\n\n第二段" }]);
});

test("buildTurnOps：error / unanswered 记 aborted 信号；done 携带 usage", () => {
  const errored = buildTurnOps([
    start(1),
    { type: "error", message: "炸了", detail: "x", seq: 2 },
  ]);
  assert.equal(errored.sawError, true);
  assert.equal(errored.ops[0].type, "error");
  assert.equal(errored.ops[0].detail, "x");

  const unanswered = buildTurnOps([start(1), { type: "unanswered", message: "没答", seq: 2 }]);
  assert.equal(unanswered.sawError, true);
  assert.equal(unanswered.ops[0].unanswered, true);

  const done = buildTurnOps([
    start(1),
    { type: "done", id: "t", finishReason: "stop", usage: { input: 3, output: 4 }, seq: 2 },
  ]);
  assert.equal(done.sawDone, true);
  assert.deepEqual(done.done.usage, { input: 3, output: 4 });
});

test("buildTurnOps：agent_message 产 op 且不吞前后的正文 delta", () => {
	const message = {
		messageId: "m-1",
		threadId: "t-1",
		from: { kind: "chief", id: "c", name: "总管" },
		to: { kind: "worker", id: "t-1", name: "工人" },
		messageKind: "request",
		body: "派个活",
		status: "delivered",
		createdAt: "2026-12-08T06:32:00.000Z",
	};
	const result = buildTurnOps([
		start(1),
		{ type: "delta", text: "先说", seq: 2 },
		{ type: "agent_message", message, direction: "out", seq: 3 },
		{ type: "delta", text: "再说", seq: 4 },
	]);
	assert.deepEqual(
		result.ops.map((op) => op.type),
		["say", "agent_message", "say"],
	);
	assert.equal(result.ops[0].text, "先说");
	assert.equal(result.ops[1].event.message.messageId, "m-1");
	assert.equal(result.ops[1].event.direction, "out");
	assert.equal(result.ops[2].text, "再说");
});

test("buildTurnOps：start 帧本身不产 op；前一轮的事件不进 ops", () => {
  assert.deepEqual(buildTurnOps([start(1)]).ops, []);
  const plan = planLiveReplay({
    rows: replay([
      start(1, "old"),
      { type: "delta", text: "旧", seq: 2 },
      start(3, "new"),
      { type: "delta", text: "新", seq: 4 },
    ]),
    fromSeq: 1,
    sinceSeq: 0,
  });
  const result = buildTurnOps(plan.turnEvents);
  assert.deepEqual(result.ops, [{ type: "say", text: "新" }]);
});

test("runningFallbackShape：空正文 + 未结算末步 = 本轮半截快照", () => {
  assert.deepEqual(
    runningFallbackShape([
      { role: "user", text: "问" },
      { role: "assistant", text: "", steps: [{ name: "think", ok: true }, { name: "read", ok: false }] },
    ]),
    { partialAssistant: true, unsettledLastStep: true },
  );
});

test("runningFallbackShape：有正文 + 未结算末步也要撤（否则重放会画双份）", () => {
  assert.deepEqual(
    runningFallbackShape([{ role: "assistant", text: "我先看一下文件。", steps: [{ name: "read", ok: false }] }]),
    { partialAssistant: true, unsettledLastStep: true },
  );
});

test("runningFallbackShape：最后一条是 user / 已结算失败轮都不撤", () => {
  assert.deepEqual(
    runningFallbackShape([
      { role: "assistant", text: "旧回答", steps: [{ name: "read", ok: false, output: "ENOENT" }] },
      { role: "user", text: "新一轮" },
    ]),
    { partialAssistant: false, unsettledLastStep: false },
  );
  assert.deepEqual(
    runningFallbackShape([{ role: "assistant", text: "答", steps: [{ name: "read", ok: false, output: "ENOENT" }] }]),
    { partialAssistant: false, unsettledLastStep: false },
  );
});
