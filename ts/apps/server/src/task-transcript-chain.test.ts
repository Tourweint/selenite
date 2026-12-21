/**
 * 工人会话「执行展示合一」正确链路端到端测试（2026-12-16 补，方案档 1–4 验收回归）。
 *
 * 覆盖 A（host-main 单 task 全链）、C（external 合成记录）、D（长期开关 / 旧 host 只读兼容）。
 * 用隔离临时目录 + 本地脚本模型 HTTP 服务（真实 Harness / 真实 HTTP 端点；
 * 不碰真实 `.data`、不连真实上游）。B（pool 票）在 `task-transcript-chain-pool.test.ts`。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";
import {
	hashFile,
	mtimeOf,
	sleep,
	startScriptedModelServer,
	waitFor,
	type ScriptedStep,
} from "./task-transcript-chain.test-support.ts";

const root = mkdtempSync(join(tmpdir(), "lifediary-task-chain-"));
const workRoot = join(root, "runs");
const hostDir = join(root, "worker-host");
const providersPath = join(root, "providers.json");
const executorPath = join(root, "executor.json");
const claudeScriptPath = join(root, "fake-claude.mjs");
mkdirSync(workRoot, { recursive: true });
mkdirSync(hostDir, { recursive: true });

const HOST_REQ = "HOST-MAIN-E2E 请完成主库单 task 全链路验证";
const HOST_REPORT_BODY = "host-main 工人终报：全部完成";
const HOST_FINAL_BODY = "host-main 助手正文：已完成目标卡并写入 REPORT。";
const HOST_RESUME_REQ = "请再补充一句结论";
const HOST_RESUME_BODY = "host-main 助手正文：返工已确认，结论不变。";
const HOST_OFF_REQ = "HOST-OFF-E2E 旧 host 只读投影验证";
const HOST_OFF_BODY = "旧 host 助手正文：REPORT 已写";
const EXTERNAL_REQ = "C-EXTERNAL-E2E 外部 CLI 合成记录";
const EXTERNAL_REQ_OFF = "C-EXTERNAL-OFF-E2E 外部 CLI 未合成";
const EXTERNAL_REPORT_BODY = "外部 CLI 终态输出";

const HOST_PLAN_STEPS = Array.from({ length: 30 }, (_unused, index) => ({
	text: `第 ${index + 1} 步：${"完成可验收产出".repeat(8)}`,
	status: index === 0 ? "doing" : "todo",
})) as Array<{ text: string; status: "todo" | "doing" | "done" }>;

const REPORT_READY = '```json\n{"status":"ready","summary":"已完成","artifacts":[]}\n```\n';

writeFileSync(
	claudeScriptPath,
	[
		'import { writeFileSync } from "node:fs";',
		`const report = ${JSON.stringify(REPORT_READY)};`,
		'writeFileSync("REPORT.md", report);',
		`process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: ${JSON.stringify(EXTERNAL_REPORT_BODY)}, session_id: "fake-external-session-42", is_error: false, permission_denials: [] }) + "\\n");`,
		"",
	].join("\n"),
	"utf8",
);

const scripts: Record<string, ScriptedStep[]> = {
	"HOST-MAIN-E2E": [
		() => ({ tool: { name: "write_plan", args: { steps: HOST_PLAN_STEPS } } }),
		({ taskDir }) => ({
			tool: {
				name: "write",
				args: { path: join(taskDir, "REPORT.md"), content: REPORT_READY },
			},
		}),
		() => ({ tool: { name: "reply", args: { messageKind: "report", body: HOST_REPORT_BODY } } }),
		() => ({ text: HOST_FINAL_BODY }),
		({ taskDir }) => ({
			tool: {
				name: "write",
				args: { path: join(taskDir, "REPORT.md"), content: REPORT_READY },
			},
		}),
		() => ({ text: HOST_RESUME_BODY }),
	],
	"HOST-OFF-E2E": [
		({ taskDir }) => ({
			tool: {
				name: "write",
				args: { path: join(taskDir, "REPORT.md"), content: REPORT_READY },
			},
		}),
		() => ({ text: HOST_OFF_BODY }),
	],
};

const modelServer = await startScriptedModelServer(scripts);

writeFileSync(
	providersPath,
	`${JSON.stringify(
		{
			schemaVersion: 1,
			providers: [
				{
					id: "alpha",
					name: "Alpha",
					baseUrl: modelServer.baseUrl,
					keyEnv: "ALPHA_KEY",
					models: ["mA"],
					modelMeta: { mA: { contextWindow: 64_000, maxTokens: 2_048 } },
					modelThinkingLevels: { mA: ["off", "low", "medium", "high", "xhigh", "max"] },
					createdAt: "2026-12-16T00:00:00.000Z",
				},
			],
		},
		null,
		2,
	)}\n`,
);
writeFileSync(
	executorPath,
	`${JSON.stringify(
		{
			employee: "host",
			loaded: ["pool", "host", "claude-code"],
			profiles: {
				host: { model: "mA", providerId: "alpha" },
				pool: { model: "mA", providerId: "alpha" },
				"claude-code": { bin: claudeScriptPath, permission: "full" },
			},
			custom: [],
		},
		null,
		2,
	)}\n`,
);

process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_GATE_AUDIT_PATH = join(root, "gate-blocks.jsonl");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.MEMORY_ENABLED = "false";
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHIEF_PARTNER = "false";
process.env.COMPANIONS_ENABLED = "false";
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.LIFEDIARY_DEFAULT_WORKSPACE = "off";
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.CHANCELLOR_WORK_ROOT = workRoot;
process.env.WORKER_HOST_DB_DIR = hostDir;
process.env.EXECUTOR_CONFIG_PATH = executorPath;
process.env.WORKER_PERSONA_PATH = join(root, "worker-persona.md");
process.env.WORKER_PERSONA_HOST_PATH = join(root, "worker-persona-host.md");
process.env.LLM_PROVIDER = "";
process.env.LLM_API_KEY = "local-test-key";
process.env.ALPHA_KEY = "alpha-test-key";
process.env.PROVIDERS_CONFIG = "true";
process.env.PROVIDERS_PATH = providersPath;
process.env.MODEL_RUNTIME_PATH = join(root, "runtime.json");
process.env.MODEL_VARIANT_PRESEEDED = "true";
process.env.CHANCELLOR_ENABLED = "true";
process.env.CHANCELLOR_EMPLOYEE = "host";
process.env.WORKER_RUNTIME = "host";
process.env.TASK_EXECUTOR_PICKER = "true";
process.env.AGENT_MESSAGE_ENABLED = "true";
delete process.env.TASK_SESSION_UNIFY;
delete process.env.CHAT_BRANCH_ENABLED;
delete process.env.EXTERNAL_REPORT_SYNTH;

const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();
const { installTaskChatDeletePort } = await import("./task-chat-delete-port.ts");
installTaskChatDeletePort();

const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
const session = await import("@lifediary/agent/agent/session.ts");
const { messageIdOf } = await import("@lifediary/agent/agent/session-transcript.ts");
const { CTX, Chats, ChatOrigins } = await import("@lifediary/agent/agent/shared.ts");
const { projectsStore, resetProjectsStoreForTest } = await import("@lifediary/agent/projects.ts");
const { runChancellor } = await import("@lifediary/chancellor");
const { setHostClient } = await import("@lifediary/chancellor/employee/host");
const { HostWorkerSupervisor } = await import("./host-worker/host-worker.ts");
const { mountDelegationApi } = await import("./delegation-mount.ts");
const { startDelegation } = await import("./delegation-start-delegation.ts");
const { directTaskRuntime } = await import("./direct-task.ts");
const {
	mountAgentChatBranchesApi,
	mountAgentChatEditApi,
	mountAgentChatMainApi,
	mountAgentChatReadApi,
} = await import("./agent-chat-api.ts");
const { mountAgentChatsApi } = await import("./agent-chats-api.ts");
const { mountDurableDelete } = await import("@lifediary/agent/agent/durable-delete.ts");

const workspace = join(root, "ws");
mkdirSync(join(workspace, "demo"), { recursive: true });
projectsStore().setWorkspace(workspace);
const PROPOSAL = projectsStore().proposeProject("demo", "demo", []);
const PROJECT_NAME = projectsStore().confirmProposal(PROPOSAL.id).name;

const TERMINAL = new Set(["done", "failed", "aborted", "needs_you", "idle"]);

interface RawEntry {
	id?: number;
	kind?: string;
	model?: unknown;
	data?: Record<string, unknown>;
}

interface TranscriptMessagePayload {
	role: "user" | "assistant";
	text: string;
	at?: number;
	id?: string;
	steps?: Array<{ name: string; ok: boolean }>;
	author?: { kind: string; name: string };
	agent?: {
		messageId?: string;
		messageKind?: string;
		body?: string;
		from?: { kind?: string; name?: string };
	};
	synthesized?: boolean;
}

interface MessagesPayload {
	conversationId?: string;
	chatKind?: string;
	running?: boolean;
	messages: TranscriptMessagePayload[];
	taskPlan?: { steps: Array<{ text: string; status: string }> };
	error?: string;
	reason?: string;
}

function makeApp(): InstanceType<typeof Hono> {
	const app = new Hono();
	mountAgentChatReadApi(app);
	mountAgentChatBranchesApi(app);
	mountAgentChatEditApi(app);
	mountAgentChatMainApi(app);
	mountAgentChatsApi(app);
	mountDelegationApi(app, { workRoot });
	mountDurableDelete(app);
	return app;
}

function readTicketJson(ticketId: string): {
	status?: string;
	error?: string | null;
	employee?: string;
	prompt?: string;
} | null {
	try {
		return JSON.parse(readFileSync(join(workRoot, ticketId, "ticket.json"), "utf8")) as {
			status?: string;
			error?: string | null;
			employee?: string;
			prompt?: string;
		};
	} catch {
		return null;
	}
}

async function waitTerminal(
	ticketId: string,
	timeoutMs = 30_000,
): Promise<{ status?: string; error?: string | null }> {
	return waitFor(
		`票 ${ticketId} 终态`,
		() => {
			const ticket = readTicketJson(ticketId);
			if (!ticket?.status) return null;
			return TERMINAL.has(ticket.status) ? ticket : null;
		},
		timeoutMs,
		50,
	);
}

async function readMainEntries(externalId: string): Promise<RawEntry[] | null> {
	const chat = await session.openChat(externalId);
	if (!chat) return null;
	const view = await chat.conversation.context(CTX);
	return view.entries as unknown as RawEntry[];
}

async function getMessages(
	app: InstanceType<typeof Hono>,
	conversationId: string,
	query = "limit=200",
): Promise<{ status: number; body: MessagesPayload }> {
	const response = await app.request(
		`/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?${query}`,
	);
	return { status: response.status, body: (await response.json()) as MessagesPayload };
}

function assertNoWorkLogFiles(dir: string): void {
	const files = readdirSync(dir, { recursive: true }) as unknown as string[];
	assert.deepEqual(
		files.filter((file) => file.includes("task-work") || file.endsWith("work.jsonl")),
		[],
		"unified 链不再写 task-work / work.jsonl 旁路",
	);
}

function agentReportEntries(entries: readonly RawEntry[]): RawEntry[] {
	return entries.filter(
		(entry) =>
			entry.kind === "agent.message" &&
			entry.data?.messageKind === "report" &&
			entry.data?.direction === "out",
	);
}

async function assertTaskEditAndChatRejected(
	app: InstanceType<typeof Hono>,
	conversationId: string,
): Promise<void> {
	const editResponse = await app.request(
		`/api/v1/agent/chat/${encodeURIComponent(conversationId)}/edit`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ messageId: "m-any", text: "改一句" }),
		},
	);
	assert.equal(editResponse.status, 400, await editResponse.clone().text());
	assert.equal(((await editResponse.json()) as { error?: string }).error, "task_conversation_read_only");

	const chatResponse = await app.request("/api/v1/agent/chat", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			conversationId,
			messages: [{ role: "user", content: "直接对任务会话说话" }],
		}),
	});
	assert.equal(chatResponse.status, 400, await chatResponse.clone().text());
	assert.equal(((await chatResponse.json()) as { error?: string }).error, "task_conversation_read_only");
}

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 没开过 */
	}
	try {
		const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
		partnersStore().close();
	} catch {
		/* 没开过 */
	}
	try {
		const { deadLetterStoreInstance } = await import("./delegation-jobs.ts");
		deadLetterStoreInstance?.close();
	} catch {
		/* 没开过 */
	}
	resetProjectsStoreForTest();
	setHostClient(null);
	try {
		await modelServer.close();
	} catch {
		/* 已关 */
	}
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	} catch {
		/* Windows 句柄延迟释放：留给系统清 */
	}
});

test("A. host-main 单 task 全链：POST /agent/tasks → 同一 transcript /messages / 续跑 / 分支 / 编辑拒绝", { timeout: 90_000 }, async () => {
	delete process.env.TASK_SESSION_UNIFY;
	process.env.WORKER_RUNTIME = "host";
	const supervisor = new HostWorkerSupervisor({ size: 1, dbDir: hostDir });
	setHostClient(supervisor);
	const app = makeApp();
	try {
		const createdResponse = await app.request("/api/v1/agent/tasks", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ requirement: HOST_REQ, project: PROJECT_NAME }),
		});
		assert.equal(createdResponse.status, 201, await createdResponse.clone().text());
		const created = (await createdResponse.json()) as {
			ok: boolean;
			ticketId: string;
			conversationId: string;
			conversationReady: boolean;
		};
		assert.equal(created.ok, true);
		const ticketId = created.ticketId;
		const externalId = `task-${ticketId}`;
		assert.equal(created.conversationId, externalId);
		assert.equal(created.conversationReady, true, "地址 task-<票号> 可用");

		const settled = await waitTerminal(ticketId);
		assert.equal(
			settled.status,
			"done",
			`host-main 票应 done，实际 ${settled.status}（error=${settled.error ?? "无"}）`,
		);

		// 1) session.json 主库 + 主库同一份执行会话
		const sessionFile = join(workRoot, ticketId, "01-task", "session.json");
		const sessionRecord = JSON.parse(readFileSync(sessionFile, "utf8")) as {
			store?: string;
			conversationId?: number;
		};
		assert.equal(sessionRecord.store, "main");
		assert.equal(typeof sessionRecord.conversationId, "number");
		const chat = await session.openChat(externalId);
		assert.ok(chat, "主库 task-<票号> 执行会话存在");
		assert.equal(await session.chatKindOf(chat!), "task");
		const rawEntries = (await chat!.conversation.context(CTX)).entries as unknown as RawEntry[];

		// 主库自写 agent.message：无 model、带 messageId、只一条 report
		const reportEntries = agentReportEntries(rawEntries);
		assert.equal(reportEntries.length, 1, "执行会话只写一条 report agent.message");
		const rawReport = reportEntries[0]!;
		assert.equal(rawReport.model, undefined, "自写 agent.message 无 model（不进工人上下文）");
		assert.equal(typeof rawReport.data?.messageId, "string");
		assert.equal(rawReport.data?.body, HOST_REPORT_BODY);
		assert.equal(rawReport.data?.from && (rawReport.data.from as { kind?: string }).kind, "worker");

		// 2) GET /messages 返回执行 transcript（含 id/steps/agent）+ taskPlan 不被截断
		const first = await getMessages(app, externalId, "limit=200");
		assert.equal(first.status, 200, JSON.stringify(first.body));
		const payload = first.body;
		assert.equal(payload.chatKind, "task");
		assert.equal(payload.conversationId, externalId);
		assert.equal(payload.running, false, "done 票 running=false");
		assert.deepEqual(payload.taskPlan, { steps: HOST_PLAN_STEPS }, "taskPlan = 最新 write_plan（30 步完整）");
		assert.ok(
			JSON.stringify(payload.taskPlan).length > 1200,
			"计划 JSON 超过 1200 字符，未被 steps.args 截断影响",
		);

		const inputMessage = payload.messages.find(
			(message) => message.role === "user" && message.text === HOST_REQ,
		);
		assert.ok(inputMessage, "首条输入来自 requirement");
		assert.equal(inputMessage!.author, undefined, "直派首条是主人原话，不冒充总管");
		assert.ok(inputMessage!.id, "用户输入有可寻址 id");

		const assistantMessage = payload.messages.find(
			(message) => message.role === "assistant" && message.text === HOST_FINAL_BODY,
		);
		assert.ok(assistantMessage, "assistant 正文在 transcript 里");
		assert.ok(assistantMessage!.id, "assistant 正文有分支可寻址 id");
		const stepNames = (assistantMessage!.steps ?? []).map((step) => step.name);
		for (const expected of ["write_plan", "write", "reply"]) {
			assert.ok(stepNames.includes(expected), `工具步骤应包含 ${expected}（实际 ${stepNames.join(",")}）`);
		}
		assert.equal(
			(assistantMessage!.steps ?? []).every((step) => step.ok),
			true,
			"工具步骤结果都成功",
		);

		const reportMessage = payload.messages.find(
			(message) => message.agent?.messageId === rawReport.data?.messageId,
		);
		assert.ok(reportMessage, "reply(report) 自写的 agent.message 可读");
		assert.equal(reportMessage!.id, rawReport.data?.messageId, "agent.message 带 id = messageId");
		assert.equal(reportMessage!.text, HOST_REPORT_BODY);
		assert.equal(reportMessage!.agent?.messageKind, "report");
		assert.equal(reportMessage!.synthesized, undefined, "普通工人汇报不伪造 synthesized");

		const nonNullIds = payload.messages.map((message) => message.id).filter(Boolean) as string[];
		assert.equal(new Set(nonNullIds).size, nonNullIds.length, "messageId / id 不重复");
		const indexOfInput = payload.messages.indexOf(inputMessage!);
		const indexOfAssistant = payload.messages.indexOf(assistantMessage!);
		const indexOfReport = payload.messages.indexOf(reportMessage!);
		assert.ok(
			indexOfInput >= 0 && indexOfAssistant > indexOfInput && indexOfReport > indexOfAssistant,
			`顺序应为：输入 → assistant 步骤/正文 → 自写 report（实际 ${indexOfInput}/${indexOfAssistant}/${indexOfReport}）`,
		);
		for (const text of [HOST_REQ, HOST_FINAL_BODY, HOST_REPORT_BODY]) {
			assert.equal(
				payload.messages.filter((message) => message.text === text).length,
				1,
				`正文只出现一次：${text}`,
			);
		}

		// 3) 不再产生 work 旁路；直派不预建镜像（单独用例另证）
		assertNoWorkLogFiles(workRoot);
		const chatsSnapshot = await (await lifecycle.getHarness()).snapshot(Chats, CTX);
		assert.equal(
			Object.entries(chatsSnapshot?.byExternal ?? {}).filter(([key]) => key === externalId).length,
			1,
			"主库 task-<票号> 只有一个会话映射",
		);

		const firstAssistantId = assistantMessage!.id!;

		// 4) 续跑 / 回话 same conversation：/tickets/:id/say
		const sayResponse = await app.request(`/api/v1/tickets/${encodeURIComponent(ticketId)}/say`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: HOST_RESUME_REQ }),
		});
		assert.equal(sayResponse.status, 202, await sayResponse.clone().text());
		const afterSay = await waitFor(
			"回话后续跑消息落盘",
			async () => {
				const { status, body } = await getMessages(app, externalId, "limit=200");
				if (status !== 200) return null;
				return body.messages.some((message) => message.text === HOST_RESUME_BODY) ? body : null;
			},
			30_000,
			60,
		);
		await waitFor(
			"回话后续跑终态 done",
			() => (readTicketJson(ticketId)?.status === "done" ? true : null),
			30_000,
			50,
		);
		const sessionAfter = JSON.parse(readFileSync(sessionFile, "utf8")) as {
			store?: string;
			conversationId?: number;
		};
		assert.equal(sessionAfter.store, "main");
		assert.equal(sessionAfter.conversationId, sessionRecord.conversationId, "续跑同一会话，不新建第二条");

		// 模拟刷新 / 重开：关主 Harness 再读同一份历史
		await lifecycle.closeHarnessForMaintenance();
		const reread = await getMessages(app, externalId, "limit=200");
		assert.equal(reread.status, 200);
		assert.equal(reread.body.messages.some((message) => message.text === HOST_REQ), true);
		assert.equal(reread.body.messages.some((message) => message.text === HOST_FINAL_BODY), true);
		assert.equal(reread.body.messages.some((message) => message.text === HOST_RESUME_REQ), true);
		assert.equal(reread.body.messages.some((message) => message.text === HOST_RESUME_BODY), true);
		assert.equal(
			reread.body.messages.filter((message) => message.text === HOST_RESUME_REQ).length,
			1,
			"回话输入只出现一次",
		);
		assert.equal(reread.body.messages.filter((message) => message.text === HOST_REPORT_BODY).length, 1);
		assert.deepEqual(reread.body.taskPlan, { steps: HOST_PLAN_STEPS });
		assert.ok(afterSay.messages.some((message) => message.text === HOST_RESUME_BODY));
		const chatsAfter = await (await lifecycle.getHarness()).snapshot(Chats, CTX);
		assert.equal(
			Object.entries(chatsAfter?.byExternal ?? {}).filter(([key]) => key === externalId).length,
			1,
			"续跑后仍只有一条 task-<票号> 映射",
		);

		// 5) 分支：从首轮 assistant 消息 id 分叉（源历史含第二轮回话，副本只到分叉点）
		const sourceEntries = await readMainEntries(externalId);
		assert.ok(sourceEntries);
		const expectedBranchIndex = sourceEntries!.findIndex(
			(entry) =>
				entry.kind === "pi.assistant" &&
				Number.isInteger(Number(entry.id)) &&
				messageIdOf(externalId, Number(entry.id)) === firstAssistantId,
		);
		assert.ok(expectedBranchIndex >= 0, "能在主库原始 entries 里按 messageId 定位分叉点");
		const branchResponse = await app.request(
			`/api/v1/agent/chat/${encodeURIComponent(externalId)}/branches`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ atMessageId: firstAssistantId }),
			},
		);
		assert.equal(branchResponse.status, 200, await branchResponse.clone().text());
		const branch = (await branchResponse.json()) as {
			ok: boolean;
			conversationId: string;
			entries: number;
		};
		assert.equal(branch.ok, true);
		assert.notEqual(branch.conversationId, externalId);
		assert.match(branch.conversationId, /^[0-9a-f-]{36}$/i, "分支副本随机 uuid 外部 id");
		assert.equal(branch.entries, expectedBranchIndex + 1, "复制条数 = 分叉点之前（含）全部条目");

		const copy = await session.openChat(branch.conversationId);
		assert.ok(copy, "分支副本在主 Harness 可读");
		assert.equal(await session.chatKindOf(copy!), "worker", "副本固定普通 worker（不是 chief）");
		const copyEntries = (await copy!.conversation.context(CTX)).entries;
		assert.equal(copyEntries.length, branch.entries, "副本条目数正确");
		assert.equal(
			existsSync(join(workRoot, branch.conversationId)),
			false,
			"分支不建票目录 / 不写 session.json",
		);
		const origins = await (await lifecycle.getHarness()).snapshot(ChatOrigins, CTX);
		assert.equal(
			origins?.byExternal?.[branch.conversationId]?.source,
			externalId,
			"副本记来源会话",
		);
		assert.equal(origins?.byExternal?.[branch.conversationId]?.atMessageId, firstAssistantId);

		const copyMessages = await getMessages(app, branch.conversationId, "limit=50");
		assert.equal(copyMessages.status, 200);
		assert.equal(copyMessages.body.chatKind, "worker");
		assert.equal(copyMessages.body.messages.some((message) => message.text === HOST_REQ), true);
		assert.equal(
			copyMessages.body.messages.some((message) => message.text === HOST_FINAL_BODY),
			true,
		);
		assert.equal(
			copyMessages.body.messages.some((message) => message.text === HOST_RESUME_REQ),
			false,
			"分叉点之后的续跑输入不进副本",
		);
		assert.equal(
			copyMessages.body.messages.some((message) => message.text === HOST_RESUME_BODY),
			false,
			"分叉点之后的续跑回答不进副本",
		);

		await assertTaskEditAndChatRejected(app, externalId);

		// 6) busy 409 / 找不到分叉点 400
		const busyId = "T-chain-busy-fixture";
		const busyDir = join(workRoot, busyId);
		mkdirSync(busyDir, { recursive: true });
		writeFileSync(
			join(busyDir, "ticket.json"),
			JSON.stringify({
				id: busyId,
				prompt: "还在跑的票",
				status: "running",
				created_at: new Date(1_000).toISOString(),
				updated_at: new Date(1_000).toISOString(),
				options: {},
			}),
			"utf8",
		);
		const busyResponse = await app.request(
			`/api/v1/agent/chat/task-${busyId}/branches`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ atMessageId: "anything" }),
			},
		);
		assert.equal(busyResponse.status, 409, await busyResponse.clone().text());
		assert.equal(((await busyResponse.json()) as { error?: string }).error, "conversation_busy");

		const missingResponse = await app.request(
			`/api/v1/agent/chat/${encodeURIComponent(externalId)}/branches`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ atMessageId: randomUUID() }),
			},
		);
		assert.equal(missingResponse.status, 400, await missingResponse.clone().text());
		assert.equal(((await missingResponse.json()) as { error?: string }).error, "branch_point_not_found");
	} finally {
		setHostClient(null);
		await supervisor.close().catch(() => undefined);
	}
});

test("A3. 直派 POST /agent/tasks 不预建 / 不预写回声会话（执行端建会话前主库没有 task-<id>）", { timeout: 30_000 }, async () => {
	delete process.env.TASK_SESSION_UNIFY;
	process.env.WORKER_RUNTIME = "host";
	const app = makeApp();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let runStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		runStarted = resolve;
	});
	let ticketId = "";
	setHostClient({
		run: async () => {
			runStarted();
			await gate;
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	} as never);
	try {
		const response = await app.request("/api/v1/agent/tasks", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ requirement: "HOST-PRECREATE-E2E 直派不预建", project: PROJECT_NAME }),
		});
		assert.equal(response.status, 201, await response.clone().text());
		const created = (await response.json()) as { ticketId: string };
		ticketId = created.ticketId;
		await started;
		assert.equal(readTicketJson(ticketId)?.status !== undefined, true, "票已受理");
		const externalId = `task-${ticketId}`;
		assert.equal(await session.openChat(externalId), null, "直派不预建主库 task-<id> 会话");
		const entries = await readMainEntries(externalId);
		assert.equal(entries, null, "主库没有预写回声条目");
		const chats = await (await lifecycle.getHarness()).snapshot(Chats, CTX);
		assert.equal(chats?.byExternal?.[externalId], undefined, "Chats.byExternal 无预建映射");
		release();
		await waitFor(
			"直派桩结算",
			() => {
				const status = readTicketJson(ticketId)?.status;
				return status && TERMINAL.has(status) ? status : null;
			},
			10_000,
			50,
		);
	} finally {
		release();
		setHostClient(null);
		if (ticketId) await sleep(20);
	}
});

test("C. external 票全链：假外部 CLI → 主库合成记录（input + synthesized report）→ /messages / 分支拒绝 / 关合成", { timeout: 60_000 }, async () => {
	const app = makeApp();
	const runtime = directTaskRuntime({
		run: (request, options) => runChancellor({ ...request, workRoot }, options),
		isCanceled: () => false,
		log: () => undefined,
	});

	async function runExternal(requirement: string): Promise<string> {
		const { outcome } = startDelegation(
			{
				conversationId: 0,
				domain: "",
				requirement,
				executor: {
					employee: "claude-code",
					profile: { bin: claudeScriptPath, permission: "full" },
				},
				sender: { kind: "chief", name: "主人" },
				inputAuthor: { kind: "human", name: "主人" },
				skipMessageMirror: true,
			},
			runtime,
		);
		const result = await outcome;
		assert.equal(result.status, "done", `外部票应 done，实际 ${result.status}：${result.line}`);
		return result.ticketId;
	}

	// 1) 默认：输入 + 终态 synthesized report 落主库 task-<id>
	const ticketId = await runExternal(EXTERNAL_REQ);
	const externalId = `task-${ticketId}`;
	const sessionFile = join(workRoot, ticketId, "01-task", "session.json");
	const sessionRecord = JSON.parse(readFileSync(sessionFile, "utf8")) as {
		session_id?: string;
		store?: string;
	};
	assert.equal(sessionRecord.store, undefined, "external 票 session.json 不是宿主 store 形态");
	assert.equal(sessionRecord.session_id, "fake-external-session-42");

	const entries = await waitFor(
		"external 主库合成记录落库",
		async () => {
			const view = await readMainEntries(externalId);
			if (!view) return null;
			const hasInput = view.some(
				(entry) =>
					entry.kind === "pi.user" &&
					JSON.stringify(entry.model ?? "").includes(EXTERNAL_REQ),
			);
			const hasReport = view.some(
				(entry) =>
					entry.kind === "agent.message" &&
					entry.data?.messageKind === "report" &&
					entry.data?.direction === "out",
			);
			return hasInput && hasReport ? view : null;
		},
		15_000,
		50,
	);
	assert.equal(
		entries.some((entry) => entry.kind === "pi.assistant" || entry.kind === "pi.tool-result"),
		false,
		"不伪造工具步骤 / progress",
	);
	const reportEntries = entries.filter(
		(entry) => entry.kind === "agent.message" && entry.data?.messageKind === "report",
	);
	assert.equal(reportEntries.length, 1, "合成 report 只一条");
	assert.equal(reportEntries[0]!.model, undefined, "合成 report 无 model");
	assert.equal(reportEntries[0]!.data?.synthesized, true);
	assert.equal(reportEntries[0]!.data?.body, REPORT_READY, "合成正文取 REPORT.md 原文");
	const reportMessageId = String(reportEntries[0]!.data?.messageId ?? "");
	assert.ok(reportMessageId);
	assertNoWorkLogFiles(workRoot);

	// /messages 透传 synthesized，不伪造工具步骤 / taskPlan
	const messages = await getMessages(app, externalId, "limit=50");
	assert.equal(messages.status, 200, JSON.stringify(messages.body));
	assert.equal(
		messages.body.messages.some(
			(message) => message.role === "user" && message.text === EXTERNAL_REQ,
		),
		true,
	);
	const synthetic = messages.body.messages.find(
		(message) => message.agent?.messageId === reportMessageId,
	);
	assert.ok(synthetic, "外部 report 主库合成记录可读");
	assert.equal(synthetic!.synthesized, true, "/messages 透传 synthesized");
	assert.equal(synthetic!.text, REPORT_READY);
	assert.equal(
		messages.body.messages.some((message) => (message.steps?.length ?? 0) > 0),
		false,
		"外部票不伪造工具步骤",
	);
	assert.equal(messages.body.taskPlan, undefined, "外部票没有 taskPlan");

	// 任务详情 messages 同样透传 synthesized
	const detailResponse = await app.request(`/api/v1/tickets/${encodeURIComponent(ticketId)}`);
	assert.equal(detailResponse.status, 200);
	const detail = (await detailResponse.json()) as {
		messages?: Array<{ body?: string; synthesized?: boolean; fromKind?: string }>;
	};
	assert.equal(
		detail.messages?.some(
			(message) => message.body === REPORT_READY && message.synthesized === true,
		),
		true,
		"详情 messages 透传 synthesized",
	);

	// 外部票：分支拒绝，编辑 / 直聊拒绝
	const branchResponse = await app.request(
		`/api/v1/agent/chat/${encodeURIComponent(externalId)}/branches`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ atMessageId: reportMessageId }),
		},
	);
	assert.equal(branchResponse.status, 400, await branchResponse.clone().text());
	const branchError = ((await branchResponse.json()) as { error?: string }).error;
	assert.ok(
		branchError === "branch_not_supported" || branchError === "branch_point_not_found",
		`external 分支应明确拒绝（实际 ${branchError}）`,
	);
	await assertTaskEditAndChatRejected(app, externalId);

	// 2) EXTERNAL_REPORT_SYNTH=false：只有输入行，没有合成 report（如实边界）
	const savedSynth = process.env.EXTERNAL_REPORT_SYNTH;
	process.env.EXTERNAL_REPORT_SYNTH = "false";
	try {
		const offTicketId = await runExternal(EXTERNAL_REQ_OFF);
		const offExternalId = `task-${offTicketId}`;
		const offEntries = await waitFor(
			"external 关合成后的输入行",
			async () => {
				const view = await readMainEntries(offExternalId);
				if (!view) return null;
				return view.some(
					(entry) =>
						entry.kind === "pi.user" &&
						JSON.stringify(entry.model ?? "").includes(EXTERNAL_REQ_OFF),
				)
					? view
					: null;
			},
			15_000,
			50,
		);
		await sleep(150);
		const finalEntries = (await readMainEntries(offExternalId)) ?? offEntries;
		assert.equal(
			finalEntries.some(
				(entry) => entry.kind === "agent.message" && entry.data?.messageKind === "report",
			),
			false,
			"EXTERNAL_REPORT_SYNTH=false 不写合成 report",
		);
		const offMessages = await getMessages(app, offExternalId, "limit=50");
		assert.equal(offMessages.status, 200);
		assert.equal(
			offMessages.body.messages.some(
				(message) => message.role === "user" && message.text === EXTERNAL_REQ_OFF,
			),
			true,
		);
		assert.equal(
			offMessages.body.messages.some((message) => message.agent?.messageKind === "report"),
			false,
			"关合成后 /messages 无 report",
		);
	} finally {
		if (savedSynth === undefined) delete process.env.EXTERNAL_REPORT_SYNTH;
		else process.env.EXTERNAL_REPORT_SYNTH = savedSynth;
	}
});

test("D1. TASK_SESSION_UNIFY=off：新 host 单 task 票回到旧 host.sqlite，展示读穿只读可读且不写库", { timeout: 60_000 }, async () => {
	const savedUnify = process.env.TASK_SESSION_UNIFY;
	process.env.TASK_SESSION_UNIFY = "off";
	process.env.WORKER_RUNTIME = "host";
	const app = makeApp();
	const supervisor = new HostWorkerSupervisor({ size: 1, dbDir: hostDir });
	setHostClient(supervisor);
	try {
		const response = await app.request("/api/v1/agent/tasks", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ requirement: HOST_OFF_REQ, project: PROJECT_NAME }),
		});
		assert.equal(response.status, 201, await response.clone().text());
		const { ticketId } = (await response.json()) as { ticketId: string };
		const settled = await waitTerminal(ticketId);
		assert.equal(
			settled.status,
			"done",
			`旧 host 票应 done，实际 ${settled.status}（error=${settled.error ?? "无"}）`,
		);
		const sessionFile = join(workRoot, ticketId, "01-task", "session.json");
		const sessionRecord = JSON.parse(readFileSync(sessionFile, "utf8")) as {
			store?: string;
			runtime?: string;
			conversationId?: number;
		};
		assert.equal(sessionRecord.store, "host");
		assert.equal(sessionRecord.runtime, "host");
		assert.equal(typeof sessionRecord.conversationId, "number");
		assert.equal(
			await session.openChat(`task-${ticketId}`),
			null,
			"旧 host 票不建主库展示会话",
		);

		await supervisor.close();
		setHostClient(null);
		const dbPath = join(hostDir, "host.sqlite");
		assert.equal(existsSync(dbPath), true, "旧 host 库已建");
		const before = { db: hashFile(dbPath), dbMtime: mtimeOf(dbPath) };
		const read = await getMessages(app, `task-${ticketId}`, "limit=50");
		assert.equal(read.status, 200, JSON.stringify(read.body));
		assert.equal(read.body.messages.some((message) => message.text === HOST_OFF_REQ), true);
		assert.equal(read.body.messages.some((message) => message.text === HOST_OFF_BODY), true);
		const assistant = read.body.messages.find((message) => message.text === HOST_OFF_BODY);
		assert.ok(
			(assistant?.steps ?? []).some((step) => step.name === "write"),
			"旧 host 只读投影保留工具步骤",
		);
		assert.equal(read.body.taskPlan, undefined, "未调用 write_plan 时无 taskPlan");
		assert.equal(hashFile(dbPath), before.db, "展示读穿只读：host.sqlite 内容不变");
		assert.equal(mtimeOf(dbPath), before.dbMtime, "展示读穿只读：host.sqlite mtime 不变");
	} finally {
		setHostClient(null);
		await supervisor.close().catch(() => undefined);
		if (savedUnify === undefined) delete process.env.TASK_SESSION_UNIFY;
		else process.env.TASK_SESSION_UNIFY = savedUnify;
	}
});

test("D2. CHAT_BRANCH_ENABLED=false：分支端点 404", async () => {
	const saved = process.env.CHAT_BRANCH_ENABLED;
	process.env.CHAT_BRANCH_ENABLED = "false";
	try {
		const app = makeApp();
		const response = await app.request("/api/v1/agent/chat/task-T-any/branches", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ atMessageId: "anything" }),
		});
		assert.equal(response.status, 404);
		assert.equal(((await response.json()) as { error?: string }).error, "chat_branch_disabled");
	} finally {
		if (saved === undefined) delete process.env.CHAT_BRANCH_ENABLED;
		else process.env.CHAT_BRANCH_ENABLED = saved;
	}
});
