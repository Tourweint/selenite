import assert from "node:assert/strict";
import { test } from "node:test";
import { checklistHtml } from "../web/tasks-model.js";

/**
 * 任务详情「验收项 / 核对项」（2026-12-12）：
 * delegate.steps 是父给的可核对动作与验收项，不是执行步骤；
 * 详情页只逐条列出，不再按 passed 任务数推算"第几步"（假进度）。
 */

test("验收项区块：没有 steps / 全是空串时整块不渲染", () => {
	assert.equal(checklistHtml(undefined), "");
	assert.equal(checklistHtml([]), "");
	assert.equal(checklistHtml(["", "   "]), "");
});

test("验收项区块：逐条列出内容与条数，不出现步骤进度", () => {
	const html = checklistHtml(["读 src/a.ts", "验：npm test 全绿"]);
	assert.ok(html.includes("验收项 / 核对项"));
	assert.ok(html.includes("2 项"));
	assert.ok(html.includes("读 src/a.ts"));
	assert.ok(html.includes("验：npm test 全绿"));
	assert.ok(!html.includes("现在到哪一步"));
	assert.ok(!/第\s*\d+\s*\/\s*\d+\s*步/.test(html));
});

test("验收项区块：条目按文本转义", () => {
	const html = checklistHtml(['<img src=x onerror="alert(1)">']);
	assert.ok(html.includes("&lt;img src=x"));
	assert.ok(!html.includes("<img"));
});
