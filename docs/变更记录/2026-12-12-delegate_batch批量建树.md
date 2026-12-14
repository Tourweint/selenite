# 2026-12-12 delegate_batch 批量建树（子智能体二期 D）

## 背景

二期 D 的目标是「一次调用建 1–5 个独立子会话，带依赖，父 = 发起会话」。
与现有的 `delegate.tasks` 必须严格分开：

- `delegate.tasks` = **一张票内部拆步骤**（票内 1 起 `seq` / `dependsOn`，只有一个 worker）；
- `delegate_batch` = **多个独立子会话**（每个 child 一张票、一个执行器、一份汇报）。

设计口径见 `docs/设计方案/2026-12-11-子智能体建设（AgentProfile与父子编排）.md`
§4.3.5 / §4.4 / §5 / §6 二期。UI（父会话组视图 / 组取消 / 重试 / 预算展示）不在本批。

## 落地内容

### 1. 新工具 `delegate_batch`

独立工具（不是把 `delegate` 撑成第二个 schema），注册在工具列表**末位**
（`tool_search` 之后），既有工具顺序逐字不变。

```
delegate_batch({
  project, batchRequestId?, group?, profile?, tools?, model?, reasoning?, budget?,
  children: [{
    title, body, profile?, tools?, model?, reasoning?,
    dependsOn?: number[], writes, done_when, isolation?, budget?
  }]
})
```

- `children` 1–5；超过 5 必须拆两次调用（与 `delegate.tasks` 的上限一致）。
- `children` **不提供 `tasks` / `steps`**：父只决定派几个、每个的目标 / 验收 / 写集 / 依赖；
  子会话自己 `write_plan`。内部为每个 child 生成一个单任务（`title/body/done_when/writes`），
  用于 chancellor 的写集 / 验收口径，但没有「票内多步骤」语义。
- `profile` / `tools` / `model` / `reasoning` 是批级默认，child 覆盖；`tools` 与 profile
  同时给时取**交集**（只减不加，沿用 AgentProfile 纪律）。`tools` 也支持不配 profile 的
  纯按单子集（快照名 `inline`）。
- `budget` 批级为底、child 逐字段覆盖；`isolation` 仅 child 级。

### 2. 建单与依赖

- **父 = 发起会话**：不建合成父票、不设 `parentTicketId`；所有子票共享一次生成的
  `groupId`（uuid；`group` 可指定，补批时沿用），`originConversationId` 由
  `startDelegation` 按调用方会话落盘。
- 先**全量校验**（项目 / 1–5 上限 / 索引越界 / 环 / profile / 模型 / 推理档 / 权限收窄 /
  isolation），任何一项不合法都在建第一张票之前返回。
- 环检测复用 `orchestrate.ts` 的 `cycleIfCreate`：`[{dependsOn:[1]},{dependsOn:[0]}]`
  能直接拒绝；只是向前引用（`[1]` 而 1 无依赖）但未成环时，按「只能依赖更小索引」拒绝。
- 逐个 child 走现有 `startDelegation`，profile / 模型 / 工具子集的快照纪律与 `delegate`
  相同（只对新单生效）。`dependsOn` 索引在建单前映射成前序 child 的 ticketId。
- 双闸 / 预算 / 依赖释放 / 汇报唤醒全部沿用现有编排内核（`groupId` + `dependsOn` +
  `onTicketTerminal`），批量不绕过闸门；超限排队。

### 3. 幂等

- `batchRequestId + index` 作为每个 child 的 `requestId`（`batch:<id>:<index>`），
  沿用 `delegation_receipts` 的 `begin/accept/markFailed`。
- 同一次 batch 重试返回原 ticketId，不重复建单；组号优先从已受理子票的票面 `groupId`
  恢复，显式 `group` 与恢复值不一致时返回 `group_mismatch`。
- 不传 `batchRequestId` = 服务端每次生成新批号，重试会重复建（这是有意的：没有幂等键就
  没有幂等承诺）。重试须保持 children 顺序不变（索引是幂等键的一部分）。

### 4. 部分失败

- 已建 ticketId 照常返回，**不静默回滚**。
- 依赖失败索引的子票**不建票**，响应里标 `blocked`（`reason:"dependency_failed"`）；
  不把它们挂在永远不会 done 的依赖上。
- 返回形状：

```json
{
  "groupId": "uuid",
  "batchRequestId": "…",
  "tickets": [{ "index": 0, "ticketId": "t-…", "messageId": "…", "status": "created" }],
  "failed": [{ "index": 1, "status": "failed", "error": "dispatch_failed", "message": "…" }],
  "blocked": [{ "index": 2, "status": "blocked", "dependsOn": [1], "reason": "dependency_failed", "message": "…" }]
}
```

有失败 / 阻塞时工具结果标 `isError: true`、`error:"partial_failure"`，但已建单号仍在
`data` 里；重试的 `status` 为 `"reused"`。

### 5. 开关与闸门

- `DELEGATE_BATCH=false/0/off` → 工具不注册（已有票照跑）。默认开。
- `ORCHESTRATION_ENABLED=false` → 工具即使注册也返回 `orchestration_disabled`；
  不静默丢掉 `dependsOn`（否则子票永远不启动）。
- 进 `WRITE_TOOLS` + `DEFAULT_CRITICAL_TOOLS`，能力声明 `destructive: true` /
  `needsApproval: "critical"`（与 `delegate` 同档）；`AGENT_TOOL_POLICY=read-only` 一律拦。
- 批量工具固定后台执行：`DELEGATION_ASYNC=false` 只影响是否把本轮 abortSignal 挂到子票上，
  不把工具变成同步等待（否则 5 个子会话会串行跑完才返回）。

### 6. 顺手改名（缓存前缀资产）

`delegate` 工具描述 / 参数描述里的「命名工人模板」统一改为「命名工人配置」
（两处字符串），与 2026-12-12 界面口径对齐。属于工具描述变更，与新增工具同批。

## 缓存前缀影响（必须看）

- 新增 `delegate_batch` 工具 + 注册在末位：模型看到的工具清单多一项，**上游 prompt cache
  前缀失效一次**。
- `delegate` 工具描述两处措辞改动：同样打掉 `delegate` 所在前缀段。
- 这是本批有意支付的成本；注册顺序快照已同步到 `tool-schema-guard.test.ts`。

## 改动文件

| 文件 | 改动 |
|---|---|
| `ts/apps/server/src/delegation-batch-tools.ts` | 新增：`delegate_batch` 工厂、schema、全量校验、依赖索引 / 环检测、幂等建单、部分失败语义、`DELEGATE_BATCH` 开关 |
| `ts/apps/server/src/tools.ts` | 注册新工具（末位），保持既有顺序 |
| `ts/apps/server/src/delegation-tools.ts` | `delegate` 描述两处「命名工人模板」→「命名工人配置」 |
| `ts/packages/tools/src/approval-policy.ts` | `WRITE_TOOLS` / `DEFAULT_CRITICAL_TOOLS` 加 `delegate_batch` |
| `ts/packages/tools/src/tool-capability.ts` | 能力声明加 `delegate_batch`（destructive + critical） |
| `ts/packages/tools/src/tool-groups.ts` | 工具页分组 `delegate_batch` → 「派活与任务」（不落「其他」） |
| `ts/apps/server/src/tool-schema-guard.test.ts` | 注册顺序快照加 `delegate_batch`；显式打开开关 |
| `ts/apps/server/src/arch-guard.test.ts` | 注册全集测试显式打开开关，避免开发机 env 干扰 |
| `ts/apps/server/src/delegation-batch.test.ts` | 新增 13 条测试 |
| `ts/apps/server/package.json` | 全量 `test` 脚本纳入新测试文件 |
| `ts/packages/skills/skills/delegate.md` | 增加「批量建子会话（delegate_batch）」一节 |
| `docs/基线文档/接口-端点3-模型任务与供应商.md` | §2.9.3 增加工具契约 / 幂等 / 部分失败 / 开关 |
| `docs/基线文档/系统架构.md` | §4.9 第 4 条补二期 D 口径 |
| `docs/基线文档/接口文档.md` | env 表加 `DELEGATE_BATCH`；高危缺省清单补 `delegate_batch` |
| `docs/基线文档/接口-存储工具与配对.md` | 工具数 55→56、声明 61→62，补条件注册条目 |
| `docs/基线文档/接口-端点2-杂项日记与项目.md` / `接口-端点7-权限技能与开关.md` | 高危缺省清单补 `delegate_batch` |
| `docs/设计方案/2026-12-11-子智能体建设（AgentProfile与父子编排）.md` | 状态行补「二期 D 已落地」 |

## 验证

- `cd ts && pnpm typecheck`：通过。
- 新增 `src/delegation-batch.test.ts`：13/13 通过（上限、索引映射、环 / 向前引用 /
  越界、部分失败、幂等重试、父 = 发起会话、children 无 tasks/steps、闸门、开关、
  编排总闸、profile / tools 交集、未知 profile）。
- 相关既有测试合并实跑（含新增文件）**336/336 通过**：`delegation*`（delegation / receipts / profile /
  steps / project-memory / api / actions / archive-filter / runtime）、`orchestrate`、
  chancellor 全部 9 个测试文件、tool schema / capability / approval / arch guard、
  tool policy / projection / pool、prompt discipline / tool result / executor picker、
  worker profiles / model selection / executor config / partner delegation。

## 明确不做 / 未验证

- 不做 UI：父会话组视图、组取消、组重试、组预算展示（二期 E，下一批）。
- 不做组级汇总轮：子票各自汇报回父会话（同一时刻多张结算由既有 2 秒防抖合并唤醒）。
- 不做跨批 `dependsOn`：索引只认本次 children；跨批补入同一 `groupId` 可以，但依赖要拆到一次调用里。
- **真派单未验证**：本批单测用假 run 验证服务端建单语义；真实 chancellor 起 worker、
  真模型执行、真实依赖释放（A done 后 B 启动）留给联调 / 探针。
- 已知边界：依赖失败索引的子票不建票（只在响应里 `blocked`），因此任务中心不会出现
  一张永远 blocked 的占位票——这是刻意的，避免"挂在永远不会 done 的依赖上"。
- 已知边界：批量不覆盖 `lastTicketByConversation`（那是 `delegate resume` 的"上一张单"）。
  批量后要跟进某个子会话，请用 `threadId` 指定它的 ticketId，不要指望 `resume:true` 随机挑一个 child。
