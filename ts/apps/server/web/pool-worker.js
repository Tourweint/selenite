/**
 * 二级页 · 派活工人（进程外 / 进程内同页，2026-12-09 A 版）
 *
 * 版式照已选对比稿 A：返回 + 两档 segmented → hero（头像 / 名字 / 运行时徽标 /
 * 在线状态 / 改动计数）→ 左 nav + 右 pane → 底部保存条。两档在同一页切换，
 * 不复制第二份页面逻辑，也不整页刷新：
 *   人设正文  → GET/PUT /api/v1/agent/worker-persona?runtime=pool|host（各存各的文件，可改）
 *   工具      → GET/PUT /api/v1/agent/worker-tools?runtime=pool|host（四件勾选；上报恒开）
 *   模型/权限 → 只读，来自 GET /api/v1/agent/executor 的 profiles.pool / profiles.host；
 *              改去「派活 → 执行器」
 *   上下文    → 只读，来自 GET /api/v1/agent/context-defaults?role=dispatch-worker[-host]
 * 同步按钮（2026-12-05 双运行时 §七）：恒为 pool → host。先读源（失败不动目标），
 * 确认后两次 PUT（人设、工具）；覆盖后不能撤销。
 *
 * 草稿按档位存在内存里：切换只换视图，未保存的人设正文跟着档位留着；保存只写当前档。
 * 头像、工具开关仍是即时保存（沿用旧行为），各自写 profiles[runtime] / 本档工具文件。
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
import { currentPartnerProfileId } from "./route.js";
import { mountSegmented, syncSegmented, switchMarkup, setSwitchChecked } from "./settings-atoms.js";
import { toast, openConfirm } from "./ui-atoms.js";
import { paintAvatar } from "./avatar.js";
import { openAvatarPanel } from "./partner-editor.js";

const PW_PERSONA = "/api/v1/agent/worker-persona";
const PW_TOOLS = "/api/v1/agent/worker-tools";
const PW_EXECUTOR = "/api/v1/agent/executor";
const PW_CONTEXT = "/api/v1/agent/context-defaults";
const PW_CHEV = chevSvg("chev pw-chev");
const PW_CHEV_DOWN = chevDownSvg("pw-ava-chev-svg");
const PW_BACK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>`;
const PW_EXECUTOR_HASH = "#/settings/agent";
// 同步恒为池 → 宿主内（2026-12-05 方案 §七）：两页按钮方向不同，源和目标只有一个。
const PW_SYNC_SOURCE = "pool";
const PW_SYNC_TARGET = "host";
const PW_RUNTIMES = ["pool", "host"];
const PW_PANES = ["identity", "persona", "tools", "executor", "sync"];

const PW_PANE_TITLES = {
  identity: "身份",
  persona: "人设正文",
  tools: "工具",
  executor: "执行器",
  sync: "同步",
};

/** runtime → 页面文案 / 端点参数 / 上下文角色。池保持旧路径不带 query。 */
function pwCopy(runtime) {
  const isHost = runtime === "host";
  return {
    runtime,
    profileId: isHost ? "host" : "pool",
    name: isHost ? "进程内" : "进程外",
    short: isHost ? "内" : "外",
    title: "派活工人",
    badge: isHost ? "进程内运行时" : "进程外运行时",
    contextRole: isHost ? "dispatch-worker-host" : "dispatch-worker",
    fileName: isHost ? "worker-persona-host.md" : "worker-persona.md",
    fileNameTip: isHost
      ? "默认落点 .data/worker-persona-host.md；可用 WORKER_PERSONA_HOST_PATH 覆盖"
      : "默认落点 .data/worker-persona.md；可用 WORKER_PERSONA_PATH 覆盖",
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

function pwContextApi(runtime) {
  const role = pwCopy(runtime).contextRole;
  return `${PW_CONTEXT}?role=${encodeURIComponent(role)}`;
}

function pwContextHash(runtime) {
  return `#/settings/context?role=${encodeURIComponent(pwCopy(runtime).contextRole)}`;
}

function pwLockIcon() {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`;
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
    sectionsLoaded: false,
    sectionsLoading: false,
    sectionsError: "",
    sections: [],
    sectionTools: 0,
    avatar: "",
    avatarEnabled: true,
  };
}

function pwIsDirty(st) {
  return st.draft !== st.saved;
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

function pwContextSummary(st) {
  if (st.sectionsError) return "读不到上下文";
  if (!st.sectionsLoaded) return "读取中…";
  return `${st.sections.length} 段 · 工具 ${st.sectionTools} 件`;
}

function pwModelLabel(view, runtime) {
  const profile = view.executorView?.profiles?.[runtime] || {};
  return String(profile.model ?? "").trim() || "跟随默认模型";
}

/** 这一档自己的执行器名（pool / host 是内置运行时，不是「默认派给谁」）。 */
function pwRuntimeKindLabel(view, runtime) {
  const kind = (view.executorView?.kinds || []).find((item) => item && item.id === runtime);
  return kind?.label || `${pwCopy(runtime).name}运行时`;
}

/* ── 页面骨架 ─────────────────────────────────────────────── */

function pwMarkup(view) {
  const copy = pwCopy(view.active);
  const nav = PW_PANES.map((pane) => `
    <button class="pw-nav-item${pane === view.pane ? " is-on" : ""}" type="button" data-pw-pane="${pane}">
      <span>${PW_PANE_TITLES[pane]}</span>
    </button>`).join("");

  return `
  <div class="pf pw-page" data-runtime="${view.active}">
    <div class="pw-topline">
      <button class="pf-back" type="button" id="pw-back">${PW_BACK}<span>总管与执事</span></button>
      <div class="segmented slide pw-runtime-seg" role="radiogroup" aria-label="运行时">
        <button type="button" data-pw-runtime="pool" aria-checked="${view.active === "pool"}">进程外</button>
        <button type="button" data-pw-runtime="host" aria-checked="${view.active === "host"}">进程内</button>
      </div>
    </div>

    <header class="pw-hero">
      <div class="pf-ava-wrap">
        <button class="pf-ava pw-ava avatar-edit" type="button" id="pw-avatar"
                aria-label="更换${esc(copy.title)}的头像"
                data-tip="点头像换图：预设或本地图片"></button>
        <span class="pf-ava-chev" aria-hidden="true">${PW_CHEV_DOWN}</span>
      </div>
      <div class="pw-hero-main">
        <div class="pw-title-row">
          <h1 class="pf-title">${esc(copy.title)}</h1>
          <span class="pw-run-badge" id="pw-badge">${esc(copy.badge)}</span>
        </div>
      </div>
      <div class="pw-hero-side">
        <span class="pw-status-pill" id="pw-status">
          <span class="pw-dot idle" aria-hidden="true"></span><span>读取中…</span>
        </span>
        <span class="pf-state pw-hero-state" id="pw-hero-state">
          <i aria-hidden="true"></i><span>没有改动</span>
        </span>
      </div>
    </header>

    <div class="pw-grid">
      <aside class="pw-nav">
        <div class="pw-nav-list">${nav}</div>
      </aside>
      <section class="pw-pane" id="pw-pane"></section>
    </div>

    <div class="pf-savebar pw-savebar" id="pw-savebar" hidden>
      <div class="pf-state" id="pw-bar-state"><i aria-hidden="true"></i><span>没有改动</span></div>
      <button class="ghost" type="button" id="pw-reset" disabled>撤销</button>
      <button class="ghost" type="button" id="pw-default">恢复默认</button>
      <button class="ghost" type="button" id="pw-sync" data-pw-sync
              data-tip="${esc(copy.syncTip)}">${esc(copy.syncLabel)}</button>
      <button class="btn-primary" type="button" id="pw-save" disabled>保存</button>
    </div>
  </div>`;
}

/* ── 右栏五个 pane ───────────────────────────────────────── */

function pwPaneHead(title) {
  return `<div class="pw-pane-head">
    <h2 class="pw-pane-title">${esc(title)}</h2>
  </div>`;
}

function pwIdentityMarkup(view, runtime) {
  const copy = pwCopy(runtime);
  const status = pwStatusOf(view, runtime);
  const st = view.runtimes[runtime];
  return `
  ${pwPaneHead("身份")}
  <div class="pw-card">
    <div class="pw-rows">
      <div class="pw-row">
        <span class="pw-row-label">运行时</span>
        <span class="pw-row-tail">${esc(copy.name)}<span class="pf-tag">${esc(runtime)}</span><span class="pw-row-value">${esc(status.short)}</span></span>
      </div>
      <button class="pw-row pw-link" type="button" data-pw-go="agent">
        <span class="pw-row-label">模型</span>
        <span class="pw-row-tail"><span class="pw-row-value" id="pw-identity-model">${esc(pwModelLabel(view, runtime))}</span>${PW_CHEV}</span>
      </button>
      <div class="pw-row">
        <span class="pw-row-label" data-tip="权限由本机权限策略管，不在这里单独设">权限</span>
        <span class="pw-row-tail"><span class="pw-fixed">${pwLockIcon()}本机策略管</span></span>
      </div>
      <button class="pw-row pw-link" type="button" data-pw-go="agent">
        <span class="pw-row-label">执行器</span>
        <span class="pw-row-tail"><span class="pw-row-value" id="pw-identity-executor">${esc(pwRuntimeKindLabel(view, runtime))}</span>${PW_CHEV}</span>
      </button>
      <button class="pw-row pw-link" type="button" data-pw-go="context">
        <span class="pw-row-label">上下文</span>
        <span class="pw-row-tail"><span class="pw-row-value" id="pw-identity-context">${esc(pwContextSummary(st))}</span>${PW_CHEV}</span>
      </button>
    </div>
  </div>`;
}

function pwPersonaMarkup(view, runtime) {
  const copy = pwCopy(runtime);
  const st = view.runtimes[runtime];
  const readOnly = st.editable === false;
  return `
  ${pwPaneHead("人设正文")}
  <div class="pw-card pw-persona-card">
    <div class="pw-file-line">
      <span class="pw-file-name" data-tip="${esc(copy.fileNameTip)}">${esc(copy.fileName)}</span>
      <span class="pf-tag">人设文件</span>
      <span class="pw-file-spacer"></span>
      <button class="pw-mini" type="button" id="pw-pane-default"
              data-tip="清空正文草稿恢复默认；改完还要保存">恢复默认</button>
      <button class="pw-mini" type="button" id="pw-open-file"
              data-tip="用浏览器打开当前草稿（同名 .md）；不会改动服务端文件">打开文件</button>
    </div>
    <textarea class="pf-soul pw-soul" id="pw-text" spellcheck="false"
              aria-label="${esc(copy.name)}派活工人人设正文"
              ${readOnly ? "readonly" : ""}>${esc(st.draft)}</textarea>
    <p class="pf-hint" id="pw-hint">${readOnly ? "工人人设编辑已关闭（WORKER_PERSONA_EDIT=false）" : ""}</p>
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
  } else if (!st.catalog.length) {
    body = `<div class="pw-empty">没有可配置的工具。</div>`;
  } else {
    const rows = st.catalog.map((item) => {
      const on = !st.disabled.includes(item.name);
      return `<div class="pw-row pw-tool-row">
        <div class="pw-row-main">
          <span class="pw-row-label" data-tip="${esc(item.note || item.label)}">${esc(item.label)}</span>
        </div>
        <span class="pw-row-tail">${switchMarkup(on, { label: `${item.label}开关` })}</span>
      </div>`;
    }).join("");
    body = `${rows}
      <div class="pw-row pw-tool-row">
        <div class="pw-row-main">
          <span class="pw-row-label">上报</span>
        </div>
        <span class="pw-row-tail"><span class="pf-tag">恒开</span></span>
      </div>`;
  }
  return `
  ${pwPaneHead("工具")}
  <div class="pw-card">
    <div class="pw-rows" id="pw-tool-rows">${body}</div>
  </div>`;
}

function pwExecutorMarkup(view, runtime) {
  const st = view.runtimes[runtime];
  return `
  ${pwPaneHead("执行器")}
  <div class="pw-card">
    <div class="pw-rows">
      <button class="pw-row pw-link" type="button" data-pw-go="agent">
        <span class="pw-row-label">模型</span>
        <span class="pw-row-tail"><span class="pw-row-value" id="pw-exec-model">${esc(pwModelLabel(view, runtime))}</span>${PW_CHEV}</span>
      </button>
      <div class="pw-row">
        <div class="pw-row-main">
          <span class="pw-row-label" data-tip="权限由本机权限策略管，不在这里单独设">权限</span>
        </div>
        <span class="pw-row-tail"><span class="pw-fixed">${pwLockIcon()}本机策略管</span></span>
      </div>
      <button class="pw-row pw-link" type="button" data-pw-go="agent">
        <div class="pw-row-main">
          <span class="pw-row-label">执行器</span>
        </div>
        <span class="pw-row-tail"><span class="pw-row-value" id="pw-exec-kind">${esc(pwRuntimeKindLabel(view, runtime))}</span>${PW_CHEV}</span>
      </button>
      <button class="pw-row pw-link" type="button" data-pw-go="context">
        <div class="pw-row-main">
          <span class="pw-row-label">上下文</span>
        </div>
        <span class="pw-row-tail"><span class="pw-row-value" id="pw-exec-context">${esc(pwContextSummary(st))}</span>${PW_CHEV}</span>
      </button>
    </div>
  </div>`;
}

function pwSyncMarkup(view, runtime) {
  const copy = pwCopy(runtime);
  return `
  ${pwPaneHead("同步")}
  <div class="pw-card">
    <div class="pw-rows">
      <div class="pw-row">
        <span class="pw-row-label">方向</span>
        <span class="pw-row-tail">进程外 <span class="pw-arrow">→</span> 进程内</span>
      </div>
      <div class="pw-row">
        <div class="pw-row-main">
          <span class="pw-row-label">内容</span>
          <span class="pw-row-sub">人设正文 + 四件工具的勾选</span>
        </div>
        <span class="pw-row-tail">不含头像 / 模型 / 权限</span>
      </div>
      <div class="pw-row">
        <span class="pw-row-label">生效</span>
        <span class="pw-row-tail">进程内启用后下一单生效</span>
      </div>
    </div>
  </div>
  <div class="pw-sync-action">
    <button class="ghost" type="button" data-pw-sync data-tip="${esc(copy.syncTip)}">${esc(copy.syncLabel)}</button>
  </div>`;
}

function pwPaneMarkup(view, runtime) {
  switch (view.pane) {
    case "identity":
      return pwIdentityMarkup(view, runtime);
    case "tools":
      return pwToolsMarkup(view, runtime);
    case "executor":
      return pwExecutorMarkup(view, runtime);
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

    const pill = $("#pw-status");
    if (pill) {
      const dot = pill.querySelector(".pw-dot");
      const label = pill.querySelector("span:last-child");
      if (dot) dot.className = `pw-dot ${status.cls}`;
      if (label) label.textContent = status.text;
    }

    // 2026-12-09：保存条只在任一一档有未保存改动时出现；文案要能看出是哪一档。
    const dirtyRuntimes = PW_RUNTIMES.filter(
      (runtime) => view.runtimes[runtime].personaLoaded && pwIsDirty(view.runtimes[runtime]),
    );
    const dirty = dirtyRuntimes.length > 0;
    const dirtyText = !dirty
      ? "没有改动"
      : dirtyRuntimes.length === 2
        ? "两档都有未保存改动"
        : `${pwCopy(dirtyRuntimes[0]).name}有未保存改动`;
    const heroState = $("#pw-hero-state");
    if (heroState) {
      heroState.classList.toggle("is-dirty", dirty);
      const label = heroState.querySelector("span");
      if (label) label.textContent = dirtyText;
    }
    const bar = $("#pw-savebar");
    if (bar) bar.hidden = !dirty;
    const barState = $("#pw-bar-state");
    if (barState) {
      barState.classList.toggle("is-dirty", dirty);
      const label = barState.querySelector("span");
      if (label) label.textContent = dirtyText;
    }

    for (const item of $$(".pw-nav-item")) {
      item.classList.toggle("is-on", item.dataset.pwPane === view.pane);
    }

    for (const button of $$("[data-pw-runtime]")) {
      const on = button.dataset.pwRuntime === view.active;
      button.setAttribute("aria-checked", on ? "true" : "false");
    }

    const busy = view.saving || view.syncing;
    // 按钮只作用于当前档：保存条按任一档 dirty 显示，但「保存 / 撤销」仍只认当前档。
    const currentDirty = pwIsDirty(st);
    const reset = $("#pw-reset");
    const restore = $("#pw-default");
    const paneRestore = $("#pw-pane-default");
    const save = $("#pw-save");
    if (reset) reset.disabled = busy || !currentDirty;
    if (restore) restore.disabled = busy || !st.editable;
    if (paneRestore) paneRestore.disabled = busy || !st.editable;
    if (save) save.disabled = busy || !currentDirty || !st.editable;
    for (const button of $$("[data-pw-sync]")) {
      button.textContent = view.syncing ? view.syncBusyLabel || "同步中…" : copy.syncLabel;
      button.disabled = busy || !st.editable;
      button.dataset.tip = copy.syncTip;
    }

    paintCurrentAvatar();
  };

  const wirePaneLinks = (pane) => {
    for (const button of pane.querySelectorAll("[data-pw-go]")) {
      button.addEventListener("click", () => {
        location.hash = button.dataset.pwGo === "context" ? pwContextHash(view.active) : PW_EXECUTOR_HASH;
      });
    }
  };

  const wirePersonaPane = (pane, runtime) => {
    const st = view.runtimes[runtime];
    const text = pane.querySelector("#pw-text");
    const hint = pane.querySelector("#pw-hint");
    const openFile = pane.querySelector("#pw-open-file");
    if (text) {
      autoGrow(text);
      text.addEventListener("input", () => {
        st.draft = text.value;
        if (hint) hint.textContent = "";
        refreshChrome();
        autoGrow(text);
      });
    }
    openFile?.addEventListener("click", () => {
      pwOpenDraftFile(text ? text.value : st.draft, pwCopy(runtime).fileName);
    });
    // 页头常驻「恢复默认」：保存条藏起来后仍要有入口，行为与条内 #pw-default 一致。
    pane.querySelector("#pw-pane-default")?.addEventListener("click", restoreDefault);
  };

  const wireToolsPane = (pane, runtime) => {
    const st = view.runtimes[runtime];
    pane.querySelector("[data-pw-retry-tools]")?.addEventListener("click", () => {
      void loadTools(runtime, true);
    });
    if (!st.toolsLoaded || st.toolsError) return;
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
          const payload = await pwPutJson(pwApi(PW_TOOLS, runtime), { disabled: next });
          st.disabled = Array.isArray(payload.disabled) ? [...payload.disabled] : next;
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
  };

  const renderPane = () => {
    const pane = $("#pw-pane");
    if (!pane) return;
    const runtime = view.active;
    pane.innerHTML = pwPaneMarkup(view, runtime);
    if (view.pane === "identity" || view.pane === "executor") wirePaneLinks(pane);
    if (view.pane === "persona") wirePersonaPane(pane, runtime);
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
    if (view.pane === "identity" || view.pane === "executor") renderPane();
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

  const loadSections = async (runtime, force = false) => {
    const st = view.runtimes[runtime];
    if (st.sectionsLoading) return;
    if (st.sectionsLoaded && !force) return;
    st.sectionsLoading = true;
    if (force) st.sectionsError = "";
    try {
      const response = await request(pwContextApi(runtime), { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json().catch(() => ({}));
      if (data?.ok === false) throw new Error(data.message || "响应不完整");
      const sections = data.system && Array.isArray(data.system.sections) ? data.system.sections : [];
      st.sections = sections;
      st.sectionTools =
        data.tools && Number.isFinite(Number(data.tools.count)) ? Number(data.tools.count) : 0;
      st.sectionsLoaded = true;
      st.sectionsError = "";
    } catch (error) {
      if (error.message !== "forbidden") st.sectionsError = error.message;
    } finally {
      st.sectionsLoading = false;
    }
    if (!alive()) return;
    refreshChrome();
    if (view.active === runtime && (view.pane === "identity" || view.pane === "executor")) {
      renderPane();
    }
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

  const switchRuntime = async (next, gen = runtimeSwapGen) => {
    if ((next !== "pool" && next !== "host") || next === view.active) return;
    const current = $("#pw-text");
    if (current) view.runtimes[view.active].draft = current.value;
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
    view.active = next;
    try {
      history.replaceState(null, "", `#/settings/partners/${next}`);
    } catch {
      /* 地址改不动也照常切换，页面本身不依赖 hash */
    }
    renderPane();
    // 切档成功后重定位滑行胶囊（保留滑行动画）；输入时不重测。
    syncSegmented($(".pw-runtime-seg"));
  };

  /**
   * 进程外 ↔ 进程内 = 整页换一份（hero / 左栏五项 / 右栏 / 保存条都变）：顶行以下整块单入单出
   *（2026-12-14；胶囊切换的统一口径见 content-swap.js）。目标档的人设没读过时要等接口：
   * 最多等一会儿，超时先把胶囊拨回当前档并淡入原样，数据回来照常切。
   */
  const fadeRuntime = (next) => {
    if ((next !== "pool" && next !== "host") || next === view.active) return;
    const gen = ++runtimeSwapGen;
    markRuntimeSeg(next);
    const stillHere = () => gen === runtimeSwapGen && alive();
    return swapFadeLoad({
      content: [$(".pw-hero"), $(".pw-grid"), $("#pw-savebar")],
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
    // 左栏选中态当场换；右栏 pane 单入单出（2026-12-14）：淡出 → 换 pane → 淡入。
    for (const item of $$(".pw-nav-item")) item.classList.toggle("is-on", item.dataset.pwPane === next);
    swapFade({
      content: $("#pw-pane"),
      swap: () => {
        const current = $("#pw-text");
        if (current) view.runtimes[view.active].draft = current.value;
        view.pane = next;
        renderPane();
      },
    });
  };

  const resetDraft = () => {
    const st = view.runtimes[view.active];
    st.draft = st.saved;
    const text = $("#pw-text");
    if (text) {
      text.value = st.draft;
      autoGrow(text);
    }
    const hint = $("#pw-hint");
    if (hint) hint.textContent = st.editable ? "" : "工人人设编辑已关闭（WORKER_PERSONA_EDIT=false）";
    refreshChrome();
  };

  const restoreDefault = () => {
    const st = view.runtimes[view.active];
    st.draft = "";
    const text = $("#pw-text");
    if (text) {
      text.value = "";
      autoGrow(text);
      text.focus();
    }
    const hint = $("#pw-hint");
    if (hint) hint.textContent = "";
    refreshChrome();
  };

  const saveRuntime = async (runtime) => {
    if (view.saving) return false;
    const st = view.runtimes[runtime];
    const text = runtime === view.active ? $("#pw-text") : null;
    if (text) st.draft = text.value;
    if (!st.editable || !pwIsDirty(st)) return true;
    const submitted = st.draft;
    const hint = text ? $("#pw-hint") : null;
    view.saving = true;
    if (hint) {
      hint.textContent = "保存中…";
      hint.classList.remove("is-error");
    }
    refreshChrome();
    try {
      const body = await pwPutJson(pwApi(PW_PERSONA, runtime), { persona: submitted });
      st.saved = String(body.persona ?? submitted);
      if (st.draft === submitted) st.draft = st.saved;
      toast("已保存，下一单生效");
      if (text) {
        if (text.value === submitted) text.value = st.draft;
        if (hint) {
          hint.textContent = "";
          hint.classList.remove("is-error");
        }
        autoGrow(text);
      }
      void loadSections(runtime, true);
      return true;
    } catch (error) {
      if (error.message === "forbidden") return false;
      if (hint) {
        hint.textContent = `保存失败：${error.message}`;
        hint.classList.add("is-error");
      } else {
        toast(`保存失败：${error.message}`);
      }
      return false;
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
    const proceed = await openConfirm({
      title: copy.syncLabel,
      message: "会用进程外工人当前的人设与工具覆盖进程内工人的配置；覆盖后不能撤销。",
      detail: `人设 ${personaChars} 字 · 工具 ${toolCount} 件`,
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
    host.toolsLoaded = true;
    host.toolsError = "";
    refreshChrome();
    if (view.active === "host" && (view.pane === "persona" || view.pane === "tools")) {
      renderPane();
    }
    void loadSections("host", true);
    toast(
      view.active === "host"
        ? "已从进程外同步，下一单生效"
        : "已同步到进程内；进程内运行时启用后下一单生效",
    );
  };

  const leaveTo = async (hash) => {
    const dirty = PW_RUNTIMES.filter(
      (runtime) => view.runtimes[runtime].personaLoaded && pwIsDirty(view.runtimes[runtime]),
    );
    if (!dirty.length) {
      location.hash = hash;
      return;
    }
    const proceed = await openConfirm({
      title: "人设还没保存",
      message: "离开会丢掉这次改动。",
      confirmText: "保存后离开",
      cancelText: "留下",
    });
    if (!proceed) return;
    for (const runtime of dirty) {
      if (!(await saveRuntime(runtime))) return;
    }
    location.hash = hash;
  };

  $("#pw-back")?.addEventListener("click", () => void leaveTo("#/settings/partners"));
  for (const button of $$("[data-pw-runtime]")) {
    button.addEventListener("click", () => void fadeRuntime(button.dataset.pwRuntime));
  }
  for (const item of $$(".pw-nav-item")) {
    item.addEventListener("click", () => switchPane(item.dataset.pwPane));
  }
  $("#pw-reset")?.addEventListener("click", resetDraft);
  $("#pw-default")?.addEventListener("click", restoreDefault);
  $("#pw-save")?.addEventListener("click", () => void saveRuntime(view.active));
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

  refreshChrome();
  renderPane();
  mountSegmented($(".pw-runtime-seg"));
  void loadExecutor();
  for (const runtime of PW_RUNTIMES) {
    void loadTools(runtime);
    void loadSections(runtime);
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

/** 打开当前草稿（不碰服务端文件）：新标签 / 退化为下载同名 .md。 */
function pwOpenDraftFile(text, fileName) {
  const blob = new Blob([String(text ?? "")], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const opened = window.open(url, "_blank");
  if (opened) {
    try {
      opened.opener = null;
    } catch {
      /* 跨源 / 浏览器策略不允许时忽略 */
    }
  } else {
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    document.body.append(link);
    link.click();
    link.remove();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/* ── 页面入口 ─────────────────────────────────────────────── */

async function renderPoolWorkerPage(runtime = "pool") {
  const active = runtime === "host" ? "host" : "pool";
  const root = el.settingsInner;
  if (!root) return;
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
