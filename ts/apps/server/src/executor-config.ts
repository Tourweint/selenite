/**
 * 执行器运行时配置（2026-11-16 多 CLI 打手适配）。
 *
 * 用户口径：桌面端要能选"派活用哪个 CLI"、每个 CLI 用什么模型 / 权限。
 * 落点 `.data/executor.json`；文件不存在或 `EXECUTOR_CONFIG=false` 时回落到现有 env
 * （`CHANCELLOR_EMPLOYEE` / `CHANCELLOR_*_MODEL` / `CHANCELLOR_*_PERMISSION`），
 * 行为与加这层之前一致。
 *
 * 为什么是全局默认 + 建单快照，不是按单选择：
 * 现有任务中心没有"这张单选谁"的交互；先把用户要的"设置里能选"做对。
 * 建单时把 employee / profile 交给 chancellor，续跑按原单快照走——换默认只影响新单。
 *
 * 模型分工（2026-11-19）：规划 / 对话仍用 `readLlmConfig()` 的默认模型；
 * 本机执行器池（pool）的派活工人单独一条"干活模型"，留空 = 跟随默认
 * （`EXECUTOR_NATIVE_FOLLOW_DEFAULT=false` 回滚到启动 env，变量名沿用旧称），
 * 非空 = 单独模型。显式模型按 `providerId`（或模型 id）解析到已连接供应商，
 * 带 `modelRoute` 给池进程；这样跨供应商不再只吃启动 env 的百炼。
 *
 * 2026-11-23：旧的 native（每票一个 worker 子进程）退役，本机只有 pool 一档。
 *
 * 刻意不做：
 * - 不在这里探测 CLI 登录状态 / 版本（会拖慢设置页；失败由任务中心的汇报如实显示）；
 * - 外部 CLI 的模型清单不进页自动拉：probe 端点（executor-probe.ts）只在用户点箭头 /
 *   点检测时跑；模型是自由文本，留空 = 跟随该 CLI 自己的配置。
 *   pool 的清单来自已连接供应商目录，同样不 spawn CLI。
 *
 * 界面措辞（2026-11-16 用户口径）：不叫「执行器」——它就是一个普通工人，
 * 界面与系统提示统一说「默认派给谁 / 派活默认交给」。
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  EmployeePermission,
  EmployeeProfile,
} from "@lifediary/chancellor/types";
import { capabilitiesOf } from "@lifediary/chancellor/employee/index";
import { acpEnabledFor } from "@lifediary/chancellor/config";
import {
  normalizeCustomExecutors,
  normalizeExecutorBin,
} from "./custom-executor.ts";
import { providerCatalog, readLlmConfig } from "@lifediary/llm";
import { workerRuntimeAllows } from "@lifediary/core/flags";
import { partnerAvatarProblem } from "@lifediary/shared";

/** 内置清单（2026-12-05 起是"内置"清单，不再是执行器全集）。 */
export const EXECUTOR_KINDS = [
  "pool",
  // 2026-12-05 双运行时方案 §六步 4：host 登记在枚举里，`WORKER_RUNTIME=host / both`
  // 时可选；单档 pool 由 `isSelectableExecutorKind()` 挡掉。
  "host",
  "codebuddy",
  "qoder-intl",
  "qoder-cn",
  "claude-code",
  "codex",
  "opencode",
  "doubao",
  // 2026-12-09 一次性外部 CLI（不是 ACP）：Copilot / PI / Amp。
  "copilot",
  "pi",
  "amp",
  "qwen",
  "kimi",
  "minimax",
  "phone",
  "mcp",
] as const;

/**
 * 2026-12-05 可插拔执行器：执行器 id 不再闭集（自定义 CLI 也是合法 id）。
 * 编译期不再拦未知 id；靠 `isKnownExecutorId()` / loaded 状态在运行时兜底。
 */
export type ExecutorKind = string;

/** 内置 CLI 适配器（可加载 / 可卸载；不含 pool / host / phone / mcp）。 */
export const BUILTIN_CLI_KINDS = [
  "codebuddy",
  "qoder-intl",
  "qoder-cn",
  "claude-code",
  "codex",
  "opencode",
  "doubao",
  // 2026-12-09：Copilot / PI / Amp 都是一次性适配器，可加载 / 可卸载。
  "copilot",
  "pi",
  "amp",
  "qwen",
  "kimi",
  "minimax",
] as const;

/** 运行时条目：常驻 / 同进程，不可移除。 */
export const RUNTIME_EXECUTOR_KINDS = ["pool", "host"] as const;

/** 部署形态：只由 .env 指定，不进页面注册表。 */
export const DEPLOYMENT_EXECUTOR_KINDS = ["phone", "mcp"] as const;

/**
 * 旧配置没有 `loaded` 键时的默认已加载集合（2026-12-05 用户口径）：
 * 现有内置 CLI 全部加载，**Qoder 两项默认未加载**（留在未加载名单，扫描后可添加）。
 * 2026-12-09：qwen / kimi / minimax 三档 ACP 已验证可用，默认已加载。
 * 2026-12-09：Copilot / PI / Amp 与豆包同口径进默认已加载（都在 PATH）。
 * 旧 `.data/executor.json` 里写死的 loaded 不会自动迁移（部署侧补）。
 */
export const DEFAULT_LOADED_EXECUTOR_KINDS = [
  "pool",
  "host",
  "codebuddy",
  "claude-code",
  "codex",
  "opencode",
  "doubao",
  "copilot",
  "pi",
  "amp",
  "qwen",
  "kimi",
  "minimax",
] as const;

/** 界面能选的本地执行器；phone / mcp 是部署形态，只在 env 里切。
 *  2026-12-05 四档开关：host 也在这张表里，但 `isSelectableExecutorKind()` 只在
 *  `WORKER_RUNTIME` 含 host（host / both）时放行；单档 pool 时它仍出现在 executorView 的
 *  kinds 里（`defaultable` 恒 true），选中由 PUT 自动改 both。 */
export const SELECTABLE_EXECUTOR_KINDS = [
  "pool",
  "host",
  "codebuddy",
  "qoder-intl",
  "qoder-cn",
  "claude-code",
  "codex",
  "opencode",
  "doubao",
  "copilot",
  "pi",
  "amp",
  "qwen",
  "kimi",
  "minimax",
] as const;

export type SelectableExecutorKind = (typeof SELECTABLE_EXECUTOR_KINDS)[number];

/**
 * 回滚开关（2026-12-05 可插拔执行器）：false/0/off = 忽略 `loaded`，回到静态清单
 * （现有内置 CLI 全部可选，含 Qoder；不返回未加载段，load / unload 端点 400）。
 * 只读 env，不改 plugins.json。
 */
export function executorPluginsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envSwitchOn("EXECUTOR_PLUGINS", env);
}

/**
 * 回滚开关（2026-12-05 自定义执行器）：false/0/off = 不返回自定义条目、custom 写端点 400；
 * 自定义定义仍留在文件里（关掉再开原样回来）。
 */
export function executorCustomEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envSwitchOn("EXECUTOR_CUSTOM", env);
}

function envSwitchOn(key: string, env: NodeJS.ProcessEnv): boolean {
  const raw = (env[key] ?? "").trim().toLowerCase();
  return !["false", "0", "off"].includes(raw);
}

/** 已知 id = 内置清单（含 pool / host / phone / mcp）或已定义的自定义 id。 */
export function isKnownExecutorId(
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
  config?: ExecutorConfig,
): boolean {
  if (isExecutorKind(raw)) return true;
  const cfg = config ?? readExecutorConfig(env);
  return cfg.custom.some((def) => def.id === raw);
}

/** 是否在「已加载」集合里。phone / mcp 是部署形态，恒为 false；plugins 关闭时按静态清单。 */
export function isLoadedExecutorId(
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
  config?: ExecutorConfig,
): boolean {
  if (raw === "phone" || raw === "mcp") return false;
  const cfg = config ?? readExecutorConfig(env);
  if (!executorPluginsEnabled(env)) return isKnownExecutorId(raw, env, cfg);
  return cfg.loaded.includes(raw);
}

/**
 * 界面能选的执行器 = 已知 + 已加载 + 运行时允许（2026-12-05 可插拔执行器）。
 * host 仍受四档开关管；phone / mcp 只由 .env 指定，恒不可选。
 * 自定义执行器在 EXECUTOR_CUSTOM=false 时不可选。
 */
export function isSelectableExecutorKind(
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
  config?: ExecutorConfig,
): boolean {
  if (raw === "phone" || raw === "mcp") return false;
  const cfg = config ?? readExecutorConfig(env);
  if (!isKnownExecutorId(raw, env, cfg)) return false;
  if (!executorCustomEnabled(env) && cfg.custom.some((def) => def.id === raw)) {
    return false;
  }
  if (!executorPluginsEnabled(env)) {
    return (
      (SELECTABLE_EXECUTOR_KINDS as readonly string[]).includes(raw) &&
      (raw !== "host" || workerRuntimeAllows("host", env))
    );
  }
  if (!cfg.loaded.includes(raw)) return false;
  return raw !== "host" || workerRuntimeAllows("host", env);
}

export type ExecutorOrigin = "runtime" | "builtin" | "custom" | "deployment";

export interface ExecutorKindInfo {
  id: ExecutorKind;
  label: string;
  /** 界面下拉是否可选；false = 只显示当前值 + 说明。 */
  selectable: boolean;
  /**
   * 「可设为默认」标记（2026-12-05 双运行时方案 §七）：下拉按它过滤，而不是按 selectable。
   * host 恒为 true（选中后服务端自动写 `WORKER_RUNTIME=both`），即使当前运行时没开。
   */
  defaultable: boolean;
  /** null = 权限档固定，不画控件。 */
  permissions: EmployeePermission[] | null;
  /**
   * 界面上实际可选的权限档（2026-11-23 按厂商收口）：`value` 仍是内部三值，
   * `label` / `hint` 是该 CLI 自己的档名与含义。缺省 = 前端回落 `permissions`。
   * 内部契约与执行映射不变：豆包历史配置里的 read 仍按 ask_risky 执行。
   */
  permissionOptions?: { value: EmployeePermission; label: string; hint?: string }[];
  modelHint: string;
  /** 卡片上的边界说明（Claude 额度等）。 */
  note?: string;
  /** 2026-12-05 注册表分类：运行时 / 内置 CLI / 自定义 / 部署形态。 */
  origin: ExecutorOrigin;
  /** 是否在「已加载」集合里（view 按配置 / 开关叠加；静态表只给缺省）。 */
  loaded: boolean;
  /** 页面能否「移除」：pool / host / phone / mcp 为 false。 */
  removable: boolean;
  /** 该适配器是否需要显式命令路径（Qoder 两项为 true）。 */
  requiresBin: boolean;
  /** 仅外部 CLI / 自定义：真实接入方式（acp / 流式 / 非交互；2026-12-17）。 */
  mode?: "acp" | "stream" | "oneshot";
  /** 自定义条目的完整定义（页面编辑用）。 */
  custom?: CustomExecutorDef;
}

type ExecutorKindBaseInfo = Omit<
  ExecutorKindInfo,
  "origin" | "loaded" | "removable" | "requiresBin" | "custom" | "defaultable"
>;

const EXECUTOR_KIND_BASE_INFO: ExecutorKindBaseInfo[] = [
  {
    id: "pool",
    // 2026-12-08：显示名改「进程外运行时」（内部 id 仍是 pool；旧票快照不回填）。
    // 它不是外部 CLI，体检等只针对 CLI 的功能都不把它算进来。
    label: "进程外运行时",
    selectable: true,
    permissions: null,
    modelHint: "留空跟随默认模型；例如 deepseek-v4.1-flash",
    note:
      "新派出去的底层工人默认都在这里跑：一进程同时只跑一票，进程跨票复用，" +
      "并发上限由进程数决定（WORKER_POOL_SIZE）。每个进程自带 SQLite 与工具白名单，" +
      "崩了只影响在跑的那一票。前端「新建任务」和总管/执事派活都走它。",
  },
  {
    id: "codebuddy",
    label: "CodeBuddy",
    selectable: true,
    permissions: ["read", "edit", "full"],
    permissionOptions: [
      { value: "read", label: "只读", hint: "dontAsk：写文件 / 跑命令都被拒" },
      { value: "edit", label: "可改", hint: "acceptEdits：能写文件，跑命令被拒" },
      { value: "full", label: "全权", hint: "bypassPermissions：写文件与命令都放行" },
    ],
    modelHint: "例如 deepseek-v4.1-flash",
    note:
      "权限档走 --permission-mode（2026-11-23 真机实测）；不再固定带 -y（-y 不改变档位效果）。" +
      "dontAsk / plan 的拒绝不进 permission_denials，只体现在正文里，裁决时别只看失败标记。",
  },
  {
    id: "qoder-intl",
    label: "Qoder",
    selectable: true,
    permissions: ["read", "edit", "full"],
    permissionOptions: [
      { value: "read", label: "只读", hint: "dont_ask：写文件 / 跑命令都被拒" },
      { value: "edit", label: "可改", hint: "accept_edits：能写文件，命令被拦" },
      { value: "full", label: "全权", hint: "bypass_permissions：写文件与命令都放行" },
    ],
    modelHint: "例如 DeepSeek-Flash",
    note:
      "权限档走 --permission-mode（2026-11-23 真机实测）；纯问答路径仍固定 dont_ask。" +
      "accept_edits 下命令被拦时 permission_denials 可能为空，裁决时别只看失败标记。",
  },
  {
    id: "qoder-cn",
    label: "QoderCN",
    selectable: true,
    permissions: ["read", "edit", "full"],
    permissionOptions: [
      { value: "read", label: "只读", hint: "dont_ask：写文件 / 跑命令都被拒" },
      { value: "edit", label: "可改", hint: "accept_edits：能写文件，命令被拦" },
      { value: "full", label: "全权", hint: "bypass_permissions：写文件与命令都放行" },
    ],
    modelHint: "例如 DeepSeek-Flash",
    note:
      "登录态与国际版独立；权限档与国际版同一套 --permission-mode" +
      "（2026-11-23 三档都实测过写文件 / 跑命令）。" +
      "accept_edits 下命令被拦时 permission_denials 可能为空，裁决时别只看失败标记。",
  },
  {
    id: "claude-code",
    label: "Claude Code",
    selectable: true,
    permissions: ["read", "edit", "full"],
    permissionOptions: [
      { value: "read", label: "只读", hint: "plan 模式：不改文件" },
      { value: "edit", label: "可改", hint: "acceptEdits：写项目不问" },
      { value: "full", label: "全权", hint: "dangerously-skip：命令也不问" },
    ],
    modelHint: "留空跟随 ~/.claude/settings.json；可填 fable / opus / sonnet / haiku 或全名",
    note:
      "订阅登录下 claude -p 按约 1.8–2.9 倍额度计（entrypoint sdk-cli）；API Key 计费不受影响。" +
      "省额度的交互式 TUI 桥本批刻意不做。",
  },
  {
    id: "codex",
    label: "Codex CLI",
    selectable: true,
    permissions: ["read", "edit", "full"],
    permissionOptions: [
      { value: "read", label: "只读", hint: "read-only：不改文件" },
      { value: "edit", label: "可改", hint: "workspace-write：可写工作区" },
      { value: "full", label: "全权", hint: "danger-full-access：全部放行" },
    ],
    modelHint: "留空跟随 ~/.codex/config.toml；例如 gpt-5.1-codex",
  },
  {
    id: "opencode",
    label: "OpenCode",
    selectable: true,
    permissions: ["read", "edit", "full"],
    // 2026-11-23：edit / full 都走 --auto，界面上不再画第三段（历史 edit 值仍可执行）。
    permissionOptions: [
      { value: "read", label: "只读", hint: "--agent plan：不改文件" },
      { value: "full", label: "全权", hint: "--auto：写文件与命令都不问" },
    ],
    modelHint: "provider/model，例如 alibaba-cn/deepseek-v4.1-flash",
    note: "权限档：只读 = plan agent；可改 / 全权都用 --auto（OpenCode 不区分这两档）。",
  },
  {
    // 2026-12-09 ACP 三档：只有 ACP 一种形态，没有一次性实现；ACP 关掉时派单会明确报错。
    id: "qwen",
    label: "Qwen Code",
    selectable: true,
    permissions: null, // ACP 逐次审批（session/request_permission），不吃预设权限档
    modelHint: "ACP 模式：模型跟随 Qwen 自己的 settings.json；此字段不生效",
    note:
      "ACP 协议驱动（qwen --acp，0.29.6 实测）。需 EXECUTOR_ACP=true 且本档在 EXECUTOR_ACP_KINDS；" +
      "没有一次性实现，关掉 ACP 时派单会报「只支持 ACP」。审批走 ACP session/request_permission。",
  },
  {
    id: "kimi",
    label: "Kimi Code",
    selectable: true,
    permissions: null,
    modelHint: "ACP 模式：模型跟随 Kimi 自己的 config.toml（KIMI_CODE_HOME）；此字段不生效",
    note:
      "ACP 协议驱动（kimi acp，2.9.1 实测）。需 KIMI_CODE_HOME 指向配置目录（见 .env）；" +
      "需 EXECUTOR_ACP=true 且本档在 EXECUTOR_ACP_KINDS。",
  },
  {
    id: "minimax",
    label: "MiniMax Code",
    selectable: true,
    permissions: null,
    modelHint: "ACP 模式：模型跟随 MiniMax 自己的 config.yaml（MINIMAX_DATA_DIR）；此字段不生效",
    note:
      "ACP 协议驱动（mcode acp，0.8.5 实测）；启动解析到 current 版本 node 入口，不 spawn .cmd。" +
      "需 MINIMAX_DATA_DIR 指向配置目录（见 .env）；需 EXECUTOR_ACP=true 且本档在 EXECUTOR_ACP_KINDS。",
  },
  {
    id: "doubao",
    label: "豆包 CLI",
    selectable: true,
    permissions: ["read", "edit", "full"],
    // 2026-11-23：豆包没有只读档（历史 read 配置按 ask_risky 执行），界面不提供「只读」。
    permissionOptions: [
      { value: "edit", label: "风险确认", hint: "ask_risky：写文件 / 跑命令前先问" },
      { value: "full", label: "全部允许", hint: "always_allow：不再询问" },
    ],
    modelHint:
      "模型 id，例如 person-deepseek-v4-1-flash-261017（默认 DeepSeek V4.1 Flash）",
    note:
      "豆包没有只读档（历史配置里的 read 按 ask_risky 执行），普通文件写入仍会执行。" +
      "stdout 走临时文件落盘（Windows 管道会报 internal_error）；" +
      "模型 id 必须带 person- 前缀，不能用显示名。",
  },
  {
    // 2026-12-09 一次性执行器：Copilot / PI / Amp 各自有 run 适配器（不是 ACP），
    // 权限只有 edit / full 两档（没有真只读）；Amp 的权限跟随自己的设置，没有每调用开关。
    id: "copilot",
    label: "Copilot CLI",
    selectable: true,
    permissions: ["edit", "full"],
    permissionOptions: [
      { value: "edit", label: "可改", hint: "--allow-all-tools --allow-all-paths：写文件/跑命令放行" },
      { value: "full", label: "全权", hint: "--allow-all：文件/命令/URL 全放行" },
    ],
    modelHint: "留空跟随 ~/.copilot/settings.json；例如 magpie/auto/deepseek-v4.1-flash",
    note: "一次性执行器（2026-12-09）：-p 提示 + --output-format json；支持 --resume 续跑。不是 ACP。",
  },
  {
    id: "pi",
    label: "Pi",
    selectable: true,
    permissions: ["edit", "full"],
    permissionOptions: [
      { value: "edit", label: "可改", hint: "--tools read,grep,find,ls,edit,write" },
      { value: "full", label: "全权", hint: "不限制 --tools" },
    ],
    modelHint: "留空跟随 ~/.pi/agent/models.json；例如 magpie/auto/deepseek-v4.1-flash",
    note: "一次性执行器（2026-12-09）：-p --mode json + stdin；支持 --session 续跑。不是 ACP。",
  },
  {
    id: "amp",
    label: "Amp CLI",
    selectable: true,
    permissions: null, // 权限跟随 Amp 设置（amp.dangerouslyAllowAll），没有每调用开关
    modelHint: "留空跟随 Amp 设置；例如 provider/name",
    note: "一次性执行器（2026-12-09）：amp -x 文本输出；没有 session id，续跑按重派。不是 ACP；权限跟随 Amp 设置。",
  },
  {
    // 2026-12-05 双运行时方案 §七：host 是四档开关（WORKER_RUNTIME=host / both）打开的本机运行时；
    // executorView 恒列出它，`selectable` 按运行时是否已开算，`defaultable` 恒 true
    //（作为默认时服务端自动写 WORKER_RUNTIME=both）。与池同一套工具面 / 提示词 / 模型分工，
    // 差别只是不另起进程（方案 §4）。
    id: "host",
    label: "进程内运行时",
    selectable: false,
    permissions: null,
    modelHint: "与进程外运行时同一份模型分工：留空跟随默认模型",
    note:
      "本机运行时的进程内档：与宿主同进程、独立 Harness（.data/worker-host/host.sqlite），" +
      "并发由 WORKER_HOST_SIZE 控制（默认 1，1–8）。失败半径是整个服务进程。" +
      "由「派活运行时」（WORKER_RUNTIME=host / both）开启；CHANCELLOR_EMPLOYEE=host 仍可作环境播种。",
  },
  {
    id: "phone",
    label: "手机",
    selectable: false,
    permissions: null,
    modelHint: "",
    note: "部署形态：由 .env 的 CHANCELLOR_EMPLOYEE=phone 指定，界面不改。",
  },
  {
    id: "mcp",
    label: "MCP 服务",
    selectable: false,
    permissions: null,
    modelHint: "",
    note: "部署形态：由 .env 的 CHANCELLOR_EMPLOYEE=mcp 指定，界面不改。",
  },
];

/**
 * 2026-12-05 注册表：静态表补 origin / loaded / removable / requiresBin。
 * `loaded` 只是缺省值（旧配置没有 loaded 键时的默认集合），`executorView()` 会按
 * 实际配置与开关覆盖；Qoder 两项默认未加载。
 */
export const EXECUTOR_KIND_INFO: ExecutorKindInfo[] = EXECUTOR_KIND_BASE_INFO.map(
  (info) => ({ ...info, ...executorKindTraits(info.id) }),
);

function executorKindTraits(
  id: ExecutorKind,
): Pick<ExecutorKindInfo, "origin" | "loaded" | "removable" | "requiresBin" | "defaultable"> {
  if (id === "pool" || id === "host") {
    // 两个本机运行时都可设为默认；host 恒可设（选中会自动写 WORKER_RUNTIME=both）。
    return { origin: "runtime", loaded: true, removable: false, requiresBin: false, defaultable: true };
  }
  if (id === "phone" || id === "mcp") {
    return { origin: "deployment", loaded: false, removable: false, requiresBin: false, defaultable: false };
  }
  return {
    origin: "builtin",
    loaded: (DEFAULT_LOADED_EXECUTOR_KINDS as readonly string[]).includes(id),
    removable: true,
    // 2026-12-09：qwen / minimax 的 PATH 上多是包装 .cmd，允许页面写路径（与 Qoder 同）；
    // kimi 装的是真 exe，不需要。
    requiresBin:
      id === "qoder-intl" || id === "qoder-cn" || id === "qwen" || id === "minimax",
    defaultable: (DEFAULT_LOADED_EXECUTOR_KINDS as readonly string[]).includes(id),
  };
}

/** 仅 ACP 形态的三档：即使 EXECUTOR_ACP 关着也按 ACP 计算（2026-12-17）。 */
const ACP_ONLY_EXECUTOR_KINDS: ReadonlySet<string> = new Set(["qwen", "kimi", "minimax"]);
/** 逐行吐出步骤的内置 CLI（非 ACP；2026-12-17 全部流式档）。 */
const STREAM_EXECUTOR_KINDS: ReadonlySet<string> = new Set([
  "claude-code",
  "codex",
  "opencode",
  "codebuddy",
  "qoder-intl",
  "qoder-cn",
  "doubao",
  "copilot",
  "pi",
  "amp",
]);

/** 外部 CLI 的「模式」：ACP 命中 / ACP 专属 → acp；内置流式档 → stream；自定义 → oneshot。 */
function executorModeOf(id: string, env: NodeJS.ProcessEnv): "acp" | "stream" | "oneshot" {
  if (acpEnabledFor(id, env) || ACP_ONLY_EXECUTOR_KINDS.has(id)) return "acp";
  if (STREAM_EXECUTOR_KINDS.has(id)) return "stream";
  return "oneshot";
}

/** 自定义 CLI 的落盘定义（2026-12-05 可插拔执行器 §四）：通用模板适配器。 */
export interface CustomExecutorDef {
  id: string;
  label: string;
  command: string;
  args: string[];
  promptMode: "arg" | "stdin";
  modelArgs?: string[];
  permissions?: Partial<Record<EmployeePermission, string[]>>;
  output: { format: "text" } | { format: "json"; field: string };
  models?: string[];
  doctorArgs?: string[];
  timeoutS?: number;
  stdout?: "pipe" | "file";
}

/**
 * 执行器 profile 的界面/文件形状：chancellor 的 EmployeeProfile + 本机池用的
 * 供应商 id（2026-11-19 模型分工；2026-11-23 从 native 平移到 pool）+ 命令路径覆盖。
 * `providerId` 只用来把干活模型解析到 baseUrl/keyEnv，不会作为密钥或进程参数下发；
 * `bin` 是用户 / 扫描写下的可执行文件路径（Qoder 添加时由页面写入）。
 */
export interface ExecutorProfile extends EmployeeProfile {
  providerId?: string;
  bin?: string;
  /** 2026-12-08：头像（PNG data URL，≤256px / ≤128KiB）；null / 缺省 = 用首字。 */
  avatar?: string;
}

export interface ExecutorConfig {
  employee: ExecutorKind;
  /** 2026-12-05：已加载的执行器 id（内置 CLI + 自定义；pool 始终保留）。 */
  loaded: string[];
  profiles: Record<string, ExecutorProfile>;
  /** 自定义 CLI 定义；旧文件没有这个键时为空数组。 */
  custom: CustomExecutorDef[];
}

export interface ExecutorView {
  enabled: boolean;
  /** 2026-12-08：头像功能开关（EXECUTOR_AVATAR=false 时 profiles 不带 avatar）。 */
  avatarEnabled: boolean;
  employee: ExecutorKind;
  profiles: Record<string, ExecutorProfile>;
  kinds: ExecutorKindInfo[];
  /** true = 当前执行器来自部署 env 的 phone / mcp，界面选择不生效。 */
  locked: boolean;
  lockedReason?: string;
  /** 当前生效的配置文件路径（排障用；不含密钥）。 */
  path: string;
}

/** 派单时解析本机池干活模型的外部依赖（单测注入，生产走 provider.ts）。 */
export interface ExecutorDispatchDeps {
  /** 当前运行时主选；缺省读 `.data/runtime.json`。 */
  currentModel?: () => { provider: string; modelId: string } | null;
  /** 已连接供应商里找模型路由；缺省读 providers.json + env key。 */
  modelRoute?: (
    providerId: string | null,
    modelId: string,
  ) => { baseUrl: string; keyEnv: string } | null;
}

interface CacheEntry {
  path: string;
  mtimeMs: number;
  size: number;
  config: ExecutorConfig;
}

let cache: CacheEntry | null = null;

/** 回滚开关：false/0/off = 不读文件，一律 env。 */
export function executorConfigEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.EXECUTOR_CONFIG ?? "").trim().toLowerCase();
  return !["false", "0", "off"].includes(raw);
}

/**
 * 回滚开关（2026-12-08 头像可换）：false/0/off = 忽略 `profiles[id].avatar`
 * （读视图不带、PUT 忽略该字段、归一化时丢弃）；默认开。
 */
export function executorAvatarEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.EXECUTOR_AVATAR ?? "").trim().toLowerCase();
  return !["false", "0", "off"].includes(raw);
}

export function executorConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.EXECUTOR_CONFIG_PATH?.trim() || ".data/executor.json");
}

/** 每次派单懒读，带 mtime+size 缓存；文件坏了 / 没权限 → 回落 env，不抛。 */
export function readExecutorConfig(
  env: NodeJS.ProcessEnv = process.env,
): ExecutorConfig {
  const fallback = normalizeConfig(null, env);
  if (!executorConfigEnabled(env)) return fallback;

  const path = executorConfigPath(env);
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return fallback;
  }
  if (
    cache &&
    cache.path === path &&
    cache.mtimeMs === stat.mtimeMs &&
    cache.size === stat.size
  ) {
    return cache.config;
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    const config = normalizeConfig(raw, env);
    cache = { path, mtimeMs: stat.mtimeMs, size: stat.size, config };
    return config;
  } catch {
    return fallback;
  }
}

/**
 * 写配置（原子替换）；返回写入后的规范化结果。关闭时抛错，由端点转 400。
 * 2026-12-05：只更新 `employee` / `profiles`，merge 时保留当前 `loaded` / `custom`，
 * 并对单个 profile 做浅合并（前端没带 bin 时不会被冲掉）。
 */
export function writeExecutorConfig(
  input: unknown,
  env: NodeJS.ProcessEnv = process.env,
): ExecutorConfig {
  if (!executorConfigEnabled(env)) {
    throw new Error("派活设置已关闭（EXECUTOR_CONFIG=false）");
  }
  const current = readExecutorConfig(env);
  const merged = mergeInput(input, current, env);
  const config = normalizeConfig(merged, env);
  persistExecutorConfig(config, env);
  return config;
}

/**
 * 写一份完整配置（2026-12-05 load / unload / 自定义 CRUD 用）：
 * `loaded` / `custom` / `profiles` 以调用方给的为准（删除 profile 能生效），
 * 归一后原子落盘；关闭时同样抛错。
 */
export function writeExecutorConfigFull(
  input: ExecutorConfig,
  env: NodeJS.ProcessEnv = process.env,
): ExecutorConfig {
  if (!executorConfigEnabled(env)) {
    throw new Error("派活设置已关闭（EXECUTOR_CONFIG=false）");
  }
  const config = normalizeConfig(input, env);
  persistExecutorConfig(config, env);
  return config;
}

function persistExecutorConfig(config: ExecutorConfig, env: NodeJS.ProcessEnv): void {
  const path = executorConfigPath(env);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  renameSync(temp, path);
  try {
    const stat = statSync(path);
    cache = { path, mtimeMs: stat.mtimeMs, size: stat.size, config };
  } catch {
    cache = null;
  }
}

/**
 * 回滚开关（2026-11-19 模型分工）：false/0/off = 池的模型框留空时回到旧行为
 * （不覆盖池进程的启动 env）；默认开 = 留空跟随运行时默认模型。
 * 变量名沿用 `EXECUTOR_NATIVE_FOLLOW_DEFAULT`（旧执行器叫 native），不改名以免破坏已有 .env。
 */
export function executorNativeFollowsDefault(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = (env.EXECUTOR_NATIVE_FOLLOW_DEFAULT ?? "").trim().toLowerCase();
  return !["false", "0", "off"].includes(raw);
}

/** 当前运行时主选（设置 → 模型的默认模型）；读不到 = null（faux / 未配置）。 */
function currentRuntimeModel(): { provider: string; modelId: string } | null {
  try {
    const model = readLlmConfig()?.model ?? null;
    // faux 是假模型，池进程自己也会走 faux；不要把它写进建单快照当"干活模型"。
    if (!model || model.provider === "faux") return null;
    return model;
  } catch {
    return null;
  }
}

/**
 * 已连接供应商里找模型路由（2026-11-19）：返回 baseUrl + keyEnv。
 * 选择顺序：显式 providerId > 当前运行时模型所在供应商 > 第一家含该模型的供应商。
 * key 只认宿主 env 有没有值；没有就不要把子进程指向一个没钥匙的供应商。
 */
function providerRouteFor(
  providerId: string | null,
  modelId: string,
): { baseUrl: string; keyEnv: string } | null {
  try {
    const catalog = providerCatalog();
    const candidates = catalog.providers.filter((provider) =>
      provider.models.includes(modelId),
    );
    const preferred = providerId?.trim() || readLlmConfig()?.model.provider || "";
    const chosen =
      (preferred
        ? candidates.find((provider) => provider.id === preferred)
        : undefined) ?? candidates[0];
    if (!chosen) return null;
    if (!process.env[chosen.keyEnv]?.trim()) {
      console.warn(
        `[executor] 干活模型 ${modelId} 的供应商 ${chosen.id} 没有 key（${chosen.keyEnv}），回落启动 env`,
      );
      return null;
    }
    return { baseUrl: chosen.baseUrl, keyEnv: chosen.keyEnv };
  } catch {
    return null;
  }
}

/**
 * 已配置模型目录里的一个模型（2026-12-12 一期 C）：给 profile / 按单模型做校验与路由。
 * `thinkingLevels` 与设置页 / 聊天档位同源（`providers.json` 声明优先、缺省 off/low/high）。
 */
export type ConfiguredModelLookup =
  | {
      ok: true;
      modelId: string;
      providerId: string;
      thinkingLevels: string[];
      route: { baseUrl: string; keyEnv: string } | null;
    }
  | {
      ok: false;
      reason: "unknown_model" | "provider_mismatch" | "catalog_unavailable";
      /** 未知模型时给已知模型 id；供应商不匹配时给含该模型的供应商 id。 */
      candidates: string[];
    };

export function lookupConfiguredModel(
  modelId: string,
  providerId?: string,
): ConfiguredModelLookup {
  const id = String(modelId ?? "").trim();
  try {
    const catalog = providerCatalog();
    const candidates = catalog.providers.filter((provider) => provider.models.includes(id));
    if (candidates.length === 0) {
      const known = [...new Set(catalog.providers.flatMap((provider) => provider.models))].sort();
      return { ok: false, reason: "unknown_model", candidates: known.slice(0, 40) };
    }
    const wanted = providerId?.trim();
    const chosen = wanted
      ? candidates.find((provider) => provider.id === wanted)
      : candidates[0];
    if (!chosen) {
      return {
        ok: false,
        reason: "provider_mismatch",
        candidates: candidates.map((provider) => provider.id),
      };
    }
    return {
      ok: true,
      modelId: id,
      providerId: chosen.id,
      thinkingLevels: [...(chosen.modelThinkingLevels[id] ?? ["off", "low", "high"])],
      route: providerRouteFor(chosen.id, id),
    };
  } catch {
    return { ok: false, reason: "catalog_unavailable", candidates: [] };
  }
}

/**
 * 执行器能不能表达思考档（2026-12-12 一期 C）：看 chancellor 的能力表。
 * pool / host 为 true；外部 CLI 目前都没有原生 reasoning 参数，返回 false，
 * 由调用方明确拒绝（不传假参数）。
 */
export function executorSupportsReasoning(
  kind: ExecutorKind,
  custom?: CustomExecutorDef,
): boolean {
  try {
    return capabilitiesOf(kind, custom)?.reasoning === true;
  } catch {
    return false;
  }
}

/**
 * 本机池的干活模型解析（2026-11-19 模型分工；2026-11-23 从 native 平移）：
 * 显式 model > 运行时默认（开关开）> 不覆盖（开关关 / 无可选模型）。
 * 返回值 null = 不覆盖池进程的启动 env。
 */
function resolvePoolWorkProfile(
  raw: ExecutorProfile,
  env: NodeJS.ProcessEnv,
  deps: ExecutorDispatchDeps,
): { model: string; route?: { baseUrl: string; keyEnv: string } } | null {
  const routeOf = deps.modelRoute ?? providerRouteFor;
  const explicit = (raw.model ?? "").trim();
  if (explicit) {
    const route = routeOf(raw.providerId?.trim() || null, explicit);
    return { model: explicit, ...(route ? { route } : {}) };
  }
  if (!executorNativeFollowsDefault(env)) return null;
  const current = (deps.currentModel ?? currentRuntimeModel)();
  if (!current) return null;
  const route = routeOf(current.provider, current.modelId);
  return { model: current.modelId, ...(route ? { route } : {}) };
}

/**
 * 派单要用的执行器与参数；新单把它放进 ChancellorRequest。
 *
 * 本机池（2026-11-19 模型分工）：
 * - 显式模型 = 干活模型（可跨供应商，带 modelRoute）；
 * - 留空 = 跟随设置 → 模型的默认模型（`EXECUTOR_NATIVE_FOLLOW_DEFAULT=false` 回滚到旧 env 行为）；
 * - 外部 CLI 语义不变：显式 model / permission / bin 原样带上，留空跟随各自 CLI 配置。
 *
 * 2026-12-05 可插拔执行器：只从 `loaded` 取；默认（或强制 kind）未加载 / 未知时
 * 回落 pool，并把自定义定义随单返回（建单快照用）。
 */
export function executorForDelegation(
  env: NodeJS.ProcessEnv = process.env,
  deps: ExecutorDispatchDeps = {},
  /**
   * 强制执行器（2026-11-22 前端直派任务固定 pool）：不传 = 设置里的默认。
   * profile 仍从同一份设置里按这个 kind 取，避免“换执行器但丢了工人模型”。
   */
  kindOverride?: ExecutorKind,
): { employee: ExecutorKind; profile: EmployeeProfile; custom?: CustomExecutorDef } {
  const config = readExecutorConfig(env);
  const requested = kindOverride ?? effectiveEmployee(config, env);
  const kind = resolveDispatchKind(requested, config, env);
  const raw = config.profiles[kind] ?? {};
  const profile: EmployeeProfile = {};
  // host 与池同一套模型分工（2026-12-05 双运行时方案 §4.2）：都吃 model / modelRoute。
  if (kind === "pool" || kind === "host") {
    const work = resolvePoolWorkProfile(raw, env, deps);
    if (work) {
      profile.model = work.model;
      if (work.route) profile.modelRoute = work.route;
    } else if (raw.model !== undefined) {
      // 回滚模式：保留显式空串，语义回到“池进程不覆盖启动 env”。
      profile.model = raw.model;
    }
  } else {
    // 显式带上空串：它表示"跟随 CLI 自己的配置"，不能回落成 env 里的默认模型。
    if (raw.model !== undefined) profile.model = raw.model;
    if (raw.permission !== undefined) profile.permission = raw.permission;
    // 2026-12-05：命令路径覆盖（Qoder 用扫描结果写入；自定义 CLI 也可手动覆盖）。
    const bin = (raw.bin ?? "").trim();
    if (bin) profile.bin = bin;
  }
  const custom =
    kind === "pool" || kind === "host" || kind === "phone" || kind === "mcp"
      ? undefined
      : config.custom.find((def) => def.id === kind);
  return custom ? { employee: kind, profile, custom } : { employee: kind, profile };
}

/** 视图 / 派单用的"当前默认"：插件关闭或自定义关闭时，自定义 id 不可用 → pool。 */
function effectiveEmployee(config: ExecutorConfig, env: NodeJS.ProcessEnv): ExecutorKind {
  if (config.employee === "phone" || config.employee === "mcp") return config.employee;
  const isCustom = config.custom.some((def) => def.id === config.employee);
  if (!executorPluginsEnabled(env) && isCustom) return "pool";
  if (!executorCustomEnabled(env) && isCustom) return "pool";
  return config.employee;
}

/** 派单目标必须是已知且已加载；未加载 / 未知一律回落 pool（调用方不静默换到别的 CLI）。 */
function resolveDispatchKind(
  requested: ExecutorKind,
  config: ExecutorConfig,
  env: NodeJS.ProcessEnv,
): ExecutorKind {
  if (requested === "phone" || requested === "mcp") return requested;
  const isCustom = config.custom.some((def) => def.id === requested);
  if (isCustom && (!executorPluginsEnabled(env) || !executorCustomEnabled(env))) {
    return "pool";
  }
  if (!isKnownExecutorId(requested, env, config)) {
    warnOnce(
      `dispatch-unknown:${requested}`,
      `[executor] 未知执行器 ${requested}，派单回落执行器池`,
    );
    return "pool";
  }
  if (!isLoadedExecutorId(requested, env, config)) {
    warnOnce(
      `dispatch-unloaded:${requested}`,
      `[executor] 执行器 ${requested} 未加载，派单回落执行器池`,
    );
    return "pool";
  }
  return requested;
}

/**
 * 四档开关（2026-12-05 §三）：这个执行器现在能不能派新单。
 * 只约束本机运行时 pool / host；外部 CLI / 手机 / MCP 不归四档管。
 * 返回 null = 可以派；否则是给工具 / 端点的明确失败文案（不静默换档）。
 */
export function executorRuntimeIssue(
  employee: ExecutorKind,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (employee !== "pool" && employee !== "host") return null;
  if (workerRuntimeAllows(employee, env)) return null;
  return "派活失败：这个执行器没开，请派另一个。";
}

/** 端点视图：配置 + 控件元数据 + 锁定原因。 */
export function executorView(env: NodeJS.ProcessEnv = process.env): ExecutorView {
  const config = readExecutorConfig(env);
  const plugins = executorPluginsEnabled(env);
  const customEnabled = executorCustomEnabled(env);
  // 四档开关（2026-12-05）：host 恒出现在 kinds 里（下拉按 defaultable 过滤，选中会自动写 both），
  // 但 selectable 仍按"运行时已开"算——卡片区只展示当前真能用的运行时。
  const hostAllowed = workerRuntimeAllows("host", env);
  const kinds: ExecutorKindInfo[] = [];
  const deployment: ExecutorKindInfo[] = [];

  for (const info of EXECUTOR_KIND_INFO) {
    const loaded = plugins
      ? info.id === "pool"
        ? true
        : info.origin === "builtin"
          ? config.loaded.includes(info.id)
          : info.origin === "runtime"
            ? config.loaded.includes(info.id)
            : false
      : info.origin === "runtime" || info.origin === "builtin";
    const selectable =
      info.id === "phone" || info.id === "mcp"
        ? false
        : plugins
          ? loaded && (info.id !== "host" || hostAllowed)
          : (SELECTABLE_EXECUTOR_KINDS as readonly string[]).includes(info.id) &&
            (info.id !== "host" || hostAllowed);
    // 可设为默认：host 恒 true（服务端会把 WORKER_RUNTIME 写成 both）；其余跟"能选"一致。
    const defaultable =
      info.id === "host" ? true : info.id === "phone" || info.id === "mcp" ? false : selectable;
    const mode = info.origin === "builtin" ? executorModeOf(info.id, env) : undefined;
    const projected: ExecutorKindInfo = {
      ...info,
      loaded,
      selectable,
      defaultable,
      ...(mode ? { mode } : {}),
    };
    if (info.id === "phone" || info.id === "mcp") deployment.push(projected);
    else kinds.push(projected);
  }

  // 自定义条目：插件关闭 / 自定义关闭时都不返回（定义仍留在文件里）。
  if (plugins && customEnabled) {
    for (const def of config.custom) {
      const loaded = config.loaded.includes(def.id);
      kinds.push(customKindInfo(def, loaded));
    }
  }
  kinds.push(...deployment);

  const employee = effectiveEmployee(config, env);
  const locked = employee === "phone" || employee === "mcp";
  const avatarEnabled = executorAvatarEnabled(env);
  return {
    enabled: executorConfigEnabled(env),
    avatarEnabled,
    employee,
    profiles: avatarEnabled ? config.profiles : profilesWithoutAvatar(config.profiles),
    kinds,
    locked,
    ...(locked
      ? {
          lockedReason:
            `默认派给谁由 .env 指定为「${executorLabel(employee, env)}」；` +
            "手机 / MCP 是部署形态，界面不改，请在 .env 里切 CHANCELLOR_EMPLOYEE。",
        }
      : {}),
    path: executorConfigPath(env),
  };
}

/** 自定义条目投影成与内置一致的 view 形状（origin / loaded / removable / custom）。 */
function customKindInfo(def: CustomExecutorDef, loaded: boolean): ExecutorKindInfo {
  const tiers = (["read", "edit", "full"] as const).filter(
    (tier) => (def.permissions?.[tier]?.length ?? 0) > 0,
  );
  return {
    id: def.id,
    label: def.label,
    selectable: loaded,
    defaultable: loaded,
    permissions: tiers.length > 0 ? [...tiers] : null,
    ...(tiers.length > 0
      ? {
          permissionOptions: tiers.map((tier) => ({
            value: tier,
            label: PERMISSION_TEXT[tier],
          })),
        }
      : {}),
    modelHint:
      def.models && def.models.length > 0
        ? `候选模型：${def.models.slice(0, 6).join(" / ")}${def.models.length > 6 ? " …" : ""}`
        : "留空跟随该 CLI 自己的默认",
    note: `自定义 CLI（${def.command}）：只取最终回答，不支持会话续跑。`,
    origin: "custom",
    loaded,
    removable: true,
    requiresBin: false,
    mode: "oneshot",
    custom: def,
  };
}

const PERMISSION_TEXT: Record<EmployeePermission, string> = {
  read: "只读",
  edit: "可改",
  full: "全权",
};

/** 展示名：内置表 → 自定义 label → 原样 id。 */
export function executorLabel(
  kind: ExecutorKind,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const builtin = EXECUTOR_KIND_INFO.find((item) => item.id === kind);
  if (builtin) return builtin.label;
  const custom = readExecutorConfig(env).custom.find((def) => def.id === kind);
  return custom?.label ?? kind;
}

/**
 * 派单目标的落盘快照（2026-11-30）：「派给谁」写进 ticket.options.worker，
 * 侧栏 / 任务中心 / 详情页都读这一份，不再各自猜 employee + 模型。
 *
 * 与 `executorSummary` 同源（同一份 label / 权限映射），但不拼句：这里存字段，
 * 展示文案由 `ticketWorkerText` 统一拼，避免三处各写一种说法。
 */
export interface TicketWorkerSnapshot {
  kind: string;
  label: string;
  model?: string;
  permission?: EmployeePermission;
  /** 用的哪个命名模板（2026-12-12）；没套模板不落键。 */
  profileName?: string;
  /** 思考档（2026-12-12）；只对能表达的 runtime 落键，没有就不落。 */
  reasoning?: EmployeeProfile["reasoning"];
}

export function ticketWorkerOf(
  employee: ExecutorKind,
  profile: EmployeeProfile,
  custom?: CustomExecutorDef,
  extras?: { profileName?: string; reasoning?: EmployeeProfile["reasoning"] },
): TicketWorkerSnapshot {
  const model = profile.model?.trim();
  const profileName = extras?.profileName?.trim();
  // 「派给谁」只记执行器**真能表达**的权限档（2026-12-12）：pool / host / ACP / 手机 / MCP
  // 没有预设权限档，写进去就是假档（如「执行器池 · 只读」），与真实执行面不符。
  const info = EXECUTOR_KIND_INFO.find((item) => item.id === employee);
  const supportsPermission = custom
    ? Object.keys(custom.permissions ?? {}).length > 0
    : (info?.permissions?.length ?? 0) > 0;
  return {
    kind: employee,
    label: custom?.label ?? executorLabel(employee),
    // 空串 / 没填 = 跟随该执行器自己的缺省，不落键（落成 "" 等于在票据里说谎）
    ...(model ? { model } : {}),
    ...(supportsPermission && profile.permission ? { permission: profile.permission } : {}),
    ...(profileName ? { profileName } : {}),
    ...(extras?.reasoning ? { reasoning: extras.reasoning } : {}),
  };
}

/** 思考档的中文短标签（与 shared `ThinkingLevel` 注释同口径；只给展示用）。 */
const THINKING_TEXT: Record<string, string> = {
  off: "关",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最多",
};

/** 一行给人看的目标说明：`执行器池 · 模型 X · 档位 高 · 全权`（没有的段自动省掉）。 */
export function ticketWorkerText(worker: {
  kind?: string;
  label?: string;
  model?: string;
  permission?: EmployeePermission;
  reasoning?: string;
} | null | undefined): string {
  if (!worker) return "";
  const label =
    (worker.label ?? "").trim() ||
    (worker.kind ? executorLabel(worker.kind as ExecutorKind) : "");
  if (!label) return "";
  const parts = [label];
  if (worker.model?.trim()) parts.push(`模型 ${worker.model.trim()}`);
  if (worker.reasoning?.trim()) {
    const level = worker.reasoning.trim();
    parts.push(`档位 ${THINKING_TEXT[level] ?? level}`);
  }
  if (worker.permission) parts.push(PERMISSION_TEXT[worker.permission] ?? worker.permission);
  return parts.join(" · ");
}


function executorPermissionText(
  employee: ExecutorKind,
  permission?: EmployeePermission,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const info = EXECUTOR_KIND_INFO.find((item) => item.id === employee);
  if (info) return info.permissions ? PERMISSION_TEXT[permission ?? "full"] : "固定全权";
  // 2026-12-05：自定义执行器有权限参数时按三档文案说；没有就仍是固定全权。
  const custom = readExecutorConfig(env).custom.find((def) => def.id === employee);
  if (custom?.permissions && Object.keys(custom.permissions).length > 0) {
    return PERMISSION_TEXT[permission ?? "full"];
  }
  return "固定全权";
}

/**
 * 给派活的人看的一行（2026-11-16）：系统提示每轮注入。
 * 总管/执事靠它回答“会派给谁、什么模型、什么权限”。
 * 措辞说「默认派给谁」不说「执行器」——用户口径：它就是一个普通工人（2026-11-16）。
 */
export function executorLine(
  env: NodeJS.ProcessEnv = process.env,
  deps: ExecutorDispatchDeps = {},
): string {
  const view = executorView(env);
  const label = executorLabel(view.employee, env);
  if (view.locked) {
    return (
      `派活默认交给：${label}（部署形态，由 .env 指定）。` +
      "换默认只影响新单；续跑沿用原单的工人。"
    );
  }
  if (view.employee === "pool") {
    const picked = (view.profiles.pool?.model ?? "").trim();
    let modelText: string;
    if (picked) {
      modelText = `干活模型 ${picked}`;
    } else if (executorNativeFollowsDefault(env)) {
      const current = (deps.currentModel ?? currentRuntimeModel)();
      modelText = current ? `干活模型跟随默认（${current.modelId}）` : "干活模型跟随默认";
    } else {
      modelText = "干活模型跟随启动 env";
    }
    // 2026-11-26：这一段只讲运行时事实（默认派给谁、什么模型）。池内白名单枚举
    // 留在 skills/delegate.md 的「权限」一节——它既不是这次能传的参数，也不是
    // `delegate.permission` 的适用对象，写在这里与工具描述重复。
    return (
      `派活默认交给：${label}（${modelText}）。` +
      "换默认只影响新单；续跑沿用原单的工人。"
    );
  }
  const profile = view.profiles[view.employee] ?? {};
  const model = profile.model?.trim() ? profile.model.trim() : "跟随该 CLI 自己的默认";
  const permission = executorPermissionText(view.employee, profile.permission);
  return (
    `派活默认交给：${label}（模型 ${model}，权限 ${permission}）。` +
    "换默认只影响新单；续跑沿用原单的工人。"
  );
}

/** 工具返回里的一句：已派发到 X（模型 Y，权限 Z）。 */
export function executorSummary(
  employee: ExecutorKind,
  profile: EmployeeProfile,
): string {
  const label = executorLabel(employee);
  if (employee === "pool" || employee === "host") {
    const model = profile.model?.trim();
    return model ? `${label}（模型 ${model}）` : label;
  }
  if (employee === "phone" || employee === "mcp") return label;
  const model = profile.model?.trim();
  const info = EXECUTOR_KIND_INFO.find((kind) => kind.id === employee);
  const permission = executorPermissionText(employee, profile.permission);
  return `${label}（模型 ${model || "跟随 CLI 默认"}，${info?.permissions ? `权限 ${permission}` : permission}）`;
}

/**
 * PUT 的入参校验；返回错误文案由端点原样 400。
 *
 * `opts.allowHostWithoutRuntime`（2026-12-05 双运行时方案 §七）：选中 host 且当前
 * `WORKER_RUNTIME` 不允许时，端点会先按同一套规则校验其余字段、通过后自动写 both；
 * 这里只放宽"host 是否可选"，其余校验一条不放。
 */
export function parseExecutorInput(
  input: unknown,
  current: ExecutorConfig,
  env: NodeJS.ProcessEnv = process.env,
  opts: { allowHostWithoutRuntime?: boolean } = {},
): { ok: true; value: unknown } | { ok: false; message: string } {
  if (!isRecord(input)) return { ok: false, message: "请求体必须是对象" };
  const plugins = executorPluginsEnabled(env);
  const rawEmployee = input.employee;
  if (rawEmployee !== undefined) {
    if (typeof rawEmployee !== "string" || !rawEmployee.trim()) {
      return { ok: false, message: "employee 必须是执行器 id" };
    }
    const employee = rawEmployee.trim().toLowerCase();
    if (employee === "phone" || employee === "mcp") {
      return {
        ok: false,
        message: "手机 / MCP 是部署形态，请在 .env 里切 CHANCELLOR_EMPLOYEE",
      };
    }
    // 关闭插件时回到旧口径：只认静态清单里的内置执行器（host 仍看四档开关）。
    const allowed =
      employee === "host" && opts.allowHostWithoutRuntime === true
        ? true
        : plugins
          ? isSelectableExecutorKind(employee, env, current)
          : (SELECTABLE_EXECUTOR_KINDS as readonly string[]).includes(employee) &&
            (employee !== "host" || workerRuntimeAllows("host", env));
    if (!allowed) {
      return {
        ok: false,
        message: plugins
          ? "employee 必须是已加载的执行器（未加载的请先在派活页添加）"
          : `employee 必须是 ${SELECTABLE_EXECUTOR_KINDS.join(" / ")} 之一（host 需 WORKER_RUNTIME=host / both）`,
      };
    }
  }
  if (input.profiles !== undefined && !isRecord(input.profiles)) {
    return { ok: false, message: "profiles 必须是对象" };
  }
  if (isRecord(input.profiles)) {
    for (const [kind, raw] of Object.entries(input.profiles)) {
      if (!isKnownExecutorId(kind, env, current)) {
        return { ok: false, message: `profiles.${kind} 不是已知执行器` };
      }
      if (!isRecord(raw)) {
        return { ok: false, message: `profiles.${kind} 必须是对象` };
      }
      if (raw.model !== undefined) {
        if (typeof raw.model !== "string") {
          return { ok: false, message: `profiles.${kind}.model 必须是字符串` };
        }
        if (raw.model.trim().length > 200) {
          return { ok: false, message: `profiles.${kind}.model 太长（≤200 字符）` };
        }
      }
      if (raw.permission !== undefined && !isPermission(raw.permission)) {
        return {
          ok: false,
          message: `profiles.${kind}.permission 必须是 read / edit / full`,
        };
      }
      // 2026-11-19 模型分工：只有本机池用 providerId（供应商 id，不是密钥）。
      if (raw.providerId !== undefined) {
        if (typeof raw.providerId !== "string") {
          return { ok: false, message: `profiles.${kind}.providerId 必须是字符串` };
        }
        if (raw.providerId.trim().length > 100) {
          return { ok: false, message: `profiles.${kind}.providerId 太长（≤100 字符）` };
        }
      }
      // 2026-12-05：命令路径覆盖（Qoder 添加时由扫描写入；自定义也可手填）。
      if (raw.bin !== undefined) {
        if (typeof raw.bin !== "string") {
          return { ok: false, message: `profiles.${kind}.bin 必须是字符串` };
        }
        const bin = raw.bin.trim();
        if (bin.length > 512) {
          return { ok: false, message: `profiles.${kind}.bin 太长（≤512 字符）` };
        }
        if (bin.includes("\u0000")) {
          return { ok: false, message: `profiles.${kind}.bin 不能包含 NUL` };
        }
      }
      // 2026-12-08 头像可换：只收合法 PNG data URL；null = 清除。
      // EXECUTOR_AVATAR=false 时整字段忽略（不校验，也不落盘）。
      if (raw.avatar !== undefined && executorAvatarEnabled(env)) {
        if (raw.avatar !== null) {
          if (typeof raw.avatar !== "string") {
            return {
              ok: false,
              message: `profiles.${kind}.avatar 必须是 PNG data URL 或 null`,
            };
          }
          const problem = partnerAvatarProblem(raw.avatar);
          if (problem) {
            return { ok: false, message: `profiles.${kind}.avatar ${problem}` };
          }
        }
      }
    }
  }
  return { ok: true, value: input };
}

/** 读视图用：EXECUTOR_AVATAR=false 时不把头像发给前端（文件里的值保留，开关恢复后还在）。 */
function profilesWithoutAvatar(
  profiles: Record<string, ExecutorProfile>,
): Record<string, ExecutorProfile> {
  const out: Record<string, ExecutorProfile> = {};
  for (const [id, profile] of Object.entries(profiles)) {
    if (!profile.avatar) {
      out[id] = profile;
      continue;
    }
    const { avatar: _avatar, ...rest } = profile;
    out[id] = rest;
  }
  return out;
}

/** 头像归一：开关关 / 非字符串 / 不合法 → 丢弃（null / 空串 = 清除）。 */
function normalizeExecutorAvatar(
  value: unknown,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (!executorAvatarEnabled(env)) return undefined;
  if (typeof value !== "string" || !value) return undefined;
  return partnerAvatarProblem(value) ? undefined : value;
}

function mergeInput(
  input: unknown,
  current: ExecutorConfig,
  env: NodeJS.ProcessEnv,
): unknown {
  if (!isRecord(input)) return current;
  const profiles = { ...current.profiles };
  if (isRecord(input.profiles)) {
    for (const [kind, raw] of Object.entries(input.profiles)) {
      if (!isKnownExecutorId(kind, env, current)) continue;
      profiles[kind] = {
        ...(profiles[kind] ?? {}),
        ...(isRecord(raw) ? raw : {}),
      };
    }
  }
  const employee =
    typeof input.employee === "string" && input.employee.trim()
      ? input.employee.trim().toLowerCase()
      : current.employee;
  // loaded / custom 不在 PUT 的可写范围内：原样保留（load/unload/CRUD 走独立端点）。
  return { employee, loaded: current.loaded, custom: current.custom, profiles };
}

function normalizeConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): ExecutorConfig {
  const source = isRecord(raw) ? raw : {};
  // 2026-12-05：坏的自定义定义丢弃并 warn；后面的 loaded / profiles 只认活下来的 id。
  const custom = normalizeCustomExecutors(source.custom, EXECUTOR_KINDS);
  const customIds = custom.map((def) => def.id);
  const loaded = normalizeLoaded(source, customIds);
  const employee = normalizeEmployee(source, loaded, customIds, env);

  const rawProfiles = isRecord(source.profiles) ? source.profiles : {};
  // 旧文件里可能只有 profiles.native：把它当作 pool 的缺省，避免用户设置凭空消失。
  const legacyNativeProfile = isRecord(rawProfiles.native) ? rawProfiles.native : null;

  const profiles: Record<string, ExecutorProfile> = {};
  for (const kind of EXECUTOR_KINDS) {
    if (kind === "phone" || kind === "mcp") continue;
    const fallback = envProfile(kind, env);
    const rawProfile = isRecord(rawProfiles[kind])
      ? rawProfiles[kind]
      : kind === "pool" && legacyNativeProfile !== null
        ? legacyNativeProfile
        : {};
    const model = hasOwn(rawProfile, "model")
      ? normalizeModel(rawProfile.model)
      : fallback.model;
    const permission = hasOwn(rawProfile, "permission")
      ? readPermission(rawProfile.permission, fallback.permission ?? "full")
      : fallback.permission;
    const profile: ExecutorProfile = {};
    if (model !== undefined) profile.model = model;
    if (permission !== undefined) profile.permission = permission;
    // 2026-11-19 模型分工：供应商 id 用来解析 baseUrl/keyEnv（不是密钥）。
    const providerId = normalizeProviderId(rawProfile.providerId);
    if (providerId) profile.providerId = providerId;
    // 2026-12-05：命令路径覆盖；Qoder 添加时由扫描结果写入，其它内置也可手填。
    const bin = normalizeExecutorBin(rawProfile.bin);
    if (bin) profile.bin = bin;
    // 2026-12-08：头像（只留合法 PNG data URL；EXECUTOR_AVATAR=false 时丢弃）。
    const avatar = normalizeExecutorAvatar(rawProfile.avatar, env);
    if (avatar) profile.avatar = avatar;
    profiles[kind] = profile;
  }

  // 自定义条目的 profile：只保留模型 / 权限 / 路径覆盖（可空对象）。
  for (const def of custom) {
    const rawValue = rawProfiles[def.id];
    const rawProfile: Record<string, unknown> = isRecord(rawValue) ? rawValue : {};
    const profile: ExecutorProfile = {};
    if (hasOwn(rawProfile, "model")) {
      const model = normalizeModel(rawProfile.model);
      if (model !== undefined) profile.model = model;
    }
    if (hasOwn(rawProfile, "permission") && isPermission(rawProfile.permission)) {
      profile.permission = rawProfile.permission;
    }
    const providerId = normalizeProviderId(rawProfile.providerId);
    if (providerId) profile.providerId = providerId;
    const bin = normalizeExecutorBin(rawProfile.bin);
    if (bin) profile.bin = bin;
    const avatar = normalizeExecutorAvatar(rawProfile.avatar, env);
    if (avatar) profile.avatar = avatar;
    profiles[def.id] = profile;
  }

  return { employee, loaded, profiles, custom };
}

/**
 * `loaded` 归一（2026-12-05 §四）：
 * - 旧文件没有这个键 = 默认集合（不含 Qoder）+ 已定义的自定义 id；
 * - 非法 id 丢弃并 warn；`pool` 始终保留；去重。
 */
function normalizeLoaded(source: Record<string, unknown>, customIds: string[]): string[] {
  const loadable = new Set<string>([
    ...EXECUTOR_KINDS.filter((kind) => kind !== "phone" && kind !== "mcp"),
    ...customIds,
  ]);
  if (!hasOwn(source, "loaded")) {
    return [...DEFAULT_LOADED_EXECUTOR_KINDS, ...customIds];
  }
  const raw = source.loaded;
  if (!Array.isArray(raw)) {
    warnOnce("loaded-not-array", "[executor] loaded 不是数组，按默认已加载集合处理");
    return [...DEFAULT_LOADED_EXECUTOR_KINDS, ...customIds];
  }
  const loaded: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      warnOnce("loaded-bad-item", "[executor] loaded 里有非字符串项，已忽略");
      continue;
    }
    const id = item.trim().toLowerCase();
    if (!loadable.has(id)) {
      warnOnce(`loaded-unknown:${id}`, `[executor] loaded 里的 ${id} 不是已知执行器，已忽略`);
      continue;
    }
    if (!loaded.includes(id)) loaded.push(id);
  }
  if (!loaded.includes("pool")) loaded.unshift("pool");
  return loaded;
}

/**
 * `employee` 归一（2026-12-05 §四）：未知 / 未加载 → 回落 pool 并 warn；
 * phone / mcp 是部署形态，不参与 loaded 校验；文件里没写才用 env 缺省。
 * `EXECUTOR_PLUGINS=false` 时 loaded 语义整体关闭，已知 id 不再被回落。
 */
function normalizeEmployee(
  source: Record<string, unknown>,
  loaded: string[],
  customIds: string[],
  env: NodeJS.ProcessEnv,
): ExecutorKind {
  const rawValue =
    typeof source.employee === "string" ? source.employee.trim().toLowerCase() : "";
  // 2026-11-23：旧配置里的 employee:"native" 映射到 pool；不能让它掉到 envKind，
  // 否则用户把默认切到外部 CLI 后，老配置会被静默改成外部 CLI。
  const candidate =
    rawValue === "native" ? "pool" : rawValue || envEmployee(env);
  if (candidate === "phone" || candidate === "mcp") return candidate;
  if (!isExecutorKind(candidate) && !customIds.includes(candidate)) {
    warnOnce(
      `employee-unknown:${candidate}`,
      `[executor] 默认执行器 ${candidate} 不是已知执行器，已回落执行器池`,
    );
    return "pool";
  }
  // 2026-12-05 回滚口径：EXECUTOR_PLUGINS=false 时忽略 loaded 语义（静态清单全部可选），
  // 已知内置 / 已定义自定义 id 直接通过；自定义随后由 effectiveEmployee / 派单按
  // EXECUTOR_CUSTOM 回落 pool，不在这里判。
  if (executorPluginsEnabled(env) && !loaded.includes(candidate)) {
    warnOnce(
      `employee-unloaded:${candidate}`,
      `[executor] 默认执行器 ${candidate} 未加载，已回落执行器池（配置里的 profile 保留）`,
    );
    return "pool";
  }
  return candidate;
}

/** 历史 env 值只告警一次，别在每次派单 / 设置页轮询里刷屏。 */
let warnedLegacyNative = false;

function envEmployee(env: NodeJS.ProcessEnv): ExecutorKind {
  const raw = (env.CHANCELLOR_EMPLOYEE ?? "").trim().toLowerCase();
  if (raw === "native") {
    if (!warnedLegacyNative) {
      warnedLegacyNative = true;
      console.warn("[executor] CHANCELLOR_EMPLOYEE=native 已退役（2026-11-23），按 pool 处理");
    }
    return "pool";
  }
  if (isExecutorKind(raw)) return raw;
  // 2026-11-22 切默认：宿主的派活默认走**执行器池**（独立进程串行复用，方案 P5）。
  // 2026-11-23：native 退役后本机只剩 pool；池未接线时单票返回结构化失败，
  // 不再回落第二套运行时。
  return "pool";
}

/** env 是缺省值；文件里显式写的（包括空串）优先。 */
function envProfile(kind: ExecutorKind, env: NodeJS.ProcessEnv): EmployeeProfile {
  if (kind === "claude-code") {
    return {
      model: (env.CHANCELLOR_CLAUDE_MODEL ?? "").trim(),
      permission: readPermission(
        env.CHANCELLOR_CLAUDE_PERMISSION,
        "full",
      ),
    };
  }
  if (kind === "codex") {
    return {
      model: (env.CHANCELLOR_CODEX_MODEL ?? "").trim(),
      permission: readPermission(env.CHANCELLOR_CODEX_PERMISSION, "full"),
    };
  }
  if (kind === "opencode") {
    return {
      model: (env.CHANCELLOR_OPENCODE_MODEL ?? "").trim(),
      permission: readPermission(env.CHANCELLOR_OPENCODE_PERMISSION, "full"),
    };
  }
  if (kind === "codebuddy") {
    return {
      model: (env.CHANCELLOR_CODEBUDDY_MODEL ?? "").trim() || "deepseek-v4.1-flash",
      permission: readPermission(env.CHANCELLOR_CODEBUDDY_PERMISSION, "full"),
    };
  }
  if (kind === "doubao") {
    return {
      model:
        (env.CHANCELLOR_DOUBAO_MODEL ?? "").trim() ||
        "person-deepseek-v4-1-flash-261017",
      permission: readPermission(env.CHANCELLOR_DOUBAO_PERMISSION, "full"),
    };
  }
  if (kind === "qoder-intl") {
    return {
      model: (env.CHANCELLOR_MODEL ?? "").trim() || "DeepSeek-Flash",
      permission: readPermission(env.CHANCELLOR_QODER_PERMISSION, "full"),
    };
  }
  if (kind === "qoder-cn") {
    return {
      model:
        (env.CHANCELLOR_QODER_CN_MODEL ?? "").trim() ||
        (env.CHANCELLOR_MODEL ?? "").trim() ||
        "DeepSeek-Flash",
      permission: readPermission(env.CHANCELLOR_QODER_CN_PERMISSION, "full"),
    };
  }
  return {};
}

function normalizeModel(raw: unknown): string | undefined {
  return typeof raw === "string" ? raw.trim().slice(0, 200) : undefined;
}

/** 本机池的供应商 id（2026-11-19）：只保留形状，不校验是否存在（供应商被删也不能炸配置）。 */
function normalizeProviderId(raw: unknown): string | undefined {
  return typeof raw === "string" ? raw.trim().slice(0, 100) || undefined : undefined;
}

function readPermission(
  raw: unknown,
  fallback: EmployeePermission,
): EmployeePermission {
  return isPermission(raw) ? raw : fallback;
}

function isPermission(raw: unknown): raw is EmployeePermission {
  return raw === "read" || raw === "edit" || raw === "full";
}

function isExecutorKind(raw: string): boolean {
  return (EXECUTOR_KINDS as readonly string[]).includes(raw);
}

/** 配置归一里的告警只打一次，别在每次派单 / 设置页轮询里刷屏。 */
const warnedKeys = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  console.warn(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}
