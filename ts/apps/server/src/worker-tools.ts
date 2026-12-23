/**
 * 本机 worker 工具面配置（2026-11-17 通用 worker 配置统一 批4）。
 *
 * 用户在「普通助手」页勾选本机工人能用哪几件工具；落点 `.data/worker-tools.json`
 * （`{disabled: string[], mcpServers: string[]}` 取消名单 + MCP server 白名单，路径可用
 * WORKER_TOOLS_PATH 覆盖）。目录 = chancellor `worker-tools-source.ts` 的可勾选工具，
 * 目录在 chancellor、labels 在这边——server 不 guess 工具集，只给人话名字。
 * 语义照抄执事工具勾选：存**取消名单**，未来给 worker 加新工具默认可见。
 *
 * 装配（`installWorkerToolsDispatch`，index.ts 启动调一次）：把池与宿主内两档的
 * 「取消名单的补集」分别推给 chancellor 注入口，每张单现读文件，改完**下一单**生效。
 * 回滚：`WORKER_TOOLS_DISPATCH=false/0/off` → 两档都不推来源 = 全开（旧行为）。
 *
 * 2026-12-05 双运行时方案 §三：host 落点 `.data/worker-tools-host.json`
 * （`WORKER_TOOLS_HOST_PATH`），缺文件 / 坏 JSON = 全开，**不读池文件**；池落点不变。
 *
 * 2026-12-22 扩容：可勾选面加入只读探索（ls/glob/grep）、技能（skill）、联网搜索
 * （web_search）；MCP 工具不进勾选，单独存 `mcpServers`（白名单，默认空）。
 *
 * 刻意不管：外部 CLI（它们用自己的内置工具，宿主不下发——2026-11-17 用户拍板）；
 * worker 会话（chatKind=worker）的工具面（全量 harness，另一条链路）。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Hono } from "hono";
import { flagEnabled } from "@lifediary/core/flags";
import {
  WORKER_TOOL_NAMES,
  WORKER_CHECKABLE_TOOL_NAMES,
  effectiveWorkerTools,
  setWorkerToolsSource,
} from "@lifediary/chancellor/worker-tools-source";
import { MCP_SERVER_ID_PATTERN } from "./mcp-config.ts";
import { workerEscalateToolEnabled } from "@lifediary/chancellor/escalation-payload";
import {
  parseWorkerRuntimeParam,
  type WorkerConfigRuntime,
} from "./worker-persona.ts";

/** 给人看的目录（工具中文名与边界；工具集本身以 chancellor 为准，server 不新增）。 */
export const WORKER_TOOL_CATALOG: ReadonlyArray<{
  name: string;
  label: string;
  note: string;
}> = [
  {
    name: "read",
    label: "读文件",
    note: "看任务材料与项目文件；关了工人基本干不了活",
  },
  {
    name: "write",
    label: "写文件",
    note: "REPORT.md 与产物落盘靠它；关了交付契约走 bash 也能凑合",
  },
  {
    name: "edit",
    label: "改文件",
    note: "精准修改项目里已有的文件；纯新建产物的活用不上",
  },
  {
    name: "bash",
    label: "跑命令",
    note: "构建 / 测试 / 查询都靠它",
  },
  {
    name: "ls",
    label: "列目录",
    note: "只读：看本票目录下有哪些文件和子目录",
  },
  {
    name: "glob",
    label: "找文件",
    note: "只读：按通配名在本票目录里找文件",
  },
  {
    name: "grep",
    label: "搜内容",
    note: "只读：按正则在本票目录里搜文本",
  },
  {
    name: "skill",
    label: "查技能",
    note: "按技能名取手册全文；只能用本票冻结索引里的技能",
  },
  {
    name: "web_search",
    label: "联网搜索",
    note: "查公开网络信息；结果只作参考",
  },
];

export function workerToolsPath(
  env: NodeJS.ProcessEnv = process.env,
  runtime: WorkerConfigRuntime = "pool",
): string {
  if (runtime === "host") {
    return env.WORKER_TOOLS_HOST_PATH?.trim() || ".data/worker-tools-host.json";
  }
  return env.WORKER_TOOLS_PATH?.trim() || ".data/worker-tools.json";
}

/** 缺省 = 开；false / 0 / off（大小写不敏感）→ 关（不推来源 = 全开）。 */
export function workerToolsDispatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagEnabled("WORKER_TOOLS_DISPATCH", env);
}

interface WorkerToolsState {
  disabled: string[];
  escalate: boolean;
  mcpServers: string[];
}

function readWorkerToolsState(path: string): WorkerToolsState {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      disabled?: unknown;
      escalate?: unknown;
      mcpServers?: unknown;
    };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { disabled: [], escalate: true, mcpServers: [] };
    }
    const known = new Set<string>(WORKER_CHECKABLE_TOOL_NAMES);
    const disabled = Array.isArray(parsed.disabled)
      ? [
          ...new Set(
            parsed.disabled.filter(
              (item): item is string => typeof item === "string" && known.has(item),
            ),
          ),
        ]
      : [];
    // MCP server 白名单（2026-12-22 扩容）：不在勾选里，单独存；只认合法 server id。
    const mcpServers = Array.isArray(parsed.mcpServers)
      ? [
          ...new Set(
            parsed.mcpServers.filter(
              (item): item is string =>
                typeof item === "string" && MCP_SERVER_ID_PATTERN.test(item),
            ),
          ),
        ]
      : [];
    // 缺字段 / 非布尔一律当 true（老文件 `{disabled:[...]}` 照旧全开）。
    return { disabled, escalate: parsed.escalate !== false, mcpServers };
  } catch {
    return { disabled: [], escalate: true, mcpServers: [] }; // 文件不存在 / 坏 JSON = 全开 + 发消息开
  }
}

function writeWorkerToolsState(path: string, state: WorkerToolsState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    `${JSON.stringify(
      { disabled: state.disabled, escalate: state.escalate, mcpServers: state.mcpServers },
      null,
      "\t",
    )}\n`,
  );
  renameSync(tmp, path);
}

/**
 * 发消息通道（escalate / reply）的有效开关（2026-12-17 发消息可关）：
 * - `WORKER_ESCALATE_TOOL=false/0/off` → 全局关（最高优先）；
 * - `WORKER_TOOLS_DISPATCH=false` → 旧全开行为，存储的 escalate 不生效；
 * - 否则看该档 worker-tools 文件的 escalate 字段（缺省 / 缺文件 = true）。
 */
function effectiveEscalate(
  env: NodeJS.ProcessEnv,
  dispatch: boolean,
  state: { escalate: boolean },
): boolean {
  if (!workerEscalateToolEnabled(env)) return false;
  if (!dispatch) return true;
  return state.escalate;
}

export interface WorkerToolsPayload {
  ok: true;
  /** 这份配置属于哪一档（2026-12-05 双运行时方案 §四）：pool / host。 */
  runtime: WorkerConfigRuntime;
  catalog: ReadonlyArray<{ name: string; label: string; note: string }>;
  disabled: string[];
  /** 每件工具当前是否可用（可勾选全集 × 取消名单）。 */
  enabled: Record<string, boolean>;
  /** 实际会下发给本机池的补集（可勾选序；空数组 = 真零工具）。 */
  granted: string[];
  dispatch: boolean;
  /**
   * 发消息通道（escalate / reply）的有效开关（2026-12-17 可关）：
   * `WORKER_ESCALATE_TOOL && (!WORKER_TOOLS_DISPATCH || 存储的 escalate !== false)`。
   * 不在勾选里；关掉时注入侧会把 escalate/reply 从任务工具面剔除。
   */
  escalate: boolean;
  /** 开放给工人的 MCP server id 白名单（2026-12-22 扩容）；默认空 = 不挂 MCP 工具。 */
  mcpServers: string[];
}

export function workerToolsPayload(
  env: NodeJS.ProcessEnv = process.env,
  runtime: WorkerConfigRuntime = "pool",
): WorkerToolsPayload {
  const state = readWorkerToolsState(workerToolsPath(env, runtime));
  const disabled = state.disabled;
  const dispatch = workerToolsDispatchEnabled(env);
  const granted = effectiveWorkerTools(
    dispatch
      ? WORKER_CHECKABLE_TOOL_NAMES.filter((name) => !disabled.includes(name))
      : WORKER_CHECKABLE_TOOL_NAMES,
  );
  return {
    ok: true,
    runtime,
    catalog: WORKER_TOOL_CATALOG,
    disabled,
    enabled: Object.fromEntries(
      WORKER_TOOL_CATALOG.map((item) => [item.name, !disabled.includes(item.name)]),
    ),
    granted: [...granted],
    dispatch,
    escalate: effectiveEscalate(env, dispatch, state),
    mcpServers: state.mcpServers,
  };
}

/**
 * 进程启动装配一次（index.ts 紧随 installWorkerPersonaDispatch）：
 * 把两档（池 / 宿主内）的取消名单补集分别推给 chancellor；每张单现读文件，改完下一单生效。
 * 开关关着 = 两档来源都不推（全开，旧行为）。
 */
export function installWorkerToolsDispatch(env: NodeJS.ProcessEnv = process.env): boolean {
  const enabled = workerToolsDispatchEnabled(env);
  const sourceOf =
    (runtime: WorkerConfigRuntime) =>
      (): string[] =>
        WORKER_CHECKABLE_TOOL_NAMES.filter(
          (name) => !readWorkerToolsState(workerToolsPath(env, runtime)).disabled.includes(name),
        );
  setWorkerToolsSource(enabled ? sourceOf("pool") : null, "pool");
  setWorkerToolsSource(enabled ? sourceOf("host") : null, "host");
  return enabled;
}

/** GET / PUT 挂载（worker-persona 同款）；鉴权沿用主 app 的 /api/v1/* 中间件。
 *  `?runtime=pool|host` 缺省 pool、非法 400；env 可注入（单测换临时路径），缺省 process.env。 */
export function mountWorkerToolsRoutes(app: Hono, env: NodeJS.ProcessEnv = process.env): void {
  app.get("/api/v1/agent/worker-tools", (c) => {
    const runtime = parseWorkerRuntimeParam(c.req.query("runtime"));
    if (!runtime) {
      return c.json({ error: "bad_request", message: "runtime 只能是 pool / host" }, 400);
    }
    c.header("cache-control", "no-store");
    return c.json(workerToolsPayload(env, runtime));
  });
  app.put("/api/v1/agent/worker-tools", async (c) => {
    const runtime = parseWorkerRuntimeParam(c.req.query("runtime"));
    if (!runtime) {
      return c.json({ error: "bad_request", message: "runtime 只能是 pool / host" }, 400);
    }
    const body = (await c.req.json().catch(() => null)) as {
      disabled?: unknown;
      escalate?: unknown;
      mcpServers?: unknown;
    } | null;
    if (!body || !Array.isArray(body.disabled) || body.disabled.some((item) => typeof item !== "string")) {
      return c.json(
        { error: "bad_request", message: "disabled 必须是字符串数组" },
        400,
      );
    }
    if (body.escalate !== undefined && typeof body.escalate !== "boolean") {
      return c.json(
        { error: "bad_request", message: "escalate 必须是布尔值" },
        400,
      );
    }
    if (body.mcpServers !== undefined) {
      if (!Array.isArray(body.mcpServers) || body.mcpServers.some((item) => typeof item !== "string")) {
        return c.json(
          { error: "bad_request", message: "mcpServers 必须是字符串数组" },
          400,
        );
      }
      const bad = body.mcpServers.filter((item) => !MCP_SERVER_ID_PATTERN.test(item));
      if (bad.length > 0) {
        return c.json(
          { error: "bad_request", message: `非法 MCP server id：${bad.join("、")}`, unknown: bad },
          400,
        );
      }
    }
    const known = new Set<string>(WORKER_CHECKABLE_TOOL_NAMES);
    const unknown = [...new Set(body.disabled.filter((item) => !known.has(item)))];
    if (unknown.length > 0) {
      return c.json(
        {
          error: "bad_request",
          message: `未知工具：${unknown.join("、")}`,
          unknown,
        },
        400,
      );
    }
    const path = workerToolsPath(env, runtime);
    const state = readWorkerToolsState(path);
    writeWorkerToolsState(path, {
      disabled: [...new Set(body.disabled as string[])],
      // 不带 escalate = 保留原值（缺省 true）；PUT 只改勾选不会顺手重开发消息。
      escalate: body.escalate === undefined ? state.escalate : (body.escalate as boolean),
      mcpServers: [...new Set((body.mcpServers as string[] | undefined) ?? state.mcpServers)],
    });
    c.header("cache-control", "no-store");
    return c.json(workerToolsPayload(env, runtime));
  });
}
