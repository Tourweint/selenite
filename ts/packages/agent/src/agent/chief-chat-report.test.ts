import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentMessage } from "@lifediary/shared";
import {
	chiefChatReportEnabled,
	chiefReportKey,
	deliverReportToVisibleChiefChat,
	pickVisibleChiefChat,
	readChiefReportReceipts,
	type ChiefChatCandidate,
} from "./chief-chat-report.ts";

/**
 * 工人汇报到可见总管聊天（2026-12-08）。
 *
 * 覆盖方案 §10 的三条硬口径：落点确定性、一次结算只投一次、开关关闭回到旧形态；
 * 另测"目标就是原会话"与投递失败不抛。
 */

function candidate(overrides: Partial<ChiefChatCandidate> & { conversationId: string }): ChiefChatCandidate {
	return {
		internalId: 1,
		chatKind: "chief",
		turns: 1,
		...overrides,
	};
}

function tempDir(): { dir: string; receipts: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-chief-report-"));
	return {
		dir,
		receipts: join(dir, "chief-report-receipts.json"),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test("落点：排除任务专线 / 执事专线 / 非 chief / 空壳", () => {
	const picked = pickVisibleChiefChat(
		[
			candidate({ conversationId: "task-t-1", internalId: 1 }),
			candidate({ conversationId: "partner-chief", internalId: 2 }),
			candidate({ conversationId: "worker-1", internalId: 3, chatKind: "worker" }),
			candidate({ conversationId: "empty-shell", internalId: 4, turns: 0 }),
			candidate({ conversationId: "named-empty", internalId: 5, turns: 0, title: "主对话" }),
		],
		{},
	);
	assert.deepEqual(picked, { externalId: "named-empty", internalId: 5 });
});

test("落点：无来源优先，同一池取最早创建", () => {
	const origins = {
		"branch-new": { source: "main-old", at: 1 },
	};
	const picked = pickVisibleChiefChat(
		[
			candidate({ conversationId: "branch-new", internalId: 900 }),
			candidate({ conversationId: "main-old", internalId: 397 }),
			candidate({ conversationId: "main-newer", internalId: 632 }),
		],
		origins,
	);
	// main-newer 也无来源；最早的主对话是 397。
	assert.deepEqual(picked, { externalId: "main-old", internalId: 397 });
});

test("落点：全部有来源时退回全部可见候选（仍取最早）", () => {
	const origins = {
		a: { source: "x", at: 1 },
		b: { source: "x", at: 1 },
	};
	const picked = pickVisibleChiefChat(
		[
			candidate({ conversationId: "b", internalId: 20 }),
			candidate({ conversationId: "a", internalId: 10 }),
		],
		origins,
	);
	assert.deepEqual(picked, { externalId: "a", internalId: 10 });
});

test("落点：没有可见总管会话返回 null（不新建）", () => {
	assert.equal(
		pickVisibleChiefChat([candidate({ conversationId: "partner-chief", internalId: 1 })], {}),
		null,
	);
	assert.equal(pickVisibleChiefChat([], {}), null);
});

test("开关：缺省关；显式 true / 1 / on 才开", () => {
	assert.equal(chiefChatReportEnabled({}), false);
	for (const raw of ["true", "1", "on", " TRUE ", "On"]) {
		assert.equal(chiefChatReportEnabled({ DELEGATION_REPORT_TO_CHIEF_CHAT: raw }), true, raw);
	}
	for (const raw of ["false", "0", "off", "yes", "ture", ""]) {
		assert.equal(chiefChatReportEnabled({ DELEGATION_REPORT_TO_CHIEF_CHAT: raw }), false, raw);
	}
});

test("投递：默认环境（未设开关）不写消息；显式 true 仍可投（回滚路径）", async () => {
	const { receipts, cleanup } = tempDir();
	const previous = process.env.DELEGATION_REPORT_TO_CHIEF_CHAT;
	try {
		delete process.env.DELEGATION_REPORT_TO_CHIEF_CHAT;
		const calls: Array<{ id: number; text: string }> = [];
		const deps = {
			resolve: async () => ({ externalId: "chief-main", internalId: 3971 }),
			say: async (id: number, text: string) => {
				calls.push({ id, text });
				return true;
			},
			receiptsPath: () => receipts,
		};
		const input = {
			originConversationId: 4328,
			ticketId: "t-default-off",
			phase: "done",
			text: "【任务 t-default-off】已完成：x",
		};
		assert.equal(await deliverReportToVisibleChiefChat(input, deps), "disabled");
		assert.equal(calls.length, 0, "默认环境不补投、不写消息");
		assert.equal(readChiefReportReceipts(receipts).length, 0);

		process.env.DELEGATION_REPORT_TO_CHIEF_CHAT = "true";
		assert.equal(await deliverReportToVisibleChiefChat(input, deps), "delivered");
		assert.equal(calls.length, 1, "显式 true = 仍可补投（手动维修 / 回滚路径）");
		assert.equal(calls[0]?.id, 3971);
	} finally {
		if (previous === undefined) delete process.env.DELEGATION_REPORT_TO_CHIEF_CHAT;
		else process.env.DELEGATION_REPORT_TO_CHIEF_CHAT = previous;
		cleanup();
	}
});

test("投递：新消息路径写同一封 agent.message，按 messageId 去重", async () => {
	const { receipts, cleanup } = tempDir();
	try {
		const written: Array<{ id: number; messageId: string }> = [];
		let said = 0;
		const agent = {
			messageId: "m-report-1",
			threadId: "t-1",
			from: { kind: "worker" as const, id: "t-1", name: "工人" },
			to: { kind: "chief" as const, id: "chief", name: "总管" },
			messageKind: "report" as const,
			body: "改完了",
			status: "delivered" as const,
			createdAt: "2026-12-08T12:00:00.000Z",
		};
		const deps = {
			enabled: () => true,
			resolve: async () => ({ externalId: "chief-main", internalId: 3971 }),
			say: async () => {
				said += 1;
				return true;
			},
			writeMessage: async (id: number, message: { messageId: string }) => {
				written.push({ id, messageId: message.messageId });
				return true;
			},
			receiptsPath: () => receipts,
		};
		const input = {
			originConversationId: 4328,
			ticketId: "t-1",
			phase: "done",
			text: "【任务 t-1】已完成：改完了",
			agent,
		};
		assert.equal(await deliverReportToVisibleChiefChat(input, deps), "delivered");
		assert.equal(await deliverReportToVisibleChiefChat(input, deps), "duplicate");
		assert.deepEqual(written, [{ id: 3971, messageId: "m-report-1" }]);
		assert.equal(said, 0, "新消息路径不再复制文本");
	} finally {
		cleanup();
	}
});

test("投递：执事派单方的汇报 to=partner 原样投可见总管聊天（同一 messageId）", async () => {
	// P2-B：补投仍用同一封消息；to 保持执事，不改写成总管——它在这里只是一条通知。
	const { receipts, cleanup } = tempDir();
	try {
		const written: Array<{ id: number; message: AgentMessage }> = [];
		const agent: AgentMessage = {
			messageId: "m-report-partner",
			threadId: "t-1",
			from: { kind: "worker", id: "t-1", name: "工人" },
			to: { kind: "partner", id: "p-1", name: "信使甲" },
			messageKind: "report",
			body: "改完了",
			status: "delivered",
			createdAt: "2026-12-08T12:00:00.000Z",
		};
		const status = await deliverReportToVisibleChiefChat(
			{
				originConversationId: 31,
				ticketId: "t-1",
				phase: "done",
				text: "【任务 t-1】已完成：改完了",
				agent,
			},
			{
				enabled: () => true,
				resolve: async () => ({ externalId: "chief-main", internalId: 3971 }),
				writeMessage: async (id, message) => {
					written.push({ id, message });
					return true;
				},
				receiptsPath: () => receipts,
			},
		);
		assert.equal(status, "delivered");
		assert.equal(written.length, 1);
		assert.equal(written[0]?.id, 3971);
		assert.equal(written[0]?.message.messageId, agent.messageId, "同一封消息，不复制");
		assert.deepEqual(written[0]?.message.to, { kind: "partner", id: "p-1", name: "信使甲" });
	} finally {
		cleanup();
	}
});

test("投递：一次结算只投一次，同键第二次 duplicate", async () => {
	const { receipts, cleanup } = tempDir();
	try {
		const calls: Array<{ id: number; text: string }> = [];
		const input = {
			originConversationId: 4328,
			ticketId: "t-20261206-200044-myjj",
			phase: "done",
			text: "【任务 t-20261206-200044-myjj】已完成：✓ 1/1 过。",
		};
		const deps = {
			enabled: () => true,
			resolve: async () => ({ externalId: "chief-main", internalId: 3971 }),
			say: async (id: number, text: string) => {
				calls.push({ id, text });
				return true;
			},
			receiptsPath: () => receipts,
		};
		assert.equal(await deliverReportToVisibleChiefChat(input, deps), "delivered");
		assert.equal(await deliverReportToVisibleChiefChat(input, deps), "duplicate");
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.id, 3971);
		assert.equal(calls[0]?.text, input.text);
		assert.equal(readChiefReportReceipts(receipts).length, 1);
	} finally {
		cleanup();
	}
});

test("投递：同一张单的 needs_you 与 done 是两次结算，各投一次", async () => {
	const { receipts, cleanup } = tempDir();
	try {
		const calls: string[] = [];
		const deps = {
			enabled: () => true,
			resolve: async () => ({ externalId: "chief-main", internalId: 3971 }),
			say: async (_id: number, text: string) => {
				calls.push(text);
				return true;
			},
			receiptsPath: () => receipts,
		};
		const base = { originConversationId: 4328, ticketId: "t-1" };
		assert.equal(
			await deliverReportToVisibleChiefChat(
				{ ...base, phase: "needs_you", text: "【任务 t-1】有一项需要你处理：选 A 还是 B" },
				deps,
			),
			"delivered",
		);
		assert.equal(
			await deliverReportToVisibleChiefChat(
				{ ...base, phase: "done", text: "【任务 t-1】已完成：好了" },
				deps,
			),
			"delivered",
		);
		assert.deepEqual(calls, [
			"【任务 t-1】有一项需要你处理：选 A 还是 B",
			"【任务 t-1】已完成：好了",
		]);
	} finally {
		cleanup();
	}
});

test("投递：目标就是原会话时不写第二条（same_chat），并记下已投", async () => {
	const { receipts, cleanup } = tempDir();
	try {
		let calls = 0;
		const deps = {
			enabled: () => true,
			resolve: async () => ({ externalId: "chief-main", internalId: 3971 }),
			say: async () => {
				calls += 1;
				return true;
			},
			receiptsPath: () => receipts,
		};
		const input = { originConversationId: 3971, ticketId: "t-2", phase: "done", text: "【任务 t-2】已完成：x" };
		assert.equal(await deliverReportToVisibleChiefChat(input, deps), "same_chat");
		assert.equal(await deliverReportToVisibleChiefChat(input, deps), "duplicate");
		assert.equal(calls, 0);
	} finally {
		cleanup();
	}
});

test("投递：开关关闭时 say / resolve 都不调", async () => {
	const { receipts, cleanup } = tempDir();
	try {
		let called = 0;
		const status = await deliverReportToVisibleChiefChat(
			{ originConversationId: 4328, ticketId: "t-3", phase: "done", text: "【任务 t-3】已完成：x" },
			{
				enabled: () => false,
				resolve: async () => {
					called += 1;
					return { externalId: "chief-main", internalId: 3971 };
				},
				say: async () => {
					called += 1;
					return true;
				},
				receiptsPath: () => receipts,
			},
		);
		assert.equal(status, "disabled");
		assert.equal(called, 0);
	} finally {
		cleanup();
	}
});

test("投递：没有可见总管会话 → no_target，不写 receipt", async () => {
	const { receipts, cleanup } = tempDir();
	try {
		const status = await deliverReportToVisibleChiefChat(
			{ originConversationId: 4328, ticketId: "t-4", phase: "done", text: "【任务 t-4】已完成：x" },
			{
				enabled: () => true,
				resolve: async () => null,
				say: async () => true,
				receiptsPath: () => receipts,
			},
		);
		assert.equal(status, "no_target");
		assert.equal(readChiefReportReceipts(receipts).length, 0);
	} finally {
		cleanup();
	}
});

test("投递：目标会话消失 / 写失败只返回状态，不抛、不记 receipt", async () => {
	const { receipts, cleanup } = tempDir();
	try {
		const deps = {
			enabled: () => true,
			resolve: async () => ({ externalId: "chief-main", internalId: 3971 }),
			receiptsPath: () => receipts,
		};
		assert.equal(
			await deliverReportToVisibleChiefChat(
				{ originConversationId: 4328, ticketId: "t-5", phase: "done", text: "【任务 t-5】已完成：x" },
				{ ...deps, say: async () => false },
			),
			"missing",
		);
		assert.equal(
			await deliverReportToVisibleChiefChat(
				{ originConversationId: 4328, ticketId: "t-6", phase: "done", text: "【任务 t-6】已完成：x" },
				{
					...deps,
					say: async () => {
						throw new Error("boom");
					},
				},
			),
			"error",
		);
		assert.equal(readChiefReportReceipts(receipts).length, 0);
	} finally {
		cleanup();
	}
});

test("receipts 坏文件按空处理；键随 phase / 正文变化", () => {
	const { receipts, cleanup } = tempDir();
	try {
		writeFileSync(receipts, "{ not json", "utf8");
		assert.deepEqual(readChiefReportReceipts(receipts), []);
		const a = chiefReportKey({ ticketId: "t", phase: "done", text: "x" });
		const b = chiefReportKey({ ticketId: "t", phase: "failed", text: "x" });
		const c = chiefReportKey({ ticketId: "t", phase: "done", text: "y" });
		assert.notEqual(a, b);
		assert.notEqual(a, c);
		assert.equal(a.length, 32);
	} finally {
		cleanup();
	}
});
