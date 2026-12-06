-- 0003：P3 事件表 event_log（2026-12-06）。
-- 方案原文见 docs/设计方案/2026-12-06-本地存储改造（schema版本与迁移）.md §5.5。
-- 只追加、不改不删；清理靠 storage-retention（删前归档到 .data/archive/event_log-<yyyy-mm>.jsonl）。

CREATE TABLE IF NOT EXISTS event_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,     -- epoch ms
  scope    TEXT NOT NULL,        -- ticket | turn | delegation | approval | memory | tool
  scope_id TEXT NOT NULL,        -- 票号 / 会话 uuid / 记忆 id / 工具名
  kind     TEXT NOT NULL,        -- created | state | tool_call | approval | error | settled | memory_write
  actor    TEXT,                 -- user | agent:<partnerId> | worker:<executor> | system
  data     TEXT,                 -- 只装枚举/计数/路径/耗时，禁止正文与密钥
  turn_id  TEXT
);
CREATE INDEX IF NOT EXISTS idx_event_scope ON event_log(scope, scope_id, at);
CREATE INDEX IF NOT EXISTS idx_event_at ON event_log(at);
