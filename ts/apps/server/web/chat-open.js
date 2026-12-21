/**
 * 打开会话 + 历史分页
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { nestOutboundRows, normalizeAgentThreadHeads, renderAgentMessageRow } from "./agent-message.js";
import { agentEventToTranscript, directionOfAgentMessage } from "./agent-message-model.js";
import { canBranchHere, formatBranchOrigin } from "./branch.js";
import { addError, attachUsage, dismissCtxCard, scrollToEnd, showChatError, syncCtxMeter } from "./chat-notice.js";
import { lastErrorCardModel, retryTextFromMessages } from "./chat-last-error.js";
import { clearChatProject, setChatWorkdir, syncChatProjectPill } from "./chat-project.js";
import { addMessage, clearThread, syncEditEntry } from "./chat-thread.js";
import { renderChats } from "./chats-list.js";
import { chatDraftKey, mainDrafts } from "./composer-drafts.js";
import { KEY_CONV, el } from "./dom.js";
import { refreshModelPill } from "./hover-tip.js";
import { dayKeyOfAt, dayLabelOf } from "./groups-thread.js";
import { request } from "./net.js";
import { partnerSessionLabel, parsePartnerExternalId } from "./partner-sessions.js";
import { chiefDisplayName, partnerDisplayName, syncChatHeadAvatar, syncEmptyMark } from "./partners-status.js";
import { resize } from "./plus-menu.js";
import { currentRoute, go, syncRailCurrent, syncSideRowsCurrent } from "./route.js";
import { beginHomeSettle, cancelHomeSettle, endHomeSettle } from "./shell.js";
import { DRAFT_TASK_KEY, state } from "./state.js";
import { applyTaskTranscriptState, resetTaskTranscriptState } from "./task-transcript-state.js";
import { adoptLiveTurn, decorateRunningFallback, stopLiveTurn } from "./live-turn.js";
import { runningFallbackShape } from "./live-turn-events.js";
import { flagOn, loadSurfaceFlags } from "./surfaces.js";
import { toolFlowFromSteps } from "./tool-flow.js";
import {
  alignTranscriptMessages,
  transcriptRenderOptions,
  transcriptSignature,
  transcriptVariantKey,
} from "./transcript-sync.js";
import { mountGroupPanelsFromSteps } from "./orchestration-groups.js";
import { consumePendingTaskUser, isTaskConversation } from "./task-actions.js";
import { loadPendingApprovals } from "./turn-reconcile.js";
import { toast } from "./ui-atoms.js";

/* ── 分支来源行（2026-11-17 批3b）───────────────────────
 * 新会话顶部一行小声的来源；只在副本会话出现，点击回原会话。
 * 节点在模块初始化时创建并插在 thread 之前（不改 index.html，避开在途改动）。 */
const originBar = document.createElement("div");
originBar.id = "branch-origin";
originBar.className = "branch-origin";
originBar.hidden = true;
el.thread?.before(originBar);

function renderBranchOrigin(origin) {
  const formatted = formatBranchOrigin(origin);
  if (!formatted) {
    originBar.hidden = true;
    originBar.replaceChildren();
    originBar.onclick = null;
    return;
  }
  // textContent：来源标题来自用户命名，绝不拼 HTML
  originBar.textContent = formatted.text;
  originBar.hidden = false;
  originBar.onclick = () => {
    if (formatted.source && formatted.source !== state.conversationId) {
      void openChat(formatted.source);
    }
  };
}

/* ── 打开会话 ─────────────────────────────────────────── */

/**
 * 定位到命中的那一句（2026-11-12）：addMessage 已把时间戳写进 .msg[data-at]，
 * 这里按 at（有角色就再对一下角色）找节点，滚到视口中间并闪一下。
 * 命中不到返回 false，交给调用方决定是否整段重放；绝不"猜一个差不多的地方"。
 */
function jumpToAnchor(anchor) {
  const at = Number(anchor?.at);
  if (!Number.isFinite(at) || at <= 0) return false;
  const nodes = [...el.thread.querySelectorAll(`.msg[data-at="${at}"]`)];
  if (!nodes.length) return false;
  const role = anchor?.role === "user" || anchor?.role === "assistant" ? anchor.role : "";
  const node = (role && nodes.find((item) => item.classList.contains(role))) || nodes[0];
  node.scrollIntoView({ block: "center" });
  node.classList.remove("is-jump-hit");
  void node.offsetWidth; // 强制 reflow：同一条连点两次也能重放动画
  node.classList.add("is-jump-hit");
  window.setTimeout(() => node.classList.remove("is-jump-hit"), 2800);
  return true;
}

/**
 * 「从任何地方打开一条对话」的唯一入口（2026-11-07 修）：
 * 先切到对话路由，再回读历史。
 *
 * 为什么不能只 openChat：它只换 state.conversationId 与线程内容，**不动路由**。
 * 于是从群聊（#/group/<id>）/ 任务中心 / 设置页点会话行时，数据在背后换了、
 * 屏幕还停在原页——用户看到的就是「点了没反应、界面切换不了」。
 * go("chat") 改 hash → hashchange → applyRoute 把视图换回来；两件事的顺序不能反，
 * 否则 applyRoute 可能带着旧会话重绘一次。
 *
 * 2026-11-12：`options.anchor = { at, role? }` = 搜索命中处，回读后定位到那一句；
 * 不带就是普通打开（定位实现见 jumpToAnchor）。
 */
async function openConversation(conversationId, options) {
  if (!conversationId) return;
  go("chat");
  return openChat(conversationId, options);
}

/* ── 历史分页：按天分组 + 上滑加载（2026-11-13）─────────────
 *
 * 打开只回读一页；滚到顶再往前插上一页。日期分隔只做展示，页边界由服务端按"轮"
 * 和自然日切好——前端不重新分组数据，只按消息的 `at` 决定哪天该画一条日期条。
 *
 * 三条不能破的约束：
 * 1. 前插不重建屏幕：不能复用 openChat/clearThread，否则流式补帧（maxSeq）、审批卡、
 *    编辑入口全被打断。
 * 2. 前插后视口停在原处：记录 scrollHeight 差再补 scrollTop，否则人会"被跳走"。
 * 3. 接缝不重复日期条：新页最后一条和原第一条同一天时，把原来那条日期条拿掉。
 */

const CHAT_HISTORY_PAGE_SIZE = 50;

/* ── Agent 消息：收发都走同一行式（2026-12-10 用户口径）────────
 *
 * 总管 / 执事页：
 * - 收到（别人发来的）：复用 agent-message.js 的一行式来信行——「谁发来了一条消息」，
 *   点开看正文；**不要**线程头、完成状态徽标、to 来源文字、工作块。
 * - 发出（发给工人的）：同一套行式，文案是「<发送者> 发出去一条消息」。
 *   2026-12-09 曾按普通 assistant 消息渲染，2026-12-10 用户实测否决：
 *   那条不是回答、不是思考过程，是发给 Agent 的消息，必须和来信一样封装起来。
 *
 * 保留：data-agent-message-id（去重）、入站 report 的 data-worker-report=<threadId>
 * （agent-message.js 自带，chat-thread 的 takeReportMirrors 按它读 hidden .body）。
 * agent 消息不渲染 message.steps，也不拉 /tickets/:id/work。
 * 回滚 `UNIFIED_REPORT_MESSAGE=false` → 旧胶囊全量形态（含线程头 / 状态）。
 */

/**
 * 发出去的 agent 消息：与来信同形的「一行式 Agent 消息」。
 * 2026-12-10 用户口径：它不是回答、也不是思考过程，是这条会话发给 Agent 的一条消息，
 * 不该铺成普通 assistant 消息块（更不该带复制 / 分支脚注）。收起只说
 * 「<发送者> 发出去一条消息」，点开展开动作词 + 全文，与收到的来信完全同一套语言。
 */
function renderAgentOutMessage(agent, message, options = {}) {
  return renderAgentMessageRow(options.parent || el.thread, {
    agent,
    direction: "out",
    forceDirection: true,
    fresh: options.fresh,
    at: message.at,
    body: agent.body ?? message.text,
    showStatus: false,
    synthesized: options.synthesized === true,
  });
}

/** 单条 transcript 消息的完整渲染（历史回读与分页前插共用；与现场渲染同一套装饰）。 */
function renderTranscriptMessage(message, options = {}) {
  // Agent 间消息（2026-12-10 口径）：收到 / 发出都走一行式，只换方向与文案。
  // 方向按 transcript role（入站 user→in / 出站 assistant→out；legacy 仍按信封判），
  // 任务会话并入通用链后与总管 / 执事会话同一口径。
  if (message.agent) {
    const direction = directionOfAgentMessage(message.agent, message.role);
    const synthesized = message.synthesized === true;
    // 回滚 `UNIFIED_REPORT_MESSAGE=false` → 回到旧的一行式胶囊全量形态。
    if (!flagOn("UNIFIED_REPORT_MESSAGE")) {
      return renderAgentMessageRow(options.parent || el.thread, {
        agent: message.agent,
        direction,
        fresh: options.fresh,
        at: message.at,
        body: message.agent.body,
        synthesized,
      });
    }
    if (direction === "in") {
      // 来信行：只要「谁发来了一条消息」+ 点开正文；线程头 / 状态徽标都不要。
      return renderAgentMessageRow(options.parent || el.thread, {
        agent: message.agent,
        direction: "in",
        forceDirection: true,
        fresh: options.fresh,
        at: message.at,
        body: message.agent.body,
        showStatus: false,
        synthesized,
      });
    }
    // 发出 = 「<发送者> → <收件人> 发出去一条消息」；不挂工作块、不渲染 message.steps。
    return renderAgentOutMessage(message.agent, message, { ...options, synthesized });
  }
  const shown = addMessage(
    message.role === "user" ? "user" : "assistant",
    message.text,
    message.at,
    message.images,
    // 2026-11-15 作者标记：非主人来源的来信靠 author 画成左侧卡片（无 author 就是主人自己说的）
    // 2026-11-17 消息时刻：只有回答显示收尾时刻（endedAt，服务端 = at + durationMs）；
    // 用户消息不显示时刻（晚间口径），这里不再给它传 clockAt
    {
      files: message.files,
      parent: options.parent,
      author: message.author,
      clockAt: message.role === "user" ? undefined : message.endedAt || message.at,
      // 可寻址 id（2026-12-15）：user / assistant 都写进 dataset；分支按钮由调用方按
      // message.id 是否存在决定（没有 id 的回答不挂按钮，不伪造分叉点）。
      messageId: message.id,
      canBranch:
        message.role === "assistant" ? Boolean(message.id) && canBranchHere(state) : false,
    },
  );
  // 可寻址 id（2026-11-08 4a；2026-12-15 扩到所有有 id 的 role）：编辑 / 分支靠它定位。
  if (message.id && shown.root) shown.root.dataset.messageId = message.id;
  if (message.role !== "user") {
    // 工具灰块（2026-11-13 E1）：服务端从 durable 里把这一轮的 toolCall / tool-result
    // 配成 steps 下发；这里还原成与现场同一形状——话在正文，工具是灰块。
    // live / stepsPhase（2026-12-17）：运行中的半截 steps-only 画「进行中」，
    // 结束但后接报告的空正文步骤画 done，不把运行中/已完成的工作误标成已中止。
    toolFlowFromSteps(shown.root, message.steps, {
      ...(options.live === true ? { live: true } : {}),
      ...(options.stepsPhase ? { phase: options.stepsPhase } : {}),
    });
    // 父子会话组（2026-12-12 二期 E）：本轮 delegate_batch 建过组就挂一块共享面板；
    // 组号从工具结果认，数据走编排观察端点，前端不造状态。
    mountGroupPanelsFromSteps(shown.root, message.steps, { before: shown.foot });
    // 历史里的用时（2026-11-06）：服务端已下发 workMs（提问到收尾的墙钟），
    // 以前只有现场那一轮有耗时，切回来就没了。这里补成同一份脚注。
    if (typeof message.workMs === "number" && message.workMs > 0) {
      attachUsage(shown.root, { input: 0, output: 0, cacheRead: 0 }, message.workMs);
    }
    // E2 #7：助手正文里以「【需要你】」开头的行加 .attention（只改渲染判断，不改内容）。
    // 异常收尾轮（空正文 + steps）可能没有 `.body`（2026-12-07 §2.6），这里必须容忍。
    for (const block of shown.body?.children || []) {
      if (block.textContent.split("\n").some((line) => line.trimStart().startsWith("【需要你】"))) {
        block.classList.add("attention");
      }
    }
  }
  return shown;
}

/**
 * SSE `agent_message` 帧的现场渲染（2026-12-08 P1）。
 *
 * 帧里只有消息本体与方向；转成回读层同形的 transcript 消息后走同一条
 * renderTranscriptMessage（任务会话也走这条通用链）。
 */
export function renderAgentMessageEvent(message, direction, options = {}) {
  if (!message) return null;
  const { synthesized = false, ...rest } = options;
  return renderTranscriptMessage(agentEventToTranscript(message, direction, synthesized), {
    fresh: true,
    ...rest,
  });
}

/**
 * 把一页消息按天分组渲进 container（升序）；返回这页最后一条的日历日（接缝判断用）。
 * `options.collect`：按消息顺序收集渲染根节点（实时视图快照用；日期条不进数组）。
 */
function renderHistoryMessages(messages, container, options = {}) {
  let lastDay = "";
  const collect = Array.isArray(options.collect) ? options.collect : null;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const day = dayKeyOfAt(message.at);
    if (day && day !== lastDay) {
      const divider = document.createElement("div");
      divider.className = "msg-day";
      divider.textContent = dayLabelOf(day);
      container.append(divider);
      lastDay = day;
    }
    const shown = renderTranscriptMessage(message, {
      parent: container,
      ...transcriptRenderOptions(messages, index, options.running === true),
    });
    if (collect) collect.push(shown?.root || null);
  }
  // 分页 / 跨页拼接后收口线程头：同一条连续 threadId 只留最上面那一个。
  normalizeAgentThreadHeads(container);
  // 2026-12-11：出站行属于上一条回复；首屏 / 一页渲染完统一归位（同页内即可完成）。
  nestOutboundRows(container);
  return lastDay;
}

function clearHistoryTop() {
  if (state.history.top) state.history.top.remove();
  state.history.top = null;
}

/** 顶部那一条：加载中 / 还有更早（可点） / 已经到最早。没有可显示的就整条隐藏。 */
function renderHistoryTop() {
  const history = state.history;
  if (!history.started) {
    clearHistoryTop();
    return;
  }
  if (!history.top) {
    const top = document.createElement("div");
    top.className = "history-top";
    const more = document.createElement("button");
    more.type = "button";
    more.className = "history-more";
    more.textContent = "↑ 加载更早的对话";
    more.addEventListener("click", () => void loadOlderMessages());
    const loading = document.createElement("span");
    loading.className = "history-loading";
    loading.textContent = "正在加载更早的对话…";
    const start = document.createElement("span");
    start.className = "history-start";
    start.textContent = "没有更早的记录了";
    top.append(more, loading, start);
    history.top = top;
    el.thread.prepend(top);
  }
  const showMore = history.hasMore && !history.loading;
  const showLoading = history.loading;
  // 只有"翻过至少一页"才说"到最早"：短会话首屏不动就挂一句会很吵。
  const showStart = !history.hasMore && !history.loading && history.pages > 1;
  history.top.querySelector(".history-more").hidden = !showMore;
  history.top.querySelector(".history-loading").hidden = !showLoading;
  history.top.querySelector(".history-start").hidden = !showStart;
  history.top.hidden = !showMore && !showLoading && !showStart;
}

/** 上一页前插到 thread 顶部（日期条按天补；视口停在原来看的那条消息上）。 */
function prependHistoryMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return;
  const oldFirst = el.thread.querySelector(":scope > .msg");
  const oldFirstDay = oldFirst ? dayKeyOfAt(Number(oldFirst.dataset.at || 0)) : "";
  const prevHeight = el.scroll.scrollHeight;
  const prevTop = el.scroll.scrollTop;

  const fragment = document.createDocumentFragment();
  const lastDay = renderHistoryMessages(messages, fragment);

  // 接缝：新页最后一条和原来第一条同一天 → 原来那条前面的日期条属于"这一天开头"，
  // 现在这一天开头已经挪到新页里了，旧的那条要拿掉。
  if (oldFirst && oldFirstDay && lastDay === oldFirstDay) {
    const divider = oldFirst.previousElementSibling;
    if (divider && divider.classList.contains("msg-day")) divider.remove();
  }

  const top = state.history.top;
  const anchorNode = top && top.parentNode === el.thread ? top.nextSibling : el.thread.firstChild;
  el.thread.insertBefore(fragment, anchorNode);
  normalizeAgentThreadHeads(el.thread);
  // 页边界可能把「回复」和「发出去的消息」分到两页（新页开头只有行、上一页末尾才是
  // 助手块）；插进整条线程后再归位一次，跨页的那一对才收得拢（2026-12-11）。
  nestOutboundRows(el.thread);
  el.scroll.scrollTop = prevTop + (el.scroll.scrollHeight - prevHeight);
}

/** 往上翻一页。切会话 / 路由变了就丢弃这次结果，绝不把旧页插进新会话。 */
async function loadOlderMessages() {
  const history = state.history;
  const conversationId = state.conversationId;
  if (!history.started || !history.hasMore || history.loading || !history.cursor || !conversationId) {
    return;
  }
  const token = state.navToken;
  history.loading = true;
  renderHistoryTop();
  try {
    const response = await request(
      `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?page=1&limit=${CHAT_HISTORY_PAGE_SIZE}&before=${encodeURIComponent(history.cursor)}`,
      { cache: "no-store" },
    );
    if (state.conversationId !== conversationId || state.navToken !== token) return;
    if (response.status === 400) {
      // 游标解不开 = 服务端重启换了密钥 / 令牌变了。不猜、不回退到开屏重载，停下说清楚。
      history.hasMore = false;
      history.cursor = null;
      renderHistoryTop();
      toast("更早的记录暂时打不开（服务端可能重启过），刷新页面再试");
      return;
    }
    if (!response.ok) throw new Error(String(response.status));
    const data = await response.json();
    if (state.conversationId !== conversationId || state.navToken !== token) return;
    prependHistoryMessages(data.messages);
    history.cursor = data.nextBefore || null;
    // 没有游标就不算"还有更早"，避免下一次请求拿 null 拼 URL
    history.hasMore = Boolean(data.hasMore) && Boolean(history.cursor);
    history.pages += 1;
    renderHistoryTop();
  } catch (error) {
    if (state.conversationId === conversationId) {
      const message = error.message === "forbidden" ? "鉴权失败" : error.message;
      toast(`加载更早的对话失败：${message}`);
    }
  } finally {
    history.loading = false;
    if (state.conversationId === conversationId) renderHistoryTop();
  }
}

/* ── 后台还在跑的轮次（2026-11-25）────────────────────────
 * 刷新页面 / 切回会话时，这一轮可能还在服务端跑完（流断了不等于活停了）。
 * 客户端只看得到已落盘的半截历史，屏幕上像卡住。服务端 /messages 现在带 running：
 * 在跑就挂一条说明、每 2 秒问一次；跑完自动重读这条会话，把完整回答接上。
 * 只在当前离线时轮询：本地还有流在画（state.sending）就交给那条流，不抢屏幕。 */
const RUNNING_POLL_MS = 2000;
let runningWatch = null;

function stopRunningWatch() {
  if (!runningWatch) return;
  clearInterval(runningWatch.timer);
  runningWatch = null;
}

function watchRunningTurn(conversationId) {
  stopRunningWatch();
  const watch = { conversationId, timer: 0, tries: 0 };
  runningWatch = watch;
  watch.timer = setInterval(async () => {
    if (runningWatch !== watch) return;
    if (state.conversationId !== conversationId) {
      stopRunningWatch();
      return;
    }
    // 本地正在流式画这一轮：由它负责收尾，不要和自动重读抢屏幕
    if (state.sending) return;
    watch.tries += 1;
    // 20 分钟还没收尾（服务端卡死 / 单子被外部中止）：停止轮询，别无限打服务
    if (watch.tries > (20 * 60 * 1000) / RUNNING_POLL_MS) {
      stopRunningWatch();
      return;
    }
    try {
      const response = await request(
        `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?limit=1`,
        { cache: "no-store" },
      );
      if (runningWatch !== watch || !response.ok) return;
      const data = await response.json();
      if (runningWatch !== watch || data.running) return;
      stopRunningWatch();
      if (state.conversationId !== conversationId) return;
      // 收尾标记与最终条目落盘之间有一小段缝：等一下再重建，别读到最后一条还是提问。
      await new Promise((resolve) => setTimeout(resolve, 400));
      // 等这 400ms 里用户又发了一轮 / 切走了：不要再抢屏幕
      if (runningWatch !== watch || state.sending || state.conversationId !== conversationId) return;
      // 跑完了要拿最终条目：同一条会话，显式 force 才重读。
      await openChat(conversationId, { force: true });
    } catch {
      /* 网络抖动：下一拍再试 */
    }
  }, RUNNING_POLL_MS);
}

/**
 * 刷新续看的旧兜底（degraded / 回滚）：保留原来的提示句 + 轮询重读；
 * 不是回滚时把本轮最后未 settle 的步骤显示为 run，别让当前正在跑的步骤画成失败。
 */
function fallbackRunningWatch(conversationId, info, { decorate = true } = {}) {
  if (decorate) decorateRunningFallback(el.thread, info);
  watchRunningTurn(conversationId);
}

/* ── 会话实时视图（2026-12-10；2026-12-17 尾部替换 / 前缀比对）────
 * 问题：一轮结束后前端就只剩回读的那屏历史。后台工人跑动、总管被唤醒、
 * 工人回信，都是「背地里发生」——刷新后页面完全静止，用户不知道还在不在跑。
 *
 * 做法：当前会话空闲时每 2s 读一次 `/messages`（最多 50 条）：
 * 1. 每拍把新消息列表与上次渲染的快照做前缀比对：前缀匹配的 DOM 原样保留，
 *    从变化点（如运行中半截 assistant 的 steps 增长 / 替换、running 翻转）起
 *    删掉旧 DOM 并从该点重画；纯新增正常追加，不再重复堆叠；
 * 2. 同一响应里的 `running` 驱动会话末尾「正在回复…」状态行，并决定半截
 *    steps-only 工作块是「进行中」还是结束态；
 * 3. 没有改用 SSE 事件重放：事件库只记录「有 HTTP 流在看」时的帧，
 *    后台唤醒轮 / 池进程的上报不落帧，重放会缺；transcript 是持久的。
 *
 * 任务会话（`task-*`）也走这一条（2026-12-15 并入通用链）：响应顶层 `taskPlan` 交给
 * 目标卡胶囊、`running` 驱动终态附加；不再有 1s 的工作日志独立轮询。
 * 本地正在流（state.sending）或续看回合（.msg.is-streaming）时让位，不抢屏幕。
 */
const CHAT_LIVE_POLL_MS = 2000;
/** 回滚：localStorage `lifediary.liveChat=off` → 关闭实时视图（不轮询、不显示状态行）。 */
const KEY_LIVE_CHAT = "lifediary.liveChat";
let chatLive = null;

/** 上一次渲染的 transcript 快照：消息列表 + 对应 DOM 根节点 + 渲染态。 */
let transcriptSnapshot = null;

function resetTranscriptSnapshot() {
  transcriptSnapshot = null;
}

function setTranscriptSnapshot(conversationId, messages, nodes, variants) {
  transcriptSnapshot = {
    conversationId,
    messages: Array.isArray(messages) ? messages.slice() : [],
    nodes: Array.isArray(nodes) ? nodes.slice() : [],
    variants: Array.isArray(variants) ? variants.slice() : [],
  };
}

function rememberTranscriptRendered(conversationId, messages, nodes, running) {
  const variants = messages.map((_, index) =>
    transcriptVariantKey(transcriptRenderOptions(messages, index, running === true)),
  );
  setTranscriptSnapshot(conversationId, messages, nodes, variants);
}

/** 运行中尚无 transcript 的任务会话原因码：保留任务页壳，等 live watch 重试，不跳空白新会话。 */
const TASK_PENDING_404_REASONS = new Set(["partial_session", "conversation_missing", "no_task_session"]);

function isPendingTaskTranscript(conversationId, reason) {
  return isTaskConversation(conversationId) && TASK_PENDING_404_REASONS.has(String(reason || ""));
}

function liveChatEnabled() {
  try {
    return localStorage.getItem(KEY_LIVE_CHAT) !== "off";
  } catch {
    return true;
  }
}

function stopChatLiveWatch() {
  if (!chatLive) return;
  clearTimeout(chatLive.timer);
  chatLive = null;
  syncChatLiveIndicator();
}

/** 乐观用户气泡：按显示正文找未纳入快照的 `.msg.user` 节点（steer 消息剥掉 [插话] 标记行）。 */
function optimisticUserNodeFor(text, usedNodes) {
  const raw = String(text ?? "");
  const displayed = raw.startsWith("[插话]")
    ? raw.slice("[插话]".length).replace(/^[ \t]*\r?\n/, "")
    : raw;
  const nodes = [...(el.thread?.querySelectorAll(".msg.user") || [])];
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index];
    if (!node || usedNodes.has(node)) continue;
    const body = node.querySelector(":scope > .body");
    if (body && body.textContent === displayed) return node;
  }
  return null;
}

/**
 * 本地流刚收尾（assumeCaughtUp）：屏幕就是服务端最新状态，不重画任何消息；
 * 只按新消息列表对齐快照（匹配旧快照的保留节点，排在后面的记未跟踪）。
 */
function adoptCaughtUpSnapshot(conversationId, messages, running) {
  const variants = messages.map((_, index) =>
    transcriptVariantKey(transcriptRenderOptions(messages, index, running === true)),
  );
  const old =
    transcriptSnapshot && transcriptSnapshot.conversationId === conversationId ? transcriptSnapshot : null;
  const nodes = messages.map(() => null);
  if (old) {
    for (let index = 0; index < messages.length && index < old.messages.length; index += 1) {
      if (transcriptSignature(old.messages[index]) !== transcriptSignature(messages[index])) break;
      nodes[index] = old.nodes[index] || null;
    }
  }
  setTranscriptSnapshot(conversationId, messages, nodes, variants);
  return { changed: false, appended: 0 };
}

/**
 * 把新消息列表对齐到快照：保留匹配前缀的 DOM、删掉变化点后的旧 DOM、从变化点重画。
 * 变化点包含「半截 assistant 增长 / 替换」与「running 翻转导致的渲染态变化」。
 */
function reconcileLiveTranscript(conversationId, messages, running) {
  const variants = messages.map((_, index) =>
    transcriptVariantKey(transcriptRenderOptions(messages, index, running === true)),
  );
  const old =
    transcriptSnapshot && transcriptSnapshot.conversationId === conversationId ? transcriptSnapshot : null;
  const oldMessages = old ? old.messages : [];
  const oldNodes = old ? old.nodes : [];
  const oldVariants = old ? old.variants : [];
  const { offset, matched } = alignTranscriptMessages(oldMessages, messages, oldVariants, variants);
  let changed = matched < messages.length || offset + matched < oldMessages.length;
  const nextNodes = [];
  for (let index = 0; index < matched; index += 1) nextNodes.push(oldNodes[offset + index] || null);
  for (let index = offset + matched; index < oldMessages.length; index += 1) {
    const node = oldNodes[index];
    if (node && node.parentElement) node.remove();
  }
  const usedNodes = new Set(nextNodes.filter(Boolean));
  for (let index = matched; index < messages.length; index += 1) {
    const message = messages[index];
    const options = transcriptRenderOptions(messages, index, running === true);
    // 任务页刚发出的一句有乐观气泡：durable 回读同文 user 条目时认领旧气泡，避免两遍。
    if (isTaskConversation(conversationId) && consumePendingTaskUser(message)) {
      const optimistic = optimisticUserNodeFor(message.text, usedNodes);
      if (optimistic) {
        nextNodes.push(optimistic);
        usedNodes.add(optimistic);
        continue;
      }
    }
    const fresh = offset + index >= oldMessages.length;
    const shown = renderTranscriptMessage(message, { fresh, ...options });
    const root = shown?.root || null;
    nextNodes.push(root);
    if (root) usedNodes.add(root);
    changed = true;
  }
  setTranscriptSnapshot(conversationId, messages, nextNodes, variants);
  if (changed) {
    normalizeAgentThreadHeads(el.thread);
    nestOutboundRows(el.thread);
  }
  return { changed, appended: messages.length - matched };
}

/** 任务页标题占位（等待 transcript 期间是「任务」/…）在消息到达后补上首句 / 已知标题。 */
function syncTaskHeading(conversationId, messages) {
  if (!isTaskConversation(conversationId)) return;
  const current = String(el.title?.textContent || "").trim();
  if (current && current !== "…" && current !== "任务") return;
  const known = state.chats?.find?.((chat) => chat.conversationId === conversationId)?.title;
  const first = (messages || []).find((message) => message.role === "user");
  el.title.textContent = known || (first ? `任务 · ${String(first.text || "").slice(0, 30)}` : "任务");
}

/**
 * 开始看住一条会话（重复调用 = 以当前 DOM + 快照继续，不破坏已渲染内容）。
 * 任务会话与普通会话同一套 live watch；空 id 不启动。
 *
 * `assumeCaughtUp`：本地流刚收尾时屏幕就是服务端的最新状态——第一拍只对齐快照，
 * 不重画任何消息（本地气泡的 data-at 是客户端时刻，会和服务端条目时间差几毫秒）。
 */
function startChatLiveWatch(conversationId, { assumeCaughtUp = false } = {}) {
  if (!liveChatEnabled()) return;
  const id = String(conversationId || "");
  if (!id) return;
  if (chatLive) {
    clearTimeout(chatLive.timer);
    chatLive = null;
  }
  const watch = {
    conversationId: id,
    timer: 0,
    assumeCaughtUp,
    running: false,
  };
  chatLive = watch;
  const schedule = (delay = CHAT_LIVE_POLL_MS) => {
    if (chatLive !== watch) return;
    clearTimeout(watch.timer);
    watch.timer = window.setTimeout(() => {
      watch.timer = 0;
      void tick();
    }, delay);
  };
  const tick = async () => {
    if (chatLive !== watch) return;
    if (state.conversationId !== id || currentRoute() !== "chat") {
      stopChatLiveWatch();
      return;
    }
    // 页面不可见 / 本地流在画 / 续看回合在跑：这一拍不读，屏幕归现场。
    if (document.hidden || state.sending || el.thread?.querySelector(".msg.is-streaming")) {
      schedule();
      return;
    }
    try {
      const response = await request(
        `/api/v1/agent/chat/${encodeURIComponent(id)}/messages?limit=50`,
        { cache: "no-store" },
      );
      if (chatLive !== watch) return;
      if (response.status === 404) {
        const payload = await response.json().catch(() => null);
        if (chatLive !== watch) return;
        if (isPendingTaskTranscript(id, payload?.reason)) {
          // 运行中尚无 transcript：保持任务页壳，下一拍再试。
          schedule();
          return;
        }
        stopChatLiveWatch();
        return;
      }
      if (!response.ok) {
        schedule();
        return;
      }
      const data = await response.json().catch(() => null);
      if (!data || chatLive !== watch) {
        schedule();
        return;
      }
      if (state.conversationId !== id || state.sending) {
        schedule();
        return;
      }
      const messages = Array.isArray(data.messages) ? data.messages : [];
      const runningNow = data.running === true;
      let rendered = { changed: false, appended: 0 };
      if (watch.assumeCaughtUp) {
        watch.assumeCaughtUp = false;
        rendered = adoptCaughtUpSnapshot(id, messages, runningNow);
      } else {
        rendered = reconcileLiveTranscript(id, messages, runningNow);
      }
      hideChatSkeleton(el.thread);
      if (rendered.changed) {
        syncTaskHeading(id, messages);
        syncEditEntry();
        if (state.stick) scrollToEnd();
      }
      // 任务会话：顶层 taskPlan → 目标卡胶囊；running → 终态附加（失败原因）。
      applyTaskTranscriptState(id, data);
      watch.running = runningNow;
      syncChatLiveIndicator();
    } catch {
      /* 网络抖动：下一拍再试 */
    }
    schedule();
  };
  // 本地流刚收尾：立刻对齐尾巴（间隔 0），把「流结束后、第一拍前」的缝压到最小。
  schedule(watch.assumeCaughtUp ? 0 : CHAT_LIVE_POLL_MS);
  syncChatLiveIndicator();
}

/** 票的执行状态里算「还在跑」的几档（与任务线程 / 侧栏灯同口径）。 */
const LIVE_TASK_STATUSES = new Set(["received", "planning", "dispatching", "running"]);

/** 当前会话派出去、还在跑的工人（消息模型的「对方正在处理」）。 */
function activeTaskFor(conversationId) {
  if (!Array.isArray(state.taskChats)) return null;
  if (String(conversationId).startsWith("task-")) return null;
  return (
    state.taskChats.find(
      (task) =>
        task &&
        task.hostConversationId === conversationId &&
        LIVE_TASK_STATUSES.has(String(task.status || "")),
    ) || null
  );
}

function liveTextOf() {
  const running =
    chatLive !== null && chatLive.running === true && chatLive.conversationId === state.conversationId;
  // 任务会话（2026-12-15）：状态由 `/messages.running`（票状态 / 会话忙）驱动。
  if (isTaskConversation(state.conversationId)) {
    return running ? "工人正在处理…" : "";
  }
  const task = activeTaskFor(state.conversationId);
  if (!task) return running ? "正在回复…" : "";
  const title = String(task.title || task.ticketId || "").trim().slice(0, 24);
  const suffix = title ? `「${title}」` : "";
  return running ? `正在回复… · 工人还在处理${suffix}` : `工人正在处理${suffix}…`;
}

/**
 * 会话末尾的状态行（2026-12-10）：只投影传输事实「在跑」，不写「完成 / 收到」。
 * 总管被唤醒或工人还在干活时，屏幕上有一行会动的字；本地流 / 续看回合
 * 已经有自己的载体（思考块、流式正文），不叠第二条。
 */
function syncChatLiveIndicator() {
  const thread = el.thread;
  if (!thread) return;
  const existing = thread.querySelector(":scope > .chat-live");
  const streaming = state.sending || Boolean(thread.querySelector(".msg.is-streaming"));
  const text =
    liveChatEnabled() && currentRoute() === "chat" && !streaming ? liveTextOf() : "";
  if (!text) {
    existing?.remove();
    return;
  }
  if (existing) {
    const label = existing.querySelector(".chat-live-text");
    if (label && label.textContent !== text) label.textContent = text;
    // 新消息是 append 进来的：状态行跟着沉到最底下。
    if (thread.lastElementChild !== existing) thread.append(existing);
    return;
  }
  const row = document.createElement("div");
  row.className = "chat-live";
  row.innerHTML =
    '<span class="chat-live-dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="chat-live-text"></span>';
  const label = row.querySelector(".chat-live-text");
  if (label) label.textContent = text;
  thread.append(row);
  if (state.stick) scrollToEnd();
}

/* 侧栏 / 任务清单刷新后补一次状态行：工人状态可能在别的轮询里刚变。 */
window.addEventListener("lifediary:chats-updated", () => syncChatLiveIndicator());

/** 切会话的即时骨架：回读没回来之前先给屏幕一个形状，不让它纯白。 */
function showChatSkeleton(host) {
  if (!host || host.querySelector(".chat-skeleton")) return;
  const wrap = document.createElement("div");
  wrap.className = "chat-skeleton";
  wrap.setAttribute("aria-hidden", "true");
  for (let index = 0; index < 4; index += 1) {
    const row = document.createElement("div");
    row.className = "chat-skeleton-row";
    row.style.setProperty("--w", `${58 + (index % 3) * 12}%`);
    wrap.append(row);
  }
  host.append(wrap);
}

function hideChatSkeleton(host = el.thread) {
  host?.querySelector(".chat-skeleton")?.remove();
}

/**
 * 当前这屏是什么类型的会话，落到 `#view-chat` 上给版式用（2026-12-11）：
 * 工人聊天页（`task-*` / 新建任务草稿）去掉工作块的 36px 缩进，让目标卡和正文
 * 贴齐输入卡那一列的左缘；输入卡本身仍然居中。总管 / 执事页不受影响。
 * 只看会话 id 与草稿标记，不看可能还没回读的 `state.chatKind`。
 */
function syncChatSurfaceKind() {
  const taskThread = String(state.conversationId || "").startsWith("task-");
  const task = taskThread || el.viewChat.dataset.draftTask === "1";
  if (task) el.viewChat.dataset.chatKind = "task";
  else delete el.viewChat.dataset.chatKind;
}

async function openChat(conversationId, { anchor = null, deep = false, force = false } = {}) {
  // 已经在看的这条会话再点一次 = 原地不动（2026-11-30 用户报「执行中点一下聊天像刷新」：
  // 重读会把跑动中的过程冲成半截历史，滚动位置与展开态也一起没了）。
  // 需要拿新数据的内部路径（跑完自动重读 / 编辑重答 / 换 token 重载）显式传 force。
  if (!force && !anchor && conversationId === state.renderedConv && currentRoute() === "chat") {
    // 同一屏再点一次不重读历史，但实时视图要确保还在看（可能刚被路由切走停过）。
    startChatLiveWatch(conversationId);
    return {
      token: state.navToken,
      conversationId,
      status: "ok",
      applied: false,
      chatKind: state.chatKind,
    };
  }
  // 切会话 = 切草稿上下文：先把上一条会话当前文字落盘，再恢复这一条的草稿。
  // 必须放在改 state 之前、且同步执行：openChiefChat 之类的调用方会在 openChat
  // 返回后立刻往输入框预填提示词，恢复不能晚一步把预填内容盖掉。
  mainDrafts.switchTo(chatDraftKey({ conversationId }));
  stopRunningWatch();
  stopChatLiveWatch();
  // 刷新续看属于上一条会话 / 上一屏：先停定时器，回读完成后按新数据重新 adopt
  stopLiveTurn();
  const token = ++state.navToken; // 作废还在飞的 open / 上一次 openChat
  const owner = () => token === state.navToken && state.conversationId === conversationId;
  const previousConversationId = state.conversationId;
  state.conversationId = conversationId;
  syncChatSurfaceKind();
  // 切到别的会话：上一张单的目标卡胶囊收掉；同一会话 refresh（跑完重读）保持胶囊，
  // 但终态附加要重置（重新按这轮 running 决定是否再拉详情）。
  resetTaskTranscriptState({ keepCapsule: previousConversationId === conversationId });
  // 打开已有会话 = 放弃新会话屏上还没发出去的临时选择（含空白任务页草稿）。
  state.pendingModel = null;
  // 点别的会话就是明确离开草稿页：清掉并给一句话，别让任务草稿无声消失。
  if (state.draftTask) toast("已放弃未提交的新任务");
  discardDraftTask();
  localStorage.setItem(KEY_CONV, conversationId);
  // 归属标签先收起：上一条会话的项目不能挂在新会话上；回读后再按 chatWorkdir 画。
  clearChatProject();
  // 选中态先按 id 前缀落位（执事专线立刻亮「执事」；总管要等 chatKind 回读）
  syncRailCurrent();
  syncSideRowsCurrent();
  // 切会话先把上一会话的环藏掉（2026-11-13）：/context 回来之前旧数字停在
  // 新会话的角落里，看起来像"上下文没按这个会话加载"。同一会话重开不闪。
  if (el.ctxRing.dataset.conv !== conversationId) {
    el.ctxRing.hidden = true;
    // 卡也要同步收起：上一会话的数字不能挂在新会话的屏幕上（2026-11-26）
    dismissCtxCard();
  }
  // seq 游标跟着会话走：切会话就是重新全量回读，游标归零（2026-11-04 seq 方案）。
  state.maxSeq = 0;
  renderChats();
  // 载入期锁住首页态判定（2026-11-19）：清线程后先保持贴底，历史画完再结算。
  // 不加锁的话，线程一空就会被判成首页态，输入框先抬到中间、再随历史落回底部。
  beginHomeSettle(token);
  // 输入框高度跟着会话重算（2026-11-25 用户报「切进会话空框还是首页那么高」）：
  // 首页档的实测高度是内联 height，切到对话态后 min-height 变小但内联值还留着，
  // 空框会一直顶着首页那一档，直到第一次打字。data-home 已由 beginHomeSettle 置 0。
  resize();
  clearThread();
  resetTranscriptSnapshot();
  // 2026-12-08 用户报「点总管/执事要等一会儿才弹出来」：清线程后到回读返回之间
  // 不能是纯白屏，先放几行骨架，数据一到就被 clearThread 换掉。
  showChatSkeleton(el.thread);
  // 线程已清空：重读成功前不算「已画好」，失败 / 被顶掉后再点会重新读。
  state.renderedConv = "";
  // 来源行在 thread 之外，切会话先收起；拿到回读数据后按 origin 再摆。
  renderBranchOrigin(null);
  el.title.textContent = "…";
  // 顶栏头像跟着会话走（2026-11-13）：换会话先按新 id 摆（执事专线立刻有脸，
  // 总管 / 普通对话立刻收起），别让上一位的头像挂在新会话的标题旁。
  syncChatHeadAvatar();

  try {
    // 分页（2026-11-13 按天分组·上滑加载）：只回读一页，往上滑再前插。
    // 任务会话只读投影只支持非分页 `limit` 尾部（主库任务会话虽有分页能力，统一走
    // 非分页 `limit=200` 与 live watch 同口径，避免首屏与轮询读法不一致）。
    const pageMode = !deep && !isTaskConversation(conversationId);
    const response = await request(
      pageMode
        ? `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?page=1&limit=${CHAT_HISTORY_PAGE_SIZE}`
        : `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?limit=${deep ? 0 : 200}`,
      { cache: "no-store" },
    );
    if (response.status === 404) {
      // 迟到的 404 不能把用户已经切过去的新会话清掉（send 的 start 帧也会改 conversationId）
      if (!owner()) return { token, conversationId, status: "stale" };
      const payload = await response.json().catch(() => null);
      if (isPendingTaskTranscript(conversationId, payload?.reason)) {
        // 任务会话运行中尚无 transcript（外部票还没落 session.json / 主库合成记录还没建，
        // 或 host/pool 还在派发）：保留任务页壳，交给 live watch 重试，不跳空白新会话。
        state.chatKind = "task";
        el.title.dataset.chatKind = "task";
        const known = state.chats.find((chat) => chat.conversationId === conversationId)?.title;
        el.title.textContent = known || "任务";
        // 保留骨架作为等待态；首页空态问候不属于任务会话，别在等待期间冒充空白新会话。
        el.empty?.remove();
        syncEmptyMark();
        syncChatHeadAvatar();
        state.renderedConv = conversationId;
        rememberTranscriptRendered(conversationId, [], [], false);
        startChatLiveWatch(conversationId);
        return { token, conversationId, status: "pending", applied: false, chatKind: "task" };
      }
      // 会话没了：延续原身份重开（总管入口不能掉成普通 worker）
      hideChatSkeleton();
      startNewChat(state.chatKind === "chief" ? "chief" : "worker");
      return { token: state.navToken, conversationId: "", status: "missing", applied: true };
    }
    if (!response.ok) throw new Error(String(response.status));
    const data = await response.json();
    // 这中间用户又切了别的会话：旧历史不许覆盖新会话的屏幕
    if (!owner()) return { token, conversationId, status: "stale" };
    // 纯前端开关（2026-12-09）：首屏 openChat 可能早于 /agent/flags 返回，
    // 汇报消息 / 工作块按哪一档渲染要等开关缓存到位（已有缓存立即返回）。
    // 读不到（网络抖动）仍按开，与 flagOn 的缺省口径一致。
    if (!(state.flagsCache instanceof Map)) await loadSurfaceFlags();
    if (!owner()) return { token, conversationId, status: "stale" };
    // 分支来源行（2026-11-17 批3b）：副本会话才有；分页 / 全量两条路共用这份 data。
    renderBranchOrigin(data.origin || null);
    // 续话身份只认服务端回读（缺字段的旧后端按 chief）；不靠 id 猜。
    const kind = data.chatKind || "chief";
    state.chatKind = kind;
    // 2026-11-19 会话级模型切换：pill 跟这条会话的模型 / 档位走，不再显示全局默认。
    void refreshModelPill(conversationId);
    // 种类回读后再校一次轨道选中：总管会话要把「对话」熄掉（2026-11-13 选中态批）
    syncRailCurrent();
    // 工作归属（2026-11-18）：服务端回读创建时快照；旧后端没有该字段 → 不显示。
    setChatWorkdir(data.chatWorkdir ?? null);
    clearThread();
    resetTranscriptSnapshot();
    const messages = data.messages || [];
    const runningNow = data.running === true;
    if (pageMode) {
      // 只回读了一页：按天分组画出来，顶部挂"加载更早"；往上滑由 scroll 监听续页。
      const renderedNodes = [];
      renderHistoryMessages(messages, el.thread, { running: runningNow, collect: renderedNodes });
      rememberTranscriptRendered(conversationId, messages, renderedNodes, runningNow);
      state.history.cursor = data.nextBefore || null;
      state.history.hasMore = Boolean(data.hasMore) && Boolean(state.history.cursor);
      state.history.pages = 1;
      state.history.started = true;
      renderHistoryTop();
    } else {
      // 回滚形态（开关关）或 deep 搜索兜底：一次全量/200 条，行为与改动前一致（无日期条）。
      const renderedNodes = [];
      for (let index = 0; index < messages.length; index += 1) {
        const shown = renderTranscriptMessage(
          messages[index],
          transcriptRenderOptions(messages, index, runningNow),
        );
        renderedNodes.push(shown?.root || null);
      }
      normalizeAgentThreadHeads(el.thread);
      nestOutboundRows(el.thread);
      rememberTranscriptRendered(conversationId, messages, renderedNodes, runningNow);
    }
    // 任务会话（2026-12-15 并入通用链）：顶层 taskPlan → 目标卡胶囊；running →
    // 终态附加（失败原因）。不再有独立的 /work 轮询。
    applyTaskTranscriptState(conversationId, data);
    // 会话级错误卡（2026-12-08 方案《会话错误持久化》§2.7）：刷新 / 重开会话时把服务端
    // 记住的最后一次失败恢复成同一张卡。`CHAT_LAST_ERROR=off` 时服务端不带字段 → 不渲染，
    // 行为回到"错误只在当前页存活"。
    // 重试 payload 从这次回读里取最后一条主人原话（刷新后 `state.lastUserText` 是空的）；
    // 取不到就不挂重试按钮——放一个点了没反应的按钮比没有更糟。
    const lastError = lastErrorCardModel(data.lastError);
    if (lastError) {
      const retryText = retryTextFromMessages(messages);
      showChatError({
        message: lastError.message,
        detail: lastError.detail,
        retryable: Boolean(retryText),
        retryPayload: retryText || null,
        conversationId,
      });
    }
    const parsed = parsePartnerExternalId(conversationId);
    const partnerId =
      parsed && (parsed.role === "canonical" || parsed.role === "side") ? parsed.partnerId : "";
    if (partnerId) {
      if (parsed.role === "side") {
        // 副会话：人设名 · 会话标题（空会话 = 「新会话」）。副会话不进「最近会话」，
        // state.chats 里没有它，标题从这一轮回读的首句与轮数现算，语义同 partnerSessionLabel。
        const known = state.chats.find((chat) => chat.conversationId === conversationId);
        const first = messages.find((message) => message.role === "user");
        el.title.textContent = `${partnerDisplayName(partnerId)} · ${partnerSessionLabel(
          known || { firstText: first?.text || "", turns: messages.filter((m) => m.role === "user").length },
        )}`;
      } else {
        // canonical：表头仍只显示人设名（现状不变）
        el.title.textContent = partnerDisplayName(partnerId);
      }
    } else if (conversationId.startsWith("task-")) {
      // 任务线程（2026-11-22）：它不是总管、也不是普通助手；标题只说这张单。
      // chatKind 仍沿用服务端回读（任务会话通常没有 kind），只覆盖顶栏文字。
      const known = state.chats.find((chat) => chat.conversationId === conversationId)?.title;
      const first = messages.find((message) => message.role === "user");
      el.title.textContent =
        known || (first ? `任务 · ${String(first.text || "").slice(0, 30)}` : "任务");
    } else if (kind === "chief") {
      // 总管（2026-11-13 用户口径）：顶栏回答的是「我在跟谁说话」，答的是总管，
      // 不是「这条会话叫什么」——会话存过什么标题（例如「我的主对话」）不拿到这里来。
      el.title.textContent = chiefDisplayName();
    } else if (!messages.length) {
      el.title.textContent = "普通对话";
    } else {
      // 改过名的会话用存储标题（GET /chats 已带 title）；没改过名才从首句派生。
      // 不然 openChat 每次都把改名冲掉（顶栏永远是首句前 40 字）。
      const known = state.chats.find((chat) => chat.conversationId === conversationId)?.title;
      const first = messages.find((message) => message.role === "user");
      el.title.textContent = known || (first ? first.text.slice(0, 40) : "对话");
    }
    el.title.dataset.chatKind = kind;
    // 起首图标等 chatKind 回读之后才画（空态那一段 clearThread 里先重置成水晶，见 syncEmptyMark）
    syncEmptyMark();
    state.stick = true;
    scrollToEnd();
    // 编辑入口只挂在最后一条 user 消息上（2026-11-08 4a）
    syncEditEntry();
    if (!owner()) return { token, conversationId, status: "stale" };
    // 搜索命中跳回：定位到那一句；当前页里没有 = 它是更早的消息，
    // 用 limit=0 整段重来一次（只有这条路径付全量代价，且不启用分页）。
    if (anchor) {
      const located = jumpToAnchor(anchor);
      if (!located && !deep) return openChat(conversationId, { anchor, deep: true });
      if (!located) toast("那句话已经不在记录里了（可能被编辑或清理过）");
    }
    if (!owner()) return { token, conversationId, status: "stale" };
    // 刷新页面 / 切回会话时，可能还有一条挂着等答复的审批
    await loadPendingApprovals(conversationId);
    if (!owner()) return { token, conversationId, status: "stale" };
    // 这一轮还在服务端跑（2026-11-25）：刷新续看（2026-12-07 P2）先把已落库的
    // 现场帧接回屏幕，之后按 seq 增量拉；接不上（滑窗 / 无 start / 事件关闭）才回旧兜底。
    if (data.running) {
      // 任务会话（2026-12-15）：统一走下面的 live watch 持续拉 `/messages`（steps / 正文
      // 随每拍增量上屏，状态行由 data.running 驱动），不再用 watchRunningTurn 只等收尾。
      if (!isTaskConversation(conversationId)) {
        const info = runningFallbackShape(messages);
        const adopted = await adoptLiveTurn({
          conversationId,
          root: el.thread,
          sinceSeq: 0,
          partialAssistant: info.partialAssistant,
          unsettledLastStep: info.unsettledLastStep,
          isCurrent: () => owner() && !state.sending,
          onFinish: () => {
            void openChat(conversationId, { force: true });
          },
          onDegraded: () => fallbackRunningWatch(conversationId, info),
        });
        if (!owner()) {
          stopLiveTurn();
          return { token, conversationId, status: "stale" };
        }
        // 本地已经开流：屏幕归现场那条流，不再挂提示句 / 旧轮询（send 里也会停续看）。
        if (!adopted.adopted && !state.sending) {
          // 回滚开关 = 完全回到旧路径；degraded 才额外把最后一步画成 run。
          fallbackRunningWatch(conversationId, info, { decorate: !adopted.rollback });
        }
      }
    }
    // 这条会话已经完整画在屏幕上了；再点它 openChat 直接原地返回。
    state.renderedConv = conversationId;
    // 2026-12-10 会话实时视图：空闲会话从此每 2s 补新消息 + 状态行。
    // 任务会话跑动中也走这一条（2026-12-15），不再等跑完才重读。
    // 非任务正在跑的那一轮交给 adopt / watchRunningTurn，跑完它们会 openChat(force) 回来再挂。
    if (isTaskConversation(conversationId) || !data.running) startChatLiveWatch(conversationId);
    return { token, conversationId, status: "ok", applied: true, chatKind: kind };
  } catch (error) {
    // 旧请求的失败不许挂到别人屏幕上
    if (!owner()) return { token, conversationId, status: "stale" };
    hideChatSkeleton();
    if (error.message !== "forbidden" && error.message !== "not-found") {
      // 500 不再只显示一个数字（2026-11-07）：那条路以前是"读历史失败：500"，
      // 用户既不知道是历史没了还是服务端坏了，也不知道要不要重开。
      // 现在服务端 500 会回 { error: "internal_error", message }，这里把话说清。
      const serverBroken = error.message === "Internal Server Error" || error.message === "500";
      addError(
        serverBroken
          ? "读历史失败：服务端内部错误（历史还在，不用重建）。稍后重试；反复出现请看服务端日志。"
          : `读历史失败：${error.message}`,
      );
    }
    return { token, conversationId, status: "error", applied: true };
  } finally {
    // 历史画完（或失败 / 被顶掉）再结算首页态；stale 时会自行忽略（token 不匹配）
    endHomeSettle(token);
    if (owner()) void syncCtxMeter(owner);
  }
}

/**
 * 空白任务页草稿的退出收口（2026-12-05 新建任务去弹窗；2026-12-08 起落 localStorage）。
 * 切会话（openChat）/ 建新会话（startNewChat）/ 建单成功 / 用户明确取消都走这里。
 * **离开对话路由不再清**（route.js 只是把页面藏起来，回来还是任务页）。
 * 若此刻还停在空对话上，标题一并还回普通新对话——否则会留下「新建任务 · X」的旧字。
 */
function discardDraftTask() {
  const had = Boolean(state.draftTask) || el.viewChat.dataset.draftTask === "1";
  state.draftTask = null;
  try {
    localStorage.removeItem(DRAFT_TASK_KEY);
  } catch {
    /* 隐私模式 / 被策略禁用：只丢内存态，不打断 */
  }
  delete el.viewChat.dataset.draftTask;
  syncChatSurfaceKind();
  if (!had) return;
  if (!state.conversationId) {
    state.chatKind = "chief";
    el.title.textContent = chiefDisplayName();
    el.title.dataset.chatKind = "chief";
    syncEmptyMark();
    syncChatHeadAvatar();
  }
  syncChatProjectPill();
  window.dispatchEvent(new Event("drafttaskchange"));
}

/**
 * 写建单草稿的按单 override（2026-12-08 新建任务选工人与模型）。
 * 只在草稿态可写；更新内存态并同步 localStorage（刷新保留）。传空对象 = 清掉 override。
 */
function setDraftTaskOverride(override) {
  const draft = state.draftTask;
  if (!draft || el.viewChat.dataset.draftTask !== "1") return false;
  const clean = {};
  for (const key of ["executor", "model", "providerId", "reasoning", "profile"]) {
    const value = override?.[key];
    if (typeof value === "string" && value.trim()) clean[key] = value.trim();
  }
  if (Object.keys(clean).length) draft.override = clean;
  else delete draft.override;
  try {
    localStorage.setItem(DRAFT_TASK_KEY, JSON.stringify(draft));
  } catch {
    /* 写不进去就只保留内存态 */
  }
  return true;
}

/**
 * 阶段 2.7 自动拆解（2026-12-20）：草稿里的拆解开关 / 建议 id / 原文落 localStorage。
 * 只改给出的键；空值删除该键（保持旧草稿形状不变）。
 */
function setDraftTaskSplit(patch) {
  const draft = state.draftTask;
  if (!draft || !patch || typeof patch !== "object") return false;
  if ("splitMode" in patch) {
    if (patch.splitMode === true) draft.splitMode = true;
    else delete draft.splitMode;
  }
  if ("splitSuggestionId" in patch) {
    const id = typeof patch.splitSuggestionId === "string" ? patch.splitSuggestionId.trim() : "";
    if (id) draft.splitSuggestionId = id;
    else delete draft.splitSuggestionId;
  }
  if ("splitRequirement" in patch) {
    if (typeof patch.splitRequirement === "string" && patch.splitRequirement) {
      draft.splitRequirement = patch.splitRequirement;
    } else {
      delete draft.splitRequirement;
    }
  }
  try {
    localStorage.setItem(DRAFT_TASK_KEY, JSON.stringify(draft));
  } catch {
    /* 写不进去就只保留内存态 */
  }
  window.dispatchEvent(new Event("drafttaskchange"));
  return true;
}

/**
 * 阶段 2.6 任务模板（2026-12-20）：草稿里的模板 id / 套用幂等 id 落 localStorage。
 * 传空字符串 = 删除该键（保持旧草稿形状不变）。
 */
function setDraftTaskTemplate(patch) {
  const draft = state.draftTask;
  if (!draft || !patch || typeof patch !== "object") return false;
  if ("templateId" in patch) {
    const id = typeof patch.templateId === "string" ? patch.templateId.trim() : "";
    if (id) draft.templateId = id;
    else delete draft.templateId;
  }
  if ("templateApplicationId" in patch) {
    const id =
      typeof patch.templateApplicationId === "string"
        ? patch.templateApplicationId.trim()
        : "";
    if (id) draft.templateApplicationId = id;
    else delete draft.templateApplicationId;
  }
  try {
    localStorage.setItem(DRAFT_TASK_KEY, JSON.stringify(draft));
  } catch {
    /* 写不进去就只保留内存态 */
  }
  window.dispatchEvent(new Event("drafttaskchange"));
  return true;
}

/** 空白任务页的标题前缀；项目名跟在后面，让用户看清建到哪。 */
const DRAFT_TASK_TITLE = "新建任务";

/**
 * 进入空白任务页（2026-12-08 任务会话不再冒充总管）。
 *
 * 不建会话、不发请求、不借总管壳：chatKind=task、身份=执行器水晶 + 「新建任务」，
 * 草稿（项目落点）写 localStorage，刷新 / 切路由回来都还在。第一条消息由
 * composer-send 的 draftTask 分支提交建单。
 */
function startDraftTask(project, override) {
  const projectId = String(project?.projectId || project?.id || "").trim();
  if (!projectId) return false;
  const draft = {
    projectId,
    projectName: String(project?.projectName || project?.name || "").trim() || projectId,
    ...(override && Object.keys(override).length ? { override } : {}),
  };
  discardDraftTask();
  // 空白任务页不存输入框草稿（还没有任务 id）：先把上一屏的文字落盘，再切到「不存」。
  mainDrafts.switchTo("");
  state.navToken += 1;
  stopRunningWatch();
  stopChatLiveWatch();
  stopLiveTurn();
  state.chatKind = "task";
  state.conversationId = "";
  resetTaskTranscriptState();
  state.pendingModel = null;
  void refreshModelPill("");
  localStorage.removeItem(KEY_CONV);
  state.maxSeq = 0;
  state.draftTask = draft;
  try {
    localStorage.setItem(DRAFT_TASK_KEY, JSON.stringify(draft));
  } catch {
    /* 写不进去就只保留内存态，页面仍可用 */
  }
  syncRailCurrent();
  syncSideRowsCurrent();
  renderChats();
  renderBranchOrigin(null);
  clearThread();
  resetTranscriptSnapshot();
  state.renderedConv = "";
  cancelHomeSettle();
  // 首页态 CSS 默认藏 .top；任务页要露出「新建任务 · 项目名」，并藏掉总管问候句。
  el.viewChat.dataset.draftTask = "1";
  syncChatSurfaceKind();
  el.title.textContent = `${DRAFT_TASK_TITLE} · ${draft.projectName}`;
  el.title.dataset.chatKind = "task";
  syncEmptyMark();
  clearChatProject();
  void syncChatProjectPill();
  syncChatHeadAvatar();
  el.ctxRing.hidden = true;
  delete el.ctxRing.dataset.conv;
  dismissCtxCard();
  if (el.input) {
    el.input.value = "";
    resize();
    el.input.focus();
  }
  window.dispatchEvent(new Event("drafttaskchange"));
  return true;
}

/**
 * 启动恢复：state.js 已经从 localStorage 读回草稿，这里只把页面画成任务页。
 * 不打开上一条会话、不建任何东西。读不到 draftTask 时返回 false。
 */
function restoreDraftTask() {
  if (!state.draftTask) return false;
  state.chatKind = "task";
  state.conversationId = "";
  try {
    localStorage.removeItem(KEY_CONV);
  } catch {
    /* 同上：存储不可用只是少一层保险 */
  }
  el.viewChat.dataset.draftTask = "1";
  el.title.textContent = `${DRAFT_TASK_TITLE} · ${state.draftTask.projectName || "项目"}`;
  el.title.dataset.chatKind = "task";
  syncChatSurfaceKind();
  syncEmptyMark();
  syncChatHeadAvatar();
  window.dispatchEvent(new Event("drafttaskchange"));
  // 阶段 2.7：刷新后若草稿带 splitSuggestionId，按服务端建议状态恢复（建议卡 / 原文 / 跳转）。
  void import("./tasks-split.js")
    .then((module) => module.resumeDraftSplitSuggestion())
    .catch(() => undefined);
  // 阶段 2.6：刷新后若草稿带 templateId，按服务端模板恢复（单步预填 / 多步模板卡）。
  void import("./tasks-template.js")
    .then((module) => module.resumeDraftTemplate())
    .catch(() => undefined);
  return true;
}

function startNewChat(kind = "chief") {
  discardDraftTask();
  // 新会话没有 id：按 new:chief / new:worker 分键。上一会话的草稿先落盘。
  mainDrafts.switchTo(chatDraftKey({ conversationId: "", chatKind: kind }));
  state.navToken += 1;
  // 新会话不归上一条会话的后台轮次管：停掉那边的自动重读
  stopRunningWatch();
  stopChatLiveWatch();
  stopLiveTurn();
  // 普通助手（worker）2026-11-23 退役：新建入口不会再传 worker（缺省即总管）；
  // 只有「原会话没了、按原身份重开」这条兜底还允许沿用 worker（历史会话继续可用）。
  state.chatKind = kind === "chief" ? "chief" : "worker";
  state.conversationId = "";
  syncChatSurfaceKind();
  // 新会话不是任务：目标卡胶囊与任务终态附加一并收起。
  resetTaskTranscriptState();
  // 新会话屏的模型选择是本地 pending，回到新会话就清掉；pill 回到全局默认。
  state.pendingModel = null;
  void refreshModelPill("");
  localStorage.removeItem(KEY_CONV);
  state.maxSeq = 0; // 新会话没有历史帧（2026-11-04 seq 方案）
  syncRailCurrent();
  syncSideRowsCurrent();
  renderChats();
  renderBranchOrigin(null); // 新会话不是副本，来源行收起来
  clearThread();
  resetTranscriptSnapshot();
  state.renderedConv = "";
  // 新建会话不等任何在途 openChat 的载入锁：清完线程立刻按空态结算（抬回中间）
  cancelHomeSettle();
  el.title.textContent = state.chatKind === "chief" ? chiefDisplayName() : "普通对话";
  el.title.dataset.chatKind = state.chatKind;
  // 新建 / 换身份时 state 已经定好，可以直接画起首图标
  syncEmptyMark();
  // 新建 worker 会话：归属标签回到「跟着左侧当前选择」（2026-11-18 只读常显）
  clearChatProject();
  void syncChatProjectPill();
  syncChatHeadAvatar(); // 新会话没有对手：头像整块收起
  el.ctxRing.hidden = true;
  delete el.ctxRing.dataset.conv;
  dismissCtxCard();
  el.input.focus();
}

export { CHAT_HISTORY_PAGE_SIZE, clearHistoryTop, discardDraftTask, jumpToAnchor, loadOlderMessages, openChat, openConversation, prependHistoryMessages, renderHistoryMessages, renderHistoryTop, renderTranscriptMessage, restoreDraftTask, setDraftTaskOverride, setDraftTaskSplit, setDraftTaskTemplate, startChatLiveWatch, startDraftTask, startNewChat, stopChatLiveWatch, stopLiveTurn, stopRunningWatch, syncChatLiveIndicator, watchRunningTurn };
