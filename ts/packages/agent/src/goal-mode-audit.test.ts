import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * 目标模式审计留痕（2026-12-20 阶段 4.5）：动作 / 结算 / 续跑排程各打对枚举，
 * 不记目标原文与回复原文；AUDIT_TIMELINE=false 一条不写；写事件失败不连累流程。
 * 用注入的 AgentToolsPort 捕获事件，不依赖真实库。
 */
const ROOT = mkdtempSync(join(tmpdir(), "lifediary-goal-audit-"));
process.env.PARTNERS_DB_PATH = join(ROOT, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(ROOT, "partner-homes");
process.env.COMPANIONS_ENABLED = "true";
process.env.GOAL_MODE = "true";
delete process.env.AUDIT_TIMELINE;

const { setAgentToolsPort } = await import("./agent-tools-port.ts");
const { applyGoalAction, scheduleGoalContinuation, settleGoalTurn } = await import("./goal-mode.ts");
const { partnersStore } = await import("./partner-rows.ts");

const captured: Array<Record<string, any>> = [];
setAgentToolsPort({
	emitEvent: (event: Record<string, any>) => {
		captured.push(event);
	},
} as never);

const SECRET_GOAL = "秘密目标原文：把私房钱藏到书架第三层";
const SECRET_REPLY = "秘密回复正文：已经完成了不该进事件的内容";

function reset(): void {
	captured.length = 0;
	delete process.env.AUDIT_TIMELINE;
}

function newPartnerWithGoal(): string {
	const store = partnersStore();
	const partner = store.create("目标审计执事");
	store.setCurrentGoal(partner.id, SECRET_GOAL);
	return partner.id;
}

after(() => {
	try {
		partnersStore().close();
	} catch {
		/* ignore */
	}
	rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

test("用户动作：start / pause / clear 各写一条 goal_action，且不含目标原文", async () => {
	reset();
	const partnerId = newPartnerWithGoal();
	const started = applyGoalAction(partnerId, { action: "start", maxRounds: 3 });
	assert.equal(started.ok, true);
	// 排续跑是 void 调用：等它落到「会话打不开」的分支（在这一测试里没有真实 agent port）。
	await new Promise((resolve) => setTimeout(resolve, 10));

	const actionEvents = captured.filter(
		(event) => event.scope === "autonomy" && event.data?.action === "goal_action",
	);
	assert.equal(actionEvents.length, 1);
	const startEvent = actionEvents[0]!;
	assert.equal(startEvent.scopeId, partnerId);
	assert.equal(startEvent.actor, "user");
	assert.deepEqual(startEvent.data, {
		source: "goal",
		subjectId: partnerId,
		action: "goal_action",
		verb: "start",
		outcome: "ok",
		status: "active",
		reason: "user",
		roundsUsed: 0,
		maxRounds: 3,
	});
	assert.equal(JSON.stringify(startEvent).includes(SECRET_GOAL), false);

	const paused = applyGoalAction(partnerId, { action: "pause" });
	assert.equal(paused.ok, true);
	const pauseEvent = captured.find(
		(event) => event.data?.action === "goal_action" && event.data?.verb === "pause",
	);
	assert.equal(pauseEvent?.actor, "user");
	assert.equal(pauseEvent?.data?.outcome, "ok");
	assert.equal(pauseEvent?.data?.status, "paused");
	assert.equal(pauseEvent?.data?.reason, "user");

	const cleared = applyGoalAction(partnerId, { action: "clear" });
	assert.equal(cleared.ok, true);
	const clearEvent = captured.find(
		(event) => event.data?.action === "goal_action" && event.data?.verb === "clear",
	);
	assert.equal(clearEvent?.data?.outcome, "cleared");
	assert.equal("status" in (clearEvent?.data ?? {}), false);
	assert.equal(JSON.stringify(captured).includes(SECRET_GOAL), false);
});

test("结算：goal_settle 记 outcome / reason / 计数，不含回复正文；continue 再排续跑记 not_scheduled", async () => {
	reset();
	const partnerId = newPartnerWithGoal();
	assert.equal(applyGoalAction(partnerId, { action: "start", maxRounds: 5 }).ok, true);
	await new Promise((resolve) => setTimeout(resolve, 10));
	captured.length = 0;

	const handled = await settleGoalTurn(
		{
			partnerId,
			conversationId: 0,
			replyText: `${SECRET_REPLY}\n[[goal-done]]`,
			toolCalls: 0,
			isContinuation: true,
		},
		{ mainChat: true },
	);
	assert.equal(handled, true);
	const settle = captured.find((event) => event.data?.action === "goal_settle");
	assert.ok(settle, "应写 goal_settle");
	assert.equal(settle?.scope, "autonomy");
	assert.equal(settle?.kind, "state");
	assert.equal(settle?.actor, "system");
	assert.equal(settle?.data?.outcome, "done");
	assert.equal(settle?.data?.reason, "self_report");
	assert.equal(typeof settle?.data?.roundsUsed, "number");
	assert.equal(typeof settle?.data?.tokensUsed, "number");
	assert.equal(typeof settle?.data?.usageMissing, "boolean");
	assert.equal(JSON.stringify(captured).includes(SECRET_REPLY), false);

	// continue 分支：先写 goal_settle(continue)，再排续跑（没有真实 agent port → not_scheduled）。
	reset();
	const partnerId2 = newPartnerWithGoal();
	assert.equal(applyGoalAction(partnerId2, { action: "start", maxRounds: 5 }).ok, true);
	await new Promise((resolve) => setTimeout(resolve, 10));
	captured.length = 0;
	await settleGoalTurn(
		{
			partnerId: partnerId2,
			conversationId: 0,
			replyText: SECRET_REPLY,
			toolCalls: 1,
			isContinuation: true,
			usage: { input: 10, output: 5, cacheRead: 0 },
		},
		{ mainChat: true },
	);
	const settle2 = captured.find((event) => event.data?.action === "goal_settle");
	assert.equal(settle2?.data?.outcome, "continue");
	assert.equal(settle2?.data?.roundsUsed, 1);
	assert.equal(settle2?.data?.tokensUsed, 15);
	const cont = captured.find((event) => event.data?.action === "goal_continue");
	assert.equal(cont?.data?.outcome, "not_scheduled");
	assert.equal(typeof cont?.data?.delayMs, "number");

	// 独立调排程也记 not_scheduled（带 delayMs）。
	reset();
	const ok = await scheduleGoalContinuation(partnerId2, "tok", 3_000);
	assert.equal(ok, false);
	const scheduled = captured.find((event) => event.data?.action === "goal_continue");
	assert.equal(scheduled?.data?.outcome, "not_scheduled");
	assert.equal(scheduled?.data?.delayMs, 3_000);
});

test("AUDIT_TIMELINE=false：目标动作与结算一条审计都不写（业务照常返回）", async () => {
	reset();
	process.env.AUDIT_TIMELINE = "false";
	const partnerId = newPartnerWithGoal();
	assert.equal(applyGoalAction(partnerId, { action: "start", maxRounds: 3 }).ok, true);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(
		await settleGoalTurn(
			{
				partnerId,
				conversationId: 0,
				replyText: `${SECRET_REPLY}\n[[goal-done]]`,
				toolCalls: 0,
				isContinuation: true,
			},
			{ mainChat: true },
		),
		true,
	);
	assert.equal(await scheduleGoalContinuation(partnerId, "tok", 10), false);
	assert.deepEqual(captured, []);
	delete process.env.AUDIT_TIMELINE;
});

test("emitEvent 抛错：不影响 applyGoalAction / settleGoalTurn 的返回值", async () => {
	reset();
	const partnerId = newPartnerWithGoal();
	setAgentToolsPort({
		emitEvent: () => {
			throw new Error("port broken");
		},
	} as never);
	try {
		const result = applyGoalAction(partnerId, { action: "start", maxRounds: 3 });
		assert.equal(result.ok, true);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(
			await settleGoalTurn(
				{
					partnerId,
					conversationId: 0,
					replyText: "完成\n[[goal-done]]",
					toolCalls: 0,
					isContinuation: true,
				},
				{ mainChat: true },
			),
			true,
		);
	} finally {
		setAgentToolsPort({
			emitEvent: (event: Record<string, any>) => {
				captured.push(event);
			},
		} as never);
	}
});
