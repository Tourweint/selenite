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

test("外部运行时：输入行 + synthesized report 落主库 task-<id> 合成记录（无伪造步骤）", async () => {
	{
		const ticketId = "T-external-single";
		const ticketDir = join(workRoot, ticketId);
		mkdirSync(join(ticketDir, "01-task"), { recursive: true });
		writeFileSync(
			join(ticketDir, "ticket.json"),
			JSON.stringify({
				id: ticketId,
				prompt: "外部票同步",
				status: "running",
				employee: "claude-code",
				created_at: new Date(0).toISOString(),
				updated_at: new Date(0).toISOString(),
			}),
			"utf8",
		);
		writeFileSync(
			join(ticketDir, "01-task", "session.json"),
			JSON.stringify({ session_id: "external-sess-1" }),
			"utf8",
		);
		const synthReport = {
			messageId: "m-ext-synth-1",
			threadId: ticketId,
			from: { kind: "worker" as const, id: ticketId, name: "工人" },
			to: { kind: "chief" as const, id: "chief", name: "总管" },
			messageKind: "report" as const,
			body: "外部 CLI 终态输出",
			status: "delivered" as const,
			createdAt: "2026-12-15T03:04:05.000Z",
			synthesized: true as const,
		};
		const runtime = directTaskRuntime({
			run: (_request, options) => {
				options.onEvent?.({ type: "ticket", ticketId, message: "已受理" });
				options.onEvent?.({ type: "agent_message", ticketId, agentMessage: synthReport });
				return Promise.resolve({
					ticketId,
					status: "done",
					line: synthReport.body,
					tasks: [],
				} as TicketResult);
			},
			isCanceled: () => false,
			log: () => undefined,
		});
		const { outcome } = startDelegation(
			{
				conversationId: 0,
				domain: "",
				requirement: "把外部 CLI 的输出记下来",
				ticketId,
				executor: { employee: "claude-code", profile: {} },
				inputAuthor: { kind: "human", name: "主人" },
				sender: { kind: "chief", name: "主人" },
				skipMessageMirror: true,
			},
			runtime,
		);
		await outcome;
		const session = await import("@lifediary/agent/agent/session.ts");
		let chat: Awaited<ReturnType<typeof session.openChat>> = null;
		let messages: Awaited<ReturnType<typeof session.readTranscript>> = [];
		for (let attempt = 0; attempt < 40; attempt += 1) {
			chat = await session.openChat(`task-${ticketId}`);
			if (chat) {
				messages = await session.readTranscript(chat, 50);
				if (
					messages.some((message) => message.agent?.messageId === synthReport.messageId) &&
					messages.some((message) => message.role === "user")
				) {
					break;
				}
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		assert.ok(chat, "输入行 / 合成报告写入时应按需建会话");
		const user = messages.find((message) => message.role === "user");
		assert.equal(user?.text, "把外部 CLI 的输出记下来", "输入行落主库合成记录（human 不加来源头）");
		const report = messages.find(
			(message) => message.agent?.messageId === synthReport.messageId,
		);
		assert.ok(report, "synthesized report 落主库合成记录");
		assert.equal(report!.synthesized, true);
		assert.equal(report!.agent?.messageKind, "report");
		assert.equal(report!.agent?.body, synthReport.body);
		assert.equal(
			messages.some((message) => (message.steps?.length ?? 0) > 0),
			false,
			"外部票不伪造工具步骤",
		);
		const { readTaskTranscript } = await import("./host-transcript.ts");
		const read = await readTaskTranscript({ workRoot, ticketId, limit: 50 });
		assert.ok(read.ok);
		if (read.ok) {
			assert.equal(read.store, "external");
			assert.equal(
				read.messages.filter((message) => message.agent?.messageId === synthReport.messageId)
					.length,
				1,
			);
		}
	}
});

test("单一事实源：直派不预建主库展示会话 / 不预写 pi.user；执行会话自写 report 经统一投影可读一次", async () => {
	{
		const ticketId = "T-direct-single";
		seedMainHarnessTicket(ticketId);
		const { openChat, openOrCreateChat } = await import("@lifediary/agent/agent/session.ts");
		const { readTaskTranscript } = await import("./host-transcript.ts");
		const { agentMessageEntryOf } = await import("@lifediary/agent/agent-message.ts");
		const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");

		// 不预建：主库没有 task-<票号> 会话。
		assert.equal(await openChat(`task-${ticketId}`), null, "直派不预建主库展示会话");

		// 模拟执行端：首条输入是 requirement（human，无来源前缀）+ 工人自写 report。
		const chat = await openOrCreateChat(`task-${ticketId}`, undefined, "task");
		const workerReport = {
			messageId: "m-direct-single-report",
			threadId: ticketId,
			from: { kind: "worker" as const, id: ticketId, name: "工人" },
			to: { kind: "chief" as const, id: "chief", name: "总管" },
			messageKind: "report" as const,
			body: "结论：直派单只留一份执行 transcript。",
			status: "delivered" as const,
			createdAt: "2026-12-15T02:03:04.000Z",
		};
		await chat.conversation.submit(
			{
				type: "write",
				entry: {
					kind: "pi.user",
					model: [{ role: "user", content: "修一处汇报丢失", timestamp: 1000 }],
				} as never,
			},
			BACKGROUND_CONTEXT,
		);
		const selfEntry = agentMessageEntryOf(workerReport, "out");
		await chat.conversation.submit(
			{ type: "write", entry: { kind: selfEntry.kind, data: selfEntry.data as never } },
			BACKGROUND_CONTEXT,
		);

		const read = await readTaskTranscript({ workRoot, ticketId, limit: 50 });
		assert.ok(read.ok);
		if (!read.ok) return;
		assert.equal(read.store, "main");
		const reports = read.messages.filter(
			(message) => message.agent?.messageId === workerReport.messageId,
		);
		assert.equal(reports.length, 1, "report 只出现一次");
		assert.equal(reports[0]!.text, workerReport.body);
		assert.ok(
			read.messages.some(
				(message) => message.text === "修一处汇报丢失" && message.author === undefined,
			),
		);
	}
});
