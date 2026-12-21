import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExternalCliResult } from "../types.ts";
import type { EmployeeTask } from "./index.ts";
import type { CliStepEvent } from "./steps.ts";
import {
  buildPiInvocation,
  createPiEmployee,
  parsePiStdout,
  PI_CAPABILITIES,
  PI_EDIT_TOOLS,
  type PiCall,
} from "./pi.ts";

/** 2026-12-09 一次性执行器：PI Coding Agent 的入口参数与 JSONL 判定。 */

const REPORT = '```json\n{"status":"ready","summary":"完成","artifacts":[]}\n```';

function tmpDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `chancellor-pi-${label}-`));
}

function baseCall(overrides: Partial<PiCall> = {}): PiCall {
  return {
    prompt: "只回复 OK",
    cwd: "/tmp/work",
    model: "",
    permission: "full",
    timeoutMs: 60_000,
    label: "01-task",
    ...overrides,
  };
}

function cliResult(patch: Partial<ExternalCliResult> = {}): ExternalCliResult {
  return {
    ok: true,
    result: "OK",
    sessionId: "sess-1",
    isError: false,
    permissionDenials: 0,
    exitCode: 0,
    timedOut: false,
    aborted: false,
    stderrTail: "",
    error: null,
    ...patch,
  };
}

test("buildPiInvocation：提示永远走 stdin，续跑 / 模型 / 权限参数顺序固定", () => {
  const plain = buildPiInvocation(baseCall());
  assert.deepEqual(plain.args, ["-p", "--mode", "json"], "full 不加 --tools（默认全开）");
  assert.equal(plain.stdin, "只回复 OK", "提示必须从 stdin 进，argv 里不重复");

  const resumed = buildPiInvocation(
    baseCall({ resumeSessionId: "sess-9", model: "openai/gpt-5.1", permission: "edit" }),
  );
  assert.deepEqual(resumed.args, [
    "--session",
    "sess-9",
    "--model",
    "openai/gpt-5.1",
    "--tools",
    PI_EDIT_TOOLS,
    "-p",
    "--mode",
    "json",
  ]);
  assert.equal(resumed.stdin, "只回复 OK");

  // read 档不提供：按 edit 处理。
  const read = buildPiInvocation(baseCall({ permission: "read" }));
  assert.deepEqual(read.args, ["--tools", PI_EDIT_TOOLS, "-p", "--mode", "json"]);

  // 空模型不传 --model，跟随 ~/.pi/agent/models.json。
  const noModel = buildPiInvocation(baseCall({ model: " " }));
  assert.ok(!noModel.args.includes("--model"));
});

test("parsePiStdout：message_end 正文 + agent_end 收尾才成功，会话号取 session.id", () => {
  const stdout = [
    '{"type":"session","id":"sess-a","version":1}',
    '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"OK"},{"type":"tool_use","name":"read"}]}}',
    '{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"OK"}]}]}',
  ].join("\n");
  const reading = parsePiStdout(stdout, 0);
  assert.equal(reading.ok, true);
  assert.equal(reading.sessionId, "sess-a");
  assert.equal(reading.text, "OK", "只拼 type=text，工具调用不进正文");
  assert.equal(reading.error, null);

  // 没有 message_end 时，从 agent_end.messages 的最后一条 assistant 取正文。
  const onlyAgentEnd = parsePiStdout(
    [
      '{"type":"session","id":"sess-b"}',
      '{"type":"agent_end","messages":[{"role":"assistant","content":[{"type":"text","text":"done"}]}]}',
    ].join("\n"),
    0,
  );
  assert.equal(onlyAgentEnd.ok, true);
  assert.equal(onlyAgentEnd.text, "done");
  assert.equal(onlyAgentEnd.sessionId, "sess-b");
});

test("parsePiStdout：无 agent_end / error 事件 / 退出码非 0 / 空正文都判失败", () => {
  const noAgentEnd = parsePiStdout(
    [
      '{"type":"session","id":"s1"}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"half"}]}}',
    ].join("\n"),
    0,
  );
  assert.equal(noAgentEnd.ok, false);
  assert.equal(noAgentEnd.error, "PI 没有返回结果");

  const errorEvent = parsePiStdout(
    [
      '{"type":"session","id":"s1"}',
      '{"type":"error","error":{"message":"provider failed"}}',
      '{"type":"agent_end","messages":[]}',
    ].join("\n"),
    0,
  );
  assert.equal(errorEvent.ok, false);
  assert.match(errorEvent.error ?? "", /provider failed/);

  const processFail = parsePiStdout(
    [
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"OK"}]}}',
      '{"type":"agent_end","messages":[]}',
    ].join("\n"),
    1,
  );
  assert.equal(processFail.ok, false);
  assert.match(processFail.error ?? "", /退出码 1/);

  const emptyText = parsePiStdout(
    '{"type":"session","id":"s1"}\n{"type":"agent_end","messages":[]}',
    0,
  );
  assert.equal(emptyText.ok, false);
  assert.equal(emptyText.error, "PI 没有返回结果");

  const noEvents = parsePiStdout("plain text", 0);
  assert.equal(noEvents.ok, false);
  assert.equal(noEvents.error, "PI 没有返回结果");
});

test("createPiEmployee：run 读 TASK.md，resume 只发回答并透传会话号", async (t) => {
  const dir = tmpDir("employee");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "TASK.md"), "整份任务书：写材料。\n", "utf8");
  fs.writeFileSync(path.join(dir, "REPORT.md"), REPORT, "utf8");

  const calls: PiCall[] = [];
  const employee = createPiEmployee(async (call) => {
    calls.push(call);
    return cliResult({ sessionId: call.resumeSessionId ?? "sess-new" });
  });

  assert.equal(employee.kind, "pi");
  assert.equal(PI_CAPABILITIES.resumeWithSession, true);

	const steps: CliStepEvent[] = [];
	const onStep = (step: CliStepEvent) => steps.push(step);
	const task: EmployeeTask = {
		instruction: "写一份材料。",
		doneWhen: "REPORT.md 里说清了结论。",
		upstream: "",
		dir,
		settings: { model: "openai/gpt-5.1", permission: "edit" },
		onStep,
	};

  const first = await employee.run(task);
  const runCall = calls[0];
  assert.ok(runCall, "假 CLI 必须被调用一次");
  assert.equal(runCall.prompt, "整份任务书：写材料。\n", "run 的提示就是 TASK.md 原文");
  assert.equal(runCall.resumeSessionId, undefined, "普通派活不带 --session");
  assert.equal(runCall.model, "openai/gpt-5.1");
  assert.equal(runCall.permission, "edit");
	assert.equal(runCall.cwd, dir);
	assert.equal(runCall.onStep, onStep, "task.onStep 必须传进适配器调用");
	assert.equal(first.processOk, true);
  assert.equal(first.reportRaw, REPORT, "产物仍只认 REPORT.md");
  assert.equal(first.sessionId, "sess-new");

  const resumed = await employee.resume!(
    { ...task, sessionId: "sess-old" },
    "就选 A 方案",
  );
  const resumeCall = calls[1];
  assert.ok(resumeCall);
	assert.equal(resumeCall.resumeSessionId, "sess-old", "会话号必须原样透传");
	assert.equal(resumeCall.onStep, onStep, "续跑同样透传 onStep");
  assert.equal(resumeCall.prompt, "用户回复：就选 A 方案", "真续接只递人的回答");
  assert.ok(!resumeCall.prompt.includes("整份任务书"), "续接提示不许出现 TASK.md 正文");
  assert.equal(resumed.sessionId, "sess-old");

  // 没有会话号 = 退回整份任务书，不带 --session（不假装续接）。
  await employee.resume!(task, "就选 A 方案");
  const redispatchCall = calls[2];
  assert.ok(redispatchCall);
  assert.equal(redispatchCall.resumeSessionId, undefined);
  assert.ok(redispatchCall.prompt.includes("整份任务书"));
  assert.ok(redispatchCall.prompt.includes("就选 A 方案"));
});
