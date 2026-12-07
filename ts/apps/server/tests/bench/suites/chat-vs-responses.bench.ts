/**
 * chat-vs-responses 效果 suite（2026-12-06 P2c 协议对照）。
 *
 * 目的：同一网关、同一模型下，量化 Chat Completions 与原生 Responses 两条上游线协议：
 *   - 首 token 延迟（TTFT）与总延迟；
 *   - SSE 体积（原始字节数）；
 *   - prompt / completion / total tokens 与缓存命中（网关返回 usage 明细时）。
 *
 * 协议来源（实际适配，2026-12-06 实读）：
 *   - `ts/packages/llm/src/provider.ts`：`modelApis[modelId]` 决定
 *     `openai-completions`（缺省）/ `openai-responses`；
 *   - `@earendil-works/pi-ai` 的 `openai-completions` / `openai-responses` 适配器：
 *     Chat 发 `messages` + `stream_options.include_usage`；Responses 发 `input` +
 *     `max_output_tokens` + `store:false`，usage 在 `response.completed.response.usage`；
 *   - `src/agent/session-stream.ts` 只消费内核事件，不碰线协议。
 * 本 suite **直接打上游端点**（`/chat/completions` 与 `/responses`），不经过产品 Harness，
 * 避免会话/记忆/工具执行把协议差异搅浑；请求体按产品适配器的真实形状装配。
 *
 * 判分：`regex` + `expect.patterns=["\\S"]` —— 只要求回答含至少一个非空白字符
 * （性能对照不测正确性）。工具轮没有可见正文时，suite 把工具名+参数序列化进 `text`
 * 供非空判分；不影响任何性能指标。
 *
 * 指标去向：
 *   - `latencyMs` = 总延迟（报告 p50 直接可用）；`tokens` = usage.total_tokens（报告求和）；
 *   - TTFT / SSE 字节 / prompt·completion·cached tokens 由 suite 逐 case 打 `[metric]`、
 *     每个 condition+run 结束打 `[summary]`，并写进变更记录。报告 JSON 不塞额外字段
 *     （`CaseOutput` 没有位置，写进 `text` 会污染判分）。
 *
 * 纪律：
 *   - 不打印 key；配置只回 provider / model / baseUrl / modelApi / key 是否存在；
 *   - `--dry-run` 不触发 setup，因此不调模型；
 *   - 真实跑之前先各发 1 个最小请求做协议探测；Responses 不可用就报
 *     `responses unavailable`，不生成假数据。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BenchCase, BenchSuite, CaseOutput, Condition, RunContext } from "../runners/types.ts";

const HERE = import.meta.dirname;
const DATASET = resolve(HERE, "../cases/chat-vs-responses/v1.json");
const SERVER_DIR = resolve(HERE, "../../..");
const PROVIDERS_PATH = process.env.PROVIDERS_PATH?.trim() || join(SERVER_DIR, ".data", "providers.json");
const RUNTIME_PATH = process.env.MODEL_RUNTIME_PATH?.trim() || join(SERVER_DIR, ".data", "runtime.json");
const KEYS_PATH = process.env.PROVIDER_KEYS_PATH?.trim() || join(SERVER_DIR, ".data", "provider-keys.json");
const ENV_PATH = join(SERVER_DIR, ".env");

/** 条件名 = 上游端点，runCase 按它分派请求体与事件解析。 */
const CONDITIONS: Condition[] = [
  { name: "chat", env: { BENCH_PROTOCOL: "chat" } },
  { name: "responses", env: { BENCH_PROTOCOL: "responses" } },
];

type Protocol = "chat" | "responses";

const DEFAULT_MAX_TOKENS = 160;
/** 单次流式请求上限；runner 的 case 超时是 180s，这里留出重试余量。 */
const REQUEST_TIMEOUT_MS = 90_000;
const RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 500;
const PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";

interface GatewayConfig {
  providerId: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  /** providers.json 里给该模型配的协议（只用于日志确认；两组条件各自覆盖） */
  configuredModelApi: string | null;
  source: "providers" | "env";
}

interface RunState {
  config: GatewayConfig;
}

const stateByWorkDir = new Map<string, RunState>();

interface ProbeResult {
  ok: boolean;
  status: number | null;
  ms: number;
  bytes: number;
  contentType: string | null;
  eventCount: number;
  firstEvent: string | null;
  eventTypes: string[];
  usageSeen: boolean;
  reason?: string;
}

let probeCache: { chat: ProbeResult; responses: ProbeResult } | null = null;

interface UsageInfo {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
}

interface ToolCall {
  name: string;
  arguments: string;
}

interface StreamOutcome {
  text: string;
  toolCalls: ToolCall[];
  usage: UsageInfo;
  ttftMs: number | null;
  firstEventMs: number | null;
  totalMs: number;
  bytes: number;
  eventCount: number;
  completed: boolean;
}

interface Sample {
  condition: Protocol;
  runIndex: number;
  id: string;
  kind: string;
  ttftMs: number | null;
  totalMs: number;
  bytes: number;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  eventCount: number;
}

const samples: Sample[] = [];

interface CaseMessage {
  role: "user" | "assistant";
  content: string;
}

interface ToolDecl {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface ParsedCaseInput {
  system: string;
  messages: CaseMessage[];
  tools: ToolDecl[] | null;
  toolChoice: string | { name: string } | null;
  maxTokens: number;
  temperature: number;
}

class TransientUpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "TransientUpstreamError";
  }
}

const suite: BenchSuite = {
  name: "chat-vs-responses",
  datasetPath: DATASET,
  conditions: CONDITIONS,
  /** 长上下文 + 上游排队；给重试留余量。 */
  timeoutMs: 180_000,

  async setup(ctx: RunContext): Promise<void> {
    const config = resolveGatewayConfig();
    stateByWorkDir.set(ctx.workDir, { config });
    const probes = await ensureProbes(config);
    const protocol = ctx.condition as Protocol;
    const probe = probes[protocol];
    if (!probe?.ok) {
      throw new Error(`${protocol} unavailable: ${probe?.reason ?? "protocol probe failed"}`);
    }
  },

  async runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput> {
    const state = stateByWorkDir.get(ctx.workDir);
    if (!state) throw new Error(`case ${c.id}: setup 未生成网关配置`);

    const protocol = ctx.condition as Protocol;
    if (protocol !== "chat" && protocol !== "responses") {
      throw new Error(`case ${c.id}: 未知 condition "${ctx.condition}"`);
    }

    const input = parseCaseInput(c);
    const body = buildRequestBody(protocol, state.config, input);
    const outcome = await streamWithRetry(state.config, protocol, body, `${protocol}/${c.id}`);

    const visible = outcome.text.trim();
    const toolText = outcome.toolCalls
      .filter((call) => call.name.length > 0 || call.arguments.length > 0)
      .map((call) => `[tool_call ${call.name || "?"}] ${call.arguments}`)
      .join("\n");
    const text = [visible, toolText].filter((part) => part.length > 0).join("\n");

    const totalMs = Math.round(outcome.totalMs);
    const ttftMs = outcome.ttftMs === null ? null : Math.round(outcome.ttftMs);
    const kind = typeof c.kind === "string" && c.kind.length > 0 ? c.kind : "other";

    samples.push({
      condition: protocol,
      runIndex: ctx.runIndex,
      id: c.id,
      kind,
      ttftMs,
      totalMs,
      bytes: outcome.bytes,
      promptTokens: outcome.usage.promptTokens,
      completionTokens: outcome.usage.completionTokens,
      totalTokens: outcome.usage.totalTokens,
      cachedTokens: outcome.usage.cachedTokens,
      cacheWriteTokens: outcome.usage.cacheWriteTokens,
      eventCount: outcome.eventCount,
    });

    console.log(
      `[metric] ${protocol} ${c.id} ttft=${fmtMs(ttftMs)} total=${totalMs}ms ` +
        `bytes=${outcome.bytes} pt=${fmtNum(outcome.usage.promptTokens)} ` +
        `ct=${fmtNum(outcome.usage.completionTokens)} total_tok=${fmtNum(outcome.usage.totalTokens)} ` +
        `cached=${fmtNum(outcome.usage.cachedTokens)} cache_write=${fmtNum(outcome.usage.cacheWriteTokens)} ` +
        `events=${outcome.eventCount}`,
    );

    return {
      text,
      tokens: outcome.usage.totalTokens ?? undefined,
      latencyMs: totalMs,
    };
  },

  async teardown(ctx: RunContext): Promise<void> {
    printSummaries(ctx.condition as Protocol, ctx.runIndex);
    stateByWorkDir.delete(ctx.workDir);
  },
};

// ── 配置：产品 providers.json + runtime 选择 + 密钥文件 ──────

function resolveGatewayConfig(): GatewayConfig {
  const envFile = loadEnvFile(ENV_PATH);
  const fromProviders = tryResolveFromProviders(envFile);
  const config = fromProviders ?? resolveFromEnv(envFile);

  console.log(
    `[config] source=${config.source} provider=${config.providerId} model=${config.model} ` +
      `baseUrl=${config.baseUrl} apiKey=${config.apiKey ? "set" : "missing"} ` +
      `configuredModelApi=${config.configuredModelApi ?? "（未配置，缺省 openai-completions）"}`,
  );
  if (!config.apiKey) {
    throw new Error(
      "未找到可用的上游 API key：检查 providers.json 的 keyEnv / .data/provider-keys.json / LLM_API_KEY",
    );
  }
  return config;
}

function tryResolveFromProviders(envFile: Record<string, string>): GatewayConfig | null {
  if ((process.env.PROVIDERS_CONFIG ?? "").trim().toLowerCase() === "false") return null;
  if (!existsSync(PROVIDERS_PATH)) return null;

  const doc = readJsonObject(PROVIDERS_PATH);
  const providers = Array.isArray(doc?.providers) ? (doc.providers as any[]) : [];
  if (providers.length === 0) return null;

  const runtime = existsSync(RUNTIME_PATH) ? readJsonObject(RUNTIME_PATH) : null;
  const selected = runtime?.model as { providerId?: unknown; modelId?: unknown } | undefined;
  let entry =
    typeof selected?.providerId === "string" && typeof selected?.modelId === "string"
      ? providers.find((item) => item?.id === selected.providerId)
      : undefined;
  let modelId =
    typeof selected?.modelId === "string" && entry?.models?.includes(selected.modelId)
      ? selected.modelId
      : null;

  if (!entry || !modelId) {
    entry = providers.find((item) => Array.isArray(item?.models) && item.models.length > 0);
    modelId = Array.isArray(entry?.models) && entry.models.length > 0 ? String(entry.models[0]) : null;
  }
  if (!entry || !modelId) return null;

  const keyEnv = typeof entry.keyEnv === "string" ? entry.keyEnv : "";
  const apiKey =
    pick(process.env, keyEnv) ??
    pick(readJsonStringMap(KEYS_PATH), keyEnv) ??
    pick(process.env, "LLM_API_KEY") ??
    pick(envFile, "LLM_API_KEY") ??
    "";
  const baseUrl = typeof entry.baseUrl === "string" ? entry.baseUrl.replace(/\/+$/, "") : "";

  return {
    providerId: typeof entry.id === "string" ? entry.id : "unknown",
    model: modelId,
    baseUrl,
    apiKey,
    configuredModelApi:
      entry.modelApis && typeof entry.modelApis === "object"
        ? String(entry.modelApis[modelId] ?? "openai-completions")
        : null,
    source: "providers",
  };
}

function resolveFromEnv(envFile: Record<string, string>): GatewayConfig {
  const apiKey = pick(process.env, "LLM_API_KEY") ?? pick(envFile, "LLM_API_KEY") ?? "";
  const model = pick(process.env, "LLM_MODEL") ?? pick(envFile, "LLM_MODEL") ?? "";
  const baseUrl =
    (pick(process.env, "LLM_BASE_URL") ??
      pick(envFile, "LLM_BASE_URL") ??
      DEFAULT_BASE_URL
    ).replace(/\/+$/, "");
  if (!model) throw new Error("未找到模型名：providers.json 与 LLM_MODEL 都为空");
  console.warn(
    "[config] providers.json 不可用，回退 env（LLM_BASE_URL / LLM_MODEL / LLM_API_KEY）",
  );
  return {
    providerId: "env",
    model,
    baseUrl,
    apiKey,
    configuredModelApi: null,
    source: "env",
  };
}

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

function readJsonObject(path: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : null;
  } catch {
    return null;
  }
}

function readJsonStringMap(path: string): Record<string, string> {
  const parsed = readJsonObject(path);
  const out: Record<string, string> = {};
  if (!parsed) return out;
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function pick(env: Record<string, string | undefined>, key: string): string | null {
  if (!key) return null;
  const value = env[key]?.trim();
  return value ? value : null;
}

// ── 协议探测：真实跑之前各发 1 个最小请求 ───────────────────

async function ensureProbes(
  config: GatewayConfig,
): Promise<{ chat: ProbeResult; responses: ProbeResult }> {
  if (probeCache) return probeCache;
  const chat = await probeProtocol(config, "chat");
  const responses = await probeProtocol(config, "responses");
  probeCache = { chat, responses };

  reportProbe("chat", chat);
  reportProbe("responses", responses);
  return probeCache;
}

function reportProbe(protocol: Protocol, probe: ProbeResult): void {
  if (probe.ok) {
    console.log(
      `[probe] ${protocol} ok status=${probe.status} contentType=${probe.contentType ?? "?"} ` +
        `events=${probe.eventCount} first=${probe.firstEvent ?? "?"} ` +
        `types=${probe.eventTypes.slice(0, 6).join(",") || "-"} usage=${probe.usageSeen ? "yes" : "no"} ` +
        `bytes=${probe.bytes} ms=${probe.ms}`,
    );
    return;
  }
  console.log(
    `[probe] ${protocol} unavailable status=${probe.status ?? "none"} reason=${probe.reason ?? "unknown"}`,
  );
}

async function probeProtocol(config: GatewayConfig, protocol: Protocol): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const started = performance.now();
  const body =
    protocol === "chat"
      ? {
          model: config.model,
          messages: [{ role: "user", content: "reply with the single word: pong" }],
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: 16,
          enable_thinking: false,
        }
      : {
          model: config.model,
          input: [
            { role: "user", content: [{ type: "input_text", text: "reply with the single word: pong" }] },
          ],
          stream: true,
          store: false,
          max_output_tokens: 16,
        };

  try {
    const response = await fetch(endpointOf(config, protocol), {
      method: "POST",
      headers: authHeaders(config),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = Buffer.from(await response.arrayBuffer());
    const text = raw.toString("utf8");
    const eventTypes: string[] = [];
    let usageSeen = false;

    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data) as any;
        const type = typeof parsed.type === "string" ? parsed.type : parsed.choices ? "chat.chunk" : "?";
        if (type !== "?") eventTypes.push(type);
        if (parsed.usage || parsed.response?.usage) usageSeen = true;
      } catch {
        // 非 JSON 帧忽略
      }
    }

    const firstEvent = eventTypes[0] ?? null;
    const shapeOk =
      protocol === "chat"
        ? eventTypes.includes("chat.chunk")
        : eventTypes.some((type) => type.startsWith("response."));
    const ok = response.ok && shapeOk;
    let reason: string | undefined;
    if (!response.ok) {
      const detail = extractErrorMessage(text);
      reason = `HTTP ${response.status}${detail ? ` (${detail})` : ""}`;
    } else if (!shapeOk) {
      reason = `unexpected response shape (content-type=${response.headers.get("content-type") ?? "?"})`;
    }

    return {
      ok,
      status: response.status,
      ms: Math.round(performance.now() - started),
      bytes: raw.length,
      contentType: response.headers.get("content-type"),
      eventCount: eventTypes.length,
      firstEvent,
      eventTypes: [...new Set(eventTypes)],
      usageSeen,
      ...(reason ? { reason } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      status: null,
      ms: Math.round(performance.now() - started),
      bytes: 0,
      contentType: null,
      eventCount: 0,
      firstEvent: null,
      eventTypes: [],
      usageSeen: false,
      reason: controller.signal.aborted
        ? `probe timeout after ${PROBE_TIMEOUT_MS}ms`
        : `network error: ${errorText(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

// ── 请求装配：按产品适配器的真实形状 ────────────────────────

function parseCaseInput(c: BenchCase): ParsedCaseInput {
  const raw = c.input ?? {};
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  if (messages.length === 0) throw new Error(`case ${c.id}: input.messages 必须是非空数组`);

  const parsedMessages: CaseMessage[] = messages.map((item: any, index: number) => {
    const role = item?.role;
    const content = item?.content;
    if (role !== "user" && role !== "assistant") {
      throw new Error(`case ${c.id}: messages[${index}].role 必须是 user / assistant`);
    }
    if (typeof content !== "string" || content.trim().length === 0) {
      throw new Error(`case ${c.id}: messages[${index}].content 必须是非空字符串`);
    }
    return { role, content };
  });
  if (parsedMessages[parsedMessages.length - 1]?.role !== "user") {
    throw new Error(`case ${c.id}: 最后一条 message 必须是 user`);
  }

  const tools = Array.isArray(raw.tools)
    ? raw.tools.map((tool: any, index: number): ToolDecl => {
        if (typeof tool?.name !== "string" || tool.name.length === 0) {
          throw new Error(`case ${c.id}: tools[${index}].name 必须是非空字符串`);
        }
        return {
          name: tool.name,
          description: typeof tool.description === "string" ? tool.description : "",
          parameters:
            tool.parameters && typeof tool.parameters === "object" && !Array.isArray(tool.parameters)
              ? tool.parameters
              : { type: "object", properties: {} },
        };
      })
    : null;

  const rawChoice = raw.toolChoice;
  let toolChoice: string | { name: string } | null = null;
  if (typeof rawChoice === "string" && rawChoice.length > 0) {
    toolChoice = rawChoice;
  } else if (rawChoice && typeof rawChoice === "object" && typeof rawChoice.name === "string") {
    toolChoice = { name: rawChoice.name };
  }

  return {
    system: typeof raw.system === "string" && raw.system.trim().length > 0 ? raw.system : "",
    messages: parsedMessages,
    tools: tools && tools.length > 0 ? tools : null,
    toolChoice,
    maxTokens:
      typeof raw.maxTokens === "number" && Number.isInteger(raw.maxTokens) && raw.maxTokens > 0
        ? raw.maxTokens
        : DEFAULT_MAX_TOKENS,
    temperature: typeof raw.temperature === "number" ? raw.temperature : 0,
  };
}

function buildRequestBody(
  protocol: Protocol,
  config: GatewayConfig,
  input: ParsedCaseInput,
): Record<string, unknown> {
  const tools = input.tools;
  const toolChoice = input.toolChoice;

  if (protocol === "chat") {
    const messages: Array<Record<string, unknown>> = [];
    if (input.system) messages.push({ role: "system", content: input.system });
    for (const message of input.messages) {
      messages.push({ role: message.role, content: message.content });
    }
    return {
      model: config.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      temperature: input.temperature,
      max_tokens: input.maxTokens,
      // 与产品 #think-off 变体同口径：关思考，避免 reasoning token 把 TTFT 搅浑
      enable_thinking: false,
      ...(tools
        ? {
            tools: tools.map((tool) => ({
              type: "function",
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
                strict: false,
              },
            })),
            ...(toolChoice ? { tool_choice: chatToolChoice(toolChoice) } : {}),
          }
        : {}),
    };
  }

  const responsesInput: Array<Record<string, unknown>> = [];
  if (input.system) responsesInput.push({ role: "system", content: input.system });
  input.messages.forEach((message, index) => {
    if (message.role === "user") {
      responsesInput.push({
        role: "user",
        content: [{ type: "input_text", text: message.content }],
      });
      return;
    }
    responsesInput.push({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: message.content, annotations: [] }],
      status: "completed",
      id: `msg_pi_${index}`,
    });
  });

  return {
    model: config.model,
    input: responsesInput,
    stream: true,
    store: false,
    temperature: input.temperature,
    max_output_tokens: input.maxTokens,
    ...(tools
      ? {
          tools: tools.map((tool) => ({
            type: "function",
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            strict: false,
          })),
          ...(toolChoice ? { tool_choice: responsesToolChoice(toolChoice) } : {}),
        }
      : {}),
  };
}

function chatToolChoice(choice: string | { name: string }): unknown {
  return typeof choice === "string" ? choice : { type: "function", function: { name: choice.name } };
}

function responsesToolChoice(choice: string | { name: string }): unknown {
  return typeof choice === "string" ? choice : { type: "function", name: choice.name };
}

function endpointOf(config: GatewayConfig, protocol: Protocol): string {
  return `${config.baseUrl}${protocol === "chat" ? "/chat/completions" : "/responses"}`;
}

function authHeaders(config: GatewayConfig): Record<string, string> {
  return {
    authorization: `Bearer ${config.apiKey}`,
    "content-type": "application/json",
  };
}

// ── 流式请求与计量 ───────────────────────────────────────

async function streamWithRetry(
  config: GatewayConfig,
  protocol: Protocol,
  body: Record<string, unknown>,
  label: string,
): Promise<StreamOutcome> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await streamOnce(config, protocol, body, label);
    } catch (error) {
      lastError = error;
      const transient =
        error instanceof TransientUpstreamError || (error instanceof Error && /aborted|network/i.test(error.message));
      if (!transient || attempt === RETRY_ATTEMPTS - 1) throw error;
      console.warn(
        `[bench] retry ${label} attempt=${attempt + 1}/${RETRY_ATTEMPTS}: ${errorText(error)}`,
      );
      await sleep(RETRY_BASE_DELAY_MS * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function streamOnce(
  config: GatewayConfig,
  protocol: Protocol,
  body: Record<string, unknown>,
  label: string,
): Promise<StreamOutcome> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const started = performance.now();
  const outcome: StreamOutcome = {
    text: "",
    toolCalls: [],
    usage: emptyUsage(),
    ttftMs: null,
    firstEventMs: null,
    totalMs: 0,
    bytes: 0,
    eventCount: 0,
    completed: false,
  };

  const noteToken = (): void => {
    if (outcome.ttftMs === null) outcome.ttftMs = performance.now() - started;
  };
  const toolCalls = new Map<string, ToolCall>();
  const chatToolCalls: ToolCall[] = [];

  try {
    let response: Response;
    try {
      response = await fetch(endpointOf(config, protocol), {
        method: "POST",
        headers: authHeaders(config),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw controller.signal.aborted
        ? new TransientUpstreamError(`${label}: request timeout after ${REQUEST_TIMEOUT_MS}ms`)
        : new TransientUpstreamError(`${label}: network error: ${errorText(error)}`);
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => "");
      const detail = extractErrorMessage(raw);
      const message = `${label}: HTTP ${response.status}${detail ? ` (${detail})` : ""}`;
      if (response.status === 429 || response.status >= 500) {
        throw new TransientUpstreamError(message, response.status);
      }
      // 400/401/403/404 是请求形状 / 鉴权 / 路由问题：当基础设施错误，不重试
      throw new Error(message);
    }

    const rawBody = response.body;
    if (!rawBody) throw new Error(`${label}: response has no body`);

    const reader = rawBody.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let dataLines: string[] = [];

    const flushEvent = (): void => {
      if (dataLines.length === 0) {
        eventName = "";
        return;
      }
      const data = dataLines.join("\n");
      dataLines = [];
      const name = eventName;
      eventName = "";
      outcome.eventCount += 1;
      if (outcome.firstEventMs === null) outcome.firstEventMs = performance.now() - started;

      if (data === "[DONE]") {
        outcome.completed = true;
        return;
      }

      let parsed: any;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }

      if (protocol === "chat") {
        handleChatEvent(parsed, outcome, noteToken, chatToolCalls);
      } else {
        handleResponsesEvent(parsed, name, outcome, noteToken, toolCalls);
      }
    };

    const consumeLine = (line: string): void => {
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line === "") {
        flushEvent();
        return;
      }
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /, ""));
        return;
      }
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      }
      // id: / retry: / 注释行忽略
    };

    while (true) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (controller.signal.aborted) {
          throw new TransientUpstreamError(`${label}: request timeout after ${REQUEST_TIMEOUT_MS}ms`);
        }
        throw new TransientUpstreamError(`${label}: stream read failed: ${errorText(error)}`);
      }
      const { value, done } = chunk;
      if (done) break;
      outcome.bytes += value.byteLength;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        consumeLine(line);
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) consumeLine(buffer);
    flushEvent();

    outcome.totalMs = performance.now() - started;
    if (protocol === "chat") {
      outcome.toolCalls = chatToolCalls.filter(Boolean);
    } else {
      outcome.toolCalls = [...toolCalls.values()].filter(
        (call) => call.name.length > 0 || call.arguments.length > 0,
      );
    }
    if (!outcome.completed && !controller.signal.aborted) {
      // 上游没给结束帧不算致命：有的网关直接断流；保留已收到的事件与用量
      console.warn(
        `[bench] ${label}: stream ended without completion marker ` +
          `(events=${outcome.eventCount} bytes=${outcome.bytes})`,
      );
    }
    if (controller.signal.aborted) {
      throw new TransientUpstreamError(`${label}: request timeout after ${REQUEST_TIMEOUT_MS}ms`);
    }
    return outcome;
  } finally {
    clearTimeout(timeout);
  }
}

function handleChatEvent(
  parsed: any,
  outcome: StreamOutcome,
  noteToken: () => void,
  toolCalls: ToolCall[],
): void {
  if (parsed?.error?.message) {
    throw new Error(`upstream error: ${String(parsed.error.message)}`);
  }
  const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : undefined;
  const delta = choice?.delta;

  if (delta) {
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
      noteToken();
    }
    if (typeof delta.content === "string" && delta.content.length > 0) {
      outcome.text += delta.content;
      noteToken();
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const fragment of delta.tool_calls) {
        noteToken();
        const index = typeof fragment?.index === "number" ? fragment.index : toolCalls.length;
        while (toolCalls.length <= index) toolCalls.push({ name: "", arguments: "" });
        const call = toolCalls[index];
        const name = fragment?.function?.name;
        if (typeof name === "string" && name.length > 0 && call.name.length === 0) {
          call.name = name;
        }
        if (typeof fragment?.function?.arguments === "string") {
          call.arguments += fragment.function.arguments;
        }
      }
    }
  }

  if (parsed?.usage) outcome.usage = readChatUsage(parsed.usage);
}

function handleResponsesEvent(
  parsed: any,
  _eventName: string,
  outcome: StreamOutcome,
  noteToken: () => void,
  toolCalls: Map<string, ToolCall>,
): void {
  const type = parsed?.type;
  switch (type) {
    case "response.output_text.delta": {
      if (typeof parsed.delta === "string" && parsed.delta.length > 0) {
        outcome.text += parsed.delta;
        noteToken();
      }
      break;
    }
    case "response.reasoning_text.delta":
    case "response.reasoning_summary_text.delta": {
      if (typeof parsed.delta === "string" && parsed.delta.length > 0) noteToken();
      break;
    }
    case "response.output_item.added": {
      const item = parsed.item;
      if (item?.type === "function_call") {
        noteToken();
        const key = toolKey(item, parsed);
        const call = toolCalls.get(key) ?? { name: "", arguments: "" };
        if (typeof item.name === "string") call.name = item.name;
        if (typeof item.arguments === "string" && item.arguments.length > 0) {
          call.arguments = item.arguments;
        }
        toolCalls.set(key, call);
      }
      break;
    }
    case "response.function_call_arguments.delta": {
      if (typeof parsed.delta === "string" && parsed.delta.length > 0) {
        noteToken();
        const key = typeof parsed.item_id === "string" ? parsed.item_id : `output_${parsed.output_index ?? 0}`;
        const call = toolCalls.get(key) ?? { name: "", arguments: "" };
        call.arguments += parsed.delta;
        toolCalls.set(key, call);
      }
      break;
    }
    case "response.output_item.done": {
      const item = parsed.item;
      if (item?.type === "function_call") {
        const key = toolKey(item, parsed);
        const call = toolCalls.get(key) ?? { name: "", arguments: "" };
        if (typeof item.name === "string") call.name = item.name;
        // done 事件带完整 arguments：以它为准，避免增量拼接重复
        if (typeof item.arguments === "string") call.arguments = item.arguments;
        toolCalls.set(key, call);
      }
      break;
    }
    case "response.completed":
    case "response.incomplete": {
      outcome.completed = true;
      const usage = parsed.response?.usage;
      if (usage) outcome.usage = readResponsesUsage(usage);
      break;
    }
    case "response.failed": {
      const message =
        parsed.response?.error?.message ??
        parsed.error?.message ??
        "response.failed without error message";
      throw new Error(`upstream error: ${String(message)}`);
    }
    default:
      break;
  }
}

function toolKey(item: any, event: any): string {
  if (typeof item?.id === "string" && item.id.length > 0) return item.id;
  if (typeof item?.call_id === "string" && item.call_id.length > 0) return item.call_id;
  return `output_${event?.output_index ?? 0}`;
}

function emptyUsage(): UsageInfo {
  return {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedTokens: null,
    cacheWriteTokens: null,
  };
}

function readChatUsage(raw: any): UsageInfo {
  const promptTokens = numberOrNull(raw?.prompt_tokens);
  const completionTokens = numberOrNull(raw?.completion_tokens);
  const totalTokens =
    numberOrNull(raw?.total_tokens) ??
    (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
  const cachedTokens =
    numberOrNull(raw?.prompt_tokens_details?.cached_tokens) ??
    numberOrNull(raw?.prompt_cache_hit_tokens) ??
    numberOrNull(raw?.cached_tokens);
  const cacheWriteTokens = numberOrNull(raw?.prompt_tokens_details?.cache_write_tokens);
  return { promptTokens, completionTokens, totalTokens, cachedTokens, cacheWriteTokens };
}

function readResponsesUsage(raw: any): UsageInfo {
  const promptTokens = numberOrNull(raw?.input_tokens);
  const completionTokens = numberOrNull(raw?.output_tokens);
  const totalTokens =
    numberOrNull(raw?.total_tokens) ??
    (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
  const cachedTokens = numberOrNull(raw?.input_tokens_details?.cached_tokens);
  const cacheWriteTokens = numberOrNull(raw?.input_tokens_details?.cache_write_tokens);
  return { promptTokens, completionTokens, totalTokens, cachedTokens, cacheWriteTokens };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// ── 汇总：报告 JSON 只带 latency/tokens，其余在这里打印 ─────

function printSummaries(condition: Protocol, runIndex: number): void {
  const rows = samples.filter((row) => row.condition === condition && row.runIndex === runIndex);
  if (rows.length === 0) return;

  console.log(`[summary] ${condition} run=${runIndex} ${summarize(rows)}`);
  const kinds = [...new Set(rows.map((row) => row.kind))].sort();
  for (const kind of kinds) {
    console.log(
      `[summary] ${condition} run=${runIndex} kind=${kind} ` +
        summarize(rows.filter((row) => row.kind === kind)),
    );
  }
}

function summarize(rows: Sample[]): string {
  const ttft = rows.map((row) => row.ttftMs).filter((value): value is number => value !== null);
  const total = rows.map((row) => row.totalMs);
  const bytes = rows.map((row) => row.bytes);
  const prompt = sumOf(rows, "promptTokens");
  const completion = sumOf(rows, "completionTokens");
  const totalTokens = sumOf(rows, "totalTokens");
  const cached = sumOf(rows, "cachedTokens");
  const cacheWrite = sumOf(rows, "cacheWriteTokens");
  const cacheHit =
    prompt !== null && prompt > 0 && cached !== null ? `=${round(cached / prompt, 3)}` : "";

  return (
    `n=${rows.length} ` +
    `ttft_p50=${percentile(ttft, 50)} ttft_p95=${percentile(ttft, 95)} ` +
    `total_p50=${percentile(total, 50)} total_p95=${percentile(total, 95)} ` +
    `bytes_p50=${percentile(bytes, 50)} bytes_p95=${percentile(bytes, 95)} ` +
    `prompt=${fmtNum(prompt)} completion=${fmtNum(completion)} total_tok=${fmtNum(totalTokens)} ` +
    `cached=${fmtNum(cached)} cache_write=${fmtNum(cacheWrite)} cache_hit${cacheHit || "=n/a"}`
  );
}

function sumOf(rows: Sample[], key: keyof Sample): number | null {
  let sum = 0;
  let seen = false;
  for (const row of rows) {
    const value = row[key];
    if (typeof value === "number") {
      sum += value;
      seen = true;
    }
  }
  return seen ? sum : null;
}

/** 最近秩百分位（nearest-rank），样本少时也能给出确定值。 */
function percentile(values: number[], p: number): string {
  if (values.length === 0) return "n/a";
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return String(Math.round(sorted[rank] as number));
}

function round(value: number, digits = 4): number {
  const base = 10 ** digits;
  return Math.round(value * base) / base;
}

function fmtMs(value: number | null): string {
  return value === null ? "n/a" : `${value}ms`;
}

function fmtNum(value: number | null): string {
  return value === null ? "n/a" : String(value);
}

function extractErrorMessage(raw: string): string {
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as any;
    const message = parsed?.error?.message ?? parsed?.message;
    if (typeof message === "string" && message.length > 0) return message.slice(0, 300);
  } catch {
    // 非 JSON：只回前 160 字，避免把整段上游 HTML 刷进日志
  }
  return raw.replace(/\s+/g, " ").slice(0, 160);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export default suite;
