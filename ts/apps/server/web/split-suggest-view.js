/**
 * 阶段 2.7 自动拆解：前端纯函数（2026-12-20）。
 *
 * 不碰 DOM、不 import 浏览器 API，便于 node --test 直接测（web-split-suggest.test.mjs）。
 * 界面状态（编辑态）每条 = 建议 item 字段 + `checked`（默认 true）；依赖只能指向
 * 排在前面且已勾选的项（天然无环，不做拖拽 / 任意 DAG）。
 */

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

function cleanStringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    const text = trimmed(entry);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

function charLength(value) {
  return [...value].length;
}

function cloneItem(item) {
  return {
    draftId: typeof item?.draftId === "string" ? item.draftId : "",
    title: typeof item?.title === "string" ? item.title : "",
    instruction: typeof item?.instruction === "string" ? item.instruction : "",
    doneWhen: typeof item?.doneWhen === "string" ? item.doneWhen : "",
    writes: Array.isArray(item?.writes) ? [...item.writes] : [],
    dependsOn: Array.isArray(item?.dependsOn) ? [...item.dependsOn] : [],
    checked: item?.checked !== false,
  };
}

/** 把服务端建议换成可编辑的界面状态（默认全部勾选）。 */
export function createEditItems(suggestion) {
  const items = Array.isArray(suggestion?.items) ? suggestion.items : [];
  return items.map((item) => cloneItem({ ...item, checked: true }));
}

/** 第 index 项的依赖候选能不能是第 targetIndex 项：只能更靠前且已勾选。 */
export function canDependOn(items, index, targetIndex) {
  if (!Array.isArray(items)) return false;
  if (!Number.isInteger(index) || !Number.isInteger(targetIndex)) return false;
  if (targetIndex < 0 || index < 0 || targetIndex >= items.length || index >= items.length) {
    return false;
  }
  if (targetIndex >= index) return false;
  return items[targetIndex]?.checked !== false;
}

/**
 * 勾选 / 取消勾选第 index 项（不可变）：
 * 取消勾选某条时，自动清掉排在后面的项对它的依赖（前端纯函数做，服务端 commit 会再校验）。
 */
export function adjustDependencies(items, index, checked) {
  const source = Array.isArray(items) ? items : [];
  if (!Number.isInteger(index) || index < 0 || index >= source.length) {
    return source.map(cloneItem);
  }
  const nextChecked = checked === true;
  const removedId = source[index]?.draftId;
  return source.map((item, current) => {
    const next = cloneItem(item);
    if (current === index) next.checked = nextChecked;
    if (!nextChecked && current > index && removedId) {
      next.dependsOn = next.dependsOn.filter((dep) => dep !== removedId);
    }
    return next;
  });
}

/** 按 draftId 切换勾选状态（不可变）。 */
export function applySuggestionToggle(items, draftId, checked) {
  const source = Array.isArray(items) ? items : [];
  const index = source.findIndex((item) => item.draftId === draftId);
  if (index < 0) return source.map(cloneItem);
  return adjustDependencies(source, index, checked);
}

/** 按 draftId 编辑字段（不可变）；只接受界面可改的字段。 */
export function applySuggestionEdit(items, draftId, patch) {
  const source = Array.isArray(items) ? items : [];
  const index = source.findIndex((item) => item.draftId === draftId);
  if (index < 0) return source.map(cloneItem);
  return source.map((item, current) => {
    if (current !== index) return cloneItem(item);
    const next = cloneItem(item);
    if (patch && typeof patch === "object") {
      if (typeof patch.title === "string") next.title = patch.title;
      if (typeof patch.instruction === "string") next.instruction = patch.instruction;
      if (typeof patch.doneWhen === "string") next.doneWhen = patch.doneWhen;
      if (Array.isArray(patch.writes)) next.writes = cleanStringList(patch.writes);
      if (Array.isArray(patch.dependsOn)) next.dependsOn = cleanStringList(patch.dependsOn);
      if (typeof patch.checked === "boolean") next.checked = patch.checked;
    }
    return next;
  });
}

/**
 * 界面编辑态 → commit 请求体：
 * 去掉未勾选项、保留原顺序、裁剪空白（writes / dependsOn 去空去重）。
 */
export function normalizeSuggestionForCommit(items) {
  const source = Array.isArray(items) ? items : [];
  return source
    .filter((item) => item?.checked !== false)
    .map((item) => ({
      draftId: trimmed(item?.draftId),
      title: trimmed(item?.title),
      instruction: trimmed(item?.instruction),
      doneWhen: trimmed(item?.doneWhen),
      writes: cleanStringList(item?.writes),
      dependsOn: cleanStringList(item?.dependsOn),
    }));
}

/** 前端预校验（1–5 条、必填、长度上限、依赖顺序）；返回 `{ ok, error }`。 */
export function validateEditedSuggestion(items) {
  const selected = (Array.isArray(items) ? items : []).filter((item) => item?.checked !== false);
  if (selected.length < 1 || selected.length > 5) {
    return { ok: false, error: "至少保留 1 条、最多 5 条子任务" };
  }
  const earlierIds = new Set();
  for (const item of selected) {
    const draftId = trimmed(item?.draftId);
    if (!draftId) return { ok: false, error: "子任务缺少 draftId" };
    const title = trimmed(item?.title);
    if (!title) return { ok: false, error: "子任务标题不能为空" };
    if (charLength(title) > 80) return { ok: false, error: "子任务标题不超过 80 字" };
    const instruction = trimmed(item?.instruction);
    if (!instruction) return { ok: false, error: "子任务执行要求不能为空" };
    if (charLength(instruction) > 4000) return { ok: false, error: "子任务执行要求不超过 4000 字" };
    const doneWhen = trimmed(item?.doneWhen);
    if (!doneWhen) return { ok: false, error: "完成标准不能为空" };
    if (charLength(doneWhen) > 500) return { ok: false, error: "完成标准不超过 500 字" };
    const writes = cleanStringList(item?.writes);
    if (writes.length > 20) return { ok: false, error: "预计写入路径最多 20 条" };
    const dependsOn = cleanStringList(item?.dependsOn);
    for (const dep of dependsOn) {
      if (!earlierIds.has(dep)) {
        return { ok: false, error: "依赖只能指向排在前面且已勾选的子任务" };
      }
    }
    earlierIds.add(draftId);
  }
  return { ok: true, error: "" };
}

/** 建议卡展示数据：风险、并发、每条可选项 / 依赖候选（只列排在前面且已勾选的项）。 */
export function suggestionCardView(suggestion, editState) {
  const items = Array.isArray(editState) ? editState : createEditItems(suggestion);
  return {
    suggestionId: typeof suggestion?.suggestionId === "string" ? suggestion.suggestionId : "",
    requirement: typeof suggestion?.requirement === "string" ? suggestion.requirement : "",
    risks: Array.isArray(suggestion?.risks) ? [...suggestion.risks] : [],
    estimatedConcurrency:
      typeof suggestion?.estimatedConcurrency === "number" && Number.isFinite(suggestion.estimatedConcurrency)
        ? suggestion.estimatedConcurrency
        : 1,
    items: items.map((item, index) => {
      const cloned = cloneItem(item);
      return {
        ...cloned,
        dependencyCandidates: items
          .slice(0, index)
          .filter((candidate) => candidate.checked !== false)
          .map((candidate) => ({
            draftId: candidate.draftId,
            title: typeof candidate.title === "string" ? candidate.title : "",
          })),
      };
    }),
  };
}

/**
 * 刷新恢复：按建议状态给出动作。
 * - pending → show-card（重画建议卡）
 * - expired / canceled / failed → restore-input（原文放回输入框）
 * - committed → navigate（按 result 跳转）
 * - 其它 / 无 → clear（清掉 splitSuggestionId，退回普通草稿态）
 */
export function restoreDraftAction(suggestion) {
  if (!suggestion || typeof suggestion !== "object") return { action: "clear" };
  switch (suggestion.status) {
    case "pending":
      return { action: "show-card" };
    case "committed": {
      const parentTicketId = suggestion.result?.parentTicketId ?? null;
      const tickets = Array.isArray(suggestion.result?.tickets) ? suggestion.result.tickets : [];
      const ticketId = parentTicketId ?? tickets[0]?.ticketId ?? null;
      return { action: "navigate", ticketId, parentTicketId };
    }
    case "expired":
    case "canceled":
    case "failed":
      return { action: "restore-input", requirement: String(suggestion.requirement ?? "") };
    default:
      return { action: "clear" };
  }
}

/** 取消恢复输入框原文（纯函数）：返回建议里的原始需求文本。 */
export function cancelRestoreRequirement(suggestion) {
  return typeof suggestion?.requirement === "string" ? suggestion.requirement : "";
}
