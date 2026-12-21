/**
 * 执行器设置端点（2026-11-16 多 CLI 打手适配；2026-12-05 可插拔执行器）。
 *
 * GET    /api/v1/agent/executor              当前执行器 + 已加载状态 + 控件元数据
 * PUT    /api/v1/agent/executor              写 `.data/executor.json`（原子替换）；`EXECUTOR_CONFIG=false` 时 400
 * POST   /api/v1/agent/executor/load         把内置 / 自定义条目加入 loaded（bin 可选）
 * POST   /api/v1/agent/executor/unload       从 loaded 移除；默认是它则回落 pool
 * POST   /api/v1/agent/executor/custom       创建自定义 CLI（自动加载）
 * PUT    /api/v1/agent/executor/custom/:id   更新定义（id 不可改）
 * DELETE /api/v1/agent/executor/custom/:id   删除定义 + loaded + profile
 * POST   /api/v1/agent/executor/custom/test  草稿自检：解析 command 并跑 doctorArgs，不写配置
 * POST   /api/v1/agent/executor/probe        模型清单 / 一次极小真调（显式人工点击，可能耗少量额度）
 * POST   /api/v1/agent/executor/doctor       本机 CLI 体检：逐档跑一次 --version（只读，不写配置）
 *
 * 权限：挂在 `/api/v1/*` 鉴权后面，与其它设置同权（不做更细的分级）。
 * 校验：已知 / 已加载、权限三值、模型 / 路径串长度；非法值 400 带说明，不静默改。
 * 开关：EXECUTOR_PLUGINS=false 时 load/unload 400；EXECUTOR_CUSTOM=false 时 custom 写端点 400。
 */

import { Hono } from "hono";
import { resolveCliLauncher, resolveExecutable } from "@lifediary/chancellor/employee/cli";
import {
  EXECUTOR_KINDS,
  executorConfigEnabled,
  executorCustomEnabled,
  executorPluginsEnabled,
  executorView,
  isKnownExecutorId,
  parseExecutorInput,
  readExecutorConfig,
  writeExecutorConfig,
  writeExecutorConfigFull,
  type SelectableExecutorKind,
} from "./executor-config.ts";
import {
  parseCustomExecutorInput,
  withCustomExecutor,
  withLoadedExecutor,
  withUpdatedCustomExecutor,
  withoutCustomExecutor,
  withoutLoadedExecutor,
} from "./custom-executor.ts";
import { inspectLocalClis, runVersion } from "./executor-doctor.ts";
import { probeExecutor, probeNeedsThrottle } from "./executor-probe.ts";
import { flagEnabled, setFlag, workerRuntimeAllows } from "@lifediary/core/flags";

/** 检测按钮的简单节流：同一个进程 3 秒内只跑一次，避免连点起一堆 CLI。 */
let lastProbeAt = 0;
/** 体检一次会并发起多个短进程（内置 CLI + 自定义），同样按 3 秒节流。 */
let lastDoctorAt = 0;

/** 自定义执行器自检超时：只跑 --version 这类短命令。 */
const CUSTOM_TEST_TIMEOUT_MS = 5_000;

/** 回滚开关：`EXECUTOR_PROBE=false/0/off` 时检测端点返回 400，不 spawn 任何 CLI。 */
function probeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagEnabled("EXECUTOR_PROBE", env);
}

/** 回滚开关：`EXECUTOR_DOCTOR=false/0/off` 时体检端点返回 400。 */
function doctorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagEnabled("EXECUTOR_DOCTOR", env);
}

/** 落盘类端点共用的前置：整层设置关闭时与 PUT 同一句文案。 */
function configDisabledMessage(): string {
  return "派活设置已关闭（EXECUTOR_CONFIG=false），当前值由 .env 决定";
}

function pluginsDisabledMessage(): string {
  return "执行器插件已关闭（EXECUTOR_PLUGINS=false），回到静态清单";
}

function customDisabledMessage(): string {
  return "自定义执行器已关闭（EXECUTOR_CUSTOM=false）";
}

async function readJsonObject(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  return (await c.req.json().catch(() => null)) as unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 运行时 / 部署形态不能通过 load / unload 改。 */
function isFixedExecutorId(id: string): boolean {
  return id === "pool" || id === "host" || id === "phone" || id === "mcp";
}

function reservedIdsOf(existing: readonly { id: string }[]): string[] {
  return [...EXECUTOR_KINDS, ...existing.map((item) => item.id)];
}

function firstOutputLine(text: string): string {
  return (
    text
      .replace(/\r/g, "")
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

export function mountExecutorApi(app: Hono): void {
  app.get("/api/v1/agent/executor", (c) => c.json(executorView()));

  app.put("/api/v1/agent/executor", async (c) => {
    if (!executorConfigEnabled()) {
      return c.json({ message: configDisabledMessage() }, 400);
    }
    const body = await readJsonObject(c);
    // 2026-12-05 双运行时方案 §七：默认派给谁选中 host、而 WORKER_RUNTIME 还不允许时，
    // 服务端先按现有规则校验其余字段，通过后写 WORKER_RUNTIME=both，再写 executor。
    // `off` 时选 host 会重开派活（写 both），这是已拍板行为；前端 toast 负责说明。
    const raw = asRecord(body);
    const wantsHost =
      typeof raw?.employee === "string" && raw.employee.trim().toLowerCase() === "host";
    const needsBoth = wantsHost && !workerRuntimeAllows("host");
    const parsed = parseExecutorInput(body, readExecutorConfig(), process.env, {
      allowHostWithoutRuntime: needsBoth,
    });
    if (!parsed.ok) return c.json({ message: parsed.message }, 400);

    if (needsBoth) {
      let flagError: string | null = null;
      try {
        const result = setFlag("WORKER_RUNTIME", "both");
        if (!result.ok) flagError = result.message;
      } catch (error) {
        flagError = error instanceof Error ? error.message : "派活运行时没存成";
      }
      // 开关写失败：两者都不动（executor 还没写）。
      if (flagError !== null) return c.json({ message: flagError }, 400);
    }

    try {
      writeExecutorConfig(parsed.value);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "执行器配置没存成";
      // 开关已写成功：保留 both（池仍可用），如实说明 executor 没存。
      return c.json(
        needsBoth
          ? { message, restartRequired: true, runtimeChanged: "both" }
          : { message },
        400,
      );
    }
    return c.json(
      needsBoth
        ? { ...executorView(), restartRequired: true, runtimeChanged: "both" }
        : executorView(),
    );
  });

  /**
   * 加载（2026-12-05）：只认内置 CLI 或已存在的自定义 id；`bin` 有值则写进 profile。
   * Qoder 扫不到路径也允许加载（卡片会提示「未检测到」），派单时明确失败。
   */
  app.post("/api/v1/agent/executor/load", async (c) => {
    if (!executorPluginsEnabled()) {
      return c.json({ message: pluginsDisabledMessage() }, 400);
    }
    if (!executorConfigEnabled()) {
      return c.json({ message: configDisabledMessage() }, 400);
    }
    const body = asRecord(await readJsonObject(c));
    if (!body) return c.json({ message: "请求体必须是对象" }, 400);
    const id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
    if (!id) return c.json({ message: "id 不能为空" }, 400);
    if (isFixedExecutorId(id)) {
      return c.json({ message: `${id} 是运行时或部署形态，不能加载` }, 400);
    }
    const config = readExecutorConfig();
    if (!isKnownExecutorId(id, process.env, config)) {
      return c.json({ message: `未知执行器 ${id}` }, 400);
    }
    if (!executorCustomEnabled() && config.custom.some((def) => def.id === id)) {
      return c.json({ message: customDisabledMessage() }, 400);
    }
    let bin: string | undefined;
    if (body.bin !== undefined) {
      if (typeof body.bin !== "string") {
        return c.json({ message: "bin 必须是字符串" }, 400);
      }
      bin = body.bin.trim();
      if (bin.length > 512) {
        return c.json({ message: "bin 太长（≤512 字符）" }, 400);
      }
      if (bin.includes("\u0000")) {
        return c.json({ message: "bin 不能包含 NUL" }, 400);
      }
      if (!bin) bin = undefined;
    }
    try {
      writeExecutorConfigFull(withLoadedExecutor(config, id, bin));
    } catch (error) {
      return c.json(
        { message: error instanceof Error ? error.message : "执行器配置没存成" },
        400,
      );
    }
    return c.json(executorView());
  });

  /** 卸载：只改 loaded（profile 保留）；默认是它则回 pool。 */
  app.post("/api/v1/agent/executor/unload", async (c) => {
    if (!executorPluginsEnabled()) {
      return c.json({ message: pluginsDisabledMessage() }, 400);
    }
    if (!executorConfigEnabled()) {
      return c.json({ message: configDisabledMessage() }, 400);
    }
    const body = asRecord(await readJsonObject(c));
    if (!body) return c.json({ message: "请求体必须是对象" }, 400);
    const id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
    if (!id) return c.json({ message: "id 不能为空" }, 400);
    if (isFixedExecutorId(id)) {
      return c.json({ message: `${id} 是运行时或部署形态，不能卸载` }, 400);
    }
    const config = readExecutorConfig();
    if (!isKnownExecutorId(id, process.env, config)) {
      return c.json({ message: `未知执行器 ${id}` }, 400);
    }
    try {
      writeExecutorConfigFull(withoutLoadedExecutor(config, id));
    } catch (error) {
      return c.json(
        { message: error instanceof Error ? error.message : "执行器配置没存成" },
        400,
      );
    }
    return c.json(executorView());
  });

  /** 创建自定义执行器：校验 + 生成 id（label slug，冲突加 -2）+ 自动加载。 */
  app.post("/api/v1/agent/executor/custom", async (c) => {
    if (!executorCustomEnabled()) {
      return c.json({ message: customDisabledMessage() }, 400);
    }
    if (!executorConfigEnabled()) {
      return c.json({ message: configDisabledMessage() }, 400);
    }
    const body = await readJsonObject(c);
    const config = readExecutorConfig();
    const parsed = parseCustomExecutorInput(body, {
      reservedIds: reservedIdsOf(config.custom),
    });
    if (!parsed.ok) return c.json({ message: parsed.message }, 400);
    try {
      writeExecutorConfigFull(withCustomExecutor(config, parsed.value));
    } catch (error) {
      return c.json(
        { message: error instanceof Error ? error.message : "执行器配置没存成" },
        400,
      );
    }
    return c.json(executorView());
  });

  /** 更新自定义定义：id 由 URL 固定；loaded / profile 原样保留。 */
  app.put("/api/v1/agent/executor/custom/:id", async (c) => {
    if (!executorCustomEnabled()) {
      return c.json({ message: customDisabledMessage() }, 400);
    }
    if (!executorConfigEnabled()) {
      return c.json({ message: configDisabledMessage() }, 400);
    }
    const id = c.req.param("id").trim().toLowerCase();
    const config = readExecutorConfig();
    if (!config.custom.some((def) => def.id === id)) {
      return c.json({ message: `没有自定义执行器 ${id}` }, 400);
    }
    const body = await readJsonObject(c);
    const parsed = parseCustomExecutorInput(body, {
      reservedIds: reservedIdsOf(config.custom.filter((def) => def.id !== id)),
      fixedId: id,
    });
    if (!parsed.ok) return c.json({ message: parsed.message }, 400);
    try {
      writeExecutorConfigFull(withUpdatedCustomExecutor(config, parsed.value));
    } catch (error) {
      return c.json(
        { message: error instanceof Error ? error.message : "执行器配置没存成" },
        400,
      );
    }
    return c.json(executorView());
  });

  /** 删除自定义定义：custom + loaded + profile 全删；默认是它则回 pool。 */
  app.delete("/api/v1/agent/executor/custom/:id", async (c) => {
    if (!executorCustomEnabled()) {
      return c.json({ message: customDisabledMessage() }, 400);
    }
    if (!executorConfigEnabled()) {
      return c.json({ message: configDisabledMessage() }, 400);
    }
    const id = c.req.param("id").trim().toLowerCase();
    const config = readExecutorConfig();
    if (!config.custom.some((def) => def.id === id)) {
      return c.json({ message: `没有自定义执行器 ${id}` }, 400);
    }
    try {
      writeExecutorConfigFull(withoutCustomExecutor(config, id));
    } catch (error) {
      return c.json(
        { message: error instanceof Error ? error.message : "执行器配置没存成" },
        400,
      );
    }
    return c.json(executorView());
  });

  /**
   * 草稿自检（2026-12-05）：不写配置，按与派活同一套 launcher 解析 command，
   * 跑 `doctorArgs ?? ["--version"]`（5 秒超时）。返回解析到的路径 + 版本首行。
   */
  app.post("/api/v1/agent/executor/custom/test", async (c) => {
    if (!executorCustomEnabled()) {
      return c.json({ message: customDisabledMessage() }, 400);
    }
    const body = await readJsonObject(c);
    const config = readExecutorConfig();
    // 编辑已有条目时页面会把 id 一起带来：允许用它的 id 做自检，而不是判成"id 被占用"。
    const bodyRecord = asRecord(body);
    const bodyId =
      typeof bodyRecord?.id === "string" ? bodyRecord.id.trim().toLowerCase() : "";
    const existingId = config.custom.some((def) => def.id === bodyId)
      ? bodyId
      : undefined;
    const parsed = parseCustomExecutorInput(body, {
      reservedIds: reservedIdsOf(
        config.custom.filter((def) => def.id !== existingId),
      ),
      ...(existingId ? { fixedId: existingId } : {}),
    });
    if (!parsed.ok) return c.json({ message: parsed.message }, 400);
    const def = parsed.value;
    const startedAt = Date.now();
    try {
      const launcher = resolveCliLauncher(def.command);
      const path = resolveExecutable(def.command, process.env) ?? launcher.command;
      const outcome = await runVersion(
        launcher.command,
        [...launcher.prefixArgs, ...(def.doctorArgs ?? ["--version"])],
        CUSTOM_TEST_TIMEOUT_MS,
      );
      const elapsedMs = Date.now() - startedAt;
      const version =
        firstOutputLine(outcome.stdout) || firstOutputLine(outcome.stderr) || null;
      if (outcome.error) {
        // 原始错误只进服务端日志（可能含本机路径）。
        console.warn(
          `[executor] 自定义执行器自检 ${def.command} 起进程失败：${
            outcome.error.slice(0, 200)
          }`,
        );
        return c.json({
          ok: false,
          path,
          version: null,
          elapsedMs,
          message: "起进程失败：命令不存在或不是可执行文件",
        });
      }
      if (outcome.timedOut) {
        return c.json({
          ok: false,
          path,
          version,
          elapsedMs,
          message: `命令超时（${CUSTOM_TEST_TIMEOUT_MS / 1000} 秒）`,
        });
      }
      if (outcome.code !== 0) {
        return c.json({
          ok: false,
          path,
          version,
          elapsedMs,
          message: `命令退出码 ${outcome.code === null ? "null" : outcome.code}`,
        });
      }
      if (!version) {
        return c.json({
          ok: false,
          path,
          version: null,
          elapsedMs,
          message: "命令没有输出；可在高级设置里填 doctorArgs（如 --version）",
        });
      }
      return c.json({ ok: true, path, version, elapsedMs, message: "检测通过" });
    } catch (error) {
      console.warn(
        `[executor] 自定义执行器自检 ${def.command} 解析失败：${
          error instanceof Error ? error.message.slice(0, 200) : "unknown"
        }`,
      );
      return c.json({
        ok: false,
        path: null,
        version: null,
        elapsedMs: Date.now() - startedAt,
        message: "解析命令失败（详见服务端日志）",
      });
    }
  });

  app.post("/api/v1/agent/executor/probe", async (c) => {
    if (!probeEnabled()) {
      return c.json({ message: "执行器检测已关闭（EXECUTOR_PROBE=false）" }, 400);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ message: "请求体必须是对象" }, 400);
    }
    const input = body as Record<string, unknown>;
    const employee = input.employee;
    // 2026-12-05：探针认「已知 id」而不是「已加载」（未加载的 Qoder 也要能扫模型）。
    if (typeof employee !== "string" || !isKnownExecutorId(employee)) {
      return c.json(
        { message: "employee 必须是已知的执行器之一" },
        400,
      );
    }
    const model =
      typeof input.model === "string" ? input.model.trim() : "";
    if (model.length > 200) {
      return c.json({ message: "模型名太长（≤200 字符）" }, 400);
    }
    const kind = employee as SelectableExecutorKind;
    if (probeNeedsThrottle(kind, model) && Date.now() - lastProbeAt < 3000) {
      return c.json({ message: "检测太频繁，3 秒后再试" }, 429);
    }
    try {
      const result = await probeExecutor(kind, model);
      // 缓存命中（没 spawn CLI）不占节流：清单页随便点；真拉 / 真调才计时。
      if (!result.cached) lastProbeAt = Date.now();
      return c.json(result);
    } catch (error) {
      // 原始错误只进服务端日志（可能带上游地址）。
      console.warn(
        `[executor] probe ${employee} 异常：${
          error instanceof Error ? error.message.slice(0, 200) : "unknown"
        }`,
      );
      return c.json({ message: "检测失败（详见服务端日志）" }, 500);
    }
  });

  /**
   * 体检（2026-12-05 §5.1 / §6.5）：目标 = 7 个内置 CLI + 自定义；
   * body `{scope?: "all" | "unloaded"}`，缺省 all（进派活页时自动扫未加载条目）。
   */
  app.post("/api/v1/agent/executor/doctor", async (c) => {
    if (!doctorEnabled()) {
      return c.json({ message: "本机 CLI 体检已关闭（EXECUTOR_DOCTOR=false）" }, 400);
    }
    const body = await readJsonObject(c);
    let scope: "all" | "unloaded" = "all";
    if (body !== null) {
      const record = asRecord(body);
      if (!record) return c.json({ message: "请求体必须是对象" }, 400);
      if (record.scope !== undefined) {
        if (record.scope !== "all" && record.scope !== "unloaded") {
          return c.json({ message: "scope 必须是 all 或 unloaded" }, 400);
        }
        scope = record.scope;
      }
    }
    // 非法 scope 在节流之前拦掉：错误请求不该占掉一次真实扫描额度。
    if (Date.now() - lastDoctorAt < 3000) {
      return c.json({ message: "检测太频繁，3 秒后再试" }, 429);
    }
    lastDoctorAt = Date.now();
    try {
      return c.json(
        await inspectLocalClis(process.env, {}, { scope, config: readExecutorConfig() }),
      );
    } catch (error) {
      // 原始错误只进服务端日志（可能含本机路径）。
      console.warn(
        `[executor] doctor 异常：${
          error instanceof Error ? error.message.slice(0, 200) : "unknown"
        }`,
      );
      return c.json({ message: "体检失败（详见服务端日志）" }, 500);
    }
  });
}
