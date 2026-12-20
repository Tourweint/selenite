/**
 * qa-answer 效果 suite（2026-12-06 回答质量 QA 集）。
 *
 * 目的：测「记忆注入对回答质量的影响」，不是召回排名。三条件：
 *   - none        `MEMORY_ENABLED=false`，完全不注入；
 *   - light       现有轻召回：真实 `MemoryEngine.buildContext`（`recallContext` 内同一条路径），
 *                 预算用产品 env `MEMORY_INJECT_LIMIT=3` / `MEMORY_INJECT_MAX_CHARS=800`；
 *   - light+catalog  light + 一段 ≤600 字的记忆目录。
 *
 * 注入链路（实际走的路径）：
 *   - light：`MemoryEngine.buildContext()`（生产 `src/agent/assist.ts#recallContext` 就是
 *     调它，参数来自 `src/memory-inject.ts` 的三个 env 读函数）。suite 用只读快照 + 独立副本，
 *     与 `memory-recall` / `memory-catalog-ab` 同款，原库零写入。
 *   - catalog：**产品没有内置库目录注入**。`persona-inject.ts#personaCatalogTrim` 的 ≤600 字
 *     预算只服务外接库（`memory-bank.ts#bankCatalog`，当前槽位 builtin 且数据源是 persona.db）。
 *     本条件因此是**等价装配**：目录内容由只读 memory.db 现算（scope / 条数 / 类型 / 常见主题），
 *     再用真实 `personaCatalogTrim` 裁到 600 字。它不是产品链路，报告里单独标注。
 *
 * 判分：`keyword` 判 `expect.facts` 命中率 ≥ `minHit`（0.67）。题目事实都来自 memory.db
 * 真实记录；`none` 应明显低（事实不可猜），`light` 应明显高（目标记录进 top-3）。
 *
 * 纪律：不打印 key；日志只回地址 / 模型名 / 注入字数 / token / 耗时。临时 DB 全在
 * runner 的 workDir，teardown 删除；`BENCH_KEEP_WORKDIR=1` 可保留排查。
 */

import { copyFileSync, existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { flagEnabled } from "@lifediary/core/flags";
import { MemoryEngine, SqliteMemoryStore } from "@lifediary/memory";
import type { BenchCase, BenchSuite, CaseOutput, Condition, RunContext } from "../runners/types.ts";
import {
  MEMORY_DB_PATH,
  PROJECTS_DB_PATH,
  readProjectName,
  resolveModelConfig,
  snapshotBase,
  type ModelConfig,
} from "./_memory-bench-lib.ts";
import {
  memoryInjectDedupeEnabled,
  memoryInjectLimit,
  memoryInjectMaxChars,
} from "@lifediary/agent/memory-inject.ts";
import { personaCatalogTrim } from "@lifediary/agent/persona-inject.ts";

const HERE = import.meta.dirname;
const DATASET = resolve(HERE, "../cases/qa-answer/v1.json");

/** 三条件。`BENCH_CATALOG` 是 suite 私有键（不是产品 env），只在本 suite 解释。 */
const CONDITIONS: Condition[] = [
  { name: "none", env: { MEMORY_ENABLED: "false", MEMORY_INJECT_DEDUPE: "true" } },
  {
    name: "light",
    env: {
      MEMORY_ENABLED: "true",
      MEMORY_INJECT_LIMIT: "3",
      MEMORY_INJECT_MAX_CHARS: "800",
      MEMORY_INJECT_DEDUPE: "true",
    },
  },
  {
    name: "light+catalog",
    env: {
      MEMORY_ENABLED: "true",
      MEMORY_INJECT_LIMIT: "3",
      MEMORY_INJECT_MAX_CHARS: "800",
      MEMORY_INJECT_DEDUPE: "true",
      BENCH_CATALOG: "on",
    },
  },
];

const SYSTEM_PROMPT = [
  "你是用户的个人助理。用户会问你关于他/她过去项目、习惯与经历的问题。",
  "如果下面提供了「相关记忆」，请优先依据记忆回答，并保留记忆中的具体名称、数字、路径、版本号等细节。",
  "如果记忆里没有相关信息，就如实说“我不知道”，不要凭常识编造。",
  "用中文简洁回答。",
].join("");

interface RunState {
  base: string;
  model: ModelConfig;
}

const stateByWorkDir = new Map<string, RunState>();
/** `${workDir}|${scopes.join(",")}` → 目录块（同一 condition/run 内按 scope 组合缓存）。 */
const catalogCache = new Map<string, string>();

const suite: BenchSuite = {
  name: "qa-answer",
  datasetPath: DATASET,
  conditions: CONDITIONS,
  /** 每题一次真模型调用；120s 默认够用，显式写清便于报告。 */
  timeoutMs: 120_000,

  async setup(ctx: RunContext): Promise<void> {
    if (!existsSync(MEMORY_DB_PATH)) throw new Error(`记忆库不存在: ${MEMORY_DB_PATH}`);
    const model = resolveModelConfig();
    console.log(`[config] baseUrl=${model.baseUrl} (${model.baseUrlSource}) model=${model.model}`);
    const base = join(ctx.workDir, "memory-base.db");
    snapshotBase(base);
    stateByWorkDir.set(ctx.workDir, { base, model });
  },

  async runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput> {
    const state = stateByWorkDir.get(ctx.workDir);
    if (!state) throw new Error("setup 未生成基准快照 / 模型配置");

    const question = c.input?.question;
    const scopes = c.input?.memoryScopes;
    if (typeof question !== "string" || question.trim().length === 0) {
      throw new Error(`case ${c.id}: input.question 必须是非空字符串`);
    }
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new Error(`case ${c.id}: input.memoryScopes 必须是非空数组`);
    }

    const started = Date.now();
    const context = buildContextFor(question, scopes as string[], state, ctx, c.id);
    const prompt = promptFor(question, context);
    const answer = await askAnswer(state.model, prompt);
    return {
      text: answer.content,
      tokens: answer.usage?.promptTokens,
      latencyMs: Date.now() - started,
    };
  },

  async teardown(ctx: RunContext): Promise<void> {
    const state = stateByWorkDir.get(ctx.workDir);
    stateByWorkDir.delete(ctx.workDir);
    for (const key of [...catalogCache.keys()]) {
      if (key.startsWith(`${ctx.workDir}|`)) catalogCache.delete(key);
    }
    if (!state) return;
    try {
      unlinkSync(state.base);
    } catch {
      // runner 还会整目录删除
    }
  },
};

/**
 * 真实注入装配：`MEMORY_ENABLED` 关 → 空串（生产 `recallContext` 第一行就是这个判断）。
 * 开 → `buildContext`，limit / maxChars / dedupe 全部走 `src/memory-inject.ts` 的产品读法。
 */
function buildContextFor(
  question: string,
  scopes: string[],
  state: RunState,
  ctx: RunContext,
  caseId: string,
): string {
  if (!flagEnabled("MEMORY_ENABLED")) return "";

  const snapshot = join(ctx.workDir, `${slug(caseId)}-${slug(ctx.condition)}.db`);
  copyFileSync(state.base, snapshot);
  const store = new SqliteMemoryStore(snapshot);
  try {
    const engine = new MemoryEngine({ store });
    const boostScopes = scopes.filter((scope) => scope.startsWith("project:"));
    const recalled = engine.buildContext(
      { text: question, scopes, limit: memoryInjectLimit() },
      {
        maxChars: memoryInjectMaxChars(),
        dedupe: memoryInjectDedupeEnabled(),
        ...(boostScopes.length > 0 ? { boostScopes } : {}),
      },
    );
    const useCatalog = (process.env.BENCH_CATALOG ?? "").trim() === "on";
    if (!useCatalog || recalled.length === 0) return recalled;
    const catalog = catalogFor(ctx.workDir, state.base, scopes);
    return catalog ? `${catalog}\n\n${recalled}` : recalled;
  } finally {
    store.close();
    try {
      unlinkSync(snapshot);
    } catch {
      // 副本删除失败不影响结果
    }
  }
}

function promptFor(question: string, context: string): string {
  return [
    "【相关记忆】",
    context.trim() || "（无）",
    "",
    "【问题】",
    question,
  ].join("\n");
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

/**
 * 回答调用：与 `_memory-bench-lib.askModel` 同配置来源，但 max_tokens 放宽到 400
 * （查询改写用 64 够，回答不够）。temperature=0，关 thinking，保证可复现。
 */
async function askAnswer(config: ModelConfig, prompt: string, attempts = 3): Promise<Answer> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await askOnce(config, prompt);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[qa-answer] 第 ${attempt + 1} 次失败：${message}`);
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
      max_tokens: 400,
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

// ── 目录（等价装配；产品无内置库目录）────────────────────────

interface ActiveRow {
  kind: string;
  content: string;
  createdAt: string;
}

function catalogFor(workDir: string, basePath: string, scopes: string[]): string {
  const key = `${workDir}|${scopes.join(",")}`;
  const cached = catalogCache.get(key);
  if (cached !== undefined) return cached;
  const block = buildCatalog(basePath, scopes);
  catalogCache.set(key, block);
  return block;
}

function buildCatalog(basePath: string, scopes: string[]): string {
  const db = new DatabaseSync(basePath, { readOnly: true });
  try {
    const lines: string[] = ["当前记忆目录："];
    for (const scope of scopes) {
      const rows = readActiveRows(db, scope);
      if (rows.length === 0) continue;
      const label = scope === "global" ? "全局" : `项目「${projectLabel(scope)}」`;
      const topics = topicsOf(rows);
      lines.push(
        `- ${label}：${rows.length} 条记忆，类型 ${formatKinds(countKinds(rows))}` +
          (topics.length > 0 ? `，常见主题：${topics.join("、")}` : ""),
      );
    }
    return lines.length > 1 ? personaCatalogTrim(lines) : "";
  } finally {
    db.close();
  }
}

function readActiveRows(db: DatabaseSync, scope: string): ActiveRow[] {
  return db
    .prepare(
      `SELECT kind, content, created_at AS createdAt
       FROM memories
       WHERE scope = ? AND archived_at IS NULL AND superseded_by IS NULL
       ORDER BY created_at DESC`,
    )
    .all(scope) as unknown as ActiveRow[];
}

function projectLabel(scope: string): string {
  if (!scope.startsWith("project:")) return scope;
  const id = scope.slice("project:".length);
  return readProjectName(PROJECTS_DB_PATH, id);
}

function countKinds(rows: ActiveRow[]): Array<{ kind: string; count: number }> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
  return [...counts.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
}

function formatKinds(kinds: Array<{ kind: string; count: number }>): string {
  return kinds
    .slice(0, 3)
    .map((entry) => `${entry.kind} ${entry.count}`)
    .join("、");
}

/** 常见主题：2–4 字汉字词，按出现记录数排序；与 memory-catalog-ab 的目录口径同源。 */
const STOPWORDS = new Set([
  "这个", "可以", "问题", "记忆", "那个", "这些", "那些", "这样", "那样", "这种", "那种",
  "什么", "怎么", "如何", "为什么", "哪些", "哪个", "就是", "不是", "没有", "还是", "因为",
  "所以", "但是", "如果", "然后", "现在", "已经", "需要", "使用", "进行", "通过", "支持",
  "包括", "以及", "或者", "对于", "关于", "根据", "按照", "比如", "例如", "等等", "一个",
  "一些", "一下", "一点", "有些", "有的", "每个", "各个", "其他", "其它", "时候", "的话",
  "之前", "之后", "目前", "当前", "主要", "相关", "部分", "自己", "我们", "他们", "用户",
  "别人", "东西", "情况", "方式", "地方", "时间", "一条", "所有", "每次", "其中", "里面",
  "这里", "那里", "也是", "不能", "可能", "应该", "只是", "就会", "还有", "还要", "直接",
  "默认", "一样", "不会", "出来", "起来", "得到", "保持", "增加", "减少", "出现", "存在",
  "属于", "作为", "发现", "看到", "觉得", "认为", "知道", "告诉", "处理", "实现", "不要",
  "不用", "必须", "否则", "唯一", "新增", "提交", "本地", "执行", "状态", "这类", "那类",
  "工作", "代码", "变更", "任务", "验证", "场景", "配置", "文件", "规范", "需求", "产物",
  "清理", "保留", "主题", "移出", "工具", "信息", "具体", "技术", "环境", "个人", "抽象",
  "表述", "内容", "记录", "功能", "系统", "项目", "全局", "数据",
]);

const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });

function topicsOf(rows: ActiveRow[]): string[] {
  const docFreq = new Map<string, number>();
  const occurrences = new Map<string, number>();
  for (const row of rows) {
    const seen = new Set<string>();
    for (const part of segmenter.segment(row.content)) {
      if (!part.isWordLike) continue;
      const token = part.segment.trim();
      if (!/^\p{Script=Han}{2,4}$/u.test(token)) continue;
      if (STOPWORDS.has(token)) continue;
      occurrences.set(token, (occurrences.get(token) ?? 0) + 1);
      seen.add(token);
    }
    for (const token of seen) docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
  }
  const n = rows.length || 1;
  return [...docFreq.entries()]
    .filter(([, df]) => df / n <= 0.85)
    .map(([token, df]) => ({ token, df, occ: occurrences.get(token) ?? 0 }))
    .sort((a, b) => b.df - a.df || b.occ - a.occ || a.token.localeCompare(b.token))
    .slice(0, 4)
    .map((entry) => entry.token);
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._+-]+/g, "_") || "x";
}

export default suite;
