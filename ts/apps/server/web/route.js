/**
 * 路由与选中态
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { openConversation, startChatLiveWatch, stopChatLiveWatch, stopLiveTurn } from "./chat-open.js";
import { syncChatPlate } from "./chat-plate.js";
import { el } from "./dom.js";
import { legacyTicketOf } from "./execution-view.js";
import { closeFeed, openFeed } from "./feed-page.js";
import { stopGroupPulse } from "./groups-base.js";
import { openGroupsView } from "./groups-list.js";
import { hideHoverTip } from "./hover-tip.js";
import { partnerIdOfConversation } from "./partner-sessions.js";
import { stopMemoryPolling } from "./memory-page.js";
import { closeProjectMenu } from "./project-modal.js";
import { closeRailCardsForRoute, paintRailCurrentPills } from "./rail-card.js";
import { paintCurrentPill } from "./roster-pill.js";
import { INJECT_TABS, SETTINGS_ALIASES, SETTINGS_SECTIONS } from "./settings-base.js";
import { renderSettings } from "./settings-router.js";
import { closeMenu } from "./shell.js";
import { state } from "./state.js";
import { clearTaskPlanCapsule } from "./task-plan-capsule.js";
import { openReview } from "./tasks-review.js";
import { toast } from "./ui-atoms.js";

/* ── 路由 ─────────────────────────────────────────────── */

function currentRoute() {
  const hash = location.hash.replace(/^#/, "");
  if (hash.startsWith("/settings")) return "settings";
  // 搜索独立成页（2026-11-12）：界面上唯一的搜索入口，见 SEARCH 段
  if (hash.startsWith("/search")) return "search";
  // 今日回顾（2026-11-13 批 1）：任务中心的日报视图，与 /tasks 分开一条路由
  if (hash.startsWith("/review")) return "review";
  // 动态（2026-12-17）：个人动态流独立页，#/feed（允许 ?query）
  if (/^\/feed(?:[?#/]|$)/.test(hash)) return "feed";
  if (hash.startsWith("/tasks")) return "tasks";
  // 会话画板（2026-11-17 画板批）：#/map/<会话 id>，只画这一条会话的回合与分支
  if (hash.startsWith("/map/")) return "map";
  // 群组（2026-12-07）：只剩 #/group/<id> 会话视图；#/groups 深链也落这里，
  // 由 openGroupsView 发现没有 id 后用 location.replace 回主对话。
  if (hash === "/groups" || hash.startsWith("/group/")) return "group";
  return "chat";
}

/** #/map/<id> 里的会话 id；不在画板路由时返回空 */
function mapRouteId() {
  const hash = location.hash.replace(/^#/, "");
  const match = /^\/map\/([A-Za-z0-9._-]+)/.exec(hash);
  return match ? decodeURIComponent(match[1]) : "";
}

/* 主视图滚动位置记忆（2026-12-13 第二批）：切走前存、切回时 rAF 恢复。
   只覆盖 chat / review / group / search；设置页不做（分区切换回顶是语义，走单入单出的淡出 → 切换 → 淡入）。 */
const viewScrollTops = new Map();
let appliedViewRoute = null;

function scrollerOfView(route) {
  if (route === "chat") return el.scroll;
  if (route === "review") return el.reviewScroll;
  if (route === "group") return document.getElementById("groups-scroll");
  if (route === "search") return el.searchScroll;
  if (route === "feed") return el.feedScroll;
  return null;
}

function rememberViewScroll(route) {
  const scroller = scrollerOfView(route);
  if (scroller) viewScrollTops.set(route, scroller.scrollTop);
}

function restoreViewScroll(route) {
  const scroller = scrollerOfView(route);
  const saved = viewScrollTops.get(route);
  if (!scroller || saved === undefined) return;
  requestAnimationFrame(() => {
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop = Math.min(saved, max);
  });
}
/** #/group/<id> 里的群 id；不在群会话路由时返回空 */
function groupRouteId() {
  const hash = location.hash.replace(/^#/, "");
  const match = /^\/group\/([A-Za-z0-9-]+)/.exec(hash);
  return match ? match[1] : "";
}

/* ── 选中态：黄色只表示「你在这里」（2026-11-13 选中态批）────
 * 轨道圆圈与展开侧栏的行选中共用一份口径：
 *   普通会话 → 对话；执事专线 → 执事；群会话 → 群组；
 *   总管会话 → 都不亮（用户拍板：选了总管本身就看得出，不再给黄块）；
 *   任务 / 回顾 / 搜索 / 设置没有对应轨道钮，不亮。
 * 之前只判 route === "chat"，而总管会话 / 执事专线也走 chat 路由，
 * 轨道「对话」就一直亮着——用户报的「无论咋着它一直是黄的」就是这里。 */
function currentRailSection() {
  const route = currentRoute();
  if (route === "group") return "groups";
  // 画板是"这条会话的另一个视图"：轨道高亮与对话页同一套口径
  if (route !== "chat" && route !== "map") return "";
  const convId = String(route === "map" ? mapRouteId() : state.conversationId || "");
  if (convId.startsWith("partner-")) return "partners";
  // 种类优先看会话列表里已知的那条（切会话瞬间 state.chatKind 还是上一条的）
  const known = state.chats.find((chat) => chat.conversationId === convId);
  const kind = (known && known.chatKind) || (route === "chat" ? state.chatKind : "") || "";
  if (kind === "chief") return "";
  if (kind === "worker") return "chats";
  // 种类未知（历史还没回读）先不亮，避免总管会话闪一下「对话」
  return "";
}

function syncRailCurrent() {
  const section = currentRailSection();
  el.railChats?.setAttribute("aria-current", String(section === "chats"));
  el.railPartners?.setAttribute("aria-current", String(section === "partners"));
  el.railGroups?.setAttribute("aria-current", String(section === "groups"));
  // 动态（2026-12-17 J-1）：入口在群组之后，与分区头同级；用户口径「也别选中了」，
  // 所以 #/feed 时轨道 rail-feed 也不挂 aria-current / 不亮选中胶囊。
}

/** 正开着的执事专线：canonical / side 都返回真正 partnerId；群成员会话返回 ""（保持现状）。 */
function currentPartnerLineId() {
  const route = currentRoute();
  if (route !== "chat" && route !== "map") return "";
  return partnerIdOfConversation(route === "map" ? mapRouteId() : state.conversationId);
}

/** 展开侧栏的行选中：执事那一行 / 群那一行；会话行由 renderChats 自己管。
 *  收起轨道的执事/群组悬停卡共用同一份行渲染，卡开着时当前标记也要跟着走
 *  （2026-11-26）；绿色选中块由 paintRailCurrentPills 按 aria-current 重新落位。 */
function syncSideRowsCurrent() {
  const partnerId = currentPartnerLineId();
  const groupId = currentRoute() === "group" ? groupRouteId() : "";
  const mark = (scope, selector, dataKey, id) => {
    for (const row of scope?.querySelectorAll(selector) || []) {
      if (id && row.dataset[dataKey] === id) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
    }
  };
  mark(el.partnerRoster, ".roster-row[data-partner-id]", "partnerId", partnerId);
  mark(el.railPartnersMenu, ".roster-row[data-partner-id]", "partnerId", partnerId);
  mark(el.groupList, ".group-row[data-group-id]", "groupId", groupId);
  mark(el.railGroupsMenu, ".group-row[data-group-id]", "groupId", groupId);
  // 动态入口行（2026-12-17 J-1）：与轨道 rail-feed 同口径，刻意不亮选中态（用户口径「也别选中了」）。
  // 展开侧栏与收到的悬停卡：强调底是一块可滑动的选中块，按新 aria-current 落位
  paintCurrentPill(el.partnerRoster);
  paintRailCurrentPills();
}

/** 旧深链 #/tasks?ticket=<id> 里的票号；不在任务路由时返回空 */
function currentTicketId() {
  return legacyTicketOf(location.hash);
}

/**
 * 旧任务中心深链（2026-12-12 P2 拆除任务中心）：
 * - `#/tasks?ticket=<票号>` 有对应会话 → 打开会话（2026-12-15 起不再展开执行抽屉）；
 * - 找不到会话的老票 → 目录 + toast「这条任务没有会话」，不再退回任务详情页；
 * - `#/tasks` 列表 → 目录。列表地址用 replace 离开，不留在返回栈里。
 */
function leaveLegacyTasks(ticketId = "") {
  const conversationId = ticketId ? `task-${ticketId}` : "";
  const known =
    Boolean(conversationId) &&
    (state.directoryChats.some((chat) => chat.conversationId === conversationId) ||
      state.taskChats.some((task) => task.conversationId === conversationId));
  if (known) {
    void openConversation(conversationId);
    return;
  }
  if (ticketId) toast("这条任务没有会话");
  if (location.hash === "#/" || location.hash === "#" || location.hash === "") return;
  location.replace("#/");
}

/** 设置子路由的第一段：#/settings/partners/chief → "partners"；空/未知就是空串。 */
function settingsRoutePart() {
  return location.hash.replace(/^#\/settings\/?/, "").split(/[?#]/)[0].split("/")[0];
}

/** 注入分区（2026-11-21；2026-11-30 加 MCP）：各子路由 → tab。只在调用时读 INJECT_TABS，
    因为 route.js 与 settings-base.js 是循环引用，模块顶层 map 会撞 TDZ（见文件头）。 */
function injectTabOfRoute(part) {
  return INJECT_TABS.find((tab) => tab.route === part)?.id || "";
}

/**
 * 当前落在注入分区的哪个 tab：人设 / 工具 / MCP / 关于我 / 索引 / 技能 / 上下文。
 * 认各页自己的子路由；其余情况落第一个 tab（人设）。
 */
function currentInjectTab() {
  return injectTabOfRoute(settingsRoutePart()) || INJECT_TABS[0].id;
}

/** 设置子页：#/settings/外观 → "appearance"；缺省落「外观」（同 cindy 的 ?tab=） */
function currentSettingsPage() {
  // 二级页也走同一条前缀：#/settings/partners/<id> 仍然算「人设」这个分区（现在归注入），
  // 具体是谁由 currentPartnerProfileId 再从地址里取（2026-11-14 C 版）。
  const part = settingsRoutePart();
  // 旧分区 id 走别名账（2026-11-18 合并后：archive→chats、service/about→connect；
  // 2026-11-21：avatars→inject、executor→agent）。落对原来的去处，别掉回「外观」。
  const alias = SETTINGS_ALIASES[part];
  if (alias) return alias;
  // 2026-11-21：人设 / 工具 / 关于我 / 记忆 / 技能 / 上下文 六条旧子路由都落「注入」分区，
  // 2026-11-30 起 MCP 也走同一条；具体 tab 由 currentInjectTab() 再从同一个 hash 认。
  if (injectTabOfRoute(part)) return "inject";
  return SETTINGS_SECTIONS.some((section) => section.id === part) ? part : "appearance";
}

/**
 * #/settings/partners/<id> 里的执事 id；在列表页或别处时返回空串。
 * 人设二级页（2026-11-14）用它判断「这是详情还是列表」，别处一律空。
 */
function currentPartnerProfileId() {
  const match = /^#\/settings\/partners\/([A-Za-z0-9-]+)/.exec(location.hash);
  return match ? match[1] : "";
}

/**
 * 真实路由切换（go / 浏览器前进后退 / 手改 hash）推进单调世代。
 * 离开再回到同一 hash 也会让旧 open 作废；go() 自己触发的 hashchange
 * 由 selfNavHash 认领，不重复推进（否则 openPartnerChat 自己的 go 会取消自己）。
 */
function noteRouteChange() {
  state.routeGen += 1;
  state.navToken += 1;
}

function go(route, page) {
  let next = "#/";
  if (route === "settings") next = page ? `#/settings/${page}` : "#/settings";
  else if (route === "search") next = "#/search";
  else if (route === "review") next = "#/review";
  else if (route === "feed") next = "#/feed";
  if (location.hash === next) return;
  state.selfNavHash = next;
  noteRouteChange();
  location.hash = next;
}

/* 未保存守卫（2026-11-16）：页面可以注册一个同步判断。
   true = 这次路由切换放行；false = 先别换页，由注册方自己弹「保存 / 不保存 / 取消」。
   放行一次即卸任：页面若仍是自己会重新注册；用户取消时用 replaceState 把地址改回去，
   不触发 hashchange，所以草稿不会被重渲染冲掉。 */
let routeGuard = null;

function setRouteGuard(fn) {
  routeGuard = typeof fn === "function" ? fn : null;
}

/** 此刻有没有页面挂着未保存守卫（有 = 这次切页可能被拦下，别提前做选中态 / 过渡）。 */
function hasRouteGuard() {
  return routeGuard !== null;
}

function applyRoute() {
  if (routeGuard && !routeGuard()) return;
  routeGuard = null;
  closeMenu();
  closeProjectMenu();
  closeRailCardsForRoute();
  hideHoverTip();
  const route = currentRoute();
  // 旧任务中心地址（2026-12-12 P2 拆除）：不进视图切换——有会话直接开会话 + 抽屉，
  // 没有就落目录；#/tasks 列表地址一律回目录。旧链接不 404。
  if (route === "tasks") {
    leaveLegacyTasks(currentTicketId());
    return;
  }
  // 切走前保存当前视图的滚动位置；设置页 / 画板等不在这张表里的路由不存。
  if (appliedViewRoute && appliedViewRoute !== route) rememberViewScroll(appliedViewRoute);
  // 空白任务页草稿（2026-12-08）：**离开对话路由不再清**——去设置 / 回顾再回来
  // 仍是任务页。建单成功 / 切会话 / 明确取消时才清（chat-open.js 的 discardDraftTask）。
  // 刷新续看的轮询只服务对话页：进设置 / 回顾 / 群聊 / 搜索 / 画板就停（2026-12-07 P2）。
  // 会话实时视图（2026-12-10）同一口径：离开对话页不再拉 /messages；回到已画好的
  // 同一条会话时重新挂上（路由切换不会重跑 openChat，线程 DOM 还在）。
  if (route !== "chat") {
    stopLiveTurn();
    stopChatLiveWatch();
    // 离开对话页：目标卡胶囊一并收起（回到同一条会话时下一次 live watch 会重新喂）。
    clearTaskPlanCapsule();
  } else if (state.renderedConv && state.renderedConv === state.conversationId) {
    startChatLiveWatch(state.conversationId);
  }
  // 设置页是独立整页：侧栏不占位，侧栏开关只在设置页之外出现。
  document.documentElement.dataset.route = route;
  el.viewChat.hidden = route !== "chat" && route !== "map";
  el.viewSettings.hidden = route !== "settings";
  el.viewReview.hidden = route !== "review";
  el.viewGroups.hidden = route !== "group";
  el.viewSearch.hidden = route !== "search";
  el.viewFeed.hidden = route !== "feed";
  // 搜索页：进页就把光标放进输入框（从侧栏/设置点进来马上能打字）
  if (route === "search") el.searchInput?.focus();
  // 群会话的轮询只在该路由里跑：离开就停（2026-11-08 批三）
  if (route !== "group") stopGroupPulse();
  // 记忆页整理轮询只在该路由里跑：离开设置页就停（2026-11-13）
  if (route !== "settings") stopMemoryPolling();
  // 动态页（2026-12-17）：只在该路由里进页加载（先画缓存再拉最新）；离开时作废在途结果。
  if (route === "feed") void openFeed();
  else closeFeed();
  el.toggleSidebar.hidden = route === "settings";
  el.openSettings.setAttribute("aria-current", String(route === "settings"));
  // 轨道 / 展开侧栏的「你在这里」（2026-11-13 选中态批）：黄色只表示当前所在；
  // 总管会话刻意不亮任何轨道钮（用户拍板），群会话亮「群组」。
  syncRailCurrent();
  syncSideRowsCurrent();
  // 设置内切分区（左栏 / 注入 tab / 前进后退 / 页内链接）走单入单出：旧页淡出 → 不可见时渲染 → 淡入。
  // 从别的界面进设置不在此列（appliedViewRoute 还不是 settings）：只放进场淡入。
  if (route === "settings") void renderSettings({ swapped: appliedViewRoute === "settings" });
  else if (route === "review") openReview();
  else if (route === "group") void openGroupsView();
  else if (route === "map") {
    // 画板自己管焦点与数据加载（chat-map.js 听 hashchange）；
    // 这里只保证不把光标塞进被盖住的输入框。
  } else if (route === "feed") {
    // 动态页没有输入框；别把焦点塞进已隐藏的对话输入区。
  } else el.input.focus();
  // 会话行的选中态跟着路由走（2026-11-07）：renderChats 里判了 currentRoute()，
  // 但进群组/任务/设置时不一定会重绘列表——离开对话页就在这里把高亮摘掉，
  // 回对话页再按当前会话补回来。不重排 DOM，只改属性。
  if (route !== "chat" && route !== "map") {
    for (const row of el.chats?.querySelectorAll('.chat[aria-current="true"]') || []) {
      row.removeAttribute("aria-current");
    }
  } else {
    const convId = route === "map" ? mapRouteId() : state.conversationId;
    // 画板可能深链到另一条会话：先把不属于当前地址的高亮摘掉，别让旧行留在选中态
    for (const row of el.chats?.querySelectorAll('.chat[aria-current="true"]') || []) {
      if (row.dataset.conv !== convId) row.removeAttribute("aria-current");
    }
    const current = el.chats?.querySelector(`.chat[data-conv="${CSS.escape(convId)}"]`);
    if (current && !current.hasAttribute("aria-current")) current.setAttribute("aria-current", "true");
  }
  // 选中行变了但没重绘列表（进群组 / 任务 / 设置、浏览器后退）：滑行块跟着摘掉 / 补上；
  // 路由切换不播滑行动画（首帧直切）。
  syncChatPlate({ animate: false });
  // 切回主视图时恢复上次位置；内容在不可见时已换好，viewIn 淡入覆盖，不再额外播 FLIP。
  if (appliedViewRoute !== route) restoreViewScroll(route);
  appliedViewRoute = route;
}

export { applyRoute, currentInjectTab, currentPartnerLineId, currentPartnerProfileId, currentRailSection, currentRoute, currentSettingsPage, go, groupRouteId, hasRouteGuard, mapRouteId, noteRouteChange, setRouteGuard, syncRailCurrent, syncSideRowsCurrent };
