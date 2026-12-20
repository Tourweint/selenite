import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import {
	backfillGateBlocks,
	emitEvent,
	eventLogEnabled,
	EventBackfillError,
	EVENT_DATA_MAX_BYTES,
	projectAuditEvent,
	queryAuditRange,
	queryAuditRows,
	queryEvents,
	resetEventLogStatsForTest,
} from "./event-log.ts";
import { mountEventsApi } from "./events-api.ts";
import { runStorageRetention } from "./storage-retention.ts";
import { getStorageDb, resetStorageDbForTest } from "./storage-tables.ts";

/**
 * P3 事件表（2026-12-06）：写入 + 查询、消毒与截断、开关、回填、过滤与上限、
 * 回放接口投影、保留策略归档。每个用例一份临时库，不碰真实 `.data/`。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-event-log-"));
const DAY_MS = 24 * 60 * 60 * 1_000;
let seq = 0;

process.env.LIFEDIARY_DB_MIGRATE = "1";
process.env.EVENT_LOG = "1";

function freshDb(): void {
	resetStorageDbForTest();
	resetEventLogStatsForTest();
	process.env.LIFEDIARY_DB_PATH = join(root, `db-${++seq}.sqlite`);
}

function eventCount(): number {
	const row = getStorageDb().prepare("SELECT COUNT(*) AS n FROM event_log").get() as { n: number };
	return Number(row.n);
}

test.after(() => {
	resetStorageDbForTest();
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

test("写入 + 查询：按 scope/id 过滤、时间升序、返回统计", () => {
	freshDb();
	emitEvent({
		scope: "ticket",
		scopeId: "T-1",
		kind: "created",
		actor: "system",
		data: { domain: "build", phase: "accepted" },
	});
	emitEvent({
		scope: "ticket",
		scopeId: "T-1",
		kind: "state",
		actor: "system",
		data: { phase: "planned", total: 3 },
		turnId: "turn-1",
	});
	emitEvent({
		scope: "ticket",
		scopeId: "T-2",
		kind: "created",
		actor: "system",
		data: { domain: "qa" },
	});
	emitEvent({
		scope: "approval",
		scopeId: "call-1",
		kind: "approval",
		actor: "user",
		data: { decision: "rejected", tool: "write" },
	});

	const ticket = queryEvents({ scope: "ticket" });
	assert.equal(ticket.events.length, 3);
	assert.equal(ticket.stats.writeFailures, 0);

	const onlyT1 = queryEvents({ scope: "ticket", scopeId: "T-1" });
	assert.equal(onlyT1.events.length, 2);
	assert.deepEqual(onlyT1.events.map((event) => event.kind), ["created", "state"]);
	assert.equal(onlyT1.events[1]?.turnId, "turn-1");
	assert.deepEqual(onlyT1.events[1]?.data, { phase: "planned", total: 3 });

	const approvals = queryEvents({ scope: "approval", scopeId: "call-1" });
	assert.equal(approvals.events.length, 1);
	assert.equal(approvals.events[0]?.actor, "user");
	assert.deepEqual(approvals.events[0]?.data, { decision: "rejected", tool: "write" });
});

test("消毒：密钥串被 redactSecrets 替换；非对象 data 丢弃", () => {
	freshDb();
	emitEvent({
		scope: "tool",
		scopeId: "bash",
		kind: "tool_call",
		data: { note: "token=abc123secret", nested: { key: "sk-abcdefghijklmnop" } },
	});
	const result = queryEvents({ scope: "tool" });
	const data = result.events[0]?.data ?? {};
	assert.match(String(data.note), /«redacted»/);
	assert.doesNotMatch(String(data.note), /abc123secret/);
	assert.match(String((data.nested as { key: string }).key), /«redacted»/);

	// data 只允许对象：字符串不落库、不把原文带进事件。
	emitEvent({
		scope: "tool",
		scopeId: "read",
		kind: "tool_call",
		data: "plain text should be dropped" as unknown as Record<string, unknown>,
	});
	const rows = getStorageDb()
		.prepare("SELECT data FROM event_log WHERE scope_id = 'read'")
		.all() as Array<{ data: string | null }>;
	assert.equal(rows.length, 1);
	assert.equal(rows[0]?.data, null);
});

test("截断：data 超过 2KB 只留 { truncated: true, bytes }", () => {
	freshDb();
	emitEvent({
		scope: "memory",
		scopeId: "mem-1",
		kind: "memory_write",
		data: { payload: "中".repeat(EVENT_DATA_MAX_BYTES * 2) },
	});
	const row = getStorageDb()
		.prepare("SELECT data FROM event_log WHERE scope_id = 'mem-1'")
		.get() as { data: string };
	assert.ok(Buffer.byteLength(row.data, "utf8") <= EVENT_DATA_MAX_BYTES);
	const parsed = JSON.parse(row.data) as { truncated?: boolean; bytes?: number };
	assert.equal(parsed.truncated, true);
	assert.ok((parsed.bytes ?? 0) > EVENT_DATA_MAX_BYTES);
	const result = queryEvents({ scope: "memory", scopeId: "mem-1" });
	assert.equal(result.events[0]?.data?.truncated, true);
});

test("开关：EVENT_LOG=off 时 emit 空操作、query 空列表；大小写不敏感", () => {
	freshDb();
	process.env.EVENT_LOG = "OFF";
	try {
		assert.equal(eventLogEnabled(), false);
		emitEvent({ scope: "ticket", scopeId: "T-off", kind: "created" });
		assert.equal(eventCount(), 0);
		const result = queryEvents({ scope: "ticket" });
		assert.deepEqual(result.events, []);
	} finally {
		process.env.EVENT_LOG = "1";
	}
	assert.equal(eventLogEnabled(), true);
});

test("回填 gate-blocks：按行导入、条数核对、成功后改名 .migrated.bak", () => {
	freshDb();
	const file = join(root, "gate-blocks.jsonl");
	const lines = [
		{ at: "2026-12-01T00:00:00.000Z", conversationId: 12, tool: "write", reason: "policy", source: "readonly" },
		{ at: "2026-12-01T00:00:01.000Z", conversationId: 12, tool: "bash", reason: "approval", source: "approval" },
		{ at: "2026-12-01T00:00:02.000Z", conversationId: 13, tool: "edit", reason: "path", source: "path-guard" },
	];
	writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");

	assert.equal(backfillGateBlocks(file), 3);
	assert.equal(existsSync(file), false);
	assert.equal(existsSync(`${file}.migrated.bak`), true);
	assert.equal(eventCount(), 3);

	const result = queryEvents({ scope: "tool" });
	assert.deepEqual(
		result.events.map((event) => [event.scopeId, event.kind]),
		[
			["write", "error"],
			["bash", "approval"],
			["edit", "error"],
		],
	);
	assert.deepEqual(result.events[0]?.data, { reason: "policy", source: "readonly" });
	// 旧审计里的内部会话 id 不落新表。
	assert.equal(JSON.stringify(result.events).includes("conversationId"), false);
});

test("回填条数不一致：抛错、旧文件保持原名、一行不导入", () => {
	freshDb();
	const file = join(root, "gate-blocks-bad.jsonl");
	writeFileSync(
		file,
		`${JSON.stringify({ at: "2026-12-01T00:00:00.000Z", tool: "write", reason: "policy", source: "x" })}\n` +
			`{"at":"2026-12-01T00:00:01.000Z","reason":"policy"}\n`,
		"utf8",
	);
	assert.throws(() => backfillGateBlocks(file), EventBackfillError);
	assert.equal(existsSync(file), true, "条数不一致时旧文件不得改名");
	assert.equal(existsSync(`${file}.migrated.bak`), false);
	assert.equal(eventCount(), 0);
});

test("query：since 过滤、limit 上限与截断", () => {
	freshDb();
	emitEvent({ scope: "turn", scopeId: "turn-a", kind: "state", data: { round: 1 } });
	emitEvent({ scope: "turn", scopeId: "turn-b", kind: "state", data: { round: 2 } });
	emitEvent({ scope: "turn", scopeId: "turn-c", kind: "state", data: { round: 3 } });

	const all = queryEvents({ scope: "turn" });
	assert.equal(all.events.length, 3);
	assert.deepEqual(all.events.map((event) => event.scopeId), ["turn-a", "turn-b", "turn-c"]);

	assert.equal(queryEvents({ scope: "turn", limit: 2 }).events.length, 2);
	// 超过上限按 1000 截，不是报错；这里只有 3 条，结果仍是 3。
	assert.equal(queryEvents({ scope: "turn", limit: 99_999 }).events.length, 3);

	const future = Date.now() + 60_000;
	assert.equal(queryEvents({ scope: "turn", since: future }).events.length, 0);
	assert.equal(queryEvents({ scope: "turn", since: 0 }).events.length, 3);
});

test("回放接口：造 3 条 → 按 scope 查回 3 条，且不泄露内部字段", async () => {
	freshDb();
	emitEvent({ scope: "ticket", scopeId: "T-api", kind: "created", actor: "system", data: { phase: "accepted" } });
	emitEvent({ scope: "ticket", scopeId: "T-api", kind: "state", actor: "system", data: { done: 1, total: 3 } });
	emitEvent({ scope: "ticket", scopeId: "T-api", kind: "settled", actor: "system", data: { status: "done" } });

	const app = new Hono();
	mountEventsApi(app);
	const response = await app.request("/api/v1/agent/events?scope=ticket&id=T-api");
	assert.equal(response.status, 200);
	const body = (await response.json()) as {
		events: Array<Record<string, unknown>>;
		stats: { writeFailures: number };
	};
	assert.equal(body.events.length, 3);
	assert.equal(body.stats.writeFailures, 0);
	assert.deepEqual(body.events.map((event) => event.kind), ["created", "state", "settled"]);
	for (const event of body.events) {
		assert.equal("id" in event, false, "不得下发内部自增 id");
		assert.equal("scopeId" in event, false, "不得下发 scope_id");
		assert.match(String(event.at), /^\d{4}-\d{2}-\d{2}T/);
	}

	// 缺 scope → 400；开关关 → 200 + 空列表（不是 404）。
	assert.equal((await app.request("/api/v1/agent/events")).status, 400);
	process.env.EVENT_LOG = "off";
	try {
		const off = await app.request("/api/v1/agent/events?scope=ticket");
		assert.equal(off.status, 200);
		assert.deepEqual(((await off.json()) as { events: unknown[] }).events, []);
	} finally {
		process.env.EVENT_LOG = "1";
	}
});

test("保留策略：event_log 超 30 天归档后删除，新的保留", () => {
	freshDb();
	const now = new Date("2026-12-06T12:00:00.000Z");
	const old = now.getTime() - 40 * DAY_MS;
	const fresh = now.getTime() - DAY_MS;
	emitEvent({ scope: "ticket", scopeId: "old-ticket", kind: "created", data: { phase: "accepted" } });
	emitEvent({ scope: "ticket", scopeId: "new-ticket", kind: "created", data: { phase: "accepted" } });
	const db = getStorageDb();
	db.prepare("UPDATE event_log SET at = ? WHERE scope_id = 'old-ticket'").run(old);
	db.prepare("UPDATE event_log SET at = ? WHERE scope_id = 'new-ticket'").run(fresh);

	const archiveDir = join(root, "archive");
	const result = runStorageRetention({ now, archiveDir, env: process.env });
	assert.equal(result.ran, true);
	assert.equal(result.eventArchived, 1);
	assert.equal(result.eventDeleted, 1);
	assert.equal(
		result.eventArchiveFile,
		join(archiveDir, `event_log-${now.toISOString().slice(0, 7)}.jsonl`),
	);
	assert.ok(result.eventArchiveFile && existsSync(result.eventArchiveFile));
	const archived = readFileSync(result.eventArchiveFile!, "utf8")
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { scopeId: string; kind: string });
	assert.equal(archived.length, 1);
	assert.equal(archived[0]?.scopeId, "old-ticket");
	assert.equal(archived[0]?.kind, "created");
	assert.equal(
		(getStorageDb().prepare("SELECT scope_id FROM event_log").get() as { scope_id: string }).scope_id,
		"new-ticket",
	);
});

test("autonomy scope + 审计范围查询：跨 scope、含边界、升序、scope 过滤、截断、投影无内部字段", () => {
	freshDb();
	const base = Date.parse("2026-12-20T00:00:00.000Z");
	emitEvent({
		scope: "ticket",
		scopeId: "T-1",
		kind: "created",
		actor: "system",
		data: { phase: "accepted" },
	});
	emitEvent({
		scope: "autonomy",
		scopeId: "P-1",
		kind: "state",
		actor: "system",
		data: { source: "goal", action: "goal_settle", outcome: "continue" },
	});
	emitEvent({
		scope: "tool",
		scopeId: "write",
		kind: "tool_call",
		actor: "agent",
		data: { tool: "write", ok: true, auto: true },
		turnId: "turn-9",
	});
	const db = getStorageDb();
	db.prepare("UPDATE event_log SET at = ? WHERE scope = 'ticket'").run(base);
	db.prepare("UPDATE event_log SET at = ? WHERE scope = 'autonomy'").run(base + 1_000);
	db.prepare("UPDATE event_log SET at = ? WHERE scope = 'tool'").run(base + 2_000);

	const autonomy = queryEvents({ scope: "autonomy" });
	assert.equal(autonomy.events.length, 1);
	assert.equal(autonomy.events[0]?.scopeId, "P-1");

	const all = queryAuditRange({ from: base, to: base + 2_000 });
	assert.equal(all.events.length, 3, "含 [from, to] 两端边界");
	assert.deepEqual(all.events.map((event) => event.scope), ["ticket", "autonomy", "tool"]);
	assert.equal(all.truncated, false);
	assert.equal(all.stats.writeFailures, 0);

	const narrow = queryAuditRange({ from: base + 1, to: base + 1_999 });
	assert.deepEqual(narrow.events.map((event) => event.scope), ["autonomy"]);

	const onlyTool = queryAuditRange({ from: base, to: base + 2_000, scope: "tool" });
	assert.equal(onlyTool.events.length, 1);
	assert.equal(onlyTool.events[0]?.scopeId, "write");

	const limited = queryAuditRange({ from: base, to: base + 2_000, limit: 2 });
	assert.equal(limited.events.length, 2);
	assert.equal(limited.truncated, true);
	// 非法 limit（0）回落默认 200，不截断。
	assert.equal(queryAuditRange({ from: base, to: base + 2_000, limit: 0 }).truncated, false);

	const raw = queryAuditRows({ from: base, to: base + 2_000, limit: 10 });
	assert.equal(raw.length, 3);
	const projected = projectAuditEvent(onlyTool.events[0]!);
	assert.equal("id" in projected, false);
	assert.equal("scopeId" in projected, false);
	assert.equal(projected.at, new Date(base + 2_000).toISOString());
	assert.equal(projected.turnId, "turn-9");
	assert.equal(JSON.stringify(projected).includes("scope_id"), false);
	assert.equal(JSON.stringify(projected).includes("scopeId"), false);

	// EVENT_LOG=off：范围查询回空 + truncated false。
	process.env.EVENT_LOG = "off";
	try {
		const off = queryAuditRange({ from: base, to: base + 2_000 });
		assert.deepEqual(off.events, []);
		assert.equal(off.truncated, false);
	} finally {
		process.env.EVENT_LOG = "1";
	}
});
