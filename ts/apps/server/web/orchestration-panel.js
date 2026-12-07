/**
 * 观察面板前端（2026-12-07 E 批 O4）：复用侧栏「任务」分区的折叠文件夹形态，不新建页面。
 *
 * 纯副作用模块：模块顶层注册「刷新观察」入口，app.js 只需 import 本文件。
 * 取数与渲染分离：取数走 net.request（同源鉴权）；树形/统计/时间线的纯变换在
 * orchestration-view.js（node --test 可直接验，见 web-orchestration-panel.test.mjs）。
 *
 * 降级口径：group 缺失 / ORCHESTRATION_ENABLED 关 / 400 / 读失败一律当空列表，不弹 toast
 * （观察是旁路，不能因为没开编排就给用户报错）。
 */

import { openConversation } from "./chat-open.js";
import { el } from "./dom.js";
import { groups } from "./groups-base.js";
import { request } from "./net.js";
import {
  buildTicketTree,
  eventTimeline,
  failureRatePercent,
  nodeSummary,
  resolveGroupId,
} from "./orchestration-view.js";

const PANEL_KEY = "orch-observe";
const EMPTY = { enabled: false, groupId: "", nodes: [], stats: { running: 0, queued: 0, failureRate: 0 }, replay: { scope: "ticket", ids: [] } };

/** 当前观察上下文：groupId + 最近一次视图；重绘侧栏时据此重新挂面板。 */
let observed = { ...EMPTY };
let replayTicketId = "";

/** 读一次 GET /orchestration；关开关 / 空 nodes / 400 / 异常都归一成空视图。 */
export async function loadOrchestration(groupId) {
  if (!groupId) return { ...EMPTY };
  try {
    const response = await request(
      `/api/v1/agent/orchestration?group=${encodeURIComponent(groupId)}`,
      { cache: "no-store" },
    );
    if (!response.ok) return { ...EMPTY, groupId };
    const data = await response.json().catch(() => null);
    if (!data || data.enabled === false || !Array.isArray(data.nodes) || data.nodes.length === 0) {
      return { ...EMPTY, groupId };
    }
    return {
      enabled: true,
      groupId: data.groupId || groupId,
      nodes: data.nodes,
      stats: data.stats || EMPTY.stats,
      replay: data.replay || EMPTY.replay,
    };
  } catch {
    return { ...EMPTY, groupId };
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

/** 侧栏「编排观察」折叠组：三数摘要 + 按父票铺开的票树 + 行内回放。 */
export function renderOrchestrationPanel(view, box = el.chats) {
  if (!box) return null;
  // 侧栏重绘会 replaceChildren；同一帧内也可能被多次调用——先拆旧面板再挂新的。
  box.querySelector(":scope > .orch-observe")?.remove();
  const nodes = Array.isArray(view?.nodes) ? view.nodes : [];
  const groupId = nodes.length ? resolveGroupId(view.groupId || groups.current?.id, nodes) : (view?.groupId || groups.current?.id || "");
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
    <span class="orch-stat attention" data-orch="failure">失败率 ${failureRatePercent(stats.failureRate)}</span>`;
  wrap.append(head);
  const fold = document.createElement("div");
  fold.className = "chat-folder-fold";
  const body = document.createElement("div");
  body.className = "chat-folder-body orch-observe-body";
  if (nodes.length === 0) {
    const empty = document.createElement("div");
    empty.className = "orch-empty";
    empty.textContent = "这个群暂时没有编排任务";
    body.append(empty);
  } else {
    for (const node of buildTicketTree(nodes)) body.append(orchRow(node));
  }
  fold.append(body);
  wrap.append(fold);
  head.addEventListener("click", () => {
    const closed = wrap.classList.toggle("is-closed");
    head.setAttribute("aria-expanded", closed ? "false" : "true");
  });
  box.append(wrap);
  return wrap;
}

/** 一行票：点击进 task-<票号> 专线；「回放」就地展开事件时间线。 */
function orchRow(rawNode) {
  const node = nodeSummary(rawNode);
  const ticketId = node.ticketId;
  const row = document.createElement("div");
  row.className = "orch-node";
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

  const replayBtn = document.createElement("button");
  replayBtn.type = "button";
  replayBtn.className = "orch-replay-btn";
  replayBtn.textContent = "回放";
  replayBtn.title = "看这张票的事件时间线";
  replayBtn.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (replayTicketId === ticketId) {
      row.querySelector(".orch-replay")?.remove();
      replayTicketId = "";
      return;
    }
    replayTicketId = ticketId;
    row.querySelector(".orch-replay")?.remove();
    const events = await loadReplay(ticketId);
    if (replayTicketId !== ticketId) return;
    const timeline = document.createElement("div");
    timeline.className = "orch-replay";
    if (events.length === 0) {
      timeline.textContent = "没有可回放的事件";
    } else {
      for (const item of events) {
        const line = document.createElement("div");
        line.className = "orch-replay-line";
        line.textContent = `${item.at} · ${item.kind} · ${item.actor} · ${JSON.stringify(item.data ?? {})}`;
        timeline.append(line);
      }
    }
    row.append(timeline);
  });
  row.append(replayBtn);
  return row;
}

/**
 * 侧栏刷新钩子：当前群上下文有 id 时拉一次观察视图并追加到任务分区。
 * 由 chats-groups.js 在 renderGroupedChats 末尾调用；无群上下文时保持空态。
 */
export async function refreshOrchestrationPanel() {
  const view = await loadOrchestration(groups.current?.id || "");
  observed = view;
  if (!view.enabled) return;
  renderOrchestrationPanel(view);
}

export { observed as orchestrationView };
