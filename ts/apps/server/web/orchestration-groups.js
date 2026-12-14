/**
 * 父子会话组面板（2026-12-12 子智能体二期 E）。
 *
 * 一个渲染组件，三处落点共用：
 * - 总管 / 执事普通聊天页：本轮 `delegate_batch` 工具结果里认到组号后挂在回答下面；
 * - 任务详情：票面 `groupId`（`orchGroupId`）直接挂；
 * - 任务中心：列表摘要的 `orchGroupId` 分组后在顶部挂。
 *
 * 数据只来自 `GET /api/v1/agent/orchestration?group=` 与既有单票取消 / 重试端点；
 * 前端不建本地状态机，不做乐观完成，只投影服务端返回的状态、预算与作废位。
 * 回滚：响应的 `controlPlane=false` 时整块隐藏；组取消端点 404 同样隐藏。
 */

import { request } from "./net.js";
import { groupIdsFromSteps, groupSummaryOf } from "./orchestration-view.js";
import { openConfirm } from "./ui-atoms.js";

const EMPTY = null;
const CACHE_MS = 3000;
const cache = new Map();

/** 少一次重复拉取；动作后 force=true 绕开。 */
export async function loadGroupView(groupId, { force = false } = {}) {
  const id = String(groupId || "").trim();
  if (!id) return EMPTY;
  const hit = cache.get(id);
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.view;
  try {
    const response = await request(
      `/api/v1/agent/orchestration?group=${encodeURIComponent(id)}`,
      { cache: "no-store" },
    );
    if (!response.ok) return EMPTY;
    const data = await response.json().catch(() => null);
    if (!data || data.enabled !== true || !Array.isArray(data.nodes)) return EMPTY;
    cache.set(id, { at: Date.now(), view: data });
    return data;
  } catch {
    return EMPTY;
  }
}

function nodeWithText(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function shortGroup(groupId) {
  return String(groupId || "").slice(0, 8);
}

function ticketButton(label, action) {
  const button = nodeWithText("button", "orch-group-act", label);
  button.type = "button";
  button.dataset.orchAction = action;
  return button;
}

function showError(section, text) {
  section.querySelector(":scope > .orch-group-error")?.remove();
  const line = nodeWithText("p", "orch-group-error", text);
  section.append(line);
}

async function postAction(path) {
  try {
    const response = await request(path, { method: "POST" });
    const data = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

function messageOf(result, fallback) {
  const message = result?.data?.message;
  return typeof message === "string" && message.trim() ? message.trim() : fallback;
}

function openTicket(ticketId) {
  const id = String(ticketId || "").trim();
  if (!id) return;
  void import("./chat-open.js").then((module) => module.openConversation(`task-${id}`));
}

/**
 * 把组视图画进 host（替换 host 内容）。`collapsed=true` 时只露组头；默认展开。
 * 返回 section；能力关闭 / 空视图返回 null 并隐藏 host。
 */
export function renderGroupPanel(host, view, options = {}) {
  if (!host) return null;
  if (!view || view.enabled !== true || view.controlPlane === false) {
    host.hidden = true;
    host.replaceChildren();
    return null;
  }
  const groupId = String(options.groupId || view.groupId || "").trim();
  const summary = groupSummaryOf(view.nodes);
  const collapsed = options.collapsed === true;
  const section = nodeWithText("section", "orch-group");
  section.dataset.orchGroup = groupId;
  if (collapsed) section.classList.add("is-collapsed");

  const head = nodeWithText("div", "orch-group-head");
  const toggle = nodeWithText("button", "orch-group-toggle");
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
  const name = nodeWithText("span", "orch-group-name", "子会话组");
  const gid = nodeWithText("span", "orch-group-id", `组 ${shortGroup(groupId)}`);
  gid.title = `组号 ${groupId}`;
  toggle.append(name, gid);
  head.append(toggle);
  head.append(nodeWithText("span", "orch-group-count", `${summary.count} 个子会话`));

  const cancelAll = nodeWithText("button", "orch-group-cancel", "整组取消");
  cancelAll.type = "button";
  if (!summary.cancellable) cancelAll.hidden = true;
  head.append(cancelAll);
  section.append(head);

  const refresh = async (errorText = "") => {
    const next = await loadGroupView(groupId, { force: true });
    if (!next || next.enabled !== true || next.controlPlane === false) {
      host.hidden = true;
      host.replaceChildren();
      return;
    }
    renderGroupPanel(host, next, {
      groupId,
      collapsed: section.classList.contains("is-collapsed"),
    });
    if (errorText) {
      const nextSection = host.querySelector(".orch-group");
      if (nextSection) showError(nextSection, errorText);
    }
  };

  cancelAll.addEventListener("click", async (event) => {
    event.stopPropagation();
    const ok = await openConfirm({
      title: "取消整组子会话",
      message: `取消这组的 ${summary.count} 个子会话？`,
      detail: "已完成的票不会回滚；未启动的票不会再启动。",
      confirmText: "取消整组",
    });
    if (!ok) return;
    cancelAll.disabled = true;
    const result = await postAction(
      `/api/v1/agent/orchestration/groups/${encodeURIComponent(groupId)}/cancel`,
    );
    if (result.status === 404) {
      // ORCH_CONTROL_PLANE 关掉 / 组没了：整块隐藏，不留死按钮。
      host.hidden = true;
      host.replaceChildren();
      return;
    }
    const errorText = result.ok ? "" : messageOf(result, "部分子会话取消失败");
    if (result.status !== 200) {
      cancelAll.disabled = false;
      showError(section, errorText);
      return;
    }
    await refresh(errorText);
  });

  if (summary.totalBudget > 0) {
    const budget = nodeWithText("div", "orch-group-budget");
    const bar = nodeWithText("div", "orch-group-bar");
    if (summary.over) bar.classList.add("is-over");
    const fill = document.createElement("i");
    fill.style.width = `${summary.percent}%`;
    bar.append(fill);
    const text = nodeWithText(
      "span",
      "orch-group-budget-text",
      `组预算 ${summary.totalSpent} / ${summary.totalBudget} tokens${
        summary.partialBudget ? "（部分票未设预算）" : ""
      }`,
    );
    budget.append(bar, text);
    section.append(budget);
  }

  const rows = nodeWithText("div", "orch-group-rows");
  if (summary.rows.length === 0) {
    rows.append(nodeWithText("p", "orch-group-empty", "这个组里还没有子会话"));
  }
  for (const row of summary.rows) {
    const item = nodeWithText("div", "orch-group-row");
    item.dataset.ticketId = row.ticketId;
    item.dataset.status = row.statusKey;
    item.setAttribute("role", "button");
    item.title = `打开 task-${row.ticketId}`;
    item.tabIndex = 0;

    const chip = nodeWithText("span", "tk-chip", row.statusLabel);
    chip.dataset.tone = row.statusTone;
    if (row.budgetLimited) chip.title = "budget_limited";
    const main = nodeWithText("span", "orch-group-main");
    main.append(nodeWithText("span", "orch-group-title", row.title));
    const meta = [
      row.configText,
      row.budgetText,
      row.dependsOn.length ? `依赖 ${row.dependsOn.length} 张` : "",
      row.blockedReason ? `阻塞 ${row.blockedReason}` : "",
      row.lastAction ? `最近 ${row.lastAction.slice(0, 40)}` : "",
    ].filter(Boolean);
    if (meta.length) main.append(nodeWithText("span", "orch-group-meta", meta.join(" · ")));
    item.append(chip, main);

    const actions = nodeWithText("span", "orch-group-actions");
    if (row.canCancel) {
      const cancel = ticketButton("取消", "cancel");
      cancel.addEventListener("click", async (event) => {
        event.stopPropagation();
        cancel.disabled = true;
        const result = await postAction(
          `/api/v1/tickets/${encodeURIComponent(row.ticketId)}/cancel`,
        );
        if (!result.ok) {
          cancel.disabled = false;
          showError(section, messageOf(result, "取消失败，请稍后再试"));
          return;
        }
        await refresh();
      });
      actions.append(cancel);
    }
    if (row.canRetry) {
      const retry = ticketButton("重试", "retry");
      retry.addEventListener("click", async (event) => {
        event.stopPropagation();
        retry.disabled = true;
        const result = await postAction(
          `/api/v1/tickets/${encodeURIComponent(row.ticketId)}/retry`,
        );
        if (!result.ok) {
          retry.disabled = false;
          showError(section, messageOf(result, "重试失败，请稍后再试"));
          return;
        }
        await refresh();
      });
      actions.append(retry);
    }
    if (actions.childElementCount > 0) item.append(actions);

    const open = () => openTicket(row.ticketId);
    item.addEventListener("click", open);
    item.addEventListener("keydown", (event) => {
      if (event.target !== item) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      open();
    });
    rows.append(item);
  }
  section.append(rows);

  toggle.addEventListener("click", () => {
    const closed = section.classList.toggle("is-collapsed");
    toggle.setAttribute("aria-expanded", closed ? "false" : "true");
  });

  host.hidden = false;
  host.replaceChildren(section);
  return section;
}

/**
 * 挂一个组面板：取数 → 画。host 已有同组 section 时不重复挂。
 * 组不存在 / 能力关 / 读失败：隐藏 host（观察是旁路，不弹错误）。
 */
export async function mountGroupPanel(host, options = {}) {
  if (!host) return null;
  const groupId = String(options.groupId || "").trim();
  if (!groupId) return null;
  const existing = [...host.querySelectorAll(".orch-group")].find(
    (node) => node.dataset.orchGroup === groupId,
  );
  if (existing) return existing;
  const view = await loadGroupView(groupId);
  if (!view) {
    host.hidden = true;
    host.replaceChildren();
    return null;
  }
  return renderGroupPanel(host, view, {
    groupId,
    collapsed: options.collapsed === true,
  });
}

/**
 * 历史 / 现场一轮里的组：从 steps（工具名 + 输出）认组号，逐个挂到回答根下面。
 * `options.before` 给消息脚注节点时插在脚注前，否则 append。
 */
export function mountGroupPanelsFromSteps(root, steps, options = {}) {
  if (!root) return [];
  const ids = groupIdsFromSteps(steps);
  for (const groupId of ids) {
    const exists = [...root.querySelectorAll(".orch-group-host")].some(
      (host) => host.dataset.orchGroupHost === groupId,
    );
    if (exists) continue;
    const host = nodeWithText("div", "orch-group-host");
    host.dataset.orchGroupHost = groupId;
    if (options.before && options.before.parentElement === root) {
      root.insertBefore(host, options.before);
    } else {
      root.append(host);
    }
    void mountGroupPanel(host, { groupId, collapsed: options.collapsed === true });
  }
  return ids;
}
