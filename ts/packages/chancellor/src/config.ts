import process from "node:process";
import {
  BUILTIN_EMPLOYEE_KINDS,
  type CustomEmployeeSpec,
  type EmployeePermission,
  type EmployeeProfile,
  type WorkerKind,
} from "./types.ts";

/**
 * 用哪种雇员干活：pool（本机执行器池，pi-durable 常驻进程）、mercenary（qoder CLI）、
 * codebuddy（CodeBuddy CLI）、claude-code / codex / opencode（2026-11-16 多 CLI 适配）、
 * doubao（豆包 CLI）、mcp（外部 MCP 服务器，比如 Mika）或 phone（手机主动轮询）。
 * 默认 pool；旧的 native（每票一个裸子进程）已于 2026-11-23 退役。
 *
 * 只认内置档：自定义 CLI 执行器由宿主按单下发（`customEmployee`），不从 env 缺省走。
 */
export const EMPLOYEE: WorkerKind = readEmployee();

function readEmployee(): WorkerKind {
  const raw = process.env.CHANCELLOR_EMPLOYEE?.trim().toLowerCase();
  if (raw && (BUILTIN_EMPLOYEE_KINDS as readonly string[]).includes(raw)) {
    return raw;
  }
  if (raw === "native") {
    console.warn("[chancellor] CHANCELLOR_EMPLOYEE=native 已退役，按 pool 处理");
  }
  return "pool";
}

/** MCP 服务器地址；与 TOKEN 一起才算装好。 */
export const MCP_URL = process.env.CHANCELLOR_MCP_URL?.trim() || "";

/** MCP 设备令牌；不进仓库。 */
export const MCP_TOKEN = process.env.CHANCELLOR_MCP_TOKEN?.trim() || "";

/** 可选：指定任务提交工具名（如 mika_run_task）；不给时只有单工具才自动挑。 */
export const MCP_TOOL = process.env.CHANCELLOR_MCP_TOOL?.trim() || "";

/** 一个 Mika 任务允许等多久；超过就收成 idle，不判失败。 */
export const MCP_TASK_BUDGET_MS = readPositiveInt(
  process.env.CHANCELLOR_MCP_TASK_BUDGET_MS,
  10 * 60 * 1000,
);

/** 一个手机任务允许等多久；超过就收成 idle，不判失败。 */
export const PHONE_TASK_BUDGET_MS = readPositiveInt(
  process.env.CHANCELLOR_PHONE_TASK_BUDGET_MS,
  10 * 60 * 1000,
);

/**
 * 派活是否把项目的全部文件夹下发给工人（2026-11-24）。
 *
 * 默认开；`DELEGATION_PROJECT_ROOTS=0/false/off` 回到"只给主文件夹"的旧形态。
 * 开关只决定**下发 / 边界**，不改项目登记与 worktree 语义：主文件夹始终是唯一的
 * worktree / 合并 / 租约单位，其他文件夹始终是共享读写。
 */
export function projectRootsDispatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DELEGATION_PROJECT_ROOTS?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off");
}

/** 缺配置时必须报错，绝不静默退回原生——否则人会以为活派到手机上了。 */
export function assertMcpConfigured(): void {
  const missing: string[] = [];
  if (MCP_URL === "") missing.push("CHANCELLOR_MCP_URL");
  if (MCP_TOKEN === "") missing.push("CHANCELLOR_MCP_TOKEN");
  if (missing.length > 0) {
    throw new Error(
      `CHANCELLOR_EMPLOYEE=mcp 缺少 ${missing.join("、")}；不会静默退回原生雇员`,
    );
  }
}

/**
 * qodercli 可执行文件。不在 PATH 里，必须写全路径。
 * 可用 CHANCELLOR_QODER_BIN 覆盖。
 */
export const QODER_BIN =
  process.env.CHANCELLOR_QODER_BIN?.trim() ||
  "<本机 qoder CLI 全路径，配 CHANCELLOR_QODER_BIN>";

/**
 * 传给 qodercli 的模型，一律显式传 `-m`，不走默认 Auto（服务端路由不可复现）。
 * 可用 CHANCELLOR_MODEL 覆盖。
 */
export const MODEL = process.env.CHANCELLOR_MODEL?.trim() || "DeepSeek-Flash";

/**
 * Qoder CN（国内版）可执行文件，登录态与国际版独立。
 * 目录里的 `qoderclicn.exe` 可能是 0 字节壳，适配器会自动回退到带版本号真身。
 */
export const QODER_CN_BIN =
  process.env.CHANCELLOR_QODER_CN_BIN?.trim() ||
  "<本机 qoder-cn CLI 全路径，配 CHANCELLOR_QODER_CN_BIN>";

/** Qoder CN 的模型；默认与国际版一致。 */
export const QODER_CN_MODEL =
  process.env.CHANCELLOR_QODER_CN_MODEL?.trim() || MODEL;

/**
 * Qoder 国际版 / 国内版权限档（2026-11-23）：`read`→`dont_ask`、
 * `edit`→`accept_edits`、`full`→`bypass_permissions`；纯问答路径仍固定 `dont_ask`。
 */
export const QODER_PERMISSION = readPermission(
  process.env.CHANCELLOR_QODER_PERMISSION,
  "full",
);

export const QODER_CN_PERMISSION = readPermission(
  process.env.CHANCELLOR_QODER_CN_PERMISSION,
  "full",
);

/**
 * CodeBuddy 可执行文件。装在 PATH 里，也可用 CHANCELLOR_CODEBUDDY_BIN 覆盖。
 */
export const CODEBUDDY_BIN =
  process.env.CHANCELLOR_CODEBUDDY_BIN?.trim() || "codebuddy";

/**
 * CodeBuddy 的模型 ID 与 Qoder 写法不同（全小写带版本号）。
 * 必须用 `--model` 全拼传，`-m` 在 npm shim 下会报 unknown option。
 */
export const CODEBUDDY_MODEL =
  process.env.CHANCELLOR_CODEBUDDY_MODEL?.trim() || "deepseek-v4.1-flash";

/**
 * CodeBuddy 权限档（2026-11-23）：`read`→`dontAsk`、`edit`→`acceptEdits`、
 * `full`→`bypassPermissions`（`-p` 的预授权按实测不再固定带 `-y`，见变更记录）。
 */
export const CODEBUDDY_PERMISSION = readPermission(
  process.env.CHANCELLOR_CODEBUDDY_PERMISSION,
  "full",
);

/**
 * Claude Code（2026-11-16 多 CLI 适配）。装在 PATH 里，也可用 CHANCELLOR_CLAUDE_BIN 覆盖。
 * 模型留空 = 不传 `--model`，跟随 ~/.claude/settings.json。
 * 权限缺省 full：派活是无人值守的，plan / acceptEdits 之外的命令会被拒。
 */
export const CLAUDE_BIN =
  process.env.CHANCELLOR_CLAUDE_BIN?.trim() || "claude";

export const CLAUDE_MODEL = process.env.CHANCELLOR_CLAUDE_MODEL?.trim() || "";

export const CLAUDE_PERMISSION = readPermission(
  process.env.CHANCELLOR_CLAUDE_PERMISSION,
  "full",
);

/** Codex CLI（2026-11-16）。模型留空 = 跟随 ~/.codex/config.toml。 */
export const CODEX_BIN = process.env.CHANCELLOR_CODEX_BIN?.trim() || "codex";

export const CODEX_MODEL = process.env.CHANCELLOR_CODEX_MODEL?.trim() || "";

export const CODEX_PERMISSION = readPermission(
  process.env.CHANCELLOR_CODEX_PERMISSION,
  "full",
);

/** OpenCode CLI（2026-11-16）。模型格式 provider/model；留空 = 跟随 opencode 配置。 */
export const OPENCODE_BIN =
  process.env.CHANCELLOR_OPENCODE_BIN?.trim() || "opencode";

export const OPENCODE_MODEL =
  process.env.CHANCELLOR_OPENCODE_MODEL?.trim() || "";

export const OPENCODE_PERMISSION = readPermission(
  process.env.CHANCELLOR_OPENCODE_PERMISSION,
  "full",
);

/**
 * Qwen Code（2026-12-09 ACP）：`qwen` 是 npm 风格 shim（D:\ai-cli\qwen\bin\qwen.cmd），
 * 可用 CHANCELLOR_QWEN_BIN 覆盖。只有 ACP 一种形态，没有一次性实现。
 * 模型跟随 CLI 自己的配置，不注入 CHANCELLOR_*_MODEL。
 */
export const QWEN_BIN = process.env.CHANCELLOR_QWEN_BIN?.trim() || "qwen";

/** Kimi Code（2026-12-09 ACP）：目录里的 `kimi.exe`，也可用 CHANCELLOR_KIMI_BIN 覆盖。 */
export const KIMI_BIN = process.env.CHANCELLOR_KIMI_BIN?.trim() || "kimi";

/** MiniMax Code（2026-12-09 ACP）：shim 名是 `mcode`，也可用 CHANCELLOR_MINIMAX_BIN 覆盖。 */
export const MINIMAX_BIN = process.env.CHANCELLOR_MINIMAX_BIN?.trim() || "mcode";

/**
 * 豆包 CLI（2026-11-23）。`doubao` 是 npm 全局 shim（PATH 直达），
 * 也可用 CHANCELLOR_DOUBAO_BIN 覆盖。
 *
 * 默认模型钉 DeepSeek V4.1 Flash：它本来就是豆包账号的默认档（`model list` 里
 * `is_default: true`），钉住是为了换机器也能复现同一份配置。模型 id 必须带
 * `person-` 前缀，不能用显示名。
 *
 * 权限只有 ask_always / ask_risky / always_allow 三档，没有只读沙箱；
 * read 档映射到 ask_risky，普通文件写入仍会执行（2026-11-23 实测）。
 */
export const DOUBAO_BIN =
  process.env.CHANCELLOR_DOUBAO_BIN?.trim() || "doubao";

export const DOUBAO_MODEL =
  process.env.CHANCELLOR_DOUBAO_MODEL?.trim() ||
  "person-deepseek-v4-1-flash-261017";

export const DOUBAO_PERMISSION = readPermission(
  process.env.CHANCELLOR_DOUBAO_PERMISSION,
  "full",
);

/**
 * Copilot CLI（2026-12-09 一次性执行器）。`copilot` 在 PATH 里，也可用
 * CHANCELLOR_COPILOT_BIN 覆盖。模型留空 = 跟随 ~/.copilot/settings.json；
 * 权限只有 edit / full 两档（read 按 edit 处理，非交互模式不能等确认）。
 */
export const COPILOT_BIN = process.env.CHANCELLOR_COPILOT_BIN?.trim() || "copilot";
export const COPILOT_MODEL = process.env.CHANCELLOR_COPILOT_MODEL?.trim() || "";
export const COPILOT_PERMISSION = readPermission(
  process.env.CHANCELLOR_COPILOT_PERMISSION,
  "full",
);

/**
 * PI Coding Agent（2026-12-09 一次性执行器）。`pi` 在 PATH 里，也可用
 * CHANCELLOR_PI_BIN 覆盖。模型留空 = 跟随 ~/.pi/agent/models.json；
 * 权限只有 edit / full 两档（read 按 edit 处理）。
 */
export const PI_BIN = process.env.CHANCELLOR_PI_BIN?.trim() || "pi";
export const PI_MODEL = process.env.CHANCELLOR_PI_MODEL?.trim() || "";
export const PI_PERMISSION = readPermission(
  process.env.CHANCELLOR_PI_PERMISSION,
  "full",
);

/**
 * Amp（2026-12-09 一次性执行器）。`amp` 在 PATH 里，也可用 CHANCELLOR_AMP_BIN 覆盖。
 * 模型留空 = 不传 `--model`，跟随 Amp 自己的设置（格式 `provider/name`）。
 * 权限**没有每调用的命令行开关**，只能跟 Amp settings 里的 `amp.dangerouslyAllowAll`：
 * 这里的档位只用于对外声明，不转成任何 CLI 参数（不伪造）。
 */
export const AMP_BIN = process.env.CHANCELLOR_AMP_BIN?.trim() || "amp";
export const AMP_MODEL = process.env.CHANCELLOR_AMP_MODEL?.trim() || "";
export const AMP_PERMISSION = readPermission(
  process.env.CHANCELLOR_AMP_PERMISSION,
  "full",
);

/**
 * 某档雇员的 env 缺省 profile；派单没带 profile 时用它。
 * 本批（2026-11-23）起 CodeBuddy / Qoder 的权限档也吃 env 缺省，不再写死全权。
 */
export function defaultProfileFor(kind: WorkerKind): EmployeeProfile {
  if (kind === "claude-code") {
    return { model: CLAUDE_MODEL, permission: CLAUDE_PERMISSION };
  }
  if (kind === "codex") return { model: CODEX_MODEL, permission: CODEX_PERMISSION };
  if (kind === "opencode") {
    return { model: OPENCODE_MODEL, permission: OPENCODE_PERMISSION };
  }
  if (kind === "codebuddy") {
    return { model: CODEBUDDY_MODEL, permission: CODEBUDDY_PERMISSION };
  }
  if (kind === "doubao") {
    return { model: DOUBAO_MODEL, permission: DOUBAO_PERMISSION };
  }
  if (kind === "copilot") {
    return { model: COPILOT_MODEL, permission: COPILOT_PERMISSION };
  }
  if (kind === "pi") {
    return { model: PI_MODEL, permission: PI_PERMISSION };
  }
  if (kind === "amp") {
    return { model: AMP_MODEL, permission: AMP_PERMISSION };
  }
  if (kind === "qoder-intl" || kind === "mercenary") {
    return { model: MODEL, permission: QODER_PERMISSION };
  }
  if (kind === "qoder-cn") {
    return { model: QODER_CN_MODEL, permission: QODER_CN_PERMISSION };
  }
  return {};
}

/** 派单参数 + env 缺省的合并口径：显式给了就用显式的，空串算"跟随 CLI"。 */
export function resolveProfile(
  kind: string,
  profile?: EmployeeProfile,
  custom?: CustomEmployeeSpec,
): EmployeeProfile {
  // 自定义 CLI（2026-12-05）：不做内置 kind 分支，原样保留给了的 model / permission / bin。
  // 权限没给就不塞默认 full——自定义执行器是否给权限参数由定义里的 permissions 决定。
  if (custom && custom.id === kind) {
    const model = profile?.model !== undefined ? profile.model.trim() : "";
    const bin = profile?.bin?.trim();
    const withProvider = profile?.providerId?.trim();
    const out: EmployeeProfile = {};
    if (model) out.model = model;
    if (profile?.permission) out.permission = profile.permission;
    if (bin) out.bin = bin;
    // 2026-12-08 建单指定模型所属供应商：纯透传落票面快照，chancellor 不解读。
    if (withProvider) out.providerId = withProvider;
    return out;
  }
  // mcp / phone 是部署形态，不吃 profile：别把空 model / 固定权限塞进 ticket 快照。
  if (kind === "mcp" || kind === "phone") return {};
  // 本机池只吃 model / modelRoute（2026-11-19 模型分工）：过去这里直接返回 {}，
  // 把 executor 设置里填的工人模型丢掉了；留空仍然不覆盖池进程的 env 缺省。
  // 2026-12-05：host 运行时与池同一套模型分工（同进程、同一个模型层），口径一致。
  if (kind === "pool" || kind === "host") {
    const model = profile?.model !== undefined ? profile.model.trim() : "";
    const withProvider = profile?.providerId?.trim();
    const out: EmployeeProfile = {};
    if (model) out.model = model;
    if (profile?.modelRoute && model) out.modelRoute = profile.modelRoute;
    if (withProvider) out.providerId = withProvider;
    return out;
  }
  const bin = profile?.bin?.trim();
  const withBin = bin ? { bin } : {};
  const withProvider = profile?.providerId?.trim();
  const fallback = defaultProfileFor(kind);
  const model =
    profile?.model !== undefined ? profile.model.trim() : fallback.model ?? "";
  // 权限档生效的档（2026-11-23 起含 CodeBuddy / Qoder 国际 / Qoder 国内）；
  // pool / phone / mcp 不吃权限。
  if (
    kind === "claude-code" ||
    kind === "codex" ||
    kind === "opencode" ||
    kind === "doubao" ||
    kind === "copilot" ||
    kind === "pi" ||
    // 2026-12-09 Amp：permission 只作声明（不转 CLI 参数），但 bin 必须能穿进来。
    kind === "amp" ||
    kind === "codebuddy" ||
    kind === "qoder-intl" ||
    kind === "mercenary" ||
    kind === "qoder-cn" ||
    // 2026-12-09 ACP 三档：ACP 本身不读 permission，但让 profile.bin 能穿进 resolveAcpLaunch。
    kind === "qwen" ||
    kind === "kimi" ||
    kind === "minimax"
  ) {
    return {
      model,
      ...(withProvider ? { providerId: withProvider } : {}),
      permission: profile?.permission ?? fallback.permission ?? "full",
      ...withBin,
    };
  }
  return { model, ...(withProvider ? { providerId: withProvider } : {}) };
}

/**
 * 把一次派单的 profile 翻成子进程 env（2026-11-16）：
 * 只有 env 能跨进程把模型 / 权限带过去。
 */
export function profileEnv(
  kind: WorkerKind,
  profile?: EmployeeProfile,
): Record<string, string> {
  if (!profile) return {};
  const env: Record<string, string> = {};
  if (kind === "claude-code") {
    if (profile.model !== undefined) env.CHANCELLOR_CLAUDE_MODEL = profile.model;
    if (profile.permission) env.CHANCELLOR_CLAUDE_PERMISSION = profile.permission;
  } else if (kind === "codex") {
    if (profile.model !== undefined) env.CHANCELLOR_CODEX_MODEL = profile.model;
    if (profile.permission) env.CHANCELLOR_CODEX_PERMISSION = profile.permission;
  } else if (kind === "opencode") {
    if (profile.model !== undefined) env.CHANCELLOR_OPENCODE_MODEL = profile.model;
    if (profile.permission) env.CHANCELLOR_OPENCODE_PERMISSION = profile.permission;
  } else if (kind === "codebuddy") {
    if (profile.model !== undefined) env.CHANCELLOR_CODEBUDDY_MODEL = profile.model;
    if (profile.permission) env.CHANCELLOR_CODEBUDDY_PERMISSION = profile.permission;
  } else if (kind === "doubao") {
    if (profile.model !== undefined) env.CHANCELLOR_DOUBAO_MODEL = profile.model;
    if (profile.permission) env.CHANCELLOR_DOUBAO_PERMISSION = profile.permission;
  } else if (kind === "qoder-intl" || kind === "mercenary") {
    if (profile.model !== undefined) env.CHANCELLOR_MODEL = profile.model;
    if (profile.permission) env.CHANCELLOR_QODER_PERMISSION = profile.permission;
  } else if (kind === "qoder-cn") {
    if (profile.model !== undefined) env.CHANCELLOR_QODER_CN_MODEL = profile.model;
    if (profile.permission) env.CHANCELLOR_QODER_CN_PERMISSION = profile.permission;
  } else if (kind === "pool" || kind === "host") {
    // 2026-11-19 模型分工：worker 子进程里再派池子单，模型路由只能走 env 继承。
    // 2026-11-22：pool 走同一条；另外记下 keyEnv 变量名，池桥把它原样带进 run 载荷，
    // 密钥值仍由池进程从自己的 env 取（值不过 HTTP）。
    // 2026-12-05：host 与池同一份 profileEnv（同进程 worker 只可能经 manager 子进程继承 env）。
    if (profile.model !== undefined) env.CHANCELLOR_LLM_MODEL = profile.model;
    if (profile.modelRoute) {
      env.CHANCELLOR_LLM_BASE_URL = profile.modelRoute.baseUrl;
      env.CHANCELLOR_LLM_KEY_ENV = profile.modelRoute.keyEnv;
      const key = process.env[profile.modelRoute.keyEnv]?.trim();
      if (key) env.CHANCELLOR_LLM_API_KEY = key;
    }
  }
  return env;
}

function readPermission(
  raw: string | undefined,
  fallback: EmployeePermission,
): EmployeePermission {
  const value = raw?.trim().toLowerCase();
  if (value === "read" || value === "edit" || value === "full") return value;
  return fallback;
}

/** 单个 worker 超时，默认 10 分钟。 */
export const WORKER_TIMEOUT_MS = readEnvInt("CHANCELLOR_WORKER_TIMEOUT_MS", 10 * 60_000);

/**
 * 外部 CLI 的单票超时（M2a，2026-11-22）：空闲 + 总时长两个上限，0 = 该项不限。
 * 本机池走 supervisor 自己的 idle / max 口径，不用这两个值。
 */
export const WORKER_IDLE_TIMEOUT_MS = readEnvIntUnlimited(
  "CHANCELLOR_WORKER_IDLE_MS",
  10 * 60_000,
);

/** 外部 CLI 单票总时长上限，默认 60 分钟；0 = 不限。 */
export const WORKER_MAX_TIMEOUT_MS = readEnvIntUnlimited(
  "CHANCELLOR_WORKER_MAX_MS",
  60 * 60_000,
);

/**
 * 下游提示里注入「上游已验收落盘的产物路径清单」（2026-11-08 扫尾批 8e）。
 * 默认开；CHANCELLOR_UPSTREAM_ARTIFACTS=false 回滚成只注入 REPORT 原文。
 * 每次调用都读 env：测试要在同一进程里翻开关，模块级常量读不了第二遍。
 */
export function upstreamArtifactsEnabled(): boolean {
  return readBool(process.env.CHANCELLOR_UPSTREAM_ARTIFACTS, true);
}

/**
 * 外部 CLI 续跑（2026-11-08 扫尾批 8f）。默认开；
 * `CHANCELLOR_RESUME_EXTERNAL=false` 时外部单一律重派新单（不传 `-r`）。
 * 每次调用都读 env：测试要在同一进程里翻开关，模块级常量读不了第二遍。
 */
export function externalResumeEnabled(): boolean {
  return readBool(process.env.CHANCELLOR_RESUME_EXTERNAL, true);
}

/**
 * 外部 CLI 流式事件（2026-11-23）：默认开；`CHANCELLOR_CLI_STREAM_EVENTS=false/0/off`
 * 关闭所有 CLI 的事件采集、steps.jsonl 与 UI 步骤，回到「只有最终结果」的形态。
 * 每次调用都读 env：界面开关（plugins.json 登记、scope=core）写回 env 后即时生效。
 */
export function cliStreamEventsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readBool(env.CHANCELLOR_CLI_STREAM_EVENTS, true);
}

/**
 * 外部 CLI / ACP 终态合成（2026-12-12 F 第 3 档）。缺省开；
 * `EXTERNAL_REPORT_SYNTH=false/0/off` 回到旧行为：不造合成 `agent.message`，
 * 终态只由 settle 的汇报承载。每次调用都读 env，测试可在同一进程里翻开关。
 */
export function externalReportSynthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readBool(env.EXTERNAL_REPORT_SYNTH, true);
}

/**
 * ACP 协议驱动总开关（2026-12-07 协议型工人 P1）：默认 **false**。
 * 关闭时 createEmployee / capabilitiesOf 完全走 2026-12-07 之前的一次性实现；
 * 打开后只有 `EXECUTOR_ACP_KINDS` 里列出的档位换成 ACP。
 */
export function executorAcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readBool(env.EXECUTOR_ACP, false);
}

/**
 * 允许走 ACP 的档位（逗号分隔，默认 opencode + 2026-12-09 实测通过的三档）。
 * CodeBuddy / Qoder CN 实测通过前只能显式配置，不进默认值。
 */
export function executorAcpKinds(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.EXECUTOR_ACP_KINDS;
  if (raw === undefined || raw.trim() === "") {
    return ["opencode", "qwen", "kimi", "minimax"];
  }
  const kinds = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return kinds.length > 0 ? kinds : ["opencode", "qwen", "kimi", "minimax"];
}

/** 某档是否应走 ACP：总开关 + 允许列表双闸。 */
export function acpEnabledFor(kind: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return executorAcpEnabled(env) && executorAcpKinds(env).includes(kind.trim().toLowerCase());
}

/** 每轮 watchdog：默认 600 秒；到点先 session/cancel，5 秒不退再杀树。 */
export function acpTurnTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return readSecondsMs(env.CHANCELLOR_ACP_TURN_TIMEOUT_S, 600);
}

/** 审批等待：默认 300 秒；到点按 cancelled（fail-closed）。 */
export function acpPermissionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return readSecondsMs(env.CHANCELLOR_ACP_PERMISSION_TIMEOUT_S, 300);
}

/** 默认最大任务数。 */
export const MAX_TASKS_DEFAULT = 5;

/** 依赖感知并行的上限（2026-11-03 方案 §5.4：最多 3 路）。 */
export const MAX_PARALLEL_TASKS = readEnvInt("CHANCELLOR_MAX_PARALLEL_TASKS", 3);

/** 执行隔离方式：worktree（git 项目默认）或 direct（老行为/非 git 项目）。 */
export const TASK_ISOLATION: "worktree" | "direct" =
  process.env.CHANCELLOR_TASK_ISOLATION?.trim().toLowerCase() === "direct"
    ? "direct"
    : "worktree";

/** 租约心跳间隔。 */
export const LEASE_HEARTBEAT_MS = readEnvInt("CHANCELLOR_LEASE_HEARTBEAT_MS", 30_000);

/** 心跳停多久算持有者已死；默认两个心跳周期 + 宽限。 */
export const LEASE_STALE_MS = readEnvInt("CHANCELLOR_LEASE_STALE_MS", 5 * 60_000);

/**
 * 崩溃恢复策略（2026-11-03 方案 §5.7）：
 * - auto-before-merge（默认）：没跨过「合并进项目」就自动续一次；
 * - always-ask：一律等人确认；
 * - never：不自动续跑，只标中断。
 */
export type ResumePolicy = "auto-before-merge" | "always-ask" | "never";
export const DELEGATION_RESUME_POLICY: ResumePolicy = readResumePolicy(
  process.env.DELEGATION_RESUME_POLICY,
);

function readResumePolicy(raw: string | undefined): ResumePolicy {
  const value = raw?.trim().toLowerCase();
  if (value === "always-ask" || value === "never") return value;
  return "auto-before-merge";
}

function readEnvInt(name: string, fallback: number): number {
  return readPositiveInt(process.env[name], fallback);
}

/** 只认 false / 0 / no / off 为关；其余（含未设置）走默认值。 */
function readBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const value = raw.trim().toLowerCase();
  if (value === "") return fallback;
  return !["false", "0", "no", "off"].includes(value);
}

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** 秒 → 毫秒；允许小数（单测用 0.05 秒），0 / 负数 / 非数字回落默认值。 */
function readSecondsMs(raw: string | undefined, fallbackS: number): number {
  if (raw === undefined || raw.trim() === "") return fallbackS * 1000;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.floor(seconds * 1000)
    : fallbackS * 1000;
}

/** E 批 O2：编排总闸（chancellor 侧读裸 env；apps/server 侧用 flagEnabled 活读）。 */
export function orchestrationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readBool(env.ORCHESTRATION_ENABLED, true);
}

/** E 批 O2：默认预算，env 可覆盖上限；onExceed 只认三档。 */
export function defaultOrchBudget(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.ORCH_ON_EXCEED?.trim().toLowerCase();
  const onExceed = raw === "degrade" || raw === "escalate" ? raw : "pause";
  return {
    maxTokens: readPositiveInt(env.ORCH_MAX_TOKENS, 200_000),
    maxMinutes: readPositiveInt(env.ORCH_MAX_MINUTES, 30),
    maxToolCalls: readPositiveInt(env.ORCH_MAX_TOOL_CALLS, 200),
    onExceed,
  } as const;
}

/** E 批 O2：双闸上限；0 / 负数按默认。 */
export function orchLimits(env: NodeJS.ProcessEnv = process.env): {
  maxTickets: number;
  maxProcesses: number;
} {
  return {
    maxTickets: readPositiveInt(env.ORCH_MAX_TICKETS, 3),
    maxProcesses: readPositiveInt(env.ORCH_MAX_PROCESSES, 6),
  };
}

/**
 * 超时类 env：0 / 负数本身是"不限"的合法写法，不能像 readPositiveInt 那样回落默认值。
 * 只有空值或非数字才回落默认。
 */
function readEnvIntUnlimited(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.floor(value) : fallback;
}
