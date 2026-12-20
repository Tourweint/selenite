import assert from "node:assert/strict";
import { test } from "node:test";
import {
	adjustDependencies,
	applySuggestionEdit,
	applySuggestionToggle,
	canDependOn,
	cancelRestoreRequirement,
	createEditItems,
	normalizeSuggestionForCommit,
	restoreDraftAction,
	suggestionCardView,
	validateEditedSuggestion,
} from "../web/split-suggest-view.js";
import {
	DEFAULT_REQUEST_TIMEOUT_MS,
	parseRequestInit,
} from "../web/request-timeout.js";

/**
 * 阶段 2.7 自动拆解前端纯函数（2026-12-20）：
 * 依赖候选只能更靠前且已勾选 / 取消勾选清下游依赖 / 编辑态规范化 / 前端预校验 /
 * 建议卡展示数据 / 刷新恢复动作 / 取消恢复输入框原文。
 */

const SUGGESTION = {
	suggestionId: "11111111-1111-4111-8111-111111111111",
	status: "pending",
	requirement: "把 README 过一遍并修掉过期命令",
	projectId: "proj-1",
	items: [
		{
			draftId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			title: "调研",
			instruction: "先梳理现状",
			doneWhen: "列出要点",
			writes: [],
			dependsOn: [],
		},
		{
			draftId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
			title: "实现",
			instruction: "按要点修改",
			doneWhen: "测试通过",
			writes: ["README.md"],
			dependsOn: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
		},
		{
			draftId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
			title: "复核",
			instruction: "复核改动",
			doneWhen: "无遗漏",
			writes: [],
			dependsOn: ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"],
		},
	],
	risks: ["可能多改一处"],
	estimatedConcurrency: 2,
	createdAt: 1,
	expiresAt: 2,
	committedAt: null,
	result: null,
	error: null,
};

test("依赖候选：只能指向更靠前且已勾选的项；自身 / 后面 / 未勾选都不行", () => {
	const items = createEditItems(SUGGESTION);
	assert.equal(canDependOn(items, 1, 0), true);
	assert.equal(canDependOn(items, 0, 0), false, "不能依赖自己");
	assert.equal(canDependOn(items, 0, 1), false, "不能依赖后面的项");
	assert.equal(canDependOn(items, 2, 1), true);
	const unchecked = applySuggestionToggle(items, items[1].draftId, false);
	assert.equal(canDependOn(unchecked, 2, 1), false, "未勾选的项不能当依赖");
	assert.equal(canDependOn(items, 2, 99), false, "越界不行");
});

test("取消勾选某条：自动清掉后续项对它的依赖（不可变，不改原数组）", () => {
	const items = createEditItems(SUGGESTION);
	const next = applySuggestionToggle(items, items[1].draftId, false);
	assert.equal(items[1].checked, true, "原数组不变");
	assert.equal(next[1].checked, false);
	assert.deepEqual(next[2].dependsOn, [], "下游依赖被清理");
	assert.deepEqual(next[0].dependsOn, []);
	// 重新勾选不会凭空恢复被清掉的下游依赖
	const rechecked = applySuggestionToggle(next, items[1].draftId, true);
	assert.equal(rechecked[1].checked, true);
	assert.deepEqual(rechecked[2].dependsOn, []);

	const directly = adjustDependencies(items, 0, false);
	assert.equal(directly[0].checked, false);
	assert.deepEqual(directly[1].dependsOn, [], "清掉后续直接依赖");
	// 3 号依赖 2 号 → 2 号仍勾选，不清；0 号被清则 2 号没直接依赖 0，不动
	assert.deepEqual(directly[2].dependsOn, [items[1].draftId]);
});

test("编辑：applySuggestionEdit 不可变；normalizeSuggestionForCommit 去未勾选、保顺序、裁剪空白", () => {
	const items = createEditItems(SUGGESTION);
	const edited = applySuggestionEdit(items, items[0].draftId, {
		title: "  新标题  ",
		instruction: "  新要求  ",
		doneWhen: "  新标准  ",
		writes: ["  a.ts  ", "", "a.ts", "b.ts"],
	});
	assert.equal(items[0].title, "调研", "原数组不变");
	assert.equal(edited[0].title, "  新标题  ");
	assert.deepEqual(edited[0].writes, ["a.ts", "b.ts"]);

	const toggled = applySuggestionToggle(edited, items[1].draftId, false);
	const commit = normalizeSuggestionForCommit(toggled);
	assert.equal(commit.length, 2, "去掉未勾选");
	assert.deepEqual(
		commit.map((item) => item.draftId),
		[items[0].draftId, items[2].draftId],
		"保留原顺序",
	);
	assert.equal(commit[0].title, "新标题");
	assert.equal(commit[0].instruction, "新要求");
	assert.equal(commit[0].doneWhen, "新标准");
	assert.deepEqual(commit[0].writes, ["a.ts", "b.ts"]);
	assert.deepEqual(commit[1].dependsOn, [], "上游取消后规范化带着已清依赖");
});

test("前端预校验：1–5 条、必填、依赖只能引用前面且已勾选的项", () => {
	const items = createEditItems(SUGGESTION);
	assert.equal(validateEditedSuggestion(items).ok, true);

	const empty = validateEditedSuggestion(items.map((item) => ({ ...item, checked: false })));
	assert.equal(empty.ok, false);

	const missingTitle = applySuggestionEdit(items, items[0].draftId, { title: "   " });
	const badTitle = validateEditedSuggestion(missingTitle);
	assert.equal(badTitle.ok, false);
	assert.match(badTitle.error, /标题/);

	const badDep = applySuggestionEdit(items, items[0].draftId, {
		dependsOn: [items[1].draftId],
	});
	const badDepResult = validateEditedSuggestion(badDep);
	assert.equal(badDepResult.ok, false);
	assert.match(badDepResult.error, /依赖/);

	// 绕过 toggle 的自动清理，手工造出「后续项还依赖未勾选项」的脏状态 → 校验兜底
	const danglingItems = applySuggestionEdit(items, items[0].draftId, { checked: false });
	const dangling = validateEditedSuggestion(danglingItems);
	assert.equal(dangling.ok, false, "后续项还依赖未勾选的项 → 校验失败");
	// 正常 toggle 会自动清理下游依赖，校验通过
	const cleaned = applySuggestionToggle(items, items[0].draftId, false);
	assert.equal(validateEditedSuggestion(cleaned).ok, true);
});

test("建议卡展示数据：风险 / 并发 / 每条依赖候选只列前面已勾选的项", () => {
	const items = createEditItems(SUGGESTION);
	const unchecked = applySuggestionToggle(items, items[0].draftId, false);
	const view = suggestionCardView(SUGGESTION, unchecked);
	assert.equal(view.suggestionId, SUGGESTION.suggestionId);
	assert.equal(view.requirement, SUGGESTION.requirement);
	assert.deepEqual(view.risks, ["可能多改一处"]);
	assert.equal(view.estimatedConcurrency, 2);
	assert.equal(view.items.length, 3);
	assert.deepEqual(view.items[0].dependencyCandidates, []);
	assert.deepEqual(
		view.items[1].dependencyCandidates,
		[],
		"第 0 项未勾选，不列为候选",
	);
	assert.deepEqual(
		view.items[2].dependencyCandidates.map((item) => item.draftId),
		[items[1].draftId],
	);
});

test("刷新恢复动作：pending=show-card / expired·canceled·failed=restore-input / committed=navigate / 其它=clear", () => {
	assert.deepEqual(restoreDraftAction({ ...SUGGESTION, status: "pending" }), { action: "show-card" });
	assert.deepEqual(restoreDraftAction({ ...SUGGESTION, status: "expired" }), {
		action: "restore-input",
		requirement: SUGGESTION.requirement,
	});
	assert.deepEqual(restoreDraftAction({ ...SUGGESTION, status: "canceled" }), {
		action: "restore-input",
		requirement: SUGGESTION.requirement,
	});
	assert.deepEqual(restoreDraftAction({ ...SUGGESTION, status: "failed" }), {
		action: "restore-input",
		requirement: SUGGESTION.requirement,
	});
	assert.deepEqual(
		restoreDraftAction({
			...SUGGESTION,
			status: "committed",
			result: {
				parentTicketId: "T-parent",
				tickets: [
					{
						draftId: SUGGESTION.items[0].draftId,
						ticketId: "T-child",
						parentTicketId: "T-parent",
						dependsOn: [],
					},
				],
			},
		}),
		{ action: "navigate", ticketId: "T-parent", parentTicketId: "T-parent" },
	);
	assert.deepEqual(restoreDraftAction(null), { action: "clear" });
});

test("取消恢复输入框原文（纯函数）：返回建议里的 requirement 文本", () => {
	assert.equal(cancelRestoreRequirement(SUGGESTION), "把 README 过一遍并修掉过期命令");
	assert.equal(cancelRestoreRequirement({ requirement: "" }), "");
	assert.equal(cancelRestoreRequirement(null), "");
});

test("request 超时参数解析：缺省 5000ms，显式 timeoutMs 不透传给 fetch", () => {
	assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 5000);
	const defaulted = parseRequestInit({ method: "POST", body: "{}" });
	assert.equal(defaulted.timeoutMs, 5000);
	assert.deepEqual(defaulted.fetchInit, { method: "POST", body: "{}" });

	const explicit = parseRequestInit({ timeoutMs: 35000, method: "POST" });
	assert.equal(explicit.timeoutMs, 35000);
	assert.deepEqual(explicit.fetchInit, { method: "POST" });
	assert.equal("timeoutMs" in explicit.fetchInit, false);

	const empty = parseRequestInit();
	assert.equal(empty.timeoutMs, 5000);
	assert.deepEqual(empty.fetchInit, {});
});
