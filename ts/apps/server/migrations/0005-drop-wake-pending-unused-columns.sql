-- 0005：wake_pending 删掉只写不读的三列（2026-12-13）。
-- 唯一读路径 listWakePending 只取 queue_key / source / target_partner_id /
-- target_conversation_id / payload；attempts / next_at / created_at 没有任何读取方
-- （2026-12-13 全仓核查）。next_at 上还有 idx_wake_next，先删索引再删列，
-- 否则 ALTER TABLE ... DROP COLUMN 会因索引引用而拒绝。
-- 三列上无唯一约束、外键；复核见 PRAGMA index_list / table_info。
DROP INDEX IF EXISTS idx_wake_next;
ALTER TABLE wake_pending DROP COLUMN attempts;
ALTER TABLE wake_pending DROP COLUMN next_at;
ALTER TABLE wake_pending DROP COLUMN created_at;
