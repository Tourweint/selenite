import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Web 动态页（2026-12-17 J-1 重做；2026-12-17 两列紧凑重排；2026-12-18 展开动画与操作行；2026-12-18 去来源行与时间下移；2026-12-18 仅资讯与分类筛选）：
 * - 只展示资讯（kind=news）：数据请求 `?kind=news&limit=50`，前端兜底只保留 news；筛选 / 统计 / 文案不再出现本机三类；
 * - 资讯分类：item.category 优先、旧数据回退 tags 已知 slug、未知归 other；6 类中文映射 + 全部 / 其他 tab；
 * - 来源地区粗分（国内 / 海外）、来源名、标签清洗；分类 + 地区 AND 组合筛选；
 * - 时间文案、反馈动作、卡片（转义 / 链接白名单 / 反馈与展开同操作行 / grid 展开动画结构 /
 *   折叠态 inert + aria-hidden / 重渲染保留展开状态 / 分类 chip + 关键词标签）；
 * - 来源与接口弹层只留资讯口径（AIHOT、六个端点、鉴权、分类与地区口径、当前资讯统计）；
 * - 路由识别 #/feed 与 go("feed")（真 route.js + 依赖桩）；
 * - 静态接线：侧栏入口归位（群组之后、分区头同级、无选中态）、视图骨架、两列样式与弹层接线。
 *
 * 没有 jsdom：feed-page.js 的纯函数直接 import（只把 dom / net / route 三个浏览器侧模块打桩）。
 */

const FEED_STUBS = {
	"./dom.js": "data:text/javascript,export const el = {};",
	"./net.js":
		"data:text/javascript,export function request(){ return Promise.resolve({ ok: true, status: 200, json: async () => ({ items: [] }) }); }",
	"./route.js": "data:text/javascript,export function go(){}",
	"./ui-atoms.js":
		"data:text/javascript,export function toast(){} export function openModal(title, build, opts){ (globalThis.__feedModals ||= []).push({ title, className: opts?.className || '', hasBody: typeof build === 'function' }); } export function closeModal(){}",
};

const ROUTE_STUBS = {
	"./chat-open.js":
		"data:text/javascript,export function openConversation(){} export function startChatLiveWatch(){} export function stopChatLiveWatch(){} export function stopLiveTurn(){}",
	"./chat-plate.js": "data:text/javascript,export function syncChatPlate(){}",
	"./dom.js": "data:text/javascript,export const el = {};",
	"./execution-view.js": "data:text/javascript,export function legacyTicketOf(){ return ''; }",
	"./feed-page.js":
		"data:text/javascript,export function openFeed(){ globalThis.__feedOpened = (globalThis.__feedOpened || 0) + 1; return Promise.resolve(); } export function closeFeed(){ globalThis.__feedClosed = (globalThis.__feedClosed || 0) + 1; }",
	"./groups-base.js": "data:text/javascript,export function stopGroupPulse(){}",
	"./groups-list.js": "data:text/javascript,export function openGroupsView(){}",
	"./hover-tip.js": "data:text/javascript,export function hideHoverTip(){}",
	"./partner-sessions.js": "data:text/javascript,export function partnerIdOfConversation(){ return ''; }",
	"./memory-page.js": "data:text/javascript,export function stopMemoryPolling(){}",
	"./project-modal.js": "data:text/javascript,export function closeProjectMenu(){}",
	"./rail-card.js":
		"data:text/javascript,export function closeRailCardsForRoute(){} export function paintRailCurrentPills(){}",
	"./roster-pill.js": "data:text/javascript,export function paintCurrentPill(){}",
	"./settings-base.js":
		"data:text/javascript,export const INJECT_TABS = [{ id: 'personas', route: 'personas' }]; export const SETTINGS_ALIASES = {}; export const SETTINGS_SECTIONS = [{ id: 'appearance' }];",
	"./settings-router.js": "data:text/javascript,export function renderSettings(){}",
	"./shell.js": "data:text/javascript,export function closeMenu(){}",
	"./state.js": "data:text/javascript,export const state = globalThis.__routeState;",
	"./task-plan-capsule.js": "data:text/javascript,export function clearTaskPlanCapsule(){}",
	"./tasks-review.js": "data:text/javascript,export function openReview(){}",
	"./ui-atoms.js": "data:text/javascript,export function toast(){} export function openModal(){} export function closeModal(){}",
};

const hooks = `
const FEED = ${JSON.stringify(FEED_STUBS)};
const ROUTE = ${JSON.stringify(ROUTE_STUBS)};
export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || "";
  const map = parent.indexOf("/web/feed-page.js") !== -1
    ? FEED
    : parent.indexOf("/web/route.js") !== -1
      ? ROUTE
      : null;
  if (map && Object.hasOwn(map, specifier)) {
    return { url: map[specifier], shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

const feed = await import("../web/feed-page.js");

function newsItem(overrides = {}) {
	return {
		id: "n-1",
		kind: "news",
		category: "industry",
		title: "一条资讯",
		summary: "摘要",
		reason: "与你关注的话题相关",
		tags: ["资讯", "industry", "TechCrunch：AI（RS"],
		link: "https://techcrunch.com/2026/12/17/ai/",
		sourceRef: "aihot:a1",
		publishedAt: "2026-12-17T08:00:00.000Z",
		createdAt: "2026-12-17T08:05:00.000Z",
		feedback: null,
		read: false,
		generator: "local",
		...overrides,
	};
}

function nonNewsItem(kind, overrides = {}) {
	return {
		id: `${kind}-1`,
		kind,
		title: `${kind} 标题`,
		summary: `${kind} 摘要`,
		reason: `${kind} 理由`,
		tags: [],
		link: null,
		sourceRef: `${kind}:x`,
		publishedAt: "2026-12-16T08:00:00.000Z",
		createdAt: "2026-12-16T08:00:00.000Z",
		feedback: null,
		read: true,
		generator: "local",
		...overrides,
	};
}

/* ── 来源地区 / 来源名 / 分类 / 标签 ───────────────────────── */

test("来源地区：资讯按原文域名粗分国内 / 海外", () => {
	assert.equal(feed.feedOriginOf(newsItem({ link: "https://www.ithome.com/0/1.htm" })), "domestic");
	assert.equal(feed.feedOriginOf(newsItem({ link: "https://mp.weixin.qq.com/s/abc" })), "domestic");
	assert.equal(feed.feedOriginOf(newsItem({ link: "https://www.36kr.com/p/1" })), "domestic");
	assert.equal(feed.feedOriginOf(newsItem({ link: "https://hunyuan.tencent.com/news" })), "domestic");
	assert.equal(feed.feedOriginOf(newsItem({ link: "https://news.example.cn/a" })), "domestic");
	assert.equal(feed.feedOriginOf(newsItem({ link: "https://www.minimax.io/news" })), "domestic");
	assert.equal(feed.feedOriginOf(newsItem({ link: "https://sub.ithome.com/x" })), "domestic");

	assert.equal(feed.feedOriginOf(newsItem({ link: "https://techcrunch.com/x" })), "overseas");
	assert.equal(feed.feedOriginOf(newsItem({ link: "https://www.theverge.com/x" })), "overseas");
	assert.equal(feed.feedOriginOf(newsItem({ link: "https://x.com/openai/status/1" })), "overseas");
	assert.equal(feed.feedOriginOf(newsItem({ link: "https://notithome.com/x" })), "overseas");
	assert.equal(feed.feedOriginOf(newsItem({ link: null })), "overseas");
	assert.equal(feed.feedOriginOf(newsItem({ link: "javascript:alert(1)" })), "overseas");
	assert.equal(feed.feedOriginLabel("domestic"), "国内");
	assert.equal(feed.feedOriginLabel("overseas"), "海外");
});

test("来源名：优先独立字段 sourceName，旧卡回退 tags[2]，再回退域名；非资讯为空", () => {
	assert.equal(feed.feedSourceNameOf(newsItem()), "TechCrunch：AI（RS");
	assert.equal(
		feed.feedSourceNameOf(
			newsItem({
				sourceName: "TechCrunch：AI（RSS）",
				tags: ["AI芯片", "Nvidia", "出口管制", "行业资讯"],
				link: "https://techcrunch.com/x",
			}),
		),
		"TechCrunch：AI（RSS）",
		"sourceName 优先，不被模型标签覆盖",
	);
	assert.equal(
		feed.feedSourceNameOf(newsItem({ sourceName: null, tags: ["资讯", "ai", "机器之心"] })),
		"机器之心",
		"旧卡回退 tags[2]",
	);
	assert.equal(
		feed.feedSourceNameOf(newsItem({ sourceName: "   ", tags: ["资讯", "ai", "机器之心"] })),
		"机器之心",
		"sourceName 空白回退 tags[2]",
	);
	assert.equal(
		feed.feedSourceNameOf(newsItem({ sourceName: null, tags: ["AI芯片", "Nvidia"], link: "https://www.ithome.com/x" })),
		"ithome.com",
		"两者都缺位回退原文域名",
	);
	assert.equal(feed.feedSourceNameOf(newsItem({ sourceName: "", tags: [], link: null })), "外部资讯");
	assert.equal(feed.feedSourceNameOf(nonNewsItem("memory")), "", "非资讯不返回本机来源名");
});

test("资讯分类：item.category 优先、无字段回退 tags 已知 slug、未知归 other；中文映射完整", () => {
	assert.equal(feed.feedCategoryOf(newsItem({ category: "ai-models" })), "ai-models");
	assert.equal(feed.feedCategoryOf(newsItem({ category: "ai-products" })), "ai-products");
	assert.equal(feed.feedCategoryOf(newsItem({ category: "industry" })), "industry");
	assert.equal(feed.feedCategoryOf(newsItem({ category: "paper" })), "paper");
	assert.equal(feed.feedCategoryOf(newsItem({ category: "tip" })), "tip");
	assert.equal(feed.feedCategoryOf(newsItem({ category: "opinion" })), "opinion");

	assert.equal(
		feed.feedCategoryOf(newsItem({ category: "paper", tags: ["industry"] })),
		"paper",
		"独立 category 优先于 tags",
	);
	assert.equal(
		feed.feedCategoryOf(newsItem({ category: "unknown-x", tags: ["paper"] })),
		"other",
		"独立字段未知归 other，不回退 tags",
	);

	assert.equal(
		feed.feedCategoryOf(newsItem({ category: null, tags: ["资讯", "ai-products", "x"] })),
		"ai-products",
		"旧卡无 category 从 tags 识别",
	);
	assert.equal(
		feed.feedCategoryOf(newsItem({ category: undefined, tags: ["tips"] })),
		"tip",
		"字段缺位回退 tags 别名",
	);
	assert.equal(
		feed.feedCategoryOf(newsItem({ category: "   ", tags: ["AI_models"] })),
		"ai-models",
		"空白 category 回退 tags，忽略大小写 / 下划线",
	);
	assert.equal(feed.feedCategoryOf(newsItem({ category: null, tags: ["Papers"] })), "paper");
	assert.equal(
		feed.feedCategoryOf(newsItem({ category: null, tags: ["资讯", "unknown-slug"] })),
		"other",
	);
	assert.equal(feed.feedCategoryOf(newsItem({ category: null, tags: [] })), "other");
	assert.equal(feed.feedCategoryOf(null), "other");

	assert.equal(feed.feedCategoryLabelOf("ai-models"), "模型");
	assert.equal(feed.feedCategoryLabelOf("ai-products"), "产品");
	assert.equal(feed.feedCategoryLabelOf("industry"), "行业");
	assert.equal(feed.feedCategoryLabelOf("paper"), "论文");
	assert.equal(feed.feedCategoryLabelOf("tip"), "技巧");
	assert.equal(feed.feedCategoryLabelOf("opinion"), "观点");
	assert.equal(feed.feedCategoryLabelOf("other"), "其他");
	assert.equal(feed.feedCategoryLabelOf("all"), "全部");
	assert.equal(feed.feedCategoryLabelOf("unknown"), "其他");
	assert.deepEqual(feed.FEED_CATEGORY_IDS, [
		"ai-models",
		"ai-products",
		"industry",
		"paper",
		"tip",
		"opinion",
		"other",
	]);
});

test("标签中文映射：已知英文 category 翻成中文，未知英文 slug 过滤，中文 / 混排标签保留", () => {
	assert.equal(feed.feedTagLabelOf("industry"), "行业");
	assert.equal(feed.feedTagLabelOf("ai-models"), "模型");
	assert.equal(feed.feedTagLabelOf("ai-products"), "产品");
	assert.equal(feed.feedTagLabelOf("tip"), "技巧");
	assert.equal(feed.feedTagLabelOf("paper"), "论文");
	assert.equal(feed.feedTagLabelOf("opinion"), "观点");
	assert.equal(feed.feedTagLabelOf("AI_models"), "模型");
	assert.equal(feed.feedTagLabelOf("  industry  "), "行业");
	assert.equal(feed.feedTagLabelOf("some-new-cat"), "");
	assert.equal(feed.feedTagLabelOf("unknown"), "");
	assert.equal(feed.feedTagLabelOf("AI芯片"), "AI芯片");
	assert.equal(feed.feedTagLabelOf("Nvidia"), "Nvidia");
	assert.equal(feed.feedTagLabelOf("AI"), "AI");
	assert.equal(feed.feedTagLabelOf(""), "");
	assert.equal(feed.FEED_TAG_LABELS.industry, "行业");
});

test("动态版块说明：默认说明 / 展示文本 / 可保存规则 / 保存请求", () => {
	assert.equal(
		feed.FEED_DEFAULT_INSTRUCTION,
		"为我打造一个关于我兴趣的动态版块。保持内容简洁直接。确保可快速浏览。尽量避免点击诱饵。",
	);
	assert.equal(feed.FEED_INSTRUCTION_ENDPOINT, "/api/v1/agent/feed/instruction");
	assert.equal(feed.FEED_INSTRUCTION_MAX_CHARS, 1000);
	assert.equal(feed.feedInstructionTextOf(""), feed.FEED_DEFAULT_INSTRUCTION);
	assert.equal(feed.feedInstructionTextOf(null), feed.FEED_DEFAULT_INSTRUCTION);
	assert.equal(feed.feedInstructionTextOf("  只看摄影  "), "只看摄影");

	const initial = "只看摄影";
	assert.deepEqual(feed.feedInstructionSaveStateOf("", initial), {
		value: "",
		blank: true,
		changed: true,
		tooLong: false,
		canSave: false,
	});
	assert.equal(feed.feedInstructionSaveStateOf("  只看摄影 \n", initial).canSave, false, "未改动（含首尾空白）");
	assert.equal(feed.feedInstructionSaveStateOf("只看摄影与徒步", initial).canSave, true);
	assert.equal(
		feed.feedInstructionSaveStateOf("只看摄影与徒步", initial, { saving: true }).canSave,
		false,
		"保存中防连点",
	);
	assert.equal(feed.feedInstructionSaveStateOf("字".repeat(1001), initial).tooLong, true);
	assert.equal(feed.feedInstructionSaveStateOf("字".repeat(1001), initial).canSave, false);
	assert.equal(feed.feedInstructionSaveStateOf("字".repeat(1000), initial).canSave, true);

	assert.deepEqual(feed.feedInstructionSaveInit("  只看摄影 "), {
		method: "POST",
		body: JSON.stringify({ instruction: "只看摄影" }),
	});
});

test("卡片标签：去掉「资讯」/ 分类中文标签 / 来源名重复项、旧卡截断来源前缀、英文映射中文、去重、最多 3 个", () => {
	assert.deepEqual(feed.feedTagsOf(newsItem()), [], "与分类中文标签重复的行业标签被过滤");
	assert.deepEqual(
		feed.feedTagsOf(
			newsItem({ tags: ["资讯", "芯片", "TechCrunch：AI（RS", "开源", "模型", "芯片"] }),
		),
		["芯片", "开源", "模型"],
	);
	assert.deepEqual(feed.feedTagsOf(newsItem({ tags: null })), []);

	// 完整 sourceName 与旧数据截断前缀（16 字）都不上屏；模型给的长标签保留 3 个
	const cleaned = feed.feedTagsOf(
		newsItem({
			sourceName: "TechCrunch：AI（RSS）",
			tags: ["资讯", "industry", "TechCrunch：AI（RS", "TechCrunch：AI（RSS）", "Nvidia"],
		}),
	);
	assert.deepEqual(cleaned, ["Nvidia"]);

	// 未知英文 slug 过滤；中文 / 混排标签保留；映射后去重；分类中文标签过滤
	assert.deepEqual(
		feed.feedTagsOf(
			newsItem({
				category: "ai-models",
				sourceName: "机器之心",
				tags: ["资讯", "机器之心", "ai-models", "some-new-cat", "AI芯片", "模型", "Nvidia", "paper"],
			}),
		),
		["AI芯片", "Nvidia", "论文"],
	);
});

/* ── 筛选与统计 ─────────────────────────────────────────── */

const FIXTURE = [
	newsItem({
		id: "n-model-dom",
		category: "ai-models",
		link: "https://www.ithome.com/0/1.htm",
		tags: ["资讯", "ai-models", "IT之家"],
	}),
	newsItem({
		id: "n-product-ovs",
		category: "ai-products",
		sourceName: "TechCrunch：AI（RSS）",
		link: "https://techcrunch.com/x",
		tags: ["资讯", "ai-products", "TechCrunch"],
	}),
	newsItem({
		id: "n-fallback-ovs",
		category: null,
		sourceName: "The Verge",
		link: "https://www.theverge.com/x",
		tags: ["资讯", "paper", "机器之心"],
	}),
	newsItem({
		id: "n-other-dom",
		category: "   ",
		sourceName: null,
		link: "https://www.36kr.com/p/1",
		tags: ["资讯", "无分类标签", "36氪"],
	}),
	nonNewsItem("memory", { id: "m-1" }),
	nonNewsItem("conversation", { id: "c-1" }),
	nonNewsItem("agent", { id: "a-1" }),
];

test("筛选：只留资讯；分类与来源地区同时生效（AND）；非资讯绝不混入", () => {
	const ids = (items) => items.map((item) => item.id);
	assert.deepEqual(ids(feed.feedFilterOf(FIXTURE)), [
		"n-model-dom",
		"n-product-ovs",
		"n-fallback-ovs",
		"n-other-dom",
	]);
	assert.deepEqual(ids(feed.feedFilterOf(FIXTURE, { category: "all", origin: "all" })), [
		"n-model-dom",
		"n-product-ovs",
		"n-fallback-ovs",
		"n-other-dom",
	]);
	assert.deepEqual(ids(feed.feedFilterOf(FIXTURE, { category: "ai-models", origin: "all" })), [
		"n-model-dom",
	]);
	assert.deepEqual(ids(feed.feedFilterOf(FIXTURE, { category: "other", origin: "all" })), [
		"n-other-dom",
	]);
	assert.deepEqual(ids(feed.feedFilterOf(FIXTURE, { category: "all", origin: "domestic" })), [
		"n-model-dom",
		"n-other-dom",
	]);
	assert.deepEqual(ids(feed.feedFilterOf(FIXTURE, { category: "all", origin: "overseas" })), [
		"n-product-ovs",
		"n-fallback-ovs",
	]);
	assert.deepEqual(
		ids(feed.feedFilterOf(FIXTURE, { category: "paper", origin: "overseas" })),
		["n-fallback-ovs"],
		"分类 + 地区 AND：旧卡 tags 回退分类同样命中",
	);
	assert.deepEqual(
		ids(feed.feedFilterOf(FIXTURE, { category: "paper", origin: "domestic" })),
		[],
	);
	assert.deepEqual(feed.feedFilterOf(null, { category: "all", origin: "all" }), []);
});

test("统计：只算资讯——按分类计数 + 去重来源名（国内 / 海外分组、带条数）", () => {
	const stats = feed.feedStatsOf(FIXTURE);
	assert.equal(stats.total, 4, "只统计资讯，非资讯不计入");
	assert.deepEqual(stats.byCategory, {
		"ai-models": 1,
		"ai-products": 1,
		industry: 0,
		paper: 1,
		tip: 0,
		opinion: 0,
		other: 1,
	});
	assert.deepEqual(
		stats.sources
			.map((row) => ({ name: row.name, origin: row.origin, count: row.count }))
			.sort((a, b) => a.name.localeCompare(b.name)),
		[
			{ name: "36氪", origin: "domestic", count: 1 },
			{ name: "IT之家", origin: "domestic", count: 1 },
			{ name: "TechCrunch：AI（RSS）", origin: "overseas", count: 1 },
			{ name: "The Verge", origin: "overseas", count: 1 },
		],
	);
	assert.equal(Object.hasOwn(stats, "byKind"), false, "不再有本机 kind 计数");

	const repeated = feed.feedStatsOf([
		newsItem({ id: "n-1", category: "industry", tags: ["资讯", "industry", "IT之家"], link: "https://www.ithome.com/a" }),
		newsItem({ id: "n-2", category: "industry", tags: ["资讯", "industry", "IT之家"], link: "https://www.ithome.com/b" }),
	]);
	assert.equal(repeated.total, 2);
	assert.equal(repeated.byCategory.industry, 2);
	assert.deepEqual(repeated.sources, [{ name: "IT之家", origin: "domestic", count: 2 }]);

	const empty = feed.feedStatsOf(null);
	assert.equal(empty.total, 0);
	assert.deepEqual(empty.byCategory, {
		"ai-models": 0,
		"ai-products": 0,
		industry: 0,
		paper: 0,
		tip: 0,
		opinion: 0,
		other: 0,
	});
	assert.deepEqual(empty.sources, []);
});

test("统计：来源名按 sourceName 分组（完整名、不被 LLM 标签覆盖），长名不截断", () => {
	const longName = "TechCrunch：AI（RSS 与官方博客聚合来源完整名称示例）";
	const items = [
		newsItem({
			id: "n-a",
			sourceName: longName,
			tags: ["AI芯片", "Nvidia", "出口管制", "行业资讯"],
			link: "https://techcrunch.com/a",
		}),
		newsItem({ id: "n-b", sourceName: longName, tags: ["资讯", "AI"], link: "https://techcrunch.com/b" }),
		newsItem({ id: "n-c", sourceName: null, tags: ["资讯", "ai", "IT之家"], link: "https://www.ithome.com/c" }),
		newsItem({ id: "n-d", sourceName: null, tags: ["AI", "芯片"], link: "https://www.36kr.com/d" }),
	];
	const stats = feed.feedStatsOf(items);
	assert.equal(stats.total, 4);
	const tech = stats.sources.find((row) => row.name === longName);
	assert.ok(tech, "完整长来源名保留在统计里");
	assert.equal(tech.count, 2);
	assert.equal(tech.origin, "overseas");
	assert.equal(stats.sources.some((row) => row.name === "出口管制"), false, "标签不冒充来源名");
	assert.ok(stats.sources.some((row) => row.name === "IT之家" && row.count === 1));
	assert.ok(stats.sources.some((row) => row.name === "36kr.com" && row.count === 1));
});

test("常量：只留资讯 / 分类与地区筛选清单 / 接口清单（含说明端点）/ AIHOT 地址", () => {
	assert.deepEqual(feed.FEED_KINDS, ["news"]);
	assert.deepEqual(feed.FEED_CATEGORY_FILTERS.map((row) => row.id), [
		"all",
		"ai-models",
		"ai-products",
		"industry",
		"paper",
		"tip",
		"opinion",
		"other",
	]);
	assert.deepEqual(
		feed.FEED_CATEGORY_FILTERS.map((row) => row.label),
		["全部", "模型", "产品", "行业", "论文", "技巧", "观点", "其他"],
	);
	assert.deepEqual(feed.FEED_ORIGIN_FILTERS.map((row) => row.id), ["all", "domestic", "overseas"]);
	assert.equal(
		feed.FEED_AIHOT_API_URL,
		"https://aihot.news/api/v1/items?mode=selected&window=24h&limit=100&lang=zh",
	);
	const paths = feed.FEED_API_ENDPOINTS.map((row) => `${row.method} ${row.path}`);
	assert.deepEqual(paths, [
		"GET /api/v1/agent/feed?kind=news&limit=50",
		"POST /api/v1/agent/feed/refresh",
		"POST /api/v1/agent/feed/:id/feedback",
		"POST /api/v1/agent/feed/:id/read",
	]);
	const instructionPaths = feed.FEED_INSTRUCTION_API_ENDPOINTS.map((row) => `${row.method} ${row.path}`);
	assert.deepEqual(instructionPaths, [
		"GET /api/v1/agent/feed/instruction",
		"POST /api/v1/agent/feed/instruction",
	]);
});

test("时间文案：刚刚 / 分钟 / 小时 / 天 / 日期；非法返回空串", () => {
	const now = Date.parse("2026-12-17T12:00:00.000Z");
	assert.equal(feed.feedTimeText("2026-12-17T11:59:30.000Z", now), "刚刚");
	assert.equal(feed.feedTimeText("2026-12-17T11:55:00.000Z", now), "5 分钟前");
	assert.equal(feed.feedTimeText("2026-12-17T10:00:00.000Z", now), "2 小时前");
	assert.equal(feed.feedTimeText("2026-12-14T12:00:00.000Z", now), "3 天前");
	assert.equal(feed.feedTimeText("2026-12-01T00:00:00.000Z", now), "12-01");
	assert.equal(feed.feedTimeText("2025-11-01T00:00:00.000Z", now), "2025-11-01");
	assert.equal(feed.feedTimeText("2026-12-17T12:10:00.000Z", now), "刚刚");
	assert.equal(feed.feedTimeText("", now), "");
	assert.equal(feed.feedTimeText("not-a-date", now), "");
});

test("反馈动作：同项再点 = 清除，否则设为目标反馈", () => {
	assert.equal(feed.feedFeedbackActionOf(null, "like"), "like");
	assert.equal(feed.feedFeedbackActionOf("like", "like"), "clear");
	assert.equal(feed.feedFeedbackActionOf("like", "dislike"), "dislike");
	assert.equal(feed.feedFeedbackActionOf("dislike", "dislike"), "clear");
	assert.equal(feed.feedFeedbackActionOf(null, "clear"), "clear");
});

/* ── 渲染转义 / 链接白名单 / 来源弹层 ───────────────────── */

test("卡片 HTML：标题顶到第一行、无来源行，时间与反馈/原文/展开同在底行，展开区放分类 / 标签 / 来源引用", () => {
	const html = feed.feedCardHtml(
		newsItem({
			id: 'id" onclick="x',
			category: "industry",
			sourceName: "TechCrunch：AI（RSS）",
			title: '<img src=x onerror=alert(1)>',
			summary: '<script>alert(2)</script>',
			reason: '<b>理由</b>',
			tags: ["资讯", "industry", "AI芯片", "Nvidia"],
			link: "https://techcrunch.com/x?a=1&b=2",
		}),
	);
	assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"), "标题转义");
	assert.ok(!html.includes("<img src=x"), "不出现原始标签");
	assert.ok(html.includes("&lt;script&gt;"), "摘要转义");
	assert.ok(html.includes("&lt;b&gt;理由&lt;/b&gt;"), "理由转义");
	assert.ok(html.includes('href="https://techcrunch.com/x?a=1&amp;b=2"'), "合法链接保留且属性转义");
	assert.ok(html.includes('target="_blank"'), "外链新开");
	assert.ok(html.includes('rel="noopener noreferrer"'), "外链 noopener");
	assert.ok(html.includes("data-feed-expand"), "展开按钮");
	assert.ok(html.includes('aria-expanded="false"'), "默认收起");
	assert.ok(html.includes(">展开</span>"), "默认显示展开文案");
	assert.ok(!html.includes(">收起</span>"), "默认不显示收起文案");
	assert.ok(
		html.includes('class="feed-card-extra-wrap" inert aria-hidden="true"'),
		"折叠态展开区 inert + aria-hidden，对辅助技术隐藏",
	);
	assert.ok(
		!/class="feed-card-extra-wrap"[^>]*\shidden(?=[\s=>])/.test(html),
		"不用 hidden 属性瞬时切换",
	);
	assert.ok(html.includes('class="feed-card-extra"'), "展开区动画内层节点存在");

	assert.ok(!html.includes("feed-card-top"), "不再有顶部来源 / 时间行");
	assert.ok(!html.includes("feed-source"), "不再渲染顶部来源名");
	assert.ok(!html.includes("TechCrunch：AI（RS"), "来源名不上卡片");
	assert.match(
		html,
		/<article[^>]*>\s*<h2 class="feed-card-title">/,
		"标题直接顶到卡片第一行",
	);
	const titleAt = html.indexOf('<h2 class="feed-card-title">');
	const summaryAt = html.indexOf('class="feed-card-summary"');
	assert.ok(titleAt > 0 && titleAt < summaryAt, "标题在摘要之前");

	const moreAt = html.indexOf('class="feed-card-more"');
	const extraAt = html.indexOf('class="feed-card-extra-wrap"');
	assert.ok(moreAt > 0 && extraAt > moreAt, "操作行在展开区之前");
	for (const [marker, label] of [
		['role="group" aria-label="反馈"', "反馈分组"],
		['data-feed-feedback="like"', "赞按钮"],
		['data-feed-feedback="dislike"', "不感兴趣按钮"],
	]) {
		const at = html.indexOf(marker);
		assert.ok(at > moreAt && at < extraAt, `${label} 位于操作行，不在展开区`);
	}
	assert.equal((html.match(/data-feed-feedback="like"/g) || []).length, 1, "赞按钮只出现一次");
	assert.equal((html.match(/data-feed-feedback="dislike"/g) || []).length, 1, "不感兴趣按钮只出现一次");
	assert.ok(!html.includes("feed-card-foot"), "展开区不再有底部反馈行");

	const timeAt = html.indexOf('<time class="feed-time"');
	const dislikeAt = html.indexOf('data-feed-feedback="dislike"');
	assert.ok(timeAt > dislikeAt, "时间在反馈按钮之后");
	assert.ok(timeAt > moreAt && timeAt < extraAt, "时间移到底部操作行，不在顶部");
	const extAt = html.indexOf('class="feed-ext"');
	const expandAt = html.indexOf("data-feed-expand");
	assert.ok(extAt > moreAt && extAt < extraAt, "原文链接移到底部操作行");
	assert.ok(extAt < expandAt, "原文链接在展开按钮左侧");
	assert.ok(html.indexOf("feed-more-left") > moreAt, "左侧分组在操作行内");
	assert.ok(html.indexOf("feed-more-right") > moreAt, "右侧分组在操作行内");

	for (const [marker, label] of [
		["推荐理由", "理由标签"],
		["&lt;b&gt;理由&lt;/b&gt;", "理由内容"],
		['class="feed-category" data-category="industry"', "分类 chip"],
		[">行业</span>", "分类中文映射"],
		[">AI芯片</span>", "关键词标签"],
		["来源引用", "来源引用标签"],
		["aihot:a1", "sourceRef 原文"],
		["feed-ref-code", "sourceRef 代码样式"],
	]) {
		assert.ok(html.indexOf(marker) > extraAt, `${label} 位于展开区`);
	}
	assert.ok(!html.includes(">industry</span>"), "英文 category 不上屏为可见文本");
	assert.ok(!html.includes("feed-kind"), "不再渲染 kind 徽标");
	assert.ok(!/class="feed-origin"/.test(html), "不再渲染地区徽标");
	assert.ok(!html.includes('data-origin="'), "不再渲染地区 data-origin");
	assert.ok(!html.includes("<details"), "不用原生 details");
	assert.ok(!html.includes("data-feed-ref"), "来源引用不再常驻按钮");
	assert.ok(!html.includes("feed-ref-pop"), "不再有来源引用浮层");

	const noLink = feed.feedCardHtml(newsItem({ link: "javascript:alert(1)" }));
	assert.ok(!noLink.includes('href="javascript:'), "javascript: 链接不渲染");
	assert.ok(!noLink.includes("原文 ↗"), "无安全链接不出原文入口");

	assert.equal(
		feed.feedCardHtml(nonNewsItem("memory", { tags: ["偏好"] })),
		"",
		"非资讯卡不渲染",
	);
	const noRef = feed.feedCardHtml(newsItem({ sourceRef: "" }));
	assert.ok(!noRef.includes("feed-card-ref"), "无 sourceRef 不出空引用");
	assert.ok(!noRef.includes("来源引用"), "无 sourceRef 不显示来源引用标签");
	assert.equal(feed.feedCardHtml(null), "");
});

test("卡片 HTML：展开态 is-open / aria-expanded=true / inert 移除，重渲染保留状态", () => {
	feed.feedView.expanded.add("n-1");
	const html = feed.feedCardHtml(newsItem());
	assert.ok(html.includes('class="feed-card is-open"'), "展开态 class");
	assert.ok(html.includes('aria-expanded="true"'));
	assert.ok(html.includes(">收起</span>"));
	assert.match(html, /<div class="feed-card-extra-wrap">/, "展开态不带 inert / aria-hidden");
	assert.ok(
		!/class="feed-card-extra-wrap"[^>]*\b(inert|aria-hidden)\b/.test(html),
		"展开态对辅助技术可见",
	);
	const moreAt = html.indexOf('class="feed-card-more"');
	const extraAt = html.indexOf('class="feed-card-extra-wrap"');
	assert.ok(html.indexOf("推荐理由") > extraAt, "理由在展开区");
	assert.ok(html.indexOf("来源引用") > extraAt, "来源引用在展开区");
	const likeAt = html.indexOf('data-feed-feedback="like"');
	assert.ok(likeAt > moreAt && likeAt < extraAt, "展开态反馈仍在操作行");
	feed.feedView.expanded.clear();
	const collapsed = feed.feedCardHtml(newsItem());
	assert.ok(collapsed.includes('aria-expanded="false"'));
	assert.ok(collapsed.includes('class="feed-card-extra-wrap" inert aria-hidden="true"'));
	assert.ok(!collapsed.includes("is-open"), "收起态无 is-open");
});

test("卡片 HTML：sourceName 不上卡片但仍参与标签去重，反馈按下态", () => {
	const longName = "TechCrunch：AI（RSS 与官方博客）";
	const item = newsItem({
		sourceName: longName,
		category: "other",
		tags: ["AI芯片", "Nvidia", "出口管制", "行业资讯"],
		link: "https://techcrunch.com/x",
		feedback: "like",
	});
	const html = feed.feedCardHtml(item);
	assert.ok(!html.includes(longName), "sourceName 不再显示在卡片上");
	assert.ok(!html.includes("feed-source"), "不再渲染来源名节点");
	const extraAt = html.indexOf('class="feed-card-extra-wrap"');
	assert.ok(html.indexOf("出口管制") > extraAt, "标签在展开区");
	assert.deepEqual(feed.feedTagsOf(item), ["AI芯片", "Nvidia", "出口管制"]);
	assert.deepEqual(
		feed.feedTagsOf(newsItem({ sourceName: "机器之心", tags: ["资讯", "机器之心", "ai"] })),
		["AI"],
		"与 sourceName 相同的标签被过滤，英文 category 映射中文",
	);
	assert.match(html, /data-feed-feedback="like"\s+aria-pressed="true"/, "已赞按钮 aria-pressed=true");
	assert.match(
		html,
		/data-feed-feedback="dislike"\s+aria-pressed="false"/,
		"未选的不感兴趣 aria-pressed=false",
	);
});

test("加载骨架：按数量渲染占位卡，标题占位在第一行，无顶部元信息占位，不含用户内容", () => {
	const html = feed.feedSkeletonHtml(3);
	assert.equal((html.match(/feed-skeleton/g) || []).length, 3);
	assert.ok(html.includes("feed-skel-title"));
	assert.match(html, /<div class="feed-card feed-skeleton" aria-hidden="true">\s*<span class="feed-skel feed-skel-title">/);
	assert.ok(!html.includes("feed-card-top"), "骨架无顶部来源行占位");
	assert.ok(!html.includes("feed-skel-name"), "骨架无来源名占位");
	assert.ok(!html.includes("feed-skel-meta"), "骨架无元信息占位");
	assert.ok(!html.includes("<script"));
});

test("来源与接口弹层：只留资讯口径（AIHOT / 六个端点 / 鉴权 / 分类与地区口径 / 当前资讯统计）", () => {
	const stats = feed.feedStatsOf(FIXTURE);
	const html = feed.feedSourcesHtml(stats);
	assert.ok(html.includes("https://aihot.news/api/v1/items?mode=selected&amp;window=24h&amp;limit=100&amp;lang=zh"));
	assert.ok(html.includes("匿名只读"));
	assert.ok(html.includes("/api/v1/agent/feed?kind=news&amp;limit=50"));
	assert.ok(html.includes("/api/v1/agent/feed/refresh"));
	assert.ok(html.includes("/api/v1/agent/feed/:id/feedback"));
	assert.ok(html.includes("/api/v1/agent/feed/:id/read"));
	assert.ok(html.includes("/api/v1/agent/feed/instruction"));
	assert.ok(html.includes("GET") && html.includes("POST"));
	assert.ok(html.includes("ai-models") && html.includes("模型"));
	assert.ok(html.includes("ai-products") && html.includes("产品"));
	assert.ok(html.includes("industry") && html.includes("行业"));
	assert.ok(html.includes("paper") && html.includes("论文"));
	assert.ok(html.includes("tip") && html.includes("技巧"));
	assert.ok(html.includes("opinion") && html.includes("观点"));
	assert.ok(html.includes("不是 AIHOT 官方分类"));
	assert.ok(html.includes("FEED_ENABLED=false"));
	assert.ok(html.includes("feed_disabled"));
	assert.ok(html.includes("403"));
	assert.ok(html.includes("sourceName"));
	assert.ok(html.includes("tags[2]"));
	assert.ok(html.includes("sourceRef"), "口径里仍说明 sourceRef 展示位置");
	assert.ok(html.includes("当前列表 4 条"));
	assert.ok(html.includes("IT之家 ×1"));
	assert.ok(html.includes("36氪 ×1"));
	assert.ok(html.includes("TechCrunch：AI（RSS） ×1"));
	assert.ok(html.includes("The Verge ×1"));
	assert.ok(
		html.includes('<span class="feed-stat-pill-name">模型</span><b>1</b>'),
		"统计按资讯分类计数",
	);
	// 本机来源整块与旧文案已删除
	for (const banned of [
		"本机",
		"记忆",
		"对话",
		"电脑活动",
		"会话摘要",
		"任务 transcript",
		"global 记忆 / 画像",
		"本机三类",
		"记忆 1 · 对话 1 · 电脑活动 1",
	]) {
		assert.ok(!html.includes(banned), `弹层不应包含 ${banned}`);
	}
	assert.ok(!html.includes("不再 16 字截断"), "旧长句移除");
	assert.ok(!html.includes("本机 harness 筛选 / 生成后写入 feed 库"), "旧长句移除");
	assert.ok(!html.includes("按原文链接域名粗分"), "压缩为短句");

	const emptyHtml = feed.feedStatsHtml(null);
	assert.ok(emptyHtml.includes("当前列表 0 条"));
	assert.ok(emptyHtml.includes(">模型</span><b>0</b>"));
	assert.ok(!emptyHtml.includes("本机"));
});

test("来源弹层开关：openFeedSources 用通用 openModal 打开「来源与接口」弹层，内容按当前筛选统计", () => {
	feed.feedView.items = FIXTURE;
	feed.feedView.disabled = false;
	feed.feedView.filterCategory = "all";
	feed.feedView.filterOrigin = "all";
	globalThis.__feedModals = [];
	feed.openFeedSources();
	const call = globalThis.__feedModals.at(-1);
	assert.equal(call.title, "来源与接口");
	assert.equal(call.className, "modal-feed-sources");
	assert.equal(call.hasBody, true, "弹层内容由 bodyBuilder 现场渲染");
	assert.ok(feed.feedSourcesHtml(feed.feedStatsOf(FIXTURE)).includes("当前列表 4 条"));
	feed.feedView.items = [];
	feed.feedView.filterCategory = "all";
	feed.feedView.filterOrigin = "all";
});

/* ── 路由识别与 go("feed") ──────────────────────────────── */

globalThis.__routeState = {
	routeGen: 0,
	navToken: 0,
	selfNavHash: "",
	conversationId: "",
	chatKind: "",
	chats: [],
};
globalThis.location = { hash: "#/feed" };
const route = await import("../web/route.js");

test("currentRoute：#/feed 与 #/feed?... 落 feed，不误伤 /feedback 等前缀", () => {
	const at = (hash) => {
		globalThis.location.hash = hash;
		return route.currentRoute();
	};
	assert.equal(at("#/feed"), "feed");
	assert.equal(at("#/feed?from=sidebar"), "feed");
	assert.equal(at("#/feed/"), "feed");
	assert.equal(at("#/feedback"), "chat");
	assert.equal(at("#/"), "chat");
	assert.equal(at("#/search"), "search");
	assert.equal(at("#/review"), "review");
	assert.equal(at("#/settings"), "settings");
});

test("go(\"feed\") 写 #/feed，go(\"chat\") 回 #/", () => {
	globalThis.location.hash = "#/";
	route.go("feed");
	assert.equal(globalThis.location.hash, "#/feed");
	assert.equal(globalThis.__routeState.selfNavHash, "#/feed");
	route.go("chat");
	assert.equal(globalThis.location.hash, "#/");
});

/* ── 静态接线 ───────────────────────────────────────────── */

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../web");

test("静态接线：侧栏入口归位到群组之后（分区头同级、无选中态），视图骨架与模块均已接上", () => {
	const html = readFileSync(join(WEB_DIR, "index.html"), "utf8");

	// 收起轨道：rail-feed 排在 rail-groups 之后、rail-flex 之前，不挂 aria-current
	const railGroupsAt = html.indexOf('id="rail-groups"');
	const railFeedAt = html.indexOf('id="rail-feed"');
	const railFlexAt = html.indexOf('class="rail-flex"');
	assert.ok(railGroupsAt > 0 && railFeedAt > railGroupsAt && railFlexAt > railFeedAt, "rail-feed 在 rail-groups 之后");
	const railFeedTag = /<button class="rail-btn" id="rail-feed"[^>]*>/.exec(html);
	assert.ok(railFeedTag, "rail-feed 仍是 rail-btn");
	assert.ok(!railFeedTag[0].includes("aria-current"), "rail-feed 不挂 aria-current");
	assert.ok(railFeedTag[0].includes('aria-label="动态"'));

	// 展开侧栏：open-feed 在 sec-groups 之后、side-foot 之前；形如分区头，不是独立 side-item
	const secGroupsAt = html.indexOf('id="sec-groups"');
	const secFeedAt = html.indexOf('id="sec-feed"');
	const openFeedAt = html.indexOf('id="open-feed"');
	const sideFootAt = html.indexOf('class="side-foot"');
	assert.ok(secGroupsAt > 0 && secFeedAt > secGroupsAt, "sec-feed 排在群组之后");
	assert.ok(openFeedAt > secFeedAt && openFeedAt < sideFootAt, "open-feed 在群组之后、底部之前");
	const openFeedTag = /<button class="side-sec-head" id="open-feed"[^>]*>/.exec(html);
	assert.ok(openFeedTag, "open-feed 复用 .side-sec-head（与分区头同级）");
	assert.ok(!openFeedTag[0].includes("aria-current"), "open-feed 不挂 aria-current");
	assert.ok(openFeedTag[0].includes('aria-label="动态"'));
	const secFeedHtml = html.slice(secFeedAt, html.indexOf("</section>", secFeedAt));
	assert.ok(secFeedHtml.includes("side-sec-top"), "与分区头同一套 .side-sec-top 行结构");
	assert.ok(secFeedHtml.includes("sec-ico"), "图标槽与分区头一致");
	assert.ok(secFeedHtml.includes("sec-name"), "标题与分区头一致");
	assert.ok(!secFeedHtml.includes("side-sec-body"), "动态入口没有折叠体");
	assert.ok(!secFeedHtml.includes("sec-more"), "动态入口不带 ⋯");
	assert.ok(!secFeedHtml.includes("side-item feed-entry"), "不再是独立 side-item 行");
	assert.ok(!html.includes('id="open-feed"') || html.indexOf('id="open-feed"') > secGroupsAt, "总管之后不再有旧动态行");

	// 动态视图骨架
	assert.match(html, /<main class="main feed" id="view-feed" hidden>/);
	assert.match(html, /id="feed-sources-toggle"[^>]*aria-haspopup="dialog"[^>]*>来源</);
	assert.match(html, /id="feed-refresh"[^>]*aria-label="刷新动态"/);
	assert.match(html, /id="feed-list"/);
	assert.match(html, /id="feed-filters"/);
	assert.match(html, /id="feed-state"/);
	assert.match(html, /id="feed-instruction"[^>]*aria-label="动态版块说明"/);
	assert.match(html, /id="feed-instruction-text"/);
	assert.ok(!html.includes('id="feed-sources"'), "不再有常驻来源面板节点（改为弹层）");

	const domSrc = readFileSync(join(WEB_DIR, "dom.js"), "utf8");
	assert.match(domSrc, /feedInstruction: document\.getElementById\("feed-instruction"\)/);
	assert.match(domSrc, /feedInstructionText: document\.getElementById\("feed-instruction-text"\)/);
	assert.match(domSrc, /feedSourcesToggle: document\.getElementById\("feed-sources-toggle"\)/);
	assert.match(domSrc, /openFeed: document\.getElementById\("open-feed"\)/);
	assert.match(domSrc, /railFeed: document\.getElementById\("rail-feed"\)/);

	const app = readFileSync(join(WEB_DIR, "app.js"), "utf8");
	assert.match(app, /import "\.\/feed-page\.js";/);
	assert.match(app, /wireFeedPage\(\);/);

	const style = readFileSync(join(WEB_DIR, "style.css"), "utf8");
	assert.match(style, /@import url\("\.\/style-35-feed\.css"\);\s*$/);

	// route.js：动态入口不亮选中态；执事 / 群组 / 会话选中逻辑保持
	const routeSrc = readFileSync(join(WEB_DIR, "route.js"), "utf8");
	assert.match(routeSrc, /openFeed/);
	assert.match(routeSrc, /closeFeed/);
	assert.ok(!/railFeed\?\.setAttribute\("aria-current"/.test(routeSrc), "route.js 不再给 rail-feed 设 aria-current");
	assert.ok(!/openFeed\?\.setAttribute\("aria-current"/.test(routeSrc), "route.js 不再给 open-feed 设 aria-current");
	assert.match(routeSrc, /el\.railChats\?\.setAttribute\("aria-current"/);
	assert.match(routeSrc, /el\.railPartners\?\.setAttribute\("aria-current"/);
	assert.match(routeSrc, /el\.railGroups\?\.setAttribute\("aria-current"/);

	// sidebar-morph.js：图标飞行配对顺序与页面一致（群组 → 动态）
	const morphSrc = readFileSync(join(WEB_DIR, "sidebar-morph.js"), "utf8");
	const pairGroups = morphSrc.indexOf('["#rail-groups svg", "#sec-groups-toggle .sec-ico"]');
	const pairFeed = morphSrc.indexOf('["#rail-feed svg", "#open-feed svg"]');
	const pairSettings = morphSrc.indexOf('["#rail-settings svg", "#open-settings svg"]');
	assert.ok(pairGroups > 0 && pairFeed > pairGroups && pairSettings > pairFeed, "图标飞行配对顺序与页面一致");

	// shell.js：折叠分区清单不含 feed，不给动态入口误绑折叠监听
	const shellSrc = readFileSync(join(WEB_DIR, "shell.js"), "utf8");
	assert.match(shellSrc, /const SIDE_SECTIONS = \["partners", "chats", "projects", "groups"\];/);

	// nav-history.js：返回 / 前进标签
	const navSrc = readFileSync(join(WEB_DIR, "nav-history.js"), "utf8");
	assert.match(navSrc, /hash\.startsWith\("#\/feed"\)\) return "动态"/);

	const feedCss = readFileSync(join(WEB_DIR, "style-35-feed.css"), "utf8");
	assert.ok(feedCss.includes("#view-feed"));
	assert.ok(feedCss.includes("@media (max-width: 980px)"));
	assert.ok(feedCss.includes("@media (max-width: 800px)"));
	assert.match(feedCss, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
	assert.ok(!feedCss.includes("max-width: 820px"), "不再限制 820px 居中单栏");
	assert.ok(feedCss.includes(".feed-card"));
	const moreCss = /\.feed-card-more\s*\{[^}]*\}/.exec(feedCss)?.[0] || "";
	assert.match(moreCss, /justify-content:\s*space-between/, "操作行左右分布");
	assert.match(moreCss, /flex-wrap:\s*wrap/, "窄卡操作行可换行不溢出");
	assert.ok(!feedCss.includes(".feed-card-top"), "顶部来源行样式已移除");
	assert.ok(!feedCss.includes(".feed-source"), "来源名样式已移除");
	assert.ok(feedCss.includes(".feed-category"), "分类 chip 样式存在");
	assert.ok(!feedCss.includes(".feed-kind"), "旧 kind 徽标样式已移除");
	assert.ok(!/\.feed-origin\s*\{/.test(feedCss), "旧地区徽标样式已移除");
	assert.ok(!feedCss.includes(".feed-src-local"), "本机来源样式已移除");
	assert.ok(feedCss.includes(".feed-more-left"));
	assert.ok(feedCss.includes(".feed-more-right"));
	assert.ok(feedCss.includes(".feed-time"));
	assert.ok(feedCss.includes(".feed-ext"));
	assert.ok(feedCss.includes(".feed-feedback-btn"));
	const extraWrapCss = /\.feed-card-extra-wrap\s*\{[^}]*\}/.exec(feedCss)?.[0] || "";
	assert.match(extraWrapCss, /grid-template-rows:\s*0fr/);
	assert.match(extraWrapCss, /grid-template-rows\s*\.22s\s*ease/, "展开 220ms ease 过渡");
	assert.match(extraWrapCss, /opacity\s*\.18s\s*ease/, "不透明度过渡");
	const openWrapCss = /\.feed-card\.is-open\s+\.feed-card-extra-wrap\s*\{[^}]*\}/.exec(feedCss)?.[0] || "";
	assert.match(openWrapCss, /grid-template-rows:\s*1fr/);
	assert.match(openWrapCss, /opacity:\s*1/);
	const extraCss = /\.feed-card-extra\s*\{[^}]*\}/.exec(feedCss)?.[0] || "";
	assert.match(extraCss, /min-height:\s*0/);
	assert.match(extraCss, /overflow:\s*hidden/);
	assert.ok(!feedCss.includes(".feed-card-extra[hidden]"), "不再用 hidden 瞬时切换展开区");
	assert.ok(!feedCss.includes(".feed-card-foot"), "旧展开区反馈行样式已移除");
	assert.match(feedCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.feed-card-extra-wrap/);
	assert.ok(feedCss.includes(".feed-more-btn"));
	assert.ok(feedCss.includes(".feed-ref-code"));
	assert.ok(!feedCss.includes(".feed-ref-pop"), "来源引用浮层样式已移除");
	assert.ok(feedCss.includes(".feed-instruction"));
	assert.ok(feedCss.includes("text-overflow: ellipsis"));
	assert.ok(feedCss.includes(".feed-instruction-input"));
	assert.ok(feedCss.includes(".feed-tab"));
	assert.ok(feedCss.includes(".feed-origin-group"));
	assert.ok(feedCss.includes(".feed-origin-btn"));
	assert.ok(feedCss.includes(".feed-skeleton"));
	assert.ok(feedCss.includes(".modal-panel.modal-feed-sources"));
	assert.ok(feedCss.includes(".modal-panel.modal-feed-instruction"));
	assert.ok(feedCss.includes("overflow-wrap: anywhere"));

	const feedSrc = readFileSync(join(WEB_DIR, "feed-page.js"), "utf8");
	assert.match(feedSrc, /\/api\/v1\/agent\/feed\/instruction/);
	assert.match(feedSrc, /改写后用于后续生成的动态。/);
	assert.ok(!feedSrc.includes("你的动态版块由以下指示驱动。你对此提示做出的任何编辑都将应用于今后的动态版块帖子。"));
	assert.match(feedSrc, /openModal\(\s*"动态版块说明"/);
	assert.match(feedSrc, /openModal\(\s*"来源与接口"/);
	assert.match(feedSrc, /className: "modal-feed-sources"/);
	assert.match(feedSrc, /el\.feedSourcesToggle\?\.addEventListener\("click", openFeedSources\)/);
	assert.match(feedSrc, /void loadFeedInstruction\(\)/);
	assert.match(feedSrc, /el\.feedInstruction\?\.addEventListener\("click", openFeedInstructionEditor\)/);
	assert.match(feedSrc, /el\.feedRefresh\?\.addEventListener\("click", \(\) => void refreshFeed\(\)\)/);
	assert.match(feedSrc, /\/api\/v1\/agent\/feed\?kind=news&limit=50/);
	assert.match(feedSrc, /data-feed-category/);
	assert.match(feedSrc, /FEED_CATEGORY_LABELS/);
	assert.match(feedSrc, /item\.kind === "news"/);
	assert.match(feedSrc, /data-feed-expand/);
	assert.match(feedSrc, /feedView\.expanded/);
	assert.match(feedSrc, /feed-card-extra-wrap/);
	assert.ok(!feedSrc.includes("data-feed-kind"), "旧来源类别筛选已移除");
	assert.ok(!feedSrc.includes("FEED_FILTERS"), "旧来源类别清单已移除");
	assert.ok(!feedSrc.includes("filterKind"), "旧 filterKind 状态已移除");
	for (const banned of ["电脑活动", "本机", "记忆", "对话", "会话", "memory", "conversation"]) {
		assert.ok(!feedSrc.includes(banned), `动态页不应包含本机来源文案 / 字段：${banned}`);
	}
	assert.ok(!feedSrc.includes("feed-card-foot"), "卡片不再渲染旧展开区反馈行");
	assert.ok(!feedSrc.includes('class="feed-card-top"'), "卡片不再渲染顶部来源行");
	assert.ok(!feedSrc.includes('class="feed-source"'), "卡片不再渲染来源名");
	assert.match(feedSrc, /const opening = !card\.classList\.contains\("is-open"\)/);
	assert.match(feedSrc, /card\.classList\.toggle\("is-open", opening\)/);
	assert.ok(!feedSrc.includes("extra.hidden"), "toggle 不直接切 hidden，交由 CSS 过渡");
	assert.match(feedSrc, /setAttribute\("inert", ""\)/);
	assert.match(feedSrc, /removeAttribute\("inert"\)/);
	assert.match(feedSrc, /setAttribute\("aria-hidden", "true"\)/);
	assert.match(feedSrc, /removeAttribute\("aria-hidden"\)/);
	assert.ok(!feedSrc.includes("openRefs"), "旧来源引用浮层状态已移除");
});

test("web.ts 静态路由：新资产 feed-page.js / style-35-feed.css 200，首页已带动态视图", async () => {
	const { Hono } = await import("hono");
	const { mountWeb } = await import("./web.ts");
	const app = new Hono();
	mountWeb(app);
	const js = await app.request("/assets/feed-page.js");
	assert.equal(js.status, 200);
	assert.match(js.headers.get("content-type") ?? "", /text\/javascript/);
	assert.equal(js.headers.get("cache-control"), "no-store");
	const css = await app.request("/assets/style-35-feed.css");
	assert.equal(css.status, 200);
	assert.match(css.headers.get("content-type") ?? "", /text\/css/);
	const index = await app.request("/");
	assert.equal(index.status, 200);
	assert.ok((await index.text()).includes('id="view-feed"'));
});
