/**
 * memory-catalog-ab 效果 suite（2026-12-06 测试体系重构 P0.2）。
 *
 * 来源：`scripts/memory-catalog-ab.ts` 的 A/B 实验——「记忆目录」注入 query 改写 prompt
 * 能否提升召回。链路逐段复用原脚本：实时目录统计 → 模型改写 query → 只读快照召回。
 *
 * - 数据集：`cases/memory-catalog-ab/v1.json`，case 内容镜像 `cases/memory-recall/v1.json`
 *   （同一 20 条）。runner 要求 `dataset.suite === suite.name`，所以不能直接共用同一个 JSON；
 *   改题时两份一起改（内容必须一致，见 git diff 对照）。
 * - 条件 A/B 是 **prompt 变体**：原脚本把 `catalogBlock` 作为参数传给 `promptFor`，产品里
 *   没有对应 env。因此用 suite 私有键 `BENCH_CATALOG=off|on` 表示，**不是产品 env**，
 *   但会进报告 `envSnapshot` 标明条件参数。
 * - 目录统计与召回都基于 setup 时 `VACUUM INTO` 的基准快照；每 case 再复制副本召回，
 *   原库零写入。目录块在 workDir 内按 scope 缓存，case 之间不重复统计。
 * - 与原脚本的差异（只影响诊断口径，不改 A/B 判定）：
 *   1. 快照用 `VACUUM INTO`（原脚本直接 copyFileSync 原库，可能带 WAL 尾巴）；
 *   2. 召回统一 limit=200（原脚本 Hit@5 用 limit=5，另跑 limit=200 取 fullRank；
 *      同一排序下 rank≤5 与 limit=5 一致，`latencyMs` 因此略高）；
 *   3. 召回时钟固定为 `PINNED_NOW`（原脚本用当前时间），与 memory-recall 同口径以便跨轮次 diff；
 *   4. 模型配置 process.env 可覆盖 .env（原脚本只读 .env），便于按次指定本地网关。
 * - 模型配置与 `memory-catalog-ab.ts` 同口径（.env 的 LLM_API_KEY / LLM_MODEL /
 *   LLM_BASE_URL，缺 baseUrl 回落 dashscope）。
 */

import { existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BenchCase, BenchSuite, CaseOutput, Condition, RunContext } from "../runners/types.ts";
import {
  MEMORY_DB_PATH,
  PINNED_NOW,
  PROJECTS_DB_PATH,
  askModelWithRetry,
  parseQuery,
  promptFor,
  readProjectName,
  recallOnce,
  resolveModelConfig,
  snapshotBase,
  type ModelConfig,
} from "./_memory-bench-lib.ts";

const HERE = import.meta.dirname;
const DATASET = resolve(HERE, "../cases/memory-catalog-ab/v1.json");
const MAX_CATALOG_CHARS = 200;

const CONDITIONS: Condition[] = [
  { name: "A", env: { BENCH_CATALOG: "off" } },
  { name: "B", env: { BENCH_CATALOG: "on" } },
];

interface RunState {
  base: string;
  model: ModelConfig;
}

const stateByWorkDir = new Map<string, RunState>();
/** `${workDir}|${scope}` → 目录块（同一 run 内只统计一次）。 */
const catalogCache = new Map<string, string>();

const suite: BenchSuite = {
  name: "memory-catalog-ab",
  datasetPath: DATASET,
  conditions: CONDITIONS,

  async setup(ctx: RunContext): Promise<void> {
    if (!existsSync(MEMORY_DB_PATH)) throw new Error(`记忆库不存在: ${MEMORY_DB_PATH}`);
    // 模型配置在 setup 里解析：缺 key / model 属于基础设施错误，开跑前炸，不等到第一条 case。
    const model = resolveModelConfig();
    console.log(`[config] baseUrl=${model.baseUrl} (${model.baseUrlSource}) model=${model.model}`);
    const base = join(ctx.workDir, "memory-base.db");
    snapshotBase(base);
    stateByWorkDir.set(ctx.workDir, { base, model });
  },

  async runCase(c: BenchCase, ctx: RunContext): Promise<CaseOutput> {
    const state = stateByWorkDir.get(ctx.workDir);
    if (!state) throw new Error("setup 未生成基准快照 / 模型配置");

    const question = c.input?.question ?? c.input?.query;
    const scopes = c.input?.scopes;
    if (typeof question !== "string" || question.length === 0) {
      throw new Error(`case ${c.id}: input.question 必须是非空字符串`);
    }
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new Error(`case ${c.id}: input.scopes 必须是非空数组`);
    }
    const targetScope = (scopes as string[]).find((scope) => scope !== "global");
    if (!targetScope || !targetScope.startsWith("project:")) {
      throw new Error(`case ${c.id}: input.scopes 缺少 project:<id>`);
    }
    const projectId = targetScope.slice("project:".length);
    const projectName = readProjectName(PROJECTS_DB_PATH, projectId);

    const useCatalog = (process.env.BENCH_CATALOG ?? "").trim() === "on";
    const catalogBlock = useCatalog
      ? catalogFor(ctx.workDir, state.base, targetScope, projectName)
      : undefined;

    const prompt = promptFor(question, projectName, catalogBlock);
    const answer = await askModelWithRetry(state.model, prompt);
    const parsed = parseQuery(answer.content, question);

    const { list, latencyMs } = recallOnce({
      baseSnapshot: state.base,
      snapshotPath: join(ctx.workDir, `${slug(c.id)}-${ctx.condition}.db`),
      query: parsed.query,
      scopes: scopes as string[],
      limit: 200,
      now: PINNED_NOW,
    });

    return { list, latencyMs };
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

// ── 目录统计（与 memory-catalog-ab.ts 同口径）────────────────

interface ActiveRow {
  id: string;
  kind: string;
  content: string;
  createdAt: string;
}

const STOPWORDS = new Set([
  // 用户点名的泛词
  "这个", "可以", "问题", "记忆",
  // 指示 / 连接 / 情态 / 泛化动词
  "那个", "这些", "那些", "这样", "那样", "这种", "那种", "一种", "一样",
  "什么", "怎么", "如何", "为什么", "什么样", "哪些", "哪个",
  "就是", "不是", "没有", "还是", "因为", "所以", "但是", "如果", "然后",
  "现在", "已经", "需要", "使用", "进行", "通过", "支持", "包括", "以及",
  "或者", "对于", "关于", "根据", "按照", "比如", "例如", "等等",
  "一个", "一些", "一下", "一点", "有些", "有的", "每个", "各个", "其他", "其它",
  "时候", "的话", "之前", "之后", "目前", "当前", "主要", "相关", "部分",
  "自己", "我们", "他们", "用户", "别人", "东西", "情况", "方式", "地方",
  "时间", "一条", "所有", "每次", "其中", "里面", "这里", "那里",
  "也是", "不能", "可能", "应该", "只是", "就会", "还有", "还要",
  "怎么", "直接", "默认", "一样", "不会", "不是", "已经", "出来", "起来",
  "得到", "保持", "增加", "减少", "出现", "存在", "属于", "作为",
  "发现", "看到", "觉得", "认为", "知道", "告诉", "处理", "实现",
  "不要", "不用", "必须", "否则", "默认", "唯一", "新增", "提交",
  "本地", "执行", "状态", "这类", "那类", "工作", "代码", "变更",
  "任务", "验证", "场景", "配置", "文件", "规范", "需求", "产物",
  "清理", "保留", "主题", "移出", "工具", "信息", "具体", "技术",
  "环境", "个人", "抽象", "表述",
  "内容", "记录", "功能", "系统", "项目", "全局", "数据",
]);

const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });

function catalogFor(workDir: string, basePath: string, scope: string, projectName: string): string {
  const key = `${workDir}|${scope}`;
  const cached = catalogCache.get(key);
  if (cached !== undefined) return cached;
  const block = buildCatalog(basePath, scope, projectName);
  catalogCache.set(key, block);
  return block;
}

function buildCatalog(basePath: string, scope: string, projectName: string): string {
  const db = new DatabaseSync(basePath, { readOnly: true });
  try {
    const projectRows = readActiveRows(db, scope);
    const globalRows = readActiveRows(db, "global");

    const projectLine =
      `- 项目：${projectName}，${projectRows.length} 条记忆，最近更新 ${projectRows[0]?.createdAt.slice(0, 10) ?? "无"}，` +
      `主要类型 ${formatKinds(countKinds(projectRows))}，常见主题：${topicsOf(projectRows).join("、")}`;
    const globalLine = `- 全局：${globalRows.length} 条记忆，常见主题：${topicsOf(globalRows).join("、")}`;
    return clipCatalog(`当前记忆目录：\n${projectLine}\n${globalLine}`);
  } finally {
    db.close();
  }
}

function readActiveRows(db: DatabaseSync, scope: string): ActiveRow[] {
  return db
    .prepare(
      `SELECT id, kind, content, created_at AS createdAt
       FROM memories
       WHERE scope = ? AND archived_at IS NULL AND superseded_by IS NULL
       ORDER BY created_at DESC`,
    )
    .all(scope) as unknown as ActiveRow[];
}

function countKinds(rows: ActiveRow[]): Array<{ kind: string; count: number }> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
  return [...counts.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
}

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
  const ranked = [...docFreq.entries()]
    // 超过 85% 记录都出现的词是背景噪声，不是"常见主题"
    .filter(([, df]) => df / n <= 0.85)
    .map(([token, df]) => ({ token, df, occ: occurrences.get(token) ?? 0 }))
    .sort((a, b) => b.df - a.df || b.occ - a.occ || a.token.localeCompare(b.token));

  return ranked.slice(0, 4).map((entry) => entry.token);
}

function formatKinds(kinds: Array<{ kind: string; count: number }>): string {
  return kinds
    .slice(0, 3)
    .map((entry) => `${entry.kind} ${entry.count}`)
    .join("、");
}

function clipCatalog(text: string): string {
  if ([...text].length <= MAX_CATALOG_CHARS) return text;
  let clipped = text;
  while ([...clipped].length > MAX_CATALOG_CHARS) {
    const lines = clipped.split("\n");
    const last = lines[lines.length - 1] ?? "";
    const marker = "常见主题：";
    const at = last.lastIndexOf(marker);
    if (at < 0) break;
    const topics = last.slice(at + marker.length).split("、").filter(Boolean);
    if (topics.length <= 1) break;
    topics.pop();
    lines[lines.length - 1] = last.slice(0, at + marker.length) + topics.join("、");
    clipped = lines.join("\n");
  }
  return [...clipped].slice(0, MAX_CATALOG_CHARS).join("");
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._+-]+/g, "_") || "x";
}

export default suite;
