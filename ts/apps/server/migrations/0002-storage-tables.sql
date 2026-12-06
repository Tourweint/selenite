-- 0002：P1 四张本地存储表（2026-12-06）。
-- 方案原文见 docs/设计方案/2026-12-06-本地存储改造（schema版本与迁移）.md §4。
-- schema_migrations 由迁移执行器（db-migrate.ts）负责，本文件不要重复建。

-- 唤醒队列（重启要恢复、按时间轮询）
CREATE TABLE IF NOT EXISTS wake_pending (
  id                     TEXT PRIMARY KEY,
  source                 TEXT NOT NULL,               -- delegation | bgjob | agent-message
  target_partner_id      TEXT,
  target_conversation_id INTEGER,                     -- 信封自己的目标会话，可为 NULL
  queue_key              INTEGER NOT NULL,            -- 旧 JSON 的队列桶键（会话 id）
  payload                TEXT NOT NULL,               -- JSON，形状随 source
  attempts               INTEGER NOT NULL DEFAULT 0,
  next_at                INTEGER NOT NULL,             -- epoch ms
  created_at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wake_next ON wake_pending(next_at);
CREATE INDEX IF NOT EXISTS idx_wake_queue ON wake_pending(queue_key);

-- 工具用量（要聚合统计、按工具名 upsert）
CREATE TABLE IF NOT EXISTS tool_usage (
  tool         TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  err          INTEGER NOT NULL DEFAULT 0,
  loads        INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT
);

-- 定时任务执行历史（要按提醒/时间查历史）
CREATE TABLE IF NOT EXISTS reminder_runs (
  id          TEXT PRIMARY KEY,
  reminder_id TEXT NOT NULL,
  partner_id  TEXT,
  trigger     TEXT NOT NULL,                          -- scheduled | manual
  status      TEXT NOT NULL,                          -- success | failed
  at          INTEGER NOT NULL,                       -- 计划触发时刻
  finished_at INTEGER,
  summary     TEXT                                    -- ≤200 字，不存原始错误
);
CREATE INDEX IF NOT EXISTS idx_runs_reminder ON reminder_runs(reminder_id, at DESC);

-- 每轮时间线（按 turnId 查、按天清理）
CREATE TABLE IF NOT EXISTS turn_timeline (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id TEXT NOT NULL,
  kind    TEXT NOT NULL,
  at      INTEGER NOT NULL,
  data    TEXT                                        -- 只装枚举/计数/耗时，绝不装正文
);
CREATE INDEX IF NOT EXISTS idx_timeline_turn ON turn_timeline(turn_id, at);
CREATE INDEX IF NOT EXISTS idx_timeline_at ON turn_timeline(at);
