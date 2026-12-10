import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { EmployeeTask } from "../index.ts";
import { capabilitiesOf, createEmployee } from "../index.ts";
import type { CliStepEvent } from "../steps.ts";
import type { WorkerEscalation } from "../../escalation-payload.ts";
import { deliverAnswer } from "./control.ts";
import { ACP_CAPABILITIES, createAcpEmployee } from "./employee.ts";
import { FakeAcp, promptTextOf, waitFor } from "./test-support.ts";

const TASK_TEXT = [
  "# TASK",
  "",
  "## 任务",
  "写一个探针文件 probe.txt。",
  "",
].join("\n");

function tmpDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `acp-${label}-`));
}

function writeTask(dir: string): void {
  fs.writeFileSync(path.join(dir, "TASK.md"), TASK_TEXT, "utf8");
}

function makeTask(dir: string, extra: Partial<EmployeeTask> = {}): EmployeeTask {
  return {
    instruction: "写一个探针文件 probe.txt。",
    doneWhen: "probe.txt 存在且内容为 ok。",
    upstream: "",
    dir,
    ...extra,
  };
}

function setEnv(name: string, value: string): () => void {
  const previous = process.env[name];
  process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
}

const PERMISSION_PARAMS = {
  sessionId: "sess-1",
  toolCall: {
    toolCallId: "call-1",
    name: "write",
    title: "hello.txt",
    kind: "edit",
    rawInput: { path: "C:\\work\\hello.txt", content: "ok\n" },
  },
  options: [
    { optionId: "once", kind: "allow_once", name: "Allow once" },
    { optionId: "always", kind: "allow_always", name: "Always allow" },
    { optionId: "reject", kind: "reject_once", name: "Reject" },
  ],
};

test("ACP 雇员：握手 / session-new / prompt，tool/plan 落步骤，最终文本兜底写 REPORT", async (t) => {
  const dir = tmpDir("steps");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTask(dir);

  const fake = new FakeAcp({ sessionId: "sess-steps" });
  fake.on("session/prompt", (message) => {
    fake.update("sess-steps", {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      name: "write",
      title: "write",
      kind: "edit",
      status: "pending",
      rawInput: { path: "C:\\work\\probe.txt" },
    });
    fake.update("sess-steps", {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "in_progress",
    });
    fake.update("sess-steps", {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
    });
    // 同一个 toolCallId 再 completed 一次不许重复落步骤。
    fake.update("sess-steps", {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
    });
    fake.update("sess-steps", {
      sessionUpdate: "tool_call",
      toolCallId: "t2",
      name: "bash",
      title: "sleep 1",
      kind: "execute",
      status: "pending",
      rawInput: { command: "sleep 1" },
    });
    fake.update("sess-steps", {
      sessionUpdate: "tool_call_update",
      toolCallId: "t2",
      status: "failed",
      rawOutput: { error: "命令被拒绝" },
    });
    fake.update("sess-steps", {
      sessionUpdate: "plan",
      entries: [
        { content: "写文件", status: "completed" },
        { content: "读回自检", status: "in_progress" },
        { content: "汇报", status: "pending" },
      ],
    });
    fake.update("sess-steps", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "思考不进步骤" },
    });
    fake.update("sess-steps", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "完成：probe.txt 已创建" },
    });
    fake.respond(message.id!, { stopReason: "end_turn" });
  });

  const steps: CliStepEvent[] = [];
  const employee = createAcpEmployee("opencode", {
    spawn: fake.spawn,
    killTree: () => {},
    cancelGraceMs: 10,
    shutdownGraceMs: 10,
  });
  const outcome = await employee.run(
    makeTask(dir, { onStep: (step) => steps.push(step) }),
  );

  const newSession = fake.requestsOf("session/new")[0];
  assert.ok(newSession);
  assert.deepEqual(newSession.params, { cwd: dir, mcpServers: [] });
  const promptRequest = fake.requestsOf("session/prompt")[0];
  assert.ok(promptRequest);
  assert.equal(promptTextOf(promptRequest), TASK_TEXT);

  const tools = steps.filter((step) => step.type === "tool");
  assert.equal(tools.length, 4, "每个 toolCallId 一条 run + 一条终态");
  assert.deepEqual(
    tools.map((step) => [step.id, step.state]),
    [
      ["t1", "run"],
      ["t1", "done"],
      ["t2", "run"],
      ["t2", "failed"],
    ],
    "run 与终态必须同 id 配对，重复 completed 不落第二条终态",
  );
  assert.equal(tools[0]?.name, "write");
  assert.equal(tools[0]?.detail, "probe.txt", "路径只留末段");
  assert.equal(tools[0]?.failed, undefined);
  assert.equal(tools[1]?.detail, "probe.txt");
  assert.equal(tools[2]?.name, "bash");
  assert.equal(tools[3]?.detail, "命令被拒绝");
  assert.equal(tools[3]?.failed, true);

  const plan = steps.find((step) => step.type === "plan");
  assert.ok(plan);
  assert.deepEqual(plan.steps, [
    { text: "写文件", status: "done" },
    { text: "读回自检", status: "doing" },
    { text: "汇报", status: "todo" },
  ]);
  assert.ok(
    steps.every((step) => step.type !== "thinking"),
    "agent_thought_chunk 不许进步骤",
  );

  assert.equal(outcome.processOk, true);
  assert.equal(outcome.sessionId, "sess-steps");
  assert.equal(outcome.reportRaw, "完成：probe.txt 已创建");
  assert.equal(
    fs.readFileSync(path.join(dir, "REPORT.md"), "utf8"),
    "完成：probe.txt 已创建",
    "worker 没写 REPORT.md 时，最终文本兜底落盘",
  );
});

test("步骤起点：pending 发 run、in_progress 不重复、completed 合并同一 id", async (t) => {
  const dir = tmpDir("run-start");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTask(dir);

  const fake = new FakeAcp({ sessionId: "sess-run-start" });
  fake.on("session/prompt", (message) => {
    fake.update("sess-run-start", {
      sessionUpdate: "tool_call",
      toolCallId: "r1",
      name: "read",
      title: "a.ts",
      kind: "read",
      status: "pending",
      rawInput: { path: "C:\\work\\a.ts" },
    });
    // 同一次调用两次 in_progress：起步只报一条。
    for (let index = 0; index < 2; index += 1) {
      fake.update("sess-run-start", {
        sessionUpdate: "tool_call_update",
        toolCallId: "r1",
        status: "in_progress",
      });
    }
    fake.update("sess-run-start", {
      sessionUpdate: "tool_call_update",
      toolCallId: "r1",
      status: "completed",
    });
    // 空 toolCallId 无法与终态配对：不发 run。
    fake.update("sess-run-start", {
      sessionUpdate: "tool_call",
      name: "glob",
      title: "*.ts",
      kind: "read",
      status: "pending",
      rawInput: { pattern: "*.ts" },
    });
    fake.respond(message.id!, { stopReason: "end_turn" });
  });

  const steps: CliStepEvent[] = [];
  const employee = createAcpEmployee("opencode", {
    spawn: fake.spawn,
    killTree: () => {},
    cancelGraceMs: 10,
    shutdownGraceMs: 10,
  });
  await employee.run(makeTask(dir, { onStep: (step) => steps.push(step) }));

  assert.deepEqual(
    steps
      .filter((step) => step.type === "tool")
      .map((step) => ({ id: step.id, state: step.state, name: step.name, detail: step.detail })),
    [
      { id: "r1", state: "run", name: "read", detail: "a.ts" },
      { id: "r1", state: "done", name: "read", detail: "a.ts" },
    ],
    "pending → run，in_progress 不重复，completed 用同一 id 落终态；空 id 不发 run",
  );
});

test("WORK_STEP_RUN_EVENTS=false：不发起步事件，只留终态", async (t) => {
  const restore = setEnv("WORK_STEP_RUN_EVENTS", "false");
  t.after(restore);
  const dir = tmpDir("run-off");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTask(dir);

  const fake = new FakeAcp({ sessionId: "sess-run-off" });
  fake.on("session/prompt", (message) => {
    fake.update("sess-run-off", {
      sessionUpdate: "tool_call",
      toolCallId: "r2",
      name: "read",
      title: "b.ts",
      kind: "read",
      status: "pending",
      rawInput: { path: "C:\\work\\b.ts" },
    });
    fake.update("sess-run-off", {
      sessionUpdate: "tool_call_update",
      toolCallId: "r2",
      status: "completed",
    });
    fake.respond(message.id!, { stopReason: "end_turn" });
  });

  const steps: CliStepEvent[] = [];
  const employee = createAcpEmployee("opencode", {
    spawn: fake.spawn,
    killTree: () => {},
    cancelGraceMs: 10,
    shutdownGraceMs: 10,
  });
  await employee.run(makeTask(dir, { onStep: (step) => steps.push(step) }));

  assert.deepEqual(
    steps
      .filter((step) => step.type === "tool")
      .map((step) => [step.id, step.state]),
    [["r2", "done"]],
    "开关关着时回到旧口径：只有终态，没有 run",
  );
});

test("审批：上报后控制面答复允许，client 用原 id 回 allow_once", async (t) => {
  const dir = tmpDir("allow");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTask(dir);

  const fake = new FakeAcp({ sessionId: "sess-allow", autoPrompt: false });
  const escalations: WorkerEscalation[] = [];
  let promptId: number | string | null = null;
  fake.on("session/prompt", (message) => {
    promptId = message.id!;
    fake.requestFromServer(0, "session/request_permission", PERMISSION_PARAMS);
  });

  const employee = createAcpEmployee("opencode", {
    spawn: fake.spawn,
    killTree: () => {},
    cancelGraceMs: 10,
    shutdownGraceMs: 10,
  });
  const running = employee.run(
    makeTask(dir, {
      ticketId: "T-acp-allow",
      onEscalation: (escalation) => escalations.push(escalation),
    }),
  );

  await waitFor(() => escalations.length === 1, "上报到达");
  assert.equal(escalations[0]?.options?.length, 2);
  assert.equal(escalations[0]?.options?.[0], "Allow once");
  assert.ok(escalations[0]?.question.includes("hello.txt"));
  assert.ok(escalations[0]?.context.includes("write"));

  assert.equal(deliverAnswer("T-acp-allow", "允许"), true);
  await waitFor(() => fake.responsesTo(0).length === 1, "permission 回复");
  assert.deepEqual(fake.responsesTo(0)[0]?.result, {
    outcome: { outcome: "selected", optionId: "once" },
  });

  assert.ok(promptId !== null);
  fake.respond(promptId, { stopReason: "end_turn" });
  const outcome = await running;
  assert.equal(outcome.processOk, true);
});

test("审批：缺省答复按拒绝（fail-closed），回 reject_once", async (t) => {
  const dir = tmpDir("deny");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTask(dir);

  const fake = new FakeAcp({ sessionId: "sess-deny", autoPrompt: false });
  const escalations: WorkerEscalation[] = [];
  let promptId: number | string | null = null;
  fake.on("session/prompt", (message) => {
    promptId = message.id!;
    fake.requestFromServer(0, "session/request_permission", PERMISSION_PARAMS);
  });

  const employee = createAcpEmployee("opencode", {
    spawn: fake.spawn,
    killTree: () => {},
    cancelGraceMs: 10,
    shutdownGraceMs: 10,
  });
  const running = employee.run(
    makeTask(dir, {
      ticketId: "T-acp-deny",
      onEscalation: (escalation) => escalations.push(escalation),
    }),
  );

  await waitFor(() => escalations.length === 1, "上报到达");
  // 说不清的答复也必须投递成"拒绝"。
  assert.equal(deliverAnswer("T-acp-deny", "你看着办"), true);
  await waitFor(() => fake.responsesTo(0).length === 1, "拒绝回复");
  assert.deepEqual(fake.responsesTo(0)[0]?.result, {
    outcome: { outcome: "selected", optionId: "reject" },
  });

  assert.ok(promptId !== null);
  fake.respond(promptId, { stopReason: "end_turn" });
  await running;
});

test("审批超时：回 cancelled，并落一条失败状态步骤", async (t) => {
  const restore = setEnv("CHANCELLOR_ACP_PERMISSION_TIMEOUT_S", "0.02");
  t.after(restore);
  const dir = tmpDir("perm-timeout");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTask(dir);

  const fake = new FakeAcp({ sessionId: "sess-perm-timeout", autoPrompt: false });
  const steps: CliStepEvent[] = [];
  let promptId: number | string | null = null;
  fake.on("session/prompt", (message) => {
    promptId = message.id!;
    fake.requestFromServer(0, "session/request_permission", PERMISSION_PARAMS);
  });

  const employee = createAcpEmployee("opencode", {
    spawn: fake.spawn,
    killTree: () => {},
    cancelGraceMs: 10,
    shutdownGraceMs: 10,
  });
  const running = employee.run(
    makeTask(dir, {
      ticketId: "T-acp-perm-timeout",
      onEscalation: () => {},
      onStep: (step) => steps.push(step),
    }),
  );

  await waitFor(() => fake.responsesTo(0).length === 1, "超时后回 cancelled", 2000);
  assert.deepEqual(fake.responsesTo(0)[0]?.result, {
    outcome: { outcome: "cancelled" },
  });
  const failed = steps.find((step) => step.type === "status" && step.failed === true);
  assert.ok(failed);
  assert.match(failed.detail ?? "", /审批超时/);

  assert.ok(promptId !== null);
  fake.respond(promptId, { stopReason: "end_turn" });
  const outcome = await running;
  assert.equal(outcome.processOk, true);
});

test("AbortSignal：发 session/cancel，5s 内不退就杀树，outcome aborted", async (t) => {
  const dir = tmpDir("abort");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTask(dir);

  const fake = new FakeAcp({ sessionId: "sess-abort", autoPrompt: false });
  const employee = createAcpEmployee("opencode", {
    spawn: fake.spawn,
    killTree: (child) => {
      child.kill();
    },
    cancelGraceMs: 20,
    shutdownGraceMs: 10,
  });
  const controller = new AbortController();
  const running = employee.run(makeTask(dir), controller.signal);

  await waitFor(() => fake.requestsOf("session/prompt").length === 1, "prompt 发出");
  controller.abort();
  await waitFor(() => fake.notificationsOf("session/cancel").length === 1, "cancel 通知");
  const outcome = await running;

  assert.equal(outcome.aborted, true);
  assert.equal(outcome.timedOut, false);
  assert.equal(outcome.processOk, false);
  assert.equal(outcome.error, "已停止");
  assert.equal(fake.child.killed, true, "5s 内没结束必须杀树");
});

test("每轮 watchdog：到点 cancel，仍未结束则杀树，outcome timedOut", async (t) => {
  const restore = setEnv("CHANCELLOR_ACP_TURN_TIMEOUT_S", "0.02");
  t.after(restore);
  const dir = tmpDir("watchdog");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTask(dir);

  const fake = new FakeAcp({ sessionId: "sess-watchdog", autoPrompt: false });
  const employee = createAcpEmployee("opencode", {
    spawn: fake.spawn,
    killTree: (child) => {
      child.kill();
    },
    cancelGraceMs: 20,
    shutdownGraceMs: 10,
  });
  const outcome = await employee.run(makeTask(dir));

  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.aborted, false);
  assert.equal(outcome.processOk, false);
  assert.match(outcome.error ?? "", /超时/);
  assert.equal(fake.notificationsOf("session/cancel").length, 1);
  assert.equal(fake.child.killed, true);
});

test("load 失败：回退新会话 + 整份 TASK.md 重派，outcome 留 notice", async (t) => {
  const dir = tmpDir("load-fail");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTask(dir);

  const fake = new FakeAcp({ sessionId: "sess-new" });
  fake.on("session/load", (message) => {
    fake.respondError(message.id!, -32000, "session not found");
  });

  const employee = createAcpEmployee("opencode", {
    spawn: fake.spawn,
    killTree: () => {},
    cancelGraceMs: 10,
    shutdownGraceMs: 10,
  });
  const outcome = await employee.resume!(
    { ...makeTask(dir), sessionId: "sess-old" },
    "选 A 方案",
    undefined,
  );

  const load = fake.requestsOf("session/load")[0];
  assert.ok(load);
  assert.deepEqual(load.params, {
    sessionId: "sess-old",
    cwd: dir,
    mcpServers: [],
  });
  assert.equal(fake.requestsOf("session/new").length, 1, "load 失败必须重派新会话");
  const prompt = fake.requestsOf("session/prompt")[0];
  assert.ok(prompt);
  const text = promptTextOf(prompt);
  assert.ok(text.startsWith(TASK_TEXT), "重派要给整份任务书");
  assert.ok(text.includes("选 A 方案"), "人的回答不能丢");
  assert.match(outcome.notice ?? "", /续接失败/);
  assert.equal(outcome.sessionId, "sess-new");
  assert.equal(outcome.processOk, true);
});

test("load 成功：只递人的回答；load 重放的历史消息不许混进最终文本", async (t) => {
  const dir = tmpDir("load-ok");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTask(dir);

  const fake = new FakeAcp({ sessionId: "sess-1", autoPrompt: false });
  fake.on("session/load", (message) => {
    // 实测 OpenCode 会先把历史会话当 session/update 重放一遍，再回 load 响应。
    fake.update("sess-old", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "旧回答" },
    });
    fake.respond(message.id!, {});
  });
  fake.on("session/prompt", (message) => {
    fake.update("sess-old", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "新回答" },
    });
    fake.respond(message.id!, { stopReason: "end_turn" });
  });

  const employee = createAcpEmployee("opencode", {
    spawn: fake.spawn,
    killTree: () => {},
    cancelGraceMs: 10,
    shutdownGraceMs: 10,
  });
  const outcome = await employee.resume!(
    { ...makeTask(dir), sessionId: "sess-old" },
    "选 A 方案",
    undefined,
  );

  assert.equal(fake.requestsOf("session/new").length, 0, "load 成功不许再新建会话");
  const prompt = fake.requestsOf("session/prompt")[0];
  assert.ok(prompt);
  assert.equal(promptTextOf(prompt), "用户回复：选 A 方案");
  assert.equal(outcome.sessionId, "sess-old");
  assert.equal(outcome.reportRaw, "新回答", "重放的旧回答不许进最终文本");
  assert.equal(outcome.notice, undefined);
});

test("开关：EXECUTOR_ACP=false / 不在允许列表时能力位与旧实现一致", (t) => {
  const restoreEnabled = setEnv("EXECUTOR_ACP", "false");
  const restoreKinds = setEnv("EXECUTOR_ACP_KINDS", "opencode");
  t.after(() => {
    restoreKinds();
    restoreEnabled();
  });

  assert.equal(capabilitiesOf("opencode").liveSteps, undefined);
  assert.equal(createEmployee("opencode").capabilities.liveSteps, undefined);

  process.env.EXECUTOR_ACP = "true";
  assert.deepEqual(capabilitiesOf("opencode"), ACP_CAPABILITIES);
  assert.equal(createEmployee("opencode").capabilities.liveSteps, true);
  assert.equal(capabilitiesOf("codebuddy").liveSteps, undefined, "不在默认允许列表");

  process.env.EXECUTOR_ACP_KINDS = "codebuddy";
  assert.equal(capabilitiesOf("opencode").liveSteps, undefined);
  assert.equal(capabilitiesOf("codebuddy").liveSteps, true);

  process.env.EXECUTOR_ACP = "off";
  assert.equal(capabilitiesOf("codebuddy").liveSteps, undefined);
});

test("ACP-only 三档：开关关闭时能力声明照给、创建抛明确错误", (t) => {
  const restoreEnabled = setEnv("EXECUTOR_ACP", "false");
  const restoreKinds = setEnv("EXECUTOR_ACP_KINDS", "opencode");
  t.after(() => {
    restoreKinds();
    restoreEnabled();
  });

  for (const kind of ["qwen", "kimi", "minimax"]) {
    assert.deepEqual(
      capabilitiesOf(kind),
      ACP_CAPABILITIES,
      `${kind} 关着也要让设置页读到能力声明`,
    );
    assert.throws(
      () => createEmployee(kind),
      new RegExp(`${kind} 只支持 ACP：请设 EXECUTOR_ACP=true`),
      `${kind} 没有一次性实现，必须报清楚`,
    );
  }

  process.env.EXECUTOR_ACP = "true";
  // 允许列表没含它们时仍不切 ACP：能力声明一直给，但创建必须报错而不是悄悄走旧实现。
  for (const kind of ["qwen", "kimi", "minimax"]) {
    assert.throws(() => createEmployee(kind), /只支持 ACP/);
  }

  process.env.EXECUTOR_ACP_KINDS = "qwen,kimi,minimax";
  for (const kind of ["qwen", "kimi", "minimax"]) {
    assert.deepEqual(capabilitiesOf(kind), ACP_CAPABILITIES);
    assert.equal(createEmployee(kind).capabilities.liveSteps, true);
  }
});
