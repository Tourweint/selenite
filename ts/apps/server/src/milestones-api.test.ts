import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Ticket } from "@lifediary/chancellor/types";

/**
 * 阶段 4.1 目标与里程碑端点单测（2026-12-20）：
 * 鉴权 403 空体 / 开关关 404 且不读写新表 / policy 投影 / CRUD 形状与错误码 /
 * 归档 409 / 4.2 subject=milestone 查询 / 日志不含标题 / 说明 / 原因。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-milestones-api-"));
let seq = 0;
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.LIFEDIARY_DB_PATH = join(root, "main-initial.sqlite");
process.env.MEMORY_PROPOSALS_PATH = join(root, "memory-proposals.json");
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
process.env.MEMORY_ENABLED = "false";
process.env.CHANCELLOR_ENABLED = "true";
process.env.ORCHESTRATION_ENABLED = "true";
process.env.WORKER_RUNTIME = "host";
process.env.LLM_PROVIDER = "faux";
process.env.LLM_API_KEY = "";
process.env.COMPANIONS_ENABLED = "true";
process.env.GOAL_MODE = "true";
process.env.MILESTONES_ENABLED = "true";
process.env.EXECUTION_CHECKS = "true";
process.env.RETROSPECTIVE_ENABLED = "true";
process.env.EVENT_LOG = "1";
process.env.AUDIT_TIMELINE = "true";
process.env.LIFEDIARY_DB_MIGRATE = "1";

const { Hono } = await import("hono");
const { createAuthMiddleware } = await import("@lifediary/core/auth");
const { MilestoneSchema, MilestoneChangeSchema, MilestoneTicketLinkSchema } = await import(
	"@lifediary/shared"
);
const { mountMilestonesApi } = await import("./milestones-api.ts");
const { mountExecutionChecksApi } = await import("./execution-checks-api.ts");
const { resetStorageDbForTest } = await import("./storage-tables.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
const { projectsStore, resetProjectsStoreForTest } = await import("@lifediary/agent/projects.ts");
const { Store } = await import("@lifediary/chancellor/store");
const { policyProjection } = await import("./policy-projection.ts");

after(() => {
	try {
		partnersStore().close();
	} catch {
		/* ignore */
	}
	resetProjectsStoreForTest();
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
	return path;
}

function makeApp(opts: { auth?: boolean } = {}) {
	const app = new Hono();
	if (opts.auth) app.use("/api/v1/*", createAuthMiddleware("secret-token"));
	mountMilestonesApi(app, {
		service: { requestRetrospective: async () => ({ ok: true }) },
	});
	mountExecutionChecksApi(app);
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

function newPartner(goal = "把里程碑做出来"): string {
	const store = partnersStore();
	const partner = store.create(`API 执事 ${++seq}`);
	store.setCurrentGoal(partner.id, goal);
	return partner.id;
}

function seedProject(tag: string): string {
	const ws = join(root, `ws-${tag}-${++seq}`);
	const dir = join(ws, "p");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), "{}", "utf8");
	resetProjectsStoreForTest();
	process.env.PROJECTS_DB_PATH = join(root, `projects-${tag}-${seq}.sqlite`);
	const store = projectsStore();
	store.setWorkspace(ws);
	const proposal = store.proposeProject(`proj-${tag}`, "p", []);
	return store.confirmProposal(proposal.id).id;
}

function seedTicket(workRoot: string, id: string, extra: Partial<Ticket> = {}): void {
	const store = new Store(workRoot);
	try {
		const now = new Date().toISOString();
		store.saveTicket({
			id,
			prompt: "API 票",
			status: "done",
			created_at: now,
			updated_at: now,
			options: { dry: false, maxTasks: 1, workRoot },
			employee: "pool",
			...extra,
		});
	} finally {
		store.close();
	}
}

test("鉴权：10 个新端点（含 DELETE）未带令牌一律 403 空体", async () => {
	const app = makeApp({ auth: true });
	const cases: Array<{ method: string; path: string; body?: unknown }> = [
		{ method: "GET", path: "/api/v1/partners/p-1/milestones" },
		{ method: "POST", path: "/api/v1/partners/p-1/milestones", body: { title: "x" } },
		{ method: "GET", path: `/api/v1/milestones/${UUID_A}` },
		{ method: "PATCH", path: `/api/v1/milestones/${UUID_A}`, body: { title: "x" } },
		{ method: "DELETE", path: `/api/v1/milestones/${UUID_A}` },
		{ method: "POST", path: `/api/v1/milestones/${UUID_A}/status`, body: { action: "activate" } },
		{ method: "POST", path: `/api/v1/milestones/${UUID_A}/reanchor`, body: {} },
		{ method: "POST", path: `/api/v1/milestones/${UUID_A}/tickets`, body: { ticketId: "t-1" } },
		{ method: "DELETE", path: `/api/v1/milestones/${UUID_A}/tickets/${UUID_B}` },
		{ method: "GET", path: `/api/v1/milestones/${UUID_A}/changes` },
	];
	for (const entry of cases) {
		const response = await requestJson(app, entry.method, entry.path, entry.body);
		assert.equal(response.status, 403, `${entry.method} ${entry.path}`);
		assert.equal(response.text, "", "403 空体");
	}
});

test("开关关：MILESTONES_ENABLED=false / GOAL_MODE=false 全部新端点 404 且不碰新表；policy 投影同步", async () => {
	const prevM = process.env.MILESTONES_ENABLED;
	const prevG = process.env.GOAL_MODE;
	const prevC = process.env.COMPANIONS_ENABLED;
	const app = makeApp();
	const endpoints: Array<{ method: string; path: string; body?: unknown }> = [
		{ method: "GET", path: "/api/v1/partners/p-1/milestones" },
		{ method: "POST", path: "/api/v1/partners/p-1/milestones", body: { title: "x" } },
		{ method: "GET", path: `/api/v1/milestones/${UUID_A}` },
		{ method: "PATCH", path: `/api/v1/milestones/${UUID_A}`, body: { title: "x" } },
		{ method: "DELETE", path: `/api/v1/milestones/${UUID_A}` },
		{ method: "POST", path: `/api/v1/milestones/${UUID_A}/status`, body: { action: "activate" } },
		{ method: "POST", path: `/api/v1/milestones/${UUID_A}/reanchor`, body: {} },
		{ method: "POST", path: `/api/v1/milestones/${UUID_A}/tickets`, body: { ticketId: "t-1" } },
		{ method: "DELETE", path: `/api/v1/milestones/${UUID_A}/tickets/${UUID_B}` },
		{ method: "GET", path: `/api/v1/milestones/${UUID_A}/changes` },
	];
	try {
		for (const combo of [
			{ MILESTONES_ENABLED: "false", GOAL_MODE: "true" },
			{ MILESTONES_ENABLED: "true", GOAL_MODE: "false" },
			{ MILESTONES_ENABLED: "true", GOAL_MODE: "true", COMPANIONS_ENABLED: "false" },
		]) {
			process.env.MILESTONES_ENABLED = combo.MILESTONES_ENABLED;
			process.env.GOAL_MODE = combo.GOAL_MODE;
			process.env.COMPANIONS_ENABLED = combo.COMPANIONS_ENABLED ?? "true";
			assert.equal(policyProjection().milestones, false);
			const dbPath = freshDb();
			for (const entry of endpoints) {
				const response = await requestJson(app, entry.method, entry.path, entry.body);
				assert.equal(response.status, 404, `${JSON.stringify(combo)} ${entry.method} ${entry.path}`);
				assert.equal(response.body?.ok, false);
				assert.equal(response.body?.error, "milestones_disabled");
			}
			assert.equal(existsSync(dbPath), false, "开关关不读不写新表");
		}
		process.env.MILESTONES_ENABLED = "true";
		process.env.GOAL_MODE = "true";
		process.env.COMPANIONS_ENABLED = "true";
		assert.equal(policyProjection().milestones, true);
	} finally {
		process.env.MILESTONES_ENABLED = prevM;
		process.env.GOAL_MODE = prevG;
		process.env.COMPANIONS_ENABLED = prevC;
	}
});

test("CRUD / 状态 / reanchor / 关联 / 变更历史：形状与错误码；4.2 subject=milestone", async () => {
	freshDb();
	const workRoot = join(root, `runs-api-${++seq}`);
	process.env.CHANCELLOR_WORK_ROOT = workRoot;
	seedTicket(workRoot, "P-API");
	const partnerId = newPartner("目标正文 SECRET_GOAL");
	const projectId = seedProject("api");
	const app = makeApp();
	const auth = { Authorization: "Bearer secret-token" };
	const warnLines: string[] = [];
	const originalWarn = console.warn;
	console.warn = (...args: unknown[]) => {
		warnLines.push(args.map(String).join(" "));
	};
	try {
		const created = await requestJson(
			app,
			"POST",
			`/api/v1/partners/${encodeURIComponent(partnerId)}/milestones`,
			{
				title: "里程碑 SECRET_TITLE",
				description: "SECRET_DESCRIPTION_BODY",
				project: projectId,
				checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
			},
			auth,
		);
		assert.equal(created.status, 201, created.text);
		assert.equal(created.body?.ok, true);
		const parsed = MilestoneSchema.safeParse(created.body.milestone);
		assert.equal(parsed.success, true, JSON.stringify(parsed));
		const milestone = created.body.milestone;
		assert.equal(milestone.status, "planned");
		assert.equal(milestone.goalStale, false);
		assert.equal(milestone.checks?.length, 1);
		assert.equal(milestone.linkedTickets.length, 0);

		const list = await requestJson(
			app,
			"GET",
			`/api/v1/partners/${encodeURIComponent(partnerId)}/milestones`,
			undefined,
			auth,
		);
		assert.equal(list.status, 200);
		assert.equal(list.body?.milestones.length, 1);
		assert.equal(list.body?.goal, null, "未开跑目标状态行为空摘要");

		const detail = await requestJson(
			app,
			"GET",
			`/api/v1/milestones/${milestone.milestoneId}`,
			undefined,
			auth,
		);
		assert.equal(detail.status, 200);
		assert.equal(detail.body?.ok, true);
		assert.equal(detail.body?.milestone.milestoneId, milestone.milestoneId);

		// 4.2 subject=milestone 查询复用同表。
		const checks = await requestJson(
			app,
			"GET",
			`/api/v1/agent/execution-checks?subject=milestone&id=${milestone.milestoneId}`,
			undefined,
			auth,
		);
		assert.equal(checks.status, 200);
		assert.equal(checks.body?.subject, "milestone");
		assert.equal(checks.body?.checks.length, 1);
		const badChecks = await requestJson(
			app,
			"GET",
			`/api/v1/agent/execution-checks?subject=milestone&id=not-uuid`,
			undefined,
			auth,
		);
		assert.equal(badChecks.status, 400);

		const patched = await requestJson(
			app,
			"PATCH",
			`/api/v1/milestones/${milestone.milestoneId}`,
			{ title: "改标题", reason: "SECRET_REASON" },
			auth,
		);
		assert.equal(patched.status, 200);
		assert.equal(patched.body?.milestone.title, "改标题");

		const reordered = await requestJson(
			app,
			"PATCH",
			`/api/v1/milestones/${milestone.milestoneId}`,
			{ sortOrder: 3 },
			auth,
		);
		assert.equal(reordered.status, 200);
		assert.equal(reordered.body?.milestone.sortOrder, 3);

		const activated = await requestJson(
			app,
			"POST",
			`/api/v1/milestones/${milestone.milestoneId}/status`,
			{ action: "activate" },
			auth,
		);
		assert.equal(activated.status, 200);
		assert.equal(activated.body?.milestone.status, "active");

		const linked = await requestJson(
			app,
			"POST",
			`/api/v1/milestones/${milestone.milestoneId}/tickets`,
			{ ticketId: "P-API" },
			auth,
		);
		assert.equal(linked.status, 201);
		assert.equal(MilestoneTicketLinkSchema.safeParse(linked.body.link).success, true);
		assert.equal(linked.body.link.available, true);
		const linkedAgain = await requestJson(
			app,
			"POST",
			`/api/v1/milestones/${milestone.milestoneId}/tickets`,
			{ ticketId: "P-API" },
			auth,
		);
		assert.equal(linkedAgain.status, 200);
		assert.equal(linkedAgain.body.link.linkId, linked.body.link.linkId);

		const unlinked = await requestJson(
			app,
			"DELETE",
			`/api/v1/milestones/${milestone.milestoneId}/tickets/${linked.body.link.linkId}`,
			undefined,
			auth,
		);
		assert.equal(unlinked.status, 200);
		const unlinkedAgain = await requestJson(
			app,
			"DELETE",
			`/api/v1/milestones/${milestone.milestoneId}/tickets/${linked.body.link.linkId}`,
			undefined,
			auth,
		);
		assert.equal(unlinkedAgain.status, 404);
		assert.equal(unlinkedAgain.body?.error, "link_not_found");

		// 目标变更 -> goalStale；reanchor 恢复（该 app 未挂 companions 路由，直接改存储模拟）。
		partnersStore().setCurrentGoal(partnerId, "新的目标");
		const stale = await requestJson(
			app,
			"GET",
			`/api/v1/milestones/${milestone.milestoneId}`,
			undefined,
			auth,
		);
		assert.equal(stale.body?.milestone.goalStale, true);
		const reanchored = await requestJson(
			app,
			"POST",
			`/api/v1/milestones/${milestone.milestoneId}/reanchor`,
			{ reason: "继续沿用" },
			auth,
		);
		assert.equal(reanchored.status, 200);
		assert.equal(reanchored.body?.milestone.goalStale, false);

		const changes = await requestJson(
			app,
			"GET",
			`/api/v1/milestones/${milestone.milestoneId}/changes?limit=100`,
			undefined,
			auth,
		);
		assert.equal(changes.status, 200);
		assert.ok(changes.body.changes.length >= 5);
		assert.ok(changes.body.changes.every((c: unknown) => MilestoneChangeSchema.safeParse(c).success));
		const kinds = changes.body.changes.map((c: any) => c.changeKind);
		assert.ok(kinds.includes("created"));
		assert.ok(kinds.includes("updated"));
		assert.ok(kinds.includes("reordered"));
		assert.ok(kinds.includes("status_changed"));
		assert.ok(kinds.includes("ticket_linked"));
		assert.ok(kinds.includes("ticket_unlinked"));
		assert.ok(kinds.includes("goal_reanchored"));

		const completed = await requestJson(
			app,
			"POST",
			`/api/v1/milestones/${milestone.milestoneId}/status`,
			{ action: "complete" },
			auth,
		);
		assert.equal(completed.status, 200);
		assert.equal(completed.body?.milestone.status, "done");
		assert.equal(typeof completed.body?.milestone.completedAt, "number");
		const archived = await requestJson(
			app,
			"POST",
			`/api/v1/milestones/${milestone.milestoneId}/status`,
			{ action: "archive" },
			auth,
		);
		assert.equal(archived.status, 200);
		const hiddenList = await requestJson(
			app,
			"GET",
			`/api/v1/partners/${encodeURIComponent(partnerId)}/milestones`,
			undefined,
			auth,
		);
		assert.equal(hiddenList.body?.milestones.length, 0);
		const archivedList = await requestJson(
			app,
			"GET",
			`/api/v1/partners/${encodeURIComponent(partnerId)}/milestones?includeArchived=1`,
			undefined,
			auth,
		);
		assert.equal(archivedList.body?.milestones.length, 1);
		const archivedAction = await requestJson(
			app,
			"POST",
			`/api/v1/milestones/${milestone.milestoneId}/status`,
			{ action: "archive" },
			auth,
		);
		assert.equal(archivedAction.status, 409);
		assert.equal(archivedAction.body?.error, "milestone_archived");
		const archivedPatch = await requestJson(
			app,
			"PATCH",
			`/api/v1/milestones/${milestone.milestoneId}`,
			{ title: "x" },
			auth,
		);
		assert.equal(archivedPatch.status, 409);

		// DELETE 语义 = 软归档（不物理删），重复 DELETE / 归档后再动作 409。
		const second = await requestJson(
			app,
			"POST",
			`/api/v1/partners/${encodeURIComponent(partnerId)}/milestones`,
			{ title: "软删除验证" },
			auth,
		);
		const secondId = String(second.body.milestone.milestoneId);
		const softDeleted = await requestJson(
			app,
			"DELETE",
			`/api/v1/milestones/${secondId}`,
			undefined,
			auth,
		);
		assert.equal(softDeleted.status, 200);
		assert.equal(softDeleted.body?.milestone?.status, "archived");
		const deletedAgain = await requestJson(
			app,
			"DELETE",
			`/api/v1/milestones/${secondId}`,
			undefined,
			auth,
		);
		assert.equal(deletedAgain.status, 409);
		const stillThere = await requestJson(
			app,
			"GET",
			`/api/v1/milestones/${secondId}`,
			undefined,
			auth,
		);
		assert.equal(stillThere.status, 200);
		assert.equal(stillThere.body?.milestone?.status, "archived");

		// 错误码：非法 uuid / 不存在 / 非法 limit / 不存在执事。
		for (const [method, path, body] of [
			["GET", "/api/v1/milestones/not-uuid", undefined],
			["POST", `/api/v1/milestones/${UUID_B}/status`, { action: "activate" }],
			["GET", `/api/v1/milestones/${UUID_B}/changes`, undefined],
			["GET", `/api/v1/milestones/${UUID_A}/changes?limit=0`, undefined],
			["GET", "/api/v1/partners/no-such-partner/milestones", undefined],
			["POST", "/api/v1/partners/no-such-partner/milestones", { title: "x" }],
		] as const) {
			const response = await requestJson(app, method as string, path as string, body, auth);
			assert.equal(response.status, method === "GET" && path.includes("not-uuid") ? 400 : response.status);
			if (path.includes("not-uuid") || path.includes("limit=0")) {
				assert.equal(response.status, 400);
				assert.equal(response.body?.error, "bad_request");
			} else if (path.includes("no-such-partner")) {
				assert.equal(response.status, 404);
				assert.equal(response.body?.error, "partner_not_found");
			} else {
				assert.equal(response.status, 404);
				assert.equal(response.body?.error, "milestone_not_found");
			}
			assert.equal(response.body?.ok, false);
		}

		// 4.2 checks 关闭：带 checks 404 execution_checks_disabled 且不落库。
		process.env.EXECUTION_CHECKS = "false";
		const dbPath = freshDb();
		const checksOff = await requestJson(
			app,
			"POST",
			`/api/v1/partners/${encodeURIComponent(partnerId)}/milestones`,
			{
				title: "checks 关",
				checks: [{ kind: "assert", key: "a", op: "path_exists", path: "x" }],
			},
			auth,
		);
		assert.equal(checksOff.status, 404);
		assert.equal(checksOff.body?.error, "execution_checks_disabled");
		assert.equal(existsSync(dbPath), false);
		process.env.EXECUTION_CHECKS = "true";

		// 日志：已捕获的 warn 不含正文 / 标题 / 说明 / 原因。
		const logs = warnLines.join("\n");
		for (const secret of [
			"SECRET_TITLE",
			"SECRET_DESCRIPTION_BODY",
			"SECRET_REASON",
			"SECRET_GOAL",
		]) {
			assert.equal(logs.includes(secret), false, `日志不含 ${secret}`);
		}
	} finally {
		console.warn = originalWarn;
		process.env.EXECUTION_CHECKS = "true";
	}
});
