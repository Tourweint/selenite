import assert from "node:assert/strict";
import { test } from "node:test";
import { isSyntheticContextText, syntheticContextClean, taskReportBody, taskReportMirrorBody, taskTicketIdsOfText } from "../web/msg-context.js";

/**
 * 合成上下文消息的判型与清理（2026-11-30 最终口径）：
 * 只认"以指定前缀开头"的正文；中间的同样字样、真实插话都不命中；
 * 清理后只留汇报正文，不出现任何中括号前缀。
 */

test("两种唤醒前缀都命中（原文含多行 / 两段都带）", () => {
	assert.equal(isSyntheticContextText("[Scheduled run context] 定时轮到了"), true);
	assert.equal(isSyntheticContextText("[Delegation wake context]\n工单 t-1 已结束"), true);
	assert.equal(
		isSyntheticContextText("[Scheduled run context]\n[Delegation wake context]\n继续说"),
		true,
	);
});

test("前导空白不影响判型（落库文本可能带换行）", () => {
	assert.equal(isSyntheticContextText("\n  [Scheduled run context] x"), true);
});

test("中间出现不算、其它方括号指令不算", () => {
	assert.equal(isSyntheticContextText("我贴了一段日志：[Delegation wake context] 完"), false);
	assert.equal(isSyntheticContextText("[后台任务] 起床了"), false);
	assert.equal(isSyntheticContextText("Scheduled run context 不是前缀"), false);
});

test("「[插话]」是真实用户内容，绝不能被误伤", () => {
	assert.equal(isSyntheticContextText("[插话]帮我把这个改一下"), false);
	assert.equal(isSyntheticContextText("[插话] [Delegation wake context] 抄的"), false);
});

test("非字符串输入不命中", () => {
	assert.equal(isSyntheticContextText(null), false);
	assert.equal(isSyntheticContextText(undefined), false);
	assert.equal(isSyntheticContextText(123), false);
});

test("五种唤醒前缀都认，清理后只剩汇报正文（无中括号）", () => {
	const prompt = [
		"[Delegation wake context]",
		"turnAuthority: autonomous",
		"",
		"以下后台任务有新的消息，已写进本会话。逐条读，不要假设完成：",
		"",
		"本批消息：",
		"- 会话 3f2a91（done）：【任务 t-3f2a91ffffff】已完成：示例汇报一",
		"- 会话 8c04d2（failed）：【任务 t-8c04d2abcdef】未完成：示例汇报二",
		"  落点：runs/3f2a91/task-1",
	].join("\n");
	const cleaned = syntheticContextClean(prompt);
	assert.deepEqual(cleaned.ticketIds, ["t-3f2a91ffffff", "t-8c04d2abcdef"]);
	assert.equal(cleaned.body, "已完成：示例汇报一\n未完成：示例汇报二");
	assert.ok(!/[\[\]【】]/.test(cleaned.body), "正文不能残留任何中括号标记");
	assert.equal(syntheticContextClean("[Escalation wake context]\nturnAuthority: autonomous\n\n本批上报：\n- 单 t-1（前端）：要 5 块钱").body, "要 5 块钱");
});

test("定时轮没有工单时按「后台任务」正文清理；没有汇报的派活唤醒不出正文", () => {
	const scheduled = syntheticContextClean(
		"[Scheduled run context]\nturnAuthority: autonomous\n\n到点看看天气",
	);
	assert.equal(scheduled.kind, "scheduled");
	assert.deepEqual(scheduled.ticketIds, []);
	assert.equal(scheduled.body, "到点看看天气");

	const emptyDelegation = syntheticContextClean(
		"[Delegation wake context]\nturnAuthority: autonomous\n\n以下后台任务有新的消息。\n\n本批消息：",
	);
	assert.equal(emptyDelegation.body, "", "没有汇报就不该生成来信");
});

test("assistant 汇报镜像：抽正文 + 抽工单号，非镜像不动", () => {
	assert.equal(taskReportMirrorBody("【任务 t-20261130-193233-86l5 · 前端】已完成：√2/2 过。"), "已完成：√2/2 过。");
	assert.equal(taskReportBody("【任务 t-20261130-193233-86l5 · 前端】已完成：√2/2 过。"), "√2/2 过。");
	assert.equal(taskReportBody("【任务 t-1】未完成：缺依赖"), "缺依赖");
	assert.equal(taskReportBody("【任务 t-1】派单失败：执行器没起来"), "执行器没起来");
	assert.equal(taskReportBody("【任务 t-1】已中止：主人叫停"), "主人叫停");
	assert.equal(taskReportMirrorBody("普通助手回答"), null);
	assert.equal(taskReportMirrorBody("【任务 t-1】"), null);
	assert.deepEqual(taskTicketIdsOfText("【任务 t-1 · 前端】x；【任务 t-2】y"), ["t-1", "t-2"]);
	assert.deepEqual(
		taskTicketIdsOfText("[Delegation wake context]\n本批消息：\n- 会话 3f2a91（done）：x\n- 会话 8c04d2（failed）：y"),
		["3f2a91", "8c04d2"],
	);
	// 旧唤醒正文的 `- 单 …` 仍认（存量消息不回填）。
	assert.deepEqual(taskTicketIdsOfText("- 单 3f2a91（done）：x"), ["3f2a91"]);
});
