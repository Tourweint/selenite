import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * 审批审计留痕（2026-12-20 阶段 4.5）：ask_user 答复补 decision:"answered"，
 * 不记答复正文；approve/reject 事件形状不变；AUDIT_TIMELINE=false 时答复不写。
 */
const ROOT = mkdtempSync(join(tmpdir(), "lifediary-approval-audit-"));
process.env.LIFEDIARY_DB_MIGRATE = "1";
process.env.EVENT_LOG = "1";
delete process.env.AUDIT_TIMELINE;

const { ApprovalStore } = await import("./approvals.ts");
const { queryEvents } = await import("./event-log.ts");
const { resetStorageDbForTest } = await import("./storage-tables.ts");

let seq = 0;
function freshDb(): void {
	resetStorageDbForTest();
	process.env.LIFEDIARY_DB_PATH = join(ROOT, `db-${++seq}.sqlite`);
}

function tempStore(): { store: InstanceType<typeof ApprovalStore>; cleanup: () => void } {
	const dir = join(ROOT, `store-${++seq}`);
	const store = new ApprovalStore({ path: join(dir, "approvals.json") });
	return { store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

after(() => {
	resetStorageDbForTest();
	rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

test("answer() 写 decision:answered（不记答复正文）；重复答复不重复写", () => {
	freshDb();
	delete process.env.AUDIT_TIMELINE;
	const { store, cleanup } = tempStore();
	try {
		store.create({
			callId: "ask-1",
			conversationId: 1,
			tool: "ask_user",
			args: JSON.stringify({ question: "选哪条？" }),
			timeoutMs: 60_000,
			kind: "ask_user",
		});
		const answered = store.answer("ask-1", "秘密答复正文：选甲");
		assert.equal(answered?.status, "answered");
		const events = queryEvents({ scope: "approval", scopeId: "ask-1" }).events;
		assert.equal(events.length, 1);
		assert.equal(events[0]?.kind, "approval");
		assert.equal(events[0]?.actor, "user");
		assert.deepEqual(events[0]?.data, { decision: "answered", tool: "ask_user" });
		assert.equal(JSON.stringify(events).includes("秘密答复正文"), false);
		assert.equal(JSON.stringify(events).includes("选甲"), false);

		// 已决再答：幂等返回，不重复写事件。
		store.answer("ask-1", "又答一次");
		assert.equal(queryEvents({ scope: "approval", scopeId: "ask-1" }).events.length, 1);
	} finally {
		cleanup();
	}
});

test("approve / reject 既有事件形状不变（参数 / 指导语正文不进事件）", () => {
	freshDb();
	delete process.env.AUDIT_TIMELINE;
	const { store, cleanup } = tempStore();
	try {
		store.create({
			callId: "call-a",
			conversationId: 1,
			tool: "bash",
			args: JSON.stringify({ command: "rm -rf 机密" }),
			timeoutMs: 60_000,
		});
		store.decide("call-a", "approve", false);
		const approved = queryEvents({ scope: "approval", scopeId: "call-a" }).events;
		assert.equal(approved.length, 1);
		assert.deepEqual(approved[0]?.data, { decision: "approved", tool: "bash" });
		assert.equal(JSON.stringify(approved).includes("rm -rf"), false);

		store.create({
			callId: "call-r",
			conversationId: 1,
			tool: "write",
			args: "{}",
			timeoutMs: 60_000,
		});
		store.decide("call-r", "reject", false, "秘密指导语");
		const rejected = queryEvents({ scope: "approval", scopeId: "call-r" }).events;
		assert.equal(rejected.length, 1);
		assert.deepEqual(rejected[0]?.data, { decision: "rejected", tool: "write" });
		assert.equal(JSON.stringify(rejected).includes("秘密指导语"), false);
	} finally {
		cleanup();
	}
});

test("AUDIT_TIMELINE=false：answer 不写审计事件；decide 既有事件照旧", () => {
	freshDb();
	process.env.AUDIT_TIMELINE = "false";
	const { store, cleanup } = tempStore();
	try {
		store.create({
			callId: "ask-off",
			conversationId: 1,
			tool: "ask_user",
			args: "{}",
			timeoutMs: 60_000,
			kind: "ask_user",
		});
		store.answer("ask-off", "答复");
		assert.equal(queryEvents({ scope: "approval", scopeId: "ask-off" }).events.length, 0);

		store.create({
			callId: "call-off",
			conversationId: 1,
			tool: "bash",
			args: "{}",
			timeoutMs: 60_000,
		});
		store.decide("call-off", "approve", false);
		const existing = queryEvents({ scope: "approval", scopeId: "call-off" }).events;
		assert.equal(existing.length, 1);
		assert.deepEqual(existing[0]?.data, { decision: "approved", tool: "bash" });
	} finally {
		delete process.env.AUDIT_TIMELINE;
		cleanup();
	}
});
