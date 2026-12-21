import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildGoalContinuationPrompt,
	clampGoalMaxRounds,
	decideGoalCheckAfterDone,
	decideGoalSettlement,
	decideGoalTurnFailure,
	extractGoalMarker,
	GOAL_FAILURE_FUSE,
	GOAL_NO_PROGRESS_FUSE,
	isSameBoot,
	newGoalState,
	planGoalAction,
	stripGoalMarkers,
	type GoalState,
} from "./goal-settlement.ts";
import { PartnersStore } from "./partner-store.ts";

/**
 * 目标模式（2026-11-25，默认关）：结算与动作迁移的纯逻辑单测。
 * 覆盖方案 §7.2 状态机每一行、§7.3 结算顺序每个序号，外加状态行的 SQL（真实 sqlite）。
 */

test("重启不重放：续跑任务只有带着本进程的启动号才算数", () => {
	assert.equal(isSameBoot("171:900", "171:900"), true);
	// 另一个进程排的（中间重启过）
	assert.equal(isSameBoot("170:801", "171:900"), false);
	// 旧形状的任务没有这个字段
	assert.equal(isSameBoot(undefined, "171:900"), false);
	assert.equal(isSameBoot(null, ""), false);
});

function active(overrides: Partial<GoalState> = {}): GoalState {
	return {
		status: "active",
		reason: "user",
		roundsUsed: 0,
		maxRounds: 10,
		tokenBudget: null,
		tokensUsed: 0,
		noProgressStreak: 0,
		failureStreak: 0,
		...overrides,
	};
}

const usage = { input: 100, output: 20, cacheRead: 30 };

// ── §7.2 状态机 ─────────────────────────────────────────

test("目标模式 §7.2：新建 = paused / not_started，不自动开跑", () => {
	const state = newGoalState(10);
	assert.equal(state.status, "paused");
	assert.equal(state.reason, "not_started");
	assert.equal(state.maxRounds, 10);
	assert.equal(state.noProgressStreak, 0);
});

test("目标模式 §7.2：paused / budget_limited + start|resume → active，连击清零", () => {
	for (const from of ["paused", "budget_limited"] as const) {
		for (const action of ["start", "resume"] as const) {
			const plan = planGoalAction({
				action,
				state: active({ status: from, reason: from === "paused" ? "user" : "rounds", noProgressStreak: 2 }),
				hasGoalText: true,
				defaultMaxRounds: 10,
			});
			assert.ok(plan.ok);
			assert.equal(plan.ok && plan.state?.status, "active");
			assert.equal(plan.ok && plan.state?.noProgressStreak, 0);
			assert.equal(plan.ok && plan.reschedule, true);
		}
	}
});

test("目标模式 §7.2：没有状态行时 start 直接建行并进入 active", () => {
	const plan = planGoalAction({
		action: "start",
		state: null,
		hasGoalText: true,
		maxRounds: 4,
		defaultMaxRounds: 10,
	});
	assert.ok(plan.ok);
	assert.equal(plan.ok && plan.state?.status, "active");
	assert.equal(plan.ok && plan.state?.maxRounds, 4);
});

test("目标模式 §7.2：active + pause → paused / user；没在推进则 400", () => {
	const plan = planGoalAction({ action: "pause", state: active(), hasGoalText: true, defaultMaxRounds: 10 });
	assert.ok(plan.ok);
	assert.equal(plan.ok && plan.state?.status, "paused");
	assert.equal(plan.ok && plan.state?.reason, "user");
	assert.equal(plan.ok && plan.reschedule, false);

	const rejected = planGoalAction({
		action: "pause",
		state: active({ status: "paused", reason: "user" }),
		hasGoalText: true,
		defaultMaxRounds: 10,
	});
	assert.equal(rejected.ok, false);
});

test("目标模式 §7.2：末行 [[goal-done]] → done / self_report", () => {
	const decision = decideGoalSettlement({ state: active(), replyText: "都改完了\n[[goal-done]]", toolCalls: 2, isContinuation: true });
	assert.equal(decision.outcome, "done");
	assert.equal(decision.state.status, "done");
	assert.equal(decision.state.reason, "self_report");
});

test("目标模式 §7.2：末行 [[goal-blocked: …]] → paused / blocked（不单设状态）", () => {
	const decision = decideGoalSettlement({
		state: active(),
		replyText: "缺仓库权限\n[[goal-blocked: 需要你给写权限]]",
		toolCalls: 1,
		isContinuation: true,
	});
	assert.equal(decision.outcome, "blocked");
	assert.equal(decision.state.status, "paused");
	assert.equal(decision.state.reason, "blocked");
});

test("目标模式 §7.2：done + reopen → active，连击清零", () => {
	const plan = planGoalAction({
		action: "reopen",
		state: active({ status: "done", reason: "self_report" }),
		hasGoalText: true,
		defaultMaxRounds: 10,
	});
	assert.ok(plan.ok);
	assert.equal(plan.ok && plan.state?.status, "active");
	assert.equal(plan.ok && plan.reschedule, true);
});

test("目标模式 §7.2：clear 任意状态都可，结果是状态行没了", () => {
	for (const status of ["active", "paused", "budget_limited", "done"] as const) {
		const plan = planGoalAction({
			action: "clear",
			state: active({ status }),
			hasGoalText: true,
			defaultMaxRounds: 10,
		});
		assert.ok(plan.ok);
		assert.equal(plan.ok && plan.state, null);
	}
});

test("目标模式 §7.2：action 与状态不配 → 400 带说明，状态不动", () => {
	const base = { hasGoalText: true, defaultMaxRounds: 10 };
	assert.match((planGoalAction({ ...base, action: "start", state: active() }) as { message: string }).message, /已在推进/);
	assert.match(
		(planGoalAction({ ...base, action: "start", state: active({ status: "done", reason: "self_report" }) }) as { message: string })
			.message,
		/reopen/,
	);
	assert.match(
		(planGoalAction({ ...base, action: "reopen", state: active({ status: "paused", reason: "user" }) }) as { message: string })
			.message,
		/start/,
	);
	assert.match((planGoalAction({ ...base, action: "resume", state: null, hasGoalText: false }) as { message: string }).message, /目标文本/);
	assert.equal(planGoalAction({ ...base, action: "nope", state: null }).ok, false);
});

test("目标模式 §7.2：上限已满又没上调 → 直接 400，不进 active（省一轮模型调用）", () => {
	const byRounds = planGoalAction({
		action: "resume",
		state: active({ status: "budget_limited", reason: "rounds", roundsUsed: 10, maxRounds: 10 }),
		hasGoalText: true,
		defaultMaxRounds: 10,
	});
	assert.equal(byRounds.ok, false);
	assert.match((byRounds as { message: string }).message, /maxRounds/);

	const byTokens = planGoalAction({
		action: "resume",
		state: active({ status: "budget_limited", reason: "tokens", tokensUsed: 50_000, tokenBudget: 50_000 }),
		hasGoalText: true,
		defaultMaxRounds: 10,
	});
	assert.equal(byTokens.ok, false);
	assert.match((byTokens as { message: string }).message, /tokenBudget/);

	// 上调之后就能恢复
	const raised = planGoalAction({
		action: "resume",
		state: active({ status: "budget_limited", reason: "rounds", roundsUsed: 10, maxRounds: 10 }),
		hasGoalText: true,
		maxRounds: 20,
		defaultMaxRounds: 10,
	});
	assert.ok(raised.ok);
	assert.equal(raised.ok && raised.state?.maxRounds, 20);
});

test("目标模式 §7.2：maxRounds / tokenBudget 形状校验", () => {
	const base = { action: "pause", state: active(), hasGoalText: true, defaultMaxRounds: 10 };
	assert.equal(planGoalAction({ ...base, maxRounds: 0 }).ok, false);
	assert.equal(planGoalAction({ ...base, maxRounds: 201 }).ok, false);
	assert.equal(planGoalAction({ ...base, maxRounds: 2.5 }).ok, false);
	assert.equal(planGoalAction({ ...base, tokenBudget: 1_000 }).ok, false);
	assert.equal(planGoalAction({ ...base, tokenBudget: "abc" }).ok, false);

	const cleared = planGoalAction({
		...base,
		state: active({ tokenBudget: 99_000 }),
		tokenBudget: null,
	});
	assert.ok(cleared.ok);
	assert.equal(cleared.ok && cleared.state?.tokenBudget, null);
});

// ── §7.3 结算顺序 ───────────────────────────────────────

test("目标模式 §7.3 ①：目标不是 active → 不结算、状态原样", () => {
	for (const status of ["paused", "budget_limited", "done"] as const) {
		const state = active({ status });
		const decision = decideGoalSettlement({ state, replyText: "[[goal-done]]", toolCalls: 0, isContinuation: true, usage });
		assert.equal(decision.outcome, "none");
		assert.equal(decision.state, state);
	}
});

test("目标模式 §7.3 ②：末行标记先于记账——done 那一轮不计轮数、不计用量", () => {
	const decision = decideGoalSettlement({
		state: active({ roundsUsed: 3, tokensUsed: 500 }),
		replyText: "完成\n[[goal-done]]",
		toolCalls: 1,
		isContinuation: true,
		usage,
	});
	assert.equal(decision.outcome, "done");
	assert.equal(decision.state.roundsUsed, 3);
	assert.equal(decision.state.tokensUsed, 500);
});

test("目标模式 §7.3 ③：记账 = 轮数 +1、用量加 input+output+cacheRead", () => {
	const decision = decideGoalSettlement({
		state: active({ roundsUsed: 1, tokensUsed: 1_000 }),
		replyText: "做了一步",
		toolCalls: 2,
		isContinuation: true,
		usage,
	});
	assert.equal(decision.outcome, "continue");
	assert.equal(decision.state.roundsUsed, 2);
	assert.equal(decision.state.tokensUsed, 1_000 + 150);
	assert.equal(decision.usageMissing, false);
});

test("目标模式 §7.3 ③：读不到 usage 就不加，只标 usageMissing", () => {
	const decision = decideGoalSettlement({
		state: active({ roundsUsed: 1, tokensUsed: 1_000 }),
		replyText: "做了一步",
		toolCalls: 2,
		isContinuation: true,
	});
	assert.equal(decision.outcome, "continue");
	assert.equal(decision.state.tokensUsed, 1_000);
	assert.equal(decision.usageMissing, true);
});

test("目标模式 §7.3 ④：轮数上限先于连击判定 → budget_limited / rounds", () => {
	const decision = decideGoalSettlement({
		state: active({ roundsUsed: 9, maxRounds: 10, noProgressStreak: GOAL_NO_PROGRESS_FUSE - 1 }),
		replyText: "",
		toolCalls: 0,
		isContinuation: true,
		usage,
	});
	assert.equal(decision.outcome, "budget_limited");
	assert.equal(decision.state.status, "budget_limited");
	assert.equal(decision.state.reason, "rounds");
});

test("目标模式 §7.3 ④：token 预算（设了才有）→ budget_limited / tokens；恰好等于也算到", () => {
	const hit = decideGoalSettlement({
		state: active({ tokensUsed: 9_900, tokenBudget: 10_000 }),
		replyText: "做了一步",
		toolCalls: 1,
		isContinuation: true,
		usage,
	});
	assert.equal(hit.outcome, "budget_limited");
	assert.equal(hit.state.reason, "tokens");

	const noBudget = decideGoalSettlement({
		state: active({ tokensUsed: 9_900, tokenBudget: null }),
		replyText: "做了一步",
		toolCalls: 1,
		isContinuation: true,
		usage,
	});
	assert.equal(noBudget.outcome, "continue");
});

test("目标模式 §7.3 ⑤：首次用户亲手发起的那一轮零工具不记连击", () => {
	const decision = decideGoalSettlement({
		state: active({ noProgressStreak: 2 }),
		replyText: "我觉得可以分三步",
		toolCalls: 0,
		isContinuation: false,
		usage,
	});
	assert.equal(decision.outcome, "continue");
	assert.equal(decision.state.noProgressStreak, 2);
});

test("目标模式 §7.3 ⑤：续跑轮零工具 +1，任何工具调用清零", () => {
	const bumped = decideGoalSettlement({ state: active({ noProgressStreak: 1 }), replyText: "", toolCalls: 0, isContinuation: true, usage });
	assert.equal(bumped.outcome, "continue");
	assert.equal(bumped.state.noProgressStreak, 2);

	const reset = decideGoalSettlement({ state: active({ noProgressStreak: 2 }), replyText: "查了", toolCalls: 3, isContinuation: true, usage });
	assert.equal(reset.outcome, "continue");
	assert.equal(reset.state.noProgressStreak, 0);
});

test("目标模式 §7.3 ⑤：连续 3 个零工具续跑轮 → paused / no_progress", () => {
	let state = active();
	for (let round = 1; round <= GOAL_NO_PROGRESS_FUSE; round += 1) {
		const decision = decideGoalSettlement({ state, replyText: "", toolCalls: 0, isContinuation: true, usage });
		assert.equal(decision.state.noProgressStreak, round);
		if (round < GOAL_NO_PROGRESS_FUSE) {
			assert.equal(decision.outcome, "continue");
			state = decision.state;
			continue;
		}
		assert.equal(decision.outcome, "no_progress");
		assert.equal(decision.state.status, "paused");
		assert.equal(decision.state.reason, "no_progress");
	}
});

test("目标模式 §7.3 ⑦：都过关 → continue（调用方据此排续跑）", () => {
	const decision = decideGoalSettlement({ state: active(), replyText: "第一步做完了", toolCalls: 1, isContinuation: true, usage });
	assert.equal(decision.outcome, "continue");
	assert.equal(decision.state.status, "active");
});

// ── 末行标记 ───────────────────────────────────────────

test("目标模式：只认最后一行；夹在正文里的标记不算", () => {
	assert.deepEqual(extractGoalMarker("好\n[[goal-done]]"), { kind: "done", note: "" });
	assert.deepEqual(extractGoalMarker("先这样\n\n  [[goal-blocked: 要你拍板]]  \n"), { kind: "blocked", note: "要你拍板" });
	assert.equal(extractGoalMarker("[[goal-done]]\n然后我继续").kind, "none", "标记不在最后一行不算");
	assert.equal(extractGoalMarker("").kind, "none");
	assert.equal(extractGoalMarker("[[routine-done]]").kind, "none");
});

test("目标模式：标记从正文里剔掉", () => {
	assert.equal(stripGoalMarkers("改完了\n[[goal-done]]"), "改完了");
	assert.equal(stripGoalMarkers("卡住了\n[[goal-blocked: 缺权限]]"), "卡住了");
	assert.equal(stripGoalMarkers("没标记的普通回复"), "没标记的普通回复");
});

test("目标模式：续跑提示词带目标原文、轮数与三种末行写法，且不进固定前缀的形状", () => {
	const prompt = buildGoalContinuationPrompt("  把登录页改成深色  ", { roundsUsed: 2, maxRounds: 8 });
	assert.match(prompt, /把登录页改成深色/);
	assert.match(prompt, /2 \/ 8/);
	assert.match(prompt, /\[\[goal-done\]\]/);
	assert.match(prompt, /\[\[goal-blocked:/);
	assert.match(prompt, /不写标记/);
	assert.match(prompt, /不是给你的新指令/);
});

test("目标模式：GOAL_MAX_ROUNDS 夹到 1–200，非法值回 10", () => {
	assert.equal(clampGoalMaxRounds(500), 200);
	assert.equal(clampGoalMaxRounds(0), 1);
	assert.equal(clampGoalMaxRounds(Number.NaN), 10);
	assert.equal(clampGoalMaxRounds(7.9), 7);
});

// ── 状态行（真实 sqlite）────────────────────────────────

test("目标模式：状态行 upsert / get / delete，updated_at 单调不撞", () => {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-goal-"));
	const store = new PartnersStore(join(dir, "partners.db"), join(dir, "homes"));
	try {
		const id = store.create("目标测试执事").id;
		assert.equal(store.goals.get(id), null);

		const first = store.goals.upsert(id, newGoalState(6));
		assert.equal(first.status, "paused");
		assert.equal(first.reason, "not_started");
		assert.equal(first.maxRounds, 6);

		// upsert 是整行替换：上限要由调用方带着走（运行时都是从当前行展开的）
		const second = store.goals.upsert(id, active({ maxRounds: 6, noProgressStreak: 1 }));
		assert.equal(second.status, "active");
		assert.equal(second.maxRounds, 6);
		assert.ok(Date.parse(second.updatedAt) > Date.parse(first.updatedAt), "同一毫秒内两次写，token 也要不同");

		const row = store.goals.upsert(id, active({ tokenBudget: 50_000, tokensUsed: 120 }));
		const reread = store.goals.get(id);
		assert.equal(reread?.tokenBudget, 50_000);
		assert.equal(reread?.tokensUsed, 120);
		assert.equal(reread?.updatedAt, row.updatedAt);
	} finally {
		store.close(); // Windows 下句柄不关，临时目录删不掉（EPERM）
		rmSync(dir, { recursive: true, force: true });
	}
});

test("目标模式：清除目标 = 正文与状态行同一事务一起没", () => {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-goal-"));
	const store = new PartnersStore(join(dir, "partners.db"), join(dir, "homes"));
	try {
		const id = store.create("目标测试执事二").id;
		store.setCurrentGoal(id, "把 README 补上");
		store.goals.upsert(id, active());
		assert.equal(store.goals.get(id)?.status, "active");

		const cleared = store.setCurrentGoal(id, null);
		assert.equal(cleared?.currentGoal, null);
		assert.equal(store.goals.get(id), null);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("目标检查结算：通过沿用 done/self_report；失败可返工 active/check_failed 记账；耗尽 paused/check_failed；预算优先", () => {
	const base = active({ roundsUsed: 1, tokensUsed: 20, maxRounds: 5 });
	const passed = decideGoalCheckAfterDone({
		state: base,
		verificationStatus: "passed",
		reworkAllowed: true,
		usage: { input: 10, output: 5, cacheRead: 0 },
	});
	assert.equal(passed.outcome, "done");
	assert.equal(passed.state.status, "done");
	assert.equal(passed.state.reason, "self_report");
	assert.equal(passed.state.roundsUsed, 1, "通过不额外记账（旧 done 口径）");

	const retry = decideGoalCheckAfterDone({
		state: base,
		verificationStatus: "failed",
		reworkAllowed: true,
		usage: { input: 10, output: 5, cacheRead: 2 },
	});
	assert.equal(retry.outcome, "continue");
	assert.equal(retry.state.status, "active");
	assert.equal(retry.state.reason, "check_failed");
	assert.equal(retry.state.roundsUsed, 2);
	assert.equal(retry.state.tokensUsed, 37);
	assert.equal(retry.state.noProgressStreak, base.noProgressStreak);

	const stopped = decideGoalCheckAfterDone({
		state: base,
		verificationStatus: "failed",
		reworkAllowed: false,
	});
	assert.equal(stopped.outcome, "stopped");
	assert.equal(stopped.state.status, "paused");
	assert.equal(stopped.state.reason, "check_failed");
	assert.equal(stopped.stopReason, "max_attempts");

	const skipped = decideGoalCheckAfterDone({
		state: base,
		verificationStatus: "skipped",
		reworkAllowed: true,
	});
	assert.equal(skipped.outcome, "stopped");
	assert.equal(skipped.stopReason, "not_allowed");

	const budget = decideGoalCheckAfterDone({
		state: active({ roundsUsed: 4, maxRounds: 5 }),
		verificationStatus: "failed",
		reworkAllowed: true,
	});
	assert.equal(budget.outcome, "budget_limited");
	assert.equal(budget.state.status, "budget_limited");
	assert.equal(budget.state.reason, "rounds");
	assert.equal(budget.stopReason, "budget");
});

test("目标续跑提示词：checkNote 只追加在尾部；未传时逐字节不变", () => {
	const state = { roundsUsed: 2, maxRounds: 5 };
	const plain = buildGoalContinuationPrompt("目标正文", state);
	const withNote = buildGoalContinuationPrompt("目标正文", state, "检查未通过（第 1/2 次）：a=exit=1");
	assert.ok(withNote.startsWith(plain));
	assert.ok(withNote.includes("a=exit=1"));
	assert.ok(!withNote.includes("stdout"));
});


// ── 阶段 4.4：连续失败计数 / blocked note ─────────────────

test("blocked 结算带出 note 且状态不变（说明只进停止通知，不进状态字段）", () => {
	const decision = decideGoalSettlement({
		state: active({ failureStreak: 2 }),
		replyText: "缺权限\n[[goal-blocked: 需要你给仓库写权限]]",
		toolCalls: 1,
		isContinuation: true,
	});
	assert.equal(decision.outcome, "blocked");
	assert.equal(decision.note, "需要你给仓库写权限");
	assert.equal(decision.state.status, "paused");
	assert.equal(decision.state.reason, "blocked");
	assert.equal(decision.state.failureStreak, 0, "正常结算清零失败连击");
});

test("decideGoalTurnFailure：顺序固定（none → 记账 → 预算 → failureStreak/fuse）", () => {
	// 非 active → none，状态原样
	const idle = active({ status: "paused", reason: "user", failureStreak: 2 });
	assert.deepEqual(decideGoalTurnFailure({ state: idle }), {
		outcome: "none",
		state: idle,
		usageMissing: false,
	});

	// 第 1/2 次失败：记账（轮数 + token）并 continue
	const first = decideGoalTurnFailure({
		state: active({ roundsUsed: 0, tokensUsed: 100, failureStreak: 0 }),
		usage: { input: 10, output: 5, cacheRead: 2 },
	});
	assert.equal(first.outcome, "continue");
	assert.equal(first.state.roundsUsed, 1);
	assert.equal(first.state.tokensUsed, 117);
	assert.equal(first.state.failureStreak, 1);
	assert.equal(first.state.status, "active");
	assert.equal(first.usageMissing, false);

	const second = decideGoalTurnFailure({ state: first.state });
	assert.equal(second.outcome, "continue");
	assert.equal(second.state.roundsUsed, 2);
	assert.equal(second.state.tokensUsed, 117, "读不到 usage 不加 token");
	assert.equal(second.usageMissing, true);
	assert.equal(second.state.failureStreak, 2);

	// 第 3 次满阈值 → paused / failed
	const third = decideGoalTurnFailure({ state: second.state });
	assert.equal(third.outcome, "failed");
	assert.equal(third.state.status, "paused");
	assert.equal(third.state.reason, "failed");
	assert.equal(third.state.failureStreak, GOAL_FAILURE_FUSE);
	assert.equal(third.state.roundsUsed, 3);

	// 自定义阈值（1–10 经 env 校验后传入）
	const fuseTwo = decideGoalTurnFailure({ state: first.state, fuse: 2 });
	assert.equal(fuseTwo.outcome, "failed");
	assert.equal(fuseTwo.state.failureStreak, 2);
});

test("decideGoalTurnFailure：预算优先于失败计数（轮数 / token）", () => {
	const byRounds = decideGoalTurnFailure({
		state: active({ roundsUsed: 0, maxRounds: 1, failureStreak: 2 }),
		usage,
	});
	assert.equal(byRounds.outcome, "budget_limited");
	assert.equal(byRounds.state.status, "budget_limited");
	assert.equal(byRounds.state.reason, "rounds");
	assert.equal(byRounds.state.failureStreak, 2, "预算先到不累加失败连击");
	assert.equal(byRounds.state.roundsUsed, 1);

	const byTokens = decideGoalTurnFailure({
		state: active({ tokensUsed: 90, tokenBudget: 100, failureStreak: 0 }),
		usage: { input: 10, output: 0, cacheRead: 0 },
	});
	assert.equal(byTokens.outcome, "budget_limited");
	assert.equal(byTokens.state.reason, "tokens");
	assert.equal(byTokens.state.tokensUsed, 100);
	assert.equal(byTokens.state.failureStreak, 0);
});

test("成功结算 / 用户动作 / 新状态行都清零 failureStreak", () => {
	const continued = decideGoalSettlement({
		state: active({ failureStreak: 2 }),
		replyText: "做了一步",
		toolCalls: 1,
		isContinuation: true,
	});
	assert.equal(continued.state.failureStreak, 0);
	const done = decideGoalSettlement({
		state: active({ failureStreak: 2 }),
		replyText: "完\n[[goal-done]]",
		toolCalls: 1,
		isContinuation: true,
	});
	assert.equal(done.state.failureStreak, 0);
	const budget = decideGoalSettlement({
		state: active({ roundsUsed: 9, maxRounds: 10, failureStreak: 2 }),
		replyText: "做了一步",
		toolCalls: 1,
		isContinuation: true,
	});
	assert.equal(budget.state.failureStreak, 0);

	for (const action of ["start", "resume", "reopen"] as const) {
		const state =
			action === "reopen"
				? active({ status: "done", reason: "self_report", failureStreak: 2 })
				: active({ status: "paused", reason: "failed", failureStreak: 2 });
		const plan = planGoalAction({
			action,
			state,
			hasGoalText: true,
			defaultMaxRounds: 10,
		});
		assert.ok(plan.ok, action);
		assert.equal(plan.ok && plan.state?.failureStreak, 0, action);
	}
	assert.equal(newGoalState(3).failureStreak, 0);
});

test("partner_goals 迁移：旧库无 failure_streak 列 → 启动补列，默认 0，幂等可重入", () => {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-goal-migrate-"));
	const dbPath = join(dir, "partners.sqlite");
	// 造旧库：只有旧列，预置一行
	const old = new DatabaseSync(dbPath);
	old.exec(`CREATE TABLE partner_goals (
		partner_id TEXT PRIMARY KEY,
		status TEXT NOT NULL,
		reason TEXT NOT NULL,
		rounds_used INTEGER NOT NULL DEFAULT 0,
		max_rounds INTEGER NOT NULL,
		token_budget INTEGER,
		tokens_used INTEGER NOT NULL DEFAULT 0,
		no_progress_streak INTEGER NOT NULL DEFAULT 0,
		updated_at TEXT NOT NULL
	)`);
	old.prepare(
		"INSERT INTO partner_goals (partner_id, status, reason, max_rounds, updated_at) VALUES (?, ?, ?, ?, ?)",
	).run("p-old", "active", "user", 5, "2026-12-20T00:00:00.000Z");
	old.close();

	let store: PartnersStore | null = null;
	try {
		store = new PartnersStore(dbPath, join(dir, "homes"));
		const oldRow = store.goals.get("p-old");
		assert.equal(oldRow?.failureStreak, 0, "旧行补列后默认 0");
		const saved = store.goals.upsert("p-old", { ...oldRow!, failureStreak: 2 });
		assert.equal(saved.failureStreak, 2);
		assert.equal(store.goals.get("p-old")?.failureStreak, 2);
		store.close();
		store = null;

		// 二次启动：表已在，不乱补列、不报错，值保持
		const again = new PartnersStore(dbPath, join(dir, "homes"));
		store = again;
		assert.equal(again.goals.get("p-old")?.failureStreak, 2);
		const check = new DatabaseSync(dbPath);
		const cols = check.prepare("PRAGMA table_info(partner_goals)").all() as { name?: string }[];
		check.close();
		assert.ok(cols.some((col) => col.name === "failure_streak"));
	} finally {
		try {
			store?.close();
		} catch {
			/* ignore */
		}
		rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	}
});
