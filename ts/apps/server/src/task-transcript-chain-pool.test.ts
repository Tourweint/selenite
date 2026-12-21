/**
 * 工人会话「执行展示合一」正确链路端到端测试 — pool 票（2026-12-16 补）。
 *
 * 覆盖 B：真实 pool 子进程（临时 `pool-0.sqlite`）+ 临时主库；
 * 直派 / 续跑 / owner 会话跨会话消息 / 只读分支 / 列表归档删除 / 池读开关。
 * 不碰真实 `.data`、不连真实上游（本地脚本模型 HTTP 服务 + 池子进程）。
 */
import assert from "node:assert/strict";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import {
	hashFile,
	mtimeOf,
	startScriptedModelServer,
	waitFor,
	type ScriptedStep,
} from "./task-transcript-chain.test-support.ts";

const root = mkdtempSync(join(tmpdir(), "lifediary-task-chain-pool-"));
const workRoot = join(root, "runs");
const poolDir = join(root, "worker-pool");
const ownerPoolDir = join(root, "worker-pool-owner");
const providersPath = join(root, "providers.json");
const executorPath = join(root, "executor.json");
mkdirSync(workRoot, { recursive: true });
mkdirSync(poolDir, { recursive: true });
mkdirSync(ownerPoolDir, { recursive: true });

const REPORT_READY = '```json\n{"status":"ready","summary":"池票完成","artifacts":[]}\n```\n';

const POOL_REQ = "POOL-E2E 池票全链：先提问再完成";
const POOL_QUESTION_BODY = "池票需要拍板：选 A 还是 B？";
const POOL_ANSWER = "选 A";
const POOL_REPORT_BODY = "池票终报：已按 A 完成";
const POOL_FINAL_BODY = "池票助手正文：已按 A 收尾。";
const POOL_PLAN_1 = [
	{ text: "确认要选的方案", status: "doing" },
	{ text: "写出最终报告", status: "todo" },
] as Array<{ text: string; status: "todo" | "doing" | "done" }>;
const POOL_PLAN_2 = [
	{ text: "确认要选的方案", status: "done" },
	{ text: "写出最终报告", status: "done" },
] as Array<{ text: string; status: "todo" | "doing" | "done" }>;

const OWNER_REQ = "OWNER-E2E 池票 owner 会话消息投递";
const OWNER_QUESTION_BODY = "owner 测试：选 A 还是 B？";
const OWNER_ANSWER = "按 A 继续";
const OWNER_REPORT_BODY = "owner 测试汇报：按 A 完成";
const OWNER_FINAL_BODY = "owner 测试正文：收尾。";

const scripts: Record<string, ScriptedStep[]> = {
	"POOL-E2E": [
		() => ({ tool: { name: "write_plan", args: { steps: POOL_PLAN_1 } } }),
		() => ({ tool: { name: "reply", args: { messageKind: "question", body: POOL_QUESTION_BODY } } }),
		() => ({ tool: { name: "write_plan", args: { steps: POOL_PLAN_2 } } }),
		({ taskDir }) => ({
			tool: {
				name: "write",
				args: { path: join(taskDir, "REPORT.md"), content: REPORT_READY },
			},
		}),
		() => ({ tool: { name: "reply", args: { messageKind: "report", body: POOL_REPORT_BODY } } }),
		() => ({ text: POOL_FINAL_BODY }),
	],
	"OWNER-E2E": [
		() => ({
			tool: { name: "reply", args: { messageKind: "question", body: OWNER_QUESTION_BODY } },
		}),
		() => ({
			tool: {
				name: "write_plan",
				args: {
					steps: [
						{ text: "处理答复", status: "doing" },
						{ text: "写出汇报", status: "todo" },
					],
				},
			},
		}),
		({ taskDir }) => ({
			tool: {
				name: "write",
				args: { path: join(taskDir, "REPORT.md"), content: REPORT_READY },
			},
		}),
		() => ({ tool: { name: "reply", args: { messageKind: "report", body: OWNER_REPORT_BODY } } }),
		() => ({ text: OWNER_FINAL_BODY }),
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
			employee: "pool",
			loaded: ["pool", "host"],
			profiles: {
				pool: { model: "mA", providerId: "alpha" },
				host: { model: "mA", providerId: "alpha" },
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
process.env.WORKER_POOL_DB_DIR = poolDir;
process.env.WORKER_HOST_DB_DIR = join(root, "worker-host");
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
process.env.CHANCELLOR_EMPLOYEE = "pool";
process.env.WORKER_RUNTIME = "pool";
process.env.TASK_EXECUTOR_PICKER = "true";
process.env.AGENT_MESSAGE_ENABLED = "true";
process.env.TASK_SESSION_POOL_READ = "on";
delete process.env.TASK_SESSION_UNIFY;
delete process.env.CHAT_BRANCH_ENABLED;
delete process.env.WORKER_QUESTION_ENDS_TURN;

const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();
const { installTaskChatDeletePort } = await import("./task-chat-delete-port.ts");
installTaskChatDeletePort();

const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
const session = await import("@lifediary/agent/agent/session.ts");
const { messageIdOf } = await import("@lifediary/agent/agent/session-transcript.ts");
const { CTX } = await import("@lifediary/agent/agent/shared.ts");
const { projectsStore, resetProjectsStoreForTest } = await import("@lifediary/agent/projects.ts");
const { runChancellor } = await import("@lifediary/chancellor");
const { setPoolClient } = await import("@lifediary/chancellor/employee/pool");
const { Harness, createRegistry } = await import("@earendil-works/pi-durable");
const { createModels } = await import("@earendil-works/pi-ai");
const { openReadOnlyStorage } = await import("./transcript-readonly.ts");
const { WorkerPoolSupervisor } = await import("./pool/supervisor.ts");
type ChildLike = import("./pool/supervisor.ts").ChildLike;
const { mountDelegationApi } = await import("./delegation-mount.ts");
const { startDelegation } = await import("./delegation-start-delegation.ts");
const { emitDelegation } = await import("./delegation-delegation-kickoff.ts");
const { initWorkerMessageRouting, resetWorkerMessageRoutingForTest } = await import("./worker-message.ts");
const {
	activeEscalationOf,
	answerEscalation,
	defaultEscalationDeps,
	initEscalationRouting,
	resetEscalationState,
} = await import("./escalation.ts");
const { mountAgentChatBranchesApi, mountAgentChatEditApi, mountAgentChatMainApi, mountAgentChatReadApi } =
	await import("./agent-chat-api.ts");
const { mountAgentChatsApi } = await import("./agent-chats-api.ts");
const { mountDurableDelete } = await import("@lifediary/agent/agent/durable-delete.ts");
const { readTaskTranscript } = await import("./host-transcript.ts");
const { readPoolTranscripts } = await import("./pool/pool-transcript.ts");
const { deadLetterStore } = await import("./delegation-jobs.ts");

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

interface MessagesPayload {
	conversationId?: string;
	chatKind?: string;
	running?: boolean;
	messages: Array<{
		role: "user" | "assistant";
		text: string;
		id?: string;
		author?: { kind: string; name: string };
		steps?: Array<{ name: string; ok: boolean }>;
		agent?: { messageId?: string; messageKind?: string; body?: string };
		synthesized?: boolean;
	}>;
	taskPlan?: { steps: Array<{ text: string; status: string }> };
	error?: string;
	reason?: string;
}

interface SupervisorHandle {
	supervisor: InstanceType<typeof WorkerPoolSupervisor>;
	children: ChildProcess[];
}

function spawnPoolIn(cwd: string): (index: number, env: Record<string, string>) => ChildLike {
	const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
	const entryPath = join(import.meta.dirname, "pool", "pool-main.ts");
	const children: ChildProcess[] = [];
	const spawn = (_index: number, env: Record<string, string>): ChildLike => {
		const child = nodeSpawn(process.execPath, ["--import", tsxLoader, entryPath], {
			cwd,
			env: { ...process.env, ...env },
			stdio: "pipe",
			windowsHide: true,
		});
		children.push(child);
		return child as unknown as ChildLike;
	};
	return Object.assign(spawn, { children });
}

function makePoolSupervisor(dbDir: string): SupervisorHandle {
	const spawn = spawnPoolIn(root) as ((index: number, env: Record<string, string>) => ChildLike) & {
		children: ChildProcess[];
	};
	const supervisor = new WorkerPoolSupervisor({
		config: { poolSize: 1 },
		entryPath: join(import.meta.dirname, "pool", "pool-main.ts"),
		dbDir,
		logPath: join(root, `worker-pool-${dbDir.endsWith("owner") ? "owner" : "main"}.jsonl`),
		spawn,
		onLog: () => undefined,
	});
	return { supervisor, children: spawn.children };
}

function waitChildExit(child: ChildProcess, timeoutMs = 5_000): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, timeoutMs);
		timer.unref?.();
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

async function stopPool(handle: SupervisorHandle): Promise<void> {
	await handle.supervisor.stop().catch(() => undefined);
	await Promise.all(handle.children.map((child) => waitChildExit(child)));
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
	timeoutMs = 40_000,
): Promise<{ status?: string; error?: string | null }> {
	return waitFor(
		`票 ${ticketId} 终态`,
		() => {
			const ticket = readTicketJson(ticketId);
			if (!ticket?.status) return null;
			return TERMINAL.has(ticket.status) ? ticket : null;
		},
		timeoutMs,
		60,
	);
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

async function readMainEntries(externalId: string): Promise<RawEntry[] | null> {
	const chat = await session.openChat(externalId);
	if (!chat) return null;
	const view = await chat.conversation.context(CTX);
	return view.entries as unknown as RawEntry[];
}

async function readPoolEntries(dbPath: string, conversationId: number): Promise<RawEntry[]> {
	const storage = await openReadOnlyStorage(dbPath);
	const harness = await Harness.open(
		storage,
		{ models: createModels(), registry: createRegistry(), readOnly: true },
		CTX,
	);
	try {
		const conversation = await harness.conversation(conversationId as never, CTX);
		assert.ok(conversation, "只读打开池会话成功");
		const view = await conversation!.context(CTX);
		return view.entries as unknown as RawEntry[];
	} finally {
		await harness.close(CTX).catch(() => undefined);
	}
}

function poolSelfMessages(entries: readonly RawEntry[]): RawEntry[] {
	return entries.filter((entry) => entry.kind === "agent.message" && entry.data?.direction === "out");
}

function assertFileSnapshotUnchanged(
	file: string,
	before: { db: string | null; wal: string | null; dbMtime: number | null; walMtime: number | null },
): void {
	assert.equal(hashFile(file), before.db, "池库文件内容不变（只读）");
	assert.equal(mtimeOf(file), before.dbMtime, "池库文件 mtime 不变（只读）");
	assert.equal(hashFile(`${file}-wal`), before.wal, "池库 -wal 内容不变");
	assert.equal(mtimeOf(`${file}-wal`), before.walMtime, "池库 -wal mtime 不变");
}

function snapshotPoolDb(file: string): {
	db: string | null;
	wal: string | null;
	dbMtime: number | null;
	walMtime: number | null;
} {
	return {
		db: hashFile(file),
		wal: hashFile(`${file}-wal`),
		dbMtime: mtimeOf(file),
		walMtime: mtimeOf(`${file}-wal`),
	};
}

// 真实路由订阅：主测试直派无 owner 的 /say 续跑、owner 测试的 question/report 都走这一条链。
initWorkerMessageRouting();
const escalationDeps = {
	...defaultEscalationDeps,
	// 总管代答轮不在本测试范围：不额外拉起 owner 模型轮，owner 侧写消息仍走真实实现。
	continueTurn: () => undefined,
};
initEscalationRouting(escalationDeps);

after(async () => {
	resetWorkerMessageRoutingForTest();
	resetEscalationState();
	setPoolClient(null);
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
		deadLetterStore().close();
	} catch {
		/* 没开过 */
	}
	resetProjectsStoreForTest();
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

test("B. pool 票全链：直派 → 池执行会话自写 report/question → /messages 只读池库 → 分支 → 列表/归档/删除 → 池读开关", { timeout: 120_000 }, async () => {
	process.env.WORKER_RUNTIME = "pool";
	process.env.CHANCELLOR_EMPLOYEE = "pool";
	process.env.TASK_SESSION_POOL_READ = "on";
	delete process.env.TASK_SESSION_UNIFY;
	const app = makeApp();
	const handle = makePoolSupervisor(poolDir);
	setPoolClient(handle.supervisor);
	try {
		const createdResponse = await app.request("/api/v1/agent/tasks", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ requirement: POOL_REQ, project: PROJECT_NAME }),
		});
		assert.equal(createdResponse.status, 201, await createdResponse.clone().text());
		const created = (await createdResponse.json()) as { ticketId: string };
		const ticketId = created.ticketId;
		const externalId = `task-${ticketId}`;

		// 首轮：先 write_plan 再 reply(question) → needs_you（结束本轮，释放槽位）
		const firstSettled = await waitTerminal(ticketId);
		assert.equal(
			firstSettled.status,
			"needs_you",
			`提问结束本轮应 needs_you，实际 ${firstSettled.status}（error=${firstSettled.error ?? "无"}）`,
		);
		const sessionFile = join(workRoot, ticketId, "01-task", "session.json");
		const sessionRecord = JSON.parse(readFileSync(sessionFile, "utf8")) as {
			store?: string;
			conversationId?: number;
			poolIndex?: number;
		};
		assert.equal(sessionRecord.store, "pool");
		assert.equal(sessionRecord.poolIndex, 0);
		assert.equal(typeof sessionRecord.conversationId, "number");
		assert.equal(await session.openChat(externalId), null, "主库没有为这张池票建 task-<id> 展示镜像");

		// 回话续跑：同一池会话，新起一轮写报告并 reply(report)
		const sayResponse = await app.request(`/api/v1/tickets/${encodeURIComponent(ticketId)}/say`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: POOL_ANSWER }),
		});
		assert.equal(sayResponse.status, 202, await sayResponse.clone().text());
		const secondSettled = await waitTerminal(ticketId);
		assert.equal(
			secondSettled.status,
			"done",
			`回话续跑应 done，实际 ${secondSettled.status}（error=${secondSettled.error ?? "无"}）`,
		);
		const sessionAfter = JSON.parse(readFileSync(sessionFile, "utf8")) as {
			store?: string;
			conversationId?: number;
			poolIndex?: number;
		};
		assert.equal(sessionAfter.store, "pool");
		assert.equal(sessionAfter.conversationId, sessionRecord.conversationId, "续跑同一池会话");
		assert.equal(sessionAfter.poolIndex, 0);

		// 停池进程，池库落盘稳定后再验证只读读取 / 分支 / 删除边界
		await stopPool(handle);
		setPoolClient(null);

		const poolDbPath = join(poolDir, "pool-0.sqlite");
		assert.equal(existsSync(poolDbPath), true, "池库 pool-0.sqlite 存在");
		const conversationId = Number(sessionRecord.conversationId);
		const rawEntries = await readPoolEntries(poolDbPath, conversationId);

		// 1) 池执行会话 transcript：输入 / 工具步骤 / 正文 / reply(question)+reply(report) 自写 agent.message
		const userEntries = rawEntries.filter((entry) => entry.kind === "pi.user");
		assert.equal(userEntries.length, 2, "首轮输入 + 回话续跑输入共两条");
		assert.equal(JSON.stringify(userEntries[0]?.model ?? "").includes(POOL_REQ), true);
		assert.equal(JSON.stringify(userEntries[1]?.model ?? "").includes(POOL_ANSWER), true);
		const selfMessages = poolSelfMessages(rawEntries);
		const questions = selfMessages.filter((entry) => entry.data?.messageKind === "question");
		const reports = selfMessages.filter((entry) => entry.data?.messageKind === "report");
		assert.equal(questions.length, 1, "question 自写一条");
		assert.equal(reports.length, 1, "report 自写一条");
		for (const entry of [questions[0]!, reports[0]!]) {
			assert.equal(entry.model, undefined, "自写 agent.message 无 model");
			assert.equal(typeof entry.data?.messageId, "string", "自写 agent.message 带 messageId");
		}
		assert.equal(questions[0]!.data?.body, POOL_QUESTION_BODY);
		assert.equal(reports[0]!.data?.body, POOL_REPORT_BODY);
		assert.notEqual(questions[0]!.data?.messageId, reports[0]!.data?.messageId);
		assert.equal(
			rawEntries.some((entry) => entry.kind === "pi.assistant" && Array.isArray(entry.model)),
			true,
			"池执行会话有真实模型条目",
		);

		// 2) GET /messages 只读池库即可返回完整 transcript（report/question 各一次），主库无镜像也能读
		const messagesResult = await getMessages(app, externalId, "limit=100");
		assert.equal(messagesResult.status, 200, JSON.stringify(messagesResult.body));
		const payload = messagesResult.body;
		assert.equal(payload.chatKind, "task");
		assert.equal(payload.running, false, "done 票 running=false");
		assert.deepEqual(payload.taskPlan, { steps: POOL_PLAN_2 }, "taskPlan 取池库最新合法 write_plan");
		const messageTexts = payload.messages.map((message) => message.text);
		for (const expected of [POOL_REQ, POOL_QUESTION_BODY, POOL_ANSWER, POOL_FINAL_BODY, POOL_REPORT_BODY]) {
			assert.equal(messageTexts.includes(expected), true, `池 transcript 应含：${expected}`);
		}
		assert.equal(
			payload.messages.filter((message) => message.agent?.messageKind === "question").length,
			1,
			"question 只出现一次",
		);
		assert.equal(
			payload.messages.filter((message) => message.agent?.messageKind === "report").length,
			1,
			"report 只出现一次",
		);
		const questionMessage = payload.messages.find(
			(message) => message.agent?.messageKind === "question",
		);
		assert.equal(questionMessage?.id, questions[0]!.data?.messageId);
		const reportMessage = payload.messages.find((message) => message.agent?.messageKind === "report");
		assert.equal(reportMessage?.id, reports[0]!.data?.messageId);
		assert.equal(reportMessage?.synthesized, undefined);
		const poolFinalAssistant = payload.messages.find(
			(message) => message.role === "assistant" && message.text === POOL_FINAL_BODY,
		);
		assert.ok(poolFinalAssistant?.id, "池票 assistant 正文有 id");
		const poolStepNames = (poolFinalAssistant!.steps ?? []).map((step) => step.name);
		for (const expected of ["write_plan", "write", "reply"]) {
			assert.ok(poolStepNames.includes(expected), `池 transcript 工具步骤应含 ${expected}`);
		}
		const firstInput = payload.messages.find(
			(message) => message.role === "user" && message.text === POOL_REQ,
		);
		assert.equal(firstInput?.author, undefined, "直派首条是主人原话，不冒充总管");
		const orderIndexOf = (predicate: (message: MessagesPayload["messages"][number]) => boolean) =>
			payload.messages.findIndex(predicate);
		const iInput = orderIndexOf((message) => message.text === POOL_REQ);
		const iQuestion = orderIndexOf((message) => message.agent?.messageKind === "question");
		const iAnswer = orderIndexOf((message) => message.text === POOL_ANSWER);
		const iFinal = orderIndexOf((message) => message.text === POOL_FINAL_BODY);
		const iReport = orderIndexOf((message) => message.agent?.messageKind === "report");
		assert.ok(
			iInput >= 0 &&
				iInput < iQuestion &&
				iQuestion < iAnswer &&
				iAnswer < iFinal &&
				iFinal < iReport,
			`池 transcript 顺序应为：输入 → question → 回话 → 正文/步骤 → report（实际 ${iInput}/${iQuestion}/${iAnswer}/${iFinal}/${iReport}）`,
		);

		// running 按票面状态推导（临时改 ticket.json 为 running）
		const ticketJsonPath = join(workRoot, ticketId, "ticket.json");
		const originalTicketJson = readFileSync(ticketJsonPath, "utf8");
		try {
			const runningTicket = JSON.parse(originalTicketJson) as Record<string, unknown>;
			runningTicket.status = "running";
			writeFileSync(ticketJsonPath, JSON.stringify(runningTicket), "utf8");
			const runningRead = await getMessages(app, externalId, "limit=5");
			assert.equal(runningRead.status, 200);
			assert.equal(runningRead.body.running, true, "票面 running → /messages.running=true");
		} finally {
			writeFileSync(ticketJsonPath, originalTicketJson, "utf8");
		}

		// 4) 分支：从池票 assistant 消息 id 分支 → 主库普通 worker，entries 来自池库只读，池库字节/mtime 不变
		const seed = `pool-0-${conversationId}`;
		const branchTargetIndex = rawEntries.findIndex(
			(entry) =>
				entry.kind === "pi.assistant" &&
				Number.isInteger(Number(entry.id)) &&
				messageIdOf(seed, Number(entry.id)) === poolFinalAssistant!.id,
		);
		assert.ok(branchTargetIndex >= 0, "按池会话种子能定位分叉点");
		const beforeBranch = snapshotPoolDb(poolDbPath);
		const branchResponse = await app.request(
			`/api/v1/agent/chat/${encodeURIComponent(externalId)}/branches`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ atMessageId: poolFinalAssistant!.id! }),
			},
		);
		assert.equal(branchResponse.status, 200, await branchResponse.clone().text());
		const branch = (await branchResponse.json()) as {
			ok: boolean;
			conversationId: string;
			entries: number;
		};
		assert.equal(branch.ok, true);
		assert.match(branch.conversationId, /^[0-9a-f-]{36}$/i);
		assert.equal(branch.entries, branchTargetIndex + 1, "复制条数 = 池源分叉点之前（含）全部条目");
		const copy = await session.openChat(branch.conversationId);
		assert.ok(copy, "池票分支副本在主 Harness 可读");
		assert.equal(await session.chatKindOf(copy!), "worker", "副本固定 worker（不是 chief / task）");
		const copyEntries = (await copy!.conversation.context(CTX)).entries;
		assert.equal(copyEntries.length, branch.entries, "副本条目数正确");
		const copyJson = JSON.stringify(copyEntries);
		for (const expected of [POOL_REQ, POOL_QUESTION_BODY, POOL_ANSWER, POOL_FINAL_BODY]) {
			assert.equal(copyJson.includes(expected), true, `副本 entries 来自池库（含 ${expected}）`);
		}
		assert.equal(
			existsSync(join(workRoot, branch.conversationId)),
			false,
			"分支不建票目录 / 不写 session.json",
		);
		assertFileSnapshotUnchanged(poolDbPath, beforeBranch);
		const copyMessages = await getMessages(app, branch.conversationId, "limit=50");
		assert.equal(copyMessages.status, 200);
		assert.equal(copyMessages.body.chatKind, "worker");
		assert.equal(
			copyMessages.body.messages.some((message) => message.text === POOL_FINAL_BODY),
			true,
		);

		// 6) TASK_SESSION_POOL_READ=off：/messages 404 原因码、任务详情 messages 空、不白屏
		const savedPoolRead = process.env.TASK_SESSION_POOL_READ;
		process.env.TASK_SESSION_POOL_READ = "off";
		try {
			const offMessages = await getMessages(app, externalId, "limit=50");
			assert.equal(offMessages.status, 404);
			assert.equal(offMessages.body.error, "unknown_conversation");
			assert.equal(offMessages.body.reason, "pool_read_disabled");
			const detailResponse = await app.request(`/api/v1/tickets/${encodeURIComponent(ticketId)}`);
			assert.equal(detailResponse.status, 200);
			const detail = (await detailResponse.json()) as { ok?: boolean; messages?: unknown[] };
			assert.equal(detail.ok, true);
			assert.deepEqual(detail.messages, [], "池读关闭时详情 messages 空数组，不白屏");
		} finally {
			if (savedPoolRead === undefined) delete process.env.TASK_SESSION_POOL_READ;
			else process.env.TASK_SESSION_POOL_READ = savedPoolRead;
		}

		// 5) 列表 / 归档 / 删除：无主库会话也可见、可归档、可删；池库历史保留（边界）
		const listResponse = await app.request("/api/v1/agent/chats?limit=50");
		assert.equal(listResponse.status, 200);
		const listed = (await listResponse.json()) as {
			chats: Array<{
				conversationId: string;
				chatKind?: string;
				execution?: { ticketId?: string } | null;
			}>;
		};
		const row = listed.chats.find((entry) => entry.conversationId === externalId);
		assert.ok(row, "无主库会话的 pool 票仍出现在 GET /agent/chats");
		assert.equal(row!.chatKind, "task");
		assert.equal(row!.execution?.ticketId, ticketId);
		const checkResponse = await app.request("/api/v1/agent/chats/check", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ids: [externalId] }),
		});
		assert.equal(checkResponse.status, 200);
		assert.deepEqual(((await checkResponse.json()) as { missing: string[] }).missing, []);

		const archiveResponse = await app.request(
			`/api/v1/agent/chat/${encodeURIComponent(externalId)}/archive`,
			{ method: "POST" },
		);
		assert.equal(archiveResponse.status, 200, await archiveResponse.clone().text());
		const archivedList = (await (await app.request("/api/v1/agent/chats?limit=50")).json()) as {
			chats: Array<{ conversationId: string }>;
		};
		assert.equal(
			archivedList.chats.some((entry) => entry.conversationId === externalId),
			false,
			"归档后从列表消失（只写 chat-meta）",
		);
		assert.equal(await session.openChat(externalId), null, "归档不建主库会话");

		// 回执随删除清理
		const receipts = deadLetterStore();
		const requestId = `req:${ticketId}`;
		receipts.begin(requestId, `fp:${ticketId}`, { explicit: true });
		receipts.accept(requestId, ticketId);
		assert.ok(receipts.lookupByTicket(ticketId), "删除前回执存在");

		const previewResponse = await app.request(
			`/api/v1/agent/chat/${encodeURIComponent(externalId)}/deletion-preview`,
		);
		assert.equal(previewResponse.status, 200, await previewResponse.clone().text());
		const preview = (await previewResponse.json()) as { blocked?: { reason?: string } };
		assert.equal(preview.blocked, undefined, "无主库会话任务预检可删");

		const beforeDelete = snapshotPoolDb(poolDbPath);
		const deleteResponse = await app.request(
			`/api/v1/agent/chat/${encodeURIComponent(externalId)}/delete`,
			{ method: "POST" },
		);
		assert.equal(deleteResponse.status, 200, await deleteResponse.clone().text());
		assert.equal(((await deleteResponse.json()) as { ok?: boolean }).ok, true);
		assert.equal(existsSync(join(workRoot, ticketId)), false, "删除清票目录");
		assert.deepEqual(
			readdirSync(workRoot).filter((name) => name.startsWith(`${ticketId}.deleted-`)),
			[],
			"墓碑目录已清",
		);
		assert.equal(receipts.lookupByTicket(ticketId), null, "删除清派单回执");
		assertFileSnapshotUnchanged(poolDbPath, beforeDelete);
		const poolHistory = await readPoolTranscripts(
			[{ conversationId, poolIndex: 0, dir: "01-task" }],
			{ poolDbDir: poolDir },
		);
		assert.equal(poolHistory.ok, true, "池执行库历史保留（已知边界）");
		if (poolHistory.ok) {
			assert.equal(
				poolHistory.messages.some((message) => message.text === POOL_FINAL_BODY),
				true,
			);
		}
	} finally {
		setPoolClient(null);
		await stopPool(handle);
	}
});

test("B3. owner 会话另收到跨会话 agent.message（同 messageId 只一条）；直派无 owner 不阻塞 settle", { timeout: 90_000 }, async () => {
	process.env.WORKER_RUNTIME = "pool";
	process.env.CHANCELLOR_EMPLOYEE = "pool";
	delete process.env.TASK_SESSION_UNIFY;
	const savedPoolRead = process.env.TASK_SESSION_POOL_READ;
	const savedPoolDir = process.env.WORKER_POOL_DB_DIR;
	process.env.TASK_SESSION_POOL_READ = "on";
	try {
		const ownerChat = await session.openChat(undefined, undefined, "chief");
		assert.ok(ownerChat, "owner 总管会话可建");
		const ownerExternalId = ownerChat!.externalId;
		const ownerInternalId = ownerChat!.internalId;
		assert.equal(typeof ownerInternalId, "number");
		resetEscalationState();

		process.env.WORKER_POOL_DB_DIR = ownerPoolDir;
		const handle = makePoolSupervisor(ownerPoolDir);
		setPoolClient(handle.supervisor);
		try {
			const runtime = {
				run: (request: Parameters<typeof runChancellor>[0], options: Parameters<typeof runChancellor>[1]) =>
					runChancellor({ ...request, workRoot }, options),
				emit: (conversationId: number, event: Parameters<typeof emitDelegation>[1]) =>
					emitDelegation(conversationId, event),
				autoReport: false,
				log: () => undefined,
			};
			const { ticketId, outcome } = startDelegation(
				{
					conversationId: ownerInternalId,
					domain: "",
					requirement: OWNER_REQ,
					executor: {
						employee: "pool",
						profile: {
							model: "mA",
							providerId: "alpha",
							modelRoute: { baseUrl: modelServer.baseUrl, keyEnv: "ALPHA_KEY" },
						},
					},
					sender: { kind: "chief", name: "总管", id: "chief" },
					skipMessageMirror: true,
				},
				runtime,
			);
			const first = await outcome;
			assert.equal(first.status, "needs_you", `owner 票提问后应 needs_you：${first.line}`);
			assert.equal(ticketId, first.ticketId);

			// 等上报注册 + 池库 question 自写 + owner 收到同 messageId 的 question
			await waitFor(
				"escalation 注册",
				() => (activeEscalationOf(ticketId) ? true : null),
				10_000,
				30,
			);
			const questionRead = await waitFor(
				"池库 question 落盘",
				async () => {
					const read = await readTaskTranscript({
						workRoot,
						ticketId,
						poolDbDir: ownerPoolDir,
						limit: 50,
					});
					if (!read.ok) return null;
					const found = read.messages.filter((message) => message.agent?.messageKind === "question");
					return found.length === 1 ? found[0]! : null;
				},
				15_000,
				50,
			);
			assert.equal(questionRead.text, OWNER_QUESTION_BODY);
			const questionId = questionRead.agent?.messageId;
			assert.ok(questionId, "池库 question 带 messageId");
			await waitFor(
				"owner 收到 question agent.message",
				async () => {
					const entries = await readMainEntries(ownerExternalId);
					if (!entries) return null;
					return entries.some(
						(entry) =>
							entry.kind === "agent.message" &&
							entry.data?.messageId === questionId &&
							entry.data?.direction === "in",
					)
						? true
						: null;
				},
				15_000,
				50,
			);

			// 总管答复 → 同一池会话续跑，出 report
			const answered = await answerEscalation(ticketId, OWNER_ANSWER, "chief");
			assert.equal(answered.ok, true, JSON.stringify(answered));
			const second = await waitFor(
				"owner 票答后续跑完成",
				() => {
					const ticket = readTicketJson(ticketId);
					if (ticket?.status === "done") return ticket;
					if (ticket?.status === "failed" || ticket?.status === "aborted") {
						throw new Error(`owner 票续跑失败：${ticket.status} ${ticket.error ?? ""}`);
					}
					return null;
				},
				30_000,
				60,
			);
			assert.equal(second.status, "done");

			const reportRead = await waitFor(
				"池库 report 落盘",
				async () => {
					const read = await readTaskTranscript({
						workRoot,
						ticketId,
						poolDbDir: ownerPoolDir,
						limit: 50,
					});
					if (!read.ok) return null;
					const found = read.messages.filter((message) => message.agent?.messageKind === "report");
					if (found.length !== 1) return null;
					const questions = read.messages.filter(
						(message) => message.agent?.messageKind === "question",
					);
					assert.equal(questions.length, 1, "池 transcript 里 question 只一条");
					return found[0]!;
				},
				15_000,
				50,
			);
			assert.equal(reportRead.text, OWNER_REPORT_BODY);
			const reportId = reportRead.agent?.messageId;
			assert.ok(reportId);
			assert.notEqual(reportId, questionId);

			const ownerEntries = await waitFor(
				"owner 收到 report agent.message",
				async () => {
					const entries = await readMainEntries(ownerExternalId);
					if (!entries) return null;
					return entries.some(
						(entry) =>
							entry.kind === "agent.message" &&
							entry.data?.messageId === reportId &&
							entry.data?.direction === "in",
					)
						? entries
						: null;
				},
				15_000,
				50,
			);
			const questionCopies = ownerEntries.filter(
				(entry) => entry.kind === "agent.message" && entry.data?.messageId === questionId,
			);
			const reportCopies = ownerEntries.filter(
				(entry) => entry.kind === "agent.message" && entry.data?.messageId === reportId,
			);
			assert.equal(questionCopies.length, 1, "owner 会话 question 同 messageId 只一条");
			assert.equal(reportCopies.length, 1, "owner 会话 report 同 messageId 只一条");
			assert.equal(questionCopies[0]!.data?.direction, "in");
			assert.equal(reportCopies[0]!.data?.direction, "in");
			assert.equal(reportCopies[0]!.data?.body, OWNER_REPORT_BODY);
			assert.equal(
				ownerEntries.filter(
					(entry) => entry.kind === "agent.message" && entry.data?.messageKind === "answer",
				).length >= 1,
				true,
				"owner 答复也落 owner 会话（answer agent.message）",
			);
			// 直派无 owner 的票据已在前一条用例（与 A 用例）完成 settle；这里补证无 owner 的 runtime 不抛错。
			assert.equal(
				readTicketJson(ticketId)?.status,
				"done",
				"owner 票 settle 正常完成",
			);
		} finally {
			setPoolClient(null);
			await stopPool(handle);
		}
	} finally {
		if (savedPoolRead === undefined) delete process.env.TASK_SESSION_POOL_READ;
		else process.env.TASK_SESSION_POOL_READ = savedPoolRead;
		if (savedPoolDir === undefined) delete process.env.WORKER_POOL_DB_DIR;
		else process.env.WORKER_POOL_DB_DIR = savedPoolDir;
	}
});
