# cases/ — 外置评测集

每个 suite 一份，文件名带数据集版本：`cases/<suite>/v1.json`。
形状见 `docs/设计方案/2026-12-06-测试体系重构与效果测试扩充.md` §3.1；
题目只进 JSON，判分逻辑在 `../graders/`，执行在 `../runners/`。

当前 10 个数据集（2026-12-06 P0.2 实装 + qa-answer + chat-vs-responses + tool-select + coding-tasks；2026-12-20 阶段3.5 新增 memory-bench50 两套）：

| suite | 文件 | 题数 | 条件 | 判分 |
|---|---|---|---|---|
| memory-recall | `memory-recall/v1.json` | 20 | `v2` / `legacy` / `v2-no-boost` / `legacy-no-boost` / `v2+boost/decay0` / `legacy+boost/decay0` / `v2-no-boost/decay0` / `legacy-no-boost/decay0` | `rank`（Hit@5，报告另派生 hit16） |
| memory-mcp | `memory-mcp/v1.json` | 53 | `fixture` | `keyword` / `exact` |
| memory-catalog-ab | `memory-catalog-ab/v1.json` | 20 | `A` / `B` | `rank` |
| compaction-summary | `compaction-summary/v1.json` | 27 | `A` / `C` / `C+L` | `regex`（`patterns` 全 AND；`anyOf` 外层 OR、内层 AND） |
| qa-answer | `qa-answer/v1.json` | 30 | `none` / `light` / `light+catalog` | `keyword`（关键事实命中率 ≥ 0.67） |
| chat-vs-responses | `chat-vs-responses/v1.json` | 20 | `chat` / `responses` | `regex`（`patterns=["\\S"]`，只判非空） |
| tool-select | `tool-select/v1.json` | 20 | `direct` / `mcp` | `exact`（比对模型第一个 tool_call 名；mcp 条件去前缀） |
| coding-tasks | `coding-tasks/v1.json` | 5 | `pool` / `cli-claude` / `cli-codex` | `exact`（外部验收脚本 exit 0 → `pass`） |
| memory-bench50 | `memory-bench50/v1.json` | 63 | `inject` / `recall-gate` | `rank`（40 正例 Hit@5）+ `absent`（23 负例：不得进前 5 / 无关须空） |
| memory-bench50-answer | `memory-bench50-answer/v1.json` | 20 | `inject` | `keyword`（12 正例）+ `regex`（8 负例） |

纪律：

- 一个 case 只写一个 `grader` 名（exact / regex / rank / keyword / absent），runner 遇到未知名字直接报错。
- `id` 在数据集内唯一；改题就升 `datasetVersion`，旧版本保留以便跨轮次 diff。
- `memory-catalog-ab/v1.json` 与 `memory-recall/v1.json` 是同一 20 条问题的镜像；改题时两份一起改。
- `memory-bench50-answer/v1.json` 抽自 `memory-bench50/v1.json` 的 20 个同 id case（输入 `question` 是对应场景的自然问句，负例判分按回答文本改写）；改检索集时一起核对。
- 判分不达标的 case 只记 `passed=false`；数据集/基础设施坏了才中止整批。
