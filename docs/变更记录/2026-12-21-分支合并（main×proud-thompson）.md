# 2026-12-21 分支合并（main × cindy/proud-thompson）

`main`（HEAD `9a6a9d7`，12-15~12-18 在途收口）合并 `cindy/proud-thompson`
（`c729542`，12-20 阶段 2.3 / 2.6 / 2.7 / 3.x / 4.1–4.5 一批）。`--no-ff` 合并，
38 个冲突文件 + 若干"不冲突但语义互相踩"的补偿改动，最后落成 typecheck + 全量单测都过的一棵树。

## 1. 裁决口径（按优先级）

1. **功能两边都要**：proud 的 `task-bill` / `milestones-*` / `retrospectives-*` / `execution-check*` /
   `memory-promotion` / `promotion-store` / `split-suggest*` / `task-template*` / `stop-loss` / `audit-*` /
   `acceptance-*` / `goal-*`，与 main 的 `feed-*` / `task-transcript-*` / `worker-context.ts` /
   `task-title.ts` / `task-branch.ts` / `claude-stream.ts` / `external-task-record.ts` 全部保留。
2. **界面与会话口径以 main 的 12-15~18 这批为准**：main 删掉的实现不复活
   （`task-work-log.ts`、`tasks-detail.js`、`tasks-redesign.js`、`task-thread*.js`、`task-work-view.js`、
   `task-work-state.js`、`execution-ui.js`、`style-33-execution.css`、`task-execution-route.ts`；
   2026-12-21 合并后复核 `git ls-files` 均不在了，源代码里也没有引用，只剩未跟踪的 `dist/` 旧产物）。
3. **契约只有一份**：`shared/src/index.ts` 两侧都追加（feed + bill / execution-check / split / template /
   retro / milestone），`snapshot.test.ts` 两侧快照条目并集 = **有意更新快照**（不是漂移）；
   分册文档 `接口文档.md` / `接口-端点2` / `接口-端点3` / `接口-端点7` 的双方新增段落都保留。
4. **拿不准的语义冲突取"两边都保留 + 更保守的一侧"**，逐条见下。

## 2. 38 个冲突文件怎么裁的

### 文档（5）

| 文件 | 裁决 |
|---|---|
| `docs/基线文档/接口文档.md` | 分册表取 proud 行（含 main 的 `messageId` 说明，是超集）；env 表 main 的 `TASK_SESSION_RESUME_GUARD` / `TASK_SESSION_MODEL_ISOLATION` + proud 新增的 `TASK_BILL` / `SPLIT_SUGGEST_ENABLED` / `TASK_TEMPLATES` / `EXECUTION_CHECKS*` / `AUDIT_TIMELINE` / `ACCEPTANCE_INSPECTOR_ENABLED` / `STOP_LOSS` / `GOAL_FAILURE_FUSE` / `MILESTONES_ENABLED` / `RETROSPECTIVE_*` 全留 |
| `docs/基线文档/接口-端点2-杂项日记与项目.md` | proud 的新端点行（events / audit timeline / audit export / execution-checks）+ main 的新版提醒行；编排/审批行取 proud 的"group 可选"新版并补 main 的 `controlPlane` 说明；main 的组取消端点行保留 |
| `docs/基线文档/接口-端点3-模型任务与供应商.md` | 建单行取 main 新版（reasoning / profile / 不预建回声会话）；列表行 = main 字段表 + proud 的 `brief?` 与任务账单说明；`delegate_batch` 段双方并集 |
| `docs/基线文档/接口-端点7-权限技能与开关.md` | 保留 proud 的 policy 新增能力投影（splitSuggest / taskTemplates / retrospective / milestones / acceptanceInspector） |
| `docs/基线文档/系统架构.md` | 存储表 / 模块表双方并集；`task-work-log.ts` 行取 main 的"已删除（2026-12-15 档 4）"；`刻意没有` 段取 main 新版；2.5 / 2.6 / 2.7 段双方并集 |

### 服务端（20）

| 文件 | 裁决 |
|---|---|
| `ts/apps/server/package.json` | `test` 用 main 的 `node scripts/run-tests.mjs`（分批运行器，绕开 Windows 命令行上限）；保留 `test:pool-read`；proud 的 5 个新 probe 脚本保留。**测试文件清单改到 `scripts/run-tests.mjs` 里并集**（见 §4） |
| `delegation-actions.ts` | 保留 main 的 `clearEscalation`（回话清活跃上报）；检查返工入口改用 main 2026-12-15 的 host 语义（`internalConversationId` → `conversationId: host ?? 0`），**不复活 `ensureTaskConversation`** |
| `delegation-actions.test.ts` | 双方测试并集（组取消 / 组内重试 / 回话清上报 + 取消级联） |
| `delegation-delegation-kickoff.ts` | 并入 `ExecutionCheck` 类型；`chancellorWorkRoot` 仍从 `ticket-locate.ts` 导入（proud 的 `path` 导入在合并后无使用） |
| `delegation-mount.ts` | 保留 main 的 children / orchGroupId / groupIndex / groupSize / `messagesOf(id, workRoot)`，加 proud 的验收卡与 `/bill` 端点；**任务工作日志 `/work` 路由不复活**，`readTaskWork` 导入不保留 |
| `delegation-start-delegation.ts` | 导入并集；**`appendTaskWork`（task-work-log）不复活**（合并后已无调用点）；main 的 `external-task-record` 导入与 `authorOfSender` 保留 |
| `delegation-summary.ts` | 双方新增字段都在（main 的 `orchGroupId` / `profileName` + proud 的 `brief`） |
| `direct-task.ts` | 用 main 的 `DirectTaskResponse` / `directTaskRuntime` / 执行器与模型解析；并入 proud 的 `requestId` 幂等、`parentTicketId` / `groupId` / `dependsOn` / `employeePermission` / `checks` 入参（幂等块放建票前，指纹含这些字段） |
| `orchestrate.test.ts` | 双方新增测试并集（二期 E 字段 + 观察收口最近模式） |
| `orchestrate.ts` | `observationTickets`（proud 的可选 group 并集口径）+ main 的 `childCount` / `canceledIds` 投影并集 |
| `orchestration-api.ts` | `group` 可选（proud）+ main 的 `controlPlane` 字段与 `/groups/:groupId/cancel` 端点 |
| `policy-projection.test.ts` | 取 proud 新增的 `splitSuggest` 投影测试 |
| `pool/pool-tools.ts` | 取 main 的薄装配（工具与钩子已抽到 `@lifediary/agent/agent/worker-extension.ts`）；**proud 的账单上报迁进 worker-extension**（见 §3） |
| `task-work-log.ts` | **保持删除**（main 2026-12-15 档 4 退役）；proud 里唯一还需要它的 `taskWorkFileOf`（账单回算读老 `.data/task-work/*.jsonl`）内联进 `task-bill.ts`，只读、不再新写 |
| `web-orchestration-panel.test.mjs` | 导入并集 |
| `web/app.js` | 三枚 chip 都挂：main 的 profile chip + proud 的 split / template chip |
| `web/chat-open.js` | 导出表 = main 版 + proud 的 `setDraftTaskSplit` / `setDraftTaskTemplate`（任务页仍在用）；**不复活** `setTaskTranscriptRenderer`（旧 task-thread 视图的注册口） |
| `web/index.html` | profile chip 与 split / template chip 三段都保留 |
| `web/memory-page.js` | 概览 Promise（main 单入单出）+ proud 新增的 `loadMemoryVoid` / `loadMemoryPromotions` 并集 |
| `web/net.js` | 拆参数走 proud 的 `parseRequestInit`，超时校验仍用 main 的口径（非有限 / `<=0` 回落 `DEFAULT_REQUEST_TIMEOUT_MS`） |
| `web/orchestration-view.js` | 双方纯函数并集（组视图 + `approvableItemsForGroup`） |
| `web/partner-profile.js` | 目标页里程碑折叠区（proud）+ main 的草稿恢复注释 / `syncInlineActions` 顺序 |
| `web/settings-router.js` | 用 main 的单入单出调用 |
| `web/style.css` | 四个 CSS 导入全留（账单 / 拆解 / 模板 / 编排组 / 动态页） |
| `web/tasks-detail.js` | **保持删除**（main 12-15 拆进 `task-*.js` 家族）。proud 在这页加的账单卡 / 验收卡 / 票级里程碑 / 存模板 / 写复盘按钮见 §5 |
| `web/tasks-redesign.js` | **保持删除**（main 12-15 已退役；proud 在这页加的列表行账单短摘要见 §5） |

### 包（6）

| 文件 | 裁决 |
|---|---|
| `packages/agent/src/agent/lifecycle-harness.ts` | 用 main 的 import 集（`Registry` / worker-extension 安装），`flagEnabled` 走 `@lifediary/core/flags` 子路径 |
| `packages/agent/src/agent/session-transcript.ts` | 导入并集（main 的 `TaskPlan` / `TaskPlanStep` + proud 的 `core/scheduled-run-context` 子路径） |
| `packages/chancellor/src/dispatch.ts` | 保留 main 的 `captureAgentMessage` 包装（截留终端 report），加 proud 的 `onBill` 透传 |
| `packages/chancellor/src/employee/pool.ts` | 导入并集（`WorkerThinkingLevel` + `ChancellorBillEvent`） |
| `packages/chancellor/src/index.ts` | 用 main 的 `forwardAgentMessage` / `hasWorkerReport` 口径 + proud 的 `roundUsage` / `onBill`（三处入口）；`wakeTicket` 的 `admission` 改为 `try` 外声明，`finally` 里 `admission?.release()`（proud 原来在 `try` 内 `const`，`finally` 不可见，typecheck 直接红） |
| `packages/shared/src/index.ts` / `snapshot.test.ts` | 两侧 schema 与快照条目并集（见 §1.3） |

## 3. 不冲突但必须补偿的语义冲突

合并干净通过、但两侧各自改到同一机制的，逐条修：

1. **`@lifediary/core` 桶没了**：proud 把 core 改成纯子路径导出（删 `src/index.ts`）。main 新增的 14 处
   `from "@lifediary/core"` 全部改子路径（`/flags`、`/auth`、`/failure-streak`、`/reminder-types`）；
   `session-transcript` / `scheduler` 等 proud 已改的保持子路径。依赖方向不变（subpath 仍单向）。
2. **任务账单上报出口收进工人扩展**：main 把池 / host 的工人工具与钩子抽到
   `packages/agent/src/agent/worker-extension.ts`，proud 的账单钩子写在 `pool-tools.ts` 的旧内联扩展里。
   现在 `WorkerToolDeps` 加可选 `emitBill`，`afterTool`（顶层调用）/ `afterResponse`（有 usage 才发）
   在扩展里发 `kind:"tool"|"usage"` 账单事件，`TASK_BILL=false` 空转、异常只 warn。
   池 / host 装配层（`pool-main.ts` / `host-worker.ts`）本来就传 `emitBill`，契约不变。
   **工具名 / 描述 / 注册顺序未动**（`write_plan` / `escalate` / `reply` 与 `CodingTools` 的装配顺序照旧），
   缓存前缀资产不受影响；`pool-tools.test.ts` 里查扩展名的断言改成真实的 `lifediary-worker`。
3. **任务专线写入口退役后的通知落点**：`ensureTaskConversation` / `appendTaskEvent` 是 main 已删的旧专线
   写入器。proud 三处依赖改成"只通知真实上层会话"：
   - `execution-check-runner.ts`：系统 notice 只写 `ticket.originConversationId` 对应的宿主会话；
   - `acceptance-inspect.ts`：默认 `appendNotice` 改为写父票来源会话（无来源会话就不写，仍可注入）；
   - `delegation-actions.ts` 检查返工：见上表。
   这是**能力降级**（不再往 `task-<票号>` 专线补写），记账口径不变；专线现在由执行端自己写。
4. **`Store.recentOrchestrationTicketIds` 与 main 删除的 sqlite 列**：proud 的 SQL 过滤
   `depends_on` / `budget_json`，但 main 2026-12-13 起这两列已从 `tickets` 表删掉（事实只在 `ticket.json`）。
   改成按 `created_at DESC` 取宽窗口行，再逐张读明文判痕迹（`groupId` / `parentTicketId` /
   `dependsOn` / `budgetJson` 任一非空），父票补齐逻辑不变。最近模式 / 周期复盘口径与 proud 一致。
5. **`task-bill.ts` 老日志回算**：`taskWorkFileOf` 内联（只读 `.data/task-work/<票号>.jsonl`，
   `TASK_WORK_DIR` 仍认），不再新写旁路日志；统一链"不再写 task-work / work.jsonl"的断言仍成立。
6. **`web-milestone.test.mjs` 静态检查**：原来读 `tasks-detail.js` 断言 `mountTicketMilestones`。
   该页已退役，改成只断言目标弹层 / 岗位卡接线（票级里程碑区随详情页下线，见 §5）。
7. **`task-transcript-chain` 的脚本模型与自动标题互相踩**：main 2026-12-17 的
   `auxiliaryModel("title")` 也会打这台脚本模型，且请求里带需求原文 → 命中 marker、白吃一步
   `write_plan`（host 全链两条用例如是红）。**在测试夹具里**让"任务标题生成器"请求回一句短标题、
   不推脚本游标；产品代码未改。
8. **`scripts/run-tests.mjs` 清单并集**：main 的分批清单 + proud 新增的 41 个测试文件；
   proud 把 `attachments.test.ts` / `failure-streak.test.ts` 挪进 `packages/core`，清单路径同步。

## 4. 迁移改号（重要）

proud 占 `0005`–`0011`（任务账单 → 里程碑），main 的 `0005-drop-wake-pending-unused-columns.sql`
与之撞号。`db-migrate` 遇到重复版本号会在启动时直接抛「迁移版本号重复」，服务起不来。

- **改号**：`0005-drop-wake-pending-unused-columns.sql` → `0012-drop-wake-pending-unused-columns.sql`
  （`db-migrate.test.ts` 的 `0005` / 「1-4 已记账」同步改 `0012` / 「1-11 已记账」，
  空库一路跑到 `0012` 的那条断言照跑）。
- **风险已知且接受**：该迁移不幂等（`ALTER TABLE ... DROP COLUMN`），老库如果已经应用过"0005 删除列"
  再按 `0012` 重放会失败。**不存在这种实例**：main 的这 7 个提交从未推送上线（`main` 只在本地），
  proud 分支的 0005 是建表不是删列。以后若真有库停在"0005=删列"的形态，必须先手工补
  `schema_migrations` 记录，不能直接跑。
- 迁移文件头已写明改号缘由；`接口-端点3` 里 proud 的"迁移 0005-task-bill-events"指建表，不受影响。

## 5. 明确的界面取舍

main 12-15 把独立任务详情页拆成 `task-*` 家族（任务即会话），proud 在旧详情页 /
任务中心列表行上加的这些 UI **没有宿主了，不迁移、不复活**：

- 票详情账单卡（`billCardHtml`）、验收卡（`acceptanceCardHtml`）、票级里程碑区
  （`mountTicketMilestones`）、详情页的「存为模板 / 写复盘」按钮；
- 任务中心列表行的账单短摘要（`billBriefLine`）。

后端端点与纯函数模块都还在（`/tickets/:id/bill`、`/acceptance-check`、`task-bill-model.js`、
`task-acceptance-check.js`、`milestones.js`、`retrospectives.js` 等，单测照跑）。
「存为模板 / 写复盘」在 main 的新观察面板（`orchestration-panel.js`）里本来就有入口，不算丢功能。
如需在 `task-*` 会话页显示账单 / 验收卡，应另开方案（涉及新界面口径），不塞进本次合并。

**2026-12-21 用户拍板**：这批卡片「没啥用，之前定的就是删除，不要了」——不迁、不复活，
遗留前端（`task-bill-model.js` / `task-acceptance-check.js` / `style-33-task-bill.css` /
`style-10-tasks-detail.css` / `mountTicketMilestones` 等）**已删**，见
`docs/变更记录/2026-12-21-任务详情页遗留卡片清理.md`；后端端点与领域模块保留。

## 6. 验证

在 `ts/` 下：

- `pnpm typecheck` → 通过（无输出）。
- `pnpm --filter @lifediary/server test` → `[test] 全部 335 个文件通过（17 批）`，
  `pass 87`（末批）等各批均 0 fail；exit 0。
- 已知红复核：`arch-guard.test.ts` 的「只读档：append 要拦；内置 remember / send_to_agent 仍放行」
  **本次全绿**（2026-12-06 起那条在途红已随合并收口，不再是已知红）。
- 未跑：`pnpm probe` / `ui` / `bench`（本次只改合并与测试夹具，不涉及真服务链路语义；
  任务只要求 typecheck + 全量单测）。
