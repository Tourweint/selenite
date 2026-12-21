import assert from "node:assert/strict";
import { test } from "node:test";
import { failureNotesOf, legacyTicketOf } from "../web/execution-view.js";

/**
 * 执行抽屉已删除（2026-12-15）；execution-view.js 只剩仍在用的纯整形：
 * - 旧深链 `#/tasks?ticket=` 解析（route.js 只跳会话）；
 * - 失败原因（任务终态附加由 task-work-extras.js 使用）。
 * 2026-12-16：产物目录（`productDirsOf`）随任务底部产物区块删除。
 */

test("失败原因：票面 error + 任务 attempt-N 的 failureClass，成功任务不带", () => {
	const failures = failureNotesOf(
		{
			ticket: { id: "t1", error: "上游超时" },
			tasks: [
				{ seq: 1, title: "改代码", status: "passed" },
				{ seq: 2, title: "跑测试", status: "failed", failureClass: "timeout", attempt: 2 },
			],
		},
		{ error: null },
	);
	assert.equal(failures.error, "上游超时");
	assert.deepEqual(failures.taskFailures, [
		{ seq: 2, title: "跑测试", failureClass: "timeout", attempt: 2 },
	]);
	assert.deepEqual(failureNotesOf({ ticket: { id: "t1" }, tasks: [] }, {}), {
		error: "",
		taskFailures: [],
	});
});

test("旧深链：#/tasks?ticket= 抽票号，普通任务中心地址不误判", () => {
	assert.equal(legacyTicketOf("#/tasks?ticket=t1"), "t1");
	assert.equal(legacyTicketOf("/tasks?ticket=t%201"), "t 1");
	assert.equal(legacyTicketOf("#/tasks"), "");
	assert.equal(legacyTicketOf("#/tasks?domain=x"), "");
	assert.equal(legacyTicketOf("#/"), "");
});
