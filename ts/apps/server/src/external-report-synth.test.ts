import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runChancellor } from "@lifediary/chancellor";
import type { ChancellorEvent, ChancellorRequest } from "@lifediary/chancellor";
import { externalReportSynthEnabled } from "@lifediary/chancellor/config";
import { resetSchedulingForTest } from "@lifediary/chancellor/lane";
import type { CustomEmployeeSpec } from "@lifediary/chancellor/types";

/**
 * 外部运行时终态合成（2026-12-12 F 第 3 档）票级接线：
 * `finishRuns` 在外部 CLI 的终态通过 `onAgentMessage` 合成一条 report，
 * 不造 progress；`EXTERNAL_REPORT_SYNTH=false` 回到旧行为。
 *
 * 用 `process.execPath` + 临时 `.mjs` 脚本做假外部 CLI（与 custom-employee
 * 测试同一套做法）；不起真 ACP / 真供应商。
 */

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "external-synth-"));
  roots.push(root);
  return root;
}

function makeScript(root: string, name: string, body: string): string {
  const file = join(root, name);
  writeFileSync(file, body, "utf8");
  return file;
}

function makeSpec(script: string): CustomEmployeeSpec {
  return {
    id: "fake-external",
    label: "Fake external CLI",
    command: process.execPath,
    args: [script],
    promptMode: "arg",
    output: { format: "text" },
  };
}

function agentFrames(events: readonly ChancellorEvent[]): ChancellorEvent[] {
  return events.filter((event) => event.type === "agent_message");
}

async function runOne(spec: CustomEmployeeSpec, root: string): Promise<ChancellorEvent[]> {
	const events: ChancellorEvent[] = [];
	const request: ChancellorRequest = {
		requirement: "写一份终态结果",
		workRoot: root,
		employee: spec.id,
		customEmployee: spec,
		maxTasks: 1,
		isolation: "direct",
	};
	const result = await runChancellor(request, { onEvent: (event) => events.push(event) });
	assert.equal(result.status, "done", result.line);
	return events;
}

function saveEnv(name: string): string | undefined {
  return process.env[name];
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test.before(() => {
  resetSchedulingForTest();
});

test.after(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("一次性 CLI：票终态合成一条 report（synthesized），不造 progress", async () => {
  const saved = saveEnv("EXTERNAL_REPORT_SYNTH");
  const root = makeRoot();
  try {
    delete process.env.EXTERNAL_REPORT_SYNTH;
    assert.equal(externalReportSynthEnabled(), true);
    const report =
      '```json\n{"status":"ready","summary":"脚本完成","artifacts":[]}\n```\n';
    const script = makeScript(
      root,
      "cli-report.mjs",
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync("REPORT.md", ${JSON.stringify(report)});`,
        'process.stdout.write("脚本完成");',
        "",
      ].join("\n"),
    );
    const events = await runOne(makeSpec(script), root);
    const frames = agentFrames(events);
    assert.equal(frames.length, 1, "终态只合成一条 agent_message");
    const message = frames[0]!.agentMessage as {
      messageKind?: string;
      body?: string;
      threadId?: string;
      synthesized?: boolean;
    };
    assert.equal(message.messageKind, "report");
    assert.equal(message.body, report);
    assert.equal(message.synthesized, true, "外部终态必须可标记");
    assert.ok(message.threadId, "threadId = 票号，供 owner + task 投影");
    assert.equal(
      frames.some((frame) => (frame.agentMessage as { messageKind?: string }).messageKind === "progress"),
      false,
      "不伪造过程消息",
    );
  } finally {
    restoreEnv("EXTERNAL_REPORT_SYNTH", saved);
  }
});

test("ACP 纯文本终态：REPORT.md 解析不成 JSON 也合成一条 report", async () => {
  const saved = saveEnv("EXTERNAL_REPORT_SYNTH");
  const root = makeRoot();
  try {
    delete process.env.EXTERNAL_REPORT_SYNTH;
    const prose = "ACP 最终输出：改完并验证通过。\n";
    const script = makeScript(
      root,
      "acp-report.mjs",
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync("REPORT.md", ${JSON.stringify(prose)});`,
        'process.stdout.write("ACP 完成");',
        "",
      ].join("\n"),
    );
    const events = await runOne(makeSpec(script), root);
    const frames = agentFrames(events);
    assert.equal(frames.length, 1);
    const message = frames[0]!.agentMessage as {
      messageKind?: string;
      body?: string;
      synthesized?: boolean;
    };
    assert.equal(message.messageKind, "report");
    assert.equal(message.body, prose, "纯文本终态原样进合成消息");
    assert.equal(message.synthesized, true);
  } finally {
    restoreEnv("EXTERNAL_REPORT_SYNTH", saved);
  }
});

test("EXTERNAL_REPORT_SYNTH=false：回到现状，不合成 agent_message", async () => {
  const saved = saveEnv("EXTERNAL_REPORT_SYNTH");
  const root = makeRoot();
  try {
    process.env.EXTERNAL_REPORT_SYNTH = "false";
    const script = makeScript(
      root,
      "off-report.mjs",
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync("REPORT.md", "OFF-REPORT");',
        'process.stdout.write("OFF-REPORT");',
        "",
      ].join("\n"),
    );
    const events = await runOne(makeSpec(script), root);
    assert.equal(agentFrames(events).length, 0, "开关关 = 没有合成消息");
  } finally {
    restoreEnv("EXTERNAL_REPORT_SYNTH", saved);
  }
});
