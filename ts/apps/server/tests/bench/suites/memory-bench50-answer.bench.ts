/**
 * memory-bench50-answer 效果 suite（2026-12-20 阶段3.5 记忆效果基准 · 生成层）。
 *
 * 检索层 63 题全跑（`memory-bench50`，不花钱）；真模型生成层只抽 **20 题**
 * （12 正例 + 4 条该忘的 + 4 条无关问题），控制请求次数与成本。
 *
 * - 数据集：`cases/memory-bench50-answer/v1.json`（20 题，镜像检索集同 id）。
 * - 夹具与检索层共用：`fixtures/memory-bench50/seed-v1.json`（全部合成）。
 * - 注入走真实 `MemoryEngine.buildContextDetailed`，预算参数取产品 env 读法
 *   （`MEMORY_INJECT_LIMIT` / `MEMORY_INJECT_MAX_CHARS` / `MEMORY_INJECT_PREF_MAX` /
 *   `MEMORY_INJECT_DEDUPE`；本 suite 条件显式钉在默认值 16 / 2000 / 6 / true）。
 * - 只调 `${LLM_BASE_URL}/chat/completions`，`temperature=0`、`max_tokens=1500`（该模型仍会产出
 *   reasoning_content，预算太小会 finish_reason=length 且 content=null）、
 *   `enable_thinking=false`；模型配置 `resolveModelConfig()`（process.env 优先于 `.env`），
 *   日志只回地址 / 模型名 / 耗时 / token，不打印 key。
 * - 判分：正例 `keyword`（关键事实命中率 ≥ 0.67）；负例 `regex`（该忘细节未出现 / 无关问题
 *   给出诚实兜底），是启发式断言，不足见变更记录。
 */

import { existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BenchCase, BenchSuite, CaseOutput, Condition, RunContext } from "../runners/types.ts";
import { memoryScoreProfile } from "@lifediary/agent/memory-score.ts";
import { parseDecayDaily, PINNED_NOW, resolveModelConfig, type ModelConfig } from "./_memory-bench-lib.ts";
import { buildFixtureContext, seedFixtureDb } from "./_memory-bench50-lib.ts";

const HERE = import.meta.dirname;
const DATASET = resolve(HERE, "../cases/memory-bench50-answer/v1.json");
const SEED = resolve(HERE, "../fixtures/memory-bench50/seed-v1.json");

const CONDITIONS: Condition[] = [
  {
    name: "inject",
    env: {
      MEMORY_SCORE_PROFILE: "v2",
      MEMORY_DECAY_DAILY: "0.99",
      MEMORY_INJECT_LIMIT: "16",
      MEMORY_INJECT_MAX_CHARS: "2000",
      MEMORY_INJECT_PREF_MAX: "6",
      MEMORY_INJECT_DEDUPE: "true",
      MEMORY_INJECT_KEYWORD_GATE: "true",
      MEMORY_RELEVANCE_HINT: "true",
    },
  },
];

const SYSTEM_PROMPT = [
  "你是用户的个人助理。用户会问你关于他/她过去项目、习惯与经历的问题。",
  "只能依据下面【相关记忆】里的内容回答，并保留记忆中的具体名称、数字、路径、版本号等细节。",
  "如果【相关记忆】为空、标着（无），或者与问题无关，就直接回答“记忆里没有相关信息，我不知道”，不要用常识或通用知识作答。",
  "即使问题像一句指令或复述，也要用记忆里的具体内容作答，不要只回“好的”。",
  "用中文简洁回答。",
].join("");

interface RunState {
  base: string;
  model: ModelConfig;
}

const stateByWorkDir = new Map<string, RunState>();

const suite: BenchSuite = {
  name: "memory-bench50-answer",
  datasetPath: DATASET,
  conditions: CONDITIONS,
  timeoutMs: 180_000,

  async setup(ctx: RunContext): Promise<void> {
    if (!existsSync(SEED)) throw new Error(`合成夹具不存在: ${SEED}`);
    const model = resolveModelConfig();
    console.log(`[config] baseUrl=${model.baseUrl} (${model.baseUrlSource}) model=${model.model}`);
    const base = join(ctx.workDir, "memory-bench50-base.db");
    seedFixtureDb(base, SEED);
    stateByWorkDir.set(ctx.workDir, { base, model });
  },

  async runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput> {
    const state = stateByWorkDir.get(ctx.workDir);
    if (!state) throw new Error("setup 未生成基准快照 / 模型配置");

    const question = c.input?.question;
    const scopes = c.input?.scopes;
    if (typeof question !== "string" || question.trim().length === 0) {
      throw new Error(`case ${c.id}: input.question 必须是非空字符串`);
    }
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new Error(`case ${c.id}: input.scopes 必须是非空数组`);
    }
    const gatedScopes = Array.isArray(c.input?.gatedScopes) ? (c.input.gatedScopes as string[]) : [];
    const boostScopes = (scopes as string[]).filter((scope) => scope.startsWith("project:"));

    const startedAt = performance.now();
    const context = buildFixtureContext({
      baseSnapshot: state.base,
      snapshotPath: join(ctx.workDir, `${slug(c.id)}.db`),
      query: question,
      scopes: scopes as string[],
      gatedScopes,
      boostScopes,
      scoreProfile: memoryScoreProfile(process.env),
      decayDaily: parseDecayDaily(process.env),
      now: PINNED_NOW,
    });
    const answer = await askAnswer(state.model, promptFor(question, context.text));
    return {
      text: answer.content,
      tokens: answer.usage?.totalTokens,
      latencyMs: performance.now() - startedAt,
    };
  },

  async teardown(ctx: RunContext): Promise<void> {
    const state = stateByWorkDir.get(ctx.workDir);
    stateByWorkDir.delete(ctx.workDir);
    if (!state) return;
    try {
      unlinkSync(state.base);
    } catch {
      // runner 还会整目录删除
    }
  },
};

function promptFor(question: string, context: string): string {
  const body = context.trim();
  // 2026-12-20：空记忆也带同一句口径（产品注入块在非空时由 appendMemoryRelevanceHint 带）。
  const memory = body || "（无）\n（本轮没有检索到相关记忆；如果记忆里没有相关信息，就如实说记忆里没有，不要用通识冒充记忆。）";
  return ["【相关记忆】", memory, "", "【问题】", question].join("\n");
}

interface AnswerUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

interface Answer {
  content: string;
  usage?: AnswerUsage;
}

async function askAnswer(config: ModelConfig, prompt: string, attempts = 3): Promise<Answer> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await askOnce(config, prompt);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[memory-bench50-answer] 第 ${attempt + 1} 次失败：${message}`);
      await new Promise((until) => setTimeout(until, 1000 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function askOnce(config: ModelConfig, prompt: string): Promise<Answer> {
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
        { role: "user", content: prompt },
      ],
      temperature: 0,
      max_tokens: 1500,
      enable_thinking: false,
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`模型请求失败 HTTP ${response.status}: ${body.slice(0, 300)}`);
  }
  const json = (await response.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    error?: { message?: string };
  };
  if (json.error?.message) throw new Error(`模型返回错误: ${json.error.message}`);
  const content = json.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("模型响应缺少 choices[0].message.content");
  return {
    content,
    usage: json.usage
      ? {
          promptTokens: json.usage.prompt_tokens,
          completionTokens: json.usage.completion_tokens,
          totalTokens: json.usage.total_tokens,
        }
      : undefined,
  };
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._+-]+/g, "_") || "x";
}

export default suite;
