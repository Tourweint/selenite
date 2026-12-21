import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { createAuthMiddleware } from "@lifediary/core/auth";
import { mountAuditApi } from "./audit-api.ts";
import { emitEvent } from "./event-log.ts";
import { getStorageDb, resetStorageDbForTest } from "./storage-tables.ts";

/**
 * 审计时间线 / 导出端点（2026-12-20 阶段 4.5）。
 * 真 Hono + 临时库 / 临时归档目录，不碰真实 .data。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-audit-api-"));
const TOKEN = "secret-token";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const DAY_MS = 24 * 60 * 60 * 1_000;
let seq = 0;

process.env.LIFEDIARY_DB_MIGRATE = "1";
process.env.EVENT_LOG = "1";
delete process.env.AUDIT_TIMELINE;

function freshEnv(): void {
	resetStorageDbForTest();
	++seq;
	process.env.LIFEDIARY_DB_PATH = join(root, `db-${seq}.sqlite`);
	process.env.STORAGE_ARCHIVE_DIR = join(root, `archive-${seq}`);
	delete process.env.AUDIT_TIMELINE;
}

function makeApp(): Hono {
	const app = new Hono();
	app.use("/api/v1/*", createAuthMiddleware(TOKEN));
	mountAuditApi(app);
	return app;
}

async function get(app: Hono, path: string, token: string | null = TOKEN) {
	const response = await app.request(path, {
		headers: token ? { authorization: `Bearer ${token}` } : {},
	});
	const text = await response.text();
	let body: any = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = null;
	}
	return { response, status: response.status, text, body };
}

test.after(() => {
	resetStorageDbForTest();
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

test("鉴权：无 token / 错 token 一律 403 空体", async () => {
	freshEnv();
	const app = makeApp();
	for (const path of [
		"/api/v1/agent/audit/timeline?from=0&to=1",
		"/api/v1/agent/audit/export?from=0&to=1",
	]) {
		const noToken = await app.request(path);
		assert.equal(noToken.status, 403);
		assert.equal(await noToken.text(), "", "403 必须空体");
		const wrong = await app.request(path, { headers: { authorization: "Bearer wrong" } });
		assert.equal(wrong.status, 403);
		assert.equal(await wrong.text(), "", "403 必须空体");
	}
});

test("开关关：AUDIT_TIMELINE=false/0/off → 两端点 404 audit_timeline_disabled", async () => {
	for (const value of ["false", "0", "OFF"]) {
		freshEnv();
		process.env.AUDIT_TIMELINE = value;
		const app = makeApp();
		for (const path of [
			"/api/v1/agent/audit/timeline?from=0&to=1",
			"/api/v1/agent/audit/export?from=0&to=1",
		]) {
			const result = await get(app, path);
			assert.equal(result.status, 404, `${value} ${path}`);
			assert.equal(result.body.error, "audit_timeline_disabled");
		}
	}
});

test("timeline：默认 24h、跨 scope 升序、scope 过滤、截断、投影无 id/scopeId", async () => {
	freshEnv();
	const base = Date.parse("2026-12-20T00:00:00.000Z");
	emitEvent({ scope: "ticket", scopeId: "T-1", kind: "created", actor: "system", data: { phase: "accepted" } });
	emitEvent({
		scope: "autonomy",
		scopeId: "P-1",
		kind: "state",
		actor: "system",
		data: { source: "goal", action: "goal_action", verb: "start", outcome: "ok" },
	});
	emitEvent({
		scope: "tool",
		scopeId: "write",
		kind: "tool_call",
		actor: "agent",
		data: { tool: "write", ok: true, auto: true },
		turnId: "turn-1",
	});
	const db = getStorageDb();
	db.prepare("UPDATE event_log SET at = ? WHERE scope = 'ticket'").run(base + 1_000);
	db.prepare("UPDATE event_log SET at = ? WHERE scope = 'autonomy'").run(base + 2_000);
	db.prepare("UPDATE event_log SET at = ? WHERE scope = 'tool'").run(base + 3_000);

	const app = makeApp();
	const from = base;
	const to = base + 5_000;
	const all = await get(app, `/api/v1/agent/audit/timeline?from=${from}&to=${to}`);
	assert.equal(all.status, 200);
	assert.equal(all.body.from, from);
	assert.equal(all.body.to, to);
	assert.equal(all.body.truncated, false);
	assert.equal(all.body.stats.writeFailures, 0);
	assert.deepEqual(all.body.events.map((event: any) => event.scope), ["ticket", "autonomy", "tool"]);
	for (const event of all.body.events as Array<Record<string, unknown>>) {
		assert.equal("id" in event, false, "不得回内部 id");
		assert.equal("scopeId" in event, false, "不得回 scopeId");
		assert.equal("scope_id" in event, false);
		assert.match(String(event.at), /^\d{4}-\d{2}-\d{2}T/);
	}
	assert.equal(all.body.events[2].turnId, "turn-1");

	// 缺省窗口 = to - 24h；缺省 to ≈ now。
	const def = await get(app, "/api/v1/agent/audit/timeline");
	assert.equal(def.status, 200);
	assert.equal(def.body.to - def.body.from, DAY_MS);
	assert.ok(Math.abs(Date.now() - def.body.to) < 5_000);

	// ISO 8601 参数也可。
	const iso = await get(
		app,
		`/api/v1/agent/audit/timeline?from=${encodeURIComponent("2026-12-20T00:00:01.500Z")}&to=${encodeURIComponent("2026-12-20T00:00:03.000Z")}`,
	);
	assert.equal(iso.status, 200);
	assert.deepEqual(iso.body.events.map((event: any) => event.scope), ["autonomy", "tool"]);

	// scope 过滤
	const onlyAutonomy = await get(app, `/api/v1/agent/audit/timeline?from=${from}&to=${to}&scope=autonomy`);
	assert.equal(onlyAutonomy.status, 200);
	assert.deepEqual(onlyAutonomy.body.events.map((event: any) => event.scope), ["autonomy"]);

	// limit 截断
	const limited = await get(app, `/api/v1/agent/audit/timeline?from=${from}&to=${to}&limit=2`);
	assert.equal(limited.status, 200);
	assert.equal(limited.body.events.length, 2);
	assert.equal(limited.body.truncated, true);
});

test("timeline：参数非法 / 未知 scope / 跨度超 31 天 → 400", async () => {
	freshEnv();
	const app = makeApp();
	const base = Date.parse("2026-12-20T00:00:00.000Z");

	const badFrom = await get(app, "/api/v1/agent/audit/timeline?from=nope");
	assert.equal(badFrom.status, 400);
	assert.equal(badFrom.body.error, "bad_request");
	const badTo = await get(app, "/api/v1/agent/audit/timeline?to=nope");
	assert.equal(badTo.status, 400);
	const reversed = await get(app, `/api/v1/agent/audit/timeline?from=${base + 10}&to=${base}`);
	assert.equal(reversed.status, 400);
	assert.equal(reversed.body.error, "bad_request");
	const badScope = await get(app, `/api/v1/agent/audit/timeline?scope=nope&from=${base}&to=${base}`);
	assert.equal(badScope.status, 400);
	assert.equal(badScope.body.error, "bad_request");
	const tooLarge = await get(
		app,
		`/api/v1/agent/audit/timeline?from=${base}&to=${base + 31 * DAY_MS + 1}`,
	);
	assert.equal(tooLarge.status, 400);
	assert.equal(tooLarge.body.error, "range_too_large");
	const exactly31 = await get(app, `/api/v1/agent/audit/timeline?from=${base}&to=${base + 31 * DAY_MS}`);
	assert.equal(exactly31.status, 200);

	process.env.EVENT_LOG = "off";
	try {
		const off = await get(app, `/api/v1/agent/audit/timeline?from=${base}&to=${base + 1_000}`);
		assert.equal(off.status, 200);
		assert.deepEqual(off.body.events, []);
		assert.equal(off.body.truncated, false);
	} finally {
		process.env.EVENT_LOG = "1";
	}
});

test("export：NDJSON 合并库内 + 归档，按 at 升序，无 id/scopeId，响应头齐全", async () => {
	freshEnv();
	const base = Date.parse("2026-12-20T00:00:00.000Z");
	emitEvent({ scope: "ticket", scopeId: "T-1", kind: "created", actor: "system", data: { phase: "accepted" } });
	emitEvent({
		scope: "autonomy",
		scopeId: "P-1",
		kind: "state",
		actor: "system",
		data: { source: "goal", action: "goal_settle", outcome: "done" },
	});
	const db = getStorageDb();
	db.prepare("UPDATE event_log SET at = ? WHERE scope = 'ticket'").run(base + 1_000);
	db.prepare("UPDATE event_log SET at = ? WHERE scope = 'autonomy'").run(base + 3_000);

	const archiveDir = process.env.STORAGE_ARCHIVE_DIR!;
	mkdirSync(archiveDir, { recursive: true });
	writeFileSync(
		join(archiveDir, "event_log-2026-12.jsonl"),
		[
			JSON.stringify({
				id: 99,
				at: new Date(base + 2_000).toISOString(),
				scope: "tool",
				scopeId: "write",
				kind: "tool_call",
				actor: "agent",
				data: { tool: "write", ok: true, auto: true },
			}),
			// 范围外行不得混入
			JSON.stringify({
				id: 100,
				at: new Date(base - 1_000).toISOString(),
				scope: "ticket",
				scopeId: "T-old",
				kind: "created",
				actor: "system",
				data: null,
			}),
		].join("\n") + "\n",
		"utf8",
	);
	writeFileSync(join(archiveDir, "notes.txt"), "ignored", "utf8");

	const app = makeApp();
	const from = base;
	const to = base + 5_000;
	const result = await get(app, `/api/v1/agent/audit/export?from=${from}&to=${to}`);
	assert.equal(result.status, 200);
	assert.match(result.response.headers.get("content-type") ?? "", /^application\/x-ndjson; charset=utf-8$/i);
	assert.equal(
		result.response.headers.get("content-disposition"),
		'attachment; filename="lifediary-audit-20261220-20261220.ndjson"',
	);
	assert.equal(result.response.headers.get("cache-control"), "no-store");

	const lines = result.text.split(/\r?\n/).filter(Boolean);
	assert.equal(lines.length, 3);
	const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
	assert.deepEqual(parsed.map((line) => line.scope), ["ticket", "tool", "autonomy"]);
	assert.deepEqual(
		parsed.map((line) => line.at),
		[base + 1_000, base + 2_000, base + 3_000].map((ms) => new Date(ms).toISOString()),
	);
	for (const line of parsed) {
		assert.equal("id" in line, false);
		assert.equal("scopeId" in line, false);
		assert.equal("scope_id" in line, false);
	}
	assert.deepEqual(parsed[1].data, { tool: "write", ok: true, auto: true });

	// 空范围：200 空体
	const empty = await get(app, `/api/v1/agent/audit/export?from=${base + 10_000}&to=${base + 20_000}`);
	assert.equal(empty.status, 200);
	assert.equal(empty.text, "");
});

test("export：缺参 / 非法 / from>to / 超 366 天 → 400", async () => {
	freshEnv();
	const app = makeApp();
	const base = Date.parse("2026-12-20T00:00:00.000Z");

	assert.equal((await get(app, "/api/v1/agent/audit/export")).status, 400);
	assert.equal((await get(app, `/api/v1/agent/audit/export?from=${base}`)).status, 400);
	const bad = await get(app, "/api/v1/agent/audit/export?from=nope&to=nope");
	assert.equal(bad.status, 400);
	assert.equal(bad.body.error, "bad_request");
	const reversed = await get(app, `/api/v1/agent/audit/export?from=${base + 1}&to=${base}`);
	assert.equal(reversed.status, 400);
	const tooLarge = await get(
		app,
		`/api/v1/agent/audit/export?from=${base}&to=${base + 366 * DAY_MS + 1}`,
	);
	assert.equal(tooLarge.status, 400);
	assert.equal(tooLarge.body.error, "range_too_large");
	const exactly366 = await get(app, `/api/v1/agent/audit/export?from=${base}&to=${base + 366 * DAY_MS}`);
	assert.equal(exactly366.status, 200);
});

test("export：坏归档行 / 读失败 → 503 audit_export_failed（不静默缺行）", async () => {
	freshEnv();
	const archiveDir = process.env.STORAGE_ARCHIVE_DIR!;
	mkdirSync(archiveDir, { recursive: true });
	writeFileSync(join(archiveDir, "event_log-2026-12.jsonl"), "{broken}\n", "utf8");
	const app = makeApp();
	const base = Date.parse("2026-12-20T00:00:00.000Z");
	const result = await get(app, `/api/v1/agent/audit/export?from=${base}&to=${base + 1_000}`);
	assert.equal(result.status, 503);
	assert.equal(result.body.error, "audit_export_failed");
});

test("export：EVENT_LOG=off 且无归档 → 200 空体；有归档仍可导出归档", async () => {
	freshEnv();
	const base = Date.parse("2026-12-20T00:00:00.000Z");
	emitEvent({ scope: "ticket", scopeId: "T-1", kind: "created", actor: "system" });
	const db = getStorageDb();
	db.prepare("UPDATE event_log SET at = ?").run(base);
	const app = makeApp();
	process.env.EVENT_LOG = "off";
	try {
		const empty = await get(app, `/api/v1/agent/audit/export?from=${base}&to=${base + 1_000}`);
		assert.equal(empty.status, 200);
		assert.equal(empty.text, "");

		const archiveDir = process.env.STORAGE_ARCHIVE_DIR!;
		mkdirSync(archiveDir, { recursive: true });
		writeFileSync(
			join(archiveDir, "event_log-2026-12.jsonl"),
			`${JSON.stringify({ id: 7, at: new Date(base + 500).toISOString(), scope: "tool", scopeId: "bash", kind: "error", actor: "system", data: { reason: "policy" } })}\n`,
			"utf8",
		);
		const archived = await get(app, `/api/v1/agent/audit/export?from=${base}&to=${base + 1_000}`);
		assert.equal(archived.status, 200);
		const lines = archived.text.split(/\r?\n/).filter(Boolean);
		assert.equal(lines.length, 1);
		assert.equal(JSON.parse(lines[0]!).scope, "tool");
	} finally {
		process.env.EVENT_LOG = "1";
	}
});

test("export：超过 200000 行上限 → 413 audit_export_too_large", async () => {
	freshEnv();
	const base = Date.parse("2026-12-20T00:00:00.000Z");
	const db = getStorageDb();
	const insert = db.prepare(
		"INSERT INTO event_log (at, scope, scope_id, kind, actor, data, turn_id) VALUES (?, 'ticket', 'T', 'created', 'system', NULL, NULL)",
	);
	db.exec("BEGIN");
	try {
		for (let index = 0; index < 200_001; index += 1) insert.run(base);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
	const app = makeApp();
	const result = await get(app, `/api/v1/agent/audit/export?from=${base}&to=${base + 1_000}`);
	assert.equal(result.status, 413);
	assert.equal(result.body.error, "audit_export_too_large");
});
