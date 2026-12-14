/**
 * 供应商表单接线 / 保存 / 删除 / 密钥
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { el } from "./dom.js";
import { fetchModelCatalog, refreshModelPill } from "./hover-tip.js";
import { esc } from "./markdown.js";
import { request } from "./net.js";
import { setModalHint } from "./project-modal.js";
import { applyProviderSecretMode, fillProviderForm, hydrateProviderModels, nextProviderId, openProviderModelDialog, openPullModelsDialog, providerKeyEnv, renderProviderModelList, setProviderHint, setProviderKeyEnvHint } from "./provider-form.js";
import { currentProviderFormTarget, loadProviders, markProviderNav, providerById, providerErrorText, providerSecretErrorText, renderProviderDetail, renderProviderNav, showProviderTemplates, swapProviderDetail, templatePlan } from "./providers.js";
import { go } from "./route.js";
import { syncSegmented } from "./settings-atoms.js";
import { renderDefaultModelRow } from "./settings-reminders.js";
import { sidebarOpen, toggleSidebar } from "./shell.js";
import { state } from "./state.js";
import { closeModal, openModal, toast } from "./ui-atoms.js";

function wireProviderForm(host) {
  const hint = (text, isError = true) => setProviderHint(host, text, isError);
  const clear = () => hint("", false);

  for (const node of host.querySelectorAll("input, textarea")) {
    node.addEventListener("input", clear);
  }

  // 套餐切换（2026-11-13）：换地址 + 换套餐自带的模型清单 + 换申请 Key 的入口
  host.querySelector("#pv-plan")?.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-plan]");
    if (!button || button.getAttribute("aria-checked") === "true") return;
    const { template } = currentProviderFormTarget();
    if (!template) return;
    state.providerPlanId = button.dataset.plan;
    const plan = templatePlan(template, state.providerPlanId);
    for (const item of host.querySelectorAll("#pv-plan button")) {
      item.setAttribute("aria-checked", String(item === button));
    }
    syncSegmented(host.querySelector("#pv-plan"));
    const base = host.querySelector("#pv-base");
    if (base) base.value = plan.baseUrl;
    hydrateProviderModels(null);
    // 套餐自带的 keyEnv / defaultApi 跟着切换（2026-12-13）；没有就不动默认协议
    const planKeyEnv = plan.keyEnv || template.keyEnv || "";
    if (planKeyEnv) {
      const envNode = host.querySelector("#pv-keyenv");
      if (envNode) envNode.value = planKeyEnv;
    }
    if (plan.defaultApi) {
      state.providerDefaultApi =
        plan.defaultApi === "openai-responses" ? "openai-responses" : "openai-completions";
    }
    renderProviderModelList(host);
    const link = host.querySelector("#pv-keylink");
    const keyUrl = plan.keyUrl || template.keyUrl || "";
    if (link) {
      link.hidden = !keyUrl;
      if (keyUrl) link.href = keyUrl;
    }
    setProviderKeyEnvHint(host, planKeyEnv);
  });

  // 眼睛：按住时不让输入框失焦，点一下在 password / text 之间切
  host.querySelector("#pv-eye")?.addEventListener("mousedown", (event) => event.preventDefault());
  host.querySelector("#pv-eye")?.addEventListener("click", (event) => {
    const button = event.currentTarget;
    const input = host.querySelector("#pv-apikey");
    if (!input) return;
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    button.setAttribute("aria-pressed", String(show));
    button.setAttribute("aria-label", show ? "隐藏密钥" : "显示密钥");
    button.title = show ? "隐藏" : "显示";
    const showIcon = button.querySelector(".eye-show");
    const hideIcon = button.querySelector(".eye-hide");
    if (showIcon) showIcon.hidden = show;
    if (hideIcon) hideIcon.hidden = !show;
  });

  host.querySelector("#pv-back")?.addEventListener("click", () => showProviderTemplates());
  host.querySelector("#pv-cancel")?.addEventListener("click", () => {
    const { provider } = currentProviderFormTarget();
    if (provider) {
      // 编辑态取消 = 丢掉未保存输入，回到磁盘上的那份（原位填回，不重建）
      hydrateProviderModels(provider);
      fillProviderForm(host, provider, null);
      renderProviderModelList(host);
      return;
    }
    showProviderTemplates();
  });

  host.querySelector("#pv-add-model")?.addEventListener("click", () => openProviderModelDialog(host, -1));
  host.querySelector("#pv-pull-models")?.addEventListener("click", () => openPullModelsDialog(host));
  // 默认格式下拉（§2.4.3）：只改草稿里的默认值，不反推 / 不改任何已有覆盖
  host.querySelector("#pv-default-api")?.addEventListener("change", (event) => {
    state.providerDefaultApi =
      event.target.value === "openai-responses" ? "openai-responses" : "openai-completions";
    renderProviderModelList(host);
    hint("改默认只影响未单独覆盖的模型；不支持 Responses 的模型请单独设为 Chat Completions。", false);
  });
  host.querySelector("#pv-save")?.addEventListener("click", () => void saveProviderFlow());

  host.querySelector("#pv-delete")?.addEventListener("click", () => {
    const { provider } = currentProviderFormTarget();
    if (!provider) return;
    confirmDeleteProvider(provider);
  });
}

/**
 * 保存编排（2026-11-05；2026-12-13 删除「保存后自动拉清单」）：
 *   ① POST /agent/providers            基本信息 + 逐模型元数据（含前端生成的 id/keyEnv）
 *   ② PUT  /agent/providers/:id/secret 密钥（Key 框留空 = 不改）
 * 清单空也允许保存；拉模型改成用户在设置页显式点「拉取模型」。
 * ②失败但服务端没有该接口（404 / secrets_disabled）时，退回“只填变量名”的老形态。
 */
async function saveProviderFlow() {
  const host = document.getElementById("provider-detail");
  if (!host) return;
  const saveButton = host.querySelector("#pv-save");
  if (saveButton?.disabled) return;

  const { provider } = currentProviderFormTarget();
  const apiKey = (host.querySelector("#pv-apikey")?.value || "").trim();
  const values = providerFormValues(provider ? provider.id : "");
  const problem = providerFormError(values);
  if (problem) {
    setProviderHint(host, problem);
    return;
  }

  if (saveButton) saveButton.disabled = true;
  setProviderHint(host, "保存中…", false);
  try {
    // ① 基本信息（允许空清单：先建档，再逐个添加模型）
    const created = await postProvider(values);
    if (!created.response.ok) {
      setProviderHint(host, providerErrorText(created.data || {}, created.response.status));
      return;
    }
    const saved = created.data.provider || {};
    const providerId = saved.id || values.id || (provider && provider.id) || "";
    if (!providerId) {
      setProviderHint(host, "服务端没回供应商 id，刷新后再试。");
      return;
    }
    // 视图立刻切到这家：后面任一步失败，回来也是编辑态而不是“新建”
    state.providerView = { mode: "form", providerId, templateId: "" };
    // 列表先用本地回写，别等下一次 GET（②失败时左栏也不会缺这一行）
    state.providers = [
      ...(state.providers || []).filter((item) => item.id !== providerId),
      { ...saved, id: providerId },
    ];
    renderProviderNav();
    fillProviderForm(host, { ...saved, id: providerId }, null);
    if (apiKey) {
      const input = host.querySelector("#pv-apikey");
      if (input) input.value = apiKey;
    }

    // ② 密钥（留空 = 保留原 Key）
    let keyEnv = saved.keyEnv || values.keyEnv || providerKeyEnv(providerId);
    if (apiKey && state.providerSecretMode !== "env") {
      setProviderHint(host, "已保存，正在存密钥…", false);
      const secret = await putProviderSecret(providerId, apiKey);
      if (secret.response.ok) {
        state.providerSecretMode = "api";
        keyEnv = secret.data.keyEnv || keyEnv;
        applyProviderSecretMode(host);
        const envNode = host.querySelector("#pv-keyenv");
        if (envNode) envNode.value = keyEnv;
        const listed = (state.providers || []).find((item) => item.id === providerId);
        if (listed) listed.hasKey = true;
        renderProviderNav();
      } else if (secret.response.status === 404 || secret.data?.error === "secrets_disabled") {
        // 后端还没上线这个接口：降级成“密钥环境变量名”手输，不抛未捕获异常
        state.providerSecretMode = "env";
        applyProviderSecretMode(host);
        const envNode = host.querySelector("#pv-keyenv");
        if (envNode && !envNode.value.trim()) envNode.value = keyEnv;
        await reloadAfterProviderChange();
        setProviderHint(
          host,
          secret.data?.error === "unknown_provider"
            ? "先保存基本信息，再存密钥。"
            : `这版服务端还没有密钥直填接口：把 Key 写进 .env（变量名 ${keyEnv}），再保存。`,
          false,
        );
        return;
      } else {
        setProviderHint(host, providerSecretErrorText(secret.data, secret.response.status));
        return;
      }
    }

    toast(provider ? `已保存 ${values.name}` : `已添加 ${values.name}`);
    await reloadAfterProviderChange();
    setProviderHint(
      host,
      values.models.length ? "已保存" : "已保存。现在可以点「添加模型」并检测",
      false,
    );
  } finally {
    if (saveButton) saveButton.disabled = false;
  }
}

/** 表单校验（服务端仍会再拦一遍；这里只把明显问题挡在请求前） */
function providerFormError(values) {
  if (!values.name) return "给供应商起个名字。";
  if (!/^https?:\/\/\S+$/i.test(values.baseUrl)) {
    return "Base URL 要写完整地址（http:// 或 https://）。";
  }
  if (!/^[A-Z_][A-Z0-9_]*$/.test(values.keyEnv)) {
    return "变量名只能是大写字母、数字、下划线，且不以数字开头（如 DASHSCOPE_API_KEY）。";
  }
  return "";
}

function parseModelText(text) {
  if (Array.isArray(text)) return text.map((item) => String(item).trim()).filter(Boolean);
  return String(text || "")
    .split(/[\n,，]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 草稿列表 → 接口字段；没配的元数据不下发（服务端按默认值解释）。
 *  `defaultApi` 是本次要写入的存储值（null = 跟随缺省）：只把与它不同的模型写进覆盖。 */
function providerModelPayload(models, defaultApi = null) {
  const ids = [];
  const modelMeta = {};
  const modelThinkingLevels = {};
  const modelApis = {};
  for (const model of models || []) {
    if (!model.id) continue;
    ids.push(model.id);
    if (Number.isInteger(model.contextWindow) || Number.isInteger(model.maxTokens)) {
      const meta = {};
      if (Number.isInteger(model.contextWindow)) meta.contextWindow = model.contextWindow;
      if (Number.isInteger(model.maxTokens)) meta.maxTokens = model.maxTokens;
      modelMeta[model.id] = meta;
    }
    if (Array.isArray(model.thinkingLevels) && model.thinkingLevels.length) {
      modelThinkingLevels[model.id] = [...model.thinkingLevels];
    }
    // 稀疏：只写与默认不同的覆盖；{} = 全部跟随默认
    if (model.api && model.api !== defaultApi) modelApis[model.id] = model.api;
  }
  return { models: ids, modelMeta, modelThinkingLevels, modelApis };
}

function providerFormValues(editingId) {
  const name = (document.getElementById("pv-name")?.value || "").trim();
  const baseUrl = (document.getElementById("pv-base")?.value || "").trim();
  // 存储值：null = 删除字段（缺省 Chat Completions）；只有显式 Responses 才落盘
  const defaultApi =
    (document.getElementById("pv-default-api")?.value || "") === "openai-responses"
      ? "openai-responses"
      : null;
  const { models, modelMeta, modelThinkingLevels, modelApis } = providerModelPayload(
    state.providerModels,
    defaultApi,
  );
  const keyEnvInput = (document.getElementById("pv-keyenv")?.value || "").trim();
  // 空清单显式允许：先建档（拿 key），再逐个添加并检测模型
  const base = {
    name,
    baseUrl,
    defaultApi,
    models,
    modelMeta,
    modelThinkingLevels,
    modelApis,
    allowEmptyModels: true,
  };
  if (editingId) {
    const provider = providerById(editingId);
    // 编辑时 keyEnv 默认沿用磁盘上的那个；只有退回 env 形态才读手输框
    const keyEnv =
      state.providerSecretMode === "env"
        ? keyEnvInput || provider?.keyEnv || ""
        : provider?.keyEnv || providerKeyEnv(editingId);
    // id 不能改：编辑时把原 id 一并带上，服务端会拒绝 previousId ≠ id
    return { ...base, id: editingId, previousId: editingId, keyEnv };
  }
  // 新建：id/keyEnv 前端先定下来（服务端同一套 slug 规则），② 才有 id 可用
  const { template } = currentProviderFormTarget();
  const id = nextProviderId(
    name || "provider",
    template && template.id !== "custom" ? template.id : "",
  );
  // 新建时以表单里的 keyEnv 为准：模板可带共享变量名（如 OPENCODE_API_KEY，2026-12-13）；
  // 没填才退回本供应商专用变量。api 模式下这个输入框也已被 fillProviderForm 填好值。
  const keyEnv = keyEnvInput || providerKeyEnv(id);
  return { ...base, id, keyEnv };
}

/** 删除确认（复用 .modal，确认钮走 destructive 色；不用 window.confirm） */
function confirmDeleteProvider(provider) {
  // 删掉后会发生什么先说清（2026-11-23 起默认 / 在用 / 最后一家都能删）
  const withModels = (state.providers || []).filter(
    (item) => Array.isArray(item.models) && item.models.length > 0,
  );
  // "最后一家"按还有模型的算：空清单供应商本来就供不了模型
  const lastOne =
    withModels.length <= 1 && Array.isArray(provider.models) && provider.models.length > 0;
  const outcome = lastOne
    ? "这是最后一家能用的供应商：删掉后没有可用模型，对话会走 mock 回显。"
    : "";
  openModal("删除供应商", (body) => {
    body.innerHTML = `
      <p class="modal-desc">删除「${esc(provider.name)}」之后不能撤销。</p>
      ${outcome ? `<p class="modal-hint">${esc(outcome)}</p>` : ""}
      <p class="modal-hint" id="pv-del-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="modal-danger" type="button" id="pv-del-confirm">删除</button>
      </div>`;

    const hint = body.querySelector("#pv-del-hint");
    const confirm = body.querySelector("#pv-del-confirm");
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
    confirm?.addEventListener("click", async () => {
      if (confirm.disabled) return;
      confirm.disabled = true;
      try {
        const response = await request(`/api/v1/agent/providers/${encodeURIComponent(provider.id)}`, {
          method: "DELETE",
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          setModalHint(hint, providerErrorText(data, response.status));
          confirm.disabled = false;
          return;
        }
        closeModal();
        toast(`已删除 ${provider.name}`);
        state.providerView = { mode: "empty", providerId: "", templateId: "" };
        await reloadAfterProviderChange();
      } catch (error) {
        if (error.message === "forbidden") {
          closeModal(); // 令牌门在最上层，别让模态挡住它
          return;
        }
        setModalHint(hint, `没删成：${error.message}`);
        confirm.disabled = false;
      }
    });
  });
}

/** 左栏点行：选中并展开右栏表单。
 *  单入单出（2026-12-14）：左栏选中态当场换；右栏淡出 → 换成这一家 → 淡入。 */
function openProviderForm(providerId) {
  const provider = providerById(providerId);
  if (!provider) return;
  const view = state.providerView || {};
  if (view.mode === "form" && view.providerId === provider.id) return; // 点当前这家
  markProviderNav(provider.id);
  swapProviderDetail({
    structureChanges: view.mode !== "form",
    swap: () => {
      state.providerView = { mode: "form", providerId: provider.id, templateId: "" };
      renderProviderNav();
      renderProviderDetail({ animate: false, quiet: true });
    },
  });
}

async function postProvider(payload) {
  try {
    const response = await request("/api/v1/agent/providers", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } catch (error) {
    if (error.message === "forbidden") {
      return { response: { ok: false, status: 403 }, data: { message: "需要访问令牌" } };
    }
    return { response: { ok: false, status: 0 }, data: { message: error.message } };
  }
}

/** 直填密钥（2026-11-05 契约）：body 只有 apiKey，响应不回显密钥值 */
async function putProviderSecret(providerId, apiKey) {
  try {
    const response = await request(
      `/api/v1/agent/providers/${encodeURIComponent(providerId)}/secret`,
      { method: "PUT", body: JSON.stringify({ apiKey }) },
    );
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } catch (error) {
    if (error.message === "forbidden") {
      return { response: { ok: false, status: 403 }, data: { message: "需要访问令牌" } };
    }
    return { response: { ok: false, status: 0 }, data: { message: error.message } };
  }
}

/** 供应商改了之后：列表、默认模型行、composer 标签一起刷新 */
async function reloadAfterProviderChange() {
  await loadProviders();
  try {
    state.modelCatalog = await fetchModelCatalog();
    renderDefaultModelRow(state.modelCatalog);
    // 2026-11-19：默认模型行读全局；pill 读当前会话，别把会话模型盖成全局。
    void refreshModelPill();
  } catch {
    /* 读不到就保留旧显示 */
  }
}

el.openSettings.addEventListener("click", () => go("settings"));
el.closeSettings.addEventListener("click", () => go("chat"));
el.toggleSidebar.addEventListener("click", toggleSidebar);
el.toggleSidebar.setAttribute("aria-expanded", String(sidebarOpen()));

export { confirmDeleteProvider, openProviderForm, parseModelText, postProvider, providerFormError, providerFormValues, providerModelPayload, putProviderSecret, reloadAfterProviderChange, saveProviderFlow, wireProviderForm };
