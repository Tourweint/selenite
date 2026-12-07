/**
 * report 自测（2026-12-06 P0 收口）：`perCase.textPreview` 必须保留答案前 800 字，
 * 没有文本输出时写 null；完整长文不落报告。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { previewText, TEXT_PREVIEW_CHARS, type ConditionResults } from "./harness.ts";
import { buildReport } from "./report.ts";

function conditionResults(cases: ConditionResults["cases"]): ConditionResults {
  return {
    condition: { name: "A", env: {} },
    datasetVersion: 1,
    runs: 1,
    timeoutMs: 1000,
    startedAt: "2026-12-06T00:00:00.000Z",
    finishedAt: "2026-12-06T00:00:01.000Z",
    cases,
  };
}

test("report: perCase 落 textPreview，原文截前 800 字", () => {
  const long = "答".repeat(1000);
  const report = buildReport({
    suite: "demo",
    gitSha: "abc1234",
    conditionRun: conditionResults([
      { runIndex: 0, result: { id: "q1", passed: true, text: long, textPreview: previewText(long) } },
    ]),
  });
  assert.equal(report.perCase[0].textPreview?.length, TEXT_PREVIEW_CHARS);
  assert.equal(report.perCase[0].textPreview, "答".repeat(800));
  assert.ok(!("text" in report.perCase[0]), "报告不应落完整原文");
});

test("report: 没有文本输出时 textPreview 为 null", () => {
  const report = buildReport({
    suite: "demo",
    gitSha: "abc1234",
    conditionRun: conditionResults([
      { runIndex: 0, result: { id: "q1", passed: true, list: ["a"] } },
      { runIndex: 0, result: { id: "q2", passed: false, error: "timeout" } },
    ]),
  });
  assert.equal(report.perCase[0].textPreview, null);
  assert.equal(report.perCase[1].textPreview, null);
});
