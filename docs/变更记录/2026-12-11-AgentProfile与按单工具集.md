# AgentProfile（一期）：命名工人模板与按单工具子集

- **日期**：2026-12-11
- **方案**：`docs/设计方案/2026-12-11-子智能体建设（AgentProfile与父子编排）.md` §4.1 A + §4.2 B（一期只做 A 的人设与工具部分、B 的工具子集；C 模型 / 推理档不在本批）
- **状态**：已落地（TS 单测 + typecheck 通过；真派单未跑）

## 做了什么

### A. 命名 AgentProfile

- 新增 `.data/worker-profiles/<name>.md`（`WORKER_PROFILES_DIR` 可覆盖）。文件名 = profile 名；
  frontmatter + 正文，只复用 `memory-frontmatter.ts` 的有限语法（单行 key + 块标量），不引入完整 YAML。
- 字段：`name`（可省；写了必须与文件名一致）、`description`、`system`（单行且像路径时读文件，
  否则当内联人设）、`tools`（固定 7 件子集）、`permission`（`read|edit|full`，只对 CLI 生效）。
  正文作为人设补充，拼在 `system` 之后。
- 解析失败明确报错，不静默回退：
  - 未知 profile → `unknown_profile` + 候选名单；
  - 非法工具名 / 不支持 YAML 列表 / `tools:` 留空 / 人设超 8192 字节 → `invalid_profile`；
  - frontmatter `name` 与文件名不一致 / 大小写同名文件 → `profile_conflict`。
- 只允许 `read/write/edit/bash/write_plan/escalate/reply` 七件；`delegate` / `delegate_batch`
  不能授予。
- 单次派单快照：解析结果（name / description / persona / tools / permission）落
  `ticket.options.workerProfile`；续跑 / 崩溃恢复只读快照，不重读 profile 文件。改 profile
  只影响下一张新单。
- 不注册工人、不建表、不做跨单复用 / profile 记忆 / 履历。

文件示例：

```md
---
name: reviewer
description: 只读审查：只给结论，不改文件
system: 你是严格的只读审查员，先读再判，指出证据与风险。
tools: read, reply
permission: read
---
不猜实现意图；缺证据时明确说“没验证”。
```

零能力模板写 `tools: []`；全开省略 `tools` 一行。

### B. 按单工具集（只减不加）

- `delegate` 末尾追加可选 `profile`（顶层与 `execution.profile` 两处，顶层优先）；
  只对新单解析；`resume` / `threadId` 续跑忽略本参数并记一行日志。
- `delegate` + `targetDevice` 同时带 `profile` → `profile_remote_unsupported`（模板文件在发起机，
  远端不一定有），不静默忽略。
- 工具过滤最终形态（`run-ticket` 每票现算）：
  `最终 = profile.tools ∩ 全局四件勾选 ∩ 七件硬白名单`；
  `write_plan / escalate / reply` 协议三件恒开，任何一层都摘不掉。
  全局关掉的工具，profile 写回来也不生效。
- 只读写法：`tools: ["read","reply"]` 或 `tools: ["read"]`——`bash` 能写文件，
  只读必须同时去掉 `write/edit/bash`。
- 外部 CLI：`profile.tools` 映射到权限档（`bash`→full；`write`/`edit`→edit；只读→read），
  再与 `profile.permission`、执行器全局默认取更窄的一档；执行器没有对应权限档时
  服务端 `runtime.log` 记一行并忽略，不假装生效。
- pool / host：人设正文追加在全局人设之后（`task-profile` 新增 `profile_persona` 段）；
  外部 CLI 的 TASK.md 一期仍只用全局人设（按方案 §4.1 v1 范围）。

### C. 只读 profile 的结算兜底（2026-12-12 补）

- 只在**票面带 `workerProfile`** 且磁盘没有 `REPORT.md` 时生效：用工人最后一条
  `reply(report)` 的正文作为结算输入，走与 `REPORT.md` 相同的 `parseWorkerReport`
  status / summary / artifacts 判定与汇报路径，不要求文件存在。
- 优先级：`REPORT.md` 存在 → 始终以文件为准（即使文件解析失败也按原路径报错，不回退消息）；
  没有文件但有可解析的 `reply(report)` → 用消息；两者都没有 / 消息里没有 JSON status →
  仍按 `REPORT.md 缺失` 失败。
- `reply(report)` 正文支持两种写法：带 ```json 代码块（与 REPORT.md 同口径），或正文整段
  就是一个 JSON 对象。没有 status 不默认 ready。
- 不改 `reply` 工具契约、不改 `AgentMessage` schema、不加端点；消息捕获只在 chancellor
  `dispatchTask` 的 `onAgentMessage` 外层包一层，原回调照常调用。
- 旧单行为不变：无 `workerProfile` 的票即使收到 `reply(report)` 也不启用兜底。
  `AGENT_PROFILE=false` 只阻止新单生成快照；已存在的 profile 票仍按快照跑完（含兜底）。

### 回滚

- `AGENT_PROFILE=false/0/off`（缺省开）：`delegate` **新单**忽略 `profile`，回到全局人设 +
  固定 7 件；已存在的票仍按 `ticket.options.workerProfile` 快照跑完。
- 回滚只影响新单，不修改老单票面，也不需要迁移。

## 改动文件

| 文件 | 改动 |
|---|---|
| `ts/apps/server/src/worker-profiles.ts` | 新增：目录扫描 / frontmatter 解析 / 校验 / 快照 / 开关 |
| `ts/apps/server/src/worker-profiles.test.ts` | 新增：合法 / 未知 / 非法工具 / 空 tools / 冲突 / YAML 拒绝 / system 文件 / 回滚开关 |
| `ts/apps/server/src/delegation-tools.ts` | `delegate` schema 末尾加 `profile`（含 `execution.profile`，描述末尾追加一句）；解析、远程拒绝、续跑忽略、快照传给 `startDelegation` |
| `ts/apps/server/src/delegation-delegation-kickoff.ts` | `DelegationKickoff.workerProfile?: WorkerProfileSnapshot` |
| `ts/apps/server/src/delegation-start-delegation.ts` | 新单把快照交给 chancellor；外部 CLI 权限映射；续跑不覆盖 |
| `ts/apps/server/src/delegation-profile.test.ts` | 新增：新单带快照 / 续跑不带 / CLI 权限映射 / pool 不写 permission / 票面落盘 / 只读消息兜底 / 文件优先 / 两者皆无失败 / 旧单不变 |
| `ts/packages/chancellor/src/types.ts` | 新增 `WorkerProfileSnapshot`；`TicketOptions.workerProfile`、`ChancellorRequest.workerProfile` |
| `ts/packages/chancellor/src/index.ts` | 只按 7 件白名单收敛并落 `ticket.options.workerProfile` |
| `ts/packages/chancellor/src/dispatch.ts` | 票面快照 → `EmployeeTask.profilePersona` / `profileTools`（续跑不重读文件）；只读 profile 的 `reply(report)` 结算兜底 |
| `ts/packages/chancellor/src/employee/index.ts` | `EmployeeTask` 新增两个可选字段 |
| `ts/packages/chancellor/src/employee/pool.ts` / `host.ts` | 把模板人设 / 工具子集随 `/run` 下发 |
| `ts/packages/chancellor/src/work-task-profile.ts` | 新增 `PROTOCOL_TOOL_NAMES` / `workerToolAllowed()`（纯函数，只减不加） |
| `ts/packages/chancellor/src/work-task-profile.test.ts` | 工具过滤四条测试：旧行为 / 子集 / 只减不加 / 白名单外拒绝 |
| `ts/apps/server/src/pool/run-queue.ts` / `pool-server.ts` | `profileTools` / `profilePersona` 传输字段与形状校验 |
| `ts/apps/server/src/pool/run-ticket.ts` | 工具注册改用 `workerToolAllowed`；人设传入 `buildTaskProfile` |
| `ts/apps/server/src/pool/task-profile.ts` | 新增 `profile_persona` 段，排在全局人设之后 |
| `ts/apps/server/src/pool/pool-employee-resume.test.ts` | 无 profile 不加新键；有 profile 时原样下发、全局上限单独一层 |
| `ts/apps/server/package.json` | 测试清单加入两个新测试文件 |
| `docs/基线文档/接口-端点3-模型任务与供应商.md` | §2.9.3 补 `profile` 参数与错误码 |
| `docs/基线文档/接口文档.md` | env 表新增 `AGENT_PROFILE` / `WORKER_PROFILES_DIR` |
| `docs/基线文档/系统架构.md` | §7.1 的 1543 / 1554 / 1555 三行按翻案改写 |
| `docs/设计方案/2026-12-11-子智能体建设（AgentProfile与父子编排）.md` | 状态改为“一期 A+B 已落地” |

## 缓存前缀资产影响

- 工具注册顺序不变（`tool-schema-guard` 全绿）。
- `delegate` 描述只在**末尾追加一句**，参数只在**表尾追加 `profile`**（`execution` 对象尾部加同名字段）。
  这仍会改变 delegate 这段工具 schema 的前缀，属有意变更；没有重排既有参数 / 描述。
- 新增 `profile_persona` 段只在模板有正文时出现，无 profile 的单提示词逐字节不变。

## 口径差异与未做

- 用户 2026-12-11 口径：`write_plan/escalate/reply` **恒开**。本实现按此执行；方案 §4.2
  “显式列表 = 精确集合（不强制补协议三件）”在本期不采用（协议通道不可摘）。
- 传输上没有改 `run.tools` 的旧语义（全局四件取消名单的补集 + 协议三件），而是新增
  `profileTools` 单独下发，在池里再取交集。这样无 profile 的 `/run` 载荷逐字节不变。
- **未做 / 已知限制**：
  - 模型 / 推理档（C 第二步）；
  - `delegate_batch` / 父子控制面（二期）；
  - profile 的 API / UI（列表 / 编辑 / 新建任务选模板 / 任务详情显示模板名）——本批只落票面快照；
  - 外部 CLI 的 TASK.md 人设正文（按方案 v1 仍用全局人设）；
  - 只读 profile 的 `reply(report)` 正文需要自带 `status/summary/artifacts` 的 JSON
    （代码块或整段 JSON）；纯散文没有结论字段时仍按缺失失败，不猜 `ready`。
- 真派单（起池 / host / 外部 CLI）未跑；本批验证为 typecheck + 单测。

## 验证

- `cd ts && pnpm typecheck`：通过。
- 单测（本批新增 + 相关既有）：324 项通过 / 0 失败（delegation / pool / host / worker 工具面 /
  chancellor 工具过滤 / 结算兜底 / tool-schema-guard / arch-guard 合计）。
  覆盖：profile 解析、delegate 不传 profile 旧形状、快照落盘、续跑不带、
  工具子集过滤（只减不加 / 全局优先 / 协议恒开）、外部 CLI 权限映射、回滚开关、
  只读 profile 无文件时用 reply(report) 结算、文件优先、两者皆无仍失败、无 profile 旧单不变。
