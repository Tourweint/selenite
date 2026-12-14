import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@lifediary/shared";
import {
	AGENT_MESSAGE_ENTRY_KIND,
	agentMessageEntryOf,
	agentMessageOfEntry,
	isAgentMessageEntryKind,
	legacyAgentMessageOfText,
} from "./agent-message.ts";

/**
 * 2026-12-08 双向消息 P0：条目形状、坏数据安全网、旧前缀只读适配。
 * 纯函数，不启动 durable。
 */

function message(overrides: Partial<AgentMessage> = {}): AgentMessage {
	return {
		messageId: "6b0b06f2-3a15-4c4c-9a59-2f0f0f0f0f0f",
		threadId: "t-20261208-120000-abcd",
		from: { kind: "chief", id: "chief-uuid", name: "总管", domain: "总管" },
		to: { kind: "worker", id: "t-20261208-120000-abcd", name: "工人" },
		messageKind: "request",
		body: "把登录超时改一下，超时改 30s",
		status: "delivered",
		createdAt: "2026-12-08T12:00:00.000Z",
		...overrides,
	};
}

test("条目 roundtrip：出站 / 入站方向都保真", () => {
	for (const direction of ["in", "out"] as const) {
		const source = message({ messageKind: "report", body: "改完了" });
		const entry = agentMessageEntryOf(source, direction);
		assert.equal(entry.kind, AGENT_MESSAGE_ENTRY_KIND);
		assert.equal(entry.data.direction, direction);

		const back = agentMessageOfEntry(entry);
		assert.ok(back);
		assert.equal(back.direction, direction);
		assert.deepEqual(back.agent, source);
	}
});

test("条目 roundtrip：from / to 的 kind、id、name、domain 一个不丢", () => {
	const source = message({
		from: { kind: "partner", id: "p-1", name: "信使甲", domain: "inbox" },
		to: { kind: "chief", id: "c-1", name: "总管" },
		messageKind: "notice",
		status: "queued",
	});
	const back = agentMessageOfEntry(agentMessageEntryOf(source, "in"));
	assert.deepEqual(back?.agent.from, source.from);
	assert.deepEqual(back?.agent.to, source.to);
	assert.equal(back?.agent.status, "queued");
});

test("synthesized 标记：写进条目 data，回读保留；消息本体不受影响", () => {
	const source = message({ messageKind: "report", body: "外部最终输出" });
	const entry = agentMessageEntryOf(source, "in", { synthesized: true });
	assert.equal(entry.data.synthesized, true);
	assert.equal(entry.data.body, source.body);
	assert.equal("synthesized" in source, false, "AgentMessage 本体不加字段");

	const back = agentMessageOfEntry(entry);
	assert.equal(back?.synthesized, true);
	assert.deepEqual(back?.agent, source);
	assert.equal(agentMessageOfEntry(agentMessageEntryOf(source, "in"))?.synthesized, undefined);
});

test("条目判型：只认 agent.message", () => {
	assert.equal(isAgentMessageEntryKind(AGENT_MESSAGE_ENTRY_KIND), true);
	assert.equal(isAgentMessageEntryKind("relay.message"), false);
	assert.equal(isAgentMessageEntryKind("pi.user"), false);
});

test("坏数据返回 null 不抛：缺 data / 非对象 / 缺方向 / 字段不全", () => {
	const good = message();
	const cases: unknown[] = [
		{ kind: "agent.message" },
		{ kind: "agent.message", data: null },
		{ kind: "agent.message", data: "string" },
		{ kind: "agent.message", data: [] },
		{ kind: "agent.message", data: { ...good } }, // 没有 direction
		{ kind: "agent.message", data: { ...good, direction: "sideways" } },
		{ kind: "agent.message", data: { direction: "in", messageId: "only-id" } },
		{ kind: "other", data: { ...good, direction: "in" } },
	];
	for (const entry of cases) {
		assert.doesNotThrow(() => agentMessageOfEntry(entry as { kind?: string; data?: unknown }));
		assert.equal(agentMessageOfEntry(entry as { kind?: string; data?: unknown }), null);
	}
	// 空对象 / undefined 也不抛
	assert.equal(agentMessageOfEntry({}), null);
	assert.equal(agentMessageOfEntry({ kind: "agent.message", data: undefined }), null);
});

test("legacy：`【任务 <ticketId>】` → 工人(ticketId) → 总管，report", () => {
	const text = "【任务 t-20261208-120000-abcd】已完成：12/12 通过";
	const agent = legacyAgentMessageOfText(text, 1_766_000_000_000);
	assert.ok(agent);
	assert.equal(agent.legacy, true);
	assert.equal(agent.threadId, "t-20261208-120000-abcd");
	assert.deepEqual(agent.from, {
		kind: "worker",
		id: "t-20261208-120000-abcd",
		name: "工人",
	});
	assert.equal(agent.to.kind, "chief");
	assert.equal(agent.messageKind, "report");
	assert.equal(agent.body, "已完成：12/12 通过");
});

test("legacy：`【任务 <ticketId> · <domain>】` 同样认，ticketId 不吃领域", () => {
	const agent = legacyAgentMessageOfText("【任务 t-9 · 前端】派单失败，请稍后再试", 1);
	assert.equal(agent?.threadId, "t-9");
	assert.equal(agent?.from.id, "t-9");
	assert.equal(agent?.messageKind, "report");
});

test("legacy：`【汇报】` → 工人 → 总管，report", () => {
	const text = "【汇报】改完了，e2e 12/12 通过";
	const agent = legacyAgentMessageOfText(text, 1_766_000_000_100);
	assert.ok(agent);
	assert.equal(agent.from.kind, "worker");
	assert.equal(agent.to.kind, "chief");
	assert.equal(agent.messageKind, "report");
	assert.equal(agent.body, "改完了，e2e 12/12 通过");
	assert.ok(agent.threadId.startsWith("legacy-"));
});

test("legacy：`【留言】<name>：` → 总管(解析名字) → 工人，request，正文只取冒号后", () => {
	const agent = legacyAgentMessageOfText("【留言】总管：把登录超时改一下", 1_766_000_000_200);
	assert.ok(agent);
	assert.deepEqual(agent.from, { kind: "chief", id: "chief", name: "总管" });
	assert.equal(agent.to.kind, "worker");
	assert.equal(agent.messageKind, "request");
	assert.equal(agent.body, "把登录超时改一下");
	assert.equal(agent.legacy, true);
});

test("legacy：未知前缀 / 普通文本一律 null，不猜", () => {
	assert.equal(legacyAgentMessageOfText("【进度】进行中：拆好了", 1), null);
	assert.equal(legacyAgentMessageOfText("【验收标准】…", 1), null);
	assert.equal(legacyAgentMessageOfText("普通回答", 1), null);
	assert.equal(legacyAgentMessageOfText("", 1), null);
	// 前缀不在行首也不算
	assert.equal(legacyAgentMessageOfText("前面还有字【汇报】x", 1), null);
});

test("legacy：同一段文本 + 同一时刻每次生成同一个 messageId", () => {
	const text = "【汇报】结果一样";
	const first = legacyAgentMessageOfText(text, 1_766_000_000_300);
	const second = legacyAgentMessageOfText(text, 1_766_000_000_300);
	assert.equal(first?.messageId, second?.messageId);
	// uuid 形状（8-4-4-4-12）
	assert.match(first?.messageId ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
	// 时间不同 → 不同 id（不是纯正文哈希）
	const later = legacyAgentMessageOfText(text, 1_766_000_000_301);
	assert.notEqual(later?.messageId, first?.messageId);
});
