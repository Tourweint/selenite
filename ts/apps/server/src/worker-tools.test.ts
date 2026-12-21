/**
 * native worker 工具面单测（2026-11-17 批4）：临时目录 + env 显式传路径，
 * 不碰真实 .data / 活服务。钉住：默认全开 / 取消名单往返 / 未知工具 400 / 形状 / 装配三态。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";
import {
  WORKER_TOOL_CATALOG,
  installWorkerToolsDispatch,
  mountWorkerToolsRoutes,
  workerToolsDispatchEnabled,
  workerToolsPayload,
} from "./worker-tools.ts";
import {
  setWorkerToolsSource,
  workerAllowedTools,
} from "@lifediary/chancellor/worker-tools-source";

const root = mkdtempSync(join(tmpdir(), "lifediary-worker-tools-"));
const POOL_FILE = join(root, "worker-tools.json");
const HOST_FILE = join(root, "worker-tools-host.json");
const env = { WORKER_TOOLS_PATH: POOL_FILE, WORKER_TOOLS_HOST_PATH: HOST_FILE };

after(() => {
  setWorkerToolsSource(null, "pool");
  setWorkerToolsSource(null, "host");
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* 临时目录留系统清理 */
  }
});

test("目录：canonical 四件，server 不新增工具", () => {
  assert.deepEqual(
    WORKER_TOOL_CATALOG.map((item) => item.name),
    ["read", "write", "edit", "bash"],
  );
});

test("默认（无文件）：全部可用，granted = 全集，dispatch 开，escalate 开", () => {
  const payload = workerToolsPayload(env);
  assert.equal(payload.ok, true);
  assert.equal(payload.runtime, "pool");
  assert.deepEqual(payload.disabled, []);
  assert.deepEqual(payload.granted, ["read", "write", "edit", "bash"]);
  assert.equal(payload.enabled.read, true);
  assert.equal(payload.dispatch, true);
  assert.equal(payload.escalate, true);
});

test("两档分开：host 缺文件 = 全开、不读池文件；响应带 runtime", () => {
  try {
    writeFileSync(POOL_FILE, JSON.stringify({ disabled: ["bash"] }), "utf8");
    rmSync(HOST_FILE, { force: true });
    const pool = workerToolsPayload(env, "pool");
    assert.deepEqual(pool.granted, ["read", "write", "edit"]);
    assert.equal(pool.runtime, "pool");
    const host = workerToolsPayload(env, "host");
    assert.deepEqual(host.disabled, [], "host 缺文件回全开，不读池文件");
    assert.deepEqual(host.granted, ["read", "write", "edit", "bash"]);
    assert.equal(host.runtime, "host");
    writeFileSync(HOST_FILE, JSON.stringify({ disabled: ["read"] }), "utf8");
    assert.deepEqual(workerToolsPayload(env, "host").granted, ["write", "edit", "bash"]);
    assert.deepEqual(workerToolsPayload(env, "pool").granted, ["read", "write", "edit"], "写 host 不影响池");
  } finally {
    rmSync(POOL_FILE, { force: true });
    rmSync(HOST_FILE, { force: true });
  }
});

test("PUT 端点：写取消名单并回读；未知工具 400 带名单；坏 body 400", async () => {
  const app = new Hono();
  // env 注入临时路径：端点必须沿同一个 env 读写，不许碰真实 .data（曾因此误写）
  mountWorkerToolsRoutes(app, env);
  const put = (body: unknown) =>
    app.request("/api/v1/agent/worker-tools", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const ok = await put({ disabled: ["edit", "bash", "edit"] });
  assert.equal(ok.status, 200);
  const okBody = (await ok.json()) as {
    ok: boolean;
    runtime: string;
    disabled: string[];
    granted: string[];
    enabled: Record<string, boolean>;
  };
  assert.equal(okBody.runtime, "pool");
  assert.deepEqual(okBody.disabled, ["edit", "bash"]);
  assert.deepEqual(okBody.granted, ["read", "write"]);
  assert.equal(okBody.enabled.edit, false);

  const unknown = await put({ disabled: ["web_search"] });
  assert.equal(unknown.status, 400);
  const unknownBody = (await unknown.json()) as { unknown?: string[] };
  assert.deepEqual(unknownBody.unknown, ["web_search"]);

  const bad = await put({ disabled: "read" });
  assert.equal(bad.status, 400);
  const badBody = (await bad.json()) as { error?: string };
  assert.equal(badBody.error, "bad_request");

  rmSync(POOL_FILE, { force: true });
});

test("端点 runtime：PUT host 落 host 文件、池不变；非法 runtime 400", async () => {
  rmSync(POOL_FILE, { force: true });
  rmSync(HOST_FILE, { force: true });
  const app = new Hono();
  mountWorkerToolsRoutes(app, env);
  const putHost = await app.request("/api/v1/agent/worker-tools?runtime=host", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ disabled: ["bash"] }),
  });
  assert.equal(putHost.status, 200);
  const body = (await putHost.json()) as { runtime: string; granted: string[] };
  assert.equal(body.runtime, "host");
  assert.deepEqual(body.granted, ["read", "write", "edit"]);
  assert.deepEqual(workerToolsPayload(env, "pool").granted, [
    "read",
    "write",
    "edit",
    "bash",
  ], "写 host 不动池文件");

  const bad = await app.request("/api/v1/agent/worker-tools?runtime=cli");
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { error: string }).error, "bad_request");
  const empty = await app.request("/api/v1/agent/worker-tools?runtime=");
  assert.equal(empty.status, 400);
  rmSync(POOL_FILE, { force: true });
  rmSync(HOST_FILE, { force: true });
});

test("写盘文件坏 JSON → 回落全开，不让配置卡派活", () => {
  const brokenEnv = { WORKER_TOOLS_PATH: join(root, "broken.json") };
  writeFileSync(brokenEnv.WORKER_TOOLS_PATH, "{oops", "utf8");
  const payload = workerToolsPayload(brokenEnv);
  assert.deepEqual(payload.disabled, []);
  assert.deepEqual(payload.granted, ["read", "write", "edit", "bash"]);
  assert.equal(payload.escalate, true, "坏 JSON = 发消息开");
});

test("回滚开关：WORKER_TOOLS_DISPATCH=false → granted 全集 + 来源不推", () => {
  assert.equal(workerToolsDispatchEnabled({}), true);
  assert.equal(workerToolsDispatchEnabled({ WORKER_TOOLS_DISPATCH: "off" }), false);
  const payload = workerToolsPayload({ ...env, WORKER_TOOLS_DISPATCH: "false" });
  assert.deepEqual(payload.granted, ["read", "write", "edit", "bash"]);
  assert.equal(payload.dispatch, false);
});

test("installWorkerToolsDispatch：两档来源都推、每单现读；关 → 两档都 null", () => {
  try {
    writeFileSync(POOL_FILE, JSON.stringify({ disabled: ["edit"] }), "utf8");
    writeFileSync(HOST_FILE, JSON.stringify({ disabled: ["bash"] }), "utf8");
    assert.equal(installWorkerToolsDispatch(env), true);
    assert.deepEqual(workerAllowedTools("pool"), ["read", "write", "bash"]);
    assert.deepEqual(workerAllowedTools("host"), ["read", "write", "edit"]);
    assert.deepEqual(workerAllowedTools(), ["read", "write", "bash"], "缺省 runtime = pool，旧调用不变");
    // 改文件（模拟下一单前用户在界面改了）：来源惰性，现读生效
    writeFileSync(
      env.WORKER_TOOLS_PATH,
      JSON.stringify({ disabled: ["read", "write", "edit", "bash"] }),
      "utf8",
    );
    assert.deepEqual(workerAllowedTools("pool"), [], "全关也如实下发空集");
    assert.equal(installWorkerToolsDispatch({ ...env, WORKER_TOOLS_DISPATCH: "0" }), false);
    assert.equal(workerAllowedTools("pool"), null, "开关关 = 池来源不推，worker 全开");
    assert.equal(workerAllowedTools("host"), null, "开关关 = host 来源也不推");
  } finally {
    setWorkerToolsSource(null, "pool");
    setWorkerToolsSource(null, "host");
    rmSync(POOL_FILE, { force: true });
    rmSync(HOST_FILE, { force: true });
  }
});

// ── 2026-12-17 发消息通道可关（escalate 字段）──────────────────────────────

test("老文件缺 escalate 字段 → 默认 true", () => {
  try {
    writeFileSync(POOL_FILE, JSON.stringify({ disabled: ["bash"] }), "utf8");
    const payload = workerToolsPayload(env);
    assert.deepEqual(payload.granted, ["read", "write", "edit"]);
    assert.equal(payload.escalate, true);
  } finally {
    rmSync(POOL_FILE, { force: true });
  }
});

test("PUT escalate：落盘 + 回读 + host 不受影响；不带 escalate 保留原值；非法值 400", async () => {
  rmSync(POOL_FILE, { force: true });
  rmSync(HOST_FILE, { force: true });
  const app = new Hono();
  mountWorkerToolsRoutes(app, env);
  const put = (body: unknown, runtime?: string) =>
    app.request(`/api/v1/agent/worker-tools${runtime ? `?runtime=${runtime}` : ""}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const off = await put({ disabled: [], escalate: false });
  assert.equal(off.status, 200);
  const offBody = (await off.json()) as { escalate: boolean };
  assert.equal(offBody.escalate, false);
  assert.equal(workerToolsPayload(env).escalate, false);
  assert.deepEqual(JSON.parse(readFileSync(POOL_FILE, "utf8")), {
    disabled: [],
    escalate: false,
  });

  const host = await app.request("/api/v1/agent/worker-tools?runtime=host");
  assert.equal(((await host.json()) as { escalate: boolean }).escalate, true, "写池不影响 host");

  // 不带 escalate：保留原值 false，不会被勾选保存顺手改回 true。
  const keep = await put({ disabled: ["bash"] });
  assert.equal(keep.status, 200);
  assert.equal(((await keep.json()) as { escalate: boolean }).escalate, false);
  assert.deepEqual(JSON.parse(readFileSync(POOL_FILE, "utf8")), {
    disabled: ["bash"],
    escalate: false,
  });

  const on = await put({ disabled: ["bash"], escalate: true });
  assert.equal(((await on.json()) as { escalate: boolean }).escalate, true);

  const hostPut = await put({ disabled: [], escalate: false }, "host");
  assert.equal(((await hostPut.json()) as { escalate: boolean }).escalate, false);
  assert.equal(workerToolsPayload(env, "pool").escalate, true, "写 host 不影响池");
  assert.equal(workerToolsPayload(env, "host").escalate, false);

  for (const bad of ["false", 0, null, []]) {
    const res = await put({ disabled: [], escalate: bad });
    assert.equal(res.status, 400, `escalate=${JSON.stringify(bad)} 应 400`);
    assert.deepEqual(await res.json(), {
      error: "bad_request",
      message: "escalate 必须是布尔值",
    });
  }
  rmSync(POOL_FILE, { force: true });
  rmSync(HOST_FILE, { force: true });
});

test("有效 escalate：WORKER_TOOLS_DISPATCH=false 时存储值不生效；WORKER_ESCALATE_TOOL=false 强制关", () => {
  try {
    writeFileSync(POOL_FILE, JSON.stringify({ disabled: [], escalate: false }), "utf8");
    assert.equal(workerToolsPayload(env).escalate, false);
    const dispatchOff = { ...env, WORKER_TOOLS_DISPATCH: "false" };
    assert.equal(workerToolsPayload(dispatchOff).dispatch, false);
    assert.equal(workerToolsPayload(dispatchOff).escalate, true, "dispatch 关 = 旧全开，存储值不生效");
    assert.equal(
      workerToolsPayload({ ...env, WORKER_ESCALATE_TOOL: "false" }).escalate,
      false,
      "WORKER_ESCALATE_TOOL=false 优先",
    );
    assert.equal(
      workerToolsPayload({ ...env, WORKER_TOOLS_DISPATCH: "false", WORKER_ESCALATE_TOOL: "off" })
        .escalate,
      false,
    );
  } finally {
    rmSync(POOL_FILE, { force: true });
  }
});
