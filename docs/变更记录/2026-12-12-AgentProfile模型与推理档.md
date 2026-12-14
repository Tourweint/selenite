# AgentProfile 一期 C：模型与推理档（profile / 按单覆盖）

- **日期**：2026-12-12
- **方案**：`docs/设计方案/2026-12-11-子智能体建设（AgentProfile与父子编排）.md` §4.3（C）
- **状态**：已落地（typecheck + 单测通过；真实上游派单未跑）

## 探针结论（pi-ai 1.8.0 / pi-durable 1.8.0）

最小探针（`streamSimple` 真实调用路径 + 注入 fetch 截获请求体，不发网络、不写 `.data`）：

| 模型装配 | minimal | low | medium | high | xhigh | max |
|---|---|---|---|---|---|---|
| `reasoning: false`（改动前池 `modelSpec`） | 无参数 | 无参数 | 无参数 | 无参数 | 无参数 | 无参数 |
| `reasoning: true`，无 `thinkingLevelMap` | `minimal` | `low` | `medium` | `high` | **被 clamp 成 `high`** | **被 clamp 成 `high`** |
| `reasoning: true` + map `{xhigh:"xhigh",max:"max"}` | `minimal` | `low` | `medium` | `high` | `xhigh` | `max` |

- 结论：**pi-ai 适配层支持多档（七档可表达）**，走 `openai-completions` 的
  `reasoning_effort`；`off` = 不带 reasoning 参数。
- 两个必要条件（缺一就会“假装降级成功”）：
  1. `Model.reasoning = true`（`dist/models.js:717-725`：false 时只认 `off`）；
  2. `thinkingLevelMap` 显式声明 `xhigh` / `max`（否则 `clampThinkingLevel` 落回 `high`）。
- 依据：`ts/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js:653-661`、
  `dist/models.js:717-741`、`dist/harness/generation.js:153`、`dist/harness/types.d.ts:484-485`。
- **上游是否接受每一档由模型声明 / 探活决定**：沿用仓内既有口径
  `thinkingLevelsFor()`（`providers.json` 的 `modelThinkingLevels` 优先，缺省 `off/low/high`）。
  域外档在派单前明确拒绝，不做 clamp。
- 因此 v1 **不降级为 off/high 两档**；七档全部保留，但只在该模型声明的支持域内可用。

## 做了什么

### 优先级与快照

- 新单解析优先级：**显式（delegate / 新建任务） > profile > 执行器「干活模型」 > 默认**。
- 只作用于单张新单：结果并入 `ticket.options.employeeProfile`（执行用）与
  `ticket.options.workerProfile` / `ticket.options.worker`（展示与回溯）。
- 续跑 / 崩溃恢复只读票面快照；运行时会话若已存在（老会话）且快照有档位，
  用 `conversation.configure({thinkingLevel})` 写回同一会话；没有快照的老单不动。
- 主对话 / 规划模型仍走 `readLlmConfig()`；全局默认不变。

### 校验

- 模型必须在本机已配置清单（`providers.json`）：
  - 未知 → `unknown_model`（带已知模型候选）
  - 供应商不匹配 → `model_provider_mismatch`
  - 读不到清单 → `catalog_unavailable`
- profile 里钉的模型一律按本机清单校验；`delegate` / 直派任务给外部 CLI 的**按单显式**
  模型保持自由文本（2026-12-08 口径），不拿本机清单卡它。
- 推理档必须是七档；模型能解析时还必须在 `modelThinkingLevels[modelId]` 域内，
  否则 `reasoning_not_supported`（不改写成 `high`）。
- 外部 CLI：能力表 `reasoning !== true` → `profile_not_supported`，不传假参数。
- 外部 CLI 的模型保持自由文本（2026-12-08 口径），不拿本机清单卡它。

### 执行链路

- `pool-models.ts` 的 `modelSpec`：`reasoning: true` + `thinkingLevelMap:{xhigh:"xhigh",max:"max"}`。
- `run-queue` / `pool-server` / `pool-main` / `host-worker`：`reasoning` 随票下发并校验七档。
- `run-ticket`：新会话写 `agent.thinkingLevel`；续跑按快照 `configure`。
- chancellor：`EmployeeProfile.reasoning`、`WorkerProfileSnapshot.model/providerId/reasoning`、
  `TicketWorker.profileName/reasoning`、`EmployeeCapabilities.reasoning`；
  pool/host 雇员把 `task.settings.reasoning` 传给运行载荷。
- 任务详情文案：`执行器池 · 模型 X · 档位 高`（`ticketWorkerText`）。

### 回滚

- `WORKER_PROFILE_MODEL=false/0/off`：忽略 profile 与 delegate 的 model / providerId，
  回到执行器干活模型；直派任务原有的 `model` 字段保留（不推翻 2026-12-08 行为）。
- `WORKER_PROFILE_REASONING=false/0/off`：忽略 profile 与所有按单 reasoning，回到无推理档。
- 老单只读快照，不受开关影响。

## 改动文件

| 文件 | 改动 |
|---|---|
| `ts/packages/shared/src/index.ts` | `CreateDirectTaskSchema` 追加可选 `reasoning`（七档） |
| `ts/packages/chancellor/src/types.ts` | `WorkerThinkingLevel`；`EmployeeProfile.reasoning`；`WorkerProfileSnapshot.model/providerId/reasoning`；`TicketWorker.profileName/reasoning`；`EmployeeCapabilities.reasoning` |
| `ts/packages/chancellor/src/employee/pool.ts` / `host.ts` | 能力表 `reasoning:true`；`PoolClient.run` 增加 `reasoning` 并透传 `task.settings.reasoning` |
| `ts/apps/server/src/pool/pool-models.ts` | `modelSpec` 打开 reasoning + xhigh/max 映射 |
| `ts/apps/server/src/pool/run-queue.ts` / `pool-server.ts` | `QueuedRun.reasoning`；`/run` 校验七档 |
| `ts/apps/server/src/pool/supervisor.ts` | `toRunBody` 转发 `reasoning`（池进程 HTTP 链路） |
| `ts/apps/server/src/pool/run-ticket.ts` | 新会话 `thinkingLevel`；续跑 `configure` |
| `ts/apps/server/src/worker-profiles.ts` | frontmatter `model/providerId/reasoning`；清单校验；两个回滚开关；快照字段 |
| `ts/apps/server/src/worker-profiles-api.ts` | 模板视图 / PUT body；列表返回 `models` / `thinkingLevels` |
| `ts/apps/server/src/executor-config.ts` | `lookupConfiguredModel` / `executorSupportsReasoning`；`TicketWorker` 快照与文案 |
| `ts/apps/server/src/worker-model-selection.ts` | 新增：优先级解析、回滚、错误码、route 清理 |
| `ts/apps/server/src/delegation-tools.ts` | `delegate` 追加 `model/providerId/reasoning`（顶层 + `execution`）；新单解析并合并 |
| `ts/apps/server/src/delegation-start-delegation.ts` | `ticketWorkerOf` 带 `profileName/reasoning` |
| `ts/apps/server/src/direct-task.ts` / `delegation-mount.ts` | 新建任务按单覆盖与优先级 |
| `ts/apps/server/web/settings-worker-profiles.js` | 模板编辑器：模型（跟随 / 具体）与思考档；支持域联动 |
| `ts/apps/server/web/tasks-profile-chip.js` | 模板菜单悬停显示模型 / 档位（显式仍优先） |
| `ts/apps/server/web/tasks-create.js` / `chat-open.js` | 草稿 override 透传 `reasoning` |
| `ts/apps/server/package.json` | 测试清单加入 `worker-model-selection.test.ts` |
| `docs/基线文档/接口-端点3-模型任务与供应商.md` | §2.9.3 / §2.9.4 / 直派任务 body 与错误码 |
| `docs/基线文档/接口文档.md` | env 表新增两个回滚开关 |
| `docs/基线文档/系统架构.md` | D33 与 1554 / 1555 / 1581 措辞同步 |

## 缓存前缀资产影响

- 工具注册顺序不变（`tool-schema-guard` 全绿）。
- `delegate` 描述只在**末尾追加一句**；同时把 `profile` 参数描述里过时的「不能新增工具或模型」
  纠正为「模型 / 推理档只能从本机已配置清单里选」（原句与本批能力矛盾）。参数只在表尾追加
  `model` / `providerId` / `reasoning`，`execution` 对象尾部追加同名字段；没有重排既有参数 / 描述。
  这仍会改变 delegate 这段 schema 的前缀，属有意变更。
- 无 reasoning 的旧 `/run` 载荷 / 旧会话：不新增字段、不 configure，逐字节不变。

## 验证

- `cd ts && pnpm typecheck`：通过。
- 单测：worker-profiles / worker-model-selection / worker-profiles-api / pool-models /
  pool-employee-resume / pool-server / run-queue / host-employee / host-worker /
  delegation / delegation-api / delegation-profile / task-executor-picker / delegate-runtime /
  executor-config / orchestrate / tool-schema-guard / arch-guard 等，逐条结果见提交说明。
- 未验证：真实上游派单（没有 live key）；各模型对 `xhigh` / `max` 的实际接受情况
  （按 `modelThinkingLevels` 声明 / 既有探活决定，不在本批写死）；host 并发多票不同模型
  仍受 `configurePoolModel` 共用 provider 的既有边界限制（`WORKER_HOST_SIZE>1` 时两票模型不同会互相覆盖），
  本批未改。

## 发现但未改（非本批引入）

- `ts/apps/server/src/pool/supervisor.ts` 的 `toRunBody` 只转发了部分 `QueuedRun` 字段：
  `resumeConversationId` / `resumeText` / `poolIndex` / `profileTools` / `profilePersona`
  都没有进池进程的 `/run` 请求体。影响：池 HTTP 链路的会话续跑与 2026-12-11 模板工具面 /
  人设可能在池进程里读不到（host 同进程路径不受影响）。本批只为新功能补了 `reasoning`
  一个字段，**没有顺手改这些既有字段**——按仓库纪律单独立项处理。

