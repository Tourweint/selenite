import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExternalCliResult } from "../types.ts";
import { decideResume, RESUME_NOTICE_UNSUPPORTED } from "../dispatch.ts";
import type { EmployeeTask } from "./index.ts";
import {
  AMP_CAPABILITIES,
  buildAmpInvocation,
  createAmpEmployee,
  lastTextBlock,
  parseAmpStdout,
  stripAnsi,
  type AmpCall,
} from "./amp.ts";

/** 2026-12-09 一次性执行器：Amp 的入口参数与纯文本 stdout 判定。 */

const REPORT = '```json\n{"status":"ready","summary":"完成","artifacts":[]}\n```';

function tmpDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `chancellor-amp-${label}-`));
}

function baseCall(overrides: Partial<AmpCall> = {}): AmpCall {
  return {
    prompt: "只回复 OK",
    cwd: "/tmp/work",
    timeoutMs: 60_000,
    label: "01-task",
    ...overrides,
  };
}

function cliResult(patch: Partial<ExternalCliResult> = {}): ExternalCliResult {
  return {
    ok: true,
    result: "OK",
    sessionId: null,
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

test("buildAmpInvocation：提示走 stdin，--model 只在有值时出现，永不带续跑参数", () => {
  const plain = buildAmpInvocation(baseCall());
  assert.deepEqual(plain.args, ["-x"], "没有模型就只有 -x");
  assert.equal(plain.stdin, "只回复 OK", "提示必须从 stdin 进，argv 里不重复");

  const modeled = buildAmpInvocation(baseCall({ model: " openai/gpt-5.1 " }));
  assert.deepEqual(modeled.args, ["--model", "openai/gpt-5.1", "-x"], "模型先于 -x，去掉首尾空白");
  assert.equal(modeled.stdin, "只回复 OK");

  // 空模型 = 跟随 Amp 设置，不许传空串。
  const blank = buildAmpInvocation(baseCall({ model: "   " }));
  assert.deepEqual(blank.args, ["-x"]);

  // 权限没有命令行开关：任何档位都不许伪造参数。
  for (const permission of ["read", "edit", "full"] as const) {
    const args = buildAmpInvocation(baseCall({ permission })).args;
    assert.deepEqual(args, ["-x"], `${permission} 档位不许加权限参数`);
  }

  // `-x` 不回传 thread id：参数里永远没有续跑位。
  const all = buildAmpInvocation(baseCall({ model: "openai/gpt-5.1" })).args;
  assert.ok(!all.some((arg) => /resume|continue|last/i.test(arg)), "Amp 没有续跑参数");
});

test("parseAmpStdout：exit 0 + 正文 → ok；正文取最后一段非空文本，会话号恒 null", () => {
  const single = parseAmpStdout("OK\n", 0);
  assert.equal(single.ok, true);
  assert.equal(single.text, "OK");
  assert.equal(single.error, null);
  assert.equal(single.sessionId, null, "`-x` 不回传 thread id，不许编造会话号");

  // 多段输出（进度段 + 最终答复）：正文取最后一段非空块。
  const multi = parseAmpStdout("正在读取文件…\n\n已改完两处\n并写好 REPORT.md\n\n\n", 0);
  assert.equal(multi.ok, true);
  assert.equal(multi.text, "已改完两处\n并写好 REPORT.md");

  // 空行之后只剩空白的尾巴不能把正文吃掉。
  const trailingBlank = parseAmpStdout("结论：可以\n\n   \n\t\n", 0);
  assert.equal(trailingBlank.text, "结论：可以");
});

test("parseAmpStdout：ANSI 颜色与空白都清理干净，纯空白不算结果", () => {
  const colored = parseAmpStdout("\u001b[32mOK\u001b[0m\n", 0);
  assert.equal(colored.ok, true);
  assert.equal(colored.text, "OK", "ANSI 序列必须去掉");

  const coloredBlock = parseAmpStdout(
    "\u001b[1m\u001b[2mspinner\u001b[0m\n\n\u001b[36m结论\u001b[0m：可以\n",
    0,
  );
  assert.equal(coloredBlock.text, "结论：可以");

  const blank = parseAmpStdout("\u001b[0m\n  \n\t\r\n", 0);
  assert.equal(blank.ok, false);
  assert.equal(blank.text, "");
  assert.equal(blank.error, "Amp 没有返回结果");

  assert.equal(stripAnsi("\u001b[31merror\u001b[0m"), "error");
  assert.equal(lastTextBlock("\n\n"), "");
});

test("parseAmpStdout：非零退出码 / 空输出一律失败，不被退出码 0 蒙混", () => {
  const exited = parseAmpStdout("OK\n", 1);
  assert.equal(exited.ok, false);
  assert.equal(exited.text, "OK", "正文仍然保留给排障");
  assert.match(exited.error ?? "", /退出码 1/);

  const empty = parseAmpStdout("", 0);
  assert.equal(empty.ok, false);
  assert.equal(empty.error, "Amp 没有返回结果");

  const failedEmpty = parseAmpStdout("   \n", 1);
  assert.equal(failedEmpty.ok, false);
  assert.match(failedEmpty.error ?? "", /退出码 1/);
});

test("Amp 能力：resumeWithSession=false，续跑分档一律重派并给明确提示", () => {
  assert.equal(AMP_CAPABILITIES.resumeWithSession, false);
  assert.equal(AMP_CAPABILITIES.canWriteFiles, true);
  assert.equal(AMP_CAPABILITIES.artifacts, "taskDir");

  // 即便落盘里有会话号（历史数据 / 手工写入），Amp 也不许假装续接。
  for (const sessionId of ["sess-legacy", null]) {
    assert.deepEqual(
      decideResume("amp", sessionId),
      { mode: "redispatch", notice: RESUME_NOTICE_UNSUPPORTED },
      "能力 false → dispatch 重派，并明确告诉人上下文不延续",
    );
  }
});

test("createAmpEmployee：run 读 TASK.md，resume 只重派（整份任务书 + 回答，不传会话号）", async (t) => {
  const dir = tmpDir("employee");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "TASK.md"), "整份任务书：写材料。\n", "utf8");
  fs.writeFileSync(path.join(dir, "REPORT.md"), REPORT, "utf8");

  const calls: AmpCall[] = [];
  const employee = createAmpEmployee(async (call) => {
    calls.push(call);
    return cliResult();
  });

  assert.equal(employee.kind, "amp");

  const task: EmployeeTask = {
    instruction: "写一份材料。",
    doneWhen: "REPORT.md 里说清了结论。",
    upstream: "",
    dir,
    settings: { model: "openai/gpt-5.1", permission: "full" },
  };

  const first = await employee.run(task);
  const runCall = calls[0];
  assert.ok(runCall, "假 CLI 必须被调用一次");
  assert.equal(runCall.prompt, "整份任务书：写材料。\n", "run 的提示就是 TASK.md 原文");
  assert.equal(runCall.model, "openai/gpt-5.1");
  assert.equal(runCall.permission, "full");
  assert.equal(runCall.cwd, dir);
  assert.equal(first.processOk, true);
  assert.equal(first.reportRaw, REPORT, "产物仍只认 REPORT.md");
  assert.equal(first.sessionId, null, "Amp 从不回传会话号");

  // 没写 TASK.md 时按接口字段兜底（与其它外部 CLI 同一份契约）。
  const noTaskFile = tmpDir("employee-fallback");
  t.after(() => fs.rmSync(noTaskFile, { recursive: true, force: true }));
  await employee.run({ ...task, dir: noTaskFile });
  const fallbackCall = calls[1];
  assert.ok(fallbackCall);
  assert.ok(fallbackCall.prompt.includes("写一份材料。"), "兜底提示要带 instruction");
  assert.ok(fallbackCall.prompt.includes("REPORT.md"), "兜底提示要带交付契约");

  // 续跑 = 重派：即使 task 上带着会话号，也只给整份任务书 + 人的回答。
  const resumed = await employee.resume!(
    { ...task, sessionId: "sess-legacy" },
    "就选 A 方案",
  );
  const resumeCall = calls[2];
  assert.ok(resumeCall);
  assert.ok(resumeCall.prompt.startsWith("整份任务书"), "重派第一段就是整份 TASK.md");
  assert.ok(resumeCall.prompt.includes("就选 A 方案"), "人的回答必须递过去，不许静默丢上下文");
  assert.ok(resumeCall.prompt.includes("## 人对你上一个问题的回答"));
  assert.ok(!resumeCall.prompt.startsWith("用户回复："), "不是真续接，不许只发一行回答");
  assert.equal(resumed.sessionId, null);
});
