/**
 * 「新建任务」：空白任务页 + 首条消息建单（2026-12-05 去弹窗）。
 *
 * 用户口径：侧栏已经定位了项目，新建任务不需要再开一张卡片问"要办什么、落在哪"。
 * 点「新建任务」先进一张空白任务页（标题写明「新建任务 · 项目名」），用户写第一条
 * 消息、按发送时才真正建单；那条消息的正文就是任务要求。工人由服务端按现有逻辑
 * （`POST /api/v1/agent/tasks`，四档运行时）决定，前端不提供助手 / 运行时选择。
 *
 * 空白页不创建会话、不发任何网络请求（2026-12-05）；2026-12-08 起身份是任务自己
 * （不再借总管壳），项目草稿落 localStorage，刷新 / 切路由回来仍是任务页。
 * 提交与建单在 composer-send 的 draftTask 分支里（调本文件的 submitDraftTask）。
 *
 * 回滚：`localStorage.setItem("lifediary.taskCreateModal", "1")` 后仍走旧弹窗
 * （openLegacyTaskModal，仅此一处保留旧实现，默认不执行）。
 */

import { discardDraftTask, openConversation, startDraftTask, startNewChat } from "./chat-open.js";
import { mainDrafts } from "./composer-drafts.js";
import { addError } from "./chat-notice.js";
import { el } from "./dom.js";
import { esc } from "./markdown.js";
import { request } from "./net.js";
import { resize } from "./plus-menu.js";
import { applyProjectData, fetchProjectSwitchData } from "./project-switch.js";
import { go } from "./route.js";
import { state } from "./state.js";
import { closeModal, openModal, toast } from "./ui-atoms.js";

/** 回滚开关（本地偏好，非 env）：`1` = 仍走旧弹窗。 */
const LEGACY_MODAL_KEY = "lifediary.taskCreateModal";

/** 建单请求在飞：防连点 / 连按 Enter 建出两张单。 */
let submitting = false;

function legacyModalOn() {
  try {
    return localStorage.getItem(LEGACY_MODAL_KEY) === "1";
  } catch {
    return false;
  }
}

/** 项目前置失败的 message 有时是 JSON 字符串（needs_project 契约），拆出人话。 */
function errorText(data) {
  const message = typeof data?.message === "string" ? data.message : "";
  if (!message) return "没派出去，稍后再试";
  try {
    const parsed = JSON.parse(message);
    if (parsed && typeof parsed.message === "string") return parsed.message;
  } catch {
    // 不是 JSON：原样用
  }
  return message;
}

/** 项目清单可能还没拉过：先拉一次；读不到沿用侧栏现有数据，不挡建单。 */
async function refreshProjects() {
  try {
    const data = await fetchProjectSwitchData();
    if (data) applyProjectData(data);
  } catch {
    // 读不到项目不挡派活：服务端还会按默认项目再判一次
  }
}

/**
 * 目标项目：侧栏当前定位的项目；没定位就用列表第一个；一个都没有 → null。
 * 与旧弹窗 projectOptions 的"当前→第一个"兜底同一条口径。
 */
function draftProject() {
  const items = Array.isArray(state.switcher?.items) ? state.switcher.items : [];
  if (items.length === 0) return null;
  const currentId = String(state.switcher?.currentProjectId || "");
  const picked = items.find((item) => item.id === currentId) || items[0];
  return { projectId: picked.id, projectName: picked.name || picked.id };
}

/**
 * 新建任务（全部 5 个入口的唯一入口，2026-12-05）。
 * 不弹窗、不建会话、不发请求：只把目标项目记成草稿并切到空白任务页。
 * 2026-12-08：身份是任务自己（startDraftTask），不再 startNewChat("chief")。
 */
export async function openNewTask() {
  if (legacyModalOn()) {
    openLegacyTaskModal();
    return;
  }
  await refreshProjects();
  const project = draftProject();
  if (!project) {
    toast("还没有项目：先在侧栏「项目」里新建一个，再建任务");
    return;
  }
  go("chat");
  // 回滚（CHAT_KIND_TASK=false）：回到 2026-12-08 之前借总管壳的空白页。
  if (state.capabilities.chatKindTask === false) {
    startNewChat("chief");
    state.draftTask = project;
    // 空白任务页还没有任务 id：不存输入框草稿（见 composer-drafts.js 的 chatDraftKey）。
    mainDrafts.switchTo("");
    el.title.textContent = `新建任务 · ${project.projectName || "项目"}`;
    el.title.dataset.chatKind = "chief";
    if (el.input) {
      el.input.value = "";
      resize();
      el.input.focus();
    }
    return;
  }
  startDraftTask(project);
}

/**
 * 空白任务页的第一条消息 = 建单（composer-send 的 draftTask 分支调用）。
 * 成功：清草稿、清列表缓存、进任务专线（建不起来就回目录）。
 * 失败：保留草稿与输入框内容，用现有错误卡显示服务端文案。
 * 返回 true = 已建单；false = 没派出去（调用方负责把文字放回输入框）。
 */
export async function submitDraftTask(requirement) {
  const draft = state.draftTask;
  if (!draft) return false;
  // 上一请还在飞：当作已受理，不让调用方把文字又放回输入框。
  if (submitting) return true;
  const text = String(requirement ?? "").trim();
  if (!text) {
    toast("先写清楚要办什么。");
    return false;
  }
  submitting = true;
  toast("正在派出…");
  try {
    // 2026-12-08 新建任务选工人与模型：草稿里的 override 三字段有才带（无则不传）。
    const override = draft.override || {};
    const body = {
      requirement: text,
      project: draft.projectId,
      ...(state.capabilities.taskExecutorPicker === false
        ? {}
        : {
            ...(override.executor ? { executor: override.executor } : {}),
            ...(override.model ? { model: override.model } : {}),
            ...(override.providerId ? { providerId: override.providerId } : {}),
            ...(override.reasoning ? { reasoning: override.reasoning } : {}),
          }),
      // 工人模板与执行器分开选（2026-12-12）：AGENT_PROFILE 是它自己的回滚开关，
      // 不受 TASK_EXECUTOR_PICKER 影响。
      ...(override.profile ? { profile: override.profile } : {}),
    };
    const response = await request("/api/v1/agent/tasks", {
      method: "POST",
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      addError(errorText(data));
      return false;
    }
    state.ticketsFetchedAt = 0;
    discardDraftTask();
    // 输入框清空（提交方在调 send 前已清过一次；这里兜住非 composer 调用）。
    if (el.input) {
      el.input.value = "";
      resize();
    }
    toast("已派出，第一条消息就是任务要求");
    if (data.conversationReady && data.conversationId) {
      // 服务端已经建好 task-<单号> 专线：直接进入那条对话。
      void openConversation(data.conversationId, { force: true });
    } else {
      go("chat");
    }
    return true;
  } catch (error) {
    addError(`没派出去：${error.message === "forbidden" ? "鉴权失败" : error.message}`);
    return false;
  } finally {
    submitting = false;
  }
}

/* ── 回滚形态：旧弹窗（2026-11-22 版）────────────────────
   只在 localStorage `lifediary.taskCreateModal` = "1" 时执行；文案已改成中性说法
   （工人由服务端选，前端不宣称"独立进程"）。除此之外不保留任何旧入口。 */

function projectOptions(currentId) {
  const items = Array.isArray(state.switcher?.items) ? state.switcher.items : [];
  if (items.length === 0) {
    return `<option value="">（先选一个项目）</option>`;
  }
  const fallback = currentId || items[0]?.id || "";
  return items
    .map(
      (item) =>
        `<option value="${esc(item.id)}"${item.id === fallback ? " selected" : ""}>${esc(
          item.name || item.id,
        )}${item.missing ? "（目录丢了）" : ""}</option>`,
    )
    .join("");
}

async function openLegacyTaskModal() {
  // 项目清单可能还没拉过：进弹窗先拉一次，失败就只给「默认项目」。
  await refreshProjects();
  const currentId = state.switcher?.currentProjectId || "";
  openModal("新建任务", (body) => {
    body.innerHTML = `
      <p class="modal-desc">把要办的事说清楚，直接交给工人执行。它跑完、需要你拍板或卡住时，会出现在这条任务线程里。</p>
      <label class="modal-field">
        <span>要办的事</span>
        <textarea class="modal-input rm-textarea" id="task-create-text" rows="6"
          placeholder="例：把项目里的 README 过一遍，列出过期命令并改掉；改完跑一遍测试。"></textarea>
      </label>
      <label class="modal-field">
        <span>项目</span>
        <select class="modal-input" id="task-create-project">${projectOptions(currentId)}</select>
      </label>
      <p class="modal-hint" id="task-create-hint" hidden></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="btn-primary" type="button" id="task-create-go">派出去</button>
      </div>`;
    const text = body.querySelector("#task-create-text");
    const project = body.querySelector("#task-create-project");
    const hint = body.querySelector("#task-create-hint");
    const goButton = body.querySelector("#task-create-go");
    const setHint = (value) => {
      hint.hidden = value === "";
      hint.textContent = value;
    };
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
    const submit = async () => {
      const requirement = String(text?.value ?? "").trim();
      if (!requirement) {
        setHint("先写清楚要办什么。");
        text?.focus();
        return;
      }
      if (!project?.value) {
        setHint("还没有项目；先在侧栏「项目」里选一个或新建一个，再派活。");
        return;
      }
      goButton.disabled = true;
      setHint("正在派出去…");
      try {
        const response = await request("/api/v1/agent/tasks", {
          method: "POST",
          body: JSON.stringify({
            requirement,
            ...(project?.value ? { project: project.value } : {}),
          }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          setHint(errorText(data));
          goButton.disabled = false;
          return;
        }
        closeModal();
        toast("已派出，交给工人执行");
        // 任务行下一次轮询就会出现；这里不伪造列表项。
        state.ticketsFetchedAt = 0;
        if (data.conversationReady && data.conversationId) {
          go("chat");
          void openConversation(data.conversationId);
        } else {
          go("chat");
        }
      } catch (error) {
        setHint(`没派出去：${error.message === "forbidden" ? "鉴权失败" : error.message}`);
        goButton.disabled = false;
      }
    };
    goButton?.addEventListener("click", () => void submit());
    text?.addEventListener("keydown", (event) => {
      // Ctrl/⌘+Enter 发送；普通 Enter 留给换行（任务书通常多行）。
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void submit();
      }
    });
  });
}

/* 2026-12-08：草稿落 localStorage，页面卸载**不再**清（刷新要能回到任务页）。
   建单成功 / 切会话 / 明确取消的收口都在 chat-open.js 的 discardDraftTask。 */

/** 阶段 2.7 自动拆解（2026-12-20）：composer 草稿分支走拆解建议时用的出口（实现见 tasks-split.js）。 */
export { requestSplitSuggestion } from "./tasks-split.js";
