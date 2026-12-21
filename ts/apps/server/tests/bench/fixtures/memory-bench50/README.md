# fixtures/memory-bench50/ — 记忆效果基准合成夹具

> 2026-12-20 阶段 3.5 记忆效果基准用固定输入（`seed-v1.json`，120 条合成记忆）。
> **不含任何用户真实数据**，也不读取 `.data/memory.db`；id 为确定性的合成 uuid，`label` 仅用于排查。

## 形状

`seed-v1.json`：

- `fixtureVersion: 1`，`suite: "memory-bench50"`，`now` 固定为 `2026-12-04T18:25:42.026Z`（与 `memory-recall` 的 `PINNED_NOW` 同口径）。
- `records[]`：`{label, id, kind, scope, content, importance, veracity, source, createdAt, validUntil, expiresAt, archivedAt, supersededBy}`。
  - 62 条核心记录：global 25、`project:星港` 16、`project:北岸` 6、`session:101` 8、`session:102` 4、`session:103` 3；
  - 58 条合成噪声：global 40、项目 8、会话 10；
  - 核心记录覆盖该忘的：8 条 superseded、6 条 archived、6 条过 `validUntil` 的临时记录。

## 使用方

- `suites/memory-bench50.bench.ts`（检索层，63 题，不调模型）与
  `suites/memory-bench50-answer.bench.ts`（生成层抽 20 题）在 `setup` 时把本文件灌进
  runner 给的临时 workDir SQLite；每个 case 复制独立副本，写回不污染基准库。
- 改夹具内容时请同步升 `fixtureVersion` / 数据集版本并重跑基准；不要写真实对话内容进来。
