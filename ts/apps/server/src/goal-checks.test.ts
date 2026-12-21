import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * 阶段 4.2 目标检查：done 后跑确定性检查；通过仍 done/self_report；失败记账 +
 * active/check_failed + 续跑带 checkNote；耗尽/预算 → paused/budget_limited；
 * clear 删检查；开关关不变。用真实存储（临时库）+ 假会话端口（不跑真模型）。
 */

const ROOT = mkdtempSync(join(tmpdir(), "lifediary-goal-checks-"));
process.env.PARTNERS_DB_PATH = join(ROOT, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(ROOT, "partner-homes");
process.env.LIFEDIARY_DB_PATH = join(ROOT, "lifediary.sqlite");
process.env.COMPANIONS_ENABLED = "true";
process.env.GOAL_MODE = "true";
process.env.CHANCELLOR_ENABLED = "true";
process.env.ORCHESTRATION_ENABLED = "true";
process.env.EXECUTION_CHECKS = "true";
process.env.AGENT_FLAGS_PATH = join(ROOT, "agent-flags.json");
delete process.env.EXECUTION_CHECK_REWORK_MAX;

const { resetStorageDbForTest } = await import("./storage-tables.ts");
const { installExecutionChecksPort } = await import("./execution-checks-port.ts");
const { listSubjectChecks, listVerifications } = await import("./execution-checks-store.ts");
const { applyGoalAction, goalView, settleGoalTurn } = await import("@lifediary/agent/goal-mode.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");

installExecutionChecksPort();

after(() => {
	try {
		partnersStore().close();
	} catch {
		/* ignore */
	}
	resetStorageDbForTest();
	rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function projectWith(tag: string, files: Record<string, string>): string {
	const dir = join(ROOT, `proj-${tag}`);
	mkdirSync(dir, { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(dir, name), content, "utf8");
	}
	return dir;
}

function newPartnerWithGoal(tag: string): string {
	const store = partnersStore();
	const partner = store.create(`目标检查-${tag}`);
	store.setCurrentGoal(partner.id, "把检查做对");
	return partner.id;
}

const SIGNAL = (partnerId: string, usage = { input: 10, output: 5, cacheRead: 0 }) => ({
	partnerId,
	conversationId: 0,
	replyText: "做完了\n[[goal-done]]",
	toolCalls: 1,
	isContinuation: true,
	usage,
});

test("无检查：settle 仍是 done/self_report（旧行为），不写验证", async () => {
	process.env.EXECUTION_CHECKS = "true";
	const partnerId = newPartnerWithGoal("none");
	assert.equal(applyGoalAction(partnerId, { action: "start", maxRounds: 5 }).ok, true);
	await settleGoalTurn(SIGNAL(partnerId), { mainChat: true });
	const goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "done");
	assert.equal(goal.reason, "self_report");
	assert.equal(goal.roundsUsed, 0);
	assert.equal(listVerifications("goal", partnerId).length, 0);
});

test("done + 检查通过：仍 done/self_report；GoalView 配置检查时附 checks", async () => {
	process.env.EXECUTION_CHECKS = "true";
	const projectRoot = projectWith("pass", { "package.json": "{}" });
	const partnerId = newPartnerWithGoal("pass");
	const started = applyGoalAction(partnerId, {
		action: "start",
		maxRounds: 5,
		checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
		projectRoot,
	});
	assert.equal(started.ok, true);
	const view = goalView(partnersStore().goals.get(partnerId), partnerId)!;
	assert.equal(view.checks?.length, 1);
	assert.equal(view.checks?.[0]?.key, "pkg");
	const bare = goalView(partnersStore().goals.get(partnerId))!;
	assert.equal("checks" in bare, false, "不传 partnerId / 没检查时保持旧六字段形状");

	await settleGoalTurn(SIGNAL(partnerId), { mainChat: true });
	const goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "done");
	assert.equal(goal.reason, "self_report");
	const verifications = listVerifications("goal", partnerId);
	assert.equal(verifications.length, 1);
	assert.equal(verifications[0]!.status, "passed");
});

test("失败 → active/check_failed 记账 + 排续跑；耗尽 → paused/check_failed（stop=max_attempts）", async () => {
	process.env.EXECUTION_CHECKS = "true";
	const projectRoot = projectWith("fail", {});
	const partnerId = newPartnerWithGoal("fail");
	assert.equal(
		applyGoalAction(partnerId, {
			action: "start",
			maxRounds: 5,
			checks: [{ kind: "assert", key: "missing", op: "path_exists", path: "missing.txt" }],
			projectRoot,
		}).ok,
		true,
	);
	await settleGoalTurn(SIGNAL(partnerId, { input: 10, output: 5, cacheRead: 2 }), {
		mainChat: true,
	});
	let goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "active");
	assert.equal(goal.reason, "check_failed");
	assert.equal(goal.roundsUsed, 1);
	assert.equal(goal.tokensUsed, 17);
	assert.equal(goal.noProgressStreak, 0);
	let verifications = listVerifications("goal", partnerId);
	assert.equal(verifications.length, 1);
	assert.equal(verifications[0]!.status, "failed");
	assert.equal(verifications[0]!.reworkScheduled, true);

	// 第二轮自报完成（续跑回来）→ attempt 2；返工上限 1 已耗尽 → 停
	await settleGoalTurn(SIGNAL(partnerId), { mainChat: true });
	goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "paused");
	assert.equal(goal.reason, "check_failed");
	assert.equal(goal.roundsUsed, 2);
	verifications = listVerifications("goal", partnerId);
	assert.equal(verifications.length, 2);
	assert.equal(verifications[1]!.trigger, "rework");
	assert.equal(verifications[1]!.stopReason, "max_attempts");
	assert.equal(verifications[1]!.reworkScheduled, false);
});

test("预算优先：check_failed 同轮超轮数 → budget_limited(rounds)，stop_reason=budget", async () => {
	process.env.EXECUTION_CHECKS = "true";
	const projectRoot = projectWith("budget", {});
	const partnerId = newPartnerWithGoal("budget");
	assert.equal(
		applyGoalAction(partnerId, {
			action: "start",
			maxRounds: 1,
			checks: [{ kind: "assert", key: "missing", op: "path_exists", path: "missing.txt" }],
			projectRoot,
		}).ok,
		true,
	);
	await settleGoalTurn(SIGNAL(partnerId), { mainChat: true });
	const goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "budget_limited");
	assert.equal(goal.reason, "rounds");
	assert.equal(goal.roundsUsed, 1);
	const verifications = listVerifications("goal", partnerId);
	assert.equal(verifications[0]!.stopReason, "budget");
});

test("EXECUTION_CHECK_REWORK_MAX=0：失败只落证据不返工，直接 paused/check_failed", async () => {
	process.env.EXECUTION_CHECKS = "true";
	process.env.EXECUTION_CHECK_REWORK_MAX = "0";
	try {
		const projectRoot = projectWith("zero", {});
		const partnerId = newPartnerWithGoal("zero");
		assert.equal(
			applyGoalAction(partnerId, {
				action: "start",
				maxRounds: 5,
				checks: [{ kind: "assert", key: "missing", op: "path_exists", path: "missing.txt" }],
				projectRoot,
			}).ok,
			true,
		);
		await settleGoalTurn(SIGNAL(partnerId), { mainChat: true });
		const goal = partnersStore().goals.get(partnerId)!;
		assert.equal(goal.status, "paused");
		assert.equal(goal.reason, "check_failed");
		const v = listVerifications("goal", partnerId)[0]!;
		assert.equal(v.stopReason, "max_attempts");
		assert.equal(v.reworkScheduled, false);
	} finally {
		delete process.env.EXECUTION_CHECK_REWORK_MAX;
	}
});

test("clear 删检查；EXECUTION_CHECKS=false 时旧行为（不存检查、不跑检查）", async () => {
	process.env.EXECUTION_CHECKS = "true";
	const projectRoot = projectWith("clear", { "package.json": "{}" });
	const partnerId = newPartnerWithGoal("clear");
	assert.equal(
		applyGoalAction(partnerId, {
			action: "start",
			maxRounds: 5,
			checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
			projectRoot,
		}).ok,
		true,
	);
	assert.equal(listSubjectChecks("goal", partnerId).length, 1);
	// pause 保留检查
	assert.equal(applyGoalAction(partnerId, { action: "pause" }).ok, true);
	assert.equal(listSubjectChecks("goal", partnerId).length, 1);
	assert.equal(applyGoalAction(partnerId, { action: "clear" }).ok, true);
	assert.equal(listSubjectChecks("goal", partnerId).length, 0);

	process.env.EXECUTION_CHECKS = "false";
	try {
		const p2 = newPartnerWithGoal("off");
		assert.equal(
			applyGoalAction(p2, {
				action: "start",
				maxRounds: 5,
				checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
				projectRoot,
			}).ok,
			true,
		);
		assert.equal(listSubjectChecks("goal", p2).length, 0);
		await settleGoalTurn(SIGNAL(p2), { mainChat: true });
		const goal = partnersStore().goals.get(p2)!;
		assert.equal(goal.status, "done");
		assert.equal(goal.reason, "self_report");
		assert.equal(listVerifications("goal", p2).length, 0);
	} finally {
		process.env.EXECUTION_CHECKS = "true";
	}
});
