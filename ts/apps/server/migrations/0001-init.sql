-- 0001：P0 占位迁移（2026-12-06）。
-- 目的只是把 migrations/ 目录、schema_migrations 版本表与事务执行链路跑通。
-- P0 明确不建业务表；wake_pending / tool_usage / reminder_runs / turn_timeline
-- 等表在 P1 另起 0002-*.sql，不要回头改这个文件。
PRAGMA foreign_keys = ON;
