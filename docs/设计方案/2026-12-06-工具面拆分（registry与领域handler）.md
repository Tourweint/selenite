# 工具面拆分：registry 与领域 handler 分家（2026-12-06）

- 状态：**已落地（2026-12-07 C 批，dd3b7d7）**。落地记录：`docs/变更记录/2026-12-07-工具面拆分C批.md`。
- 下沉落点：模块表与机制 → `docs/基线文档/系统架构.md`（tools.ts 条目）；冲突以长期文档为准。
- 一句话：把 `tools.ts` 里**一个 2,047 行的 `createTools(deps)`** 拆成「纯注册表 + 各领域各自的 handler 工厂」，
  **工具名、schema、描述、注册顺序一字不变**。
- 明确不做：改工具行为、改描述、改顺序、改按需名单。

## 1. 现状（2026-12-06 实测）

| 文件 | 行数 | 说明 |
|---|---|---|
| `apps/server/src/tools.ts` | 2,720 | `createTools(deps)` 一个函数约占 `672–2719`（≈2,047 行），16 个 handler 内联 |
| `tool-policy.ts` / `tool-pool.ts` / `tool-index.ts` | 1,057 / ~300 / ~250 | 策略、按需名单、索引段——**已经是纯模块** |
| `tool-capability` / `tool-projection` / `tool-visibility` / `tool-groups` / `tool-result` / `tool-usage` | 合计 ~1,500 | 能力声明、投影、可见性、分组、结果契约、用量——**也是纯的** |
| `query-tools` / `file-tools` / `admin-tools` / `maintenance-tools` / `persona-tools` / `settings-tools` | 合计 ~4,900 | 已经是独立的 handler 工厂（`createXxxTools()`） |
| `mcp-tools` | ~700 | MCP 工具面，命名 `mcp__server__tool` |

结论：**拆法在仓库里已经有先例**——六个 handler 工厂就是模板。真正要做的是把 `tools.ts` 里剩下的 16 个内联 handler 按同一形状搬出去。

## 2. 目标形态

```
@lifediary/tools（新包）
  registry.ts     createTools(deps) 只剩「按固定顺序拼 handler 列表」
  policy.ts       WRITE_TOOLS / 审批策略（原 approval-policy 的写工具清单）
  capability.ts   能力声明
  projection.ts   菜单投影
  visibility.ts   会话级可见性
  usage.ts        用量账
  pool.ts/index.ts/groups.ts/result.ts
  （不含任何领域 handler）

各领域包自己带 handler 工厂：
  @lifediary/agent       createMemoryTools / createSessionTools / createGoalTools …
  @lifediary/delegation  createDelegationTools（delegate / task_control / bgjob_*）
  @lifediary/partners    createPartnerTools（partner_manage / group_manage / partner_skill_write）
  @lifediary/scheduler   createRoutineTools（routine_manage / set_reminder …）
  @lifediary/memory      （已有 memory 四层；工具面仍在 agent 侧，见讲义 01 的取舍）

apps/server/src/index.ts 装配：按「固定顺序」把各工厂的返回数组拼起来，注册一次
```

## 3. 三条不能破的约束

1. **顺序是缓存前缀资产**：`modelTools` 的数组顺序变一次，上游 prompt cache 全废。装配按显式数组写死，
   **不按包的导出顺序、不按字母序**。
2. **描述与 schema 一字不改**：包括中文标点、空行、`deferred` 标记。
3. **按需名单不动**：`DEFAULT_DEFERRED_TOOL_NAMES` 9 件照旧；`tool_search` 仍是唯一入口。

验收靠已有守卫：`tool-schema-guard`（工具 schema 快照）+ 现有 `arch-guard`。

## 4. 分批

| 批 | 内容 | 验收 |
|---|---|---|
| C1 | 建 `@lifediary/tools`，把**纯模块**（policy/pool/index/groups/result/capability/projection/visibility/usage）搬进去；`tools.ts` 改为从包里 import | 搬迁纯 rename；`tc` 0 错；工具 schema 快照不变 |
| C2 | 按领域搬 handler，**一次一个域**：delegation → partners → scheduler → agent 内部（memory/session/goal）→ admin/maintenance/persona/settings | 每搬一个域，`tool-schema-guard` 快照必须**逐字节不变**；顺序对照表人工核一次 |
| C3 | `tools.ts` 只剩装配（目标 ≤400 行）；`createTools` 拆成 `createTools(order, deps)` 的显式拼接 | `tools.ts` ≤400 行；全量测试绿 |
| C4 | `index.ts` 里的工具装配块移进 `@lifediary/api`（与 D 批合并做） | 路由与装配分离 |

## 5. 顺序对照表（C2 每个域搬完都要核）

装配顺序以**当前注册顺序**为唯一真源：搬之前先导出一份 `[name, description, schema 摘要]` 的 JSON 快照，
搬完再导出一次，逐字节 diff。**有差异就回退**，不允许"差不多"。

## 6. 风险

- 某个 handler 依赖 `agent/session` 或 `partners` 的内部状态 → 说明它不是"纯 handler"，要么跟着领域包走，要么补端口（按讲义 01 §7 的判据）。
- 工具数量增长后装配数组会变长 → 仍保持显式数组（不做自动扫描），避免顺序漂移。
- 工具面与缓存的关系是"看不见但到处生效"的，所以 C 批的验收只看快照，不看主观判断。
