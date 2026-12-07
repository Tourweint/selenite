/**
 * 执行器注册表探针（2026-12-05 可插拔执行器）。
 *
 * 覆盖三块：
 *   A. 注册表 HTTP 面（真起服务 + 真 HTTP，独立端口 / 临时数据目录）：
 *      GET 默认视图（Qoder 两项未加载、requiresBin）→ load（写 bin）→ 改默认 →
 *      unload（默认回 pool、profile 保留）→ 自定义 CRUD → custom/test →
 *      doctor {scope:"unloaded"} 只返回未加载条目。
 *   B. 回滚开关（Hono app.request + 临时 env，不起第二个服务）：
 *      EXECUTOR_PLUGINS=false → Qoder 恢复已加载、load/unload 400；
 *      EXECUTOR_CUSTOM=false → 视图无自定义、custom 写端点 400。
 *   C. 端到端派单（真 Chancellor + 真 spawn 假 CLI + 真 ticket 落盘）：
 *      临时 EXECUTOR_CONFIG_PATH 把默认执行器设成自定义 id →
 *      executorForDelegation 解析 → runChancellor → ticket.employee /
 *      ticket.options.customEmployee / REPORT.md 兜底 / 最终 done + passed。
 *      本探针不经过网页 `/api/v1/agent/tasks` 端点（需要项目库 + 任务专线库，
 *      与注册表无关）；派单入口的「默认执行器 → 快照」这一段是真实的。
 *
 * 隔离口径：
 *   - 所有临时路径走 os.tmpdir() + mkdtemp；子进程 cwd = 临时 ROOT，
 *     loadEnvFile 读不到项目 .env，相对 `.data/*` 也落 ROOT。
 *   - 不碰仓库真实 `.data/executor.json`；不 kill 用户的服务（端口 OS 分配，
 *     就绪判定还要过本探针独有 token 的鉴权，认不出自己就中止）。
 *   - 原始错误只打印分类 / 摘要，不打印密钥与完整 argv。
 *
 *   pnpm --filter @lifediary/server executor-registry
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import {
  executorForDelegation,
  writeExecutorConfigFull,
  type CustomExecutorDef,
} from "../../../src/executor-config.ts";
import { mountExecutorApi } from "../../../src/executor-mount.ts";

const TSX_CLI = fileURLToPath(new URL("../../../../../node_modules/tsx/dist/cli.mjs", import.meta.url));
const SERVER_ENTRY = fileURLToPath(new URL("../../../src/index.ts", import.meta.url));
/** 本次探针独有：用来确认端口上的服务真是自己起的那个 */
const TOKEN = "executor-registry-probe-token";
/** 假 CLI 的版本首行；custom/test 断言靠它 */
const FAKE_VERSION = "probe-fake-cli 9.9.9-probe";
/** 端到端假 CLI 的最终回答标记；REPORT.md 兜底断言靠它 */
const E2E_ANSWER_MARK = "PROBE-CUSTOM-ANSWER";

let passed = 0;
let failed = 0;
let skipped = 0;

const roots: string[] = [];

function check(ok: boolean, label: string, expected = "", actual = ""): void {
  if (ok) {
    passed += 1;
    console.log(`PASS ${label}${actual ? ` — ${actual}` : ""}`);
    return;
  }
  failed += 1;
  console.log(`FAIL ${label}（期望 ${expected || "命中"} / 实际 ${actual || "未命中"}）`);
}

function skip(label: string, reason: string): void {
  skipped += 1;
  console.log(`SKIP ${label} — ${reason}`);
}

function makeRoot(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `lifediary-executor-${name}-`));
  roots.push(root);
  return root;
}

function briefError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 180) : String(error).slice(0, 180);
}

/* ── A. 真服务 ─────────────────────────────────────────────────── */

function osEnv(): Record<string, string> {
  const keys = [
    "SYSTEMROOT",
    "SystemDrive",
    "windir",
    "COMSPEC",
    "ComSpec",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "CommonProgramFiles",
    "CommonProgramFiles(x86)",
    "ALLUSERSPROFILE",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "OS",
    "LANG",
    "LC_ALL",
  ];
  const picked: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key];
    if (typeof value === "string" && value !== "") picked[key] = value;
  }
  return picked;
}

/** 每个服务一份：所有落盘路径都在自己的 ROOT 下，关掉自动后台调度与外部连接。 */
function baseEnv(root: string, port: number): Record<string, string> {
  mkdirSync(join(root, "workspace"), { recursive: true });
  return {
    PORT: String(port),
    AGENT_TOKEN: TOKEN,
    AGENT_WORKDIR: join(root, "workspace"),
    AGENT_DB_PATH: join(root, "agent.sqlite"),
    MEMORY_DB_PATH: join(root, "memory.db"),
    PROJECTS_DB_PATH: join(root, "projects.sqlite"),
    PROVIDERS_PATH: join(root, "providers.json"),
    PROVIDERS_CONFIG: "false",
    PROVIDER_KEYS_PATH: join(root, "provider-keys.json"),
    MODEL_RUNTIME_PATH: join(root, "runtime.json"),
    DELEGATIONS_DB_PATH: join(root, "delegations.sqlite"),
    AGENT_SSE_SEQ_DB_PATH: join(root, "chat-events.sqlite"),
    AGENT_APPROVALS_PATH: join(root, "approvals.json"),
    AGENT_POLICY_PATH: join(root, "policy.json"),
    AGENT_CHAT_META_PATH: join(root, "chat-meta.json"),
    AGENT_LOCAL_SECRET_PATH: join(root, "local-secret"),
    AGENT_FLAGS_PATH: join(root, "agent-flags.json"),
    AGENT_SKILLS_STATE_PATH: join(root, "skill-state.json"),
    PARTNERS_DB_PATH: join(root, "partners.sqlite"),
    PARTNER_HOMES_ROOT: join(root, "partner-homes"),
    ROUTINES_STATE_PATH: join(root, "routines.json"),
    PAIRING_STORE_PATH: join(root, "pairing.json"),
    COMPANION_HOMES_PATH: join(root, "companion-homes.json"),
    REMOTE_DELEGATIONS_PATH: join(root, "remote-delegations.json"),
    CHANCELLOR_WORK_ROOT: join(root, "runs"),
    // 注册表探针的落盘目标：绝不碰仓库真实 .data/executor.json
    EXECUTOR_CONFIG_PATH: join(root, "executor.json"),
    MODEL_PROBE_LEVELS: "false",
    DELEGATION_RECOVER_REPORT: "false",
    CHANCELLOR_ENABLED: "false",
    RELAY_ENABLED: "false",
    RELAY_URL: "",
    RELAY_TOKEN: "",
    DEVICE_MATRIX_ENABLED: "false",
    COMPANION_HOME_ENABLED: "false",
    // 假模型：不读真 key、不发真实上游请求
    LLM_PROVIDER: "faux",
    LLM_API_KEY: "",
    NODE_OPTIONS: "",
  };
}

interface Service {
  root: string;
  port: number;
  child: ChildProcess | null;
}

async function allocatePort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

async function startService(root: string): Promise<Service> {
  const port = await allocatePort();
  const child = spawn(process.execPath, [TSX_CLI, SERVER_ENTRY], {
    cwd: root,
    env: { ...osEnv(), ...baseEnv(root, port) },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const service: Service = { root, port, child };
  const lifecycle: {
    spawnError: Error | null;
    exit: { code: number | null; signal: NodeJS.Signals | null } | null;
  } = { spawnError: null, exit: null };
  child.once("error", (error) => {
    lifecycle.spawnError = error;
  });
  child.once("exit", (code, signal) => {
    lifecycle.exit = { code, signal };
  });
  // 子进程日志可能带环境细节：只吞掉，不转发到探针输出
  child.stdout?.resume();
  child.stderr?.resume();

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (lifecycle.spawnError) throw new Error(`服务进程启动失败：${lifecycle.spawnError.message}`);
    if (lifecycle.exit) {
      throw new Error(`服务提前退出（code=${lifecycle.exit.code} signal=${lifecycle.exit.signal}）`);
    }
    const health = await fetch(`${base}/healthz`).catch(() => null);
    if (health?.ok) {
      // healthz 免鉴权：用本次探针独有的 token 再敲一次受保护端点，认不出自己就中止
      const identity = await fetch(`${base}/api/v1/agent/policy`, {
        headers: authHeaders(),
      }).catch(() => null);
      if (!identity?.ok) {
        throw new Error(`端口 ${port} 上的服务不是本探针进程（healthz 可通但鉴权不通过），已中止`);
      }
      console.log(`服务：port=${port} root=${root}`);
      return service;
    }
    if (Date.now() > deadline) throw new Error("服务 30 秒没起来");
    await sleep(300);
  }
}

async function waitPortFree(port: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const free = await new Promise<boolean>((resolve) => {
      const probe = createNetServer();
      probe.once("error", () => resolve(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (free) return;
    if (Date.now() > deadline) throw new Error(`端口 ${port} 在子进程退出后仍未释放`);
    await sleep(100);
  }
}

async function stopService(service: Service): Promise<void> {
  const child = service.child;
  if (!child || child.pid === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) {
    await waitPortFree(service.port);
    return;
  }
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
  child.kill("SIGTERM");
  const force = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      /* 已退出 */
    }
  }, 5_000);
  force.unref();
  const ended = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000)),
  ]);
  clearTimeout(force);
  if (!ended) throw new Error(`服务子进程 pid=${child.pid} 未退出`);
  await waitPortFree(service.port);
}

function authHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
}

async function api(
  service: Service,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${service.port}${path}`, {
    method,
    headers: authHeaders(),
    signal: AbortSignal.timeout(20_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed: any = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 200) };
    }
  }
  return { status: response.status, body: parsed };
}

function kindsOf(view: any): any[] {
  return Array.isArray(view?.kinds) ? view.kinds : [];
}

function kindOf(view: any, id: string): any {
  return kindsOf(view).find((kind) => kind?.id === id);
}

function readConfigFile(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

async function runRegistryHttp(service: Service): Promise<void> {
  const root = service.root;
  const configPath = join(root, "executor.json");
  const fakeQoder = join(root, "fake-qoder-cn.exe");
  // 非 0 字节：让 resolveQoderBinary 原样交回这个路径（真正 spawn 会失败，探针不断言 status）
  writeFileSync(fakeQoder, "not a real executable (probe fixture)", "utf8");
  const fakeCli = join(root, "fake-cli.mjs");
  writeFileSync(
    fakeCli,
    [`console.log(${JSON.stringify(FAKE_VERSION)});`, "process.exit(0);", ""].join("\n"),
    "utf8",
  );

  console.log("\n· A1. 默认视图：Qoder 两项未加载、requiresBin");
  const initial = await api(service, "GET", "/api/v1/agent/executor");
  check(initial.status === 200, "GET /api/v1/agent/executor 返回 200", "200", String(initial.status));
  check(initial.body?.employee === "pool", "默认执行器是 pool", "pool", String(initial.body?.employee));
  const qoderIntl = kindOf(initial.body, "qoder-intl");
  const qoderCn = kindOf(initial.body, "qoder-cn");
  check(Boolean(qoderIntl && qoderCn), "kinds 里有 Qoder 两项", "qoder-intl、qoder-cn", kindsOf(initial.body).map((k) => k?.id).join(","));
  check(qoderIntl?.loaded === false, "qoder-intl 默认未加载", "loaded=false", `loaded=${String(qoderIntl?.loaded)}`);
  check(qoderCn?.loaded === false, "qoder-cn 默认未加载", "loaded=false", `loaded=${String(qoderCn?.loaded)}`);
  check(qoderIntl?.requiresBin === true, "qoder-intl requiresBin=true", "true", String(qoderIntl?.requiresBin));
  check(qoderCn?.requiresBin === true, "qoder-cn requiresBin=true", "true", String(qoderCn?.requiresBin));
  check(qoderCn?.selectable === false, "未加载的 qoder-cn 不可选", "selectable=false", `selectable=${String(qoderCn?.selectable)}`);
  check(kindOf(initial.body, "codebuddy")?.loaded === true, "默认已加载集合含 codebuddy", "loaded=true", `loaded=${String(kindOf(initial.body, "codebuddy")?.loaded)}`);
  check(!kindOf(initial.body, "probe-fake-cli"), "初始视图没有探针自定义条目");

  console.log("\n· A2. load 写入 bin，unload 回未加载且保留 profile");
  const loaded = await api(service, "POST", "/api/v1/agent/executor/load", {
    id: "qoder-cn",
    bin: fakeQoder,
  });
  check(loaded.status === 200, "POST /load qoder-cn 返回 200", "200", String(loaded.status));
  check(kindOf(loaded.body, "qoder-cn")?.loaded === true, "load 后 qoder-cn.loaded=true", "true", String(kindOf(loaded.body, "qoder-cn")?.loaded));
  check(kindOf(loaded.body, "qoder-cn")?.selectable === true, "load 后 qoder-cn 可选", "true", String(kindOf(loaded.body, "qoder-cn")?.selectable));
  check(
    loaded.body?.profiles?.["qoder-cn"]?.bin === fakeQoder,
    "视图里 profiles.qoder-cn.bin = 临时假 exe",
    fakeQoder,
    String(loaded.body?.profiles?.["qoder-cn"]?.bin ?? "(缺)"),
  );
  const diskAfterLoad = readConfigFile(configPath);
  check(
    diskAfterLoad?.profiles?.["qoder-cn"]?.bin === fakeQoder,
    "配置文件落盘 profiles.qoder-cn.bin",
    fakeQoder,
    String(diskAfterLoad?.profiles?.["qoder-cn"]?.bin ?? "(缺)"),
  );
  check(
    Array.isArray(diskAfterLoad?.loaded) && diskAfterLoad.loaded.includes("qoder-cn"),
    "配置文件 loaded 含 qoder-cn",
    "loaded 含 qoder-cn",
    Array.isArray(diskAfterLoad?.loaded) ? diskAfterLoad.loaded.join(",") : "(缺)",
  );

  const setDefault = await api(service, "PUT", "/api/v1/agent/executor", { employee: "qoder-cn" });
  check(setDefault.status === 200, "PUT 默认执行器 qoder-cn 返回 200", "200", String(setDefault.status));
  check(setDefault.body?.employee === "qoder-cn", "默认执行器已切到 qoder-cn", "qoder-cn", String(setDefault.body?.employee));

  const unloaded = await api(service, "POST", "/api/v1/agent/executor/unload", { id: "qoder-cn" });
  check(unloaded.status === 200, "POST /unload qoder-cn 返回 200", "200", String(unloaded.status));
  check(kindOf(unloaded.body, "qoder-cn")?.loaded === false, "unload 后 qoder-cn.loaded=false", "false", String(kindOf(unloaded.body, "qoder-cn")?.loaded));
  check(kindOf(unloaded.body, "qoder-cn")?.selectable === false, "unload 后 qoder-cn 不可选", "false", String(kindOf(unloaded.body, "qoder-cn")?.selectable));
  check(unloaded.body?.employee === "pool", "默认执行器被卸载后回落 pool", "pool", String(unloaded.body?.employee));
  check(
    unloaded.body?.profiles?.["qoder-cn"]?.bin === fakeQoder,
    "unload 不删 profile.bin",
    fakeQoder,
    String(unloaded.body?.profiles?.["qoder-cn"]?.bin ?? "(缺)"),
  );

  console.log("\n· A3. 自定义执行器 CRUD");
  const customBody = {
    id: "probe-fake-cli",
    label: "探针假 CLI",
    command: process.execPath,
    args: [fakeCli, "{prompt}"],
    promptMode: "arg",
    output: { format: "text" },
    doctorArgs: [fakeCli],
    timeoutS: 60,
  };
  const created = await api(service, "POST", "/api/v1/agent/executor/custom", customBody);
  check(created.status === 200, "POST /custom 返回 200", "200", String(created.status));
  const createdKind = kindOf(created.body, "probe-fake-cli");
  check(Boolean(createdKind), "视图里出现 probe-fake-cli", "存在", kindsOf(created.body).map((k) => k?.id).join(","));
  check(createdKind?.origin === "custom", "自定义条目 origin=custom", "custom", String(createdKind?.origin));
  check(createdKind?.loaded === true, "创建即加载", "loaded=true", `loaded=${String(createdKind?.loaded)}`);
  check(createdKind?.selectable === true, "创建后可选", "selectable=true", `selectable=${String(createdKind?.selectable)}`);
  check(createdKind?.custom?.command === process.execPath, "custom 定义里 command 原样返回", process.execPath, String(createdKind?.custom?.command ?? "(缺)"));
  check(created.body?.employee === "pool", "创建自定义不自动改默认", "pool", String(created.body?.employee));

  const updated = await api(service, "PUT", "/api/v1/agent/executor/custom/probe-fake-cli", {
    ...customBody,
    label: "探针假 CLI（改）",
    timeoutS: 90,
  });
  check(updated.status === 200, "PUT /custom/:id 返回 200", "200", String(updated.status));
  check(kindOf(updated.body, "probe-fake-cli")?.label === "探针假 CLI（改）", "更新后的 label 生效", "探针假 CLI（改）", String(kindOf(updated.body, "probe-fake-cli")?.label));
  check(kindOf(updated.body, "probe-fake-cli")?.custom?.timeoutS === 90, "更新后的 timeoutS 生效", "90", String(kindOf(updated.body, "probe-fake-cli")?.custom?.timeoutS));
  check(kindOf(updated.body, "probe-fake-cli")?.loaded === true, "更新定义不改 loaded", "true", String(kindOf(updated.body, "probe-fake-cli")?.loaded));

  const setCustomDefault = await api(service, "PUT", "/api/v1/agent/executor", {
    employee: "probe-fake-cli",
  });
  check(setCustomDefault.status === 200, "PUT 默认执行器 = 自定义 id 返回 200", "200", String(setCustomDefault.status));
  check(setCustomDefault.body?.employee === "probe-fake-cli", "默认执行器已切到自定义 id", "probe-fake-cli", String(setCustomDefault.body?.employee));

  console.log("\n· A4. custom/test 对假 CLI 返回 ok + 版本");
  const tested = await api(service, "POST", "/api/v1/agent/executor/custom/test", {
    ...customBody,
    label: "探针假 CLI（改）",
    timeoutS: 90,
  });
  check(tested.status === 200, "POST /custom/test 返回 200", "200", String(tested.status));
  check(tested.body?.ok === true, "custom/test ok=true", "true", String(tested.body?.ok));
  check(tested.body?.version === FAKE_VERSION, "custom/test 版本首行是假脚本输出", FAKE_VERSION, String(tested.body?.version ?? "(缺)"));
  check(typeof tested.body?.path === "string" && tested.body.path.length > 0, "custom/test 返回解析到的路径", "非空字符串", String(tested.body?.path ?? "(缺)"));
  check(typeof tested.body?.elapsedMs === "number", "custom/test 返回 elapsedMs", "number", typeof tested.body?.elapsedMs);

  console.log("\n· A5. doctor {scope:\"unloaded\"} 只扫未加载条目");
  const doctor = await api(service, "POST", "/api/v1/agent/executor/doctor", { scope: "unloaded" });
  check(doctor.status === 200, "POST /doctor scope=unloaded 返回 200", "200", String(doctor.status));
  check(typeof doctor.body?.checkedAt === "number", "doctor 返回 checkedAt", "number", typeof doctor.body?.checkedAt);
  const results: any[] = Array.isArray(doctor.body?.results) ? doctor.body.results : [];
  const ids = results.map((entry) => String(entry?.id));
  check(ids.includes("qoder-intl") && ids.includes("qoder-cn"), "doctor 结果含 Qoder 两项", "qoder-intl、qoder-cn", ids.join(",") || "(空)");
  check(!ids.includes("probe-fake-cli"), "doctor 不含已加载的自定义项", "不含 probe-fake-cli", ids.join(",") || "(空)");
  check(!ids.includes("pool") && !ids.includes("host"), "doctor 不含 pool / host", "不含 pool、host", ids.join(",") || "(空)");
  check(results.every((entry) => entry?.loaded === false), "doctor 结果全部 loaded=false", "全部 false", results.map((entry) => entry?.loaded).join(","));
  const sources = ["profile", "env", "path", "known-path", "custom", "default"];
  const shapeOk = results.every(
    (entry) =>
      typeof entry?.id === "string" &&
      typeof entry?.label === "string" &&
      entry?.origin === "builtin" &&
      ["ok", "missing", "error"].includes(entry?.status) &&
      (entry?.version === null || typeof entry.version === "string") &&
      (entry?.path === null || typeof entry.path === "string") &&
      sources.includes(entry?.source) &&
      typeof entry?.elapsedMs === "number",
  );
  check(shapeOk, "doctor 条目形状合法（id/label/origin/status/version/path/source/elapsedMs）");
  // 不硬断言本机一定装了 Qoder：status 只看是否在枚举里，不要求 ok。

  console.log("\n· A6. DELETE 自定义：默认回 pool、定义消失");
  const deleted = await api(service, "DELETE", "/api/v1/agent/executor/custom/probe-fake-cli");
  check(deleted.status === 200, "DELETE /custom/:id 返回 200", "200", String(deleted.status));
  check(!kindOf(deleted.body, "probe-fake-cli"), "删除后视图里没有 probe-fake-cli");
  check(deleted.body?.employee === "pool", "删除默认执行器后回落 pool", "pool", String(deleted.body?.employee));
  const diskAfterDelete = readConfigFile(configPath);
  check(
    Array.isArray(diskAfterDelete?.custom) && diskAfterDelete.custom.length === 0,
    "配置文件 custom 已清空",
    "custom.length=0",
    String(diskAfterDelete?.custom?.length ?? "(缺)"),
  );
  check(
    !diskAfterDelete?.profiles || diskAfterDelete.profiles["probe-fake-cli"] === undefined,
    "配置文件 profile 一并删除",
    "无 probe-fake-cli profile",
    String(diskAfterDelete?.profiles?.["probe-fake-cli"] ?? "(缺)"),
  );
}

/* ── B. 回滚开关（Hono app.request + 临时 env） ─────────────────── */

async function withProcessEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function request(
  app: Hono,
  method: string,
  path: string,
  body?: unknown,
): Response | Promise<Response> {
  return app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function runSwitches(root: string): Promise<void> {
  const app = new Hono();
  mountExecutorApi(app);

  const switchDef: CustomExecutorDef = {
    id: "probe-switch-cli",
    label: "探针开关 CLI",
    command: process.execPath,
    args: ["-e", "console.log('switch')", "{prompt}"],
    promptMode: "arg",
    output: { format: "text" },
  };
  const configB = join(root, "custom-off.json");
  writeExecutorConfigFull(
    {
      employee: switchDef.id,
      loaded: ["pool", switchDef.id],
      profiles: {},
      custom: [switchDef],
    },
    { EXECUTOR_CONFIG_PATH: configB },
  );
  const flagsPath = join(root, "flags.json");

  console.log("\n· B1. EXECUTOR_PLUGINS=false：Qoder 恢复已加载、默认不被回落、load/unload 400");
  const configA = join(root, "plugins-off.json");
  // 回滚口径：旧配置里默认是 Qoder、loaded 里却没有它。插件关闭时 loaded 语义整体失效，
  // 默认执行器必须原样保留 qoder-cn（2026-12-05 回滚 bug 的回归点）。
  writeExecutorConfigFull(
    { employee: "qoder-cn", loaded: ["pool"], profiles: {}, custom: [] },
    { EXECUTOR_CONFIG_PATH: configA, EXECUTOR_PLUGINS: "false" },
  );
  await withProcessEnv(
    {
      EXECUTOR_CONFIG: "true",
      EXECUTOR_CONFIG_PATH: configA,
      EXECUTOR_PLUGINS: "false",
      EXECUTOR_CUSTOM: "true",
      AGENT_FLAGS_PATH: flagsPath,
    },
    async () => {
      const viewResponse = await request(app, "GET", "/api/v1/agent/executor");
      const view = (await viewResponse.json()) as any;
      check(viewResponse.status === 200, "B1 GET 执行器视图返回 200", "200", String(viewResponse.status));
      check(view?.employee === "qoder-cn", "插件关闭时默认执行器保持 qoder-cn（不回落 pool）", "qoder-cn", String(view?.employee));
      const qoder = kindOf(view, "qoder-cn");
      check(qoder?.loaded === true, "插件关闭时 qoder-cn 恢复 loaded=true", "true", String(qoder?.loaded));
      check(qoder?.selectable === true, "插件关闭时 qoder-cn 恢复可选", "true", String(qoder?.selectable));
      check(!kindsOf(view).some((kind) => kind?.origin === "custom"), "插件关闭时不展示自定义条目");
      const setDefault = await request(app, "PUT", "/api/v1/agent/executor", { employee: "qoder-cn" });
      const setDefaultView = (await setDefault.json()) as any;
      check(setDefault.status === 200, "插件关闭时 PUT 默认执行器 qoder-cn 返回 200", "200", String(setDefault.status));
      check(
        setDefaultView?.employee === "qoder-cn",
        "插件关闭时 PUT 后视图 employee 仍为 qoder-cn",
        "qoder-cn",
        String(setDefaultView?.employee),
      );
      // 派单解析同口径：不能一边页面显示 qoder-cn、一边派单悄悄落到 pool。
      const dispatch = executorForDelegation(process.env);
      check(
        dispatch.employee === "qoder-cn",
        "插件关闭时 executorForDelegation 解析到 qoder-cn（不回落 pool）",
        "qoder-cn",
        dispatch.employee,
      );
      const loadOff = await request(app, "POST", "/api/v1/agent/executor/load", { id: "qoder-cn" });
      check(loadOff.status === 400, "插件关闭时 POST /load 返回 400", "400", String(loadOff.status));
      const unloadOff = await request(app, "POST", "/api/v1/agent/executor/unload", { id: "qoder-cn" });
      check(unloadOff.status === 400, "插件关闭时 POST /unload 返回 400", "400", String(unloadOff.status));
    },
  );

  console.log("\n· B2. EXECUTOR_CUSTOM=false：视图无自定义、custom 写 400");
  await withProcessEnv(
    {
      EXECUTOR_CONFIG: "true",
      EXECUTOR_CONFIG_PATH: configB,
      EXECUTOR_PLUGINS: "true",
      EXECUTOR_CUSTOM: "false",
      AGENT_FLAGS_PATH: flagsPath,
    },
    async () => {
      const viewResponse = await request(app, "GET", "/api/v1/agent/executor");
      const view = (await viewResponse.json()) as any;
      check(viewResponse.status === 200, "B2 GET 执行器视图返回 200", "200", String(viewResponse.status));
      check(!kindOf(view, "probe-switch-cli"), "自定义关闭时视图里没有自定义条目");
      check(view?.employee === "pool", "自定义关闭时默认执行器回落 pool", "pool", String(view?.employee));
      check(Array.isArray(view?.kinds) && kindsOf(view).every((kind) => kind?.origin !== "custom"), "kinds 里没有 origin=custom");
      const createOff = await request(app, "POST", "/api/v1/agent/executor/custom", {
        label: "另一个",
        command: process.execPath,
        args: ["{prompt}"],
        output: { format: "text" },
      });
      check(createOff.status === 400, "自定义关闭时 POST /custom 返回 400", "400", String(createOff.status));
      const testOff = await request(app, "POST", "/api/v1/agent/executor/custom/test", {
        label: "另一个",
        command: process.execPath,
        args: ["{prompt}"],
        output: { format: "text" },
      });
      check(testOff.status === 400, "自定义关闭时 POST /custom/test 返回 400", "400", String(testOff.status));
    },
  );
}

/* ── C. 端到端派单：默认执行器 = 自定义 CLI ─────────────────────── */

interface ChildOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
}

/**
 * 在子进程里跑 Chancellor：它会在 workRoot 旁打开 SQLite，句柄随进程退出释放，
 * 否则 Windows 上父进程删不掉临时目录。
 */
function runChild(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<ChildOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (outcome: { code: number | null; spawnError: string | null }): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ ...outcome, stdout, stderr, timedOut });
    };
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      finish({ code: null, spawnError: briefError(error) });
      return;
    }
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => finish({ code: null, spawnError: briefError(error) }));
    child.once("exit", (code) => finish({ code, spawnError: null }));
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
      finish({ code: null, spawnError: null });
    }, options.timeoutMs);
  });
}

async function runEndToEnd(root: string): Promise<void> {
  console.log("\n· C. 端到端派单：默认执行器（自定义 CLI）→ Chancellor → REPORT.md");
  const workRoot = join(root, "runs");
  const workDir = join(root, "workdir");
  const projectData = join(root, "project-data");
  mkdirSync(workRoot, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const script = join(root, "fake-cli.mjs");
  writeFileSync(
    script,
    [
      'const prompt = process.argv[2] ?? "";',
      `console.log("${E2E_ANSWER_MARK} prompt_chars=" + prompt.length);`,
      "process.exit(0);",
      "",
    ].join("\n"),
    "utf8",
  );
  const def: CustomExecutorDef = {
    id: "probe-e2e-cli",
    label: "探针端到端 CLI",
    command: process.execPath,
    args: [script, "{prompt}"],
    promptMode: "arg",
    output: { format: "text" },
    timeoutS: 120,
  };
  const configPath = join(root, "executor.json");
  writeExecutorConfigFull(
    {
      employee: def.id,
      loaded: ["pool", def.id],
      profiles: {},
      custom: [def],
    },
    { EXECUTOR_CONFIG_PATH: configPath },
  );

  // 子进程脚本写在临时目录里（不进仓），用 file URL 引仓内模块。
  const executorConfigUrl = new URL("../../../src/executor-config.ts", import.meta.url).href;
  const chancellorUrl = new URL("@lifediary/chancellor", import.meta.url).href;
  // .mts：临时目录里没有 package.json，`.ts` 会被 tsx 按 CJS 处理（顶层 await 报错）。
  const helperPath = join(root, "run-e2e.mts");
  const resultPath = join(root, "e2e-result.json");
  const helper = [
    `import { writeFileSync } from "node:fs";`,
    `import { executorForDelegation, ticketWorkerOf } from ${JSON.stringify(executorConfigUrl)};`,
    `import { runChancellor } from ${JSON.stringify(chancellorUrl)};`,
    "",
    'const workRoot = process.argv[2] ?? "";',
    'const workDir = process.argv[3] ?? "";',
    'const outPath = process.argv[4] ?? "";',
    'const projectData = process.argv[5] ?? "";',
    'const env = { EXECUTOR_CONFIG_PATH: process.env.EXECUTOR_CONFIG_PATH ?? "" };',
    "const executor = executorForDelegation(env);",
    "const events: string[] = [];",
    "const result = await runChancellor(",
    "  {",
    '    requirement: "探针端到端：只输出一行最终回答。",',
    "    employee: executor.employee,",
    "    employeeProfile: executor.profile,",
    "    customEmployee: executor.custom,",
    "    worker: ticketWorkerOf(executor.employee, executor.profile, executor.custom),",
    "    project: {",
    '      id: "probe-project",',
    '      name: "探针临时项目",',
    "      rootPath: workDir,",
    '      vcs: "none",',
    "      dataDir: projectData,",
    "    },",
    "    workRoot,",
    "    workDir,",
    "  },",
    "  { onEvent: (event) => events.push(event.type) },",
    ");",
    "writeFileSync(",
    "  outPath,",
    "  JSON.stringify({",
    "    employee: executor.employee,",
    "    customId: executor.custom?.id ?? null,",
    "    status: result.status,",
    "    ticketId: result.ticketId,",
    "    tasks: result.tasks,",
    "    events,",
    "  }),",
    '  "utf8",',
    ");",
    "process.exit(0);",
    "",
  ].join("\n");
  writeFileSync(helperPath, helper, "utf8");

  const outcome = await runChild(
    process.execPath,
    [TSX_CLI, helperPath, workRoot, workDir, resultPath, projectData],
    {
      cwd: root,
      env: {
        ...process.env,
        EXECUTOR_CONFIG: "true",
        EXECUTOR_CONFIG_PATH: configPath,
      },
      timeoutMs: 150_000,
    },
  );
  if (outcome.timedOut) {
    check(false, "端到端派单在 150 秒内跑完", "未超时", "超时");
    return;
  }
  if (outcome.spawnError) {
    check(false, "端到端派单子进程启动", "成功", outcome.spawnError);
    return;
  }
  if (outcome.code !== 0 || !existsSync(resultPath)) {
    const tail = outcome.stderr.trim().split(/\r?\n/).slice(-6).join(" ").slice(0, 500);
    check(false, "端到端派单退出码为 0", "0", `${String(outcome.code)}${tail ? `；stderr 尾部：${tail}` : ""}`);
    return;
  }

  const payload = JSON.parse(readFileSync(resultPath, "utf8")) as any;
  const events: string[] = Array.isArray(payload?.events) ? payload.events.map(String) : [];
  check(payload?.employee === def.id, "executorForDelegation 取到自定义默认执行器", def.id, String(payload?.employee ?? "(缺)"));
  check(payload?.customId === def.id, "executorForDelegation 返回自定义定义", def.id, String(payload?.customId ?? "(缺)"));
  check(events.includes("finished"), "派单发出 finished 事件", "含 finished", events.join(","));
  check(payload?.status === "done", "票据最终状态 done", "done", String(payload?.status));
  const task = Array.isArray(payload?.tasks) ? payload.tasks[0] : undefined;
  check(Boolean(task), "结果里有一个任务");
  check(task?.status === "passed", "任务最终状态 passed", "passed", String(task?.status));

  const ticketPath = join(workRoot, String(payload?.ticketId ?? ""), "ticket.json");
  let ticket: any = null;
  try {
    ticket = JSON.parse(readFileSync(ticketPath, "utf8"));
  } catch {
    /* 下面按缺字段判失败 */
  }
  check(ticket?.employee === def.id, "ticket.employee = 自定义 id", def.id, String(ticket?.employee ?? "(缺)"));
  check(
    ticket?.options?.customEmployee?.id === def.id,
    "ticket.options.customEmployee.id = 自定义 id",
    def.id,
    String(ticket?.options?.customEmployee?.id ?? "(缺)"),
  );
  check(
    ticket?.options?.worker?.kind === def.id,
    "ticket.options.worker.kind = 自定义 id（快照）",
    def.id,
    String(ticket?.options?.worker?.kind ?? "(缺)"),
  );

  const reportPath = join(String(task?.dir ?? ""), "REPORT.md");
  check(existsSync(reportPath), "任务目录里生成 REPORT.md（适配器兜底）", "存在", existsSync(reportPath) ? "存在" : "缺失");
  if (existsSync(reportPath)) {
    const report = readFileSync(reportPath, "utf8");
    check(report.includes(E2E_ANSWER_MARK), "REPORT.md 含假 CLI 的最终回答", E2E_ANSWER_MARK, report.slice(0, 80));
    const match = /prompt_chars=(\d+)/.exec(report);
    check(Boolean(match && Number(match[1]) > 0), "REPORT.md 证明 {prompt} 真的进了 argv", "prompt_chars>0", match?.[1] ?? "(缺)");
  }
}

/* ── main ──────────────────────────────────────────────────────── */

async function main(): Promise<void> {
  const serviceRoot = makeRoot("registry");
  const switchRoot = makeRoot("switches");
  const e2eRoot = makeRoot("e2e");
  let service: Service | null = null;
  try {
    service = await startService(serviceRoot);
    await runRegistryHttp(service);
    await runSwitches(switchRoot);
    await runEndToEnd(e2eRoot);
  } finally {
    if (service) {
      try {
        await stopService(service);
      } catch (error) {
        failed += 1;
        console.log(`FAIL 停止服务（期望 正常退出 / 实际 ${briefError(error)}）`);
      }
    }
  }
}

main()
  .catch((error) => {
    failed += 1;
    console.log(`FAIL 探针执行异常（期望 正常跑完 / 实际 ${briefError(error)}）`);
  })
  .finally(() => {
    const leftovers: string[] = [];
    for (const root of roots) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
      } catch {
        /* 下面统一判定是否真的还在 */
      }
      if (existsSync(root)) leftovers.push(root);
    }
    if (leftovers.length > 0) {
      failed += leftovers.length;
      console.log(`FAIL 临时目录清理（期望 全部删除 / 实际 残留 ${leftovers.join("；")}）`);
    }
    console.log(`\n${passed} passed / ${failed} failed / ${skipped} skipped`);
    process.exitCode = failed > 0 ? 1 : 0;
  });
