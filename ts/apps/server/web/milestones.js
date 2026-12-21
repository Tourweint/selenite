/**
 * 阶段 4.1 目标与里程碑前端接线（2026-12-20）。
 *
 * 只走显式端点：列表 / 创建 / 修改 / 状态动作 / reanchor / 关联 / 取消关联 / 变更历史。
 * 不新增一级导航；目标弹层 / 人设页岗位卡（目标折叠区）与任务详情（只读所属里程碑 +
 * 关联选择器）复用现有样式与 openModal/toast。开关关（capabilities.milestones !== true）
 * 时整块不渲染。
 */

import { esc } from "./markdown.js";
import {
  milestoneChangeLabel,
  milestoneEntryVisible,
  milestoneErrorText,
  milestoneGoalStaleText,
  milestoneLinkLabel,
  milestoneListView,
  milestoneStatusLabel,
} from "./milestone-view.js";
import { request } from "./net.js";
import { state } from "./state.js";
import { toast } from "./ui-atoms.js";

async function callJson(method, path, body, fallbackText = "操作失败") {
  const response = await request(path, {
    method,
    cache: "no-store",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = milestoneErrorText(response.status, data);
    throw new Error(message || fallbackText);
  }
  return data || { ok: true };
}

export async function loadPartnerMilestones(partnerId, includeArchived = false) {
  const query = includeArchived ? "?includeArchived=1" : "";
  return callJson("GET", `/api/v1/partners/${encodeURIComponent(partnerId)}/milestones${query}`);
}

export async function loadMilestoneChanges(milestoneId, limit = 50) {
  return callJson(
    "GET",
    `/api/v1/milestones/${encodeURIComponent(milestoneId)}/changes?limit=${encodeURIComponent(limit)}`,
  );
}

function formHtml(prefix, milestone) {
  return `<div class="milestone-form" data-milestone-form="${prefix}">
    <input class="modal-input" type="text" maxlength="120" placeholder="标题（≤120 字）"
      data-milestone-input="title" value="${esc(milestone?.title || "")}" />
    <textarea class="modal-input" rows="2" maxlength="1000" placeholder="说明（可选，≤1000 字）"
      data-milestone-input="description" style="height:auto;min-height:56px;padding:8px;line-height:1.5">${esc(milestone?.description || "")}</textarea>
    <div class="milestone-form-actions">
      <button class="ghost" type="button" data-milestone-form-cancel>取消</button>
      <button class="modal-primary" type="button" data-milestone-form-save>${milestone ? "保存" : "新建"}</button>
    </div>
  </div>`;
}

function linkFormHtml(milestoneId) {
  return `<div class="milestone-form" data-milestone-link-form="${esc(milestoneId)}">
    <div class="milestone-link-grid">
      <select class="modal-input" data-milestone-link-role>
        <option value="">自动判定</option>
        <option value="root">root（根票）</option>
        <option value="member">member（单票）</option>
        <option value="group">group（组）</option>
      </select>
      <input class="modal-input" type="text" placeholder="票号（t-…）" data-milestone-link-ticket />
      <input class="modal-input" type="text" placeholder="groupId（可选 / 组引用必填）" data-milestone-link-group />
    </div>
    <div class="milestone-form-actions">
      <button class="ghost" type="button" data-milestone-link-cancel>取消</button>
      <button class="modal-primary" type="button" data-milestone-link-save="${esc(milestoneId)}">关联</button>
    </div>
  </div>`;
}

function changesHtml(changes) {
  const list = Array.isArray(changes) ? changes : [];
  if (list.length === 0) return `<p class="td-note">还没有变更记录。</p>`;
  return `<ul class="milestone-changes">${list
    .map(
      (change) =>
        `<li><span>${esc(milestoneChangeLabel(change.changeKind))}</span><span class="pf-read-meta">${esc(
          new Date(Number(change.createdAt) || Date.now()).toLocaleString(),
        )}</span>${change.reason ? `<span class="milestone-change-reason">${esc(change.reason)}</span>` : ""}</li>`,
    )
    .join("")}</ul>`;
}

function rowHtml(item, ui) {
  const editing = ui.editingId === item.milestoneId;
  const linking = ui.linkFormId === item.milestoneId;
  const changes = ui.changes[item.milestoneId];
  const links = item.links.length
    ? `<div class="milestone-links">${item.links
        .map(
          (link) =>
            `<span class="milestone-link${link.grayed ? " milestone-link-off" : ""}" data-tone="${
              link.grayed ? "idle" : "ok"
            }">${esc(link.label)}<button type="button" class="ghost milestone-unlink" data-milestone-unlink="${esc(
              link.linkId,
            )}" data-milestone-id="${esc(item.milestoneId)}" aria-label="取消关联">×</button></span>`,
        )
        .join("")}</div>`
    : "";
  const actions = item.actions
    .map(
      (entry) =>
        `<button class="ghost" type="button" data-milestone-action="${esc(entry.action)}" data-milestone-id="${esc(
          item.milestoneId,
        )}">${esc(entry.label)}</button>`,
    )
    .join("");
  const stale = item.staleNote
    ? `<p class="pf-pane-sub milestone-stale">${esc(item.staleNote)} <button class="ghost" type="button" data-milestone-reanchor="${esc(
        item.milestoneId,
      )}">继续沿用</button></p>`
    : "";
  return `<div class="milestone-row${item.archived ? " is-archived" : ""}" data-milestone-row="${esc(
    item.milestoneId,
  )}">
    <div class="milestone-row-head">
      <strong class="milestone-title">${esc(item.title)}</strong>
      <span class="tk-chip" data-tone="${item.status === "done" ? "ok" : item.archived ? "idle" : "run"}">${esc(
        item.statusLabel,
      )}</span>
      ${item.checkCount > 0 ? `<span class="tk-chip" data-tone="idle">检查 ${item.checkCount}</span>` : ""}
    </div>
    ${item.description ? `<p class="milestone-desc">${esc(item.description)}</p>` : ""}
    ${stale}
    ${links}
    <div class="milestone-actions">
      ${item.actions.length > 0 || !item.archived ? actions : ""}
      ${
        item.archived
          ? ""
          : `<button class="ghost" type="button" data-milestone-edit="${esc(item.milestoneId)}">编辑</button>
             <button class="ghost" type="button" data-milestone-link-open="${esc(item.milestoneId)}">关联票树</button>`
      }
      <button class="ghost" type="button" data-milestone-move="up" data-milestone-id="${esc(
        item.milestoneId,
      )}" ${item.canMoveUp ? "" : "disabled"}>上移</button>
      <button class="ghost" type="button" data-milestone-move="down" data-milestone-id="${esc(
        item.milestoneId,
      )}" ${item.canMoveDown ? "" : "disabled"}>下移</button>
      <button class="ghost" type="button" data-milestone-changes-open="${esc(item.milestoneId)}">变更历史</button>
    </div>
    ${editing ? formHtml(`edit:${item.milestoneId}`, item) : ""}
    ${linking ? linkFormHtml(item.milestoneId) : ""}
    ${changes ? changesHtml(changes) : ""}
  </div>`;
}

/**
 * 目标弹层 / 人设页岗位卡里的里程碑折叠区。
 * container = 已插入 DOM 的容器元素；没有能力或拉不到数据时整块清空（不报错）。
 */
export function mountMilestonePanel(container, options) {
  if (!container) return;
  const partnerId = typeof options?.partnerId === "string" ? options.partnerId : "";
  if (!partnerId || !milestoneEntryVisible(state.capabilities)) {
    container.replaceChildren();
    return;
  }
  const ui = {
    includeArchived: false,
    milestones: [],
    goal: null,
    creating: false,
    editingId: "",
    linkFormId: "",
    changes: {},
    loading: false,
    error: "",
    busy: false,
  };

  const render = () => {
    const list = milestoneListView(ui.milestones);
    const staleAny = list.some((item) => item.goalStale);
    const body = ui.loading
      ? `<p class="td-note">正在读取里程碑…</p>`
      : ui.error
        ? `<p class="td-note" data-tone="fail">${esc(ui.error)}</p>`
        : list.length === 0
          ? `<p class="td-note">还没有里程碑。新建一个作为这条目标的节点。</p>`
          : list.map((item) => rowHtml(item, ui)).join("");
    container.innerHTML = `<section class="milestone-panel" data-partner-id="${esc(partnerId)}">
      <div class="milestone-head">
        <strong>里程碑</strong>
        <label class="milestone-archived-toggle"><input type="checkbox" data-milestone-show-archived ${
          ui.includeArchived ? "checked" : ""
        } /> 显示已归档</label>
        <button class="ghost" type="button" data-milestone-create-toggle ${
          ui.busy ? "disabled" : ""
        }>新建</button>
      </div>
      ${
        staleAny && !ui.creating
          ? `<p class="pf-pane-note">${esc(milestoneGoalStaleText(true))}</p>`
          : ""
      }
      ${ui.creating ? formHtml("create", null) : ""}
      ${body}
    </section>`;
  };

  const refresh = async () => {
    ui.loading = true;
    ui.error = "";
    render();
    try {
      const data = await loadPartnerMilestones(partnerId, ui.includeArchived);
      ui.milestones = Array.isArray(data.milestones) ? data.milestones : [];
      ui.goal = data.goal ?? null;
      options?.onChanged?.();
    } catch (error) {
      ui.error = error instanceof Error ? error.message : "读取里程碑失败";
    } finally {
      ui.loading = false;
      render();
    }
  };

  const withBusy = async (label, fn) => {
    if (ui.busy) return;
    ui.busy = true;
    try {
      await fn();
      toast(label);
    } catch (error) {
      toast(error instanceof Error ? error.message : "操作失败");
    } finally {
      ui.busy = false;
      await refresh();
    }
  };

  const readForm = (scope, prefix) => {
    const box = scope.querySelector(`[data-milestone-form="${prefix}"]`);
    if (!box) return null;
    const title = box.querySelector('[data-milestone-input="title"]')?.value || "";
    const description = box.querySelector('[data-milestone-input="description"]')?.value || "";
    return { title, description };
  };

  container.addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const toggleCreate = target.closest("[data-milestone-create-toggle]");
    if (toggleCreate) {
      ui.creating = !ui.creating;
      ui.editingId = "";
      render();
      return;
    }
    const cancelForm = target.closest("[data-milestone-form-cancel]");
    if (cancelForm) {
      ui.creating = false;
      ui.editingId = "";
      render();
      return;
    }
    const saveForm = target.closest("[data-milestone-form-save]");
    if (saveForm) {
      const form = saveForm.closest("[data-milestone-form]");
      const prefix = form?.getAttribute("data-milestone-form") || "";
      const values = readForm(form || container, prefix);
      if (!values) return;
      if (prefix === "create") {
        await withBusy("里程碑已创建", async () => {
          await callJson("POST", `/api/v1/partners/${encodeURIComponent(partnerId)}/milestones`, {
            title: values.title,
            description: values.description,
          });
          ui.creating = false;
        });
      } else if (prefix.startsWith("edit:")) {
        const id = prefix.slice("edit:".length);
        await withBusy("里程碑已保存", async () => {
          await callJson("PATCH", `/api/v1/milestones/${encodeURIComponent(id)}`, {
            title: values.title,
            description: values.description,
          });
          ui.editingId = "";
        });
      }
      return;
    }
    const editButton = target.closest("[data-milestone-edit]");
    if (editButton) {
      const id = editButton.getAttribute("data-milestone-edit") || "";
      ui.editingId = ui.editingId === id ? "" : id;
      ui.linkFormId = "";
      ui.creating = false;
      render();
      return;
    }
    const actionButton = target.closest("[data-milestone-action]");
    if (actionButton) {
      const id = actionButton.getAttribute("data-milestone-id") || "";
      const action = actionButton.getAttribute("data-milestone-action") || "";
      if (!id || !action) return;
      await withBusy("已更新", async () => {
        await callJson("POST", `/api/v1/milestones/${encodeURIComponent(id)}/status`, { action });
      });
      return;
    }
    const reanchor = target.closest("[data-milestone-reanchor]");
    if (reanchor) {
      const id = reanchor.getAttribute("data-milestone-reanchor") || "";
      if (!id) return;
      await withBusy("已按当前目标重新对齐", async () => {
        await callJson("POST", `/api/v1/milestones/${encodeURIComponent(id)}/reanchor`, {});
      });
      return;
    }
    const linkOpen = target.closest("[data-milestone-link-open]");
    if (linkOpen) {
      const id = linkOpen.getAttribute("data-milestone-link-open") || "";
      ui.linkFormId = ui.linkFormId === id ? "" : id;
      ui.editingId = "";
      ui.creating = false;
      render();
      return;
    }
    const linkCancel = target.closest("[data-milestone-link-cancel]");
    if (linkCancel) {
      ui.linkFormId = "";
      render();
      return;
    }
    const linkSave = target.closest("[data-milestone-link-save]");
    if (linkSave) {
      const id = linkSave.getAttribute("data-milestone-link-save") || "";
      const form = linkSave.closest("[data-milestone-link-form]");
      const ticketId = form?.querySelector("[data-milestone-link-ticket]")?.value?.trim() || "";
      const groupId = form?.querySelector("[data-milestone-link-group]")?.value?.trim() || "";
      const role = form?.querySelector("[data-milestone-link-role]")?.value || "";
      if (!id || (!ticketId && !groupId)) {
        toast("票号或 groupId 至少填一个");
        return;
      }
      await withBusy("已关联票树", async () => {
        await callJson("POST", `/api/v1/milestones/${encodeURIComponent(id)}/tickets`, {
          ...(ticketId ? { ticketId } : {}),
          ...(groupId ? { groupId } : {}),
          ...(role ? { role } : {}),
        });
        ui.linkFormId = "";
      });
      return;
    }
    const unlink = target.closest("[data-milestone-unlink]");
    if (unlink) {
      const id = unlink.getAttribute("data-milestone-id") || "";
      const linkId = unlink.getAttribute("data-milestone-unlink") || "";
      if (!id || !linkId) return;
      await withBusy("已取消关联", async () => {
        await callJson(
          "DELETE",
          `/api/v1/milestones/${encodeURIComponent(id)}/tickets/${encodeURIComponent(linkId)}`,
        );
      });
      return;
    }
    const move = target.closest("[data-milestone-move]");
    if (move) {
      const id = move.getAttribute("data-milestone-id") || "";
      const direction = move.getAttribute("data-milestone-move") || "";
      const sorted = milestoneListView(ui.milestones);
      const index = sorted.findIndex((item) => item.milestoneId === id);
      const neighborIndex = direction === "up" ? index - 1 : index + 1;
      if (index < 0 || neighborIndex < 0 || neighborIndex >= sorted.length) return;
      const item = sorted[index];
      const neighbor = sorted[neighborIndex];
      await withBusy("排序已更新", async () => {
        if (item.sortOrder === neighbor.sortOrder) {
          const neighborOrder = direction === "up"
            ? neighbor.sortOrder + 10
            : Math.max(0, neighbor.sortOrder - 10);
          await callJson("PATCH", `/api/v1/milestones/${encodeURIComponent(neighbor.milestoneId)}`, {
            sortOrder: neighborOrder,
          });
          return;
        }
        const ownOrder = item.sortOrder;
        const neighborOrder = neighbor.sortOrder;
        await callJson("PATCH", `/api/v1/milestones/${encodeURIComponent(item.milestoneId)}`, {
          sortOrder: neighborOrder,
        });
        await callJson("PATCH", `/api/v1/milestones/${encodeURIComponent(neighbor.milestoneId)}`, {
          sortOrder: ownOrder,
        });
      });
      return;
    }
    const changesOpen = target.closest("[data-milestone-changes-open]");
    if (changesOpen) {
      const id = changesOpen.getAttribute("data-milestone-changes-open") || "";
      if (!id) return;
      if (ui.changes[id]) {
        delete ui.changes[id];
        render();
        return;
      }
      try {
        const data = await loadMilestoneChanges(id, 50);
        ui.changes[id] = Array.isArray(data.changes) ? data.changes : [];
        render();
      } catch (error) {
        toast(error instanceof Error ? error.message : "读取变更历史失败");
      }
    }
  });

  container.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.matches("[data-milestone-show-archived]")) {
      ui.includeArchived = target.checked === true;
      void refresh();
    }
  });

  void refresh();
}

/** 任务详情：仅按 link 反查包含该票 / 组的里程碑（含可见性过滤交给调用方）。 */
export function matchingMilestonesForTicket(milestones, ticketId, groupId = "") {
  const list = Array.isArray(milestones) ? milestones : [];
  return list.filter((milestone) => {
    const links = Array.isArray(milestone?.linkedTickets) ? milestone.linkedTickets : [];
    return links.some(
      (link) =>
        (ticketId && link?.ticketId === ticketId) ||
        (groupId && link?.groupId === groupId),
    );
  });
}

async function loadAllPartnerMilestones() {
  const partnersRes = await callJson("GET", "/api/v1/partners");
  const partners = Array.isArray(partnersRes.partners) ? partnersRes.partners : [];
  const out = [];
  for (const partner of partners) {
    if (!partner?.id) continue;
    try {
      const data = await loadPartnerMilestones(partner.id, false);
      const list = Array.isArray(data.milestones) ? data.milestones : [];
      for (const milestone of list) {
        out.push({ ...milestone, partnerName: partner.name || partner.id });
      }
    } catch {
      /* 单个执事读不到不影响其他执事 */
    }
  }
  return out;
}

/**
 * 任务详情里的只读「所属里程碑」小块 + 「关联到里程碑」选择器。
 * 不改票端点；前端按 GET /partners + /milestones 列表匹配 linkedTickets。
 */
export function mountTicketMilestones(container, ticketId, groupId = "") {
  if (!container || !milestoneEntryVisible(state.capabilities) || !ticketId) {
    if (container) container.replaceChildren();
    return;
  }
  let allMilestones = [];
  const render = () => {
    const matched = matchingMilestonesForTicket(allMilestones, ticketId, groupId);
    const options = allMilestones
      .filter((item) => item.status !== "archived")
      .map(
        (item) =>
          `<option value="${esc(item.milestoneId)}">${esc(item.title || item.milestoneId)}（${esc(
            milestoneStatusLabel(item.status),
          )}${item.partnerName ? ` · ${esc(item.partnerName)}` : ""}）</option>`,
      )
      .join("");
    container.innerHTML = `<section class="td-section" data-ticket-milestones="${esc(ticketId)}">
      <h3>所属里程碑<span>${matched.length}</span></h3>
      ${
        matched.length > 0
          ? `<ul class="milestone-ticket-list">${matched
              .map(
                (item) =>
                  `<li><span class="tk-chip">${esc(milestoneStatusLabel(item.status))}</span> ${esc(
                    item.title || item.milestoneId,
                  )}${item.partnerName ? ` <span class="pf-read-meta">${esc(item.partnerName)}</span>` : ""}</li>`,
              )
              .join("")}</ul>`
          : `<p class="td-note">还没有关联到里程碑。</p>`
      }
      <div class="milestone-ticket-link">
        <select class="modal-input" data-ticket-milestone-select ${options ? "" : "disabled"}>
          ${options || '<option value="">没有可关联的里程碑</option>'}
        </select>
        <button class="ghost" type="button" data-ticket-milestone-link ${
          options ? "" : "disabled"
        }>关联到里程碑</button>
      </div>
    </section>`;
  };

  container.addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest("[data-ticket-milestone-link]");
    if (!button) return;
    const select = container.querySelector("[data-ticket-milestone-select]");
    const milestoneId = select?.value || "";
    if (!milestoneId) return;
    button.disabled = true;
    try {
      await callJson("POST", `/api/v1/milestones/${encodeURIComponent(milestoneId)}/tickets`, {
        ticketId,
        role: "member",
      });
      toast("已关联到里程碑");
      allMilestones = await loadAllPartnerMilestones();
      render();
    } catch (error) {
      toast(error instanceof Error ? error.message : "关联失败");
      button.disabled = false;
    }
  });

  void (async () => {
    try {
      allMilestones = await loadAllPartnerMilestones();
      render();
    } catch {
      container.replaceChildren();
    }
  })();
}
