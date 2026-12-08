/**
 * 任务线程（2026-11-22 底层工人统一进池；2026-11-30 工人会话 = 普通对话；
 * 2026-12-01 来信可展开成整页 + 执行过程回到总管同款工作块）。
 *
 * `task-<ticketId>` 会话是这张单的可视线程；执行在池进程里。
 * 这里只做两件前端的事：
 *   1. 在这个会话里发话 → 按票状态分流到 steer（跑动中）或 /tickets/:id/say（等回答）；
 *      不再走 `/agent/chat`，因此不会触发宿主投影模型的一轮生成。
 *   2. 轮询线程消息，把 mirror 写进来的留言 / 进度 / 汇报实时补到屏幕上。
 *
 * 现行口径（2026-12-01 用户挑的 B 版）：
 *   `【留言】<sender>：<需求原文>` → 一行 Agent 消息：来源头像 + 右下角 ↙ 徽章 +
 *     一枚点击查看的文档图标；行上不写名字 / 执行器 / 正文，全文在整页弹层里。
 *     系统追加的「## 项目记忆」段只在整页里折叠成「内部注入」。
 *   `【进度】…` → 旧口径进度消息，**不再渲染**（2026-12-02 用户口径：工作过程
 *     只按真实步骤走，先空着 → 思考 → 工具调用 → 汇报）。新单本来就不 mirror
 *     进度；老单历史里的这几条直接跳过，不冒充工作步骤。
 *   `【汇报】<正文>` → 一行**发出**的 Agent 消息：执行端头像 + 右下角 ↗ 徽章 +
 *     点击查看的文档图标；点开是完整汇报。
 *   `[[keyed:task:acceptance]] …` → 内部压缩块，不渲染（验收标准在任务详情页）。
 * 服务端镜像格式与发送 / 轮询 / steer 均不改。
 *
 * 刻意不做：附件、编辑重发、多选模型——任务线程不是普通助手会话。
 */

import { addMessage } from "./chat-thread.js";
import { scrollToEnd } from "./chat-notice.js";
import { paintAvatar } from "./avatar.js";
import { renderAgentMessage } from "./agent-message.js";
import { el } from "./dom.js";
import { request } from "./net.js";
import { currentRoute } from "./route.js";
import { state } from "./state.js";
import { renderTranscriptMessage, setTaskTranscriptRenderer } from "./chat-open.js";
import {
	parseTaskNote,
	parseTaskReport,
	splitTaskNoteBody,
	taskEventKind,
	taskNoteSender,
	taskWorkerLine,
} from "./task-thread-parse.js";
import {
	finishTaskWorkView,
	noteTaskWorkAnchor,
	noteTaskWorkReport,
	pollTaskWork,
	resetTaskWorkView,
	syncTaskWorkStatus,
} from "./task-work-view.js";
import { refreshRunGlow } from "./tool-chips-glow.js";
import { toast } from "./ui-atoms.js";

const TASK_PREFIX = "task-";
const ACTIVE_STATUSES = new Set(["received", "planning", "dispatching", "running"]);
const POLL_MS = 2000;

let pollTimer = 0;
let polling = false;
let currentConv = "";
let lastAt = 0;
let firstSeenAt = 0;
/** 乐观气泡与 durable 回读去重：say 会落一条同文的 user 条目，别显示两遍。 */
let pendingUser = null;

/** 当前工作视图属于哪个会话 / 哪次导航：换会话或换页时整族撤掉。 */
let workConv = "";
let workNav = -1;
/** 来信头像：花名册晚于历史到达时补画（见 partners-status 的 lifediary:roster）。 */
const letterAvatars = new Map();

/** 侧栏任务清单 / 工单列表 / 花名册加载后：对工作状态，补来信头像。 */
export function refreshTaskCards() {
	syncTaskWorkStatus();
	// 票状态变了：总管页那枚「已转后台」的 delegate 块要立刻接上 / 落定动画。
	refreshRunGlow();
	repaintLetterAvatars();
}

function repaintLetterAvatars() {
	for (const [host, info] of letterAvatars) {
		if (!host.isConnected) {
			letterAvatars.delete(host);
			continue;
		}
		const { chat } = taskChatMeta(info.ticketId);
		const partner = taskSenderPartner(chat, info.name);
		paintAvatar(host, partner?.avatar || null, info.name);
	}
}

window.addEventListener("lifediary:roster", repaintLetterAvatars);

function taskChatMeta(ticketId) {
	const chat = Array.isArray(state.taskChats)
		? state.taskChats.find((item) => item.ticketId === ticketId)
		: null;
	const ticket = Array.isArray(state.tickets)
		? state.tickets.find((item) => item.id === ticketId)
		: null;
	return { chat: chat || null, ticket: ticket || null };
}

/* ── 工作视图（2026-12-02 改灰块流）──────────────────────────
   工作过程由 task-work-view.js 铺成和总管同一套灰块：正文段可见、思考 / 工具 / 状态
   各一枚 `.tchip`，一轮收成「工作 N 步」折叠条。这里只管会话切换时的清理。 */

function resetWorkState(conversationId) {
	const same = workConv === conversationId && workNav === state.navToken;
	if (same) return;
	workConv = conversationId;
	workNav = state.navToken;
	resetTaskWorkView();
}

/* ── Agent 消息行（2026-12-01 用户挑的 B 版）──────────────────
   头像 + 右下角方向徽章（↙ 收到 / ↗ 发出）+ 一枚点击查看的文档图标；
   行内不写名字、执行器、正文，全文只在整页里。三处共用 agent-message.js。 */

function taskSenderPartner(chat, name) {
	const partners = Array.isArray(state.partners) ? state.partners : [];
	const byId = chat?.dispatchedBy ? partners.find((item) => item.id === chat.dispatchedBy) : null;
	if (byId) return byId;
	return partners.find((item) => String(item.name || "").trim() === name) || null;
}

/**
 * 任务线程的单条消息渲染（由 chat-open 的 renderTranscriptMessage 在
 * `state.conversationId` 是 task- 时转进来）。返回 null = 不属于任务线程。
 */
function renderTaskMessage(message, options = {}) {
	const conversationId = state.conversationId;
	if (!isTaskConversation(conversationId)) return null;
	resetWorkState(conversationId);
	const ticketId = taskTicketIdOf(conversationId);

	// 新 Agent 信封（2026-12-08 P1）：双向都带 `agent`，一行式消息行承载，
	// 不再按正文前缀猜人。入站（总管→工人）挂工作锚点；汇报收掉这一轮工作块。
	if (message.agent) {
		const direction = message.role === "user" ? "in" : "out";
		const shown = renderAgentMessage(options.parent || el.thread, {
			agent: message.agent,
			direction,
			fresh: options.fresh,
			at: message.at,
			body: message.agent.body,
		});
		// 同一 messageId 已在屏上（SSE / 轮询叠帧）：行没新建，工作视图也不能再起一轮。
		if (shown.created !== false) {
			if (message.agent.messageKind === "report") noteTaskWorkReport();
			if (direction === "in") noteTaskWorkAnchor(shown.root, options.fresh, true);
		}
		return shown;
	}

	// 主人自己说的话（say / steer）仍是普通 user 气泡；合成上下文由 addMessage 收行。
	// 直派任务（POST /agent/tasks）的需求就以这条 user 条目开线——它也是「给工人的消息」，
	// 工作块挂在它下面；总管派活的来信会在 note 分支改写锚点。
	if (message.role === "user") {
		const shown = addMessage("user", message.text, message.at, message.images, {
			files: message.files,
			parent: options.parent,
			fresh: options.fresh,
		});
		noteTaskWorkAnchor(shown.root, options.fresh, false);
		return shown;
	}

	const kind = taskEventKind(message.text);

	// 内部键控块（压缩补回用）：不渲染，也不留孤立「【验收标准】」碎片。
	if (kind === "baseline") {
		return { root: null, body: null, foot: null, clock: null };
	}

	// 旧口径进度消息不上屏：工作过程只来自 work.jsonl 的真实步骤（见 task-work-view.js）。
	if (kind === "progress") {
		return { root: null, body: null, foot: null, clock: null };
	}

	if (kind === "note") {
		const parsed = parseTaskNote(message.text);
		const sender = taskNoteSender(parsed);
		const raw = parsed ? parsed.body : message.text;
		const { body, injected } = splitTaskNoteBody(raw);
		const { chat } = taskChatMeta(ticketId);
		const partner = taskSenderPartner(chat, sender);
		const shown = renderAgentMessage(options.parent || el.thread, {
			direction: "in",
			role: "person",
			avatar: partner?.avatar || null,
			avatarOf: () => taskSenderPartner(taskChatMeta(ticketId).chat, sender)?.avatar || partner?.avatar || null,
			name: sender,
			threadId: ticketId,
			worker: taskWorkerLine(chat && chat.worker),
			body,
			injected,
			at: message.at,
			fresh: options.fresh,
		});
		if (shown.avatar) letterAvatars.set(shown.avatar, { ticketId, name: sender });
		// 这封来信之后开新一轮执行，工作块缩进挂在这封来信下面。
		noteTaskWorkAnchor(shown.root, options.fresh, true);
		return shown;
	}

	if (kind === "report") {
		const body = parseTaskReport(message.text);
		if (body !== null) {
			// 把汇报发给派活人也是这一轮的一步：先补一枚「汇报」灰块再收成折叠条。
			noteTaskWorkReport();
			const { chat } = taskChatMeta(ticketId);
			return renderAgentMessage(options.parent || el.thread, {
				direction: "out",
				role: "worker",
				name: "工人",
				threadId: ticketId,
				worker: taskWorkerLine(chat && chat.worker),
				body,
				at: message.endedAt || message.at,
				fresh: options.fresh,
			});
		}
		return { root: null, body: null, foot: null, clock: null };
	}

	// 非镜像正文（老单 / 意外写入）：退回普通渲染，不吞内容。
	finishTaskWorkView();
	return addMessage("assistant", message.text, message.at, message.images, {
		parent: options.parent,
		fresh: options.fresh,
		clockAt: message.endedAt || message.at,
	});
}

setTaskTranscriptRenderer(renderTaskMessage);

export function isTaskConversation(conversationId) {
  return typeof conversationId === "string" && conversationId.startsWith(TASK_PREFIX);
}

export function taskTicketIdOf(conversationId) {
  return isTaskConversation(conversationId) ? conversationId.slice(TASK_PREFIX.length) : "";
}

function ticketStatus(ticketId) {
  const ticket = state.tickets?.find((item) => item.id === ticketId);
  return String(ticket?.status || "");
}

function lastRenderedAt() {
  let last = 0;
  const nodes = el.thread?.querySelectorAll(".msg[data-at], .task-work[data-at]");
  for (const node of nodes || []) {
    last = Math.max(last, Number(node.dataset.at || 0));
  }
  return last;
}

/** 发一句话给这张单的执行端；返回 false = 没送出去（调用方把原文放回输入框）。 */
export async function sendTaskMessage(text) {
  const conversationId = state.conversationId;
  const ticketId = taskTicketIdOf(conversationId);
  const body = String(text || "").trim();
  if (!ticketId || !body) return false;
  const active = ACTIVE_STATUSES.has(ticketStatus(ticketId));
  const endpoint = active
    ? `/api/v1/agent/delegations/${encodeURIComponent(ticketId)}/message`
    : `/api/v1/tickets/${encodeURIComponent(ticketId)}/say`;
  try {
    const response = await request(endpoint, {
      method: "POST",
      body: JSON.stringify(active ? { mode: "steer", text: body } : { text: body }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data?.message || (active ? "工人这会儿没在跑，收不到插话" : "这句话没送出去"));
      return false;
    }
    // 乐观气泡：steer 不进 durable 的线程消息，靠这一条给用户回执；
    // say 会落同文 user 条目，轮询时按 pendingUser 跳过，避免两遍。
    addMessage("user", body, Date.now());
    pendingUser = { text: body, until: Date.now() + 15000 };
    return true;
  } catch (error) {
    toast(`没送出去：${error.message === "forbidden" ? "鉴权失败" : error.message}`);
    return false;
  }
}

async function pollOnce() {
  const conversationId = state.conversationId;
  if (!isTaskConversation(conversationId) || currentRoute() !== "chat") {
    currentConv = "";
    return;
  }
  if (polling) return;
  if (currentConv !== conversationId) {
    currentConv = conversationId;
    lastAt = lastRenderedAt();
    firstSeenAt = Date.now();
    return;
  }
  // 刚打开会话：openChat 的历史可能还在渲染，等它落定再接管。
  if (lastAt === 0) {
    const rendered = lastRenderedAt();
    if (rendered > 0) lastAt = rendered;
    else if (Date.now() - firstSeenAt < 5000) return;
  }
  polling = true;
  try {
    const response = await request(
      `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?limit=200`,
      { cache: "no-store" },
    );
    if (!response.ok) return;
    const data = await response.json();
    if (state.conversationId !== conversationId) return;
    const messages = Array.isArray(data.messages) ? data.messages : [];
    for (const message of messages) {
      const at = Number(message.at || 0);
      if (!at || at <= lastAt) continue;
      if (
        pendingUser &&
        message.role === "user" &&
        message.text === pendingUser.text &&
        at <= pendingUser.until
      ) {
        lastAt = Math.max(lastAt, at);
        pendingUser = null;
        continue;
      }
      // 现场新到的消息播入场；工作块也据此走「生长」而不是历史回读的静态铺开。
      renderTranscriptMessage(message, { fresh: true });
      lastAt = Math.max(lastAt, at);
    }
    if (pendingUser && Date.now() > pendingUser.until) pendingUser = null;
    // 工人真实工作过程（2026-12-01）：独立旁路，2s 拉一次增量；与消息轮询共用一个节拍。
    await pollTaskWork();
    syncTaskWorkStatus();
  } catch {
    // 轮询失败不打扰用户：下一拍再试
  } finally {
    polling = false;
  }
}

export function startTaskThreadPolling() {
  if (pollTimer) return;
  pollTimer = window.setInterval(() => {
    void pollOnce();
  }, POLL_MS);
}

startTaskThreadPolling();
