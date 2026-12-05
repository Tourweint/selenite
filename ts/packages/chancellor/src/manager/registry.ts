import fs from "node:fs";
import path from "node:path";
import { readJson } from "../store.ts";

/**
 * 旧分管领域的**只读**注册表（2026-12-05 C2-2：分管已删除）。
 *
 * 目录仍放在 runs 的同级（默认就是仓库根下的 managers/），每个旧领域一个目录：
 * meta.json + .agent.sqlite + workspace + runs。新代码不再建、不再写、不再归档；
 * 保留扫描侧是因为宿主还要把旧 manager 票、死信与花名册历史读出来。
 */
export interface ManagerMeta {
  domain: string;
  created_at: string;
  updated_at: string;
  /** 旧分管宰相自己的工作目录（CodingTools 的 cwd）。 */
  work_dir: string;
  /** 旧分管宰相派出去的 worker ticket 落在 runs_dir。 */
  runs_dir: string;
  db_path: string;
  /** 续用的 pi-durable 会话；第一次跑完才有。 */
  conversation_id: number | null;
  /** 上下文换段次数；旧段仍在 sqlite 里，handoff.md 累积每次交接。 */
  rotations: number;
  /**
   * 宿主侧手下伙伴的 id（批次D D2）。历史数据里可能有，chancellor 只读不解读。
   * 老领域没有这个字段，按 null 读。
   */
  partner_id: string | null;
}

export interface ManagerListEntry {
  domain: string;
  meta: ManagerMeta | null;
  root: string;
  db_exists: boolean;
  db_bytes: number;
  error: string | null;
}

export const DOMAIN_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** 与 Store 的 data/ 同一规则：放在 workRoot 的同级。 */
export function managersRoot(workRoot: string): string {
  return path.join(path.dirname(path.resolve(workRoot)), "managers");
}

/** 按目录读旧领域 meta；不负责建。缺 meta.json / 形状不对返回 null。 */
export function readManagerMeta(root: string): ManagerMeta | null {
  const meta = readJson<Partial<ManagerMeta>>(path.join(root, "meta.json"));
  if (!meta || !validString(meta.domain)) return null;
  return {
    domain: meta.domain as string,
    created_at: validString(meta.created_at) ?? "",
    updated_at: validString(meta.updated_at) ?? "",
    work_dir: resolveInside(root, validString(meta.work_dir) ?? "workspace"),
    runs_dir: resolveInside(root, validString(meta.runs_dir) ?? "runs"),
    db_path: resolveInside(root, validString(meta.db_path) ?? ".agent.sqlite"),
    conversation_id: validNumber(meta.conversation_id),
    rotations: validNumber(meta.rotations) ?? 0,
    partner_id: validString(meta.partner_id) ?? null,
  };
}

/** 列出所有旧领域；坏掉的 meta 也列出来，标清楚，不吞掉。归档目录（`.` 开头）跳过。 */
export function listManagers(workRoot: string): ManagerListEntry[] {
  const root = managersRoot(workRoot);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: ManagerListEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // 归档后的领域以 `.` 开头（.archived-…）：不物理删，但不再作为可用领域列出。
    if (entry.name.startsWith(".")) continue;
    const dir = path.join(root, entry.name);
    const metaPath = path.join(dir, "meta.json");
    const meta = readManagerMeta(dir);
    let dbBytes = 0;
    let dbExists = false;
    const dbPath = meta
      ? path.isAbsolute(meta.db_path)
        ? meta.db_path
        : path.join(dir, meta.db_path)
      : path.join(dir, ".agent.sqlite");
    try {
      dbBytes = fs.statSync(dbPath).size;
      dbExists = true;
    } catch {
      dbExists = false;
    }
    out.push({
      domain: meta?.domain ?? entry.name,
      meta,
      root: dir,
      db_exists: dbExists,
      db_bytes: dbBytes,
      error: meta ? null : fs.existsSync(metaPath) ? "meta.json 无法解析" : "缺 meta.json",
    });
  }
  out.sort((a, b) => (b.meta?.updated_at ?? "").localeCompare(a.meta?.updated_at ?? ""));
  return out;
}

function resolveInside(root: string, value: string): string {
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
}

function validString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function validNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
