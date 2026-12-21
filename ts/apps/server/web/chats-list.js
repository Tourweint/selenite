/**
 * 会话列表与归档二次确认
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { openConversation, startNewChat } from "./chat-open.js";
import { holdChatPlateDuringFold, syncChatPlate } from "./chat-plate.js";
import { renderGroupedChats } from "./chats-groups.js";
import {
	DIRECTORY_LIMIT,
	RUN_STATE_LABEL,
	directoryChatsOrdered,
	groupDirectoryChats,
	isTaskChat,
	lampOfChat,
	rowMenuKind,
	taskRowsOf,
	unifyDirectoryChats,
} from "./directory-chats.js";
import { el } from "./dom.js";
import { request } from "./net.js";
import { chiefDisplayName } from "./partners-status.js";
import { currentRoute } from "./route.js";
import { openMenuAt, openSecMenu } from "./sec-menu.js";
import { state } from "./state.js";
import { flagOn } from "./surfaces.js";
import { openTaskDeleteModal } from "./task-delete.js";
import { taskRowMenuPlan } from "./task-row-menu.js";
import { confirmCancelTicket, performTicketAction } from "./tasks-live.js";
import { refreshTaskCards } from "./task-actions.js";
import { renderSideListEmpty } from "./tasks-board.js";
import { TASK_STATUS } from "./tasks-model.js";
import { closeModal, inShell, openConfirm, openModal, toast } from "./ui-atoms.js";
import { mountGroupPanel } from "./orchestration-groups.js";

/* ── 会话列表 ─────────────────────────────────────────── */

// E4：收起轨道的会话浮卡只列前 5 条；展开侧栏是一个目录（上限 DIRECTORY_LIMIT）。
const RECENTS_LIMIT = 5;

async function loadChats() {
  try {
    const response = await request("/api/v1/agent/chats?limit=50", { cache: "no-store" });
    if (!response.ok) return;
    const data = await response.json();
    applyChatsData(data);
    chatsCheckedAt = Date.now();
  } catch {
    /* 离线时保持旧列表 */
  }
}

/** 侧栏要重画的字段签名（标题 / 置顶 / 任务行状态 + 执行器 · 模型）。 */
function chatsSignature(rows) {
  return rows
    .map((chat) =>
      [
        chat.conversationId,
        chat.title || chat.firstText || "",
        chat.pinned ? 1 : 0,
        Number(chat.lastAt) || 0,
        chat.execution?.runState || "",
        chat.execution?.status || "",
        chat.execution?.executor?.label || "",
        chat.execution?.model || "",
        chat.execution?.dispatchedBy || "",
        chat.execution?.dispatchedByName || "",
      ].join("|"),
    )
    .join("\n");
}

let chatsSignatureCache = "";
let chatsCheckedAt = 0;
let chatsRefreshing = false;

/** 把一次 `/agent/chats` 响应落到 state 并重画侧栏。 */
function applyChatsData(data, directory = unifyDirectoryChats(data)) {
  // 智能体目录（2026-12-12 P1）：普通会话与任务会话只有一个数组、一套行。
  state.directoryChats = directory;
  // 旧消费方（总管条目 / 搜索 / 路由标题 / 设置页）仍只看普通会话，语义不变。
  state.chats = directory.filter((chat) => !isTaskChat(chat));
  state.archived = data.archived || 0;
  // ticket → conversation 查找表（route 旧深链 / 侧栏分组与任务状态用）；
  // 新服务端优先用过渡期 `tasks` 键的原始条目，缺失时从目录行兜底。
  const legacyTasks = Array.isArray(data.tasks) ? data.tasks : [];
  state.taskChats = legacyTasks.length > 0 ? legacyTasks : taskRowsOf(directory);
  chatsSignatureCache = chatsSignature(directory);
  refreshTaskCards();
  renderChats();
  // 会话实时视图（2026-12-10）：状态行按最新的任务清单重算。
  window.dispatchEvent(new Event("lifediary:chats-updated"));
}

/**
 * 轻量轮询（2026-12-10）：任务灯 / 「工人正在处理」要跟着票状态走，
 * 但侧栏行重建会打断悬停 / 改名——只有签名变了才落 state + 重画。
 * 8s 节流由调用方的 5s 心跳（autoSyncTick）频繁调用时兜住。
 */
async function refreshChatsIfChanged({ force = false } = {}) {
  if (document.hidden || chatsRefreshing) return false;
  if (!force && Date.now() - chatsCheckedAt < 8000) return false;
  chatsRefreshing = true;
  try {
    const response = await request("/api/v1/agent/chats?limit=50", { cache: "no-store" });
    if (!response.ok) return false;
    const data = await response.json();
    const directory = unifyDirectoryChats(data);
    if (chatsSignature(directory) === chatsSignatureCache) return false;
    applyChatsData(data, directory);
    return true;
  } catch {
    return false;
  } finally {
    chatsRefreshing = false;
    chatsCheckedAt = Date.now();
  }
}

function chatLabel(chat) {
  return chat.title || chat.firstText || "（无标题）";
}

/** 智能体目录的过滤与排序（侧栏与轨道浮卡共用这一份口径，2026-12-12 P1）。
    目录只留派出去的任务行，普通会话不进目录（2026-12-12 用户口径：总管 / 执事 / 群聊
    各有入口）；任务行按 lastAt 倒序。
    partner- 前缀（执事专线 / 群成员会话，2026-11-06 群组方案 §2.2）不进目录：
    执事的对话从花名册进，群从群组节进——这里漏过滤会把执事会话当主人会话摆出来
    （实测踩过）。 */
function recentChatsOrdered() {
  return directoryChatsOrdered(state.directoryChats, DIRECTORY_LIMIT);
}

/** 置顶 / 取消置顶：行内星标与右键菜单共用一份实现。 */
async function toggleChatPin(chat) {
  await request(
    `/api/v1/agent/chat/${encodeURIComponent(chat.conversationId)}/pin`,
    { method: "POST", body: JSON.stringify({ pinned: !chat.pinned }) },
  ).catch(() => undefined);
  await loadChats();
}

/** 任务行状态文案（只进 title 与 aria-label，不占一行字）。 */
function taskStatusLabel(chat) {
  const status = String(chat?.execution?.status || "");
  return TASK_STATUS[status]?.[0] || RUN_STATE_LABEL[String(chat?.execution?.runState || "")] || "任务";
}

/** 归档任务会话：复用会话归档的确认 + 请求；失败时 confirmChatArchive 会 toast 服务端文案。 */
async function archiveTaskChat(chat) {
  const title = chatLabel(chat);
  const ok = await openConfirm({
    title: "归档任务会话",
    message: `归档任务会话「${title}」？`,
    detail: "归档后可在归档页恢复；任务单与执行记录不受影响。",
    confirmText: "归档",
  });
  if (!ok) return;
  await confirmChatArchive(chat);
}

/** 任务行菜单项：取消 / 重试（2026-12-15 从执行抽屉迁来）+ 归档 / 删除。
 *  票状态优先目录行 execution.status，缺了查 state.tickets；
 *  cancelEnabled 只认 `GET /tickets` 列表下发的全局开关（与详情端口径同源），没拿到时不显示两项。 */
function taskMenuItems(chat) {
  const execution = chat.execution || {};
  const ticketId = String(execution.ticketId || String(chat.conversationId || "").replace(/^task-/, ""));
  const ticket = Array.isArray(state.tickets) ? state.tickets.find((item) => item.id === ticketId) : null;
  const status = String(execution.status || ticket?.status || "");
  return taskRowMenuPlan({
    hardDelete: flagOn("CHAT_HARD_DELETE"),
    cancelEnabled: execution.cancelEnabled === true || state.ticketsCancelEnabled === true,
    status,
  }).map(({ action, label }) => {
    if (action === "cancel") {
      return { label, run: () => confirmCancelTicket(ticketId) };
    }
    if (action === "retry") {
      return { label, run: () => void performTicketAction(ticketId, "retry") };
    }
    if (action === "archive") return { label, run: () => void archiveTaskChat(chat) };
    return {
      label,
      run: () =>
        openTaskDeleteModal(
          { id: execution.ticketId, title: chat.title, status: execution.status },
          { stay: true },
        ),
    };
  });
}

/** 任务行「组」入口（2026-12-12 二期 E）：弹层里复用父子会话组同一份组件。 */
function openGroupModal(groupId) {
  openModal(
    "子会话组",
    (body) => {
      const host = document.createElement("div");
      host.className = "orch-group-host";
      body.append(host);
      void mountGroupPanel(host, { groupId }).then((panel) => {
        // 能力关闭 / 组读不到：不留空弹层。
        if (!panel) closeModal();
      });
    },
    { className: "modal-wide" },
  );
}

/** 一行一个智能体会话（2026-12-12 P1）：任务行多一颗状态点，标题只留一行
    （执行器 / 模型不上侧栏）；普通行保持原样（标题 + 悬停 ⋯）。两套数据同一套行模板。 */
function buildChatRow(chat) {
  const task = isTaskChat(chat);
  const row = document.createElement("div");
  row.className = task ? "chat chat-task" : "chat";
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.dataset.conv = chat.conversationId;
  // 选中态只在对话路由里成立（2026-11-07 修）：进了群聊 / 任务页 / 设置页，
  // 这条会话仍是「上次打开的那条」，但屏幕上已经不是它了——继续亮着会把人的
  // 位置感带错（截图里群列表旁边还亮着一条会话，看着像同时在两处）。
  if (chat.conversationId === state.conversationId && currentRoute() === "chat") {
    row.setAttribute("aria-current", "true");
  }

  if (task) {
    const statusLabel = taskStatusLabel(chat);
    const lamp = document.createElement("i");
    lamp.className = "task-lamp";
    lamp.dataset.lamp = lampOfChat(chat);
    lamp.title = statusLabel;
    lamp.setAttribute("aria-label", statusLabel);

    const text = document.createElement("span");
    text.className = "chat-task-text";
    const label = document.createElement("span");
    label.className = "chat-title";
    label.textContent = chatLabel(chat);
    text.append(label);
    row.append(lamp, text);
    const groupId = String(chat.execution?.groupId || "").trim();
    if (groupId) {
      const groupChip = document.createElement("button");
      groupChip.type = "button";
      groupChip.className = "chat-group-chip";
      groupChip.textContent = "组";
      groupChip.title = `子会话组 ${groupId}`;
      groupChip.setAttribute("aria-label", "查看子会话组");
      groupChip.addEventListener("click", (event) => {
        event.stopPropagation();
        openGroupModal(groupId);
      });
      groupChip.addEventListener("keydown", (event) => event.stopPropagation());
      row.append(groupChip);
    }
    row.title = `${chatLabel(chat)} · ${statusLabel}`;
  } else {
    const label = document.createElement("span");
    label.className = "chat-title";
    label.textContent = `${chat.pinned ? "★ " : ""}${chatLabel(chat)}`;
    row.append(label);

    // 行尾一颗 ⋯（2026-11-21，用户口径「三个小图标取消」）：悬停才出现的一颗点，
    // 重命名 / 置顶 / 归档收进菜单，与分区头 ⋯ 同一套（openSecMenu，壳里走原生小窗）；
    // 忙态在打开菜单时现算（建行快照会过时）。右键菜单不变（attachChatContextMenu）。
    const actions = document.createElement("span");
    actions.className = "chat-actions";
    const more = document.createElement("button");
    more.type = "button";
    more.className = "chat-act chat-more";
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.setAttribute("aria-label", "会话动作");
    more.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="2" fill="currentColor"/><circle cx="12" cy="12" r="2" fill="currentColor"/><circle cx="19" cy="12" r="2" fill="currentColor"/></svg>';
    more.addEventListener("click", (event) => {
      // 不拦会把行点开：⋯ 的 click 会冒泡到「点行 = 进对话」
      event.stopPropagation();
      // 解释行退役（2026-11-21 用户口径「就重命名、置顶、归档三个就行」）：忙态用
      // 灰置表达，不写提示行；确认条与 400 toast 还在，误触有兜底。
      const archiveBusy = state.sending && chat.conversationId === state.conversationId;
      openSecMenu(more, [
        { label: "重命名", run: () => startRename(row, chat) },
        { label: chat.pinned ? "取消置顶" : "置顶", run: () => void toggleChatPin(chat) },
        { separator: true },
        { label: "归档", disabled: archiveBusy, run: () => openChatArchiveConfirm(row, chat) },
      ]);
    });
    actions.append(more);
    row.append(actions);
  }

  // 点会话行 = 进这条对话。2026-11-07 修：以前只 openChat、不切路由，
  // 从群聊 / 任务 / 设置页点过来时内容在背后换了、屏幕还停在原页（用户报的
  // 「点了群聊之后点对话，界面切换不了」）。统一走 openConversation()，
  // 与搜索结果、任务卡头、通知点击同一份"先切路由再回读"的口径。
  row.addEventListener("click", () => void openConversation(chat.conversationId));
  row.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void openConversation(chat.conversationId);
    }
  });
  // 右键（2026-11-16）：行尾 ⋯ 与右键互为两个入口（2026-11-21 起 ⋯ 是主入口，
  // 原三颗悬停图标退役）；实现与 ⋯ 菜单同一份 items 口径。
  // 收起轨道的会话浮卡也复用这一份（attachChatContextMenu）。
  attachChatContextMenu(row, chat);
  return row;
}

/**
 * 给会话行挂右键菜单。收起轨道的浮卡行不是 buildChatRow 建的，
 * 但对象还是同一条会话——菜单内容与行为保持一致。
 * @param {HTMLElement} row
 * @param {any} chat
 * @param {{ compact?: boolean }} [options]
 */
function attachChatContextMenu(row, chat, options = {}) {
  // 任务行例外（2026-12-11 用户口径「侧面栏这个任务，右键它应该出现一个小菜单，归档和删除」）：
  // Web 与桌面壳都拦原生右键；普通会话行仍按 2026-11-16「Web 不拦」。
  if (rowMenuKind(chat) === "task") {
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      // 键盘菜单键的 clientX/Y 是 0：贴行左中，和鼠标右键同一套浮层。
      const rect = row.getBoundingClientRect();
      const x = event.clientX || rect.left + 24;
      const y = event.clientY || rect.top + rect.height / 2;
      openMenuAt(x, y, taskMenuItems(chat), chatLabel(chat));
    });
    return;
  }
  row.addEventListener("contextmenu", (event) => {
    // Web 端不拦原生右键（用户 2026-11-16 口径）；壳里才挂自绘菜单
    if (!inShell()) return;
    if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable]")) return;
    event.preventDefault();
    const archiveBusy = state.sending && chat.conversationId === state.conversationId;
    // 2026-12-11 用户口径：「打开」与左键点行重复，右键菜单不再给。
    const items = [];
    // 收起轨道的浮卡是临时预览：点菜单时浮卡就开始退场，行内改名 / 行内归档确认
    // 没法留在屏上。浮卡里只给不依赖行 DOM 的置顶，展开侧栏里才是完整菜单。
    if (!options.compact) {
      items.push(
        { label: "重命名", run: () => startRename(row, chat) },
        { label: chat.pinned ? "取消置顶" : "置顶", run: () => void toggleChatPin(chat) },
        { separator: true },
        // 解释行退役（2026-11-21，与 ⋯ 菜单同一份口径）：忙态用灰置表达
        { label: "归档", disabled: archiveBusy, run: () => openChatArchiveConfirm(row, chat) },
      );
    } else {
      items.push({ label: chat.pinned ? "取消置顶" : "置顶", run: () => void toggleChatPin(chat) });
    }
    openMenuAt(event.clientX, event.clientY, items, chatLabel(chat));
  });
}

/** 执事组名解析（分组纯函数不读 state，花名册在这里注入）。 */
function partnerNameOf(partnerId) {
  const partner = state.partners.find((item) => String(item?.id || "") === String(partnerId || ""));
  return String(partner?.name || "").trim();
}

function renderChats() {
  // 智能体目录（2026-12-12 P4）：同一份目录行、同一套行模板，只在渲染时按派发人分组。
  const rows = recentChatsOrdered();
  const groups = groupDirectoryChats(rows, {
    partnerNameOf,
    partnerOrder: state.partners.map((partner) => String(partner?.id || "")),
    taskChats: state.taskChats,
  });
  renderGroupedChats(groups, {
    buildRow: buildChatRow,
    isOpen: (key) => state.chatGroupsOpen[key] !== false,
    isMore: (key) => Boolean(state.chatGroupsMore[key]),
    onToggle: (key) => {
      const open = state.chatGroupsOpen[key] !== false;
      state.chatGroupsOpen[key] = !open;
      // 收起不清「查看更多」：局部切换不重建 DOM，清了 state 会和界面不一致
      // （再展开仍显示全部行）。保留展开状态，下一次整表刷新按 state 渲染。
      // 只切当前组节点：整表重绘会让新 DOM 一出生就是目标状态，
      // style-02 的 grid-template-rows 开合过渡就播不出来（2026-12-12 修）。
      const node = el.chats?.querySelector(`[data-folder="${key}"]`);
      if (!node) {
        renderChats();
        return;
      }
      node.classList.toggle("is-closed", open);
      node.querySelector(".chat-folder-head")?.setAttribute("aria-expanded", open ? "false" : "true");
      // 开合动画里行在连续位移：选中块先收、动画结束再按最终布局落位
      holdChatPlateDuringFold(node);
    },
    onMore: (key) => {
      state.chatGroupsMore[key] = true;
      renderChats();
    },
  });
  renderSideListEmpty();
  // 选中滑行块（2026-12-12）：整表重绘后按新行落位。自动模式只在「选中会话变了
  // 且位置真挪了」时滑（切会话，renderChats 也由 openChat 走）；轮询重绘保持直切。
  syncChatPlate();
}

/** 就地改名：回车存、Esc 取消、失焦也存 */
function startRename(row, chat) {
  const input = document.createElement("input");
  input.className = "chat-rename";
  input.value = chat.title || chat.firstText || "";
  row.replaceChildren(input);
  input.focus();
  input.select();

  const commit = async (save) => {
    if (!input.isConnected) return;
    const value = input.value.trim();
    input.remove();
    if (save) {
      await request(
        `/api/v1/agent/chat/${encodeURIComponent(chat.conversationId)}/rename`,
        { method: "POST", body: JSON.stringify({ title: value }) },
      ).catch(() => undefined);
      if (chat.conversationId === state.conversationId) {
        // 总管会话的顶栏是身份（「总管」），不是会话名：改名只进侧栏清单，不动顶栏（2026-11-13）
        const isChiefChat =
          !String(chat.conversationId).startsWith("partner-") &&
          (chat.chatKind || state.chatKind || "chief") === "chief";
        el.title.textContent = isChiefChat ? chiefDisplayName() : value || "新对话";
      }
    }
    void loadChats();
  };

  input.addEventListener("keydown", (event) => {
    // 按键不能冒泡到会话行：行的 Enter 处理是 openChat，会把刚改的标题又覆盖回首条消息
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      void commit(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      void commit(false);
    }
  });
  input.addEventListener("blur", () => void commit(true));
}

/* ── 归档行内二次确认（2026-11-13 对齐 ZCode 防误触）──────
   点归档图标不再直接 POST：图标旁出现「归档？确认 / 取消」小条（行内确认，非弹窗），
   确认才归档；点别处 / 取消收起。同一时刻只允许一条。 */

let chatArchiveConfirm = null; // { bar, chat }：当前打开的确认条

function closeChatArchiveConfirm() {
  if (!chatArchiveConfirm) return;
  const { bar } = chatArchiveConfirm;
  chatArchiveConfirm = null;
  document.removeEventListener("click", closeChatArchiveConfirm, true);
  bar.remove();
}

function openChatArchiveConfirm(row, chat) {
  closeChatArchiveConfirm();
  const bar = document.createElement("span");
  bar.className = "chat-archive-confirm";
  bar.innerHTML = `<span class="chat-archive-q">归档？</span>
    <button class="chat-archive-yes" type="button">确认</button>
    <button class="chat-archive-no" type="button">取消</button>`;
  // 条内任何点击都不往外冒：不触发行打开，也不触发 document 的「点别处收起」
  bar.addEventListener("click", (event) => event.stopPropagation());
  bar.querySelector(".chat-archive-yes").addEventListener("click", (event) => {
    event.stopPropagation();
    const yes = event.currentTarget;
    if (yes instanceof HTMLButtonElement) yes.disabled = true;
    void confirmChatArchive(chat);
  });
  bar.querySelector(".chat-archive-no").addEventListener("click", (event) => {
    event.stopPropagation();
    closeChatArchiveConfirm();
  });
  row.append(bar);
  chatArchiveConfirm = { bar, chat };
  // 捕获段挂 document：点任何别处先收起确认条，再让那次点击照常干活
  document.addEventListener("click", closeChatArchiveConfirm, true);
}

async function confirmChatArchive(chat) {
  try {
    const response = await request(
      `/api/v1/agent/chat/${encodeURIComponent(chat.conversationId)}/archive`,
      { method: "POST" },
    );
    closeChatArchiveConfirm();
    if (!response.ok) {
      // 400 = 业务拒绝（忙时「会话正在运行，请先停止再归档」）：toast 服务端文案。
      // message 在前：error 是机器码（conversation_busy），人要看的是说明文字。
      const data = await response.json().catch(() => ({}));
      toast(data?.message || data?.error || `归档没成功：HTTP ${response.status}`);
      return;
    }
    if (chat.conversationId === state.conversationId) startNewChat();
    await loadChats();
  } catch (error) {
    closeChatArchiveConfirm();
    if (error.message !== "forbidden") toast(`归档没成功：${error.message}`);
  }
}

// 任务会话在派单 / 结算时由任务事件触发侧栏重拉（2026-12-10）：`/agent/chats`
// 的统一目录带着任务行，但 SSE 的 delegate 事件不会自己刷新这份列表。
window.addEventListener("lifediary:refresh-chats", () => {
  void loadChats();
});

// 花名册晚到 / 改名后，执事组名与名册顺序跟着变（分组时读 state.partners）。
window.addEventListener("lifediary:roster", () => {
  if (state.directoryChats.length > 0) renderChats();
});

export { RECENTS_LIMIT, attachChatContextMenu, chatArchiveConfirm, chatLabel, closeChatArchiveConfirm, confirmChatArchive, loadChats, openChatArchiveConfirm, recentChatsOrdered, refreshChatsIfChanged, renderChats, startRename };
