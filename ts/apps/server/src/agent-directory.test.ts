import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatIndexEntry } from "@lifediary/agent/agent/session-meta.ts";
import { agentChatsTasksKeyEnabled } from "./agent-chats-api.ts";
import {
	agentDirectoryV2Enabled,
	buildAgentDirectoryChats,
	taskChatRowOf,
} from "./agent-directory.ts";
import { runStateOf } from "./delegation-jobs.ts";
import type { TaskChatDetail } from "./task-chat-index.ts";

/**
 * 智能体目录合并（2026-12-12 P0，纯函数）。
 *
 * 钉四件事：任务行的 chatKind/execution 形状；票面九态 → runState 五态；
 * 普通会话不带执行记录；合并去重 + 按 lastAt 倒序；回滚开关解析。
 */

function normalChat(overrides: Partial<ChatIndexEntry> = {}): ChatIndexEntry {
	return {
		conversationId: "chief-chat",
		createdAt: 100,
		lastAt: 100,
		firstText: "总管会话",
		turns: 3,
		chatKind: "chief",
		...overrides,
	};
}

function taskDetail(overrides: Partial<TaskChatDetail> = {}): TaskChatDetail {
	return {
		conversationId: "task-T1",
		ticketId: "T1",
		title: "修一下侧栏排序",
		status: "dispatching",
		canceled: false,
		lastAt: 200,
		dispatchedBy: "chief",
		dispatchedByName: null,
		hostConversationId: "chief-chat",
		worker: { kind: "pool", label: "进程外", model: "deepseek-v4.1-flash", text: "进程外 · 模型 deepseek-v4.1-flash" },
		firstText: "【进度】已受理",
		createdAt: 150,
		ticketCreatedAt: 120,
		execution: {
			status: "dispatching",
			error: null,
			lastAction: "编辑 agent.ts",
			lastHeartbeat: 1765500000000,
			waitingOn: null,
			groupId: "g-1",
			parentConversationId: "chief-chat",
			productDirs: ["runs/T1/01-task"],
		},
		...overrides,
	};
}

test("票面九态 → runState 五态（映射只有一处）", () => {
	assert.equal(runStateOf("received"), "queued");
	assert.equal(runStateOf("planned"), "queued");
	assert.equal(runStateOf("planning"), "running");
	assert.equal(runStateOf("dispatching"), "running");
	assert.equal(runStateOf("needs_you"), "waiting");
	assert.equal(runStateOf("idle"), "waiting");
	assert.equal(runStateOf("failed"), "failed");
	assert.equal(runStateOf("aborted"), "failed");
	assert.equal(runStateOf("done"), "stopped");
	assert.equal(runStateOf("canceled"), "stopped");
});

test("任务行带 chatKind=task 与 execution，活动时间用任务条目的 lastAt", () => {
	const row = taskChatRowOf(taskDetail());
	assert.equal(row.conversationId, "task-T1");
	assert.equal(row.chatKind, "task");
	assert.equal(row.lastAt, 200);
	assert.equal(row.createdAt, 150);
	assert.equal(row.firstText, "【进度】已受理");
	assert.equal(row.title, "修一下侧栏排序");
	assert.deepEqual(row.execution, {
		ticketId: "T1",
		runState: "running",
		status: "dispatching",
		executor: { kind: "pool", label: "进程外" },
		model: "deepseek-v4.1-flash",
		lastAction: "编辑 agent.ts",
		lastHeartbeat: 1765500000000,
		waitingOn: null,
		error: null,
		groupId: "g-1",
		parentConversationId: "chief-chat",
		productDirs: ["runs/T1/01-task"],
		dispatchedBy: "chief",
		dispatchedByName: null,
	});
});

test("execution 带 dispatchedBy / dispatchedByName（侧栏按派发人分组的唯一口径）", () => {
	const partner = taskChatRowOf(
		taskDetail({ dispatchedBy: "p-1", dispatchedByName: "阿澈" }),
	);
	assert.equal(partner.execution?.dispatchedBy, "p-1");
	assert.equal(partner.execution?.dispatchedByName, "阿澈");

	const direct = taskChatRowOf(taskDetail({ dispatchedBy: "direct", dispatchedByName: null }));
	assert.equal(direct.execution?.dispatchedBy, "direct");
	assert.equal(direct.execution?.dispatchedByName, null);
});

test("任务行没有活动首句时退回标题；没有 worker 时 executor/model 为 null", () => {
	const row = taskChatRowOf(
		taskDetail({
			firstText: "",
			worker: undefined,
			createdAt: 0,
			ticketCreatedAt: 120,
			execution: {
				...taskDetail().execution,
				status: "needs_you",
				error: "需要确认",
			},
		}),
	);
	assert.equal(row.firstText, "修一下侧栏排序");
	assert.equal(row.createdAt, 120);
	assert.equal(row.execution?.runState, "waiting");
	assert.equal(row.execution?.executor, null);
	assert.equal(row.execution?.model, null);
	assert.equal(row.execution?.error, "需要确认");
});

test("合并：普通会话 execution=null，按 lastAt 倒序，同 id 任务行覆盖普通行", () => {
	const merged = buildAgentDirectoryChats(
		[
			normalChat({ conversationId: "older", lastAt: 50 }),
			normalChat({ conversationId: "task-T1", lastAt: 999, chatKind: "worker" }),
			normalChat({ conversationId: "chief-chat", lastAt: 300 }),
		],
		[taskDetail({ lastAt: 200 })],
	);
	assert.deepEqual(
		merged.map((row) => row.conversationId),
		["chief-chat", "task-T1", "older"],
	);
	assert.equal(merged[0]?.execution, null);
	assert.equal(merged[1]?.chatKind, "task");
	assert.equal(merged[1]?.lastAt, 200, "同 id 以任务条目为准，不用普通行的 999");
	assert.ok(merged[1]?.execution);
});

test("回滚开关：AGENT_DIRECTORY_V2=false/0/off 关，其余开", () => {
	assert.equal(agentDirectoryV2Enabled({}), true);
	assert.equal(agentDirectoryV2Enabled({ AGENT_DIRECTORY_V2: "false" }), false);
	assert.equal(agentDirectoryV2Enabled({ AGENT_DIRECTORY_V2: "0" }), false);
	assert.equal(agentDirectoryV2Enabled({ AGENT_DIRECTORY_V2: "off" }), false);
	assert.equal(agentDirectoryV2Enabled({ AGENT_DIRECTORY_V2: "OFF" }), false);
	assert.equal(agentDirectoryV2Enabled({ AGENT_DIRECTORY_V2: "true" }), true);
});

test("tasks 键回滚开关（2026-12-12 P0b）：默认关，仅 true/1/on 开", () => {
	assert.equal(agentChatsTasksKeyEnabled({}), false);
	assert.equal(agentChatsTasksKeyEnabled({ AGENT_CHATS_TASKS_KEY: "" }), false);
	assert.equal(agentChatsTasksKeyEnabled({ AGENT_CHATS_TASKS_KEY: "false" }), false);
	assert.equal(agentChatsTasksKeyEnabled({ AGENT_CHATS_TASKS_KEY: "0" }), false);
	assert.equal(agentChatsTasksKeyEnabled({ AGENT_CHATS_TASKS_KEY: "off" }), false);
	assert.equal(agentChatsTasksKeyEnabled({ AGENT_CHATS_TASKS_KEY: "true" }), true);
	assert.equal(agentChatsTasksKeyEnabled({ AGENT_CHATS_TASKS_KEY: "1" }), true);
	assert.equal(agentChatsTasksKeyEnabled({ AGENT_CHATS_TASKS_KEY: " ON " }), true);
});
