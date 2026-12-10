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
 * 复用 ui-atoms 的 openPopover/toast 与既有 .model-row/.model-item/.composer-pop 样式，
 * 不引入新依赖。
 */

import { setDraftTaskOverride } from "./chat-open.js";
import { el } from "./dom.js";
import { request } from "./net.js";
import { state } from "./state.js";
import { closePopover, openPopover, toast } from "./ui-atoms.js";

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

/* 模型清单缓存（2026-12-08 第三轮，对齐设置页）：内存 + localStorage，TTL 30 分钟。
   规格形如 `{ [kind]: { at, models, message } }`；models 是 `{id, providerId?, ...}`，
   这样从缓存直接渲染时还能按供应商分组、写回正确的 providerId。 */
const CACHE_KEY = "lifediary.executorModelsCache";
const CACHE_TTL_MS = 30 * 60 * 1000;

let executorView = null;
let executorViewPending = null;
const modelLists = new Map();
const pendingLists = new Set();
let loading = false;
let catalogLoading = false;
/** pool/host 无缓存时拉失败的时间：别让 renderMenu → ensureCatalog 互相触发成重试环，
 *  30 分钟内不再自动重试（显式刷新按钮 force 不受限）。 */
let catalogFailedAt = 0;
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
  // MiniMax 没有品牌图标，留空回落首字。
  qwen: "qwen.svg",
  kimi: "kimi.svg",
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
    // 「跟随默认」（2026-12-08）：循环箭头 = 不按单覆盖，沿用设置里的值。
    paint("path", { d: "M21 12a9 9 0 1 1-2.64-6.36" });
    paint("path", { d: "M21 3v6h-6" });
  } else {
    paint("rect", { x: "7", y: "7", width: "10", height: "10", rx: "2" });
    paint("rect", { x: "10", y: "10", width: "4", height: "4", rx: "1" });
    paint("path", { d: "M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" });
  }
  slot.append(svg);
  return slot;
}

function iconForKind(id) {
  // 2026-12-08 头像可换：设置里配了头像就优先用它（EXECUTOR_AVATAR=false 时服务端不下发）。
  const avatar =
    executorView?.avatarEnabled === false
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

function cacheFresh(entry) {
  return Boolean(entry) && Number.isFinite(entry.at) && Date.now() - entry.at < CACHE_TTL_MS;
}

function setCache(kind, models, message = "") {
  const cache = cacheState();
  cache[kind] = { at: Date.now(), models, message };
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* 写不进去就只保留内存态 */
  }
  return cache[kind];
}

function noteCacheFailure(kind) {
  const entry = cacheEntry(kind);
  if (!entry) return;
  entry.message = "刷新失败，显示的是上次缓存";
  // 失败也记一次尝试时间：缓存保持可见，但 30 分钟内不再自动重试（避免渲染-刷新环）。
  entry.at = Date.now();
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cacheState()));
  } catch {
    /* ignore */
  }
}

/** 把 localStorage 里的清单灌进内存表；幂等，打开弹层前调一次。 */
function hydrateLists() {
  for (const [kind, entry] of Object.entries(cacheState())) {
    if (Array.isArray(entry?.models) && !modelLists.has(kind)) modelLists.set(kind, entry);
  }
}

function flattenCatalog(catalog) {
  const rows = [];
  for (const provider of catalog?.providers || []) {
    for (const raw of Array.isArray(provider.models) ? provider.models : []) {
      const id = typeof raw === "string" ? raw : raw?.id;
      if (!id) continue;
      rows.push({
        id,
        providerId: provider.id,
        providerName: provider.name || provider.id,
        hasKey: provider.hasKey !== false,
        ...(Array.isArray(raw?.thinkingLevels) ? { thinkingLevels: raw.thinkingLevels } : {}),
      });
    }
  }
  return rows;
}

function groupsOf(models) {
  const groups = new Map();
  for (const model of models) {
    const key = model.providerId || "";
    if (!groups.has(key)) {
      groups.set(key, {
        providerId: model.providerId || "",
        providerName: model.providerName || model.providerId || "模型",
        hasKey: model.hasKey !== false,
        models: [],
      });
    }
    groups.get(key).models.push(model);
  }
  return [...groups.values()];
}

function overrideOf() {
  return state.draftTask?.override || {};
}

/** 默认执行器 + 其 profile 里的模型，作为菜单预选（不写回设置）。 */
function defaults() {
  const employee = executorView?.employee || "";
  const profile = executorView?.profiles?.[employee] || {};
  return { employee, model: profile.model || "", providerId: profile.providerId || "" };
}

function kindLabel(id) {
  const kind = (executorView?.kinds || []).find((item) => item.id === id);
  return kind?.label || id;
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
  const model = override.model || def.model;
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

/** 右栏小标题右侧的刷新入口（2026-12-08 第三轮）：强制重拉当前执行器的模型清单。 */
function refreshButton() {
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
    const employee = overrideOf().executor || defaults().employee;
    const jobs = [ensureCatalog({ force: true })];
    if (employee && employee !== "pool" && employee !== "host") {
      jobs.push(ensureList(employee, { force: true }));
    }
    void Promise.allSettled(jobs).finally(() => {
      button.classList.remove("is-loading");
      renderMenu();
      syncLabel();
    });
  });
  return button;
}

/** 右栏：当前执行器的模型（sticky 小标题「执行器名 · 模型」+ 跟随默认 + 供应商分组）。
 *  有缓存先画缓存，TTL 过期再后台静默刷新；刷新失败保留旧清单并在栏尾提示。 */
function buildModels(override) {
  const employee = override.executor || defaults().employee;
  const headName = employee ? kindLabel(employee) : "默认执行器";
  const col = column("draft-executor-col-models");
  col.append(
    columnHead(`${headName || "默认执行器"} · 模型`, { action: refreshButton() }),
  );
  const body = columnBody();
  body.append(defaultRow("model", { close: true }));

  const isPool = employee === "pool" || employee === "host" || !employee;
  if (isPool) {
    const entry = modelLists.get(employee || "pool") || cacheEntry(employee || "pool");
    if (!entry) {
      body.append(empty("正在读取模型清单…"));
      void ensureCatalog();
    } else if (!entry.models.length) {
      body.append(empty(entry.message || "没有可选模型：到设置 → 模型里添加供应商"));
    } else {
      for (const provider of groupsOf(entry.models)) {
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
      if (!cacheFresh(entry)) void ensureCatalog();
    }
  } else {
    hydrateLists();
    const entry = modelLists.get(employee) || cacheEntry(employee);
    if (!entry) {
      body.append(empty("正在读取该 CLI 的模型清单…"));
      void ensureList(employee);
    } else if (!entry.models.length) {
      body.append(empty(entry.message || "这个 CLI 没有可读的模型清单"));
      if (!cacheFresh(entry)) void ensureList(employee);
    } else {
      for (const model of entry.models) {
        const id = typeof model === "string" ? model : model?.id;
        if (!id) continue;
        body.append(
          row(id, {
            current: override.model === id,
            onPick: () => pickModel(id),
          }),
        );
      }
      if (entry.message) body.append(cacheNote(entry.message));
      if (!cacheFresh(entry)) void ensureList(employee);
    }
  }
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
 *  - 有缓存且新鲜：直接返回，不发请求；
 *  - 有缓存但过期：先渲染旧缓存，这里后台刷新；失败保留旧清单 + 栏尾提示；
 *  - 无缓存：显式打开才拉，文案位置显示「正在读取…」。
 *  `force=true` 来自右栏刷新按钮。 */
async function ensureList(kind, { force = false } = {}) {
  hydrateLists();
  const cached = cacheEntry(kind);
  if (!force && cached) {
    modelLists.set(kind, cached);
    if (cacheFresh(cached)) return;
  }
  if (pendingLists.has(kind)) return;
  pendingLists.add(kind);
  try {
    const response = await request("/api/v1/agent/executor/probe", {
      method: "POST",
      body: JSON.stringify({ employee: kind, model: "" }),
    });
    const body = await response.json().catch(() => ({}));
    const ok = response.ok && Array.isArray(body.models);
    const models = ok
      ? body.models.map((id) => ({ id: String(id) }))
      : cached?.models || [];
    const message = ok
      ? body.message || ""
      : cached
        ? "刷新失败，显示的是上次缓存"
        : body.message || `取清单失败：HTTP ${response.status}`;
    modelLists.set(kind, setCache(kind, models, message));
  } catch {
    if (cached) {
      noteCacheFailure(kind);
      modelLists.set(kind, cacheEntry(kind));
    } else {
      modelLists.set(kind, { at: Date.now(), models: [], message: "取清单失败，稍后再试" });
    }
  } finally {
    pendingLists.delete(kind);
    renderMenu();
  }
}

/** pool / host 的模型清单（`/agent/model` 的供应商目录）。
 *  TTL 内直接用缓存；过期 / 强制刷新才发请求；失败保留旧清单。 */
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
  } catch {
    catalogFailedAt = Date.now();
    if (cached) {
      noteCacheFailure("pool");
      noteCacheFailure("host");
    } else {
      toast("模型清单读取失败，稍后再试");
    }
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
    await Promise.allSettled([ensureExecutorView(), ensureCatalog()]);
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
    // 有缓存立即渲染并打开（不等网络）；没有缓存也先打开，显示「正在读取…」。
    hydrateLists();
    renderMenu();
    syncLabel();
    openPopover(menu, trigger);
    // 后台补齐：TTL 内不重拉，过期才静默刷新。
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
