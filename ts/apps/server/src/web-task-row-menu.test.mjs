import assert from "node:assert/strict";
import { test } from "node:test";
import { taskRowMenuPlan } from "../web/task-row-menu.js";

/**
 * 侧栏任务行右键菜单项（2026-12-11；2026-12-15 加取消 / 重试）：
 * - 归档 / 删除；删除项跟 CHAT_HARD_DELETE；
 * - 活跃票且 cancelEnabled → 取消；failed 票且 cancelEnabled → 重试；
 * - 拿不到状态 / 开关关 → 不出现；不含「打开」。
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

test("任务行菜单：活跃票 + 开关开 → 取消", () => {
	for (const status of ["received", "planning", "planned", "dispatching", "running", "reviewing", "idle", "needs_you"]) {
		assert.deepEqual(taskRowMenuPlan({ cancelEnabled: true, status, hardDelete: false }), [
			{ action: "cancel", label: "取消" },
			{ action: "archive", label: "归档" },
		]);
	}
});

test("任务行菜单：failed 票 + 开关开 → 重试", () => {
	assert.deepEqual(taskRowMenuPlan({ cancelEnabled: true, status: "failed", hardDelete: true }), [
		{ action: "retry", label: "重试" },
		{ action: "archive", label: "归档" },
		{ action: "delete", label: "删除" },
	]);
});

test("任务行菜单：终态 / 开关关 / 状态缺失不显示取消或重试", () => {
	for (const status of ["done", "canceled", "aborted", ""]) {
		assert.deepEqual(taskRowMenuPlan({ cancelEnabled: true, status, hardDelete: false }), [
			{ action: "archive", label: "归档" },
		]);
	}
	for (const status of ["running", "failed"]) {
		assert.deepEqual(taskRowMenuPlan({ cancelEnabled: false, status, hardDelete: false }), [
			{ action: "archive", label: "归档" },
		]);
	}
});
