import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@lifediary/shared";
import { emitDelegation } from "./delegation-delegation-kickoff.ts";
import { agentMessageDeliveryOf } from "@lifediary/agent/agent-message-write.ts";
import {
	handleWorkerAgentMessage,
	initWorkerMessageRouting,
	resetWorkerMessageRoutingForTest,
	workerMessageOf,
	type WorkerMessageDeps,
} from "./worker-message.ts";

/**
 * 工人消息落点（2026-12-08 P2-A；2026-12-15 档 1 单一事实源，档 4 删旧镜像）：
 * 只写真实 owner 会话（总管 / 执事），不写任务展示镜像，不做 ownerIsExecution 特判。
 */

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
		log: (line) => logs.push(line),
		...overrides,
	};
	return { deps, owners, logs };
}

test("只写 owner 会话（direction=in），不写任务展示镜像", async () => {
	const { deps, owners, logs } = fakeDeps();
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
	assert.equal(logs.length, 0);
});

test("外部终态合成：owner 一条，data 带 synthesized 标记", async () => {
	const { deps, owners } = fakeDeps();
	const message = sample({ messageKind: "report", body: "外部 CLI 的最终输出" });
	await handleWorkerAgentMessage(
		{ type: "agent_message", message, direction: "in", synthesized: true },
		42,
		deps,
	);
	assert.equal(owners.length, 1, "owner 会话只写一条");
	assert.equal(owners[0]?.synthesized, true, "owner 条目的 data 也要能标记");
});

test("普通工人回话不带 synthesized 标记", async () => {
	const { deps, owners } = fakeDeps();
	await handleWorkerAgentMessage(
		{ type: "agent_message", message: sample({ messageKind: "report" }), direction: "in" },
		42,
		deps,
	);
	assert.equal(owners[0]?.synthesized, undefined);
});

test("只认入站 + 工人发的：out 投影 / 总管的话都不落库", async () => {
	const { deps, owners } = fakeDeps();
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
});

test("终态汇报（settle 带 terminal）：跳过，不和 reportDelegationResult 重复写", async () => {
	const { deps, owners } = fakeDeps();
	await handleWorkerAgentMessage(
		{ type: "agent_message", message: sample({ messageKind: "report" }), direction: "in", terminal: true },
		42,
		deps,
	);
	assert.equal(owners.length, 0, "settle 的汇报自己写 owner，全局订阅不能写第二遍");
});

test("坏消息：只 warn，不写库、不抛", async () => {
	const { deps, owners, logs } = fakeDeps();
	await handleWorkerAgentMessage(
		{ type: "agent_message", message: { foo: "bar" } as unknown as AgentMessage, direction: "in" },
		7,
		deps,
	);
	assert.equal(owners.length, 0);
	assert.equal(logs.length, 1);
	assert.match(logs[0] ?? "", /消息形状不对/);
});

test("owner 投递失败仍触发 settle 兜底（delivery 为 false）", async () => {
	const { deps, logs } = fakeDeps({
		writeOwner: async () => {
			throw new Error("storage locked");
		},
	});
	const message = sample({ messageId: "m-fail-1", messageKind: "report", body: "阶段完成" });
	await handleWorkerAgentMessage(
		{ type: "agent_message", message, direction: "in" },
		9,
		deps,
	);
	assert.equal(await agentMessageDeliveryOf(message.messageId), false, "owner 写失败 = 未交付");
	assert.equal(logs.length, 1);
	assert.match(logs[0] ?? "", /写 owner 会话失败/);
});

test("owner 会话不存在：只 warn，不算异常，不阻 settle 复用", async () => {
	const { deps, logs } = fakeDeps({ writeOwner: async () => false });
	const message = sample({ messageId: "m-missing-1", messageKind: "report" });
	await handleWorkerAgentMessage(
		{ type: "agent_message", message, direction: "in" },
		5,
		deps,
	);
	assert.equal(logs.length, 1);
	assert.match(logs[0] ?? "", /不存在/);
	assert.equal(await agentMessageDeliveryOf(message.messageId), true, "无需投递，不阻复用");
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

		initWorkerMessageRouting(deps);
		emitDelegation(100, { type: "agent_message", message, direction: "in" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(owners.length, 2);
	} finally {
		resetWorkerMessageRoutingForTest();
	}
});

test("workerMessageOf：threadId = 工单号，缺省收件人是总管；支持 question", () => {
	const message = workerMessageOf({
		ticketId: "t-1",
		messageKind: "question",
		body: "选 A 还是 B",
		messageId: "m-1",
		createdAt: "2026-12-08T00:00:00.000Z",
	});
	assert.equal(message.threadId, "t-1");
	assert.equal(message.messageId, "m-1");
	assert.deepEqual(message.from, { kind: "worker", id: "t-1", name: "工人" });
	assert.deepEqual(message.to, { kind: "chief", id: "chief", name: "总管" });
	assert.equal(message.messageKind, "question");
	assert.equal(message.status, "delivered");
});
