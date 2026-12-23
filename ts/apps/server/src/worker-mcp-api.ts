/**
 * 工人 MCP 宿主代理内部 API（2026-12-22 扩容 §3.3 方案 A）。
 *
 * - `GET /api/v1/agent/worker-mcp/tools?runtime=pool|host`：按该档 `worker-tools.json`
 *   的 `mcpServers` 白名单回已加载工具定义（最终名 → serverId / 远程名 / 描述 / schema）。
 * - `POST /api/v1/agent/worker-mcp/call`：按最终名调宿主已连接的 MCP 工具，回执行结果。
 *
 * 鉴权沿用主 app 的 `/api/v1/*` 中间件（失败 403 空体）；仅本机语义。池进程经
 * `WORKER_HOST_URL` + `Authorization: Bearer AGENT_TOKEN` 回调这里；host 同进程路径
 * 直接调 `callWorkerMcpTool`，不过 HTTP。
 */

import type { Hono } from "hono";
import { workerMcpEnabled } from "@lifediary/core/flags";
import {
  callWorkerMcpTool,
  filterWorkerMcpDefs,
  loadMcpTools,
  workerMcpDefinition,
  workerMcpDefinitions,
} from "./mcp-tools.ts";
import { workerToolsPayload } from "./worker-tools.ts";
import { parseWorkerRuntimeParam } from "./worker-persona.ts";

function failureResult(text: string): { output: Array<{ type: "text"; text: string }>; isError: true } {
  return { output: [{ type: "text", text }], isError: true };
}

async function ensureHostMcpLoaded(
  env: NodeJS.ProcessEnv,
  whitelist: readonly string[],
): Promise<void> {
  if (whitelist.length === 0 || !workerMcpEnabled(env)) return;
  // 池进程可能早于主 Harness / host 旧路径启动：白名单非空但宿主还没连过 MCP 时，
  // 在这里按宿主配置懒加载一次（loadMcpTools 对同配置幂等，不会关掉主 Harness 已用的连接）。
  if (workerMcpDefinitions().size > 0) return;
  await loadMcpTools({ env });
}

export function mountWorkerMcpRoutes(app: Hono, env: NodeJS.ProcessEnv = process.env): void {
  app.get("/api/v1/agent/worker-mcp/tools", async (c) => {
    const runtime = parseWorkerRuntimeParam(c.req.query("runtime")) ?? "pool";
    const whitelist = workerToolsPayload(env, runtime).mcpServers;
    await ensureHostMcpLoaded(env, whitelist);
    const defs = filterWorkerMcpDefs([...workerMcpDefinitions().values()], whitelist);
    c.header("cache-control", "no-store");
    return c.json({ ok: true, tools: defs });
  });

  app.post("/api/v1/agent/worker-mcp/call", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      name?: unknown;
      args?: unknown;
      runtime?: unknown;
    } | null;
    const name = typeof body?.name === "string" ? body.name : "";
    const args =
      body?.args && typeof body.args === "object" && !Array.isArray(body.args)
        ? (body.args as Record<string, unknown>)
        : {};
    const runtime =
      parseWorkerRuntimeParam(typeof body?.runtime === "string" ? body.runtime : undefined) ?? "pool";
    if (!workerMcpEnabled(env)) {
      return c.json({ ok: true, result: failureResult("MCP 工具未开启") });
    }
    // 调用也过 server 白名单：不能只靠“工具面没暴露”挡越权调用。
    const whitelist = workerToolsPayload(env, runtime).mcpServers;
    const def = workerMcpDefinition(name);
    if (!def || !whitelist.includes(def.serverId)) {
      return c.json({ ok: true, result: failureResult("MCP 工具不在工人白名单内") });
    }
    const result = await callWorkerMcpTool(name, args);
    return c.json({ ok: true, result });
  });
}