-- 0005：任务账单事件表 task_bill_events（2026-12-20）。
-- 方案原文见 docs/设计方案/2026-12-20-任务账单（单票用量·耗时·工具调用）方案.md。
-- 只追加、不进 30 天 event_log 清理；只装数字与枚举（工具名/成败/状态），禁止对话正文/参数/输出。
-- event_id 唯一：SSE 断线重放同一账单事件时 INSERT OR IGNORE 不会重复计数。

CREATE TABLE IF NOT EXISTS task_bill_events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  ticket_id TEXT NOT NULL,
  at       INTEGER NOT NULL,     -- epoch ms
  kind     TEXT NOT NULL,        -- usage | tool | settled
  actor    TEXT,                 -- executor | system
  data     TEXT                  -- JSON：数字 / 工具名 / 枚举
);
CREATE INDEX IF NOT EXISTS idx_task_bill_ticket ON task_bill_events(ticket_id, at);
