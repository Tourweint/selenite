/**
 * 阶段 4.3 复盘与改进前端接线（2026-12-20）。
 * 复用现有模态 / 卡片，不新增一级导航；开关关（capabilities.retrospective=false）时不渲染入口。
 */

import { esc } from "./markdown.js";
import { request } from "./net.js";
import { state } from "./state.js";
import { closeModal, openConfirm, openModal, toast } from "./ui-atoms.js";
import {
  confirmRequestFor,
  dismissRequestFor,
  manualRetrospectiveBody,
  rejectRequestFor,
  retrospectiveCardView,
  retrospectiveEntryVisible,
  retrospectiveListVisible,
  retryRequestFor,
} from "./retrospective-view.js";

function newId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    /* fallthrough */
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

async function sendJson(method, path, body) {
  const response = await request(path, {
    method,
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = await response.json().catch(() => null);
  return { response, data };
}

function errorText(status, data) {
  if (status === 403) return "鉴权失败";
  if (status === 404 && data?.error === "retrospective_disabled") return "复盘未开启";
  if (data?.error === "retrospective_generation_failed") return "复盘没生成出来，请稍后再试";
  if (data?.error === "model_unavailable") return "没有可用模型，暂时不能生成复盘";
  if (data?.error === "name_conflict") return "同名技能已存在，没有覆盖";
  if (data?.error === "stale") return "这条建议已失效";
  if (data?.error === "already_confirmed") return "这条建议已经确认";
  if (data?.error === "already_rejected") return "这条建议已经暂不处理";
  return data?.message || `操作失败（HTTP ${status}）`;
}

function suggestionHtml(item) {
  return `<div class="retro-suggestion" data-suggestion-id="${esc(item.suggestionId)}" data-kind="${esc(item.kind)}">
    <div class="retro-suggestion-head">
      <strong>${esc(item.title)}</strong>
      <span class="retro-status">${esc(item.statusLabel)}</span>
    </div>
    <div class="retro-suggestion-body">${esc(item.body)}</div>
    ${item.reason ? `<div class="retro-suggestion-reason">理由：${esc(item.reason)}</div>` : ""}
    ${item.result ? `<div class="retro-suggestion-result">已写入：${esc(JSON.stringify(item.result))}</div>` : ""}
    ${
      item.canConfirm || item.canReject
        ? `<div class="retro-suggestion-actions">
            ${
              item.canConfirm
                ? `${item.kind === "skill" ? `<label class="retro-enable"><input type="checkbox" data-retro-enable /> 同时开启</label>` : ""}
                   <button type="button" class="ghost" data-retro-confirm="${esc(item.suggestionId)}">确认</button>`
                : ""
            }
            ${item.canReject ? `<button type="button" class="ghost" data-retro-reject="${esc(item.suggestionId)}">暂不</button>` : ""}
          </div>`
        : ""
    }
  </div>`;
}

function cardHtml(raw) {
  const view = retrospectiveCardView(raw);
  const list = (title, items) =>
    items.length > 0
      ? `<div class="retro-block"><strong>${title}</strong><ul>${items.map((text) => `<li>${esc(text)}</li>`).join("")}</ul></div>`
      : "";
  return `<div class="retro-card" data-retrospective-id="${esc(view.retrospectiveId)}">
    <div class="retro-head">
      <span class="retro-status">${esc(view.statusLabel)}</span>
      <span class="retro-subject">${esc(view.subjectType)} · ${esc(view.subjectId)}</span>
    </div>
    ${view.errorCode ? `<p class="td-note" data-tone="fail">错误码：${esc(view.errorCode)}</p>` : ""}
    <div class="retro-narrative">
      <p>${esc(view.narrative.did)}</p>
      ${list("做成了什么", view.narrative.worked)}
      ${list("失败 / 卡住", view.narrative.failed)}
      ${list("下次可复用", view.narrative.lessons)}
    </div>
    <div class="retro-suggestions">${view.suggestions.map(suggestionHtml).join("") || '<p class="td-note">没有待确认建议</p>'}</div>
    <div class="retro-card-actions">
      ${view.canRetry ? `<button type="button" class="ghost" data-retro-retry>重试</button>` : ""}
      ${view.canDismiss ? `<button type="button" class="ghost" data-retro-dismiss>忽略这张复盘</button>` : ""}
    </div>
  </div>`;
}

/** 打开一张复盘卡；确认 / 暂不都只提交单条建议。 */
export function openRetrospectiveCard(raw) {
  let current = raw;
  const render = (host) => {
    const view = retrospectiveCardView(current);
    host.innerHTML = cardHtml(current);
    host.querySelector("[data-retro-dismiss]")?.addEventListener("click", async () => {
      const req = dismissRequestFor(view.retrospectiveId);
      const { response, data } = await sendJson(req.method, req.path, req.body);
      if (!response.ok) {
        toast(errorText(response.status, data));
        return;
      }
      closeModal();
      toast("已忽略这张复盘");
    });
    host.querySelector("[data-retro-retry]")?.addEventListener("click", async () => {
      const req = retryRequestFor(view.retrospectiveId);
      const { response, data } = await sendJson(req.method, req.path, req.body);
      if (!response.ok) {
        toast(errorText(response.status, data));
        return;
      }
      current = data.retrospective;
      render(host);
    });
    for (const button of host.querySelectorAll("[data-retro-confirm]")) {
      button.addEventListener("click", async () => {
        const sid = button.getAttribute("data-retro-confirm") || "";
        const item = view.suggestions.find((entry) => entry.suggestionId === sid);
        if (!item) return;
        const block = button.closest(".retro-suggestion");
        const enable = Boolean(block?.querySelector("[data-retro-enable]")?.checked);
        if (item.needsConfirmDialog) {
          const ok = await openConfirm({
            title: "确认晋升为契约",
            message: "确认后会作为规矩每轮置顶注入，之后可在记忆页作废。",
            confirmText: "确认晋升",
          });
          if (!ok) return;
        }
        const req = confirmRequestFor(view.retrospectiveId, item, { enable });
        const { response, data } = await sendJson(req.method, req.path, req.body);
        if (!response.ok) {
          toast(errorText(response.status, data));
          return;
        }
        toast(item.kind === "skill" ? "已写入技能目录（默认仍关闭，索引随下一个会话刷新）" : "已确认并写入");
        const refreshed = await loadRetrospective(view.retrospectiveId);
        if (refreshed) {
          current = refreshed;
          render(host);
        } else {
          closeModal();
        }
      });
    }
    for (const button of host.querySelectorAll("[data-retro-reject]")) {
      button.addEventListener("click", async () => {
        const sid = button.getAttribute("data-retro-reject") || "";
        const req = rejectRequestFor(view.retrospectiveId, sid);
        const { response, data } = await sendJson(req.method, req.path, req.body);
        if (!response.ok) {
          toast(errorText(response.status, data));
          return;
        }
        const refreshed = await loadRetrospective(view.retrospectiveId);
        if (refreshed) {
          current = refreshed;
          render(host);
        }
      });
    }
  };
  openModal("复盘", render, { className: "retro-modal" });
}

async function loadRetrospective(retrospectiveId) {
  try {
    const response = await request(
      `/api/v1/agent/retrospectives/${encodeURIComponent(retrospectiveId)}`,
      { cache: "no-store" },
    );
    const data = await response.json().catch(() => null);
    return response.ok && data?.ok ? data.retrospective : null;
  } catch {
    return null;
  }
}

/** 任务详情 / 编排观察面板：对一棵父票树手动触发复盘。 */
export async function openRetrospectiveForGroup(groupId, projectId = "") {
  if (!retrospectiveEntryVisible(state.capabilities)) {
    toast("复盘未开启。");
    return;
  }
  const id = String(groupId ?? "").trim();
  if (!id) return;
  try {
    const body = manualRetrospectiveBody(id, { project: projectId, requestId: newId() });
    const { response, data } = await sendJson("POST", "/api/v1/agent/retrospectives", body);
    if (!response.ok || !data?.ok) {
      toast(errorText(response.status, data));
      return;
    }
    openRetrospectiveCard(data.retrospective);
  } catch {
    toast("触发复盘失败");
  }
}

/** 编排观察面板「最近复盘」列表（按项目过滤可选）。 */
export async function openRetrospectiveList(projectId = "") {
  if (!retrospectiveEntryVisible(state.capabilities)) {
    toast("复盘未开启。");
    return;
  }
  let list = [];
  try {
    const query = String(projectId ?? "").trim();
    const response = await request(
      `/api/v1/agent/retrospectives${query ? `?project=${encodeURIComponent(query)}` : ""}`,
      { cache: "no-store" },
    );
    const data = await response.json().catch(() => null);
    if (response.ok && Array.isArray(data?.retrospectives)) list = data.retrospectives;
    else if (response.status !== 404) toast(errorText(response.status, data));
  } catch {
    /* 列表读失败按空处理 */
  }
  const visible = retrospectiveListVisible(list, state.capabilities);
  openModal("最近复盘", (host) => {
    if (visible.length === 0) {
      host.innerHTML = '<p class="td-note">还没有复盘。</p>';
      return;
    }
    host.innerHTML = `<div class="retro-list">${visible
      .map((item) => {
        const view = retrospectiveCardView(item);
        return `<button type="button" class="ghost retro-list-row" data-retro-open="${esc(view.retrospectiveId)}">
          <span>${esc(view.subjectType)} · ${esc(view.subjectId)}</span>
          <span>${esc(view.statusLabel)} · ${view.suggestions.length} 条建议</span>
        </button>`;
      })
      .join("")}</div>`;
    for (const button of host.querySelectorAll("[data-retro-open]")) {
      button.addEventListener("click", () => {
        const found = visible.find(
          (item) => item.retrospectiveId === button.getAttribute("data-retro-open"),
        );
        if (found) openRetrospectiveCard(found);
      });
    }
  });
}
