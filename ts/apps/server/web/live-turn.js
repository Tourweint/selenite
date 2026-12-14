/**
 * 刷新续看（2026-12-07 P2，设计 §2.4）
 *
 * 问题：打开/刷新会话只回读 `/messages`（durable transcript），而模型回合在生成完之前
 * 没有 durable assistant 条目、工具结果在结算时才提交。于是刷新时：
 * - 模型生成中 → 本轮只有 user，屏上只剩「这一轮还没跑完」；
 * - 工具执行中 → 步骤能读到，但当前未结算的步骤被服务端标成 `ok=false`，画成失败。
 *
 * 做法：`running=true` 时把服务端**已落库的 SSE 帧**接回刚回读的 DOM：
 * 1. `GET /messages?sinceSeq=起点` 一次，找到最后一个 `start` 帧作为当前回合起点；
 * 2. 撤掉 transcript 里本轮未收尾的 assistant 条目（它只是半截快照），按帧整轮重建
 *    「思考 / 正文 / 工具 / 卡片」——去重发生在批次层，不猜 callId（契约里没有）；
 * 3. 之后每 2s 带 `sinceSeq` 增量拉，收到 `done` 或 `running=false` 停止并
 *    `openChat(force)` 对齐最终条目；
 * 4. 窗口滑过 / 没有 start / 事件不可用 → `{ degraded:true }` 交回调用方走旧兜底
 *    （提示句 + 轮询重读），并把本轮最后未 settle 的步骤显示为 run 而不是失败。
 *
 * 回滚：`localStorage lifediary.liveAdopt=off` → 不拉帧、不重建，完全回到旧路径。
 *
 * 与 `composer-send.js` 的关系：消费语义对齐（thinking/delta/tool/notice/delegate/
 * approval/attention/error/done），但不共用函数——现场那条链路带着流生命周期
 * （setSending、断点 replayMissing、插话落点），抽公共层会把两条生命周期缠在一起。
 * 已知差异写在 `docs/变更记录/2026-12-07-刷新续看（P2）.md`：回放的工具耗时只能算
 * 「从此刻开始」，会显示 `<1s`；没有流式逐字浮现，直接按累积正文渲染。
 */

import { renderApprovalCard } from "./approval-card.js";
import { nestOutboundRows } from "./agent-message.js";
import { renderAgentMessageEvent } from "./chat-open.js";
import {
  addError,
  addNotice,
  attachUsage,
  fileChangeCollector,
  hideChatErrorAfterDone,
  maybeNotify,
  mountFileSummary,
  scrollToEnd,
  syncCtxMeter,
} from "./chat-notice.js";
import { addMessage, stampMessageClock } from "./chat-thread.js";
import { el } from "./dom.js";
import { buildTurnOps, planLiveReplay } from "./live-turn-events.js";
import { renderMarkdown, syncDelegateHint } from "./markdown.js";
import { request } from "./net.js";
import { state } from "./state.js";
import { applyTicketEvent } from "./tasks-live.js";
import { foldPhaseLabel } from "./tool-chips.js";
import { createToolFlow } from "./tool-flow.js";
import { groupIdFromToolOutput } from "./orchestration-view.js";
import { mountGroupPanel } from "./orchestration-groups.js";

/** 与 chat-open 的旧轮询同档（2026-11-25 口径：2s 问一次）。 */
const LIVE_POLL_MS = 2000;
/** 服务端收尾标记与最终条目落盘之间的缝（沿用 watchRunningTurn 的 400ms）。 */
const ALIGN_DELAY_MS = 400;
const MAX_CONSECUTIVE_FAILURES = 3;
const KEY_LIVE_ADOPT = "lifediary.liveAdopt";

/** 会话 id / 当前会话 / 路由都还对得上才算这次续看仍然有效。 */
function stillHere(session) {
  const route = document.documentElement.dataset.route;
  return (
    session.active &&
    session.conversationId === state.conversationId &&
    (route === undefined || route === "" || route === "chat")
  );
}

function liveAdoptEnabled() {
  try {
    return localStorage.getItem(KEY_LIVE_ADOPT) !== "off";
  } catch {
    return true;
  }
}

/** 撤掉 transcript 里本轮未收尾的 assistant 条目（半截快照，由重放帧整轮重建）。 */
function takePartialAssistant(root) {
  const nodes = root.querySelectorAll(".msg.assistant");
  const last = nodes[nodes.length - 1];
  if (last) last.remove();
}

/**
 * 把「本轮最后未 settle 的步骤」显示成 run（degraded 兜底，方案 §四-4）。
 *
 * 只在回读到的最后一条消息是**本轮未收尾的 assistant**（空正文 + steps）时调用：
 * transcript 无法区分「未结算」与「已失败」，调用方用 `ok=false 且无 output` 作启发式
 * 判断最后一步是不是还在跑。这里只改视觉状态，不伪造结果；步骤本身留在原地。
 * `__turnWork` 是 `toolFlowFromSteps` 挂在消息根上的整轮状态（见 tool-flow.js），
 * 改它的 phase 后再 syncFold，用户展开时不至于又被 syncFold 写回「已中止」。
 */
export function decorateRunningFallback(root, { partialAssistant = false, unsettledLastStep = false } = {}) {
  if (!partialAssistant) return;
  const assistants = root.querySelectorAll(".msg.assistant");
  const turnRoot = assistants[assistants.length - 1];
  if (!turnRoot) return;
  // 只数真正的步骤块：行尾操作块（收起 / +N）也挂 .tchip，但它没有 data-tool，
  // 把它当「最后一步」会永远改不到运行中的那枚。
  const chips = [...turnRoot.querySelectorAll(".tchip")].filter((chip) => chip.dataset.tool);
  if (unsettledLastStep) {
    const last = chips[chips.length - 1];
    if (last && last.dataset.state === "err") {
      // 走块自己的状态口子：详情面板也读同一份 record，免得块上画着"运行中"、
      // 面板里还写"失败"。没有这个口子（别的渲染器）才退回改 dataset。
      if (typeof last.__setState === "function") last.__setState("run");
      else last.dataset.state = "run";
    }
  }
  const turnWork =
    turnRoot.__turnWork || turnRoot.querySelector(":scope > .flow")?.__turnWork || null;
  if (turnWork) {
    turnWork.phase = "running";
    turnWork.syncFold();
    return;
  }
  // 任务专线等别的渲染器没有 `__turnWork`：只做最小的折叠条补丁。
  const fold = turnRoot.querySelector(".tchips-fold");
  if (!fold) return;
  fold.dataset.phase = "running";
  const text = fold.querySelector(".tchips-fold-text");
  if (text) {
    let painted = true;
    try {
      painted = localStorage.getItem("lifediary.turnPhase") !== "off";
    } catch {
      /* 读不到就按显示处理 */
    }
    text.textContent = painted ? foldPhaseLabel("running", chips.length) : `工作 ${chips.length} 步`;
  }
}

/* ── 当前续看会话（模块级一份：同一屏只续一条会话）────────────── */

let session = null;

// 页面离开 / 进 bfcache：不再留着轮询（SPA 内的路由切换由 route.js 收口）。
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => stopLiveTurn());
}

/** 切会话 / 离开对话页 / 本地开流时清理定时器。幂等。 */
export function stopLiveTurn() {
  if (!session) return;
  const current = session;
  session = null;
  current.active = false;
  current.stopTimers();
  if (current.turnRoot?.isConnected) current.turnRoot.classList.remove("is-streaming");
}

/** 兜底：停轮询、挂提示句、交给 chat-open 的旧 watch（调用方传入）。 */
function degrade(sessionRef, reason) {
  if (!sessionRef.active) return;
  sessionRef.active = false;
  sessionRef.stopTimers();
  if (session === sessionRef) session = null;
  sessionRef.turnRoot?.classList.remove("is-streaming");
  sessionRef.onDegraded?.(reason);
}

/**
 * 把一条正在跑的回合接进已经回读好的线程。
 *
 * options：
 * - `conversationId`：会话 id（必须等于 state.conversationId 才动手）；
 * - `root`：回读后的 thread 根（默认 el.thread）；
 * - `sinceSeq`：重放起点（openChat 刚把 maxSeq 归零，正常传 0）；
 * - `partialAssistant`：transcript 最后一条是否是本轮未收尾的 assistant（空正文 + steps）；
 * - `unsettledLastStep`：它最后一步是否像「还在跑」（ok=false 且无 output）；
 * - `isCurrent()`：openChat 的归属判断（token / 会话 id），返回 false 时放弃；
 * - `onFinish()`：收到 done / running=false 后对齐最终条目（openChat(force)）；
 * - `onDegraded(reason)`：窗口滑过 / 事件不可用时走旧兜底。
 *
 * 返回 `{ adopted:true }` 或 `{ adopted:false, degraded:true, reason }` /
 * `{ adopted:false, rollback:true }`。degraded 时不改 DOM，调用方负责旧提示句与轮询。
 */
export async function adoptLiveTurn(options = {}) {
  const conversationId = String(options.conversationId || "");
  const root = options.root || el.thread;
  const sinceSeq = Number.isFinite(options.sinceSeq) ? Number(options.sinceSeq) : 0;
  const isCurrent = typeof options.isCurrent === "function" ? options.isCurrent : () => true;
  if (!conversationId || !root) return { adopted: false, degraded: true, reason: "no-target" };
  if (!liveAdoptEnabled()) return { adopted: false, rollback: true, reason: "rollback" };
  // 同一屏只留一条续看：新的 adopt 接管旧的定时器
  stopLiveTurn();

  let response;
  try {
    response = await request(
      `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?sinceSeq=${sinceSeq}`,
      { cache: "no-store" },
    );
  } catch {
    return { adopted: false, degraded: true, reason: "network" };
  }
  if (!isCurrent() || state.conversationId !== conversationId) {
    return { adopted: false, degraded: true, reason: "stale" };
  }
  if (!response.ok) return { adopted: false, degraded: true, reason: `http-${response.status}` };
  let data;
  try {
    data = await response.json();
  } catch {
    return { adopted: false, degraded: true, reason: "bad-json" };
  }
  if (!isCurrent() || state.conversationId !== conversationId) {
    return { adopted: false, degraded: true, reason: "stale" };
  }
  // 拉帧期间用户已经在本屏发了一轮：屏幕归现场那条流，别再往上叠一个续看回合
  if (state.sending) return { adopted: false, degraded: true, reason: "local-stream" };
  const plan = planLiveReplay({ rows: data.events, fromSeq: data.fromSeq, sinceSeq });
  if (plan.degraded) return { adopted: false, degraded: true, reason: plan.reason };

  // 走到这里才动 DOM：确定能重建，先把 transcript 的半截本轮撤掉，避免双份步骤。
  if (options.partialAssistant) takePartialAssistant(root);

  const current = createLiveTurn({ conversationId, root, options });
  session = current;
  current.applyBatch(plan.turnEvents, { initial: true });
  // 2026-12-11 用户拍板：续看重建了本轮助手块；已有的出站行重新归位
  // （takePartialAssistant 会把它连同半截助手一起撤掉，重放到 done 时再画回来）。
  nestOutboundRows(root);

  if (current.sawDone || data.running === false) {
    current.finish();
    current.scheduleAlign(ALIGN_DELAY_MS);
    return { adopted: true };
  }
  current.schedulePoll(LIVE_POLL_MS);
  return { adopted: true };
}

/* ── 一轮的 DOM 与消费器 ───────────────────────────────────── */

function createLiveTurn({ conversationId, root, options }) {
  const turn = addMessage("assistant", "", Date.now(), [], {
    fresh: true,
    streaming: true,
    // 正常路径 root 就是 el.thread；显式传别的容器时（单测 / 以后复用）按它 append。
    ...(root === el.thread ? {} : { parent: root }),
  });
  const turnRoot = turn.root;
  turnRoot.classList.add("is-streaming");
  const flow = document.createElement("div");
  flow.className = "flow";
  turnRoot.insertBefore(flow, turn.foot);
  let body = turn.body;
  flow.append(body);

  const fileChanges = fileChangeCollector();
  const delegateRows = new Map();
  const noticedTickets = new Set();
  /**
   * 本轮发出的 Agent 消息（2026-12-10）：与 composer-send 同口径压到本轮收尾再画，
   * 回放帧里出站消息同样先于 assistant 正文，立刻画会排到工作步骤/正文上面。
   */
  const deferredAgentMessages = [];
  const flushDeferredAgentMessages = () => {
    for (const message of deferredAgentMessages.splice(0)) {
      renderAgentMessageEvent(message, "out", { fresh: true });
    }
  };
  let work = null;
  let think = null;
  let answer = "";
  let segmentClosed = false;
  let errorSeen = false;
  let sawDone = false;

  const ensureWork = () => {
    if (!work) work = createToolFlow(flow, { live: true });
    return work;
  };
  const insertAboveAnswer = (card) => {
    if (!card || card.isConnected) return;
    if (body.isConnected) body.before(card);
    else flow.before(card);
  };
  const ensureSegment = (text) => {
    if (!segmentClosed) return true;
    if (!String(text || "").trim()) return false;
    segmentClosed = false;
    answer = "";
    const next = document.createElement("div");
    next.className = "body";
    flow.append(next);
    body = next;
    return true;
  };
  const closeSegment = () => {
    if (segmentClosed) return false;
    const hadText = Boolean(answer.trim());
    if (hadText && body.isConnected) body.innerHTML = renderMarkdown(answer);
    if (!hadText && body.isConnected) body.remove();
    segmentClosed = true;
    return hadText;
  };
  const paint = () => {
    if (segmentClosed || !body.isConnected) return;
    body.innerHTML = renderMarkdown(answer);
  };
  const breakForWork = () => {
    endThink();
    ensureWork();
    if (segmentClosed) return;
    if (!closeSegment()) return;
    work.breakGroup();
  };
  const beginThink = () => {
    if (think) return;
    breakForWork();
    think = ensureWork().think();
  };
  function endThink() {
    if (!think) return;
    think.finish();
    think = null;
  }

  const delegateRowOf = (event) => {
    let entry = delegateRows.get(event.ticketId);
    if (!entry) {
      entry = ensureWork().track(
        `${event.done}/${event.total} ${event.current || event.lastAction || ""}`.trim(),
        event.domain,
        event.worker?.label,
      );
      if (event.ticketId) entry.row.dataset.bgTicket = event.ticketId;
      delegateRows.set(event.ticketId, entry);
    }
    return entry;
  };

  const routeEscalation = async (ticketId, action) => {
    try {
      const response = await request(
        `/api/v1/agent/escalations/${encodeURIComponent(ticketId)}/route`,
        { method: "POST", body: JSON.stringify({ action }) },
      );
      if (response.ok) return true;
      addError(response.status === 404 ? "这条上报已经不在等处理了。" : "上报路由失败，请稍后再试。");
      return false;
    } catch {
      addError("上报路由失败（网络错误），请稍后再试。");
      return false;
    }
  };

  /** 与 composer-send 的 escalation 卡同语义（未抽公共层，改动时两处一起看）。 */
  const mountEscalationCard = (event) => {
    const card = document.createElement("div");
    card.className = "attention escalation";
    const label = document.createElement("p");
    label.className = "attention-text";
    const urgencyLabel = event.urgency === "high" ? "（紧急）" : "";
    label.textContent = `【工人上报${urgencyLabel}】${event.question || "它在等一个决定。"}`;
    card.append(label);
    if (event.context) {
      const contextLine = document.createElement("p");
      contextLine.className = "attention-text";
      contextLine.style.cssText = "opacity:.75;font-size:.92em";
      contextLine.textContent = `背景：${event.context}`;
      card.append(contextLine);
    }
    if (Array.isArray(event.options) && event.options.length > 0) {
      const optionsLine = document.createElement("p");
      optionsLine.className = "attention-text";
      optionsLine.style.cssText = "opacity:.75;font-size:.92em";
      optionsLine.textContent = `候选：${event.options.join(" / ")}`;
      card.append(optionsLine);
    }
    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:8px;margin-top:6px";
    const chiefButton = document.createElement("button");
    chiefButton.type = "button";
    chiefButton.className = "attention-link";
    chiefButton.textContent = "总管代答";
    chiefButton.addEventListener("click", async () => {
      chiefButton.disabled = true;
      const okRoute = await routeEscalation(event.ticketId, "chief");
      if (okRoute) chiefButton.textContent = "已叫总管来答";
      else chiefButton.disabled = false;
    });
    const userButton = document.createElement("button");
    userButton.type = "button";
    userButton.className = "attention-link";
    userButton.textContent = "升级给我";
    userButton.addEventListener("click", async () => {
      userButton.disabled = true;
      const okRoute = await routeEscalation(event.ticketId, "user");
      if (okRoute) userButton.textContent = "已升级，等你答";
      else userButton.disabled = false;
    });
    actions.append(chiefButton, userButton);
    card.append(actions);
    insertAboveAnswer(card);
    maybeNotify("工人上报了一个问题", event.question || "", conversationId, "attention");
  };

  /** 应用一帧批次；返回这一批新增事件里的最大 seq 由调用方算。 */
  const applyOps = (ops) => {
    for (const op of ops) {
      if (op.type === "think") {
        beginThink();
        think.append(op.text || "");
      } else if (op.type === "say") {
        if (!ensureSegment(op.text)) continue;
        answer += op.text;
        // 第一个字到了：思考块定格（与现场 delta 分支一致）
        endThink();
      } else if (op.type === "tool-start") {
        breakForWork();
        ensureWork().start(op.name, op.label, op.args);
      } else if (op.type === "tool-end") {
        ensureWork().end(op.name, op.ok !== false, op.output, op.diff);
        if (op.diff) fileChanges.add(op.name, op.label, op.diff);
        // 父子会话组（2026-12-12 二期 E）：现场 delegate_batch 结束就挂共享面板，
        // 与历史回读同一份组件；组号只从工具结果认，不从前端猜。
        const groupId = groupIdFromToolOutput(op.name, op.output);
        if (groupId) {
          const exists = [...turnRoot.querySelectorAll(":scope > .orch-group-host")].some(
            (host) => host.dataset.orchGroupHost === groupId,
          );
          if (!exists) {
            const host = document.createElement("div");
            host.className = "orch-group-host";
            host.dataset.orchGroupHost = groupId;
            turnRoot.insertBefore(host, turn.foot);
            void mountGroupPanel(host, { groupId });
          }
        }
      } else if (op.type === "notice") {
        addNotice(op.text || "");
      } else if (op.type === "delegate") {
        const event = op.event;
        // 2026-12-10 消息路径：派单 = 一条 agent.message 行，不再补工单回执 / 进度提示。
        const legacyDelegate = !event.messageId && !event.messagePath;
        if (legacyDelegate && event.ticketId && !noticedTickets.has(event.ticketId)) {
          noticedTickets.add(event.ticketId);
          addNotice(`已派单 ${event.ticketId}`);
        }
        if (legacyDelegate) {
          breakForWork();
          const row = delegateRowOf(event);
          row.setLabel(`${event.done}/${event.total} ${event.current || event.lastAction || ""}`.trim());
          if (event.phase === "done" || event.phase === "needs_you") {
            row.close(true, event.message || "");
          } else if (event.phase === "aborted" || event.phase === "failed") {
            row.close(false, event.message || "");
          }
          syncDelegateHint(turnRoot, event);
        }
        applyTicketEvent(event);
      } else if (op.type === "agent_message") {
        // 续看重放里的 Agent 消息（2026-12-08 P1）：与现场同一行；
        // messageId 去重兜住回读与重放的叠帧。
        const event = op.event;
        // 入站立刻画；出站压到本轮 done / finish 再画（见 deferredAgentMessages）。
        if (event?.message && event.direction === "out") {
          deferredAgentMessages.push(event.message);
        } else if (event?.message) {
          renderAgentMessageEvent(event.message, event.direction, {
            fresh: true,
            synthesized: event.synthesized === true,
          });
        }
      } else if (op.type === "attention") {
        const event = op.event;
        applyTicketEvent({ ...event, phase: "needs_you" });
        const card = document.createElement("div");
        card.className = "attention";
        const text = document.createElement("p");
        text.className = "attention-text";
        text.textContent = event.question || "它在等你回答。";
        card.append(text);
        insertAboveAnswer(card);
        maybeNotify("有任务单需要你处理", event.question || "", conversationId, "attention");
      } else if (op.type === "approval") {
        const event = op.event;
        const card = renderApprovalCard({ ...event, conversationId });
        insertAboveAnswer(card);
        maybeNotify("有写操作需要你确认", event.tool || "", conversationId, "attention");
      } else if (op.type === "escalation") {
        const event = op.event;
        applyTicketEvent({ ...event, phase: "needs_you" });
        mountEscalationCard(event);
      } else if (op.type === "error") {
        errorSeen = true;
        addError(op.message || "出错了", { retryable: !op.unanswered, detail: op.detail });
        maybeNotify("Selenite 出错了", op.message || "", conversationId, "error");
      } else if (op.type === "done") {
        sawDone = true;
        if (op.finishReason === "error" && !answer.trim()) {
          addError("这一轮出错了。", { retryable: true });
          maybeNotify("这一轮没答上来", el.title.textContent || "对话", conversationId, "error");
        } else {
          maybeNotify("Selenite 回复完成", el.title.textContent || "对话", conversationId, "done");
        }
        // 2026-12-08 会话错误持久化：正常收尾时服务端已清 `lastError`，屏上若还挂着
        // 上一条错误的卡就不再是事实——直接隐藏。不打 DELETE（服务端事实已清）。
        if (op.finishReason !== "error") hideChatErrorAfterDone();
        attachUsage(turnRoot, op.usage || { input: 0, output: 0, cacheRead: 0 }, Date.now() - startedAt);
        stampMessageClock(turnRoot, Date.now());
        void syncCtxMeter();
        // 出站消息不在这里画：A 版（2026-12-12）要并进正文 `.body`，而本轮正文要到
        // finish() 的 closeSegment() 才最终封口（会重渲染 `.body`）；这里还有一道
        // paint() 会重渲染。统一由 finish() 在封口之后 flush，行才不会被冲掉。
      }
    }
    paint();
    if (state.stick) scrollToEnd();
  };

  const startedAt = Date.now();
  let cursor = 0;
  let failures = 0;
  let polls = 0;
  let finished = false;
  let pollTimer = 0;
  const MAX_POLLS = Math.ceil((20 * 60 * 1000) / LIVE_POLL_MS); // 同 watchRunningTurn 的 20 分钟上限

  const finish = () => {
    if (finished) return;
    finished = true;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = 0;
    endThink();
    closeSegment();
    turnRoot.classList.remove("is-streaming");
    for (const row of delegateRows.values()) row.handoff();
    if (work) {
      const phase = errorSeen || work.running() ? "aborted" : "done";
      work.finish({ phase });
    }
    mountFileSummary(turnRoot, fileChanges.list());
    // 没等到 done（断流 / 降级）、以及正常 done：压住的出站消息都在这里吐出来。
    // 必须在上面 closeSegment() 之后——A 版把行并进正文，提前画会被正文重渲染冲掉。
    flushDeferredAgentMessages();
    // 2026-12-12 A 版：重放收尾后，发出的消息重新嵌回这条回复的正文末尾。
    nestOutboundRows(root);
  };

  const stopTimers = () => {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = 0;
    if (current.alignTimer) clearTimeout(current.alignTimer);
    current.alignTimer = 0;
  };

  const scheduleAlign = (delay) => {
    if (current.alignTimer) clearTimeout(current.alignTimer);
    current.alignTimer = setTimeout(() => {
      current.alignTimer = 0;
      // 用户已切走会话 / 本会话被新的续看接管：不再拿旧回合去重读屏幕
      if (session !== current || state.conversationId !== conversationId) return;
      // 对齐前先交出屏幕：openChat(force) 会整段重读，本轮的 DOM 由它替换
      current.active = false;
      options.onFinish?.();
    }, delay);
  };

  const schedulePoll = (delay) => {
    if (!current.active || finished) return;
    if (pollTimer) clearTimeout(pollTimer);
    current.pollTimer = pollTimer = setTimeout(() => {
      pollTimer = 0;
      current.pollTimer = 0;
      void pollOnce();
    }, delay);
  };

  const pollOnce = async () => {
    if (!current.active || finished) return;
    if (!stillHere(current)) {
      stopLiveTurn();
      return;
    }
    if (state.sending) {
      // 本地已经开流：屏幕交给现场那条流，续看退场（stopLiveTurn 会摘 is-streaming）
      stopLiveTurn();
      return;
    }
    polls += 1;
    if (polls > MAX_POLLS) {
      degrade(current, "timeout");
      return;
    }
    let response;
    try {
      response = await request(
        `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?sinceSeq=${cursor}`,
        { cache: "no-store" },
      );
    } catch {
      failures += 1;
      if (failures >= MAX_CONSECUTIVE_FAILURES) degrade(current, "network");
      else schedulePoll(LIVE_POLL_MS);
      return;
    }
    if (!current.active || state.conversationId !== conversationId) return;
    if (response.status === 404) {
      stopLiveTurn();
      return;
    }
    if (!response.ok) {
      failures += 1;
      if (failures >= MAX_CONSECUTIVE_FAILURES) degrade(current, `http-${response.status}`);
      else schedulePoll(LIVE_POLL_MS);
      return;
    }
    let data;
    try {
      data = await response.json();
    } catch {
      failures += 1;
      if (failures >= MAX_CONSECUTIVE_FAILURES) degrade(current, "bad-json");
      else schedulePoll(LIVE_POLL_MS);
      return;
    }
    if (!current.active || state.conversationId !== conversationId) return;
    failures = 0;
    if (Number.isFinite(data.fromSeq) && data.fromSeq > cursor + 1) {
      degrade(current, "window");
      return;
    }
    const batch = buildTurnOps(data.events);
    applyOps(batch.ops);
    if (batch.lastSeq > cursor) cursor = batch.lastSeq;
    if (cursor > state.maxSeq) state.maxSeq = cursor;
    if (batch.sawDone || data.running === false) {
      finish();
      scheduleAlign(ALIGN_DELAY_MS);
      return;
    }
    schedulePoll(LIVE_POLL_MS);
  };

  const current = {
    conversationId,
    root,
    active: true,
    pollTimer,
    alignTimer: 0,
    turnRoot,
    onDegraded: options.onDegraded,
    get cursor() {
      return cursor;
    },
    get sawDone() {
      return sawDone;
    },
    applyBatch(rows, { initial = false } = {}) {
      const batch = buildTurnOps(rows);
      if (initial) {
        // 现场发消息时第一件事就是立一枚「思考」占位（2026-11-20）。刷新续看必须
        // 对齐同一形态：先立再按帧消费——重放里有 thinking 就继承它，有 delta 就
        // 按现场规则定格，有 tool-start 就先落成一枚空「思考」再动手。否则刷新会
        // 把原本那枚「思考」步骤吞掉，步骤序列和刷新前对不上。
        beginThink();
      }
      applyOps(batch.ops);
      if (batch.lastSeq > cursor) cursor = batch.lastSeq;
      if (cursor > state.maxSeq) state.maxSeq = cursor;
      return batch;
    },
    finish,
    stopTimers,
    schedulePoll,
    scheduleAlign,
  };

  return current;
}
