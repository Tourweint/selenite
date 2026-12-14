import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Chats } from "@lifediary/agent/agent/shared.ts";

/**
 * 执行会话模型 / 推理档隔离（2026-12-12 切片 B 最后一个硬前提）。
 *
 * 真 Harness（主装配 `lifecycle.getHarness()`，临时 SQLite）+ 真 `providers.json`
 * + 假上游 fetch：
 *   - 两个 `task-` 会话分别钉不同供应商 / 模型 / 推理档，各自请求打到各自 baseUrl，
 *     body.model / reasoning_effort 各是各的；
 *   - 普通会话仍走全局 provider，body 不带按票推理档；
 *   - 开关关（`TASK_SESSION_MODEL_ISOLATION=false`）时两张票都回全局模型；
 *   - `ensureConversationModel` / 首次工具升档不改写已隔离的 task- 会话。
 *
 * 不切执行路径：测试只调 `openOrCreateChat(..., taskModel)`，host / pool 的跑票代码未改。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-task-session-model-"));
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
				modelThinkingLevels: { mA: ["off", "low", "high", "xhigh", "max"] },
				createdAt: "2026-12-12T00:00:00.000Z",
			},
			{
				id: "beta",
				name: "Beta",
				baseUrl: "https://beta.example/v1",
				keyEnv: "BETA_KEY",
				models: ["mB"],
				modelMeta: { mB: { contextWindow: 128_000, maxTokens: 4_096 } },
				modelThinkingLevels: { mB: ["off", "low", "medium", "high", "xhigh", "max"] },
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
process.env.BETA_KEY = "beta-test-key";
process.env.PROVIDERS_CONFIG = "true";
process.env.PROVIDERS_PATH = providersPath;
process.env.MODEL_RUNTIME_PATH = join(root, "runtime.json");
process.env.MODEL_VARIANT_PRESEEDED = "true";
process.env.TASK_SESSION_MODEL_ISOLATION = "";

const CTX = BACKGROUND_CONTEXT;

const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const llm = await import("@lifediary/llm");
const session = await import("@lifediary/agent/agent/session-open.ts");
const modelMod = await import("@lifediary/agent/agent/task-session-model.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
const unattended = await import("@lifediary/agent/unattended.ts");

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 没开过 */
	}
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* Windows 句柄延迟释放：留给系统清 */
	}
});

function sseResponse(text: string): Response {
	const chunk = (payload: Record<string, unknown>): string =>
		`data: ${JSON.stringify({
			id: "chatcmpl-task-model-test",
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

interface RecordedRequest {
	url: string;
	body: Record<string, unknown>;
}

async function withFetchCapture<T>(fn: (requests: RecordedRequest[]) => Promise<T>): Promise<T> {
	const realFetch = globalThis.fetch;
	const requests: RecordedRequest[] = [];
	globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: String((input as { url?: unknown }).url ?? input);
		const raw = typeof init?.body === "string" ? init.body : "";
		let body: Record<string, unknown> = {};
		try {
			body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
		} catch {
			/* 记录空对象，断言会挂 */
		}
		requests.push({ url, body });
		return sseResponse("好的");
	}) as typeof fetch;
	try {
		return await fn(requests);
	} finally {
		globalThis.fetch = realFetch;
	}
}

test("开关缺省开；只有 false / 0 / off 才关", () => {
	assert.equal(modelMod.taskSessionModelIsolationEnabled({}), true);
	assert.equal(modelMod.taskSessionModelIsolationEnabled({ TASK_SESSION_MODEL_ISOLATION: "" }), true);
	assert.equal(modelMod.taskSessionModelIsolationEnabled({ TASK_SESSION_MODEL_ISOLATION: "true" }), true);
	for (const off of ["false", "0", "off", " OFF "]) {
		assert.equal(
			modelMod.taskSessionModelIsolationEnabled({ TASK_SESSION_MODEL_ISOLATION: off }),
			false,
			off,
		);
	}
});

test("两个 task- 会话各钉各的模型 / 推理档；普通会话仍走全局 provider", async () => {
	unattended.resetUnattendedState();
	const suffix = Date.now();
	const a = await session.openOrCreateChat(`task-A-${suffix}`, undefined, "task", {
		model: "mA",
		providerId: "alpha",
		reasoning: "high",
	});
	const b = await session.openOrCreateChat(`task-B-${suffix}`, undefined, "task", {
		model: "mB",
		providerId: "beta",
		reasoning: "max",
	});
	const normal = await session.openOrCreateChat(`chat-normal-${suffix}`);

	const agentA = await a.conversation.agent(CTX);
	const agentB = await b.conversation.agent(CTX);
	const agentNormal = await normal.conversation.agent(CTX);
	assert.ok(agentA.model?.provider.startsWith(llm.TASK_SESSION_PROVIDER_PREFIX));
	assert.ok(agentB.model?.provider.startsWith(llm.TASK_SESSION_PROVIDER_PREFIX));
	assert.notEqual(agentA.model?.provider, agentB.model?.provider, "两票 provider 必须不同");
	assert.equal(agentA.model?.modelId, "mA");
	assert.equal(agentB.model?.modelId, "mB");
	assert.equal(agentA.thinkingLevel, "high");
	assert.equal(agentB.thinkingLevel, "max");
	assert.equal(agentNormal.model?.provider, "alpha", "普通会话仍是全局供应商");
	assert.ok(!agentNormal.model?.provider.startsWith(llm.TASK_SESSION_PROVIDER_PREFIX));

	const modelA = llm.currentModels().getModel(agentA.model!.provider, "mA");
	const modelB = llm.currentModels().getModel(agentB.model!.provider, "mB");
	assert.equal(modelA?.baseUrl, "https://alpha.example/v1");
	assert.equal(modelB?.baseUrl, "https://beta.example/v1");
	assert.equal((modelA as { reasoning?: boolean }).reasoning, true);
	assert.equal((modelB as { reasoning?: boolean }).reasoning, true);
	assert.deepEqual(
		(modelA as { thinkingLevelMap?: Record<string, string> }).thinkingLevelMap,
		{ xhigh: "xhigh", max: "max" },
	);
	// 压缩百分比按各自窗口换算：两个 task- ref 都在窗口表里。
	const windows = llm.contextWindowsByRef();
	assert.equal(windows.get(`${agentA.model!.provider}/mA`), 64_000);
	assert.equal(windows.get(`${agentB.model!.provider}/mB`), 128_000);

	await withFetchCapture(async (requests) => {
		// 两票同时投递：证明不是"串行跑所以碰巧没串"，而是 provider / 档位真的按会话。
		const pending = [a, b, normal].map((chat) =>
			chat.conversation.submit({ type: "input", content: "你好" }, CTX),
		);
		for (const submission of await Promise.all(pending)) await submission.wait(CTX);
		await (await lifecycle.getHarness()).waitForIdle(CTX);

		assert.equal(requests.length, 3);
		const high = requests.find((request) => request.body.reasoning_effort === "high");
		const max = requests.find((request) => request.body.reasoning_effort === "max");
		const plain = requests.find((request) => request.body.reasoning_effort === undefined);
		assert.ok(high, "应有一票带 high");
		assert.ok(max, "应有一票带 max");
		assert.ok(plain, "普通会话不应带按票档位");
		assert.equal(new URL(high.url).host, "alpha.example");
		assert.equal(high.body.model, "mA");
		assert.equal(new URL(max.url).host, "beta.example");
		assert.equal(max.body.model, "mB");
		// 普通会话的思考档是 off 变体：不带 reasoning_effort，走 enable_thinking=false。
		assert.equal(new URL(plain.url).host, "alpha.example");
		assert.equal(plain.body.model, "mA");
		assert.equal(plain.body.enable_thinking, false);
	});

	// 一轮跑完，会话自己的模型 / 档位没有被全局链路改掉。
	assert.deepEqual(await a.conversation.agent(CTX).then((agent) => agent.model), agentA.model);
	assert.deepEqual(await b.conversation.agent(CTX).then((agent) => agent.model), agentB.model);
	assert.equal((await a.conversation.agent(CTX)).thinkingLevel, "high");
	assert.equal((await b.conversation.agent(CTX)).thinkingLevel, "max");
});

test("开关关：两个 task- 会话都回到当前全局模型，推理档不生效", async () => {
	unattended.resetUnattendedState();
	process.env.TASK_SESSION_MODEL_ISOLATION = "false";
	try {
		const suffix = Date.now();
		const a = await session.openOrCreateChat(`task-off-A-${suffix}`, undefined, "task", {
			model: "mA",
			providerId: "alpha",
			reasoning: "high",
		});
		const b = await session.openOrCreateChat(`task-off-B-${suffix}`, undefined, "task", {
			model: "mB",
			providerId: "beta",
			reasoning: "max",
		});
		const agentA = await a.conversation.agent(CTX);
		const agentB = await b.conversation.agent(CTX);
		const globalRef = llm.chatModelRef("off");
		assert.deepEqual(agentA.model, globalRef);
		assert.deepEqual(agentB.model, globalRef);
		assert.notEqual(agentA.model?.provider.startsWith(llm.TASK_SESSION_PROVIDER_PREFIX), true);
		assert.equal(agentA.thinkingLevel, "off");
		assert.equal(agentB.thinkingLevel, "off");
	} finally {
		process.env.TASK_SESSION_MODEL_ISOLATION = "";
	}
});

test("普通会话的模型修复与首次工具升档不改写已隔离的 task- 会话", async () => {
	unattended.resetUnattendedState();
	const suffix = Date.now();
	const chat = await session.openOrCreateChat(`task-guard-${suffix}`, undefined, "task", {
		model: "mB",
		providerId: "beta",
		reasoning: "max",
	});
	const before = await chat.conversation.agent(CTX);
	assert.equal(before.thinkingLevel, "max");

	// `ensureConversationModel` 是普通聊天流的"坏引用修复"；对专用 task- provider 必须不碰。
	await session.ensureConversationModel(chat.conversation, chat.internalId);
	assert.deepEqual(await chat.conversation.agent(CTX).then((agent) => agent.model), before.model);
	assert.equal((await chat.conversation.agent(CTX)).thinkingLevel, "max");

	// 首次工具调用升档（主聊天默认 low）也必须跳过 task- 会话。
	const thinking = await import("@lifediary/agent/agent/lifecycle-thinking.ts");
	await thinking.switchThinkingOnTool({ conversationId: chat.internalId } as never, CTX);
	const after = await chat.conversation.agent(CTX);
	assert.deepEqual(after.model, before.model);
	assert.equal(after.thinkingLevel, "max");
});

test("会话表映射仍写 Chats（切片 B 的 guard / 索引依赖它）", async () => {
	const suffix = Date.now();
	const externalId = `task-mapping-${suffix}`;
	const chat = await session.openOrCreateChat(externalId, undefined, "task", {
		model: "mA",
		providerId: "alpha",
	});
	const harness = await lifecycle.getHarness();
	const chats = await harness.snapshot(Chats, CTX);
	assert.equal(chats?.byExternal?.[externalId], chat.internalId);
});

test("目录重建不会清掉执行会话专用 provider", () => {
	const target = llm.taskSessionModelRef({ modelId: "mA", providerId: "alpha" });
	assert.ok(llm.currentModels().getModel(target.provider, "mA"));
	// 目录代数 +1（medium 不在 preseed 名单）→ 下一次 currentModels() 走 rebuild。
	llm.chatModelRefFor("alpha", "mA", "medium");
	assert.ok(
		llm.currentModels().getModel(target.provider, "mA"),
		"rebuild 后 task- provider 仍应在目录里",
	);
	assert.equal(llm.contextWindowsByRef().get(`${target.provider}/mA`), 64_000);
});

test("已存在的 task- 会话按新票面快照改模型 / 推理档；configureTaskChat 同样生效", async () => {
	unattended.resetUnattendedState();
	const suffix = Date.now();
	const externalId = `task-resume-${suffix}`;
	const first = await session.openOrCreateChat(externalId, undefined, "task", {
		model: "mA",
		providerId: "alpha",
		reasoning: "low",
	});
	const reopened = await session.openOrCreateChat(externalId, undefined, "task", {
		model: "mB",
		providerId: "beta",
		reasoning: "max",
	});
	assert.equal(reopened.internalId, first.internalId);
	const agent = await reopened.conversation.agent(CTX);
	assert.ok(agent.model?.provider.startsWith(llm.TASK_SESSION_PROVIDER_PREFIX));
	assert.equal(agent.model?.modelId, "mB");
	assert.equal(agent.thinkingLevel, "max");

	await session.configureTaskChat(reopened, "任务提示", undefined, {
		model: "mA",
		providerId: "alpha",
		reasoning: "high",
	});
	const configured = await reopened.conversation.agent(CTX);
	assert.ok(configured.model?.provider.startsWith(llm.TASK_SESSION_PROVIDER_PREFIX));
	assert.equal(configured.model?.modelId, "mA");
	assert.equal(configured.thinkingLevel, "high");
});

test("主 Harness 按需装工人扩展：普通会话工具面不变，task- 会话拿到三件", async () => {
	const harness = await lifecycle.getHarness();
	const worker = await lifecycle.ensureMainWorkerExtension(harness, {
		dirsOf: () => [],
		bashTimeoutSeconds: 0,
		submitEscalation: () => ({ ok: true }),
		submitReply: () => ({ ok: true }),
		emitWork: () => undefined,
	});
	const suffix = Date.now();
	const normal = await session.openOrCreateChat(`chat-ext-${suffix}`);
	const normalNames = (await normal.conversation.agent(CTX)).tools.map((tool) => tool.name);
	for (const name of ["write_plan", "escalate", "reply"]) {
		assert.ok(!normalNames.includes(name), `普通会话不该有 ${name}（安装工人扩展后工具面不变）`);
	}
	const externalId = `task-ext-${suffix}`;
	const chat = await session.openOrCreateChatOn(harness, externalId, undefined, "task", undefined, {
		extensions: worker.extensionSelection(externalId),
	});
	const taskNames = (await chat.conversation.agent(CTX)).tools.map((tool) => tool.name);
	for (const name of ["write_plan", "escalate", "reply"]) {
		assert.ok(taskNames.includes(name), `task- 会话缺 ${name}`);
	}
});

test("已隔离的会话在开关关掉后按票面快照回到全局模型，并清掉旧档位", async () => {
	unattended.resetUnattendedState();
	const externalId = `task-rollback-${Date.now()}`;
	const chat = await session.openOrCreateChat(externalId, undefined, "task", {
		model: "mB",
		providerId: "beta",
		reasoning: "max",
	});
	assert.equal((await chat.conversation.agent(CTX)).thinkingLevel, "max");

	process.env.TASK_SESSION_MODEL_ISOLATION = "false";
	try {
		await modelMod.configureTaskSessionModel(chat.conversation, {
			model: "mB",
			providerId: "beta",
			reasoning: "max",
		});
		const agent = await chat.conversation.agent(CTX);
		assert.deepEqual(agent.model, llm.chatModelRef("off"));
		assert.equal(agent.thinkingLevel, "off");
	} finally {
		process.env.TASK_SESSION_MODEL_ISOLATION = "";
	}
});

