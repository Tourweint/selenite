/**
 * 观察面板的纯函数（2026-12-07 E 批 O4）：group 取值、票树、统计、回放入口。
 *
 * 刻意不碰 DOM / request：orchestration-panel.js 负责渲染与取数，这里只做可单测的变换。
 * node --test 直接 import（见 src/web-orchestration-panel.test.mjs）。
 */

/**
 * group 取值口径：当前群上下文优先，否则退回节点自带的 groupId。
 * 节点 groupId 不一致时以第一个非空为准（同一批派活的节点应同群）。
 */
export function resolveGroupId(currentGroupId, nodes) {
  if (typeof currentGroupId === "string" && currentGroupId.trim()) return currentGroupId.trim();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const id = typeof node?.groupId === "string" ? node.groupId.trim() : "";
    if (id) return id;
  }
  return "";
}

/** 失败率 0–1 → 百分比整数字符串（如 0.125 → "13%"）；无效值回 "0%"。 */
export function failureRatePercent(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) return "0%";
  return `${Math.round(n * 100)}%`;
}

/**
 * 按 parentTicketId 把节点铺成树：根节点（无父或父不在本组）在前，子节点紧跟父后。
 * 同一父下保原顺序；依赖边 dependsOn 只在渲染层标注，不改变树形。
 * 2026-12-20 收口：返回节点浅拷贝并带 `depth`（根 0，子 +1），保持可 `.ticketId` 直取。
 */
export function buildTicketTree(nodes) {
  const list = Array.isArray(nodes) ? nodes.filter((node) => node && typeof node === "object") : [];
  const byId = new Map();
  for (const node of list) {
    const id = String(node.ticketId || "");
    if (id && !byId.has(id)) byId.set(id, node);
  }
  const children = new Map();
  const roots = [];
  for (const node of list) {
    const id = String(node.ticketId || "");
    const parentId = typeof node.parentTicketId === "string" ? node.parentTicketId : "";
    const parent = parentId && parentId !== id && byId.has(parentId) ? parentId : null;
    if (!parent) roots.push(node);
    else {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(node);
    }
  }
  const flat = [];
  const seen = new Set();
  const visit = (node, depth) => {
    const id = String(node?.ticketId || "");
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    flat.push({ ...node, depth });
    for (const child of children.get(id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  // 异常环数据兜底：未被访问到的节点按根补出，避免整块丢失。
  for (const node of list) {
    const id = String(node?.ticketId || "");
    if (!id || !seen.has(id)) visit(node, 0);
  }
  return flat;
}

/**
 * 观察面板分段：把节点按编排组归组（Map 保首次出现顺序）。
 * 口径：显式 groupId 优先；缺失时若父票在列表内则随父票归组；
 * 根票缺失 groupId 但被其他票当作 groupId / parentTicketId 引用时归到自己票号；其余归 ""。
 */
export function groupNodesByGroup(nodes) {
  const list = Array.isArray(nodes) ? nodes.filter((node) => node && typeof node === "object") : [];
  const byId = new Map();
  const referenced = new Set();
  for (const node of list) {
    const id = String(node.ticketId || "").trim();
    if (id && !byId.has(id)) byId.set(id, node);
    const parentId = typeof node.parentTicketId === "string" ? node.parentTicketId.trim() : "";
    if (parentId) referenced.add(parentId);
    const groupId = typeof node.groupId === "string" ? node.groupId.trim() : "";
    if (groupId) referenced.add(groupId);
  }
  const keyOf = (node, stack = new Set()) => {
    const id = String(node?.ticketId || "").trim();
    const raw = typeof node?.groupId === "string" ? node.groupId.trim() : "";
    const parentId = typeof node?.parentTicketId === "string" ? node.parentTicketId.trim() : "";
    const parent = parentId && parentId !== id ? byId.get(parentId) : null;
    if (parent && !stack.has(parentId)) {
      const next = new Set(stack);
      if (id) next.add(id);
      const parentKey = keyOf(parent, next);
      // 子票 groupId 就是父票号（入票默认）或为空时，跟父票同一段展示。
      if (!raw || raw === parentId || raw === id) return parentKey || parentId;
    }
    if (raw) return raw;
    if (id && referenced.has(id)) return id;
    return "";
  };
  const groups = new Map();
  for (const node of list) {
    const key = keyOf(node);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  return groups;
}

/** 视图指纹：键序稳定的规范化 JSON，相同内容返回同一串（用于轮询跳过重绘）。 */
export function viewFingerprint(view) {
  const canonical = (value) => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      const out = {};
      for (const key of Object.keys(value).sort()) {
        if (value[key] === undefined) continue;
        out[key] = canonical(value[key]);
      }
      return out;
    }
    return value;
  };
  try {
    return JSON.stringify(canonical(view ?? null));
  } catch {
    return "";
  }
}

/** 一行的展示口径：票号 + 需求首行 + 状态 + 依赖 / 阻塞 / 预算 / 花销 / 最后动作。 */
export function nodeSummary(node) {
  const deps = Array.isArray(node.dependsOn) ? node.dependsOn.filter((d) => typeof d === "string") : [];
  const budget = node.budget && typeof node.budget === "object" ? node.budget : null;
  const spent = node.spent && typeof node.spent === "object" ? node.spent : {};
  const tokens = Number(spent.tokens) || 0;
  const minutes = Number(spent.minutes) || 0;
  const toolCalls = Number(spent.toolCalls) || 0;
  return {
    ticketId: String(node.ticketId || ""),
    title: String(node.prompt || "").trim().split(/\r?\n/)[0] || "（没有说明）",
    status: String(node.status || ""),
    dependsOn: deps,
    blockedReason: typeof node.blockedReason === "string" ? node.blockedReason : "",
    budget: budget
      ? `${Number(budget.maxTokens) || 0} tokens / ${Number(budget.maxMinutes) || 0} 分 / ${Number(budget.maxToolCalls) || 0} 步`
      : "",
    spent: `${tokens} tokens / ${minutes} 分 / ${toolCalls} 步`,
    lastAction: typeof node.lastAction === "string" ? node.lastAction : "",
  };
}

/** 事件时间线的一行：at / kind / actor / data（data 交展示层 JSON.stringify）。 */
export function eventTimeline(events) {
  return (Array.isArray(events) ? events : [])
    .filter((event) => event && typeof event === "object")
    .map((event) => ({
      at: typeof event.at === "string" ? event.at : "",
      kind: String(event.kind || ""),
      actor: String(event.actor || ""),
      data: event.data,
    }));
}

/**
 * 审批按票归组（E 批 O3 展示侧）：把 pending 的 task-<ticketId> 会话映射回票，
 * 只做展示映射，不改审批库 / 不并发放行。
 */
export function groupApprovalsByTicket(items, tickets) {
  const map = new Map();
  for (const ticket of tickets || []) map.set(String(ticket.ticketId), []);
  for (const item of items || []) {
    const external = String(item?.conversationId || "");
    if (external.startsWith("task-") && map.has(external.slice(5))) {
      map.get(external.slice(5)).push(item);
    }
  }
  return map;
}

/**
 * 审批「全部批准」的范围口径（2026-12-20 收口）：只保留本卡票集合内的
 * task-<ticketId> 项且有 callId 的条目；全局其它待办不进入本卡批量。
 * tickets 接受 { ticketId } 列表或票号字符串数组（兼容单测/旧调用）。
 */
export function approvableItemsForGroup(items, tickets) {
  const allowed = new Set();
  for (const ticket of Array.isArray(tickets) ? tickets : []) {
    const ticketId =
      typeof ticket === "string" ? ticket.trim() : String(ticket?.ticketId ?? "").trim();
    if (ticketId) allowed.add(ticketId);
  }
  return (Array.isArray(items) ? items : []).filter((item) => {
    if (!item || !item.callId) return false;
    const external = String(item.conversationId || "");
    return external.startsWith("task-") && allowed.has(external.slice(5));
  });
}

