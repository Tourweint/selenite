# 子智能体建设：AgentProfile 与父子编排

- **状态**：一期 A+B 已落地（2026-12-11：命名 profile 的人设 + 按单工具子集，见 `docs/变更记录/2026-12-11-AgentProfile与按单工具集.md`）；一期第三批 UI（模板管理端点 / 设置页模板 / 新建任务选模板 / 详情展示）2026-12-12 落地，见 `docs/变更记录/2026-12-12-AgentProfile界面与模板管理.md`；**一期三运行时对齐（池传输 / TASK.md profile 人设 / ACP·CLI 权限收窄拒绝）2026-12-12 落地**，见 `docs/变更记录/2026-12-12-三运行时Profile对齐.md`；**一期 C（模型 / 推理档）2026-12-12 落地**，见 `docs/变更记录/2026-12-12-AgentProfile模型与推理档.md`（探针确认 pi-ai 可表达七档；域外档明确拒绝，不 clamp）；**二期 D（`delegate_batch` 批量建树）2026-12-12 落地**，见 `docs/变更记录/2026-12-12-delegate_batch批量建树.md`；二期 E（父子控制面 / 组 UI）未做；**执行/展示合一切片 A（host 真实过程只读投影，`TASK_SESSION_UNIFY=host-read`）2026-12-12 落地**，见 `docs/变更记录/2026-12-12-host真实过程只读投影.md`——只读投影，不改 host 执行路径、不改任务会话写镜像；切片 B 第一步（单 task 新票在主 Harness 跑，`TASK_SESSION_UNIFY=host-main`）2026-12-12 落地；**B3b 镜像收敛 / 消息去重 / 执行会话防覆盖 2026-12-12 落地**，见 `docs/变更记录/2026-12-12-镜像收敛与去重.md`；**`host-main` 2026-12-12 起默认启用（用户拍板跳过手工验收）**，见 `docs/变更记录/2026-12-12-进程内合一默认启用.md`（`TASK_SESSION_UNIFY=off` 回滚）；**pool 读穿 Batch 1（只读内核）2026-12-12 落地**，见 `docs/变更记录/2026-12-12-pool只读内核.md`；**Batch 2（接任务会话页 / 任务详情）2026-12-12 落地**，见 `docs/变更记录/2026-12-12-pool读穿接展示.md`；**Batch 3/4（开关矩阵 / 共存 / 故障注入 / 性能 / 真实旧票只读对照）2026-12-12 落地**，见 `docs/变更记录/2026-12-12-pool读穿矩阵与故障验收.md`（2026-12-12 用户拍板 pool 读穿默认启用，显式 `TASK_SESSION_POOL_READ=off` 回滚，见 `docs/变更记录/2026-12-12-pool读穿默认启用.md`）；**F 第 3 档 external 终态合成 2026-12-12 落地**，见 `docs/变更记录/2026-12-12-外部运行时终态合成.md`（外部 CLI / ACP / 自定义一次性 CLI 票终态合成一条 `report`，`agent.message.data.synthesized=true`，settle 复用同 `messageId`；`EXTERNAL_REPORT_SYNTH=false` 回滚；只合成终态，不是真实 transcript）。前三条翻案（命名 profile / 可选模型与推理档 / 按单工具集）用户已拍板；批量上限已定 1–5。本文件只写方案，不含代码改动。
- **关联**：`AGENTS.md` 硬约束（任务即会话 / 消息只有发与回 / 提问不是等待状态）；
  `docs/设计方案/2026-12-06-多智能体编排（父子票据与依赖调度）.md`；
  `docs/设计方案/2026-12-08-Agent消息模型（双向消息）.md`；
  `docs/设计方案/2026-12-10-Agent通信收口（任务即会话）.md`；
  `docs/设计方案/2026-12-07-协议型工人（ACP）.md`。
- **一句话**：把「派一个工人」升级成「按命名模板建一张有依赖网的子会话，父会话统一管」——
  不引入持久工人、不引入 task 实体、不做嵌套派活。

**下沉落点表**（落地后按此更新长期文档，冲突以长期文档为准）

| 内容 | 落点 |
|---|---|
| AgentProfile 文件格式 / `delegate.profile` / per-call `tools`、`model`、`reasoning` | `docs/基线文档/接口-端点3-模型任务与供应商.md` |
| 父子会话树 / group 控制面 / `delegate_batch` | `docs/基线文档/接口-端点2-杂项日记与项目.md`（任务与编排） |
| 执行/展示会话合一 / 各 runtime transcript 口径 | `docs/基线文档/系统架构.md`（§4.9 编排、§2.1 模块表） |
| 模型/推理档与既有两个车道的关系 | `docs/基线文档/系统架构.md` D33 |
| 边界改写（工人身份化、按单选模型、嵌套派活） | `docs/基线文档/系统架构.md` §7.1 |
| 回滚开关 | `docs/基线文档/接口文档.md` §6 |
| 工具 schema / 注册顺序变化 | `docs/变更记录/`（缓存前缀资产口径） |

## 1. 背景与目标

### 1.1 用户口径与硬约束

用户 2026-12-11：「处理一下这个子智能体的建设。咱们应该极大地丰富一点，然后看看方案吧。」
要的是**先看方案**，不是立刻实施。

硬约束同时成立：**任务就是会话，不是两层**——派单 = 建一个 Agent 实例（会话）并投递首条消息，
跟进 = 给同一个实例再发消息，禁止再引入与 session 平行的 task 实体（`AGENTS.md:30-32`）。
本方案的所有「丰富」都必须落在这个模型内：**子代理就是子会话，不是新实体**。

### 1.2 「丰富」的可验证定义

不是加概念，而是回答四个问题；每个问题给出可演示的验收面：

| 问题 | 现在的答案 | 本方案的答案 | 可验证指标 |
|---|---|---|---|
| 能创建什么样的子代理 | 一次 `delegate` 建 1 张单；`tasks` 是票内计划步骤，不是子会话（`ts/apps/server/src/delegation-tools.ts:226-247`） | 一次 `delegate_batch` 建 1–5 个**独立子会话**，带依赖、可引用命名 profile | 一次工具调用返回 3 个 ticketId；B 依赖 A 时 A done 前 B 不启动 |
| 能怎么配 | 全局一份工人人设（pool/host 各一）、全局一份工具面、按执行器一份模型 | 命名 profile：人设 / 工具 / 模型 / 推理档 / 执行器 / 隔离 / 权限；**单次派单快照** | 建一个 reviewer profile，有效工具只有 `read` + `reply`，无写工具 |
| 能怎么编排 | 依赖、双闸、预算、父票汇总、级联取消都有，但要多次调用手工传 `parentTicketId/groupId/dependsOn`；消息回流已经是发起会话 | 一次调用建树；父 = 发起会话（沿用现有消息回流），补 group 关系与控制面；不建合成父票；子票各自汇报 | 父会话里能看到 3 个子会话的消息，不出现第 4 张「父票」 |
| 能怎么管 | 单票取消 / 重试 / 插话；组级只有另一套 fan-out 分组（`ts/apps/server/src/delegation-mount.ts:163-177`） | 父线程里看状态 / 预算 / 子会话，打开、取消、重试、整组取消 | 取消整组后 3 张子票都停；重试其中 1 张只重启它 |

### 1.3 目标与非目标

**目标**：在不改「任务即会话」的前提下，把子代理的**创建密度、配置粒度、编排密度、可管理性**
提到 ZCode subagent / Cindy Orca 团队的可用水平。

**非目标**：不做团队实体、不做持久工人、不做工作流 DSL/DAG 编辑器、不做嵌套派活、不做跨机分布式。
手机端不在本方案范围。

**对标映射**（只列决策相关的差异，不展开调研报告；参考能力来自 2026-12-11 调研结论，不是本仓代码断言）

| 参考能力 | 本方案落点 | 差异 / 不做 |
|---|---|---|
| ZCode `subagent_type` profile（frontmatter 配 model / reasoning / tools） | A + B + C：命名 profile + 工具子集 + 模型 / 推理档 | profile 是**建会话模板**，不是持久 worker 身份 |
| ZCode 并行 Agent / child session 元数据 | D + E：`delegate_batch` + group 控制面 | 父 = 发起会话，不建父票；并行 1–5 + 双闸 |
| ZCode SendMessage 续跑 | 已有：`delegate.threadId` + 同会话续跑；profile 快照沿用 | 不新增机制 |
| Cindy Orca `start_team` / `create_workers` 批量建完整 worker session | D：一次建 N 个独立子会话 | 不建 team 实体；worker 仍是 ticket session |
| Orca per-worker model / effort / permission / worktree | A + C；worktree 已有按单 `isolation`（`ts/apps/server/src/delegation-tools.ts:264-274`） | permission 只对 CLI；pool/host 用工具收窄 |
| Orca 队列 / auto-bridge | 已有双闸 + question/report 唤醒；不做六件套队列管理 | 不做队列改写 / 撤回 / 合并 / 调序；不抄 team 持久表 |

## 2. 现状

### 2.1 一次派单现在实际产生三样东西

1. **ticket 执行记录**：chancellor 的 `ticket.json` / `plan.json` / `REPORT.md`，执行状态在票上
   （`ts/packages/chancellor/src/types.ts:331-377`）。
2. **`task-<ticketId>` 展示会话**：主 Harness 里一条「只陪主人看进展」的会话，没人格、没工具
   （`ts/apps/server/src/task-conversation.ts:2-22`、`:43-56`）。
3. **真实 worker 会话**：pool 在 `pool-<n>.sqlite` 里、host 在 `host.sqlite` 里各开一条 ownerless 会话，
   conversation id 落在票目录的 `session.json`（`ts/apps/server/src/pool/run-ticket.ts:162-195`；
   `ts/apps/server/src/pool/pool-main.ts:57`；`ts/apps/server/src/host-worker/host-worker.ts:304-322`）。
   外部 CLI 没有宿主 transcript，只有它自己的会话 / 进程（`ts/apps/server/src/worker-control.ts:164`）。

对外 `sessionId = ticketId` 已统一，`runState` 只是执行状态投影（`ts/apps/server/src/delegation-mount.ts:217-219`），但 **transcript 仍是两套**：
展示会话与执行会话不是同一条。`2026-12-10` 方案 §4 的目标「`task-<ticketId>` 就是 worker 的 AgentSession」
（`docs/设计方案/2026-12-10-Agent通信收口（任务即会话）.md:49`）尚未落地。

### 2.2 短板表

| 维度 | 现状 | 证据 |
|---|---|---|
| **创建** | 一次 `delegate` 只建 1 张票；`tasks` 是票内 `seq/slug/dependsOn` 计划步骤，不是子票；没有批量建子会话的工具 | `ts/apps/server/src/delegation-tools.ts:175-247`；工具注册只有 `delegate` / `propose_project`（`ts/apps/server/src/tools.ts:320-321`） |
| **身份配置** | 人设全局一份（pool/host 各一份）、工具面全局一份（pool/host 各一份）、模型按执行器一份；没有命名 profile、没有按单工具子集、没有按单推理档 | `ts/apps/server/src/worker-persona.ts:42-62`、`:110-114`；`ts/apps/server/src/worker-tools.ts:37-72`、`:147-158`；`ts/apps/server/src/executor-config.ts:766-803` |
| **通信** | `AgentMessage` 星形双向：request/answer/progress/question/report；工人不能选收件人；progress 不唤醒，question/report 唤醒；没有组广播 | `ts/packages/shared/src/index.ts:329-372`；`docs/设计方案/2026-12-08-Agent消息模型（双向消息）.md:183-198` |
| **编排** | 依赖环检测、就绪判定、双闸、预算、父票汇总、级联取消、审批聚合的数据准备都在；缺「一次调用建树」与「组级树 / 控制面」；消息回流已经是发起会话（`originConversationId` + 唤醒） | `ts/apps/server/src/orchestrate.ts:67-120`、`:137-179`、`:319-412`、`:431-443`、`:619-664`；`ts/apps/server/src/delegation-start-delegation.ts:672`；`ts/apps/server/src/delegation-wake.ts:39-52` |
| **控制** | 单票 `cancel` / `retry` / `say` 有；`/tickets/:id` 已返回 `children`；组级只有按 `idempotencyKey` 的 fan-out 分组，不是编排 `group_id`；没有整组取消 | `ts/apps/server/src/delegation-mount.ts:179-276`、`:282-286`、`:163-177`；`ts/apps/server/src/delegation-actions.ts:126-190`、`:194` |
| **可观察** | `GET /agent/orchestration?group=` 返回节点 / 预算 / 消耗 / 统计；详情有 `children` 状态；父会话里没有内嵌树，也没有组级预算聚合 | `ts/apps/server/src/orchestrate.ts:466-539`；`ts/apps/server/src/orchestration-api.ts:20-55`；`ts/apps/server/src/delegation-mount.ts:257-262` |
| **执行器** | pool / host / external CLI 三套；外部 CLI 没有中途注入口（ACP 只支持审批答复）；展示依赖镜像 / 旁路工作日志，不读执行会话 | `ts/apps/server/src/worker-control.ts:131-165`；`ts/packages/chancellor/src/employee/acp/employee.ts:1-16`；`ts/apps/server/src/task-work-log.ts:4-17` |

### 2.3 已经具备、不要重做的

- **依赖与并发内核**：环检测 `findDependencyCycle` / `cycleIfCreate`、就绪 `depsSatisfied`、
  双闸 `decideAdmission`、预算 `checkBudget`、级联顺序 `cancellationOrder`
  （`ts/apps/server/src/orchestrate.ts:67-120`、`:123-143`、`:365-412`、`:431-443`）。
- **父票汇总**：`shouldSummarize` / `collectSummaryInputs` / `runParentSummary`
  （`ts/apps/server/src/orchestrate.ts:167-179`、`:190-298`、`:619-664`）——现有实现保留给「显式设了父票」的老路径；
  v1 的 `delegate_batch` **不建父票、不复用它**，子票各自汇报。将来真需要组摘要，再把汇总目标
  从父票迁到父会话，不重写汇总逻辑。
- **消息原语**：`AgentMessage`、`agent.message` 条目、SSE `agent_message` 帧
  （`ts/packages/shared/src/index.ts:329-372`、`:860-865`）。
- **派活唤醒**：已经支持「谁派的话唤醒谁」，无 canonical 归属的普通会话直接续跑发起会话
  （`ts/apps/server/src/delegation-wake.ts:39-52`）——这是「父=发起会话」的现成基础。
- **执行器快照**：新单快照、续跑沿用（`ts/apps/server/src/delegation-start-delegation.ts:555-594`；
  `ts/packages/chancellor/src/types.ts:293-330`）——profile 也必须走同一条快照纪律。

### 2.4 两处文档与代码不一致（先记录，后统一）

1. `docs/基线文档/系统架构.md:1581` 说「子代理（派活工人/任务专线）现状就是主对话模型，无独立子代理模型目录」。
   这句对**任务专线 / OpenAI 兼容任务通道**成立（`ts/packages/llm/src/provider.ts:1826` 的
   `taskModelRef` 从当前模型派生），但对**派活工人**不准确：2026-11-19 D33 起本机池有独立的
   「干活模型」车道（`ts/apps/server/src/executor-config.ts:13-14`、`:737-753`）。
   本方案以代码为准，并把 D33 的三层关系写清（见 §4.3）。
2. `2026-12-10` 方案 §4 写「`task-<ticketId>` 就是 worker 的 AgentSession」，但当前
   `ts/apps/server/src/task-conversation.ts:43-56` 仍明确它是「回声，不是第二个执行者」；执行会话另有其库。
   本方案把这条落差收进模块 F，分 runtime 处理。

## 3. 能力清单（要做的）

| 模块 | 能力 | 用户能看到什么 |
|---|---|---|
| **A. 命名 AgentProfile** | `.data/worker-profiles/<name>.md`：name/description/system/model/reasoning/tools/permission/isolation/executor；`delegate` 用 `profile` 引用；单次派单快照，不形成持久工人身份 | 建一个「reviewer」模板，派活时一句 `profile:"reviewer"`；任务详情显示用了哪个模板 |
| **B. 按单工具集** | 从固定 7 件（`read/write/edit/bash/write_plan/escalate/reply`）里选子集；只减不加；显式列表即精确集合；全局工具面仍是上限 | reviewer 只有 `read` + `reply`，写文件 / 跑命令直接没有工具 |
| **C. 子代理模型 / 推理档** | profile 可钉 `model` / `providerId` / `reasoning`；单次派单快照；与「规划 / 干活」两条车道的关系写清 | 「审查用便宜模型 + 高推理」「实现用干活模型」两套模板并存 |
| **D. 批量创建 + 父子树** | `delegate_batch`：一次建 1–5 个子会话，`children[]` + `dependsOn` 索引；父 = 发起会话，不建合成父票；全部回同一 group | 一次派 3 个：A 先跑，B 等 A，C 独立跑；父会话里收到 3 份消息 |
| **E. 父子控制面** | 父线程里看子会话状态 / runState / 预算 / 消耗 / 最后动作；打开、取消、重试；整组取消 | 一个面板管理整组；取消组 = 全部停；重试只重启失败那张 |
| **F. 执行 / 展示会话合一** | 一个地址 `task-<ticketId>` = 一份 transcript；按 runtime 分批：host 先合、pool 读穿、external 合成 | 点开任务看到的会话，就是工人真实跑的那条 |
| **G. 外部 CLI/ACP 消息桥** | ACP 中途文本 → progress 消息；终态文本 / REPORT → report 消息；一次性 CLI 只合成终态；receive 按协议能力排队或 cancel+重发 | ACP 工人跑动中能看到它说的话，不再只有最后一行 |

## 4. 模块设计

> 成本均为**推断**（按本仓现有模块体量与测试面估），单位人日；落地前以实测为准。
> 每个模块都必须带一行回滚开关，且开关关闭时回到 2026-12-11 的行为。

### 4.1 A. 命名 AgentProfile

**做什么**

- 文件：`.data/worker-profiles/<name>.md`，frontmatter + 正文。**文件名 = profile 名**
  （与技能手册同规）；正文 = 该 profile 的人设 / 系统提示（即字段表里的 `system`），
  替代当前全局 `worker-persona.md` 在该单里的位置。**正文只有一份**，不在 frontmatter 里
  再写一遍 `system`，避免两处真相。
- 字段（最小集）：`name`、`description`、`model`、`providerId`、`reasoning`、`tools`、`permission`、
  `isolation`、`executor`、`runtime`。`permission` 只对 CLI 执行器生效（沿用现有三档）；
  pool/host 不引入 per-profile 权限档，用 B 的工具收窄表达只读。
- 解析：复用技能 frontmatter 的**有限**语法（单行 key + 块标量；不做完整 YAML，
  口径见 `docs/基线文档/系统架构.md:1580`）。坏 profile = 不出现在列表 / `delegate` 明确报 `unknown_profile`，
  **不静默回落全局人设**。
- 解析优先级（新单）：显式参数 > profile > 执行器全局设置 > 内置默认。
- profile 里的 `executor` / `runtime` 必须已加载且当前可用；不满足就明确失败（不静默回落到 pool）。
  这与 2026-12-08 按单选择执行器的口径一致（`docs/基线文档/系统架构.md:1552-1553`）。
- **单次派单快照**：profile 内容（含人设正文、解析后的工具 / 模型）落 `ticket.options.workerProfile`；
  续跑 / 崩溃恢复只读快照，不重读文件。改 profile 只影响下一张新单——与执行器快照同纪律
  （`ts/apps/server/src/delegation-start-delegation.ts:555-594`）。
- **不是工人建档**：没有 profile ↔ 工人的注册表、没有跨单复用、没有 per-profile 记忆 / 履历。
  profile 只是「建会话时用哪套参数」的模板，会话结束即散。
- **v1 适用范围**：profile 人设正文只保证 pool / host（它们吃 run payload 的 persona）；
  外部 CLI 的人设仍走 TASK.md 的全局 `worker-persona-source`（`ts/apps/server/src/worker-persona.ts:110-114`），
  profile 的名字 / 模型 / 权限可生效，**人设正文不生效**；工具结果 / 任务详情要注明这一点，
  不静默假装生效。若要把 profile 人设也带进 TASK.md，
  需给 `EmployeeTask` 加 `persona` 并改 `ts/packages/chancellor/src/worker-prompt.ts`（约 +1 人日，可放一期尾或二期）。

**改动面**

| 层 | 改动 |
|---|---|
| 契约 | `delegate` schema 末尾追加 `profile`（缓存前缀资产，进变更记录）；`execution` 分组同步加 `profile` |
| 服务端 | 新增 `ts/apps/server/src/worker-profiles.ts`（扫描 / 解析 / 列表 / 校验）；`ts/apps/server/src/delegation-tools.ts` 解析 profile 与优先级；`ts/apps/server/src/delegation-start-delegation.ts` 落快照；新增 `GET/PUT/DELETE /api/v1/agent/worker-profiles[/:name]`（鉴权沿用主 app） |
| 执行器 | `TicketOptions` 增 `workerProfile`（chancellor `ts/packages/chancellor/src/types.ts`）；run payload 增 `persona`；`ts/apps/server/src/pool/task-profile.ts` 的人设段改吃传入正文，不再固定读全局文件 |
| UI | 设置 → 派活 增加「工人模板」列表 / 编辑 / 预览；新建任务弹窗可选 profile；任务详情显示 profile 名 |
| 文档 | 端点 3、系统架构 §7.1、接口文档 §6 |

**成本**：3–5 人日（解析器 + 快照 + 工具 schema + 单测；UI 另计 2–3）。
**依赖**：无；B / C / D 都建立在 A 上。
**回滚**：`WORKER_PROFILES_ENABLED=false` → `profile` 参数被忽略（返回明确提示不静默）、
UI 隐藏、人设回到全局文件。
**验收**：建 `reviewer`；`delegate(profile:"reviewer")` 成功；pool/host 的 system prompt 出现 profile 正文
（外部 CLI 暂用全局人设，见上）；任务详情显示 `reviewer`；续跑使用同一快照；未知 profile 返回候选列表
而不是猜一个；profile 指定的执行器未加载时明确失败，不静默回落。

### 4.2 B. 按单工具集（只减不加）

**做什么**

- profile 的 `tools` 从固定 7 件里选：`read/write/edit/bash/write_plan/escalate/reply`。
- **显式列表 = 精确集合**：给了 `["read","reply"]` 就只有这两件；不给 = 全 7 件。
  不再像现在这样强制补 `escalate/reply/write_plan`（当前逻辑在 `ts/apps/server/src/pool/run-ticket.ts:144-160`）。
- **只减不加**：最终有效集 = profile 列表 ∩（全局 4 件 + 协议 3 件）∩ 执行器硬白名单
  （`ts/packages/chancellor/src/work-task-profile.ts:24` 的 `POOL_TOOL_NAMES`）。全局 worker 工具面只约束 4 件
  （`ts/apps/server/src/worker-tools.ts:18-19`），`write_plan/escalate/reply` 由协议开关单独管
  （`ts/apps/server/src/worker-tools.ts:114-115`、`ts/apps/server/src/pool/run-ticket.ts:144-160`）。任何一层关掉都不会被下层打开。
- **不是运行时切换**：profile 只在**建会话时**生效；同一会话续跑沿用快照，不能中途换工具面
  ——避免和 `docs/基线文档/系统架构.md:1543` 的「会话级工具名单」混为一谈。
- 只读 reviewer 的正确写法是 `tools: ["read","reply"]`：**不能只写 `read` 就以为安全**——
  `bash` 能写文件；只读必须同时去掉 `write/edit/bash`。
- **只读 reviewer 怎么交付**：没有 `write` 就写不了 `REPORT.md`，而当前结算仍只读它
  （`ts/apps/server/src/pool/run-ticket.ts:332-338`）。B 必须同时改结算：**`REPORT.md` 缺失时，接受最后一条
  `reply(report)` 作为报告**。为此给 `reply` 增加可选 `status`（五个值，仅 `messageKind:"report"`
  有意义，缺省 `ready`）与可选 `artifacts`；结算据此合成最小 REPORT.md。
  这沿用 2026-12-10「reply 是消息、REPORT.md 降为兼容产物」的方向
  （`docs/设计方案/2026-12-10-Agent通信收口（任务即会话）.md:42`），**不给只读 profile
  偷偷加写工具**——这是结算兜底，不是放宽工具面。
- 外部 CLI 不适用（它们用自己的内置工具，宿主不下发；`ts/apps/server/src/worker-tools.ts:17-18`）；
  给外部 CLI 配 `tools` 时明确提示「不生效」，不静默假装收窄。

**改动面**

| 层 | 改动 |
|---|---|
| 契约 | `delegate` schema 增加 `tools`（含 `execution.tools`）；profile 文件格式；`reply` 增加可选 `status` / `artifacts`（仅 report；缓存前缀资产，进变更记录）；不改 shared 必填字段 |
| 服务端 | profile 解析；`run.tools` 语义从「4 件取消名单」扩成「7 件精确列表」（向后兼容：不传 = 旧行为） |
| 执行器 | `ts/apps/server/src/pool/run-ticket.ts` 工具过滤去掉强制补件（仅新路径）；`ts/apps/server/src/host-worker/host-worker.ts` 复用同一段；`buildTaskProfile` 的 `tools` 按有效集返回；结算加「最后一条 `reply(report)` 兜底」 |
| UI | profile 编辑器 7 个勾选框；新建任务可覆盖（只允许更窄） |
| 文档 | 端点 3 的 `delegate.tools` / profile 字段；系统架构 §2.1 工具面口径 |

**成本**：1–3 人日（含测试：写工具缺席、reply(report) 兜底、REPORT.md 仍可交付）。
**依赖**：A（也可以先做 per-call `tools`，再接 profile）。
**回滚**：`WORKER_PROFILE_TOOLS=false` → 忽略 profile / per-call 工具列表，回到
「全局 4 件 + 强制补 3 件」与「只认 REPORT.md」。
**验收**：reviewer 启动时工具清单只有 `read`、`reply`；让它写文件 / 跑 bash 均无工具；
它用 `reply(report, status:"ready")` 回话后票据仍能结算（不报 report_missing）；
`status:"blocked"` 进 `needs_you` 而不是 `done`；有 `write` 的普通 profile 仍按原路径写 REPORT.md。

### 4.3 C. 子代理模型 / 推理档

**做什么**

- profile 可钉 `model` / `providerId` / `reasoning`（七档，`ts/packages/shared/src/index.ts:28`）；
  `delegate` / `delegate_batch` 也可按单覆盖（可选）。
- **与两条车道的关系**（必须写清，避免又出现一套全局模型）：
  1. **规划 / 对话车道**：主对话仍用 `readLlmConfig()` 的默认模型，**不变**。
  2. **干活车道**：执行器设置里的「干活模型」仍是本机 pool/host 的运行时默认
     （`ts/apps/server/src/executor-config.ts:13-14`、`:737-753`）。
  3. **本方案是第三层，只作用于单张新单**：显式/profile 模型 > 干活模型 > 默认模型；
     进建单快照，续跑沿用。它不会改任何全局默认，也不是「同一会话中途换模型」
     （会话中途换模型是另一个既有能力，见 `docs/设计方案/2026-11-19-会话级模型切换（主模型只读一次）.md`）。
- 推理档只对能表达它的 runtime 生效：pool/host 走模型变体；外部 CLI 若没有原生的
  reasoning 参数，**明确拒绝**（`profile_not_supported`），只有 CLI 能力表明确支持时才传，
  不静默忽略、也不假装降级成功。
- 已知技术风险（推断）：pool 的模型是用自建 provider 装配的，`modelSpec` 当前 `reasoning:false`
  （`ts/apps/server/src/pool/pool-models.ts:61-80`）；七档要落到 openai-completions 的 `reasoning_effort` 需要实读
  pi-ai 适配层。落地前先做 1 个最小探针；若上游只认布尔 reasoning，则 v1 只提供
  `off/high` 两档，其余档拒绝，不假装七档可用。

**改动面**

| 层 | 改动 |
|---|---|
| 契约 | `delegate` / `delegate_batch` 的 `model` / `reasoning` 可选字段；`TicketWorker` 加 `profileName` / `reasoning`（纯增量，老客户端忽略） |
| 服务端 | profile 解析；`executor-config` 的解析优先级；建单快照 |
| 执行器 | `EmployeeProfile` 加 `thinkingLevel`（chancellor 内部类型）；`EmployeeTask.settings` 透传；pool/host 的模型变体装配；外部 CLI 能力表 |
| UI | 任务详情显示模型 / 推理档；profile 编辑器选模型 / 档位 |
| 文档 | D33 改写；端点 3 |

**成本**：2–4 人日（不含 pi-ai 探针失败后的降级返工）。
**依赖**：A；与 B 独立。
**回滚**：`WORKER_PROFILE_MODEL=false` / `WORKER_PROFILE_REASONING=false` → 忽略对应字段，
回到执行器全局模型 / 无推理档。
**验收**：两个 profile 分别钉不同模型；同一项目里两张单的「派给谁」显示不同模型；
用量记账能对上；给外部 CLI 配不支持的推理档时返回明确错误。

### 4.3.5 任务清单归属（2026-12-12 用户拍板）

**结论：两层，各管各的。**

- **子建执行清单**：接任务的子智能体自己维护步骤（现有 `write_plan`），父不规定逐步清单、不把 checklist 塞给子。
- **父建任务分配 + 验收 + 依赖**：父决定派几个子会话、每个子会话的目标、`done_when`、`writes`、`dependsOn`（即 D 的 `delegate_batch.children`），不提供 `tasks`/`steps` 子字段。
- **可见性**：父会话里只读投影子计划（如「目标 3/7」），**不注入父模型上下文**；人能看到，模型不汇总。
- **完成判定不动**：仍以 `REPORT.md` / 票据终态为准；不做「清单全勾才算完成」的状态机（违反「完成与否只看消息内容」`AGENTS.md:30-32`）。
- **修 `steps` 的假进度**：`delegate.steps` 明确为验收/核对项，不再被详情页拿来冒充步骤进度；要显示进度必须建立 steps→tasks 显式映射（`ts/apps/server/web/tasks-detail.js:97-104`）。
- **对标依据**：ZCode 的 `TodoWrite/TodoRead` 按 session 隔离、父模型读不到子清单；Cindy 的 `initial_task` 是单条自包含任务，worker 作为完整会话自己维护清单，Lead 只收最终报告、不汇总清单项（2026-12-12 调研，代码级证据见该调研记录）。
- **外部 CLI 不强行接管**：外部 CLI/ACP 的 plan 是引擎自己的，桥接放到三期 F/G，不用 `write_plan` 假装统一。

### 4.4 D. 批量创建 + 父子树

**做什么**

- 新工具 `delegate_batch`（独立工具，不把 `delegate` 撑成第二个 schema）：
  ```
  delegate_batch({
    project, batchRequestId?, group?, profile?, tools?, model?, reasoning?, budget?,
    children: [{
      title, body, profile?, tools?, model?, reasoning?,
      dependsOn?: number[],      // 兄弟索引，0 起；只能依赖更小索引
      writes, done_when, isolation?, budget?
    }]
  })
  ```
- **描述边界**：`delegate_batch` 建的是多个**独立子会话**；把一张单拆成多个步骤仍用
  `delegate.tasks`（票内 `seq/dependsOn`）。工具描述必须把这两件事写清，否则模型会把
  「拆步骤」和「建子代理」混用。
- **父 = 发起会话**：`conversationId` 就是父；所有子票 `originConversationId = 父会话`，
  `groupId` 一次生成。**不建合成父票、不设 `parentTicketId`**——父不是票，树根是会话。
- 返回：`{ groupId, tickets: [{ index, ticketId, messageId }] }`。先全量校验（项目、profile、
  索引越界、环），再逐张建单；中途失败返回已建 ticketId 与失败索引，**不静默回滚已建单**
  （已建单可被组取消）。依赖失败索引的子票直接置 `failed` / `blocked` 并在响应里标注，
  不让它们挂在一个永远不会 done 的依赖上。
- 幂等：`batchRequestId` + `index` 作为每个 child 的 `requestId`；同一次 batch 重试返回原 ticketId，
  不重复建单（沿用 `delegate` 的 receipts 口径，`ts/apps/server/src/delegation-tools.ts:642-658`）。
- 依赖：`dependsOn` 索引在全部建单前映射成 ticketId；环检测复用 `cycleIfCreate`
  （`ts/apps/server/src/orchestrate.ts:111-120`）。**注意两套序号**：`delegate_batch.children[].dependsOn` 是 0 起数组索引；
  旧 `delegate.tasks[].dependsOn` 是 1 起 `seq`（`ts/apps/server/src/delegation-tools.ts:233-237`）——不要混用。
  写同一个文件的任务必须串依赖——沿用 `delegate` 手册的纪律。
- `groupId` 用 uuid（对外 id 口径，`AGENTS.md:45`）；不用票号派生。
- 汇总：v1 **不做组级汇总轮**。子票各自通过 `AgentMessage` 汇报回父会话，
  `ts/apps/server/src/delegation-wake.ts:39-52` 已支持「谁派的话唤醒谁」；同一时刻多张单结算会被 2 秒防抖合并
  （`ts/apps/server/src/delegation-wake.ts:70`）。需要组摘要时，后续作为一条普通消息写进父会话，不新起执行轮。
- 并发：沿用现有双闸（`ts/apps/server/src/orchestrate.ts:394-412`）与预算（`:319-371`）；批量不绕过闸门，
  超限就排队。

**改动面**

| 层 | 改动 |
|---|---|
| 契约 | 新工具 schema（工具列表 + 注册顺序变化，进变更记录）；响应形状 |
| 服务端 | `ts/apps/server/src/delegation-tools.ts` 新工厂 / 注册；`startDelegation` 循环建单；groupId 生成；索引映射与环检测 |
| 执行器 | 无需改 chancellor；`groupId` / `dependsOn` / `originConversationId` 已有（`ts/apps/server/src/delegation-start-delegation.ts:672-680`） |
| UI | 派单结果展示组；任务中心按组折叠（可与 E 合并） |
| 文档 | 端点 2 / 端点 3；系统架构 §4.9；`ts/packages/skills/skills/delegate.md` 增加批量一节（或新增 core 技能 `ts/packages/skills/skills/delegate_batch.md`），工具描述只留「何时用 + 指路句」 |

**成本**：4–6 人日（含并发 / 部分失败 / 幂等测试）。
**依赖**：A（profile 可选；不配也能跑）；现有编排内核。
**回滚**：`DELEGATE_BATCH_ENABLED=false` → 工具不注册，`delegate` 行为逐字节不变。
**验收**：一次调用建 3 张；B 依赖 A，A done 前 B 不启动；3 张都回同一父会话；
环被拒；第 2 张建单失败时返回第 1、3 张的 id 与失败原因；父会话不出现第 4 张票。

### 4.5 E. 父子控制面

**做什么**

- 父线程（发起会话）里的「子会话」区块：按 `groupId` 列子会话，显示
  `ticketId / title / runState / status / budget / spent / lastAction / profileName`；
  点一行打开 `task-<ticketId>`；行内「取消」「重试」。
- API：
  - `GET /api/v1/agent/orchestration?group=` 已有节点视图（`ts/apps/server/src/orchestration-api.ts:20-55`），
    补 `rootSessionId` / `profileName` / `childrenCount` 即可，不新造实体。
  - `GET /api/v1/tickets/:id` 已有 `children`（`ts/apps/server/src/delegation-mount.ts:257-262`），且票面 `groupId`
    已经随 `ticket` 返回；只需补 `profileName` / 组内索引，不新增实体。
  - 新增 `POST /api/v1/agent/orchestration/groups/:groupId/cancel`：按 `ticketsInGroup` 取全组，
    逐张走现有 `cancelTicketAction` / `cancellationOrder`（`ts/apps/server/src/delegation-actions.ts:126-190`）；
    有父子票的组仍先子后父；无父票的组只停同级。
    **不复用** `/tickets/groups/:groupId`：那条路是另一套按 `idempotencyKey` 的 fan-out 分组
    （`ts/apps/server/src/delegation-mount.ts:163-177`），语义不同，不能混名字。
  - 重试仍用 `POST /tickets/:id/retry`（`:194`），不做批量重试 v1。
- 权限：仍走主 app 的 `/api/v1/*` 鉴权；组取消是业务拒绝 400 带说明，鉴权失败仍 403 空体
  （`AGENTS.md:53`）。

**改动面**

| 层 | 改动 |
|---|---|
| 契约 | 编排观察 / 票详情响应补 `profileName` / `childrenCount`（纯增量）；不改 shared |
| 服务端 | `ts/apps/server/src/delegation-actions.ts` 组取消；`ts/apps/server/src/delegation-mount.ts` 组端点；`ts/apps/server/src/orchestration-api.ts` 字段 |
| 执行器 | 无（控制面只读票表与既有取消通道） |
| UI | 任务详情 / 会话页的子会话区块；组取消二次确认；预算条 |
| 文档 | 端点 2；接口文档 §6 开关 |

**成本**：3–5 人日（UI 占一半）。
**依赖**：D（groupId 有内容）；单票取消 / 重试复用现有。
**回滚**：`ORCH_CONTROL_PLANE=false` → 组端点 404、UI 隐藏；单票端点与现有编排不变。
**验收**：父会话看到 3 个子会话与预算；取消其中一个只停它；整组取消 3 个全停；
重试失败那张只重启它；预算超限的票显示 `budget_limited` 而不是「完成」。

### 4.6 F. 执行会话与展示会话合一

**落地进度（2026-12-12）**：先做风险最低的**切片 A**——host 运行时仍跑自己的库，任务会话页
只读投影 host 的真实执行 transcript（`TASK_SESSION_UNIFY=off|host-read`；当时默认 off）。
投影按 `messageId` 与展示镜像去重、按 `at` 合并；host 库 SQLite `read-only` 打开，
任何失败回退旧镜像。本切片**不改执行路径、不改任务会话写镜像、不迁移旧数据**。

**切片 B 本体第一步 2026-12-12 落地**：开关扩成 `TASK_SESSION_UNIFY=off|host-read|host-main`
（2026-12-12 起不设 = `host-main`），`host-main` 只让**单 task 新票**改在主 Harness 用 `task-<票号>` 执行
（展示会话 = 执行会话）；旧票（`session.json` 已存在）、多 task 票、`off` / `host-read`
继续旧 `host.sqlite`。主路径写 `Chats.byExternal` / `ChatKinds=task` /
`session.json store:"main"`，首次与续跑都整套 configure（任务提示词 / 工具面 /
工人扩展 / 票面模型与推理档 / cwd），按 `session.json.store` 续同一会话、不跨库猜 id。
见 `docs/变更记录/2026-12-12-单task新票主Harness.md`。

**B3b（镜像收敛 / 消息去重 / 执行会话防覆盖）2026-12-12 落地**：
`ensureTaskConversation` 通过 `session.json store:"main"` + 进程内执行标记判定执行会话，
不再 `configureTaskChat`（不清空工具面 / 不换回声提示词）；主 Harness 票跳过进度 / 汇报
文本镜像、`agent.message` 保留但不带 `model`、出站请求 / 答复不双写、
`appendTaskUserMessage` 不再预写 `pi.user`（只由 `resumeText` 提交一条）；
`host-transcript` 对 `store:"main"` 返回 `main_store`（投影不适用），旧 host 票投影不变；
直接对 `task-<票号>` 调 `POST /agent/chat` 返回 `400 task_conversation_read_only`，
任务页仍走既有 steer / `/tickets/:id/say` 通道。见
`docs/变更记录/2026-12-12-镜像收敛与去重.md`。**2026-12-12 用户拍板：`host-main` 默认启用，
跳过手工验收**（不设开关即生效；`TASK_SESSION_UNIFY=off` 显式回滚）。真实单 task host 票的
「跑票中回话 / 重启 / 插话 / 结束后返工」未做手工验收，见
`docs/变更记录/2026-12-12-进程内合一默认启用.md` 的已知边界。pool 读穿 Batch 2 已接展示、
external 合成 2026-12-12 已落地（见变更记录 `docs/变更记录/2026-12-12-外部运行时终态合成.md`）。

**pool 读穿 Batch 2（接展示）2026-12-12 落地**：`projectTaskTranscript` 按票的 `session.json`
store 分发 host / pool：host 票仍读 `host.sqlite`，pool 票在 `TASK_SESSION_POOL_READ` 开
（2026-12-12 起缺省 on，显式 off 回滚）时
只读 `pool-<n>.sqlite` 并与主库 `agent.message` 镜像合并；`store:"main"` 返回 `main_store`，
混合 / 外部 / 未知 store 整单回退旧镜像。合并侧全局按 `messageId` 去重、过滤入站
`request` / `answer` 镜像副本、把 `[来源]` 前缀归一化为总管来信并隐藏 `[续行]` / `[插话]`；
`/messages`（非分页、非 `sinceSeq`）与任务详情 `messages` 同一条投影，整体超时
`TASK_SESSION_POOL_READ_TIMEOUT_MS=1500`，只读 busyTimeout 1000ms。见
`docs/变更记录/2026-12-12-pool读穿接展示.md`。

**pool 读穿 Batch 3/4（开关矩阵 / 共存 / 故障注入 / 性能 / 真实旧票只读对照）2026-12-12 落地**：
`TASK_SESSION_UNIFY` × `TASK_SESSION_POOL_READ` 四组组合、host / pool 新旧 / 多 task /
external / unknown / main 共存路由、缺库 / schema 不兼容 / 删库 / WAL hot / 超时 /
部分缺失 / mixed store 故障回退全部有测试；真 Hono 端点有展示会话时故障一律 200 回旧镜像；
性能探针 220 条 transcript / 220 step，只读投影 p95 7.9ms、事件循环无 100ms 级停顿；
真实 `.data` 两张旧 pool 票只读对照通过（pool db/-wal 不变，report 消息最多一条，
`[续行]` / `[插话]` 不泄漏）。**2026-12-12 用户拍板默认启用**：Batch 3/4 已通过，池读失败
自动回退旧镜像，显式 `TASK_SESSION_POOL_READ=off` 回滚。已知边界：真实 supervisor 并发写 /
进程回收 / checkpoint 现场未压测，真实旧票只读对照只有 2 张。见
`docs/变更记录/2026-12-12-pool读穿默认启用.md`。external 合成 2026-12-12 已落地（见变更记录 `docs/变更记录/2026-12-12-外部运行时终态合成.md`）。

**做什么**

目标只有一句：**`task-<ticketId>` 就是该子会话的唯一地址，一份 transcript**。
按 runtime 分三批，先做风险最低的：

1. **host 先合**：host 运行时与宿主同进程，改为在**主 Harness** 里用外部 id
   `task-<ticketId>` 跑票（不再开 `.data/worker-host/host.sqlite`，`ts/apps/server/src/host-worker/host-worker.ts:304-322`）。
   这样展示会话 = 执行会话；`ts/apps/server/src/task-conversation.ts` 不再写镜像。风险（推断）：主库锁竞争 / 失败半径
   已经是整个服务进程（`ts/apps/server/src/host-worker/host-worker.ts:35-39`），不新增一类风险；若实测锁竞争明显，
   退回「host 读穿自己的库」作为降级。
2. **pool 读穿**：pool 仍用自己的库与会话（`ts/apps/server/src/pool/pool-main.ts:57`），但展示端点不再从主库合成，
   而是经 supervisor 增加一只读接口读 pool 的 conversation transcript；`task-<ticketId>` 只做
   地址与投影，不落第二份正文。风险：跨进程读延迟 / pool 重启后读不到；回落旧镜像一个版本。
3. **external 合成**：外部 CLI 没有宿主 transcript（`ts/apps/server/src/worker-control.ts:164`），只能由适配层
   在 `task-<ticketId>` 里合成消息：ACP 的 `agent_message_chunk` 聚合成 progress / report，
   一次性 CLI 只合成终态 report（见 G）。这是「一份可读 transcript」，不是「一份真实执行会话」，
   文档要如实写。
- **停止预建 echo 会话**：现在前端直派任务会先建 `task-<id>` 展示会话
  （`ts/apps/server/src/delegation-mount.ts:72` 的 `POST /agent/tasks`）；合一时它不再是「另一个会话」，要么由 runtime
  解析器按需创建，要么降为只读索引。`conversationReady` 一类响应的语义要跟着改，不能一边
  说「会话已就绪」一边又去 pool 读穿。
- 工作过程旁路日志（`.data/task-work/*.jsonl`，`ts/apps/server/src/task-work-log.ts:4-17`）保留：它是步骤视图，
  不是消息，不与 transcript 抢事实源。

**改动面**

| 层 | 改动 |
|---|---|
| 服务端 | `host-worker` 改用主 Harness / 或读穿；`pool` 增加 transcript 只读口；`task-conversation` 从「写入镜像」改为「按 runtime 解析」；`delegation-jobs.messagesOf` 解析链 |
| 执行器 | host（同进程合并）/ pool（读穿）/ external（合成）三档分别接线；不改执行语义 |
| 契约 | 不改 shared；`GET /agent/chat/:id/messages` 已经是通用回读 |
| UI | 任务线程不再区分「展示会话 / 执行会话」；消息去重仍按 `messageId` |
| 文档 | 系统架构 §4.9 / D37；2026-12-10 方案的「待做」项 |

**成本**：8–15 人日（host 3–5、pool 4–6、external 2–3，推断）。
**依赖**：D / E 的组视图可并行；技术上独立。
**回滚**：现行开关是 `TASK_SESSION_UNIFY=off|host-read|host-main`（不设 = `host-main`；
`off` = 回到旧镜像 / 旧执行路径）；pool 读穿由 `TASK_SESSION_POOL_READ` 单独开关
（2026-12-12 起缺省 on，显式 off 回滚）；
external 终态合成由 `EXTERNAL_REPORT_SYNTH` 单独回滚（缺省开）。回滚后旧镜像路径保留一个版本。
**验收**：同一 `task-<ticketId>` 打开后，看到的工具步骤 / 消息 / 最终汇报与执行端一致；
刷新 / 重启 / 续跑后仍是同一条；同一 `messageId` 不重复；不存在第二份「执行会话」入口。

### 4.7 G. 外部 CLI/ACP 的 receive/emit 消息桥

**落地进度（2026-12-12）**：只落了 **F 第 3 档的终态 emit**——外部 CLI / ACP / 自定义
一次性 CLI 的票终态合成一条 `report`（来源 `REPORT.md` / ACP 聚合文本 / 自定义 CLI
最终回答），走 `onAgentMessage` → `agent.message` → owner + task，`synthesized:true`，
settle 复用同 `messageId`；见 `docs/变更记录/2026-12-12-外部运行时终态合成.md`。
**ACP 中途 progress / 文本节流、receive 排队与 cancel+重发仍未做**。

**做什么**

- **emit**（工人 → 父会话）：
  - ACP：`agent_message_chunk` 目前只聚合为 REPORT 兜底（`ts/packages/chancellor/src/employee/acp/employee.ts:15-16`、`:502-509`）。
    改为聚合后按节流发 `progress` 消息（例如 ≥1 秒或 ≥200 字），终态发一条 `report`；
    工具调用仍走 `onStep` 工作步骤，不混进消息。
  - 一次性 CLI：只有终态文本 / `REPORT.md`，由适配层合成一条 `report` 消息；不伪造进度。
  - 统一走 `EmployeeTask.onAgentMessage`（`ts/packages/chancellor/src/employee/index.ts:81`）→ 宿主写 `agent.message`
    → `task-<ticketId>` 与父会话各一份投影。
- **receive**（父会话 → 工人）：
  - ACP：没有标准 in-turn steer（`docs/设计方案/2026-12-07-协议型工人（ACP）.md:39`）；
    运行中收到新消息 = 明确告诉调用方「当前轮进行中」，由上层选择排队到下一个空闲边界，
    或 `session/cancel` → 等 `cancelled` → 重发（这是 ACP 的既有能力）。
  - 一次性 CLI：没有注入口（`ts/apps/server/src/worker-control.ts:164`），只能等终态后重派；如实返回失败。
- 终态只算一次：有 `reply(report)` 就以它为准，没有才由适配层合成；不能两边都算
  （`AGENTS.md:33-34`）。

**改动面**

| 层 | 改动 |
|---|---|
| 契约 | 复用 `AgentMessage` / `agent_message` 帧，不改 shared |
| 执行器 | `ts/packages/chancellor/src/employee/acp/employee.ts` 文本聚合 / 节流 / `onAgentMessage`（终态合成已落 `chancellor/src/terminal-report.ts` + `finishRuns`，2026-12-12）；`EmployeeTask` 已有钩子 |
| 服务端 | 宿主把 `onAgentMessage` 路由到 `agent.message`（复用 2026-12-08 的写入缝）；`task-conversation` 投影 |
| UI | 消息行与池 / host 同形；ACP 中途消息不是工作块 |
| 文档 | 端点 3；ACP 方案的状态更新；系统架构执行器表 |

**成本**：5–8 人日（ACP 文本节流 + 一次性 CLI 合成 + 测试）。
**依赖**：F（一个地址一份 transcript）；ACP 已落地（`2026-12-07` P1）。
**回滚**：已落地的终态合成用 `EXTERNAL_REPORT_SYNTH=false` → 回到只由 settle 写一条汇报；
ACP 中途 progress 尚未实现，没有 `ACP_MESSAGE_STREAM` 开关。
**验收（当前已满足）**：终态只有一条 report；一次性 CLI 行为不变（消息条数不变）；
同一条最终文本不出现两次；合成标记可读。
**未满足（留 G）**：ACP 工人跑动中父会话出现 progress 行（不唤醒）。

## 5. 与硬约束 / 已登记边界的关系

### 5.1 逐条对照

| 边界 | 现文 | 本方案 | 是否翻案 |
|---|---|---|---|
| **任务就是会话** | `AGENTS.md:30-32` | 子代理 = 子会话；组是会话上的 `groupId` 字段；父 = 发起会话；不建 task 实体、不造独立完成状态机 | **不翻**；D 的「组」不是实体，只是关系 |
| **消息只有发与回** | `AGENTS.md:33-34` | 子票汇报回发起会话；组取消是控制面动作，不是消息；工人仍不能选收件人 | **不翻** |
| **提问不是等待状态** | `AGENTS.md:35-37` | 沿用 `reply(question)` / `escalate` = 发消息 + 结束本轮；profile 不新增等待态 | **不翻** |
| **工人身份化 / 建档** | `docs/基线文档/系统架构.md:1555`：用完即弃，复用走续链 | profile 是**一次派单模板**：不注册工人、不跨单复用、不建记忆 / 履历；续跑只读票面快照 | **部分翻案**（2026-12-11 用户拍板）：允许命名 profile；不做持久身份 / 记忆 / 履历，需在 1555 旁改写措辞 |
| **按人设 / 按任务 / 按项目选模型** | `docs/基线文档/系统架构.md:1554`：只拆规划 / 干活两条车道 | profile / 派单可指定模型与推理档，做成可复用模板并进新单快照 | **翻案**（2026-12-11 用户拍板）：需要把 1554 改写成「三条车道 + 新单快照」 |
| **会话级人设 / 工具名单** | `docs/基线文档/系统架构.md:1543`：副会话不涨人格、不提供会话级工具名单 | 派单 profile 可携带工具子集（只减不加，从固定 7 件里选）；仍不提供对已有会话切换工具面 | **翻案**（2026-12-11 用户拍板）：按单工具集允许；需在 1543 旁写明边界 |
| **per-partner 硬权限档** | `docs/基线文档/系统架构.md:1556`：闸门全局一套 | profile 的 `permission` 只对 CLI 生效；pool/host 用工具收窄，不拆闸门；全局权限档不变 | **不翻** |
| **工人层网状互聊** | `docs/基线文档/系统架构.md:1558` | 仍是星形：工人 ↔ 父会话；子票之间不直接发消息 | **不翻** |
| **离线信箱 / 已读回执** | `docs/设计方案/2026-12-08-Agent消息模型（双向消息）.md:49`；delivery 三态 | 仍只有 `queued/delivered/failed`，不引入 read / 离线队列 | **不翻** |
| **工作流 DSL / DAG 编辑器** | `docs/设计方案/2026-12-06-多智能体编排（父子票据与依赖调度）.md:103` | `delegate_batch` 只是**一次调用建会话**，不是工作流引擎；没有 DSL、没有可视化 DAG 编辑器 | **不翻** |
| **嵌套派活** | 调研结论（2026-12-11）：ZCode No nesting / Cindy `WORKER_CANNOT_NEST`；本仓实现上工人固定 7 件、无 `delegate`（`ts/packages/chancellor/src/work-task-profile.ts:24`） | v1 仍不嵌套：工人不能 `delegate_batch`；profile 也不能授予 `delegate`（工具集只有 7 件） | **不翻**；建议把这条补登记到 `docs/基线文档/系统架构.md` §7.1（当前表未单列，2026-12-11 核对） |
| **跨机分布式** | 设备矩阵已有，但不是本方案 | 不做组级跨机调度；子票仍按单票 `targetDevice` 走既有路径 | **不翻** |

### 5.2 需要用户拍板的事（2026-12-11 已定 / 待定）

**已定（用户 2026-12-11 拍板）**：
1. **profile 允许钉模型 / 推理档** —— 是。1554 改写为「三条车道 + 新单快照」。
2. **1543 的语义归属** —— 按翻案处理：派单 profile 可携带工具子集（只减不加），
   仍不提供对已有会话切换工具面。不按「副会话」边界排除。
3. **一次批量建几张** —— 上限 5（与现有 `delegate.tasks` 的 1–5 上限一致）；超过 5 张必须拆两次调用，双闸仍生效。
4. **执行 / 展示合一** —— 暂缓，不进近期实施；三期再评估。若将来做，按 host → pool → external 分档，每档独立回滚；不一次全合。

## 6. 实施分期

| 期 | 范围 | 退出条件 | 风险 |
|---|---|---|---|
| **一期：配置丰富（2–3 周）** | A + B + C；`delegate.profile`；设置页 profile 列表 / 编辑；新建任务可选 profile；任务详情显示 profile / 模型 | 只读 reviewer 可派；profile 钉模型 / 推理档生效；未知 profile 明确报错；旧 `delegate` 不传 profile 时逐字节不变 | 工具 schema 改描述 / 加参数打掉缓存前缀；pi-ai 推理档适配不确定；profile 解析器不要长成半成品 YAML |
| **二期：编排丰富（2–3 周）** | D + E；`delegate_batch`；父会话子会话区块；组取消；组预算展示 | 一次派 3 个带依赖；B 等 A；父会话收 3 份消息；整组取消全停；重试单张只重启它 | 并发成本 / 部分建单失败 / 双闸被绕过；父会话没有汇总轮，用户可能觉得「少一个总结」——用消息聚合解决，不造父票 |
| **三期：执行器统一（3–5 周）** | F（host → pool → external）+ G（ACP 中途消息） | 同一 `task-<id>` 看到真实 transcript；ACP 中途 progress 可见；一次性 CLI 行为不变 | host 主库锁竞争；pool 跨进程读延迟；external 只能合成，不能伪装真实 transcript；回滚必须按 runtime 分档 |

**依赖顺序**：A → B/C；A → D → E；F → G。F 可与 E 并行，但建议先让 D/E 把「组」跑通，
再动执行会话，避免同时改执行与展示两条链路。

## 7. 明确不做

- **工作流 DSL / DAG 编辑器**：`delegate_batch` 是一次建会话，不是工作流引擎；不做可视化编排、
  不做条件分支 / 循环 / 人工关卡 DSL。
- **工人持久身份 / 记忆 / 履历**：profile 是模板，不是工人；不建 `workers` 表、不做跨单复用、
  不做 per-profile 记忆。将来真出现「同一工人跨单复用」再按 1555 的翻案条件单独立项。
- **工人互聊 / 离线信箱 / 已读回执**：仍是父 ↔ 子星形；`AgentMessage` 只有三态 delivery。
- **嵌套派活**：工人工具面固定 7 件，不含 `delegate` / `delegate_batch`；不做 worker 再派 worker。
- **跨机分布式**：不做组级跨机编排；单票 `targetDevice` 维持现状。
- **Orca 式团队实体 / 队列管理 / 自动回收**：不建 `team` / `worker` 持久表，不做队列改写 / 撤回 /
  合并 / 调序六件套；这些在任务即会话模型里没有落点。
- **profile 热更新影响老单**：老单只读快照；改 profile 只影响下一张新单。
- **手机端**：不在本方案范围；契约保持纯增量，老客户端不崩。

## 8. 备选方案对比

| | 方案 1：渐进加能力（推荐） | 方案 2：执行/展示合一优先 | 方案 3：照抄 Cindy Orca 团队形态 |
|---|---|---|---|
| 顺序 | A+B+C → D+E → F+G | F 先做，A–E 后做 | 建 team / worker 持久表、队列、auto-bridge、per-worker 配置 |
| 优点 | 每期独立可回滚；一期就有用户可见的「丰富」；不碰执行会话与执行器进程 | 直接消除「两套 transcript」的根因；后续控制面天然简单 | 能力最全，最接近 Orca |
| 缺点 | 两套 transcript 保留到三期；展示 / 执行双写继续存在 | 风险最高、周期最长；一期看不到 profile / 批量；host 主库改动失败半径大 | 与「任务即会话」冲突（team/worker 实体）；与工人建档 / 网状互聊边界冲突；成本最大、回滚最难 |
| 回滚 | 每模块一行开关 | 按 runtime 分档，回滚复杂 | 几乎只能整体 revert |
| 结论 | **推荐**：先让用户「能用」，再收结构债 | 若用户最痛的是 transcript 分裂，选它；否则不作为第一优先 | **不推荐**：多团队 / 多用户才需要；本仓明确不做多租户 |

**推荐理由**：本仓的编排内核（依赖、双闸、预算、级联取消、汇总）已经不弱（§2.3），
真正的差距在「创建密度 + 配置粒度 + 控制面 + 一份 transcript」。前三件（A–E）不需要动执行会话与执行器进程，
可以最快把「极大地丰富」变成可演示的能力；F/G 是结构债，放在三期用独立开关收，
即使延期也不影响前两期收益。Orca 的 auto-bridge「报告一次、不发进度、不轮询」提示词纪律
（`docs/设计方案/2026-11-05-参考项目多agent机制调研（cindy四层与DS-Bot派活树）.md:99-114`）
可以借，但它的 team / worker 持久实体不借。

## 9. 验收（用户视角）

| 场景 | 操作 | 预期 |
|---|---|---|
| **只读 reviewer** | 建 `reviewer` profile（`tools:["read","reply"]`）；`delegate(project:"X", profile:"reviewer", body:"审查 X 并给结论")` | 工人只有读与回话工具；写 / 跑命令没有工具；父会话收到 review 消息；任务详情显示 `reviewer` |
| **一次派 3 个带依赖** | `delegate_batch({project:"X", children:[A, B(dependsOn:[0]), C]})` | 一次返回 3 个 ticketId；A / C 先跑，B 等 A done；3 份消息都回父会话；没有第 4 张父票 |
| **父线程取消一个** | 在父会话子会话区块点 B 的「取消」 | 只停 B；A / C 继续；B 的状态显示「已结束 / 作废」，不显示「完成」 |
| **整组取消** | 点组「取消全部」 | A / B / C 全停；已完成的票不回滚；未启动的票不再启动 |
| **自定义 profile 指定模型** | 建 `cheap-review` profile（模型 X + 高推理）；派单 | 任务详情显示模型 X / 高推理；用量记账走 X；主对话模型不变 |
| **续跑同一 profile** | 对已完成单再发一条消息 | 同一 `task-<id>` 会话续跑；工具 / 模型沿用快照；改 profile 文件不影响这张单 |
| **ACP 中途消息（三期）** | 派一个 ACP 工人跑长任务 | 跑动中出现 progress 行；终态只有一条 report；不唤醒的 progress 不触发父会话新一轮 |
| **旧行为回归** | 不传 profile 的 `delegate`；`ORCHESTRATION_ENABLED=false` | 与 2026-12-11 行为一致；编排字段不读、观察面板空态 |

**验收命令（落地时按 `docs/工作手册/README.md` §验证补）**：`pnpm typecheck`；相关单测（delegation / task-conversation /
orchestrate / worker-tools / pool-tools / acp）；至少一条 faux 真链路探针（一次 batch 3 子票 +
依赖 + 组取消）；真实模型只验「profile 模型 / 推理档实际生效」一项，不用它验编排正确性。

---

**2026-12-11 核对说明**：本文所有「现在」断言均按当日代码 / 基线文档核对；成本、工期、
pi-ai 推理档支持为推断，落地前需用探针证实（pool 读穿跨进程延迟已由 Batch 1 探针
14/14 证实，见 `docs/变更记录/2026-12-12-pool只读内核.md`）。与 `docs/基线文档/` 冲突处，
以基线文档为准，并按文首「下沉落点表」更新。
