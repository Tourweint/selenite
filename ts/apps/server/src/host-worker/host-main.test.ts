import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { WorkerToolDeps } from "@lifediary/agent/agent/worker-extension.ts";
import type { QueuedRun, TicketEvent } from "../pool/run-queue.ts";

/**
 * 单 task 新票改走主 Harness（2026-12-12 切片 B 本体第一步）。
 *
 * 覆盖：
 * - 开关三档解析与选路（单 task 新票 / 多 task / 旧票 / off / host-read）；
 * - 真实 `MemoryStorage` Harness 下，host-worker 建出 `task-<票号>` 执行会话，
 *   `Chats.byExternal` / `ChatKinds=task` / `session.json store:"main"` 都落盘；
 * - 首次与续跑都整套 configure（任务提示词 / 工具面 / 模型 / 推理档 / cwd）；
 * - 续跑同一会话不新建；
 * - 主 registry 装了工人扩展后普通会话工具面不变。
 *
 * 不碰真实 `.data`、不连上游：providers.json 指向临时目录，fetch 用假 SSE。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-host-main-"));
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
				modelThinkingLevels: { mA: ["off", "low", "medium", "high", "xhigh", "max"] },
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
process.env.WORKER_PERSONA_HOST_PATH = join(root, "worker-persona-host.md");
process.env.MEMORY_ENABLED = "false";
process.env.CHANCELLOR_ENABLED = "false";
process.env.LLM_PROVIDER = "";
process.env.LLM_API_KEY = "global-test-key";
process.env.ALPHA_KEY = "alpha-test-key";
process.env.PROVIDERS_CONFIG = "true";
process.env.PROVIDERS_PATH = providersPath;
process.env.MODEL_RUNTIME_PATH = join(root, "runtime.json");
process.env.MODEL_VARIANT_PRESEEDED = "true";
process.env.TASK_SESSION_MODEL_ISOLATION = "";

const { Harness, MemoryStorage, createRegistry } = await import("@earendil-works/pi-durable");
const { CodingTools } = await import("@earendil-works/pi-durable/tools");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { Chats, ChatKinds } = await import("@lifediary/agent/agent/shared.ts");
const { installWorkerExtension } = await import("@lifediary/agent/agent/worker-extension.ts");
const llm = await import("@lifediary/llm");
const { HostWorkerSupervisor, planHostTicketRoute } = await import("./host-worker.ts");
const { taskSessionUnifyMode, hostTaskTranscriptEnabled, hostMainExecutionEnabled } = await import(
	"../task-session-unify.ts"
);

const CTX = BACKGROUND_CONTEXT;

after(() => {
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* Windows 句柄延迟释放：留给系统清 */
	}
});

function sseResponse(text: string): Response {
	const chunk = (payload: Record<string, unknown>): string =>
		`data: ${JSON.stringify({
			id: "chatcmpl-host-main-test",
			object: "chat.completion.chunk",
			created: 0,
			model: "test",
			...payload,
		})}\n\n`;
	const body = [
		chunk({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }),
		chunk({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }),
		chunk({
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		}),
		"data: [DONE]\n\n",
	].join("");
	return new Response(body, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

async function withFetchCapture<T>(fn: (requests: string[]) => Promise<T>): Promise<T> {
	const realFetch = globalThis.fetch;
	const requests: string[] = [];
	globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: String((input as { url?: unknown }).url ?? input);
		requests.push(url);
		return sseResponse("（测试模型）完成");
	}) as typeof fetch;
	try {
		return await fn(requests);
	} finally {
		globalThis.fetch = realFetch;
	}
}

/** 任务目录：`runs/<ticketId>/01-task`；plan.json 在票目录。 */
function makeTicket(
	ticketId: string,
	options: { tasks?: number; session?: Record<string, unknown>; report?: string | null } = {},
): { ticketDir: string; taskDir: string; workDir: string } {
	const ticketDir = join(workRoot, ticketId);
	const taskDir = join(ticketDir, "01-task");
	const workDir = join(root, "repo", ticketId);
	mkdirSync(taskDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	const taskCount = options.tasks ?? 1;
	writeFileSync(
		join(ticketDir, "plan.json"),
		JSON.stringify({
			ticket: ticketId,
			ok: true,
			tasks: Array.from({ length: taskCount }, (_value, index) => ({
				slug: `task-${index + 1}`,
				title: `任务 ${index + 1}`,
				instruction: "写 REPORT",
				doneWhen: "REPORT 存在",
				writes: [],
				dependsOn: [],
			})),
		}),
		"utf8",
	);
	if (options.session) {
		writeFileSync(join(taskDir, "session.json"), JSON.stringify(options.session), "utf8");
	}
	const report =
		options.report === undefined
			? '```json\n{"status":"ready","summary":"完成"}\n```\n'
			: options.report;
	if (report !== null) writeFileSync(join(taskDir, "REPORT.md"), report, "utf8");
	return { ticketDir, taskDir, workDir };
}

function queuedRun(ticketId: string, taskDir: string, workDir: string): QueuedRun {
	return {
		ticketId,
		dir: taskDir,
		workDir,
		instruction: "把测试跑绿",
		doneWhen: "pnpm test 全绿",
		model: "mA",
		reasoning: "high",
		tools: ["write", "edit", "bash"],
	};
}

function workerDeps(): WorkerToolDeps {
	return {
		dirsOf: () => [],
		bashTimeoutSeconds: 0,
		submitEscalation: () => ({ ok: true }),
		submitReply: () => ({ ok: true }),
		emitWork: () => undefined,
	};
}

function baseSettings() {
	return {
		retry: { enabled: false },
		progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
	};
}

test("TASK_SESSION_UNIFY：缺省 host-main，off / host-read / host-main 三档，空值 / 拼错按 off", () => {
	assert.equal(taskSessionUnifyMode({}), "host-main");
	assert.equal(taskSessionUnifyMode({ TASK_SESSION_UNIFY: "" }), "off");
	assert.equal(taskSessionUnifyMode({ TASK_SESSION_UNIFY: "off" }), "off");
	assert.equal(taskSessionUnifyMode({ TASK_SESSION_UNIFY: "host-read" }), "host-read");
	assert.equal(taskSessionUnifyMode({ TASK_SESSION_UNIFY: " HOST-MAIN " }), "host-main");
	assert.equal(taskSessionUnifyMode({ TASK_SESSION_UNIFY: "host" }), "off");
	assert.equal(taskSessionUnifyMode({ TASK_SESSION_UNIFY: "host-mainx" }), "off");
	assert.equal(hostMainExecutionEnabled({}), true);
	assert.equal(hostMainExecutionEnabled({ TASK_SESSION_UNIFY: "host-main" }), true);
	assert.equal(hostMainExecutionEnabled({ TASK_SESSION_UNIFY: "host-read" }), false);
	assert.equal(hostMainExecutionEnabled({ TASK_SESSION_UNIFY: "off" }), false);
	assert.equal(hostTaskTranscriptEnabled({}), true);
	assert.equal(hostTaskTranscriptEnabled({ TASK_SESSION_UNIFY: "off" }), false);
	assert.equal(hostTaskTranscriptEnabled({ TASK_SESSION_UNIFY: "host-read" }), true);
	assert.equal(hostTaskTranscriptEnabled({ TASK_SESSION_UNIFY: "host-main" }), true);
});

test("选路：新单 task 新票走主 Harness；多 task / 旧票 / off / host-read 走旧库", () => {
	const mainEnv = { TASK_SESSION_UNIFY: "host-main" };
	const fresh = makeTicket("T-route-fresh");
	assert.deepEqual(planHostTicketRoute({ dir: fresh.taskDir }, mainEnv), { route: "main" });
	// 缺省（不设开关）= host-main：新单 task 票同样进主 Harness。
	assert.deepEqual(planHostTicketRoute({ dir: fresh.taskDir }, {}), { route: "main" });

	const multi = makeTicket("T-route-multi", { tasks: 2 });
	assert.deepEqual(planHostTicketRoute({ dir: multi.taskDir }, mainEnv), {
		route: "host",
		reason: "multi_task",
	});
	// 多 task 是硬规则：哪怕 session.json 写着 main，也不能进主库。
	const multiMain = makeTicket("T-route-multi-main", {
		tasks: 2,
		session: { conversationId: 14, store: "main" },
	});
	assert.deepEqual(planHostTicketRoute({ dir: multiMain.taskDir }, mainEnv), {
		route: "host",
		reason: "multi_task",
	});

	const oldHost = makeTicket("T-route-old", { session: { conversationId: 11, store: "host" } });
	assert.deepEqual(planHostTicketRoute({ dir: oldHost.taskDir }, mainEnv), {
		route: "host",
		reason: "other_store",
	});

	const legacy = makeTicket("T-route-legacy", { session: { conversationId: 12 } });
	assert.deepEqual(planHostTicketRoute({ dir: legacy.taskDir }, mainEnv), {
		route: "host",
		reason: "legacy_session",
	});

	const mainSession = makeTicket("T-route-main", {
		session: { conversationId: 13, store: "main", runtime: "host" },
	});
	assert.deepEqual(planHostTicketRoute({ dir: mainSession.taskDir }, mainEnv), {
		route: "main",
		resumeConversationId: 13,
	});
	// 显式 store=main 优先于开关：切回 off 也不能把主库会话续到旧库。
	assert.deepEqual(
		planHostTicketRoute({ dir: mainSession.taskDir }, { TASK_SESSION_UNIFY: "off" }),
		{ route: "main", resumeConversationId: 13 },
	);

	const badMain = makeTicket("T-route-bad-main", { session: { store: "main" } });
	assert.deepEqual(planHostTicketRoute({ dir: badMain.taskDir }, mainEnv), {
		route: "fail",
		reason: "bad_main_session",
	});

	for (const mode of ["", "host-read", "off"]) {
		const ticket = makeTicket(`T-route-off-${mode || "empty"}`);
		assert.deepEqual(planHostTicketRoute({ dir: ticket.taskDir }, { TASK_SESSION_UNIFY: mode }), {
			route: "host",
			reason: "switch_off",
		});
	}
});

test("主 Harness 单 task 新票：task-<票号> 会话 + 身份表 + 完整 configure + store:main", async () => {
	const { taskDir, workDir } = makeTicket("T-main-1", { tasks: 1 });
	const registry = createRegistry();
	registry.install(CodingTools);
	const worker = installWorkerExtension(registry, workerDeps());
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models: llm.currentModels(),
			registry,
			settings: () => worker.defaultSettings(baseSettings()),
		},
		CTX,
	);
	try {
		// 普通会话（没写过 agent.extensions）：装了工人扩展也必须看不到三件协议工具。
		const normal = await harness.createConversation({ ownership: { kind: "ownerless" } }, CTX);
		const normalTools = (await normal.agent(CTX)).tools.map((tool) => tool.name);
		for (const name of ["write_plan", "escalate", "reply"]) {
			assert.ok(!normalTools.includes(name), `普通会话不该有 ${name}`);
		}

		const previous = process.env.TASK_SESSION_UNIFY;
		process.env.TASK_SESSION_UNIFY = "host-main";
		try {
			const supervisor = new HostWorkerSupervisor({
				size: 1,
				mainRuntime: async () => ({ harness, registry, worker }),
			});
			const events: TicketEvent[] = [];
			await withFetchCapture(async (requests) => {
				const result = await supervisor.run(
					queuedRun("T-main-1", taskDir, workDir),
					(event) => events.push(event),
				);
				assert.deepEqual(result, { ok: true, reason: "done" });
				assert.equal(requests.length, 1, "一票只应请求一次模型（REPORT 已是终态）");
				await harness.waitForIdle(CTX);
			});
			assert.equal(events.find((event) => event.type === "settled")?.type, "settled");
		} finally {
			if (previous === undefined) delete process.env.TASK_SESSION_UNIFY;
			else process.env.TASK_SESSION_UNIFY = previous;
		}

		const externalId = "task-T-main-1";
		const chats = await harness.snapshot(Chats, CTX);
		const internalId = chats?.byExternal?.[externalId];
		assert.ok(internalId, "Chats.byExternal 必须有 task-<票号> 映射");
		const kinds = await harness.snapshot(ChatKinds, CTX);
		assert.equal(kinds?.byInternal?.[String(internalId)], "task");

		const conversation = await harness.conversation(internalId as never, CTX);
		assert.ok(conversation, "执行会话必须能在主库打开");
		const agent = await conversation!.agent(CTX);
		assert.match(agent.instructions ?? "", /把测试跑绿/);
		assert.match(agent.instructions ?? "", /pnpm test 全绿/);
		assert.doesNotMatch(agent.instructions ?? "", /只陪主人看这张单的进展/, "不能是回声提示词");
		assert.deepEqual(
			agent.tools.map((tool) => tool.name),
			["write", "edit", "bash", "escalate", "write_plan", "reply"],
			"run.tools 过滤 + 工人扩展三件",
		);
		assert.ok(agent.model?.provider.startsWith(llm.TASK_SESSION_PROVIDER_PREFIX));
		assert.equal(agent.model?.modelId, "mA");
		assert.equal(agent.thinkingLevel, "high");
		assert.equal(agent.cwd, workDir);
		assert.deepEqual(
			agent.extensions.map((extension) => extension.name),
			["coding-tools", "lifediary-worker"],
		);

		const record = JSON.parse(readFileSync(join(taskDir, "session.json"), "utf8")) as Record<
			string,
			unknown
		>;
		assert.equal(record.store, "main");
		assert.equal(record.runtime, "host");
		assert.equal(record.conversationId, internalId);
	} finally {
		await harness.close(CTX);
	}
});

test("主 Harness 续跑：按 session.json 的 store/id 打开同一会话，不新建", async () => {
	const { taskDir, workDir } = makeTicket("T-main-2", { tasks: 1 });
	const registry = createRegistry();
	registry.install(CodingTools);
	const worker = installWorkerExtension(registry, workerDeps());
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models: llm.currentModels(),
			registry,
			settings: () => worker.defaultSettings(baseSettings()),
		},
		CTX,
	);
	try {
		const previous = process.env.TASK_SESSION_UNIFY;
		process.env.TASK_SESSION_UNIFY = "host-main";
		try {
			const supervisor = new HostWorkerSupervisor({
				size: 1,
				mainRuntime: async () => ({ harness, registry, worker }),
			});
			await withFetchCapture(async () => {
				const first = await supervisor.run(
					queuedRun("T-main-2", taskDir, workDir),
					() => undefined,
				);
				assert.deepEqual(first, { ok: true, reason: "done" });
				await harness.waitForIdle(CTX);

				const before = JSON.parse(
					readFileSync(join(taskDir, "session.json"), "utf8"),
				) as { conversationId: number };
				const resumeRun: QueuedRun = {
					...queuedRun("T-main-2", taskDir, workDir),
					messageBody: undefined,
					resumeText: "按 B 方案继续",
				};
				const second = await supervisor.run(resumeRun, () => undefined);
				assert.deepEqual(second, { ok: true, reason: "done" });
				await harness.waitForIdle(CTX);

				const after = JSON.parse(
					readFileSync(join(taskDir, "session.json"), "utf8"),
				) as { conversationId: number; store: string; resumedFrom?: number };
				assert.equal(after.conversationId, before.conversationId, "续跑必须同一个会话");
				assert.equal(after.store, "main");
				assert.equal(after.resumedFrom, before.conversationId);

				const chats = await harness.snapshot(Chats, CTX);
				assert.equal(chats?.byExternal?.["task-T-main-2"], before.conversationId);
				const conversation = await harness.conversation(before.conversationId as never, CTX);
				const view = await conversation!.context(CTX);
				const userEntries = view.entries.filter((entry) => entry.kind === "pi.user");
				assert.equal(userEntries.length, 2, "两轮输入都应该落在同一个会话");
				const agent = await conversation!.agent(CTX);
				assert.match(agent.instructions ?? "", /把测试跑绿/);
				assert.equal(agent.thinkingLevel, "high");
			});
		} finally {
			if (previous === undefined) delete process.env.TASK_SESSION_UNIFY;
			else process.env.TASK_SESSION_UNIFY = previous;
		}
	} finally {
		await harness.close(CTX);
	}
});
