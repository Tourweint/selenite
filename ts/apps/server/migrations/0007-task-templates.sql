-- 0007：阶段 2.6 任务模板表 task_templates（2026-12-20）。
-- 方案原文见 docs/设计方案/2026-12-20-阶段2.6任务模板方案.md。
-- 模板是用户资产（常驻、硬删、无 TTL / 状态机），不进 30 天 event_log 清理；
-- 步骤 JSON 里的 stepId 一律 uuid v4；日志纪律仍只记条数 / id 前缀 / 错误摘要，不记正文。

CREATE TABLE IF NOT EXISTS task_templates (
  template_id  TEXT PRIMARY KEY,     -- uuid v4（对外 id）
  name         TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  project_id   TEXT,                 -- NULL = 通用；非空 = 只适用该项目
  executor     TEXT,                 -- 执行器缺省（仅标识，不含密钥）
  model        TEXT,                 -- 模型缺省
  provider_id  TEXT,                 -- 模型供应商缺省
  steps_json   TEXT NOT NULL,        -- JSON：TaskTemplateStep[]
  source       TEXT NOT NULL,        -- manual | draft | orchestration | suggestion
  created_at   INTEGER NOT NULL,     -- epoch ms
  updated_at   INTEGER NOT NULL      -- epoch ms
);
CREATE INDEX IF NOT EXISTS idx_task_templates_project ON task_templates(project_id, updated_at);
