import assert from "node:assert/strict";
import { test } from "node:test";
import {
	RUN_STATE_LABEL,
	chatExecHash,
	execParamOn,
	executionDrawerOf,
	executionEntryOf,
	executionHeaderOf,
	executionModeOf,
	executionOfConversation,
	executionPollingOf,
	executionTitleOf,
	failureNotesOf,
	legacyTicketOf,
	productDirsOf,
	runStateLabelOf,
	synthesizedNoteOf,
} from "../web/execution-view.js";

/**
 * 会话页执行头 / 执行抽屉（2026-12-12 智能体目录统一 P3）纯函数：
 * - 状态词 / 状态点与侧栏 P1 同一份（runState 五档）；
 * - execution（P0 新服务端）与 tasks 查找表（旧服务端）两种来源都能出执行头；
 * - 抽屉把产物目录与失败原因整形成可直接渲染的数据；
 * - `#/tasks?ticket=` 旧深链与 `#/?exec=1` 刷新参数解析。
 */

const DIRECTORY = [
	{
		conversationId: "task-t1",
		title: "修一下侧栏排序",
		chatKind: "task",
		execution: {
			ticketId: "t1",
			runState: "running",
			status: "dispatching",
			executor: { kind: "pool", label: "进程外" },
			model: "deepseek-v4.1-flash",
			lastAction: "编辑 agent.ts",
			lastHeartbeat: 1765500000000,
			waitingOn: null,
			error: null,
			groupId: null,
			parentConversationId: "c-host",
			productDirs: ["runs/t1/01-fix"],
		},
	},
	{ conversationId: "c1", title: "普通会话", chatKind: "worker", execution: null },
];

const LEGACY_TASKS = [
	{
		conversationId: "task-t1",
		ticketId: "t1",
		title: "修一下侧栏排序",
		status: "dispatching",
		lastAt: 300,
		hostConversationId: "c-host",
		worker: { kind: "pool", label: "进程外", model: "deepseek-v4.1-flash" },
	},
];

test("状态词：runState 五档与侧栏同一份表，未知档不冒充", () => {
	assert.deepEqual(Object.keys(RUN_STATE_LABEL), ["queued", "running", "waiting", "stopped", "failed"]);
	assert.equal(runStateLabelOf("queued"), "排队中");
	assert.equal(runStateLabelOf("running"), "在跑");
	assert.equal(runStateLabelOf("waiting"), "等你回复");
	assert.equal(runStateLabelOf("stopped"), "已结束");
	assert.equal(runStateLabelOf("failed"), "失败待看");
	assert.equal(runStateLabelOf(""), "任务");
});

test("执行头：新服务端 execution 出状态 / 灯 / 执行器·模型 / 最近动作", () => {
	const header = executionHeaderOf("task-t1", { directoryChats: DIRECTORY, taskChats: LEGACY_TASKS });
	assert.equal(header.ticketId, "t1");
	assert.equal(header.lamp, "run");
	assert.equal(header.stateLabel, "在跑");
	assert.equal(header.subtitle, "进程外 · deepseek-v4.1-flash");
	assert.equal(header.lastAction, "编辑 agent.ts");
	assert.equal(header.heartbeat, 1765500000000);
});

test("执行头：详情里的最近动作优先于列表投影", () => {
	const header = executionHeaderOf(
		"task-t1",
		{ directoryChats: DIRECTORY, taskChats: LEGACY_TASKS },
		{ ticket: { id: "t1", lastAction: "跑测试", status: "running" } },
	);
	assert.equal(header.lastAction, "跑测试");
});

test("执行头：普通会话 / 非 task- 前缀返回 null（不显示横条）", () => {
	assert.equal(executionHeaderOf("c1", { directoryChats: DIRECTORY, taskChats: [] }), null);
	assert.equal(executionHeaderOf("partner-x", { directoryChats: DIRECTORY, taskChats: [] }), null);
});

test("执行头：旧服务端只有 tasks 查找表时按票状态兜底，票面九态走同一张 runStateOf", () => {
	const execution = executionOfConversation("task-t1", {
		directoryChats: [],
		taskChats: LEGACY_TASKS,
	});
	assert.equal(execution.runState, "running");
	assert.equal(execution.status, "dispatching");
	assert.equal(execution.executor.label, "进程外");
	assert.equal(execution.model, "deepseek-v4.1-flash");
	const header = executionHeaderOf("task-t1", { directoryChats: [], taskChats: LEGACY_TASKS });
	assert.equal(header.lamp, "run");
	assert.equal(header.lastAction, "");
});

test("产物目录：优先 execution.productDirs，去重排序", () => {
	assert.deepEqual(
		productDirsOf(null, { productDirs: ["runs/t1/02-b", "runs/t1/01-a", "runs/t1/01-a"] }),
		["runs/t1/01-a", "runs/t1/02-b"],
	);
});

test("产物目录：详情没有 productDirs 时按 tasks[].dir 还原展示口径", () => {
	const dirs = productDirsOf(
		{
			ticket: { id: "t1" },
			tasks: [
				{ seq: 1, dir: "01-fix" },
				{ seq: 2, dir: "02-test" },
				{ seq: 3 },
			],
		},
		{ ticketId: "t1", productDirs: [] },
	);
	assert.deepEqual(dirs, ["runs/t1/01-fix", "runs/t1/02-test"]);
	assert.deepEqual(productDirsOf({ ticket: { id: "t1" }, tasks: [] }, null), []);
});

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
	assert.deepEqual(failureNotesOf({ ticket: { id: "t1" }, tasks: [] }, {}), { error: "", taskFailures: [] });
});

test("抽屉整形：执行头字段 + prompt + 产物 + 失败标记", () => {
	const drawer = executionDrawerOf(
		"task-t1",
		{ directoryChats: DIRECTORY, taskChats: LEGACY_TASKS },
		{
			ticket: { id: "t1", prompt: "修一下侧栏排序", status: "running", error: null },
			tasks: [{ seq: 1, dir: "01-fix", status: "failed", failureClass: "timeout", attempt: 1 }],
		},
	);
	assert.equal(drawer.ticketId, "t1");
	assert.equal(drawer.prompt, "修一下侧栏排序");
	assert.deepEqual(drawer.productDirs, ["runs/t1/01-fix"]);
	assert.equal(drawer.hasFailure, true);
	assert.equal(drawer.failures.taskFailures[0].failureClass, "timeout");
	assert.equal(executionDrawerOf("c1", { directoryChats: DIRECTORY }, null), null);
});

test("执行入口：任务会话给状态点 / 状态词，普通会话不给", () => {
	const entry = executionEntryOf("task-t1", { directoryChats: DIRECTORY, taskChats: LEGACY_TASKS });
	assert.equal(entry.ticketId, "t1");
	assert.equal(entry.lamp, "run");
	assert.equal(entry.label, "派发中");
	assert.equal(entry.active, true);
	assert.equal(executionEntryOf("c1", { directoryChats: DIRECTORY, taskChats: [] }), null);
});

test("执行入口：任务会话还没有执行投影时给中性入口", () => {
	const entry = executionEntryOf("task-z9", { directoryChats: [], taskChats: [] });
	assert.equal(entry.ticketId, "z9");
	assert.equal(entry.lamp, "idle");
	assert.equal(entry.label, "执行详情");
	assert.equal(entry.active, false);
});

test("执行入口：抽屉里的票面状态优先（目录投影滞后也能标完成）", () => {
	const entry = executionEntryOf(
		"task-t1",
		{ directoryChats: DIRECTORY, taskChats: LEGACY_TASKS },
		{ ticket: { id: "t1", status: "done" } },
	);
	assert.equal(entry.lamp, "done");
	assert.equal(entry.label, "已结束");
	assert.equal(entry.active, false);
});

test("抽屉分档：done/canceled/aborted 终态、failed 失败、其余活跃", () => {
	assert.equal(executionModeOf({ ticket: { status: "done" } }), "terminal");
	assert.equal(executionModeOf({ ticket: { status: "canceled" } }), "terminal");
	assert.equal(executionModeOf({ ticket: { status: "aborted" } }), "terminal");
	assert.equal(executionModeOf({ ticket: { status: "failed" } }), "failed");
	assert.equal(executionModeOf({ ticket: { status: "running" } }), "active");
	assert.equal(executionModeOf(null), "active");
});

test("轮询：只有活跃态继续 4s 刷新，终态与失败打开即停", () => {
	assert.equal(executionPollingOf({ ticket: { status: "running" } }), true);
	assert.equal(executionPollingOf({ ticket: { status: "needs_you" } }), true);
	assert.equal(executionPollingOf({ ticket: { status: "queued" } }), true);
	assert.equal(executionPollingOf({ ticket: { status: "done" } }), false);
	assert.equal(executionPollingOf({ ticket: { status: "canceled" } }), false);
	assert.equal(executionPollingOf({ ticket: { status: "aborted" } }), false);
	assert.equal(executionPollingOf({ ticket: { status: "failed" } }), false);
});

test("抽屉标题：会话标题 > 目标首行 > 票号", () => {
	assert.equal(
		executionTitleOf({ ticket: { conversationTitle: "修侧栏", prompt: "第一行\n第二行" } }, "t1"),
		"修侧栏",
	);
	assert.equal(executionTitleOf({ ticket: { prompt: "\n 第一行\n第二行" } }, "t1"), "第一行");
	assert.equal(executionTitleOf(null, "t1"), "t1");
});

test("外部运行时合成：只有 messages 里 synthesized === true 才提示，普通消息不提示", () => {
	assert.equal(synthesizedNoteOf({ messages: [{ direction: "in", synthesized: true }] }), true);
	assert.equal(synthesizedNoteOf({ messages: [{ direction: "in" }, { synthesized: false }] }), false);
	assert.equal(synthesizedNoteOf({ messages: [] }), false);
	assert.equal(synthesizedNoteOf({}), false);
	assert.equal(synthesizedNoteOf(null), false);
	const drawer = executionDrawerOf(
		"task-t1",
		{ directoryChats: DIRECTORY, taskChats: LEGACY_TASKS },
		{ messages: [{ direction: "in", body: "外部报告", synthesized: true }] },
	);
	assert.equal(drawer.synthesizedNote, true);
});

test("旧深链：#/tasks?ticket= 抽票号，普通任务中心地址不误判", () => {	assert.equal(legacyTicketOf("#/tasks?ticket=t1"), "t1");
	assert.equal(legacyTicketOf("/tasks?ticket=t%201"), "t 1");
	assert.equal(legacyTicketOf("#/tasks"), "");
	assert.equal(legacyTicketOf("#/tasks?domain=x"), "");
	assert.equal(legacyTicketOf("#/"), "");
});

test("会话页执行参数：?exec=1 刷新仍展开，关闭回 #/", () => {
	assert.equal(execParamOn("#/?exec=1"), true);
	assert.equal(execParamOn("#/"), false);
	assert.equal(execParamOn("#/tasks?ticket=t1"), false);
	assert.equal(execParamOn("#/settings?exec=1"), false);
	assert.equal(chatExecHash(true), "#/?exec=1");
	assert.equal(chatExecHash(false), "#/");
});
