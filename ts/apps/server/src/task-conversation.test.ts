import assert from "node:assert/strict";
import { test } from "node:test";
import { getTaskConversation, taskConversationExternalId } from "./task-conversation.ts";
import { TASK_CONVERSATION_PREFIX } from "@lifediary/agent/agent/shared.ts";
import { dispatchOwnerOf, taskChatTitle } from "./task-chat-owner.ts";

/**
 * 任务会话地址（2026-12-15 档 4 收缩）：只保留确定性 `task-<票号>` 地址与详情字段；
 * 旧专线会话 / 镜像 / 键控基线已删。
 */

test("专线外部 id：task-<票号>，与侧栏隐藏前缀同源；getTaskConversation 返回同一确定性地址", () => {
	const id = taskConversationExternalId("T-abc123");
	assert.equal(id, "task-T-abc123");
	assert.ok(id.startsWith(TASK_CONVERSATION_PREFIX), "必须命中侧栏既有 task- 前缀过滤");
	assert.equal(id.startsWith("task-topic-"), false, "不要和研究回合混成同一族");
	assert.deepEqual(getTaskConversation("T-abc123"), { conversationId: "task-T-abc123" });
});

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
