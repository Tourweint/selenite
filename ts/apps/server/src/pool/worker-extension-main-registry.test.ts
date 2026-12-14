import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
	Harness,
	MemoryStorage,
	createRegistry,
	defineExtension,
	type HarnessSettings,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type { MemoryScope } from "@lifediary/memory";
import {
	WORKER_EXTENSION_NAME,
	installWorkerExtension,
	type WorkerToolDeps,
} from "@lifediary/agent/agent/worker-extension.ts";

/**
 * 主 registry 的真实形状回归（2026-12-12 切片 B 铺路第二步）：
 * `CodingTools + createTools`（与 `lifecycle-harness.ts` 的装配同形）安装工人扩展后，
 * 普通会话的工具面与安装前逐字节一致；`task-` 会话拿到三件协议工具且不带
 * `lifediaryExt` 的工具。
 *
 * 与 `worker-extension.test.ts` 的分工：那份用最小夹具证明选择机制；这份用真实
 * `createTools` 证明主 registry 的工具集合下结论同样成立。
 *
 * 不起真进程、不连模型：`MemoryStorage` + `conversation.agent()` 只做解析。
 */

// 先设 env 再动态 import `tools.ts`（模块加载即读 policy / 记忆开关）。
process.env.MEMORY_ENABLED = "false";
process.env.LLM_PROVIDER = "faux";
process.env.AGENT_TOOL_POLICY = "read-only";
// 工具池指到不存在的临时路径：不读仓库 `.data/`，默认空按需池。
process.env.AGENT_TOOL_POOL_PATH = fileURLToPath(
	new URL("./.worker-ext-no-tool-pool.json", import.meta.url),
);
const { createTools } = await import("../tools.ts");

const CTX = BACKGROUND_CONTEXT;
const SCOPE: MemoryScope = { type: "global" };

function deps(): WorkerToolDeps {
	return {
		dirsOf: () => [],
		bashTimeoutSeconds: 0,
		submitEscalation: () => ({ ok: true }),
		submitReply: () => ({ ok: true }),
		emitWork: () => undefined,
	};
}

function settings(): HarnessSettings {
	return {
		retry: { enabled: false },
		progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
	};
}

async function openHarness(
	registry: ReturnType<typeof createRegistry>,
	harnessSettings: HarnessSettings,
): Promise<Harness> {
	return Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry, settings: harnessSettings },
		CTX,
	);
}

test("真实主 registry：装工人扩展后普通会话工具面不变，task- 会话拿到三件", async () => {
	const lifediary = defineExtension({
		name: "lifediary",
		tools: createTools({ memory: null, scopeOf: () => SCOPE }),
	});

	const baselineRegistry = createRegistry();
	baselineRegistry.install(CodingTools);
	baselineRegistry.install(lifediary);
	const baselineHarness = await openHarness(baselineRegistry, settings());
	try {
		const baseline = await baselineHarness.createConversation(
			{ ownership: { kind: "ownerless" } },
			CTX,
		);
		const baselineNames = (await baseline.agent(CTX)).tools.map((tool) => tool.name);
		assert.ok(baselineNames.includes("remember"), "真实主 registry 的最小装配应带记忆工具");
		for (const name of ["write_plan", "escalate", "reply"]) {
			assert.ok(!baselineNames.includes(name), `基线不该有 ${name}`);
		}

		const registry = createRegistry();
		registry.install(CodingTools);
		registry.install(lifediary);
		const worker = installWorkerExtension(registry, deps());
		const harness = await openHarness(registry, worker.defaultSettings(settings()));
		try {
			// 升级前就存在、从没写过 agent.extensions 的普通会话。
			const normalDefault = await harness.createConversation(
				{ ownership: { kind: "ownerless" } },
				CTX,
			);
			assert.deepEqual(
				(await normalDefault.agent(CTX)).tools.map((tool) => tool.name),
				baselineNames,
				"安装工人扩展后普通会话工具面必须与安装前逐字节一致",
			);

			// 显式按外部 id 选择的普通会话。
			const normalSelected = await harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: { extensions: worker.extensionSelection("chat-main") },
				},
				CTX,
			);
			assert.deepEqual(
				(await normalSelected.agent(CTX)).tools.map((tool) => tool.name),
				baselineNames,
			);

			// task- 执行会话：三件协议工具在，lifediaryExt 的工具不在。
			const task = await harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						extensions: worker.extensionSelection("task-T-1", { without: [lifediary] }),
					},
				},
				CTX,
			);
			const taskAgent = await task.agent(CTX);
			const taskNames = taskAgent.tools.map((tool) => tool.name);
			for (const name of ["write_plan", "escalate", "reply"]) {
				assert.ok(taskNames.includes(name), `task- 会话缺 ${name}`);
			}
			assert.ok(!taskNames.includes("remember"), "task- 会话不该带 lifediaryExt 的工具");
			assert.deepEqual(
				taskAgent.extensions.map((extension) => extension.name),
				["coding-tools", WORKER_EXTENSION_NAME],
			);
		} finally {
			await harness.close(CTX);
		}
	} finally {
		await baselineHarness.close(CTX);
	}
});
