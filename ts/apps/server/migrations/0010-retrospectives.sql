-- 阶段 4.3 复盘与改进（2026-12-20）：复盘主卡 + 逐条人工确认建议。
-- 方案原文见 docs/设计方案/2026-12-20-阶段4第四批（复盘与改进）.md（方案写 0011，实施时
-- 现盘最大迁移为 0009-execution-checks.sql，按口径取最大+1 = 0010）。
-- 只新增、不改旧表；复盘 / 建议是功能数据，不进 30 天 event_log 清理；
-- 忽略卡只标 dismissed，不物理删除；日志与 event_log 只记枚举 / 计数，不记正文。
CREATE TABLE IF NOT EXISTS retrospectives (
  id            TEXT PRIMARY KEY,
  dedupe_key    TEXT NOT NULL UNIQUE,
  trigger_kind  TEXT NOT NULL,
  subject_type  TEXT NOT NULL,
  subject_id    TEXT NOT NULL,
  project_id    TEXT,
  window_start  INTEGER,
  window_end    INTEGER,
  status        TEXT NOT NULL,
  error_code    TEXT,
  evidence_json TEXT NOT NULL,
  narrative_json TEXT,
  model         TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_retrospectives_subject ON retrospectives(subject_type, subject_id, created_at);
CREATE INDEX IF NOT EXISTS idx_retrospectives_status ON retrospectives(status, created_at);

CREATE TABLE IF NOT EXISTS retrospective_suggestions (
  id               TEXT PRIMARY KEY,
  retrospective_id TEXT NOT NULL,
  ordinal          INTEGER NOT NULL,
  kind             TEXT NOT NULL,
  status           TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  source_memory_id TEXT,
  result_json      TEXT,
  created_at       INTEGER NOT NULL,
  decided_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_retro_sugg_retro ON retrospective_suggestions(retrospective_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_retro_sugg_status ON retrospective_suggestions(status, created_at);
