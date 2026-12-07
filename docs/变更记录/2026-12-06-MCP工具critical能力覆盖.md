# MCP 工具 critical 能力覆盖（`criticalTools`）（2026-12-06）

## 改了什么

1. **MCP 配置新增 `criticalTools`**（`ts/apps/server/src/mcp-config.ts`）
   - `McpServerConfig` 新增可选字段 `criticalTools?: string[]`（归一化后恒为数组，缺省 `[]`）；
     `McpConfigViewServer` 新增 `criticalTools: string[]`。
   - 语义：列出的**原工具名**在 `appendTools` / `access` 的能力映射之上再覆盖一次——
     命中后按 critical 对待。与 `appendTools` 同形，只影响能力映射、不参与工具过滤，
     **不要求**出现在 `includeTools` 里。
   - 校验：字符串数组、去重、拒绝空字符串；单项沿用 `maxIncludeToolChars`（256），
     条数上限新增 `MCP_LIMITS.maxCriticalTools = 64`。
   - `mcpConfigSignature()`、`serverToRaw()`、`maskedConfigView()`、`cloneServer()` 都带字段；
     旧配置缺省即 `[]`，无需迁移。改它会让 `restartPending` 翻 true（能力覆盖是装配期属性）。
2. **能力映射**（`ts/apps/server/src/mcp-tools.ts`）
   - `capabilityForMcpTool()` 在 `appendTools` 判断之前/之上先判 `criticalTools`，命中返回
     `readOnly:false / destructive:true / sideEffectScope:"external" / riskLevel:"critical" /
     needsApproval:"critical" / concurrentSafe:true`。
   - `destructive:true` 与内置 critical 写工具（`persona_edit` / `user_profile_write` /
     `memory_delete` / `mcp_add` 等）同档；`needsApproval:"critical"` 就是
     `approval-policy.ts` 里 `critical` 的语义（`ask-critical` 也问），不是新造判定。
3. **类型**（`ts/apps/server/src/tool-capability.ts`）
   - `ToolRiskLevel` 增加 `"critical"`。这是本次唯一一处点名文件之外的改动：
     `riskLevel:"critical"` 无法用原 `"low" | "medium" | "high"` 表达，且该字段**只供人读**，
     不参与任何判定（文件头与字段注释都这么写），运行时零行为变化。
4. **配置面**（`ts/apps/server/src/mcp-api.ts`）
   - `GET/PUT /api/v1/agent/mcp` 的 server 条目带 `criticalTools`（缺省 `[]`），设置页回填 /
     原样保存不丢字段；非法条目补空数组。
5. **运行态配置**（`ts/apps/server/.data/mcp.json`，不入库）
   - `memory_lab` 新增 `"criticalTools": ["apply_proposal"]`；现有字段与顺序未动。
6. **测试**
   - `mcp-config.test.ts`：缺省 `[]`、去重、拒绝空串、不要求与 `includeTools` 一致、
     64 项通过 / 65 项报错、GET 视图 + 写回保留。
   - `mcp-tools.test.ts`：`criticalTools` 覆盖 `appendTools`（同 server 的 `recall` 仍只读、
     `note` 仍按 append）；不在 `appendTools` 里也生效。
   - `mcp-capability.test.ts`：命中后只读档 / no-shell 档拦，`ask-critical` / `ask-all` 问，
     `none` 不问。

## 为什么

`memory_lab` 新增的 `apply_proposal` 会**真正写记忆库**（`repair_agent.apply()`），不是低不可撤销性的
追加行。此前它只能挂在 `appendTools` 里，能力固定为 `destructive:false / needsApproval:"never"`：
只读档虽然已经拦（`isMcpMutatingTool`），但 `ask-critical` / `ask-all` 都不会为它弹审批。
`criticalTools` 把"这台 server 里个别工具必须按高危问"做成 per-tool 配置，不用把整台
`access:"read"` server 升成 `write`。

## 当前 `approvalLevel:"none"` 下的行为（重要）

`.data/policy.json` 现在是 `approvalLevel:"none"`（审计日期 2026-12-06）。这个值下**不会弹审批**：

- 判定函数：`ts/apps/server/src/approval-policy.ts` 的 `needsApproval()`
  （`approval-policy.ts:237-255`）只在 `approvalLevel === "ask-all"` / `"ask-critical"` 时返回
  `{ kind: "ask" }`，其余一律 `{ kind: "allow" }`；`critical` 能力只决定"这两个档位下会不会被问"，
  不改变 `none` 的语义。
- 调用点：`ts/apps/server/src/agent/lifecycle-harness.ts:1157`
  `verdict = needsApproval(policy, call.name, readOnly)`；`block` 判定在前
  （`readOnlyBlockReason`，1137-1144），`ask` 才落审批 pending。无人值守轮次另有
  `unattendedAllow`（1161）把 `ask` 降成 `allow`，但只对 `AGENT_UNATTENDED` 开启的会话生效。

因此当前 `apply_proposal` 的"显式批准"依赖 **memory-lab 侧 `user_confirmation` 参数 + 提示词纪律**：
memory-lab 的 `apply_proposal` 要求 `user_confirmation` 至少 2 字且声明"必须是用户批准的原话"
（`D:/Projects/projects/memory-lab/service/mcp_server.py:170-186`、`service/tools.py:596-608`），
但它只校验长度，拦不住模型编一句。**要硬审批（人真的点一次）需把 `approvalLevel` 切到
`ask-critical`**（或 `ask-all`）；切档只改 `.data/policy.json` / 设置页，不动代码，下一轮生效。

## 回滚

- 删掉 `.data/mcp.json` 里 `memory_lab.criticalTools`（或整个字段），重启服务：
  `apply_proposal` 回到 `appendTools` 行为（非只读、非破坏、免审批）。
- 代码侧字段是可选、缺省 `[]`，不配即与本次改动前一致；不需要 env 开关。
- `.data/policy.json` 未动（仍是 `approvalLevel:"none"`）。

## 刻意不做

- 不改 `WRITE_TOOLS`（`criticalTools` 只活在运行时能力覆盖层，静态表双向等值断言不受影响）。
- 本批不改工具注册顺序、工具描述、schema——不改 `.data/mcp.json` 的 `includeTools` / `appendTools`
  （`mcp_add` 的 schema 补充见文末）。
- 不改 memory-lab 仓库。
- **`mcp_add` 未同步 `criticalTools` 参数**（`settings-tools.ts` 的 `MCP_FIELDS` 不含该字段）：
  用 `mcp_add` 整体替换同名 server 会把 `criticalTools` 丢掉。本条在本批按点名文件范围未动；
  **同日已在文末「补充」落地**（加字段 + schema + 描述）。
- 设置页表单未加 `criticalTools` 输入（先由配置文件维护；GET/PUT 已能原样往返）。

## prompt cache 影响

本批（`mcp-config.ts` / `mcp-tools.ts`）无工具描述 / schema / 注册顺序变化，不产生新的前缀差异；
`.data/mcp.json` 改动需重启装配，重启后工具面与改动前一致（只多了一条能力声明）。
`mcp_add` 的 schema 变化见文末「补充」。

## 验证（2026-12-06）

```text
cd ts
pnpm typecheck                    # EXIT=0

cd ts/apps/server
pnpm exec tsx --test --test-force-exit src/mcp-config.test.ts src/mcp-tools.test.ts src/mcp-capability.test.ts src/mcp-api.test.ts
# tests 44 / pass 44 / fail 0
pnpm exec tsx --test --test-force-exit src/tool-capability.test.ts src/approval-policy.test.ts
# tests 20 / pass 20 / fail 0（riskLevel 类型扩字面量后双向等值断言仍成立）
```

另用仓库解析器直接读实际 `.data/mcp.json`：`invalid=[]`，
`memory_lab.criticalTools=["apply_proposal"]`，`maskedConfigView()` 与 `mcpPayload()` 的
server 条目同样返回该值。未跑全量 `pnpm test`、未做真 memory-lab 调用链路验证
（需重启服务 + 人在场）。

## 补充（2026-12-06）：`mcp_add` 支持 `criticalTools`

**改了什么**

- `ts/apps/server/src/settings-tools.ts`：`MCP_FIELDS` 加入 `"criticalTools"`；`mcp_add` 的
  参数 schema 新增可选 `criticalTools: string[]`（元素 string；描述：命中后标为破坏性 + critical，
  审批档为 `ask-critical` / `ask-all` 时会询问）。其它参数、默认值、`mcp_add` 的 upsert /
  整体替换行为、工具描述与注册顺序均未动。
- 校验不另写：`mcp_add` 仍把显式给的字段交给 `validateMcpServerEntry` → `validateStringArray`，
  口径与 `mcp-config.ts` 一致——字符串数组、去重、拒绝空串、单项 ≤256 字符、最多 64 项；
  写盘仍经 `writeMcpConfig` 全量校验 + `serverToRaw()`。
- 文档：`docs/接入手册/外部记忆库接入（两个文件）.md` 的 server JSON 示例与字段说明、
  `docs/基线文档/系统架构.md` 的 memory_lab 字段清单与 §4.8 权限段都补了 `criticalTools`
  一行 / 一段；示例与清单的 `includeTools` 同步加上 `apply_proposal`（`includeTools` 非空时
  它是挂载白名单，否则 `criticalTools` 里列了也不会真正挂上）。
- 行为边界：`mcp_add` 仍是**整体替换**——调用时不传 `criticalTools` 就按缺省 `[]` 落盘，
  与原有「整体替换」语义一致；要保留 / 设置高危名单必须在参数里显式给出。

**测试**

- `settings-tools.test.ts` 的 `mcp_add` 用例新增：`criticalTools: ["apply_proposal",
  "apply_proposal"]` 透传后落盘为 `["apply_proposal"]`（去重）；空串与 65 项均回
  `bad_request`，message 带字段名。

**prompt cache 影响**

- `mcp_add` 的 parameters 多一个 `criticalTools` 字段：schema 是 tools 前缀的一部分，
  升级后第一次请求会打掉一次上游 prompt cache；工具描述与注册顺序未动，
  7 件管理工具仍按 `executor_scan → executor_add → executor_remove → mcp_list → mcp_add →
  mcp_remove → mcp_test` 注册。

**验证（2026-12-06）**

```text
cd ts
pnpm typecheck                    # EXIT=0

cd ts/apps/server
pnpm exec tsx --test --test-force-exit src/settings-tools.test.ts src/mcp-config.test.ts
# tests 22 / pass 22 / fail 0
```
