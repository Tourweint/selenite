import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import { Hono } from "hono";
import { createAuthMiddleware } from "@lifediary/core/auth";
import { mountExecutionChecksApi } from "./execution-checks-api.ts";
import { resetStorageDbForTest } from "./storage-tables.ts";
import {
	recordCheckResult,
	saveSubjectChecks,
	startVerification,
	updateVerification,
} from "./execution-checks-store.ts";

const root = mkdtempSync(join(tmpdir(), "lifediary-exec-api-"));
process.env.LIFEDIARY_DB_PATH = join(root, "lifediary.sqlite");
process.env.AGENT_TOKEN = "";
process.env.EVENT_LOG = "false";

after(() => {
	resetStorageDbForTest();
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeApp(): InstanceType<typeof Hono> {
	const app = new Hono();
	app.use("/api/v1/*", createAuthMiddleware("secret-token"));
	mountExecutionChecksApi(app);
	return app;
}

const TICKET_ID = "t-20261220-120000-abcd";
const GOAL_ID = "11111111-1111-4111-8111-111111111111";

test("端点：无/错 token → 403 空体；开关关 → 404 execution_checks_disabled", async () => {
	const app = makeApp();
	const prev = process.env.EXECUTION_CHECKS;
	try {
		process.env.EXECUTION_CHECKS = "true";
		const noToken = await app.request(
			`/api/v1/agent/execution-checks?subject=ticket&id=${TICKET_ID}`,
		);
		assert.equal(noToken.status, 403);
		assert.equal(await noToken.text(), "");
		const wrong = await app.request(
			`/api/v1/agent/execution-checks?subject=ticket&id=${TICKET_ID}`,
			{ headers: { Authorization: "Bearer nope" } },
		);
		assert.equal(wrong.status, 403);
		assert.equal(await wrong.text(), "");

		process.env.EXECUTION_CHECKS = "false";
		const off = await app.request(
			`/api/v1/agent/execution-checks?subject=ticket&id=${TICKET_ID}`,
			{ headers: { Authorization: "Bearer secret-token" } },
		);
		assert.equal(off.status, 404);
		assert.equal(((await off.json()) as any).error, "execution_checks_disabled");
	} finally {
		if (prev === undefined) delete process.env.EXECUTION_CHECKS;
		else process.env.EXECUTION_CHECKS = prev;
	}
});

test("端点：非法 subject/id → 400；200 只回 CheckEvidenceLine 投影（无 stdout/stderr / 无内部 id）", async () => {
	const app = makeApp();
	const prev = process.env.EXECUTION_CHECKS;
	process.env.EXECUTION_CHECKS = "true";
	try {
		const auth = { headers: { Authorization: "Bearer secret-token" } };
		for (const query of [
			"subject=bogus&id=x",
			`subject=ticket&id=not-a-valid-id`,
			"subject=goal&id=not-uuid",
			`subject=ticket`,
		]) {
			const res = await app.request(`/api/v1/agent/execution-checks?${query}`, auth);
			assert.equal(res.status, 400, query);
		}

		saveSubjectChecks("ticket", TICKET_ID, [
			{ check: { kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }, taskSeq: 1 },
			{ check: { kind: "cmd", key: "tests", argv: ["pnpm", "test"], timeoutMs: 5000 } },
		]);
		const vid = startVerification("ticket", TICKET_ID, 1, "settle", 1000)!;
		recordCheckResult({
			verificationId: vid,
			checkKey: "tests",
			kind: "cmd",
			command: "pnpm test",
			status: "failed",
			exitCode: 1,
			timeoutMs: 5000,
			durationMs: 42,
			stdoutBytes: 9,
			stderrBytes: 4,
			summary: "status=failed; exit=1; timeoutMs=5000; durationMs=42; stdoutBytes=9; stderrBytes=4",
			at: 1500,
		});
		updateVerification(vid, {
			status: "failed",
			reworkScheduled: false,
			stopReason: "max_attempts",
			finishedAt: 1600,
		});

		const res = await app.request(
			`/api/v1/agent/execution-checks?subject=ticket&id=${TICKET_ID}`,
			auth,
		);
		assert.equal(res.status, 200);
		const body = (await res.json()) as any;
		assert.equal(body.ok, true);
		assert.equal(body.subject, "ticket");
		assert.equal(body.checks.length, 2);
		assert.equal(body.checks[0].kind, "assert");
		assert.equal(body.checks[1].kind, "cmd");
		assert.equal(body.verifications.length, 1);
		const v = body.verifications[0];
		assert.equal(v.attempt, 1);
		assert.equal(v.trigger, "settle");
		assert.equal(v.status, "failed");
		assert.equal(v.reworkScheduled, false);
		assert.equal(v.stopReason, "max_attempts");
		assert.equal(v.results.length, 1);
		const line = v.results[0];
		assert.deepEqual(Object.keys(line).sort(), [
			"at",
			"attempt",
			"checkKey",
			"command",
			"durationMs",
			"exitCode",
			"kind",
			"status",
			"stderrBytes",
			"stdoutBytes",
			"summary",
			"timeoutMs",
			"trigger",
			"verificationId",
		]);
		assert.equal(line.verificationId, vid);
		const serialized = JSON.stringify(body);
		assert.ok(!serialized.includes("stdout\""));
		assert.ok(!serialized.includes("stderr\""));
		// 目标主体也可查（uuid），没配置检查时为旧空形状
		const goalRes = await app.request(
			`/api/v1/agent/execution-checks?subject=goal&id=${GOAL_ID}`,
			auth,
		);
		assert.equal(goalRes.status, 200);
		assert.deepEqual(await goalRes.json(), {
			ok: true,
			subject: "goal",
			checks: [],
			verifications: [],
		});
	} finally {
		if (prev === undefined) delete process.env.EXECUTION_CHECKS;
		else process.env.EXECUTION_CHECKS = prev;
	}
});
