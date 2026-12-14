import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyRun, decideOutcome, runReason } from "./stage.ts";
import { renderResultLine } from "./report.ts";
import type { PlannedTask, TaskRun } from "./types.ts";

/**
 * 2026-12-12 P0：REPORT.md 存在但 JSON 契约解析失败时的判定收窄。
 *
 * - 外部文本型雇员（自定义 CLI / ACP / 内置外部 CLI）+ 纯文本报告 → ready（旧行为）；
 * - pool / host 这类按契约写 JSON 的雇员 + 纯文本报告 → person/blocked；
 * - 任何雇员，只要有 json 块但解析失败 / 字段不合规 → person/blocked。
 */

const PLAIN_TEXT = "REPORT.md 里没有 ```json 代码块";
const BROKEN_JSON = "REPORT.md 的 json 无法解析：Unexpected token '}'";

function task(seq: number, slug: string): PlannedTask {
  return {
    title: slug,
    slug,
    instruction: `干 ${slug}`,
    done_when: "REPORT.md",
    dependsOn: [],
    writes: [],
  };
}

function runOf(overrides: Partial<TaskRun> = {}): TaskRun {
  return {
    ticketId: "t-stage",
    seq: 1,
    task: task(1, "one"),
    dir: "C:/tmp/stage/01-one",
    dirName: "01-one",
    employee: "pool",
    exitCode: 0,
    timedOut: false,
    aborted: false,
    processOk: true,
    processError: null,
    sessionId: null,
    reportExists: true,
    // 契约解析失败时 report 缺失（解析器给 null；undefined 在运行期同样命中 !report）。
    report: null,
    reportError: BROKEN_JSON,
    stderrTail: "",
    ...overrides,
  };
}

test("外部文本型雇员 + 纯文本 REPORT → ready（保住旧行为）", () => {
	const run = runOf({ employee: "codex", reportError: PLAIN_TEXT });
	assert.equal(classifyRun(run), "ready");
	assert.match(runReason(run), /契约无法解析/);

	// ACP / 自定义执行器 id 同口径：未知 id 一律按自定义（纯文本）看。
	for (const employee of ["claude-code", "qwen", "fake-cli"]) {
		assert.equal(
			classifyRun(runOf({ employee, reportError: PLAIN_TEXT })),
			"ready",
			`${employee} 只交纯文本最终回答，应保持 ready`,
		);
	}
});

test("pool / host 雇员 + 纯文本 REPORT → person/blocked", () => {
	for (const employee of ["pool", "host"]) {
		const run = runOf({ employee, reportError: PLAIN_TEXT });
		assert.equal(classifyRun(run), "person/blocked", `${employee} 按契约必须写 JSON`);
		assert.equal(runReason(run), `REPORT.md 契约无法解析（${PLAIN_TEXT}）`);
	}

	const decision = decideOutcome([runOf({ employee: "host", reportError: PLAIN_TEXT })]);
	assert.equal(decision.kind, "needs_you");
	if (decision.kind === "needs_you") {
		assert.equal(decision.stage, "person/blocked");
	}
});

test("任何雇员 + 有 json 块但解析失败 → person/blocked", () => {
	for (const employee of ["codex", "claude-code", "fake-cli", "pool", "host"]) {
		assert.equal(
			classifyRun(runOf({ employee, reportError: BROKEN_JSON })),
			"person/blocked",
			`${employee} 的 json 坏了，不能按纯文本豁免`,
		);
	}
});

test("renderResultLine：解析失败的 run 不再输出「✓ n/m 过」", () => {
	const line = renderResultLine({
		total: 1,
		runs: [runOf({ employee: "pool", reportError: BROKEN_JSON })],
	});
	assert.ok(!line.includes("✓"), `解析失败不能出现 ✓：${line}`);
	assert.ok(line.startsWith("✗"), `全没完成按硬失败 ✗：${line}`);
	assert.match(line, /0\/1 过/);
	assert.match(line, /REPORT\.md 契约无法解析/);
});
