import assert from "node:assert/strict";
import { test } from "node:test";
import { plateLayoutOf, plateShouldAnimate } from "../web/chat-plate-geometry.js";
import {
	DIRECTORY_LIMIT,
	directoryChatsOrdered,
	executionSubtitle,
	groupDirectoryChats,
	isTaskChat,
	lampOfChat,
	rowMenuKind,
	runStateOfStatus,
	taskRowsOf,
	unifyDirectoryChats,
} from "../web/directory-chats.js";

/**
 * 智能体目录统一（2026-12-12 P1）纯函数：
 * - 新旧两种 /agent/chats 形状都合成一个数组（旧服务端只有 tasks 键，新服务端 chats 带任务行）；
 * - 合并去重、lastAt 倒序、一个上限；
 * - execution 决定菜单分支与状态点；副标题函数（执行器 · 模型）留给会话页执行头。
 */

const LEGACY_TASK = {
	conversationId: "task-t1",
	ticketId: "t1",
	title: "修一下侧栏排序",
	status: "running",
	lastAt: 300,
	hostConversationId: "c-host",
	worker: { kind: "pool", label: "进程外", model: "deepseek-v4.1-flash" },
};

test("旧形状：chats 没有任务行时，tasks 映射成任务行并与普通行合并", () => {
	const rows = unifyDirectoryChats({
		chats: [{ conversationId: "c1", title: "普通会话", lastAt: 100 }],
		tasks: [LEGACY_TASK],
	});
	assert.equal(rows.length, 2);
	// lastAt 倒序：任务行在前
	assert.equal(rows[0].conversationId, "task-t1");
	assert.equal(rows[0].chatKind, "task");
	assert.equal(rows[0].execution.ticketId, "t1");
	assert.equal(rows[0].execution.runState, "running");
	assert.equal(rows[0].execution.executor.label, "进程外");
	assert.equal(rows[0].execution.model, "deepseek-v4.1-flash");
	assert.equal(rows[0].execution.parentConversationId, "c-host");
	assert.equal(executionSubtitle(rows[0]), "进程外 · deepseek-v4.1-flash");
	assert.equal(rows[1].conversationId, "c1");
	assert.equal(rows[1].execution, null);
});

test("旧形状：同一会话同时出现在 chats / tasks 时按任务行去重", () => {
	const rows = unifyDirectoryChats({
		chats: [{ conversationId: "task-t1", title: "旧普通行", lastAt: 100 }],
		tasks: [LEGACY_TASK],
	});
	assert.equal(rows.length, 1);
	assert.equal(rows[0].execution.ticketId, "t1");
	assert.equal(rows[0].title, "修一下侧栏排序");
});

test("新形状：chats 已有任务行时只认 chats，tasks 的冗余不重复也不覆盖", () => {
	const taskRow = {
		conversationId: "task-t1",
		title: "修一下侧栏排序",
		chatKind: "task",
		lastAt: 300,
		execution: { ticketId: "t1", runState: "running", status: "running", executor: null, model: null },
	};
	const rows = unifyDirectoryChats({
		chats: [taskRow, { conversationId: "c1", title: "普通", lastAt: 100 }],
		// 过渡期服务端还会下发 tasks；不应再生出第二行或把新行覆盖成旧形状
		tasks: [LEGACY_TASK, { ...LEGACY_TASK, conversationId: "task-t9", ticketId: "t9", lastAt: 999 }],
	});
	assert.deepEqual(rows.map((row) => row.conversationId), ["task-t1", "c1"]);
	assert.equal(rows[0].execution.ticketId, "t1");
	assert.equal(isTaskChat(rows[0]), true);
	assert.equal(isTaskChat(rows[1]), false);
});

test("排序与上限：统一按 lastAt 倒序，最多 DIRECTORY_LIMIT 条", () => {
	assert.equal(DIRECTORY_LIMIT, 60);
	const chats = Array.from({ length: 70 }, (_, index) => ({
		conversationId: `c${index}`,
		title: `会话 ${index}`,
		lastAt: index,
	}));
	const rows = unifyDirectoryChats({ chats });
	assert.equal(rows.length, DIRECTORY_LIMIT);
	assert.equal(rows[0].conversationId, "c69");
	assert.equal(rows.at(-1).conversationId, "c10");
});

test("空响应不炸：没有 chats / tasks 时给空数组", () => {
	assert.deepEqual(unifyDirectoryChats(undefined), []);
	assert.deepEqual(unifyDirectoryChats({}), []);
	assert.deepEqual(unifyDirectoryChats({ chats: [], tasks: [] }), []);
});

test("侧栏排序：目录只留任务行，执事专线不进目录，按 lastAt 倒序", () => {
	const rows = [
		{ conversationId: "partner-x", chatKind: "task", lastAt: 999, execution: { ticketId: "px" } },
		{ conversationId: "chief-1", chatKind: "chief", lastAt: 998 },
		{ conversationId: "task-t1", chatKind: "task", lastAt: 50 },
		{ conversationId: "c2", chatKind: "worker", pinned: true, lastAt: 10 },
		{ conversationId: "task-t3", chatKind: "task", lastAt: 80 },
	];
	assert.deepEqual(
		directoryChatsOrdered(rows).map((row) => row.conversationId),
		["task-t3", "task-t1"],
	);
	assert.deepEqual(
		directoryChatsOrdered(rows, 1).map((row) => row.conversationId),
		["task-t3"],
	);
});

test("菜单分支：有执行记录 / chatKind=task 走任务菜单，其余走普通菜单", () => {
	assert.equal(rowMenuKind({ execution: { ticketId: "t" } }), "task");
	assert.equal(rowMenuKind({ chatKind: "task" }), "task");
	assert.equal(rowMenuKind({ chatKind: "worker" }), "chat");
	assert.equal(rowMenuKind({}), "chat");
});

test("状态点：runState 五档；stopped 里 completed 给绿、canceled 给灰", () => {
	assert.equal(lampOfChat({ execution: { runState: "running" } }), "run");
	assert.equal(lampOfChat({ execution: { runState: "queued" } }), "idle");
	assert.equal(lampOfChat({ execution: { runState: "waiting" } }), "ask");
	assert.equal(lampOfChat({ execution: { runState: "failed" } }), "fail");
	assert.equal(lampOfChat({ execution: { runState: "stopped", status: "done" } }), "done");
	assert.equal(lampOfChat({ execution: { runState: "stopped", status: "canceled" } }), "idle");
	assert.equal(lampOfChat({}), "idle");
});

test("副标题：执行器 / 模型缺哪个省哪个，都没有不显示", () => {
	assert.equal(executionSubtitle({ execution: { executor: { label: "进程外" }, model: "m" } }), "进程外 · m");
	assert.equal(executionSubtitle({ execution: { executor: null, model: "m" } }), "m");
	assert.equal(executionSubtitle({ execution: { executor: { label: "进程外" }, model: null } }), "进程外");
	assert.equal(executionSubtitle({ execution: {} }), "");
	assert.equal(executionSubtitle({}), "");
});

test("票面九态 → runState 与后端 runStateOf 同表", () => {
	assert.equal(runStateOfStatus("received"), "queued");
	assert.equal(runStateOfStatus("planned"), "queued");
	assert.equal(runStateOfStatus("planning"), "running");
	assert.equal(runStateOfStatus("dispatching"), "running");
	assert.equal(runStateOfStatus("reviewing"), "running");
	assert.equal(runStateOfStatus("running"), "running");
	assert.equal(runStateOfStatus("needs_you"), "waiting");
	assert.equal(runStateOfStatus("idle"), "waiting");
	assert.equal(runStateOfStatus("failed"), "failed");
	assert.equal(runStateOfStatus("aborted"), "failed");
	assert.equal(runStateOfStatus("done"), "stopped");
	assert.equal(runStateOfStatus("canceled"), "stopped");
});

test("查找表兜底：目录任务行还原 ticket→conversation / 状态 / 派发人 / worker", () => {
	const rows = unifyDirectoryChats({
		chats: [
			{
				conversationId: "task-t1",
				title: "修一下侧栏排序",
				chatKind: "task",
				lastAt: 300,
				execution: {
					ticketId: "t1",
					runState: "running",
					status: "dispatching",
					executor: { kind: "pool", label: "进程外" },
					model: "deepseek-v4.1-flash",
					parentConversationId: "c-host",
					dispatchedBy: "p-1",
					dispatchedByName: "阿澈",
				},
			},
			{ conversationId: "c1", title: "普通", lastAt: 100 },
		],
	});
	const lookup = taskRowsOf(rows);
	assert.equal(lookup.length, 1);
	assert.equal(lookup[0].ticketId, "t1");
	assert.equal(lookup[0].conversationId, "task-t1");
	assert.equal(lookup[0].status, "dispatching");
	assert.equal(lookup[0].hostConversationId, "c-host");
	assert.equal(lookup[0].dispatchedBy, "p-1");
	assert.equal(lookup[0].dispatchedByName, "阿澈");
	assert.equal(lookup[0].worker.label, "进程外");
	assert.equal(lookup[0].worker.model, "deepseek-v4.1-flash");
	assert.equal(lookup[0].worker.text, "进程外 · 模型 deepseek-v4.1-flash");
});

test("查找表兜底：没有执行器事实时不造 worker，没有模型时 worker.text 只写 label", () => {
	const [bare] = taskRowsOf([
		{
			conversationId: "task-t0",
			chatKind: "task",
			lastAt: 1,
			execution: { ticketId: "t0", status: "running" },
		},
	]);
	assert.equal(bare.worker, undefined);
	assert.equal(bare.dispatchedBy, "");
	assert.equal(bare.dispatchedByName, null);

	const [labelOnly] = taskRowsOf([
		{
			conversationId: "task-t2",
			chatKind: "task",
			lastAt: 2,
			execution: {
				ticketId: "t2",
				status: "running",
				executor: { kind: "host", label: "同进程" },
				dispatchedBy: "chief",
			},
		},
	]);
	assert.equal(labelOnly.worker.model, undefined);
	assert.equal(labelOnly.worker.text, "同进程");
	assert.equal(labelOnly.dispatchedBy, "chief");
	assert.equal(labelOnly.dispatchedByName, null);
});

/* ── 按派发人分组（2026-12-12 P4）──────────────────────── */

function taskRow(overrides = {}) {
	const { execution, ...rest } = overrides;
	return {
		conversationId: "task-t",
		chatKind: "task",
		lastAt: 100,
		...rest,
		execution: {
			ticketId: "t",
			runState: "running",
			status: "running",
			dispatchedBy: "chief",
			dispatchedByName: null,
			...execution,
		},
	};
}

test("分组：固定顺序 总管 / 各执事（名册顺序）/ 直接派出，普通行不进任何组", () => {
	const rows = [
		{ conversationId: "c1", title: "普通", lastAt: 10 },
		taskRow({ conversationId: "task-chief", lastAt: 90 }),
		taskRow({
			conversationId: "task-p1",
			lastAt: 80,
			execution: { dispatchedBy: "p1", dispatchedByName: "阿澈" },
		}),
		taskRow({
			conversationId: "task-p2",
			lastAt: 70,
			execution: { dispatchedBy: "p2", dispatchedByName: "阿远" },
		}),
		taskRow({
			conversationId: "task-direct",
			lastAt: 60,
			execution: { dispatchedBy: "direct", dispatchedByName: null },
		}),
	];
	const groups = groupDirectoryChats(rows, {
		partnerNameOf: (id) => ({ p1: "花名册一", p2: "花名册二" })[id] || "",
		partnerOrder: ["p2", "p1"],
	});
	assert.deepEqual(
		groups.map((group) => [group.key, group.label]),
		[
			["chief", "总管"],
			["partner:p2", "阿远"],
			["partner:p1", "阿澈"],
			["direct", "直接派出"],
		],
	);
	assert.deepEqual(groups[0].rows.map((row) => row.conversationId), ["task-chief"]);
	assert.deepEqual(groups[1].rows.map((row) => row.conversationId), ["task-p2"]);
	assert.deepEqual(groups[3].rows.map((row) => row.conversationId), ["task-direct"]);
	// 普通行被丢弃，不进任何组
	assert.equal(
		groups.some((group) => group.rows.some((row) => row.conversationId === "c1")),
		false,
	);
});

test("组名回退：execution 没有名字时用花名册，再没有用「执事」", () => {
	const rows = [
		taskRow({
			conversationId: "task-p1",
			execution: { dispatchedBy: "p1", dispatchedByName: null },
		}),
		taskRow({
			conversationId: "task-p9",
			execution: { dispatchedBy: "p9", dispatchedByName: null },
		}),
	];
	const groups = groupDirectoryChats(rows, {
		partnerNameOf: (id) => (id === "p1" ? " 阿澈 " : ""),
		partnerOrder: ["p1", "p9"],
	});
	assert.deepEqual(
		groups.map((group) => [group.key, group.label]),
		[
			["partner:p1", "阿澈"],
			["partner:p9", "执事"],
		],
	);
});

test("旧服务端回退：execution 缺 dispatchedBy 时读 tasks 条目的派发人", () => {
	const rows = [
		{
			conversationId: "task-t1",
			chatKind: "task",
			lastAt: 100,
			execution: { ticketId: "t1", runState: "running", status: "running" },
		},
	];
	const groups = groupDirectoryChats(rows, {
		taskChats: [
			{
				conversationId: "task-t1",
				dispatchedBy: "p3",
				dispatchedByName: "旧名册名",
			},
		],
	});
	assert.deepEqual(
		groups.map((group) => [group.key, group.label]),
		[["partner:p3", "旧名册名"]],
	);
});

test("派发人缺失：没有任何派发事实的任务行归「总管」", () => {
	const groups = groupDirectoryChats([
		{ conversationId: "task-x", chatKind: "task", lastAt: 1, execution: { ticketId: "x" } },
	]);
	assert.deepEqual(
		groups.map((group) => group.key),
		["chief"],
	);
});

test("组内排序：同一派发人的任务行按 lastAt 倒序", () => {
	const groups = groupDirectoryChats([
		taskRow({ conversationId: "task-old", lastAt: 10 }),
		taskRow({ conversationId: "task-new", lastAt: 30 }),
	]);
	assert.deepEqual(
		groups[0].rows.map((row) => row.conversationId),
		["task-new", "task-old"],
	);
});

test("总量截断在分组前：70 条任务行先按 DIRECTORY_LIMIT 截到 60，再分组", () => {
	const chats = Array.from({ length: 70 }, (_, index) => ({
		conversationId: `task-${index}`,
		chatKind: "task",
		lastAt: index,
		execution: { ticketId: `t${index}` },
	}));
	const ordered = directoryChatsOrdered(chats);
	const groups = groupDirectoryChats(ordered);
	assert.equal(groups.length, 1);
	assert.equal(groups[0].key, "chief");
	assert.equal(groups[0].rows.length, DIRECTORY_LIMIT);
	assert.equal(groups[0].rows[0].conversationId, "task-69");
});

test("空组不渲染：没有任务行时一个组都不画", () => {
	const groups = groupDirectoryChats([{ conversationId: "c1", lastAt: 1 }]);
	assert.deepEqual(groups, []);
});

/* ── 选中滑行块的几何（2026-12-12，chat-plate.js 的纯函数）──
   行 offsetTop / offsetHeight → 块的 translateY / height；首帧不滑、位置没动不滑。 */

test("滑行块几何：行 offsetTop / offsetHeight 原样成为块的位置与高度", () => {
	assert.deepEqual(plateLayoutOf({ offsetTop: 84, offsetHeight: 36 }), { y: 84, h: 36 });
});

test("滑行块几何：行没量到（不存在 / 高度 0）返回 null，块按收起处理", () => {
	assert.equal(plateLayoutOf(null), null);
	assert.equal(plateLayoutOf({ offsetTop: 0, offsetHeight: 0 }), null);
});

test("滑行动画判定：首帧与原地重绘都不滑，换行才滑", () => {
	const here = { y: 40, h: 36 };
	assert.equal(plateShouldAnimate(null, here), false);
	assert.equal(plateShouldAnimate(here, { y: 40, h: 36 }), false);
	assert.equal(plateShouldAnimate(here, { y: 120, h: 36 }), true);
	assert.equal(plateShouldAnimate(here, { y: 40, h: 44 }), true);
});

