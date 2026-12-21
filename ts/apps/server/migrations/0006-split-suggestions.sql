-- 0006：阶段 2.7 自动拆解建议表 split_suggestions（2026-12-20）。
-- 方案原文见 docs/设计方案/2026-12-20-阶段2.7自动拆解（半自动）方案.md。
-- 独立一次性模型调用产出的建议落这里；TTL 30 分钟惰性过期，CAS 防重复建票。
-- 表里存需求 / 建议正文是功能所需（不是日志）；日志纪律仍只记 id 前缀 / 条数 / 耗时 / 枚举。
-- 过期行保留供审计，不并入 30 天 event_log 清理。

CREATE TABLE IF NOT EXISTS split_suggestions (
  suggestion_id         TEXT PRIMARY KEY,     -- uuid v4（对外 id）
  status                TEXT NOT NULL,        -- pending | committed | canceled | expired | failed
  draft_id              TEXT,                 -- 前端草稿关联 id（可选，uuid）
  project_id            TEXT,                 -- 目标项目 id（建票用）
  requirement           TEXT NOT NULL,        -- 原始需求（取消恢复输入框 / 重试）
  context_json          TEXT,                 -- JSON：executor/model/providerId/projectName（建票覆盖项，不含密钥）
  items_json            TEXT NOT NULL,        -- JSON：SplitSuggestionItem[]
  risks_json            TEXT NOT NULL,        -- JSON：string[]
  estimated_concurrency INTEGER NOT NULL,
  created_at            INTEGER NOT NULL,     -- epoch ms
  expires_at            INTEGER NOT NULL,     -- created_at + 30 分钟
  updated_at            INTEGER NOT NULL,
  committed_at          INTEGER,
  commit_token          TEXT,                 -- CAS 赢家持有（结果 / 失败回写校验）
  result_json           TEXT,                 -- JSON：父票 / 子票映射（committed 后）
  error_code            TEXT                  -- failed 时的错误码（枚举，不含正文）
);
CREATE INDEX IF NOT EXISTS idx_split_suggestions_status_exp ON split_suggestions(status, expires_at);
