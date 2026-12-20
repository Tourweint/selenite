/**
 * 观察面板前端（2026-12-07 E 批 O4；2026-12-20 收口 P1/P7）：复用侧栏「任务」分区的
 * 折叠文件夹形态，不新建页面。
 *
 * 纯副作用模块：模块顶层注册「刷新观察」入口，app.js 只需 import 本文件。
 * 取数与渲染分离：取数走 net.request（同源鉴权）；树形/统计/时间线的纯变换在
 * orchestration-view.js（node --test 可直接验，见 src/web-orchestration-panel.test.mjs）。
 *
 * 2026-12-20 收口：
 * - 查询不再带群聊 id（编排 group 与群聊无关），改调最近模式 `GET /agent/orchestration`；
 * - 按 groupId 分段展示，票树按 depth 缩进；
 * - 5s 自动刷新：stopped / 页面隐藏跳过，指纹相同不重绘，重绘保留已展开回放。
 *
 * 降级口径：ORCHESTRATION_ENABLED 关 / 400 / 读失败一律当空列表，不弹 toast
 * （观察是旁路，不能因为没开编排就给用户报错）。
 */

import { openConversation } from "./chat-open.js";
import { el } from "./dom.js";
import { request } from "./net.js";
import { state } from "./state.js";
import { openSaveTemplateFromOrchestration } from "./tasks-template.js";
import { openRetrospectiveForGroup, openRetrospectiveList } from "./retrospectives.js";
import {
  buildTicketTree,
  eventTimeline,
  failureRatePercent,
  groupNodesByGroup,
  nodeSummary,
  viewFingerprint,
} from "./orchestration-view.js";

const PANEL_KEY = "orch-observe";
const ORCH_POLL_MS = 5000;
const EMPTY = { enabled: false, groupId: "", nodes: [], stats: { running: 0, queued: 0, failureRate: 0 }, replay: { scope: "ticket", ids: [] } };

/** 最近一次视图（调试/测试可读）。 */
let observed = { ...EMPTY };
/** 当前展开的回放票号与最近事件缓存（跨重绘保留）。 */
let replayTicketId = "";
let replayState = null; // { ticketId, events }
let renderedRows = new Map();
let lastRenderedFingerprint = "";
let pollTimer = 0;

/** 读一次 GET /orchestration（最近模式，不带 group）；关开关 / 空 nodes / 异常都归一成空视图。 */
export async function loadOrchestration() {
  try {
    const response = await request("/api/v1/agent/orchestration", { cache: "no-store" });
    if (!response.ok) return { ...EMPTY };
    const data = await response.json().catch(() => null);
    if (!data || data.enabled === false || !Array.isArray(data.nodes) || data.nodes.length === 0) {
      return { ...EMPTY };
    }
    return {
      enabled: true,
      groupId: data.groupId || "",
      nodes: data.nodes,
      stats: data.stats || EMPTY.stats,
      replay: data.replay || EMPTY.replay,
    };
  } catch {
    return { ...EMPTY };
  }
}

/** 回放某张票的事件时间线：GET /events?scope=ticket&id=...；失败回空，不弹 toast。 */
export async function loadReplay(ticketId) {
  if (!ticketId) return [];
  try {
    const response = await request(
      `/api/v1/agent/events?scope=ticket&id=${encodeURIComponent(ticketId)}`,
      { cache: "no-store" },
    );
    if (!response.ok) return [];
    const data = await response.json().catch(() => null);
    return eventTimeline(data?.events);
  } catch {
    return [];
  }
}

/** 回放时间线节点（含空态）；抽出来便于重绘时复用缓存。 */
function buildReplayNode(events) {
  const timeline = document.createElement("div");
  timeline.className = "orch-replay";
  if (!Array.isArray(events) || events.length === 0) {
    timeline.textContent = "没有可回放的事件";
    return timeline;
  }
  for (const item of events) {
    const line = document.createElement("div");
    line.className = "orch-replay-line";
    line.textContent = `${item.at} · ${item.kind} · ${item.actor} · ${JSON.stringify(item.data ?? {})}`;
    timeline.append(line);
  }
  return timeline;
}

function attachReplay(row, ticketId, events) {
  if (!row || replayTicketId !== ticketId) return;
  row.querySelector(":scope > .orch-replay")?.remove();
  row.append(buildReplayNode(events));
}

/** 侧栏「编排观察」折叠组：三数摘要 + 按编排组分段 + 票树（depth 缩进）+ 行内回放。 */
export function renderOrchestrationPanel(view, box = el.chats) {
  if (!box) return null;
  // 侧栏重绘会 replaceChildren；同一帧内也可能被多次调用——先拆旧面板再挂新的。
  box.querySelector(":scope > .orch-observe")?.remove();
  renderedRows = new Map();
  const nodes = Array.isArray(view?.nodes) ? view.nodes : [];
  const stats = view?.stats || EMPTY.stats;
  const wrap = document.createElement("div");
  wrap.className = "chat-folder orch-observe";
  wrap.dataset.folder = PANEL_KEY;
  const head = document.createElement("button");
  head.type = "button";
  head.className = "chat-folder-head";
  head.setAttribute("aria-expanded", "true");
  head.innerHTML = `<span class="chat-folder-name">编排观察</span>
    <span class="orch-stat" data-orch="running">在跑 ${Number(stats.running) || 0}</span>
    <span class="orch-stat" data-orch="queued">排队 ${Number(stats.queued) || 0}</span>
    <span class="orch-stat attention" data-orch="failure">失败率 ${failureRatePercent(stats.failureRate)}</span>
    ${state.capabilities.retrospective !== false ? `<button type="button" class="ghost orch-retro-list" aria-label="最近复盘">最近复盘</button>` : ""}`;
  head.querySelector(".orch-retro-list")?.addEventListener("click", (event) => {
    event.stopPropagation();
    void openRetrospectiveList("");
  });
  wrap.append(head);
  const fold = document.createElement("div");
  fold.className = "chat-folder-fold";
  const body = document.createElement("div");
  body.className = "chat-folder-body orch-observe-body";
  if (nodes.length === 0) {
    const empty = document.createElement("div");
    empty.className = "orch-empty";
    empty.textContent = "最近没有编排任务";
    body.append(empty);
  } else {
    for (const [groupId, groupNodes] of groupNodesByGroup(nodes)) {
      const section = document.createElement("div");
      section.className = "orch-group";
      section.dataset.groupId = groupId;
      const title = document.createElement("div");
      title.className = "orch-group-title";
      title.textContent = groupId || "未分组";
      title.title = groupId || "未分组";
      section.append(title);
      // 阶段 2.6 任务模板（2026-12-20）：带编排组的票树可「存为模板」（开关关时不渲染）。
      if (groupId && state.capabilities.taskTemplates !== false) {
        const save = document.createElement("button");
        save.type = "button";
        save.className = "ghost tt-orch-save";
        save.textContent = "存为模板";
        save.setAttribute("aria-label", "把这次编排存为任务模板");
        save.addEventListener("click", (event) => {
          event.stopPropagation();
          void openSaveTemplateFromOrchestration(groupId);
        });
        section.append(save);
      }
      // 阶段 4.3 复盘与改进（2026-12-20）：带编排组的票树可「写复盘」（开关关时不渲染）。
      if (groupId && state.capabilities.retrospective !== false) {
        const retro = document.createElement("button");
        retro.type = "button";
        retro.className = "ghost orch-retro-save";
        retro.textContent = "写复盘";
        retro.setAttribute("aria-label", "为这次编排写一份复盘");
        retro.addEventListener("click", (event) => {
          event.stopPropagation();
          void openRetrospectiveForGroup(groupId);
        });
        section.append(retro);
      }
      for (const node of buildTicketTree(groupNodes)) section.append(orchRow(node));
      body.append(section);
    }
  }
  fold.append(body);
  wrap.append(fold);
  head.addEventListener("click", () => {
    const closed = wrap.classList.toggle("is-closed");
    head.setAttribute("aria-expanded", closed ? "false" : "true");
  });
  box.append(wrap);
  lastRenderedFingerprint = viewFingerprint(view);
  return wrap;
}

/** 一行票：点击进 task-<票号> 专线；「回放」就地展开事件时间线。 */
function orchRow(rawNode) {
  const node = nodeSummary(rawNode);
  const ticketId = node.ticketId;
  const depth = Number(rawNode?.depth) || 0;
  const row = document.createElement("div");
  row.className = "orch-node";
  row.dataset.ticketId = ticketId;
  row.dataset.depth = String(depth);
  row.style.setProperty("--orch-depth", String(depth));
  if (ticketId) renderedRows.set(ticketId, row);
  const main = document.createElement("button");
  main.type = "button";
  main.className = "side-item task-row orch-node-main";
  const name = document.createElement("span");
  name.className = "side-item-label";
  name.textContent = `${node.title} · ${ticketId}`;
  const meta = document.createElement("span");
  meta.className = "orch-node-meta";
  const tags = [node.status];
  if (node.dependsOn.length) tags.push(`依赖 ${node.dependsOn.join(",")}`);
  if (node.blockedReason) tags.push(`阻塞 ${node.blockedReason}`);
  if (node.spent) tags.push(`花销 ${node.spent}`);
  if (node.budget) tags.push(`预算 ${node.budget}`);
  if (node.lastAction) tags.push(`最后动作 ${node.lastAction.slice(0, 40)}`);
  meta.textContent = tags.filter(Boolean).join(" · ");
  meta.title = tags.filter(Boolean).join("\n");
  main.append(name, meta);
  main.addEventListener("click", () => void openConversation(`task-${ticketId}`));
  row.append(main);

  // 重绘保留已展开回放：命中同一票时直接挂回已有事件，不用等重新请求。
  if (replayTicketId === ticketId && replayState?.ticketId === ticketId) {
    attachReplay(row, ticketId, replayState.events);
  }

  const replayBtn = document.createElement("button");
  replayBtn.type = "button";
  replayBtn.className = "orch-replay-btn";
  replayBtn.textContent = "回放";
  replayBtn.title = "看这张票的事件时间线";
  replayBtn.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (replayTicketId === ticketId) {
      replayTicketId = "";
      replayState = null;
      for (const item of renderedRows.values()) {
        item.querySelector(":scope > .orch-replay")?.remove();
      }
      return;
    }
    replayTicketId = ticketId;
    replayState = null;
    for (const item of renderedRows.values()) {
      item.querySelector(":scope > .orch-replay")?.remove();
    }
    const events = await loadReplay(ticketId);
    if (replayTicketId !== ticketId) return;
    replayState = { ticketId, events };
    attachReplay(renderedRows.get(ticketId) || row, ticketId, events);
  });
  row.append(replayBtn);
  return row;
}

/**
 * 侧栏刷新钩子 / 5s 轮询：拉最近模式观察视图。
 * 未启用或空 → 移除旧面板；指纹相同且面板还在 → 不重绘。
 */
export async function refreshOrchestrationPanel() {
  const view = await loadOrchestration();
  observed = view;
  const box = el.chats;
  if (!box) return null;
  if (!view.enabled) {
    box.querySelector(":scope > .orch-observe")?.remove();
    lastRenderedFingerprint = "";
    return null;
  }
  const fingerprint = viewFingerprint(view);
  const existing = box.querySelector(":scope > .orch-observe");
  if (existing && fingerprint === lastRenderedFingerprint) return existing;
  return renderOrchestrationPanel(view, box);
}

function startOrchestrationWatch() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (document.body?.dataset?.runtime === "stopped") return;
    if (document.visibilityState === "hidden") return;
    void refreshOrchestrationPanel();
  }, ORCH_POLL_MS);
}

startOrchestrationWatch();

export { observed as orchestrationView };
