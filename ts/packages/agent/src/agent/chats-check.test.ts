import assert from "node:assert/strict";
import { test } from "node:test";
import { missingChatIds } from "./chats-check.ts";

/**
 * 会话存活核对纯判定（2026-11-17，手机同步回收；2026-12-12 P0 改任务口径）。
 *
 * 钉判定口径：不在会话表 / 已归档 → 回收；任务会话（`task-`）只有「会话表没有 +
 * 归档没有 + 票也不存在」才回收；重复 id 去重、垃圾输入忽略。
 * 真正的 durable 快照在 `missingChats`（session-index），票存在性由服务端注入。
 */

const base = {
	byExternal: { alive: 1 },
	archived: new Set(["archived"]),
	taskPrefix: "task-",
	existingTaskIds: new Set(["with-ticket"]),
};

test("空请求与空表都不回收", () => {
	assert.deepEqual(missingChatIds([], base), []);
	assert.deepEqual(missingChatIds(["alive"], { ...base, byExternal: {} }), ["alive"]);
});

test("在会话表里的不动，不在的回收", () => {
	assert.deepEqual(missingChatIds(["alive"], base), []);
	assert.deepEqual(missingChatIds(["gone"], base), ["gone"]);
	assert.deepEqual(missingChatIds(["alive", "gone", "also-gone"], base), ["gone", "also-gone"]);
});

test("归档过的回收（活跃列表也已不出现）", () => {
	assert.deepEqual(missingChatIds(["archived"], { ...base, byExternal: { archived: 3 } }), [
		"archived",
	]);
});

test("任务会话有票就不回收（会话表里没有也算活着）", () => {
	assert.deepEqual(missingChatIds(["task-with-ticket"], base), []);
});

test("任务会话在会话表里也不回收", () => {
	assert.deepEqual(
		missingChatIds(["task-with-ticket"], { ...base, byExternal: { "task-with-ticket": 2 } }),
		[],
	);
});

test("任务会话票已删 + 会话表没有 + 未归档 → 才回收", () => {
	assert.deepEqual(missingChatIds(["task-gone-ticket"], base), ["task-gone-ticket"]);
});

test("任务会话票没了但会话还在：宁可少回收", () => {
	assert.deepEqual(
		missingChatIds(["task-orphan"], { ...base, byExternal: { "task-orphan": 4 } }),
		[],
	);
});

test("归档优先：有票的归档任务也回收", () => {
	assert.deepEqual(
		missingChatIds(["task-with-ticket"], {
			...base,
			archived: new Set(["task-with-ticket"]),
		}),
		["task-with-ticket"],
	);
});

test("不注入票信息时不按前缀判死，只按会话表判", () => {
	const noTicketInfo = { ...base, existingTaskIds: undefined };
	assert.deepEqual(missingChatIds(["task-in-table"], { ...noTicketInfo, byExternal: { "task-in-table": 2 } }), []);
	assert.deepEqual(missingChatIds(["task-absent"], noTicketInfo), ["task-absent"]);
});

test("重复 id 只回一次，非字符串忽略", () => {
	const ids = ["gone", "gone", "", null as unknown as string, 7 as unknown as string];
	assert.deepEqual(missingChatIds(ids, base), ["gone"]);
});
