import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * 记忆页重做的静态护栏（2026-12-23）。
 *
 * 重做只改视觉与排布：这一份钉三件事——
 * 1. 功能入口一个没丢（id / data-* 接线全在，工作台五个操作都在）；
 * 2. 新加的三件东西接上了：建议卡折叠（默认只露 3 条）、右栏当前范围名、视图图标；
 * 3. 新样式走 style.css 最后一条 @import（回滚 = 删那一行）。
 *
 * 行为（折叠只藏 DOM、批量动作仍按全部算）由浏览器自检，本文件只做源码级断言。
 */
const page = readFileSync(new URL("../web/memory-page.js", import.meta.url), "utf8");
const items = readFileSync(new URL("../web/memory-items.js", import.meta.url), "utf8");
const layers = readFileSync(new URL("../web/memory-layers.js", import.meta.url), "utf8");
const styleIndex = readFileSync(new URL("../web/style.css", import.meta.url), "utf8");
const style37 = readFileSync(new URL("../web/style-37-memory-redesign.css", import.meta.url), "utf8");

/** 重做前就有的接线：少一个就是功能入口丢了。 */
const KEEP_IDS = [
	"mem-a-page",
	"mem-a-people",
	"mem-a-chips",
	"mem-a-index-sub",
	"mem-a-total",
	"mem-a-status",
	"mem-a-audit",
	"mem-a-run",
	"mem-a-props-card",
	"mem-a-props",
	"mem-a-remcard",
	"mem-a-rem-list",
	"mem-a-promocard",
	"mem-a-promo-list",
	"mem-a-groups",
	"mem-a-void",
	"mem-a-void-list",
	"mem-a-work",
	"mem-a-work-list",
	"mem-a-docs",
	"mem-a-docs-list",
	"mem-a-backtop",
	// 统一批量入口（2026-12-23）
	"mem-a-accept-all",
	"mem-layer-tabs",
	"mem-layer-index",
	// 工作台五个操作
	"mem-distill",
	"mem-migrate",
	"mem-import",
	"mem-consolidate",
	"mem-split",
];

const KEEP_ATTRS = [
	"data-mem-scope",
	"data-mem-kind",
	"data-mem-doc",
	"data-mem-group",
	"data-mem-more",
	"data-mem-view",
	"data-mem-supersede",
	"data-mem-forget",
	"data-doc-id",
	"data-mem-restore",
	"data-prop-apply",
	"data-prop-ignore",
	"data-rem-adopt",
	"data-rem-dismiss",
	"data-rem-item",
	"data-promo-confirm",
	"data-promo-reject",
	// 批量在 2026-12-23 收成唯一入口「全部接受」（三张卡各自的 data-*-all 已下线）。
	"data-mem-accept-all",
	"data-sugg-fold",
	"data-mem-layer",
	"data-mem-day",
	"data-mem-claim",
	"data-mem-share",
	"data-proj-id",
	"data-proj-doc",
];

test("功能入口没丢：页面 id 与 data-* 接线全在", () => {
	const all = `${page}\n${items}\n${layers}`;
	for (const id of KEEP_IDS) assert.match(all, new RegExp(`id="${id}"`), `缺 id ${id}`);
	for (const attr of KEEP_ATTRS) assert.match(all, new RegExp(attr), `缺接线 ${attr}`);
});

test("建议卡折叠：三张卡都有展开钮，加载 / 动作后都同步，折叠只藏 DOM", () => {
	assert.equal(page.match(/class="mem-a-fold"/g)?.length, 3, "三张建议卡各一个展开钮");
	assert.match(page, /\[data-sugg-fold\]/); // 事件接线认这个属性
	assert.match(page, /syncSuggestFold/);
	assert.match(items, /function syncSuggestFold\(/);
	assert.match(items, /SUGGEST_FOLD_LIMIT = 3/);
	assert.match(items, /export \{[^}]*syncSuggestFold[^}]*\};/); // 在导出清单里
	assert.match(page, /is-expanded/);
	assert.match(style37, /\.mem-a-props\.is-folded \.mem-a-props-list \.mem-prop:nth-child\(n\+4\) \{ display: none; \}/);
	// 折叠不能把条目从 DOM 里拿走：函数体里不许出现 remove()，批量动作仍按全部条目算
	const foldSource = items.slice(items.indexOf("function syncSuggestFold("));
	const foldBody = foldSource.slice(0, foldSource.indexOf("\n}"));
	assert.doesNotMatch(foldBody, /\.remove\(/);
	assert.match(foldBody, /classList\.toggle\("is-folded"/);
});

test("右栏概览条带上当前范围名", () => {
	assert.match(page, /id="mem-a-scope-name"/);
	assert.match(page, /function paintMemoryScopeName\(/);
	assert.match(page, /paintMemoryScopeName\(\);/);
});

test("视图 tab 带图标：六个 tab 各一枚，仍用 data-mem-layer 接线", () => {
	for (const id of ["index", "inject", "daily", "profiles", "stats", "projects"]) {
		assert.match(layers, new RegExp(`${id}: '<path`), `缺图标 ${id}`);
	}
	assert.match(layers, /class="mem-layer-ico"/);
	assert.match(layers, /data-mem-layer="\$\{layer\.id\}"/);
});

test("项目记忆默认选中第一个有文档的项目（首屏右栏别空着）", () => {
	assert.match(layers, /const withDocs = projects\.find\(/);
});

test("新样式走 style.css 最后一条 @import，可整行回滚", () => {
	const imports = [...styleIndex.matchAll(/@import url\("\.\/([^"]+)"\);/g)].map((m) => m[1]);
	assert.equal(imports.at(-1), "style-37-memory-redesign.css");
	assert.match(style37, /\.mem-a-rail \{/);
});
