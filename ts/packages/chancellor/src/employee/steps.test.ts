import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSteps, summarizeSteps } from "./steps.ts";

test("readSteps：回读带 id/state 的行，旧行缺字段保持缺省", () => {
  const dir = mkdtempSync(join(tmpdir(), "chancellor-steps-"));
  const file = join(dir, "steps.jsonl");
  try {
    const rows = [
      // 2026-12-09 起点上报：同一调用的 run 与终态。
      { type: "tool", id: "t42", state: "run", name: "bash", detail: "sleep 1", at: "2026-12-09T10:00:00.000Z" },
      { type: "tool", id: "t42", state: "done", name: "bash", detail: "sleep 1", at: "2026-12-09T10:00:01.000Z" },
      // 非法 state 不认，按旧口径回读（缺省 = 一条即终态）。
      { type: "tool", state: "weird", name: "read", detail: "a.ts", at: "2026-12-09T10:00:02.000Z" },
      // 旧行：完全没有 id / state。
      { type: "tool", name: "write", detail: "b.ts", at: "2026-12-09T10:00:03.000Z" },
      // 不支持的类型照旧跳过。
      { type: "plan", at: "2026-12-09T10:00:04.000Z", steps: [] },
    ];
    writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");

    const steps = readSteps(file);
    assert.deepEqual(
      steps.map((step) => [step.type, step.id, step.state, step.name]),
      [
        ["tool", "t42", "run", "bash"],
        ["tool", "t42", "done", "bash"],
        ["tool", undefined, undefined, "read"],
        ["tool", undefined, undefined, "write"],
      ],
      "id / 合法 state 要透出；旧行与非法 state 保持缺省；不支持的类型照旧跳过",
    );

    // 回读结果直接进统计：run 只是起点，与终态算一次，不翻倍。
    assert.deepEqual(summarizeSteps(steps), {
      reads: 1,
      writes: 1,
      commands: 1,
      other: 0,
      total: 3,
      failed: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
