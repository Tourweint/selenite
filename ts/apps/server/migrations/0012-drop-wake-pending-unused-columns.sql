-- 0012：wake_pending 去掉只写不读的三列（attempts / next_at / created_at）。
--   - 2026-12-13 原写为 0005-drop-wake-pending-unused-columns.sql；
--   - 2026-12-21 与 proud 线合并时 0005 号撞车（proud 的 0005 是 task_bill_events），本文件改号 0012；
--   - 2026-12-22 改成「重建表」写法：合并前已跑过旧 0005 的老库，版本号 5 已被占，
--     本文件会在 v12 重跑；原来的 ALTER TABLE DROP COLUMN 对已删列会报「no such column」拒绝启动。
--     重建表列清单写死，列在不在都跑得过（数据照拷，索引重建；旧 idx_wake_next 不再建）。

DROP INDEX IF EXISTS idx_wake_next;
DROP INDEX IF EXISTS idx_wake_queue;

CREATE TABLE wake_pending_next (
  id                     TEXT PRIMARY KEY,
  source                 TEXT NOT NULL,
  target_partner_id      TEXT,
  target_conversation_id INTEGER,
  queue_key              INTEGER NOT NULL,
  payload                TEXT NOT NULL
);

INSERT INTO wake_pending_next (id, source, target_partner_id, target_conversation_id, queue_key, payload)
  SELECT id, source, target_partner_id, target_conversation_id, queue_key, payload FROM wake_pending;

DROP TABLE wake_pending;
ALTER TABLE wake_pending_next RENAME TO wake_pending;

CREATE INDEX IF NOT EXISTS idx_wake_queue ON wake_pending(queue_key);
