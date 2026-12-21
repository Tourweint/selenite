import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import type { DirectTaskInput, DirectTaskResponse } from "./direct-task.ts";
import type { OrchestrationSuggestApiDeps } from "./orchestration-suggest-api.ts";

/**
 * 阶段 2.7 自动拆解端点单测（2026-12-20）：
 * 鉴权 403 空体 / 开关 404 / 400 参数 / 模型不可用 503 / 生成失败 502 / GET / commit
 * （N=1 普通票、N≥2 只读父票 + 子票、依赖校验、重复 409、过期 410、建票失败 502 + 取消）/
 * cancel 幂等 / 存储不可用 503。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-split-suggest-api-"));
let seq = 0;

process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.PROVIDERS_CONFIG = "false";
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.CHANCELLOR_WORK_ROOT = join(root, "runs");
process.env.CHANCELLOR_ENABLED = "true";
process.env.ORCHESTRATION_ENABLED = "true";
process.env.SPLIT_SUGGEST_ENABLED = "true";
process.env.WORKER_RUNTIME = "pool";
process.env.LLM_PROVIDER = "faux";
process.env.LLM_API_KEY = "";

const { Hono } = await import("hono");
const { createAuthMiddleware } = await import("@lifediary/core/auth");
const { mountOrchestrationSuggestApi } = await import("./orchestration-suggest-api.ts");
const { generateSplitSuggestion } = await import("./split-suggest.ts");
const { resetStorageDbForTest, getStorageDb } = await import("./storage-tables.ts");

after(() => {
	resetStorageDbForTest();
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		/* Windows 偶发占用 */
	}
});

const UUID_A = "00000000-0000-4000-8000-000000000001";
const UUID_B = "00000000-0000-4000-8000-000000000002";
const UUID_UNKNOWN = "00000000-0000-4000-8000-000000000099";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function freshDb(): string {
	resetStorageDbForTest();
	const path = join(root, `db-${++seq}.sqlite`);
	process.env.LIFEDIARY_DB_PATH = path;
	return path;
}

function makeApp(deps: OrchestrationSuggestApiDeps = {}, opts: { auth?: boolean } = {}): InstanceType<typeof Hono> {
	const app = new Hono();
	if (opts.auth) app.use("/api/v1/*", createAuthMiddleware("secret-token"));
	mountOrchestrationSuggestApi(app, deps);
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

async function createSuggestion(
	app: InstanceType<typeof Hono>,
	overrides: Record<string, unknown> = {},
): Promise<any> {
	const response = await requestJson(app, "POST", "/api/v1/agent/orchestration/suggestions", {
		requirement: "把 README 过一遍并修掉过期命令",
		project: "proj-x",
		executor: "pool",
		model: "model-a",
		providerId: "provider-a",
		...overrides,
	});
	assert.equal(response.status, 201, `创建建议应 201：${response.text}`);
	return response.body.suggestion;
}

function expireRow(suggestionId: string): void {
	getStorageDb()
		.prepare("UPDATE split_suggestions SET expires_at = ? WHERE suggestion_id = ?")
		.run(Date.now() - 1000, suggestionId);
}

function commitItem(item: any, patch: Record<string, unknown> = {}) {
	return {
		draftId: item.draftId,
		title: item.title,
		instruction: item.instruction,
		doneWhen: item.doneWhen,
		writes: item.writes,
		dependsOn: item.dependsOn,
		...patch,
	};
}

function okCreateTask(calls: DirectTaskInput[]): NonNullable<OrchestrationSuggestApiDeps["createTask"]> {
	return async (input: DirectTaskInput): Promise<DirectTaskResponse> => {
		calls.push(input);
		const ticketId = `T-${calls.length}`;
		return {
			ok: true,
			ticketId,
			conversationId: `task-${ticketId}`,
			conversationReady: true,
		};
	};
}

test("鉴权：4 个端点未带令牌一律 403 空体", async () => {
	const app = makeApp({}, { auth: true });
	const cases: Array<{ method: string; path: string; body?: unknown }> = [
		{ method: "POST", path: "/api/v1/agent/orchestration/suggestions", body: { requirement: "x" } },
		{ method: "GET", path: `/api/v1/agent/orchestration/suggestions/${UUID_A}` },
		{ method: "POST", path: `/api/v1/agent/orchestration/suggestions/${UUID_A}/commit`, body: { items: [] } },
		{ method: "POST", path: `/api/v1/agent/orchestration/suggestions/${UUID_A}/cancel` },
	];
	for (const entry of cases) {
		const response = await requestJson(app, entry.method, entry.path, entry.body);
		assert.equal(response.status, 403, `${entry.method} ${entry.path}`);
		assert.equal(response.text, "", "403 空体");
	}
});

test("开关关：SPLIT_SUGGEST_ENABLED=false / ORCHESTRATION_ENABLED=false 时 4 端点 404 split_suggest_disabled 且不碰库", async () => {
	const previousSplit = process.env.SPLIT_SUGGEST_ENABLED;
	const previousOrch = process.env.ORCHESTRATION_ENABLED;
	const app = makeApp();
	const endpoints: Array<{ method: string; path: string; body?: unknown }> = [
		{ method: "POST", path: "/api/v1/agent/orchestration/suggestions", body: { requirement: "x" } },
		{ method: "GET", path: `/api/v1/agent/orchestration/suggestions/${UUID_A}` },
		{ method: "POST", path: `/api/v1/agent/orchestration/suggestions/${UUID_A}/commit`, body: { items: [] } },
		{ method: "POST", path: `/api/v1/agent/orchestration/suggestions/${UUID_A}/cancel` },
	];
	try {
		for (const [key, value] of [
			["SPLIT_SUGGEST_ENABLED", "false"],
			["ORCHESTRATION_ENABLED", "false"],
		] as const) {
			process.env.SPLIT_SUGGEST_ENABLED = key === "SPLIT_SUGGEST_ENABLED" ? value : "true";
			process.env.ORCHESTRATION_ENABLED = key === "ORCHESTRATION_ENABLED" ? value : "true";
			const dbPath = freshDb();
			for (const entry of endpoints) {
				const response = await requestJson(app, entry.method, entry.path, entry.body);
				assert.equal(response.status, 404, `${key}=${value} ${entry.method} ${entry.path}`);
				assert.equal(response.body?.error, "split_suggest_disabled");
			}
			assert.equal(existsSync(dbPath), false, `开关关（${key}）不读不写本地库`);
		}
	} finally {
		if (previousSplit === undefined) delete process.env.SPLIT_SUGGEST_ENABLED;
		else process.env.SPLIT_SUGGEST_ENABLED = previousSplit;
		if (previousOrch === undefined) delete process.env.ORCHESTRATION_ENABLED;
		else process.env.ORCHESTRATION_ENABLED = previousOrch;
	}
});

test("创建：faux 201 形状 + 落库 context/draftId；400 参数校验", async () => {
	freshDb();
	const app = makeApp();
	const created = await requestJson(app, "POST", "/api/v1/agent/orchestration/suggestions", {
		requirement: "把 README 过一遍并修掉过期命令",
		project: "proj-x",
		draftId: UUID_A,
		executor: "pool",
		model: "model-a",
		providerId: "provider-a",
	});
	assert.equal(created.status, 201);
	assert.equal(created.body.ok, true);
	const suggestion = created.body.suggestion;
	assert.match(suggestion.suggestionId, UUID_RE);
	assert.equal(suggestion.status, "pending");
	assert.equal(suggestion.requirement, "把 README 过一遍并修掉过期命令");
	assert.equal(suggestion.projectId, "proj-x");
	assert.equal(suggestion.items.length, 2);
	assert.match(suggestion.items[0].draftId, UUID_RE);
	assert.deepEqual(suggestion.items[1].dependsOn, [suggestion.items[0].draftId]);
	assert.deepEqual(suggestion.risks, ["faux 占位建议：未调用真实模型"]);
	assert.equal(suggestion.estimatedConcurrency, 1);
	assert.equal(suggestion.expiresAt - suggestion.createdAt, 30 * 60 * 1000);
	assert.equal(suggestion.committedAt, null);
	assert.equal(suggestion.result, null);
	assert.equal(suggestion.error, null);

	const row = getStorageDb()
		.prepare("SELECT draft_id, context_json FROM split_suggestions WHERE suggestion_id = ?")
		.get(suggestion.suggestionId) as { draft_id: string; context_json: string };
	assert.equal(row.draft_id, UUID_A);
	assert.deepEqual(JSON.parse(row.context_json), {
		executor: "pool",
		model: "model-a",
		providerId: "provider-a",
		projectName: "proj-x",
	});

	const badCases = [
		{},
		{ requirement: "" },
		{ requirement: "长".repeat(20_001) },
		{ requirement: "x", draftId: "not-a-uuid" },
		{ requirement: "x", executor: 7 },
	];
	for (const body of badCases) {
		const response = await requestJson(app, "POST", "/api/v1/agent/orchestration/suggestions", body);
		assert.equal(response.status, 400, JSON.stringify(body));
		assert.equal(response.body.error, "bad_request");
	}
});

test("创建：未配模型 503 model_unavailable；模型输出解析/校验失败 502 suggestion_generation_failed（不落库）", async () => {
	const previousProvider = process.env.LLM_PROVIDER;
	const previousKey = process.env.LLM_API_KEY;
	const dbPath = freshDb();
	try {
		process.env.LLM_PROVIDER = "";
		process.env.LLM_API_KEY = "";
		const app = makeApp();
		const unavailable = await requestJson(app, "POST", "/api/v1/agent/orchestration/suggestions", {
			requirement: "做点小事",
		});
		assert.equal(unavailable.status, 503);
		assert.equal(unavailable.body.error, "model_unavailable");

		const failing = makeApp({
			generate: (input) =>
				generateSplitSuggestion(input, { complete: async () => "不是 JSON" }),
		});
		const invalid = await requestJson(failing, "POST", "/api/v1/agent/orchestration/suggestions", {
			requirement: "做点小事",
		});
		assert.equal(invalid.status, 502);
		assert.equal(invalid.body.error, "suggestion_generation_failed");
		const count = getStorageDb().prepare("SELECT COUNT(*) AS n FROM split_suggestions").get() as {
			n: number;
		};
		assert.equal(count.n, 0, "失败不落半截");
	} finally {
		if (previousProvider === undefined) delete process.env.LLM_PROVIDER;
		else process.env.LLM_PROVIDER = previousProvider;
		if (previousKey === undefined) delete process.env.LLM_API_KEY;
		else process.env.LLM_API_KEY = previousKey;
		assert.ok(dbPath.endsWith(".sqlite"));
	}
});

test("存储不可用：读写失败回 503 storage_unavailable", async () => {
	const app = makeApp();
	resetStorageDbForTest();
	// 指向一个已存在的目录：DatabaseSync 打不开 → 端点按 503 回，不把服务打成 500。
	process.env.LIFEDIARY_DB_PATH = root;
	try {
		const response = await requestJson(app, "POST", "/api/v1/agent/orchestration/suggestions", {
			requirement: "做点小事",
		});
		assert.equal(response.status, 503);
		assert.equal(response.body.error, "storage_unavailable");
	} finally {
		freshDb();
	}
});

test("GET：200 / 非法 id 400 / 未知 404 / 过期 410 且状态置 expired", async () => {
	freshDb();
	const app = makeApp();
	const suggestion = await createSuggestion(app);
	const ok = await requestJson(app, "GET", `/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}`);
	assert.equal(ok.status, 200);
	assert.equal(ok.body.suggestion.suggestionId, suggestion.suggestionId);

	const bad = await requestJson(app, "GET", "/api/v1/agent/orchestration/suggestions/nope");
	assert.equal(bad.status, 400);
	assert.equal(bad.body.error, "bad_request");
	const missing = await requestJson(app, "GET", `/api/v1/agent/orchestration/suggestions/${UUID_UNKNOWN}`);
	assert.equal(missing.status, 404);
	assert.equal(missing.body.error, "suggestion_not_found");

	expireRow(suggestion.suggestionId);
	const expired = await requestJson(app, "GET", `/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}`);
	assert.equal(expired.status, 410);
	assert.equal(expired.body.error, "suggestion_expired");
	const row = getStorageDb()
		.prepare("SELECT status FROM split_suggestions WHERE suggestion_id = ?")
		.get(suggestion.suggestionId) as { status: string };
	assert.equal(row.status, "expired");
});

test("commit N=1：只建 1 张普通票（无 parent/group/dependsOn），requestId 幂等键，重复 commit 409", async () => {
	freshDb();
	const calls: DirectTaskInput[] = [];
	const app = makeApp({ createTask: okCreateTask(calls) });
	const suggestion = await createSuggestion(app);
	const first = suggestion.items[0];
	const chosen = commitItem(first, { title: "改标题", instruction: "  只做第一件事  ", doneWhen: "完成标准" });
	const response = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/commit`,
		{ items: [chosen] },
	);
	assert.equal(response.status, 200, JSON.stringify(response.body));
	assert.equal(response.body.ok, true);
	assert.equal(response.body.status, "committed");
	assert.equal(response.body.parentTicketId, null);
	assert.equal(response.body.conversationId, "task-T-1");
	assert.deepEqual(response.body.tickets, [
		{ draftId: first.draftId, ticketId: "T-1", parentTicketId: null, dependsOn: [] },
	]);
	assert.equal(calls.length, 1);
	const sent = calls[0]!;
	assert.equal(sent.requestId, `split:${suggestion.suggestionId}:${first.draftId}`);
	assert.equal(sent.parentTicketId, undefined);
	assert.equal(sent.groupId, undefined);
	assert.equal(sent.dependsOn, undefined);
	assert.equal(sent.employeePermission, undefined);
	assert.equal(sent.projectRef, "proj-x");
	assert.equal(sent.executor, "pool");
	assert.equal(sent.model, "model-a");
	assert.equal(sent.providerId, "provider-a");
	assert.match(sent.requirement, /只做第一件事/);
	assert.match(sent.requirement, /完成标准：完成标准/);

	const duplicate = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/commit`,
		{ items: [commitItem(first)] },
	);
	assert.equal(duplicate.status, 409);
	assert.equal(duplicate.body.error, "suggestion_already_committed");
	assert.equal(calls.length, 1, "重复提交不建第二张票");

	const fetched = await requestJson(app, "GET", `/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}`);
	assert.equal(fetched.status, 200);
	assert.equal(fetched.body.suggestion.status, "committed");
	assert.equal(fetched.body.suggestion.committedAt > 0, true);
	assert.equal(fetched.body.suggestion.result.parentTicketId, null);
	assert.equal(fetched.body.suggestion.result.tickets[0].ticketId, "T-1");
});

test("commit N≥2：1 只读父票（employeePermission=read）+ N 子票（parentTicketId/groupId/dependsOn 正确）", async () => {
	freshDb();
	const calls: DirectTaskInput[] = [];
	const app = makeApp({ createTask: okCreateTask(calls) });
	const suggestion = await createSuggestion(app);
	const [a, b] = suggestion.items;
	const response = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/commit`,
		{ items: [commitItem(a), commitItem(b)] },
	);
	assert.equal(response.status, 200, JSON.stringify(response.body));
	assert.equal(response.body.parentTicketId, "T-1");
	assert.equal(response.body.conversationId, "task-T-1");
	assert.deepEqual(response.body.tickets, [
		{ draftId: a.draftId, ticketId: "T-2", parentTicketId: "T-1", dependsOn: [] },
		{ draftId: b.draftId, ticketId: "T-3", parentTicketId: "T-1", dependsOn: ["T-2"] },
	]);
	assert.equal(calls.length, 3);

	const [parent, childA, childB] = calls;
	assert.equal(parent!.employeePermission, "read");
	assert.equal(parent!.requestId, `split:${suggestion.suggestionId}:parent`);
	assert.equal(parent!.parentTicketId, undefined);
	assert.equal(parent!.groupId, undefined);
	assert.equal(parent!.dependsOn, undefined);
	assert.match(parent!.requirement, /汇总锚点/);
	assert.match(parent!.requirement, /把 README 过一遍/);

	assert.equal(childA!.parentTicketId, "T-1");
	assert.equal(childA!.groupId, "T-1");
	assert.equal(childA!.dependsOn, undefined);
	assert.equal(childA!.requestId, `split:${suggestion.suggestionId}:${a.draftId}`);
	assert.equal(childA!.employeePermission, undefined);

	assert.equal(childB!.parentTicketId, "T-1");
	assert.equal(childB!.groupId, "T-1");
	assert.deepEqual(childB!.dependsOn, ["T-2"]);
	assert.equal(childB!.requestId, `split:${suggestion.suggestionId}:${b.draftId}`);
	assert.match(childB!.requirement, /按方案完成修改并运行相关验证/);
});

test("commit 依赖顺序：指向后面 / 自身 / 被勾掉的前置 / 未知 draftId → 400 invalid_dependency_order；非法 draftId 400 bad_request", async () => {
	freshDb();
	const calls: DirectTaskInput[] = [];
	const app = makeApp({ createTask: okCreateTask(calls) });
	const suggestion = await createSuggestion(app);
	const [a, b] = suggestion.items;
	const url = `/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/commit`;

	const forward = await requestJson(app, "POST", url, {
		items: [commitItem(a, { dependsOn: [b.draftId] }), commitItem(b)],
	});
	assert.equal(forward.status, 400);
	assert.equal(forward.body.error, "invalid_dependency_order");

	const self = await requestJson(app, "POST", url, {
		items: [commitItem(a, { dependsOn: [a.draftId] }), commitItem(b)],
	});
	assert.equal(self.status, 400);
	assert.equal(self.body.error, "invalid_dependency_order");

	// 只提交 b（a 被勾掉）但 b 仍依赖 a → 依赖不在本次提交里
	const dropped = await requestJson(app, "POST", url, { items: [commitItem(b)] });
	assert.equal(dropped.status, 400);
	assert.equal(dropped.body.error, "invalid_dependency_order");

	const unknownDep = await requestJson(app, "POST", url, {
		items: [commitItem(a), commitItem(b, { dependsOn: [UUID_UNKNOWN] })],
	});
	assert.equal(unknownDep.status, 400);
	assert.equal(unknownDep.body.error, "invalid_dependency_order");

	const unknownDraft = await requestJson(app, "POST", url, {
		items: [commitItem(a, { draftId: UUID_UNKNOWN })],
	});
	assert.equal(unknownDraft.status, 400);
	assert.equal(unknownDraft.body.error, "bad_request");

	assert.equal(calls.length, 0, "校验失败不建票");
	const row = getStorageDb()
		.prepare("SELECT status FROM split_suggestions WHERE suggestion_id = ?")
		.get(suggestion.suggestionId) as { status: string };
	assert.equal(row.status, "pending", "校验失败保持 pending");
});

test("commit 建票中途失败：502 ticket_creation_failed、状态置 failed、best-effort 取消已建父票", async () => {
	freshDb();
	const calls: DirectTaskInput[] = [];
	const canceled: string[] = [];
	const app = makeApp({
		createTask: async (input) => {
			calls.push(input);
			if (calls.length === 1) {
				return {
					ok: true,
					ticketId: "T-parent",
					conversationId: "task-T-parent",
					conversationReady: true,
				};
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
	const suggestion = await createSuggestion(app);
	const response = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/commit`,
		{ items: suggestion.items.map((item: any) => commitItem(item)) },
	);
	assert.equal(response.status, 502);
	assert.equal(response.body.error, "ticket_creation_failed");
	assert.deepEqual(canceled, ["T-parent"], "已建父票走既有取消路径");
	assert.equal(calls.length, 2);

	const fetched = await requestJson(app, "GET", `/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}`);
	assert.equal(fetched.status, 200);
	assert.equal(fetched.body.suggestion.status, "failed");
	assert.equal(fetched.body.suggestion.error, "ticket_creation_failed");
	assert.equal(fetched.body.suggestion.result, null);

	const again = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/commit`,
		{ items: suggestion.items.map((item: any) => commitItem(item)) },
	);
	assert.equal(again.status, 409);
	assert.equal(again.body.error, "suggestion_not_pending");
});

test("commit：过期 410；WORKER_RUNTIME=off 503 dispatch_disabled 且不消费建议", async () => {
	freshDb();
	const calls: DirectTaskInput[] = [];
	const app = makeApp({ createTask: okCreateTask(calls) });
	const suggestion = await createSuggestion(app);
	const url = `/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/commit`;
	const body = { items: suggestion.items.map((item: any) => commitItem(item)) };

	const previous = process.env.WORKER_RUNTIME;
	process.env.WORKER_RUNTIME = "off";
	try {
		const dispatchOff = await requestJson(app, "POST", url, body);
		assert.equal(dispatchOff.status, 503);
		assert.equal(dispatchOff.body.error, "dispatch_disabled");
		assert.equal(calls.length, 0);
	} finally {
		process.env.WORKER_RUNTIME = previous ?? "pool";
	}
	const stillPending = await requestJson(app, "GET", `/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}`);
	assert.equal(stillPending.body.suggestion.status, "pending", "dispatch_disabled 不消费建议");

	expireRow(suggestion.suggestionId);
	const expired = await requestJson(app, "POST", url, body);
	assert.equal(expired.status, 410);
	assert.equal(expired.body.error, "suggestion_expired");
	assert.equal(calls.length, 0);
	const row = getStorageDb()
		.prepare("SELECT status FROM split_suggestions WHERE suggestion_id = ?")
		.get(suggestion.suggestionId) as { status: string };
	assert.equal(row.status, "expired");
});

test("cancel：200 幂等；已 committed 409；已 failed 409；过期 410；未知 404", async () => {
	freshDb();
	const calls: DirectTaskInput[] = [];
	const app = makeApp({ createTask: okCreateTask(calls) });
	const suggestion = await createSuggestion(app);
	const cancelUrl = `/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/cancel`;

	const first = await requestJson(app, "POST", cancelUrl);
	assert.equal(first.status, 200);
	assert.deepEqual(first.body, { ok: true, status: "canceled" });
	const second = await requestJson(app, "POST", cancelUrl);
	assert.equal(second.status, 200);
	assert.deepEqual(second.body, { ok: true, status: "canceled" });

	const commitAfterCancel = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/commit`,
		{ items: suggestion.items.map((item: any) => commitItem(item)) },
	);
	assert.equal(commitAfterCancel.status, 409);
	assert.equal(commitAfterCancel.body.error, "suggestion_not_pending");

	const committedSuggestion = await createSuggestion(app);
	const commitOk = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${committedSuggestion.suggestionId}/commit`,
		{ items: [commitItem(committedSuggestion.items[0])] },
	);
	assert.equal(commitOk.status, 200);
	const cancelCommitted = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${committedSuggestion.suggestionId}/cancel`,
	);
	assert.equal(cancelCommitted.status, 409);
	assert.equal(cancelCommitted.body.error, "suggestion_already_committed");

	const failedSuggestion = await createSuggestion(app);
	getStorageDb()
		.prepare("UPDATE split_suggestions SET status = 'failed', error_code = 'ticket_creation_failed' WHERE suggestion_id = ?")
		.run(failedSuggestion.suggestionId);
	const cancelFailed = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${failedSuggestion.suggestionId}/cancel`,
	);
	assert.equal(cancelFailed.status, 409);
	assert.equal(cancelFailed.body.error, "suggestion_not_pending");

	const expiredSuggestion = await createSuggestion(app);
	expireRow(expiredSuggestion.suggestionId);
	const cancelExpired = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${expiredSuggestion.suggestionId}/cancel`,
	);
	assert.equal(cancelExpired.status, 410);
	assert.equal(cancelExpired.body.error, "suggestion_expired");
	const expiredRow = getStorageDb()
		.prepare("SELECT status FROM split_suggestions WHERE suggestion_id = ?")
		.get(expiredSuggestion.suggestionId) as { status: string };
	assert.equal(expiredRow.status, "expired");

	const missing = await requestJson(
		app,
		"POST",
		`/api/v1/agent/orchestration/suggestions/${UUID_UNKNOWN}/cancel`,
	);
	assert.equal(missing.status, 404);
	assert.equal(missing.body.error, "suggestion_not_found");

	const bad = await requestJson(app, "POST", "/api/v1/agent/orchestration/suggestions/nope/cancel");
	assert.equal(bad.status, 400);
	assert.equal(bad.body.error, "bad_request");

	assert.equal(calls.length, 1);
	assert.ok(UUID_RE);
});
