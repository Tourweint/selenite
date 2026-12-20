import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import type { DirectTaskInput, DirectTaskResponse } from "./direct-task.ts";
import type { TaskTemplateApiDeps } from "./task-template-api.ts";

/**
 * 阶段 2.6 任务模板端点单测（2026-12-20）：
 * 鉴权 403 空体 / 开关 404 且不碰库 / 403 与 policy 投影 / CRUD 与 400·404 /
 * 项目过滤与 project_mismatch / apply N=1（模板缺省与 override、picker 关）/
 * apply N≥2（只读父票 + 子票、requestId 幂等）/ 中途失败 502 + 取消父票 /
 * DELETE 后 404 / WORKER_RUNTIME=off dispatch_disabled / 存储不可用 503。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-task-template-api-"));
let seq = 0;

process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.PROVIDERS_CONFIG = "false";
process.env.CHANCELLOR_ENABLED = "true";
process.env.ORCHESTRATION_ENABLED = "true";
process.env.TASK_TEMPLATES = "true";
process.env.WORKER_RUNTIME = "host";
process.env.TASK_EXECUTOR_PICKER = "true";
process.env.LLM_PROVIDER = "faux";
process.env.LLM_API_KEY = "";

const { Hono } = await import("hono");
const { createAuthMiddleware } = await import("@lifediary/core/auth");
const { mountTaskTemplateApi } = await import("./task-template-api.ts");
const { resetStorageDbForTest, getStorageDb } = await import("./storage-tables.ts");
const { projectsStore, resetProjectsStoreForTest } = await import("@lifediary/agent/projects.ts");
const { policyProjection } = await import("./policy-projection.ts");

after(() => {
	resetStorageDbForTest();
	resetProjectsStoreForTest();
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		/* Windows 偶发占用 */
	}
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_A = "00000000-0000-4000-8000-000000000001";
const UUID_B = "00000000-0000-4000-8000-000000000002";
const UUID_UNKNOWN = "00000000-0000-4000-8000-000000000099";

function freshDb(): string {
	resetStorageDbForTest();
	const path = join(root, `db-${++seq}.sqlite`);
	process.env.LIFEDIARY_DB_PATH = path;
	return path;
}

function seedProjects(): { projA: string; projB: string } {
	const ws = join(root, `ws-${++seq}`);
	const dirA = join(ws, "a");
	const dirB = join(ws, "b");
	mkdirSync(dirA, { recursive: true });
	mkdirSync(dirB, { recursive: true });
	process.env.PROJECTS_DB_PATH = join(root, `projects-${seq}.sqlite`);
	resetProjectsStoreForTest();
	const store = projectsStore();
	store.setWorkspace(ws);
	const proposalA = store.proposeProject("proj-a", "a", []);
	const projA = store.confirmProposal(proposalA.id).id;
	const proposalB = store.proposeProject("proj-b", "b", []);
	const projB = store.confirmProposal(proposalB.id).id;
	return { projA, projB };
}

function makeApp(deps: TaskTemplateApiDeps = {}, opts: { auth?: boolean } = {}): InstanceType<typeof Hono> {
	const app = new Hono();
	if (opts.auth) app.use("/api/v1/*", createAuthMiddleware("secret-token"));
	mountTaskTemplateApi(app, deps);
	return app;
}

async function requestJson(
	app: InstanceType<typeof Hono>,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; body: any; text: string }> {
	const response = await app.request(path, {
		method,
		headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	let parsed: any = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = null;
	}
	return { status: response.status, body: parsed, text };
}

function baseTemplateBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		name: "调研到验证",
		description: "常用流程",
		executor: "pool",
		model: "model-a",
		providerId: "provider-a",
		steps: [
			{
				ref: "a",
				title: "调研",
				instruction: "先梳理需求",
				doneWhen: "列出要点",
				writes: [],
				dependsOn: [],
			},
			{
				ref: "b",
				title: "实现",
				instruction: "按方案修改",
				doneWhen: "测试通过",
				writes: ["src/a.ts"],
				dependsOn: ["a"],
			},
		],
		...overrides,
	};
}

async function createTemplate(
	app: InstanceType<typeof Hono>,
	overrides: Record<string, unknown> = {},
): Promise<any> {
	const response = await requestJson(app, "POST", "/api/v1/agent/task-templates", baseTemplateBody(overrides));
	assert.equal(response.status, 201, `创建模板应 201：${response.text}`);
	return response.body.template;
}

test("鉴权：6 个端点未带令牌一律 403 空体", async () => {
	const app = makeApp({}, { auth: true });
	const cases: Array<{ method: string; path: string; body?: unknown }> = [
		{ method: "GET", path: "/api/v1/agent/task-templates" },
		{ method: "POST", path: "/api/v1/agent/task-templates", body: baseTemplateBody() },
		{ method: "GET", path: `/api/v1/agent/task-templates/${UUID_A}` },
		{ method: "PUT", path: `/api/v1/agent/task-templates/${UUID_A}`, body: baseTemplateBody() },
		{ method: "DELETE", path: `/api/v1/agent/task-templates/${UUID_A}` },
		{ method: "POST", path: `/api/v1/agent/task-templates/${UUID_A}/apply`, body: { applicationId: UUID_B } },
	];
	for (const entry of cases) {
		const response = await requestJson(app, entry.method, entry.path, entry.body);
		assert.equal(response.status, 403, `${entry.method} ${entry.path}`);
		assert.equal(response.text, "", "403 空体");
	}
});

test("开关关：TASK_TEMPLATES=false / ORCHESTRATION_ENABLED=false 时 6 端点 404 task_templates_disabled 且不碰库", async () => {
	const previousTask = process.env.TASK_TEMPLATES;
	const previousOrch = process.env.ORCHESTRATION_ENABLED;
	const app = makeApp();
	const endpoints: Array<{ method: string; path: string; body?: unknown }> = [
		{ method: "GET", path: "/api/v1/agent/task-templates" },
		{ method: "POST", path: "/api/v1/agent/task-templates", body: baseTemplateBody() },
		{ method: "GET", path: `/api/v1/agent/task-templates/${UUID_A}` },
		{ method: "PUT", path: `/api/v1/agent/task-templates/${UUID_A}`, body: baseTemplateBody() },
		{ method: "DELETE", path: `/api/v1/agent/task-templates/${UUID_A}` },
		{ method: "POST", path: `/api/v1/agent/task-templates/${UUID_A}/apply`, body: { applicationId: UUID_B } },
	];
	try {
		for (const [key, value] of [
			["TASK_TEMPLATES", "false"],
			["ORCHESTRATION_ENABLED", "false"],
		] as const) {
			process.env.TASK_TEMPLATES = key === "TASK_TEMPLATES" ? value : "true";
			process.env.ORCHESTRATION_ENABLED = key === "ORCHESTRATION_ENABLED" ? value : "true";
			const dbPath = freshDb();
			for (const entry of endpoints) {
				const response = await requestJson(app, entry.method, entry.path, entry.body);
				assert.equal(response.status, 404, `${key}=${value} ${entry.method} ${entry.path}`);
				assert.equal(response.body?.error, "task_templates_disabled");
			}
			assert.equal(existsSync(dbPath), false, `开关关（${key}）不读不写本地库`);
		}
	} finally {
		if (previousTask === undefined) delete process.env.TASK_TEMPLATES;
		else process.env.TASK_TEMPLATES = previousTask;
		if (previousOrch === undefined) delete process.env.ORCHESTRATION_ENABLED;
		else process.env.ORCHESTRATION_ENABLED = previousOrch;
	}
});

test("policy 投影：taskTemplates 缺省 true；TASK_TEMPLATES=false / ORCHESTRATION_ENABLED=false 时 false", () => {
	const previousTask = process.env.TASK_TEMPLATES;
	const previousOrch = process.env.ORCHESTRATION_ENABLED;
	try {
		process.env.TASK_TEMPLATES = "true";
		process.env.ORCHESTRATION_ENABLED = "true";
		assert.equal(policyProjection().taskTemplates, true);
		process.env.TASK_TEMPLATES = "false";
		assert.equal(policyProjection().taskTemplates, false);
		process.env.TASK_TEMPLATES = "true";
		process.env.ORCHESTRATION_ENABLED = "false";
		assert.equal(policyProjection().taskTemplates, false);
	} finally {
		if (previousTask === undefined) delete process.env.TASK_TEMPLATES;
		else process.env.TASK_TEMPLATES = previousTask;
		if (previousOrch === undefined) delete process.env.ORCHESTRATION_ENABLED;
		else process.env.ORCHESTRATION_ENABLED = previousOrch;
	}
});

test("CRUD：201/200/404/400；uuid v4；GET 存 project 过滤；PUT 保留 id/createdAt；DELETE 后 GET/apply 404", async () => {
	freshDb();
	const { projA, projB } = seedProjects();
	let clock = 1000;
	const app = makeApp({ now: () => clock });

	const created = await requestJson(app, "POST", "/api/v1/agent/task-templates", {
		...baseTemplateBody(),
		project: projA,
	});
	assert.equal(created.status, 201, created.text);
	const template = created.body.template;
	assert.equal(created.body.ok, true);
	assert.match(template.templateId, UUID_RE);
	assert.equal(template.name, "调研到验证");
	assert.equal(template.description, "常用流程");
	assert.equal(template.projectId, projA);
	assert.equal(template.executor, "pool");
	assert.equal(template.model, "model-a");
	assert.equal(template.providerId, "provider-a");
	assert.equal(template.source, "manual");
	assert.equal(template.createdAt, 1000);
	assert.equal(template.updatedAt, 1000);
	assert.equal(template.steps.length, 2);
	for (const step of template.steps) assert.match(step.stepId, UUID_RE);
	assert.deepEqual(template.steps[1].dependsOn, [template.steps[0].stepId]);

	clock = 2000;
	const generic = await createTemplate(app, {
		name: "通用模板",
		project: "",
		steps: [{ ref: "a", title: "单步", instruction: "做一件事" }],
	});
	assert.equal(generic.projectId, null);
	const genericProject = await createTemplate(app, { name: "别的项目模板", project: projB });

	const all = await requestJson(app, "GET", "/api/v1/agent/task-templates");
	assert.equal(all.status, 200);
	assert.deepEqual(
		all.body.templates.map((item: any) => item.templateId),
		[genericProject.templateId, generic.templateId, template.templateId],
		"全部按 updated_at 降序",
	);
	const forA = await requestJson(
		app,
		"GET",
		`/api/v1/agent/task-templates?project=${encodeURIComponent(projA)}`,
	);
	assert.deepEqual(
		forA.body.templates.map((item: any) => item.templateId),
		[generic.templateId, template.templateId],
		"带 project = 通用 ∪ 该项目",
	);

	const fetched = await requestJson(app, "GET", `/api/v1/agent/task-templates/${template.templateId}`);
	assert.equal(fetched.status, 200);
	assert.equal(fetched.body.template.templateId, template.templateId);

	const badId = await requestJson(app, "GET", "/api/v1/agent/task-templates/not-a-uuid");
	assert.equal(badId.status, 400);
	assert.equal(badId.body.error, "bad_request");
	const missing = await requestJson(app, "GET", `/api/v1/agent/task-templates/${UUID_UNKNOWN}`);
	assert.equal(missing.status, 404);
	assert.equal(missing.body.error, "template_not_found");

	clock = 3000;
	const updateBody = {
		name: "改后的模板",
		description: "",
		project: projB,
		executor: "",
		model: "",
		providerId: "",
		source: "draft",
		steps: [
			{ ref: "a", title: "新第一步", instruction: "做新的事", doneWhen: "有新标准", writes: ["x.ts"] },
			{ ref: "b", title: "新第二步", instruction: "接着做", dependsOn: ["a"] },
		],
	};
	const updated = await requestJson(
		app,
		"PUT",
		`/api/v1/agent/task-templates/${template.templateId}`,
		updateBody,
	);
	assert.equal(updated.status, 200, updated.text);
	const next = updated.body.template;
	assert.equal(next.templateId, template.templateId);
	assert.equal(next.createdAt, 1000, "createdAt 保留");
	assert.equal(next.updatedAt, 3000);
	assert.equal(next.name, "改后的模板");
	assert.equal(next.projectId, projB);
	assert.equal(next.source, "draft");
	assert.equal(next.executor, undefined);
	assert.notEqual(next.steps[0].stepId, template.steps[0].stepId, "整份替换重分配 stepId");
	assert.deepEqual(next.steps[1].dependsOn, [next.steps[0].stepId]);

	const badUpdate = await requestJson(
		app,
		"PUT",
		`/api/v1/agent/task-templates/${template.templateId}`,
		{ ...updateBody, steps: [] },
	);
	assert.equal(badUpdate.status, 400);
	assert.equal(badUpdate.body.error, "bad_request");
	const updateMissing = await requestJson(
		app,
		"PUT",
		`/api/v1/agent/task-templates/${UUID_UNKNOWN}`,
		updateBody,
	);
	assert.equal(updateMissing.status, 404);
	assert.equal(updateMissing.body.error, "template_not_found");

	const removed = await requestJson(app, "DELETE", `/api/v1/agent/task-templates/${template.templateId}`);
	assert.equal(removed.status, 200);
	assert.deepEqual(removed.body, { ok: true, deleted: true });
	const removedAgain = await requestJson(app, "DELETE", `/api/v1/agent/task-templates/${template.templateId}`);
	assert.equal(removedAgain.status, 404);
	assert.equal(removedAgain.body.error, "template_not_found");
	const gone = await requestJson(app, "GET", `/api/v1/agent/task-templates/${template.templateId}`);
	assert.equal(gone.status, 404);
	const applyGone = await requestJson(
		app,
		"POST",
		`/api/v1/agent/task-templates/${template.templateId}/apply`,
		{ applicationId: UUID_A },
	);
	assert.equal(applyGone.status, 404);
	assert.equal(applyGone.body.error, "template_not_found");
});

test("校验：0/6 步、缺字段、重复 ref、非法 source、项目不存在 → 400 bad_request；依赖顺序 → 400 invalid_dependency_order", async () => {
	freshDb();
	seedProjects();
	const app = makeApp();
	const url = "/api/v1/agent/task-templates";

	const badBodies: Array<Record<string, unknown>> = [
		{ ...baseTemplateBody(), name: "" },
		{ ...baseTemplateBody(), steps: [] },
		{
			...baseTemplateBody(),
			steps: Array.from({ length: 6 }, (_, i) => ({ ref: `r${i}`, title: "t", instruction: "i" })),
		},
		{
			...baseTemplateBody(),
			steps: [
				{ ref: "a", title: "t", instruction: "i" },
				{ ref: "a", title: "t2", instruction: "i2" },
			],
		},
		{ ...baseTemplateBody(), source: "magic" },
		{ ...baseTemplateBody(), project: "no-such-project" },
		{ ...baseTemplateBody(), steps: [{ ref: "a", title: "t", instruction: "i", doneWhen: "长".repeat(501) }] },
	];
	for (const body of badBodies) {
		const response = await requestJson(app, "POST", url, body);
		assert.equal(response.status, 400, JSON.stringify(body).slice(0, 120));
		assert.equal(response.body.error, "bad_request");
	}

	const dependencyCases = [
		{ steps: [{ ref: "a", title: "t", instruction: "i", dependsOn: ["a"] }] },
		{
			steps: [
				{ ref: "a", title: "t", instruction: "i", dependsOn: ["b"] },
				{ ref: "b", title: "t2", instruction: "i2" },
			],
		},
		{
			steps: [
				{ ref: "a", title: "t", instruction: "i" },
				{ ref: "b", title: "t2", instruction: "i2", dependsOn: ["zzz"] },
			],
		},
	];
	for (const patch of dependencyCases) {
		const response = await requestJson(app, "POST", url, { ...baseTemplateBody(), ...patch });
		assert.equal(response.status, 400);
		assert.equal(response.body.error, "invalid_dependency_order");
	}

	const count = getStorageDb().prepare("SELECT COUNT(*) AS n FROM task_templates").get() as { n: number };
	assert.equal(count.n, 0, "校验失败不落库");
});

function fakeCreate() {
	const byRequest = new Map<string, string>();
	const created: DirectTaskInput[] = [];
	let seqNo = 0;
	return {
		created,
		createTask: async (input: DirectTaskInput): Promise<DirectTaskResponse> => {
			const key = input.requestId ?? `no-req-${seqNo + 1}`;
			const existing = input.requestId ? byRequest.get(input.requestId) : undefined;
			if (existing) {
				return {
					ok: true,
					ticketId: existing,
					conversationId: `task-${existing}`,
					conversationReady: false,
				};
			}
			seqNo += 1;
			const ticketId = `T-${seqNo}`;
			byRequest.set(key, ticketId);
			created.push(input);
			return {
				ok: true,
				ticketId,
				conversationId: `task-${ticketId}`,
				conversationReady: true,
			};
		},
	};
}

test("apply N=1：只建 1 张普通票（无 parent/group/dependsOn）；模板缺省生效、override 覆盖、picker 关全部忽略", async () => {
	freshDb();
	const { projA } = seedProjects();
	const fake = fakeCreate();
	const app = makeApp({ createTask: fake.createTask });
	const template = await createTemplate(app, {
		project: projA,
		steps: [
			{
				ref: "a",
				title: "单步",
				instruction: "把 README 过一遍",
				doneWhen: "列出过期命令",
				writes: ["README.md"],
			},
		],
	});

	const first = await requestJson(
		app,
		"POST",
		`/api/v1/agent/task-templates/${template.templateId}/apply`,
		{ applicationId: UUID_A, project: projA },
	);
	assert.equal(first.status, 200, first.text);
	assert.equal(first.body.ok, true);
	assert.equal(first.body.templateId, template.templateId);
	assert.equal(first.body.applicationId, UUID_A);
	assert.equal(first.body.parentTicketId, null);
	assert.deepEqual(first.body.tickets, [
		{ stepId: template.steps[0].stepId, ticketId: "T-1", parentTicketId: null, dependsOn: [] },
	]);
	assert.equal(first.body.conversationId, "task-T-1");
	const sent = fake.created[0]!;
	assert.equal(sent.projectRef, projA);
	assert.equal(sent.executor, "pool");
	assert.equal(sent.model, "model-a");
	assert.equal(sent.providerId, "provider-a");
	assert.equal(sent.parentTicketId, undefined);
	assert.equal(sent.groupId, undefined);
	assert.equal(sent.dependsOn, undefined);
	assert.equal(sent.employeePermission, undefined);
	assert.equal(sent.requestId, `tmpl:${template.templateId}:${UUID_A}:${template.steps[0].stepId}`);
	assert.match(sent.requirement, /把 README 过一遍/);
	assert.match(sent.requirement, /完成标准：列出过期命令/);
	assert.match(sent.requirement, /预计写入范围：README.md/);

	const overridden = await requestJson(
		app,
		"POST",
		`/api/v1/agent/task-templates/${template.templateId}/apply`,
		{
			applicationId: "00000000-0000-4000-8000-000000000010",
			project: projA,
			executor: "host",
			model: "model-override",
		},
	);
	assert.equal(overridden.status, 200, overridden.text);
	const overriddenCall = fake.created[1]!;
	assert.equal(overriddenCall.executor, "host");
	assert.equal(overriddenCall.model, "model-override");
	assert.equal(overriddenCall.providerId, "provider-a", "未显式覆盖的字段回落模板缺省");

	const previousPicker = process.env.TASK_EXECUTOR_PICKER;
	process.env.TASK_EXECUTOR_PICKER = "false";
	try {
		const pickerOff = await requestJson(
			app,
			"POST",
			`/api/v1/agent/task-templates/${template.templateId}/apply`,
			{
				applicationId: "00000000-0000-4000-8000-000000000011",
				project: projA,
				executor: "host",
				model: "model-override",
			},
		);
		assert.equal(pickerOff.status, 200, pickerOff.text);
		const offCall = fake.created[2]!;
		assert.equal(offCall.executor, undefined);
		assert.equal(offCall.model, undefined);
		assert.equal(offCall.providerId, undefined);
	} finally {
		if (previousPicker === undefined) delete process.env.TASK_EXECUTOR_PICKER;
		else process.env.TASK_EXECUTOR_PICKER = previousPicker;
	}

	const badAppId = await requestJson(
		app,
		"POST",
		`/api/v1/agent/task-templates/${template.templateId}/apply`,
		{ applicationId: "not-uuid" },
	);
	assert.equal(badAppId.status, 400);
	assert.equal(badAppId.body.error, "bad_request");
});

test("apply N≥2：1 只读父票 + N 子票（parent/group/dependsOn 正确）；同 applicationId 重复返回同批票号不新增", async () => {
	freshDb();
	const fake = fakeCreate();
	const app = makeApp({ createTask: fake.createTask });
	const template = await createTemplate(app, {
		steps: [
			{ ref: "a", title: "调研", instruction: "先梳理" },
			{ ref: "b", title: "方案", instruction: "写方案", dependsOn: ["a"] },
			{ ref: "c", title: "实现", instruction: "按方案实现", dependsOn: ["a", "b"] },
		],
	});
	const applicationId = "00000000-0000-4000-8000-000000000020";
	const url = `/api/v1/agent/task-templates/${template.templateId}/apply`;

	const first = await requestJson(app, "POST", url, { applicationId });
	assert.equal(first.status, 200, first.text);
	assert.equal(first.body.parentTicketId, "T-1");
	assert.equal(first.body.conversationId, "task-T-1");
	assert.deepEqual(first.body.tickets, [
		{ stepId: template.steps[0].stepId, ticketId: "T-2", parentTicketId: "T-1", dependsOn: [] },
		{ stepId: template.steps[1].stepId, ticketId: "T-3", parentTicketId: "T-1", dependsOn: ["T-2"] },
		{ stepId: template.steps[2].stepId, ticketId: "T-4", parentTicketId: "T-1", dependsOn: ["T-2", "T-3"] },
	]);
	assert.equal(fake.created.length, 4);
	const [parent, childA, childB, childC] = fake.created;
	assert.equal(parent!.employeePermission, "read");
	assert.equal(parent!.requestId, `tmpl:${template.templateId}:${applicationId}:parent`);
	assert.equal(parent!.parentTicketId, undefined);
	assert.equal(parent!.groupId, undefined);
	assert.equal(parent!.dependsOn, undefined);
	assert.match(parent!.requirement, /汇总锚点/);
	assert.match(parent!.requirement, /模板：调研到验证/);

	assert.equal(childA!.parentTicketId, "T-1");
	assert.equal(childA!.groupId, "T-1");
	assert.equal(childA!.dependsOn, undefined);
	assert.equal(childA!.requestId, `tmpl:${template.templateId}:${applicationId}:${template.steps[0].stepId}`);
	assert.equal(childA!.employeePermission, undefined);
	assert.equal(childB!.requestId, `tmpl:${template.templateId}:${applicationId}:${template.steps[1].stepId}`);
	assert.deepEqual(childB!.dependsOn, ["T-2"]);
	assert.equal(childC!.requestId, `tmpl:${template.templateId}:${applicationId}:${template.steps[2].stepId}`);
	assert.deepEqual(childC!.dependsOn, ["T-2", "T-3"]);

	const repeat = await requestJson(app, "POST", url, { applicationId });
	assert.equal(repeat.status, 200, repeat.text);
	assert.equal(fake.created.length, 4, "同一 applicationId 不新增票");
	assert.deepEqual(repeat.body.tickets, first.body.tickets);
	assert.equal(repeat.body.parentTicketId, "T-1");

	const next = await requestJson(app, "POST", url, {
		applicationId: "00000000-0000-4000-8000-000000000021",
	});
	assert.equal(next.status, 200, next.text);
	assert.equal(fake.created.length, 8, "新 applicationId 建新一批");
	assert.notEqual(next.body.parentTicketId, "T-1");
});

test("apply：中途失败 502 ticket_creation_failed 且 best-effort 取消已建父票；项目不匹配 / 不存在 400", async () => {
	freshDb();
	const { projA, projB } = seedProjects();
	const created: DirectTaskInput[] = [];
	const canceled: string[] = [];
	let seqNo = 0;
	const app = makeApp({
		createTask: async (input) => {
			created.push(input);
			seqNo += 1;
			if (seqNo === 1) {
				return { ok: true, ticketId: "T-parent", conversationId: "task-T-parent", conversationReady: true };
			}
			return {
				ok: false,
				status: 400,
				body: { ok: false, error: "executor_unavailable", message: "不可用" },
			};
		},
		cancelTicket: (ticketId) => {
			canceled.push(ticketId);
		},
	});
	const bound = await createTemplate(app, { project: projA });
	const url = `/api/v1/agent/task-templates/${bound.templateId}/apply`;

	const mismatch = await requestJson(app, "POST", url, {
		applicationId: UUID_A,
		project: projB,
	});
	assert.equal(mismatch.status, 400);
	assert.equal(mismatch.body.error, "project_mismatch");
	assert.equal(created.length, 0);

	const generic = await createTemplate(app, { name: "通用模板" });
	const missingProject = await requestJson(
		app,
		"POST",
		`/api/v1/agent/task-templates/${generic.templateId}/apply`,
		{ applicationId: UUID_A, project: "no-such-project" },
	);
	assert.equal(missingProject.status, 400);
	assert.equal(missingProject.body.error, "bad_request");

	const failed = await requestJson(app, "POST", url, {
		applicationId: UUID_B,
		project: projA,
	});
	assert.equal(failed.status, 502);
	assert.equal(failed.body.error, "ticket_creation_failed");
	assert.deepEqual(canceled, ["T-parent"], "中途失败取消已建父票");
	assert.equal(created.length, 2);

	const missingApply = await requestJson(
		app,
		"POST",
		`/api/v1/agent/task-templates/${UUID_UNKNOWN}/apply`,
		{ applicationId: UUID_A },
	);
	assert.equal(missingApply.status, 404);
	assert.equal(missingApply.body.error, "template_not_found");
});

test("WORKER_RUNTIME=off：apply 503 dispatch_disabled（不建票），其余端点按开关关 404", async () => {
	freshDb();
	const previousRuntime = process.env.WORKER_RUNTIME;
	process.env.WORKER_RUNTIME = "off";
	try {
		const app = makeApp();
		const applyRes = await requestJson(
			app,
			"POST",
			`/api/v1/agent/task-templates/${UUID_A}/apply`,
			{ applicationId: UUID_B },
		);
		assert.equal(applyRes.status, 503);
		assert.equal(applyRes.body.error, "dispatch_disabled");
		const listRes = await requestJson(app, "GET", "/api/v1/agent/task-templates");
		assert.equal(listRes.status, 404);
		assert.equal(listRes.body.error, "task_templates_disabled");
	} finally {
		process.env.WORKER_RUNTIME = previousRuntime ?? "host";
	}
});

test("存储不可用：读写失败回 503 storage_unavailable（不把服务打成 500）", async () => {
	const app = makeApp();
	resetStorageDbForTest();
	process.env.LIFEDIARY_DB_PATH = root;
	try {
		const response = await requestJson(app, "POST", "/api/v1/agent/task-templates", baseTemplateBody());
		assert.equal(response.status, 503);
		assert.equal(response.body.error, "storage_unavailable");
	} finally {
		freshDb();
	}
});
