# 抽出 `@lifediary/agent` 聚合与 `@lifediary/tools` 纯底座（2026-12-06）

- 方案：`docs/设计方案/2026-12-05-服务端拆包与包边界.md` §6.5（agent 与 partners 是同一聚合）
- 提交：`4ee3ddb`（主体）+ `07d6d53`（第二步 15 个根文件 + 补齐 core 纯模块）
- 验证：`tsc` 0 错；`pnpm test` **2,011/2,011**；`pnpm -r typecheck` 八个包全 Done。

## 搬了什么

| 目标 | 内容 |
|---|---|
| `ts/packages/agent` | 97 个非测试文件 + 33 个测试：`agent/` 目录、`partner-*` / `group-*` / `projects*` / `user-profile`、`goal-*` / `autonomy-*` / `unattended`、`chat-*` / `compaction-*` / `context-*`、`constraint-ledger` / `loop-guard`、`turn-*` / `session-model`、`ask-user*` / `user-input`、`memory-{inject,injected,score,proactive,prune}` / `persona-*`、`tool-index` / `tool-visibility`、`chat-retry`、`delegation-vocab`、`agent-delegation-port` |
| `ts/packages/tools` | 7 个无领域依赖的纯模块：`tool-capability` / `approval-policy` / `tool-result` / `tool-projection` / `tool-groups` / `tool-pool` / `tool-usage` |

server/src 顶层非测试文件从 226 → **125**。

## 5 个端口（装配层注入）

`AgentApprovalPort` / `AgentMemoryBankPort` / `AgentToolsPort` / `AgentSchedulerPort` / `AgentDelegationPort`，
写法照 `partner-agent-port.ts`：消费侧声明接口 + `set/get`，未注入抛清晰错误。

**一条设计教训**：`storageTablesEnabled` 只是读 `STORAGE_SQLITE_TABLES` 的纯 env 判断，**不能挂端口**——
挂上去等于"没有装配层就跑不了单测"。纯 env / 纯常量的读取一律留在本地，端口只放真正需要注入的行为。
（这一条在收尾阶段导致过一批测试红，修回来才绿。）

## 方向

- `server` 侧 delegation 改为从 `@lifediary/agent` 取 `delegation-vocab` 与 `agent-delegation-port`（delegation 在 agent 之上，方向允许）。
- `agent` 依赖 `core / llm / memory / skills / tools` + `chancellor` 子路径；`tools` 只依赖 `shared`（如有）。
- `arch-guard` 白名单同步。

## 未做

- `tools.ts`（2,047 行 `createTools`）与 `index.ts`（4,239 行）的收口还没做——见
  `docs/设计方案/2026-12-06-工具面拆分（registry与领域handler）.md`，那是 C / D 批。
- `apps/server/package.json` 的 `tests/` 脚本段同时带着另一会话的在途改动，无法按行拆分，随本提交一并落。
- **一次提交失误（已修）**：`4ee3ddb` 漏 stage 了 `packages/core` 的三个新纯模块（`approval-types` / `reminder-types` /
  `memory-extract-mode`）与 `core/src/index.ts`、`world-state.ts`，导致那个提交单独检出不可编译；`07d6d53` 已补齐。
  教训：提交前 `git status --short` 要按**新增的包目录**逐个确认，不能只 stage 主目标包。
