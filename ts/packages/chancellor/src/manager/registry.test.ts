import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DOMAIN_PATTERN, listManagers, readManagerMeta } from "./registry.ts";

/** workRoot 传 <root>/runs；managers 根目录按约定落在同级 <root>/managers。 */
function tempWorkRoot(): { root: string; workRoot: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "chancellor-registry-"));
  return {
    root,
    workRoot: join(root, "runs"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** 直接按旧目录形状落一份 meta.json（写侧已删除，只读侧测试自己造数据）。 */
function seedManager(
  root: string,
  domain: string,
  patch: Record<string, unknown> = {},
): { dir: string; metaPath: string } {
  const dir = join(root, "managers", domain);
  mkdirSync(dir, { recursive: true });
  const metaPath = join(dir, "meta.json");
  writeFileSync(
    metaPath,
    JSON.stringify({
      domain,
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-02T00:00:00.000Z",
      work_dir: "workspace",
      runs_dir: "runs",
      db_path: ".agent.sqlite",
      conversation_id: 7,
      rotations: 0,
      partner_id: null,
      ...patch,
    }),
  );
  return { dir, metaPath };
}

test("domain 强制小写 ASCII（DOMAIN_PATTERN）：非法名不匹配", () => {
  for (const bad of ["前端", "UPPER", "-bad", "bad-", "a_b", ""]) {
    assert.equal(DOMAIN_PATTERN.test(bad), false, `${bad} 应非法`);
  }
  assert.equal(DOMAIN_PATTERN.test("desktop-shell"), true);
});

test("只读扫描：listManagers 带出 meta / partner_id，跳过 .archived-，坏 meta 标错", () => {
  const { root, workRoot, cleanup } = tempWorkRoot();
  try {
    seedManager(root, "desktop-shell", { partner_id: "p-123" });
    seedManager(root, "finance");
    // 归档目录：`.` 开头，不再作为可用领域列出。
    seedManager(root, ".archived-old-2026-11-01");
    // 坏掉的目录：缺 meta.json，仍要列出来并标清楚。
    mkdirSync(join(root, "managers", "broken"), { recursive: true });

    const entries = listManagers(workRoot);
    const shell = entries.find((entry) => entry.domain === "desktop-shell");
    assert.equal(shell?.meta?.partner_id, "p-123", "只读投影必须带出 partner_id");
    assert.equal(readManagerMeta(shell?.root ?? "")?.conversation_id, 7);
    assert.equal(entries.some((entry) => entry.domain === "finance"), true);
    assert.equal(
      entries.some((entry) => entry.domain.startsWith(".archived")),
      false,
      "listManagers 跳过 . 开头的归档目录",
    );
    assert.equal(
      entries.find((entry) => entry.domain === "broken")?.error,
      "缺 meta.json",
    );
    assert.equal(entries.find((entry) => entry.domain === "desktop-shell")?.meta?.work_dir, join(shell?.root ?? "", "workspace"));
  } finally {
    cleanup();
  }
});
