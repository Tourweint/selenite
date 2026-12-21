import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import type { Ticket } from "@lifediary/chancellor/types";

/**
 * 阶段 4.3 复盘端点单测（2026-12-20）：
 * 403 空体 / 开关关 404 且不碰库 / policy 投影 / 列表·详情 / 手动触发幂等 /
 * 失败与重试 / confirm·reject·dismiss 幂等与冲突 / 能力关闭 404 / 日志不含正文。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-retrospective-api-"));
let seq = 0;

process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.LIFEDIARY_DB_PATH = join(root, "main.sqlite");
process.env.MEMORY_PROPOSALS_PATH = join(root, "memory-proposals.json");
process.env.MEMORY_CONSOLIDATE_DIFF_PATH = join(root, "memory-consolidate-diff.json");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.PROVIDERS_CONFIG = "false";
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.ROUTINES_STATE_PATH = join(root, "routines.json");
process.env.MEMORY_BANK_PATH = join(root, "memory-bank.json");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.AGENT_SKILLS_DIR = join(root, "skills");
process.env.AGENT_SKILLS_STATE_PATH = join(root, "skills-state.json");
process.env.CHANCELLOR_WORK_ROOT = join(root, "runs");
process.env.MEMORY_ENABLED = "true";
process.env.MEMORY_EXTRACT = "rule";
process.env.MEMORY_PROMOTION_ENABLED = "true";
process.env.CHANCELLOR_ENABLED = "true";
process.env.ORCHESTRATION_ENABLED = "true";
process.env.TASK_TEMPLATES = "true";
process.env.WORKER_RUNTIME = "host";
process.env.LLM_PROVIDER = "faux";
process.env.LLM_API_KEY = "";
process.env.COMPANIONS_ENABLED = "false";
process.env.RETROSPECTIVE_ENABLED = "true";

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
const { Hono } = await import("hono");
const { createAuthMiddleware } = await import("@lifediary/core/auth");
const { Store } = await import("@lifediary/chancellor/store");
const { mountRetrospectiveApi } = await import("./retrospectives-api.ts");
const typeMod = await import("./retrospectives.ts");
const { policyProjection } = await import("./policy-projection.ts");
const { insertRetrospectivePlaceholder, listRetrospectives } = await import("./retrospectives-store.ts");
const { resetStorageDbForTest } = await import("./storage-tables.ts");
const { markRetrospectiveReady } = await import("./retrospectives-store.ts");

after(() => {
	resetStorageDbForTest();
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		/* Windows 偶发占用 */
	}
});

const UUID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const UUID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function freshDb(): string {
	resetStorageDbForTest();
	const path = join(root, `db-${++seq}.sqlite`);
	process.env.LIFEDIARY_DB_PATH = path;
	process.env.LIFEDIARY_DB_MIGRATE = "1";
	return path;
}

function makeApp(
	deps: Parameters<typeof mountRetrospectiveApi>[1] = {},
	opts: { auth?: boolean } = {},
) {
	const app = new Hono();
	if (opts.auth) app.use("/api/v1/*", createAuthMiddleware("secret-token"));
	mountRetrospectiveApi(app, deps);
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

function seedGroup(workRoot: string, parentId: string, childCount = 2): void {
	const store = new Store(workRoot);
	try {
		const now = new Date().toISOString();
		const parent: Ticket = {
			id: parentId,
			prompt: "父票",
			status: "done",
			created_at: now,
			updated_at: now,
			options: { dry: false, maxTasks: 1, workRoot },
			employee: "pool",
		};
		store.saveTicket(parent);
		for (let i = 1; i <= childCount; i += 1) {
			store.saveTicket({
				id: `${parentId}-C${i}`,
				prompt: `子任务 ${i}`,
				status: "done",
				created_at: now,
				updated_at: now,
				parentTicketId: parentId,
				groupId: parentId,
				options: { dry: false, maxTasks: 1, workRoot },
				employee: "pool",
			});
		}
	} finally {
		store.close();
	}
}

function workRootFor(tag: string): string {
	return join(root, `runs-${tag}-${++seq}`);
}

function seedReadyWith(
	suggestions: Parameters<typeof markRetrospectiveReady>[1]["suggestions"],
): { id: string; suggestions: Array<{ id: string; kind: string }> } {
	const inserted = insertRetrospectivePlaceholder({
		dedupeKey: `manual:${Math.random()}`,
		triggerKind: "manual",
		subjectType: "ticket_group",
		subjectId: "P-A",
		evidence: {},
	});
	markRetrospectiveReady(inserted.record.id, {
		evidence: {},
		narrative: { did: "完成", worked: [], failed: [], lessons: [] },
		model: "faux/faux",
		suggestions,
		now: Date.now(),
	});
	const row = listRetrospectives().find((item) => item.id === inserted.record.id)!;
	return {
		id: row.id,
		suggestions: row.suggestions.map((s) => ({ id: s.id, kind: s.kind })),
	};
}

test("鉴权：7 个端点未带令牌一律 403 空体", async () => {
	const app = makeApp({}, { auth: true });
	const cases: Array<{ method: string; path: string; body?: unknown }> = [
		{ method: "GET", path: "/api/v1/agent/retrospectives" },
		{ method: "GET", path: `/api/v1/agent/retrospectives/${UUID_A}` },
		{ method: "POST", path: "/api/v1/agent/retrospectives", body: { subjectType: "ticket_group", subjectId: "P-1" } },
		{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_A}/suggestions/${UUID_B}/confirm`, body: {} },
		{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_A}/suggestions/${UUID_B}/reject` },
		{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_A}/dismiss` },
		{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_A}/retry` },
	];
	for (const entry of cases) {
		const response = await requestJson(app, entry.method, entry.path, entry.body);
		assert.equal(response.status, 403, `${entry.method} ${entry.path}`);
		assert.equal(response.text, "", "403 空体");
	}
});

test("开关关：RETROSPECTIVE_ENABLED=false 时 7 端点 404 retrospective_disabled 且不读写新表；policy 投影 false", async () => {
	const app = makeApp();
	const endpoints: Array<{ method: string; path: string; body?: unknown }> = [
		{ method: "GET", path: "/api/v1/agent/retrospectives" },
		{ method: "GET", path: `/api/v1/agent/retrospectives/${UUID_A}` },
		{ method: "POST", path: "/api/v1/agent/retrospectives", body: { subjectType: "ticket_group", subjectId: "P-1" } },
		{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_A}/suggestions/${UUID_B}/confirm`, body: {} },
		{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_A}/suggestions/${UUID_B}/reject` },
		{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_A}/dismiss` },
		{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_A}/retry` },
	];
	process.env.RETROSPECTIVE_ENABLED = "false";
	try {
		const dbPath = freshDb();
		for (const entry of endpoints) {
			const response = await requestJson(app, entry.method, entry.path, entry.body);
			assert.equal(response.status, 404, `${entry.method} ${entry.path}`);
			assert.equal(response.body?.error, "retrospective_disabled");
			assert.equal(response.body?.ok, false);
		}
		assert.equal(existsSync(dbPath), false, "开关关不读不写新表");
		assert.equal(policyProjection().retrospective, false);
	} finally {
		process.env.RETROSPECTIVE_ENABLED = "true";
	}
	assert.equal(policyProjection().retrospective, true);
});

test("列表 / 详情：非法 uuid 400、缺失 404、limit / status 校验", async () => {
	freshDb();
	const app = makeApp();
	const badId = await requestJson(app, "GET", "/api/v1/agent/retrospectives/not-a-uuid");
	assert.equal(badId.status, 400);
	const missing = await requestJson(app, "GET", `/api/v1/agent/retrospectives/${UUID_A}`);
	assert.equal(missing.status, 404);
	assert.equal(missing.body?.error, "retrospective_not_found");
	const badLimit = await requestJson(app, "GET", "/api/v1/agent/retrospectives?limit=0");
	assert.equal(badLimit.status, 400);
	const badStatus = await requestJson(app, "GET", "/api/v1/agent/retrospectives?status=nope");
	assert.equal(badStatus.status, 400);
	const list = await requestJson(app, "GET", "/api/v1/agent/retrospectives?limit=10");
	assert.equal(list.status, 200);
	assert.deepEqual(list.body?.retrospectives, []);
});

test("手动触发：201、同 requestId 幂等；非法父票 400；里程碑公开入口 400；日志不含正文", async () => {
	freshDb();
	const workRoot = workRootFor("manual");
	seedGroup(workRoot, "P-M", 2);
	let calls = 0;
	const narrativeSecret = "SECRET_NARRATIVE_ONLY";
	const prefSecret = "SECRET_PREFERENCE_BODY";
	const app = makeApp({
		requestDeps: {
			workRoot,
			faux: false,
			complete: async () => {
				calls += 1;
				return JSON.stringify({
					narrative: { did: narrativeSecret, worked: ["ok"], failed: [], lessons: [] },
					suggestions: [
						{ kind: "memory_preference", content: prefSecret, reason: "r" },
					],
				});
			},
		},
	});
	const logs: string[] = [];
	const origLog = console.log;
	const origWarn = console.warn;
	console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
	console.warn = (...args: unknown[]) => logs.push(args.map(String).join(" "));
	try {
		const created = await requestJson(app, "POST", "/api/v1/agent/retrospectives", {
			subjectType: "ticket_group",
			subjectId: "P-M",
			requestId: UUID_A,
		});
		assert.equal(created.status, 201, created.text);
		assert.equal(created.body?.ok, true);
		const retro = created.body.retrospective;
		assert.match(retro.retrospectiveId, /^[0-9a-f-]{36}$/);
		assert.equal(retro.triggerKind, "manual");
		assert.equal(retro.status, "ready");
		assert.equal(retro.narrative.did, narrativeSecret);
		assert.equal(retro.suggestions.length, 1);
		const duplicate = await requestJson(app, "POST", "/api/v1/agent/retrospectives", {
			subjectType: "ticket_group",
			subjectId: "P-M",
			requestId: UUID_A,
		});
		assert.equal(duplicate.status, 201);
		assert.equal(duplicate.body.retrospective.retrospectiveId, retro.retrospectiveId);
		assert.equal(calls, 1, "同 requestId 不再调模型");

		const detail = await requestJson(app, "GET", `/api/v1/agent/retrospectives/${retro.retrospectiveId}`);
		assert.equal(detail.status, 200);
		assert.equal(detail.body.retrospective.retrospectiveId, retro.retrospectiveId);
	} finally {
		console.log = origLog;
		console.warn = origWarn;
	}
	const joined = logs.join("\n");
	assert.ok(!joined.includes(narrativeSecret), "日志不含叙事正文");
	assert.ok(!joined.includes(prefSecret), "日志不含建议正文");

	const missingParent = await requestJson(app, "POST", "/api/v1/agent/retrospectives", {
		subjectType: "ticket_group",
		subjectId: "P-NOPE",
	});
	assert.equal(missingParent.status, 400);
	const milestone = await requestJson(app, "POST", "/api/v1/agent/retrospectives", {
		subjectType: "ticket_group",
		subjectId: "P-M",
		triggerKind: "milestone_end",
	});
	assert.equal(milestone.status, 400);
	const milestoneSubject = await requestJson(app, "POST", "/api/v1/agent/retrospectives", {
		subjectType: "milestone",
		subjectId: "m-1",
	});
	assert.equal(milestoneSubject.status, 400);
});

test("手动触发失败：生成失败 502、模型不可用 503；只有 failed 可重试", async () => {
	freshDb();
	const workRoot = workRootFor("fail");
	seedGroup(workRoot, "P-F", 1);
	const failingApp = makeApp({
		requestDeps: { workRoot, faux: false, complete: async () => null },
	});
	const failed = await requestJson(failingApp, "POST", "/api/v1/agent/retrospectives", {
		subjectType: "ticket_group",
		subjectId: "P-F",
	});
	assert.equal(failed.status, 502);
	assert.equal(failed.body?.error, "retrospective_generation_failed");
	const row = listRetrospectives().find((item) => item.subjectId === "P-F")!;
	assert.equal(row.status, "failed");
	const daily = await requestJson(failingApp, "GET", "/api/v1/agent/retrospectives");
	assert.equal(daily.body.retrospectives.length, 1);
	assert.equal(daily.body.retrospectives[0].status, "failed");

	const okApp = makeApp({
		requestDeps: {
			workRoot,
			faux: false,
			complete: async () =>
				JSON.stringify({
					narrative: { did: "重试成功", worked: [], failed: [], lessons: [] },
					suggestions: [{ kind: "memory_preference", content: "重试后的偏好" }],
				}),
		},
	});
	const retried = await requestJson(okApp, "POST", `/api/v1/agent/retrospectives/${row.id}/retry`);
	assert.equal(retried.status, 200, retried.text);
	assert.equal(retried.body.retrospective.status, "ready");
	const again = await requestJson(okApp, "POST", `/api/v1/agent/retrospectives/${row.id}/retry`);
	assert.equal(again.status, 409);
	assert.equal(again.body?.error, "not_retryable");

	// 模型不可用 503。
	const workRoot2 = workRootFor("nomodel");
	seedGroup(workRoot2, "P-N", 1);
	const unavailableApp = makeApp({ requestDeps: { workRoot: workRoot2, faux: false } });
	const prevProvider = process.env.LLM_PROVIDER;
	process.env.LLM_PROVIDER = "openai";
	try {
		const unavailable = await requestJson(unavailableApp, "POST", "/api/v1/agent/retrospectives", {
			subjectType: "ticket_group",
			subjectId: "P-N",
		});
		assert.equal(unavailable.status, 503);
		assert.equal(unavailable.body?.error, "model_unavailable");
	} finally {
		process.env.LLM_PROVIDER = prevProvider;
	}
});

test("确认 / 暂不 / 忽略：幂等、冲突 409、能力关闭按既有 404 口径、dismiss 后列表隐藏", async () => {
	freshDb();
	const app = makeApp();
	const seeded = seedReadyWith([
		{ kind: "memory_preference", payload: { kind: "memory_preference", content: "接口偏好测试" } },
		{
			kind: "task_template",
			payload: {
				kind: "task_template",
				template: {
					name: "接口模板",
					steps: [{ ref: "a", title: "A", instruction: "做 A", doneWhen: "", writes: [], dependsOn: [] }],
				},
			},
		},
	]);
	const [pref, template] = seeded.suggestions;
	const confirm1 = await requestJson(
		app,
		"POST",
		`/api/v1/agent/retrospectives/${seeded.id}/suggestions/${pref!.id}/confirm`,
		{},
	);
	assert.equal(confirm1.status, 200, confirm1.text);
	assert.equal(confirm1.body.ok, true);
	assert.equal(confirm1.body.result.type, "memory");
	const confirmAgain = await requestJson(
		app,
		"POST",
		`/api/v1/agent/retrospectives/${seeded.id}/suggestions/${pref!.id}/confirm`,
	);
	assert.equal(confirmAgain.status, 200);
	assert.equal(confirmAgain.body.result.recordId, confirm1.body.result.recordId);

	const rejectConfirmed = await requestJson(
		app,
		"POST",
		`/api/v1/agent/retrospectives/${seeded.id}/suggestions/${pref!.id}/reject`,
	);
	assert.equal(rejectConfirmed.status, 409);
	assert.equal(rejectConfirmed.body.error, "already_confirmed");

	const reject1 = await requestJson(
		app,
		"POST",
		`/api/v1/agent/retrospectives/${seeded.id}/suggestions/${template!.id}/reject`,
	);
	assert.equal(reject1.status, 200);
	assert.deepEqual(reject1.body, { ok: true, suggestionId: template!.id, status: "rejected" });
	const rejectAgain = await requestJson(
		app,
		"POST",
		`/api/v1/agent/retrospectives/${seeded.id}/suggestions/${template!.id}/reject`,
	);
	assert.equal(rejectAgain.status, 200);
	const confirmRejected = await requestJson(
		app,
		"POST",
		`/api/v1/agent/retrospectives/${seeded.id}/suggestions/${template!.id}/confirm`,
	);
	assert.equal(confirmRejected.status, 409);
	assert.equal(confirmRejected.body.error, "already_rejected");

	// 能力关闭：MEMORY_ENABLED=false / MEMORY_PROMOTION_ENABLED=false / TASK_TEMPLATES=false。
	const capabilitySeed = seedReadyWith([
		{ kind: "memory_preference", payload: { kind: "memory_preference", content: "能力位" } },
		{ kind: "memory_contract", payload: { kind: "memory_contract", sourceMemoryId: UUID_B } },
		{
			kind: "task_template",
			payload: {
				kind: "task_template",
				template: { name: "能力位模板", steps: [{ ref: "a", title: "A", instruction: "做 A" }] },
			},
		},
	]);
	const prevMem = process.env.MEMORY_PROMOTION_ENABLED;
	const prevTemplates = process.env.TASK_TEMPLATES;
	process.env.MEMORY_PROMOTION_ENABLED = "false";
	process.env.TASK_TEMPLATES = "false";
	try {
		const promo = await requestJson(
			app,
			"POST",
			`/api/v1/agent/retrospectives/${capabilitySeed.id}/suggestions/${capabilitySeed.suggestions[1]!.id}/confirm`,
		);
		assert.equal(promo.status, 404);
		assert.equal(promo.body.error, "promotion_disabled");
		const templates = await requestJson(
			app,
			"POST",
			`/api/v1/agent/retrospectives/${capabilitySeed.id}/suggestions/${capabilitySeed.suggestions[2]!.id}/confirm`,
		);
		assert.equal(templates.status, 404);
		assert.equal(templates.body.error, "task_templates_disabled");
	} finally {
		if (prevMem === undefined) delete process.env.MEMORY_PROMOTION_ENABLED;
		else process.env.MEMORY_PROMOTION_ENABLED = prevMem;
		if (prevTemplates === undefined) delete process.env.TASK_TEMPLATES;
		else process.env.TASK_TEMPLATES = prevTemplates;
	}

	const dismiss1 = await requestJson(app, "POST", `/api/v1/agent/retrospectives/${seeded.id}/dismiss`);
	assert.equal(dismiss1.status, 200);
	assert.deepEqual(dismiss1.body, { ok: true, retrospectiveId: seeded.id, status: "dismissed" });
	const dismissAgain = await requestJson(app, "POST", `/api/v1/agent/retrospectives/${seeded.id}/dismiss`);
	assert.equal(dismissAgain.status, 200);
	const list = await requestJson(app, "GET", "/api/v1/agent/retrospectives");
	assert.ok(!list.body.retrospectives.some((item: any) => item.retrospectiveId === seeded.id), "默认隐藏 dismissed");
	const withDismissed = await requestJson(app, "GET", "/api/v1/agent/retrospectives?includeDismissed=1");
	assert.ok(withDismissed.body.retrospectives.some((item: any) => item.retrospectiveId === seeded.id));
	const detail = await requestJson(app, "GET", `/api/v1/agent/retrospectives/${seeded.id}`);
	assert.equal(detail.status, 200);
	assert.equal(detail.body.retrospective.status, "dismissed");
});
