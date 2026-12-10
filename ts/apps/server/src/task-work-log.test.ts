import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = mkdtempSync(join(tmpdir(), "lifediary-task-work-"));
process.env.TASK_WORK_DIR = root;
process.env.WORKER_WORK_VIEW = "true";

const { appendTaskWork, readTaskWork, resetTaskWorkSeq } = await import("./task-work-log.ts");

test.after(() => {
	rmSync(root, { recursive: true, force: true });
});

test("追加计划 / 思考 / 工具，read 按 after 增量并带回最新 plan", () => {
	resetTaskWorkSeq();
	appendTaskWork("T-1", {
		type: "plan",
		at: "2026-12-01T10:00:00.000Z",
		steps: [
			{ text: "定位问题", status: "done" },
			{ text: "改代码", status: "doing" },
		],
	});
	appendTaskWork("T-1", {
		type: "thinking",
		detail: "先看入口文件",
		at: "2026-12-01T10:00:01.000Z",
	});
	appendTaskWork("T-1", {
		type: "tool",
		name: "read",
		detail: "entry.ts",
		at: "2026-12-01T10:00:02.000Z",
	});

	const all = readTaskWork("T-1", 0);
	assert.deepEqual(
		all.items.map((item) => item.type),
		["plan", "thinking", "tool"],
	);
	assert.equal(all.lastN, 3);
	assert.deepEqual(all.plan?.steps?.[1], { text: "改代码", status: "doing" });
	// 旧行没有 id / state：读回来保持缺省，行为不变。
	assert.equal(all.items[2]?.id, undefined);
	assert.equal(all.items[2]?.state, undefined);

	const tail = readTaskWork("T-1", 2);
	assert.deepEqual(
		tail.items.map((item) => item.type),
		["tool"],
	);
	// 增量里没有新 plan，但快照仍要带回来，前端不会丢卡。
	assert.equal(tail.plan?.steps?.length, 2);
});

test("重启后 n 从文件末行续上，不覆盖旧事件", () => {
	resetTaskWorkSeq();
	appendTaskWork("T-2", { type: "text", detail: "第一句", at: "2026-12-01T10:00:00.000Z" });
	resetTaskWorkSeq();
	appendTaskWork("T-2", { type: "text", detail: "第二句", at: "2026-12-01T10:00:01.000Z" });
	const all = readTaskWork("T-2", 0);
	assert.deepEqual(
		all.items.map((item) => item.n),
		[1, 2],
	);
});

test("2026-12-09 起点上报：id / state 透出，非法 state 忽略", () => {
	resetTaskWorkSeq();
	appendTaskWork("T-4", {
		type: "tool",
		id: "t42",
		state: "run",
		name: "bash",
		detail: "sleep 1",
		at: "2026-12-09T10:00:00.000Z",
	});
	appendTaskWork("T-4", {
		type: "tool",
		id: "t42",
		state: "done",
		name: "bash",
		detail: "sleep 1",
		at: "2026-12-09T10:00:01.000Z",
	});
	appendTaskWork("T-4", {
		type: "tool",
		id: "x",
		state: "weird" as unknown as "run",
		name: "read",
		at: "2026-12-09T10:00:02.000Z",
	});

	const all = readTaskWork("T-4", 0);
	assert.deepEqual(
		all.items.map((item) => [item.id, item.state, item.name]),
		[
			["t42", "run", "bash"],
			["t42", "done", "bash"],
			["x", undefined, "read"],
		],
		"同一 id 的 run 与终态都要透出；state 只认 run/done/failed",
	);
	const tail = readTaskWork("T-4", 1);
	assert.deepEqual(
		tail.items.map((item) => [item.id, item.state]),
		[
			["t42", "done"],
			["x", undefined],
		],
	);
});

test("非法票号不落盘；开关关掉时 read 为空", () => {
	resetTaskWorkSeq();
	appendTaskWork("../escape", { type: "text", detail: "x", at: "2026-12-01T10:00:00.000Z" });
	assert.deepEqual(readTaskWork("../escape", 0), { items: [], plan: null, lastN: 0 });

	process.env.WORKER_WORK_VIEW = "false";
	appendTaskWork("T-3", { type: "text", detail: "x", at: "2026-12-01T10:00:00.000Z" });
	assert.deepEqual(readTaskWork("T-3", 0), { items: [], plan: null, lastN: 0 });
	process.env.WORKER_WORK_VIEW = "true";
});
