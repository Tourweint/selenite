import assert from "node:assert/strict";
import { test } from "node:test";
import { chatLastErrorEnabled, sanitizeLastError } from "@lifediary/agent/agent/chat-last-error.ts";

/**
 * 会话错误持久化（2026-12-08 方案《会话错误持久化》）的纯函数部分。
 *
 * 落库 / 回读 / 清除的端到端在 `chat-last-error-store.test.ts`（真 Harness + 临时库）；
 * 这里钉的是"什么进得去"：脱敏、截断、枚举收窄、开关。
 */

test("aborted / reset 不产生错误记录（人自己停的，前端已有痕迹）", () => {
	assert.equal(sanitizeLastError("aborted"), null);
	assert.equal(sanitizeLastError("reset"), null);
});

test("model_error 落的是脱敏短句 + 稳定类别 + 打码摘要", () => {
	const record = sanitizeLastError(
		"model_error",
		"Error 429 Too Many Requests from https://api.example.com/v1/chat/completions?key=sk-abcdef123456",
		1_700_000_000_000,
	);
	assert.ok(record);
	assert.equal(record.code, "rate_limited");
	assert.equal(record.message, "上游限流了，等一会儿再试。");
	assert.equal(record.at, 1_700_000_000_000);
	// 上游主机与 key 片段都不能出现
	assert.doesNotMatch(record.detail ?? "", /api\.example\.com/);
	assert.doesNotMatch(record.detail ?? "", /sk-abcdef/);
	assert.match(record.detail ?? "", /v1\/chat\/completions/);
});

test("no_model 归到 auth，不带原文", () => {
	const record = sanitizeLastError("no_model");
	assert.ok(record);
	assert.equal(record.code, "auth");
	assert.equal(record.detail, undefined, "没有原文就不带 detail 字段");
});

test("超长 detail 截断到 400 字，message 截断到 200 字", () => {
	const huge = `Error: ${"x".repeat(5_000)}`;
	const record = sanitizeLastError("model_error", huge, 1);
	assert.ok(record);
	assert.ok((record.detail ?? "").length <= 420, `detail 应被截断，实际 ${(record.detail ?? "").length}`);
	assert.ok(record.message.length <= 200);
});

test("未知 reason 也归到 model_error，不会漏记", () => {
	const record = sanitizeLastError("something_new", "boom", 7);
	assert.ok(record);
	assert.equal(record.code, "model_error");
	assert.equal(record.at, 7);
});

test("CHAT_LAST_ERROR 开关：只有 0/false/off 才关", () => {
	assert.equal(chatLastErrorEnabled({}), true);
	assert.equal(chatLastErrorEnabled({ CHAT_LAST_ERROR: "1" }), true);
	assert.equal(chatLastErrorEnabled({ CHAT_LAST_ERROR: "off" }), false);
	assert.equal(chatLastErrorEnabled({ CHAT_LAST_ERROR: "OFF" }), false);
	assert.equal(chatLastErrorEnabled({ CHAT_LAST_ERROR: "0" }), false);
	assert.equal(chatLastErrorEnabled({ CHAT_LAST_ERROR: "false" }), false);
});
