import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";

import { mountWorkerMcpRoutes } from "./worker-mcp-api.ts";
import {
  clearWorkerMcpDefinitions,
  seedWorkerMcpDefsForTests,
  type WorkerMcpToolDef,
} from "./mcp-tools.ts";

/**
 * 工人 MCP 宿主内部 API（2026-12-22 方案 A）：白名单过滤 + 调用回失败结果。
 * 鉴权 403 空体由主 app 的 /api/v1/* 中间件负责（既有 auth 测试覆盖），这里不重复。
 */

const ROOT = mkdtempSync(join(tmpdir(), "worker-mcp-api-"));
const POOLS_FILE = join(ROOT, "worker-tools.json");
const HOST_FILE = join(ROOT, "worker-tools-host.json");

after(() => {
  clearWorkerMcpDefinitions();
  try {
    rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* 临时目录留系统清理 */
  }
});

const DEFS: WorkerMcpToolDef[] = [
  {
    name: "mcp__notes__search",
    serverId: "notes",
    remoteName: "search",
    description: "搜笔记",
    parameters: { type: "object" },
  },
  {
    name: "mcp__files__read",
    serverId: "files",
    remoteName: "read",
    description: "读文件",
    parameters: { type: "object" },
  },
];

interface ToolsBody {
  ok: boolean;
  tools: WorkerMcpToolDef[];
}

interface CallBody {
  ok: boolean;
  result: { isError?: boolean };
}

function writeTools(file: string, mcpServers: string[]): void {
  writeFileSync(file, JSON.stringify({ disabled: [], escalate: true, mcpServers }), "utf8");
}

function makeApp(env: NodeJS.ProcessEnv): Hono {
  const app = new Hono();
  mountWorkerMcpRoutes(app, env);
  return app;
}

test("GET tools：按档白名单过滤，未在白名单的 server 不下发", async () => {
  writeTools(POOLS_FILE, ["notes"]);
  writeTools(HOST_FILE, ["files"]);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKER_TOOLS_PATH: POOLS_FILE,
    WORKER_TOOLS_HOST_PATH: HOST_FILE,
  };
  seedWorkerMcpDefsForTests(DEFS);
  const app = makeApp(env);

  const poolRes = await app.request("/api/v1/agent/worker-mcp/tools?runtime=pool");
  const poolBody = (await poolRes.json()) as ToolsBody;
  assert.equal(poolRes.status, 200);
  assert.deepEqual(
    poolBody.tools.map((def) => def.serverId),
    ["notes"],
  );

  const hostRes = await app.request("/api/v1/agent/worker-mcp/tools?runtime=host");
  const hostBody = (await hostRes.json()) as ToolsBody;
  assert.deepEqual(
    hostBody.tools.map((def) => def.serverId),
    ["files"],
  );
});

test("GET tools：白名单空 = 一个都不下发", async () => {
  writeTools(POOLS_FILE, []);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKER_TOOLS_PATH: POOLS_FILE,
  };
  seedWorkerMcpDefsForTests(DEFS);
  const app = makeApp(env);
  const res = await app.request("/api/v1/agent/worker-mcp/tools?runtime=pool");
  const body = (await res.json()) as ToolsBody;
  assert.deepEqual(body.tools, []);
});

test("POST call：白名单外 / 未注册 / 连接不可用回失败结果，不抛；body 缺 args 按空对象", async () => {
	writeTools(POOLS_FILE, ["notes"]);
  const env: NodeJS.ProcessEnv = { ...process.env, WORKER_TOOLS_PATH: POOLS_FILE };
  seedWorkerMcpDefsForTests(DEFS);
  const app = makeApp(env);

  const res = await app.request("/api/v1/agent/worker-mcp/call", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "mcp__notes__search", args: { q: "x" } }),
  });
  const body = (await res.json()) as CallBody;
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.result.isError, true, "无宿主连接 → 失败结果");

  // 白名单只有 notes：直接调 files 的已注册工具也必须被拒（不能只靠工具面没暴露）。
  const outOfList = await app.request("/api/v1/agent/worker-mcp/call", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "mcp__files__read", runtime: "pool" }),
  });
  const outBody = (await outOfList.json()) as {
    ok: boolean;
    result: { isError?: boolean; output?: Array<{ text?: string }> };
  };
  assert.equal(outBody.result.isError, true);
  assert.ok(outBody.result.output?.some((block) => block.text?.includes("白名单")), "应明确回白名单拒绝");

  const missing = await app.request("/api/v1/agent/worker-mcp/call", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "mcp__nope__x" }),
  });
  const missingBody = (await missing.json()) as CallBody;
  assert.equal(missingBody.result.isError, true);
});
