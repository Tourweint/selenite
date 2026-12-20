-- 0008：阶段 3.1 记忆晋升建议表 memory_promotion_suggestions（2026-12-20）。
-- 方案见 docs/设计方案/2026-12-20-阶段3第三批（记忆晋升）.md。
-- 编号说明：0006 属 2.7 split_suggestions，0007 预留给并行 2.6，本迁移用 0008（按版本号升序补跑，不要求连续）。
-- 建议行不存记忆库：只放枚举 / 计数 / 日期 / 记忆 id 与源正文快照；日志不落正文。
-- 没有 auto_applied 状态：任何状态都不会自动写记忆库。

CREATE TABLE IF NOT EXISTS memory_promotion_suggestions (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL,
  source_id   TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  content     TEXT NOT NULL,
  evidence    TEXT NOT NULL,
  status      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  decided_at  TEXT,
  result_id   TEXT
);
CREATE INDEX IF NOT EXISTS idx_mem_promo_scope_status ON memory_promotion_suggestions(scope, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_promo_pending ON memory_promotion_suggestions(source_id, target_kind) WHERE status = 'pending';
