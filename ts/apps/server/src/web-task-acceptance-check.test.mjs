import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ACCEPTANCE_DISCLAIMER,
	acceptanceCardHtml,
	acceptanceErrorText,
	acceptanceMetaLine,
	acceptanceRunButtonText,
	canRunAcceptanceCheck,
} from "../web/task-acceptance-check.js";

/**
 * 阶段 2.3 验收检查前端纯函数：免责声明、纯文本转义、可见条件、按钮态与错误提示。
 */

const CHECK = {
	checkedAt: "2026-12-20T00:00:00.000Z",
	trigger: "auto",
	report: "结论（参考）\n已核实：src/a.ts",
	toolsUsed: 3,
	durationMs: 12_000,
	truncated: false,
};

test("卡片：固定免责声明 + meta + 纯文本转义（不执行 HTML / Markdown 脚本或链接）", () => {
	const html = acceptanceCardHtml(
		{ ...CHECK, report: "结论\n<script>alert(1)</script> [link](javascript:alert(1)) <b>x</b>" },
		{ capability: true, children: [{ status: "done" }], ticketId: "P-1" },
	);
	assert.ok(html.includes(ACCEPTANCE_DISCLAIMER));
	assert.ok(html.includes("不是验收门槛"));
	assert.ok(html.includes("2026-12-20T00:00:00.000Z"));
	assert.ok(html.includes("自动"));
	assert.ok(html.includes("3 次工具调用"));
	assert.ok(html.includes("12 秒"));
	assert.ok(html.includes("未截断"));
	assert.ok(!html.includes("<script>"));
	assert.ok(html.includes("&lt;script&gt;"));
	assert.ok(!html.includes("<a "));
	assert.ok(!html.includes("<b>"));
	assert.ok(html.includes("&lt;b&gt;"));

	const truncatedHtml = acceptanceCardHtml(
		{ ...CHECK, trigger: "manual", truncated: true, durationMs: 65_000 },
		{ capability: true, children: [], ticketId: "P-1" },
	);
	assert.ok(truncatedHtml.includes("手动"));
	assert.ok(truncatedHtml.includes("已截断"));
	assert.ok(truncatedHtml.includes("1 分 5 秒"));
	assert.ok(acceptanceMetaLine({ ...CHECK, truncated: true }).includes("已截断"));
});

test("可见条件：开关关 / 无能力不渲染；无报告时仅能力开 + 有子票 + 子票全终态才渲染按钮", () => {
	assert.equal(acceptanceCardHtml(CHECK, { capability: false, children: [], ticketId: "P-1" }), "");
	assert.equal(acceptanceCardHtml(null, { capability: false, children: [{ status: "done" }], ticketId: "P-1" }), "");

	// 无子票 / 非父票：不渲染按钮
	assert.equal(canRunAcceptanceCheck({ capability: true, children: [] }), false);
	assert.equal(acceptanceCardHtml(null, { capability: true, children: [], ticketId: "P-1" }), "");

	// 有子票未终态：不渲染按钮
	assert.equal(canRunAcceptanceCheck({ capability: true, children: [{ status: "done" }, { status: "dispatching" }] }), false);
	assert.equal(
		acceptanceCardHtml(null, {
			capability: true,
			children: [{ status: "done" }, { status: "dispatching" }],
			ticketId: "P-1",
		}),
		"",
	);

	// 全终态（done / failed / aborted / needs_you / idle）：渲染按钮
	for (const status of ["done", "failed", "aborted", "needs_you", "idle"]) {
		assert.equal(canRunAcceptanceCheck({ capability: true, children: [{ status }] }), true, status);
	}
	const html = acceptanceCardHtml(null, {
		capability: true,
		children: [{ status: "done" }, { status: "failed" }],
		ticketId: "P-1",
	});
	assert.ok(html.includes(ACCEPTANCE_DISCLAIMER));
	assert.ok(html.includes("data-run-acceptance-check=\"P-1\""));
	assert.ok(html.includes("运行验收检查"));
	assert.ok(html.includes("data-acceptance-error"));
});

test("按钮态与错误提示：检查中「检查中…」、错误枚举 → 一行人话；不触碰状态灯文案", () => {
	assert.equal(acceptanceRunButtonText(true), "检查中…");
	assert.equal(acceptanceRunButtonText(false), "运行验收检查");
	assert.equal(acceptanceErrorText({ status: 409, error: "check_in_progress" }), "已有检查正在进行，稍等再看结果。");
	assert.equal(
		acceptanceErrorText({ status: 502, error: "acceptance_check_failed", reason: "timeout" }),
		"检查没完成：检查超时，可以再点一次重试。",
	);
	assert.equal(
		acceptanceErrorText({ status: 502, reason: "model_unavailable" }),
		"检查没完成：模型不可用，可以再点一次重试。",
	);
	assert.equal(
		acceptanceErrorText({ status: 400, error: "children_not_terminal" }),
		"还有子任务没收尾，收尾后再试。",
	);
	assert.equal(acceptanceErrorText({ status: 0 }), "检查没跑成，请稍后再试。");
	// 不包含状态灯 / 终态标签的改写
	const all = [
		ACCEPTANCE_DISCLAIMER,
		acceptanceCardHtml(CHECK, { capability: true, children: [], ticketId: "P-1" }),
	].join("");
	assert.ok(!all.includes("已完成"));

	// 报告卡片优先于按钮（有报告不再渲染运行按钮）
	const withReport = acceptanceCardHtml(CHECK, {
		capability: true,
		children: [{ status: "done" }],
		ticketId: "P-1",
	});
	assert.ok(!withReport.includes("data-run-acceptance-check"));
});
