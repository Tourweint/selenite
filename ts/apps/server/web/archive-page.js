/**
 * 归档页
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { openDeleteChatModal } from "./archive-delete.js";
import { chatLabel, loadChats } from "./chats-list.js";
import { chevSvg } from "./icons.js";
import { attr, esc } from "./markdown.js";
import { request } from "./net.js";
import { projectCardMarkup, wireProjectActions } from "./settings-projects.js";
import { flagOn } from "./surfaces.js";
import { toast } from "./ui-atoms.js";


/* ── 归档页（2026-11-12 归档模块；2026-11-13 对齐 ZCode 重做）────
   两类软对象：已归档的会话 / 已归档的项目目录。
   会话卡按归属分组折叠（2026-12-13：总管 / 各执事 / 普通会话 / 任务专线 / 其他，
   不再按项目分组），顶部 标题搜索 + 排序 + 归属筛选 叠加生效
   （2026-12-14：项目筛选改成归属筛选，跟分组口径一致），
   每组展开首屏 50 条递增；行内 恢复 / 永久删除，组头 全部取消归档。
   页级「全部恢复」退役（组级恢复取代之）；POST /chats/restore 端点保留不删（方案 §1）。
   数据并行取三份：GET /agent/chats/archived?limit=200（服务端按 chat-meta 反查，
   不受活跃列表截断）、GET /projects?includeArchived=1（前端过滤 archived）、
   GET /partners（执事 id → 名字；失败不影响归档列表，名字缺失回退 id）。 */
const ARCHIVE_PAGE_SIZE = 50;
const archiveView = {
  chats: [],
  projects: [],
  total: 0,
  seq: 0,
  sort: "archived", // archived = 归档时间倒序（默认）| last = 最后活跃倒序
  owner: "", // 归属筛选：空 = 全部；值为归属组 key（own:chief / own:<partnerId> / own:worker / …）
  partnerOrder: [], // 花名册顺序（GET /partners 的返回顺序）
  partnerNames: new Map(), // partnerId → 执事名（缺失时组标签回退 partnerId）
  open: new Set(), // 展开的分组 key（默认全折叠）
  shown: new Map(), // 分组 key → 已显示条数（递增切片）
};

/** 归档页的时间：YYYY-MM-DD HH:mm；无效 / 缺省返回空串。 */
function archiveTimeText(at) {
  const value = Number(at);
  if (!Number.isFinite(value) || value <= 0) return "";
  const date = new Date(value);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mi = String(date.getMinutes()).padStart(2, "0");
  return `${date.getFullYear()}-${mm}-${dd} ${hh}:${mi}`;
}

/* 归属组的固定 key（除执事组外）：顺序也按这个固定档位，不随数据跳动。 */
const ARCHIVE_GROUP_CHIEF = "own:chief";
const ARCHIVE_GROUP_WORKER = "own:worker";
const ARCHIVE_GROUP_TASK = "own:task";
const ARCHIVE_GROUP_OTHER = "own:other";

/** 单条归档会话的归属组（纯函数）。
 *  有 partnerId 且不是 chief → 该执事组；partner-chief / chief 会话 → 总管；
 *  无 partnerId 的普通会话 → 普通会话；任务专线 → 任务专线；其余 → 其他。
 *  partnerName 由调用方从花名册传入，缺失时标签回退 partnerId。 */
function archiveGroupOf(chat, partnerName = "") {
  const partnerId = String(chat?.partnerId || "").trim();
  if (partnerId && partnerId !== "chief") {
    return {
      key: `own:${partnerId}`,
      label: String(partnerName || "").trim() || partnerId,
      partnerId,
    };
  }
  if (partnerId === "chief" || chat?.chatKind === "chief") {
    return { key: ARCHIVE_GROUP_CHIEF, label: "总管" };
  }
  if (chat?.chatKind === "worker") return { key: ARCHIVE_GROUP_WORKER, label: "普通会话" };
  if (chat?.chatKind === "task") return { key: ARCHIVE_GROUP_TASK, label: "任务专线" };
  return { key: ARCHIVE_GROUP_OTHER, label: "其他" };
}

/** 排序键：按当前下拉取归档时间或最后活跃；都缺时排最后。
 *  sort 显式传入时纯函数（单测用）；省略时读当前下拉。 */
function archiveSortAt(chat, sort = archiveView.sort) {
  const primary = Number(sort === "last" ? chat.lastAt : chat.archivedAt);
  if (Number.isFinite(primary) && primary > 0) return primary;
  const fallback = Number(sort === "last" ? chat.archivedAt : chat.lastAt);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
}

/** 组序固定档位：总管 0 → 执事 1 → 普通会话 2 → 任务专线 3 → 其他 4。 */
function archiveGroupRank(group) {
  if (group.partnerId) return 1;
  if (group.key === ARCHIVE_GROUP_CHIEF) return 0;
  if (group.key === ARCHIVE_GROUP_WORKER) return 2;
  if (group.key === ARCHIVE_GROUP_TASK) return 3;
  return 4;
}

/** 纯函数：把已过滤的归档会话按归属分组并排序。
 *  options.partnerNameOf(partnerId) → 名字；options.partnerOrder = 花名册 id 顺序；
 *  options.sort = "archived" | "last"。组内按排序键倒序；组间固定档位，
 *  执事之间按花名册顺序，花名册没有的排在已知执事之后并按 label 排。 */
function groupArchiveChats(chats, options = {}) {
  const partnerNameOf = options.partnerNameOf || (() => "");
  const partnerOrder = Array.isArray(options.partnerOrder) ? options.partnerOrder : [];
  const partnerRank = new Map(partnerOrder.map((id, index) => [String(id), index]));
  const sort = options.sort === "last" ? "last" : "archived";
  const groups = new Map();
  for (const chat of Array.isArray(chats) ? chats : []) {
    const group = archiveGroupOf(chat, partnerNameOf(chat?.partnerId));
    if (!groups.has(group.key)) groups.set(group.key, { ...group, chats: [] });
    groups.get(group.key).chats.push(chat);
  }
  const list = [...groups.values()];
  for (const group of list) {
    group.chats.sort((a, b) => archiveSortAt(b, sort) - archiveSortAt(a, sort));
  }
  list.sort((a, b) => {
    const byRank = archiveGroupRank(a) - archiveGroupRank(b);
    if (byRank) return byRank;
    if (a.partnerId && b.partnerId) {
      const aIndex = partnerRank.get(a.partnerId);
      const bIndex = partnerRank.get(b.partnerId);
      const aKnown = aIndex !== undefined;
      const bKnown = bIndex !== undefined;
      if (aKnown !== bKnown) return aKnown ? -1 : 1;
      if (aKnown && bKnown && aIndex !== bIndex) return aIndex - bIndex;
    }
    return a.label.localeCompare(b.label, "zh") || a.key.localeCompare(b.key);
  });
  return list;
}

/** 归属下拉：只列数据里真实出现的归属组（顺序与分组一致：总管 → 各执事 → 普通会话 →
 *  任务专线 → 其他），标签取 `archiveGroupOf` 的组名（执事用花名册名字）。
 *  数据刷新后重建，尽量保留原选中项（那一组没了就回到「全部归属」）。 */
function syncArchiveOwnerOptions() {
  const select = document.getElementById("archive-owner");
  if (!select) return;
  const groups = groupArchiveChats(archiveView.chats, {
    partnerNameOf: (partnerId) => archiveView.partnerNames.get(String(partnerId || "")) || "",
    partnerOrder: archiveView.partnerOrder,
    sort: archiveView.sort,
  });
  const keys = groups.map((group) => group.key);
  if (!keys.includes(archiveView.owner)) archiveView.owner = "";
  select.replaceChildren(
    new Option("全部归属", ""),
    ...groups.map((group) => new Option(group.label, group.key)),
  );
  select.value = archiveView.owner;
}

async function loadArchivePage() {
  const seq = ++archiveView.seq;
  try {
    const [chatsResponse, projectsResponse, partnersResponse] = await Promise.all([
      request("/api/v1/agent/chats/archived?limit=200", { cache: "no-store" }),
      request("/api/v1/projects?includeArchived=1", { cache: "no-store" }),
      // 执事名只是展示增强：失败 / 403 都不影响归档列表渲染（名字回退 partnerId）
      request("/api/v1/partners", { cache: "no-store" }).catch(() => null),
    ]);
    if (!chatsResponse.ok || !projectsResponse.ok) {
      const bad = !chatsResponse.ok
        ? `会话归档清单 HTTP ${chatsResponse.status}`
        : `项目清单 HTTP ${projectsResponse.status}`;
      throw new Error(bad);
    }
    const chatsData = await chatsResponse.json().catch(() => ({}));
    const projectsData = await projectsResponse.json().catch(() => ({}));
    const partnersData = partnersResponse?.ok
      ? await partnersResponse.json().catch(() => ({}))
      : {};
    if (seq !== archiveView.seq) return;
    archiveView.chats = Array.isArray(chatsData.chats) ? chatsData.chats : [];
    // total 可能大于本页 200 条：标题上的数量以服务端 total 为准
    const total = Number(chatsData.total);
    archiveView.total = Number.isFinite(total)
      ? Math.max(total, archiveView.chats.length)
      : archiveView.chats.length;
    archiveView.projects = (Array.isArray(projectsData.projects) ? projectsData.projects : []).filter(
      (project) => project && project.archived,
    );
    // 花名册顺序 = 接口返回顺序；停用 / 归档执事也在列表里（接口不按 status 过滤），
    // 归档会话照样能显示名字。缺 id 的脏行跳过。
    const partners = Array.isArray(partnersData.partners) ? partnersData.partners : [];
    archiveView.partnerOrder = partners
      .map((partner) => String(partner?.id || "").trim())
      .filter(Boolean);
    archiveView.partnerNames = new Map(
      partners
        .filter((partner) => partner && String(partner.id || "").trim())
        .map((partner) => [String(partner.id).trim(), String(partner.name || "").trim()]),
    );
    syncArchiveOwnerOptions();
    renderArchiveChats();
    renderArchiveProjects();
  } catch (error) {
    if (seq !== archiveView.seq) return;
    if (error.message === "forbidden") return;
    renderArchiveLoadError(`读取归档失败：${error.message}`);
  }
}

/** 归档会话卡的当前分组视图：搜索 + 归属筛选叠加生效，组内按排序键倒序，
 *  组间按归属固定顺序（总管 → 各执事 → 普通会话 → 任务专线 → 其他）。
 *  返回 { list, query, owner }：筛选状态以下拉/输入框现值为准并同步进 archiveView
 *  （缓存只留给选项重建与组级恢复取数用），调用方据此渲染，避免新旧值错位。 */
function computeArchiveGroups() {
  const query = String(document.getElementById("archive-filter")?.value || "").trim();
  const needle = query.toLowerCase();
  // 排序与归属下拉都以下拉现值为准（change/input 后才重渲，缓存只留给选项重建用）
  const ownerSelect = document.getElementById("archive-owner");
  if (ownerSelect) archiveView.owner = ownerSelect.value;
  const owner = archiveView.owner;
  const sortSelect = document.getElementById("archive-sort");
  if (sortSelect) archiveView.sort = sortSelect.value === "last" ? "last" : "archived";
  const chats = archiveView.chats.filter((chat) => {
    if (
      owner &&
      archiveGroupOf(chat, archiveView.partnerNames.get(String(chat.partnerId || "")) || "").key !== owner
    ) {
      return false;
    }
    if (needle && !`${chat.title || ""} ${chat.firstText || ""}`.toLowerCase().includes(needle)) {
      return false;
    }
    return true;
  });
  const list = groupArchiveChats(chats, {
    partnerNameOf: (partnerId) => archiveView.partnerNames.get(String(partnerId || "")) || "",
    partnerOrder: archiveView.partnerOrder,
    sort: archiveView.sort,
  });
  return { list, query, owner };
}

/** 菜单徽标与 pane 头计数同源：菜单只显示总数，pane 头仍按现有口径显示「筛出 N / 总数」。 */
function paintArchiveChatCount(countEl, filteredCount) {
  const totalText = String(archiveView.total);
  // 2026-12-10：归档页签「已归档的会话」徽标；与 pane 头来自同一份 archiveView.total。
  const menuCount = document.getElementById("archive-chat-menu-count");
  if (menuCount) menuCount.textContent = totalText;
  if (countEl) {
    countEl.textContent = filteredCount === null ? totalText : `筛出 ${filteredCount} / ${totalText}`;
  }
}

function renderArchiveChats() {
  const box = document.getElementById("archive-chat-list");
  if (!box) return;
  const countEl = document.getElementById("archive-chat-count");
  const { list, query, owner } = computeArchiveGroups();
  const filtered = Boolean(query || owner);
  paintArchiveChatCount(
    countEl,
    filtered ? list.reduce((sum, group) => sum + group.chats.length, 0) : null,
  );
  if (!archiveView.chats.length) {
    // 空态只说"没有"，操作指引收进标题悬停（界面文案密度口径：解释别常驻）
    box.innerHTML = `<div class="archive-empty" title="在会话列表里点归档图标，就会出现在这里">还没有归档的会话</div>`;
    return;
  }
  if (!list.length) {
    box.innerHTML = `<div class="archive-empty">${
      query ? `没有匹配「${esc(query)}」的归档会话` : "这个归属下没有已归档的会话"
    }</div>`;
    return;
  }
  box.innerHTML = list.map(archiveGroupMarkup).join("");
  wireArchiveChatList(box);
}

/** 组体内容：只在展开时生成；收起动画结束后清掉（折叠态不生成行）。 */
function archiveGroupBodyMarkup(group) {
  const shownCount = archiveView.shown.get(group.key) ?? ARCHIVE_PAGE_SIZE;
  const visible = group.chats.slice(0, Math.max(ARCHIVE_PAGE_SIZE, shownCount));
  const hidden = group.chats.length - visible.length;
  return `<div class="archive-group-card">
    ${visible.map(archiveChatRowMarkup).join("")}
    ${hidden > 0 ? `<button class="ghost archive-more" type="button" data-group-more="${attr(group.key)}">显示更多（还有 ${hidden} 条）</button>` : ""}
  </div>`;
}

/** 组头 + 可开合的组体。
 *  开合结构照抄 style-02 的 .chat-folder-fold：轨道层只管 grid-template-rows 0fr/1fr，
 *  clip 层（.archive-group-body）min-height:0 + overflow:hidden 负责裁切；
 *  整表重绘时按 archiveView.open 直接给出终态（新 DOM 不播动画），
 *  单组点开/收起只切当前节点（见 toggleArchiveGroup）。 */
function archiveGroupMarkup(group) {
  const open = archiveView.open.has(group.key);
  return `<div class="archive-group${open ? "" : " is-closed"}" data-group-key="${attr(group.key)}">
    <div class="archive-group-head">
      <button class="archive-group-toggle" type="button" aria-expanded="${open}"
              data-group-toggle="${attr(group.key)}">
        <svg class="archive-group-folder" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>
        <span class="archive-group-title" title="${attr(group.label)}">${esc(group.label)}</span>
        <span class="archive-group-count">${group.chats.length}</span>
        ${chevSvg("archive-group-caret chev")}
      </button>
      <button class="archive-group-restore" type="button" data-group-restore="${attr(group.key)}"
              title="全部取消归档" aria-label="把这组会话全部恢复到列表">${ARCHIVE_ICON_UNDO}</button>
    </div>
    <div class="archive-group-fold">
      <div class="archive-group-body">${
        open ? `<div class="archive-group-inner">${archiveGroupBodyMarkup(group)}</div>` : ""
      }</div>
    </div>
  </div>`;
}

/* 行尾两枚图标（Lucide undo-2 / trash-2）：archive=收起可恢复、trash-2=不可恢复，
   两枚并排时删除用警示色但尺寸同排（删除是高危动作，hover 才显文字）。 */
const ARCHIVE_ICON_UNDO =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>';
const ARCHIVE_ICON_TRASH =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>';

function archiveChatRowMarkup(chat) {
  const id = attr(chat.conversationId);
  const title = chatLabel(chat);
  const turns = Number(chat.turns) || 0;
  const lastAt = archiveTimeText(chat.lastAt);
  // archivedAt 是归档清单保证的字段；旧数据没有时退回最后一句时间
  const archivedAt = archiveTimeText(chat.archivedAt) || lastAt;
  // 行里的时间跟排序键一致：按归档时间排就显归档时间，按最后活跃排就显最后活跃
  const stamp = archiveView.sort === "last" ? lastAt : archivedAt;
  const stampLabel = archiveView.sort === "last" ? "最后活跃" : "归档于";
  // 组头现在是归属名（总管 / 执事 / 普通会话…），项目名不再与组头重复，行内补回；
  // 群成员会话标「群聊」（sessionRole=group 的 canonical 属于某个执事）。
  const projectName = String(chat.projectName || "").trim();
  const meta = [
    turns ? `${turns} 轮` : "",
    stamp ? `${stampLabel} ${stamp}` : "",
    projectName,
    chat.sessionRole === "group" ? "群聊" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  // 永久删除（2026-11-25）：CHAT_HARD_DELETE 关着时不渲染这颗垃圾桶；恢复按钮不受影响——回去的路必须留。
  const deleteButton = flagOn("CHAT_HARD_DELETE")
    ? `<button class="archive-act is-danger" type="button" data-archive-delete="${id}"
              title="永久删除（不可恢复）" aria-label="永久删除会话">${ARCHIVE_ICON_TRASH}</button>`
    : "";
  return `<div class="archive-row">
    <div class="archive-row-main">
      <div class="archive-row-title" title="${attr(title)}">${esc(title)}</div>
      <div class="archive-row-meta">${esc(meta)}</div>
    </div>
    <div class="archive-row-actions">
      ${deleteButton}
      <button class="btn-primary is-quiet" type="button" data-archive-restore="${id}"
              title="恢复到列表">恢复</button>
    </div>
  </div>`;
}

function wireArchiveChatList(box) {
  for (const button of box.querySelectorAll("[data-archive-restore]")) {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      void restoreArchivedChat(button.dataset.archiveRestore, button);
    });
  }
  for (const button of box.querySelectorAll("[data-archive-delete]")) {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      openDeleteChatModal(button.dataset.archiveDelete);
    });
  }
  for (const button of box.querySelectorAll("[data-group-toggle]")) {
    button.addEventListener("click", () => toggleArchiveGroup(button.dataset.groupToggle));
  }
  for (const button of box.querySelectorAll("[data-group-restore]")) {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      void restoreArchiveGroup(button.dataset.groupRestore, button);
    });
  }
  for (const button of box.querySelectorAll("[data-group-more]")) {
    button.addEventListener("click", () => {
      const key = button.dataset.groupMore;
      archiveView.shown.set(key, (archiveView.shown.get(key) ?? ARCHIVE_PAGE_SIZE) + ARCHIVE_PAGE_SIZE);
      renderArchiveChats();
    });
  }
}

/** 单个分组的开合状态与正在跑的收起任务（重开时让旧的清理任务作废）。 */
const archiveCloseJobs = new WeakMap();

function prefersReducedMotion() {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

/** 点组头：只切当前组节点，不整表重绘（整表重绘会让新 DOM 一出生就是终态）。
 *  展开：折叠态不生成行，先补内容并强制落一帧 0fr，再撤 .is-closed 让轨道过渡跑起来。
 *  收起：加 .is-closed 先播 160ms 加速过渡，过渡结束再清内容，避免内容瞬间消失。 */
function toggleArchiveGroup(key) {
  const wasOpen = archiveView.open.has(key);
  if (wasOpen) archiveView.open.delete(key);
  else archiveView.open.add(key);

  const box = document.getElementById("archive-chat-list");
  const node = [...(box?.querySelectorAll(".archive-group") || [])].find(
    (item) => item.dataset.groupKey === key,
  );
  const fold = node?.querySelector(".archive-group-fold");
  const body = node?.querySelector(".archive-group-body");
  if (!node || !fold || !body) {
    renderArchiveChats();
    return;
  }

  node.querySelector("[data-group-toggle]")?.setAttribute("aria-expanded", String(!wasOpen));
  const token = (archiveCloseJobs.get(node) || 0) + 1;
  archiveCloseJobs.set(node, token);

  if (wasOpen) {
    node.classList.add("is-closed");
    const clear = () => {
      if (!node.isConnected) return;
      if (archiveCloseJobs.get(node) !== token) return;
      if (!node.classList.contains("is-closed") || archiveView.open.has(key)) return;
      body.replaceChildren();
    };
    if (prefersReducedMotion()) {
      clear();
      return;
    }
    let done = false;
    let timer = 0;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      fold.removeEventListener("transitionend", onEnd);
      clear();
    };
    const onEnd = (event) => {
      if (event.target === fold && event.propertyName === "grid-template-rows") finish();
    };
    fold.addEventListener("transitionend", onEnd);
    // 160ms 过渡 + 余量；过渡被中断（快速反复点）时也保证有收尾
    timer = window.setTimeout(finish, 260);
    return;
  }

  const group = computeArchiveGroups().list.find((item) => item.key === key);
  if (!group) {
    renderArchiveChats();
    return;
  }
  if (!body.childElementCount) body.innerHTML = `<div class="archive-group-inner">${archiveGroupBodyMarkup(group)}</div>`;
  if (prefersReducedMotion()) {
    node.classList.remove("is-closed");
    return;
  }
  // 内容刚生成时先强制一帧 0fr，否则样式计算可能直接把 0fr 和 1fr 并成一次跳变
  void fold.offsetHeight;
  requestAnimationFrame(() => {
    if (!node.isConnected || !archiveView.open.has(key)) return;
    node.classList.remove("is-closed");
  });
}

function renderArchiveProjects() {
  const box = document.getElementById("archive-project-list");
  if (!box) return;
  const count = String(archiveView.projects.length);
  const countEl = document.getElementById("archive-project-count");
  if (countEl) countEl.textContent = count;
  // 2026-12-10：归档页签徽标与 pane 头同源。空时页签和 pane 都保留，pane 里给空态。
  const menuCount = document.getElementById("archive-project-menu-count");
  if (menuCount) menuCount.textContent = count;
  if (!archiveView.projects.length) {
    box.innerHTML = `<div class="archive-empty" title="在项目页把项目归档后，会出现在这里">还没有归档的项目</div>`;
    return;
  }
  box.innerHTML = archiveView.projects.map(projectCardMarkup).join("");
  wireProjectActions(box);
}

/** 加载失败也要说人话：两张卡都换成同一句可读错误 + 重试，不静默空白。 */
function renderArchiveLoadError(text) {
  const html = `<div class="set-hint is-error">${esc(text)}</div>
    <button class="ghost archive-retry" type="button" data-archive-retry>重试</button>`;
  for (const id of ["archive-chat-list", "archive-project-list"]) {
    const box = document.getElementById(id);
    if (box) box.innerHTML = html;
  }
  for (const button of document.querySelectorAll("[data-archive-retry]")) {
    button.addEventListener("click", () => void loadArchivePage());
  }
  const chatCount = document.getElementById("archive-chat-count");
  const projectCount = document.getElementById("archive-project-count");
  if (chatCount) chatCount.textContent = "";
  if (projectCount) projectCount.textContent = "";
  const chatMenuCount = document.getElementById("archive-chat-menu-count");
  const projectMenuCount = document.getElementById("archive-project-menu-count");
  if (chatMenuCount) chatMenuCount.textContent = "";
  if (projectMenuCount) projectMenuCount.textContent = "";
}

async function restoreArchivedChat(id, button) {
  if (!id || button?.disabled) return;
  if (button) button.disabled = true;
  try {
    const response = await request(`/api/v1/agent/chat/${encodeURIComponent(id)}/unarchive`, {
      method: "POST",
    });
    if (!response.ok) throw new Error(String(response.status));
    toast("已恢复到列表");
    await loadArchivePage();
    void loadChats();
  } catch (error) {
    if (button) button.disabled = false;
    if (error.message !== "forbidden") toast(`恢复失败：${error.message}`);
  }
}

/** 组级恢复（对齐 ZCode，2026-11-13）：组内逐条串行调 /unarchive；中途失败停在当前条，
 *  前面恢复的保留，报清剩量。页级「全部恢复」退役，端点 /chats/restore 保留不删（方案 §1）。 */
async function restoreArchiveGroup(key, button) {
  if (button?.disabled) return;
  const group = computeArchiveGroups().list.find((item) => item.key === key);
  if (!group || !group.chats.length) return;
  if (button) button.disabled = true;
  let restored = 0;
  try {
    for (const chat of group.chats) {
      const response = await request(
        `/api/v1/agent/chat/${encodeURIComponent(chat.conversationId)}/unarchive`,
        { method: "POST" },
      );
      if (!response.ok) throw new Error(String(response.status));
      restored += 1;
    }
    toast(`已恢复 ${restored} 个会话`);
    await loadArchivePage();
    void loadChats();
  } catch (error) {
    if (error.message === "forbidden") return;
    const left = group.chats.length - restored;
    toast(
      left > 0
        ? `已恢复 ${restored} 个，剩下 ${left} 个没成功：${error.message}`
        : `恢复失败：${error.message}`,
    );
    await loadArchivePage();
    void loadChats();
  }
}

export { ARCHIVE_GROUP_CHIEF, ARCHIVE_GROUP_OTHER, ARCHIVE_GROUP_TASK, ARCHIVE_GROUP_WORKER, ARCHIVE_ICON_TRASH, ARCHIVE_ICON_UNDO, ARCHIVE_PAGE_SIZE, archiveChatRowMarkup, archiveGroupMarkup, archiveGroupOf, archiveGroupRank, archiveSortAt, archiveTimeText, archiveView, computeArchiveGroups, groupArchiveChats, loadArchivePage, renderArchiveChats, renderArchiveLoadError, renderArchiveProjects, restoreArchiveGroup, restoreArchivedChat, syncArchiveOwnerOptions, toggleArchiveGroup, wireArchiveChatList };
