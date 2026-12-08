import assert from "node:assert/strict";
import { test } from "node:test";
import {
	TASK_BASELINE_START,
	buildEntry,
	hasTaskBaseline,
	renderTaskBaseline,
	renderTaskConversationPrompt,
	taskConversationExternalId,
} from "./task-conversation.ts";
import { TASK_CONVERSATION_PREFIX } from "@lifediary/agent/agent/shared.ts";
import { dispatchOwnerOf, taskChatTitle } from "./task-chat-owner.ts";

/**
 * 任务专线（2026-11-08 扫尾批 8g）的纯函数边界。
 *
 * 真实建会话 / 写条目由 `http` 探针（真服务 + faux）覆盖；这里只钉住
 * "外部 id 的形"与"回滚开关"，避免把 harness 拉进单测（会 resume 真实任务）。
 */

test("专线外部 id：task-<票号>，与侧栏隐藏前缀同源", () => {
	const id = taskConversationExternalId("T-abc123");
	assert.equal(id, "task-T-abc123");
	assert.ok(id.startsWith(TASK_CONVERSATION_PREFIX), "必须命中侧栏既有 task- 前缀过滤");
	assert.equal(id.startsWith("task-topic-"), false, "不要和研究回合混成同一族");
});

test("专线提示词：点名单号，且明确无工具 / 回话由系统转交", () => {
	const prompt = renderTaskConversationPrompt("T-abc123");
	assert.match(prompt, /T-abc123/);
	assert.match(prompt, /没有任何工具/);
	assert.match(prompt, /转给执行端/);
});

// ── 条目形状（2026-12-08 双向消息 P1）────────────────────────────

test("buildEntry：缺省仍是 pi.assistant 文本条目", () => {
	const entry = buildEntry("已受理");
	assert.equal(entry.kind, "pi.assistant");
	assert.equal(entry.data, undefined);
	assert.equal(entry.model?.length, 1);
	assert.equal(entry.model?.[0]?.role, "assistant");
});

test("buildEntry：entryKind/data 有值时写应用条目，model 仍按 assistant 文本", () => {
	const data = { messageId: "m-1", direction: "in" };
	const entry = buildEntry("把按钮改蓝", "agent.message", data);
	assert.equal(entry.kind, "agent.message");
	assert.deepEqual(entry.data, data);
	assert.equal(entry.model?.[0]?.role, "assistant", "专线是展示投影，不喂模型");
	assert.match(JSON.stringify(entry.model?.[0]?.content), /把按钮改蓝/);
});


// ── 键控基线（2026-11-10 批 21 §四）──────────────────────

test("键控基线：steps + writes 渲染成带起止标记的整块", () => {
	const block = renderTaskBaseline({
		id: "T-abc123",
		steps: ["读 source.txt", " 写 excerpt.txt "],
		writes: ["excerpt.txt", "summary.md"],
	});
	assert.ok(block);
	assert.ok(block!.startsWith(TASK_BASELINE_START));
	assert.ok(block!.includes("1. 读 source.txt"));
	assert.ok(block!.includes("2. 写 excerpt.txt"), "步骤去空白");
	assert.ok(block!.includes("excerpt.txt、summary.md"));
	assert.ok(block!.endsWith("[[/keyed:task:acceptance]]"));
});

test("键控基线：没有 steps / writes 时不写空块", () => {
	assert.equal(renderTaskBaseline({ id: "T-empty" }), null);
	assert.equal(renderTaskBaseline({ id: "T-empty", steps: ["  "], writes: [] }), null);
});

test("键控基线：只认起点标记（幂等，正文被改写也算在）", () => {
	assert.equal(hasTaskBaseline(["随便说两句", `${TASK_BASELINE_START}\n步骤：…`]), true);
	assert.equal(hasTaskBaseline(["随便说两句"]), false);
	assert.equal(hasTaskBaseline([]), false);
});

//（键控基线回滚开关用例 2026-11-21 随 TASK_KEYED_BASELINE 退役删除，恒开。）

// ── 侧栏任务行归属与标题（2026-11-15 侧栏对话按创建者分组）──────────

test("归属：partner- 宿主 → 该执事 uuid；直派 → direct；其余 / 解析不到 → 总管", () => {
	assert.deepEqual(dispatchOwnerOf("partner-7f3a-uuid"), {
		dispatchedBy: "7f3a-uuid",
		isPartnerHost: true,
	});
	assert.deepEqual(dispatchOwnerOf("e55807c3-4fac-49fb-a779-0f1816391d12"), {
		dispatchedBy: "chief",
		isPartnerHost: false,
	});
	assert.deepEqual(dispatchOwnerOf(null), { dispatchedBy: "chief", isPartnerHost: false });
	assert.deepEqual(dispatchOwnerOf(""), { dispatchedBy: "chief", isPartnerHost: false });
});

test("归属：直派单（宿主就是专线自己）走 direct 桶，不再冒充总管", () => {
	assert.deepEqual(dispatchOwnerOf("task-T-abc", true), {
		dispatchedBy: "direct",
		isPartnerHost: false,
	});
	// 执事宿主优先：显式 direct 不能把 partner- 宿主误判成直派
	assert.deepEqual(dispatchOwnerOf("partner-7f3a-uuid", true), {
		dispatchedBy: "7f3a-uuid",
		isPartnerHost: true,
	});
});

test("标题：需求首行压空格，空则占位，超 60 字截断加省略号", () => {
	const NL = String.fromCharCode(10);
	const TAB = String.fromCharCode(9);
	assert.equal(taskChatTitle(`把登录页按钮对齐${NL}第二行不要`), "把登录页按钮对齐");
	assert.equal(taskChatTitle(`  多   空格${TAB}压掉  `), "多 空格 压掉");
	assert.equal(taskChatTitle(""), "（没有说明）");
	assert.equal(taskChatTitle(`   ${NL}  `), "（没有说明）");
	const long = taskChatTitle("甲".repeat(100));
	assert.equal(long.length, 61, "60 字 + 省略号");
	assert.ok(long.endsWith("…"));
});

test("标题：跳过【目标】/【验收标准】方括号头行，取第一句真实需求（2026-11-30 现网回归）", () => {
	const NL = String.fromCharCode(10);
	const prompt = `【目标】${NL}用「极简纯白」模板重做简历，交付 resume.html + resume.pdf${NL}${NL}【怎么算好】${NL}1. PDF 恰好 1 页${NL}${NL}【验收标准】${NL}不许改数字`;
	assert.equal(taskChatTitle(prompt), "用「极简纯白」模板重做简历，交付 resume.html + resume.pdf");
	assert.equal(taskChatTitle(`【验收标准】${NL}【目标】${NL}真需求`), "真需求");
	assert.equal(taskChatTitle("【目标】同一行给需求"), "同一行给需求");
	assert.equal(taskChatTitle(`【目标】${NL}【验收标准】${NL}`), "（没有说明）");
});
