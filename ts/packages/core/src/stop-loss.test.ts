import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildStopLine,
	sanitizeStopNote,
	StopDeduper,
	TAKEOVER_HINT_TEXT,
	ticketBudgetLine,
} from "./stop-loss.ts";

test("ticketBudgetLine：沿用旧前缀与字段，按动作追加组效果；groupEffect=false 逐字节旧行", () => {
	const budget = { maxTokens: 100, maxMinutes: 30, maxToolCalls: 200 };
	const spent = { tokens: 120, minutes: 2, toolCalls: 5 };
	assert.equal(
		ticketBudgetLine("pause", budget, spent, false),
		"【预算】超限（pause）：tokens=120/100，minutes=2/30，toolCalls=5/200",
	);
	assert.equal(
		ticketBudgetLine("pause", budget, spent),
		"【预算】超限（pause）：tokens=120/100，minutes=2/30，toolCalls=5/200；本组已暂停后续派单",
	);
	assert.equal(
		ticketBudgetLine("degrade", budget, spent, true),
		"【预算】超限（degrade）：tokens=120/100，minutes=2/30，toolCalls=5/200；父汇总已跳过",
	);
	assert.equal(
		ticketBudgetLine("escalate", budget, spent, true),
		"【预算】超限（escalate）：tokens=120/100，minutes=2/30，toolCalls=5/200；等待主人决定是否继续",
	);
});

test("buildStopLine：各 cause 固定模板只含枚举 / 数字，不含正文", () => {
	const blocked = buildStopLine({ cause: "goal_blocked", note: "缺仓库写权限" });
	assert.match(blocked, /【止损】目标暂停：需要你介入 —— 缺仓库写权限/);
	assert.match(blocked, /恢复提示/);
	assert.match(blocked, /不会自动重试/);

	const emptyBlocked = buildStopLine({ cause: "goal_blocked", note: " \n\t " });
	assert.match(emptyBlocked, /需要你介入/);
	assert.ok(!emptyBlocked.includes(" —— "), "空说明不拼破折号段");

	const budget = buildStopLine({
		cause: "goal_budget",
		reason: "rounds",
		roundsUsed: 3,
		maxRounds: 3,
		tokensUsed: 1200,
		tokenBudget: 50_000,
	});
	assert.match(budget, /预算耗尽（rounds）/);
	assert.match(budget, /rounds=3\/3/);
	assert.match(budget, /tokens=1200\/50000/);
	assert.match(budget, /不会自动恢复或花钱/);

	const noProgress = buildStopLine({
		cause: "goal_no_progress",
		roundsUsed: 3,
		maxRounds: 6,
		streak: 3,
	});
	assert.match(noProgress, /连续 3 次零工具调用/);
	assert.match(noProgress, /rounds=3\/6/);

	const failed = buildStopLine({
		cause: "goal_failed",
		roundsUsed: 3,
		maxRounds: 10,
		streak: 3,
		threshold: 3,
	});
	assert.match(failed, /连续失败 3\/3 次/);
	assert.match(failed, /rounds=3\/10/);

	const check = buildStopLine({
		cause: "check_failed",
		note: "检查未通过（2/2 次）：missing=exit=1",
	});
	assert.match(check, /检查未通过（2\/2 次）：missing=exit=1/);
	assert.match(check, /恢复提示/);

	assert.equal(buildStopLine({ cause: "worker_failure_streak" }), TAKEOVER_HINT_TEXT);
	assert.match(TAKEOVER_HINT_TEXT, /连着 3 次没解决/);
});

test("blocked 说明清洗：换行压单行、空白压缩、trim、≤200 字截断加 …", () => {
	assert.equal(sanitizeStopNote("  需要你\n给\t仓库   写权限  "), "需要你 给 仓库 写权限");
	const long = "甲".repeat(250);
	const cut = sanitizeStopNote(long);
	assert.equal([...cut].length, 200);
	assert.ok(cut.endsWith("…"));
	assert.equal(sanitizeStopNote(""), "");
});

test("StopDeduper：同 key 只真一次，reset 后可再报", () => {
	const deduper = new StopDeduper();
	assert.equal(deduper.shouldReport("ticket-group:g1:budget:pause"), true);
	assert.equal(deduper.shouldReport("ticket-group:g1:budget:pause"), false);
	assert.equal(deduper.shouldReport("ticket:t1:escalate"), true);
	assert.equal(deduper.shouldReport(""), false, "空 key 不落表");
	deduper.reset();
	assert.equal(deduper.shouldReport("ticket-group:g1:budget:pause"), true);
});
