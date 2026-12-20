import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * 例行任务审计留痕（2026-12-20 阶段 4.5）：
 *   - 条件门跳过 → routine_skip（condition_unavailable / condition_not_met）；
 *   - 手动 run_now → routine_run（manual:true、actor:user、结局错误时 failed）；
 *   - 不记 prompt / 条件原文 / 触发文本 / error 原文；AUDIT_TIMELINE=false 不写。
 * 用临时库 / 临时状态文件；faux + 无 provider 配置让条件判定走 unavailable。
 */
const ROOT = mkdtempSync(join(tmpdir(), "lifediary-routine-audit-"));
process.env.LIFEDIARY_DB_PATH = join(ROOT, "lifediary.sqlite");
process.env.LIFEDIARY_DB_MIGRATE = "1";
process.env.EVENT_LOG = "1";
process.env.PARTNERS_DB_PATH = join(ROOT, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(ROOT, "partner-homes");
process.env.ROUTINES_STATE_PATH = join(ROOT, "routines.json");
process.env.ROUTINE_WATCH_PATH = join(ROOT, "routine-watch.json");
process.env.PROVIDERS_PATH = join(ROOT, "providers.json");
process.env.COMPANIONS_ENABLED = "true";
process.env.LLM_PROVIDER = "faux";
delete process.env.AUDIT_TIMELINE;

const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
const { routineEngine } = await import("./routines.ts");
const { queryEvents } = await import("./event-log.ts");
const { resetStorageDbForTest } = await import("./storage-tables.ts");

const SECRET_PROMPT = "秘密例行提示词：检查主人的私人日程";
const SECRET_CONDITION = "秘密前置条件：今天有没有新日记";

after(() => {
	try {
		partnersStore().close();
	} catch {
		/* ignore */
	}
	resetStorageDbForTest();
	rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

test("条件门跳过：写 routine_skip（condition_unavailable），不含条件 / 提示词原文", async () => {
	delete process.env.AUDIT_TIMELINE;
	const store = partnersStore();
	const partner = store.create("例行审计执事");
	const routine = store.createRoutine({
		partnerId: partner.id,
		name: "带条件的规则",
		prompt: SECRET_PROMPT,
		triggers: [{ type: "cron", expr: "0 9 * * *", if: { note: SECRET_CONDITION } }],
		sessionMode: "persistent",
		enabled: true,
	});
	await routineEngine().fire(routine, "触发文本也不该进事件", `dedupe-${routine.id}`);

	const events = queryEvents({ scope: "autonomy", scopeId: routine.id }).events;
	assert.equal(events.length, 1);
	const event = events[0]!;
	assert.equal(event.kind, "state");
	assert.equal(event.actor, "system");
	assert.deepEqual(event.data, {
		source: "routine",
		subjectId: routine.id,
		action: "routine_skip",
		outcome: "condition_unavailable",
	});
	const serialized = JSON.stringify(event);
	assert.equal(serialized.includes(SECRET_PROMPT), false);
	assert.equal(serialized.includes(SECRET_CONDITION), false);
	assert.equal(serialized.includes("触发文本"), false);
});

test("run_now：写 routine_run（manual:true / actor:user / 失败 outcome=failed）；开关关不写", async () => {
	delete process.env.AUDIT_TIMELINE;
	const store = partnersStore();
	const partner = store.create("手动审计执事");
	// 让 runPartnerTurn 在第一步就返回失败（执事非 active），不依赖模型 / 会话。
	store.update(partner.id, { status: "paused" });
	const routine = store.createRoutine({
		partnerId: partner.id,
		name: "手动规则",
		prompt: SECRET_PROMPT,
		triggers: [{ type: "cron", expr: "0 9 * * *" }],
		sessionMode: "persistent",
		enabled: true,
	});
	const result = await routineEngine().runNow(routine.id, "script");
	assert.equal(result.ok, false);

	const events = queryEvents({ scope: "autonomy", scopeId: routine.id }).events;
	assert.equal(events.length, 1);
	const event = events[0]!;
	assert.equal(event.kind, "error");
	assert.equal(event.actor, "user");
	assert.deepEqual(event.data, {
		source: "routine",
		subjectId: routine.id,
		action: "routine_run",
		outcome: "failed",
		stop: false,
		manual: true,
	});
	const serialized = JSON.stringify(event);
	assert.equal(serialized.includes(SECRET_PROMPT), false);
	assert.equal(serialized.includes("暂停"), false);

	// 开关关：同样的 run_now 落业务记录，但不写审计事件。
	process.env.AUDIT_TIMELINE = "false";
	try {
		const routineOff = store.createRoutine({
			partnerId: partner.id,
			name: "开关关闭的规则",
			prompt: SECRET_PROMPT,
			triggers: [{ type: "cron", expr: "0 9 * * *" }],
			sessionMode: "persistent",
			enabled: true,
		});
		const offResult = await routineEngine().runNow(routineOff.id, "script");
		assert.equal(offResult.ok, false);
		assert.equal(queryEvents({ scope: "autonomy", scopeId: routineOff.id }).events.length, 0);
	} finally {
		delete process.env.AUDIT_TIMELINE;
	}
});
