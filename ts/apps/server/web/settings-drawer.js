/**
 * 对话右上角快捷设置抽屉
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { paintAvatar } from "./avatar.js";
import { el } from "./dom.js";
import { CS_ICONS } from "./icons.js";
import { request } from "./net.js";
import { parsePartnerExternalId } from "./partner-sessions.js";
import { state } from "./state.js";
import { noMotion } from "./ui-atoms.js";

/* ── 对话右上角快捷设置（2026-11-07 抽屉；2026-12-08 改为 A 版单卡 + 注入上下文）──
 * 右上角图标 → 右侧全高抽屉。2026-12-08 用户口径：
 *   ① 首页只有一张卡：卡头是身份行（点它去人设页），下方只读展示该角色实际注入的上下文；
 *   ② 权限格 / 备选模型格 / 全部设置行全部退役（模型在输入框 pill，权限与备选链留设置页）；
 *   ③ 注入上下文按分组折叠，默认全收起，点开一组只展开一组；文本与真实装配同源；
 *   ④ 空态（worker / task 会话）只剩一句「这条会话没有可编辑人设」。
 * 底层聊天不卸载只挂浮层，滚动位置与输入内容天然保持。
 * 关闭三通道：Esc（输入法豁免）/ X / 点遮罩；关闭动画播完再卸载（照 popTimers 模式）。 */

const DRAWER_MS = 250;
/* 二级页 / 快捷设置抽屉的页状态：拆成多模块后由四处读写，收进一个对象（ESM 导入的绑定不能赋值）。
   字段沿用原变量名的后半段：csPage → cs.page。 */
const cs = {
  page: "home", timer: 0,
  catalog: null, policy: null, target: null,
  detail: null, providers: null,
};

/* 注入上下文（2026-12-08 A 版）：与设置 → 上下文页的「默认开销」同源。
 * 只缓存到本次抽屉关闭；target 一换就作废，旧请求按 seq 丢弃。 */
const csCtx = {
  target: null,
  status: "idle", // idle | loading | ready | error
  data: null,
  error: "",
  seq: 0,
  timer: 0,
  openGroup: "", // 本次渲染展开的组；重渲染（详情晚到 / 现算段回填）后仍保持
  preview: { target: null, status: "idle", data: null, error: "", seq: 0 },
};

/* 单段正文截断上限：提示词可能有几万字，抽屉只负责“让人看见注入了什么”，
 * 全文去上下文页；工具 schema 不在这里展示。 */
const CS_CTX_TEXT_MAX = 4000;

/* 分组顺序与 key 归属。28 个默认段都有去处；未知 key 不列（服务端加段时再补这里）。 */
const CS_CTX_GROUPS = [
  { key: "persona", title: "人设正文", keys: ["partner_soul", "persona"] },
  { key: "tone", title: "口吻 / 里子 / 处境", keys: ["partner_voice", "partner_values", "partner_scenario"] },
  {
    key: "contract",
    title: "岗位契约",
    keys: [
      "partner_contract_scope",
      "partner_contract_decision",
      "partner_contract_acceptance",
      "partner_contract_report",
    ],
  },
  {
    key: "discipline",
    title: "纪律",
    keys: [
      "verification_iron_law",
      "clarify_contract",
      "partner_verification",
      "partner_ruling",
      "partner_work_silence",
      "partner_grounding",
      "partner_artifact_handoff",
      "partner_brief_card",
      "partner_attention",
      "partner_owner_data",
    ],
  },
  { key: "goal", title: "当前目标", keys: ["partner_goal"] },
  { key: "profile", title: "偏好", keys: ["user_profile"], tag: "全局" },
  { key: "skills", title: "技能索引", keys: ["partner_skill_index"], includeBuiltin: true, tag: "执事自带 + 内置" },
  {
    key: "runtime",
    title: "运行环境",
    keys: ["injection_guard", "partner_boundary", "current_project", "delegate_executor"],
  },
  { key: "live", title: "现算段", keys: ["partner_learning", "partner_proactivity"], live: true, tag: "展开时现拉" },
];

function csNum(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString("zh-CN") : "0";
}

/** 抽屉里的 role：总管 chief，执事 partner:<id>（与 /agent/context-defaults 的 role 参数同口径）。 */
function csContextRole(target) {
  const id = String(target || "").replace(/^partner:/, "");
  return id === "chief" ? "chief" : `partner:${id}`;
}

function drawerOpen() {
  return Boolean(el.chatSettingsDrawer) && !el.chatSettingsDrawer.hidden &&
    !el.chatSettingsDrawer.classList.contains("pop-closing");
}

function openDrawer() {
  const drawer = el.chatSettingsDrawer;
  const overlay = el.chatSettingsOverlay;
  if (!drawer || !overlay) return;
  clearTimeout(cs.timer);
  drawer.classList.remove("pop-closing");
  overlay.classList.remove("pop-closing");
  drawer.hidden = false;
  overlay.hidden = false;
  el.chatSettingsBtn.setAttribute("aria-expanded", "true");
  if (noMotion.matches) return;
  // 先摘 class 并强制重排，连续开关时动画才会重放（同 openPopover）
  drawer.classList.remove("pop-open");
  overlay.classList.remove("pop-open");
  void drawer.offsetWidth;
  drawer.classList.add("pop-open");
  overlay.classList.add("pop-open");
}

function closeDrawer() {
  const drawer = el.chatSettingsDrawer;
  const overlay = el.chatSettingsOverlay;
  if (!drawer || drawer.hidden) return;
  el.chatSettingsBtn.setAttribute("aria-expanded", "false");
  clearTimeout(cs.timer);
  const finish = () => {
    drawer.hidden = true;
    overlay.hidden = true;
    drawer.classList.remove("pop-open", "pop-closing");
    overlay.classList.remove("pop-open", "pop-closing");
    cs.page = "home";
    // 缓存只到本次抽屉关闭：下次打开重新拉，不把上一次的注入内容带过去。
    csResetContext();
  };
  if (noMotion.matches) {
    finish();
    return;
  }
  drawer.classList.remove("pop-open");
  overlay.classList.remove("pop-open");
  void drawer.offsetWidth;
  drawer.classList.add("pop-closing");
  overlay.classList.add("pop-closing");
  cs.timer = setTimeout(finish, DRAWER_MS);
}

function closeChatSettings() {
  closeDrawer();
}

/**
 * 打开抽屉并落在指定页（2026-11-09 从 toggleChatSettings 抽出）。
 * 目标与页面都由调用方给：常规入口传 csResolveTarget() / home。
 * 2026-11-14：档案页已撤，旧的 records/archives 页面名会落到 home；人设改走设置二级页。
 */
async function openDrawerAt(target, page) {
  el.chatSettingsBtn.disabled = true;
  try {
    cs.target = target;
    cs.page = page;
    cs.detail = null;
    renderCsPage();
    openDrawer();
    // 人设详情顺带拉；回来若还停在首页就重渲染补上（注入上下文由首页自己按需拉）
    void refreshCsDetail();
  } finally {
    el.chatSettingsBtn.disabled = false;
  }
}

async function toggleChatSettings() {
  if (drawerOpen()) {
    closeChatSettings();
    return;
  }
  await openDrawerAt(csResolveTarget(), "home");
}

/**
 * 当前角色的详情（SOUL / 版本 / 候选链）。模型目录与供应商投影都不含这些，
 * 而「人设」和「备选模型」都要用，所以打开抽屉时拉一次、保存后再拉。
 */
async function refreshCsDetail({ after } = {}) {
  if (!cs.target) return;
  try {
    const response = await request(`/api/v1/partners/${encodeURIComponent(cs.target)}`, { cache: "no-store" });
    if (!response.ok) return;
    const data = await response.json().catch(() => ({}));
    if (!data?.ok) return;
    cs.detail = data;
    // 花名册里的头像 / 名字可能比详情旧，就手同步一份（侧栏也用这份缓存）
    const cached = state.partners.find((item) => item.id === cs.target);
    if (cached && data.partner) Object.assign(cached, data.partner);
    // 只在首页重渲染补副文本；人设页不整体重画——用户可能已经进去在打字了，
    // 详情恰好晚到会把草稿整个换掉。人设页确实在等数据时，走 after 回调自己重画一次。
    if (drawerOpen() && cs.page === "home") renderCsPage();
    after?.();
  } catch {
    /* 拉不到就维持现有副文本，不拦抽屉 */
  }
}

/** 供应商全量投影：备选链每项要 keyEnv，模型目录（/agent/model）里没有这个字段 */
async function csLoadProviders() {
  if (cs.providers) return cs.providers;
  try {
    const response = await request("/api/v1/agent/providers", { cache: "no-store" });
    if (!response.ok) return null;
    const data = await response.json().catch(() => ({}));
    cs.providers = Array.isArray(data.providers) ? data.providers : [];
    return cs.providers;
  } catch {
    return null;
  }
}

/** 执事详情里的候选链（详情没拉到时回落到空，避免副文本报错） */
function partnerModelChain() {
  const chain = cs.detail && Array.isArray(cs.detail.modelChain) ? cs.detail.modelChain : [];
  return chain;
}

async function refreshCsPolicy() {
  try {
    const response = await request("/api/v1/agent/policy", { cache: "no-store" });
    if (response.ok) cs.policy = await response.json();
  } catch {
    /* 拉不到就维持现有值，不拦抽屉 */
  }
}

function csSvg(paths) {
  const span = document.createElement("span");
  span.innerHTML =
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ` +
    `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  return span;
}

function csHead(title, { back = false } = {}) {
  const head = document.createElement("div");
  head.className = "cs-head";
  if (back) {
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "cs-icon-btn";
    backBtn.setAttribute("aria-label", "返回");
    backBtn.append(csSvg(CS_ICONS.back));
    backBtn.addEventListener("click", () => {
      cs.page = "home";
      renderCsPage();
    });
    head.append(backBtn);
  }
  const titleNode = document.createElement("div");
  titleNode.className = "cs-head-title";
  titleNode.textContent = title;
  head.append(titleNode);
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "cs-icon-btn";
  closeBtn.setAttribute("aria-label", "关闭");
  closeBtn.append(csSvg(CS_ICONS.x));
  closeBtn.addEventListener("click", () => closeChatSettings());
  head.append(closeBtn);
  return head;
}

/** 抽屉页面壳：换页只换内容，壳不卸载（抽屉开着时底层聊天与滚动不受影响） */
function renderCsPage() {
  const drawer = el.chatSettingsDrawer;
  if (!drawer) return;
  const body = drawer.querySelector(".cs-body");
  const keepScroll = body ? body.scrollTop : 0;
  // 2026-12-08：模型 / 权限 / 档案二级页全部退役；任何入口都落首页（人设编辑在设置页）。
  cs.page = "home";
  renderCsHome();
  const next = drawer.querySelector(".cs-body");
  if (next) next.scrollTop = keepScroll;
}

/** 卡片容器：一组成设置行，行间 1px 分割（视觉与设置页同语言，只是收在 448px 里） */
function csCard(label) {
  const card = document.createElement("div");
  card.className = "cs-card";
  if (label) {
    const head = document.createElement("div");
    head.className = "cs-card-label";
    head.textContent = label;
    card.append(head);
  }
  return card;
}

/**
 * 当前这条对话归谁：决定首页「人设」改的是哪个角色。
 *  - `partner-<id>`：执事主会话 → 该执事；
 *  - `partner-<id>-group-<gid>`：群成员轮次 → 该成员（群设置另有入口）；
 *  - chief：总管。总管就是主对话的身份——侧栏统一批之后「主会话」不再单独存在；
 *  - worker：普通助手会话，**没有角色可改**（它的人格是服务端的 WORKER_PERSONA，
 *    不是某个执事也不是总管）→ 返回 null，界面不摆人设入口，避免「改了总管、
 *    却以为改的是当前这个助手」这种谎报。
 */
function csResolveTarget() {
  // canonical / side / group 都解析到真正 partnerId（group 保持现状：还是该成员）。
  const parsed = parsePartnerExternalId(state.conversationId);
  if (parsed) return parsed.partnerId || null;
  // 任务会话（2026-12-08）不是总管：id 前缀先判，别等 chatKind 回读前把总管头像
  // 在任务页顶栏闪一下。
  if (String(state.conversationId || "").startsWith("task-")) return null;
  // 身份以服务端回读的 chatKind 为准（缺字段的旧会话按 chief，保住老数据）。
  return state.chatKind === "worker" || state.chatKind === "task" ? null : "chief";
}

/* ── 注入上下文（2026-12-08 A 版）────────────────────────────
 * 数据来自 GET /api/v1/agent/context-defaults?role=…，与真实装配同源：
 * 模块关掉时文件还在、但注入是 0 字，所以不能去读 CONTRACT.md 拼。
 * 工具定义（1.8–2.5 万字）与记忆召回原文不展示；偏好是全局一份，标「全局」。
 * 分组默认全收起，一次只展开一组；.cs-body 是唯一滚动容器，不做嵌套滚动。 */

function csResetContext() {
  clearTimeout(csCtx.timer);
  csCtx.timer = 0;
  csCtx.seq += 1;
  csCtx.preview.seq += 1;
  csCtx.target = null;
  csCtx.status = "idle";
  csCtx.data = null;
  csCtx.error = "";
  csCtx.openGroup = "";
  csCtx.preview = { target: null, status: "idle", data: null, error: "", seq: csCtx.preview.seq };
}

/** 28 个默认段 + 单独的 skills 块；服务端没回的已知 key 也补 0 字槽位（只用于空段计数）。 */
function csContextSections() {
  const data = csCtx.status === "ready" && csCtx.target === cs.target ? csCtx.data : null;
  const map = new Map();
  for (const section of data?.system?.sections || []) {
    const key = String(section.key || "");
    if (!key) continue;
    const text = String(section.text || "");
    map.set(key, {
      key,
      label: String(section.label || key),
      chars: Number.isFinite(Number(section.chars)) ? Number(section.chars) : text.length,
      text,
      empty: section.empty === true || !text.trim(),
    });
  }
  const skillText = String(data?.skills?.text || "");
  map.set("skills", {
    key: "skills",
    label: "内置技能索引",
    chars: Number.isFinite(Number(data?.skills?.chars)) ? Number(data.skills.chars) : skillText.length,
    text: skillText,
    empty: !skillText.trim(),
  });
  for (const group of CS_CTX_GROUPS) {
    for (const key of group.keys) {
      if (!map.has(key)) map.set(key, { key, label: key, chars: 0, text: "", empty: true });
    }
  }
  return map;
}

/** 「现算段」里在办 / 履历两行：只有 injection-preview 回来后才存在。 */
function csPreviewSections() {
  const preview = csCtx.preview;
  if (!cs.target || cs.target === "chief" || preview.target !== cs.target || preview.status !== "ready" || !preview.data) {
    return [];
  }
  const rows = [];
  for (const [key, label] of [
    ["currentWork", "当前在办"],
    ["workHistory", "工作履历"],
  ]) {
    const text = String(preview.data[key] || "");
    if (!text.trim()) continue;
    rows.push({ key: `preview:${key}`, label, chars: text.length, text });
  }
  return rows;
}

/** 抽屉打开动画后拉一次；同一目标只拉一次，target 一换就作废旧请求。 */
function csEnsureContext() {
  const target = cs.target;
  if (!target) return;
  if (csCtx.target === target && csCtx.status !== "idle") return;
  if (csCtx.target !== target) csResetContext();
  csCtx.target = target;
  csCtx.status = "loading";
  csCtx.error = "";
  csCtx.data = null;
  const seq = ++csCtx.seq;
  clearTimeout(csCtx.timer);
  csCtx.timer = setTimeout(() => {
    csCtx.timer = 0;
    void csFetchContext(target, seq);
  }, noMotion.matches ? 0 : DRAWER_MS);
}

async function csFetchContext(target, seq) {
  try {
    const response = await request(
      `/api/v1/agent/context-defaults?role=${encodeURIComponent(csContextRole(target))}`,
      { cache: "no-store" },
    );
    if (seq !== csCtx.seq || cs.target !== target) return;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json().catch(() => null);
    if (seq !== csCtx.seq || cs.target !== target) return;
    if (!data || !data.system || !Array.isArray(data.system.sections)) throw new Error("bad_payload");
    csCtx.data = data;
    csCtx.status = "ready";
  } catch (error) {
    if (seq !== csCtx.seq || cs.target !== target) return;
    csCtx.status = "error";
    csCtx.error = error?.message === "forbidden" ? "无权查看注入内容" : "读不到注入内容";
  }
  if (drawerOpen() && cs.page === "home") renderCsPage();
}

function csRetryContext() {
  const target = cs.target;
  if (!target) return;
  csCtx.status = "loading";
  csCtx.error = "";
  csCtx.data = null;
  const seq = ++csCtx.seq;
  if (drawerOpen() && cs.page === "home") renderCsPage();
  void csFetchContext(target, seq);
}

/** 在办 / 履历：第一次展开「现算段」时才拉；本次抽屉内按目标缓存。 */
function csEnsurePreview() {
  if (!cs.target || cs.target === "chief") return;
  if (csCtx.preview.target !== cs.target) {
    csCtx.preview = { target: cs.target, status: "idle", data: null, error: "", seq: csCtx.preview.seq + 1 };
  }
  if (csCtx.preview.status === "loading" || csCtx.preview.status === "ready") return;
  const target = cs.target;
  csCtx.preview.status = "loading";
  csCtx.preview.error = "";
  const seq = ++csCtx.preview.seq;
  void (async () => {
    try {
      const response = await request(
        `/api/v1/partners/${encodeURIComponent(target)}/injection-preview`,
        { cache: "no-store" },
      );
      if (seq !== csCtx.preview.seq || cs.target !== target) return;
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.message || data.error || `HTTP ${response.status}`);
      if (seq !== csCtx.preview.seq || cs.target !== target) return;
      csCtx.preview.data = data;
      csCtx.preview.status = "ready";
    } catch (error) {
      if (seq !== csCtx.preview.seq || cs.target !== target) return;
      csCtx.preview.status = "error";
      csCtx.preview.error = error?.message === "forbidden" ? "无权查看在办与履历" : "读不到在办与履历";
    }
    if (drawerOpen() && cs.page === "home") renderCsPage();
  })();
}

function csRetryPreview() {
  if (!cs.target || cs.target === "chief") return;
  csCtx.preview.status = "idle";
  csCtx.preview.error = "";
  csEnsurePreview();
  if (drawerOpen() && cs.page === "home") renderCsPage();
}

function csContextLink() {
  const link = document.createElement("a");
  link.className = "cs-ctx-link";
  link.href = `#/settings/context?role=${encodeURIComponent(csContextRole(cs.target))}`;
  link.textContent = "去上下文页看全文";
  link.addEventListener("click", () => closeChatSettings());
  return link;
}

function csContextSectionNode(row) {
  const wrap = document.createElement("div");
  wrap.className = "cs-ctx-sec";
  const head = document.createElement("div");
  head.className = "cs-ctx-sec-head";
  const name = document.createElement("span");
  name.className = "cs-ctx-sec-name";
  name.textContent = row.label;
  const meta = document.createElement("span");
  meta.className = "cs-ctx-sec-meta";
  const chars = Number(row.chars) || row.text.length;
  meta.textContent = `${csNum(chars)} 字`;
  head.append(name, meta);
  wrap.append(head);

  const clipped = row.text.length > CS_CTX_TEXT_MAX;
  const pre = document.createElement("pre");
  pre.className = "ctx-text cs-ctx-text";
  // 提示词不是 markdown，也可能含类 HTML 标签：只用 textContent，不交给 renderMarkdown。
  pre.textContent = clipped ? row.text.slice(0, CS_CTX_TEXT_MAX) : row.text;
  wrap.append(pre);

  if (clipped) {
    const more = document.createElement("div");
    more.className = "cs-ctx-more";
    more.append(document.createTextNode(`只显示前 ${csNum(CS_CTX_TEXT_MAX)} 字 · 共 ${csNum(chars)} 字 · `));
    more.append(csContextLink());
    wrap.append(more);
  }
  return wrap;
}

/** 「现算段」的加载 / 失败 / 空态说明；成功时给一句「等你批的看不到」。 */
function csPreviewStatusNode() {
  if (!cs.target || cs.target === "chief") return null;
  let text = "";
  let retry = false;
  let error = false;
  if (csCtx.preview.status === "loading") text = "正在读取在办与履历…";
  else if (csCtx.preview.status === "error") {
    text = csCtx.preview.error || "读不到在办与履历";
    retry = true;
    error = true;
  } else if (csCtx.preview.status === "ready") {
    text = csPreviewSections().length
      ? "「等你批的」按会话算，预览里看不到。"
      : "当前没有在办或履历。";
  } else {
    text = "展开时读取在办与履历。";
  }
  const note = document.createElement("div");
  note.className = `cs-ctx-note${error ? " is-error" : ""}`;
  note.textContent = text;
  if (retry) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cs-ctx-retry";
    button.textContent = "重试";
    button.addEventListener("click", csRetryPreview);
    note.append(" ");
    note.append(button);
  }
  return note;
}

function csContextGroupNode(group, contextRows, previewRows) {
  const rows = group.live ? [...previewRows, ...contextRows] : contextRows;
  let metaText = "";
  if (group.live) {
    const loading = csCtx.preview.status === "loading";
    const failed = csCtx.preview.status === "error";
    if (loading) metaText = contextRows.length ? `${contextRows.length} 段 · 读取中…` : "读取中…";
    else if (failed) metaText = "读不到";
    else if (csCtx.preview.status !== "ready") {
      metaText = contextRows.length ? `${contextRows.length} 段 · 展开时现拉` : "展开时现拉";
    }
  }
  if (!metaText) {
    const chars = rows.reduce((sum, row) => sum + (Number(row.chars) || row.text.length), 0);
    metaText = `${rows.length} 段 · ${csNum(chars)} 字`;
  }

  const wrap = document.createElement("div");
  wrap.className = "cs-ctx-group";
  const head = document.createElement("button");
  head.type = "button";
  head.className = "cs-ctx-head";
  head.dataset.ctxGroup = group.key;
  const open = csCtx.openGroup === group.key;
  head.setAttribute("aria-expanded", String(open));

  const name = document.createElement("span");
  name.className = "cs-ctx-name";
  name.textContent = group.title;
  head.append(name);
  if (group.tag) {
    const tag = document.createElement("span");
    tag.className = "cs-ctx-tag";
    tag.textContent = group.tag;
    head.append(tag);
  }
  const meta = document.createElement("span");
  meta.className = "cs-ctx-meta";
  meta.textContent = metaText;
  const chevron = document.createElement("span");
  chevron.className = "cs-row-chevron cs-ctx-chev";
  chevron.append(csSvg(CS_ICONS.chevron));
  head.append(meta, chevron);

  const panel = document.createElement("div");
  panel.className = "cs-ctx-panel";
  panel.hidden = !open;

  head.addEventListener("click", () => {
    const nextOpen = head.getAttribute("aria-expanded") !== "true";
    const parent = wrap.parentElement;
    if (parent) {
      for (const other of parent.children) {
        if (other === wrap) continue;
        other.classList.remove("is-open");
        const otherHead = other.querySelector(".cs-ctx-head");
        const otherPanel = other.querySelector(".cs-ctx-panel");
        if (otherHead) otherHead.setAttribute("aria-expanded", "false");
        if (otherPanel) otherPanel.hidden = true;
      }
    }
    head.setAttribute("aria-expanded", String(nextOpen));
    panel.hidden = !nextOpen;
    wrap.classList.toggle("is-open", nextOpen);
    csCtx.openGroup = nextOpen ? group.key : "";
    if (nextOpen && group.live) {
      csEnsurePreview();
      renderCsPage();
    }
  });

  if (group.live) {
    const status = csPreviewStatusNode();
    if (status) panel.append(status);
  }
  for (const row of rows) panel.append(csContextSectionNode(row));
  wrap.append(head, panel);
  return wrap;
}

function csContextSummaryNode() {
  const wrap = document.createElement("div");
  wrap.className = "cs-ctx-summary";
  const row = document.createElement("div");
  row.className = "cs-ctx-summary-row";
  const line = document.createElement("div");
  line.className = "cs-ctx-summary-line";
  const note = document.createElement("div");
  note.className = "cs-ctx-summary-note";

  if (csCtx.status === "ready" && csCtx.target === cs.target) {
    const map = csContextSections();
    let count = 0;
    let chars = 0;
    let empty = 0;
    for (const item of map.values()) {
      if (item.empty) {
        empty += 1;
        continue;
      }
      count += 1;
      chars += Number(item.chars) || item.text.length;
    }
    line.textContent = `注入上下文 · ${count} 段 / ${csNum(chars)} 字（不含工具定义与记忆召回）`;
    note.textContent = empty ? `另有 ${empty} 个空 / 未启用段` : "";
  } else if (csCtx.status === "error") {
    line.textContent = `注入上下文 · ${csCtx.error || "读不到注入内容"}`;
    note.textContent = "不含工具定义与记忆召回";
  } else {
    line.textContent = "注入上下文 · 读取中…";
    note.textContent = "不含工具定义与记忆召回";
  }
  row.append(line);
  if (csCtx.status === "error") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cs-ctx-retry";
    button.textContent = "重试";
    button.addEventListener("click", csRetryContext);
    row.append(button);
  }
  wrap.append(row);
  if (note.textContent) wrap.append(note);
  return wrap;
}

function csContextBlock() {
  const block = document.createElement("div");
  block.className = "cs-ctx";
  block.append(csContextSummaryNode());
  if (csCtx.status !== "ready") return block;

  const map = csContextSections();
  const groups = [];
  for (const group of CS_CTX_GROUPS) {
    const contextRows = group.keys.map((key) => map.get(key)).filter((row) => row && !row.empty);
    if (group.includeBuiltin) {
      const builtin = map.get("skills");
      if (builtin && !builtin.empty) contextRows.push(builtin);
    }
    const previewRows = group.live ? csPreviewSections() : [];
    const rows = group.live ? [...previewRows, ...contextRows] : contextRows;
    // 空组不列；「现算段」对执事例外——在办/履历要展开时才现拉，先留入口。
    if (!rows.length && !(group.live && cs.target !== "chief")) continue;
    groups.push({ group, contextRows, previewRows });
  }
  if (!groups.length) {
    const note = document.createElement("div");
    note.className = "cs-ctx-note";
    note.textContent = "没有可展示的注入段。";
    block.append(note);
    return block;
  }
  const box = document.createElement("div");
  box.className = "cs-ctx-groups";
  for (const item of groups) box.append(csContextGroupNode(item.group, item.contextRows, item.previewRows));
  block.append(box);
  return block;
}

/**
 * 首页顶部身份块：卡内第一行（头像 + 名字 + chevron），整块进「人设」。
 * 2026-12-08 A 版：从独立卡片改成单卡卡头，不再在卡外再套一层边框。
 */
function csIdentityNode(partner) {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "cs-identity";
  node.title = "去编辑这个人（头像 / 名字 / 正文）";
  node.setAttribute("role", "link");

  const avatar = document.createElement("span");
  avatar.className = "pt-avatar";
  const name = String(partner?.name || "").trim() || "总管";
  paintAvatar(avatar, partner?.avatar || null, name);
  node.append(avatar);

  const main = document.createElement("span");
  main.className = "cs-identity-main";
  const nameNode = document.createElement("span");
  nameNode.className = "cs-identity-name";
  nameNode.textContent = name;
  main.append(nameNode);
  const sub = document.createElement("span");
  sub.className = "cs-identity-sub";
  // 快照退役（2026-11-15）：不再展示版本号
  sub.textContent = "去编辑这个人";
  main.append(sub);
  node.append(main);

  const chevron = document.createElement("span");
  chevron.className = "cs-row-chevron";
  chevron.append(csSvg(CS_ICONS.chevron));
  node.append(chevron);

  node.addEventListener("click", () => {
    const target = cs.target;
    if (!target) return;
    closeChatSettings();
    location.hash = `#/settings/partners/${encodeURIComponent(target)}`;
  });
  return node;
}

function renderCsHome() {
  const drawer = el.chatSettingsDrawer;
  if (!drawer) return;
  drawer.replaceChildren(csHead("对话设置"));
  const body = document.createElement("div");
  body.className = "cs-body";
  body.dataset.cards = ""; // 卡片化排版（群设置共用骨架，不吃这一套）

  // A 版单卡：身份在卡头，注入上下文在下；空态只剩一句说明。
  const card = csCard();
  if (!cs.target) {
    const empty = document.createElement("p");
    empty.className = "cs-empty-note";
    empty.textContent = "这条会话没有可编辑人设";
    card.append(empty);
  } else {
    // 先把加载状态定下来，摘要才不会显示上一个目标的残影。
    csEnsureContext();
    if (csCtx.openGroup === "live") csEnsurePreview();
    const partner = state.partners.find((item) => item.id === cs.target) || null;
    card.append(csIdentityNode(partner), csContextBlock());
  }
  body.append(card);
  drawer.append(body);
}

export { DRAWER_MS, closeChatSettings, closeDrawer, cs, csCard, csHead, csIdentityNode, csLoadProviders, csResolveTarget, csSvg, drawerOpen, openDrawer, openDrawerAt, partnerModelChain, refreshCsDetail, refreshCsPolicy, renderCsHome, renderCsPage, toggleChatSettings };
