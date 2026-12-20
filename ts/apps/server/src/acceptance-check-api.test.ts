import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, after } from "node:test";
import { Hono } from "hono";
import { Store } from "@lifediary/chancellor/store";
import type { Ticket } from "@lifediary/chancellor/types";
import { createAuthMiddleware } from "@lifediary/core/auth";
import { mountAcceptanceCheckApi, type AcceptanceCheckApiDeps } from "./acceptance-check-api.ts";
import { mountDelegationApi } from "./delegation-mount.ts";
import {
	ACCEPTANCE_FILE,
	isAcceptanceCheckRunning,
	resetAcceptanceCheckingForTest,
	runAcceptanceCheck,
	writeAcceptanceReport,
	type AcceptanceRunDeps,
	type AcceptanceRunResult,
} from "./acceptance-inspect.ts";

process.env.EVENT_LOG = "false";
process.env.LLM_PROVIDER = "faux";
process.env.LLM_API_KEY = "";

const cleanup: string[] = [];
after(() => {
	resetAcceptanceCheckingForTest();
	for (const dir of cleanup.splice(0)) {
		try {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {
			/* ignore */
		}
	}
});

function tempWorkRoot(tag: string): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `lifediary-acc-api-${tag}-`));
	cleanup.push(root);
	return path.join(root, "runs");
}

function makeTicket(store: Store, id: string, extra: Partial<Ticket> = {}): Ticket {
	const now = new Date().toISOString();
	const base: Ticket = {
		id,
		prompt: `任务 ${id}`,
		status: "done",
		created_at: now,
		updated_at: now,
		options: { dry: false, maxTasks: 1, workRoot: store.workRoot },
		employee: "pool",
		...extra,
	};
	fs.mkdirSync(store.ticketDir(id), { recursive: true });
	fs.writeFileSync(path.join(store.ticketDir(id), "ticket.json"), JSON.stringify(base), "utf8");
	store.saveTicket(base);
	return base;
}

function seedTicketRun(
	workRoot: string,
	parentId: string,
	options: { childStatus?: string | null } = {},
): void {
	const store = new Store(workRoot);
	try {
		makeTicket(store, parentId, { status: "done" });
		if (options.childStatus !== null) {
			makeTicket(store, `${parentId}-c`, {
				status: (options.childStatus ?? "done") as Ticket["status"],
				parentTicketId: parentId,
				groupId: parentId,
			});
		}
	} finally {
		store.close();
	}
}

function makeApp(deps: AcceptanceCheckApiDeps = {}): InstanceType<typeof Hono> {
	const app = new Hono();
	app.use("/api/v1/*", createAuthMiddleware("secret-token"));
	mountAcceptanceCheckApi(app, deps);
	return app;
}

const AUTH = { Authorization: "Bearer secret-token" };

function setFlag(value: string | undefined, orch = "true"): () => void {
	const prevFlag = process.env.ACCEPTANCE_INSPECTOR_ENABLED;
	const prevOrch = process.env.ORCHESTRATION_ENABLED;
	if (value === undefined) delete process.env.ACCEPTANCE_INSPECTOR_ENABLED;
	else process.env.ACCEPTANCE_INSPECTOR_ENABLED = value;
	process.env.ORCHESTRATION_ENABLED = orch;
	return () => {
		if (prevFlag === undefined) delete process.env.ACCEPTANCE_INSPECTOR_ENABLED;
		else process.env.ACCEPTANCE_INSPECTOR_ENABLED = prevFlag;
		if (prevOrch === undefined) delete process.env.ORCHESTRATION_ENABLED;
		else process.env.ORCHESTRATION_ENABLED = prevOrch;
	};
}

const VIEW = {
	checkedAt: "2026-12-20T00:00:00.000Z",
	trigger: "manual" as const,
	report: "参考报告正文",
	toolsUsed: 2,
	durationMs: 120,
	truncated: false,
};

test("鉴权：未带 / 错 token 一律 403 空体", async () => {
	const workRoot = tempWorkRoot("auth");
	seedTicketRun(workRoot, "P-auth");
	const restore = setFlag("true");
	try {
		const app = makeApp({ workRoot });
		const noToken = await app.request("/api/v1/tickets/P-auth/acceptance-check", { method: "POST" });
		assert.equal(noToken.status, 403);
		assert.equal(await noToken.text(), "");
		const wrong = await app.request("/api/v1/tickets/P-auth/acceptance-check", {
			method: "POST",
			headers: { Authorization: "Bearer nope" },
		});
		assert.equal(wrong.status, 403);
		assert.equal(await wrong.text(), "");
	} finally {
		restore();
	}
});

test("开关：默认关 / 显式 false / ORCHESTRATION_ENABLED=false → 404 acceptance_inspector_disabled", async () => {
	const workRoot = tempWorkRoot("flag-off");
	seedTicketRun(workRoot, "P-off");
	const app = makeApp({ workRoot });
	const cases: Array<[string | undefined, string]> = [
		[undefined, "true"],
		["false", "true"],
		["0", "true"],
		["off", "true"],
		["true", "false"],
	];
	for (const [flag, orch] of cases) {
		const restore = setFlag(flag, orch);
		try {
			const response = await app.request("/api/v1/tickets/P-off/acceptance-check", {
				method: "POST",
				headers: AUTH,
			});
			assert.equal(response.status, 404, `flag=${flag} orch=${orch}`);
			const body = (await response.json()) as { ok?: boolean; error?: string };
			assert.equal(body.ok, false);
			assert.equal(body.error, "acceptance_inspector_disabled");
		} finally {
			restore();
		}
	}
});

test("校验顺序：404 not_found / 400 not_parent_ticket / 400 children_not_terminal / 409 in_progress / 502 failure / 200 success", async () => {
	const workRoot = tempWorkRoot("flow");
	seedTicketRun(workRoot, "P-missing-child", { childStatus: null });
	seedTicketRun(workRoot, "P-running", { childStatus: "dispatching" });
	seedTicketRun(workRoot, "P-done", { childStatus: "done" });
	seedTicketRun(workRoot, "P-aborted", { childStatus: "aborted" });
	const calls: Array<{ parentId: string; trigger: string }> = [];
	let nextResult: AcceptanceRunResult = { ok: true, acceptanceCheck: VIEW };
	const app = makeApp({
		workRoot,
		run: async (options) => {
			calls.push({ parentId: options.parentId, trigger: options.trigger });
			return nextResult;
		},
	});
	const restore = setFlag("true");
	try {
		const missing = await app.request("/api/v1/tickets/unknown/acceptance-check", {
			method: "POST",
			headers: AUTH,
		});
		assert.equal(missing.status, 404);
		assert.equal(((await missing.json()) as any).error, "not_found");

		const notParent = await app.request("/api/v1/tickets/P-missing-child/acceptance-check", {
			method: "POST",
			headers: AUTH,
		});
		assert.equal(notParent.status, 400);
		assert.equal(((await notParent.json()) as any).error, "not_parent_ticket");

		const notTerminal = await app.request("/api/v1/tickets/P-running/acceptance-check", {
			method: "POST",
			headers: AUTH,
		});
		assert.equal(notTerminal.status, 400);
		assert.equal(((await notTerminal.json()) as any).error, "children_not_terminal");
		assert.equal(calls.length, 0);

		// 成功（aborted 也是终态）
		const success = await app.request("/api/v1/tickets/P-aborted/acceptance-check", {
			method: "POST",
			headers: AUTH,
		});
		assert.equal(success.status, 200);
		const successBody = (await success.json()) as any;
		assert.equal(successBody.ok, true);
		assert.deepEqual(successBody.acceptanceCheck, VIEW);
		assert.deepEqual(calls.at(-1), { parentId: "P-aborted", trigger: "manual" });

		// 失败 → 502 + reason
		nextResult = { ok: false, reason: "timeout" };
		const failure = await app.request("/api/v1/tickets/P-done/acceptance-check", {
			method: "POST",
			headers: AUTH,
		});
		assert.equal(failure.status, 502);
		assert.deepEqual(await failure.json(), {
			ok: false,
			error: "acceptance_check_failed",
			reason: "timeout",
		});

		// runner 自身返回 in_progress → 409
		nextResult = { ok: false, reason: "in_progress", conflict: true };
		const conflict = await app.request("/api/v1/tickets/P-done/acceptance-check", {
			method: "POST",
			headers: AUTH,
		});
		assert.equal(conflict.status, 409);
		assert.equal(((await conflict.json()) as any).error, "check_in_progress");
	} finally {
		restore();
	}
});

test("已有报告：200 existing:true 且不再调模型", async () => {
	const workRoot = tempWorkRoot("existing");
	seedTicketRun(workRoot, "P-existing");
	const store = new Store(workRoot);
	try {
		writeAcceptanceReport(store, "P-existing", {
			parentTicketId: "P-existing",
			trigger: "auto",
			toolsUsed: 1,
			durationMs: 99,
			report: "已存在报告",
		});
	} finally {
		store.close();
	}
	let calls = 0;
	const app = makeApp({
		workRoot,
		run: async () => {
			calls += 1;
			return { ok: true, acceptanceCheck: VIEW };
		},
	});
	const restore = setFlag("true");
	try {
		const response = await app.request("/api/v1/tickets/P-existing/acceptance-check", {
			method: "POST",
			headers: AUTH,
		});
		assert.equal(response.status, 200);
		const body = (await response.json()) as any;
		assert.equal(body.ok, true);
		assert.equal(body.existing, true);
		assert.equal(body.acceptanceCheck.report, "已存在报告");
		assert.equal(body.acceptanceCheck.trigger, "auto");
		assert.equal(calls, 0);
	} finally {
		restore();
	}
});

test("并发占位：同父票正在检查 → 409 check_in_progress", async () => {
	const workRoot = tempWorkRoot("in-progress");
	seedTicketRun(workRoot, "P-busy");
	const restore = setFlag("true");
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let started = false;
	const deps: AcceptanceRunDeps = {
		appendNotice: async () => undefined,
		createTools: () => ({ tools: [], used: () => 0, counter: { executed: 0, attempts: 0 } }),
		openSession: async (name) => ({ externalId: name, internalId: 1, conversation: {} }),
		configureSession: async () => undefined,
		streamSession: async function* () {
			started = true;
			await gate;
			yield { type: "delta", text: "检查完成" };
		},
	};
	try {
		const running = runAcceptanceCheck({
			parentId: "P-busy",
			trigger: "manual",
			workRoot,
			deps,
		});
		for (let i = 0; i < 100 && !started; i += 1) {
			await new Promise((done) => setTimeout(done, 5));
		}
		assert.equal(isAcceptanceCheckRunning("P-busy"), true);
		let stubCalls = 0;
		const app = makeApp({
			workRoot,
			run: async () => {
				stubCalls += 1;
				return { ok: true, acceptanceCheck: VIEW };
			},
		});
		const response = await app.request("/api/v1/tickets/P-busy/acceptance-check", {
			method: "POST",
			headers: AUTH,
		});
		assert.equal(response.status, 409);
		assert.equal(((await response.json()) as any).error, "check_in_progress");
		assert.equal(stubCalls, 0);
		release();
		const outcome = await running;
		assert.equal(outcome.ok, true);
		assert.equal(isAcceptanceCheckRunning("P-busy"), false);
	} finally {
		restore();
	}
});

test("详情投影：开关开且报告可读才出现 acceptanceCheck；开/关/坏 JSON 不 500；列表不带", async () => {
	const workRoot = tempWorkRoot("detail");
	seedTicketRun(workRoot, "P-detail");
	const store = new Store(workRoot);
	try {
		writeAcceptanceReport(store, "P-detail", {
			parentTicketId: "P-detail",
			trigger: "manual",
			toolsUsed: 4,
			durationMs: 250,
			truncated: false,
			report: "详情页参考报告",
		});
	} finally {
		store.close();
	}
	const app = new Hono();
	mountDelegationApi(app, { workRoot });

	const restoreOn = setFlag("true");
	try {
		const response = await app.request("/api/v1/tickets/P-detail");
		assert.equal(response.status, 200);
		const body = (await response.json()) as any;
		assert.deepEqual(body.acceptanceCheck, {
			checkedAt: body.acceptanceCheck.checkedAt,
			trigger: "manual",
			report: "详情页参考报告",
			toolsUsed: 4,
			durationMs: 250,
			truncated: false,
		});
		assert.deepEqual(Object.keys(body.acceptanceCheck).sort(), [
			"checkedAt",
			"durationMs",
			"report",
			"toolsUsed",
			"trigger",
			"truncated",
		]);
		const list = await app.request("/api/v1/tickets");
		assert.equal(list.status, 200);
		const listBody = (await list.json()) as any;
		const row = (listBody.tickets ?? []).find((item: any) => item.id === "P-detail");
		if (row) assert.equal("acceptanceCheck" in row, false);
	} finally {
		restoreOn();
	}

	const restoreOff = setFlag("false");
	try {
		const off = await app.request("/api/v1/tickets/P-detail");
		assert.equal(off.status, 200);
		const body = (await off.json()) as any;
		assert.equal("acceptanceCheck" in body, false);
	} finally {
		restoreOff();
	}

	fs.writeFileSync(path.join(workRoot, "P-detail", ACCEPTANCE_FILE), "{bad json", "utf8");
	const restoreBad = setFlag("true");
	try {
		const bad = await app.request("/api/v1/tickets/P-detail");
		assert.equal(bad.status, 200);
		const body = (await bad.json()) as any;
		assert.equal(body.ok, true);
		assert.equal("acceptanceCheck" in body, false);
	} finally {
		restoreBad();
	}
});
