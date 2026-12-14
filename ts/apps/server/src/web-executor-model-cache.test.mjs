import assert from "node:assert/strict";
import { test } from "node:test";

import {
  EXECUTOR_MODEL_CACHE_TTL_MS,
  cacheFresh,
  dedupeModelRows,
  flattenCatalog,
  groupModels,
  localModelEntry,
  mergeModels,
  needsModelProbe,
  nextListEntry,
  normalizeModels,
  sanitizeProbeFailure,
} from "../web/executor-model-cache.js";

test("needsModelProbe：只在必须跑 CLI 清单命令的执行器上为 true", () => {
  assert.equal(needsModelProbe("opencode"), true);
  assert.equal(needsModelProbe("codebuddy"), true);
  assert.equal(needsModelProbe("pool"), false);
  assert.equal(needsModelProbe("host"), false);
  assert.equal(needsModelProbe("qwen"), false);
  assert.equal(needsModelProbe("kimi"), false);
  assert.equal(needsModelProbe("minimax"), false);
  assert.equal(needsModelProbe("amp"), false);
  assert.equal(needsModelProbe({ id: "my-cli", origin: "custom", custom: { models: [] } }), false);
});

test("localModelEntry：ACP 只给 hint，不伪造模型；自定义给定义里的候选", () => {
  const acp = localModelEntry({ id: "qwen", modelHint: "ACP 模式：模型跟随 settings.json" }, {
    model: "qwen3-coder",
  });
  assert.equal(acp.models.length, 0);
  assert.match(acp.message, /ACP 模式/);
  assert.match(acp.message, /不生效/);

  const custom = localModelEntry(
    { id: "my-cli", origin: "custom", custom: { models: ["a", "a", "b"] } },
    {},
  );
  assert.deepEqual(custom.models.map((model) => model.id), ["a", "b"]);
});

test("normalizeModels / mergeModels：去空、去重、保序", () => {
  assert.deepEqual(normalizeModels(["b", "", { id: "a" }, "b", { id: "a" }]), [
    { id: "b" },
    { id: "a" },
  ]);
  assert.deepEqual(mergeModels(["b", "a"], ["a", "c"]).map((model) => model.id), [
    "b",
    "a",
    "c",
  ]);
});

test("nextListEntry：成功去重；失败保留上次成功清单", () => {
  const previous = { models: [{ id: "old" }], message: "ok", at: 1 };
  const success = nextListEntry({
    ok: true,
    models: ["new", "new"],
    message: "取到 1 个",
    cached: previous,
    now: 100,
  });
  assert.deepEqual(success, { at: 100, models: [{ id: "new" }], message: "取到 1 个" });

  const failure = nextListEntry({
    ok: false,
    models: [],
    message: "检测太频繁，3 秒后再试",
    status: 429,
    cached: previous,
    now: 200,
  });
  assert.deepEqual(failure.models, [{ id: "old" }]);
  assert.equal(failure.message, "暂时取不到新清单，显示的是上次缓存");
  assert.equal(failure.failed, true);

  const empty = nextListEntry({
    ok: true,
    models: [],
    message: "这个 CLI 没有返回模型清单",
    cached: previous,
    now: 300,
  });
  assert.deepEqual(empty.models, [{ id: "old" }]);
  assert.equal(empty.message, "这次没取到新清单，显示的是上次缓存");
  assert.equal(empty.failed, true);
});

test("nextListEntry：没有旧清单时保留服务端分类文案，429 收敛为先用默认", () => {
  const notInstalled = nextListEntry({
    ok: false,
    models: [],
    message: "CLI 未安装或路径不对。",
    status: 200,
    cached: null,
    now: 1,
  });
  assert.equal(notInstalled.models.length, 0);
  assert.equal(notInstalled.message, "CLI 未安装或路径不对。");

  assert.equal(
    sanitizeProbeFailure({ message: "rate limit exceeded" }),
    "暂时取不到模型，先用默认",
  );
  assert.equal(
    sanitizeProbeFailure({ message: "检测太频繁，3 秒后再试" }),
    "暂时取不到模型，先用默认",
  );
});

test("dedupeModelRows：保留目录行的 provider / key 字段", () => {
  const rows = dedupeModelRows([
    { id: "m1", providerId: "p1", hasKey: true },
    "m1",
    { id: "m2", providerId: "p1", hasKey: false },
  ]);
  assert.deepEqual(rows, [
    { id: "m1", providerId: "p1", hasKey: true },
    { id: "m2", providerId: "p1", hasKey: false },
  ]);
});

test("cacheFresh：TTL 内新鲜，过期 / 坏 at 不新鲜", () => {
  assert.equal(cacheFresh({ at: 1000 }, 1000 + EXECUTOR_MODEL_CACHE_TTL_MS - 1), true);
  assert.equal(cacheFresh({ at: 1000 }, 1000 + EXECUTOR_MODEL_CACHE_TTL_MS), false);
  assert.equal(cacheFresh({ at: "x" }, 1000), false);
  assert.equal(cacheFresh(null, 1000), false);
});

test("flattenCatalog / groupModels：按供应商分组并在组内去重", () => {
  const rows = flattenCatalog({
    providers: [
      {
        id: "p1",
        name: "供应商一",
        hasKey: true,
        models: [{ id: "m1", thinkingLevels: ["off", "high"] }, "m1", "m2"],
      },
      { id: "p2", name: "供应商二", hasKey: false, models: ["m2", "m3"] },
    ],
  });
  assert.deepEqual(rows.map((row) => `${row.providerId}/${row.id}`), [
    "p1/m1",
    "p1/m2",
    "p2/m2",
    "p2/m3",
  ]);
  assert.deepEqual(rows[0].thinkingLevels, ["off", "high"]);
  assert.equal(rows[2].hasKey, false);

  const groups = groupModels(rows);
  assert.deepEqual(groups.map((group) => group.providerId), ["p1", "p2"]);
  assert.deepEqual(groups[0].models.map((model) => model.id), ["m1", "m2"]);
});
