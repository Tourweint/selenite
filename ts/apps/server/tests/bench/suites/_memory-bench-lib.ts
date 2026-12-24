/**
 * memory bench 共用脚手架（2026-12-06 测试体系重构 P0.2）。
 *
 * 从 `scripts/memory-effect-bench.ts` / `scripts/memory-catalog-ab.ts` 抽出的只读快照、
 * `.env` / 模型配置、query 改写 prompt。**不是 suite**：CLI 只列 `*.bench.ts`，本文件只被
 * 同目录的 memory-recall / memory-catalog-ab 复用。
 *
 * 纪律（沿用原脚本）：
 * - 只读 `.data/memory.db`：先 `VACUUM INTO` 一份基准快照，每个 case 再从基准复制副本；
 *   召回写回的 `recall_count` / 衰减只落在副本，原库零改动。
 * - 不打印 key；日志只回地址 / 模型名 / 耗时 / token。
 */

import { copyFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryEngine, SqliteMemoryStore, type ScoreProfile } from "@lifediary/memory";

const HERE = import.meta.dirname;

export const SERVER_DIR = resolve(HERE, "../../..");
export const MEMORY_DB_PATH = join(SERVER_DIR, ".data", "memory.db");
export const PROJECTS_DB_PATH = join(SERVER_DIR, ".data", "projects.sqlite");
export const ENV_PATH = join(SERVER_DIR, ".env");

/** 与 memory-effect-bench 的 FULL_RANK_LIMIT 一致：候选窗口 1000，rank 才是"全量真实排名"。 */
export const FULL_RANK_LIMIT = 200;
export const DEFAULT_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
export const SYSTEM_PROMPT = "你是项目记忆检索助手。严格按用户要求输出，不要解释。";
export const MAX_QUERY_CHARS = 60;

/**
 * 主实验时钟：与 2026-12-04/05 两轮结果同一时刻（PINNED_NOW），跨轮次可直接 diff。
 * 固定时钟是条件的一部分，不做成 env（变更需同时改历史结果口径）。
 */
export const PINNED_NOW = new Date("2026-12-04T18:25:42.026Z");

/**
 * `MEMORY_DECAY_DAILY` → 日衰减系数。与 `src/agent/assist.ts` 的 `memoryDecayDaily()`
 * 逐字同口径：空 / 非数字 / 越界回落 0.99。
 */
export function parseDecayDaily(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.MEMORY_DECAY_DAILY ?? "").trim();
  if (!raw) return 0.99;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) return 0.99;
  return value;
}

/** 只读 `VACUUM INTO` 生成一致快照；busy/locked 短暂重试（原脚本同口径）。 */
export function snapshotBase(destPath: string): void {
  const source = new DatabaseSync(MEMORY_DB_PATH, { readOnly: true });
  try {
    const escaped = destPath.replace(/'/g, "''");
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        source.exec(`VACUUM INTO '${escaped}'`);
        return;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        if (!/busy|locked/i.test(message)) throw error;
        const until = Date.now() + 200 * (attempt + 1);
        while (Date.now() < until) {
          // 同步等待，避免把 sqlite 忙等带进异步流程。
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  } finally {
    source.close();
  }
}

export interface RecallOnceOptions {
  baseSnapshot: string;
  /** 本次调用的独立副本路径；返回前删除，不碰 baseSnapshot。 */
  snapshotPath: string;
  query: string;
  scopes: string[];
  /**
   * 挂载 / 主题 scope（2026-12-24）：与产品同口径走 `gatedScopes`——
   * 只有"聊到才浮出"（字面相关）才进候选，不整包搬进上下文。
   * 12-23 归属拆分把一批记录从 global 迁到了 topic:* / project:*，评测集按新归属补这个字段。
   */
  gatedScopes?: string[];
  boostScopes?: string[];
  limit?: number;
  scoreProfile?: ScoreProfile;
  decayDaily?: number;
  now?: Date;
}

/**
 * 从基准快照复制一份副本，调真实 `MemoryEngine` + `SqliteMemoryStore`，返回有序 recordId。
 * `latencyMs` 只计召回本身：副本复制 / store 打开（建表、FTS 对账）是实验脚手架成本。
 */
export function recallOnce(options: RecallOnceOptions): { list: string[]; latencyMs: number } {
  copyFileSync(options.baseSnapshot, options.snapshotPath);
  const store = new SqliteMemoryStore(options.snapshotPath);
  try {
    const engine = new MemoryEngine({
      store,
      ...(options.scoreProfile === undefined ? {} : { scoreProfile: options.scoreProfile }),
      ...(options.decayDaily === undefined ? {} : { decayDaily: options.decayDaily }),
      now: () => options.now ?? PINNED_NOW,
    });
    const startedAt = performance.now();
    const hits = engine.recall(
      {
        text: options.query,
        scopes: options.scopes,
        ...(options.gatedScopes?.length ? { gatedScopes: options.gatedScopes } : {}),
        limit: options.limit ?? FULL_RANK_LIMIT,
      },
      options.boostScopes,
    );
    const latencyMs = performance.now() - startedAt;
    return { list: hits.map((hit) => hit.record.id), latencyMs };
  } finally {
    store.close();
    try {
      unlinkSync(options.snapshotPath);
    } catch {
      // 副本删除失败不影响结果
    }
  }
}

export function loadEnvFile(path: string): Record<string, string> {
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

export interface ModelConfig {
  baseUrl: string;
  baseUrlSource: "env" | "default";
  apiKey: string;
  model: string;
}

/**
 * 读模型配置。与 xx 原脚本的差别只有一条：**process.env 优先于 `.env`**，
 * 便于本地网关（`LLM_BASE_URL=http://127.0.0.1:3425/v1`）按次覆盖而不改 `.env`；
 * 其余（缺 key / model 直接报错、未配 baseUrl 回落 dashscope 并告警）完全一致。
 */
export function resolveModelConfig(envPath: string = ENV_PATH, env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const file = loadEnvFile(envPath);
  const pick = (key: string): string | undefined => env[key]?.trim() || file[key]?.trim();
  const apiKey = pick("LLM_API_KEY");
  const model = pick("LLM_MODEL");
  if (!apiKey) throw new Error(`.env 缺少可用配置：LLM_API_KEY 为空（${envPath}）`);
  if (!model) throw new Error(`.env 缺少可用配置：LLM_MODEL 为空（${envPath}）`);
  const envBase = pick("LLM_BASE_URL");
  const baseUrl = (envBase || DEFAULT_BASE_URL).replace(/\/+$/, "");
  if (!envBase) {
    console.warn(
      `[config] 未配置 LLM_BASE_URL，回退服务端默认地址（provider.ts DEFAULT_BASE_URL）：${baseUrl}`,
    );
  }
  return { baseUrl, baseUrlSource: envBase ? "env" : "default", apiKey, model };
}

export interface ModelAnswer {
  content: string;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
}

/** 与 memory-catalog-ab 的 askModel 同口径：temperature=0 / max_tokens=64 / 关 thinking。 */
export async function askModel(config: ModelConfig, userPrompt: string): Promise<ModelAnswer> {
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
        { role: "user", content: userPrompt },
      ],
      temperature: 0,
      max_tokens: 64,
      // 推理模型开着 thinking 时 64 token 预算会被 reasoning_content 吃光。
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

/** 原脚本都是 3 次重试 + 1s/2s 退避；失败由调用方决定回落或抛基础设施错误。 */
export async function askModelWithRetry(
  config: ModelConfig,
  prompt: string,
  attempts = 3,
): Promise<ModelAnswer> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await askModel(config, prompt);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[query] 第 ${attempt + 1} 次失败：${message}`);
      await new Promise((until) => setTimeout(until, 1000 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** 条件 A 的 prompt（与 memory-catalog-ab 的 promptFor 逐字一致；B 只多夹一段目录）。 */
export function promptFor(question: string, projectName: string, catalogBlock?: string): string {
  const head = `你在项目「${projectName}」里工作。用户问：${question}`;
  const tail = "你会用一句话检索项目记忆。只输出检索查询词，不要解释，不要加引号。";
  return catalogBlock ? `${head}\n${catalogBlock}\n${tail}` : `${head}\n${tail}`;
}

/** 与 memory-catalog-ab 的 parseQuery 同口径：单行、去引号、>60 字回落用户原话。 */
export function parseQuery(raw: string, question: string): { query: string; fallback: boolean } {
  const firstLine = raw.split(/\r?\n/)[0] ?? "";
  const trimmed = firstLine.trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").trim();
  if (!trimmed || [...trimmed].length > MAX_QUERY_CHARS) {
    return { query: question, fallback: true };
  }
  return { query: trimmed, fallback: false };
}

/** `projects.sqlite` 里的项目名；读不到就用 projectId 前 8 位（原脚本同口径）。 */
export function readProjectName(dbPath: string, projectId: string): string {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT name FROM projects WHERE id = ?").get(projectId) as
      | { name?: unknown }
      | undefined;
    const name = String(row?.name ?? "").trim();
    return name || projectId.slice(0, 8);
  } catch {
    return projectId.slice(0, 8);
  } finally {
    db?.close();
  }
}
