import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TicketResult } from "@lifediary/chancellor";

/**
 * 直派任务汇报落点回归（2026-12-12）。
 *
 * 缺陷：直派任务的 `emit` 不走全局 `emitDelegation`，worker-message 收不到它的
 * `agent_message`；2026-12-12 B3b 又在主 Harness 票上直接 `return`，于是工人
 * `reply(report)` 被 settle 复用为终态，但任务专线里没有这条结论。
 *
 * 这里用真主 Harness（临时 SQLite + 临时 providers）建 `task-<id>` 专线，
 * 假 `run` 按 chancellor 事件顺序发一条 report；断言 transcript 里能看到它。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-direct-report-"));
const workRoot = join(root, "runs");
mkdirSync(workRoot, { recursive: true });
const providersPath = join(root, "providers.json");
writeFileSync(
	providersPath,
	`${JSON.stringify({
		schemaVersion: 1,
		providers: [
			{
				id: "alpha",
				name: "Alpha",
				baseUrl: "https://alpha.example/v1",
				keyEnv: "ALPHA_KEY",
				models: ["mA"],
				modelMeta: { mA: { contextWindow: 64_000, maxTokens: 2_048 } },
				createdAt: "2026-12-12T00:00:00.000Z",
			},
		],
	})}\n`,
);

process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHANCELLOR_WORK_ROOT = workRoot;
process.env.MEMORY_ENABLED = "false";
process.env.CHANCELLOR_ENABLED = "false";
process.env.AGENT_MESSAGE_ENABLED = "true";
process.env.TASK_SESSION_UNIFY = "host-main";
process.env.LLM_PROVIDER = "";
process.env.LLM_API_KEY = "global-test-key";
process.env.ALPHA_KEY = "alpha-test-key";
process.env.PROVIDERS_CONFIG = "true";
process.env.PROVIDERS_PATH = providersPath;
process.env.MODEL_RUNTIME_PATH = join(root, "runtime.json");
process.env.MODEL_VARIANT_PRESEEDED = "true";

const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
const conversations = await import("./task-conversation.ts");
const { directTaskRuntime } = await import("./direct-task.ts");
const { startDelegation } = await import("./delegation-start-delegation.ts");

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 没开过 */
	}
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	} catch {
		/* Windows 句柄延迟释放：留给系统清 */
	}
});

/** 主 Harness 票夹具：显式 `session.json store:"main"`，让路由判定为执行会话。 */
function seedMainHarnessTicket(ticketId: string): void {
	const ticketDir = join(workRoot, ticketId);
	mkdirSync(join(ticketDir, "01-task"), { recursive: true });
	writeFileSync(
		join(ticketDir, "ticket.json"),
		JSON.stringify({
			id: ticketId,
			prompt: "fixture",
			status: "running",
			employee: "host",
			created_at: new Date(0).toISOString(),
			updated_at: new Date(0).toISOString(),
		}),
		"utf8",
	);
	writeFileSync(
		join(ticketDir, "plan.json"),
		JSON.stringify({
			ticket: ticketId,
			ok: true,
			tasks: [
				{
					slug: "task-1",
					title: "任务 1",
					instruction: "写 REPORT",
					doneWhen: "REPORT 存在",
					writes: [],
					dependsOn: [],
				},
			],
		}),
		"utf8",
	);
	writeFileSync(
		join(ticketDir, "01-task", "session.json"),
		JSON.stringify({ conversationId: 1, store: "main" }),
		"utf8",
	);
}

test("直派任务跑完：任务专线 transcript 里有工人 report 结论（主 Harness 票）", async () => {
	const ticketId = "T-direct-report";
	seedMainHarnessTicket(ticketId);

	const chat = await conversations.ensureTaskConversation(ticketId);
	assert.ok(chat, "任务专线必须能建起来");

	const workerReport = {
		messageId: "m-direct-report",
		threadId: ticketId,
		from: { kind: "worker" as const, id: ticketId, name: "工人" },
		to: { kind: "chief" as const, id: "chief", name: "总管" },
		messageKind: "report" as const,
		body: "结论：三处汇报丢失已修，单测通过。",
		status: "delivered" as const,
		createdAt: "2026-12-12T02:03:04.000Z",
	};

	const runtime = directTaskRuntime({
		// 假 chancellor：与真实事件顺序一致——先出单号，工人 reply(report)，再终态 done。
		run: (_request, options) => {
			options.onEvent?.({ type: "ticket", ticketId, message: "已受理" });
			options.onEvent?.({ type: "agent_message", ticketId, agentMessage: workerReport });
			return Promise.resolve({
				ticketId,
				status: "done",
				line: workerReport.body,
				tasks: [],
			} as TicketResult);
		},
		isCanceled: () => false,
		log: () => undefined,
	});

	const { outcome } = startDelegation(
		{
			conversationId: chat.internalId,
			domain: "",
			requirement: "修一处汇报丢失",
			ticketId,
			sender: { kind: "chief", name: "主人" },
			skipMessageMirror: true,
		},
		runtime,
	);
	await outcome;
	// appendTaskEvent 是排队异步写；让出几拍微任务让它落到 durable。
	await new Promise((resolve) => setTimeout(resolve, 50));

	const messages = await conversations.readTaskMessages(ticketId);
	const conclusion = messages.find((message) => message.body === workerReport.body);
	assert.ok(conclusion, `任务会话里必须有这条 report；实际消息：${JSON.stringify(messages)}`);
	assert.equal(conclusion?.body, workerReport.body, "结论正文不能丢");
});
