import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

/**
 * 切片 B3b：镜像收敛 / 用户消息去重 / 执行会话防覆盖（2026-12-12）。
 *
 * 真主 Harness（`lifecycle.getHarness()`，临时 SQLite + 临时 providers）+ 票目录
 * 夹具，不碰真实 `.data`、不连上游：
 *   - `ensureTaskConversation` 遇到 `session.json store:"main"` 或进程内执行标记时
 *     不改 instructions / tools；
 *   - 主 Harness 执行会话上，进度 / 汇报镜像跳过，`agent.message` 保留但无 `model`；
 *   - `appendTaskUserMessage` 不再预写（续跑由 resumeText 提交唯一一条用户消息）；
 *   - off / 旧 host 票的镜像行为逐字节不变（仍带 model）。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-b3b-"));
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
process.env.LLM_PROVIDER = "";
process.env.LLM_API_KEY = "global-test-key";
process.env.ALPHA_KEY = "alpha-test-key";
process.env.PROVIDERS_CONFIG = "true";
process.env.PROVIDERS_PATH = providersPath;
process.env.MODEL_RUNTIME_PATH = join(root, "runtime.json");
process.env.MODEL_VARIANT_PRESEEDED = "true";

const CTX = BACKGROUND_CONTEXT;

const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
const session = await import("@lifediary/agent/agent/session-open.ts");
const conversations = await import("./task-conversation.ts");
const route = await import("./task-execution-route.ts");
const unify = await import("./task-session-unify.ts");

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

interface TicketFixture {
	ticketId: string;
	ticketDir: string;
}

function seedTicket(
	ticketId: string,
	options: {
		employee?: string;
		tasks?: number;
		sessions?: Array<{ dir: string; record?: Record<string, unknown> | string | null }>;
	} = {},
): TicketFixture {
	const ticketDir = join(workRoot, ticketId);
	mkdirSync(ticketDir, { recursive: true });
	writeFileSync(
		join(ticketDir, "ticket.json"),
		JSON.stringify({
			id: ticketId,
			prompt: "fixture",
			status: "running",
			...(options.employee ? { employee: options.employee } : {}),
			created_at: new Date(0).toISOString(),
			updated_at: new Date(0).toISOString(),
		}),
		"utf8",
	);
	const tasks = options.tasks ?? 1;
	writeFileSync(
		join(ticketDir, "plan.json"),
		JSON.stringify({
			ticket: ticketId,
			ok: true,
			tasks: Array.from({ length: tasks }, (_value, index) => ({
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
	for (const item of options.sessions ?? []) {
		const dir = join(ticketDir, item.dir);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "TASK.md"), "# fixture\n", "utf8");
		if (item.record !== undefined) {
			writeFileSync(
				join(dir, "session.json"),
				typeof item.record === "string" ? item.record : JSON.stringify(item.record),
				"utf8",
			);
		}
	}
	return { ticketId, ticketDir };
}

async function withMode(mode: string | undefined, fn: () => Promise<void>): Promise<void> {
	const previous = process.env.TASK_SESSION_UNIFY;
	if (mode === undefined) delete process.env.TASK_SESSION_UNIFY;
	else process.env.TASK_SESSION_UNIFY = mode;
	try {
		await fn();
	} finally {
		if (previous === undefined) delete process.env.TASK_SESSION_UNIFY;
		else process.env.TASK_SESSION_UNIFY = previous;
	}
}

async function createTaskChat(ticketId: string, instructions: string) {
	const chat = await session.openOrCreateChat(
		conversations.taskConversationExternalId(ticketId),
		undefined,
		"task",
	);
	await chat.conversation.configure({ instructions }, CTX);
	return chat;
}

async function entryCount(ticketId: string): Promise<number> {
	const chat = await session.openChat(conversations.taskConversationExternalId(ticketId));
	assert.ok(chat, "会话必须存在");
	return (await chat!.conversation.context(CTX)).entries.length;
}

// ── 纯判定 ────────────────────────────────────────────────────────────

test("执行落点：store:main 优先于开关；host-main 只认单 task host 新票", () => {
	const mainTicket = seedTicket("T-b3b-route-main", {
		employee: "host",
		tasks: 1,
		sessions: [{ dir: "01-task", record: { conversationId: 7, store: "main" } }],
	});
	assert.equal(
		route.ticketRunsOnMainHarness(mainTicket.ticketId, { workRoot, env: {} }),
		true,
		"显式 store:main 与开关无关",
	);

	const newHost = seedTicket("T-b3b-route-new", { employee: "host", tasks: 1 });
	assert.equal(
		route.ticketRunsOnMainHarness(newHost.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "off" },
		}),
		false,
		"显式 off 时新票仍走旧库",
	);
	assert.equal(
		route.ticketRunsOnMainHarness(newHost.ticketId, { workRoot, env: {} }),
		true,
		"缺省 = host-main",
	);
	assert.equal(
		route.ticketRunsOnMainHarness(newHost.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "host-main" },
		}),
		true,
	);
	assert.equal(
		route.ticketRunsOnMainHarness(newHost.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "host-read" },
		}),
		false,
		"host-read 只开投影，不改执行路径",
	);
	// 「即将执行」不缓存：开关在跑票前改回 off 时，不能继续按主 Harness 少写镜像。
	assert.equal(
		route.ticketRunsOnMainHarness(newHost.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "off" },
		}),
		false,
	);

	const multi = seedTicket("T-b3b-route-multi", { employee: "host", tasks: 2 });
	assert.equal(
		route.ticketRunsOnMainHarness(multi.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "host-main" },
		}),
		false,
		"多 task 是硬规则",
	);
	const multiMain = seedTicket("T-b3b-route-multi-main", {
		employee: "host",
		tasks: 2,
		sessions: [{ dir: "01-task", record: { conversationId: 12, store: "main" } }],
	});
	assert.equal(
		route.ticketRunsOnMainHarness(multiMain.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "host-main" },
		}),
		false,
		"多 task 硬规则先于 store:main（镜像仍按旧 host 写）",
	);

	const pool = seedTicket("T-b3b-route-pool", { employee: "pool", tasks: 1 });
	assert.equal(
		route.ticketRunsOnMainHarness(pool.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "host-main" },
		}),
		false,
		"pool 票不进主库",
	);

	const oldHost = seedTicket("T-b3b-route-old", {
		employee: "host",
		tasks: 1,
		sessions: [{ dir: "01-task", record: { conversationId: 8, store: "host" } }],
	});
	assert.equal(
		route.ticketRunsOnMainHarness(oldHost.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "host-main" },
		}),
		false,
	);
});

test("防覆盖判定：主会话 / 不可读票目录不 configure；旧库票仍 configure", () => {
	const mainFacts = seedTicket("T-b3b-skip-main", {
		employee: "host",
		tasks: 1,
		sessions: [{ dir: "01-task", record: { conversationId: 9, store: "main" } }],
	});
	assert.equal(
		route.taskConversationShouldSkipConfigure(mainFacts.ticketId, { workRoot, env: {} }),
		true,
	);

	const newHost = seedTicket("T-b3b-skip-new", { employee: "host", tasks: 1 });
	assert.equal(
		route.taskConversationShouldSkipConfigure(newHost.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "host-main" },
		}),
		true,
	);
	assert.equal(
		route.taskConversationShouldSkipConfigure(newHost.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "off" },
		}),
		false,
	);
	assert.equal(
		route.taskConversationShouldSkipConfigure(newHost.ticketId, { workRoot, env: {} }),
		true,
		"缺省 = host-main，展示路径不能覆盖执行会话",
	);

	const hostTicket = seedTicket("T-b3b-skip-host", {
		employee: "host",
		tasks: 1,
		sessions: [{ dir: "01-task", record: { conversationId: 10, store: "host" } }],
	});
	assert.equal(
		route.taskConversationShouldSkipConfigure(hostTicket.ticketId, {
			workRoot,
			env: { TASK_SESSION_UNIFY: "host-main" },
		}),
		false,
	);

	const broken = seedTicket("T-b3b-skip-broken", {
		employee: "host",
		tasks: 1,
		sessions: [{ dir: "01-task", record: "{坏 json" }],
	});
	assert.equal(
		route.taskConversationShouldSkipConfigure(broken.ticketId, { workRoot, env: {} }),
		true,
		"读不出 session.json 时保守不覆盖",
	);

	assert.equal(
		route.taskConversationShouldSkipConfigure("T-b3b-skip-missing", { workRoot, env: {} }),
		false,
		"建票前的新展示会话仍按旧行为 configure",
	);
});

test("镜像计划：主执行会话只留 agent.message 且不带 model；出站请求 / 答复跳过", () => {
	assert.deepEqual(route.planTaskMirrorWrite({ entryKind: "agent.message" }, false), {
		write: true,
		includeModel: true,
	});
	assert.deepEqual(route.planTaskMirrorWrite({}, true), { write: false, includeModel: false });
	assert.deepEqual(route.planTaskMirrorWrite({ entryKind: "agent.message" }, true), {
		write: true,
		includeModel: false,
	});
	assert.deepEqual(
		route.planTaskMirrorWrite(
			{ entryKind: "agent.message", data: { direction: "in", messageKind: "answer" } },
			true,
		),
		{ write: false, includeModel: false },
	);
	assert.deepEqual(
		route.planTaskMirrorWrite(
			{ entryKind: "agent.message", data: { direction: "in", messageKind: "request" } },
			true,
		),
		{ write: false, includeModel: false },
	);
	assert.deepEqual(
		route.planTaskMirrorWrite(
			{ entryKind: "agent.message", data: { direction: "out", messageKind: "progress" } },
			true,
		),
		{ write: true, includeModel: false },
	);
});

// ── 真 Harness：防覆盖 ────────────────────────────────────────────────

test("ensureTaskConversation：session.json store:main 时不改 instructions / tools", async () => {
	await withMode("host-main", async () => {
		const ticketId = "T-b3b-guard-main";
		const chat = await createTaskChat(ticketId, "执行提示词（不可覆盖）");
		seedTicket(ticketId, {
			employee: "host",
			tasks: 1,
			sessions: [
				{
					dir: "01-task",
					record: { conversationId: chat.internalId, store: "main", runtime: "host" },
				},
			],
		});
		const before = await chat.conversation.agent(CTX);
		try {
			const ensured = await conversations.ensureTaskConversation(ticketId);
			assert.ok(ensured);
			const after = await chat.conversation.agent(CTX);
			assert.equal(after.instructions, before.instructions);
			assert.equal(after.instructions, "执行提示词（不可覆盖）");
			assert.deepEqual(
				after.tools.map((tool) => tool.name),
				before.tools.map((tool) => tool.name),
				"工具面不能被清空",
			);
		} finally {
			conversations.forgetTaskConversation(ticketId);
		}
	});
});

test("ensureTaskConversation：进程内执行标记同样不改配置（重启前窗口）", async () => {
	await withMode("host-main", async () => {
		const ticketId = "T-b3b-guard-marker";
		const chat = await createTaskChat(ticketId, "执行中提示词");
		// session.json 还写着旧库（模拟 configure 后、session.json 落盘前的窗口）。
		seedTicket(ticketId, {
			employee: "host",
			tasks: 1,
			sessions: [{ dir: "01-task", record: { conversationId: 11, store: "host" } }],
		});
		unify.markMainExecutionSession(chat.internalId, ticketId);
		const before = await chat.conversation.agent(CTX);
		try {
			await conversations.ensureTaskConversation(ticketId);
			const after = await chat.conversation.agent(CTX);
			assert.equal(after.instructions, before.instructions);
			assert.deepEqual(
				after.tools.map((tool) => tool.name),
				before.tools.map((tool) => tool.name),
			);
		} finally {
			unify.unmarkMainExecutionSession(chat.internalId);
			conversations.forgetTaskConversation(ticketId);
		}
	});
});

// ── 真 Harness：镜像收敛 / 用户消息去重 ──────────────────────────────

test("主执行会话：进度 / 汇报不镜像；agent.message 保留但无 model；用户预写跳过", async () => {
	await withMode("host-main", async () => {
		const ticketId = "T-b3b-mirror-main";
		const chat = await createTaskChat(ticketId, "执行提示词");
		seedTicket(ticketId, {
			employee: "host",
			tasks: 1,
			sessions: [
				{
					dir: "01-task",
					record: { conversationId: chat.internalId, store: "main", runtime: "host" },
				},
			],
		});
		try {
			const before = await entryCount(ticketId);

			await conversations.appendTaskEvent(ticketId, { kind: "notice", text: "【进度】进行中" });
			await conversations.appendTaskEvent(ticketId, { kind: "report", text: "【汇报】完成" });
			assert.equal(await entryCount(ticketId), before, "进度 / 汇报文本镜像必须跳过");

			await conversations.appendTaskEvent(ticketId, {
				kind: "message",
				text: "工人进度",
				entryKind: "agent.message",
				data: {
					messageId: "m-b3b-1",
					threadId: ticketId,
					direction: "out",
					messageKind: "progress",
					body: "工人进度",
				},
			});
			assert.equal(await entryCount(ticketId), before + 1, "agent.message 是事实，必须保留");
			const view = await chat.conversation.context(CTX);
			const written = view.entries[view.entries.length - 1]!;
			assert.equal(written.kind, "agent.message");
			assert.equal(written.model, undefined, "镜像条目不得进执行工人的模型上下文");

			await conversations.appendTaskUserMessage(ticketId, "这条不应该再写一遍");
			assert.equal(await entryCount(ticketId), before + 1, "用户消息由 resumeText 提交，mirror 不再预写");

			// 投递失败等「执行会话里没有对应事实」的提示强制留痕，但仍不进模型上下文。
			await conversations.appendTaskEvent(
				ticketId,
				{ kind: "notice", text: "【系统】这句话没送到执行端" },
				{ force: true },
			);
			assert.equal(await entryCount(ticketId), before + 2);
			const forcedView = await chat.conversation.context(CTX);
			const forced = forcedView.entries[forcedView.entries.length - 1]!;
			assert.equal(forced.kind, "agent.message");
			assert.equal(forced.model, undefined);
		} finally {
			conversations.forgetTaskConversation(ticketId);
		}
	});
});

test("off / 旧 host 票：镜像行为不变（文本条目仍带 model）", async () => {
	await withMode("off", async () => {
		const ticketId = "T-b3b-mirror-host";
		const chat = await createTaskChat(ticketId, "旧展示会话");
		seedTicket(ticketId, {
			employee: "host",
			tasks: 1,
			sessions: [
				{
					dir: "01-task",
					record: { conversationId: chat.internalId, store: "host", runtime: "host" },
				},
			],
		});
		try {
			await conversations.appendTaskEvent(ticketId, { kind: "notice", text: "【进度】旧库" });
			const view = await chat.conversation.context(CTX);
			const written = view.entries[view.entries.length - 1]!;
			assert.equal(written.kind, "pi.assistant");
			assert.ok(Array.isArray(written.model) && written.model.length === 1, "旧行为带 model");
		} finally {
			conversations.forgetTaskConversation(ticketId);
		}
	});
});
