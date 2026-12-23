/**
 * 二级页 · 派活工人（进程外 / 进程内同页，2026-12-17 对齐总管与执事 B 版骨架）
 *
 * 版式与 partner-profile 的 B 版同一条：返回 → pf-hero（头像 / 名字 / 运行时标签 /
 * 在线状态）→ 左分组清单（顶部两档 segmented + 可折叠分组）+ 右 pane → 底部保存条。
 * 左栏按注入分类拆成三组（系统提示词 / 工具定义 / 不进上下文），
 * 九段注入直接进左栏，选中哪段右栏就地改哪段。两档在同一页切换，不复制第二份页面逻辑，
 * 也不整页刷新：
 *   人设正文  → GET/PUT /api/v1/agent/worker-persona?runtime=pool|host（各存各的文件）
 *   其它 8 段 → GET/PUT /api/v1/agent/worker-context?runtime=pool|host（覆盖或代码默认）
 *   工具      → GET/PUT /api/v1/agent/worker-tools?runtime=pool|host（四件勾选 + 发消息开关）
 *   同步      → 进程外 → 进程内，人设与工具；覆盖后不能撤销
 *   执行器    → GET /api/v1/agent/executor 只供头像与在线状态；模型 / 权限 / 执行器不单列
 * 同步按钮（2026-12-05 双运行时 §七）：恒为 pool → host。先读源（失败不动目标），
 * 确认后两次 PUT（人设、工具）；覆盖后不能撤销。
 *
 * 草稿按档位存在内存里：切换只换视图，未保存的人设与注入段草稿跟着档位留着；
 * 底部保存条与离开守卫（2026-12-18 对齐总管/执事）：保存 / 撤销作用于所有有未保存改动的
 * 运行档（PW_RUNTIMES 顺序），离开拦截走 setRouteGuard + beforeunload，三选一弹层
 * （取消保留草稿 / 不保存退出 / 保存并退出）。注入段 PUT 一次提交所有脏段；清空或等于
 * 代码默认的段提交 null。头像、工具开关（含发消息）仍是即时保存（沿用旧行为），各自写
 * profiles[runtime] / 本档工具文件。同步若目标档有未保存草稿会先在确认弹层里警告覆盖。
 * 注入段读不到时（含 404）只在该 runtime 的段编辑 pane 显示重试，不影响人设 / 工具 / 同步。
 *
 * 入口 #/settings/partners/pool 与 #/settings/partners/host（旧 #/settings/partners/worker
 * 由 settings-router 改写到 pool）。页内切换用 history.replaceState 更新 hash，不触发
 * hashchange；currentSettingsPage 仍把 partners/* 认成「注入」分区。
 */

import { swapFade, swapFadeLoad } from "./content-swap.js";
import { el } from "./dom.js";
import { chevDownSvg, chevSvg } from "./icons.js";
import { esc } from "./markdown.js";
import { request } from "./net.js";
import { applyRoute, currentPartnerProfileId, setRouteGuard } from "./route.js";
import { mountSegmented, syncSegmented, switchMarkup, setSwitchChecked } from "./settings-atoms.js";
import { closeModal, openConfirm, openModal, toast } from "./ui-atoms.js";
import { paintAvatar } from "./avatar.js";
import { openAvatarPanel } from "./partner-editor.js";
import { state } from "./state.js";

const PW_PERSONA = "/api/v1/agent/worker-persona";
const PW_WORKER_CONTEXT = "/api/v1/agent/worker-context";
const PW_TOOLS = "/api/v1/agent/worker-tools";
const PW_EXECUTOR = "/api/v1/agent/executor";
const PW_CHEV_DOWN = chevDownSvg("pw-ava-chev-svg");
const PW_BACK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>`;
// 同步恒为池 → 宿主内（2026-12-05 方案 §七）：两页按钮方向不同，源和目标只有一个。
const PW_SYNC_SOURCE = "pool";
const PW_SYNC_TARGET = "host";
const PW_RUNTIMES = ["pool", "host"];

/* 当前工人页的未保存守卫（2026-12-18）：给 route.js 与 beforeunload 共用。
   页面重新渲染 / 路由放行 / 无脏后清空，避免和总管/执事页的守卫互相残留。 */
let activeWorkerGuard = null;
let pwLeavePromptOpen = false;

window.addEventListener("beforeunload", (event) => {
  if (!activeWorkerGuard?.isDirty()) return;
  event.preventDefault();
  event.returnValue = "";
});
const PW_SECTION_KEYS = [
  "worker_rules",
  "injection_guard",
  "verification_iron_law",
  "task",
  "project_memory",
  "upstream",
  "project_agents",
  "delivery_contract",
  "boundary",
];
const PW_PANES = ["persona", ...PW_SECTION_KEYS, "tools", "sync"];

const PW_PANE_TITLES = {
  persona: "人设正文",
  worker_rules: "工人纪律",
  injection_guard: "注入防线",
  verification_iron_law: "验证铁律",
  task: "任务与完成标准",
  project_memory: "项目记忆",
  upstream: "前置任务结果",
  project_agents: "项目约定（AGENTS.md）",
  delivery_contract: "交付契约",
  boundary: "工作边界",
  tools: "工具",
  sync: "同步",
};

const PW_NAV_GROUPS = [
  {
    key: "system",
    label: "系统提示词",
    panes: [
      "persona",
      "worker_rules",
      "injection_guard",
      "verification_iron_law",
      "delivery_contract",
      "boundary",
      "task",
      "project_memory",
      "upstream",
      "project_agents",
    ],
  },
  { key: "tools", label: "工具定义", panes: ["tools"] },
  { key: "outside", label: "不进上下文", panes: ["sync"] },
];

/** runtime → 页面文案 / 端点参数 / 上下文角色。池保持旧路径不带 query。 */
function pwCopy(runtime) {
  const isHost = runtime === "host";
  return {
    runtime,
    name: isHost ? "进程内" : "进程外",
    short: isHost ? "内" : "外",
    title: "派活工人",
    badge: isHost ? "进程内运行时" : "进程外运行时",
    syncLabel: isHost ? "从进程外同步" : "同步到进程内",
    syncTip: isHost
      ? "把进程外工人当前的人设与工具覆盖到进程内；覆盖后不能撤销"
      : "把进程外工人当前的人设与工具覆盖到进程内；进程内启用后下一单生效",
  };
}

/** 池保持旧端点（不带 query），host 才附加 runtime。 */
function pwApi(path, runtime) {
  return runtime === "host" ? `${path}?runtime=host` : path;
}

function pwIsSectionPane(pane) {
  return PW_SECTION_KEYS.includes(pane);
}

function pwRuntimeState() {
  return {
    personaLoaded: false,
    loadError: "",
    saved: "",
    draft: "",
    editable: true,
    toolsLoaded: false,
    toolsLoading: false,
    toolsError: "",
    catalog: [],
    disabled: [],
    escalate: true,
    escalateLoaded: false,
    mcpServers: [],
    sectionsLoaded: false,
    sectionsLoading: false,
    sectionsError: "",
    sectionsEditable: true,
    sectionOverrides: {},
    sectionDefaults: {},
    sectionDrafts: {},
    sectionEnabled: {},
    sectionTogglePending: new Set(),
    avatar: "",
    avatarEnabled: true,
  };
}

function pwHasOwn(object, key) {
  return Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
}

function pwSectionDraft(st, key) {
  if (pwHasOwn(st.sectionDrafts, key)) return String(st.sectionDrafts[key] ?? "");
  if (pwHasOwn(st.sectionOverrides, key)) return String(st.sectionOverrides[key] ?? "");
  return "";
}

function pwSectionDefault(st, key) {
  return pwHasOwn(st.sectionDefaults, key) ? String(st.sectionDefaults[key] ?? "") : "";
}

function pwSectionEnabled(st, key) {
  return st.sectionEnabled?.[key] !== false;
}

function pwDisabledSectionKeys(st) {
  return PW_SECTION_KEYS.filter((key) => st.sectionEnabled?.[key] === false);
}

function pwDirtySectionKeys(st) {
  if (!st.sectionsLoaded) return [];
  return Object.keys(st.sectionOverrides || {}).filter((key) => {
    return pwSectionDraft(st, key) !== String(st.sectionOverrides[key] ?? "");
  });
}

function pwIsDirty(st) {
  if (st.draft !== st.saved) return true;
  return pwDirtySectionKeys(st).length > 0;
}

function pwCanSave(st) {
  if (st.editable !== false && st.draft !== st.saved) return true;
  if (st.sectionsEditable !== false && pwDirtySectionKeys(st).length > 0) return true;
  return false;
}

/** 把接口返回的 sections 摊成各 runtime 的基线 / 默认 / 草稿。
 *  submitted 是本次 PUT 的脏段快照：保存期间用户又改了别的字，那些草稿要保留。 */
function pwApplyWorkerContextState(st, body, submitted = null) {
  const list = Array.isArray(body?.sections) ? body.sections : null;
  if (!list) throw new Error("响应不完整");
  const previousOverrides = st.sectionOverrides || {};
  const previousDrafts = st.sectionDrafts || {};
  const overrides = {};
  const defaults = {};
  const drafts = {};
  const enabled = {};
  for (const item of list) {
    const key = String(item?.key ?? "");
    if (!key) continue;
    const text = String(item?.text ?? "");
    const defaultText = String(item?.defaultText ?? "");
    overrides[key] = text;
    defaults[key] = defaultText;
    enabled[key] = item?.enabled !== false;

    let draft = text;
    if (submitted) {
      const current = pwHasOwn(previousDrafts, key)
        ? String(previousDrafts[key] ?? "")
        : pwHasOwn(previousOverrides, key)
          ? String(previousOverrides[key] ?? "")
          : text;
      if (pwHasOwn(submitted, key)) {
        if (current !== String(submitted[key] ?? "")) draft = current;
      } else {
        const oldBaseline = pwHasOwn(previousOverrides, key) ? String(previousOverrides[key] ?? "") : text;
        if (current !== oldBaseline) draft = current;
      }
    }
    drafts[key] = draft;
  }
  st.sectionOverrides = overrides;
  st.sectionDefaults = defaults;
  st.sectionDrafts = drafts;
  st.sectionEnabled = enabled;
  st.sectionsEditable = body.editable !== false;
  st.sectionsLoaded = true;
  st.sectionsError = "";
}

/** 部分更新（只改 disabled）的响应：只回填启用状态与可编辑性，
 *  不碰 sectionOverrides / sectionDefaults / sectionDrafts，避免冲掉未保存草稿。 */
function pwApplyWorkerContextEnabled(st, body) {
  const list = Array.isArray(body?.sections) ? body.sections : null;
  if (list && list.length) {
    const enabled = {};
    for (const item of list) {
      const key = String(item?.key ?? "");
      if (!key) continue;
      enabled[key] = item?.enabled !== false;
    }
    st.sectionEnabled = enabled;
    if (pwHasOwn(body, "editable")) st.sectionsEditable = body.editable !== false;
    st.sectionsLoaded = true;
    st.sectionsError = "";
  }
}

function pwStatusOf(view, runtime) {
  const ex = view.executorView;
  if (view.executorError) return { cls: "idle", text: "执行器信息读不到", short: "未知" };
  if (!view.executorLoaded) return { cls: "idle", text: "在线状态读取中…", short: "读取中" };
  if (ex?.enabled === false) return { cls: "idle", text: "派活未开启", short: "未开启" };
  const hostKind = (ex?.kinds || []).find((item) => item && item.id === "host");
  if (runtime === "host" && hostKind && hostKind.selectable === false) {
    return { cls: "idle", text: "进程内未启用 · 可先改配置", short: "未启用" };
  }
  if (ex?.employee === runtime) return { cls: "ok", text: "在线 · 待命接单", short: "待命" };
  return { cls: "warn", text: "在线 · 新单暂不落本档", short: "待命" };
}

/* ── 页面骨架 ─────────────────────────────────────────────── */

function pwNavMarkup(activePane) {
  return PW_NAV_GROUPS.map((group) => `
    <div class="pf-nav-group">
      <button class="pf-nav-grp" type="button" data-pw-group="${group.key}" aria-expanded="true">
        ${chevSvg("pf-nav-chev chev")}<span>${esc(group.label)}</span>
      </button>
      <div class="pf-nav-body"><div class="pf-nav-inner">
        ${group.panes.map((pane) => `
          <div class="pf-nav-row${pane === activePane ? " is-cur" : ""}" role="button" tabindex="0" data-pw-pane="${pane}">
            <span class="pf-nav-name">${esc(PW_PANE_TITLES[pane])}</span>
            ${pwIsSectionPane(pane)
              ? switchMarkup(true, {
                  label: `${PW_PANE_TITLES[pane]}开关`,
                  attrs: `data-pw-toggle="${pane}" disabled`,
                })
              : ""}
          </div>`).join("")}
      </div></div>
    </div>`).join("");
}

function pwMarkup(view) {
  const copy = pwCopy(view.active);
  return `
  <div class="pf pw-page" data-runtime="${view.active}">
    <button class="pf-back" type="button" id="pw-back">${PW_BACK}<span>总管与执事</span></button>

    <header class="pf-hero">
      <div class="pf-ava-wrap">
        <button class="pf-ava pw-ava avatar-edit" type="button" id="pw-avatar"
                aria-label="更换${esc(copy.title)}的头像"
                data-tip="点头像换图：预设或本地图片"></button>
        <span class="pf-ava-chev" aria-hidden="true">${PW_CHEV_DOWN}</span>
      </div>
      <div class="pf-hero-main">
        <h1 class="pf-title">${esc(copy.title)}</h1>
        <div class="pf-meta">
          <span class="status-dot idle" id="pw-status-dot" aria-hidden="true"></span>
          <span id="pw-status-text">读取中…</span>
          <span class="pf-tag" id="pw-badge">${esc(copy.badge)}</span>
        </div>
      </div>
    </header>

    <div class="pf-b-grid">
      <aside class="pf-nav">
        <div class="segmented slide pw-runtime-seg" role="radiogroup" aria-label="运行时">
          <button type="button" data-pw-runtime="pool" aria-checked="${view.active === "pool"}">进程外</button>
          <button type="button" data-pw-runtime="host" aria-checked="${view.active === "host"}">进程内</button>
        </div>
        <div class="pf-nav-list" id="pw-nav-list">${pwNavMarkup(view.pane)}</div>
      </aside>
      <div class="pf-pane">
        <div class="pf-pane-head">
          <h2 class="pf-pane-title" id="pw-pane-title">${esc(PW_PANE_TITLES[view.pane])}</h2>
        </div>
        <div class="pf-pane-body" id="pw-pane"></div>
      </div>
    </div>

    <div class="pf-savebar pw-savebar" id="pw-savebar" hidden>
      <div class="pf-savebar-row">
        <div class="pf-state" id="pw-bar-state"><i aria-hidden="true"></i><span>没有改动</span></div>
        <button class="ghost" type="button" id="pw-reset" disabled>撤销</button>
        <button class="ghost" type="button" id="pw-sync" data-pw-sync
                data-tip="${esc(copy.syncTip)}">${esc(copy.syncLabel)}</button>
        <button class="btn-primary" type="button" id="pw-save" disabled>保存</button>
      </div>
    </div>
  </div>`;
}

/* ── 右栏各 pane ──────────────────────────────────────────── */

function pwPersonaMarkup(view, runtime) {
  const copy = pwCopy(runtime);
  const st = view.runtimes[runtime];
  const readOnly = st.editable === false;
  return `
  <div class="pw-section-form">
    <div class="pf-soul-head"><span class="pf-block-title">正文</span></div>
    <textarea class="pf-soul pw-soul" id="pw-text" spellcheck="false"
              aria-label="${esc(copy.name)}派活工人人设正文"
              ${readOnly ? "readonly" : ""}>${esc(st.draft)}</textarea>
  </div>`;
}

function pwSectionMarkup(view, runtime, key) {
  const st = view.runtimes[runtime];
  if (st.sectionsError) {
    return `<div class="pw-empty">读不到注入段：${esc(st.sectionsError)}
      <button class="pw-mini" type="button" data-pw-retry-context>重试</button></div>`;
  }
  if (!st.sectionsLoaded) {
    return `<div class="pw-empty">读取中…</div>`;
  }
  if (!pwHasOwn(st.sectionOverrides, key)) {
    return `<div class="pw-empty">这一档没有这段注入。</div>`;
  }
  const readOnly = st.sectionsEditable === false;
  return `
  <div class="pw-section-form">
    <textarea class="pf-soul pw-soul" id="pw-section-text" spellcheck="false"
              aria-label="${esc(PW_PANE_TITLES[key] || key)}"
              ${readOnly ? "readonly" : ""}>${esc(pwSectionDraft(st, key))}</textarea>
  </div>`;
}

function pwToolsMarkup(view, runtime) {
  const st = view.runtimes[runtime];
  let body;
  if (st.toolsError) {
    body = `<div class="pw-empty">读不到工具配置：${esc(st.toolsError)}
      <button class="pw-mini" type="button" data-pw-retry-tools>重试</button></div>`;
  } else if (!st.toolsLoaded) {
    body = `<div class="pw-empty">读取中…</div>`;
  } else {
    const empty = st.catalog.length ? "" : `<div class="pw-empty">没有可配置的工具。</div>`;
    const rows = st.catalog.map((item) => {
      const on = !st.disabled.includes(item.name);
      return `<div class="pf-row pw-tool-row">
        <span class="pf-row-label" data-tip="${esc(item.note || item.label)}">${esc(item.label)}</span>
        <span class="pw-tail">${switchMarkup(on, { label: `${item.label}开关` })}</span>
      </div>`;
    }).join("");
    body = `${empty}${rows}
      <div class="pf-row pw-escalate-row">
        <span class="pf-row-label">发消息</span>
        <span class="pw-tail">${switchMarkup(st.escalate !== false, { label: "发消息开关" })}</span>
      </div>
      ${
        st.mcpServers.length
          ? `<div class="pf-row pw-mcp-row">
        <span class="pf-row-label">联网工具（MCP）</span>
        <span class="pw-tail">${st.mcpServers
          .map((id) => `<span class="pw-mcp-chip">${esc(id)}</span>`)
          .join(" ")}</span>
      </div>`
          : ""
      }
      <p class="pf-hint pw-escalate-warn" id="pw-escalate-warn"${st.escalate === false ? "" : " hidden"}>已关闭：工人中途不能发消息（reply / escalate），只能收尾用 REPORT 汇报</p>`;
  }
  return `<div class="pw-tool-list" id="pw-tool-rows">${body}</div>`;
}

function pwSyncMarkup(view, runtime) {
  const copy = pwCopy(runtime);
  return `
  <div class="pw-sync-list">
    <div class="pf-row">
      <span class="pf-row-label">方向</span>
      <span class="pw-tail">进程外 <span class="pw-arrow">→</span> 进程内</span>
    </div>
    <div class="pf-row">
      <div class="pw-main">
        <span class="pf-row-label">内容</span>
        <span class="pw-sub">人设正文 + 工具勾选</span>
      </div>
      <span class="pw-tail">不含头像 / 模型 / 权限</span>
    </div>
    <div class="pf-row">
      <span class="pf-row-label">生效</span>
      <span class="pw-tail">进程内启用后下一单生效</span>
    </div>
  </div>
  <div class="pw-sync-action">
    <button class="ghost" type="button" data-pw-sync data-tip="${esc(copy.syncTip)}">${esc(copy.syncLabel)}</button>
  </div>`;
}

function pwPaneMarkup(view, runtime) {
  if (pwIsSectionPane(view.pane)) return pwSectionMarkup(view, runtime, view.pane);
  switch (view.pane) {
    case "tools":
      return pwToolsMarkup(view, runtime);
    case "sync":
      return pwSyncMarkup(view, runtime);
    case "persona":
    default:
      return pwPersonaMarkup(view, runtime);
  }
}

/* ── 页面挂载 ─────────────────────────────────────────────── */

function pwMount(root, view) {
  const pageEl = root.querySelector(".pw-page");
  const alive = () => Boolean(pageEl && pageEl.isConnected && root.contains(pageEl));
  const $ = (selector) => root.querySelector(selector);
  const $$ = (selector) => [...root.querySelectorAll(selector)];
  const pwOwnHash = () => `#/settings/partners/${view.active}`;
  /** 有未保存改动的运行档（与底部条 / 守卫同口径）：已读过的档才计。 */
  const dirtyRuntimes = () =>
    PW_RUNTIMES.filter((runtime) => {
      const rt = view.runtimes[runtime];
      return (rt.personaLoaded || rt.sectionsLoaded) && pwIsDirty(rt);
    });
  const anyDirty = () => dirtyRuntimes().length > 0;

  const autoGrow = (text) => {
    if (!text) return;
    text.style.height = "auto";
    text.style.height = `${Math.max(282, Math.min(text.scrollHeight + 2, 560))}px`;
  };

  const paintCurrentAvatar = () => {
    const button = $("#pw-avatar");
    if (!button) return;
    const st = view.runtimes[view.active];
    const enabled = st.avatarEnabled !== false;
    paintAvatar(button, enabled ? st.avatar || null : null, pwCopy(view.active).short);
    button.disabled = !enabled;
    if (enabled) {
      button.classList.add("avatar-edit");
      button.dataset.tip = "点头像换图：预设或本地图片";
    } else {
      button.classList.remove("avatar-edit");
      button.removeAttribute("data-tip");
    }
  };

  const refreshChrome = () => {
    const copy = pwCopy(view.active);
    const st = view.runtimes[view.active];
    const status = pwStatusOf(view, view.active);
    if (pageEl) pageEl.dataset.runtime = view.active;
    const badge = $("#pw-badge");
    if (badge) badge.textContent = copy.badge;

    const dot = $("#pw-status-dot");
    if (dot) dot.className = `status-dot ${status.cls}`;
    const statusText = $("#pw-status-text");
    if (statusText) statusText.textContent = status.text;

    // 保存条只在任一档有未保存改动时出现；文案能看出是哪一档。
    const dirtyList = dirtyRuntimes();
    const dirty = dirtyList.length > 0;
    const dirtyText = !dirty
      ? "没有改动"
      : dirtyList.length === 2
        ? "两档都有未保存改动"
        : `${pwCopy(dirtyList[0]).name}有未保存改动`;
    const bar = $("#pw-savebar");
    if (bar) bar.hidden = !dirty;
    const barState = $("#pw-bar-state");
    if (barState) {
      barState.classList.toggle("is-dirty", dirty);
      const label = barState.querySelector("span");
      if (label) label.textContent = dirtyText;
    }

    for (const row of $$("[data-pw-pane]")) {
      row.classList.toggle("is-cur", row.dataset.pwPane === view.pane);
    }

    for (const button of $$("[data-pw-runtime]")) {
      const on = button.dataset.pwRuntime === view.active;
      button.setAttribute("aria-checked", on ? "true" : "false");
    }

    for (const sw of $$("[data-pw-toggle]")) {
      const key = sw.dataset.pwToggle;
      const enabled = pwSectionEnabled(st, key);
      const pending = st.sectionTogglePending.has(key);
      setSwitchChecked(sw, enabled);
      sw.disabled = pending || !st.sectionsLoaded || st.sectionsEditable === false;
      const row = sw.closest(".pf-nav-row");
      if (row) row.classList.toggle("is-off", !enabled);
    }

    const busy = view.saving || view.syncing;
    // 撤销 / 保存作用于所有有未保存改动的运行档（2026-12-18 统一保存条）。
    const canSaveAny = PW_RUNTIMES.some((runtime) => {
      const rt = view.runtimes[runtime];
      return (rt.personaLoaded || rt.sectionsLoaded) && pwCanSave(rt);
    });
    const reset = $("#pw-reset");
    const save = $("#pw-save");
    if (reset) reset.disabled = busy || !dirty;
    if (save) save.disabled = busy || !canSaveAny;
    for (const button of $$("[data-pw-sync]")) {
      button.textContent = view.syncing ? view.syncBusyLabel || "同步中…" : copy.syncLabel;
      button.disabled = busy || !st.editable;
      button.dataset.tip = copy.syncTip;
    }

    paintCurrentAvatar();
  };

  const wirePersonaPane = (pane, runtime) => {
    const st = view.runtimes[runtime];
    const text = pane.querySelector("#pw-text");
    if (text) {
      autoGrow(text);
      text.addEventListener("input", () => {
        st.draft = text.value;
        refreshChrome();
        autoGrow(text);
      });
    }
  };

  const wireToolsPane = (pane, runtime) => {
    const st = view.runtimes[runtime];
    pane.querySelector("[data-pw-retry-tools]")?.addEventListener("click", () => {
      void loadTools(runtime, true);
    });
    if (!st.toolsLoaded || st.toolsError) return;
    const escalateSw = pane.querySelector(".pw-escalate-row .switch");
    const escalateWarn = pane.querySelector("#pw-escalate-warn");
    const applyToolsPayload = (payload, fallbackDisabled, fallbackEscalate) => {
      st.disabled = Array.isArray(payload.disabled) ? [...payload.disabled] : fallbackDisabled;
      st.escalate = typeof payload.escalate === "boolean" ? payload.escalate : fallbackEscalate;
      st.mcpServers = Array.isArray(payload.mcpServers) ? [...payload.mcpServers] : st.mcpServers;
      st.escalateLoaded = true;
      if (escalateSw) setSwitchChecked(escalateSw, st.escalate);
      if (escalateWarn) escalateWarn.hidden = st.escalate !== false;
    };
    const rows = [...pane.querySelectorAll(".pw-tool-row")];
    st.catalog.forEach((item, index) => {
      const sw = rows[index]?.querySelector(".switch");
      if (!sw) return;
      sw.addEventListener("click", async () => {
        const turningOff = !st.disabled.includes(item.name);
        const next = turningOff
          ? [...st.disabled, item.name]
          : st.disabled.filter((name) => name !== item.name);
        sw.disabled = true;
        try {
          const payload = await pwPutJson(pwApi(PW_TOOLS, runtime), {
            disabled: next,
            escalate: st.escalate,
          });
          applyToolsPayload(payload, next, st.escalate);
          setSwitchChecked(sw, !st.disabled.includes(item.name));
          refreshChrome();
          const granted = Array.isArray(payload.granted) ? payload.granted : [];
          toast(
            granted.length
              ? "已保存，下一次派活生效"
              : `全关了：${pwCopy(runtime).name}工人下次派活没有任何工具`,
          );
        } catch (error) {
          if (error.message !== "forbidden") toast("没存成，稍后再试");
        } finally {
          sw.disabled = false;
        }
      });
    });
    escalateSw?.addEventListener("click", async () => {
      const next = !st.escalate;
      const disabledSnapshot = [...st.disabled];
      escalateSw.disabled = true;
      try {
        const payload = await pwPutJson(pwApi(PW_TOOLS, runtime), {
          disabled: disabledSnapshot,
          escalate: next,
        });
        applyToolsPayload(payload, disabledSnapshot, next);
        refreshChrome();
        toast(st.escalate ? "已开启发消息，下一次派活生效" : "已关闭发消息，下一次派活生效");
      } catch (error) {
        if (error.message !== "forbidden") toast("没存成，稍后再试");
      } finally {
        escalateSw.disabled = false;
      }
    });
  };

  const wireSectionPane = (pane, runtime, key) => {
    const st = view.runtimes[runtime];
    pane.querySelector("[data-pw-retry-context]")?.addEventListener("click", () => {
      void loadWorkerContext(runtime, true);
    });
    if (st.sectionsError || !st.sectionsLoaded) return;
    const text = pane.querySelector("#pw-section-text");
    if (text) {
      autoGrow(text);
      text.addEventListener("input", () => {
        st.sectionDrafts[key] = text.value;
        refreshChrome();
        autoGrow(text);
      });
    }
  };

  const toggleSectionEnabled = async (runtime, key, sw) => {
    const st = view.runtimes[runtime];
    if (!st.sectionsLoaded || st.sectionsEditable === false) return;
    if (st.sectionTogglePending.has(key)) return;
    const previous = pwSectionEnabled(st, key);
    st.sectionTogglePending.add(key);
    st.sectionEnabled[key] = !previous;
    sw.disabled = true;
    refreshChrome();
    try {
      const payload = await pwPutJson(pwApi(PW_WORKER_CONTEXT, runtime), {
        disabled: pwDisabledSectionKeys(st),
      });
      pwApplyWorkerContextEnabled(st, payload);
      refreshChrome();
      toast("已保存，下一单生效");
    } catch (error) {
      st.sectionEnabled[key] = previous;
      refreshChrome();
      if (error.message !== "forbidden") toast("没存成，稍后再试");
    } finally {
      st.sectionTogglePending.delete(key);
      refreshChrome();
    }
  };

  const renderPane = () => {
    const pane = $("#pw-pane");
    if (!pane) return;
    const title = $("#pw-pane-title");
    if (title) title.textContent = PW_PANE_TITLES[view.pane] || "";
    const runtime = view.active;
    pane.innerHTML = pwPaneMarkup(view, runtime);
    if (view.pane === "persona") wirePersonaPane(pane, runtime);
    if (pwIsSectionPane(view.pane)) wireSectionPane(pane, runtime, view.pane);
    if (view.pane === "tools") wireToolsPane(pane, runtime);
    if (view.pane === "sync") {
      for (const button of pane.querySelectorAll("[data-pw-sync]")) {
        button.addEventListener("click", () => void syncFromPool());
      }
    }
    refreshChrome();
  };

  const loadExecutor = async () => {
    if (view.executorLoaded || view.executorLoading) return;
    view.executorLoading = true;
    try {
      const response = await request(PW_EXECUTOR, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json().catch(() => null);
      if (!data) throw new Error("响应读不出来");
      view.executorView = data;
      view.executorLoaded = true;
      view.executorError = "";
      const avatarEnabled = data.avatarEnabled !== false;
      for (const runtime of PW_RUNTIMES) {
        const st = view.runtimes[runtime];
        st.avatarEnabled = avatarEnabled;
        st.avatar = avatarEnabled ? String(data.profiles?.[runtime]?.avatar || "") : "";
      }
    } catch (error) {
      if (error.message !== "forbidden") view.executorError = error.message;
    } finally {
      view.executorLoading = false;
    }
    if (!alive()) return;
    refreshChrome();
  };

  const loadTools = async (runtime, force = false) => {
    const st = view.runtimes[runtime];
    if (st.toolsLoading) return;
    if (st.toolsLoaded && !force) return;
    st.toolsLoading = true;
    if (force) st.toolsError = "";
    try {
      const data = await pwReadJson(pwApi(PW_TOOLS, runtime));
      st.catalog = Array.isArray(data.catalog) ? data.catalog : [];
      st.disabled = Array.isArray(data.disabled) ? [...data.disabled] : [];
      st.escalate = data.escalate !== false;
      st.mcpServers = Array.isArray(data.mcpServers) ? [...data.mcpServers] : [];
      st.escalateLoaded = true;
      st.toolsLoaded = true;
      st.toolsError = "";
    } catch (error) {
      if (error.message !== "forbidden") st.toolsError = error.message;
    } finally {
      st.toolsLoading = false;
    }
    if (!alive()) return;
    refreshChrome();
    if (view.active === runtime && view.pane === "tools") renderPane();
  };

  const loadWorkerContext = async (runtime, force = false) => {
    const st = view.runtimes[runtime];
    if (st.sectionsLoading) return;
    if (st.sectionsLoaded && !force) return;
    st.sectionsLoading = true;
    st.sectionsError = "";
    if (view.active === runtime && pwIsSectionPane(view.pane)) renderPane();
    try {
      const data = await pwReadJson(pwApi(PW_WORKER_CONTEXT, runtime));
      pwApplyWorkerContextState(st, data);
    } catch (error) {
      st.sectionsError = error.message === "forbidden" ? "无权查看" : error.message;
    } finally {
      st.sectionsLoading = false;
    }
    if (!alive()) return;
    refreshChrome();
    if (view.active === runtime && pwIsSectionPane(view.pane)) renderPane();
  };

  const saveAvatar = async (runtime, next) => {
    const avatarValue = typeof next === "string" && next ? next : null;
    try {
      const response = await request(PW_EXECUTOR, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profiles: { [runtime]: { avatar: avatarValue } } }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        toast(body.message || `头像没存成：HTTP ${response.status}`);
        return;
      }
      if (!alive()) return;
      const st = view.runtimes[runtime];
      st.avatar = avatarValue || "";
      if (view.executorView?.profiles?.[runtime]) {
        view.executorView.profiles[runtime].avatar = avatarValue || undefined;
      }
      if (view.active === runtime) paintCurrentAvatar();
      toast(avatarValue ? "头像已保存" : "已恢复首字头像");
    } catch (error) {
      if (error.message !== "forbidden") toast("头像没存成，稍后再试");
    }
  };

  /** 运行时切换的代际：连点只认最后一次，晚到的人设响应不盖掉用户后点的那一档。 */
  let runtimeSwapGen = 0;

  /** 胶囊当场指到某一档（内容随后在不可见时换）。 */
  const markRuntimeSeg = (runtime) => {
    for (const button of $$("[data-pw-runtime]")) {
      button.setAttribute("aria-checked", String(button.dataset.pwRuntime === runtime));
    }
    syncSegmented($(".pw-runtime-seg"));
  };

  /** 把当前右栏 textarea 的值抄回内存草稿：切 pane / 切档 / 保存前都要先做。 */
  const captureCurrentPaneDraft = () => {
    const st = view.runtimes[view.active];
    if (view.pane === "persona") {
      const text = $("#pw-text");
      if (text) st.draft = text.value;
      return;
    }
    if (pwIsSectionPane(view.pane)) {
      const text = $("#pw-section-text");
      if (text && st.sectionsLoaded && pwHasOwn(st.sectionOverrides, view.pane)) {
        st.sectionDrafts[view.pane] = text.value;
      }
    }
  };

  const switchRuntime = async (next, gen = runtimeSwapGen) => {
    if ((next !== "pool" && next !== "host") || next === view.active) return;
    captureCurrentPaneDraft();
    const target = view.runtimes[next];
    if (!target.personaLoaded) {
      try {
        const data = await pwReadJson(pwApi(PW_PERSONA, next));
        target.personaLoaded = true;
        target.loadError = "";
        target.saved = String(data.persona ?? "");
        target.draft = target.saved;
        target.editable = data.editable !== false;
      } catch (error) {
        if (error.message !== "forbidden") {
          toast(`读不到${pwCopy(next).name}工人人设：${error.message}`);
        }
        return;
      }
    }
    if (!alive()) return;
    if (gen !== runtimeSwapGen) return; // 等人设的这会儿用户又点了别的档
    captureCurrentPaneDraft();
    view.active = next;
    try {
      history.replaceState(null, "", `#/settings/partners/${next}`);
    } catch {
      /* 地址改不动也照常切换，页面本身不依赖 hash */
    }
    const loadContext = !target.sectionsLoaded && !target.sectionsLoading && !target.sectionsError;
    renderPane();
    if (loadContext) void loadWorkerContext(next);
    // 切档成功后重定位滑行胶囊（保留滑行动画）；输入时不重测。
    syncSegmented($(".pw-runtime-seg"));
  };

  /**
   * 进程外 ↔ 进程内 = 整页换一份（hero / 左栏清单 / 右栏 / 保存条都变）：顶行以下整块单入单出
   *（2026-12-14；胶囊切换的统一口径见 content-swap.js）。目标档的人设没读过时要等接口：
   * 最多等一会儿，超时先把胶囊拨回当前档并淡入原样，数据回来照常切。
   */
  const fadeRuntime = (next) => {
    if ((next !== "pool" && next !== "host") || next === view.active) return;
    const gen = ++runtimeSwapGen;
    markRuntimeSeg(next);
    const stillHere = () => gen === runtimeSwapGen && alive();
    return swapFadeLoad({
      content: [$(".pf-hero"), $(".pf-b-grid"), $("#pw-savebar")],
      load: async () => {
        await switchRuntime(next, gen);
        // 没切成（读不到目标档人设）：胶囊拨回当前档。
        if (stillHere() && view.active !== next) markRuntimeSeg(view.active);
      },
      loading: () => {
        if (stillHere() && view.active !== next) markRuntimeSeg(view.active);
      },
    });
  };

  const switchPane = (next) => {
    if (!PW_PANES.includes(next) || next === view.pane) return;
    // 左栏选中态当场换；右栏整块（标题 + 正文）单入单出（2026-12-14）：淡出 → 换 pane → 淡入。
    for (const row of $$("[data-pw-pane]")) {
      row.classList.toggle("is-cur", row.dataset.pwPane === next);
    }
    swapFade({
      content: $(".pf-pane"),
      swap: () => {
        captureCurrentPaneDraft();
        view.pane = next;
        renderPane();
      },
    });
  };

  /** 撤销所有档的草稿，并重画当前 pane（输入框 / 预览 / 按钮都回到已保存值）。 */
  const resetAllDrafts = () => {
    captureCurrentPaneDraft();
    for (const runtime of PW_RUNTIMES) {
      const st = view.runtimes[runtime];
      st.draft = st.saved;
      if (st.sectionsLoaded) {
        for (const key of Object.keys(st.sectionOverrides)) {
          st.sectionDrafts[key] = String(st.sectionOverrides[key] ?? "");
        }
      }
    }
    renderPane();
  };

  /**
   * 保存单档：函数内先捕获当前 pane 草稿；只提交脏人设 / 脏注入段。
   * `batch: true` 时由 saveAllDirty 统一持有 view.saving（连续保存两档只闪一次状态）。
   */
  const saveRuntime = async (runtime, { batch = false } = {}) => {
    if (!batch) {
      if (view.saving) return false;
      view.saving = true;
      refreshChrome();
    }
    try {
      if (runtime === view.active) captureCurrentPaneDraft();
      const st = view.runtimes[runtime];
      const personaDirty = st.draft !== st.saved;
      const personaCanSave = personaDirty && st.editable !== false;
      const dirtyKeys = pwDirtySectionKeys(st);
      const sectionKeys = st.sectionsEditable !== false ? dirtyKeys : [];
      if (!personaDirty && !dirtyKeys.length) return true;
      if (!personaCanSave && !sectionKeys.length) return true;

      const personaSubmitted = st.draft;
      const sectionSubmitted = {};
      for (const key of sectionKeys) sectionSubmitted[key] = pwSectionDraft(st, key);

      const activePersona = runtime === view.active && view.pane === "persona";
      const personaText = activePersona ? $("#pw-text") : null;
      try {
        if (personaCanSave) {
          const body = await pwPutJson(pwApi(PW_PERSONA, runtime), { persona: personaSubmitted });
          st.saved = String(body.persona ?? personaSubmitted);
          if (st.draft === personaSubmitted) st.draft = st.saved;
          if (personaText) {
            if (personaText.value === personaSubmitted) personaText.value = st.draft;
            autoGrow(personaText);
          }
        }
        if (sectionKeys.length) {
          const sectionsPayload = {};
          for (const key of sectionKeys) {
            const trimmed = String(sectionSubmitted[key] ?? "").trim();
            const defaultText = pwSectionDefault(st, key).trim();
            sectionsPayload[key] = trimmed === "" || trimmed === defaultText ? null : trimmed;
          }
          const body = await pwPutJson(pwApi(PW_WORKER_CONTEXT, runtime), { sections: sectionsPayload });
          pwApplyWorkerContextState(st, body, sectionSubmitted);
          if (runtime === view.active && pwIsSectionPane(view.pane)) {
            const text = $("#pw-section-text");
            const key = view.pane;
            if (text && pwHasOwn(sectionSubmitted, key) && text.value === sectionSubmitted[key]) {
              text.value = pwSectionDraft(st, key);
              autoGrow(text);
            }
          }
        }
      } catch (error) {
        if (error.message !== "forbidden") toast(`保存失败：${error.message}`);
        return false;
      }
      return true;
    } finally {
      if (!batch) {
        view.saving = false;
        refreshChrome();
      }
    }
  };

  /** 保存所有有未保存改动的运行档（PW_RUNTIMES 顺序，pool 后 host）；任一失败即停，其余草稿保留。 */
  const saveAllDirty = async () => {
    if (view.saving) return { ok: false, saved: false };
    captureCurrentPaneDraft();
    const targets = dirtyRuntimes();
    if (!targets.length) return { ok: true, saved: false };
    view.saving = true;
    refreshChrome();
    let savedAny = false;
    try {
      for (const runtime of targets) {
        const ok = await saveRuntime(runtime, { batch: true });
        if (!ok) return { ok: false, saved: savedAny };
        savedAny = true;
      }
      return { ok: true, saved: savedAny };
    } catch (error) {
      if (error?.message !== "forbidden") {
        toast(`保存失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return { ok: false, saved: savedAny };
    } finally {
      view.saving = false;
      refreshChrome();
    }
  };

  const syncFromPool = async () => {
    if (view.syncing || view.saving) return;
    const copy = pwCopy(view.active);
    view.syncing = true;
    view.syncBusyLabel = "读取中…";
    refreshChrome();
    let sourcePersona;
    let sourceTools;
    try {
      sourcePersona = await pwReadJson(pwApi(PW_PERSONA, PW_SYNC_SOURCE));
      sourceTools = await pwReadJson(pwApi(PW_TOOLS, PW_SYNC_SOURCE));
    } catch (error) {
      view.syncing = false;
      view.syncBusyLabel = "";
      refreshChrome();
      if (error.message !== "forbidden") toast(`读不到进程外配置，未同步：${error.message}`);
      return;
    }
    if (!alive()) {
      view.syncing = false;
      return;
    }
    view.syncBusyLabel = "同步中…";
    refreshChrome();

    const personaChars = Number(sourcePersona.chars) || String(sourcePersona.persona ?? "").length;
    const toolCount = Array.isArray(sourceTools.granted) ? sourceTools.granted.length : 0;
    // 目标档若有未保存草稿：不能静默覆盖；确认弹层里明确警告人设草稿会丢。
    const hostDirty = dirtyRuntimes().includes(PW_SYNC_TARGET);
    const proceed = await openConfirm({
      title: copy.syncLabel,
      message: hostDirty
        ? "会用进程外工人当前的人设与工具覆盖进程内工人的配置；覆盖后不能撤销。进程内还有未保存的草稿，未保存的人设改动会被这次同步覆盖。"
        : "会用进程外工人当前的人设与工具覆盖进程内工人的配置；覆盖后不能撤销。",
      detail: `人设 ${personaChars} 字 · 工具 ${toolCount} 件${hostDirty ? " · 进程内未保存草稿会被覆盖" : ""}`,
      confirmText: "覆盖并同步",
      cancelText: "取消",
      danger: true,
    });
    if (!proceed) {
      view.syncing = false;
      view.syncBusyLabel = "";
      refreshChrome();
      return;
    }

    let personaBody;
    try {
      personaBody = await pwPutJson(pwApi(PW_PERSONA, PW_SYNC_TARGET), {
        persona: String(sourcePersona.persona ?? ""),
      });
    } catch (error) {
      view.syncing = false;
      view.syncBusyLabel = "";
      refreshChrome();
      if (error.message !== "forbidden") toast(`同步失败（人设），进程内未改：${error.message}`);
      return;
    }

    let toolsBody;
    try {
      toolsBody = await pwPutJson(pwApi(PW_TOOLS, PW_SYNC_TARGET), {
        disabled: Array.isArray(sourceTools.disabled) ? [...sourceTools.disabled] : [],
      });
    } catch (error) {
      view.syncing = false;
      view.syncBusyLabel = "";
      pwApplyHostPersona(view, sourcePersona, personaBody);
      refreshChrome();
      if (view.active === "host") renderPane();
      if (error.message !== "forbidden") toast(`人设已同步，工具没存成：${error.message}`);
      return;
    }

    view.syncing = false;
    view.syncBusyLabel = "";
    pwApplyHostPersona(view, sourcePersona, personaBody);
    const host = view.runtimes.host;
    host.catalog = Array.isArray(toolsBody.catalog) ? toolsBody.catalog : host.catalog;
    host.disabled = Array.isArray(toolsBody.disabled) ? [...toolsBody.disabled] : host.disabled;
    host.mcpServers = Array.isArray(toolsBody.mcpServers) ? [...toolsBody.mcpServers] : host.mcpServers;
    host.toolsLoaded = true;
    host.toolsError = "";
    refreshChrome();
    if (view.active === "host" && (view.pane === "persona" || view.pane === "tools")) {
      renderPane();
    }
    toast(
      view.active === "host"
        ? "已从进程外同步，下一单生效"
        : "已同步到进程内；进程内运行时启用后下一单生效",
    );
  };

  /**
   * 离开确认（2026-12-18；对齐 partner pfPromptLeave）：取消保留草稿并写回本页 hash、
   * 不保存退出丢全部草稿后放行、保存并退出保存全部脏档（失败留下并提示）。
   * #pw-back 与路由守卫共用这一套弹层。
   */
  const promptLeave = () => {
    if (pwLeavePromptOpen) return;
    pwLeavePromptOpen = true;
    const ownHash = pwOwnHash();
    const dirtyCount = dirtyRuntimes().length;
    let decided = false;
    openModal(
      "还没保存",
      (body) => {
        body.innerHTML = `
          <p class="modal-desc">这个页面还有 ${dirtyCount} 档改动没保存。是否保存并退出？</p>
          <p class="modal-hint" id="pw-leave-hint"></p>
          <div class="modal-actions">
            <button class="ghost" type="button" data-pw-leave-cancel>取消</button>
            <button class="ghost" type="button" data-pw-leave-discard>不保存退出</button>
            <button class="modal-primary" type="button" data-pw-leave-save>保存并退出</button>
          </div>`;
        const hint = body.querySelector("#pw-leave-hint");
        const cancel = body.querySelector("[data-pw-leave-cancel]");
        const discardBtn = body.querySelector("[data-pw-leave-discard]");
        const saveBtn = body.querySelector("[data-pw-leave-save]");
        cancel?.addEventListener("click", () => {
          decided = true;
          closeModal();
          state.selfNavHash = "";
          if (location.hash !== ownHash) history.replaceState(null, "", ownHash);
        });
        discardBtn?.addEventListener("click", () => {
          decided = true;
          resetAllDrafts();
          closeModal();
          applyRoute();
        });
        saveBtn?.addEventListener("click", async () => {
          if (saveBtn.disabled) return;
          saveBtn.disabled = true;
          discardBtn.disabled = true;
          cancel.disabled = true;
          if (hint) {
            hint.textContent = "保存中…";
            hint.classList.remove("is-error");
          }
          const result = await saveAllDirty();
          if (!result.ok) {
            if (hint) {
              hint.textContent = "没存成，先别退出；改一下再试。";
              hint.classList.add("is-error");
            }
            saveBtn.disabled = false;
            discardBtn.disabled = false;
            cancel.disabled = false;
            return;
          }
          decided = true;
          closeModal();
          applyRoute();
        });
      },
      {
        onClose: () => {
          pwLeavePromptOpen = false;
          if (!decided && location.hash !== ownHash) {
            state.selfNavHash = "";
            history.replaceState(null, "", ownHash);
          }
        },
      },
    );
  };

  const collapsedGroups = new Set();
  for (const head of $$("[data-pw-group]")) {
    head.addEventListener("click", () => {
      // 就地切 class 做高度过渡：不重画左栏，行一直留在 DOM 里。
      const key = head.dataset.pwGroup;
      const group = head.closest(".pf-nav-group");
      const wrap = group?.querySelector(".pf-nav-body");
      const open = head.getAttribute("aria-expanded") === "true";
      if (open) collapsedGroups.add(key);
      else collapsedGroups.delete(key);
      head.setAttribute("aria-expanded", String(!open));
      wrap?.classList.toggle("is-collapsed", open);
      if (wrap) wrap.inert = open;
    });
  }
  // 返回列表也交给路由守卫：脏稿时统一弹「取消 / 不保存退出 / 保存并退出」。
  $("#pw-back")?.addEventListener("click", () => {
    if (location.hash === "#/settings/partners") return;
    location.hash = "#/settings/partners";
  });
  for (const button of $$("[data-pw-runtime]")) {
    button.addEventListener("click", () => void fadeRuntime(button.dataset.pwRuntime));
  }
  for (const row of $$("[data-pw-pane]")) {
    row.addEventListener("click", () => switchPane(row.dataset.pwPane));
    row.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      switchPane(row.dataset.pwPane);
    });
  }
  for (const sw of $$("[data-pw-toggle]")) {
    const key = sw.dataset.pwToggle;
    sw.addEventListener("click", (event) => {
      event.stopPropagation();
      void toggleSectionEnabled(view.active, key, sw);
    });
    sw.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") event.stopPropagation();
    });
  }
  $("#pw-reset")?.addEventListener("click", resetAllDrafts);
  $("#pw-save")?.addEventListener("click", async () => {
    const result = await saveAllDirty();
    if (result.ok && result.saved) toast("已保存，下一单生效");
  });
  $("#pw-sync")?.addEventListener("click", () => void syncFromPool());
  $("#pw-avatar")?.addEventListener("click", () => {
    const st = view.runtimes[view.active];
    if (st.avatarEnabled === false) return;
    openAvatarPanel({
      anchor: $("#pw-avatar"),
      current: st.avatar || "",
      onPick: (next) => void saveAvatar(view.active, next),
    });
  });

  // 路由守卫（2026-12-18）：侧栏切页 / 浏览器后退 / 改 hash 都先经过这里；
  // 有未保存改动就弹三选一，放行或无脏后清掉页面守卫。
  activeWorkerGuard = { isDirty: anyDirty };
  setRouteGuard(() => {
    if (!anyDirty()) {
      activeWorkerGuard = null;
      return true;
    }
    // 同页重渲染（地址已是本页）：不弹离开提示，也别重渲染把草稿冲掉。
    if (location.hash === pwOwnHash()) return false;
    promptLeave();
    return false;
  });

  refreshChrome();
  renderPane();
  mountSegmented($(".pw-runtime-seg"));
  void loadExecutor();
  for (const runtime of PW_RUNTIMES) {
    void loadTools(runtime);
    void loadWorkerContext(runtime);
  }
}

/* ── 两档共享的小工具 ─────────────────────────────────────── */

function pwApplyHostPersona(view, sourcePersona, personaBody) {
  const host = view.runtimes.host;
  host.personaLoaded = true;
  host.loadError = "";
  host.saved = String(personaBody?.persona ?? sourcePersona.persona ?? "");
  host.draft = host.saved;
}

/* ── 页面入口 ─────────────────────────────────────────────── */

async function renderPoolWorkerPage(runtime = "pool") {
  const active = runtime === "host" ? "host" : "pool";
  const root = el.settingsInner;
  if (!root) return;
  // 新页渲染：旧工人页守卫作废（真正有草稿的离开会被守卫先拦下，不会走到这里）。
  activeWorkerGuard = null;
  root.classList.add("is-partner-profile", "is-worker-profile");
  root.innerHTML = `<div class="pf pw-page"><p class="set-hint">读取中…</p></div>`;

  const results = await Promise.all(
    PW_RUNTIMES.map(async (rt) => {
      try {
        return { rt, data: await pwReadJson(pwApi(PW_PERSONA, rt)) };
      } catch (error) {
        return { rt, error };
      }
    }),
  );
  if (currentPartnerProfileId() !== active) return;
  const activeResult = results.find((item) => item.rt === active);
  if (!activeResult?.data) {
    const error = activeResult?.error;
    if (error?.message === "forbidden") return;
    pwRenderError(root, error?.message || "HTTP 500", active);
    return;
  }

  const view = {
    active,
    pane: "persona",
    saving: false,
    syncing: false,
    syncBusyLabel: "",
    executorLoaded: false,
    executorLoading: false,
    executorError: "",
    executorView: null,
    runtimes: {
      pool: pwRuntimeState(),
      host: pwRuntimeState(),
    },
  };
  for (const result of results) {
    const st = view.runtimes[result.rt];
    if (result.data) {
      st.personaLoaded = true;
      st.saved = String(result.data.persona ?? "");
      st.draft = st.saved;
      st.editable = result.data.editable !== false;
    } else {
      st.loadError = result.error?.message || "读取失败";
    }
  }

  root.innerHTML = pwMarkup(view);
  pwMount(root, view);
}

function pwRenderError(root, message, runtime) {
  activeWorkerGuard = null;
  const copy = pwCopy(runtime);
  root.innerHTML = `<div class="pf pw-page">
    <button class="pf-back" type="button" id="pw-back">${PW_BACK}<span>总管与执事</span></button>
    <p class="set-hint is-error">读不到${esc(copy.name)}工人人设：${esc(message)}</p>
    <button class="ghost" type="button" id="pw-retry">重试</button>
  </div>`;
  root.querySelector("#pw-back")?.addEventListener("click", () => {
    location.hash = "#/settings/partners";
  });
  root.querySelector("#pw-retry")?.addEventListener("click", () => void renderPoolWorkerPage(runtime));
}

/** GET 并校验 ok:true；失败抛 message。 */
async function pwReadJson(url) {
  const response = await request(url, { cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok !== true) {
    throw new Error(body.message || body.error || `HTTP ${response.status}`);
  }
  return body;
}

/** PUT 并校验 ok:true。 */
async function pwPutJson(url, payload) {
  const response = await request(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok !== true) {
    throw new Error(body.message || body.error || `HTTP ${response.status}`);
  }
  return body;
}

export { renderPoolWorkerPage };
