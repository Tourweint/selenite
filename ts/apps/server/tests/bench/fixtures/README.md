# fixtures/ — 效果测试固定输入

放 MCP stdio fixture、query 缓存、历史结果归档（`archive/`，按需创建）。
历史结果只读保留，用于跨轮次对比；新报告写 `../results/`（已 gitignore）。

当前状态（2026-12-06 P0.2 核对）：

- 2026-12-06 P0.2 时本目录仅保留本 README；2026-12-20 阶段3.5 新增 `memory-bench50/seed-v1.json`（120 条全合成记忆夹具，运行时灌进临时 SQLite，不读真实 `.data`）。
- MCP stdio fixture 仍在 `apps/server/scripts/fixtures/memory-bank-fixture.mjs`：
  探针与单测共用同一文件，`memory-mcp` suite 直接引用该路径，不复制。
- 历史结果（`memory-effect-bench-20261205*.json`、`memory-mcp-bench-20261205.json`、
  `memory-catalog-ab-result-20261205.json` 等）仍在 `apps/server/scripts/fixtures/`，只读保留。
- fixture 不入报告、不参与判分，只作为 suite 的输入或离线缓存。
