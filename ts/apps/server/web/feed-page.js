/**
 * 动态页（资讯流，2026-12-17；2026-12-17 J-1 重做；2026-12-17 两列紧凑重排；2026-12-18 展开动画与操作行；
 * 2026-12-18 去来源行与时间下移；2026-12-18 仅资讯与分类筛选）
 *
 * 独立视图 #/feed：主列表只展示外部资讯（`kind=news`，AIHOT 公开只读 API），顶部按资讯分类
 * （AIHOT category 6 类中文映射）与来源地区（国内 / 海外，按原文域名粗分）筛选，两者同时生效。
 * 2026-12-24 起列表顶部多一块「我关注的」（`kind=personal`，由后端主动生成、每张带来源引用）：
 * 单独成区、不参与资讯分类 / 地区筛选与统计，卡片结构与资讯卡一致（展开区放理由 / 标签 / 来源引用）。
 * 页头「来源」打开弹层，短句说明数据出处、接口、鉴权、分类与地区口径。
 *
 * 约定：
 * - 只从 net.js 的 request() 出网络请求；鉴权失败 / FEED_ENABLED=false 都按端点的 403 / 404 处理；
 *   JSON 解析后再按 `kind === "news"` 兜底过滤，防止旧缓存 / 接口异常混入其它类别；
 *   「我关注的」一路单独请求、单独兜底过滤（只认 `kind === "personal"`），这一路失败只少这一块，不影响资讯；
 * - 顶层只做声明 / 常量，不访问 DOM、不发请求（入口 wireFeedPage / openFeed 由 app.js / route.js 调）；
 * - 分类优先取独立 `category` 字段，旧数据缺位时从 tags 识别已知 slug，未知归 `other`；
 * - 国内 / 海外是按原文链接域名的「浏览筛选」，不是 AIHOT 官方分类（见 feedOriginOf）；
 * - 卡片默认只展示标题 / 摘要（摘要最多 3 行）与底部操作行（左侧赞 / 不感兴趣 + 时间，
 *   右侧原文 ↗ + 展开 / 收起）；来源名不上卡片（仍用于统计与标签去重），推荐理由、分类标签、
 *   关键词标签与 sourceRef 收进展开区，展开状态记在 feedView.expanded，重渲染直接还原展开态；
 * - 侧栏入口与分区头同级，刻意不亮选中态（见 index.html / route.js）。
 */

import { el } from "./dom.js";
import { attr, esc } from "./markdown.js";
import { request } from "./net.js";
import { go } from "./route.js";
import { closeModal, openModal } from "./ui-atoms.js";

/* ── 常量与纯函数（可单测）──────────────────────────────── */

/** 主列表只展示资讯：请求与兜底过滤都只认 `kind === "news"`。 */
const FEED_KINDS = ["news"];

/** 「我关注的」区：单独一路请求、单独兜底过滤，不进资讯筛选 / 统计。 */
const FEED_PERSONAL_KIND = "personal";
const FEED_PERSONAL_ENDPOINT = "/api/v1/agent/feed?kind=personal&limit=20";
const FEED_PERSONAL_LABEL = "我关注的";

/** AIHOT 资讯分类 6 类中文映射；未识别 / 旧数据缺位归 `other`。 */
const FEED_CATEGORY_LABELS = {
  "ai-models": "模型",
  "ai-products": "产品",
  industry: "行业",
  paper: "论文",
  tip: "技巧",
  opinion: "观点",
  other: "其他",
};

const FEED_CATEGORY_IDS = [
  "ai-models",
  "ai-products",
  "industry",
  "paper",
  "tip",
  "opinion",
  "other",
];

const FEED_CATEGORY_FILTERS = [
  { id: "all", label: "全部" },
  { id: "ai-models", label: "模型" },
  { id: "ai-products", label: "产品" },
  { id: "industry", label: "行业" },
  { id: "paper", label: "论文" },
  { id: "tip", label: "技巧" },
  { id: "opinion", label: "观点" },
  { id: "other", label: "其他" },
];

/** 旧数据无独立 category 时从 tags 识别已知 slug（含常见复数 / 单词别名）。 */
const FEED_CATEGORY_SLUG_ALIASES = {
  "ai-models": "ai-models",
  "ai-model": "ai-models",
  models: "ai-models",
  model: "ai-models",
  "ai-products": "ai-products",
  "ai-product": "ai-products",
  products: "ai-products",
  product: "ai-products",
  industry: "industry",
  paper: "paper",
  papers: "paper",
  tip: "tip",
  tips: "tip",
  opinion: "opinion",
  opinions: "opinion",
};

const FEED_ORIGIN_FILTERS = [
  { id: "all", label: "全部" },
  { id: "domestic", label: "国内" },
  { id: "overseas", label: "海外" },
];

/** 外部资讯源：AIHOT 匿名只读公开 API（无需 Key；后端再加缓存与筛选）。基址由服务端 FEED_AIHOT_BASE_URL 配置。 */
const FEED_AIHOT_API_URL =
  "{FEED_AIHOT_BASE_URL}/api/v1/items?mode=selected&window=24h&limit=100";

/** 「动态版块说明」端点 / 上限 / 默认值（与后端 feed-config.ts 和接口-端点8 一致）。 */
const FEED_INSTRUCTION_ENDPOINT = "/api/v1/agent/feed/instruction";
const FEED_INSTRUCTION_MAX_CHARS = 1000;
const FEED_DEFAULT_INSTRUCTION =
  "为我打造一个关于我兴趣的动态版块。保持内容简洁直接。确保可快速浏览。尽量避免点击诱饵。";

/** 本页用到的 feed 端点（与 docs/基线文档/接口-端点8-个人动态.md 一致）。 */
const FEED_API_ENDPOINTS = [
  {
    method: "GET",
    path: "/api/v1/agent/feed?kind=news&limit=50",
    note: "读取资讯",
  },
  {
    method: "POST",
    path: "/api/v1/agent/feed/refresh",
    note: "立即采集生成",
  },
  {
    method: "POST",
    path: "/api/v1/agent/feed/:id/feedback",
    note: "赞 / 不感兴趣 / 清除",
  },
  {
    method: "POST",
    path: "/api/v1/agent/feed/:id/read",
    note: "标记已读",
  },
];

/** 说明条读写端点（同样在「来源」弹层的接口清单里列出）。 */
const FEED_INSTRUCTION_API_ENDPOINTS = [
  {
    method: "GET",
    path: "/api/v1/agent/feed/instruction",
    note: "读取说明",
  },
  {
    method: "POST",
    path: "/api/v1/agent/feed/instruction",
    note: "保存说明 · ≤1000 字",
  },
];

/**
 * 国内平台 / 厂商域名（粗分用）：命中这些或 `.cn` 后缀归「国内」，其余资讯归「海外」。
 * 只是浏览筛选口径，不是 AIHOT 官方分类，也不是内容审核结论。
 */
const FEED_DOMESTIC_DOMAINS = [
  "mp.weixin.qq.com",
  "weixin.qq.com",
  "qq.com",
  "ithome.com",
  "hunyuan.tencent.com",
  "tencent.com",
  "36kr.com",
  "jiqizhixin.com",
  "qbitai.com",
  "infoq.cn",
  "csdn.net",
  "juejin.cn",
  "sspai.com",
  "ifanr.com",
  "huxiu.com",
  "tmtpost.com",
  "leiphone.com",
  "sina.com.cn",
  "sohu.com",
  "163.com",
  "zhihu.com",
  "bilibili.com",
  "douyin.com",
  "deepseek.com",
  "moonshot.cn",
  "minimax.io",
];

/** 英文 category → 中文标签（去调试感；未收录的英文 slug 直接过滤）。 */
const FEED_TAG_LABELS = {
  industry: "行业",
  "ai-models": "模型",
  "ai-products": "产品",
  tip: "技巧",
  tips: "技巧",
  paper: "论文",
  papers: "论文",
  opinion: "观点",
  research: "研究",
  "open-source": "开源",
  opensource: "开源",
  ai: "AI",
  tech: "科技",
  life: "生活",
  policy: "政策",
  safety: "安全",
  tools: "工具",
  tool: "工具",
  hardware: "硬件",
  chips: "芯片",
  chip: "芯片",
  model: "模型",
  models: "模型",
  product: "产品",
  products: "产品",
  agent: "智能体",
  agents: "智能体",
  business: "商业",
};

function feedCategorySlugOf(raw) {
  const key = String(raw ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (!key) return "";
  return Object.hasOwn(FEED_CATEGORY_SLUG_ALIASES, key)
    ? FEED_CATEGORY_SLUG_ALIASES[key]
    : "";
}

/**
 * 资讯分类（纯函数）：优先独立 `item.category`（未知 slug 归 `other`）；字段缺位 / 空白时
 * 回退从 tags 识别已知 slug；都识别不出归 `other`（不会漏卡）。
 */
function feedCategoryOf(item) {
  if (!item || typeof item !== "object") return "other";
  if (typeof item.category === "string" && item.category.trim()) {
    return feedCategorySlugOf(item.category) || "other";
  }
  const tags = Array.isArray(item.tags) ? item.tags : [];
  for (const tag of tags) {
    const slug = feedCategorySlugOf(tag);
    if (slug) return slug;
  }
  return "other";
}

function feedCategoryLabelOf(id) {
  if (id === "all") return "全部";
  return FEED_CATEGORY_LABELS[id] || FEED_CATEGORY_LABELS.other;
}

/** 只接受 http(s) 链接：模型 / 外部数据里的 javascript: 等一律丢弃。 */
function feedSafeHttpUrl(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function feedHostOf(link) {
  const safe = feedSafeHttpUrl(link);
  if (!safe) return "";
  try {
    return new URL(safe).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isDomesticHost(host) {
  if (!host) return false;
  if (host === "cn" || host.endsWith(".cn")) return true;
  return FEED_DOMESTIC_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * 来源地区：资讯按原文链接域名粗分 domestic / overseas（无链接按 overseas）。
 */
function feedOriginOf(item) {
  if (!item || item.kind !== "news") return "overseas";
  return isDomesticHost(feedHostOf(item.link)) ? "domestic" : "overseas";
}

function feedOriginLabel(origin) {
  if (origin === "domestic") return "国内";
  return "海外";
}

/**
 * 来源名（用于来源统计与标签去重，不显示在卡片上）：资讯优先取后端独立字段
 * sourceName（AIHOT source.name 完整名），旧卡缺位回退 tags[2]，再缺位回退链接域名 /
 * 「外部资讯」。
 */
function feedSourceNameOf(item) {
  if (!item || typeof item !== "object" || item.kind !== "news") return "";
  const fromField = typeof item.sourceName === "string" ? item.sourceName.trim() : "";
  if (fromField) return fromField;
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const fromTags = typeof tags[2] === "string" ? tags[2].trim() : "";
  if (fromTags) return fromTags;
  return feedHostOf(item.link) || "外部资讯";
}

/** 单个标签的可展示文案：已知英文 category 翻成中文；未知英文 slug 返回空串（过滤掉）。 */
function feedTagLabelOf(raw) {
  const tag = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!tag) return "";
  const key = tag.toLowerCase().replace(/[\s_]+/g, "-");
  if (Object.hasOwn(FEED_TAG_LABELS, key)) return FEED_TAG_LABELS[key];
  // 纯小写 ASCII 单词 / kebab / snake 的未知 slug 不上屏，避免把调试字段当标签。
  if (/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/.test(tag)) return "";
  return tag;
}

/**
 * 卡片关键词标签：去掉「资讯」、分类中文标签（分类另有 chip）与来源名的重复项、
 * 旧卡截断来源前缀，英文 category 映射中文，去重后最多 3 个。
 */
function feedTagsOf(item) {
  if (!item || !Array.isArray(item.tags)) return [];
  const categoryLabel = feedCategoryLabelOf(feedCategoryOf(item));
  const sourceName = feedSourceNameOf(item);
  const sourceKey = sourceName.toLowerCase();
  const seen = new Set();
  const tags = [];
  for (const raw of item.tags) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim();
    if (!tag) continue;
    const label = feedTagLabelOf(tag);
    if (!label) continue;
    if (label === "资讯") continue;
    if (label === categoryLabel) continue;
    if (sourceName && label === sourceName) continue;
    // 旧数据 tags[2] 里残留的截断来源前缀（如 "TechCrunch：AI（RS"）与完整 sourceName 重复：
    // 前缀关系且够长就按来源名重复处理。
    const lower = tag.toLowerCase();
    const sourceLike =
      Boolean(sourceName) &&
      (lower === sourceKey ||
        (tag.length >= 6 && (sourceKey.startsWith(lower) || lower.startsWith(sourceKey))));
    if (sourceLike) continue;
    if (seen.has(label)) continue;
    seen.add(label);
    tags.push(label);
    if (tags.length >= 3) break;
  }
  return tags;
}

/**
 * 资讯分类 + 来源地区筛选（纯函数）：只留 `kind === "news"`，category 与 origin 同时生效（AND）。
 */
function feedFilterOf(items, { category = "all", origin = "all" } = {}) {
  const list = Array.isArray(items) ? items : [];
  return list.filter((item) => {
    if (!item || item.kind !== "news") return false;
    if (category && category !== "all" && feedCategoryOf(item) !== category) return false;
    if (origin && origin !== "all" && feedOriginOf(item) !== origin) return false;
    return true;
  });
}

/**
 * 「我关注的」兜底过滤（纯函数）：只留 `kind === "personal"`，其余（资讯 / 其它类别 / 脏数据）一律丢弃。
 * 不做分类 / 地区筛选——个人卡没有资讯分类，也不该被资讯筛选藏起来。
 */
function feedPersonalItemsOf(rawItems) {
  const list = Array.isArray(rawItems) ? rawItems : [];
  return list.filter(
    (item) => item && typeof item === "object" && item.kind === FEED_PERSONAL_KIND,
  );
}

/** 当前列表（含筛选）统计：只算资讯——按分类计数 + 去重来源名（国内 / 海外分组，带条数）。 */
function feedStatsOf(items) {
  const byCategory = {};
  for (const id of FEED_CATEGORY_IDS) byCategory[id] = 0;
  const sourceMap = new Map();
  let total = 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object" || item.kind !== "news") continue;
    total += 1;
    const category = feedCategoryOf(item);
    byCategory[category] = (Number(byCategory[category]) || 0) + 1;
    const name = feedSourceNameOf(item);
    const origin = feedOriginOf(item);
    const key = `${origin}:${name}`;
    const row = sourceMap.get(key) || { name, origin, count: 0 };
    row.count += 1;
    sourceMap.set(key, row);
  }
  const sources = [...sourceMap.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
  return { total, byCategory, sources };
}

function feedTimeText(value, now = Date.now()) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return "";
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const base = Number.isFinite(nowMs) ? nowMs : Date.now();
  const diff = base - at;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const date = new Date(at);
  const baseDate = new Date(base);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return date.getFullYear() === baseDate.getFullYear()
    ? `${mm}-${dd}`
    : `${date.getFullYear()}-${mm}-${dd}`;
}

/** 反馈按钮动作：当前已是同一反馈再点 = 清除，否则设为目标反馈。 */
function feedFeedbackActionOf(current, target) {
  if (target !== "like" && target !== "dislike") return "clear";
  return current === target ? "clear" : target;
}

/** 说明展示文本：trim 后为空用默认说明。 */
function feedInstructionTextOf(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text || FEED_DEFAULT_INSTRUCTION;
}

/** 编辑弹层保存规则：空白 / 未改动 / 超长 / 保存中都不能保存。 */
function feedInstructionSaveStateOf(draft, initial, { saving = false } = {}) {
  const value = String(draft ?? "").trim();
  const base = String(initial ?? "").trim();
  const blank = !value;
  const changed = value !== base;
  const tooLong = value.length > FEED_INSTRUCTION_MAX_CHARS;
  return {
    value,
    blank,
    changed,
    tooLong,
    canSave: !saving && !blank && changed && !tooLong,
  };
}

/** 保存请求参数（POST 端点 + JSON body）。 */
function feedInstructionSaveInit(value) {
  return {
    method: "POST",
    body: JSON.stringify({ instruction: String(value ?? "").trim() }),
  };
}

/* ── 渲染（纯字符串，测试可断言）────────────────────────── */

const FEED_ICON_REASON =
  '<svg class="feed-reason-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8Z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9Z"/></svg>';

const FEED_ICON_LIKE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 11v9H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z"/><path d="M7 11l3.5-7a2 2 0 0 1 3.3 2.2L12.5 10H19a2 2 0 0 1 2 2.4l-1.2 6A2 2 0 0 1 17.8 20H7Z"/></svg>';

const FEED_ICON_DISLIKE =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 3 18 18"/><path d="M10.6 10.6a2 2 0 0 0 2.8 2.8"/><path d="M9.9 5.2A10.6 10.6 0 0 1 12 5c5 0 9 4.5 10 7-.4 1-1.5 2.6-3.3 4.1"/><path d="M6.6 6.6C4.6 8 3 10.1 2 12c1 2.5 5 7 10 7 1.2 0 2.3-.2 3.4-.6"/></svg>';

const FEED_ICON_EMPTY =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8Z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9Z"/></svg>';

const FEED_ICON_ERROR =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16h.01"/></svg>';

const FEED_ICON_DISABLED =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12h8"/></svg>';

/**
 * 卡片骨架（资讯卡与个人卡共用）：标题 / 摘要 / 底部操作行（赞 · 不感兴趣 · 时间 ｜ 原文 · 展开）/
 * 展开区（理由 · 标签区 · 来源引用）。`headHtml` 插在标题之前（资讯卡为空串，保持标题顶到第一行），
 * `tagsHtml` 与 `extraClass` 由调用方给。
 */
function feedCardShellHtml(item, { kind, extraClass = "", headHtml = "", tagsHtml }) {
  const title = String(item.title ?? "").trim();
  const summary = String(item.summary ?? "").trim();
  const reason = String(item.reason ?? "").trim();
  const link = feedSafeHttpUrl(item.link);
  const time = feedTimeText(item.publishedAt || item.createdAt);
  const iso = String(item.publishedAt || item.createdAt || "");
  const sourceRef = String(item.sourceRef ?? "").trim();
  const itemId = String(item.id ?? "");
  const expanded = feedView.expanded.has(itemId);
  const feedback =
    item.feedback === "like" || item.feedback === "dislike" ? item.feedback : null;
  const busy = feedView.feedbackBusy.has(itemId);
  const disabledAttr = busy ? " disabled" : "";
  const timeHtml = time
    ? `<time class="feed-time" datetime="${attr(iso)}">${esc(time)}</time>`
    : "";
  const linkHtml = link
    ? `<a class="feed-ext" href="${attr(link)}" target="_blank" rel="noopener noreferrer">原文 ↗</a>`
    : "";
  const reasonHtml = reason
    ? `<p class="feed-card-reason">${FEED_ICON_REASON}<span class="feed-reason-label">推荐理由</span><span class="feed-reason-text">${esc(reason)}</span></p>`
    : "";
  const refHtml = sourceRef
    ? `<span class="feed-card-ref"><span class="feed-ref-label">来源引用</span><code class="feed-ref-code">${esc(sourceRef)}</code></span>`
    : "";
  const feedbackHtml = `<div class="feed-feedback" role="group" aria-label="反馈">
          <button class="feed-feedback-btn" type="button" data-feed-feedback="like"
                  aria-pressed="${feedback === "like"}" title="赞"${disabledAttr}>${FEED_ICON_LIKE}<span>赞</span></button>
          <button class="feed-feedback-btn" type="button" data-feed-feedback="dislike"
                  aria-pressed="${feedback === "dislike"}" title="不感兴趣"${disabledAttr}>${FEED_ICON_DISLIKE}<span>不感兴趣</span></button>
        </div>`;
  const extraAttrs = expanded ? "" : ' inert aria-hidden="true"';
  return `
    <article class="feed-card${extraClass}${expanded ? " is-open" : ""}" data-feed-id="${attr(itemId)}" data-kind="${attr(kind)}">
      ${headHtml}<h2 class="feed-card-title">${esc(title)}</h2>
      ${summary ? `<p class="feed-card-summary">${esc(summary)}</p>` : ""}
      <div class="feed-card-more">
        <div class="feed-more-left">
          ${feedbackHtml}
          ${timeHtml}
        </div>
        <div class="feed-more-right">
          ${linkHtml}
          <button class="feed-more-btn" type="button" data-feed-expand
                  aria-expanded="${expanded ? "true" : "false"}">
            <span class="feed-more-label">${expanded ? "收起" : "展开"}</span>
            <svg class="feed-more-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
          </button>
        </div>
      </div>
      <div class="feed-card-extra-wrap"${extraAttrs}>
        <div class="feed-card-extra">
          <div class="feed-card-extra-body">
            ${reasonHtml}
            ${tagsHtml}
            ${refHtml}
          </div>
        </div>
      </div>
    </article>`;
}

function feedCardHtml(item) {
  if (!item || typeof item !== "object" || item.kind !== "news") return "";
  const category = feedCategoryOf(item);
  const categoryLabel = feedCategoryLabelOf(category);
  const tags = feedTagsOf(item);
  const tagsHtml = `<div class="feed-card-tags">
          <span class="feed-category" data-category="${attr(category)}">${esc(categoryLabel)}</span>
          ${tags.map((tag) => `<span class="feed-tag">${esc(tag)}</span>`).join("")}
        </div>`;
  return feedCardShellHtml(item, { kind: "news", tagsHtml });
}

/**
 * 「我关注的」卡片：只在 `kind === "personal"` 时渲染；标题上方常驻「我关注的」角标（收起态也看得见），
 * 展开区标签区同样带这个角标 + 关键词标签，结构 / 反馈 / 展开交互与资讯卡完全一致。
 */
function feedPersonalCardHtml(item) {
  if (!item || typeof item !== "object" || item.kind !== FEED_PERSONAL_KIND) return "";
  const tags = feedTagsOf(item);
  const tagsHtml = `<div class="feed-card-tags">
          <span class="feed-personal-chip">${esc(FEED_PERSONAL_LABEL)}</span>
          ${tags.map((tag) => `<span class="feed-tag">${esc(tag)}</span>`).join("")}
        </div>`;
  return feedCardShellHtml(item, {
    kind: FEED_PERSONAL_KIND,
    extraClass: " is-personal",
    headHtml: `<p class="feed-card-kicker"><span class="feed-personal-chip">${esc(FEED_PERSONAL_LABEL)}</span></p>\n      `,
    tagsHtml,
  });
}

/** 「我关注的」整块：没有卡就不出这块（不占位、不留空标题）。 */
function feedPersonalSectionHtml(items) {
  const list = feedPersonalItemsOf(items);
  const cards = list.map(feedPersonalCardHtml).filter(Boolean).join("");
  if (!cards) return "";
  return `
    <section class="feed-personal" aria-label="${attr(FEED_PERSONAL_LABEL)}">
      <h2 class="feed-personal-head"><span>${esc(FEED_PERSONAL_LABEL)}</span><b>${list.length}</b></h2>
      <div class="feed-personal-grid">${cards}</div>
    </section>`;
}

function feedSkeletonHtml(count = 3) {
  const total = Math.max(1, Number(count) || 1);
  const card = `
    <div class="feed-card feed-skeleton" aria-hidden="true">
      <span class="feed-skel feed-skel-title"></span>
      <span class="feed-skel feed-skel-line"></span>
      <span class="feed-skel feed-skel-line is-short"></span>
      <span class="feed-skel feed-skel-more"></span>
    </div>`;
  return Array.from({ length: total }, () => card).join("");
}

function feedApiRowsHtml() {
  return [...FEED_API_ENDPOINTS, ...FEED_INSTRUCTION_API_ENDPOINTS]
    .map(
      (row) => `
      <div class="feed-api-row">
        <span class="feed-api-method">${esc(row.method)}</span>
        <code class="feed-api-code">${esc(row.path)}</code>
        <span class="feed-api-note">${esc(row.note)}</span>
      </div>`,
    )
    .join("");
}

function feedStatsHtml(stats) {
  const safe =
    stats && stats.byCategory
      ? stats
      : { total: 0, byCategory: {}, sources: [] };
  const domestic = safe.sources.filter((row) => row.origin === "domestic");
  const overseas = safe.sources.filter((row) => row.origin === "overseas");
  const names = (rows) =>
    rows.length
      ? rows.map((row) => `${esc(row.name)} ×${row.count}`).join("、")
      : "—";
  const categoryPill = (id) =>
    `<span class="feed-stat-pill"><span class="feed-stat-pill-name">${esc(feedCategoryLabelOf(id))}</span><b>${Number(safe.byCategory[id]) || 0}</b></span>`;
  return `
    <div class="feed-stats">
      <div class="feed-stat-head">
        <p class="feed-stat-total">当前列表 ${Number(safe.total) || 0} 条</p>
        <div class="feed-stat-pills">${FEED_CATEGORY_IDS.map(categoryPill).join("")}</div>
      </div>
      <div class="feed-stat-sources">
        <div class="feed-stat-row"><span class="feed-stat-label">国内</span><span class="feed-stat-value">${names(domestic)}</span></div>
        <div class="feed-stat-row"><span class="feed-stat-label">海外</span><span class="feed-stat-value">${names(overseas)}</span></div>
      </div>
    </div>`;
}

function feedSourcesHtml(stats) {
  const endpoints = feedApiRowsHtml();
  return `
    <div class="feed-src-sheet">
      <section class="feed-src-block">
        <h2 class="feed-src-h">数据源</h2>
        <div class="feed-src-card">
          <div class="feed-src-row">
            <div class="feed-src-line">
              <span class="feed-src-name">AIHOT</span>
              <span class="feed-src-badge">匿名只读 · 无需 Key</span>
            </div>
            <div class="feed-api-row">
              <span class="feed-api-method">GET</span>
              <code class="feed-api-code">${esc(FEED_AIHOT_API_URL)}</code>
            </div>
            <p class="feed-src-desc">本页只展示 AIHOT 精选资讯：聚合海外 RSS / X / 博客 + 国内公众号等；候选经筛选 / 生成后入库。来源名取 <code>sourceName</code>（旧卡回退 <code>tags[2]</code> / 域名），原文链取 <code>links.original</code>。</p>
          </div>
        </div>
      </section>
      <section class="feed-src-block">
        <h2 class="feed-src-h">接口</h2>
        <div class="feed-src-card feed-api-card">
          ${endpoints}
        </div>
        <p class="feed-src-foot">鉴权：<code>Bearer</code>（页面 token）；失败 403 空体；<code>FEED_ENABLED=false</code> → 404 <code>feed_disabled</code>。</p>
      </section>
      <section class="feed-src-block">
        <h2 class="feed-src-h">当前来源统计</h2>
        <div class="feed-src-card">${feedStatsHtml(stats)}</div>
      </section>
      <section class="feed-src-block">
        <h2 class="feed-src-h">分类口径</h2>
        <div class="feed-src-card">
          <p class="feed-src-desc">资讯分类取 AIHOT <code>category</code>（旧数据缺位时从标签识别）：<code>ai-models</code> 模型、<code>ai-products</code> 产品、<code>industry</code> 行业、<code>paper</code> 论文、<code>tip</code> 技巧、<code>opinion</code> 观点；未识别归「其他」。</p>
          <p class="feed-src-desc">国内 / 海外按原文域名粗分：<code>.cn</code> 与常见国内平台 / 厂商域名 → 国内，其余 → 海外；仅作筛选，<strong>不是 AIHOT 官方分类</strong>。</p>
          <p class="feed-src-desc">卡片展开显示分类标签、关键词标签与 <code>sourceRef</code>。</p>
        </div>
      </section>
    </div>`;
}

/* ── 页面状态与交互 ─────────────────────────────────────── */

const feedView = {
  wired: false,
  live: false,
  loaded: false,
  loading: false,
  refreshing: false,
  autoRefreshTried: false,
  disabled: false,
  errorText: "",
  notice: "",
  filterCategory: "all",
  filterOrigin: "all",
  instruction: FEED_DEFAULT_INSTRUCTION,
  instructionSeq: 0,
  items: [],
  personal: [],
  seq: 0,
  feedbackBusy: new Set(),
  expanded: new Set(),
};

function ensureFeedFilters() {
  const host = el.feedFilters;
  if (!host || host.dataset.ready === "1") return;
  host.dataset.ready = "1";
  host.innerHTML = `
    <div class="feed-tabs" role="group" aria-label="资讯分类">
      ${FEED_CATEGORY_FILTERS.map(
        (filter) =>
          `<button class="feed-tab" type="button" data-feed-category="${attr(filter.id)}" aria-pressed="false">${esc(filter.label)}</button>`,
      ).join("")}
    </div>
    <div class="feed-origin-group" role="group" aria-label="资讯来源地区">
      ${FEED_ORIGIN_FILTERS.map(
        (filter) =>
          `<button class="feed-origin-btn" type="button" data-feed-origin="${attr(filter.id)}" aria-pressed="false">${esc(filter.label)}</button>`,
      ).join("")}
    </div>`;
}

function syncFeedFilters() {
  const host = el.feedFilters;
  if (!host) return;
  for (const button of host.querySelectorAll("[data-feed-category]")) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.feedCategory === feedView.filterCategory),
    );
  }
  for (const button of host.querySelectorAll("[data-feed-origin]")) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.feedOrigin === feedView.filterOrigin),
    );
  }
}

function feedStateOf(filteredCount) {
  if (feedView.disabled) {
    return { kind: "disabled", text: "动态未开启", detail: "FEED_ENABLED=false" };
  }
  if (feedView.refreshing) {
    return { kind: "loading", text: "正在刷新动态…" };
  }
  if (feedView.loading && !feedView.items.length) {
    return { kind: "loading", text: "正在读取动态…" };
  }
  if (feedView.errorText) {
    return { kind: "error", text: feedView.errorText, retry: true };
  }
  if (feedView.notice) {
    return { kind: "notice", text: feedView.notice };
  }
  if (feedView.loading) return { kind: "loading", text: "正在更新…" };
  if (!feedView.loaded) return null;
  if (!filteredCount) {
    return feedView.items.length
      ? { kind: "empty", text: "这个筛选下没有资讯", detail: "换个分类或地区看看。" }
      : { kind: "empty", text: "还没有资讯", detail: "点右上角刷新试试。" };
  }
  return null;
}

function renderFeedState(info) {
  const node = el.feedState;
  if (!node) return;
  if (!info) {
    node.hidden = true;
    node.textContent = "";
    node.classList.remove("is-error");
    delete node.dataset.kind;
    return;
  }
  node.hidden = false;
  node.dataset.kind = info.kind;
  node.classList.toggle("is-error", info.kind === "error");
  const icon =
    info.kind === "empty"
      ? FEED_ICON_EMPTY
      : info.kind === "error"
        ? FEED_ICON_ERROR
        : info.kind === "disabled"
          ? FEED_ICON_DISABLED
          : "";
  const detail = info.detail ? `<span class="feed-state-detail">${esc(info.detail)}</span>` : "";
  const retry = info.retry
    ? '<button class="ghost feed-state-retry" type="button" data-feed-retry>重试</button>'
    : "";
  node.innerHTML = `${icon ? `<span class="feed-state-icon" aria-hidden="true">${icon}</span>` : ""}<span class="feed-state-text">${esc(info.text)}</span>${detail}${retry}`;
}

function currentFeedShown() {
  return feedView.disabled
    ? []
    : feedFilterOf(feedView.items, {
        category: feedView.filterCategory,
        origin: feedView.filterOrigin,
      });
}

function renderFeed() {
  if (!el.viewFeed) return;
  ensureFeedFilters();
  const shown = currentFeedShown();
  const personal = feedView.disabled ? [] : feedPersonalItemsOf(feedView.personal);
  const status = feedStateOf(shown.length);
  if (el.feedTitleSub) {
    el.feedTitleSub.textContent = feedView.disabled
      ? ""
      : feedView.loaded
        ? personal.length
          ? `${FEED_PERSONAL_LABEL} ${personal.length} · 资讯 ${shown.length}`
          : `${shown.length} 条`
        : feedView.loading
          ? "读取中…"
          : "";
  }
  if (el.feedRefresh) {
    el.feedRefresh.disabled = feedView.disabled || feedView.refreshing;
    el.feedRefresh.classList.toggle("is-spinning", feedView.refreshing);
  }
  if (el.feedFilters) el.feedFilters.hidden = feedView.disabled;
  syncFeedFilters();
  renderFeedInstruction();
  renderFeedState(status);
  if (el.feedList) {
    if (feedView.disabled) {
      el.feedList.innerHTML = "";
    } else if (!feedView.items.length && !feedView.personal.length && (feedView.loading || feedView.refreshing)) {
      el.feedList.innerHTML = feedSkeletonHtml(6);
    } else {
      el.feedList.innerHTML = `${feedPersonalSectionHtml(personal)}${shown.map(feedCardHtml).join("")}`;
    }
  }
}

function renderFeedInstruction() {
  const button = el.feedInstruction;
  if (!button) return;
  const text = feedInstructionTextOf(feedView.instruction);
  button.hidden = feedView.disabled;
  button.title = `动态版块说明：${text}`;
  button.setAttribute("aria-label", "动态版块说明");
  if (el.feedInstructionText) el.feedInstructionText.textContent = text;
}

/** 进入动态页时读「动态版块说明」；失败保持默认说明兜底，不阻塞动态列表。 */
async function loadFeedInstruction() {
  if (!el.feedInstruction) return;
  const seq = ++feedView.instructionSeq;
  try {
    const response = await request(FEED_INSTRUCTION_ENDPOINT, { cache: "no-store" });
    if (seq !== feedView.instructionSeq) return;
    const data = await response.json().catch(() => null);
    if (seq !== feedView.instructionSeq) return;
    if (response.status === 404 && data && data.error === "feed_disabled") {
      feedView.disabled = true;
      renderFeed();
      return;
    }
    if (!response.ok || !data || typeof data.instruction !== "string") return;
    feedView.instruction = feedInstructionTextOf(data.instruction);
    renderFeedInstruction();
  } catch (error) {
    // 403 由 net.js 弹 token 门（error.message === "forbidden"）；其余失败保留默认说明。
    if (seq !== feedView.instructionSeq) return;
    if (!error || error.message !== "forbidden") return;
  }
}

/** 通用弹层只清自己的宽档 class；本页两个弹层的专属 class 手动互斥，避免旧宽度 / 排版串用。 */
function resetFeedModalClass() {
  if (typeof document === "undefined") return;
  const panel = document.querySelector(".modal-panel");
  panel?.classList.remove("modal-feed-sources", "modal-feed-instruction");
}

/** 打开「动态版块说明」编辑弹层：预填当前说明，空白 / 未改动 / 保存中禁用保存。 */
function openFeedInstructionEditor() {
  if (feedView.disabled) return;
  const initial = feedInstructionTextOf(feedView.instruction);
  let saving = false;
  resetFeedModalClass();
  openModal(
    "动态版块说明",
    (body) => {
      body.innerHTML = `
        <p class="modal-desc">改写后用于后续生成的动态。</p>
        <div class="modal-field">
          <textarea class="modal-input feed-instruction-input" id="feed-instruction-input"
            rows="5" maxlength="${FEED_INSTRUCTION_MAX_CHARS}" spellcheck="false"
            aria-label="动态版块说明">${esc(initial)}</textarea>
        </div>
        <p class="modal-hint feed-instruction-hint" id="feed-instruction-hint" role="status" hidden></p>
        <div class="modal-actions">
          <button class="ghost" type="button" data-modal-cancel>取消</button>
          <button class="modal-primary" type="button" id="feed-instruction-save">保存</button>
        </div>`;
      const input = body.querySelector("#feed-instruction-input");
      const hint = body.querySelector("#feed-instruction-hint");
      const save = body.querySelector("#feed-instruction-save");
      const cancel = body.querySelector("[data-modal-cancel]");
      if (!input || !hint || !save) return;
      const showHint = (text, isError = false) => {
        hint.textContent = text;
        hint.hidden = !text;
        hint.classList.toggle("is-error", Boolean(text) && isError);
      };
      const paint = () => {
        const state = feedInstructionSaveStateOf(input.value, initial, { saving });
        save.disabled = !state.canSave;
      };
      input.addEventListener("input", () => {
        if (!saving) showHint("");
        paint();
      });
      cancel?.addEventListener("click", () => closeModal());
      save.addEventListener("click", async () => {
        if (saving) return;
        const state = feedInstructionSaveStateOf(input.value, initial, { saving });
        if (!state.canSave) return;
        saving = true;
        input.readOnly = true;
        paint();
        showHint("保存中…");
        try {
          const response = await request(
            FEED_INSTRUCTION_ENDPOINT,
            feedInstructionSaveInit(state.value),
          );
          const data = await response.json().catch(() => null);
          if (!response.ok || !data || typeof data.instruction !== "string") {
            const detail =
              data && typeof data.message === "string" && data.message
                ? data.message
                : `保存失败（${response.status}）`;
            throw new Error(detail);
          }
          feedView.instruction = feedInstructionTextOf(data.instruction);
          feedView.instructionSeq += 1;
          renderFeedInstruction();
          saving = false;
          input.readOnly = false;
          showHint("");
          closeModal();
        } catch (error) {
          saving = false;
          input.readOnly = false;
          if (error && error.message === "forbidden") {
            closeModal();
            return;
          }
          paint();
          showHint(
            error && error.message ? `没保存上：${error.message}` : "没保存上，请重试",
            true,
          );
        }
      });
      paint();
    },
    { className: "modal-feed-instruction" },
  );
}

/** 右上「来源」：用现有通用弹层展示数据出处 / 接口清单 / 统计 / 粗分口径（Esc / 遮罩 / ✕ 可关）。 */
function openFeedSources() {
  const stats = feedStatsOf(currentFeedShown());
  resetFeedModalClass();
  openModal(
    "来源与接口",
    (body) => {
      body.innerHTML = feedSourcesHtml(stats);
    },
    { className: "modal-feed-sources" },
  );
}

/**
 * 「我关注的」单独一路读取：非 2xx / 脏数据 / 网络失败都只少这一块（返回空数组），
 * 不改资讯列表的错误态，也不触发自动刷新。
 */
async function loadFeedPersonal(seq) {
  try {
    const response = await request(FEED_PERSONAL_ENDPOINT, { cache: "no-store" });
    if (seq !== feedView.seq) return [];
    if (!response.ok) return [];
    const data = await response.json().catch(() => null);
    if (seq !== feedView.seq) return [];
    return feedPersonalItemsOf(data && data.items);
  } catch {
    return [];
  }
}

async function loadFeed() {
  if (!el.viewFeed || feedView.loading || feedView.refreshing) return;
  const seq = ++feedView.seq;
  feedView.loading = true;
  feedView.errorText = "";
  renderFeed();
  try {
    const response = await request("/api/v1/agent/feed?kind=news&limit=50", { cache: "no-store" });
    if (seq !== feedView.seq) return;
    if (response.status === 404) {
      const data = await response.json().catch(() => null);
      if (seq !== feedView.seq) return;
      if (data && data.error === "feed_disabled") {
        feedView.disabled = true;
        feedView.loaded = true;
        feedView.items = [];
        feedView.personal = [];
        feedView.errorText = "";
        return;
      }
      feedView.errorText = "动态读取失败（404）";
      return;
    }
    if (!response.ok) {
      feedView.errorText = `动态读取失败（${response.status}）`;
      return;
    }
    const data = await response.json().catch(() => null);
    if (seq !== feedView.seq) return;
    const rawItems = Array.isArray(data && data.items) ? data.items : [];
    const items = rawItems.filter(
      (item) => item && typeof item === "object" && item.kind === "news",
    );
    const personal = await loadFeedPersonal(seq);
    if (seq !== feedView.seq) return;
    feedView.disabled = false;
    feedView.items = items;
    feedView.personal = personal;
    feedView.loaded = true;
    feedView.errorText = "";
    if (!items.length && !feedView.autoRefreshTried) {
      // 空列表自动刷新一次再拉（防重复：autoRefreshTried 一轮只放行一次）。
      feedView.autoRefreshTried = true;
      feedView.loading = false;
      await refreshFeed();
      return;
    }
  } catch (error) {
    if (seq !== feedView.seq) return;
    if (error && error.message !== "forbidden") {
      feedView.errorText = `动态读取失败：${error.message || "网络错误"}`;
    }
  } finally {
    if (seq === feedView.seq) {
      feedView.loading = false;
      if (feedView.live) renderFeed();
    }
  }
}

async function refreshFeed() {
  wireFeedPage();
  if (feedView.refreshing) return;
  const seq = ++feedView.seq;
  feedView.refreshing = true;
  feedView.loading = false;
  feedView.notice = "";
  if (el.feedRefresh) el.feedRefresh.disabled = true;
  renderFeed();
  let ok = false;
  try {
    const response = await request("/api/v1/agent/feed/refresh", {
      method: "POST",
      body: "{}",
      timeoutMs: 60_000,
    });
    if (seq !== feedView.seq) return;
    if (response.status === 404) {
      const data = await response.json().catch(() => null);
      if (seq !== feedView.seq) return;
      if (data && data.error === "feed_disabled") {
        feedView.disabled = true;
        feedView.loaded = true;
        feedView.items = [];
        feedView.personal = [];
        feedView.errorText = "";
        return;
      }
      feedView.errorText = "刷新失败（404）";
      return;
    }
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const detail =
        data && typeof data.message === "string" && data.message
          ? data.message
          : `（${response.status}）`;
      feedView.errorText = `刷新失败：${detail}`;
      return;
    }
    ok = true;
  } catch (error) {
    if (seq !== feedView.seq) return;
    if (error && error.message !== "forbidden") {
      feedView.errorText = `刷新失败：${error.message || "网络错误"}`;
    }
  } finally {
    if (seq === feedView.seq) {
      feedView.refreshing = false;
      if (el.feedRefresh) el.feedRefresh.disabled = false;
      if (!ok && feedView.live) renderFeed();
    }
  }
  if (ok && seq === feedView.seq && feedView.live) await loadFeed();
}

async function applyFeedFeedback(itemId, target) {
  const id = String(itemId || "");
  if (!id || feedView.feedbackBusy.has(id)) return;
  const item =
    feedView.items.find((row) => row && String(row.id) === id) ||
    feedView.personal.find((row) => row && String(row.id) === id);
  if (!item) return;
  const previous = item.feedback === "like" || item.feedback === "dislike" ? item.feedback : null;
  const action = feedFeedbackActionOf(previous, target);
  const optimistic = action === "clear" ? null : action;
  feedView.feedbackBusy.add(id);
  item.feedback = optimistic;
  feedView.notice = "";
  renderFeed();
  try {
    const response = await request(`/api/v1/agent/feed/${encodeURIComponent(id)}/feedback`, {
      method: "POST",
      body: JSON.stringify({ action }),
    });
    if (!response.ok) throw new Error(String(response.status));
    const data = await response.json().catch(() => null);
    if (data && "feedback" in data) {
      item.feedback =
        data.feedback === "like" || data.feedback === "dislike" ? data.feedback : null;
    }
  } catch (error) {
    item.feedback = previous;
    if (!error || error.message !== "forbidden") {
      feedView.notice = "反馈没保存上，已恢复。";
    }
  } finally {
    feedView.feedbackBusy.delete(id);
    if (feedView.live) renderFeed();
  }
}

/** 页面一次性接线（app.js 启动时调用）：侧栏入口、返回、刷新、筛选、反馈、引用、重试、来源。 */
function wireFeedPage() {
  if (feedView.wired) return;
  feedView.wired = true;
  el.openFeed?.addEventListener("click", () => go("feed"));
  el.railFeed?.addEventListener("click", () => go("feed"));
  el.feedBack?.addEventListener("click", () => go("chat"));
  el.feedRefresh?.addEventListener("click", () => void refreshFeed());
  el.feedInstruction?.addEventListener("click", openFeedInstructionEditor);
  el.feedSourcesToggle?.addEventListener("click", openFeedSources);
  el.feedFilters?.addEventListener("click", (event) => {
    const categoryButton = event.target.closest("[data-feed-category]");
    if (categoryButton) {
      feedView.filterCategory = categoryButton.dataset.feedCategory || "all";
      renderFeed();
      return;
    }
    const originButton = event.target.closest("[data-feed-origin]");
    if (originButton) {
      feedView.filterOrigin = originButton.dataset.feedOrigin || "all";
      renderFeed();
    }
  });
  el.feedList?.addEventListener("click", (event) => {
    const moreButton = event.target.closest("[data-feed-expand]");
    if (moreButton) {
      const card = moreButton.closest("[data-feed-id]");
      const extraWrap = card?.querySelector(".feed-card-extra-wrap");
      if (!card || !extraWrap) return;
      const opening = !card.classList.contains("is-open");
      card.classList.toggle("is-open", opening);
      if (opening) {
        extraWrap.removeAttribute("inert");
        extraWrap.removeAttribute("aria-hidden");
      } else {
        extraWrap.setAttribute("inert", "");
        extraWrap.setAttribute("aria-hidden", "true");
      }
      moreButton.setAttribute("aria-expanded", opening ? "true" : "false");
      const label = moreButton.querySelector(".feed-more-label");
      if (label) label.textContent = opening ? "收起" : "展开";
      const id = card.dataset.feedId || "";
      if (id) {
        if (opening) feedView.expanded.add(id);
        else feedView.expanded.delete(id);
      }
      return;
    }
    const button = event.target.closest("[data-feed-feedback]");
    if (!button || button.disabled) return;
    const card = button.closest("[data-feed-id]");
    if (!card) return;
    void applyFeedFeedback(card.dataset.feedId, button.dataset.feedFeedback);
  });
  el.feedState?.addEventListener("click", (event) => {
    if (event.target.closest("[data-feed-retry]")) void loadFeed();
  });
}

/** 进入动态页（route.js applyRoute 调）：先画内存缓存避免白屏，再拉最新。 */
async function openFeed() {
  wireFeedPage();
  if (!el.viewFeed) return;
  feedView.live = true;
  feedView.notice = "";
  feedView.autoRefreshTried = false;
  renderFeed();
  void loadFeedInstruction();
  await loadFeed();
}

/** 离开动态页（route.js applyRoute 调）：作废在途结果，不轮询。 */
function closeFeed() {
  feedView.live = false;
  feedView.seq += 1;
  feedView.instructionSeq += 1;
  feedView.loading = false;
  feedView.refreshing = false;
  feedView.notice = "";
  feedView.expanded.clear();
  if (el.feedRefresh) {
    el.feedRefresh.disabled = false;
    el.feedRefresh.classList.remove("is-spinning");
  }
}

export {
  FEED_AIHOT_API_URL,
  FEED_API_ENDPOINTS,
  FEED_CATEGORY_FILTERS,
  FEED_CATEGORY_IDS,
  FEED_CATEGORY_LABELS,
  FEED_DEFAULT_INSTRUCTION,
  FEED_DOMESTIC_DOMAINS,
  FEED_INSTRUCTION_API_ENDPOINTS,
  FEED_INSTRUCTION_ENDPOINT,
  FEED_INSTRUCTION_MAX_CHARS,
  FEED_KINDS,
  FEED_ORIGIN_FILTERS,
  FEED_PERSONAL_ENDPOINT,
  FEED_PERSONAL_KIND,
  FEED_PERSONAL_LABEL,
  FEED_TAG_LABELS,
  closeFeed,
  feedApiRowsHtml,
  feedCardHtml,
  feedCategoryLabelOf,
  feedCategoryOf,
  feedFeedbackActionOf,
  feedFilterOf,
  feedHostOf,
  feedInstructionSaveInit,
  feedInstructionSaveStateOf,
  feedInstructionTextOf,
  feedOriginLabel,
  feedOriginOf,
  feedPersonalCardHtml,
  feedPersonalItemsOf,
  feedPersonalSectionHtml,
  feedSafeHttpUrl,
  feedSkeletonHtml,
  feedSourceNameOf,
  feedSourcesHtml,
  feedStatsHtml,
  feedStatsOf,
  feedTagLabelOf,
  feedTagsOf,
  feedTimeText,
  feedView,
  openFeed,
  openFeedSources,
  refreshFeed,
  wireFeedPage,
};
