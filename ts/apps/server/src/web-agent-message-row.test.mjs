import assert from "node:assert/strict";
import { test } from "node:test";
import {
	actionWordOf,
	agentEventToTranscript,
	bodyTextOf,
	firstLineOf,
	partyLabel,
	routeLabelOf,
	rowPartsOf,
	stripLegacyPrefix,
	threadHeadOf,
} from "../web/agent-message-model.js";

/**
 * Agent 消息行（2026-12-08 P1 一行式）的纯函数层。
 * 渲染 / 点击 / 线程头 DOM 去重由真页面验收；这里只钉行上那几段字。
 */

test("动作词：七种意图 + 未知不猜", () => {
	assert.equal(actionWordOf("request"), "派活");
	assert.equal(actionWordOf("reply"), "回话");
	assert.equal(actionWordOf("answer"), "回话");
	assert.equal(actionWordOf("question"), "提问");
	assert.equal(actionWordOf("progress"), "进度");
	assert.equal(actionWordOf("report"), "汇报");
	assert.equal(actionWordOf("notice"), "通知");
	assert.equal(actionWordOf(""), "消息");
	assert.equal(actionWordOf(undefined), "消息");
});

test("称呼：总管 / 工人 / 执事 / 主人；工人 name 是任务标题时带前缀", () => {
	assert.equal(partyLabel({ kind: "chief", name: "总管" }), "总管");
	assert.equal(partyLabel({ kind: "chief", name: "" }), "总管");
	assert.equal(partyLabel({ kind: "worker", name: "工人" }), "工人");
	assert.equal(partyLabel({ kind: "worker", name: "修登录超时" }), "工人·修登录超时");
	assert.equal(partyLabel({ kind: "worker", name: "工人·修登录超时" }), "工人·修登录超时");
	assert.equal(partyLabel({ kind: "partner", name: "阿朋" }), "阿朋");
	assert.equal(partyLabel({ kind: "human", name: "" }), "主人");
	assert.equal(partyLabel({ kind: "system", name: "" }), "系统");
	assert.equal(partyLabel(null), "未知");
});

test("发送者 → 接收者：双向都按信封 from/to，不按窗口方向", () => {
	assert.deepEqual(
		routeLabelOf({
			from: { kind: "chief", name: "总管" },
			to: { kind: "worker", name: "修登录超时" },
		}),
		{ from: "总管", to: "工人·修登录超时" },
	);
	assert.deepEqual(
		routeLabelOf({
			from: { kind: "worker", name: "工人" },
			to: { kind: "chief", name: "总管" },
		}),
		{ from: "工人", to: "总管" },
	);
});

test("收起行：out 不写发送者，先「发出去一条消息」再「→ 目标」；in 保留发送者", () => {
	const out = rowPartsOf(
		"out",
		{ kind: "human", name: "test" },
		{ kind: "partner", name: "进程外运行时" },
	);
	assert.deepEqual(
		out.map((part) => ({ className: part.className, text: part.text })),
		[
			{ className: "agent-generic", text: "发出去一条消息" },
			{ className: "agent-route", text: "→ 进程外运行时" },
		],
		"out 行只有动作词和收件人，顺序是动作在前",
	);
	assert.ok(!out.some((part) => part.text.includes("test")), "out 行不含发送者名字");
	assert.ok(!out.some((part) => part.className === "agent-sender"), "out 行没有发送者段");

	const inbound = rowPartsOf("in", { kind: "chief", name: "总管" }, { kind: "human", name: "主人" });
	assert.deepEqual(
		inbound.map((part) => ({ className: part.className, text: part.text })),
		[
			{ className: "agent-sender", text: "总管" },
			{ className: "agent-generic", text: "发来了一条消息" },
		],
		"in 行发送者照旧在",
	);
});

test("收起行：out 目标名空串按现有兜底，行上不会出现空目标", () => {
	const routeOf = (to) =>
		rowPartsOf("out", { kind: "chief", name: "总管" }, to).find(
			(part) => part.className === "agent-route",
		);
	assert.equal(routeOf({ kind: "worker", name: "" })?.text, "→ 工人", "工人 name 空串兜底「工人」");
	assert.equal(routeOf({ kind: "partner", name: "  " })?.text, "→ 执事", "执事 name 空白兜底「执事」");
	assert.equal(routeOf({ kind: "mystery", name: "" })?.text, "→ 未知", "未知 kind 也不空");
	assert.equal(routeOf(null), undefined, "信封没有 to 时不画目标段（当前契约 to 必填）");
});

test("正文首行：跳过空行，取第一段有内容的；预览不重复带换行", () => {
	assert.equal(firstLineOf("第一行\n第二行"), "第一行");
	assert.equal(firstLineOf("\n\n  第一行  \n第二行"), "第一行");
	assert.equal(firstLineOf(""), "");
	assert.equal(firstLineOf(null), "");
});

test("legacy 前缀不重复显示：旧适配条目剥前缀，新条目原样", () => {
	assert.equal(stripLegacyPrefix("【汇报】✓ 1/1 过。"), "✓ 1/1 过。");
	assert.equal(stripLegacyPrefix("【任务 t-1 · 前端】已完成：✓ 1/1"), "已完成：✓ 1/1");
	assert.equal(stripLegacyPrefix("【留言】总管：把登录超时改一下"), "把登录超时改一下");
	assert.equal(stripLegacyPrefix("普通正文【汇报】不动"), "普通正文【汇报】不动");
	assert.equal(
		bodyTextOf({ legacy: true, body: "【汇报】✓ 1/1 过。" }),
		"✓ 1/1 过。",
		"legacy 条目剥掉前缀",
	);
	assert.equal(
		bodyTextOf({ body: "【汇报】✓ 1/1 过。" }),
		"【汇报】✓ 1/1 过。",
		"新条目原样保留（不猜）",
	);
	assert.equal(bodyTextOf({ legacy: true }, "回读正文优先"), "回读正文优先", "信封缺正文才用回退");
	assert.equal(
		bodyTextOf({ legacy: true, body: "【汇报】x" }, "回读正文优先"),
		"x",
		"agent.body 优先于旧 payload",
	);
});

test("线程头：工人名去掉「工人·」前缀，拿不到就落到 ticketId", () => {
	assert.deepEqual(
		threadHeadOf({ threadId: "t-1", from: { kind: "chief" }, to: { kind: "worker", name: "修登录超时" } }),
		{ threadId: "t-1", workerLabel: "修登录超时" },
	);
	assert.deepEqual(
		threadHeadOf({ threadId: "t-2", from: { kind: "worker", name: "工人" }, to: { kind: "chief" } }),
		{ threadId: "t-2", workerLabel: "t-2" },
	);
});

test("agent_message 帧 → transcript 形状：入站 user / 出站 assistant", () => {
	const message = {
		messageId: "m-1",
		threadId: "t-1",
		from: { kind: "chief", id: "c", name: "总管" },
		to: { kind: "worker", id: "t-1", name: "工人" },
		messageKind: "request",
		body: "把登录超时改一下\n超时改 30s",
		status: "delivered",
		createdAt: "2026-12-08T06:32:00.000Z",
	};
	assert.deepEqual(agentEventToTranscript(message, "in"), {
		role: "user",
		text: "把登录超时改一下\n超时改 30s",
		at: Date.parse("2026-12-08T06:32:00.000Z"),
		agent: message,
	});
	assert.equal(agentEventToTranscript(message, "out").role, "assistant");
	// 坏时间不编：落到 0，行上不显示时刻。
	assert.equal(agentEventToTranscript({ ...message, createdAt: "坏时间" }, "in").at, 0);
});

test("现场帧：synthesized 透传到 transcript（外部运行时终态合成），普通帧不带", () => {
	const message = {
		messageId: "m-syn",
		threadId: "t-1",
		from: { kind: "worker", id: "t-1", name: "工人" },
		to: { kind: "chief", id: "c", name: "总管" },
		messageKind: "report",
		body: "外部最终输出",
		status: "delivered",
		createdAt: "2026-12-12T00:00:00.000Z",
	};
	assert.equal(agentEventToTranscript(message, "in").synthesized, undefined);
	assert.equal(agentEventToTranscript(message, "in", true).synthesized, true);
	assert.equal(agentEventToTranscript(message, "in", true).agent, message);
});
