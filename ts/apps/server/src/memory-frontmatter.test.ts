import assert from "node:assert/strict";
import { test } from "node:test";
import { stripFrontmatter } from "./memory-frontmatter.ts";

/**
 * 2026-11-30 P1：frontmatter 缩进续行不再丢（折叠标量 / 字面块 / 长行手动换行），
 * 列表项与嵌套键的旧口径保持不变。实测来源：ZCode 项目记忆的 description 被截成半句。
 */

test("折叠标量 >-：缩进续行并入值，空行算段落", () => {
	const raw = [
		"---",
		"name: user-workflow",
		"description: >-",
		"  用户工作习惯——方案文档即规格、",
		"  审核后回写文档、分块提交、中文",
		"metadata:",
		"  type: feedback",
		"---",
		"",
		"正文第一行",
	].join("\n");
	const { meta, body } = stripFrontmatter(raw);
	assert.equal(meta["name"], "user-workflow");
	assert.equal(meta["description"], "用户工作习惯——方案文档即规格、 审核后回写文档、分块提交、中文");
	assert.equal(meta["metadata.type"], "feedback", "嵌套键仍记成点路径");
	assert.equal(body, "\n正文第一行");
});

test("折叠标量 >-：空行折成段落换行", () => {
	const raw = ["---", "description: >-", "  第一段", "  ", "  第二段", "---", "body"].join("\n");
	const { meta } = stripFrontmatter(raw);
	assert.equal(meta["description"], "第一段\n第二段");
});

test("字面块 |：保留换行", () => {
	const raw = ["---", "description: |", "  第一行", "  第二行", "lang: zh", "---", "body"].join("\n");
	const { meta, body } = stripFrontmatter(raw);
	assert.equal(meta["description"], "第一行\n第二行\n");
	assert.equal(meta["lang"], "zh", "块之后的键照常解析");
	assert.equal(body, "body");
});

test("普通单行值后的缩进续行（长行手动换行）：并成一行", () => {
	const raw = [
		"---",
		"description: 用户工作习惯——方案文档即规格、",
		"  审核后回写文档、分块提交、中文",
		"name: x",
		"---",
		"body",
	].join("\n");
	const { meta } = stripFrontmatter(raw);
	assert.equal(meta["description"], "用户工作习惯——方案文档即规格、 审核后回写文档、分块提交、中文");
	assert.equal(meta["name"], "x");
});

test("跨多行：一个文件里多组续行互不串味", () => {
	const raw = [
		"---",
		"description: >-",
		"  折叠第一句",
		"  折叠第二句",
		"summary: 普通行开头",
		"  普通行续写",
		"metadata:",
		"  type: note",
		"  origin: zcode",
		"---",
		"body",
	].join("\n");
	const { meta } = stripFrontmatter(raw);
	assert.equal(meta["description"], "折叠第一句 折叠第二句");
	assert.equal(meta["summary"], "普通行开头 普通行续写");
	assert.equal(meta["metadata.type"], "note");
	assert.equal(meta["metadata.origin"], "zcode");
});

test("列表项不受影响：`- ` 行不并入上一个键", () => {
	const raw = [
		"---",
		"tags:",
		"  - alpha",
		"  - beta",
		"description: 单行摘要",
		"---",
		"body",
	].join("\n");
	const { meta } = stripFrontmatter(raw);
	assert.equal(meta["tags"], undefined, "列表项仍不落 meta（旧口径）");
	assert.equal(meta["description"], "单行摘要");
});

test("无 frontmatter：原样返回，正文不剥", () => {
	const raw = "description: 不是 frontmatter\n\n正文";
	const { meta, body } = stripFrontmatter(raw);
	assert.deepEqual(meta, {});
	assert.equal(body, raw);
});

test("只有开标记没有闭标记：整段当正文（旧口径）", () => {
	const raw = ["---", "description: >-", "  半截", ""].join("\n");
	const { meta, body } = stripFrontmatter(raw);
	assert.deepEqual(meta, {});
	assert.equal(body, raw);
});

test("实测受损样式的回归：英文长行 / 路径续写", () => {
	const raw = [
		"---",
		"name: doubao-pc",
		"description: Map of Doubao PC desktop app — install dir vs C-drive user data,",
		"  local store of session history, and argv= tokens;",
		"---",
		"body",
	].join("\n");
	const { meta } = stripFrontmatter(raw);
	assert.equal(
		meta["description"],
		"Map of Doubao PC desktop app — install dir vs C-drive user data, local store of session history, and argv= tokens;",
	);
});
