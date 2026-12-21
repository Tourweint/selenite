import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { Store } from "@lifediary/chancellor/store";
import type { Ticket } from "@lifediary/chancellor/types";
import { resetStorageDbForTest } from "./storage-tables.ts";
import {
	backfillToolsFromWorkLog,
	buildTicketBill,
	buildTicketBillBrief,
	recordTaskBillEvent,
	recordTaskBillSettle,
} from "./task-bill.ts";
import { mountDelegationApi } from "./delegation-mount.ts";

/**
 * 任务账单（2026-12-20）单测：纯聚合 / 未知态与 0 分开 / 幂等 / 接口鉴权与开关。
 * 每个用例独立临时库与临时工作目录，不碰真实 `.data/`。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-task-bill-"));
let seq = 0;

function freshDb(): void {
	resetStorageDbForTest();
	process.env.LIFEDIARY_DB_PATH = join(root, `db-${++seq}.sqlite`);
}

test.after(() => {
	resetStorageDbForTest();
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeTicket(id: string, workRoot: string, extra: Partial<Ticket> = {}): Ticket {
	return {
		id,
		prompt: "账单测试",
		status: "dispatching",
		created_at: "2026-12-20T00:00:00.000Z",
		updated_at: "2026-12-20T00:00:00.000Z",
		options: { dry: true, maxTasks: 8, workRoot },
		...extra,
	};
}

test("用量/工具聚合 + 幂等：同一 event_id 重放只计一次；attempt 时长与失败点投影", () => {
	freshDb();
	const t0 = Date.parse("2026-12-20T00:00:00.000Z");
	const usage = {
		kind: "usage" as const,
		eventId: "ev-usage-1",
		at: t0 + 1000,
		input: 100,
		output: 20,
		cacheRead: 300,
		cacheWrite: 4,
	};
	recordTaskBillEvent("T-agg", usage);
	recordTaskBillEvent("T-agg", usage); // SSE 重放：应被忽略
	recordTaskBillEvent("T-agg", { ...usage, eventId: "ev-usage-2", input: 1, output: 2, cacheRead: 3, cacheWrite: 0 });
	recordTaskBillEvent("T-agg", { kind: "tool", eventId: "ev-tool-1", at: t0 + 2000, tool: "read", ok: true });
	recordTaskBillEvent("T-agg", { kind: "tool", eventId: "ev-tool-2", at: t0 + 3000, tool: "bash", ok: false });
	recordTaskBillEvent("T-agg", { kind: "tool", eventId: "ev-tool-1", at: t0 + 4000, tool: "read", ok: true });
	recordTaskBillSettle("T-agg", "done", false, t0 + 10_000);

	const ticketDir = join(root, "T-agg");
	const taskDir = join(ticketDir, "01-write");
	mkdirSync(taskDir, { recursive: true });
	writeFileSync(
		join(taskDir, "attempt-1.json"),
		JSON.stringify({ attempt: 1, class: "transient", durationMs: 1000, queueMs: 100 }),
	);
	writeFileSync(
		join(taskDir, "attempt-2.json"),
		JSON.stringify({ attempt: 2, class: "timeout", durationMs: 2000, queueMs: 200 }),
	);

	const bill = buildTicketBill({
		ticket: {
			id: "T-agg",
			status: "done",
			created_at: "2026-12-20T00:00:00.000Z",
			updated_at: "2026-12-20T00:00:05.000Z",
		},
		tasks: [{ seq: 1, slug: "write", dir: "01-write" }],
		ticketDir,
		now: new Date(t0 + 60_000),
	});
	assert.deepEqual(bill.tokens, {
		input: 101,
		output: 22,
		cacheRead: 303,
		cacheWrite: 4,
		total: 430,
	});
	assert.deepEqual(bill.tools, { calls: 2, errors: 1, source: "recorded" });
	assert.equal(bill.elapsed.elapsedMs, 10_000, "有 settle 事件时用终态时间而不是 updated_at");
	assert.equal(bill.elapsed.activeMs, 3000);
	assert.equal(bill.elapsed.queueMs, 300);
	assert.equal(bill.elapsed.attempts, 2);
	assert.deepEqual(bill.stuck.failure, {
		taskSeq: 1,
		taskSlug: "write",
		attempt: 2,
		failureClass: "timeout",
	});
	assert.equal(bill.stuck.waitingFor, "none");
	assert.equal(bill.sources.elapsed, "recorded");
	assert.equal(bill.partial, false);
	assert.equal(bill.stuck.runState, "stopped");
});

test("未知 / 0 分开：无用量=null 不是 0；usage 事件为 0 时才是 0；工具可回算标 backfilled", () => {
	freshDb();
	const empty = buildTicketBill({
		ticket: {
			id: "T-empty",
			status: "dispatching",
			created_at: "2026-12-20T00:00:00.000Z",
			waitingOn: "src/a.ts",
			lastAction: "改 a.ts",
		},
		now: new Date("2026-12-20T00:01:00.000Z"),
	});
	assert.equal(empty.tokens, null);
	assert.equal(empty.tools.calls, null);
	assert.equal(empty.tools.source, "unrecorded");
	assert.equal(empty.elapsed.elapsedMs, 60_000);
	assert.equal(empty.sources.elapsed, "estimated");
	assert.equal(empty.partial, true);
	assert.equal(empty.stuck.waitingFor, "file_lease");
	assert.equal(empty.stuck.waitingOn, "src/a.ts");

	// usage 事件是真实 0（provider 明确回报 0）：tokens 对象存在、total=0，不是 null。
	recordTaskBillEvent("T-zero", {
		kind: "usage",
		eventId: "ev-zero",
		at: Date.parse("2026-12-20T00:00:01.000Z"),
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
	});
	const zero = buildTicketBill({
		ticket: {
			id: "T-zero",
			status: "done",
			created_at: "2026-12-20T00:00:00.000Z",
			updated_at: "2026-12-20T00:00:02.000Z",
		},
		now: new Date("2026-12-20T00:05:00.000Z"),
	});
	assert.equal(zero.tokens?.total, 0);
	assert.deepEqual(zero.tools, { calls: 0, errors: 0, source: "recorded" });

	// task-work 回算：run 不重复计数、failed 计入失败数。
	const taskWorkDir = join(root, "task-work");
	mkdirSync(taskWorkDir, { recursive: true });
	writeFileSync(
		join(taskWorkDir, "T-work.jsonl"),
		[
			{ n: 1, at: "2026-12-20T00:00:00.000Z", type: "tool", id: "t1", state: "run", name: "write" },
			{ n: 2, at: "2026-12-20T00:00:01.000Z", type: "tool", id: "t1", state: "done", name: "write" },
			{ n: 3, at: "2026-12-20T00:00:02.000Z", type: "tool", id: "t2", state: "failed", name: "bash", failed: true },
			{ n: 4, at: "2026-12-20T00:00:03.000Z", type: "text", detail: "说一句" },
		]
			.map((line) => JSON.stringify(line))
			.join("\n"),
	);
	const previousWorkDir = process.env.TASK_WORK_DIR;
	process.env.TASK_WORK_DIR = taskWorkDir;
	try {
		assert.deepEqual(backfillToolsFromWorkLog("T-work"), { calls: 2, errors: 1 });
		const backfilled = buildTicketBill({
			ticket: {
				id: "T-work",
				status: "done",
				created_at: "2026-12-20T00:00:00.000Z",
				updated_at: "2026-12-20T00:00:10.000Z",
			},
			now: new Date("2026-12-20T00:05:00.000Z"),
		});
		assert.equal(backfilled.tokens, null, "外部 CLI / 老单没有用量回传：不能填 0");
		assert.deepEqual(backfilled.tools, { calls: 2, errors: 1, source: "backfilled" });
		assert.equal(backfilled.partial, true);
	} finally {
		if (previousWorkDir === undefined) delete process.env.TASK_WORK_DIR;
		else process.env.TASK_WORK_DIR = previousWorkDir;
	}

	// 续跑中：上一轮有 settle 事件也不能把墙钟冻在旧时间；在跑按当前时间估算。
	recordTaskBillSettle("T-resume", "needs_you", false, Date.parse("2026-12-20T00:00:01.000Z"));
	const resumed = buildTicketBill({
		ticket: {
			id: "T-resume",
			status: "dispatching",
			created_at: "2026-12-20T00:00:00.000Z",
			updated_at: "2026-12-20T00:00:01.000Z",
		},
		now: new Date("2026-12-20T00:01:00.000Z"),
	});
	assert.equal(resumed.elapsed.elapsedMs, 60_000);
	assert.equal(resumed.sources.elapsed, "estimated");

	// 卡在哪的结构化映射：等你 / 依赖 / 队列 / 预算。
	const baseTicket = {
		id: "T-stuck",
		created_at: "2026-12-20T00:00:00.000Z",
		updated_at: "2026-12-20T00:00:01.000Z",
	};
	assert.equal(
		buildTicketBill({ ticket: { ...baseTicket, status: "needs_you" } }).stuck.waitingFor,
		"user",
	);
	assert.equal(
		buildTicketBill({ ticket: { ...baseTicket, status: "dispatching", blockedReason: "deps" } }).stuck
			.waitingFor,
		"dependencies",
	);
	assert.equal(
		buildTicketBill({ ticket: { ...baseTicket, status: "dispatching", blockedReason: "queue" } }).stuck
			.waitingFor,
		"queue",
	);
	assert.equal(
		buildTicketBill({ ticket: { ...baseTicket, status: "dispatching", blockedReason: "budget" } }).stuck
			.waitingFor,
		"budget",
	);
});

test("接口：鉴权失败 403 空体；未知单 404；开关关 404 task_bill_disabled；列表带 brief", async () => {
	freshDb();
	const workRoot = join(root, "runs-http");
	mkdirSync(workRoot, { recursive: true });
	const store = new Store(workRoot);
	store.saveTicket(
		makeTicket("T-http", workRoot, {
			status: "needs_you",
			created_at: "2026-12-20T00:00:00.000Z",
			updated_at: "2026-12-20T00:00:30.000Z",
		}),
	);
	store.close();
	recordTaskBillSettle("T-http", "needs_you", false, Date.parse("2026-12-20T00:00:30.000Z"));

	const previousBill = process.env.TASK_BILL;
	const previousLocalSecret = process.env.AGENT_LOCAL_SECRET_PATH;
	process.env.TASK_BILL = "true";
	process.env.AGENT_LOCAL_SECRET_PATH = join(root, "local-secret");
	try {
		// 鉴权：/api/v1/* 中间件失败回 403 空体（与其它端点同一口径）。
		const { createAuthMiddleware } = await import("@lifediary/core/auth");
		const secured = new Hono();
		secured.use("/api/v1/*", createAuthMiddleware("secret-token"));
		mountDelegationApi(secured, { workRoot });
		const denied = await secured.request("/api/v1/tickets/T-http/bill");
		assert.equal(denied.status, 403);
		assert.equal(await denied.text(), "");

		const app = new Hono();
		mountDelegationApi(app, { workRoot });
		const ok = await app.request("/api/v1/tickets/T-http/bill");
		assert.equal(ok.status, 200);
		const body = (await ok.json()) as {
			ok: boolean;
			ticketId: string;
			bill: {
				ticketId: string;
				tokens: unknown;
				tools: { calls: number | null; source: string };
				stuck: { waitingFor: string; runState: string };
			};
		};
		assert.equal(body.ok, true);
		assert.equal(body.ticketId, "T-http");
		assert.equal(body.bill.ticketId, "T-http");
		assert.equal(body.bill.tokens, null);
		assert.equal(body.bill.tools.calls, null);
		assert.equal(body.bill.stuck.waitingFor, "user");
		assert.equal(body.bill.stuck.runState, "waiting");
		// 列表行带短摘要（可选字段），不泄露内部 conversationId。
		const list = (await (await app.request("/api/v1/tickets?limit=50")).json()) as {
			tickets: Array<{ id: string; brief?: { tokens: number | null; partial: boolean } }>;
		};
		const row = list.tickets.find((item) => item.id === "T-http");
		assert.ok(row?.brief, "开关开时列表行应带 brief 短摘要");
		assert.equal(row?.brief?.tokens, null);
		assert.equal(row?.brief?.partial, true);

		const missing = await app.request("/api/v1/tickets/T-none/bill");
		assert.equal(missing.status, 404);

		// 开关关：端点 404 task_bill_disabled；列表不附 brief。
		process.env.TASK_BILL = "false";
		const disabled = await app.request("/api/v1/tickets/T-http/bill");
		assert.equal(disabled.status, 404);
		assert.equal(((await disabled.json()) as { error?: string }).error, "task_bill_disabled");
		const listOff = (await (await app.request("/api/v1/tickets?limit=50")).json()) as {
			tickets: Array<{ id: string; brief?: unknown }>;
		};
		assert.equal(listOff.tickets.find((item) => item.id === "T-http")?.brief, undefined);
	} finally {
		if (previousBill === undefined) delete process.env.TASK_BILL;
		else process.env.TASK_BILL = previousBill;
		if (previousLocalSecret === undefined) delete process.env.AGENT_LOCAL_SECRET_PATH;
		else process.env.AGENT_LOCAL_SECRET_PATH = previousLocalSecret;
	}

	const brief = buildTicketBillBrief({
		ticket: {
			id: "T-http",
			status: "needs_you",
			created_at: "2026-12-20T00:00:00.000Z",
			updated_at: "2026-12-20T00:00:30.000Z",
		},
		now: new Date("2026-12-20T00:00:40.000Z"),
	});
	assert.equal(brief.elapsedMs, 30_000);
});
