/**
 * 群组路由（2026-12-07 删「所有群组」列表页后只剩会话入口）。
 *
 * 2026-11-20 从 groups-topics.js 拆出时还带 #/groups 列表；2026-12-07 按用户口径
 * 删掉列表页，只保留 #/group/:id 会话视图；#/groups 深链重定向回主对话。
 *
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { el } from "./dom.js";
import { groups, initGroups, paintGroupAvatar, renderGroupPulse, startGroupPulse, stopGroupPulse } from "./groups-base.js";
import { closeGroupAtPop, flushGroupDraft, resizeGroupInput, switchGroupDraft, updateGroupSendState } from "./groups-composer.js";
import { renderGroupTimeline } from "./groups-thread.js";
import { request } from "./net.js";
import { groupRouteId } from "./route.js";
import { toast } from "./ui-atoms.js";

/** 群组路由入口：只服务 #/group/:id；#/groups 深链回主对话（列表页已删）。 */
async function openGroupsView() {
  if (groups.available === null) await initGroups();
  closeGroupAtPop();
  const id = groupRouteId();
  if (!id) {
    // 离开群会话：最后一笔草稿落盘（防抖窗口里直接点返回也不能丢）。
    flushGroupDraft();
    stopGroupPulse();
    location.replace("#/");
    return;
  }
  el.groupChat.hidden = false;
  await openGroupChat(id);
}

/** 打开群会话视图：群资料 + 时间线，composer 就绪。 */
async function openGroupChat(groupId) {
  const response = await request(`/api/v1/groups/${encodeURIComponent(groupId)}`, { cache: "no-store" }).catch(() => null);
  if (!response || !response.ok) {
    toast("这个群不存在或已被删除");
    location.hash = "#/";
    return;
  }
  const data = await response.json().catch(() => ({}));
  // 切群上下文：在改 groups.current 之前先落上一群的草稿、再恢复这一群的。
  // 此时 getKey 仍指向旧群；switchTo 内部用 activeKey 落盘，不靠 getKey 猜。
  if (data.group) switchGroupDraft(groupId);
  groups.current = data.group ?? null;
  groups.messages = [];
  groups.streamSender = null;
  groups.streamBubble = null;

  if (!groups.current) {
    toast("这个群不存在或已被删除");
    location.hash = "#/";
    return;
  }
  el.groupsTitleText.textContent = groups.current.name;
  // 会话头群头像（2026-12-07）：自定义图优先，否则成员拼合
  if (el.groupHeadAvatar) {
    el.groupHeadAvatar.hidden = false;
    paintGroupAvatar(el.groupHeadAvatar, groups.current);
  }
  el.groupSettingsBtn.hidden = false;

  el.groupThread.replaceChildren();
  const msgResponse = await request(`/api/v1/groups/${encodeURIComponent(groupId)}/messages?limit=200`, { cache: "no-store" }).catch(() => null);
  if (msgResponse?.ok) {
    const msgData = await msgResponse.json().catch(() => ({}));
    groups.messages = Array.isArray(msgData.messages) ? msgData.messages : [];
    groups.lastSeq = Number(msgData.lastSeq ?? 0);
    renderGroupTimeline();
  }
  // 不再无条件清空：switchGroupDraft 已经恢复/清空了这一群的输入框。
  resizeGroupInput();
  // 状态胶囊（2026-11-08 批三）：先按详情里的轮次状态画一帧，再开轮询
  groups.round = groups.current.round ?? null;
  groups.pending = [];
  updateGroupSendState();
  renderGroupPulse();
  startGroupPulse();
  el.groupInput.focus();
}

export { openGroupChat, openGroupsView };
