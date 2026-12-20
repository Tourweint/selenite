/**
 * 阶段 2.6 任务模板前端入口（2026-12-20）。
 *
 * 入口只在电脑端新建任务草稿页 + 任务观察面板 / 任务详情「存为模板」：
 * - 草稿页 #draft-template-chip：按当前项目列适用模板；单步 → 预填输入框；
 *   多步 → 只读模板卡 + 确认建票（POST /task-templates/:id/apply，applicationId 幂等）；
 * - 管理模板弹层（手建 / 编辑 / 删除，最多 5 步，依赖只能选前面步骤）；
 * - 草稿页「存为模板」/ 编排树「存为模板」复用同一编辑弹层；
 * - 刷新恢复：模板在 → 单步重新预填 / 多步重画模板卡；404 / 开关关 → 清 templateId 退回普通草稿；
 * - 不调模型、不改会话 prompt、不新增总管工具；纯函数在 task-template-view.js。
 */

import { addError } from "./chat-notice.js";
import {
  discardDraftTask,
  openConversation,
  setDraftTaskOverride,
  setDraftTaskTemplate,
} from "./chat-open.js";
import { mainDrafts } from "./composer-drafts.js";
import { syncSendEnabled } from "./composer-send.js";
import { el } from "./dom.js";
import { esc } from "./markdown.js";
import { request } from "./net.js";
import { resize } from "./plus-menu.js";
import { updateHomeMode } from "./shell.js";
import { go } from "./route.js";
import { state } from "./state.js";
import {
  applicableTemplates,
  assembleStepRequirement,
  restoreTemplateDraftAction,
  templateCardView,
  templateDraftFromDraftRequirement,
  templateDraftFromOrchestration,
} from "./task-template-view.js";
import { closeModal, closePopover, openConfirm, openModal, openPopover, toast } from "./ui-atoms.js";

const CARD_ID = "task-template-card";
const TRIGGER_ID = "draft-template-trigger";
const MENU_ID = "draft-template-menu";
const CHIP_ID = "draft-template-chip";

let cardTemplate = null;
let cardApplicationId = "";
let cardBusy = false;
// 单步模板写进输入框的预填原文；选多步模板时若输入框仍是这份旧预填，清掉再出卡，
// 避免同屏同时出现旧预填文字和新模板卡（2026-12-20 浏览器回归观察项）。
let singlePrefillText = "";

function disabled() {
  return state.capabilities.taskTemplates === false;
}

function uuid() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    /* 继续兜底 */
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function errorTextOf(data, status) {
  const error = typeof data?.error === "string" ? data.error : "";
  if (error === "task_templates_disabled") return "任务模板未开启。";
  if (error === "template_not_found") return "模板不存在或已被删除。";
  if (error === "project_mismatch") return "这个模板绑定的是另一个项目，不能在当前项目套用。";
  if (error === "ticket_creation_failed") return "建票失败，请稍后再试。";
  if (error === "dispatch_disabled") return "派活未开启。";
  if (error === "storage_unavailable") return "本地存储不可用，请稍后再试。";
  if (error === "invalid_dependency_order") return "依赖只能指向排在它前面的步骤。";
  if (error === "bad_request") return typeof data?.message === "string" && data.message.trim() ? data.message.trim() : "请求字段不合法";
  if (typeof data?.message === "string" && data.message.trim()) return data.message.trim();
  if (status === 403) return "鉴权失败";
  return `请求失败（HTTP ${status}）`;
}

function currentProjectId() {
  return String(state.draftTask?.projectId || "").trim();
}

function restoreInput(text) {
  if (!el.input) return;
  el.input.value = typeof text === "string" ? text : "";
  resize();
  syncSendEnabled();
  mainDrafts.saveNow();
}

function clearTemplateBits() {
  if (!state.draftTask) return;
  setDraftTaskTemplate({ templateId: "", templateApplicationId: "" });
}

function removeCard() {
  const card = document.getElementById(CARD_ID);
  if (card) card.remove();
  if (el.empty) el.empty.hidden = false;
  if (card) updateHomeMode({ animate: false });
}

function clearCardState() {
  removeCard();
  cardTemplate = null;
  cardApplicationId = "";
  cardBusy = false;
}

async function loadTemplates(project) {
  const query = project ? `?project=${encodeURIComponent(project)}` : "";
  const response = await request(`/api/v1/agent/task-templates${query}`, {
    cache: "no-store",
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.ok) throw new Error(errorTextOf(data, response.status));
  return Array.isArray(data.templates) ? data.templates : [];
}

function applyTemplateDefaults(template) {
  const draft = state.draftTask;
  if (!draft || state.capabilities.taskExecutorPicker === false) return;
  const existing = draft.override && typeof draft.override === "object" ? draft.override : {};
  if (Object.keys(existing).length > 0) return;
  const defaults = {};
  for (const key of ["executor", "model", "providerId"]) {
    if (typeof template?.[key] === "string" && template[key].trim()) {
      defaults[key] = template[key].trim();
    }
  }
  if (Object.keys(defaults).length > 0) setDraftTaskOverride(defaults);
}

function setCardError(text) {
  const card = document.getElementById(CARD_ID);
  if (!card) return;
  const node = card.querySelector(".tt-error");
  if (!node) return;
  node.textContent = text || "";
  node.hidden = !text;
}

function setCardBusy(value) {
  cardBusy = value;
  const card = document.getElementById(CARD_ID);
  if (!card) return;
  for (const button of card.querySelectorAll("button")) button.disabled = value;
}

function renderTemplateCard(template, applicationId) {
  if (!template || disabled()) return;
  cardTemplate = template;
  cardApplicationId = applicationId;
  const view = templateCardView(template, state.draftTask?.override || {});
  let card = document.getElementById(CARD_ID);
  if (!card) {
    card = document.createElement("section");
    card.id = CARD_ID;
    card.className = "task-template-card";
    card.setAttribute("aria-label", "任务模板");
    el.thread.append(card);
  }
  card.replaceChildren();
  if (el.empty) el.empty.hidden = true;
  updateHomeMode({ animate: false });

  const head = document.createElement("header");
  head.className = "tt-head";
  const title = document.createElement("div");
  title.className = "tt-title";
  const titleText = document.createElement("span");
  titleText.textContent = view.name || "任务模板";
  const badge = document.createElement("span");
  badge.className = "tt-badge";
  badge.textContent = `${view.steps.length} 步`;
  title.append(titleText, badge);
  head.append(title);
  if (view.description) {
    const desc = document.createElement("p");
    desc.className = "tt-desc";
    desc.textContent = view.description;
    head.append(desc);
  }
  card.append(head);

  const meta = document.createElement("div");
  meta.className = "tt-meta";
  meta.textContent = `适用项目：${view.projectId ? view.projectId : "通用"} · 生效执行器：${view.effectiveExecutor || "跟随默认"}${view.model ? ` · ${view.model}` : ""}`;
  card.append(meta);

  const list = document.createElement("ol");
  list.className = "tt-steps";
  for (const step of view.steps) {
    const li = document.createElement("li");
    li.className = "tt-step";
    const stepHead = document.createElement("div");
    stepHead.className = "tt-step-head";
    const stepTitle = document.createElement("strong");
    stepTitle.textContent = `${step.index}. ${step.title}`;
    stepHead.append(stepTitle);
    if (step.dependencyLabels.length > 0) {
      const deps = document.createElement("span");
      deps.className = "tt-deps";
      deps.textContent = `依赖：${step.dependencyLabels.map((item) => item.title).join(" / ")}`;
      stepHead.append(deps);
    }
    li.append(stepHead);
    const instruction = document.createElement("p");
    instruction.className = "tt-instruction";
    instruction.textContent = step.instruction;
    li.append(instruction);
    if (step.doneWhen) {
      const done = document.createElement("p");
      done.className = "tt-done";
      done.textContent = `完成标准：${step.doneWhen}`;
      li.append(done);
    }
    if (step.writes.length > 0) {
      const writes = document.createElement("p");
      writes.className = "tt-writes";
      writes.textContent = `预计写入范围：${step.writes.join("、")}`;
      li.append(writes);
    }
    list.append(li);
  }
  card.append(list);

  const error = document.createElement("p");
  error.className = "tt-error";
  error.hidden = true;
  card.append(error);

  const actions = document.createElement("footer");
  actions.className = "tt-actions";
  const confirmButton = document.createElement("button");
  confirmButton.type = "button";
  confirmButton.className = "btn-primary tt-confirm";
  confirmButton.textContent = "确认建票";
  confirmButton.addEventListener("click", () => void confirmApply());
  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.className = "ghost";
  cancelButton.textContent = "取消";
  cancelButton.addEventListener("click", () => cancelTemplateCard());
  actions.append(confirmButton, cancelButton);
  card.append(actions);
  setCardBusy(cardBusy);
}

async function confirmApply() {
  if (cardBusy || !cardTemplate || disabled()) return;
  if (!state.draftTask) return;
  const template = cardTemplate;
  if (!cardApplicationId) {
    cardApplicationId = uuid();
    setDraftTaskTemplate({ templateId: template.templateId, templateApplicationId: cardApplicationId });
  }
  setCardError("");
  setCardBusy(true);
  const draft = state.draftTask;
  const override = draft.override || {};
  const pickerOn = state.capabilities.taskExecutorPicker !== false;
  const body = {
    applicationId: cardApplicationId,
    ...(draft.projectId ? { project: draft.projectId } : {}),
    ...(pickerOn
      ? {
          ...(override.executor ? { executor: override.executor } : {}),
          ...(override.model ? { model: override.model } : {}),
          ...(override.providerId ? { providerId: override.providerId } : {}),
        }
      : {}),
  };
  try {
    const response = await request(
      `/api/v1/agent/task-templates/${encodeURIComponent(template.templateId)}/apply`,
      {
        method: "POST",
        body: JSON.stringify(body),
        timeoutMs: 30000,
      },
    );
    const data = await response.json().catch(() => ({}));
    if (response.ok && data?.ok) {
      clearCardState();
      state.ticketsFetchedAt = 0;
      discardDraftTask();
      toast("已按模板建票");
      if (data.conversationId) {
        void openConversation(data.conversationId, { force: true });
      } else {
        go("tasks");
      }
      return;
    }
    const error = typeof data?.error === "string" ? data.error : "";
    if (response.status === 404 || error === "task_templates_disabled" || error === "template_not_found") {
      clearCardState();
      clearTemplateBits();
      addError(errorTextOf(data, response.status));
      return;
    }
    if (error === "ticket_creation_failed" || response.status === 502) {
      // 已成功的 requestId 回执保留；再次确认换新 applicationId。
      const nextId = uuid();
      cardApplicationId = nextId;
      setDraftTaskTemplate({ templateId: template.templateId, templateApplicationId: nextId });
      setCardError(errorTextOf(data, response.status));
      return;
    }
    setCardError(errorTextOf(data, response.status));
  } catch (caught) {
    setCardError(`建票失败：${caught?.message === "forbidden" ? "鉴权失败" : caught?.message || "网络错误"}`);
  } finally {
    setCardBusy(false);
  }
}

function cancelTemplateCard() {
  if (cardBusy) return;
  clearCardState();
  clearTemplateBits();
}

function applyTemplate(template) {
  if (!state.draftTask || disabled() || !template) return;
  const steps = Array.isArray(template.steps) ? template.steps : [];
  if (steps.length === 1) {
    clearCardState();
    const requirement = assembleStepRequirement(steps[0]);
    restoreInput(requirement);
    singlePrefillText = requirement;
    applyTemplateDefaults(template);
    setDraftTaskTemplate({ templateId: template.templateId, templateApplicationId: "" });
    toast(`已套用模板：${template.name}`);
    return;
  }
  if (steps.length >= 2) {
    clearCardState();
    if (singlePrefillText && String(el.input?.value ?? "") === singlePrefillText) {
      restoreInput("");
    }
    singlePrefillText = "";
    const applicationId = uuid();
    setDraftTaskTemplate({ templateId: template.templateId, templateApplicationId: applicationId });
    renderTemplateCard(template, applicationId);
  }
}

function closeMenu() {
  const menu = document.getElementById(MENU_ID);
  const trigger = document.getElementById(TRIGGER_ID);
  if (menu && trigger && !menu.hidden) closePopover(menu, trigger);
}

function openManagerFromMenu() {
  closeMenu();
  openTemplateManager();
}

function openEditorFromDraftInput() {
  closeMenu();
  const text = String(el.input?.value ?? "").trim();
  if (!text) {
    toast("先写一句要办的事，再存为模板。");
    return;
  }
  const body = templateDraftFromDraftRequirement(text, currentProjectId());
  if (!body) return;
  openTemplateEditor({ body, source: "draft" });
}

function renderMenu(templates, loading) {
  const menu = document.getElementById(MENU_ID);
  if (!menu) return;
  menu.replaceChildren();
  const listWrap = document.createElement("div");
  listWrap.className = "tt-menu-list";
  if (loading) {
    const note = document.createElement("div");
    note.className = "tt-menu-note";
    note.textContent = "正在读取模板…";
    listWrap.append(note);
  } else {
    const applicable = applicableTemplates(templates, currentProjectId());
    if (applicable.length === 0) {
      const note = document.createElement("div");
      note.className = "tt-menu-note";
      note.textContent = "还没有适用当前项目的模板：点下方「管理模板」新建，或在草稿页把当前输入存为模板。";
      listWrap.append(note);
    } else {
      for (const template of applicable) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "tt-menu-item";
        item.dataset.templateId = template.templateId;
        const name = document.createElement("span");
        name.className = "tt-menu-name";
        name.textContent = template.name;
        const meta = document.createElement("span");
        meta.className = "tt-menu-meta";
        const count = Array.isArray(template.steps) ? template.steps.length : 0;
        meta.textContent = `${count} 步${template.projectId ? "" : " · 通用"}`;
        item.append(name, meta);
        item.title = template.description || template.name;
        item.addEventListener("click", () => {
          applyTemplate(template);
          closeMenu();
        });
        listWrap.append(item);
      }
    }
  }
  menu.append(listWrap);

  const footer = document.createElement("div");
  footer.className = "tt-menu-footer";
  const saveDraft = document.createElement("button");
  saveDraft.type = "button";
  saveDraft.className = "ghost tt-menu-action";
  saveDraft.textContent = "把当前输入存为模板";
  saveDraft.disabled = !String(el.input?.value ?? "").trim();
  saveDraft.addEventListener("click", openEditorFromDraftInput);
  const manage = document.createElement("button");
  manage.type = "button";
  manage.className = "ghost tt-menu-action";
  manage.textContent = "管理模板";
  manage.addEventListener("click", openManagerFromMenu);
  footer.append(saveDraft, manage);
  menu.append(footer);
}

let menuTemplates = [];
let menuLoading = false;

async function refreshMenu() {
  if (!state.draftTask) return;
  menuLoading = true;
  renderMenu(menuTemplates, true);
  try {
    menuTemplates = await loadTemplates(currentProjectId());
  } catch (error) {
    addError(error instanceof Error ? error.message : "模板读取失败");
    menuTemplates = [];
  } finally {
    menuLoading = false;
    const menu = document.getElementById(MENU_ID);
    if (menu && !menu.hidden) renderMenu(menuTemplates, false);
  }
}

function projectOptionsHtml(currentId) {
  const items = Array.isArray(state.switcher?.items) ? state.switcher.items : [];
  const options = [`<option value="">通用（所有项目可用）</option>`];
  const seen = new Set();
  for (const item of items) {
    const id = String(item?.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = String(item?.name || id);
    options.push(
      `<option value="${esc(id)}"${id === currentId ? " selected" : ""}>${esc(label)}</option>`,
    );
  }
  if (currentId && !seen.has(currentId)) {
    options.push(`<option value="${esc(currentId)}" selected>${esc(currentId)}</option>`);
  }
  return options.join("");
}

function nextRef(steps) {
  const used = new Set(steps.map((step) => step.ref));
  for (let i = 0; i < 26; i += 1) {
    const ref = String.fromCharCode(97 + i);
    if (!used.has(ref)) return ref;
  }
  return `s${steps.length + 1}`;
}

function stepsFromInitial(initial) {
  const steps = Array.isArray(initial?.steps) ? initial.steps : [];
  const refByStepId = new Map();
  steps.forEach((step, index) => {
    if (typeof step?.stepId === "string" && step.stepId) {
      refByStepId.set(step.stepId, String.fromCharCode(97 + index));
    }
  });
  return steps.map((step, index) => {
    const dependsOn = Array.isArray(step?.dependsOn)
      ? step.dependsOn
          .map((dep) => {
            if (typeof dep !== "string") return "";
            return refByStepId.get(dep) || dep;
          })
          .filter(Boolean)
      : [];
    return {
      ref: typeof step?.ref === "string" && step.ref.trim() ? step.ref.trim() : String.fromCharCode(97 + index),
      title: typeof step?.title === "string" ? step.title : "",
      instruction: typeof step?.instruction === "string" ? step.instruction : "",
      doneWhen: typeof step?.doneWhen === "string" ? step.doneWhen : "",
      writesText: Array.isArray(step?.writes) ? step.writes.join("\n") : "",
      dependsOn,
    };
  });
}

function parseWritesText(text) {
  return String(text ?? "")
    .split(/[\n,，、]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 新建 / 编辑模板弹层。
 * initial: { templateId?, body?, source? }
 */
function openTemplateEditor(initial = {}) {
  if (disabled()) {
    toast("任务模板未开启。");
    return;
  }
  const editingId = typeof initial.templateId === "string" ? initial.templateId : "";
  const source = initial.source || initial.body?.source || "manual";
  const body = initial.body || {};
  let steps = stepsFromInitial(body);
  if (steps.length === 0) {
    steps = [{ ref: "a", title: "", instruction: "", doneWhen: "", writesText: "", dependsOn: [] }];
  }
  const initialProject = (() => {
    if (typeof body.projectId === "string") return body.projectId;
    if (typeof body.project === "string") return body.project;
    return currentProjectId();
  })();

  openModal(editingId ? "编辑任务模板" : "新建任务模板", (host) => {
    host.innerHTML = `
      <div class="tt-editor">
        <label class="tt-field"><span>名称（≤80 字）</span>
          <input class="modal-input" id="tt-name" type="text" maxlength="80" value="${esc(body.name || "")}" placeholder="例：调研→方案→实现→验证" /></label>
        <label class="tt-field"><span>说明（≤500 字，可空）</span>
          <input class="modal-input" id="tt-desc" type="text" maxlength="500" value="${esc(body.description || "")}" /></label>
        <label class="tt-field"><span>适用项目</span>
          <select class="modal-input" id="tt-project">${projectOptionsHtml(initialProject)}</select></label>
        <div class="tt-row">
          <label class="tt-field"><span>执行器缺省（可空）</span>
            <input class="modal-input" id="tt-executor" type="text" value="${esc(body.executor || "")}" placeholder="跟随全局默认" /></label>
          <label class="tt-field"><span>模型缺省（可空）</span>
            <input class="modal-input" id="tt-model" type="text" value="${esc(body.model || "")}" /></label>
          <label class="tt-field"><span>供应商缺省（可空）</span>
            <input class="modal-input" id="tt-provider" type="text" value="${esc(body.providerId || "")}" /></label>
        </div>
        ${body.warning ? `<p class="modal-hint" data-tt-warning>${esc(body.warning)}</p>` : ""}
        <div class="tt-steps-head"><span>步骤（1–5 步；依赖只能选排在前面且已包含的步骤）</span>
          <button class="ghost" type="button" id="tt-add-step">加一步</button></div>
        <div id="tt-steps-host"></div>
        <p class="tt-editor-error" id="tt-editor-error" hidden></p>
        <div class="modal-actions">
          <button class="ghost" type="button" data-tt-cancel>取消</button>
          <button class="btn-primary" type="button" id="tt-save">保存模板</button>
        </div>
      </div>`;
    const stepsHost = host.querySelector("#tt-steps-host");
    const errorNode = host.querySelector("#tt-editor-error");
    const addButton = host.querySelector("#tt-add-step");

    const setError = (text) => {
      errorNode.hidden = !text;
      errorNode.textContent = text || "";
    };

    const renderSteps = () => {
      stepsHost.replaceChildren();
      steps.forEach((step, index) => {
        const block = document.createElement("div");
        block.className = "tt-step-edit";
        block.dataset.ref = step.ref;
        const head = document.createElement("div");
        head.className = "tt-step-edit-head";
        const label = document.createElement("strong");
        label.textContent = `第 ${index + 1} 步 · ref ${step.ref}`;
        head.append(label);
        if (steps.length > 1) {
          const remove = document.createElement("button");
          remove.type = "button";
          remove.className = "ghost tt-step-remove";
          remove.textContent = "删除这步";
          remove.addEventListener("click", () => {
            const removedRef = step.ref;
            steps.splice(index, 1);
            for (const later of steps) {
              later.dependsOn = later.dependsOn.filter((dep) => dep !== removedRef);
            }
            renderSteps();
          });
          head.append(remove);
        }
        block.append(head);

        const field = (tag, labelText, value, onInput, extra = {}) => {
          const wrap = document.createElement("label");
          wrap.className = "tt-field";
          const span = document.createElement("span");
          span.textContent = labelText;
          let input;
          if (tag === "textarea") {
            input = document.createElement("textarea");
            input.className = "modal-input tt-textarea";
            input.rows = extra.rows || 2;
          } else {
            input = document.createElement("input");
            input.className = "modal-input";
            input.type = "text";
            if (extra.maxLength) input.maxLength = extra.maxLength;
          }
          input.value = value;
          input.addEventListener("input", () => onInput(input.value));
          wrap.append(span, input);
          return wrap;
        };

        block.append(
          field("input", "标题（≤80 字）", step.title, (value) => { step.title = value; }, { maxLength: 80 }),
          field("textarea", "执行要求（≤4000 字）", step.instruction, (value) => { step.instruction = value; }, { rows: 3 }),
          field("input", "完成标准（≤500 字，可空）", step.doneWhen, (value) => { step.doneWhen = value; }, { maxLength: 500 }),
          field("textarea", "写入范围（一行一条，≤20 条）", step.writesText, (value) => { step.writesText = value; }, { rows: 2 }),
        );
        const deps = document.createElement("div");
        deps.className = "tt-deps-edit";
        const depLabel = document.createElement("span");
        depLabel.textContent = "依赖（只列前面步骤）";
        deps.append(depLabel);
        const candidates = steps.slice(0, index);
        if (candidates.length === 0) {
          const none = document.createElement("span");
          none.className = "tt-deps-none";
          none.textContent = "无";
          deps.append(none);
        } else {
          for (const candidate of candidates) {
            const depWrap = document.createElement("label");
            depWrap.className = "tt-dep-option";
            const box = document.createElement("input");
            box.type = "checkbox";
            box.checked = step.dependsOn.includes(candidate.ref);
            box.addEventListener("change", () => {
              const set = new Set(step.dependsOn);
              if (box.checked) set.add(candidate.ref);
              else set.delete(candidate.ref);
              step.dependsOn = [...set];
            });
            const text = document.createElement("span");
            text.textContent = `${candidate.ref} · ${candidate.title.trim() || "（未命名）"}`;
            depWrap.append(box, text);
            deps.append(depWrap);
          }
        }
        block.append(deps);
        stepsHost.append(block);
      });
      addButton.disabled = steps.length >= 5;
    };

    addButton.addEventListener("click", () => {
      if (steps.length >= 5) return;
      steps.push({ ref: nextRef(steps), title: "", instruction: "", doneWhen: "", writesText: "", dependsOn: [] });
      renderSteps();
    });
    host.querySelector("[data-tt-cancel]")?.addEventListener("click", closeModal);
    renderSteps();

    const saveButton = host.querySelector("#tt-save");
    saveButton.addEventListener("click", async () => {
      const name = String(host.querySelector("#tt-name")?.value ?? "").trim();
      if (!name) {
        setError("名称不能为空");
        return;
      }
      if (steps.length < 1 || steps.length > 5) {
        setError("步骤需要 1–5 步");
        return;
      }
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index];
        if (!step.title.trim() || !step.instruction.trim()) {
          setError(`第 ${index + 1} 步的标题和执行要求不能为空`);
          return;
        }
      }
      const project = String(host.querySelector("#tt-project")?.value ?? "").trim();
      const executor = String(host.querySelector("#tt-executor")?.value ?? "").trim();
      const model = String(host.querySelector("#tt-model")?.value ?? "").trim();
      const providerId = String(host.querySelector("#tt-provider")?.value ?? "").trim();
      const description = String(host.querySelector("#tt-desc")?.value ?? "").trim();
      const payload = {
        name,
        description,
        ...(project ? { project } : {}),
        ...(executor ? { executor } : {}),
        ...(model ? { model } : {}),
        ...(providerId ? { providerId } : {}),
        steps: steps.map((step) => ({
          ref: step.ref,
          title: step.title.trim(),
          instruction: step.instruction.trim(),
          doneWhen: step.doneWhen.trim(),
          writes: parseWritesText(step.writesText).slice(0, 20),
          dependsOn: step.dependsOn.filter((dep) => steps.slice(0, steps.indexOf(step)).some((item) => item.ref === dep)),
        })),
        source,
      };
      setError("");
      saveButton.disabled = true;
      try {
        const response = await request(
          editingId
            ? `/api/v1/agent/task-templates/${encodeURIComponent(editingId)}`
            : "/api/v1/agent/task-templates",
          {
            method: editingId ? "PUT" : "POST",
            body: JSON.stringify(payload),
          },
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data?.ok) {
          setError(errorTextOf(data, response.status));
          return;
        }
        closeModal();
        toast(editingId ? "模板已保存" : "模板已创建");
        menuTemplates = [];
        if (state.draftTask) {
          const menu = document.getElementById(MENU_ID);
          if (menu && !menu.hidden) void refreshMenu();
        }
        if (initial.fromManager) setTimeout(() => openTemplateManager(), 160);
      } catch (caught) {
        setError(`保存失败：${caught?.message === "forbidden" ? "鉴权失败" : caught?.message || "网络错误"}`);
      } finally {
        saveButton.disabled = false;
      }
    });
  }, { className: "modal-wide" });
}

function openTemplateManager() {
  if (disabled()) return;
  openModal("任务模板", (host) => {
    host.innerHTML = `
      <div class="tt-manager">
        <div class="tt-manager-head">
          <p class="modal-desc">把常用流程存成模板：下次在新建任务页选它，单步直接预填，多步确认后一次性建出票树。</p>
          <button class="btn-primary" type="button" id="tt-new">新建模板</button>
        </div>
        <div class="tt-manager-list" id="tt-manager-list"><p class="modal-hint">正在读取模板…</p></div>
      </div>`;
    host.querySelector("#tt-new")?.addEventListener("click", () => {
      openTemplateEditor({ body: { project: currentProjectId() }, source: "manual", fromManager: true });
    });
    const list = host.querySelector("#tt-manager-list");
    const renderList = (templates) => {
      list.replaceChildren();
      if (templates.length === 0) {
        const note = document.createElement("p");
        note.className = "modal-hint";
        note.textContent = "还没有模板。点「新建模板」手建，或在草稿页 / 编排观察面板把一次流程存为模板。";
        list.append(note);
        return;
      }
      for (const template of templates) {
        const row = document.createElement("div");
        row.className = "tt-manager-row";
        const info = document.createElement("div");
        info.className = "tt-manager-info";
        const name = document.createElement("strong");
        name.textContent = template.name;
        const meta = document.createElement("span");
        const stepCount = Array.isArray(template.steps) ? template.steps.length : 0;
        meta.textContent = `${stepCount} 步 · ${template.projectId ? "项目 " + template.projectId : "通用"}`;
        info.append(name, meta);
        if (template.description) {
          const desc = document.createElement("p");
          desc.textContent = template.description;
          info.append(desc);
        }
        const actions = document.createElement("div");
        actions.className = "tt-manager-actions";
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "ghost";
        edit.textContent = "编辑";
        edit.addEventListener("click", () =>
          openTemplateEditor({ templateId: template.templateId, body: template, source: template.source, fromManager: true }),
        );
        const del = document.createElement("button");
        del.type = "button";
        del.className = "ghost tt-danger";
        del.textContent = "删除";
        del.addEventListener("click", async () => {
          const confirmed = await openConfirm({
            title: "删除模板",
            message: `确定删除模板「${template.name}」吗？`,
            detail: "删除后不可恢复；已建出的任务不受影响。",
            confirmText: "删除",
            danger: true,
          });
          if (!confirmed) {
            setTimeout(() => openTemplateManager(), 160);
            return;
          }
          try {
            const response = await request(
              `/api/v1/agent/task-templates/${encodeURIComponent(template.templateId)}`,
              { method: "DELETE" },
            );
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data?.ok) {
              addError(errorTextOf(data, response.status));
            } else {
              toast("模板已删除");
              if (state.draftTask?.templateId === template.templateId) {
                clearCardState();
                clearTemplateBits();
              }
            }
          } catch (caught) {
            addError(`删除失败：${caught?.message === "forbidden" ? "鉴权失败" : caught?.message || "网络错误"}`);
          }
          setTimeout(() => openTemplateManager(), 160);
        });
        actions.append(edit, del);
        row.append(info, actions);
        list.append(row);
      }
    };
    void loadTemplates("")
      .then((templates) => renderList(templates))
      .catch((error) => {
        list.replaceChildren();
        const note = document.createElement("p");
        note.className = "modal-hint";
        note.textContent = error instanceof Error ? error.message : "模板读取失败";
        list.append(note);
      });
  }, { className: "modal-wide" });
}

/** 刷新恢复：草稿带 templateId 时按服务端模板恢复（单步 prefill / 多步 show-card）。 */
export async function resumeDraftTemplate() {
  const draft = state.draftTask;
  const templateId = typeof draft?.templateId === "string" ? draft.templateId.trim() : "";
  if (!draft || !templateId) return;
  if (disabled()) {
    clearCardState();
    clearTemplateBits();
    return;
  }
  try {
    const response = await request(
      `/api/v1/agent/task-templates/${encodeURIComponent(templateId)}`,
      { cache: "no-store" },
    );
    const data = await response.json().catch(() => ({}));
    if (response.ok && data?.ok && data?.template) {
      const template = data.template;
      const action = restoreTemplateDraftAction(template);
      if (action.action === "prefill") {
        clearCardState();
        restoreInput(action.requirement);
        singlePrefillText = action.requirement;
        applyTemplateDefaults(template);
        setDraftTaskTemplate({ templateId: template.templateId, templateApplicationId: "" });
        return;
      }
      if (action.action === "show-card") {
        singlePrefillText = "";
        const applicationId =
          typeof draft.templateApplicationId === "string" && draft.templateApplicationId.trim()
            ? draft.templateApplicationId.trim()
            : uuid();
        setDraftTaskTemplate({ templateId: template.templateId, templateApplicationId: applicationId });
        renderTemplateCard(template, applicationId);
        return;
      }
      clearCardState();
      clearTemplateBits();
      return;
    }
    if (response.status === 404) {
      clearCardState();
      clearTemplateBits();
    }
  } catch {
    /* 网络错误：保留 templateId，下次刷新再试。 */
  }
}

/** 从一次成功编排的票树打开「存为模板」弹层。 */
export async function openSaveTemplateFromOrchestration(groupId) {
  if (disabled()) {
    toast("任务模板未开启。");
    return;
  }
  const rootId = String(groupId ?? "").trim();
  if (!rootId) return;
  try {
    const response = await request(
      `/api/v1/agent/orchestration?group=${encodeURIComponent(rootId)}`,
      { cache: "no-store" },
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      addError(`读取编排树失败（HTTP ${response.status}）`);
      return;
    }
    const draft = templateDraftFromOrchestration(data, rootId, { project: currentProjectId() });
    if (!draft) {
      toast("这组编排里没有可存为模板的子票。");
      return;
    }
    if (draft.warning) toast(draft.warning, 6000);
    openTemplateEditor({ body: draft, source: "orchestration" });
  } catch (error) {
    addError(`读取编排树失败：${error?.message === "forbidden" ? "鉴权失败" : error?.message || "网络错误"}`);
  }
}

function syncChip() {
  const wrap = document.getElementById(CHIP_ID);
  const trigger = document.getElementById(TRIGGER_ID);
  if (!wrap || !trigger) return;
  const visible = Boolean(state.draftTask) && !disabled();
  wrap.hidden = !visible;
  trigger.disabled = disabled();
}

function cleanupWhenDisabled() {
  if (!disabled()) return;
  clearCardState();
  const draft = state.draftTask;
  if (draft && (draft.templateId || draft.templateApplicationId)) {
    clearTemplateBits();
  }
  const menu = document.getElementById(MENU_ID);
  const trigger = document.getElementById(TRIGGER_ID);
  if (menu && trigger && !menu.hidden) closePopover(menu, trigger);
}

/** 挂草稿页「模板」chip（app.js 启动调一次）。 */
export function mountDraftTemplateChip() {
  const trigger = document.getElementById(TRIGGER_ID);
  const menu = document.getElementById(MENU_ID);
  if (!trigger || !menu) return;
  trigger.addEventListener("click", () => {
    if (!state.draftTask || disabled()) return;
    if (!menu.hidden) {
      closePopover(menu, trigger);
      return;
    }
    renderMenu(menuTemplates, true);
    openPopover(menu, trigger);
    void refreshMenu();
  });
  document.addEventListener("click", (event) => {
    const path = event.composedPath();
    if (!menu.hidden && !path.includes(menu) && !path.includes(trigger)) {
      closePopover(menu, trigger);
    }
  });
  window.addEventListener("drafttaskchange", () => {
    if (!state.draftTask) {
      clearCardState();
    }
    cleanupWhenDisabled();
    syncChip();
  });
  window.addEventListener("capabilitieschange", () => {
    cleanupWhenDisabled();
    syncChip();
  });
  cleanupWhenDisabled();
  syncChip();
}
