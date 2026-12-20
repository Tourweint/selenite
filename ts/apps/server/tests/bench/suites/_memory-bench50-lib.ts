/**
 * memory-bench50 共用脚手架（2026-12-20 阶段3.5 效果基准）。
 *
 * 数据全部来自 `fixtures/memory-bench50/seed-v1.json` 的**合成夹具**（无真实 `.data`）：
 * setup 时把 seed 写进 runner workDir 下的临时 SQLite；每个 case 再复制一份独立副本，
 * 召回写回（`recallCount` / 衰减强化）只落副本，基准库与真实库零改动。
 *
 * 调用的是真实 `MemoryEngine` + `SqliteMemoryStore`：打分档 / 衰减 / 时钟与
 * `memory-recall` 同口径（`PINNED_NOW`），注入路径与 `qa-answer` 的 light 条件一致。
 */

import { copyFileSync, readFileSync, unlinkSync } from "node:fs";
import {
  MemoryEngine,
  SqliteMemoryStore,
  type MemoryKind,
  type MemoryRecord,
  type ScoreProfile,
  type Veracity,
} from "@lifediary/memory";
import {
  appendMemoryRelevanceHint,
  memoryInjectDedupeEnabled,
  memoryInjectKeywordGateEnabled,
  memoryInjectLimit,
  memoryInjectMaxChars,
  memoryInjectPrefMax,
} from "@lifediary/agent/memory-inject.ts";
import { PINNED_NOW } from "./_memory-bench-lib.ts";

export interface SeedRecord {
  label: string;
  id: string;
  kind: MemoryKind;
  scope: string;
  content: string;
  importance: number;
  veracity: Veracity;
  source: string;
  createdAt: string;
  validUntil: string | null;
  expiresAt: string | null;
  archivedAt: string | null;
  supersededBy: string | null;
}

export interface BenchSeed {
  fixtureVersion: number;
  suite: string;
  synthetic: boolean;
  now: string;
  records: SeedRecord[];
}

export function loadSeed(path: string): BenchSeed {
  const seed = JSON.parse(readFileSync(path, "utf8")) as BenchSeed;
  if (!seed || !Array.isArray(seed.records) || seed.records.length === 0) {
    throw new Error(`fixture 缺少 records: ${path}`);
  }
  if (seed.now !== PINNED_NOW.toISOString()) {
    throw new Error(`fixture.now (${seed.now}) 与基准时钟不一致: ${PINNED_NOW.toISOString()}`);
  }
  return seed;
}

/** 把合成夹具灌进 workDir 的临时 SQLite（redact 关，保证夹具正文逐字节稳定）。 */
export function seedFixtureDb(dbPath: string, seedPath: string): void {
  const seed = loadSeed(seedPath);
  const store = new SqliteMemoryStore(dbPath, { redact: false, fts: true });
  try {
    for (const item of seed.records) {
      const record: MemoryRecord = {
        id: item.id,
        kind: item.kind,
        scope: item.scope,
        content: item.content,
        importance: item.importance,
        veracity: item.veracity,
        source: item.source,
        createdAt: item.createdAt,
        validUntil: item.validUntil ?? null,
        supersededBy: item.supersededBy ?? null,
        recallCount: 0,
        lastRecalledAt: null,
        expiresAt: item.expiresAt ?? null,
        usageCount: 0,
        lastUsedAt: null,
        docId: null,
        quote: null,
        quoteStart: null,
        quoteEnd: null,
        archivedAt: item.archivedAt ?? null,
      };
      store.put(record);
    }
  } finally {
    store.close();
  }
}

export interface FixtureRecallOptions {
  baseSnapshot: string;
  snapshotPath: string;
  query: string;
  scopes: string[];
  gatedScopes?: string[];
  boostScopes?: string[];
  requireKeyword?: boolean;
  limit?: number;
  scoreProfile?: ScoreProfile;
  decayDaily?: number;
  now?: Date;
}

/** 从基准快照复制副本跑一次真实召回，返回有序 recordId 与召回本身耗时。 */
export function recallFixtureOnce(options: FixtureRecallOptions): { list: string[]; latencyMs: number } {
  copyFileSync(options.baseSnapshot, options.snapshotPath);
  const store = new SqliteMemoryStore(options.snapshotPath, { redact: false, fts: true });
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
        ...(options.requireKeyword ? { requireKeyword: true } : {}),
        limit: options.limit ?? 200,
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

export interface FixtureContextOptions {
  baseSnapshot: string;
  snapshotPath: string;
  query: string;
  scopes: string[];
  gatedScopes?: string[];
  boostScopes?: string[];
  scoreProfile?: ScoreProfile;
  decayDaily?: number;
  now?: Date;
}

/** 走真实 `MemoryEngine.buildContextDetailed`（参数取 product env 读法），返回注入文本。 */
export function buildFixtureContext(options: FixtureContextOptions): {
  text: string;
  records: string[];
  latencyMs: number;
} {
  copyFileSync(options.baseSnapshot, options.snapshotPath);
  const store = new SqliteMemoryStore(options.snapshotPath, { redact: false, fts: true });
  try {
    const engine = new MemoryEngine({
      store,
      ...(options.scoreProfile === undefined ? {} : { scoreProfile: options.scoreProfile }),
      ...(options.decayDaily === undefined ? {} : { decayDaily: options.decayDaily }),
      now: () => options.now ?? PINNED_NOW,
    });
    const startedAt = performance.now();
    const built = engine.buildContextDetailed(
      {
        text: options.query,
        scopes: options.scopes,
        ...(options.gatedScopes?.length ? { gatedScopes: options.gatedScopes } : {}),
        // 2026-12-20：与产品 recallContext 同口径，自动注入默认走关键词闸门。
        requireKeyword: memoryInjectKeywordGateEnabled(),
        limit: memoryInjectLimit(),
      },
      {
        maxChars: memoryInjectMaxChars(),
        prefMax: memoryInjectPrefMax(),
        dedupe: memoryInjectDedupeEnabled(),
        proactive: false,
        ...(options.boostScopes?.length ? { boostScopes: options.boostScopes } : {}),
      },
    );
    const latencyMs = performance.now() - startedAt;
    return {
      text: appendMemoryRelevanceHint(built.text),
      records: built.records.map((record) => record.id),
      latencyMs,
    };
  } finally {
    store.close();
    try {
      unlinkSync(options.snapshotPath);
    } catch {
      // 副本删除失败不影响结果
    }
  }
}
