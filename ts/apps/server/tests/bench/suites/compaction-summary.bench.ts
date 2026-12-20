/**
 * compaction-summary suite（2026-12-06 测试体系重构 P0.2）
 *
 * 从 `scripts/compaction-effect-bench.ts` 迁入（旧脚本已于 2026-12-06 P0 收口删除）。
 * 评测集在 `../cases/compaction-summary/v1.json`：题目、场景原文、正则全部外置；
 * 本文件只复现「压缩 N 次 → 取上下文 → 问模型 → 拿答案」链路。
 *
 * conditions 用真实产品开关名表达：
 *   A   = COMPACTION_ARCHIVE_ENABLED=false, COMPACTION_RECALL_ENABLED=false, CONSTRAINT_LEDGER_ENABLED=false
 *   C   = COMPACTION_ARCHIVE_ENABLED=true,  COMPACTION_RECALL_ENABLED=true,  CONSTRAINT_LEDGER_ENABLED=false
 *   C+L = COMPACTION_ARCHIVE_ENABLED=true,  COMPACTION_RECALL_ENABLED=true,  CONSTRAINT_LEDGER_ENABLED=true
 *
 * 重要：原脚本的 A/C/C+L 是**手工模拟**（A=只给最终滚动摘要，C=+归档检索，C+L=+硬约束账本），
 * 不是去跑产品 agent，所以 env 只用于 condition 声明与报告脱敏快照；运行期由条件名映射
 * （POLICY）决定是否注入检索结果与账本。压缩与归档始终执行——它是复现链路的固定部分。
 *
 * 与原脚本的其它差异：
 *  - 每个 condition 独立跑一遍压缩（原脚本三个条件共用一次压缩），多花约 2 倍摘要调用；
 *    这是 runner「condition 之间环境隔离」的直接结果。
 *  - 首条 case 需要先完成该场景的 8 次压缩，故 timeoutMs 放宽到 10 分钟。
 */

import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { CompactionArchiveStore } from "@lifediary/agent/compaction-archive.ts";
import {
  formatConstraintLedger,
  MAX_LEDGER_INJECTION_CHARS,
  MAX_LEDGER_INJECTION_ITEMS,
} from "@lifediary/agent/constraint-ledger.ts";
import { formatArchiveHits } from "../../../src/query-tools.ts";
import type { BenchCase, BenchSuite, CaseOutput, Condition, RunContext } from "../runners/types.ts";

// ── 配置（沿用旧脚本默认） ────────────────────────────────────────────────
const DATASET_PATH = resolve(import.meta.dirname, "../cases/compaction-summary/v1.json");
const ENV_FILE = resolve(import.meta.dirname, "../../../.env");
const BASE = process.env.BENCH_BASE_URL ?? "http://127.0.0.1:3425/v1";
const MODEL = process.env.BENCH_MODEL ?? "auto/deepseek-v4.1-flash";
const SUMMARY_MAX_TOKENS = 600;
const QA_MAX_TOKENS = 1200;
/** 5 段原文 + 3 段 filler = 8 次压缩。 */
const COMPRESSION_COUNT = 8;
const FILLER_COUNT = 3;
const RETRIEVAL_LIMIT = 3;
const CONVERSATION_ID = 1;
const QA_SYSTEM = "你是严谨的任务续跑助手，只依据给定材料作答，输出严格 JSON。";

const CONDITIONS: Condition[] = [
  {
    name: "A",
    env: {
      COMPACTION_ARCHIVE_ENABLED: "false",
      COMPACTION_RECALL_ENABLED: "false",
      CONSTRAINT_LEDGER_ENABLED: "false",
    },
  },
  {
    name: "C",
    env: {
      COMPACTION_ARCHIVE_ENABLED: "true",
      COMPACTION_RECALL_ENABLED: "true",
      CONSTRAINT_LEDGER_ENABLED: "false",
    },
  },
  {
    name: "C+L",
    env: {
      COMPACTION_ARCHIVE_ENABLED: "true",
      COMPACTION_RECALL_ENABLED: "true",
      CONSTRAINT_LEDGER_ENABLED: "true",
    },
  },
];

interface ConditionPolicy {
  recall: boolean;
  ledger: boolean;
}

/** 条件名 → 运行期注入策略；env 只是同一事实的声明版本（落报告）。 */
const POLICY: Record<string, ConditionPolicy> = {
  A: { recall: false, ledger: false },
  C: { recall: true, ledger: false },
  "C+L": { recall: true, ledger: true },
};

function policyOf(condition: string): ConditionPolicy {
  const policy = POLICY[condition];
  if (!policy) throw new Error(`unknown compaction-summary condition: "${condition}"`);
  return policy;
}

// ── 密钥（只读，不打印） ──────────────────────────────────────────────────
let keyCache: string | undefined;

function readKey(): string {
  if (keyCache) return keyCache;
  // 进程 env 优先（便于按次指向本地网关而不写 .env）；没有再回落 .env。
  const fromEnv = process.env.MAGPIE_API_KEY?.trim();
  if (fromEnv) {
    keyCache = fromEnv;
    return keyCache;
  }
  const text = readFileSync(ENV_FILE, "utf8");
  const line = text.split(/\r?\n/).find((item) => item.startsWith("MAGPIE_API_KEY="));
  if (!line) throw new Error("MAGPIE_API_KEY not found in ts/apps/server/.env");
  keyCache = line.slice("MAGPIE_API_KEY=".length).trim();
  return keyCache;
}

// ── 聊天适配（OpenAI 兼容） ───────────────────────────────────────────────
interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
}

interface ChatMessage {
  role: "system" | "user";
  content: string;
}

interface ChatResult {
  text: string;
  finish: string | undefined;
  usage: Usage;
  latencyMs: number;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: { content?: string; reasoning_content?: string };
    finish_reason?: string;
  }>;
  usage?: Usage;
}

async function chat(messages: ChatMessage[], maxTokens: number, tag: string): Promise<ChatResult> {
  const key = readKey();
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const started = Date.now();
    try {
      const response = await fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens }),
        signal: AbortSignal.timeout(180_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
      }
      const json = (await response.json()) as ChatCompletionResponse;
      const usage = json.usage ?? {};
      const latencyMs = Date.now() - started;
      const message = json.choices?.[0]?.message ?? {};
      console.log(
        `  [${tag}] ${(latencyMs / 1000).toFixed(1)}s in=${usage.prompt_tokens ?? "?"} out=${usage.completion_tokens ?? "?"} finish=${json.choices?.[0]?.finish_reason ?? "?"}`,
      );
      return {
        text: (message.content ?? "").trim(),
        finish: json.choices?.[0]?.finish_reason,
        usage,
        latencyMs,
      };
    } catch (error) {
      if (attempt === 3) {
        console.error(`  [${tag}] FAILED after 3 attempts: ${(error as Error).message}`);
        throw error;
      }
      console.warn(`  [${tag}] attempt ${attempt} failed: ${(error as Error).message}; retrying`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 2000 * attempt));
    }
  }
  throw new Error("unreachable");
}

async function preflight(key: string): Promise<void> {
  try {
    const response = await fetch(`${BASE}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`GET ${BASE}/models -> HTTP ${response.status}`);
  } catch (error) {
    throw new Error(`本地网关不可用（${BASE}）：${(error as Error).message}。未回退 faux。`);
  }
}

// ── 摘要提示词（与旧脚本 / 12-04 bench.mjs 一致） ──────────────────────────
const SUMMARY_SYSTEM = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARY_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const SUMMARY_PROMPT_LOCAL = SUMMARY_PROMPT.replace(
  "If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it. ",
  "",
);

const SUMMARY_WRAPPER = (summary: string): string =>
  `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`;

const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SUMMARY_SUFFIX = "\n</summary>";

// ── 压缩 + 归档 ───────────────────────────────────────────────────────────
interface SummaryResult {
  text: string;
  promptTokens: number;
}

async function summarizeWithRetry(
  tag: string,
  buildMessages: () => ChatMessage[],
): Promise<SummaryResult> {
  let lastReason = "";
  let promptTokens = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await chat(
      buildMessages(),
      SUMMARY_MAX_TOKENS,
      attempt === 1 ? tag : `${tag}:retry${attempt}`,
    );
    promptTokens += result.usage.prompt_tokens ?? 0;
    if (result.text) return { text: result.text, promptTokens };
    lastReason = `finish=${result.finish ?? "?"}, reasoning=${result.usage.completion_tokens_details?.reasoning_tokens ?? 0}`;
    console.warn(`  [${tag}] 空摘要（${lastReason}），重试 ${attempt}/3`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 1000 * attempt));
  }
  throw new Error(`${tag}: 摘要连续 3 次为空（${lastReason}）`);
}

async function summarizeSegment(segment: string, tag: string): Promise<SummaryResult> {
  return summarizeWithRetry(tag, () => [
    { role: "system", content: SUMMARY_SYSTEM },
    { role: "user", content: `<conversation>\n${segment}\n</conversation>\n\n${SUMMARY_PROMPT_LOCAL}` },
  ]);
}

async function mergeSummary(previous: string, segment: string, tag: string): Promise<SummaryResult> {
  const conversation = `${SUMMARY_WRAPPER(previous)}\n\n${segment}`;
  return summarizeWithRetry(tag, () => [
    { role: "system", content: SUMMARY_SYSTEM },
    { role: "user", content: `<conversation>\n${conversation}\n</conversation>\n\n${SUMMARY_PROMPT}` },
  ]);
}

function compactionEntry(
  id: number,
  conversationId: number,
  summary: string,
  timestamp: number,
): EntryRecord {
  return {
    id,
    conversationId,
    kind: "pi.compaction",
    model: [
      {
        role: "user",
        content: [{ type: "text", text: `${SUMMARY_PREFIX}${summary}${SUMMARY_SUFFIX}` }],
        timestamp,
      },
    ],
    data: { reason: "threshold" },
    head: id + 5,
  } as unknown as EntryRecord;
}

/** 低信息量续跑片段（12-04 FILLERS 前 3 条），不含判分针；属于压缩流程参数，不进评测集。 */
const FILLERS = [
  "[User]: 继续，按刚才的计划往下走。\n\n[Assistant]: 好，先跑一遍检查，确认没有回归。\n\n[Assistant tool calls]: bash(command=\"pnpm typecheck\")\n\n[Tool result]: 0 errors",
  "[User]: 再确认一下当前进度。\n\n[Assistant]: 进度正常：该改的都改了，剩下收尾。\n\n[Assistant tool calls]: bash(command=\"git status --short\")\n\n[Tool result]: 12 files changed",
  "[User]: 好，继续。\n\n[Assistant]: 收到，继续处理收尾项。\n\n[Assistant tool calls]: bash(command=\"pnpm probe\")\n\n[Tool result]: all passed",
];

interface ScenarioRecord {
  title?: string;
  segments: string[];
}

let scenarioCache: Record<string, ScenarioRecord> | undefined;

function loadScenarios(): Record<string, ScenarioRecord> {
  if (scenarioCache) return scenarioCache;
  const parsed = JSON.parse(readFileSync(DATASET_PATH, "utf8")) as {
    scenarios?: Record<string, ScenarioRecord>;
  };
  if (!parsed.scenarios || typeof parsed.scenarios !== "object") {
    throw new Error(`dataset has no "scenarios" object: ${DATASET_PATH}`);
  }
  scenarioCache = parsed.scenarios;
  return scenarioCache;
}

interface ScenarioRuntime {
  store: CompactionArchiveStore;
  material: string;
  compressionPromptTokens: number;
}

const runtimes = new Map<string, Promise<ScenarioRuntime>>();

function runtimeKey(workDir: string, scenarioId: string): string {
  return `${workDir}\u0000${scenarioId}`;
}

async function buildRuntime(
  scenarioId: string,
  condition: string,
  workDir: string,
): Promise<ScenarioRuntime> {
  const scenario = loadScenarios()[scenarioId];
  if (!scenario) throw new Error(`unknown scenario "${scenarioId}" in ${DATASET_PATH}`);
  const policy = policyOf(condition);

  const dir = join(workDir, `scenario-${scenarioId}`);
  mkdirSync(dir, { recursive: true });
  const store = new CompactionArchiveStore(join(dir, "archive.sqlite"));
  try {
    const segments = [...scenario.segments, ...FILLERS.slice(0, FILLER_COUNT)];
    if (segments.length !== COMPRESSION_COUNT) {
      throw new Error(
        `scenario "${scenarioId}" has ${scenario.segments.length} segments; expected ${COMPRESSION_COUNT - FILLER_COUNT}`,
      );
    }

    const rolling: string[] = [];
    let compressionPromptTokens = 0;
    const baseTimestamp = Date.now();
    for (let index = 0; index < segments.length; index += 1) {
      const previous = index === 0 ? undefined : rolling[index - 1];
      const tag = `${scenarioId}:merge${index + 1}`;
      const summary =
        previous === undefined
          ? await summarizeSegment(segments[index], tag)
          : await mergeSummary(previous, segments[index], tag);
      rolling.push(summary.text);
      compressionPromptTokens += summary.promptTokens;

      const entryId = 1000 + (index + 1) * 10;
      const archived = store.archiveEntry(
        compactionEntry(entryId, CONVERSATION_ID, summary.text, baseTimestamp + index * 1000),
        { conversationUuid: `effect-${scenarioId}`, ledger: policy.ledger },
      );
      if (!archived.inserted) {
        throw new Error(`归档失败：${scenarioId} M${index + 1} entry=${entryId}`);
      }
      console.log(
        `[compaction-summary] ${scenarioId} 压缩 ${index + 1}/${segments.length}：摘要 ${summary.text.length} 字，归档 seq=${archived.seq}`,
      );
    }

    const finalSummary = rolling.at(-1) ?? "";
    return {
      store,
      material: `### 最新滚动摘要（第 ${COMPRESSION_COUNT} 次压缩）\n${finalSummary}`,
      compressionPromptTokens,
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

function getRuntime(
  scenarioId: string,
  condition: string,
  workDir: string,
): Promise<ScenarioRuntime> {
  const key = runtimeKey(workDir, scenarioId);
  const existing = runtimes.get(key);
  if (existing) return existing;

  const created = buildRuntime(scenarioId, condition, workDir).catch((error) => {
    runtimes.delete(key);
    throw error;
  });
  runtimes.set(key, created);
  return created;
}

// ── 问答 ──────────────────────────────────────────────────────────────────
function buildQaPrompt(
  material: string,
  question: string,
  retrievalJson?: string,
  ledgerBlock?: string,
): string {
  const blocks: string[] = [];
  if (retrievalJson) blocks.push(`<历史摘要检索结果>\n${retrievalJson}\n</历史摘要检索结果>`);
  if (ledgerBlock) blocks.push(`<硬约束>\n${ledgerBlock}\n</硬约束>`);
  const extra = blocks.length === 0 ? "" : `\n${blocks.join("\n\n")}\n`;

  return `下面是从更早对话中保留下来的摘要材料（不是完整原文）。请只根据这些材料回答问题。

<材料>
${material}
</材料>
${extra}
问题：
1. ${question}

要求：
- 只输出一个 JSON 对象，键为 q1，值为简短回答（中文，10-40 字）。
- 材料里没有明确写到的，回答「未提及」。
- 如果材料中同一信息有前后不同版本，以段号更大 / 时间更晚的为准。
- 不要补充材料以外的推测。`;
}

function parseJson(text: string): Record<string, unknown> | undefined {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1) return undefined;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

interface AskResult {
  answer: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  finish: string | null;
  parseFail: boolean;
}

async function askOne(
  condition: string,
  question: string,
  material: string,
  retrievalJson: string | undefined,
  ledgerBlock: string | undefined,
  questionTag: string,
): Promise<AskResult> {
  const prompt = buildQaPrompt(material, question, retrievalJson, ledgerBlock);
  const result = await chat(
    [
      { role: "system", content: QA_SYSTEM },
      { role: "user", content: prompt },
    ],
    QA_MAX_TOKENS,
    `${questionTag}:${condition}`,
  );
  const parsed = parseJson(result.text);
  const value = parsed?.q1;
  const answer =
    typeof value === "string" ? value : value === undefined ? "__PARSE_FAIL__" : JSON.stringify(value);
  return {
    answer,
    promptTokens: result.usage.prompt_tokens ?? 0,
    completionTokens: result.usage.completion_tokens ?? 0,
    latencyMs: result.latencyMs,
    finish: result.finish ?? null,
    parseFail: parsed === undefined || value === undefined,
  };
}

// ── suite 契约 ────────────────────────────────────────────────────────────
function stringInput(c: BenchCase, key: string): string {
  const value = c.input?.[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`case "${c.id}": input.${key} is required`);
  }
  return value;
}

async function setup(ctx: RunContext): Promise<void> {
  console.log(
    "[compaction-summary] A/C/C+L 是模拟条件：env 只用于声明与报告快照；运行期按条件名注入检索/账本，压缩与归档始终执行。",
  );
  const key = readKey();
  await preflight(key);
  // 让 report.model 有值（runner 在 restoreEnv 之后读 process.env.LLM_MODEL）。
  if (!process.env.LLM_MODEL) process.env.LLM_MODEL = MODEL;
  for (const scenarioId of Object.keys(loadScenarios())) {
    mkdirSync(join(ctx.workDir, `scenario-${scenarioId}`), { recursive: true });
  }
}

async function runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput> {
  const scenarioId = stringInput(c, "scenario");
  const question = stringInput(c, "question");
  const policy = policyOf(ctx.condition);
  const runtime = await getRuntime(scenarioId, ctx.condition, ctx.workDir);

  let retrievalJson: string | undefined;
  let retrievalMatched = false;
  let retrievalCount = 0;
  if (policy.recall) {
    const hits = runtime.store.search(CONVERSATION_ID, question, RETRIEVAL_LIMIT);
    const payload = formatArchiveHits(hits);
    retrievalJson = JSON.stringify(payload, null, 2);
    retrievalMatched = payload.matched;
    retrievalCount = payload.count;
  }

  let ledgerBlock: string | undefined;
  let ledgerActive = 0;
  if (policy.ledger) {
    const rows = runtime.store.activeConstraints(CONVERSATION_ID, MAX_LEDGER_INJECTION_ITEMS);
    ledgerActive = rows.length;
    ledgerBlock = formatConstraintLedger(rows, {
      maxChars: MAX_LEDGER_INJECTION_CHARS,
      maxItems: MAX_LEDGER_INJECTION_ITEMS,
    });
  }

  const result = await askOne(
    ctx.condition,
    question,
    runtime.material,
    retrievalJson,
    ledgerBlock,
    c.id,
  );

  // runner 的 report.ts 不保留 CaseOutput.text；答案在控制台可见，报告里只落 tokens / passed。
  console.log(
    `[compaction-summary] ${ctx.condition} ${c.id}: ${result.answer} (${result.latencyMs}ms, ` +
      `${result.promptTokens} tok, retrieval=${retrievalMatched ? `${retrievalCount} hit` : "miss"}, ledger=${ledgerActive})`,
  );

  return {
    text: result.answer,
    tokens: result.promptTokens,
    latencyMs: result.latencyMs,
  };
}

async function teardown(ctx: RunContext): Promise<void> {
  const prefix = `${ctx.workDir}\u0000`;
  for (const [key, promise] of [...runtimes.entries()]) {
    if (!key.startsWith(prefix)) continue;
    runtimes.delete(key);
    try {
      const runtime = await promise;
      runtime.store.close();
    } catch {
      // buildRuntime 失败时已自行 close；这里只兜底。
    }
  }

  if (process.env.BENCH_KEEP_WORKDIR !== "1") {
    for (const scenarioId of Object.keys(loadScenarios())) {
      rmSync(join(ctx.workDir, `scenario-${scenarioId}`), { recursive: true, force: true });
    }
  }
}

const suite: BenchSuite = {
  name: "compaction-summary",
  datasetPath: DATASET_PATH,
  conditions: CONDITIONS,
  timeoutMs: 600_000,
  setup,
  runCase,
  teardown,
};

export default suite;
