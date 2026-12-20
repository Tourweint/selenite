/**
 * 阶段 4.3 复盘与改进：前端纯函数（2026-12-20）。
 *
 * 不碰 DOM / 浏览器 API，node --test 可直接测（web-retrospectives.test.mjs）。
 * 口径：复盘卡只展示叙事与逐条建议；每条建议独立「确认 / 暂不」，
 * 没有批量确认 / 全部应用；开关关时不渲染入口。
 */

export const RETROSPECTIVE_KIND_LABELS = {
  memory_preference: "记忆 · 偏好",
  memory_contract: "记忆 · 契约",
  skill: "技能",
  task_template: "任务模板",
};

export const RETROSPECTIVE_STATUS_LABELS = {
  generating: "生成中",
  ready: "待确认",
  dismissed: "已忽略",
  failed: "生成失败",
};

export const SUGGESTION_STATUS_LABELS = {
  pending: "待确认",
  confirmed: "已确认",
  rejected: "暂不",
  stale: "已失效",
};

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function strings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/** 开关关（capabilities.retrospective === false）时隐藏全部复盘入口 / 列表。 */
export function retrospectiveEntryVisible(capabilities) {
  return capabilities?.retrospective !== false;
}

/** 列表投影：隐藏 dismissed（整卡忽略后不再展示）；不创造本地状态。 */
export function retrospectiveListVisible(retrospectives, capabilities) {
  if (!retrospectiveEntryVisible(capabilities)) return [];
  const list = Array.isArray(retrospectives) ? retrospectives : [];
  return list.filter((item) => item && typeof item === "object" && item.status !== "dismissed");
}

function suggestionView(suggestion) {
  const kind = trimmed(suggestion?.kind);
  const status = trimmed(suggestion?.status) || "pending";
  const payload = suggestion?.payload && typeof suggestion.payload === "object" ? suggestion.payload : {};
  let body = "";
  let sourceMemoryId = "";
  let templateName = "";
  let skillName = "";
  if (kind === "memory_preference") {
    body = trimmed(payload.content);
  } else if (kind === "memory_contract") {
    sourceMemoryId = trimmed(payload.sourceMemoryId);
    body = sourceMemoryId ? `引用已有偏好 ${sourceMemoryId}` : "";
  } else if (kind === "skill") {
    skillName = trimmed(payload.name);
    body = trimmed(payload.summary) || skillName;
  } else if (kind === "task_template") {
    const template = payload.template && typeof payload.template === "object" ? payload.template : {};
    templateName = trimmed(template.name);
    const steps = Array.isArray(template.steps) ? template.steps.length : 0;
    body = [templateName, steps > 0 ? `${steps} 步` : ""].filter(Boolean).join(" · ");
  }
  const result = suggestion?.result && typeof suggestion.result === "object" ? suggestion.result : null;
  return {
    suggestionId: trimmed(suggestion?.suggestionId),
    kind,
    kindLabel: RETROSPECTIVE_KIND_LABELS[kind] || kind || "建议",
    status,
    statusLabel: SUGGESTION_STATUS_LABELS[status] || status,
    title: RETROSPECTIVE_KIND_LABELS[kind] || kind || "建议",
    body,
    reason: trimmed(payload.reason),
    sourceMemoryId,
    skillName,
    templateName,
    result,
    canConfirm: status === "pending",
    canReject: status === "pending",
    needsConfirmDialog: kind === "memory_contract",
  };
}

/** 复盘卡展示数据：叙事 + 逐条建议（不含任何批量操作）。 */
export function retrospectiveCardView(retrospective) {
  const narrative = retrospective?.narrative && typeof retrospective.narrative === "object"
    ? retrospective.narrative
    : {};
  const suggestions = Array.isArray(retrospective?.suggestions)
    ? retrospective.suggestions.map(suggestionView)
    : [];
  return {
    retrospectiveId: trimmed(retrospective?.retrospectiveId),
    triggerKind: trimmed(retrospective?.triggerKind),
    subjectType: trimmed(retrospective?.subjectType),
    subjectId: trimmed(retrospective?.subjectId),
    projectId: trimmed(retrospective?.projectId),
    status: trimmed(retrospective?.status) || "generating",
    statusLabel: RETROSPECTIVE_STATUS_LABELS[trimmed(retrospective?.status)] || trimmed(retrospective?.status),
    errorCode: trimmed(retrospective?.errorCode),
    narrative: {
      did: trimmed(narrative.did),
      worked: strings(narrative.worked),
      failed: strings(narrative.failed),
      lessons: strings(narrative.lessons),
    },
    suggestions,
    canRetry: trimmed(retrospective?.status) === "failed",
    canDismiss: trimmed(retrospective?.status) !== "dismissed",
  };
}

/** 单条建议确认请求：只允许逐条；skill 的 enable 默认 false，只有显式勾选才 true。 */
export function confirmRequestFor(retrospectiveId, suggestion, options = {}) {
  const rid = trimmed(retrospectiveId);
  const sid = trimmed(suggestion?.suggestionId);
  const path = `/api/v1/agent/retrospectives/${encodeURIComponent(rid)}/suggestions/${encodeURIComponent(sid)}/confirm`;
  const body = suggestion?.kind === "skill" && options?.enable === true ? { enable: true } : {};
  return { method: "POST", path, body };
}

export function rejectRequestFor(retrospectiveId, suggestionId) {
  return {
    method: "POST",
    path: `/api/v1/agent/retrospectives/${encodeURIComponent(trimmed(retrospectiveId))}/suggestions/${encodeURIComponent(trimmed(suggestionId))}/reject`,
    body: {},
  };
}

export function dismissRequestFor(retrospectiveId) {
  return {
    method: "POST",
    path: `/api/v1/agent/retrospectives/${encodeURIComponent(trimmed(retrospectiveId))}/dismiss`,
    body: {},
  };
}

export function retryRequestFor(retrospectiveId) {
  return {
    method: "POST",
    path: `/api/v1/agent/retrospectives/${encodeURIComponent(trimmed(retrospectiveId))}/retry`,
    body: {},
  };
}

export function manualRetrospectiveBody(subjectId, options = {}) {
  const id = trimmed(subjectId);
  const project = trimmed(options?.project);
  const requestId = trimmed(options?.requestId);
  return {
    subjectType: "ticket_group",
    subjectId: id,
    ...(project ? { project } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

/** 确认模板建议后复用 2.6 apply 参数构造（幂等 applicationId 由调用方提供）。 */
export function templateApplyRequestFor(templateId, applicationId, projectId = "") {
  const project = trimmed(projectId);
  return {
    method: "POST",
    path: `/api/v1/agent/task-templates/${encodeURIComponent(trimmed(templateId))}/apply`,
    body: { applicationId: trimmed(applicationId), ...(project ? { project } : {}) },
  };
}

/** 没有批量确认 / 全部应用：任何卡片只暴露逐条动作。 */
export function hasBulkSuggestionAction() {
  return false;
}
