# suites/ — 效果测试 suite

每个文件 `<name>.bench.ts`，默认导出一个 `BenchSuite`（接口见 `../runners/types.ts`）。
CLI 按 `--suite=<name>` 动态 import 本目录同名文件，所以**文件名 = suite 名**。

当前 10 个 suite（2026-12-06 P0.2 实装 + qa-answer + chat-vs-responses + tool-select + coding-tasks；2026-12-20 阶段3.5 新增 memory-bench50 两套）：

| suite | 条件 | 题数 | 说明 |
|---|---|---|---|
| `memory-recall` | `v2` / `legacy` / `v2-no-boost` / `legacy-no-boost` / `v2+boost/decay0` / `legacy+boost/decay0` / `v2-no-boost/decay0` / `legacy-no-boost/decay0` | 20 | 只读 `.data/memory.db` 快照召回，不调模型 |
| `memory-mcp` | `fixture` | 53 | MCP stdio fixture，不调真模型 |
| `memory-catalog-ab` | `A` / `B` | 20 | 目录注入 prompt 变体 A/B，真模型改写 query |
| `compaction-summary` | `A` / `C` / `C+L` | 27 | 压缩后问答，真模型 |
| `qa-answer` | `none` / `light` / `light+catalog` | 30 | 记忆注入对回答质量的影响，真模型；light 走真实 `buildContext` |
| `chat-vs-responses` | `chat` / `responses` | 20 | Chat Completions vs 原生 Responses 的延迟/SSE 体积/token 对照，真模型；开跑前做协议探测 |
| `tool-select` | `direct` / `mcp` | 20 | 同一批 20 个产品工具直注册 vs MCP 命名+精简描述的选工具准确率/token/延迟，真模型；只选不执行 |
| `coding-tasks` | `pool` / `cli-claude` / `cli-codex` | 5 | 编码任务对照；`pool` 是产品网关 + 最小 tool loop 的**等价代理**，不是产品池链路 |
| `memory-bench50` | `inject` / `recall-gate` | 63 | 阶段3.5 记忆效果基准检索层：全合成夹具，单会话/跨会话/该忘的/无关/噪声，不调模型 |
| `memory-bench50-answer` | `inject` | 20 | 阶段3.5 生成层抽样：真模型只答 20 题，注入走真实 `buildContext`；需模型配置 |

跑法（在 `ts/` 下）：

```bash
pnpm --filter @lifediary/server bench --list
pnpm --filter @lifediary/server bench --suite=memory-recall --dry-run
pnpm --filter @lifediary/server bench --suite=memory-bench50            # 默认零模型调用
pnpm --filter @lifediary/server bench --suite=memory-bench50-answer --conditions=inject  # 真模型抽 20 题
pnpm --filter @lifediary/server bench --suite=compaction-summary --conditions=A --case=deploy-q1 --runs=1
```

旧命令别名仍在：`memory-effect`（memory-recall）、`memory-mcp`、`memory-catalog-ab`、
`compaction-effect`（compaction-summary）。

suite 只负责 `setup` / `runCase` / `teardown`；环境变量、runs、seed、并发、超时、
报告全部由 runner 统一（方案 §3.3），不要在 suite 里自己起 batch 或写结果文件。
