/**
 * tool-select 效果 suite（2026-12-06 P2a：工具直注册 vs MCP 暴露）。
 *
 * 目的：同一批 20 个真实产品工具，量化两种暴露方式下模型「选对工具」的准确率、
 * prompt tokens 与延迟。只测选择，不执行工具。
 *
 * 条件：
 *   - direct  工具名 = 产品原始名（`grep` / `delegate` / `read` …），描述 = 产品原始描述；
 *   - mcp     工具名 = `mcp__lifediary__<tool>`，描述精简到一行 120 字内，
 *             模拟经 MCP server 暴露后的形态（真实 MCP 还会加第三方声明与 1500 字截断，
 *             这里只保「命名 + 精简描述」两个变量，见变更记录「局限」）。
 *
 * 每个 case 只发一次 Chat Completions 请求（`tool_choice:"auto"`），取返回的第一个
 * `tool_calls[0].function.name`；mcp 条件下先去掉前缀再交给 exact grader。不做重试，
 * 避免「一次 case 多次调用」污染 token / 延迟口径。
 *
 * 工具面来源：`CodingTools`（read / write / edit / bash）+ `createTools()`（其余产品工具），
 * 全部按名字从运行时真实注册表取描述；名字对不上（产品改名）时 setup 直接抛错。
 *
 * 纪律：不打印 key；日志只回地址 / 模型名 / 工具数。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BenchCase, BenchSuite, CaseOutput, Condition, RunContext } from "../runners/types.ts";

const HERE = import.meta.dirname;
const SERVER_DIR = resolve(HERE, "../../..");
const DATASET = resolve(HERE, "../cases/tool-select/v1.json");
const ENV_PATH = join(SERVER_DIR, ".env");

/** 默认本地网关（与产品 `.env` 里的 LLM_API_KEY 共用）；`LLM_BASE_URL` 可覆盖。 */
const DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";
const MCP_SERVER_ID = "lifediary";
const MCP_PREFIX = `mcp__${MCP_SERVER_ID}__`;
/** MCP 描述预算：一行、120 字；真实 mcp-tools 的上限是 1500 字 + 第三方声明，这里是精简模拟。 */
const MCP_DESCRIPTION_CHARS = 120;
const MAX_TOKENS = 256;

/**
 * 20 个候选工具（全部来自 2026-12-06 运行时导出：CodingTools 4 + createTools 45，
 * 共 49 个工具；这里挑有区分度、覆盖文件 / 搜索 / shell / 记忆 / 会话 / 任务 / 派活 / 其它）。
 * 名字是产品事实；改名时 setup 会报 `工具名与产品工具面不一致`，不要偷偷沿用旧名。
 */
const TOOL_NAMES = [
  "read",
  "write",
  "edit",
  "bash",
  "ls",
  "glob",
  "grep",
  "remember",
  "recall",
  "memory_list",
  "memory_delete",
  "session_list",
  "session_read",
  "task_list",
  "task_get",
  "delegate",
  "set_reminder",
  "ask_user",
  "persona_edit",
  "context_compact",
] as const;

const CONDITIONS: Condition[] = [
  { name: "direct", env: {} },
  { name: "mcp", env: {} },
];

const SYSTEM_PROMPT = [
  "你是工具选择器。",
  "给定用户需求和候选工具，只调用一个最合适的工具。",
  "不要解释，不要执行工具，不要调用多个工具。",
].join("");

interface ToolLike {
  name: string;
  description?: string;
  parameters?: unknown;
}

interface CatalogEntry {
  name: string;
  description: string;
  parameters: unknown;
}

interface GatewayConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
}

interface RunState {
  config: GatewayConfig;
  catalog: CatalogEntry[];
  /** condition -> Chat Completions tools JSON（同一 condition 内复用，避免重复构造）。 */
  toolsByCondition: Map<string, unknown[]>;
}

const stateByWorkDir = new Map<string, RunState>();

const suite: BenchSuite = {
  name: "tool-select",
  datasetPath: DATASET,
  conditions: CONDITIONS,
  /** 一次工具选择调用通常 < 10s；留足网关排队余量。 */
  timeoutMs: 60_000,

  async setup(ctx: RunContext): Promise<void> {
    const config = resolveGatewayConfig();
    const catalog = await loadCatalog();
    const toolsByCondition = new Map<string, unknown[]>();
    for (const condition of suite.conditions) {
      toolsByCondition.set(condition.name, buildToolSpecs(catalog, condition.name));
    }
    stateByWorkDir.set(ctx.workDir, { config, catalog, toolsByCondition });
    console.log(
      `[config] baseUrl=${config.baseUrl} model=${config.model} tools=${catalog.length} ` +
        `conditions=${suite.conditions.map((c) => c.name).join(",")}`,
    );
  },

  async runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput> {
    const state = stateByWorkDir.get(ctx.workDir);
    if (!state) throw new Error("setup 未生成网关配置 / 工具目录");

    const task = c.input?.task;
    if (typeof task !== "string" || task.trim().length === 0) {
      throw new Error(`case ${c.id}: input.task 必须是非空字符串`);
    }
    const tools = state.toolsByCondition.get(ctx.condition);
    if (!tools) throw new Error(`unknown condition: ${ctx.condition}`);

    const started = Date.now();
    const result = await askToolChoice(state.config, tools, task);
    const latencyMs = Date.now() - started;
    const text = ctx.condition === "mcp" ? stripMcpPrefix(result.name) : result.name;
    return {
      text: text || "(no tool_call)",
      tokens: result.promptTokens,
      latencyMs,
    };
  },

  async teardown(ctx: RunContext): Promise<void> {
    stateByWorkDir.delete(ctx.workDir);
  },
};

/* ── 工具目录（运行时真实注册表）────────────────────────── */

async function loadCatalog(): Promise<CatalogEntry[]> {
  const [{ CodingTools }, { createTools }] = await Promise.all([
    import("@earendil-works/pi-durable/tools"),
    import("../../../src/tools.ts"),
  ]);
  const coding = ((CodingTools.tools ?? []) as unknown as ToolLike[]);
  // 与生产装配同参：记忆引擎无关紧要（选择阶段不执行工具），只取注册表里的名字 / 描述。
  const lifediary = createTools({ memory: null, scopeOf: () => "global" } as any) as unknown as ToolLike[];
  const byName = new Map<string, ToolLike>();
  for (const tool of [...coding, ...lifediary]) byName.set(tool.name, tool);

  const missing = TOOL_NAMES.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(`工具名与产品工具面不一致（可能已改名）：${missing.join(", ")}`);
  }

  return TOOL_NAMES.map((name) => {
    const tool = byName.get(name)!;
    return {
      name,
      description: String(tool.description ?? "").replace(/\s+/g, " ").trim(),
      parameters: tool.parameters ?? { type: "object", properties: {} },
    };
  });
}

function buildToolSpecs(catalog: CatalogEntry[], condition: string): unknown[] {
  const isMcp = condition === "mcp";
  return catalog.map((tool) => ({
    type: "function",
    function: {
      name: isMcp ? `${MCP_PREFIX}${tool.name}` : tool.name,
      description: isMcp ? conciseDescription(tool.description) : tool.description,
      parameters: tool.parameters,
    },
  }));
}

/** MCP 条件的一行描述：压空白 + 截 120 字（真实 MCP 是 1500 字上限 + 第三方声明）。 */
function conciseDescription(description: string): string {
  const oneLine = description.replace(/\s+/g, " ").trim();
  const chars = Array.from(oneLine);
  return chars.length <= MCP_DESCRIPTION_CHARS
    ? oneLine
    : `${chars.slice(0, MCP_DESCRIPTION_CHARS).join("")}…`;
}

function stripMcpPrefix(name: string): string {
  return name.startsWith(MCP_PREFIX) ? name.slice(MCP_PREFIX.length) : name;
}

/* ── 模型调用 ──────────────────────────────────────────── */

interface ToolChoiceResult {
  name: string;
  promptTokens?: number;
}

async function askToolChoice(
  config: GatewayConfig,
  tools: unknown[],
  task: string,
): Promise<ToolChoiceResult> {
  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: config.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: task },
      ],
      tools,
      tool_choice: "auto",
      temperature: 0,
      max_tokens: MAX_TOKENS,
      enable_thinking: false,
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`模型请求失败 HTTP ${response.status}: ${body.slice(0, 300)}`);
  }
  const json = (await response.json()) as {
    choices?: Array<{
      message?: { tool_calls?: Array<{ function?: { name?: string } }> };
    }>;
    usage?: { prompt_tokens?: number };
    error?: { message?: string };
  };
  if (json.error?.message) throw new Error(`模型返回错误: ${json.error.message}`);
  const name = json.choices?.[0]?.message?.tool_calls?.[0]?.function?.name ?? "";
  return { name, promptTokens: json.usage?.prompt_tokens };
}

/* ── 配置 ──────────────────────────────────────────────── */

/**
 * 网关配置：`process.env` 优先于 `.env`（便于按次覆盖），baseUrl 缺省走本地 3425 网关。
 * key 依次取 `LLM_API_KEY` / `MAGPIE_API_KEY`（本机网关两者都认）；不打印。
 */
function resolveGatewayConfig(): GatewayConfig {
  const file = loadEnvFile(ENV_PATH);
  const pick = (key: string): string | undefined => process.env[key]?.trim() || file[key]?.trim();
  const apiKey = pick("LLM_API_KEY") || pick("MAGPIE_API_KEY");
  const model = pick("LLM_MODEL");
  if (!apiKey) throw new Error(`.env 缺少模型 key：LLM_API_KEY / MAGPIE_API_KEY 均为空（${ENV_PATH}）`);
  if (!model) throw new Error(`.env 缺少 LLM_MODEL（${ENV_PATH}）`);
  const baseUrl = (pick("LLM_BASE_URL") || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return { baseUrl, model, apiKey };
}

/** 读 `.env`（只认 KEY=VALUE，去引号）；文件不存在返回空表。与产品 `loadEnvFile` 同口径。 */
function loadEnvFile(path: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (!existsSync(path)) return env;
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

export default suite;
