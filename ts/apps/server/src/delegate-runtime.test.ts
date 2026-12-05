import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import type { MemoryScope } from "@lifediary/memory";
import type { ChancellorEvent, ChancellorRequest, TicketResult } from "@lifediary/chancellor";
import { flagEnabled } from "@lifediary/core";
import {
	executorForDelegation,
	readExecutorConfig,
	writeExecutorConfigFull,
	type CustomExecutorDef,
} from "./executor-config.ts";
import { resetDelegationMessages } from "./delegation-messages.ts";
import { startDelegation } from "./delegation-start-delegation.ts";

/**
 * 四档开关（2026-12-05 双运行时方案 §三）：delegate 工具面 + 全关语义。
 *
 * 覆盖：both 才出 runtime 参数、单档不出；off 时工具不注册（装配层用
 * flagEnabled("CHANCELLOR_ENABLED") 判定）；越档执行回 executor_disabled；
 * 直派任务端点 / tickets retry·say / task_control retry·continue / 入站中继
 * 在 off 时统一 dispatch_disabled 或 remote_disabled，cancel、运行中插话与
 * 只读 work 端点不受影响。不起模型、不碰真 durable。
 */

const SCOPE: MemoryScope = { type: "global" };

type DelegateTool = {
	name: string;
	parameters: { properties?: Record<string, unknown> };
	execute: (args: unknown, api: unknown, context: unknown) => Promise<unknown>;
};

function delegateOf(runtime: string): DelegateTool {
	const previous = process.env.WORKER_RUNTIME;
	process.env.WORKER_RUNTIME = runtime;
	try {
		// 动态 import：createTools 在调用时读 WORKER_RUNTIME（工具面随 Harness 装载冻结）。
		const tools = loadTools();
		const delegate = tools.find((tool) => tool.name === "delegate");
		assert.ok(delegate, `${runtime} 档应有 delegate（装配层负责 off 时不传 deps.delegate）`);
		return delegate as unknown as DelegateTool;
	} finally {
		restore("WORKER_RUNTIME", previous);
	}
}

// 动态 import 只做一次；后续 createTools 都读当时的 process.env。
interface ToolsModule {
	createTools: (deps: {
		memory: null;
		scopeOf: () => MemoryScope;
		delegate?: boolean;
		delegateRun?: never;
	}) => { name: string }[];
}
let toolsModule: ToolsModule | null = null;

function loadTools() {
	return toolsModule!.createTools({ memory: null, scopeOf: () => SCOPE, delegate: true });
}

function restore(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function textOf(result: unknown): string {
	const output = (result as { output?: { type?: string; text?: string }[] }).output;
	return output?.map((item) => item.text ?? "").join("\n") ?? "";
}

test("delegate.runtime：仅 both 档进 schema，pool / host 单档不出现", async () => {
	toolsModule = (await import("./tools.ts")) as unknown as ToolsModule;
	const properties = (runtime: string) => delegateOf(runtime).parameters.properties ?? {};
	assert.equal("runtime" in properties("pool"), false, "只池档没有可选项");
	assert.equal("runtime" in properties("host"), false, "只宿主档没有可选项");
	assert.equal("runtime" in properties("off"), false, "关档也不给可选参数");
	assert.ok("runtime" in properties("both"), "both 档由模型按单选 pool / host");
});

test("off 档：CHANCELLOR_ENABLED 生效值 false，delegate / propose_project 不上架", async () => {
	toolsModule = (await import("./tools.ts")) as unknown as ToolsModule;
	const previous = process.env.WORKER_RUNTIME;
	process.env.WORKER_RUNTIME = "off";
	try {
		assert.equal(flagEnabled("CHANCELLOR_ENABLED"), false, "隐藏父项被 WORKER_RUNTIME=off 连带关");
		// 装配层（agent/lifecycle-harness.ts）传的就是这个生效值。
		const tools = toolsModule.createTools({
			memory: null,
			scopeOf: () => SCOPE,
			delegate: flagEnabled("CHANCELLOR_ENABLED"),
		});
		const names = tools.map((tool) => tool.name);
		assert.equal(names.includes("delegate"), false);
		assert.equal(names.includes("propose_project"), false);
	} finally {
		restore("WORKER_RUNTIME", previous);
	}
});

test("越档执行：runtime 指向没开的运行时回 executor_disabled，不回落", async () => {
	toolsModule = (await import("./tools.ts")) as unknown as ToolsModule;
	const previous = process.env.WORKER_RUNTIME;
	process.env.WORKER_RUNTIME = "pool";
	try {
		const tools = toolsModule.createTools({
			memory: null,
			scopeOf: () => SCOPE,
			delegate: true,
			// 走到执行层就说明越档没拦住：直接失败。
			delegateRun: (() => {
				throw new Error("不该起单");
			}) as never,
		});
		const delegate = tools.find((tool) => tool.name === "delegate") as unknown as DelegateTool;
		const result = await delegate.execute(
			{ requirement: "测试越档", runtime: "host" } as never,
			{ conversationId: 9100 } as never,
			{} as never,
		);
		assert.equal((result as { isError?: boolean }).isError, true, "派活没成要看得见");
		assert.match(textOf(result), /executor_disabled/);
		assert.match(textOf(result), /这个执行器没开，请派另一个/);
	} finally {
		restore("WORKER_RUNTIME", previous);
	}
});

test("直派任务：WORKER_RUNTIME=off → 400 dispatch_disabled，不建票", async () => {
	const { createDirectTask } = await import("./direct-task.ts");
	const previous = process.env.WORKER_RUNTIME;
	process.env.WORKER_RUNTIME = "off";
	try {
		const result = await createDirectTask({ requirement: "测试直派" });
		assert.equal(result.ok, false);
		if (!result.ok) {
			assert.equal(result.status, 400);
			assert.equal(result.body.error, "dispatch_disabled");
			assert.equal(result.body.message, "派活未开启");
		}
	} finally {
		restore("WORKER_RUNTIME", previous);
	}
});

test("off 档：respond_escalation 不上架；on 档照旧上架", async () => {
	toolsModule ??= (await import("./tools.ts")) as unknown as ToolsModule;
	const previous = process.env.WORKER_RUNTIME;
	try {
		process.env.WORKER_RUNTIME = "off";
		const offNames = toolsModule.createTools({ memory: null, scopeOf: () => SCOPE }).map(
			(tool) => tool.name,
		);
		assert.equal(offNames.includes("respond_escalation"), false, "派活全关时不上报");
		process.env.WORKER_RUNTIME = "pool";
		const onNames = toolsModule.createTools({ memory: null, scopeOf: () => SCOPE }).map(
			(tool) => tool.name,
		);
		assert.ok(onNames.includes("respond_escalation"), "默认档行为不变");
	} finally {
		restore("WORKER_RUNTIME", previous);
	}
});

test("off 档：task_control 的 retry / continue 回 dispatch_disabled；on 档仍走原路径", async () => {
	toolsModule ??= (await import("./tools.ts")) as unknown as ToolsModule;
	const previous = {
		runtime: process.env.WORKER_RUNTIME,
		workRoot: process.env.CHANCELLOR_WORK_ROOT,
	};
	const root = mkdtempSync(join(tmpdir(), "lifediary-tasks-off-"));
	process.env.CHANCELLOR_WORK_ROOT = root;
	try {
		const taskControlOf = () => {
			const tools = toolsModule!.createTools({ memory: null, scopeOf: () => SCOPE });
			const tool = tools.find((item) => item.name === "task_control") as unknown as DelegateTool;
			assert.ok(tool, "task_control 恒注册");
			return tool;
		};
		process.env.WORKER_RUNTIME = "off";
		for (const action of ["retry", "continue"]) {
			const result = await taskControlOf().execute(
				{ ticketId: "T-NONE", action, ...(action === "continue" ? { text: "返工" } : {}) } as never,
				{} as never,
				{} as never,
			);
			assert.match(textOf(result), /dispatch_disabled/);
			assert.match(textOf(result), /派活未开启/);
		}
		process.env.WORKER_RUNTIME = "pool";
		// on 档取 say 验证原路径没被误伤（不建票、不开簿记库；retry 的 on 路径由
		// /tickets 那条用例覆盖）。
		const onResult = await taskControlOf().execute(
			{ ticketId: "T-NONE", action: "say", text: "还在吗" } as never,
			{} as never,
			{} as never,
		);
		assert.doesNotMatch(textOf(onResult), /dispatch_disabled/, "on 档 say 行为不变");
		assert.match(textOf(onResult), /not_found/, "原路径照旧回找不到单");
	} finally {
		restore("WORKER_RUNTIME", previous.runtime);
		restore("CHANCELLOR_WORK_ROOT", previous.workRoot);
		rmSync(root, { recursive: true, force: true });
	}
});

test("off 档：/tickets retry|say 400 dispatch_disabled；cancel 与只读 work 不受影响", async () => {
	const { mountDelegationApi } = await import("./delegation-mount.ts");
	const previous = {
		runtime: process.env.WORKER_RUNTIME,
		workRoot: process.env.CHANCELLOR_WORK_ROOT,
		db: process.env.DELEGATIONS_DB_PATH,
	};
	const root = mkdtempSync(join(tmpdir(), "lifediary-tickets-off-"));
	// 簿记库句柄归进程内单例、测试进程结束前不关；放到独立临时目录，不参与 rm。
	const dbRoot = mkdtempSync(join(tmpdir(), "lifediary-tickets-db-"));
	process.env.CHANCELLOR_WORK_ROOT = root;
	process.env.DELEGATIONS_DB_PATH = join(dbRoot, "delegations.sqlite");
	const app = new Hono();
	mountDelegationApi(app, { workRoot: root });
	const post = (path: string, body?: unknown) =>
		app.request(path, {
			method: "POST",
			...(body === undefined
				? {}
				: { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
		});
	try {
		process.env.WORKER_RUNTIME = "off";
		for (const [path, body] of [
			["/api/v1/tickets/T-NONE/retry", undefined],
			["/api/v1/tickets/T-NONE/say", { text: "返工" }],
		] as const) {
			const response = await post(path, body);
			assert.equal(response.status, 400);
			const payload = (await response.json()) as { error: string; message: string };
			assert.equal(payload.error, "dispatch_disabled");
			assert.equal(payload.message, "派活未开启");
		}
		// cancel 保留：不返回 dispatch_disabled（没有这张单，走到原路径的 404）。
		const cancel = await post("/api/v1/tickets/T-NONE/cancel");
		const cancelBody = (await cancel.json()) as { error?: string };
		assert.notEqual(cancelBody.error, "dispatch_disabled");
		// 只读工作过程端点不受开关影响。
		const work = await app.request("/api/v1/tickets/T-NONE/work");
		assert.equal(work.status, 404, "没有这张单 → 404，不是 dispatch_disabled");

		// on 档：retry 回到原路径（没有这张单 → 404 not_found）。
		process.env.WORKER_RUNTIME = "pool";
		const retryOn = await post("/api/v1/tickets/T-NONE/retry");
		assert.equal(retryOn.status, 404);
		const retryOnBody = (await retryOn.json()) as { error?: string };
		assert.equal(retryOnBody.error, "not_found");
	} finally {
		restore("WORKER_RUNTIME", previous.runtime);
		restore("CHANCELLOR_WORK_ROOT", previous.workRoot);
		restore("DELEGATIONS_DB_PATH", previous.db);
		rmSync(root, { recursive: true, force: true });
	}
});

test("off 档：入站中继 accept 走 remote_disabled 拒绝", async () => {
	const { createMatrixChannels } = await import("./relay-matrix.ts");
	const { RelayInvokeError } = await import("./relay-client.ts");
	const previous = process.env.WORKER_RUNTIME;
	process.env.WORKER_RUNTIME = "off";
	try {
		await assert.rejects(
			() =>
				createMatrixChannels().accept({
					requestId: "req-12345678",
					prompt: "远端派活",
					originDeviceId: "device-1",
					createdAt: Date.now(),
				}),
			(error: unknown) =>
				error instanceof RelayInvokeError &&
				error.code === "remote_disabled" &&
				/派活/.test(error.message),
		);
	} finally {
		restore("WORKER_RUNTIME", previous);
	}
});

/* ── 2026-12-05 自定义 CLI：派单 / 直派任务跟随设置 ───────────────── */

/** 测试用自定义执行器定义（结构同 `.data/executor.json` 的 custom[]）。 */
const MY_CLI: CustomExecutorDef = {
	id: "my-cli",
	label: "My CLI",
	command: "mycli",
	args: ["-p", "{prompt}"],
	promptMode: "arg",
	output: { format: "text" },
};

const DISPATCH_ENV_KEYS = [
	"EXECUTOR_CONFIG_PATH",
	"EXECUTOR_CONFIG",
	"EXECUTOR_PLUGINS",
	"EXECUTOR_CUSTOM",
	"CHANCELLOR_EMPLOYEE",
	"CHANCELLOR_APPROVAL_LEVEL",
	"WORKER_RUNTIME",
	"DIRECT_TASK_POOL",
	"DELEGATIONS_DB_PATH",
	"CHANCELLOR_WORK_ROOT",
] as const;

function snapshotEnv(): Map<string, string | undefined> {
	const saved = new Map<string, string | undefined>();
	for (const key of DISPATCH_ENV_KEYS) saved.set(key, process.env[key]);
	return saved;
}

function restoreEnv(saved: Map<string, string | undefined>): void {
	for (const [key, value] of saved) restore(key, value);
}

/**
 * 临时执行器配置：默认执行器 = `employee`，`custom[]` 里带 MY_CLI。
 * 只写 os.tmpdir，不碰真实 `.data/executor.json`。
 */
function seedExecutorConfig(dir: string, employee: string): void {
	process.env.EXECUTOR_CONFIG_PATH = join(dir, "executor.json");
	const base = readExecutorConfig(process.env);
	writeExecutorConfigFull(
		{
			...base,
			employee,
			loaded: [...new Set([...base.loaded, MY_CLI.id])],
			custom: [MY_CLI],
			profiles: {
				...base.profiles,
				[MY_CLI.id]: { model: "my-model", permission: "edit", bin: "C:/bin/mycli.exe" },
			},
		},
		process.env,
	);
}

test("直派任务：默认是自定义 CLI → directTaskExecutorKind 返回 undefined，跟随设置", async () => {
	const saved = snapshotEnv();
	const dir = mkdtempSync(join(tmpdir(), "lifediary-custom-direct-"));
	try {
		process.env.WORKER_RUNTIME = "pool";
		delete process.env.CHANCELLOR_EMPLOYEE;
		delete process.env.EXECUTOR_CONFIG;
		delete process.env.EXECUTOR_PLUGINS;
		delete process.env.EXECUTOR_CUSTOM;
		delete process.env.DIRECT_TASK_POOL;
		seedExecutorConfig(dir, MY_CLI.id);

		const { directTaskExecutorKind } = await import("./direct-task.ts");
		// 单档 pool 下也不该落池：自定义 CLI 是外部执行器，不归四档管。
		assert.equal(
			directTaskExecutorKind(process.env),
			undefined,
			"默认是自定义 CLI 时直派任务跟随设置",
		);
		// 跟随设置解析出来的就是自定义执行器 + 完整定义 + bin 覆盖。
		const picked = executorForDelegation(process.env);
		assert.equal(picked.employee, MY_CLI.id);
		assert.equal(picked.custom?.id, MY_CLI.id);
		assert.equal(picked.profile.bin, "C:/bin/mycli.exe");

		// 自定义开关关掉 = 回到固定本机运行时，不静默派给已关闭的自定义。
		assert.equal(
			directTaskExecutorKind({ ...process.env, EXECUTOR_CUSTOM: "false" }),
			"pool",
		);
	} finally {
		restoreEnv(saved);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("直派任务：默认是内置外部 CLI（claude-code）仍固定本机运行时", async () => {
	const saved = snapshotEnv();
	const dir = mkdtempSync(join(tmpdir(), "lifediary-builtin-direct-"));
	try {
		process.env.WORKER_RUNTIME = "both";
		delete process.env.CHANCELLOR_EMPLOYEE;
		delete process.env.EXECUTOR_CONFIG;
		delete process.env.EXECUTOR_PLUGINS;
		delete process.env.EXECUTOR_CUSTOM;
		delete process.env.DIRECT_TASK_POOL;
		seedExecutorConfig(dir, "claude-code");
		assert.equal(readExecutorConfig(process.env).employee, "claude-code");

		const { directTaskExecutorKind } = await import("./direct-task.ts");
		// both：设置默认不是 host → pool（既有行为，不因自定义清单存在而改变）。
		assert.equal(directTaskExecutorKind(process.env), "pool");
		process.env.WORKER_RUNTIME = "pool";
		assert.equal(directTaskExecutorKind(process.env), "pool");
		assert.equal(
			executorForDelegation(process.env).employee,
			"claude-code",
			"设置本身仍认 claude-code（只有直派任务的落点被固定成池）",
		);
	} finally {
		restoreEnv(saved);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("自定义执行器：startDelegation 把完整定义带进 ChancellorRequest，续跑不带", async () => {
	const saved = snapshotEnv();
	const dir = mkdtempSync(join(tmpdir(), "lifediary-custom-dispatch-"));
	const dbPath = join(dir, "delegations.sqlite");
	// 结算会写派活留言表：换到临时库，不碰真实 `.data/`。
	resetDelegationMessages(dbPath);
	try {
		process.env.WORKER_RUNTIME = "pool";
		delete process.env.CHANCELLOR_EMPLOYEE;
		delete process.env.EXECUTOR_CONFIG;
		delete process.env.EXECUTOR_PLUGINS;
		delete process.env.EXECUTOR_CUSTOM;
		seedExecutorConfig(dir, MY_CLI.id);

		const picked = executorForDelegation(process.env);
		const seen: ChancellorRequest[] = [];
		const runtime = {
			run: (
				request: ChancellorRequest,
				options: { onEvent?: (event: ChancellorEvent) => void },
			) => {
				seen.push(request);
				options.onEvent?.({ type: "ticket", ticketId: "T-custom", message: "已受理" });
				return Promise.resolve({
					ticketId: "T-custom",
					status: "done",
					line: "好了",
					tasks: [],
				} as TicketResult);
			},
			emit: () => undefined,
			autoReport: false,
		};

		const first = startDelegation(
			{ conversationId: 1, domain: "", requirement: "跑一下", executor: picked },
			runtime as never,
		);
		await first.outcome;
		const sent = seen[0];
		assert.equal(sent?.employee, MY_CLI.id);
		assert.equal(sent?.customEmployee?.id, MY_CLI.id);
		assert.equal(sent?.customEmployee?.command, "mycli");
		assert.equal(sent?.customEmployee?.label, "My CLI");
		// 「派给谁」快照吃自定义 label，不落成裸 id。
		assert.equal((sent?.worker as { label?: string } | undefined)?.label, "My CLI");
		// 回传工具层的执行器快照也保留 custom。
		assert.equal(first.executor?.custom?.id, MY_CLI.id);
		assert.equal(first.executor?.employee, MY_CLI.id);

		// 续跑：默认同样是自定义，但不传 customEmployee（chancellor 读票面快照）。
		const resumed = startDelegation(
			{
				conversationId: 1,
				domain: "",
				requirement: "继续",
				resumeTicketId: "T-custom",
			},
			runtime as never,
		);
		await resumed.outcome;
		const resumeSent = seen[1];
		assert.equal(resumeSent?.resumeTicketId, "T-custom");
		assert.equal("customEmployee" in (resumeSent ?? {}), false, "续跑不携带自定义定义");
		assert.equal("worker" in (resumeSent ?? {}), false, "续跑不重写工人快照");
		assert.equal(resumed.executor, undefined, "续跑不回传执行器");
	} finally {
		resetDelegationMessages();
		restoreEnv(saved);
		rmSync(dir, { recursive: true, force: true });
	}
});

