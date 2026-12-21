# 工作手册

本文件收 `AGENTS.md` 里的低频流程：开工时、收尾时用到再读。常驻规矩以 `AGENTS.md` 为准，
两者冲突时以 `AGENTS.md` 与 `docs/基线文档/` 为准。

## 开工前

1. `README.md` —— 定位、现状表、已退役的东西。
2. `docs/基线文档/系统架构.md` —— 模块边界、关键决策 D1–D12、已知边界。
3. `docs/基线文档/接口文档.md` §7 —— 契约改动的顺序；§6 是环境变量表。
4. `docs/设计方案/2026-12-20-待办复核（现行挂账与待决事项）.md` —— **现行挂账与待决事项**；
   要动"未做 / 以后做"的活先看这里，别按已销账的旧盘点开工。
5. 动某块之前，先在 `git log` / `docs/变更记录/` / `docs/设计方案/` 里找**当初为什么这么做**。

## 并行派活与工作树

多张票落同一项目时，各票只在自己的 worktree 改，合并与收口由总管统一负责；同一文件被多单同时改的冲突也归总管合并时处理。
规矩见 `AGENTS.md` §并行派活与工作树。

## 验证

**提交自动守一道**：`git commit` 触发本地 pre-commit 钩子跑契约形状快照（守"契约只有一份"），
红了提交失败、`--no-verify` 可跳过。它是本地钩子、不是 CI，只守契约这一道，**不替代**下面的按需验证。

改了就补跑对应那条（命令都在 `ts/` 下；没跑的如实说）：

- 任意 TS → `pnpm typecheck`
- 内核语义 → `pnpm probe`（根入口；跑 durable + thinking 两条）
- 正确性（真服务 + 真 HTTP）→ `pnpm --filter @lifediary/server probe --suite=http`；旧命令 `pnpm --filter @lifediary/server http` 等价。看全部 suite：`pnpm --filter @lifediary/server probe --list`
- 效果（真模型）→ 先 `pnpm --filter @lifediary/server bench --suite=memory-recall --dry-run`；真跑 `pnpm --filter @lifediary/server bench --suite=memory-recall --conditions=v2 --runs=3`
- 记忆效果基准 3.5 → `pnpm --filter @lifediary/server bench --suite=memory-bench50 [--dry-run]`（检索层 63 题，默认零模型调用）；`pnpm --filter @lifediary/server bench --suite=memory-bench50-answer --conditions=inject --runs=1 --seed=1 --out=<临时目录>`（生成层抽 20 题，真模型，key 仅经 env `LLM_API_KEY` 传入）
- 界面 → `pnpm --filter @lifediary/server ui`（需 Chrome + `AGENT_TOKEN`）
- 供应商 / 记忆四层 / 任务与手机 → `... providers` / `pnpm memtest` / `... tasks`·`... phone`
- 全套单测 → `pnpm --filter @lifediary/server test`

可用 bench suite：`memory-recall` / `memory-mcp` / `memory-catalog-ab` / `compaction-summary` / `qa-answer` / `tool-select` / `chat-vs-responses` / `coding-tasks` / `memory-bench50`（检索层 63 题，默认不调模型）/ `memory-bench50-answer`（生成层抽 20 题，需真模型）。

资产目录：正确性在 `ts/apps/server/tests/probes/`，效果在 `ts/apps/server/tests/bench/`，资产索引 `ts/apps/server/tests/matrix.json`。

探针都是"真起服务 + 真 HTTP"，不是 mock 单测；改了对应链路要重跑并**看输出**，不要只看 exit code。

**已知红（2026-12-06）**：`arch-guard.test.ts` 的「send_to_agent 在只读档应放行」随并行会话在途改动暂红，不是测试体系重构引入。

## 三层准入标准（2026-12-20 提炼）

分层判据与后缀见 `docs/设计方案/2026-12-06-测试体系重构与效果测试扩充.md` §2（`*.test.*` / `*.probe.ts` / `*.bench.ts` 三分法）。
准入从仓内现有实践提炼，不另立口径：

| 层 | 资产位置 / 后缀 | 什么时候写这一层 | 准入（能合入 / 能算数） | 跑法 |
|---|---|---|---|---|
| 单测层 | 被测文件旁 `src/**/*.test.ts`（web 纯函数 `src/**/*.test.mjs`）；`tsx --test` | 不起服务、不碰网络、判分确定性 | 新行为 / 缺陷修复带回归断言；改契约同步快照（pre-commit 守）；不读真 `.data`、不调真模型；进 `package.json` 的 `test` 清单；`pnpm typecheck` + 相关单测绿 | `pnpm --filter @lifediary/server test` / `pnpm memtest` |
| 探针层 | `ts/apps/server/tests/probes/<域>/*.probe.ts`（中继：`ts/apps/relay/tests/probes/`）；真进程 + 真 HTTP + 临时 DB | 需要真起服务 / 真 HTTP / 临时 DB，但判分仍是确定性的 | 注册进 `ts/apps/server/package.json` 的探针入口（`probe --list` 可见）；确定性断言、非 0 退出；临时 DB / 目录隔离，不落 `.data`；改了对应链路要重跑并**看输出**，不只看 exit code | `pnpm --filter @lifediary/server probe --suite=<name>`（`--list` 看全量） |
| 效果层 | `ts/apps/server/tests/bench/suites/*.bench.ts` + `cases/<suite>/v1.json` + `graders/` + `runners/` | 需要真模型（或固定合成夹具）+ 外置评测集 + 可重复 / 可 diff 报告 | 题目与判分只进 JSON + grader（不在 suite 里硬编码）；声明 `conditions`，跑 `--runs` / `--seed`（多次才算结论）；先 `--dry-run` 再跑；结论写清 n、模型、单次 / 多次、判分口径、噪声——单次、单模型、合成任务不冒充通用结论；不读 live `.data`（`memory-bench50` 用全合成夹具） | `pnpm --filter @lifediary/server bench --suite=<name> [--dry-run]` |

当前效果基准（2026-12-20，`bench --list` 共 10 套；满足路径 1.5「效果基准 2 套以上」）：
`memory-bench50`（记忆检索 63 题，零模型调用）、`memory-bench50-answer`（生成层抽 20 题，真模型）、
`memory-recall`（20 题，不调模型）、`memory-mcp`（53 题，不调模型）、`memory-catalog-ab`（20 题，真模型）、
`compaction-summary`（27 题，真模型）、`qa-answer`（30 题，真模型）、`chat-vs-responses`（20 题，真模型）、
`tool-select`（20 题，真模型）、`coding-tasks`（5 题，真模型 / `pool` 等价代理）。

## 完成标准

范围已实现；契约与文档一致；`AGENTS.md` 的硬约束没被绕过；相关文档已回写（契约改 `接口文档.md`，
落地记 `变更记录/`）；跑过适合本次改动的验证。说明里写清**做了什么、验了什么、还有哪些不确定**。

## 刻意不写的

- **文件行数硬上限。** 按职责拆，不按行数拆（`agent.ts` 该按"Harness / 会话 / 闸门 / 派活"拆，
  不是按 500 行砍）。要拆单独立方案。
- **会变的清单。** 工具数量、端点表、env 表、包内文件列表都放基线文档，`AGENTS.md` 只留规矩。
