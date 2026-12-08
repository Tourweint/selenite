import assert from "node:assert/strict";
import { test } from "node:test";
import { POOL_TOOL_NAMES } from "./work-task-profile.ts";
import { WORKER_TOOL_NAMES } from "./worker-tools-source.ts";

/**
 * 池工具名单（2026-12-08 P2-A）：`reply` 必须进白名单，且与 canonical 四件同源、
 * 不重复。这里是定义层与执行层（`apps/server` 的 POOL_ALLOWED_TOOLS）共同读取的唯一一份。
 */

test("POOL_TOOL_NAMES：canonical 四件 + write_plan + escalate + reply", () => {
	assert.deepEqual([...POOL_TOOL_NAMES], [
		...WORKER_TOOL_NAMES,
		"write_plan",
		"escalate",
		"reply",
	]);
	assert.ok(POOL_TOOL_NAMES.includes("reply"), "缺 reply（2026-12-08 P2-A）");
});

test("POOL_TOOL_NAMES 没有重复项（定义层和执行层是同一个 Set 来源）", () => {
	assert.equal(new Set(POOL_TOOL_NAMES).size, POOL_TOOL_NAMES.length);
});
