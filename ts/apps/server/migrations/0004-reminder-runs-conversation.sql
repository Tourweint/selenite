-- 0004：定时任务执行历史记录实际回复会话（2026-12-07）。
-- 方案原文见 docs/设计方案/2026-12-07-定时任务回复落点可见性.md §3.1。
-- conversation_id = 对外会话 id（如 partner-chief），不是 durable 内部自增 id；
-- 旧行留 NULL（不回填、不反推），界面按"旧记录未记录"展示且不可跳转。
ALTER TABLE reminder_runs ADD COLUMN conversation_id TEXT;
