import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { externalReportSynthEnabled } from "./config.ts";
import {
  SYNTH_REPORT_MAX_CHARS,
  synthesizedReportMessageOf,
  synthesizedTerminalReportBodyOf,
  terminalReportBodyOf,
  type SynthesizedReportMessage,
} from "./terminal-report.ts";
import type { PlannedTask, TaskRun } from "./types.ts";

/**
 * 外部运行时终态合成（2026-12-12 F 第 3 档）纯函数层：
 * 取终态正文 / 多 task 分段 / 一条消息形状 / 开关缺省。
 */

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "terminal-report-"));
  roots.push(root);
  return root;
}

function planned(seq: number, slug: string): PlannedTask {
  return {
    title: slug,
    slug,
    instruction: `干 ${slug}`,
    done_when: "REPORT.md",
    dependsOn: [],
    writes: [],
  };
}

function makeRun(
  root: string,
  seq: number,
  slug: string,
  employee: string,
  options: { reportRaw?: string | null; file?: string | null } = {},
): TaskRun {
  const task = planned(seq, slug);
  const dirName = `${String(seq).padStart(2, "0")}-${slug}`;
  const dir = join(root, dirName);
  mkdirSync(dir, { recursive: true });
  if (options.file !== undefined && options.file !== null) {
    writeFileSync(join(dir, "REPORT.md"), options.file, "utf8");
  }
  const reportRaw = options.reportRaw === undefined ? null : options.reportRaw;
  return {
    ticketId: "t-synth",
    seq,
    task,
    dir,
    dirName,
    employee,
    exitCode: 0,
    timedOut: false,
    aborted: false,
    processOk: true,
    processError: null,
    sessionId: null,
    reportExists: reportRaw !== null || options.file !== undefined,
    report:
      reportRaw === null
        ? null
        : { status: "ready", summary: "完成", artifacts: [], raw: reportRaw },
    reportError: null,
    stderrTail: "",
  };
}

test.after(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("ACP 终态：报告解析不成 JSON 时用 REPORT.md 里的纯文本合成一条", () => {
  const root = makeRoot();
  const run = makeRun(root, 1, "acp", "qwen", {
    reportRaw: null,
    file: "我改完了，验证通过。\n",
  });
  assert.equal(terminalReportBodyOf(run), "我改完了，验证通过。\n");
  assert.equal(synthesizedTerminalReportBodyOf([run]), "我改完了，验证通过。\n");

  const message = synthesizedReportMessageOf({
    ticketId: "t-synth",
    body: "我改完了，验证通过。\n",
    createdAt: "2026-12-12T00:00:00.000Z",
  });
  assert.equal(message.messageKind, "report");
  assert.equal(message.synthesized, true);
  assert.equal(message.threadId, "t-synth");
  assert.deepEqual(message.from, { kind: "worker", id: "t-synth", name: "工人" });
  assert.equal(message.status, "delivered");
  assert.match(message.messageId, /^[0-9a-f-]{36}$/);
});

test("一次性 CLI 终态：REPORT.md 原文合成一条，不伪造进度", () => {
  const root = makeRoot();
  const raw = '```json\n{"status":"ready","summary":"跑完了","artifacts":[]}\n```\n';
  const run = makeRun(root, 1, "cli", "codex", { reportRaw: raw });
  const message: SynthesizedReportMessage = synthesizedReportMessageOf({
    ticketId: "t-synth",
    body: synthesizedTerminalReportBodyOf([run])!,
  });
  assert.equal(message.body, raw);
  assert.equal(message.synthesized, true);
  assert.equal("progress" in message, false, "只合成 report，不造 progress");
});

test("多 task：仍合成一条，按 seq 分段；没有报告的 run 跳过", () => {
  const root = makeRoot();
  const first = makeRun(root, 1, "a", "codex", { reportRaw: "A-OK" });
  const second = makeRun(root, 2, "b", "codex", { reportRaw: "B-OK" });
  const missing = makeRun(root, 3, "c", "codex", { reportRaw: null, file: null });
  const body = synthesizedTerminalReportBodyOf([first, missing, second]);
  assert.equal(body, "## 01 a\n\nA-OK\n\n---\n\n## 02 b\n\nB-OK");
});

test("整票没有可读报告：返回 null（settle 仍走旧的缺报告 / 失败汇报）", () => {
  const root = makeRoot();
  const run = makeRun(root, 1, "none", "codex", { reportRaw: null, file: null });
  assert.equal(terminalReportBodyOf(run), null);
  assert.equal(synthesizedTerminalReportBodyOf([run]), null);
});

test("正文上限与 settle 一致：超过 20k 截断", () => {
  const root = makeRoot();
  const raw = "x".repeat(SYNTH_REPORT_MAX_CHARS + 50);
  const run = makeRun(root, 1, "long", "codex", { reportRaw: raw });
  const body = synthesizedTerminalReportBodyOf([run]);
  assert.equal(body?.length, SYNTH_REPORT_MAX_CHARS);
});

test("EXTERNAL_REPORT_SYNTH：缺省开，false / 0 / off 关", () => {
  const saved = process.env.EXTERNAL_REPORT_SYNTH;
  try {
    delete process.env.EXTERNAL_REPORT_SYNTH;
    assert.equal(externalReportSynthEnabled(), true);
    for (const value of ["false", "0", "off", "OFF", " no "]) {
      process.env.EXTERNAL_REPORT_SYNTH = value;
      assert.equal(externalReportSynthEnabled(), false, value);
    }
    process.env.EXTERNAL_REPORT_SYNTH = "true";
    assert.equal(externalReportSynthEnabled(), true);
  } finally {
    if (saved === undefined) delete process.env.EXTERNAL_REPORT_SYNTH;
    else process.env.EXTERNAL_REPORT_SYNTH = saved;
  }
});
