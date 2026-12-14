import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@lifediary/shared";
import { emitDelegation } from "./delegation-delegation-kickoff.ts";
import {
	handleWorkerAgentMessage,
	initWorkerMessageRouting,
	resetWorkerMessageRoutingForTest,
	workerMessageOf,
	type WorkerMessageDeps,
} from "./worker-message.ts";

/**
 * 工人消息落点（2026-12-08 P2-A）：owner 会话 + 任务专线各写一份，**不唤醒**；
 * 坏消息 / 落库失败只 warn，不影响工人执行。
 *
 * 全部走注入替身：不碰 durable、不起 Harness。
 */

// 消息落点受 P1 的回滚开关控制；这一组测试显式打开（进程内隔离即可）。
process.env.AGENT_MESSAGE_ENABLED = "true";

function sample(overrides: Partial<AgentMessage> = {}): AgentMessage {
	return {
		messageId: "11111111-1111-4111-8111-111111111111",
		threadId: "t-20261208-abc",
		from: { kind: "worker", id: "t-20261208-abc", name: "工人" },
		to: { kind: "chief", id: "chief", name: "总管" },
		messageKind: "progress",
		body: "改完一半，剩下测试",
		status: "delivered",
		createdAt: "2026-12-08T10:00:00.000Z",
		...overrides,
	};
}

function fakeDeps(overrides: Partial<WorkerMessageDeps> = {}) {
	const owners: Array<{
		conversationId: number;
		agent: AgentMessage;
		direction: string;
		synthesized?: boolean;
	}> = [];
	const mirrors: Array<{ ticketId: string; entry: Record<string, unknown> }> = [];
	const logs: string[] = [];
	const deps: WorkerMessageDeps = {
		writeOwner: async (conversationId, input) => {
			owners.push({
				conversationId,
				agent: input.agent,
				direction: input.direction,
				...(input.synthesized === true ? { synthesized: true } : {}),
			});
			return true;
		},
		mirror: (ticketId, entry) => {
			mirrors.push({ ticketId, entry: entry as unknown as Record<string, unknown> });
		},
		log: (line) => logs.push(line),
		...overrides,
	};
	return { deps, owners, mirrors, logs };
}

test("入站工人消息：写 owner 会话（direction=in）+ 任务专线（direction=out）", async () => {
	const { deps, owners, mirrors, logs } = fakeDeps();
	const message = sample();
	await handleWorkerAgentMessage(
		{ type: "agent_message", message, direction: "in" },
		42,
		deps,
	);

	assert.equal(owners.length, 1);
	assert.equal(owners[0]?.conversationId, 42);
	assert.equal(owners[0]?.direction, "in");
	assert.deepEqual(owners[0]?.agent, message);

	assert.equal(mirrors.length, 1);
	assert.equal(mirrors[0]?.ticketId, "t-20261208-abc", "专线按 threadId 落");
	assert.equal(mirrors[0]?.entry.entryKind, "agent.message");
	assert.equal(mirrors[0]?.entry.kind, "message");
	assert.equal(mirrors[0]?.entry.text, "改完一半，剩下测试");
	const data = mirrors[0]?.entry.data as Record<string, unknown>;
	assert.equal(data.direction, "out", "相对任务专线是工人说的话");
	assert.equal(data.messageId, message.messageId, "两端共享 messageId");
	assert.equal(logs.length, 0, "正常路径不该告警");
});

test("外部终态合成：owner + 任务专线各一条，data 带 synthesized 标记", async () => {
	const { deps, owners, mirrors } = fakeDeps();
	const message = sample({ messageKind: "report", body: "外部 CLI 的最终输出" });
	await handleWorkerAgentMessage(
		{ type: "agent_message", message, direction: "in", synthesized: true },
		42,
		deps,
	);

	assert.equal(owners.length, 1, "owner 会话只写一条");
	assert.equal(owners[0]?.synthesized, true, "owner 条目的 data 也要能标记");
	assert.equal(mirrors.length, 1, "任务专线只写一条");
	const data = mirrors[0]?.entry.data as Record<string, unknown>;
	assert.equal(data.messageId, message.messageId, "两端共享 messageId");
	assert.equal(data.direction, "out");
	assert.equal(data.synthesized, true, "任务专线条目 data 带合成标记");
});

test("普通工人回话不带 synthesized 标记", async () => {
	const { deps, owners, mirrors } = fakeDeps();
	await handleWorkerAgentMessage(
		{ type: "agent_message", message: sample({ messageKind: "report" }), direction: "in" },
		42,
		deps,
	);
	assert.equal(owners[0]?.synthesized, undefined);
	const data = mirrors[0]?.entry.data as Record<string, unknown>;
	assert.equal(data.synthesized, undefined);
});

test("只认入站 + 工人发的：out 投影 / 总管的话都不落库", async () => {
	const { deps, owners, mirrors } = fakeDeps();
	await handleWorkerAgentMessage(
		{ type: "agent_message", message: sample(), direction: "out" },
		42,
		deps,
	);
	await handleWorkerAgentMessage(
		{
			type: "agent_message",
			message: sample({ from: { kind: "chief", id: "chief", name: "总管" } }),
			direction: "in",
		},
		42,
		deps,
	);
	assert.equal(owners.length, 0);
	assert.equal(mirrors.length, 0);
});

test("终态汇报（settle 带 terminal）：跳过，不和 reportDelegationResult 重复写", async () => {
	const { deps, owners, mirrors } = fakeDeps();
	await handleWorkerAgentMessage(
		{ type: "agent_message", message: sample({ messageKind: "report" }), direction: "in", terminal: true },
		42,
		deps,
	);
	assert.equal(owners.length, 0, "settle 的汇报自己写 owner，全局订阅不能写第二遍");
	assert.equal(mirrors.length, 0, "settle 已镜像过任务专线");
});

test("坏消息：只 warn，不写库、不抛", async () => {
	const { deps, owners, mirrors, logs } = fakeDeps();
	await handleWorkerAgentMessage(
		{ type: "agent_message", message: { foo: "bar" } as unknown as AgentMessage, direction: "in" },
		7,
		deps,
	);
	assert.equal(owners.length, 0);
	assert.equal(mirrors.length, 0);
	assert.equal(logs.length, 1);
	assert.match(logs[0] ?? "", /消息形状不对/);
});

test("owner 会话写失败：warn 后继续写任务专线（旁路失败不挡主链路）", async () => {
	const { deps, mirrors, logs } = fakeDeps({
		writeOwner: async () => {
			throw new Error("storage locked");
		},
	});
	await handleWorkerAgentMessage(
		{ type: "agent_message", message: sample({ messageKind: "report", body: "阶段完成" }), direction: "in" },
		9,
		deps,
	);
	assert.equal(mirrors.length, 1, "owner 写失败不该吞掉专线投影");
	assert.equal(logs.length, 1);
	assert.match(logs[0] ?? "", /写 owner 会话失败/);
});

test("owner 会话不存在：writeOwner 返回 false 只 warn，不算异常", async () => {
	const { deps, logs } = fakeDeps({ writeOwner: async () => false });
	await handleWorkerAgentMessage(
		{ type: "agent_message", message: sample(), direction: "in" },
		5,
		deps,
	);
	assert.equal(logs.length, 1);
	assert.match(logs[0] ?? "", /不存在/);
});

test("initWorkerMessageRouting：订阅一次，重复调用不重复落库；reset 可摘除", async () => {
	resetWorkerMessageRoutingForTest();
	try {
		const { deps, owners } = fakeDeps();
		initWorkerMessageRouting(deps);
		const message = sample();
		emitDelegation(100, { type: "agent_message", message, direction: "in" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(owners.length, 1);

		// 幂等：再调一次不会挂第二个订阅（否则同一条消息写两次）。
		initWorkerMessageRouting(deps);
		emitDelegation(100, { type: "agent_message", message, direction: "in" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(owners.length, 2);
	} finally {
		resetWorkerMessageRoutingForTest();
	}
});

test("workerMessageOf：threadId = 工单号，缺省收件人是总管", () => {
	const message = workerMessageOf({
		ticketId: "t-1",
		messageKind: "progress",
		body: "正文",
		messageId: "m-1",
		createdAt: "2026-12-08T00:00:00.000Z",
	});
	assert.equal(message.threadId, "t-1");
	assert.equal(message.messageId, "m-1");
	assert.deepEqual(message.from, { kind: "worker", id: "t-1", name: "工人" });
	assert.deepEqual(message.to, { kind: "chief", id: "chief", name: "总管" });
	assert.equal(message.messageKind, "progress");
	assert.equal(message.status, "delivered");
});
