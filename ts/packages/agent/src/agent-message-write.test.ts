/**
 * Agent 消息写入缝单测（2026-12-08 双向消息 P1）。
 *
 * 只测"条目形状与模型可见性"这一层：不打开 durable、不碰真实会话库。
 * 入站带 user 模型消息（接收方看得见），出站不带（发送方只看到工具调用 + ack）；
 * 会话不存在返回 false，不抛。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@lifediary/shared";
import {
	agentMessageEnabled,
	agentMessageModelText,
	writeAgentMessageInChat,
	writeAgentMessageInConversation,
} from "./agent-message-write.ts";
import type { ResolvedChat } from "./agent/shared.ts";

function message(overrides: Partial<AgentMessage> = {}): AgentMessage {
	return {
		messageId: "m-1",
		threadId: "t-1",
		from: { kind: "chief", id: "chief", name: "总管" },
		to: { kind: "worker", id: "t-1", name: "工人" },
		messageKind: "request",
		body: "把按钮改成蓝色",
		status: "delivered",
		createdAt: "2026-12-08T10:00:00.000Z",
		...overrides,
	};
}

interface CapturedEntry {
	kind?: string;
	data?: Record<string, unknown>;
	model?: Array<{ role?: string; content?: unknown; timestamp?: number }>;
}

function fakeChat(captured: CapturedEntry[]): ResolvedChat {
	return {
		internalId: 7,
		externalId: "c7",
		conversation: {
			submit: async (operation: { entry?: CapturedEntry }) => {
				captured.push(operation.entry ?? {});
				return {};
			},
		},
	} as unknown as ResolvedChat;
}

test("回滚开关：缺省开；false / 0 / off 才关", () => {
	assert.equal(agentMessageEnabled({}), true);
	assert.equal(agentMessageEnabled({ AGENT_MESSAGE_ENABLED: "true" }), true);
	assert.equal(agentMessageEnabled({ AGENT_MESSAGE_ENABLED: "false" }), false);
	assert.equal(agentMessageEnabled({ AGENT_MESSAGE_ENABLED: "0" }), false);
	assert.equal(agentMessageEnabled({ AGENT_MESSAGE_ENABLED: "OFF" }), false);
});

test("模型侧正文：点明来源，正文原话不被改写", () => {
	const text = agentMessageModelText(message({ from: { kind: "worker", id: "t-1", name: "工人" } }));
	assert.match(text, /\[来源\]/);
	assert.match(text, /「工人」/);
	assert.match(text, /工人/);
	assert.match(text, /不是主人本人输入/);
	assert.ok(text.endsWith("把按钮改成蓝色"), "正文原话必须原样在末尾");
});

test("入站条目：带 user 模型消息，让接收方模型看见", async () => {
	const captured: CapturedEntry[] = [];
	const agent = message({
		from: { kind: "worker", id: "t-1", name: "工人" },
		to: { kind: "chief", id: "chief", name: "总管" },
		messageKind: "report",
		body: "改完了",
	});
	await writeAgentMessageInChat(fakeChat(captured), { agent, direction: "in" });

	const entry = captured[0];
	assert.ok(entry);
	assert.equal(entry.kind, "agent.message");
	assert.equal(entry.data?.direction, "in");
	assert.equal(entry.data?.messageId, "m-1");
	assert.equal(entry.data?.body, "改完了");
	assert.equal(entry.model?.length, 1);
	assert.equal(entry.model?.[0]?.role, "user");
	assert.match(String(entry.model?.[0]?.content), /「工人」/);
	assert.match(String(entry.model?.[0]?.content), /改完了/);
	assert.equal(entry.model?.[0]?.timestamp, Date.parse("2026-12-08T10:00:00.000Z"));
});

test("出站条目：不写 model，只做展示 / 簿记", async () => {
	const captured: CapturedEntry[] = [];
	await writeAgentMessageInChat(fakeChat(captured), {
		agent: message(),
		direction: "out",
	});

	const entry = captured[0];
	assert.ok(entry);
	assert.equal(entry.kind, "agent.message");
	assert.equal(entry.data?.direction, "out");
	assert.equal(entry.data?.messageId, "m-1");
	assert.equal(entry.model, undefined, "发送方模型只看到工具调用 + ack，不再进一条消息");
});

test("会话不存在返回 false，不抛", async () => {
	const outcome = await writeAgentMessageInConversation(
		999,
		{ agent: message(), direction: "out" },
		{ openChat: async () => null },
	);
	assert.equal(outcome, false);
});

test("会话存在时写入并返回 true", async () => {
	const captured: CapturedEntry[] = [];
	const outcome = await writeAgentMessageInConversation(
		7,
		{ agent: message(), direction: "out" },
		{ openChat: async () => fakeChat(captured) },
	);
	assert.equal(outcome, true);
	assert.equal(captured.length, 1);
	assert.equal(captured[0]?.kind, "agent.message");
});
