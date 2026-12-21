import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * 阶段 4.4 目标停点运行时不变量：
 *   - 失败轮失败计数落库、未到阈值排续跑、满阈值 paused/failed 只发一条 notice；
 *   - blocked / budget_limited / no_progress 走统一停止入口，active→停只发一条系统 notice；
 *   - blocked 说明进 notice（不进审计事件 / 不进状态字段）；失败说明不进日志；
 *   - 成功 / 用户动作清零 failureStreak；STOP_LOSS=false 回到旧行为；
 *   - AGENT_MESSAGE_ENABLED=false 回落 sayInConversation；写通知失败不抛、状态仍落库。
 * 假 PartnerAgentPort + 真临时 sqlite，不跑模型、不碰仓库 .data。
 */

const ROOT = mkdtempSync(join(tmpdir(), "lifediary-goal-stop-test-"));
process.env.PARTNERS_DB_PATH = join(ROOT, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(ROOT, "partner-homes");
process.env.COMPANIONS_ENABLED = "true";
process.env.GOAL_MODE = "true";
process.env.MEMORY_ENABLED = "false";
process.env.AUDIT_TIMELINE = "true";
delete process.env.STOP_LOSS;
delete process.env.AGENT_MESSAGE_ENABLED;
delete process.env.GOAL_FAILURE_FUSE;

const { setAgentToolsPort } = await import("./agent-tools-port.ts");
const { setPartnerAgentPort } = await import("./partner-agent-port.ts");
const { partnersStore } = await import("./partner-rows.ts");
const { newGoalState } = await import("./goal-settlement.ts");
const {
	goalView,
	handleGoalContinuationFailure,
	settleGoalTurn,
} = await import("./goal-mode.ts");
const { stopLossDeduper } = await import("@lifediary/core/stop-loss");

interface CapturedEntry {
	kind?: string;
	data?: Record<string, any>;
}

const entriesByChat = new Map<number, CapturedEntry[]>();
const chatIdByExternal = new Map<string, number>();
const said: Array<{ id: number; text: string }> = [];
let nextChatId = 500;
let submitThrows = false;

function chatFor(externalId: string) {
	let id = chatIdByExternal.get(externalId);
	if (id === undefined) {
		id = nextChatId++;
		chatIdByExternal.set(externalId, id);
		entriesByChat.set(id, []);
	}
	const conversation = {
		configure: async () => undefined,
		agent: async () => ({ model: null, cwd: ROOT }),
		submit: async (op: { entry?: CapturedEntry }) => {
			if (submitThrows) throw new Error("simulated write failure");
			if (op?.entry) entriesByChat.get(id!)!.push(op.entry);
			return {};
		},
		commit: async () => ({}),
	};
	return { conversation, externalId, internalId: id };
}

setPartnerAgentPort({
	async *chatStream() {
		yield* [];
	},
	openOrCreateChat: async (externalId: string) => chatFor(externalId),
	stopChat: async () => undefined,
	configureTaskChat: async () => undefined,
	sayInConversation: async (id: number, text: string) => {
		said.push({ id, text });
		return true;
	},
	sessionCwd: () => ROOT,
	conversationIsBusy: async () => false,
	memoryEngine: null,
	lifediaryExt: () => null,
} as never);

const audit: Array<Record<string, any>> = [];
setAgentToolsPort({
	emitEvent: (event: Record<string, any>) => {
		audit.push(event);
	},
} as never);

after(() => {
	try {
		partnersStore().close();
	} catch {
		/* ignore */
	}
	rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function resetCaptures(): void {
	for (const list of entriesByChat.values()) list.length = 0;
	said.length = 0;
	audit.length = 0;
	submitThrows = false;
	stopLossDeduper.reset();
}

function newActivePartner(tag: string, opts: { maxRounds?: number; failureStreak?: number } = {}): string {
	const store = partnersStore();
	const partner = store.create(`目标停点-${tag}`);
	store.setCurrentGoal(partner.id, "秘密目标正文：别进日志");
	store.goals.upsert(partner.id, {
		...newGoalState(opts.maxRounds ?? 5),
		status: "active",
		reason: "user",
		failureStreak: opts.failureStreak ?? 0,
	});
	return partner.id;
}

function stopNotices(): Array<Record<string, any>> {
	const out: Array<Record<string, any>> = [];
	for (const list of entriesByChat.values()) {
		for (const entry of list) {
			if (
				entry.kind === "agent.message" &&
				entry.data?.from?.id === "stop-loss" &&
				entry.data?.messageKind === "notice"
			) {
				out.push(entry.data);
			}
		}
	}
	return out;
}

test("blocked：说明进 notice（一次），不发审计正文、不重复；broker 仍只有六字段", async () => {
	resetCaptures();
	const partnerId = newActivePartner("blocked");
	const reply = "缺仓库写权限\n[[goal-blocked: 需要你给仓库写权限]]";
	await settleGoalTurn(
		{
			partnerId,
			conversationId: 0,
			replyText: reply,
			toolCalls: 1,
			isContinuation: true,
		},
		{ mainChat: true },
	);
	const goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "paused");
	assert.equal(goal.reason, "blocked");
	const notices = stopNotices();
	assert.equal(notices.length, 1);
	assert.equal(notices[0]!.threadId, `goal-${partnerId}`);
	assert.equal(notices[0]!.from.name, "系统·止损");
	assert.match(String(notices[0]!.body), /需要你给仓库写权限/);
	assert.match(String(notices[0]!.body), /恢复提示/);
	const settleEvents = audit.filter((event) => event.data?.action === "goal_settle");
	assert.equal(settleEvents.length, 1);
	assert.equal(settleEvents[0]!.data.outcome, "blocked");
	assert.equal(JSON.stringify(audit).includes("需要你给仓库写权限"), false, "审计不含说明正文");
	assert.deepEqual(
		Object.keys(goalView(goal)!).sort(),
		["maxRounds", "reason", "roundsUsed", "status", "tokenBudget", "tokensUsed"],
		"GoalView 保持六字段",
	);
	// 同一停点再结算一次（stub 仍给 blocked）：状态已非 active → 不再发第二条
	await settleGoalTurn(
		{
			partnerId,
			conversationId: 0,
			replyText: reply,
			toolCalls: 1,
			isContinuation: true,
		},
		{ mainChat: true },
	);
	assert.equal(stopNotices().length, 1);
});

test("预算停：轮数 / token 到限发一条 notice（只数字），不再排续跑", async () => {
	resetCaptures();
	const partnerId = newActivePartner("budget", { maxRounds: 1 });
	await settleGoalTurn(
		{
			partnerId,
			conversationId: 0,
			replyText: "做了一步",
			toolCalls: 1,
			isContinuation: true,
			usage: { input: 100, output: 20, cacheRead: 0 },
		},
		{ mainChat: true },
	);
	const goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "budget_limited");
	assert.equal(goal.reason, "rounds");
	const notices = stopNotices();
	assert.equal(notices.length, 1);
	assert.match(String(notices[0]!.body), /预算耗尽（rounds）/);
	assert.match(String(notices[0]!.body), /rounds=1\/1/);
	assert.match(String(notices[0]!.body), /tokens=120\//);
	await settleGoalTurn(
		{ partnerId, conversationId: 0, replyText: "再跑", toolCalls: 1, isContinuation: true },
		{ mainChat: true },
	);
	assert.equal(stopNotices().length, 1);
});

test("零工具连击：前两轮不报，第三轮 paused/no_progress 发一条 notice", async () => {
	resetCaptures();
	const partnerId = newActivePartner("no-progress", { maxRounds: 8 });
	for (let i = 0; i < 3; i += 1) {
		await settleGoalTurn(
			{
				partnerId,
				conversationId: 0,
				replyText: "",
				toolCalls: 0,
				isContinuation: true,
			},
			{ mainChat: true },
		);
		if (i < 2) assert.equal(stopNotices().length, 0, `第 ${i + 1} 轮不单独发消息`);
	}
	const goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "paused");
	assert.equal(goal.reason, "no_progress");
	assert.equal(goal.noProgressStreak, 3);
	const notices = stopNotices();
	assert.equal(notices.length, 1);
	assert.match(String(notices[0]!.body), /连续 3 次零工具调用/);
	assert.match(String(notices[0]!.body), /rounds=3\/8/);
});

test("续跑失败计数：1/2 次排续跑不发消息，第 3 次 paused/failed 发一条 notice；预算优先；注明 usageMissing", async () => {
	resetCaptures();
	const partnerId = newActivePartner("failure", { maxRounds: 10 });
	const first = await handleGoalContinuationFailure(partnerId);
	assert.equal(first, "continue");
	let goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "active");
	assert.equal(goal.roundsUsed, 1);
	assert.equal(goal.failureStreak, 1);
	assert.equal(stopNotices().length, 0);

	const second = await handleGoalContinuationFailure(partnerId, {
		input: 10,
		output: 5,
		cacheRead: 0,
	});
	assert.equal(second, "continue");
	goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.roundsUsed, 2);
	assert.equal(goal.tokensUsed, 15);
	assert.equal(goal.failureStreak, 2);
	assert.equal(stopNotices().length, 0);

	const third = await handleGoalContinuationFailure(partnerId);
	assert.equal(third, "failed");
	goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "paused");
	assert.equal(goal.reason, "failed");
	assert.equal(goal.roundsUsed, 3);
	assert.equal(goal.failureStreak, 3);
	const notices = stopNotices();
	assert.equal(notices.length, 1);
	assert.match(String(notices[0]!.body), /连续失败 3\/3 次/);
	assert.match(String(notices[0]!.body), /rounds=3\/10/);
	const settles = audit.filter((event) => event.data?.action === "goal_settle");
	assert.deepEqual(
		settles.map((event) => event.data.outcome),
		["continue", "continue", "failed"],
	);
	assert.equal(settles[2]!.data.usageMissing, true);
	assert.equal(JSON.stringify(audit).includes("秘密目标正文"), false);
	const none = await handleGoalContinuationFailure(partnerId);
	assert.equal(none, "none", "已停不再结算 / 不再发消息");
	assert.equal(stopNotices().length, 1);

	// 预算优先于失败：maxRounds=1 的失败轮直接 budget_limited，不累 failureStreak
	resetCaptures();
	const budgetPartner = newActivePartner("failure-budget", { maxRounds: 1 });
	const decision = await handleGoalContinuationFailure(budgetPartner, {
		input: 10,
		output: 0,
		cacheRead: 0,
	});
	assert.equal(decision, "budget_limited");
	const budgetGoal = partnersStore().goals.get(budgetPartner)!;
	assert.equal(budgetGoal.status, "budget_limited");
	assert.equal(budgetGoal.reason, "rounds");
	assert.equal(budgetGoal.failureStreak, 0);
	assert.equal(budgetGoal.tokensUsed, 10);
	assert.match(String(stopNotices()[0]?.body ?? ""), /预算耗尽（rounds）/);
});

test("成功轮清零 failureStreak；GOAL_FAILURE_FUSE=1/2 阈值生效", async () => {
	resetCaptures();
	const partnerId = newActivePartner("reset", { maxRounds: 5, failureStreak: 2 });
	await settleGoalTurn(
		{
			partnerId,
			conversationId: 0,
			replyText: "做了一步",
			toolCalls: 1,
			isContinuation: true,
		},
		{ mainChat: true },
	);
	const goal = partnersStore().goals.get(partnerId)!;
	assert.equal(goal.status, "active");
	assert.equal(goal.failureStreak, 0);

	resetCaptures();
	process.env.GOAL_FAILURE_FUSE = "2";
	try {
		const p2 = newActivePartner("fuse2", { maxRounds: 5 });
		assert.equal(await handleGoalContinuationFailure(p2), "continue");
		assert.equal(await handleGoalContinuationFailure(p2), "failed");
		assert.match(String(stopNotices()[0]?.body ?? ""), /连续失败 2\/2 次/);
	} finally {
		delete process.env.GOAL_FAILURE_FUSE;
	}
});

test("AGENT_MESSAGE_ENABLED=false 回落 sayInConversation；通知写失败不抛且状态已落库", async () => {
	resetCaptures();
	process.env.AGENT_MESSAGE_ENABLED = "false";
	try {
		const partnerId = newActivePartner("fallback");
		await settleGoalTurn(
			{
				partnerId,
				conversationId: 0,
				replyText: "卡住了\n[[goal-blocked: 需要你确认]]",
				toolCalls: 1,
				isContinuation: true,
			},
			{ mainChat: true },
		);
		assert.equal(partnersStore().goals.get(partnerId)?.reason, "blocked");
		assert.equal(stopNotices().length, 0, "关新消息路径不写 agent.message");
		assert.ok(said.some((line) => line.text.includes("需要你确认")));
	} finally {
		delete process.env.AGENT_MESSAGE_ENABLED;
	}

	resetCaptures();
	submitThrows = true;
	const failedWritePartner = newActivePartner("write-fail");
	await settleGoalTurn(
		{
			partnerId: failedWritePartner,
			conversationId: 0,
			replyText: "卡住了\n[[goal-blocked: 写通知失败也要落状态]]",
			toolCalls: 1,
			isContinuation: true,
		},
		{ mainChat: true },
	);
	const saved = partnersStore().goals.get(failedWritePartner)!;
	assert.equal(saved.status, "paused");
	assert.equal(saved.reason, "blocked");
	assert.equal(stopNotices().length, 0);
});

test("STOP_LOSS=false：旧行为（不记 failureStreak、失败不排不落 failed、无 notice、blocked 无说明）", async () => {
	resetCaptures();
	process.env.STOP_LOSS = "false";
	try {
		const partnerId = newActivePartner("off");
		assert.equal(await handleGoalContinuationFailure(partnerId), "none");
		const goal = partnersStore().goals.get(partnerId)!;
		assert.equal(goal.status, "active");
		assert.equal(goal.roundsUsed, 0);
		assert.equal(goal.failureStreak, 0);

		await settleGoalTurn(
			{
				partnerId,
				conversationId: 0,
				replyText: "缺权限\n[[goal-blocked: 不能上浮]]",
				toolCalls: 1,
				isContinuation: true,
			},
			{ mainChat: true },
		);
		const blocked = partnersStore().goals.get(partnerId)!;
		assert.equal(blocked.status, "paused");
		assert.equal(blocked.reason, "blocked");
		assert.equal(stopNotices().length, 0);
		const settleEvents = audit.filter((event) => event.data?.action === "goal_settle");
		assert.equal(JSON.stringify(settleEvents).includes("不能上浮"), false);
		assert.equal(said.length, 0);

		const p2 = newActivePartner("off-np", { maxRounds: 7 });
		for (let i = 0; i < 3; i += 1) {
			await settleGoalTurn(
				{ partnerId: p2, conversationId: 0, replyText: "", toolCalls: 0, isContinuation: true },
				{ mainChat: true },
			);
		}
		assert.equal(partnersStore().goals.get(p2)?.reason, "no_progress");
		assert.equal(stopNotices().length, 0);
	} finally {
		delete process.env.STOP_LOSS;
	}
});
