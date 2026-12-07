# results/ — 效果测试报告（不入库）

`pnpm --filter @lifediary/server bench --suite=X` 默认把报告写到这里，文件名
`<suite>-<gitSha短>-<condition>-<时戳>.json`（见 `../runners/report.ts`）。
本目录除本 README 外已被 `ts/.gitignore` 忽略：

```text
apps/server/tests/bench/results/*
!apps/server/tests/bench/results/README.md
```

报告 `perCase` 带 `textPreview`（答案原文前 800 字，无文本输出时为 null），
完整长文不落报告，控制体积。

需要长期对比的结果移到 `../fixtures/archive/` 再提交；提交前先看报告里
`metrics.hit5` / `metrics.p50` / `metrics.promptTokens` 是否可以跨轮次直接比较
（条件、seed、模型必须一致，方案 §3.4）。
