import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE } from "@lifediary/core/attachments";
import { conversationSeedOf, parseOpenAiMessages } from "./openai-compat-content.ts";

/** 1×1 透明 PNG 的裸 base64（真实可解码，不是占位串） */
const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/* ── OpenAI 兼容层图片输入（2026-11-16，修复"静默丢弃 image_url"）──── */

/**
 * 兼容层 `messages[].content` 的分段解析：`data:image/*;base64,` 内联图转成内部
 * image parts；超限 / 非法 / 外部 URL 一律返回 400 口径的原因（不再静默丢）；
 * 纯文本解析口径与改动前的 `textOf()` 逐字一致。
 */

const imageUrl = (url: string) => ({ type: "image_url", image_url: { url } });
const dataUrl = (mime: string, data: string) => `data:${mime};base64,${data}`;

test("兼容层：纯文本口径逐字不变（字符串原样、分段仍空串连、空白消息仍丢）", () => {
	const result = parseOpenAiMessages(
		[
			{ role: "system", content: "系统提示" },
			{ role: "user", content: "第一句" },
			// 旧 textOf 对数组用 "" 连（不是 attachments 的 "\n"）
			{ role: "assistant", content: [{ type: "text", text: "上" }, { type: "text", text: "半句" }] },
			{ role: "user", content: "   \n " },
			{ role: "tool", content: "角色不认识，丢掉" },
		],
		{},
	);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(result.messages, [
		{ role: "system", content: "系统提示" },
		{ role: "user", content: "第一句" },
		{ role: "assistant", content: "上半句" },
	]);
	assert.equal(result.messages[1]?.parts, undefined, "纯文本不带 parts（老链路形状不变）");
});

test("兼容层：data URL 拆出 mime + 裸 base64，文本在前、图片进 parts", () => {
	const result = parseOpenAiMessages(
		[
			{
				role: "user",
				content: [
					{ type: "text", text: "看看这张" },
					{ type: "image_url", image_url: { url: dataUrl("image/png", PNG_1X1), detail: "low" } },
				],
			},
		],
		{},
	);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.messages[0]?.content, "看看这张");
	assert.deepEqual(result.messages[0]?.parts, [
		{ type: "text", text: "看看这张" },
		{ type: "image", mimeType: "image/png", data: PNG_1X1 },
	]);
});

test("兼容层：data URL 大小写 / 内嵌换行都认；纯图消息不被丢", () => {
	const wrapped = `${PNG_1X1.slice(0, 20)}\n${PNG_1X1.slice(20)}`;
	const result = parseOpenAiMessages(
		[{ role: "user", content: [imageUrl(`DATA:IMAGE/PNG;BASE64,${wrapped}`)] }],
		{},
	);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.messages.length, 1, "纯图消息没有正文，也不能被当空消息丢掉");
	assert.equal(result.messages[0]?.content, "");
	assert.deepEqual(result.messages[0]?.parts, [
		{ type: "image", mimeType: "image/png", data: PNG_1X1 },
	]);
});

test("兼容层：超过 4 张图 → 400 口径的失败", () => {
	const parts = Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () =>
		imageUrl(dataUrl("image/png", PNG_1X1)),
	);
	const result = parseOpenAiMessages([{ role: "user", content: parts }], {});
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(result.code, "bad_image");
	assert.match(result.message, /最多 4 张/);
});

test("兼容层：单图解码后超过 8MB → 400 口径的失败", () => {
	const chars = Math.ceil((MAX_IMAGE_BYTES + 1) / 3) * 4;
	const huge = "A".repeat(chars);
	const result = parseOpenAiMessages([{ role: "user", content: [imageUrl(dataUrl("image/png", huge))] }], {});
	assert.equal(result.ok, false);
	assert.match(result.ok === false ? result.message : "", /8MB/);
});

test("兼容层：AGENT_ATTACHMENTS=false → 400 口径的失败", () => {
	const result = parseOpenAiMessages(
		[{ role: "user", content: [imageUrl(dataUrl("image/png", PNG_1X1))] }],
		{ AGENT_ATTACHMENTS: "false" },
	);
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(result.code, "attachments_disabled");
	assert.match(result.message, /AGENT_ATTACHMENTS=false/);

	// 纯文本请求不受这个开关影响（改动前就如此）
	const textOnly = parseOpenAiMessages([{ role: "user", content: "只发文字" }], {
		AGENT_ATTACHMENTS: "false",
	});
	assert.equal(textOnly.ok, true);
});

test("兼容层：外部 http(s) URL 显式报错（不转发、也不静默丢）", () => {
	const result = parseOpenAiMessages(
		[{ role: "user", content: [imageUrl("https://example.com/cat.png")] }],
		{},
	);
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(result.code, "unsupported_image_url");
	assert.match(result.message, /外部图片 URL/);
	assert.match(result.message, /data:image/);
});

test("兼容层：非法 image_url 形状一律 400 带可读原因", () => {
	const cases: Array<{ part: unknown; expect: RegExp }> = [
		{ part: { type: "image_url", image_url: {} }, expect: /url 必须是字符串/ },
		{ part: { type: "image_url", image_url: { url: "  " } }, expect: /不能为空/ },
		{ part: { type: "image_url", image_url: { url: "cat.png" } }, expect: /只接受 data:image/ },
		{ part: imageUrl("data:text/plain;base64,aGk="), expect: /MIME 需要是 image/ },
		{ part: imageUrl("data:image/png,abc"), expect: /必须用 base64 编码/ },
		{ part: imageUrl("data:image/png;base64,"), expect: /没有数据/ },
		{ part: imageUrl("data:image/png;base64,不是base64"), expect: /不是合法的 base64/ },
	];
	for (const { part, expect } of cases) {
		const result = parseOpenAiMessages([{ role: "user", content: [part] }], {});
		assert.equal(result.ok, false, `应拒绝：${JSON.stringify(part)}`);
		assert.match(result.ok === false ? result.message : "", expect);
	}
});

test("兼容层：纯图消息的会话种子按图片指纹（不与空正文共用 id）", () => {
	const imageOnly = parseOpenAiMessages(
		[{ role: "user", content: [imageUrl(dataUrl("image/png", PNG_1X1))] }],
		{},
	);
	assert.equal(imageOnly.ok, true);
	if (!imageOnly.ok) return;
	const seed = conversationSeedOf(imageOnly.messages[0]!);
	assert.notEqual(seed, "", "纯图消息不能落成空种子");
	assert.match(seed, /^image\/png:/);

	const withText = parseOpenAiMessages([{ role: "user", content: "你好" }], {});
	assert.equal(withText.ok, true);
	assert.equal(withText.ok && conversationSeedOf(withText.messages[0]!), "你好");
});

