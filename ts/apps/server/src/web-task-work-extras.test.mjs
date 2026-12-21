import assert from "node:assert/strict";
import { test } from "node:test";
import { workExtrasHtml } from "../web/task-work-extras.js";

/**
 * 任务终态附加（2026-12-15 从执行抽屉迁入；2026-12-16 移除产物目录）：
 * 失败原因只在 failed / needs_you(error) 显示；正常票返回空串，不再出现产物区块与复制按钮。
 */

test("失败原因：failed 票显示 error 原文 + failureClass / 第 N 次，不渲染产物", () => {
	const html = workExtrasHtml({
		ticket: { id: "t1", status: "failed", error: "上游超时" },
		tasks: [
			{ seq: 1, title: "改代码", status: "passed" },
			{ seq: 2, title: "跑测试", status: "failed", failureClass: "timeout", attempt: 2, dir: "02-test" },
		],
	});
	assert.ok(html.includes('class="task-worker-section task-worker-failures"'));
	assert.ok(html.includes("上游超时"));
	assert.ok(html.includes("跑测试"));
	assert.ok(html.includes("timeout"));
	assert.ok(html.includes("第 2 次"));
	assert.ok(!html.includes("产物"), "产物区块已删除");
	assert.ok(!html.includes("data-task-copy"), "复制路径按钮已删除");
	assert.ok(!html.includes("runs/t1/02-test"), "不再输出产物目录");
});

test("失败原因：needs_you 有 error 才显示；needs_you 无 error 不显示", () => {
	const withError = workExtrasHtml({
		ticket: { id: "t1", status: "needs_you", error: "需要确认路径" },
		tasks: [],
	});
	assert.ok(withError.includes("需要确认路径"));
	const withoutError = workExtrasHtml({
		ticket: { id: "t1", status: "needs_you", error: "" },
		tasks: [],
	});
	assert.equal(withoutError, "");
});

test("失败原因：正常 done 且无失败时返回空串（不再出现产物）；failed 无记录给兜底说明", () => {
	const normal = workExtrasHtml({
		ticket: { id: "t1", status: "done", error: null },
		tasks: [{ seq: 1, title: "改代码", status: "passed", dir: "01-fix" }],
	});
	assert.equal(normal, "");
	const emptyFail = workExtrasHtml({ ticket: { id: "t1", status: "failed", error: "" }, tasks: [] });
	assert.ok(emptyFail.includes("失败原因"));
	assert.ok(emptyFail.includes("票面没有记录失败原因"));
});

test("HTML 转义：错误原文 / 失败类 / 标题都转义", () => {
	const html = workExtrasHtml({
		ticket: { id: "t1", status: "failed", error: '<img src=x onerror="alert(1)">' },
		tasks: [{ seq: 1, title: "<b>x</b>", failureClass: "a&b", attempt: 1 }],
	});
	assert.ok(!html.includes("<img"));
	assert.ok(html.includes("&lt;img"));
	assert.ok(html.includes("&lt;b&gt;"));
	assert.ok(html.includes("a&amp;b"));
});
