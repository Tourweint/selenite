-- 阶段 4.1 目标与里程碑（2026-12-20）：里程碑实体 / 目标↔票树关联 / 改计划留痕。
-- 方案见 docs/设计方案/2026-12-20-阶段4.1目标与里程碑（目标→里程碑→票树）.md
-- 只新增、不改旧表；功能数据不进 30 天 event_log 清理；不物理删除（归档保留历史）。
CREATE TABLE IF NOT EXISTS milestones (
  id            TEXT PRIMARY KEY,              -- uuid v4（对外 milestoneId）
  partner_id    TEXT NOT NULL,                 -- 归属执事（目标挂在执事上）
  goal_hash     TEXT NOT NULL,                 -- 目标正文归一化后的 sha256（只用于检测漂移，不存正文）
  title         TEXT NOT NULL,                 -- 1–120 字
  description   TEXT NOT NULL DEFAULT '',      -- 0–1000 字；可执行标准走 4.2 execution_checks
  status        TEXT NOT NULL,                 -- planned | active | paused | done | archived
  sort_order    INTEGER NOT NULL,              -- 升序；缺省 max+10
  project_id    TEXT,                          -- 可选；配 checks 时解析已登记项目根
  created_by    TEXT NOT NULL,                 -- user | system
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  completed_at  INTEGER                        -- 首次 done 时写；reopen 清空
);
CREATE INDEX IF NOT EXISTS idx_milestones_partner
  ON milestones(partner_id, sort_order, created_at);
CREATE INDEX IF NOT EXISTS idx_milestones_status
  ON milestones(partner_id, status);

-- 里程碑 ↔ 票树引用（票本体在 chancellor runs/ + ticket.json，不在本库）
CREATE TABLE IF NOT EXISTS milestone_ticket_links (
  id           TEXT PRIMARY KEY,               -- uuid v4（对外 linkId）
  milestone_id TEXT NOT NULL,                  -- milestones.id
  ticket_id    TEXT,                           -- 票号（role=root/member 必填；role=group 可空）
  group_id     TEXT,                           -- 编排组 id（groupId）
  role         TEXT NOT NULL,                  -- root | member | group
  link_source  TEXT NOT NULL,                  -- manual | suggested_confirmed
  created_by   TEXT NOT NULL,                  -- user | system
  created_at   INTEGER NOT NULL,
  CHECK (ticket_id IS NOT NULL OR group_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_milestone_links_ticket
  ON milestone_ticket_links(milestone_id, ticket_id) WHERE ticket_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_milestone_links_group
  ON milestone_ticket_links(milestone_id, group_id, role) WHERE group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_milestone_links_milestone
  ON milestone_ticket_links(milestone_id, created_at);
CREATE INDEX IF NOT EXISTS idx_milestone_links_ticket_plain
  ON milestone_ticket_links(ticket_id);
CREATE INDEX IF NOT EXISTS idx_milestone_links_group_plain
  ON milestone_ticket_links(group_id);

-- 改计划留痕（长期功能账本；与业务变更同事务写入）
CREATE TABLE IF NOT EXISTS milestone_changes (
  id            TEXT PRIMARY KEY,              -- uuid v4（对外 changeId）
  milestone_id  TEXT NOT NULL,                 -- milestones.id（归档 / 历史仍可按 id 查）
  partner_id    TEXT NOT NULL,                 -- 归属执事，便于按执事拉计划史
  change_kind   TEXT NOT NULL,                 -- created | updated | reordered | status_changed |
                                               -- ticket_linked | ticket_unlinked | archived |
                                               -- reopened | goal_reanchored
  actor_kind    TEXT NOT NULL,                 -- user | system | confirmed_suggestion
  actor_id      TEXT,                          -- 可选（执事 / 调用方标识；不暴露给日志）
  source        TEXT NOT NULL,                 -- api | goal_mode | suggestion
  before_json   TEXT,                          -- 功能数据：变更前字段摘要（不含密钥 / 对话 / 检查输出）
  after_json    TEXT,                          -- 功能数据：变更后字段摘要
  reason        TEXT,                          -- 可选人话原因，≤200 字（功能数据，不进日志）
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_milestone_changes_milestone
  ON milestone_changes(milestone_id, created_at);
CREATE INDEX IF NOT EXISTS idx_milestone_changes_partner
  ON milestone_changes(partner_id, created_at);
