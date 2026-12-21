/**
 * 新建任务选工人与模型 chip（2026-12-08）。
 *
 * 只在空白任务草稿态出现（CSS 按 .main[data-draft-task="1"] 显隐）。
 * 点开是左右两栏（2026-12-08 第二轮）：
 *   左栏执行器（本机运行时 / 外部 CLI / 自定义），点选只换执行器并刷新右栏，弹层不关；
 *   右栏模型（pool/host 走 /agent/model，外部 CLI 走 /agent/executor probe 缓存），
 *         点模型才写 override 并关弹层。
 * 每栏第一项「跟随默认」= 清空该字段。选中只写 state.draftTask.override
 *（落 localStorage，刷新保留），不改全局设置；建单 body 由 tasks-create.js 带上，
 * 服务端 TASK_EXECUTOR_PICKER=false 时忽略。
 *
 * 复用 ui-atoms 的 openPopover 与既有 .model-row/.model-item/.composer-pop 样式，
 * 不引入新依赖。
 *
 * 2026-12-12：点执行器 / 展开菜单只读「本地配置 + 缓存 + 上次成功清单」，不再自动 probe；
 * 探测只发生在显式刷新 / 「重试读取清单」。ACP（qwen / kimi / minimax）与 Amp 本身
 * 没有模型清单，直接显示 CLI 配置提示，不发请求。
 */

import { setDraftTaskOverride } from "./chat-open.js";
import { el } from "./dom.js";
import {
  EXECUTOR_MODEL_CACHE_KEY,
  EXECUTOR_MODEL_CACHE_TTL_MS,
  EXECUTOR_PROBE_TIMEOUT_MS,
  cacheFresh,
  dedupeModelRows,
  flattenCatalog,
  groupModels,
  localModelEntry,
  needsModelProbe,
  nextListEntry,
  normalizeModels,
} from "./executor-model-cache.js";
import { request } from "./net.js";
import { state } from "./state.js";
import { closePopover, openPopover } from "./ui-atoms.js";

const TRIGGER = "draft-executor-trigger";
const MENU = "draft-executor-menu";
const LABEL = "draft-executor-label";
const ICON = "draft-executor-icon";

const GROUP_LABELS = {
  runtime: "本机运行时",
  builtin: "外部 CLI",
  custom: "自定义",
  deployment: "部署形态",
};

/* 模型清单缓存（2026-12-08 第三轮；2026-12-12 收敛调用时机）：
   内存 + localStorage，TTL 30 分钟。规格形如 `{ [kind]: { at, models, message, failed? } }`。
   打开弹层只读缓存 / 本地配置，不 probe；显式刷新才发请求，失败保留上次成功清单。 */
const CACHE_KEY = EXECUTOR_MODEL_CACHE_KEY;
const CACHE_TTL_MS = EXECUTOR_MODEL_CACHE_TTL_MS;

let executorView = null;
let executorViewPending = null;
const modelLists = new Map();
const pendingLists = new Set();
let loading = false;
let catalogLoading = false;
/** pool/host 无缓存时拉失败的时间：别让 renderMenu → ensureCatalog 互相触发成重试环，
 *  30 分钟内不再自动重试（显式刷新按钮 force 不受限）。 */
let catalogFailedAt = 0;
/** 最近一次 catalog 失败的人话；无缓存时用它替代一直转的「正在读取…」。 */
let catalogError = "";
let cacheStore = null;

/** 图标来自 magpie 的 `internal/gui/assets/icons/`（MIT）与 Paseo 的 `agent-icons/`（Apache-2.0），
 *  见 THIRD_PARTY_NOTICES.md。currentColor 的图标用 CSS mask 跟文字色；彩色图标直接 `<img>`。 */
const EXECUTOR_ICONS = {
  codebuddy: "codebuddy-color.svg",
  "claude-code": "claudecode-color.svg",
  codex: "codex-color.svg",
  opencode: "opencode.svg",
  "qoder-intl": "qoder.svg",
  "qoder-cn": "qoder.svg",
  mercenary: "qoder.svg",
  doubao: "doubao-color.svg",
  // 2026-12-09 ACP 三档：Qwen / Kimi 用 icons 目录里的单色图标（MASK_ICONS 走 CSS mask）；
  // 2026-12-12 MiniMax 补上品牌图标（magpie 的 minimax-color.svg，彩色）。
  qwen: "qwen.svg",
  kimi: "kimi.svg",
  minimax: "minimax-color.svg",
  // 2026-12-12 一次性 CLI 三档：Copilot / PI / Amp（此前缺映射，回落空占位 / 首字）。
  copilot: "copilot-color.svg",
  pi: "pi.svg",
  amp: "amp-color.svg",
};
const MASK_ICONS = new Set([
  "opencode.svg",
  "qoder.svg",
  "anthropic.svg",
  "openai.svg",
  "kimi.svg",
  "qwen.svg",
  "glm.svg",
  "grok.svg",
  "pi.svg",
]);

function iconSlot(file) {
  const slot = document.createElement("span");
  slot.className = "executor-icon";
  slot.setAttribute("aria-hidden", "true");
  if (!file) return slot;
  if (MASK_ICONS.has(file)) {
    slot.classList.add("executor-icon-mask");
    slot.style.setProperty("--executor-icon-src", `url("/assets/icons/${file}")`);
    return slot;
  }
  const img = document.createElement("img");
  img.src = `/assets/icons/${file}`;
  img.alt = "";
  img.width = 16;
  img.height = 16;
  img.decoding = "async";
  slot.append(img);
  return slot;
}

/** 本机运行时 / 自定义没有品牌图标：用内联线条 SVG（芯片 / 终端）。 */
function inlineIcon(kind) {
  const slot = iconSlot(null);
  slot.classList.add("executor-icon-inline");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const paint = (tag, attrs) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    svg.append(node);
  };
  if (kind === "custom") {
    paint("path", { d: "m5 7 4 4-4 4" });
    paint("path", { d: "M12 17h7" });
    paint("rect", { x: "3", y: "3", width: "18", height: "18", rx: "3" });
  } else if (kind === "default") {
    // 「跟随默认」（2026-12-12）：齿轮 = 沿用设置里的值。
    // 原来用循环箭头，容易被误读成「刷新 / 重试」；齿轮与「设置」同义，且仍是 16px 线条风格。
    paint("path", {
      d: "M20.17 10.56 L20.17 13.44 L17.69 14.19 L17 15.5 L18.8 16.76 L16.76 18.8 " +
        "L14.48 17.57 L13.06 18.01 L13.44 20.17 L10.56 20.17 L9.81 17.69 L8.5 17 " +
        "L7.24 18.8 L5.2 16.76 L6.43 14.48 L5.99 13.06 L3.83 13.44 L3.83 10.56 " +
        "L6.31 9.81 L7 8.5 L5.2 7.24 L7.24 5.2 L9.52 6.43 L10.94 5.99 L10.56 3.83 " +
        "L13.44 3.83 L14.19 6.31 L15.5 7 L16.76 5.2 L18.8 7.24 L17.57 9.52 " +
        "L18.01 10.94 Z",
    });
    paint("circle", { cx: "12", cy: "12", r: "3.1" });
  } else {
    paint("rect", { x: "7", y: "7", width: "10", height: "10", rx: "2" });
    paint("rect", { x: "10", y: "10", width: "4", height: "4", rx: "1" });
    paint("path", { d: "M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" });
  }
  slot.append(svg);
  return slot;
}

/** 执行器图标节点。第二参 = 调用方已解析好的头像 URL（设置页有自己的配置快照），
 *  不传则沿用本模块缓存的 executorView；空串 = 明确不要头像，走品牌图标。 */
export function iconForKind(id, avatarOverride) {
  // 2026-12-08 头像可换：设置里配了头像就优先用它（EXECUTOR_AVATAR=false 时服务端不下发）。
  const avatar =
    typeof avatarOverride === "string"
      ? avatarOverride
      : executorView?.avatarEnabled === false
        ? ""
        : String(executorView?.profiles?.[id]?.avatar || "");
  if (avatar) {
    const img = document.createElement("img");
    img.className = "executor-icon executor-icon-avatar";
    img.src = avatar;
    img.alt = "";
    img.decoding = "async";
    img.setAttribute("aria-hidden", "true");
    return img;
  }
  const file = EXECUTOR_ICONS[id];
  if (file) return iconSlot(file);
  if (id === "pool" || id === "host" || id === "custom") return inlineIcon(id);
  return iconSlot(null);
}

/** 供应商分组图标：按 id / 名称猜品牌，配不到就给空占位（不硬凑）。 */
function iconForProvider(provider) {
  const key = `${provider?.id || ""} ${provider?.name || ""} ${provider?.providerId || ""} ${provider?.providerName || ""}`.toLowerCase();
  const rules = [
    [/deepseek/, "deepseek-color.svg"],
    [/alibaba/, "alibaba-color.svg"],
    [/bailian|dashscope|aliyun|百炼|阿里/, "bailian-color.svg"],
    [/kimi|moonshot|月之暗面/, "kimi.svg"],
    [/qwen|tongyi|千问|通义/, "qwen.svg"],
    [/glm|zhipu|智谱/, "glm.svg"],
    [/grok|xai/, "grok.svg"],
    [/anthropic|claude/, "anthropic.svg"],
    [/openai|gpt/, "openai.svg"],
    [/google|gemini|谷歌/, "gemini-color.svg"],
    [/volcengine|火山/, "volcengine-color.svg"],
    [/doubao|豆包/, "doubao-color.svg"],
    [/bytedance|字节/, "bytedance-color.svg"],
    [/tencent|hunyuan|腾讯|混元/, "tencent-color.svg"],
    // 2026-12-12 补齐：MiniMax / Copilot / PI / Amp（供应商名或 id 里出现这些词就用对应品牌图标）。
    // `pi` / `amp` 用词边界，避免误吃 api、amplify 一类子串。
    [/minimax|mcode|海螺/, "minimax-color.svg"],
    [/copilot/, "copilot-color.svg"],
    [/\bpi\b|pi coding/, "pi.svg"],
    [/\bamp\b|ampcode|sourcegraph amp/, "amp-color.svg"],
    // 2026-12-08：magpie 本地网关（用户本机 OpenAI 兼容网关）；放末尾，不抢上面的品牌规则。
    [/magpie|本地网关/, "magpie.svg"],
  ];
  const hit = rules.find(([pattern]) => pattern.test(key));
  return hit ? iconSlot(hit[1]) : iconSlot(null);
}

function readCacheStore() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function cacheState() {
  if (!cacheStore) cacheStore = readCacheStore();
  return cacheStore;
}

function cacheEntry(kind) {
  const entry = cacheState()[kind];
  if (!entry || !Array.isArray(entry.models)) return null;
  return entry;
}

/** 写一条缓存（成功 / 失败都走这里）；entry 来自 nextListEntry，含 at / models / message。 */
function storeCacheEntry(kind, entry) {
  const cache = cacheState();
  cache[kind] = { ...entry, models: dedupeModelRows(entry.models) };
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* 写不进去就只保留内存态 */
  }
  return cache[kind];
}

function setCache(kind, models, message = "", failed = false) {
  return storeCacheEntry(kind, {
    at: Date.now(),
    models,
    message,
    ...(failed ? { failed: true } : {}),
  });
}

/** 刷新失败但旧清单还在：保留 models，只更新尝试时间与提示（30 分钟内自动路径不再试）。 */
function noteCacheFailure(kind, message = "刷新失败，显示的是上次缓存") {
  const entry = cacheEntry(kind) || modelLists.get(kind);
  if (!entry) return null;
  return storeCacheEntry(kind, { ...entry, at: Date.now(), message, failed: true });
}

/** 把 localStorage 里的清单灌进内存表；幂等，打开弹层前调一次。 */
function hydrateLists() {
  for (const [kind, entry] of Object.entries(cacheState())) {
    if (Array.isArray(entry?.models) && !modelLists.has(kind)) modelLists.set(kind, entry);
  }
}

function overrideOf() {
  return state.draftTask?.override || {};
}

/** 执行器 profile（没配过就是空对象）；模型兜底与头像都读它。 */
function profileOf(id) {
  return (id && executorView?.profiles?.[id]) || {};
}

/** 默认执行器 + 其 profile 里的模型，作为菜单预选（不写回设置）。 */
function defaults() {
  const employee = executorView?.employee || "";
  const profile = profileOf(employee);
  return { employee, model: profile.model || "", providerId: profile.providerId || "" };
}

function kindInfo(id) {
  return (executorView?.kinds || []).find((item) => item.id === id) || null;
}

function kindLabel(id) {
  return kindInfo(id)?.label || id;
}

/** trigger 文案：「执行器 · 模型」；缺哪截只显示有的，两截都没有才是「跟随默认」。
 *  刷新后 executorView 还没拉回时先显示 override / 已有片段，拉到后由 ensureExecutorView
 *  的 then 回调再补一次（不等待网络、也不做「 · 模型名」的空拼接）。 */
function syncLabel() {
  const label = document.getElementById(LABEL);
  if (!label) return;
  const override = overrideOf();
  const def = defaults();
  const employee = override.executor || def.employee;
  // 选了别的执行器时，模型兜底用它自己的 profile，不要拿默认执行器的模型顶上。
  const profile = profileOf(employee);
  const model = override.model || profile.model || "";
  // 触发按钮的图标槽（2026-12-09）：与菜单行同源——有头像用头像，否则 iconForKind。
  // 没有当前执行器（「跟随默认」且设置里也没默认）时给循环箭头，和菜单首项同义。
  const iconHost = document.getElementById(ICON);
  if (iconHost) {
    const avatar = executorView?.avatarEnabled === false
      ? ""
      : String(executorView?.profiles?.[employee]?.avatar || "");
    // 只在执行器 / 头像变了才重画：syncLabel 会被多次调用，别每次都重建 <img> 造成闪动。
    const iconKey = `${employee}|${avatar ? avatar.slice(-24) : ""}`;
    if (iconHost.dataset.iconKey !== iconKey) {
      iconHost.dataset.iconKey = iconKey;
      iconHost.replaceChildren(employee ? iconForKind(employee) : inlineIcon("default"));
    }
  }
  const parts = [];
  if (employee) parts.push(kindLabel(employee) || employee);
  if (model) parts.push(model);
  const text = parts.join(" · ");
  label.textContent = text || "跟随默认";
  label.title = text || "本次任务跟随设置默认的执行器与模型";
}

function row(text, { current = false, disabled = false, tip = "", mark = "", icon = null, onPick } = {}) {
  const wrap = document.createElement("div");
  wrap.className = "model-row";
  wrap.setAttribute("role", "none");
  const item = document.createElement("button");
  item.type = "button";
  item.className = "model-item";
  item.setAttribute("role", "menuitemradio");
  item.setAttribute("aria-checked", String(Boolean(current)));
  if (current) item.dataset.current = "1";
  if (tip) item.setAttribute("data-tip", tip);
  if (disabled) item.disabled = true;
  const name = document.createElement("span");
  name.className = "model-name";
  name.textContent = text;
  // 图标槽恒在（缺图标 = 同宽空占位），行高与文字起点不随品牌图标有无而跳。
  item.append(icon || iconSlot(null), name);
  // 淡标记（如「默认」）：不是选中态，只是提示「不选会派给谁」。
  if (mark) {
    item.dataset.default = "1";
    const tag = document.createElement("span");
    tag.className = "model-meta executor-default-tag";
    tag.setAttribute("aria-hidden", "true");
    tag.textContent = mark;
    item.append(tag);
  }
  if (!disabled && onPick) item.addEventListener("click", onPick);
  wrap.append(item);
  return wrap;
}

function group(text, { icon = null } = {}) {
  const head = document.createElement("div");
  head.className = "executor-group";
  head.setAttribute("role", "group");
  if (icon) head.append(icon, document.createTextNode(text));
  else head.textContent = text;
  return head;
}

function empty(text) {
  const node = document.createElement("div");
  node.className = "executor-empty";
  node.textContent = text;
  return node;
}

/** 跟随默认行：清掉对应 override 字段，同时写回草稿。
 *  左栏（executor）只刷新两栏、不关弹层；右栏（model）写回后关弹层。 */
function defaultRow(which, { close = false } = {}) {
  return row("跟随默认", {
    current: !overrideOf()[which],
    icon: inlineIcon("default"),
    onPick: () => {
      const next = { ...overrideOf() };
      delete next[which];
      if (which === "executor") {
        delete next.model;
        delete next.providerId;
      } else if (which === "model") {
        delete next.providerId;
      }
      setDraftTaskOverride(next);
      syncLabel();
      renderMenu();
      if (close) closeMenu();
    },
  });
}

/** 两栏小标题（sticky：栏内滚动时执行器名 / 分组名一直可见）。
 *  `action` 放右端（模型栏的刷新入口）。 */
function columnHead(text, { action = null } = {}) {
  const head = document.createElement("div");
  head.className = "draft-executor-col-head";
  const title = document.createElement("span");
  title.className = "draft-executor-col-title";
  title.textContent = text;
  head.append(title);
  if (action) head.append(action);
  return head;
}

function column(cls) {
  const col = document.createElement("div");
  col.className = `draft-executor-col ${cls}`;
  return col;
}

function columnBody() {
  const body = document.createElement("div");
  body.className = "draft-executor-col-body";
  return body;
}

/** 关弹层：只由右栏点选触发；左栏换执行器不关。 */
function closeMenu() {
  const trigger = document.getElementById(TRIGGER);
  const menu = document.getElementById(MENU);
  if (menu && trigger && !menu.hidden) closePopover(menu, trigger);
}

/** 左栏点执行器：写 override、刷新右栏，弹层保持打开。 */
function pickExecutor(id) {
  // 换执行器时清掉旧模型 / 供应商：它们属于上一家，留着会误导。
  setDraftTaskOverride({ executor: id });
  syncLabel();
  renderMenu();
}

/** 右栏点模型：写 override、更新 chip 文案并关弹层。 */
function pickModel(model, providerId) {
  const next = { ...overrideOf(), model };
  if (providerId) next.providerId = providerId;
  else delete next.providerId;
  setDraftTaskOverride(next);
  syncLabel();
  renderMenu();
  closeMenu();
}

/** 左栏：执行器（顶部小标题 + 跟随默认 + 本机运行时 / 外部 CLI / 自定义）。 */
function buildExecutors(override) {
  const col = column("draft-executor-col-executors");
  col.append(columnHead("执行器"));
  const body = columnBody();
  body.append(defaultRow("executor"));

  // 执行器分组：本机运行时 / 外部 CLI / 自定义；部署形态不可选，不列。
  const kinds = (executorView?.kinds || []).filter((kind) => kind.selectable === true);
  const byGroup = { runtime: [], builtin: [], custom: [] };
  for (const kind of kinds) {
    const bucket = kind.origin === "custom" ? "custom" : kind.origin === "runtime" ? "runtime" : "builtin";
    byGroup[bucket].push(kind);
  }
  const effectiveDefault = defaults().employee;
  let any = false;
  for (const key of ["runtime", "builtin", "custom"]) {
    if (!byGroup[key].length) continue;
    any = true;
    body.append(group(GROUP_LABELS[key]));
    for (const kind of byGroup[key]) {
      body.append(
        row(kind.label || kind.id, {
          // 只有显式选过才算选中；没 override 时唯一高亮是「跟随默认」。
          current: override.executor === kind.id,
          // 跟随默认时标出生效默认执行器（淡标记，不是选中底色）。
          mark: !override.executor && effectiveDefault === kind.id ? "默认" : "",
          tip: kind.note || kind.modelHint || "",
          icon: iconForKind(kind.id),
          onPick: () => pickExecutor(kind.id),
        }),
      );
    }
  }
  if (!any) body.append(empty("没有可选执行器：到设置 → 派活里加载一个 CLI"));
  col.append(body);
  return col;
}

/** 右栏小标题右侧的刷新入口（2026-12-08 第三轮；2026-12-12 收窄）：
 *  只有「真有清单可拉」的执行器才给按钮；pool/host 读本地目录，CLI 才 probe。
 *  无清单（ACP / Amp / 自定义）不给按钮——点它只会白挨一次上游限流。 */
function refreshButton(employee) {
  const info = kindInfo(employee);
  const isPool = !employee || employee === "pool" || employee === "host";
  if (!isPool && !needsModelProbe(info || employee)) return null;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "draft-executor-refresh";
  button.setAttribute("aria-label", "刷新模型清单");
  button.setAttribute("data-tip", "强制刷新模型清单");
  button.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    button.classList.add("is-loading");
    const id = overrideOf().executor || defaults().employee;
    const pool = !id || id === "pool" || id === "host";
    const job = pool ? ensureCatalog({ force: true }) : ensureList(id, { force: true });
    void job.finally(() => {
      button.classList.remove("is-loading");
      renderMenu();
      syncLabel();
    });
  });
  return button;
}

/** 设置里的模型行：清单还没加载 / 刷新失败时的可用兜底，不阻断选择。 */
function fallbackModelRow(employee, override) {
  const profile = profileOf(employee);
  const model = String(profile.model || "").trim();
  if (!model) return null;
  return row(model, {
    current: override.model === model,
    mark: "默认",
    tip: `${kindLabel(employee)} · 设置里的模型（清单未加载也能直接选）`,
    onPick: () => pickModel(model, profile.providerId || ""),
  });
}

/** 显式重试：只在用户点它时才 probe，失败保留上次成功清单。 */
function retryRow(employee, text = "重试读取清单") {
  return row(text, {
    icon: inlineIcon("default"),
    tip: "手动读取一次模型清单；失败会保留上次成功清单",
    onPick: () => {
      void ensureList(employee, { force: true });
    },
  });
}

function retryCatalogRow() {
  return row("重试读取清单", {
    icon: inlineIcon("default"),
    tip: "手动重读本机已连接供应商的模型清单",
    onPick: () => {
      void ensureCatalog({ force: true });
    },
  });
}

/** pool / host：本机已连接供应商目录；本地投影，过期可后台静默刷新。 */
function buildPoolModels(body, override, employee) {
  hydrateLists();
  const entry =
    modelLists.get(employee || "pool") ||
    cacheEntry(employee || "pool") ||
    cacheEntry("pool") ||
    cacheEntry("host");
  const fallback = fallbackModelRow(employee, override);
  if (!entry) {
    if (fallback) body.append(fallback);
    const cooling =
      catalogFailedAt && Date.now() - catalogFailedAt < CACHE_TTL_MS;
    if (catalogLoading) {
      body.append(empty("正在读取模型清单…"));
    } else if (catalogError || cooling) {
      body.append(empty(catalogError || "模型清单暂时取不到，先用默认"));
      body.append(retryCatalogRow());
    } else {
      body.append(empty("正在读取模型清单…"));
      void ensureCatalog();
    }
    return;
  }
  const models = dedupeModelRows(entry.models);
  if (!models.length) {
    if (fallback) body.append(fallback);
    body.append(empty(entry.message || "没有可选模型：到设置 → 模型里添加供应商"));
    body.append(retryCatalogRow());
    return;
  }
  // 设置里的模型不在目录里时补一行，避免「默认模型选不了」。
  const profileModel = String(profileOf(employee).model || "").trim();
  if (fallback && profileModel && !models.some((model) => model.id === profileModel)) {
    body.append(fallback);
  }
  for (const provider of groupModels(models)) {
    body.append(group(provider.providerName, { icon: iconForProvider(provider) }));
    for (const model of provider.models) {
      const noKey = provider.hasKey === false;
      body.append(
        row(model.id, {
          current: Boolean(override.model) && override.model === model.id &&
            (!override.providerId || override.providerId === provider.providerId),
          disabled: noKey,
          tip: noKey
            ? `${provider.providerName} · ${model.id}（缺 env，先到设置补 key）`
            : model.id,
          onPick: () => pickModel(model.id, provider.providerId),
        }),
      );
    }
  }
  if (entry.message) body.append(cacheNote(entry.message));
  // `/agent/model` 是本地投影（读 providers.json，不碰上游）；过期才静默补一次。
  if (!cacheFresh(entry) && !(catalogFailedAt && Date.now() - catalogFailedAt < CACHE_TTL_MS)) {
    void ensureCatalog();
  }
}

/** 外部 CLI / 自定义：本地配置优先，其次缓存；无缓存不 probe，只给兜底 + 重试。 */
function buildCliModels(body, override, employee) {
  hydrateLists();
  const info = kindInfo(employee) || employee;
  const local = localModelEntry(info, profileOf(employee));
  if (local) {
    const models = normalizeModels(local.models);
    for (const model of models) {
      body.append(
        row(model.id, {
          current: override.model === model.id,
          onPick: () => pickModel(model.id),
        }),
      );
    }
    if (local.message) body.append(cacheNote(local.message));
    return;
  }
  const entry = modelLists.get(employee) || cacheEntry(employee);
  const fallback = fallbackModelRow(employee, override);
  if (!entry) {
    // 2026-12-12：打开 / 点执行器不再自动 probe。先用设置里的模型，读取交给显式重试。
    if (fallback) body.append(fallback);
    body.append(empty("模型清单还没加载；先用设置里的模型，点「重试读取清单」或右上角刷新读取完整清单"));
    body.append(retryRow(employee));
    return;
  }
  const models = normalizeModels(entry.models);
  if (!models.length) {
    if (fallback) body.append(fallback);
    body.append(empty(entry.message || "这个 CLI 没有可读的模型清单"));
    body.append(retryRow(employee));
    return;
  }
  // 设置里的模型不在 CLI 清单里（如 Claude 全名 / Codex config 里的旧名）时也保留一行，
  // 否则换过模型后无法从菜单选回默认值。
  const profileModel = String(profileOf(employee).model || "").trim();
  if (fallback && profileModel && !models.some((model) => model.id === profileModel)) {
    body.append(fallback);
  }
  for (const model of models) {
    body.append(
      row(model.id, {
        current: override.model === model.id,
        onPick: () => pickModel(model.id),
      }),
    );
  }
  if (entry.message) body.append(cacheNote(entry.message));
  if (entry.failed) body.append(retryRow(employee, "再试一次读取清单"));
}

/** 右栏：当前执行器的模型（sticky 小标题「执行器名 · 模型」+ 跟随默认 + 供应商分组）。
 *  2026-12-12：打开只读缓存 / 本地配置；只有显式刷新（右上角或「重试」）才 probe。 */
function buildModels(override) {
  const employee = override.executor || defaults().employee;
  const headName = employee ? kindLabel(employee) : "默认执行器";
  const col = column("draft-executor-col-models");
  col.append(
    columnHead(`${headName || "默认执行器"} · 模型`, { action: refreshButton(employee) }),
  );
  const body = columnBody();
  body.append(defaultRow("model", { close: true }));

  const isPool = employee === "pool" || employee === "host" || !employee;
  if (isPool) buildPoolModels(body, override, employee);
  else buildCliModels(body, override, employee);
  col.append(body);
  return col;
}

/** 栏尾的缓存提示（刷新失败但旧清单仍在时不清空，只说明现状）。 */
function cacheNote(text) {
  const note = document.createElement("div");
  note.className = "executor-cache-note";
  note.textContent = text;
  return note;
}

/** 两栏一起重建，保留各自滚动位置（左栏点选刷新时视野不跳）。 */
function renderMenu() {
  const menu = document.getElementById(MENU);
  if (!menu) return;
  const prevExec = menu.querySelector(".draft-executor-col-executors")?.scrollTop || 0;
  const prevModels = menu.querySelector(".draft-executor-col-models")?.scrollTop || 0;
  const override = overrideOf();
  const execCol = buildExecutors(override);
  const modelCol = buildModels(override);
  menu.replaceChildren(execCol, modelCol);
  execCol.scrollTop = prevExec;
  modelCol.scrollTop = prevModels;
}

/** 拉外部 CLI 的模型清单（服务端有 24h probe 缓存；前端缓存只做本地加速）。
 *  2026-12-12 收敛调用时机：
 *  - 打开 / 点执行器不调它；只有显式刷新 / 重试才进来；
 *  - 同一 kind 并发只发一次；无缓存时 `force=false` 直接返回（不自动探测）；
 *  - 失败保留上次成功清单，只有 429 一类上游限流文案收敛成「先用默认」；
 *  - 慢 CLI（Qoder 冷启动约 120 秒）用单独的超时，不再被全局 5 秒截断。
 *  `force=true` 来自右栏刷新按钮 / 重试行（也绕过缓存与失败退避）。 */
async function ensureList(kind, { force = false } = {}) {
  hydrateLists();
  const info = kindInfo(kind) || kind;
  // ACP / Amp / 自定义：清单来自 CLI 配置或执行器定义，不发 probe。
  if (!needsModelProbe(info) || localModelEntry(info, profileOf(kind))) return;
  const cached = modelLists.get(kind) || cacheEntry(kind);
  if (!force) {
    if (!cached) return;
    if (cacheFresh(cached)) return;
    // 上次失败后的 30 分钟自动退避（显式 force 不受限）。
    if (cached.failed && Date.now() - cached.at < CACHE_TTL_MS) return;
  }
  if (pendingLists.has(kind)) return;
  pendingLists.add(kind);
  try {
    const response = await request("/api/v1/agent/executor/probe", {
      method: "POST",
      body: JSON.stringify({ employee: kind, model: "" }),
      timeoutMs: EXECUTOR_PROBE_TIMEOUT_MS,
    });
    const body = await response.json().catch(() => ({}));
    const rawModels = Array.isArray(body.models) ? body.models : [];
    const entry = nextListEntry({
      // 空清单不算成功：ACP 以外也可能没解析到；按「没取到」保留旧清单 / 给重试。
      ok: response.ok && rawModels.length > 0,
      models: rawModels,
      message: body.message,
      status: response.status,
      cached,
    });
    modelLists.set(kind, storeCacheEntry(kind, entry));
  } catch {
    // 网络 / 超时 / 403：不把 "request timeout" 这类内部字给用户。
    const entry = nextListEntry({
      ok: false,
      models: [],
      message: "",
      status: 0,
      cached,
    });
    modelLists.set(kind, storeCacheEntry(kind, entry));
  } finally {
    pendingLists.delete(kind);
    renderMenu();
    syncLabel();
  }
}

/** pool / host 的模型清单（`/agent/model` 的供应商目录）。
 *  TTL 内直接用缓存；过期 / 强制刷新才发请求；失败保留旧清单。
 *  `/agent/model` 是本地投影（不碰上游），所以过期后台补一次是安全的。 */
async function ensureCatalog({ force = false } = {}) {
  hydrateLists();
  const cached = cacheEntry("pool") || cacheEntry("host");
  if (!force && cached && cacheFresh(cached)) {
    const entry = cacheEntry("pool") || cacheEntry("host");
    modelLists.set("pool", entry);
    modelLists.set("host", entry);
    return;
  }
  if (!force && !cached && catalogFailedAt && Date.now() - catalogFailedAt < CACHE_TTL_MS) {
    return;
  }
  if (catalogLoading) return;
  catalogLoading = true;
  try {
    const response = await request("/api/v1/agent/model");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const models = flattenCatalog(await response.json());
    const entry = setCache("pool", models, "");
    setCache("host", models, "");
    modelLists.set("pool", entry);
    modelLists.set("host", cacheEntry("host") || entry);
    catalogFailedAt = 0;
    catalogError = "";
  } catch {
    catalogFailedAt = Date.now();
    const poolKept = noteCacheFailure("pool");
    const hostKept = noteCacheFailure("host");
    if (poolKept) modelLists.set("pool", poolKept);
    if (hostKept) modelLists.set("host", hostKept);
    catalogError = cached
      ? "模型清单刷新失败，显示的是上次缓存"
      : "模型清单暂时取不到，先用默认";
  } finally {
    catalogLoading = false;
    renderMenu();
    syncLabel();
  }
}

/** 默认执行器 / 模型：只在缺的时候拉一次；拉到后补 chip 文案。
 *  （刷新页面后先显示草稿 override / 已有片段，网络回来再补齐「执行器 · 模型」。）
 *  2026-12-08：force=true 用于进任务页 / 头像改完后重拉；并发只发一次请求。 */
async function ensureExecutorView({ force = false } = {}) {
  if (force) {
    executorView = null;
    executorViewPending = null;
    state.executorView = null;
  }
  if (executorView) return executorView;
  if (!executorViewPending) {
    executorViewPending = (async () => {
      const response = await request("/api/v1/agent/executor");
      if (response.ok) {
        executorView = await response.json();
        // 任务空态（partners-status）读这一份缓存取默认执行器头像，避免反向 import。
        state.executorView = executorView;
      }
      return executorView;
    })();
  }
  try {
    return await executorViewPending;
  } finally {
    executorViewPending = null;
  }
}

async function loadData() {
  if (loading) return;
  loading = true;
  try {
    const view = await ensureExecutorView();
    const employee = overrideOf().executor || view?.employee || "";
    const isPool = !employee || employee === "pool" || employee === "host";
    // 只有 pool / host 需要 /agent/model（本地投影）；外部 CLI 读缓存 / 本地配置，
    // 打开弹层不发任何 probe。
    await (isPool ? ensureCatalog() : Promise.resolve());
  } finally {
    loading = false;
    renderMenu();
    syncLabel();
  }
}

/** 挂 chip：绑定触发按钮；数据首次打开时现拉（每次打开都刷，配置可能刚改过）。 */
export function mountDraftExecutorChip() {
  const trigger = document.getElementById(TRIGGER);
  const menu = document.getElementById(MENU);
  if (!trigger || !menu) return;
  // 能力位：TASK_EXECUTOR_PICKER=false → 不渲染（CSS 只管草稿态显隐，这里管开关）。
  const wrap = document.getElementById("draft-executor-chip");
  const syncVisibility = () => {
    if (wrap) wrap.style.display = state.capabilities.taskExecutorPicker === false ? "none" : "";
    if (state.capabilities.taskExecutorPicker === false && !menu.hidden) {
      closePopover(menu, trigger);
    }
  };
  syncVisibility();
  window.addEventListener("capabilitieschange", syncVisibility);
  window.addEventListener("drafttaskchange", () => {
    syncVisibility();
    syncLabel();
    // 进任务页 / 退出草稿都重拉一次：设置页可能刚改过头像或默认执行器。
    // 拉到后广播给任务空态（partners-status 监听后重画默认执行器头像）。
    void ensureExecutorView({ force: true })
      .then(() => {
        syncLabel();
        window.dispatchEvent(new Event("lifediary:executorview"));
      })
      .catch(() => undefined);
  });
  hydrateLists();
  // 刷新页面后先把 chip 拉起来：executorView 未回来时写「跟随默认」/ 已有片段，
  // 回来后由 then 补成「执行器 · 模型」，并通知任务空态补画头像。
  void ensureExecutorView()
    .then(() => {
      syncLabel();
      window.dispatchEvent(new Event("lifediary:executorview"));
    })
    .catch(() => undefined);
  trigger.addEventListener("click", () => {
    if (!menu.hidden) {
      closePopover(menu, trigger);
      return;
    }
    if (!state.capabilities.taskExecutorPicker) return;
    // 有缓存立即渲染并打开（不等网络）；没有缓存用本地配置 / 兜底行，绝不在这里 probe。
    hydrateLists();
    renderMenu();
    syncLabel();
    openPopover(menu, trigger);
    // 后台只补执行器视图（以及 pool/host 的本地目录）；外部 CLI 清单等显式刷新。
    void loadData();
  });
  document.addEventListener("click", (event) => {
    // 左栏点选会同步重建两栏，此时 event.target 已脱离文档，closest() 会误判成
    // 「点在弹层外」把弹层关掉。composedPath() 是派发时快照的路径，只在路径里都没有
    // 弹层 / 触发键时才关。
    const path = event.composedPath();
    if (!menu.hidden && !path.includes(menu) && !path.includes(trigger)) {
      closePopover(menu, trigger);
    }
  });
  // 草稿切换（进 / 出任务页、恢复草稿）后同步 trigger 文案。
  window.addEventListener("drafttaskchange", syncLabel);
  syncLabel();
}
