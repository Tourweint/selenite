import assert from "node:assert/strict";
import { test } from "node:test";
import { taskRowMenuPlan } from "../web/task-row-menu.js";

/**
 * 侧栏任务行右键菜单项（2026-12-11）：
 * 只有归档 / 删除（「打开」与左键点行重复，已删）；
 * 删除项与归档页同口径，只有 CHAT_HARD_DELETE 开时才出现。
 */

test("任务行菜单：删除项跟 CHAT_HARD_DELETE", () => {
	assert.deepEqual(taskRowMenuPlan({ hardDelete: true }), [
		{ action: "archive", label: "归档" },
		{ action: "delete", label: "删除" },
	]);
	assert.deepEqual(taskRowMenuPlan({ hardDelete: false }), [
		{ action: "archive", label: "归档" },
	]);
});

test("任务行菜单：不含「打开」", () => {
	for (const hardDelete of [true, false]) {
		const actions = taskRowMenuPlan({ hardDelete }).map((item) => item.action);
		assert.ok(!actions.includes("open"));
	}
});
