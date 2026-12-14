import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentMessage } from "@lifediary/shared";
import type { DelegationReport } from "@lifediary/agent/delegation-vocab.ts";
import {
	resetAgentMessageDeliveriesForTest,
} from "@lifediary/agent/agent-message-write.ts";
import { reportDelegationResult } from "@lifediary/agent/agent/lifecycle-thinking.ts";
import type { TicketResult } from "@lifediary/chancellor";
import { emitDelegation } from "./delegation-delegation-kickoff.ts";
import { startDelegation } from "./delegation-start-delegation.ts";
import {
	initWorkerMessageRouting,
	resetWorkerMessageRoutingForTest,
} from "./worker-message.ts";

/**
 * 汇报送达兜底 + 可见总管补投（2026-12-12）。
 *
 * - owner 写入失败时，settle 复用的消息不能算"已交付"：delivery=false →
 *   reportDelegationResult 走 sayInConversation 旧文本路径补写；
 * - 写回成功后按 `DELEGATION_REPORT_TO_CHIEF_CHAT` 开关补投可见总管，同一
 *   messageId 只投一次（复用 receipts 去重）。
 */

process.env.AGENT_MESSAGE_ENABLED = "true";

function reportMessage(overrides: Partial<AgentMessage> = {}): AgentMessage {
	return {
		messageId: "m-report-delivery",
		threadId: "T-report-delivery",
		from: { kind: "worker", id: "T-report-delivery", name: "工人" },
		to: { kind: "chief", id: "chief", name: "总管" },
		messageKind: "report",
		body: "结论：修好了，测试通过。",
		status: "delivered",
		createdAt: "2026-12-12T03:04:05.000Z",
		...overrides,
	};
}

function settledReport(agent: AgentMessage): DelegationReport {
	return {
		ticketId: agent.threadId,
		phase: "done",
		text: "【任务】修好了，测试通过。",
		messageId: agent.messageId,
		messageKind: "report",
		body: agent.body,
		agent,
		alreadyDelivered: true,
	};
}

test("owner 写入抛错：settle 复用的 report 带 delivery=false，改用旧文本路径补写", async () => {
	resetWorkerMessageRoutingForTest();
	resetAgentMessageDeliveriesForTest();
	const logs: string[] = [];
	initWorkerMessageRouting({
		writeOwner: async () => {
			throw new Error("storage locked");
		},
		mirror: () => undefined,
		log: () => undefined,
	});
	try {
		const agent = reportMessage();
		const reports: DelegationReport[] = [];
		const { outcome } = startDelegation(
			{ conversationId: 41, domain: "", requirement: "修一处汇报丢失" },
			{
				run: (_request, options) => {
					options.onEvent?.({ type: "ticket", ticketId: agent.threadId, message: "已受理" });
					options.onEvent?.({
						type: "agent_message",
						ticketId: agent.threadId,
						agentMessage: agent,
					});
					return Promise.resolve({
						ticketId: agent.threadId,
						status: "done",
						line: agent.body,
						tasks: [],
					} as TicketResult);
				},
				emit: emitDelegation,
				mirror: () => undefined,
				report: (_conversationId, report) => reports.push(report),
				autoReport: true,
			},
		);
		await outcome;

		const settleReport = reports.at(-1);
		assert.ok(settleReport, "settle 必须把复用的 report 交给写入端");
		assert.equal(settleReport?.alreadyDelivered, true);
		assert.ok(settleReport?.delivery, "复用消息必须带真实投递承诺");

		const written: Array<{ conversationId: number; text: string }> = [];
		const status = await reportDelegationResult(41, settleReport!, {
			say: async (conversationId, text) => {
				written.push({ conversationId, text });
				return true;
			},
			chief: { enabled: () => false },
			log: (line) => logs.push(line),
		});

		assert.equal(status, "ok", "补写成功仍按送达记账");
		assert.deepEqual(written, [{ conversationId: 41, text: agent.body }], "父会话要看到等价结论文本");
		assert.ok(
			logs.some((line) => /汇报没有真正写进会话/.test(line)),
			"服务端日志要留下写失败 / 补写说明",
		);
	} finally {
		resetWorkerMessageRoutingForTest();
		resetAgentMessageDeliveriesForTest();
	}
});

test("自动补投：开关开 → 一次写回后可见总管多一条；重复结算不重复投", async () => {
	const receiptsPath = join(mkdtempSync(join(tmpdir(), "lifediary-chief-receipts-")), "receipts.json");
	const delivered: string[] = [];
	const chief = {
		enabled: () => true,
		resolve: async () => ({ externalId: "chief-main", internalId: 2 }),
		writeMessage: async (_conversationId: number, agent: AgentMessage) => {
			delivered.push(agent.messageId);
			return true;
		},
		receiptsPath: () => receiptsPath,
	};
	const agent = reportMessage({ messageId: "m-chief-mirror" });
	const report = settledReport(agent);

	const first = await reportDelegationResult(41, report, {
		say: async () => true,
		chief,
		log: () => undefined,
	});
	const second = await reportDelegationResult(41, report, {
		say: async () => true,
		chief,
		log: () => undefined,
	});

	assert.equal(first, "ok");
	assert.equal(second, "ok");
	assert.deepEqual(delivered, [agent.messageId], "同一 messageId 只镜像一次");
});

test("自动补投：开关关 → 不投可见总管", async () => {
	const delivered: string[] = [];
	const chief = {
		enabled: () => false,
		resolve: async () => ({ externalId: "chief-main", internalId: 2 }),
		writeMessage: async (_conversationId: number, agent: AgentMessage) => {
			delivered.push(agent.messageId);
			return true;
		},
	};
	const status = await reportDelegationResult(41, settledReport(reportMessage()), {
		say: async () => true,
		chief,
		log: () => undefined,
	});

	assert.equal(status, "ok");
	assert.deepEqual(delivered, [], "缺省关（只有显式 true/1/on 才补投）");
});
