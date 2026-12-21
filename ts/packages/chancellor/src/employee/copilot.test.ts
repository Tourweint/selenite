import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildCopilotInvocation,
  COPILOT_CAPABILITIES,
  createCopilotEmployee,
  parseCopilotStdout,
  type CopilotCall,
} from "./copilot.ts";
import type { ExternalCliResult } from "../types.ts";
import type { EmployeeTask } from "./index.ts";
import type { CliStepEvent } from "./steps.ts";

/** 2026-12-09 一次性执行器：Copilot CLI 的入口参数与 JSONL 判定。 */

const REPORT = '```json\n{"status":"ready","summary":"完成","artifacts":[]}\n```';

function tmpDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `chancellor-copilot-${label}-`));
}

function baseCall(overrides: Partial<CopilotCall> = {}): CopilotCall {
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

test("buildCopilotInvocation：提示走 -p 参数，续跑 / 模型 / 权限参数顺序固定", () => {
  const plain = buildCopilotInvocation(baseCall());
  assert.deepEqual(plain.args, ["--allow-all", "-p", "只回复 OK", "--output-format", "json"]);
  assert.equal(plain.stdin, null, "Copilot 的 stdin 只是上下文，提示必须走 -p");

  const resumed = buildCopilotInvocation(
    baseCall({ resumeSessionId: "sess-9", model: "gpt-5.1", permission: "edit" }),
  );
  assert.deepEqual(resumed.args, [
    "--resume",
    "sess-9",
    "--model",
    "gpt-5.1",
    "--allow-all-tools",
    "--allow-all-paths",
    "-p",
    "只回复 OK",
    "--output-format",
    "json",
  ]);
  assert.equal(resumed.stdin, null);

  // read 档不提供：按 edit 处理（非交互模式不能等确认）。
  const read = buildCopilotInvocation(baseCall({ permission: "read" }));
  assert.deepEqual(read.args, [
    "--allow-all-tools",
    "--allow-all-paths",
    "-p",
    "只回复 OK",
    "--output-format",
    "json",
  ]);

  // 空模型不传 --model，跟随 ~/.copilot/settings.json。
  const noModel = buildCopilotInvocation(baseCall({ model: "  " }));
  assert.ok(!noModel.args.includes("--model"));
});

test("parseCopilotStdout：result.exitCode=0 且正文非空才成功，会话号两处都能取", () => {
  const stdout = [
    '{"type":"session.start","data":{"sessionId":"sess-a","version":1}}',
    '{"type":"assistant.message","data":{"content":"OK","messageId":"m1"}}',
    '{"type":"result","sessionId":"sess-a","exitCode":0,"numTurns":1}',
  ].join("\n");
  const reading = parseCopilotStdout(stdout, 0);
  assert.equal(reading.ok, true);
  assert.equal(reading.sessionId, "sess-a");
  assert.equal(reading.text, "OK");
  assert.equal(reading.error, null);

  // 只有 result 里的 sessionId 也要能取到。
  const fromResult = parseCopilotStdout(
    '{"type":"assistant.message","data":{"content":"OK"}}\n{"type":"result","sessionId":"sess-b","exitCode":0}',
    0,
  );
  assert.equal(fromResult.sessionId, "sess-b");
  assert.equal(fromResult.ok, true);

  // assistant.turn_end + 无 session.error 也算完成（没有 result 行）。
  const turnEnd = parseCopilotStdout(
    '{"type":"assistant.message","data":{"content":"done"}}\n{"type":"assistant.turn_end"}',
    0,
  );
  assert.equal(turnEnd.ok, true);
  assert.equal(turnEnd.text, "done");
});

test("parseCopilotStdout：result.exitCode 非 0 / session.error / 无事件 / 空正文都判失败", () => {
  const badResult = parseCopilotStdout(
    '{"type":"assistant.message","data":{"content":"OK"}}\n{"type":"result","sessionId":"s1","exitCode":1}',
    0,
  );
  assert.equal(badResult.ok, false);
  assert.match(badResult.error ?? "", /退出码 1/);

  const sessionError = parseCopilotStdout(
    [
      '{"type":"session.error","data":{"message":"model unavailable"}}',
      '{"type":"result","sessionId":"s1","exitCode":0}',
    ].join("\n"),
    0,
  );
  assert.equal(sessionError.ok, false);
  assert.match(sessionError.error ?? "", /model unavailable/);

  const noEvents = parseCopilotStdout("not json at all", 0);
  assert.equal(noEvents.ok, false);
  assert.equal(noEvents.error, "Copilot 没有返回结果");

  const emptyText = parseCopilotStdout(
    '{"type":"session.start","data":{"sessionId":"s1"}}\n{"type":"assistant.message","data":{"content":""}}\n{"type":"result","exitCode":0}',
    0,
  );
  assert.equal(emptyText.ok, false);
  assert.equal(emptyText.error, "Copilot 没有返回结果");

  const processFail = parseCopilotStdout(
    '{"type":"assistant.message","data":{"content":"OK"}}\n{"type":"result","exitCode":0}',
    2,
  );
  assert.equal(processFail.ok, false);
  assert.match(processFail.error ?? "", /退出码 2/);
});

test("createCopilotEmployee：run 读 TASK.md，resume 只发回答并透传会话号", async (t) => {
  const dir = tmpDir("employee");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "TASK.md"), "整份任务书：写材料。\n", "utf8");
  fs.writeFileSync(path.join(dir, "REPORT.md"), REPORT, "utf8");

  const calls: CopilotCall[] = [];
  const employee = createCopilotEmployee(async (call) => {
    calls.push(call);
    return cliResult({ sessionId: call.resumeSessionId ?? "sess-new" });
  });

  assert.equal(employee.kind, "copilot");
  assert.equal(COPILOT_CAPABILITIES.resumeWithSession, true);

	const steps: CliStepEvent[] = [];
	const onStep = (step: CliStepEvent) => steps.push(step);
	const task: EmployeeTask = {
		instruction: "写一份材料。",
		doneWhen: "REPORT.md 里说清了结论。",
		upstream: "",
		dir,
		settings: { model: "gpt-5.1", permission: "edit" },
		onStep,
	};

  const first = await employee.run(task);
  const runCall = calls[0];
  assert.ok(runCall, "假 CLI 必须被调用一次");
  assert.equal(runCall.prompt, "整份任务书：写材料。\n", "run 的提示就是 TASK.md 原文");
  assert.equal(runCall.resumeSessionId, undefined, "普通派活不带 --resume");
  assert.equal(runCall.model, "gpt-5.1");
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

  // 没有会话号 = 退回整份任务书，不带 --resume（不假装续接）。
  await employee.resume!(task, "就选 A 方案");
  const redispatchCall = calls[2];
  assert.ok(redispatchCall);
  assert.equal(redispatchCall.resumeSessionId, undefined);
  assert.ok(redispatchCall.prompt.includes("整份任务书"));
  assert.ok(redispatchCall.prompt.includes("就选 A 方案"));
});
