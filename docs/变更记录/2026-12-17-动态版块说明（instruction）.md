# 2026-12-17 动态版块说明（instruction）

## 背景与范围

动态页顶部需要可点击的「动态版块说明」提示词条：读取 / 保存一段用户指示，保存后应用于今后的动态帖子。
只改 `feed-*` 与 shared 契约、端点文档；不改表结构（复用 `feed_meta`），不改手机仓、`docs/kanban/`、
`docs/设计方案/`，不还原工作区既有未提交改动。

## 关键决策

- **存储**：`feed_meta` 两行 —— `instruction`（trim 后的说明）与 `instruction_updated_at`（ISO 时间）。
  `FeedStore.getInstruction()` 未保存 / 空串返回 `null`，`setInstruction()` 写两行。
- **默认说明**（未保存过时 GET 返回 / 生成使用）：常量 `DEFAULT_FEED_INSTRUCTION` 放 `feed-config.ts`：
  `为我打造一个关于我兴趣的动态版块。保持内容简洁直接。确保可快速浏览。尽量避免点击诱饵。`
- **接口**（沿用既有 `/api/v1/*` 鉴权与 `FEED_ENABLED` 开关，所有响应 `Cache-Control: no-store`）：
  - `GET /api/v1/agent/feed/instruction` → `200 {ok:true, instruction, updatedAt}`；未保存过
    `instruction` 为默认说明、`updatedAt=null`；禁用时 404 `feed_disabled`（不打开 DB）。
  - `POST /api/v1/agent/feed/instruction` → body `{"instruction": string}`；非法 JSON / 非对象 /
    缺字段 / 非字符串 / trim 后为空 / trim 后超过 1000 字符 → 400 `bad_request`；成功 trim 后存两行，
    返回 `200 {ok:true, instruction, updatedAt}`；**不自动触发 refresh**，下次刷新生效；禁用时 404。
- **shared 契约**：新增并导出 `FeedInstructionRequestSchema`（`z.string().trim().min(1).max(1000)`，
  shape 仍为 `{instruction: string}`）与 `FeedInstructionResponseSchema`（`{ok:true, instruction:string,
  updatedAt:string|null}`）及对应类型；已进 `snapshot.test.ts` 快照。
- **生成接入**：`refresh` 开始读 `feed_meta.instruction`（无则默认说明）。LLM 输入的 `user` JSON 增加
  `instruction` 字段，system 规则第 8 条要求优先遵循但仍只能从候选里选、不得编造；总字符预算
  （≤8000）把 `instruction` 计入。本地降级把 `extractInterestKeywords([instruction])` 去重后最多追加
  8 个新关键词进兴趣关键词（原有词序不变），参与候选打分与本地文案命中。日志不输出说明全文 / 关键词 /
  正文（只允许计数 / 长度 / 耗时 / 枚举）。

## 文件清单

- `ts/packages/shared/src/index.ts`：新增 `FeedInstructionRequestSchema` / `FeedInstructionResponseSchema` 与类型。
- `ts/packages/shared/src/snapshot.test.ts`：导入新 schema、加入 `SCHEMAS` 与内联形状快照。
- `ts/apps/server/src/feed-config.ts`：新增 `DEFAULT_FEED_INSTRUCTION`、`FEED_INSTRUCTION_MAX_CHARS`。
- `ts/apps/server/src/feed-store.ts`：新增 `getInstruction()` / `setInstruction()`（`feed_meta` 两行）。
- `ts/apps/server/src/feed-generate.ts`：refresh 读取说明、LLM 输入/规则接入、本地关键词合并（上限 8）。
- `ts/apps/server/src/feed-api.ts`：新增 `GET/POST /api/v1/agent/feed/instruction`（禁用 404、校验 400、no-store）。
- `ts/apps/server/src/feed-api.test.ts`：新增说明端点测试（默认 / trim 保存 / 持久化 / 400 边界 / 鉴权 / 禁用 / 不触发刷新），鉴权与禁用用例补两新端点。
- `ts/apps/server/src/feed-generate.test.ts`：新增 LLM 默认/保存说明传递与 system 规则、本地降级说明关键词命中与日志红线测试。
- `docs/基线文档/接口-端点8-个人动态.md`：补两个端点、说明接入、shared schema 清单与已知边界。
- `docs/基线文档/接口文档.md`：更新 §2 分册索引行与 §6 `FEED_ENABLED` 端点数量口径。

## 验证（真实执行结果）

在 `D:\Projects\projects\lifediary-harness\ts`：

1. `pnpm typecheck` → 通过（exit 0，无错误输出）。
2. 定向测试（`tsx --test`）：
   `node node_modules/tsx/dist/cli.mjs --test --test-force-exit --import ./apps/server/tests/test-env.ts apps/server/src/feed-store.test.ts apps/server/src/feed-sources.test.ts apps/server/src/feed-generate.test.ts apps/server/src/feed-api.test.ts apps/server/src/feed-scheduler.test.ts packages/shared/src/snapshot.test.ts`
   → `tests 52 / pass 52 / fail 0`（feed 45 + shared snapshot 7）。
3. 全量回归：`pnpm --filter @lifediary/server test` → 第 3 批（`host-transcript.test.ts` 的
   `A. host-main 单 task 全链…` 与 `D1. TASK_SESSION_UNIFY=off…`）2 个失败，均与本批改动无关
   （未改 `host-transcript` / `direct-task` 等模块，失败内容为 `taskPlan=undefined` 与
   `REPORT.md 契约无法解析`）；其余 14 批全过（总 2686 / pass 2684 / fail 2）。
   首次全量还出现过第 7 批退出码 1；第 7 批单独重跑 `tests 130 / pass 130 / fail 0`，第二次全量也通过，
   未复现（无本批相关文件）。
4. 未验证：真实 LLM 调用（用替身验证 user/system 内容）、真实手机端联调、live 服务热生效
   （代码改动需重启服务进程；保存说明本身即时落库，下次 refresh 生效）。
