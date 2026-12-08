/**
 * 新建任务选工人与模型（2026-12-08）测试：
 * - CreateDirectTaskSchema 接受 / 拒绝；
 * - 建单路由 executor_unavailable（未知 / 未加载执行器）；
 * - TASK_EXECUTOR_PICKER=false 忽略三字段；
 * - override 进 startDelegation 的 ticket 快照（employee + employeeProfile.model/providerId）；
 * - 不选 override 时走旧逻辑（executorForDelegation 的解析结果原样下发）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { CreateDirectTaskSchema } from "@lifediary/shared";
import { resetProjectsStoreForTest, projectsStore } from "@lifediary/agent/projects.ts";
import {
	executorForDelegation,
	readExecutorConfig,
	writeExecutorConfigFull,
} from "./executor-config.ts";
import { startDelegation } from "./delegation-start-delegation.ts";
import { mountDelegationApi } from "./delegation-mount.ts";
import type { ChancellorEvent, ChancellorRequest, TicketResult } from "@lifediary/chancellor";

const ENV_KEYS = [
	"TASK_EXECUTOR_PICKER",
	"WORKER_RUNTIME",
	"DIRECT_TASK_POOL",
	"EXECUTOR_CONFIG_PATH",
	"EXECUTOR_CONFIG",
	"EXECUTOR_PLUGINS",
	"EXECUTOR_CUSTOM",
	"CHANCELLOR_EMPLOYEE",
	"CHANCELLOR_WORK_ROOT",
	"DELEGATIONS_DB_PATH",
	"PROJECTS_DB_PATH",
] as const;

function snapshotEnv(): Map<string, string | undefined> {
	const saved = new Map<string, string | undefined>();
	for (const key of ENV_KEYS) saved.set(key, process.env[key]);
	return saved;
}

function restoreEnv(saved: Map<string, string | undefined>): void {
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

test("CreateDirectTaskSchema：只收 requirement，三字段可选；类型错 / 空对象拒绝", () => {
	const minimal = CreateDirectTaskSchema.safeParse({ requirement: "写个 README" });
	assert.equal(minimal.success, true);
	if (minimal.success) {
		assert.deepEqual(minimal.data, { requirement: "写个 README" });
	}
	const full = CreateDirectTaskSchema.safeParse({
		requirement: "跑测试",
		project: "p1",
		executor: "opencode",
		model: "deepseek-v4.1-flash",
		providerId: "vendor-a",
	});
	assert.equal(full.success, true);
	if (full.success) {
		assert.equal(full.data.executor, "opencode");
		assert.equal(full.data.providerId, "vendor-a");
	}
	assert.equal(CreateDirectTaskSchema.safeParse({}).success, false, "缺 requirement 拒绝");
	assert.equal(
		CreateDirectTaskSchema.safeParse({ requirement: 123 }).success,
		false,
		"requirement 非字符串拒绝",
	);
	assert.equal(
		CreateDirectTaskSchema.safeParse({ requirement: "x", executor: 7 }).success,
		false,
		"executor 类型错拒绝",
	);
	assert.equal(
		CreateDirectTaskSchema.safeParse({ requirement: "x", providerId: 7 }).success,
		false,
		"providerId 类型错拒绝",
	);
});

/** 临时执行器配置：默认 pool、加载了 opencode（内置 CLI），用于 route / delegate 测试。 */
function seedExecutorConfig(dir: string): void {
	process.env.EXECUTOR_CONFIG_PATH = join(dir, "executor.json");
	const base = readExecutorConfig(process.env);
	writeExecutorConfigFull(
		{
			...base,
			employee: "pool",
			loaded: [...new Set([...base.loaded, "opencode"])],
		},
		process.env,
	);
}

function mountApp(root: string): Hono {
	const app = new Hono();
	mountDelegationApi(app, { workRoot: root });
	return app;
}

/**
 * 建单路由有项目前置（needs_project）：给进程内 projects 单例换临时库，
 * 设工作区并登记一个真实存在的项目目录，让请求能走到执行器解析那一步。
 */
function seedProject(dir: string): string {
	const workspace = join(dir, "ws");
	const projectDir = join(workspace, "demo");
	mkdirSync(projectDir, { recursive: true });
	process.env.PROJECTS_DB_PATH = join(dir, "projects.sqlite");
	resetProjectsStoreForTest();
	const store = projectsStore();
	store.setWorkspace(workspace);
	const proposal = store.proposeProject("demo", "demo", []);
	const project = store.confirmProposal(proposal.id);
	return project.name;
}

test("建单路由：未知 / 未加载 / 不可选执行器 → 400 executor_unavailable，不静默回落 pool", async () => {
	const saved = snapshotEnv();
	const root = mkdtempSync(join(tmpdir(), "lifediary-picker-unavailable-"));
	const dbRoot = mkdtempSync(join(tmpdir(), "lifediary-picker-db-"));
	try {
		delete process.env.TASK_EXECUTOR_PICKER;
		delete process.env.WORKER_RUNTIME;
		delete process.env.DIRECT_TASK_POOL;
		delete process.env.CHANCELLOR_EMPLOYEE;
		delete process.env.EXECUTOR_CONFIG;
		delete process.env.EXECUTOR_PLUGINS;
		delete process.env.EXECUTOR_CUSTOM;
		process.env.WORKER_RUNTIME = "pool";
		process.env.CHANCELLOR_WORK_ROOT = root;
		process.env.DELEGATIONS_DB_PATH = join(dbRoot, "delegations.sqlite");
		seedExecutorConfig(root);
		const project = seedProject(root);

		const app = mountApp(root);
		for (const executor of ["no-such-cli", "qoder-intl"]) {
			const response = await app.request("/api/v1/agent/tasks", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ requirement: "测试不可用", project, executor }),
			});
			assert.equal(response.status, 400, `${executor} 应被拒`);
			const body = (await response.json()) as { error: string };
			assert.equal(body.error, "executor_unavailable");
		}
	} finally {
		restoreEnv(saved);
		resetProjectsStoreForTest();
		rmSync(root, { recursive: true, force: true });
	}
});

test("建单路由：TASK_EXECUTOR_PICKER=false 忽略 executor/model/providerId（旧路径照常建单）", async () => {
	const saved = snapshotEnv();
	const root = mkdtempSync(join(tmpdir(), "lifediary-picker-off-"));
	const dbRoot = mkdtempSync(join(tmpdir(), "lifediary-picker-db-"));
	try {
		process.env.TASK_EXECUTOR_PICKER = "false";
		process.env.WORKER_RUNTIME = "pool";
		process.env.DIRECT_TASK_POOL = "true";
		delete process.env.CHANCELLOR_EMPLOYEE;
		delete process.env.EXECUTOR_CONFIG;
		delete process.env.EXECUTOR_PLUGINS;
		delete process.env.EXECUTOR_CUSTOM;
		process.env.CHANCELLOR_WORK_ROOT = root;
		process.env.DELEGATIONS_DB_PATH = join(dbRoot, "delegations.sqlite");
		seedExecutorConfig(root);
		const project = seedProject(root);

		const app = mountApp(root);
		// 未加载执行器 + 乱填 model：开关关时都被忽略，走旧逻辑（pool），不 400。
		const response = await app.request("/api/v1/agent/tasks", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				requirement: "测试回滚",
				project,
				executor: "qoder-intl",
				model: "ignored-model",
				providerId: "ignored-provider",
			}),
		});
		assert.equal(response.status, 201, "回滚开关下不应因 override 拒绝");
		const body = (await response.json()) as { ok: boolean; ticketId: string };
		assert.equal(body.ok, true);
		assert.ok(body.ticketId);
	} finally {
		restoreEnv(saved);
		resetProjectsStoreForTest();
		rmSync(root, { recursive: true, force: true });
	}
});

/** 用 fake runtime 捕获 startDelegation 下发的 employee / employeeProfile（ticket 快照来源）。 */
function fakeRuntime(seen: ChancellorRequest[]) {
	return {
		run: (request: ChancellorRequest, options: { onEvent?: (event: ChancellorEvent) => void }) => {
			seen.push(request);
			options.onEvent?.({ type: "ticket", ticketId: "T-pick", message: "已受理" });
			return Promise.resolve({
				ticketId: "T-pick",
				status: "done",
				line: "好了",
				tasks: [],
			} as TicketResult);
		},
		emit: () => undefined,
		autoReport: false,
	};
}

test("override 进 ticket 快照：executor + model + providerId 落到 employee / employeeProfile", async () => {
	const saved = snapshotEnv();
	const dir = mkdtempSync(join(tmpdir(), "lifediary-picker-snapshot-"));
	try {
		process.env.WORKER_RUNTIME = "pool";
		delete process.env.CHANCELLOR_EMPLOYEE;
		delete process.env.EXECUTOR_CONFIG;
		delete process.env.EXECUTOR_PLUGINS;
		delete process.env.EXECUTOR_CUSTOM;
		delete process.env.DIRECT_TASK_POOL;
		seedExecutorConfig(dir);

		// 与 createDirectTask 的 override 分支同构：显式 kind → executorForDelegation，再覆盖 profile。
		const kind = "opencode";
		const executor = executorForDelegation(process.env, {}, kind);
		executor.profile.model = "deepseek-v4.1-flash";
		executor.profile.providerId = "vendor-a";

		const seen: ChancellorRequest[] = [];
		const result = startDelegation(
			{
				conversationId: 1,
				domain: "",
				requirement: "按单派给 OpenCode",
				executor,
			},
			fakeRuntime(seen) as never,
		);
		await result.outcome;
		const sent = seen[0];
		assert.equal(sent?.employee, "opencode", "executor 落到新单的 employee");
		assert.equal(sent?.employeeProfile?.model, "deepseek-v4.1-flash");
		assert.equal(sent?.employeeProfile?.providerId, "vendor-a", "providerId 进票面快照");
		assert.equal(result.executor?.employee, "opencode");
		assert.equal(result.executor?.profile.providerId, "vendor-a");
	} finally {
		restoreEnv(saved);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("不选 override：走旧逻辑（四档 / 设置默认解析结果原样下发，profile 不被污染）", async () => {
	const saved = snapshotEnv();
	const dir = mkdtempSync(join(tmpdir(), "lifediary-picker-default-"));
	try {
		process.env.WORKER_RUNTIME = "both";
		delete process.env.CHANCELLOR_EMPLOYEE;
		delete process.env.EXECUTOR_CONFIG;
		delete process.env.EXECUTOR_PLUGINS;
		delete process.env.EXECUTOR_CUSTOM;
		delete process.env.DIRECT_TASK_POOL;
		seedExecutorConfig(dir);

		// DIRECT_TASK_POOL 默认开、both + 设置默认不是 host → 旧逻辑固定 pool。
		const { directTaskExecutorKind } = await import("./direct-task.ts");
		const forced = directTaskExecutorKind(process.env);
		assert.equal(forced, "pool");
		const executor = forced
			? executorForDelegation(process.env, {}, forced)
			: executorForDelegation();
		assert.equal(executor.profile.providerId, undefined, "未指定时 profile 不带 providerId");

		const seen: ChancellorRequest[] = [];
		const result = startDelegation(
			{ conversationId: 1, domain: "", requirement: "默认走旧逻辑", executor },
			fakeRuntime(seen) as never,
		);
		await result.outcome;
		assert.equal(seen[0]?.employee, "pool");
		assert.equal(seen[0]?.employeeProfile?.providerId, undefined);
	} finally {
		restoreEnv(saved);
		rmSync(dir, { recursive: true, force: true });
	}
});
