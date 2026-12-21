/**
 * 阶段 4.1 目标与里程碑前端纯函数（2026-12-20）。
 *
 * 不碰 DOM / 浏览器 API，node --test 可直接测（web-milestone.test.mjs）。
 * 只做展示投影 / 动作判定 / 错误码转人话；不改里程碑状态、不造本地事实。
 */

export const MILESTONE_STATUS_LABELS = {
  planned: "计划中",
  active: "推进中",
  paused: "已暂停",
  done: "已完成",
  archived: "已归档",
};

export const MILESTONE_ROLE_LABELS = {
  root: "根票",
  member: "单票",
  group: "组",
};

export const MILESTONE_ACTION_LABELS = {
  activate: "开始",
  pause: "暂停",
  resume: "继续",
  complete: "完成",
  reopen: "重开",
  archive: "归档",
};

export const MILESTONE_CHANGE_LABELS = {
  created: "创建",
  updated: "修改",
  reordered: "调整排序",
  status_changed: "状态变化",
  ticket_linked: "关联票树",
  ticket_unlinked: "取消关联",
  archived: "归档",
  reopened: "重开",
  goal_reanchored: "重新对齐目标",
};

const ACTIONS_BY_STATUS = {
  planned: ["activate", "pause", "complete", "archive"],
  active: ["pause", "complete", "archive"],
  paused: ["resume", "complete", "archive"],
  done: ["reopen", "archive"],
  archived: [],
};

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** 能力投影：开关关 / policy 无 milestones → 前端整块不渲染。 */
export function milestoneEntryVisible(capabilities) {
  return capabilities?.milestones === true;
}

/** 目标弹层 / 岗位卡: capability 开且已有目标才渲染里程碑区。 */
export function milestoneSectionVisible(capabilities, hasGoal) {
  return milestoneEntryVisible(capabilities) && Boolean(trimmed(hasGoal));
}

export function milestoneStatusLabel(status) {
  return MILESTONE_STATUS_LABELS[trimmed(status)] || trimmed(status) || "未知";
}

/** 当前状态下允许驱动的显式动作（archived 无动作）。 */
export function milestoneActionsFor(milestone) {
  const status = trimmed(milestone?.status);
  const actions = ACTIONS_BY_STATUS[status] || [];
  return actions.map((action) => ({
    action,
    label: MILESTONE_ACTION_LABELS[action] || action,
  }));
}

export function milestoneActionLabel(action) {
  return MILESTONE_ACTION_LABELS[trimmed(action)] || trimmed(action);
}

export function milestoneChangeLabel(kind) {
  return MILESTONE_CHANGE_LABELS[trimmed(kind)] || trimmed(kind);
}

/** goalStale 提示文案：只是提示，不自动改状态 / 不删里程碑。 */
export function milestoneGoalStaleText(goalStale) {
  return goalStale === true ? "目标已变更，请确认这些里程碑是否仍沿用" : "";
}

export function milestoneLinkLabel(link) {
  const role = trimmed(link?.role);
  const roleLabel = MILESTONE_ROLE_LABELS[role] || role || "引用";
  const ticketId = trimmed(link?.ticketId);
  const groupId = trimmed(link?.groupId);
  const parts = [];
  if (ticketId) parts.push(`票 ${ticketId}`);
  if (groupId) parts.push(`组 ${groupId}`);
  const body = parts.join(" + ") || "（空引用）";
  const suffix = link?.available === false ? "（不可用）" : "";
  return `${roleLabel} · ${body}${suffix}`;
}

export function milestoneLinkView(link) {
  const unavailable = link?.available === false;
  return {
    linkId: trimmed(link?.linkId),
    ticketId: link?.ticketId ?? null,
    groupId: link?.groupId ?? null,
    role: trimmed(link?.role),
    roleLabel: MILESTONE_ROLE_LABELS[trimmed(link?.role)] || trimmed(link?.role),
    linkSource: trimmed(link?.linkSource) || "manual",
    unavailable,
    grayed: unavailable,
    label: milestoneLinkLabel(link),
    createdAt: Number(link?.createdAt) || 0,
  };
}

/** 排序列表投影：按 (sortOrder, createdAt, milestoneId) 升序；只读投影，不改入参。 */
export function milestoneListView(milestones) {
  const list = Array.isArray(milestones) ? milestones : [];
  return [...list]
    .filter((item) => item && typeof item === "object")
    .sort((a, b) => {
      const orderDiff = (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0);
      if (orderDiff !== 0) return orderDiff;
      const createdDiff = (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
      if (createdDiff !== 0) return createdDiff;
      return trimmed(a.milestoneId).localeCompare(trimmed(b.milestoneId));
    })
    .map((item, index, all) => {
      const checks = Array.isArray(item.checks) ? item.checks : [];
      const links = Array.isArray(item.linkedTickets)
        ? item.linkedTickets.map(milestoneLinkView)
        : [];
      return {
        milestoneId: trimmed(item.milestoneId),
        partnerId: trimmed(item.partnerId),
        title: trimmed(item.title) || "（未命名里程碑）",
        description: typeof item.description === "string" ? item.description : "",
        status: trimmed(item.status) || "planned",
        statusLabel: milestoneStatusLabel(item.status),
        sortOrder: Number(item.sortOrder) || 0,
        projectId: item.projectId ?? null,
        goalStale: item.goalStale === true,
        staleNote: milestoneGoalStaleText(item.goalStale === true),
        checkCount: checks.length,
        checks,
        links,
        linkedTickets: links,
        actions: milestoneActionsFor(item),
        archived: trimmed(item.status) === "archived",
        canMoveUp: index > 0,
        canMoveDown: index < all.length - 1,
        createdAt: Number(item.createdAt) || 0,
        updatedAt: Number(item.updatedAt) || 0,
        completedAt:
          item.completedAt === null || item.completedAt === undefined
            ? null
            : Number(item.completedAt) || 0,
      };
    });
}

export function milestoneErrorText(status, body) {
  const error = trimmed(body?.error);
  if (status === 403 || error === "forbidden") return "鉴权失败";
  if (error === "milestones_disabled") return "里程碑未开启";
  if (error === "execution_checks_disabled") return "可执行验收未开启";
  if (error === "partner_not_found") return "执事不存在";
  if (error === "milestone_not_found") return "里程碑不存在";
  if (error === "link_not_found") return "关联不存在";
  if (error === "milestone_archived") return "里程碑已归档，不能再改";
  if (error === "storage_unavailable") return "本地存储不可用，请稍后再试";
  const message = trimmed(body?.message);
  if (message) return message;
  if (status === 0) return "网络不可用，请稍后再试";
  return `操作失败（HTTP ${status}）`;
}
