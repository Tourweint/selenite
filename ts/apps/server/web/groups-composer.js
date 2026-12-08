/**
 * 群 composer / @picker / 重名候选
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { createAttachmentTray } from "./attachments.js";
import { paintAvatar } from "./avatar.js";
import { createComposerDraftController, groupDraftKey } from "./composer-drafts.js";
import { el } from "./dom.js";
import { groupMemberAvatar, groups, renderGroupPulse, renderGroupSidebar } from "./groups-base.js";
import { appendGroupDayDivider, appendGroupMessageToThread, formatGroupTime, groupDayOf, groupMetaOf, insertGroupMention, isGroupNoReplyLine, renderGroupTimeline } from "./groups-thread.js";
import { request } from "./net.js";
import { popAnimateIn, popAnimateOut } from "./pop-anim.js";
import { state } from "./state.js";
import { closePopover, openPopover, popoverOpen, toast } from "./ui-atoms.js";


/* 群 composer 绝对定位浮在时间线上（2026-12-08 对齐私聊），消息区的底部让位
   吃 --composer-h。私聊那份写在 shell.js 的 el.viewChat 上；群侧独立一份，
   观察器量入口卡高度写进 el.viewGroups，输入框长高 / 附件行出现时不压住最后一条。 */
if (typeof ResizeObserver === "function" && el.groupComposer && el.viewGroups) {
  const measureGroupComposer = () => {
    const height = el.groupComposer.getBoundingClientRect().height;
    if (height) el.viewGroups.style.setProperty("--composer-h", `${Math.round(height)}px`);
  };
  new ResizeObserver(measureGroupComposer).observe(el.groupComposer);
}

/* ── 群 composer：发送（SSE 回合）─────────────────────── */

/**
 * 输入框按内容长高。
 *
 * 2026-11-07 修：原来用 `height:auto` → 读 `scrollHeight`，但 textarea 是
 * `flex:1` 的子项、父级 `.group-composer` 又是 `align-items:flex-end` 的 flex，
 * 量出来的 scrollHeight 会跟随被拉伸后的盒子（实测恒为 max-height 160），
 * 结果明明只有一行也撑成 160px 的大白框。
 * 改成先把 height 归零再量（content 决定 scrollHeight），并给 min-height 兜底。
 */
function resizeGroupInput() {
  if (!el.groupInput) return;
  el.groupInput.style.height = "0px";
  const next = Math.min(Math.max(el.groupInput.scrollHeight, 30), 200);
  el.groupInput.style.height = `${next}px`;
}

/* ── 群草稿（2026-12-06）────────────────────────────────
   按群 id 分键；切群 / 离开群路由 / 关页前把当前文字落盘，回来时恢复。
   restore 后要重算输入框高度和发送按钮可用态（需求：不能破坏现有输入逻辑）。 */
const groupDrafts = createComposerDraftController();
groupDrafts.attach({
  input: el.groupInput,
  getKey: () => groupDraftKey(groups.current?.id),
  onRestore: () => {
    resizeGroupInput();
    updateGroupSendState();
    closeGroupAtPop();
  },
});
window.addEventListener("hashchange", () => {
  // 离开群会话（回对话 / 任务页等）：先把最后几笔落盘。
  if (!location.hash.startsWith("#/group/")) flushGroupDraft();
});

/** 切群：先落上一群的草稿，再恢复这一群的（openGroupChat 在设置 groups.current 前调）。 */
function switchGroupDraft(groupId) {
  groupDrafts.switchTo(groupDraftKey(groupId));
}

/** 立即保存当前群的草稿（@ 插入等程序改值后补一笔，不等防抖）。 */
function saveGroupDraftNow() {
  return groupDrafts.saveNow();
}

/** 离开群视图 / 关页前落盘。 */
function flushGroupDraft() {
  return groupDrafts.flush();
}

/* 群附件托盘（2026-12-07）：与主 composer 同一套渲染/上传，独立一份清单；
   能力关着时加号隐藏、添加入口直接拒绝。 */
const groupTray = createAttachmentTray({
  host: el.groupAttachments,
  fileInput: el.groupFile,
  images: [],
  files: [],
  enabled: () => state.capabilities.groupAttachments !== false,
  fileEnabled: () => state.capabilities.fileAttachments !== false,
  disabledMessage: "群附件已在服务端关闭（GROUP_ATTACHMENTS_ENABLED=false）",
  onChange: () => updateGroupSendState(),
});

/* 一轮的临时态：等待行 / 流式气泡 / 累计正文。start 前先有一行占位，
   任何一条终止路径（start / notice / done / finally）都必须把它收掉。 */
let groupWaitRow = null;

function showGroupWait() {
  clearGroupWait();
  const row = document.createElement("div");
  row.className = "group-wait";
  row.textContent = "等待回复中…";
  el.groupThread.append(row);
  groupWaitRow = row;
  scrollGroupThread();
}

function clearGroupWait() {
  groupWaitRow?.remove();
  groupWaitRow = null;
}

function resetGroupRoundState() {
  clearGroupWait();
  groups.streamText = "";
  groups.streamRoundId = "";
}

function updateGroupSendState() {
  if (!el.groupInput || !el.groupSend) return;
  // 发/停同槽（2026-12-07）：发送中保持可点 = 停止；空闲时有文字或附件才可发。
  const hasContent = Boolean(el.groupInput.value.trim()) || groupTray.count() > 0;
  el.groupSend.disabled = !groups.sending && !hasContent;
  el.groupSend.classList.toggle("streaming", groups.sending);
  el.groupSend.setAttribute("aria-label", groups.sending ? "停止" : "发送");
  // 发/停的瞬间胶囊要跟上（轮询 5s，别让"正在发言"晚一拍）
  renderGroupPulse();
}

/** 待发 tray → 契约里的 GroupAttachment[]（纯附件消息也走这条） */
function groupAttachmentPayload({ images, files }) {
  return [
    ...(images || []).map((image) => ({
      type: "image",
      mimeType: image.mimeType || "image/png",
      data: image.data,
    })),
    ...(files || []).map((file) => ({
      type: "file",
      path: file.path,
      name: file.name,
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
      ...(typeof file.bytes === "number" ? { bytes: file.bytes } : {}),
    })),
  ];
}

async function sendGroupMessage() {
  const text = el.groupInput.value.trim();
  if ((!text && groupTray.count() === 0) || groups.sending || !groups.current) return;
  // 提交时记下群 key：发送期间切群也不会清错别人的草稿。
  const draftKey = groupDraftKey(groups.current.id);
  // 先落盘再清空，并取消待执行的防抖，避免定时器把刚发出的内容写成空串。
  groupDrafts.flush();
  const pending = groupTray.take();
  const attachments = groupAttachmentPayload(pending);
  el.groupInput.value = "";
  resizeGroupInput();
  closeGroupAtPop();
  resetGroupRoundState();

  // 乐观落自己的气泡（主人右对齐）；回读时会以服务端为准再刷一遍
  const localMessage = {
    id: `local-${Date.now()}`,
    groupId: groups.current.id,
    seq: groups.lastSeq + 1,
    kind: "message",
    authorKind: "user",
    authorId: null,
    authorName: "主人",
    content: text,
    ...(attachments.length ? { attachments } : {}),
    at: new Date().toISOString(),
  };
  groups.messages.push(localMessage);
  appendGroupMessageToThread(localMessage);
  groups.lastSeq = localMessage.seq;
  scrollGroupThread();

  groups.sending = true;
  updateGroupSendState();

  try {
    const response = await request(`/api/v1/groups/${encodeURIComponent(groups.current.id)}/chat`, {
      method: "POST",
      body: JSON.stringify({
        ...(text ? { text } : {}),
        ...(attachments.length ? { attachments } : {}),
      }),
    });
    if (response.status === 409) {
      toast("这个群上一轮还在跑，等它说完（或点停止）");
      rollbackLocalMessage(localMessage.id, text, localMessage.groupId, pending);
      return;
    }
    if (response.status === 400) {
      const data = await response.json().catch(() => ({}));
      toast(data.message || "发不出去");
      // 重名歧义：后端把候选（名字 + 领域）带回来，这里给一条可点的长标签提示条
      showGroupAtHint(data.candidates);
      rollbackLocalMessage(localMessage.id, text, localMessage.groupId, pending);
      return;
    }
    if (!response.ok || !response.body) {
      toast(`请求失败：HTTP ${response.status}`);
      rollbackLocalMessage(localMessage.id, text, localMessage.groupId, pending);
      return;
    }

    // 服务端已受理这一轮：发送成功，清这一群的草稿。
    groupDrafts.clearIfMatches(draftKey, text);
    // POST 已被接受、首帧可能还要几秒：先落一行等待，别让线程一片空白
    showGroupWait();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let index;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data:")) continue;
          let event;
          try {
            event = JSON.parse(line.slice(5).trim());
          } catch {
            continue;
          }
          handleGroupStreamEvent(event);
        }
      }
    }
    // 流收尾：以服务端时间线为准对齐一遍（拿到各成员终稿的 seq/at）
    await refreshGroupTimeline();
  } catch {
    toast("连接断了，稍后重试");
  } finally {
    resetGroupRoundState();
    if (groups.streamBubble) trimGroupWork(groups.streamBubble);
    groups.sending = false;
    groups.streamSender = null;
    groups.streamBubble = null;
    updateGroupSendState();
    void refreshGroupSidebarQuiet();
  }
}

function rollbackLocalMessage(localId, text, groupId = "", pending = null) {
  // 发送期间已经切到别的群：当前 messages/thread/输入框都不是这一群的了，
  // 不能回滚到别人身上（草稿仍在旧群 key 里，下次打开旧群会恢复）。
  if (groupId && groups.current?.id !== groupId) return;
  groups.messages = groups.messages.filter((m) => m.id !== localId);
  const bubble = el.groupThread.querySelector(`[data-msg-id="${localId}"]`);
  bubble?.remove();
  // 渲染游标跟着回退：下一条追加仍按真实最后一条判合并/日界
  const last = groups.messages[groups.messages.length - 1];
  groups.lastMeta = last ? groupMetaOf(last) : null;
  el.groupInput.value = text;
  groupTray.restore(pending);
  resizeGroupInput();
  updateGroupSendState();
  // 回滚把原文放回输入框：草稿跟着回到这份原文，别留发送期间新打的那几笔。
  groupDrafts.saveNow();
}

/** 工具步数条：插在名字行与正文之间，点开看每一步；没有工具就不占位。 */
function ensureGroupWork(bubble) {
  if (bubble.workBtn) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "gmsg-work";
  btn.hidden = true;
  const list = document.createElement("div");
  list.className = "gmsg-work-list";
  list.hidden = true;
  btn.addEventListener("click", () => {
    list.hidden = !list.hidden;
  });
  bubble.stack.insertBefore(btn, bubble.body);
  bubble.stack.insertBefore(list, bubble.body);
  bubble.workBtn = btn;
  bubble.workList = list;
  bubble.workItems = [];
}

/** 记一笔到 workLog：流结束后 refreshGroupTimeline 会整屏重画，靠它把步数补回气泡里。 */
function rememberGroupTool(event) {
  const senderId = groups.streamSender?.id;
  if (!groups.streamRoundId || !senderId) return;
  const key = `${groups.streamRoundId}:${senderId}`;
  let items = groups.workLog.get(key);
  if (!items) {
    items = [];
    groups.workLog.set(key, items);
    // 只留最近 100 条回合，避免长开页面一直涨
    if (groups.workLog.size > 100) groups.workLog.delete(groups.workLog.keys().next().value);
  }
  items.push({ name: event.name, label: event.label || event.name });
}

function noteGroupTool(bubble, event) {
  ensureGroupWork(bubble);
  if (event.status === "start") {
    const item = document.createElement("div");
    item.className = "gmsg-work-item";
    item.textContent = event.label || event.name || "工具";
    bubble.workList.append(item);
    bubble.workItems.push({ name: event.name, node: item });
    bubble.workBtn.hidden = false;
    bubble.workBtn.textContent = `工作 ${bubble.workItems.length} 步`;
    rememberGroupTool(event);
  } else if (event.status === "end") {
    // 事件不带步骤 id，按名字认领最早一个未完成项；认不出就算了
    const hit = bubble.workItems.find((item) => item.name === event.name && !item.node.classList.contains("is-done"));
    hit?.node.classList.add("is-done");
  }
}

function trimGroupWork(bubble) {
  if (!bubble?.workBtn || bubble.workItems.length > 0) return;
  bubble.workBtn.remove();
  bubble.workList.remove();
  bubble.workBtn = null;
  bubble.workList = null;
}

/** 流式帧渲染：start 换发言者、delta 追加、notice 落系统行、done 收尾。 */
function handleGroupStreamEvent(event) {
  if (event.type === "start") {
    clearGroupWait();
    // 上一位说完不会单独发 done（done 是回合级）：换人时把上一条气泡就地收尾
    if (groups.streamBubble) {
      groups.streamBubble.root.classList.remove("streaming");
      if (!groups.streamText) groups.streamBubble.body.replaceChildren();
      trimGroupWork(groups.streamBubble);
      groups.streamBubble = null;
    }
    groups.streamSender = event.sender || null;
    groups.streamRoundId = event.id || "";
    groups.streamText = "";
    // 日界与回读同一条规则（2026-11-08 批三）：跨天了先插分割线，实时追加也不漏
    const streamDay = groupDayOf({ at: new Date().toISOString() });
    if (!groups.lastMeta || groups.lastMeta.day !== streamDay) {
      appendGroupDayDivider(streamDay);
      groups.lastMeta = { key: "stream", day: streamDay, at: Date.now() };
    }
    // 开一个正在发言的气泡（同 renderGroupTimeline 的左对齐形态）
    const bubble = document.createElement("div");
    bubble.className = "gmsg them streaming";
    const avatar = document.createElement("span");
    avatar.className = "pt-avatar gmsg-avatar";
    const senderMember = groups.current?.members.find((m) => m.partnerId === event.sender?.id) ?? null;
    paintAvatar(avatar, groupMemberAvatar(senderMember), event.sender?.name || "");
    const stack = document.createElement("div");
    stack.className = "gmsg-stack";
    const head = document.createElement("div");
    head.className = "gmsg-head";
    const who = document.createElement("span");
    who.className = "gmsg-who";
    who.textContent = event.sender?.name || "执事";
    const when = document.createElement("span");
    when.className = "gmsg-at gmsg-live";
    // 正文占位已经写「回答中…」，名字行只说"这位在说"，别同一句话出现两遍
    when.textContent = "正在发言…";
    head.append(who, when);
    const body = document.createElement("div");
    body.className = "gmsg-body";
    // 首帧正文可能晚于 start 几秒：先放占位，第一段 delta 进来时整体替换
    const typing = document.createElement("span");
    typing.className = "gmsg-typing";
    typing.textContent = "回答中…";
    body.append(typing);
    stack.append(head, body);
    bubble.append(avatar, stack);
    el.groupThread.append(bubble);
    groups.streamBubble = { root: bubble, stack, body, when, workBtn: null, workList: null, workItems: [] };
    renderGroupPulse();
    scrollGroupThread();
  } else if (event.type === "delta") {
    if (groups.streamBubble) {
      groups.streamText += event.text || "";
      // textContent 赋值会连占位节点一起换掉，不需要单独清
      groups.streamBubble.body.textContent = groups.streamText;
      scrollGroupThread();
    }
  } else if (event.type === "progress") {
    if (groups.streamBubble) {
      groups.streamBubble.when.textContent = "正在发言…";
    }
  } else if (event.type === "tool") {
    if (groups.streamBubble) noteGroupTool(groups.streamBubble, event);
  } else if (event.type === "notice") {
    clearGroupWait();
    // 「没接话」只隐藏展示（2026-12-07）：其余 notice（跳过 / 停止 / 无人回）照常显示。
    if (isGroupNoReplyLine(event.text)) return;
    const line = document.createElement("div");
    line.className = "group-sys";
    line.textContent = event.text || "";
    el.groupThread.append(line);
    scrollGroupThread();
  } else if (event.type === "done") {
    clearGroupWait();
    if (groups.streamBubble) {
      groups.streamBubble.root.classList.remove("streaming");
      // 全程没出一段正文（NO_REPLY / 被停）：别把「回答中…」留在终稿气泡里
      if (!groups.streamText) groups.streamBubble.body.replaceChildren();
      if (groups.streamBubble.when) groups.streamBubble.when.textContent = formatGroupTime(new Date().toISOString());
      trimGroupWork(groups.streamBubble);
    }
    groups.streamSender = null;
    groups.streamRoundId = "";
    groups.streamBubble = null;
    renderGroupPulse();
  }
}

/** 流结束后以服务端时间线为准（终稿 seq/at/被停的半截话都对上） */
async function refreshGroupTimeline() {
  if (!groups.current) return;
  const response = await request(`/api/v1/groups/${encodeURIComponent(groups.current.id)}/messages?limit=200`, { cache: "no-store" }).catch(() => null);
  if (!response?.ok) return;
  const data = await response.json().catch(() => ({}));
  groups.messages = Array.isArray(data.messages) ? data.messages : [];
  groups.lastSeq = Number(data.lastSeq ?? 0);
  renderGroupTimeline();
}

async function refreshGroupSidebarQuiet() {
  const response = await request("/api/v1/groups", { cache: "no-store" }).catch(() => null);
  if (!response?.ok) return;
  const data = await response.json().catch(() => ({}));
  groups.list = Array.isArray(data.groups) ? data.groups : groups.list;
  renderGroupSidebar();
}

/** 时间线自己滚（2026-11-07 修）：原来滚的是外层 #groups-scroll，
 *  但群会话态是 `height:100%` 的 flex 列，外层根本不溢出——滚动量全落空，
 *  新消息来了不跟随。 */
function scrollGroupThread() {
  const thread = el.groupThread;
  if (thread) thread.scrollTop = thread.scrollHeight;
}

async function stopGroupRoundWeb() {
  if (!groups.current) return;
  await request(`/api/v1/groups/${encodeURIComponent(groups.current.id)}/stop`, { method: "POST" }).catch(() => undefined);
}

/* ── 群加号菜单（2026-12-07；2026-12-08 @ 点名收进加号）────────────
   固定两项：@ 点名、添加图片或文件。附件能力关着时只隐藏文件项——@ 点名只改
   输入框文本，不依赖附件能力，菜单本身不能整个拦住。 */
const GROUP_PLUS_FILE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>';
const GROUP_PLUS_AT_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/></svg>';

function groupPlusItem(icon, label, onClick) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "plus-item";
  item.setAttribute("role", "menuitem");
  item.innerHTML = `${icon}<span></span>`;
  item.querySelector("span").textContent = label;
  item.addEventListener("click", onClick);
  return item;
}

function closeGroupPlusMenu() {
  if (el.groupPlusMenu) closePopover(el.groupPlusMenu, el.groupAdd);
}

function renderGroupPlusMenu() {
  const menu = el.groupPlusMenu;
  if (!menu) return;
  menu.replaceChildren();
  menu.append(
    groupPlusItem(GROUP_PLUS_AT_ICON, "@ 点名", () => {
      closeGroupPlusMenu();
      insertGroupAtAndOpen();
    }),
  );
  if (state.capabilities.groupAttachments !== false) {
    menu.append(
      groupPlusItem(GROUP_PLUS_FILE_ICON, "添加图片或文件", () => {
        closeGroupPlusMenu();
        void groupTray.pickFiles();
      }),
    );
  }
}

function toggleGroupPlusMenu() {
  if (!el.groupPlusMenu || !el.groupAdd) return;
  if (popoverOpen(el.groupPlusMenu)) {
    closeGroupPlusMenu();
    return;
  }
  renderGroupPlusMenu();
  openPopover(el.groupPlusMenu, el.groupAdd);
}

el.groupAdd?.addEventListener("click", toggleGroupPlusMenu);
el.groupFile?.addEventListener("change", () => {
  const files = el.groupFile.files ? [...el.groupFile.files] : [];
  el.groupFile.value = "";
  void groupTray.addBrowserFiles(files);
});
document.addEventListener("click", (event) => {
  if (!event.target.closest("#group-add") && !event.target.closest("#group-plus-menu")) {
    closeGroupPlusMenu();
  }
});

/* ── @picker（cindy 同款：纯文本 + 发送时服务端重解析）────── */

const groupAt = { open: false, items: [], index: 0, from: -1 };

/* 进出场动画（2026-11-25）：收起跑 140ms 才 hidden=true，这期间 hidden 还是 false，
 * 不能拿它当"开没开"的判据（逻辑态用 groupAt.open + groupAtShown，代际号防旧回调晚到）。 */
let seq = 0;
let groupAtShown = false;
/* 候选瞬时为空（2026-12-08）：不立刻关，保留空态 140ms，下一次匹配取消关闭。
 * 输入法拼写期间（compositionstart→end）不按拼音过滤、不关闭，结束后补跑一次。 */
let groupAtCloseTimer = 0;
let groupAtComposing = false;
const GROUP_AT_CLOSE_MS = 140;
const GROUP_AT_ALL_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>';

function cancelGroupAtClose() {
  if (!groupAtCloseTimer) return;
  clearTimeout(groupAtCloseTimer);
  groupAtCloseTimer = 0;
}

function scheduleGroupAtClose() {
  cancelGroupAtClose();
  groupAtCloseTimer = setTimeout(() => {
    groupAtCloseTimer = 0;
    closeGroupAtPop();
  }, GROUP_AT_CLOSE_MS);
}

function closeGroupAtPop() {
  cancelGroupAtClose();
  groupAt.open = false;
  el.groupInput?.removeAttribute("aria-activedescendant");
  const node = el.groupAtpop;
  // 已经关着、或收起动画正在跑：别起第二遍（每次按键都会进 updateGroupAtPop，重启动画会一直关不掉）
  if (!node || node.hidden || !groupAtShown) return;
  groupAtShown = false;
  const mine = ++seq;
  popAnimateOut(node).then(() => {
    if (mine !== seq) return; // 已被重新打开，别藏
    node.hidden = true;
  });
}

/** 画候选（A 版紧凑列表）：所有人首行 + 分隔线，成员行 = 头像 + 名字 + 领域。 */
function renderGroupAtRows() {
  const pop = el.groupAtpop;
  if (!pop) return;
  const scroll = document.createElement("div");
  scroll.className = "group-at-scroll";
  if (!groupAt.items.length) {
    const empty = document.createElement("div");
    empty.className = "group-at-empty";
    empty.textContent = "没有匹配的成员";
    scroll.append(empty);
    pop.replaceChildren(scroll);
    el.groupInput?.removeAttribute("aria-activedescendant");
    return;
  }
  const nodes = [];
  groupAt.items.forEach((item, i) => {
    const row = document.createElement("div");
    row.className = `group-at-item${i === groupAt.index ? " current" : ""}`;
    row.id = `group-at-opt-${i}`;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(i === groupAt.index));
    if (item.all) {
      const icon = document.createElement("span");
      icon.className = "group-at-all-ico";
      icon.setAttribute("aria-hidden", "true");
      icon.innerHTML = GROUP_AT_ALL_ICON;
      row.append(icon);
    } else {
      const avatar = document.createElement("span");
      avatar.className = "pt-avatar group-at-avatar";
      avatar.setAttribute("aria-hidden", "true");
      paintAvatar(avatar, groupMemberAvatar(item.member), item.label);
      row.append(avatar);
    }
    const name = document.createElement("span");
    name.className = "group-at-name";
    name.textContent = item.label;
    row.append(name);
    const tagText = item.all ? "全员" : item.domain;
    if (tagText) {
      const tag = document.createElement("span");
      tag.className = "group-at-tag";
      tag.textContent = tagText;
      row.append(tag);
    }
    row.addEventListener("mousedown", (mouseEvent) => {
      mouseEvent.preventDefault();
      pickGroupAt(i);
    });
    nodes.push(row);
    if (item.all && i === 0 && groupAt.items.length > 1) {
      const divider = document.createElement("div");
      divider.className = "group-at-divider";
      divider.setAttribute("role", "separator");
      nodes.push(divider);
    }
  });
  scroll.append(...nodes);
  pop.replaceChildren(scroll);
  el.groupInput?.setAttribute("aria-activedescendant", `group-at-opt-${groupAt.index}`);
}

/** 键盘上下只切当前项（2026-12-08）：不重跑筛选，index 不会被 updateGroupAtPop 归零。 */
function moveGroupAt(delta) {
  if (!groupAt.open || !groupAt.items.length) return;
  groupAt.index = (groupAt.index + delta + groupAt.items.length) % groupAt.items.length;
  const rows = el.groupAtpop?.querySelectorAll(".group-at-item") ?? [];
  rows.forEach((row, i) => {
    const current = i === groupAt.index;
    row.classList.toggle("current", current);
    row.setAttribute("aria-selected", String(current));
    if (current) row.scrollIntoView({ block: "nearest" });
  });
  if (rows.length) el.groupInput?.setAttribute("aria-activedescendant", `group-at-opt-${groupAt.index}`);
}

function updateGroupAtPop() {
  if (!el.groupInput || !el.groupAtpop || !groups.current) return;
  // 输入法拼写中：候选不跟着拼音串变，也不关闭；compositionend 会补跑一次
  if (groupAtComposing) return;
  const caret = el.groupInput.selectionStart ?? el.groupInput.value.length;
  const before = el.groupInput.value.slice(0, caret);
  const match = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!match) {
    closeGroupAtPop();
    return;
  }
  const typed = match[2].toLowerCase();
  // 长标签输入中（`@名字·域`）：前半段匹配名字、后半段匹配领域（2026-11-08 批三）
  const [namePart = "", domainPart] = typed.split("·");
  const candidates = [];
  if (domainPart === undefined && (!typed || "所有人".startsWith(typed))) {
    candidates.push({ label: "所有人", insert: "@所有人 ", all: true });
  }
  for (const member of groups.current.members) {
    const nameHit = !namePart || member.name.toLowerCase().includes(namePart);
    const domainHit =
      domainPart === undefined || (member.domain || "").toLowerCase().startsWith(domainPart);
    if (!nameHit || !domainHit) continue;
    // 带领域的一律按长标签插入：重名时短名会被后端拒绝，
    // 这里给的是"唯一能写对的形式"，而不是让用户先撞一次 400 再回来改。
    candidates.push({
      label: member.name,
      insert: member.domain ? `@${member.name}·${member.domain} ` : `@${member.name} `,
      domain: member.domain || "",
      member,
    });
  }
  if (!candidates.length) {
    cancelGroupAtClose();
    groupAt.items = [];
    groupAt.index = 0;
    // 已经开着就保留面板显示空态，140ms 内没有新匹配再关；还没开就根本不弹
    if (groupAtShown) {
      renderGroupAtRows();
      scheduleGroupAtClose();
    } else {
      closeGroupAtPop();
    }
    return;
  }
  cancelGroupAtClose();
  const wasOpen = groupAt.open;
  groupAt.open = true;
  groupAt.items = candidates.slice(0, 8);
  // 不再无条件归零（上下键会走 moveGroupAt）：重开归零，已开着只裁剪到合法范围
  groupAt.index = wasOpen ? Math.min(Math.max(groupAt.index, 0), groupAt.items.length - 1) : 0;
  groupAt.from = caret - match[2].length - 1;
  renderGroupAtRows();
  // 入场（2026-11-25，pop-anim.js）：只在「隐藏 → 显示」那一下播；已经开着时只换候选，
  // 输入每个字符都播一遍会让候选条一直在闪。
  seq += 1; // 让还在跑的关闭回调失效
  if (!groupAtShown) {
    groupAtShown = true;
    el.groupAtpop.hidden = false;
    popAnimateIn(el.groupAtpop);
  }
}

/** 加号菜单「@ 点名」：把 @ 打到光标处并弹候选；光标前不是行首/空白时先补空格。 */
function insertGroupAtAndOpen() {
  if (!el.groupInput) return;
  const value = el.groupInput.value;
  const caret = el.groupInput.selectionStart ?? value.length;
  const before = value.slice(0, caret);
  const after = value.slice(caret);
  if (!/(^|\s)@([^\s@]*)$/.test(before)) {
    if (/@$/.test(before) && before.length > 1 && !/\s@$/.test(before)) {
      // 光标前已是贴字的「你好@」：空格补在 @ 前，不重复插第二个 @
      el.groupInput.value = `${before.slice(0, -1)} @${after}`;
      el.groupInput.setSelectionRange(caret + 1, caret + 1);
    } else {
      const pad = before && !/\s$/.test(before) ? " " : "";
      el.groupInput.value = `${before}${pad}@${after}`;
      const next = caret + pad.length + 1;
      el.groupInput.setSelectionRange(next, next);
    }
  }
  el.groupInput.focus();
  updateGroupAtPop();
}

// 输入法守卫：拼写期间 input 事件不驱动候选；结束后按最终文本补跑一次
el.groupInput?.addEventListener("compositionstart", () => {
  groupAtComposing = true;
});
el.groupInput?.addEventListener("compositionend", () => {
  groupAtComposing = false;
  updateGroupAtPop();
});

// 点外关闭（2026-12-08）：输入框 / 加号 / 菜单 / 候选自身之外都收起；Esc 仍在 keydown 里
document.addEventListener("click", (event) => {
  if (!groupAt.open && !groupAtShown) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (
    target.closest("#group-atpop") ||
    target.closest("#group-input") ||
    target.closest("#group-add") ||
    target.closest("#group-plus-menu")
  ) {
    return;
  }
  closeGroupAtPop();
});

function pickGroupAt(index) {
  const item = groupAt.items[index];
  if (!item || !el.groupInput) {
    closeGroupAtPop();
    return;
  }
  const value = el.groupInput.value;
  el.groupInput.value = value.slice(0, groupAt.from) + item.insert + value.slice(el.groupInput.selectionStart ?? value.length);
  const caret = groupAt.from + item.insert.length;
  el.groupInput.setSelectionRange(caret, caret);
  closeGroupAtPop();
  resizeGroupInput();
  updateGroupSendState();
  groupDrafts.saveNow();
  el.groupInput.focus();
}

/* ── 重名 400 的候选条（2026-11-08 批三）───────────────────
 * 后端仍然拒绝不猜：重名短名 400，但把候选（名字 + 领域）随载荷带回来。
 * 这里把候选画成一条可点的提示：点一下插入唯一长标签 @名字·领域，用户改一个字就能发。
 * 不给后端加"猜一个人"的余地，也不让用户自己去记领域。 */

function clearGroupAtHint() {
  if (!el.groupAtHint) return;
  el.groupAtHint.replaceChildren();
  el.groupAtHint.hidden = true;
}

function showGroupAtHint(candidates) {
  if (!el.groupAtHint) return;
  const list = (Array.isArray(candidates) ? candidates : []).filter((item) => item && item.name);
  if (!list.length) {
    clearGroupAtHint();
    return;
  }
  el.groupAtHint.replaceChildren();
  const label = document.createElement("span");
  label.className = "group-at-hint-label";
  label.textContent = "重名了，改用长标签点名：";
  el.groupAtHint.append(label);
  for (const item of list) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "group-at-hint-chip";
    chip.textContent = item.domain ? `${item.name}（${item.domain}）` : item.name;
    chip.title = item.domain ? `插入 @${item.name}·${item.domain}` : `插入 @${item.name}`;
    chip.addEventListener("click", () => insertGroupMention(item));
    el.groupAtHint.append(chip);
  }
  el.groupAtHint.hidden = false;
}

export { clearGroupAtHint, closeGroupAtPop, flushGroupDraft, groupAt, handleGroupStreamEvent, moveGroupAt, pickGroupAt, refreshGroupSidebarQuiet, refreshGroupTimeline, resizeGroupInput, rollbackLocalMessage, saveGroupDraftNow, scrollGroupThread, sendGroupMessage, showGroupAtHint, stopGroupRoundWeb, switchGroupDraft, updateGroupAtPop, updateGroupSendState };
