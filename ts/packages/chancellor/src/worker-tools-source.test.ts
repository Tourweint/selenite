/**
 * 本机 worker 工具面单测（2026-11-17 批4）：canonical 边界 / 交集收敛 / 注入三态。
 * worker-main 不能 import（模块顶层就跑 parseArgs + main），纯逻辑全收在 worker-tools-source.ts。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  WORKER_TOOL_NAMES,
  effectiveWorkerTools,
  setWorkerToolsSource,
  workerAllowedTools,
} from "./worker-tools-source.ts";

test("canonical 四件：read / write / edit / bash", () => {
  assert.deepEqual([...WORKER_TOOL_NAMES], ["read", "write", "edit", "bash"]);
});

test("effectiveWorkerTools：只认 canonical、去重、保序；乱值筛空就是真零", () => {
  assert.deepEqual(effectiveWorkerTools(["write", "read"]), ["read", "write"]);
  assert.deepEqual(effectiveWorkerTools(["bash", "bash", "edit"]), ["edit", "bash"]);
  assert.deepEqual(effectiveWorkerTools(["web_search", "delegate"]), ["web_search"], "扩展工具放行；delegate 仍筛掉");
  assert.deepEqual(effectiveWorkerTools([]), [], "空数组 = 真零工具，不回退全开");
  assert.deepEqual(effectiveWorkerTools(null), []);
  assert.deepEqual(effectiveWorkerTools(undefined), []);
  assert.deepEqual(
    effectiveWorkerTools("read,write" as unknown as readonly string[]),
    [],
    "非数组一律零（类型坏了不给工具）",
  );
});

test("未注入来源 → null（全开，旧行为）", () => {
  setWorkerToolsSource(null, "pool");
  setWorkerToolsSource(null, "host");
  assert.equal(workerAllowedTools(), null);
  assert.equal(workerAllowedTools("host"), null);
});

test("注入取消名单补集：原样交回；空集 = 真零工具；来源抛错按未注入", () => {
  try {
    setWorkerToolsSource(() => ["read", "write"]);
    assert.deepEqual(workerAllowedTools(), ["read", "write"]);
    // 显式全关：宿主真的勾成零工具 → 空数组（池据此下发零工具，不静默回退）
    setWorkerToolsSource(() => []);
    assert.deepEqual(workerAllowedTools(), []);
    // 来源抛错 = 当没装配，全开
    setWorkerToolsSource(() => {
      throw new Error("宿主配置炸了");
    });
    assert.equal(workerAllowedTools(), null);
  } finally {
    setWorkerToolsSource(null, "pool");
  }
});

// ── 2026-12-05 双运行时方案 §五：两档来源分开，host 不读池票下发的 env ──

test("两档来源互不影响；缺省 runtime = pool；旧单参数调用仍生效", () => {
  try {
    setWorkerToolsSource(() => ["read"], "pool");
    setWorkerToolsSource(() => ["bash"], "host");
    assert.deepEqual(workerAllowedTools("pool"), ["read"]);
    assert.deepEqual(workerAllowedTools("host"), ["bash"]);
    assert.deepEqual(workerAllowedTools(), ["read"], "不传 runtime 走 pool");
    setWorkerToolsSource(null, "host");
    assert.equal(workerAllowedTools("host"), null, "host 未装配 = 全开");
    assert.deepEqual(workerAllowedTools("pool"), ["read"], "清 host 不影响 pool");
  } finally {
    setWorkerToolsSource(null, "pool");
    setWorkerToolsSource(null, "host");
  }
});

test("host 不读 CHANCELLOR_WORKER_TOOLS（那是池票随进程继承的名单）", () => {
  const env = { CHANCELLOR_WORKER_TOOLS: "read,write" };
  setWorkerToolsSource(null, "pool");
  setWorkerToolsSource(null, "host");
  assert.deepEqual(workerAllowedTools("pool", env), ["read", "write"]);
  assert.equal(workerAllowedTools("host", env), null, "host 未装配就是全开，不继承池名单");
});
