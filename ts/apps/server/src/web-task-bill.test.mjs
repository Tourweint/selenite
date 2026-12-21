import assert from "node:assert/strict";
import { test } from "node:test";
import {
	billBriefLine,
	billCardHtml,
	failureTextOf,
	formatCalls,
	formatDurationMs,
	formatTokens,
	stuckSummaryOf,
} from "../web/task-bill-model.js";

/**
 * 任务账单前端纯函数（2026-12-20）：未知（null）与 0 分开显示；四格卡与行摘要。
 */

test("格式化：null=未采集/未记录，0 照常显示 0", () => {
	assert.equal(formatTokens(null), "未采集");
	assert.equal(formatTokens(undefined), "未采集");
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(1234), "1.2k");
	assert.equal(formatTokens(2_500_000), "2.5M");

	assert.equal(formatDurationMs(null), "未记录");
	assert.equal(formatDurationMs(0), "0 秒");
	assert.equal(formatDurationMs(45_000), "45 秒");
	assert.equal(formatDurationMs(90_000), "1 分 30 秒");
	assert.equal(formatDurationMs(3_600_000), "1 小时");

	assert.equal(formatCalls(null), "未记录");
	assert.equal(formatCalls(0), "0 次");
	assert.equal(formatCalls(3), "3 次");
});

test("卡在哪：结构化投影 → 等你 / 文件租约 / 失败点", () => {
	assert.equal(stuckSummaryOf({ waitingFor: "user", status: "needs_you" }).main, "等你回复");
	assert.equal(
		stuckSummaryOf({ waitingFor: "file_lease", status: "dispatching", waitingOn: "src/a.ts" }).main,
		"等文件 src/a.ts",
	);
	const failed = stuckSummaryOf({
		waitingFor: "none",
		status: "failed",
		error: "有 task 失败",
		failure: { taskSeq: 1, taskSlug: "build", attempt: 2, failureClass: "timeout" },
	});
	assert.equal(failed.main, "失败");
	assert.match(failed.detail, /失败点：超时 · 任务 build · 第 2 次/);
	assert.equal(failureTextOf(null), "");
});

test("账单卡：四格都在，未采集 / 未记录与 0 分得开", () => {
	const unknownHtml = billCardHtml({
		partial: true,
		tokens: null,
		elapsed: { elapsedMs: 30_000, activeMs: null, queueMs: null, attempts: 0 },
		tools: { calls: null, errors: null, source: "unrecorded" },
		stuck: { waitingFor: "user", status: "needs_you" },
	});
	for (const label of ["模型用量", "耗时", "工具调用", "卡在哪"]) {
		assert.ok(unknownHtml.includes(label), `账单卡缺 ${label}`);
	}
	assert.match(unknownHtml, /data-kind="tokens" data-unknown="1"/);
	assert.ok(unknownHtml.includes("未采集"));
	assert.ok(unknownHtml.includes("未记录"));
	assert.ok(unknownHtml.includes("部分数据"));

	const zeroHtml = billCardHtml({
		partial: false,
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		elapsed: { elapsedMs: 0, activeMs: 0, queueMs: 0, attempts: 1 },
		tools: { calls: 0, errors: 0, source: "recorded" },
		stuck: { waitingFor: "none", status: "done" },
	});
	assert.ok(zeroHtml.includes('<span class="tb-value">0</span>'));
	assert.ok(zeroHtml.includes("0 秒"));
	assert.ok(zeroHtml.includes("0 次"));
	assert.ok(!zeroHtml.includes("未采集"));
	assert.ok(!zeroHtml.includes("未记录"));
	assert.equal(billCardHtml(null), "");
});

test("行摘要：有 brief 才渲染；未知项不伪装成 0", () => {
	assert.equal(billBriefLine(null), "");
	const line = billBriefLine({ tokens: 1200, calls: 3, elapsedMs: 60_000, partial: false });
	assert.equal(line, "用量 1.2k · 工具 3 次 · 耗时 1 分钟");
	const unknown = billBriefLine({ tokens: null, calls: null, elapsedMs: 0, partial: true });
	assert.equal(unknown, "用量 未采集 · 工具 未记录 · 耗时 0 秒");
});
