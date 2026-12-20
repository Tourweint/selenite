/**
 * 本机 worker 工具面配置（2026-11-17 通用 worker 配置统一 批4）。
 *
 * 用户在「普通助手」页勾选本机工人能用哪几件工具；落点 `.data/worker-tools.json`
 * （`{disabled: string[]}` 取消名单，路径可用 WORKER_TOOLS_PATH 覆盖）。
 * 目录 = chancellor `worker-tools-source.ts` 的 canonical 四件（read/write/edit/bash），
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
 * 刻意不管：外部 CLI（它们用自己的内置工具，宿主不下发——2026-11-17 用户拍板）；
 * worker 会话（chatKind=worker）的工具面（全量 harness，另一条链路）。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Hono } from "hono";
import { flagEnabled } from "@lifediary/core/flags";
import {
  WORKER_TOOL_NAMES,
  effectiveWorkerTools,
  setWorkerToolsSource,
} from "@lifediary/chancellor/worker-tools-source";
import { workerEscalateToolEnabled } from "@lifediary/chancellor/escalation-payload";
import {
  parseWorkerRuntimeParam,
  type WorkerConfigRuntime,
} from "./worker-persona.ts";

/** 给人看的目录（canonical 的中文名与边界；工具集本身以 chancellor 为准，server 不新增）。 */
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

function readDisabledList(path: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { disabled?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.disabled)) return [];
    const known = new Set<string>(WORKER_TOOL_NAMES);
    return [
      ...new Set(
        parsed.disabled.filter(
          (item): item is string => typeof item === "string" && known.has(item),
        ),
      ),
    ];
  } catch {
    return []; // 文件不存在 / 坏 JSON = 全开，不让配置问题卡派活
  }
}

function writeDisabledList(path: string, disabled: string[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ disabled }, null, "\t")}\n`);
  renameSync(tmp, path);
}

export interface WorkerToolsPayload {
  ok: true;
  /** 这份配置属于哪一档（2026-12-05 双运行时方案 §四）：pool / host。 */
  runtime: WorkerConfigRuntime;
  catalog: ReadonlyArray<{ name: string; label: string; note: string }>;
  disabled: string[];
  /** 每件工具当前是否可用（canonical 全集 × 取消名单）。 */
  enabled: Record<string, boolean>;
  /** 实际会下发给本机池的补集（canonical 序；空数组 = 真零工具）。 */
  granted: string[];
  dispatch: boolean;
  /** 上报通道（escalate，2026-11-21）：不在四件勾选里，恒开（WORKER_ESCALATE_TOOL=false 才关）。 */
  escalate: boolean;
}

export function workerToolsPayload(
  env: NodeJS.ProcessEnv = process.env,
  runtime: WorkerConfigRuntime = "pool",
): WorkerToolsPayload {
  const disabled = readDisabledList(workerToolsPath(env, runtime));
  const granted = effectiveWorkerTools(
    workerToolsDispatchEnabled(env)
      ? WORKER_TOOL_NAMES.filter((name) => !disabled.includes(name))
      : WORKER_TOOL_NAMES,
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
    dispatch: workerToolsDispatchEnabled(env),
    escalate: workerEscalateToolEnabled(env),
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
      WORKER_TOOL_NAMES.filter(
        (name) => !readDisabledList(workerToolsPath(env, runtime)).includes(name),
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
    const body = (await c.req.json().catch(() => null)) as { disabled?: unknown } | null;
    if (!body || !Array.isArray(body.disabled) || body.disabled.some((item) => typeof item !== "string")) {
      return c.json(
        { error: "bad_request", message: "disabled 必须是字符串数组" },
        400,
      );
    }
    const known = new Set<string>(WORKER_TOOL_NAMES);
    const unknown = [...new Set(body.disabled.filter((item) => !known.has(item)))];
    if (unknown.length > 0) {
      return c.json(
        {
          error: "bad_request",
          message: `未知工具：${unknown.join("、")}（本机工人只有 read / write / edit / bash）`,
          unknown,
        },
        400,
      );
    }
    writeDisabledList(workerToolsPath(env, runtime), [...new Set(body.disabled)]);
    c.header("cache-control", "no-store");
    return c.json(workerToolsPayload(env, runtime));
  });
}
