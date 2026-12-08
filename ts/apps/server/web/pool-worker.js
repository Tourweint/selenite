/**
 * 二级页 · 派活工人（池 / 宿主内）（2026-11-23 起；2026-12-05 双运行时）
 *
 * 同一页按 runtime 渲染两份配置，不复制第二份页面逻辑：
 *   人设正文  → GET/PUT /api/v1/agent/worker-persona?runtime=pool|host（各存各的文件，可改）
 *   工具      → GET/PUT /api/v1/agent/worker-tools?runtime=pool|host（四件勾选；上报恒开）
 *   模型/权限 → 只读，来自 GET /api/v1/agent/executor 的 profiles.pool / profiles.host；
 *              改去「派活 → 执行器」
 *   上下文    → 只读，来自 GET /api/v1/agent/context-defaults?role=dispatch-worker[-host]
 * 同步按钮（2026-12-05 双运行时 §七）：host 页「从池同步」、池页「同步到宿主」，
 * 都是 GET pool 的 persona + tools → 确认弹层（覆盖、不可撤销）→ PUT host。两次写请求，
 * 源读失败不动目标。
 *
 * 入口 #/settings/partners/pool 与 #/settings/partners/host（旧 #/settings/partners/worker
 * 由 settings-router 改写到 pool）。读不到就整段不占位：除人设外的三块都是增强信息，
 * 任何一块 404 都不能挡人设编辑。
 */

import { el } from "./dom.js";
import { chevSvg } from "./icons.js";
import { esc } from "./markdown.js";
import { request } from "./net.js";
import { currentPartnerProfileId } from "./route.js";
import { switchMarkup, setSwitchChecked } from "./settings-atoms.js";
import { openModal, toast, openConfirm } from "./ui-atoms.js";
import { paintAvatar } from "./avatar.js";
import { openAvatarPanel } from "./partner-editor.js";

const PW_PERSONA = "/api/v1/agent/worker-persona";
const PW_TOOLS = "/api/v1/agent/worker-tools";
const PW_EXECUTOR = "/api/v1/agent/executor";
const PW_CONTEXT = "/api/v1/agent/context-defaults";
const PW_CHEV = chevSvg("chev wf-chev");
const PW_EXECUTOR_HASH = "#/settings/agent";
// 同步恒为池 → 宿主内（2026-12-05 方案 §七）：两页按钮方向不同，源和目标只有一个。
const PW_SYNC_SOURCE = "pool";
const PW_SYNC_TARGET = "host";

/** runtime → 页面文案 / 端点参数 / 上下文角色。池保持旧路径不带 query。 */
function pwCopy(runtime) {
  const isHost = runtime === "host";
  return {
    profileId: isHost ? "host" : "pool",
    name: isHost ? "进程内" : "进程外",
    short: isHost ? "内" : "外",
    title: isHost ? "派活工人（进程内）" : "派活工人（进程外）",
    contextRole: isHost ? "dispatch-worker-host" : "dispatch-worker",
    syncLabel: isHost ? "从进程外同步" : "同步到进程内",
    syncTip: isHost
      ? "把进程外工人当前的人设与工具覆盖到进程内；覆盖后不能撤销"
      : "把进程外工人当前的人设与工具覆盖到进程内；进程内启用后下一单生效",
    personaTip: isHost
      ? "进程内工人单独一份「你是谁」；保存后下一单生效"
      : "进程外工人与外部 CLI 共用这一份「你是谁」；保存后下一单生效",
    toolsTip: `本机${isHost ? "进程内" : "进程外"}工人的四件工具按这里勾选；外部 CLI 用它们自己的工具，不在此列。上报（escalate）恒开。`,
    toolsAria: `调整${isHost ? "进程内" : "进程外"}工人工具`,
    toolsModal: isHost ? "进程内工人工具" : "进程外工人工具",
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

function pwLockIcon() {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`;
}

function pwMarkup(data, copy) {
  const readOnly = data.editable === false;
  return `
  <div class="pf">
    <button class="pf-back" type="button" id="pw-back">← 总管与执事</button>
    <header class="pf-hero">
      <button class="pt-avatar wf-ava avatar-edit" type="button" id="pw-avatar"
              aria-label="更换${esc(copy.title)}的头像"
              data-tip="点头像换图：预设或本地图片；用于新建任务选择器与任务空态"></button>
      <div class="pf-hero-main">
        <h1 class="pf-title">${copy.title}</h1>
      </div>
    </header>

    <section class="pf-sec">
      <div class="pf-sec-head">
        <h2 class="pf-sec-title" data-tip="${esc(copy.personaTip)}">人设正文</h2>
        <span class="pf-sec-note" id="pw-count">${Number(data.chars) || 0} 字</span>
      </div>
      <div class="card pf-panel">
        <textarea class="pf-soul" id="pw-text" spellcheck="false" aria-label="${esc(copy.title)}人设正文"
                  ${readOnly ? "readonly" : ""}>${esc(data.persona)}</textarea>
        <div class="pf-foot">
          <button class="ghost" type="button" id="pw-reset" disabled>撤销</button>
          <button class="ghost" type="button" id="pw-default" ${readOnly ? "disabled" : ""}>恢复默认</button>
          <button class="ghost" type="button" id="pw-sync"
                  data-tip="${esc(copy.syncTip)}" ${readOnly ? "disabled" : ""}>${copy.syncLabel}</button>
          <button class="btn-primary" type="button" id="pw-save" disabled>保存</button>
        </div>
        <p class="pf-hint" id="pw-hint">
          ${readOnly ? "工人人设编辑已关闭（WORKER_PERSONA_EDIT=false）" : ""}
        </p>
      </div>
    </section>

    <section class="pf-sec" id="pw-tools-sec" hidden>
      <div class="pf-sec-head">
        <h2 class="pf-sec-title" data-tip="${esc(copy.toolsTip)}">工具</h2>
        <span class="pf-sec-note">四件可勾 · 上报恒开</span>
      </div>
      <div class="card pf-panel wf-rows">
        <div class="pf-row" id="pw-tools-row" hidden>
          <span class="pf-row-label" data-tip="${esc(copy.toolsTip)}">可用工具</span>
          <span class="wf-row-tail">
            <span class="wf-chips" id="pw-tool-chips"></span>
            <button class="wf-more" type="button" id="pw-tools-edit"
                    aria-label="${esc(copy.toolsAria)}" data-tip="调整">⋯</button>
          </span>
        </div>
        <div class="pf-row">
          <span class="pf-row-label" data-tip="派活遇到要人时向派单的总管 / 执事提问；答复经插话通道回来">上报</span>
          <span class="wf-row-tail"><span class="pf-tag">恒开</span></span>
        </div>
      </div>
    </section>

    <section class="pf-sec" id="pw-model-sec" hidden>
      <div class="pf-sec-head">
        <h2 class="pf-sec-title" data-tip="模型与权限在本页只读；改去「派活 → 执行器」，两处共用同一份配置">模型与权限</h2>
        <span class="pf-sec-note">只读 · 去派活页改</span>
      </div>
      <div class="card pf-panel wf-rows">
        <button class="pf-row wf-link" type="button" id="pw-model-row">
          <span class="pf-row-label">模型</span>
          <span class="wf-row-tail"><span class="wf-row-value" id="pw-model"></span>${PW_CHEV}</span>
        </button>
        <div class="pf-row">
          <span class="pf-row-label" data-tip="权限由本机权限策略管，不在这里单独设">权限</span>
          <span class="wf-row-tail"><span class="wf-fixed" role="button" aria-disabled="true">${pwLockIcon()}本机策略管</span></span>
        </div>
        <button class="pf-row wf-link" type="button" id="pw-executor-row">
          <span class="pf-row-label">执行器</span>
          <span class="wf-row-tail"><span class="wf-row-value" id="pw-executor"></span>${PW_CHEV}</span>
        </button>
      </div>
    </section>

    <section class="pf-sec" id="pw-context-sec" hidden>
      <div class="pf-sec-head">
        <h2 class="pf-sec-title" data-tip="${esc(`${copy.name}工人不是会话：每张单按这套固定段装配；只有「人设」这一段能改`)}">上下文（一单的固定段）</h2>
        <span class="pf-sec-note" id="pw-context-note"></span>
      </div>
      <div class="card pf-panel wf-rows" id="pw-sections"></div>
    </section>
  </div>`;
}

function pwRenderError(root, message, runtime) {
  const copy = pwCopy(runtime);
  root.innerHTML = `<div class="pf">
    <button class="pf-back" type="button" id="pw-back">← 总管与执事</button>
    <p class="set-hint is-error">读不到${copy.name}工人人设：${esc(message)}</p>
    <button class="ghost" type="button" id="pw-retry">重试</button>
  </div>`;
  root.querySelector("#pw-back")?.addEventListener("click", () => {
    location.hash = "#/settings/partners";
  });
  root.querySelector("#pw-retry")?.addEventListener("click", () => void renderPoolWorkerPage(runtime));
}

async function renderPoolWorkerPage(runtime = "pool") {
  const copy = pwCopy(runtime);
  const root = el.settingsInner;
  if (!root) return;
  root.classList.add("is-partner-profile");
  root.innerHTML = `<div class="pf"><p class="set-hint">读取中…</p></div>`;

  let data;
  try {
    const response = await request(pwApi(PW_PERSONA, runtime), { cache: "no-store" });
    data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok !== true) throw new Error(String(response.status));
  } catch (error) {
    if (error.message === "forbidden") return;
    if (currentPartnerProfileId() !== copy.profileId) return;
    pwRenderError(root, error.message, runtime);
    return;
  }
  if (currentPartnerProfileId() !== copy.profileId) return;

  root.innerHTML = pwMarkup(data, copy);

  const avatar = root.querySelector("#pw-avatar");
  // 头像状态由 pwLoadExecutor 回填（current = 已存值；enabled = EXECUTOR_AVATAR 投影）。
  const avatarState = { current: "", enabled: true };
  paintAvatar(avatar, null, copy.short);
  /** 头像保存（2026-12-08）：只发 avatar 一个字段，不冲掉 model / permission。 */
  const saveExecutorAvatar = async (next) => {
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
      avatarState.current = avatarValue || "";
      paintAvatar(avatar, avatarState.current, copy.short);
      toast(avatarValue ? "头像已保存" : "已恢复首字头像");
    } catch (error) {
      if (error.message !== "forbidden") toast("头像没存成，稍后再试");
    }
  };
  avatar?.addEventListener("click", () => {
    if (!avatarState.enabled) return;
    openAvatarPanel({
      anchor: avatar,
      current: avatarState.current,
      onPick: (next) => void saveExecutorAvatar(next),
    });
  });

  const text = root.querySelector("#pw-text");
  const count = root.querySelector("#pw-count");
  const hint = root.querySelector("#pw-hint");
  const reset = root.querySelector("#pw-reset");
  const restore = root.querySelector("#pw-default");
  const save = root.querySelector("#pw-save");
  const sync = root.querySelector("#pw-sync");
  let loaded = String(data.persona ?? "");
  const editable = data.editable !== false;
  let saving = false;

  const isDirty = () => Boolean(text) && text.value !== loaded;
  const refresh = () => {
    if (!text) return;
    if (count) count.textContent = `${text.value.length} 字`;
    const changed = isDirty();
    if (reset) reset.disabled = saving || !changed;
    if (save) save.disabled = saving || !changed;
  };
  const clearHint = () => {
    if (hint) hint.textContent = "";
  };
  const autoGrow = () => {
    if (!text) return;
    text.style.height = "auto";
    text.style.height = `${Math.max(150, Math.min(text.scrollHeight + 2, 560))}px`;
  };

  const saveNow = async () => {
    if (!text || !editable || saving) return false;
    if (!isDirty()) return true;
    saving = true;
    refresh();
    if (hint) hint.textContent = "保存中…";
    try {
      const response = await request(pwApi(PW_PERSONA, runtime), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ persona: text.value }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body.ok !== true) {
        if (hint) hint.textContent = body.message || body.error || `保存失败：HTTP ${response.status}`;
        return false;
      }
      toast("已保存，下一单生效");
      loaded = body.persona;
      text.value = body.persona;
      clearHint();
      autoGrow();
      refresh();
      // 上下文段里的「人设」字数跟着变，重拉一次固定段（读不到就保持现状）
      void pwLoadSections(root, runtime);
      return true;
    } catch (error) {
      if (error.message === "forbidden") return false;
      if (hint) hint.textContent = `保存失败：${error.message}`;
      return false;
    } finally {
      saving = false;
      refresh();
    }
  };

  /** 离开这一页：有草稿先问一句，保存成功才走，避免顺手点个链接就丢字。 */
  const leaveTo = async (hash) => {
    if (!isDirty()) {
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
    if (!(await saveNow())) return;
    location.hash = hash;
  };

  root.querySelector("#pw-back")?.addEventListener("click", () => {
    void leaveTo("#/settings/partners");
  });
  text?.addEventListener("input", () => {
    clearHint();
    refresh();
    autoGrow();
  });
  reset?.addEventListener("click", () => {
    text.value = loaded;
    clearHint();
    refresh();
    autoGrow();
  });
  // 恢复默认 = 写空串（服务端删文件回默认），不直接保存，用户再点「保存」才落盘。
  restore?.addEventListener("click", () => {
    text.value = "";
    text.focus();
    clearHint();
    refresh();
    autoGrow();
  });
  save?.addEventListener("click", () => void saveNow());
  sync?.addEventListener("click", () => void syncFromPool(sync));
  root.querySelector("#pw-model-row")?.addEventListener("click", () => {
    location.hash = PW_EXECUTOR_HASH;
  });
  root.querySelector("#pw-executor-row")?.addEventListener("click", () => {
    location.hash = PW_EXECUTOR_HASH;
  });

  /** 同步：恒 pool → host。先读源（失败不动目标），确认后两次 PUT（人设、工具）。 */
  async function syncFromPool(button) {
    if (!button || button.disabled || saving) return;
    const syncName = button.textContent;
    let sourcePersona;
    let sourceTools;
    button.disabled = true;
    button.textContent = "读取中…";
    try {
      sourcePersona = await pwReadJson(pwApi(PW_PERSONA, PW_SYNC_SOURCE));
      sourceTools = await pwReadJson(pwApi(PW_TOOLS, PW_SYNC_SOURCE));
    } catch (error) {
      button.disabled = false;
      button.textContent = syncName;
      if (error.message !== "forbidden") toast(`读不到进程外配置，未同步：${error.message}`);
      return;
    }
    button.textContent = syncName;
    button.disabled = false;

    const personaChars = Number(sourcePersona.chars) || String(sourcePersona.persona ?? "").length;
    const toolCount = Array.isArray(sourceTools.granted) ? sourceTools.granted.length : 0;
    const proceed = await openConfirm({
      title: runtime === "host" ? "从进程外同步" : "同步到进程内",
      message: "会用进程外工人当前的人设与工具覆盖进程内工人的配置；覆盖后不能撤销。",
      detail: `人设 ${personaChars} 字 · 工具 ${toolCount} 件`,
      confirmText: "覆盖并同步",
      cancelText: "取消",
      danger: true,
    });
    if (!proceed) return;

    button.disabled = true;
    button.textContent = "同步中…";
    try {
      await pwPutJson(pwApi(PW_PERSONA, PW_SYNC_TARGET), {
        persona: String(sourcePersona.persona ?? ""),
      });
    } catch (error) {
      button.disabled = false;
      button.textContent = syncName;
      if (error.message !== "forbidden") toast(`同步失败（人设），进程内未改：${error.message}`);
      return;
    }
    try {
      await pwPutJson(pwApi(PW_TOOLS, PW_SYNC_TARGET), {
        disabled: Array.isArray(sourceTools.disabled) ? [...sourceTools.disabled] : [],
      });
    } catch (error) {
      button.disabled = false;
      button.textContent = syncName;
      if (error.message !== "forbidden") {
        toast(`人设已同步，工具没存成：${error.message}`);
      }
      return;
    }

    button.textContent = syncName;
    // 当前页就是 host：目标配置已变，重画看新值；池页同步的是另一档，保留草稿不重画。
    if (runtime === "host") {
      toast("已从进程外同步，下一单生效");
      void renderPoolWorkerPage("host");
      return;
    }
    button.disabled = false;
    toast("已同步到进程内；进程内运行时启用后下一单生效");
  }

  autoGrow();
  refresh();
  void pwLoadTools(root, runtime);
  void pwLoadExecutor(root, runtime, avatarState);
  void pwLoadSections(root, runtime);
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

/** 工具：四件勾选（存取消名单）；上报恒开，不占这四件的开关。读不到就整段不占位。 */
async function pwLoadTools(root, runtime) {
  const copy = pwCopy(runtime);
  const section = root.querySelector("#pw-tools-sec");
  const row = root.querySelector("#pw-tools-row");
  const chips = root.querySelector("#pw-tool-chips");
  const edit = root.querySelector("#pw-tools-edit");
  if (!section || !row || !chips || !edit) return;
  let data;
  try {
    const response = await request(pwApi(PW_TOOLS, runtime), { cache: "no-store" });
    if (!response.ok) return;
    data = await response.json().catch(() => ({}));
    if (data?.ok !== true) return;
  } catch (error) {
    if (error.message === "forbidden") return;
    return;
  }
  const catalog = Array.isArray(data.catalog) ? data.catalog : [];
  if (!catalog.length) return;
  const state = { disabled: Array.isArray(data.disabled) ? [...data.disabled] : [] };
  const paintChips = () => {
    chips.replaceChildren();
    for (const item of catalog) {
      const chip = document.createElement("span");
      const on = !state.disabled.includes(item.name);
      chip.className = `wf-chip${on ? "" : " is-off"}`;
      chip.textContent = item.label;
      chip.dataset.tip = item.note || item.label;
      chips.append(chip);
    }
  };
  paintChips();
  row.hidden = false;
  section.hidden = false;
  edit.addEventListener("click", () => pwOpenToolsModal(catalog, state, paintChips, runtime, copy));
}

function pwOpenToolsModal(catalog, state, paintChips, runtime, copy) {
  openModal(copy.toolsModal, (body) => {
    const box = document.createElement("div");
    box.className = "wf-tool-modal";
    for (const item of catalog) {
      const row = document.createElement("div");
      row.className = "pf-row";
      const label = document.createElement("span");
      label.className = "pf-row-label";
      label.textContent = item.label;
      label.dataset.tip = item.note || item.label;
      const control = document.createElement("span");
      control.className = "wf-row-tail";
      control.innerHTML = switchMarkup(!state.disabled.includes(item.name), {
        label: `${item.label}开关`,
      });
      const sw = control.querySelector(".switch");
      sw?.addEventListener("click", async () => {
        const turningOff = !state.disabled.includes(item.name);
        const next = turningOff
          ? [...state.disabled, item.name]
          : state.disabled.filter((name) => name !== item.name);
        sw.disabled = true;
        try {
          const response = await request(pwApi(PW_TOOLS, runtime), {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ disabled: next }),
          });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || payload?.ok !== true) {
            toast(payload.message || `没存成：HTTP ${response.status}`);
            return;
          }
          state.disabled = Array.isArray(payload.disabled) ? [...payload.disabled] : next;
          setSwitchChecked(sw, !state.disabled.includes(item.name));
          paintChips();
          const granted = Array.isArray(payload.granted) ? payload.granted : [];
          toast(
            granted.length
              ? "已保存，下一次派活生效"
              : `全关了：${copy.name}工人下次派活没有任何工具`,
          );
        } catch (error) {
          if (error.message !== "forbidden") toast("没存成，稍后再试");
        } finally {
          sw.disabled = false;
        }
      });
      row.append(label, control);
      box.append(row);
    }
    const report = document.createElement("div");
    report.className = "pf-row";
    report.innerHTML = `<span class="pf-row-label" data-tip="派活遇到要人时向派单的总管 / 执事提问；答复经插话通道回来">上报</span>
      <span class="wf-row-tail"><span class="pf-tag">恒开</span></span>`;
    box.append(report);
    body.append(box);
  });
}

/** 模型 / 权限 / 执行器：只读，读 executor 视图的 profiles[runtime]；改去派活 → 执行器。 */
async function pwLoadExecutor(root, runtime, avatarState) {
  const copy = pwCopy(runtime);
  const section = root.querySelector("#pw-model-sec");
  const model = root.querySelector("#pw-model");
  const running = root.querySelector("#pw-executor");
  if (!section || !model || !running) return;
  let data;
  try {
    const response = await request(PW_EXECUTOR, { cache: "no-store" });
    if (!response.ok) return;
    data = await response.json().catch(() => ({}));
    if (!data || data.ok === false) return;
  } catch (error) {
    if (error.message === "forbidden") return;
    return;
  }
  const kinds = Array.isArray(data.kinds) ? data.kinds : [];
  const profile = (data.profiles && data.profiles[runtime]) || {};
  // 2026-12-08 头像可换：EXECUTOR_AVATAR=false 时服务端不下发 avatar，入口也锁掉。
  const avatarHost = root.querySelector("#pw-avatar");
  if (avatarState) {
    avatarState.enabled = data.avatarEnabled !== false;
    avatarState.current = avatarState.enabled ? String(profile.avatar || "") : "";
    paintAvatar(avatarHost, avatarState.current, copy.short);
    if (avatarHost instanceof HTMLButtonElement && !avatarState.enabled) {
      avatarHost.disabled = true;
      avatarHost.classList.remove("avatar-edit");
      avatarHost.removeAttribute("data-tip");
    }
  }
  const picked = String(profile.model ?? "").trim();
  model.textContent = picked || "跟随默认模型";
  model.title = picked || "留空 = 跟随「设置 → 模型」的默认模型";
  const employee = String(data.employee || "");
  const kind = kinds.find((item) => item && item.id === employee);
  running.textContent = kind?.label || employee || "—";
  // 默认执行器不是本页这一档时给一句实话：新单不会落到这里。
  if (employee && employee !== runtime) {
    running.textContent = `${kind?.label || employee}（新单暂不落${copy.name}）`;
    running.title = `默认派给谁现在是别的执行器；到「派活 → 执行器」改选${copy.name}，新单才会落${copy.name}`;
  }
  section.hidden = false;
}

/** 上下文：本档工人一单的九段（只读）；点任意一行去上下文页看原文。 */
async function pwLoadSections(root, runtime) {
  const copy = pwCopy(runtime);
  const section = root.querySelector("#pw-context-sec");
  const box = root.querySelector("#pw-sections");
  const note = root.querySelector("#pw-context-note");
  if (!section || !box) return;
  let data;
  try {
    const response = await request(pwContextApi(runtime), { cache: "no-store" });
    if (!response.ok) return;
    data = await response.json().catch(() => ({}));
    if (!data || data.ok === false) return;
  } catch (error) {
    if (error.message === "forbidden") return;
    return;
  }
  const sections = data.system && Array.isArray(data.system.sections) ? data.system.sections : [];
  if (!sections.length) return;
  const tools = data.tools && Number.isFinite(Number(data.tools.count)) ? Number(data.tools.count) : 0;
  if (note) note.textContent = `${sections.length} 段 · 工具 ${tools} 件`;
  box.replaceChildren();
  for (const item of sections) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "pf-row wf-link";
    const label = item.label || item.key || "段";
    const chars = Number(item.chars) || 0;
    row.innerHTML = `<span class="pf-row-label">${esc(String(label))}</span>
      <span class="wf-row-tail"><span class="wf-row-value">${chars ? `${chars} 字` : "0 字"}</span>${PW_CHEV}</span>`;
    row.dataset.tip = item.text ? String(item.text).slice(0, 300) : "这一段这次是空槽位";
    row.addEventListener("click", () => {
      location.hash = `#/settings/context?role=${encodeURIComponent(copy.contextRole)}`;
    });
    box.append(row);
  }
  section.hidden = false;
}

export { renderPoolWorkerPage };
