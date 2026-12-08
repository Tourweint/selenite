import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	appendReminderRun,
	appendTimelineRow,
	backfillReminderRuns,
	backfillTimeline,
	backfillToolUsage,
	backfillWakePending,
	bumpToolUsage,
	deleteWakePending,
	getStorageDb,
	listReminderRuns,
	listTimelineByTurn,
	listToolUsage,
	listWakePending,
	noteToolLoad,
	resetStorageDbForTest,
	saveWakePending,
	storageTablesEnabled,
} from "./storage-tables.ts";
import { readToolUsage, recordToolUse } from "./tool-usage.ts";
import { readTurnTimeline, recordTimelineEvent } from "@lifediary/agent/turn-timeline.ts";
import { listReminderRuns as listModuleReminderRuns, recordReminderRun } from "./reminder-runs.ts";

/**
 * P1 四张本地表（2026-12-06）：读写、消毒、回填、开关回退。
 * 每个用例一份临时库，不碰真实 `.data/`。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-storage-tables-"));
process.env.LIFEDIARY_DB_MIGRATE = "1";
process.env.STORAGE_SQLITE_TABLES = "1";
let seq = 0;

function freshDb(): string {
	resetStorageDbForTest();
	const path = join(root, `db-${++seq}.sqlite`);
	process.env.LIFEDIARY_DB_PATH = path;
	return path;
}

function tempFile(name: string, content: string): string {
	const path = join(root, `file-${++seq}-${name}`);
	writeFileSync(path, content, "utf8");
	return path;
}

function count(table: "wake_pending" | "tool_usage" | "reminder_runs" | "turn_timeline"): number {
	const row = getStorageDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
	return Number(row.n);
}

test.after(() => {
	resetStorageDbForTest();
	rmSync(root, { recursive: true, force: true });
});

test("wake_pending：整表替换、按会话分组、会话目标还原、按会话删除", () => {
	freshDb();
	saveWakePending([
		{
			conversationId: 7,
			envelopes: [
				{
					source: "delegation",
					targetPartnerId: "",
					targetConversationId: 7,
					payload: { ticketId: "t1", domain: "前端", phase: "done", text: "汇报一" },
				},
			],
		},
		{
			conversationId: 8,
			envelopes: [
				{
					source: "bgjob",
					targetPartnerId: "partner-1",
					payload: {
						jobId: "job-1",
						commandSummary: "npm test",
						status: "done",
						exitCode: 0,
						tail: "ok",
					},
				},
				{
					source: "agent-message",
					targetPartnerId: "partner-1",
					payload: {
						fromPartnerId: "partner-2",
						fromName: "信使",
						fromDomain: null,
						text: "对一下口径",
					},
				},
			],
		},
	]);
	const rows = listWakePending();
	assert.equal(rows.length, 2, "两个会话各一组");
	assert.equal(rows[0].conversationId, 7);
	assert.equal(rows[0].envelopes.length, 1);
	const sessionEnvelope = rows[0].envelopes[0] as Record<string, unknown>;
	assert.equal(sessionEnvelope.source, "delegation");
	assert.equal(sessionEnvelope.targetConversationId, 7, "空 targetPartnerId = 会话信封，读回补会话目标");
	assert.equal(rows[1].conversationId, 8);
	assert.equal(rows[1].envelopes.length, 2);
	const bgEnvelope = rows[1].envelopes[0] as Record<string, unknown>;
	assert.equal("targetConversationId" in bgEnvelope, false, "canonical 信封不补会话目标");

	// 整表替换：旧行全删，空列表 = 整表清空。
	saveWakePending([{ conversationId: 9, envelopes: [] }]);
	assert.deepEqual(listWakePending(), []);
	assert.equal(count("wake_pending"), 0);

	saveWakePending([
		{
			conversationId: 7,
			envelopes: [
				{
					source: "delegation",
					targetPartnerId: "",
					targetConversationId: 7,
					payload: { ticketId: "t1", domain: "", phase: "done", text: "x" },
				},
			],
		},
		{
			conversationId: 9,
			envelopes: [
				{
					source: "delegation",
					targetPartnerId: "partner-2",
					payload: { ticketId: "t2", domain: "", phase: "done", text: "y" },
				},
			],
		},
	]);
	deleteWakePending(7);
	assert.deepEqual(
		listWakePending().map((entry) => entry.conversationId),
		[9],
		"按会话键删除只删该会话的全部待唤醒",
	);
});

test("wake_pending：queue_key 与 target_conversation_id 分离，按 queue_key 分组/删除", () => {
	freshDb();
	saveWakePending([
		{
			conversationId: 10,
			envelopes: [
				{
					source: "bgjob",
					targetPartnerId: "",
					targetConversationId: 11,
					payload: { jobId: "job-10", commandSummary: "cmd", status: "done", exitCode: 0, tail: "t" },
				},
				{
					source: "delegation",
					targetPartnerId: "partner-1",
					payload: { ticketId: "canonical", domain: "", phase: "done", text: "canonical 路由" },
				},
			],
		},
		{
			conversationId: 20,
			envelopes: [
				{
					source: "bgjob",
					targetPartnerId: "",
					targetConversationId: 20,
					payload: { jobId: "job-20", commandSummary: "cmd", status: "done", exitCode: 0, tail: "t" },
				},
			],
		},
	]);
	const rows = listWakePending();
	assert.deepEqual(
		rows.map((entry) => entry.conversationId),
		[10, 20],
		"按 queue_key 分组",
	);
	const bucket10 = rows[0]!.envelopes as Array<Record<string, unknown>>;
	assert.equal(bucket10.length, 2);
	assert.equal(bucket10[0]!.targetConversationId, 11, "会话信封保留自己的目标会话");
	assert.equal("targetConversationId" in bucket10[1]!, false, "canonical 信封读回仍无目标会话");

	// 直查列：queue_key 与 target_conversation_id 是两个含义，不互相覆盖。
	const columns = getStorageDb()
		.prepare(
			"SELECT queue_key, target_conversation_id, target_partner_id FROM wake_pending WHERE source = 'bgjob' ORDER BY rowid",
		)
		.all() as Array<{ queue_key: number; target_conversation_id: number | null; target_partner_id: string | null }>;
	assert.deepEqual(
		columns.map((row) => [row.queue_key, row.target_conversation_id, row.target_partner_id]),
		[
			[10, 11, ""],
			[20, 20, ""],
		],
	);

	deleteWakePending(10);
	assert.deepEqual(
		listWakePending().map((entry) => entry.conversationId),
		[20],
		"按 queue_key 删除只删该桶",
	);
});

test("tool_usage：执行 count/err、加载 loads、lastUsedAt 跟随", () => {
	freshDb();
	const t1 = new Date("2026-12-01T00:00:00.000Z");
	bumpToolUsage("bash", { ok: true }, t1);
	bumpToolUsage("bash", { ok: false }, new Date("2026-12-02T00:00:00.000Z"));
	noteToolLoad("bash");
	noteToolLoad("bash");
	const usage = listToolUsage();
	assert.equal(usage["bash"]?.count, 2);
	assert.equal(usage["bash"]?.err, 1);
	assert.equal(usage["bash"]?.loads, 2);
	assert.equal(usage["bash"]?.lastUsedAt, "2026-12-02T00:00:00.000Z");
	assert.equal(usage["missing"], undefined);
});

test("reminder_runs：按提醒归组、新的在前、全局上限 500", () => {
	freshDb();
	const base = (id: string, reminderId: string, at: number, conversationId: string | null = null) => ({
		id,
		reminderId,
		partnerId: null,
		conversationId,
		trigger: "scheduled" as const,
		status: "success" as const,
		at,
		endedAt: new Date(at).toISOString(),
		summary: `第 ${at} 轮`,
	});
	appendReminderRun(base("r1", "a", 1000));
	appendReminderRun(base("r2", "b", 2000));
	appendReminderRun(base("r3", "a", 3000, "partner-chief"));
	assert.deepEqual(
		listReminderRuns("a").map((run) => run.id),
		["r3", "r1"],
		"新的在前",
	);
	assert.equal(listReminderRuns("a")[0]?.conversationId, "partner-chief", "落点按对外会话 id 存取");
	assert.equal(listReminderRuns("a")[1]?.conversationId, null, "未给落点存 null");
	assert.equal(listReminderRuns(undefined, 10).length, 3, "省略 reminderId = 全局");

	for (let index = 0; index < 505; index += 1) {
		appendReminderRun(base(`cap-${index}`, "cap", index));
	}
	assert.equal(count("reminder_runs"), 500, "超出删最旧，全局最多 500 条");
	assert.equal(listReminderRuns("cap", 100).length, 100);
});

test("turn_timeline：按单号读、顺序稳定、未登记字段丢弃", () => {
	freshDb();
	const turnId = "turn-1";
	appendTimelineRow({ at: "2026-12-01T00:00:00.000Z", turnId, kind: "start", conversationId: 5 });
	appendTimelineRow({ at: "2026-12-01T00:00:01.000Z", turnId, kind: "tool", name: "bash", ok: true, ms: 12 });
	appendTimelineRow({ at: "2026-12-01T00:00:02.000Z", turnId, kind: "done", ms: 900, chars: 88 });
	appendTimelineRow({ at: "2026-12-01T00:00:03.000Z", turnId: "turn-2", kind: "start" });
	const rows = listTimelineByTurn(turnId);
	assert.deepEqual(
		rows.map((row) => row.kind),
		["start", "tool", "done"],
	);
	assert.equal(rows[1]?.name, "bash");
	assert.equal(rows[1]?.ok, true);
	assert.equal(rows[2]?.ms, 900);
	assert.equal(rows[2]?.chars, 88);
	assert.equal(listTimelineByTurn("turn-2").length, 1);
	assert.equal(listTimelineByTurn("turn-missing").length, 0);
});

test("消毒：未知字段丢弃、字符串截断、数值取整", () => {
	freshDb();
	saveWakePending([
		{
			conversationId: 1,
			envelopes: [
				{
					source: "delegation",
					targetPartnerId: "p",
					payload: {
						ticketId: "t",
						domain: "d",
						phase: "done",
						text: "x".repeat(5_000),
						evil: "应该被丢掉",
					},
					unknownTop: true,
				},
			],
		},
	]);
	const wakePayload = ((listWakePending()[0]?.envelopes[0] as Record<string, unknown>).payload ?? {}) as Record<
		string,
		unknown
	>;
	assert.equal(String(wakePayload.text).length, 4_000, "正文截到 4000");
	assert.equal("evil" in wakePayload, false, "载荷未知字段丢弃");

	bumpToolUsage("t".repeat(200), { ok: true });
	const toolName = Object.keys(listToolUsage())[0]!;
	assert.equal(toolName.length, 120, "工具名截到 120");

	appendReminderRun({
		id: "r",
		reminderId: "m",
		partnerId: null,
		conversationId: null,
		trigger: "manual",
		status: "failed",
		at: 1,
		endedAt: new Date(1).toISOString(),
		summary: "长".repeat(500),
	});
	const run = listReminderRuns("m")[0];
	assert.equal(run?.summary?.length, 200, "摘要截到 200");

	appendTimelineRow({
		at: "2026-12-01T00:00:00.000Z",
		turnId: "turn-x",
		kind: "tool",
		name: "n".repeat(200),
		count: 1.9,
		evil: "drop",
	} as never);
	const row = listTimelineByTurn("turn-x")[0];
	assert.equal(row?.name?.length, 80, "时间线名字截到 80");
	assert.equal(row?.count, 1, "计数取整");
	assert.equal("evil" in (row ?? {}), false, "时间线未知字段丢弃");
});

test("回填 wake：新旧两种形状都导入，成功后改名 .migrated.bak 且幂等", () => {
	freshDb();
	const file = tempFile(
		"wake-pending.json",
		JSON.stringify({
			version: 2,
			entries: [
				{
					conversationId: 5,
					envelopes: [
						{
							source: "delegation",
							targetPartnerId: "partner-1",
							payload: { ticketId: "new", domain: "前端", phase: "done", text: "新形状" },
						},
					],
				},
				{
					conversationId: 6,
					reports: [{ ticketId: "legacy", domain: "后端", phase: "done", text: "旧形状" }],
				},
			],
		}),
	);
	assert.equal(backfillWakePending(file), 2);
	assert.equal(existsSync(file), false, "旧文件已改名");
	assert.equal(existsSync(`${file}.migrated.bak`), true, "留证据");
	const rows = listWakePending();
	assert.equal(rows.length, 2);
	const canonical = rows.find((entry) => entry.conversationId === 5)?.envelopes[0] as Record<string, unknown>;
	assert.equal(canonical.targetPartnerId, "partner-1");
	assert.equal("targetConversationId" in canonical, false, "canonical 信封回填后仍走 canonical 路由");
	const legacy = rows.find((entry) => entry.conversationId === 6)?.envelopes[0] as Record<string, unknown>;
	assert.equal(legacy.source, "delegation");
	assert.equal("targetConversationId" in legacy, false, "旧 reports 不带目标会话（保持老路由）");
	assert.equal(
		(legacy.payload as Record<string, unknown>).ticketId,
		"legacy",
		"旧汇报载荷保留",
	);
	const legacyColumns = getStorageDb()
		.prepare(
			"SELECT queue_key, target_conversation_id, target_partner_id FROM wake_pending WHERE queue_key = 6",
		)
		.get() as { queue_key: number; target_conversation_id: number | null; target_partner_id: string | null };
	assert.equal(legacyColumns.queue_key, 6);
	assert.equal(legacyColumns.target_conversation_id, null);
	assert.equal(legacyColumns.target_partner_id, "");

	// 幂等：表非空时再给一份旧文件也不导入、不改名。
	const second = tempFile("wake-pending-2.json", JSON.stringify({ version: 2, entries: [] }));
	assert.equal(backfillWakePending(second), 0);
	assert.equal(existsSync(second), true, "表非空不改名");
	assert.equal(count("wake_pending"), 2);
});

test("回填条数不一致：事务回滚、旧文件不删不改名", () => {
	freshDb();
	const file = tempFile(
		"wake-bad.json",
		JSON.stringify({
			version: 2,
			entries: [
				{
					conversationId: 1,
					envelopes: [
						{ source: "unknown", targetPartnerId: "p", payload: { ticketId: "t", text: "x" } },
					],
				},
			],
		}),
	);
	assert.throws(() => backfillWakePending(file), /回填条数不一致/);
	assert.equal(existsSync(file), true, "旧文件保持原名");
	assert.equal(existsSync(`${file}.migrated.bak`), false, "没有改名");
	assert.equal(count("wake_pending"), 0, "事务回滚，表仍为空");
});

test("回填 tool_usage：计数逐项导入；坏条目导致不一致时旧文件保留", () => {
	freshDb();
	const file = tempFile(
		"tool-usage.json",
		JSON.stringify({
			usage: {
				bash: { count: 2, err: 1, loads: 0, lastUsedAt: "2026-12-01T00:00:00.000Z" },
				read: { count: 5, err: 0, loads: 2, lastUsedAt: null },
			},
		}),
	);
	assert.equal(backfillToolUsage(file), 2);
	assert.equal(existsSync(`${file}.migrated.bak`), true);
	assert.equal(listToolUsage()["bash"]?.count, 2);
	assert.equal(listToolUsage()["read"]?.loads, 2);

	freshDb();
	const bad = tempFile(
		"tool-usage-bad.json",
		JSON.stringify({ usage: { good: { count: 1 }, broken: { count: "x" } } }),
	);
	assert.throws(() => backfillToolUsage(bad), /回填条数不一致/);
	assert.equal(existsSync(bad), true, "不一致时不删不改名");
});

test("回填 reminder_runs：旧记录导入并保留 500 上限；条数不一致回滚", () => {
	freshDb();
	const runs = Array.from({ length: 3 }, (_, index) => ({
		id: `old-${index}`,
		reminderId: "m",
		partnerId: null,
		trigger: index === 0 ? "scheduled" : "manual",
		status: index === 2 ? "failed" : "success",
		at: index * 1000,
		endedAt: new Date(index * 1000).toISOString(),
		summary: `第 ${index} 轮`,
	}));
	const file = tempFile("reminder-runs.json", JSON.stringify({ version: 1, runs }));
	assert.equal(backfillReminderRuns(file), 3);
	assert.equal(existsSync(`${file}.migrated.bak`), true);
	assert.deepEqual(
		listReminderRuns("m").map((run) => run.id),
		["old-2", "old-1", "old-0"],
		"新的在前",
	);
	assert.equal(listReminderRuns("m")[0]?.conversationId, null, "旧记录缺落点字段回填为 null");

	freshDb();
	const bad = tempFile(
		"reminder-runs-bad.json",
		JSON.stringify({
			version: 1,
			runs: [
				{ ...runs[0]!, id: "ok" },
				{ ...runs[1]!, id: "bad", trigger: "sometimes" },
			],
		}),
	);
	assert.throws(() => backfillReminderRuns(bad), /回填条数不一致/);
	assert.equal(existsSync(bad), true);
});

test("回填 turn_timeline：坏 JSON 行跳过、坏枚举行算条数不一致", () => {
	freshDb();
	const file = tempFile(
		"turn-timeline.jsonl",
		[
			JSON.stringify({ n: 1, at: "2026-12-01T00:00:00.000Z", turnId: "t", kind: "start", conversationId: 5 }),
			"not json",
			JSON.stringify({ n: 2, at: "2026-12-01T00:00:01.000Z", turnId: "t", kind: "tool", name: "bash" }),
		].join("\n"),
	);
	assert.equal(backfillTimeline(file), 2, "坏 JSON 行按旧读路径跳过");
	assert.equal(existsSync(`${file}.migrated.bak`), true);
	assert.deepEqual(
		listTimelineByTurn("t").map((row) => row.kind),
		["start", "tool"],
	);

	freshDb();
	const bad = tempFile(
		"turn-timeline-bad.jsonl",
		JSON.stringify({ n: 1, at: "2026-12-01T00:00:00.000Z", turnId: "t", kind: "bogus" }),
	);
	assert.throws(() => backfillTimeline(bad), /回填条数不一致/);
	assert.equal(existsSync(bad), true);
});

test("开关：0/false/off 大小写不敏感；off 时模块回到旧 JSON/JSONL", () => {
	assert.equal(storageTablesEnabled({}), true);
	assert.equal(storageTablesEnabled({ STORAGE_SQLITE_TABLES: "1" }), true);
	for (const value of ["0", "false", "off", "OFF", "False"]) {
		assert.equal(storageTablesEnabled({ STORAGE_SQLITE_TABLES: value }), false, value);
	}

	// tool-usage：off 时只写 JSON，表里没有行。
	freshDb();
	const toolJson = join(root, `fallback-tool-${++seq}.json`);
	const toolEnv = {
		AGENT_TOOL_USAGE_PATH: toolJson,
		STORAGE_SQLITE_TABLES: "off",
	} as NodeJS.ProcessEnv;
	recordToolUse("bash", true, new Date("2026-12-01T00:00:00.000Z"), toolEnv);
	assert.equal(existsSync(toolJson), true, "off 回到旧 JSON");
	assert.equal(readToolUsage(toolEnv)["bash"]?.count, 1);
	assert.equal(count("tool_usage"), 0, "off 不写表");

	// turn-timeline：off 时只追加 JSONL。
	const timelineJsonl = join(root, `fallback-timeline-${++seq}.jsonl`);
	const timelineEnv = {
		AGENT_TURN_TIMELINE_PATH: timelineJsonl,
		STORAGE_SQLITE_TABLES: "off",
	} as NodeJS.ProcessEnv;
	recordTimelineEvent({ turnId: "turn-off", kind: "start" }, timelineEnv);
	assert.equal(existsSync(timelineJsonl), true, "off 回到旧 JSONL");
	assert.equal(readTurnTimeline("turn-off", timelineEnv).length, 1);
	assert.equal(count("turn_timeline"), 0, "off 不写表");

	// reminder-runs：off 时只写旧 JSON（本模块读 process.env）。
	const reminderJson = join(root, `fallback-reminder-${++seq}.json`);
	const previousSwitch = process.env.STORAGE_SQLITE_TABLES;
	const previousPath = process.env.REMINDER_RUNS_STATE_PATH;
	process.env.STORAGE_SQLITE_TABLES = "off";
	process.env.REMINDER_RUNS_STATE_PATH = reminderJson;
	try {
		recordReminderRun({ reminderId: "m", trigger: "manual", status: "success", at: 1, summary: "旧路径" });
		assert.equal(existsSync(reminderJson), true, "off 回到旧 JSON");
		assert.equal(listModuleReminderRuns("m")[0]?.summary, "旧路径");
		assert.equal(count("reminder_runs"), 0, "off 不写表");
	} finally {
		if (previousSwitch === undefined) delete process.env.STORAGE_SQLITE_TABLES;
		else process.env.STORAGE_SQLITE_TABLES = previousSwitch;
		if (previousPath === undefined) delete process.env.REMINDER_RUNS_STATE_PATH;
		else process.env.REMINDER_RUNS_STATE_PATH = previousPath;
	}

	// off 时旧文件内容原样可读（回填不该被触发）。
	const toolRaw = JSON.parse(readFileSync(toolJson, "utf8")) as { usage: Record<string, unknown> };
	assert.equal(typeof toolRaw.usage, "object");
});
