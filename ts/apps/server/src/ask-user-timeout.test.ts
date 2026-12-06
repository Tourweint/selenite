import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { approvalStore } from "./approvals.ts";
import {
	ASK_USER_TIMEOUT_TICK_MS,
	installAskUserTimeoutHandler,
	sweepAskUserTimeouts,
} from "@lifediary/agent/ask-user-timeout.ts";
import {
	ASK_TIMEOUT_MARKER,
	askUserTimeoutInstruction,
	askUserTimeoutSecondsOfInstruction,
	stripAskUserTimeoutInstruction,
} from "@lifediary/agent/agent/turn-gate.ts";

/**
 * 提问超时结算器（2026-12-02）：到期才结算、只续跑一次、0 = 不限制、抛错不外抛。
 * 全部构造现成的 deadline，不 sleep；approval store 单例指到临时目录。
 */
const dir = mkdtempSync(join(tmpdir(), "ask-user-timeout-"));
process.env.AGENT_APPROVALS_PATH = join(dir, "approvals.json");

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();

const NOW = Date.now();

function createAsk(callId: string, conversationId: number, timeoutMs: number): void {
	approvalStore().create({
		callId,
		conversationId,
		tool: "ask_user",
		args: JSON.stringify({ question: "走哪条路？" }),
		timeoutMs,
		kind: "ask_user",
	});
}

test("扫描间隔是 5 秒（unref 定时器由启动处挂）", () => {
	assert.equal(ASK_USER_TIMEOUT_TICK_MS, 5_000);
});

test("超时指令外壳：模型看到完整指令，回读折成一行可见说明", () => {
	const instruction = askUserTimeoutInstruction(120);
	assert.ok(instruction.startsWith(`${ASK_TIMEOUT_MARKER}\n`), "首行是不可误判的固定标记");
	assert.match(instruction, /用户在 120 秒内没有回答你的问题（提问已超时）。/);
	assert.equal(askUserTimeoutSecondsOfInstruction(instruction), 120);
	assert.equal(
		stripAskUserTimeoutInstruction(instruction),
		"（提问超时：用户 120 秒未回应，模型已自行继续）",
	);
	// 普通用户正文原样返回
	assert.equal(stripAskUserTimeoutInstruction("帮我看看这个"), "帮我看看这个");
	assert.equal(askUserTimeoutSecondsOfInstruction("帮我看看这个"), null);
});

test("防误判：没有固定标记的真实用户消息一律原样返回", () => {
	const lookalike =
		"用户在 120 秒内没有回答你的问题（提问已超时）。不要再等，也不要重复问；" +
		"根据已有信息自行判断继续或收尾，并在回复里说明你按什么假设继续的。";
	assert.equal(askUserTimeoutSecondsOfInstruction(lookalike), null, "以「用户在 」开头也不算");
	assert.equal(stripAskUserTimeoutInstruction(lookalike), lookalike);
	// 正文里含关键片段、甚至标记出现在行中（不是独立一行）也不算
	const containing = "这段是我粘贴的日志：用户在 5 秒内没有回答你的问题（提问已超时）。";
	assert.equal(askUserTimeoutSecondsOfInstruction(containing), null);
	assert.equal(stripAskUserTimeoutInstruction(containing), containing);
	const inlineMarker = `开头文字 ${ASK_TIMEOUT_MARKER} 用户在 5 秒内没有回答你的问题（提问已超时）。`;
	assert.equal(askUserTimeoutSecondsOfInstruction(inlineMarker), null, "标记必须独立一行");
	assert.equal(stripAskUserTimeoutInstruction(inlineMarker), inlineMarker);
	// 有标记但正文形状不对，也不算
	const markerOnly = `${ASK_TIMEOUT_MARKER}\n这是我自己的话`;
	assert.equal(askUserTimeoutSecondsOfInstruction(markerOnly), null);
	assert.equal(stripAskUserTimeoutInstruction(markerOnly), markerOnly);
});

test("未到期不动", () => {
	const calls: number[] = [];
	installAskUserTimeoutHandler((conversationId) => {
		calls.push(conversationId);
	});
	createAsk("not-due", 201, 60_000);
	const result = sweepAskUserTimeouts(NOW);
	assert.deepEqual(result, { expired: 0, continued: 0 });
	assert.equal(calls.length, 0);
	assert.equal(approvalStore().pendingOf(201).length, 1);
});

test("到期结算一次并续跑一次；同一 callId 不重复", () => {
	const calls: { conversationId: number; text: string }[] = [];
	installAskUserTimeoutHandler((conversationId, text) => {
		calls.push({ conversationId, text });
	});
	createAsk("due-1", 202, -1_000);

	const first = sweepAskUserTimeouts(NOW);
	assert.deepEqual(first, { expired: 1, continued: 1 });
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.conversationId, 202);
	assert.match(calls[0]!.text, /用户在 1 秒内没有回答你的问题/);
	assert.match(calls[0]!.text, /自行判断继续或收尾/);
	assert.equal(approvalStore().recordOf("due-1")?.status, "timeout");

	const second = sweepAskUserTimeouts(NOW + 60_000);
	assert.deepEqual(second, { expired: 0, continued: 0 });
	assert.equal(calls.length, 1, "同一 callId 只续跑一次");
});

test("0 = 不限制：远期 deadline 永远不结算", () => {
	const calls: number[] = [];
	installAskUserTimeoutHandler((conversationId) => {
		calls.push(conversationId);
	});
	createAsk("unlimited", 203, Date.UTC(9999, 11, 31) - Date.now());
	const result = sweepAskUserTimeouts(Date.now());
	assert.deepEqual(result, { expired: 0, continued: 0 });
	assert.equal(calls.length, 0);
	assert.equal(approvalStore().pendingOf(203).length, 1);
});

test("已答 / 已中止的提问不动；普通审批不在此列", () => {
	const calls: number[] = [];
	installAskUserTimeoutHandler((conversationId) => {
		calls.push(conversationId);
	});
	createAsk("answered", 204, -1_000);
	approvalStore().answer("answered", "走国道");
	createAsk("aborted", 205, -1_000);
	approvalStore().expire("aborted", "aborted");
	// 普通审批（kind 缺省 = approval）就算 deadline 过期，也不归这里管
	approvalStore().create({
		callId: "approval-due",
		conversationId: 206,
		tool: "bash",
		args: "{}",
		timeoutMs: -1_000,
	});

	const result = sweepAskUserTimeouts(NOW);
	assert.deepEqual(result, { expired: 0, continued: 0 });
	assert.equal(calls.length, 0);
	assert.equal(approvalStore().recordOf("answered")?.status, "answered");
	assert.equal(approvalStore().recordOf("aborted")?.status, "aborted");
	assert.equal(approvalStore().recordOf("approval-due")?.status, "pending");
});

test("续跑抛错不外抛：提问仍然结算成 timeout", () => {
	installAskUserTimeoutHandler(() => {
		throw new Error("handler boom");
	});
	createAsk("throw", 207, -1_000);
	const result = sweepAskUserTimeouts(NOW);
	// handler 同步抛错：提问已结算，但不计"续跑成功"
	assert.deepEqual(result, { expired: 1, continued: 0 });
	assert.equal(approvalStore().recordOf("throw")?.status, "timeout");
});

test("续跑异步失败不外抛（没有 unhandled rejection）", async () => {
	installAskUserTimeoutHandler(() => Promise.reject(new Error("async boom")));
	createAsk("reject", 208, -1_000);
	const result = sweepAskUserTimeouts(NOW);
	assert.deepEqual(result, { expired: 1, continued: 1 });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(approvalStore().recordOf("reject")?.status, "timeout");
});

test("清理临时审批库", () => {
	installAskUserTimeoutHandler(null);
	rmSync(dir, { recursive: true, force: true });
});
