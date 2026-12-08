# Agent 消息模型 P2-B（执事递话 · escalation 问答 · 汇报收件人，2026-12-08）

- 状态：**已落地，未提交**；方案见 `docs/设计方案/2026-12-08-Agent消息模型（双向消息）.md` §5/§7。
- 范围：只改 agent / server 侧。web、手机仓、`pool/*`（P2-A 并行）、shared 其他字段均未动；
  执事间回复仍是一跳（D21），escalation 状态机、限流、等待与答复投递逻辑均未改。

## 改了什么

| 文件 | 改动 |
|---|---|
| `ts/packages/agent/src/delegation-vocab.ts` | `DelegationReport` 增可选 `agent?: AgentMessage`（完整消息）；`DelegationEvent.delegate` 增可选 `messagePath?: boolean` |
| `ts/apps/server/src/delegation-start-delegation.ts` | settle 的入站汇报 `to` 按 `kick.sender` 定：执事派单方 → `{kind:"partner",id,name}`，否则总管；`reportWithDelivery.agent = inbound`。所有 delegate 帧在 `AGENT_MESSAGE_ENABLED` 开时带 `messagePath:true`（accepted 帧没有 messageId 也能抑制旧 chip） |
| `ts/packages/agent/src/agent/lifecycle-thinking.ts` | `reportAgentMessageOf(report)` 优先 `report.agent`（`to` / `createdAt` 原样）；旧调用只有 `messageId` 时退回 P1 的 to=总管组装。函数导出供单测 |
| `ts/packages/agent/src/partner-relay.ts` | 新增 `relayThreadIdOf`（`partner:<两端 id 排序>`）、`relayAgentMessageOf`、`relayDeliveryEntryOf`：两开关都开时生成 `agent.message` 条目（direction=in，from/to=执事，messageKind=request，body=relayDisplayText 剥出的原话）；否则回 `relay.message` / `pi.user` |
| `ts/packages/agent/src/agent/lifecycle-harness.ts` | `deliverPartnerRelay` 改用 `relayDeliveryEntryOf`；模型侧 `content` 仍是 `relayBody()`（含 `[relay hop=1][来自…]`），不新增回复工具、beforeTool 摘除不变 |
| `ts/apps/server/src/escalation.ts` | `register` 末尾投影 question（worker→owner，owner 会话 in / 任务专线 out）；`answerEscalation` 末尾投影 answer（owner→worker，owner 会话 out / 任务专线 in，同一 messageId）。owner=派活会话所属执事（`canonicalPartnerIdOfSession` + partner store），拿不到就总管。表结构与限流/等待/投递未改 |
| `ts/packages/shared/src/index.ts` | 仅一处纯增量：delegate ChatEvent 增可选 `messagePath?: boolean` |
| `ts/packages/agent/src/agent/session-stream.ts` | delegate 帧透传 `messagePath` |

## 关键口径

- **partner 汇报收件人**：`kick.sender.kind === "partner"` 时 `to` 是该执事；定时任务 / 自主轮 /
  主人直派仍是 `to=chief`。可见总管补投用同一封消息、不改 `to`（在总管聊天里是一条通知）。
- **执事递话线程号**：`partner:` + 两端执事 id 升序拼接，不用会话 id（会话重建不漂移）。
- **回滚**：`AGENT_MESSAGE_ENABLED=false` / `0` / `off` → 递话回 `relay.message`、escalation 不投影、
  delegate 帧不带 `messagePath` / `messageId`；`PARTNER_RELAY_ENVELOPE=false` → 递话回 `pi.user`
  （新消息路径要求两个开关都开）。已产生的 `agent.message` 仍按新样式回读。
- **一跳边界**：本批只做"形状 / 界面同形"，不新增执事回复工具，不放开递话触发轮的
  `send_to_agent` 摘除；A→B 仍然最多一跳，回话由 B 自己新起。

## 验证（2026-12-08 实跑）

- `cd ts && pnpm typecheck` → 通过（无输出）。
- 目标测试（partner-relay / escalation / delegation / chief-chat-report）：
  `tests 77 / pass 77 / fail 0`。
- 邻近回归（arch-guard / delegation-wake / task-conversation / agent-message /
  transcript-page / shared snapshot / delegation-actions / delegation-api / delegation-messages）：
  `tests 117 / pass 117 / fail 0`。
- 新增用例：递话新路径 from/to/threadId/body 纯原话与两档回滚；escalation question/answer
  两端方向与同一 messageId、无执事链接回落总管；执事派单方汇报 `to=partner` 且 delegate 帧
  全带 `messagePath`；可见总管补投同一 messageId；`report.agent` 优先与旧调用回退。

## 明确未做 / 已知边界

- 不做历史回填；旧 `relay.message` / 旧文本前缀仍按 P0 的读取兼容处理。
- 不做 `send_message` / `reply` 工具合并（方案 §6 的后续批次）。
- 基线文档已同步：`接口-端点1`（`agent_message` / `agent` / `author.kind`）、`接口-端点3`（`delegate` 消息化字段、`reply`、`messages.messageId`）、`接口文档` §6（`AGENT_MESSAGE_ENABLED`）、`系统架构`（模块表 / D21 / D22 / D36 / 七件工具面）。

## 2026-12-08 收尾：递话探针修复与复跑

- **探针修复（测试资产，不改产品语义）**：`tests/probes/relay-phone/partner-relay.probe.ts`
  - 隔离服务加 `AGENT_TOOL_POOL_PATH`，写 `{"deferred":[]}`（全部常驻）。原因：`send_to_agent`
    2026-11-26 起在默认按需池里，faux 模型直接调它会被判 `tool_unavailable`；探针验的是递话链路，
    不是按需池。
  - ④ 的「已递」计数从 `startsWith("已递给")` 改为 `includes("已递给")`：工具结果 2026-11-16 起
    是统一 JSON 信封，旧断言按纯文本前缀数必然为 0。
- **产品修正**：`send_to_agent` 的单号分支只在 target 以 `t-` 开头时进入。此前任意未知名字
  都会去试 worker 插话，把「查无此人」误报成「插话没递出去」；现在未知执事名回到
  `target_not_found` + 候选列表。单号插话能力不变。
- **复跑结果**：`partner-relay` 探针 **全部 PASS**（①送达/作者/notice、②忙时排队、③防乒乓、
  ④单轮 3 条上限、⑤不存在/重名、⑥回滚）。`escalation` 探针退出码 0。
- **`task` 探针 2 项既有红**（`通用聊天仍有人格` / `通用聊天带 L1 技能索引`）：与本批改动文件
  无关（本批只动 pool/task-profile/worker-prompt 与消息链路；通用聊天走 lifecycle 注入），
  按"既有红如实登记"处理，未改。
