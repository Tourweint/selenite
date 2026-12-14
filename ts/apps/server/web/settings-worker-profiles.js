/**
 * 设置 → 工人模板（2026-12-12 AgentProfile 一期第三批 UI）。
 *
 * 工人模板不是执行器：执行器决定“由谁干活”，模板决定“这次派活用哪套人设 / 工具子集 /
 * 权限档”。列表 / 新建 / 编辑 / 删除都走 `/api/v1/agent/worker-profiles`；模板就是
 * `.data/worker-profiles/<name>.md`，本页不新建第二份存储。
 *
 * `AGENT_PROFILE=false` 时端点 404：本页显示未启用空态，新建按钮不可点。
 * 校验文案原样来自服务端，不在前端另写一套工具 / 权限规则。
 */

import { attr, esc } from "./markdown.js";
import { request } from "./net.js";
import { sectionMarkup } from "./settings-atoms.js";
import { closeModal, openConfirm, openModal, toast } from "./ui-atoms.js";

const TOOL_LABELS = {
  read: "read · 读",
  write: "write · 写",
  edit: "edit · 改",
  bash: "bash · 命令",
  write_plan: "write_plan · 计划",
  escalate: "escalate · 上报",
  reply: "reply · 回话",
};

const PERMISSION_LABELS = {
  read: "只读",
  edit: "可改",
  full: "全权",
};

const THINKING_LABELS = {
  off: "关",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最多",
};

const DEFAULT_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

let catalog = { tools: [], protocolTools: [], models: [], thinkingLevels: DEFAULT_THINKING_LEVELS };
let profiles = [];
let invalid = [];
let loadError = "";
let loading = false;
let enabled = true;

export function workerProfilesMarkup() {
  return sectionMarkup(
    `<span data-tip="工人配置 = 建会话时用哪套人设、工具子集与权限档；不是执行器。同一个执行器可以套不同配置，比如只读审查。">工人配置</span><span class="sk-count" id="profile-count" hidden></span>`,
    `<div class="card" id="worker-profile-card">
      <div id="worker-profile-list">
        <div class="row"><div class="row-main"><div class="row-hint">读取中…</div></div></div>
      </div>
      <div class="set-hint is-error" id="worker-profile-error" hidden></div>
    </div>`,
    "",
    `<button class="btn-primary" type="button" id="worker-profile-add">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="M12 5v14"/></svg>
      新建工人配置
    </button>`,
  );
}

function toolSummary(profile) {
  const tools = Array.isArray(profile.tools) ? profile.tools : [];
  const all = Array.isArray(catalog.tools) ? catalog.tools : [];
  if (all.length > 0 && tools.length === all.length) return `工具全开（${all.length} 件）`;
  if (tools.length > 0) return `工具 ${tools.join(" / ")}`;
  return "工具仅协议三件";
}

function permissionText(profile) {
  const value = String(profile.permission || "");
  if (!value) return "权限跟随执行器";
  return `权限 ${PERMISSION_LABELS[value] || value}`;
}

function modelText(profile) {
  const model = String(profile.model || "").trim();
  if (!model) return "模型跟随执行器";
  const provider = String(profile.providerId || "").trim();
  return `模型 ${model}${provider ? `（${provider}）` : ""}`;
}

function reasoningText(profile) {
  const level = String(profile.reasoning || "").trim();
  if (!level) return "";
  return `档位 ${THINKING_LABELS[level] || level}`;
}

function rowMarkup(profile) {
  const name = String(profile.name || "");
  const description = String(profile.description || "").trim();
  const summary = [
    description,
    toolSummary(profile),
    permissionText(profile),
    modelText(profile),
    reasoningText(profile),
  ]
    .filter(Boolean)
    .join(" · ");
  return `<div class="row">
      <div class="row-main">
        <div class="row-label">${esc(name)}</div>
        <div class="row-hint">${esc(summary || "（没有说明）")}</div>
      </div>
      <div class="row-control">
        <button class="ghost" type="button" data-profile-edit="${attr(name)}">编辑</button>
        <button class="ghost is-danger" type="button" data-profile-delete="${attr(name)}">删除</button>
      </div>
    </div>`;
}

function renderList() {
  const list = document.getElementById("worker-profile-list");
  const count = document.getElementById("profile-count");
  const errorLine = document.getElementById("worker-profile-error");
  const add = document.getElementById("worker-profile-add");
  if (add instanceof HTMLButtonElement) add.disabled = !enabled || !catalog.tools.length;
  if (count) {
    count.hidden = profiles.length === 0;
    count.textContent = `${profiles.length} 个`;
  }
  if (errorLine) {
    errorLine.hidden = !loadError;
    errorLine.textContent = loadError;
  }
  if (!list) return;
  if (!enabled) {
    list.innerHTML = `<div class="row"><div class="row-main">
        <div class="row-label">工人配置未启用</div>
        <div class="row-hint">AGENT_PROFILE=false：配置不参与派活，本页也不可编辑。把开关打开后重启即可恢复。</div>
      </div></div>`;
    return;
  }
  if (loading) {
    list.innerHTML = `<div class="row"><div class="row-main"><div class="row-hint">读取中…</div></div></div>`;
    return;
  }
  if (loadError) {
    list.innerHTML = `<div class="row"><div class="row-main"><div class="row-hint">读不到配置列表，稍后再试。</div></div></div>`;
    return;
  }
  const rows = profiles.map(rowMarkup);
  const invalidRows = invalid.length
    ? `<div class="divider"></div>${invalid
        .map(
          (item) => `<div class="row">
            <div class="row-main">
              <div class="row-label">${esc(item.name || "")}</div>
              <div class="row-hint">${esc(item.message || "这个配置文件读不出来")}</div>
            </div>
            <div class="row-control">
              <button class="ghost" type="button" data-profile-delete="${attr(item.name || "")}">删除</button>
            </div>
          </div>`,
        )
        .join("")}`
    : "";
  list.innerHTML = rows.length || invalid.length
    ? `${rows.join('<div class="divider"></div>')}${invalidRows}`
    : `<div class="row"><div class="row-main">
        <div class="row-label">还没有工人配置</div>
        <div class="row-hint">新建一个只读审查配置试试：工具只留 read / reply，权限选只读。</div>
      </div></div>`;
}

function setLoadError(message) {
  loadError = message;
  loading = false;
  renderList();
}

async function loadProfiles() {
  loading = true;
  loadError = "";
  renderList();
  try {
    const response = await request("/api/v1/agent/worker-profiles", { cache: "no-store" });
    if (response.status === 404) {
      // AGENT_PROFILE=false 的整组回滚形态：不把它当错误，显示未启用空态。
      enabled = false;
      loading = false;
      profiles = [];
      invalid = [];
      renderList();
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      enabled = true;
      setLoadError(data.message || `读不到配置列表（HTTP ${response.status}）`);
      return;
    }
    enabled = true;
    catalog = {
      tools: Array.isArray(data.tools) ? data.tools.map(String) : [],
      protocolTools: Array.isArray(data.protocolTools) ? data.protocolTools.map(String) : [],
      models: Array.isArray(data.models) ? data.models : [],
      thinkingLevels:
        Array.isArray(data.thinkingLevels) && data.thinkingLevels.length > 0
          ? data.thinkingLevels.map(String)
          : DEFAULT_THINKING_LEVELS,
    };
    profiles = Array.isArray(data.profiles) ? data.profiles : [];
    invalid = Array.isArray(data.invalid) ? data.invalid : [];
    loading = false;
    renderList();
  } catch (error) {
    enabled = true;
    setLoadError(
      error.message === "forbidden" ? "没有权限读取工人配置" : "读不到配置列表，稍后再试",
    );
  }
}

function toolCheckboxMarkup(tool, selected, protocol) {
  const checked = protocol || selected;
  const label = TOOL_LABELS[tool] || tool;
  return `<label class="executor-form-check" title="${attr(
    protocol ? "协议通道恒开，配置不能摘掉" : "不勾 = 这次派活没有这件工具",
  )}">
    <input type="checkbox" data-profile-tool="${attr(tool)}"${checked ? " checked" : ""}${
      protocol ? " disabled" : ""
    } />
    <span>${esc(label)}</span>${protocol ? '<span class="flag-tag">恒开</span>' : ""}
  </label>`;
}

function modelOptionsMarkup(profile) {
  const selectedModel = String(profile?.model || "");
  const selectedProvider = String(profile?.providerId || "");
  const groups = new Map();
  for (const item of catalog.models) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "");
    if (!id) continue;
    const providerId = String(item.providerId || "");
    if (!groups.has(providerId)) {
      groups.set(providerId, {
        providerId,
        providerName: String(item.providerName || providerId || "模型"),
        models: [],
      });
    }
    groups.get(providerId).models.push(item);
  }
  let html = `<option value="">跟随执行器</option>`;
  // 清单读不到 / 模型已被移除时保留原值，别让「打开编辑再保存」静默把模型清掉。
  const known = catalog.models.some(
    (item) =>
      String(item?.id || "") === selectedModel &&
      (!selectedProvider || String(item?.providerId || "") === selectedProvider),
  );
  if (selectedModel && !known) {
    html += `<option value="${attr(selectedModel)}" data-provider="${attr(
      selectedProvider,
    )}" selected>${esc(selectedModel)}（不在当前清单，保留原值）</option>`;
  }
  for (const group of groups.values()) {
    const options = group.models
      .map((item) => {
        const id = String(item.id);
        const selected =
          selectedModel === id && (!selectedProvider || selectedProvider === group.providerId);
        return `<option value="${attr(id)}" data-provider="${attr(group.providerId)}"${
          selected ? " selected" : ""
        }>${esc(id)}</option>`;
      })
      .join("");
    html += `<optgroup label="${attr(group.providerName)}">${options}</optgroup>`;
  }
  return html;
}

function reasoningOptionsMarkup(profile) {
  const selected = String(profile?.reasoning || "");
  return [
    `<option value="">跟随执行器</option>`,
    ...catalog.thinkingLevels.map(
      (level) =>
        `<option value="${attr(level)}"${selected === level ? " selected" : ""}>${esc(
          THINKING_LABELS[level] || level,
        )} · ${esc(level)}</option>`,
    ),
  ].join("");
}

/** 某个模型声明的思考档；没有模型 / 清单里找不到 = null（不限制）。 */
function levelsForModel(providerId, modelId) {
  if (!modelId) return null;
  const hit = catalog.models.find(
    (item) =>
      String(item?.id || "") === modelId &&
      (!providerId || String(item?.providerId || "") === providerId),
  );
  const levels = Array.isArray(hit?.thinkingLevels) ? hit.thinkingLevels.map(String) : [];
  return levels.length > 0 ? levels : null;
}

function formMarkup(profile) {
  const selected = new Set(Array.isArray(profile?.tools) ? profile.tools : catalog.tools);
  const tools = catalog.tools
    .map((tool) => toolCheckboxMarkup(tool, selected.has(tool), catalog.protocolTools.includes(tool)))
    .join("");
  const permission = String(profile?.permission || "");
  const permissionOptions = [
    ["", "跟随执行器"],
    ["read", "只读"],
    ["edit", "可改"],
    ["full", "全权"],
  ]
    .map(
      ([value, label]) =>
        `<option value="${attr(value)}"${permission === value ? " selected" : ""}>${esc(label)}</option>`,
    )
    .join("");
  const editing = Boolean(profile?.name);
  return `<div class="executor-form">
      <div class="modal-field">
        <span>配置名（文件名，不含 .md）</span>
        <input class="modal-input is-mono" id="wp-name" type="text" maxlength="64" spellcheck="false"
               value="${attr(profile?.name || "")}" placeholder="例如 reviewer"
               ${editing ? "readonly" : ""} />
      </div>
      <div class="modal-field">
        <span>一句话说明</span>
        <input class="modal-input" id="wp-description" type="text" maxlength="200" spellcheck="false"
               value="${attr(profile?.description || "")}" placeholder="例如只读审查：只给结论，不改文件" />
      </div>
      <div class="modal-field">
        <span>模型（跟随执行器 / 具体模型）</span>
        <select class="modal-input" id="wp-model">${modelOptionsMarkup(profile)}</select>
        <p class="modal-hint" id="wp-model-hint">${
          catalog.models.length === 0
            ? "读不到本机模型清单（providers.json）；先到设置 → 模型里配置供应商。"
            : "按单派活时的显式模型仍会覆盖这里的配置模型。"
        }</p>
      </div>
      <div class="modal-field">
        <span>思考档（只对执行器池 / 宿主生效；外部 CLI 不支持会被明确拒绝）</span>
        <select class="modal-input" id="wp-reasoning">${reasoningOptionsMarkup(profile)}</select>
      </div>
      <div class="modal-field">
        <span>人设 / system（多行；追加在全局工人人设之后）</span>
        <textarea class="modal-input executor-textarea" id="wp-system" rows="8" spellcheck="false"
                  placeholder="你是严格的只读审查员，先读再判，指出证据与风险。">${esc(
                    profile?.system || "",
                  )}</textarea>
      </div>
      <div class="modal-field">
        <span>工具面（只减不加；协议三件恒开）</span>
        <div class="wp-tool-grid">${tools}</div>
      </div>
      <div class="modal-field">
        <span>权限档（只对 CLI 执行器生效；pool / host 用工具收窄表达只读）</span>
        <select class="modal-input" id="wp-permission">${permissionOptions}</select>
      </div>
      <p class="modal-hint is-error" id="wp-error" hidden></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="modal-primary" type="button" id="wp-save">保存</button>
      </div>
    </div>`;
}

async function openEditor(name) {
  if (!enabled) return;
  if (!catalog.tools.length) {
    toast("配置工具目录还没读到，稍后再试");
    return;
  }
  let profile = null;
  if (name) {
    try {
      const response = await request(`/api/v1/agent/worker-profiles/${encodeURIComponent(name)}`, {
        cache: "no-store",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        toast(data.message || `读不到配置「${name}」`);
        return;
      }
      profile = data.profile || null;
    } catch (error) {
      if (error.message !== "forbidden") toast("读不到配置，稍后再试");
      return;
    }
  }
  openModal(
    profile ? `编辑工人配置 · ${profile.name}` : "新建工人配置",
    (body) => {
      body.innerHTML = formMarkup(profile);
      const errorLine = body.querySelector("#wp-error");
      const save = body.querySelector("#wp-save");
      const nameInput = body.querySelector("#wp-name");
      const descriptionInput = body.querySelector("#wp-description");
      const modelSelect = body.querySelector("#wp-model");
      const reasoningSelect = body.querySelector("#wp-reasoning");
      const modelHint = body.querySelector("#wp-model-hint");
      const systemInput = body.querySelector("#wp-system");
      const permissionSelect = body.querySelector("#wp-permission");
      /** 模型变了就按该模型声明的支持域收窄档位；没声明的模型不限制。 */
      const syncReasoningOptions = () => {
        if (!(reasoningSelect instanceof HTMLSelectElement)) return;
        const modelId = modelSelect instanceof HTMLSelectElement ? modelSelect.value.trim() : "";
        const providerId =
          modelSelect instanceof HTMLSelectElement
            ? modelSelect.selectedOptions?.[0]?.dataset.provider || ""
            : "";
        const levels = levelsForModel(providerId, modelId);
        const supported = levels ? new Set(levels) : null;
        for (const option of reasoningSelect.options) {
          if (!option.value) continue;
          option.disabled = Boolean(supported && !supported.has(option.value));
        }
        if (supported && reasoningSelect.value && !supported.has(reasoningSelect.value)) {
          reasoningSelect.value = "";
        }
        if (modelHint instanceof HTMLElement) {
          modelHint.textContent = supported
            ? `该模型支持：${levels.join(" / ")}`
            : modelId
              ? "这个模型没有声明思考档；按上游缺省。"
              : "按单派活时的显式模型仍会覆盖这里的配置模型。";
        }
      };
      modelSelect?.addEventListener("change", syncReasoningOptions);
      syncReasoningOptions();
      const setError = (message) => {
        if (!(errorLine instanceof HTMLElement)) return;
        errorLine.hidden = !message;
        errorLine.textContent = message || "";
      };
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
      save?.addEventListener("click", async () => {
        const value = nameInput instanceof HTMLInputElement ? nameInput.value.trim() : "";
        if (!value) {
          setError("先填配置名。");
          nameInput?.focus();
          return;
        }
        const tools = [...body.querySelectorAll("[data-profile-tool]")]
          .filter((input) => input instanceof HTMLInputElement && input.checked)
          .map((input) => input.getAttribute("data-profile-tool") || "")
          .filter(Boolean);
        if (save instanceof HTMLButtonElement) save.disabled = true;
        setError("");
        const modelId = modelSelect instanceof HTMLSelectElement ? modelSelect.value.trim() : "";
        const modelProvider =
          modelSelect instanceof HTMLSelectElement && modelId
            ? modelSelect.selectedOptions?.[0]?.dataset.provider || ""
            : "";
        const reasoning =
          reasoningSelect instanceof HTMLSelectElement ? reasoningSelect.value.trim() : "";
        try {
          const response = await request(
            `/api/v1/agent/worker-profiles/${encodeURIComponent(profile?.name || value)}`,
            {
              method: "PUT",
              body: JSON.stringify({
                description:
                  descriptionInput instanceof HTMLInputElement ? descriptionInput.value : "",
                system: systemInput instanceof HTMLTextAreaElement ? systemInput.value : "",
                tools,
                permission:
                  permissionSelect instanceof HTMLSelectElement ? permissionSelect.value : "",
                ...(modelId ? { model: modelId } : {}),
                ...(modelProvider ? { providerId: modelProvider } : {}),
                ...(reasoning ? { reasoning } : {}),
              }),
            },
          );
          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            setError(data.message || `没存成：HTTP ${response.status}`);
            return;
          }
          closeModal();
          toast(profile ? "配置已保存" : "配置已新建");
          await loadProfiles();
        } catch (error) {
          if (error.message !== "forbidden") setError(`没存成：${error.message}`);
        } finally {
          if (save instanceof HTMLButtonElement) save.disabled = false;
        }
      });
    },
    { className: "modal-wide" },
  );
}

async function deleteProfile(name) {
  const confirmed = await openConfirm({
    title: "删除工人配置",
    message: `删除「${name}」这个配置？`,
    detail: "只删除配置文件；已经派出的单按票面快照照旧跑完，不受影响。",
    confirmText: "删除",
    danger: true,
  });
  if (!confirmed) return;
  try {
    const response = await request(`/api/v1/agent/worker-profiles/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data.message || `没删成：HTTP ${response.status}`);
      return;
    }
    toast("配置已删除");
    await loadProfiles();
  } catch (error) {
    if (error.message !== "forbidden") toast("没删成，稍后再试");
  }
}

export async function wireWorkerProfiles() {
  const add = document.getElementById("worker-profile-add");
  const list = document.getElementById("worker-profile-list");
  add?.addEventListener("click", () => void openEditor(""));
  list?.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const edit = target.closest("[data-profile-edit]");
    if (edit) {
      void openEditor(edit.getAttribute("data-profile-edit") || "");
      return;
    }
    const remove = target.closest("[data-profile-delete]");
    if (remove) void deleteProfile(remove.getAttribute("data-profile-delete") || "");
  });
  await loadProfiles();
}
