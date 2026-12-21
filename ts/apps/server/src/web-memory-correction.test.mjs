import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * 记忆页「已作废 / 恢复」静态护栏（2026-12-20 纠错闭环）。
 *
 * 页面模块依赖 DOM，这里只做源码级接线断言：避免改名 / 漏接线导致按钮静默失效；
 * 行为由 memory-api.test.ts 与 memory selftest 守。
 */
const items = readFileSync(new URL("../web/memory-items.js", import.meta.url), "utf8");
const page = readFileSync(new URL("../web/memory-page.js", import.meta.url), "utf8");

test("记忆页已作废列表：拉 superseded=1、渲染恢复按钮、调 POST /restore", () => {
	assert.match(items, /superseded=1&limit=100/, "loadMemoryVoid 应拉作废列表");
	assert.match(items, /data-mem-restore=/, "作废行应渲染恢复按钮");
	assert.match(items, /\/api\/v1\/agent\/memory\/\$\{encodeURIComponent\(id\)\}\/restore/, "恢复应走 restore 端点");
	assert.match(items, /async function restoreMemoryItem\(/, "应有 restoreMemoryItem");
	assert.match(items, /async function loadMemoryVoid\(/, "应有 loadMemoryVoid");
	assert.match(items, /loadMemoryVoid, memoryItemMarkupA/, "memory-items 应导出 loadMemoryVoid");
	assert.match(items, /restoreMemoryItem, runMemoryConsolidateA/, "memory-items 应导出 restoreMemoryItem");
});

test("记忆页：已作废折叠块与事件接线齐全", () => {
	assert.match(page, /id="mem-a-void"/, "应有已作废折叠块");
	assert.match(page, /id="mem-a-void-list"/, "应有已作废列表容器");
	assert.match(page, /loadMemoryVoid\(gen\)/, "首屏 / 切范围应加载作废列表");
	assert.match(page, /\[data-mem-restore\]/, "应委托恢复按钮点击");
	assert.match(page, /restoreMemoryItem\(/, "点击应调 restoreMemoryItem");
});
