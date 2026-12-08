import assert from "node:assert/strict";
import { test } from "node:test";
import { firstInputOf } from "./run-ticket.ts";

/**
 * 首条输入形状（2026-12-08 P2-A）：正文由 `messageBody` 承载，补一行来源说明；
 * 续跑用 `resumeText`（总管回话）；两者都没有才退回 "开始"。
 *
 * 纯函数测试：不起 Harness、不碰 durable。
 */

test("新跑：总管消息正文 + [来源] 头", () => {
	assert.equal(
		firstInputOf({ messageBody: "  把登录超时改成 30s  " }),
		"[来源] 这条来自「总管」，不是主人本人输入。\n\n把登录超时改成 30s",
	);
});

test("续跑：resumeText 用「总管回话」来源头", () => {
	assert.equal(
		firstInputOf({ resumeText: "按 A 方案继续" }),
		"[来源] 总管回话：\n\n按 A 方案继续",
	);
});

test("两者都有：messageBody 优先（装配层保证续跑不带 messageBody）", () => {
	assert.equal(
		firstInputOf({ messageBody: "新任务正文", resumeText: "旧答复" }),
		"[来源] 这条来自「总管」，不是主人本人输入。\n\n新任务正文",
	);
});

test("空白正文 = 没有：逐级回退到 resumeText / 开始", () => {
	assert.equal(firstInputOf({ messageBody: "   ", resumeText: "继续" }), "[来源] 总管回话：\n\n继续");
	assert.equal(firstInputOf({ resumeText: "  " }), "开始");
	assert.equal(firstInputOf({}), "开始");
});
