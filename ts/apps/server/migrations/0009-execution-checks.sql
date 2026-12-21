-- 阶段 4.2 可执行验收与返工（2026-12-20）：检查定义 / 验证 / 逐检查结果证据。
-- 只新增、不改旧表；不进 event_log 30 天清理（随票 / 目标生命周期）。
CREATE TABLE IF NOT EXISTS execution_checks (
  id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  task_seq INTEGER,
  check_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_exec_checks_subject
  ON execution_checks(subject_type, subject_id, check_key);

CREATE TABLE IF NOT EXISTS execution_verifications (
  id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  rework_scheduled INTEGER NOT NULL DEFAULT 0,
  stop_reason TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_exec_ver_subject_attempt
  ON execution_verifications(subject_type, subject_id, attempt);

CREATE TABLE IF NOT EXISTS execution_check_results (
  id TEXT PRIMARY KEY,
  verification_id TEXT NOT NULL,
  check_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  exit_code INTEGER,
  timeout_ms INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  stdout_bytes INTEGER NOT NULL DEFAULT 0,
  stderr_bytes INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exec_results_ver ON execution_check_results(verification_id);
