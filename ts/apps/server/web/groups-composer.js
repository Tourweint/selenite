/**
 * 群 composer / @picker / 重名候选
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { paintAvatar } from "./avatar.js";
import { createComposerDraftController, groupDraftKey } from "./composer-drafts.js";
import { el } from "./dom.js";
import { groupMemberAvatar, groups, renderGroupPulse, renderGroupSidebar } from "./groups-base.js";
import { appendGroupDayDivider, appendGroupMessageToThread, formatGroupTime, groupDayOf, groupMetaOf, insertGroupMention, renderGroupTimeline } from "./groups-thread.js";
import { request } from "./net.js";
import { popAnimateIn, popAnimateOut } from "./pop-anim.js";
import { toast } from "./ui-atoms.js";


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
  // 离开群会话（去群列表 / 对话 / 任务页）：先把最后几笔落盘。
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
  el.groupSend.disabled = groups.sending || !el.groupInput.value.trim();
  el.groupStop.hidden = !groups.sending;
  el.groupSend.hidden = groups.sending;
  // 发/停的瞬间胶囊要跟上（轮询 5s，别让"正在发言"晚一拍）
  renderGroupPulse();
}

async function sendGroupMessage() {
  const text = el.groupInput.value.trim();
  if (!text || groups.sending || !groups.current) return;
  // 提交时记下群 key：发送期间切群也不会清错别人的草稿。
  const draftKey = groupDraftKey(groups.current.id);
  // 先落盘再清空，并取消待执行的防抖，避免定时器把刚发出的内容写成空串。
  groupDrafts.flush();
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
      body: JSON.stringify({ text }),
    });
    if (response.status === 409) {
      toast("这个群上一轮还在跑，等它说完（或点停止）");
      rollbackLocalMessage(localMessage.id, text, localMessage.groupId);
      return;
    }
    if (response.status === 400) {
      const data = await response.json().catch(() => ({}));
      toast(data.message || "发不出去");
      // 重名歧义：后端把候选（名字 + 领域）带回来，这里给一条可点的长标签提示条
      showGroupAtHint(data.candidates);
      rollbackLocalMessage(localMessage.id, text, localMessage.groupId);
      return;
    }
    if (!response.ok || !response.body) {
      toast(`请求失败：HTTP ${response.status}`);
      rollbackLocalMessage(localMessage.id, text, localMessage.groupId);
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

function rollbackLocalMessage(localId, text, groupId = "") {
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

/* ── @picker（cindy 同款：纯文本 + 发送时服务端重解析）────── */

const groupAt = { open: false, items: [], index: 0, from: -1 };

/* 进出场动画（2026-11-25）：收起跑 140ms 才 hidden=true，这期间 hidden 还是 false，
 * 不能拿它当"开没开"的判据（逻辑态用 groupAt.open + groupAtShown，代际号防旧回调晚到）。 */
let seq = 0;
let groupAtShown = false;

function closeGroupAtPop() {
  groupAt.open = false;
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

function updateGroupAtPop() {
  if (!el.groupInput || !el.groupAtpop || !groups.current) return;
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
    candidates.push({ label: "所有人", insert: "@所有人 " });
  }
  for (const member of groups.current.members) {
    const nameHit = !namePart || member.name.toLowerCase().includes(namePart);
    const domainHit =
      domainPart === undefined || (member.domain || "").toLowerCase().startsWith(domainPart);
    if (!nameHit || !domainHit) continue;
    // 带领域的一律按长标签展示与插入：重名时短名会被后端拒绝，
    // 这里给的是"唯一能写对的形式"，而不是让用户先撞一次 400 再回来改。
    candidates.push(
      member.domain
        ? { label: `${member.name}（${member.domain}）`, insert: `@${member.name}·${member.domain} ` }
        : { label: member.name, insert: `@${member.name} ` },
    );
  }
  if (!candidates.length) {
    closeGroupAtPop();
    return;
  }
  groupAt.open = true;
  groupAt.items = candidates.slice(0, 8);
  groupAt.index = 0;
  groupAt.from = caret - match[2].length - 1;
  el.groupAtpop.replaceChildren(
    ...groupAt.items.map((item, i) => {
      const row = document.createElement("div");
      row.className = `group-at-item${i === groupAt.index ? " current" : ""}`;
      row.setAttribute("role", "option");
      row.textContent = item.label;
      row.addEventListener("mousedown", (mouseEvent) => {
        mouseEvent.preventDefault();
        pickGroupAt(i);
      });
      return row;
    }),
  );
  // 入场（2026-11-25，pop-anim.js）：只在「隐藏 → 显示」那一下播；已经开着时只换候选，
  // 输入每个字符都播一遍会让候选条一直在闪。
  seq += 1; // 让还在跑的关闭回调失效
  if (!groupAtShown) {
    groupAtShown = true;
    el.groupAtpop.hidden = false;
    popAnimateIn(el.groupAtpop);
  }
}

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

export { clearGroupAtHint, closeGroupAtPop, flushGroupDraft, groupAt, handleGroupStreamEvent, pickGroupAt, refreshGroupSidebarQuiet, refreshGroupTimeline, resizeGroupInput, rollbackLocalMessage, saveGroupDraftNow, scrollGroupThread, sendGroupMessage, showGroupAtHint, stopGroupRoundWeb, switchGroupDraft, updateGroupAtPop, updateGroupSendState };
