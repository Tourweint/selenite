import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import {
	GenerationTask,
	Harness,
	MemoryStorage,
	ToolTask,
	createRegistry,
	defineExtension,
	defineTool,
	hook,
	type Extension,
	type HarnessSettings,
	type Registry,
	type ToolHookCall,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Type } from "typebox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
	POOL_ALLOWED_TOOLS,
	WORKER_EXTENSION_NAME,
	createWorkerExtension,
	installWorkerExtension,
	isTaskWorkerSession,
	workerExtensionSelection,
	type WorkerToolDeps,
} from "./worker-extension.ts";

/**
 * 工人扩展（2026-12-12 切片 B 铺路第二步）：
 *
 * - 普通会话（无 `task-` 前缀）安装扩展后工具面与安装前逐字节一致；
 * - `task-` 会话拿到 `write_plan` / `escalate` / `reply`，并且可以同时移除
 *   `lifediaryExt`（不注入记忆 / 人格 / 审批）；
 * - 路径边界、回合上限、工作过程上报等钩子仍挂在扩展上；
 * - 池 / host 的 `buildPoolRegistry` 仍使用同一份扩展（由 `pool-tools.test.ts` 覆盖）。
 *
 * 不起真进程、不连模型：Harness 用 `MemoryStorage`，只解析 `conversation.agent()`；
 * 钩子直接从扩展的 `hooks` 里取出当纯函数调（与 `pool-tools.test.ts` 同口径）。
 */

const CTX = BACKGROUND_CONTEXT;
// 测试夹具不依赖开发机 env：reply 必须在架、步骤起点上报必须开。
process.env.AGENT_MESSAGE_ENABLED = "true";
process.env.WORK_STEP_RUN_EVENTS = "true";
const TASK_DIR = path.resolve("worker-extension-test", "ticket");
const WORK_DIR = path.resolve("worker-extension-test", "repo");
const INSIDE = path.join(TASK_DIR, "src", "index.ts");
const OUTSIDE = path.resolve("worker-extension-test", "other-ticket", "secret.env");

/** 普通会话基线里的一个“记忆 / 人格 / 审批”替身扩展；任务会话应把它摘掉。 */
function lifediaryStandIn(): Extension {
	return defineExtension({
		name: "lifediary",
		tools: [
			defineTool({
				name: "remember",
				description: "夹具：普通会话的记忆入口",
				parameters: Type.Object({}),
				async execute() {
					return { output: [{ type: "text" as const, text: "ok" }] };
				},
			}),
		],
		hooks: [hook(ToolTask, { beforeTool: () => ({ block: "夹具 lifediaryExt 不应在任务会话里执行" }) })],
	});
}

function baseSettings(): HarnessSettings {
	return {
		retry: { enabled: false },
		progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
	};
}

function deps(over: Partial<WorkerToolDeps> = {}): WorkerToolDeps {
	return {
		dirsOf: () => [TASK_DIR, WORK_DIR],
		bashTimeoutSeconds: 0,
		submitEscalation: () => ({ ok: true }),
		submitReply: () => ({ ok: true }),
		emitWork: () => undefined,
		...over,
	};
}

async function openHarness(registry: Registry, settings: HarnessSettings): Promise<Harness> {
	return Harness.open(
		new MemoryStorage(),
		{
			models: createModels(),
			registry,
			settings,
		},
		CTX,
	);
}

function toolNamesOf(agent: { tools: readonly { name: string }[] }): string[] {
	return agent.tools.map((tool) => tool.name);
}

test("任务会话判定只看 task- 前缀；普通会话的编辑值恒为 remove", () => {
	const worker = createWorkerExtension(deps());
	const life = lifediaryStandIn();

	assert.equal(isTaskWorkerSession("task-t-123"), true);
	assert.equal(isTaskWorkerSession("chat-123"), false);
	assert.equal(isTaskWorkerSession("worker-123"), false);
	assert.equal(isTaskWorkerSession(undefined), false);

	const task = workerExtensionSelection("task-t-123", worker.extension, { without: [life] });
	assert.deepEqual(task, { add: [worker.extension], remove: [life] });

	// 普通会话不因为传了 without 就摘掉 lifediaryExt——它只负责把工人扩展挡在外面。
	const normal = workerExtensionSelection("chat-123", worker.extension, { without: [life] });
	assert.deepEqual(normal, { remove: [worker.extension] });
});

test("安装到主 registry 后：普通会话工具面与未安装时逐字节一致，task- 会话拿到三件", async () => {
	const life = lifediaryStandIn();

	// 基线 = 现在的普通会话：CodingTools + lifediaryExt，没有工人扩展。
	const baselineRegistry = createRegistry();
	baselineRegistry.install(CodingTools);
	baselineRegistry.install(life);
	const baselineHarness = await openHarness(baselineRegistry, baseSettings());
	try {
		const baseline = await baselineHarness.createConversation(
			{ ownership: { kind: "ownerless" } },
			CTX,
		);
		const baselineAgent = await baseline.agent(CTX);
		const baselineNames = toolNamesOf(baselineAgent);
		assert.ok(baselineNames.includes("remember"), "基线夹具应带上普通工具");
		for (const name of ["write_plan", "escalate", "reply"]) {
			assert.ok(!baselineNames.includes(name), `基线不该有 ${name}`);
		}

		// 安装后：registry 里多了扩展，但默认选择（settings）与普通会话的显式选择都把它排除。
		const registry = createRegistry();
		registry.install(CodingTools);
		registry.install(life);
		const installed = installWorkerExtension(registry, deps());
		const harness = await openHarness(registry, installed.defaultSettings(baseSettings()));
		try {
			// 没写过 agent.extensions 的普通会话：默认选择里没有工人扩展。
			const normalDefault = await harness.createConversation(
				{ ownership: { kind: "ownerless" } },
				CTX,
			);
			assert.deepEqual(
				toolNamesOf(await normalDefault.agent(CTX)),
				baselineNames,
				"安装后普通会话（默认选择）的工具面必须与安装前完全一致",
			);

			// 显式按外部 id 选择的普通会话：返回 remove，工具面同样不变。
			const normalSelected = await harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: { extensions: installed.extensionSelection("chat-abc") },
				},
				CTX,
			);
			const normalAgent = await normalSelected.agent(CTX);
			assert.deepEqual(toolNamesOf(normalAgent), baselineNames);
			assert.deepEqual(
				normalAgent.extensions.map((extension) => extension.name),
				["coding-tools", "lifediary"],
			);

			// task- 会话：加工人扩展、摘 lifediaryExt；三件协议工具都在。
			const task = await harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						extensions: installed.extensionSelection("task-t-abc", { without: [life] }),
					},
				},
				CTX,
			);
			const taskAgent = await task.agent(CTX);
			const taskNames = toolNamesOf(taskAgent);
			for (const name of ["write_plan", "escalate", "reply"]) {
				assert.ok(taskNames.includes(name), `task- 会话缺 ${name}`);
			}
			assert.ok(!taskNames.includes("remember"), "task- 会话不该带 lifediaryExt 的工具");
			assert.deepEqual(
				taskAgent.extensions.map((extension) => extension.name),
				["coding-tools", WORKER_EXTENSION_NAME],
			);
			// 工人扩展的工具顺序与池 / host 一致（缓存前缀资产）。
			assert.deepEqual(
				taskNames.filter((name) => name === "escalate" || name === "write_plan" || name === "reply"),
				["escalate", "write_plan", "reply"],
			);
		} finally {
			await harness.close(CTX);
		}
	} finally {
		await baselineHarness.close(CTX);
	}
});

test("工人扩展的边界 / 回合 / 上报钩子仍按会话号路由", async () => {
	const emitted: Array<{ type: string; id?: string; state?: string; name?: string; detail?: string }> = [];
	const released: number[] = [];
	const dirsByConversation = new Map<number, readonly string[]>([
		[7, [TASK_DIR, WORK_DIR]],
		[8, [path.resolve("worker-extension-test", "other"), WORK_DIR]],
	]);
	const handle = createWorkerExtension(
		deps({
			dirsOf: (conversationId) =>
				conversationId === undefined ? [] : (dirsByConversation.get(conversationId) ?? []),
			emitWork: (_conversationId, step) => emitted.push(step),
			releaseConversation: (conversationId) => released.push(conversationId),
		}),
	);
	const toolHook = handle.extension.hooks?.find((entry) => entry.task === ToolTask.definition.name);
	assert.ok(toolHook, "工人扩展缺 ToolTask 钩子");
	const handlers = toolHook.handlers as unknown as {
		beforeTool?: (call: ToolHookCall, api?: { conversationId?: number; taskId?: number }) => unknown;
		afterTool?: (
			call: ToolHookCall,
			result: { isError?: boolean },
			api?: { conversationId?: number; taskId?: number },
		) => unknown;
	};
	const beforeTool = handlers.beforeTool;
	const afterTool = handlers.afterTool;
	assert.ok(beforeTool && afterTool, "工人扩展缺 beforeTool / afterTool");

	const read = (target: string, id = "call-1"): ToolHookCall => ({
		type: "toolCall",
		id,
		name: "read",
		arguments: { path: target },
	});

	// 路径边界按会话号路由：7 号放行自己的任务目录，8 号不许串到 7 号。
	assert.equal(beforeTool(read(INSIDE), { conversationId: 7 }), undefined);
	assert.ok(
		(beforeTool(read(INSIDE), { conversationId: 8 }) as { block?: string } | undefined)?.block,
		"8 号会话不该放行 7 号的目录",
	);
	assert.ok(
		(beforeTool(read(OUTSIDE), { conversationId: 7 }) as { block?: string } | undefined)?.block,
		"界外路径必须拦",
	);
	// 拿不到会话号 = 没有边界，一律拦。
	assert.ok(
		(beforeTool(read(INSIDE)) as { block?: string } | undefined)?.block,
		"缺会话号时不该猜一个边界",
	);

	// 工作过程：顶层 read 上报 run / done；write_plan 不重复占工具行。
	// 前面的边界探测也会发 run（默认开），这里先清空，只看这一段。
	emitted.length = 0;
	beforeTool(read(INSIDE, "c1"), { conversationId: 7, taskId: 11 });
	afterTool(read(INSIDE, "c1"), { isError: false }, { conversationId: 7, taskId: 11 });
	afterTool(
		{ type: "toolCall", id: "c2", name: "write_plan", arguments: {} },
		{ isError: false },
		{ conversationId: 7, taskId: 12 },
	);
	assert.deepEqual(
		emitted.map((step) => [step.type, step.name, step.id, step.state]),
		[
			["tool", "read", "t11", "run"],
			["tool", "read", "t11", "done"],
		],
	);
	const genHook = handle.extension.hooks?.find((entry) => entry.task === GenerationTask.definition.name);
	const afterResponse = (genHook?.handlers as unknown as {
		afterResponse?: (message: { content: Array<{ type: string; thinking?: string; text?: string }> }) => void;
	})?.afterResponse;
	assert.ok(afterResponse, "工人扩展缺 afterResponse");
	afterResponse({
		content: [
			{ type: "thinking", thinking: "先看入口" },
			{ type: "text", text: "定位到了" },
		],
	});
	assert.deepEqual(
		emitted.slice(2).map((step) => [step.type, step.detail]),
		[
			["thinking", "先看入口"],
			["text", "定位到了"],
		],
	);

	// 回合上限：只数顶层调用；用尽后仍允许写 REPORT.md；新一轮重置。
	const limited = createWorkerExtension(deps({ maxTurns: 1 }));
	const limitedHook = limited.extension.hooks?.find(
		(entry) => entry.task === ToolTask.definition.name,
	);
	const limitedBefore = (limitedHook?.handlers as unknown as {
		beforeTool?: (call: ToolHookCall, api?: { conversationId?: number }) => unknown;
	})?.beforeTool;
	assert.ok(limitedBefore);
	assert.equal(limitedBefore(read(INSIDE, "a"), { conversationId: 7 }), undefined);
	const blocked = limitedBefore(read(INSIDE, "b"), { conversationId: 7 }) as
		| { block?: string }
		| undefined;
	assert.match(blocked?.block ?? "", /工具调用已达上限（1 次）/);
	assert.equal(
		limitedBefore(
			{ type: "toolCall", id: "report", name: "write", arguments: { path: path.join(TASK_DIR, "REPORT.md") } },
			{ conversationId: 7 },
		),
		undefined,
		"额度用尽也必须允许写 REPORT.md",
	);
	limited.resetTurnCalls(7);
	assert.equal(limitedBefore(read(INSIDE, "c"), { conversationId: 7 }), undefined);

	// release：回合计数与装配层自己的按会话表一起清。
	handle.releaseConversation(7);
	assert.deepEqual(released, [7]);

	// 白名单与池同源：七件之外的工具在 beforeTool 就被拦。
	assert.deepEqual([...POOL_ALLOWED_TOOLS].sort(), [
		"bash",
		"edit",
		"escalate",
		"read",
		"reply",
		"write",
		"write_plan",
	]);
	const denied = beforeTool(
		{ type: "toolCall", id: "d1", name: "delegate", arguments: {} },
		{ conversationId: 7 },
	) as { block?: string } | undefined;
	assert.match(denied?.block ?? "", /未获授权/);

	// bash 默认超时只补模型没传的 timeout（唯一改参数的一步）。
	const timed = createWorkerExtension(deps({ bashTimeoutSeconds: 300 }));
	const timedHook = timed.extension.hooks?.find(
		(entry) => entry.task === ToolTask.definition.name,
	);
	const timedBefore = (timedHook?.handlers as unknown as {
		beforeTool?: (call: ToolHookCall, api?: { conversationId?: number }) => unknown;
	})?.beforeTool;
	assert.ok(timedBefore);
	assert.deepEqual(
		timedBefore(
			{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "pnpm test" } },
			{ conversationId: 7 },
		),
		{ arguments: { command: "pnpm test", timeout: 300 } },
	);
	assert.equal(
		timedBefore(
			{ type: "toolCall", id: "b2", name: "bash", arguments: { command: "pnpm test", timeout: 5 } },
			{ conversationId: 7 },
		),
		undefined,
		"模型自己传了 timeout 就不覆盖",
	);
});

test("AGENT_MESSAGE_ENABLED=off 时 reply 不注册，其余两件仍在（回滚开关）", () => {
	const previous = process.env.AGENT_MESSAGE_ENABLED;
	process.env.AGENT_MESSAGE_ENABLED = "false";
	try {
		const handle = createWorkerExtension(deps());
		assert.deepEqual(
			(handle.extension.tools ?? []).map((tool) => tool.name),
			["escalate", "write_plan"],
		);
	} finally {
		if (previous === undefined) delete process.env.AGENT_MESSAGE_ENABLED;
		else process.env.AGENT_MESSAGE_ENABLED = previous;
	}
});
