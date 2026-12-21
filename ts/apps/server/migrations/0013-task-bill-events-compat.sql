-- 0013：补建 task_bill_events（合并改号遗留的兼容补丁，2026-12-22）。
-- 背景：合并前 main 线的 0005 是 drop-wake（version=5 已被老库记账），
-- 合并后 0005-task-bill-events.sql 同号，db-migrate 按版本号判定已应用 → 老库跳过它、缺这张表。
-- 本文件幂等：新库在 0005 已建过 → IF NOT EXISTS 直接过；老库在这里补上。
-- 内容与 0005-task-bill-events.sql 保持一致。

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
