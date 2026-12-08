/**
 * 工作块的运行流光层（2026-12-01；2026-12-06 改成全页单活跃）。
 *
 * 以前整轮"还在跑"的持续动画挂在载体元素的 `::after` 上，载体一换、一藏、
 * 一发牌就空窗。2026-12-01 改成每轮一个独立的流光层；但"每轮一份"留下了
 * 新问题：旧轮未落定的 run 块 / delegate 跨轮 / 历史 DOM 残留会同时亮多份，
 * 而 `hold` 又会把流光钉在上一个载体位置，分页发牌时就浮在空处。
 *
 * 现在改成**全页一个流光层、一个 rAF 循环、一个活跃回合**：
 * - 元素只有一份，跟着当前活跃回合的 `.flow` 挂载；
 * - 每帧重新选"最新一排里的最后一个 run 块"（含仍在后台执行的 delegate 块），
 *   载体一换就跟着换；不再 `hold` 旧矩形——载体滚出视口就跟着滚出去，
 *   载体透明（发牌 / +N 克隆）也照样按它的实时矩形跟，宁可跟到屏幕外，
 *   也不在旧位置留一块假光；
 * - 载体标记（转圈、accent 配色、expand-in 排除）由本模块统一打/摘，
 *   旧回合的 `data-carrier` 一定被摘掉——全页最多一个转圈图标；
 * - 循环持续到全页没有 run 块为止；每帧重新量，不依赖每个调用点都记得
 *   `syncCarrier`，发牌 / ghost 滑动 / 收合 / 滚动都能自愈。
 *
 * 分工：
 * - `planCarrier` / `resolveCarrierView`：纯函数判型，单测覆盖；
 * - `createRunGlow`：保留给 tool-chips.js 的每轮句柄，实际只注册到全局管理器。
 */

/**
 * 整轮「运行中」的判型（纯函数，2026-11-29 口径）。
 *
 * 设 R = 整轮最后一枚 `data-state="run"` 的块（跨组、按时间序）。三类载体：
 * - `fold`：首组行首那枚「工作 N 步」折叠条；
 * - `chip`：R 这枚块本身；
 * - `pager`：R 所在组行尾的「+N」（R 被收在它里面时）。
 *
 * 优先级：收起 → 折叠条（收起时块全藏，只有它露着）；R 露着 → R；
 * R 被藏且有「+N」→ 该组「+N」；兜底（`TOOL_CHIP_PAGING=false` 的跑动默认形态：
 * 行尾左格是「收起」、没有数字 +N）→ 回退首组折叠条。
 * 纯函数：只判型，不碰 DOM 也不量宽度——取 R、判可用在全局管理器里。
 */
export function planCarrier({ hasRun, collapsed, runShown, pagerMore }) {
  if (!hasRun) return "none";
  if (collapsed) return "fold";
  if (runShown) return "chip";
  if (pagerMore) return "pager";
  return "fold";
}

/**
 * 流光层这一刻该跟谁（2026-12-06 口径）。
 *
 * `*Usable` 由调用方量好：元素有布局矩形、display/visibility 可用即可，
 * **不要求 opacity > 0，也不要求落在视口里**。发牌期间块还是透明的、
 * 「+N」克隆刚创建时 opacity 为 0、折叠条滚出视口——这些都是真实载体；
 * 旧实现把它们判成不可见后 `hold` 在上一位置，正是"小方块散落到别处"的来源。
 * 只有所有载体连布局都没有（display:none / hidden）时才 `hold`；管理器对
 * `hold` 的处理是隐藏流光，不再钉旧矩形。
 */
export function resolveCarrierView({
  hasRun,
  collapsed,
  chipUsable,
  chipOnScreen = chipUsable,
  pagerMore,
  pagerUsable,
  foldUsable,
  foldOnScreen = foldUsable,
}) {
  if (!hasRun) return "none";
  if (collapsed) {
    // 收起置位那一刻牌还在飞：折叠条在屏幕里就交给它（唯一载体）；
    // 折叠条已经滚出屏幕、牌还在屏上时先跟牌，免得牌还亮着、光却已经跑了。
    if (foldOnScreen) return "fold";
    if (chipUsable && chipOnScreen) return "chip";
    return foldUsable ? "fold" : "hold";
  }
  if (chipUsable) return "chip";
  if (pagerMore) return pagerUsable ? "pager" : "hold";
  return foldUsable ? "fold" : "hold";
}

/**
 * 容器当前的有效缩放：`getBoundingClientRect()` 是视觉坐标，`offsetWidth` 是布局 px。
 * `#view-chat` 带 `zoom: var(--zoom-chat)`（style-04-chat-base.css），字号档位下两者
 * 不相等。以前流光层直接把 rect 差值写成本地 px，渲染时被 zoom 又乘一次
 * （2026-12-07 修）。同仓先例：settings-atoms.js 的胶囊定位（2026-11-26）。
 * 取不到布局宽度（隐藏 / 未挂载）时按 1 处理，不让 0 去放大坐标。
 */
export function localScale(host) {
  if (!host || typeof host.getBoundingClientRect !== "function") return 1;
  const visual = host.getBoundingClientRect().width;
  const layout = Number(host.offsetWidth) || 0;
  if (!layout || !visual) return 1;
  return visual / layout;
}

/**
 * 屏幕坐标 → 容器本地 px（纯函数，只读 DOM）。
 *
 * `x/y` 以 host 的 padding box 为原点（`left/top` 绝对定位的原点），因此要减掉
 * host 的 border（`clientLeft/clientTop`）；`w/h` 按同一缩放折回布局 px。
 * 流光层、发牌位移、行宽比较统一走这里，避免各处各折一次。
 */
export function localRect(host, target) {
  if (
    !host ||
    !target ||
    typeof host.getBoundingClientRect !== "function" ||
    typeof target.getBoundingClientRect !== "function"
  ) {
    return { x: 0, y: 0, w: 0, h: 0 };
  }
  const hostRect = host.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const scale = localScale(host);
  return {
    x: (targetRect.left - hostRect.left) / scale - (Number(host.clientLeft) || 0),
    y: (targetRect.top - hostRect.top) / scale - (Number(host.clientTop) || 0),
    w: targetRect.width / scale,
    h: targetRect.height / scale,
  };
}

/** 元素这一刻有没有可依附的布局矩形（透明不算不可用；display/visibility 才算）。
 *  2026-12-08 轻量化：这是每帧都会调的判型，原来走 getClientRects() + getComputedStyle()
 *  两次强制布局读。`offsetParent === null` 一次就能排除 display:none / 脱离文档，
 *  再用 offsetWidth/Height 判零尺寸——都是读缓存值，不触发布局。
 *  visibility:hidden 仍有布局盒（offsetParent 不为 null），单独查一次 style。 */
function hasLayout(node) {
  if (!node || !node.isConnected) return false;
  if (node.offsetParent === null && getComputedStyle(node).position !== "fixed") return false;
  if (!node.offsetWidth && !node.offsetHeight) return false;
  return getComputedStyle(node).visibility !== "hidden";
}

/** 元素在不在聊天滚动容器的可视区（没有 .scroll 祖先就按窗口算）。 */
function onScreen(node) {
  const rect = node.getBoundingClientRect();
  if (!rect.width && !rect.height) return false;
  const scroller = typeof node.closest === "function" ? node.closest(".scroll") : null;
  if (!scroller) return rect.bottom > 0 && rect.top < window.innerHeight;
  const view = scroller.getBoundingClientRect();
  return rect.bottom > view.top && rect.top < view.bottom;
}

/* ── 全页单活跃管理器 ───────────────────────────────────────── */

/** 已注册的回合（按创建顺序；新的在后面）。 */
const registry = [];
/** 唯一流光元素与它当前挂载的 host。 */
let glowEl = null;
let glowHost = null;
let raf = 0;
let lastOpacity = 0;
/** 上一帧写下去的几何：位置/尺寸没变就不再写（2026-12-08）。
    每帧无条件写 left/top/width/height 会让浏览器每帧做一次样式重算 + 布局；
    运行中的块位置其实整秒不动，绝大多数帧都是白写。 */
let lastGeom = { x: 0, y: 0, w: 0, h: 0, host: null };
/** 当前已打标的载体，换人时按这个摘旧标记。 */
let marked = { chip: null, fold: null, group: null };
/** 后台任务是不是还在跑（由 tasks-live.js 注入；避免本模块反向 import state）。 */
let backgroundRunActive = () => false;

export function setBackgroundRunResolver(resolver) {
  backgroundRunActive = typeof resolver === "function" ? resolver : () => false;
}

function isRunChip(chip) {
  if (!chip) return false;
  if (chip.dataset.state === "run") return true;
  const ticketId = chip.dataset.bgTicket;
  if (!ticketId) return false;
  try {
    return Boolean(backgroundRunActive(ticketId));
  } catch {
    return false;
  }
}

function entryOf(turn) {
  return registry.find((entry) => entry.turn === turn) || null;
}

function hostOf(entry) {
  // 首组记下的 host 可能因为换容器 / DOM 重画而先断链：按登记顺序找第一个还连着的。
  for (const host of [entry.host, entry.turn.host, entry.turn.master?.hostEl?.()]) {
    if (host && host.isConnected) return host;
  }
  return null;
}

function register(host, turn) {
  const found = entryOf(turn);
  if (found) {
    if (host && found.host !== host) found.host = host;
    return found;
  }
  const entry = { host, turn };
  registry.push(entry);
  return entry;
}

function unregister(turn) {
  const index = registry.findIndex((entry) => entry.turn === turn);
  if (index >= 0) registry.splice(index, 1);
}

/* 一个回合这一刻的载体判型。只读 DOM，不写状态。 */
function resolveView(entry) {
  const turn = entry.turn;
  let chip = null;
  let group = null;
  for (const item of turn.groups || []) {
    for (const candidate of item.allChips()) {
      if (isRunChip(candidate)) {
        chip = candidate;
        group = item;
      }
    }
  }
  const hasRun = Boolean(chip);
  const collapsed = Boolean(turn.collapsed);
  const chipUsable = hasRun && hasLayout(chip);
  const chipOnScreen = chipUsable && onScreen(chip);
  const pagerMore = Boolean(group && group.pagerIsMore());
  const pagerEl = group ? group.pagerViewEl() : null;
  const pagerUsable = Boolean(pagerEl && hasLayout(pagerEl));
  const foldEl = turn.master ? turn.master.foldEl() : null;
  const foldUsable = Boolean(foldEl && hasLayout(foldEl));
  const foldOnScreen = foldUsable && onScreen(foldEl);
  const kind = resolveCarrierView({
    hasRun,
    collapsed,
    chipUsable,
    chipOnScreen,
    pagerMore,
    pagerUsable,
    foldUsable,
    foldOnScreen,
  });
  let targetEl = null;
  if (kind === "chip") targetEl = chip;
  else if (kind === "pager") targetEl = pagerEl;
  else if (kind === "fold") targetEl = foldEl;
  return { kind, chip, group, targetEl, foldEl, host: hostOf(entry) };
}

function ensureGlow() {
  if (glowEl) return glowEl;
  glowEl = document.createElement("div");
  glowEl.className = "tchip-run-glow is-idle";
  glowEl.setAttribute("aria-hidden", "true");
  glowEl.style.opacity = "0";
  lastOpacity = 0;
  return glowEl;
}

function mountGlow(host) {
  const glow = ensureGlow();
  // 同一个 host 也可能被外部重画把子节点清掉：元素还在引用里、但不在 DOM 上。
  if (glowHost === host && glow.parentElement === host) return glow;
  if (glowHost && glowHost !== host) glowHost.classList.remove("has-run-glow");
  // host 不一定是 .flow：没有定位上下文时补一个 relative（只改定位基准，不改布局）。
  if (getComputedStyle(host).position === "static") {
    host.dataset.runGlowPosition = "1";
    host.style.position = "relative";
  }
  host.append(glow);
  host.classList.add("has-run-glow");
  glowHost = host;
  return glow;
}

function unmountGlow() {
  if (glowHost) {
    glowHost.classList.remove("has-run-glow");
    if (glowHost.dataset.runGlowPosition === "1") {
      glowHost.style.removeProperty("position");
      delete glowHost.dataset.runGlowPosition;
    }
    glowHost = null;
  }
  glowEl?.remove();
  glowEl = null;
  lastOpacity = 0;
  // 几何缓存一并清掉：下一个 host 的坐标系和上一个无关，留着会让第一帧不写 transform。
  lastGeom = { x: 0, y: 0, w: 0, h: 0, host: null };
}

function clearMarks() {
  if (marked.chip) delete marked.chip.dataset.carrier;
  if (marked.fold) delete marked.fold.dataset.running;
  if (marked.group) marked.group.setPagerCarrier(false);
  marked = { chip: null, fold: null, group: null };
}

function markActive(view) {
  const nextChip = view.kind === "chip" ? view.chip : null;
  const nextFold = view.kind === "fold" ? view.foldEl : null;
  const nextGroup = view.kind === "pager" ? view.group : null;
  if (marked.chip === nextChip && marked.fold === nextFold && marked.group === nextGroup) {
    // 发牌中途可能刚换了 ghost：accent 皮要贴到新克隆上（同组不重打其余标记）。
    if (nextGroup) nextGroup.setPagerCarrier(true);
    return;
  }
  clearMarks();
  if (nextChip) nextChip.dataset.carrier = "1";
  if (nextFold) nextFold.dataset.running = "1";
  if (nextGroup) nextGroup.setPagerCarrier(true);
  marked = { chip: nextChip, fold: nextFold, group: nextGroup };
}

/**
 * 设置透明度；从 0 → 正值的第一次出现不走 180ms 过渡。
 * 否则新回合第一帧被采样成 opacity 0，就是"有 run 块但 0 份动画"。
 */
function setGlowOpacity(value, instant) {
  const glow = ensureGlow();
  if (instant) {
    glow.style.transition = "none";
    glow.style.opacity = String(value);
    void glow.offsetWidth;
    glow.style.removeProperty("transition");
  } else {
    glow.style.opacity = String(value);
  }
  lastOpacity = value;
}

function renderView(view) {
  const host = view.host;
  const target = view.targetEl;
  if (!host || !target) return false;
  const glow = mountGlow(host);
  // 屏幕坐标折回 host 本地 px（字号档位的 zoom 只该乘一次，2026-12-07）。
  const rect = localRect(host, target);
  // 写 transform 而不是 left/top：位置变化只走合成层，不触发布局。
  // 尺寸（width/height）没变就不写；换 host 必须全写（坐标系变了）。
  if (
    lastGeom.host !== host ||
    lastGeom.w !== rect.w ||
    lastGeom.h !== rect.h
  ) {
    glow.style.width = `${rect.w}px`;
    glow.style.height = `${rect.h}px`;
    lastGeom = { ...lastGeom, w: rect.w, h: rect.h, host };
  }
  if (lastGeom.x !== rect.x || lastGeom.y !== rect.y || lastGeom.host !== host) {
    glow.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
    lastGeom = { ...lastGeom, x: rect.x, y: rect.y, host };
  }
  const opacity = Math.max(0.35, parseFloat(getComputedStyle(target).opacity) || 0);
  const appearing = glow.classList.contains("is-idle") || lastOpacity <= 0.01;
  glow.classList.remove("is-idle");
  setGlowOpacity(opacity, appearing);
  return true;
}

function hideGlow() {
  if (!glowEl) return;
  glowEl.classList.add("is-idle");
  setGlowOpacity(0, false);
}

function startLoop() {
  if (raf || typeof requestAnimationFrame !== "function") return;
  // 页面在后台 / 用户要求减少动态效果时不跑（2026-12-08）：
  // 后者 CSS 已经把 .tchip-run-glow 整个 display:none 了，循环还跑就是纯浪费。
  // 回到前台由 visibilitychange 重新拉起来。
  if (typeof document !== "undefined" && document.hidden) return;
  if (motionReduced()) return;
  raf = requestAnimationFrame(tick);
}

function motionReduced() {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function stopLoop() {
  if (!raf) return;
  cancelAnimationFrame(raf);
  raf = 0;
}

/**
 * 全页重算一次：选活跃回合、跟载体、打标记。
 * 返回活跃视图（给同步调用方）或 null。
 */
function syncAll() {
  if (glowHost && !glowHost.isConnected) unmountGlow();
  let active = null;
  let activeView = null;
  for (let index = registry.length - 1; index >= 0; index -= 1) {
    const entry = registry[index];
    const host = hostOf(entry);
    if (!host) {
      registry.splice(index, 1);
      continue;
    }
    const view = resolveView(entry);
    if (view.chip) {
      active = entry;
      activeView = view;
      break;
    }
    // 收尾的旧回合（普通历史）没有 run / 后台任务：从注册表摘掉，
    // 别让长会话每帧都扫一遍所有历史块。句柄留着，真的再来 run 会重新注册。
    if (entry.turn.finished) registry.splice(index, 1);
  }
  if (!active || !activeView) {
    clearMarks();
    hideGlow();
    if (!registry.length) unmountGlow();
    stopLoop();
    return null;
  }
  if (activeView.kind === "hold" || !renderView(activeView)) {
    // 有 run 块但连一个带布局的载体都没有：先隐藏，等载体出现再跟；
    // 绝不把流光留在上一个位置。
    clearMarks();
    hideGlow();
  } else {
    markActive(activeView);
  }
  startLoop();
  return activeView;
}

function tick() {
  raf = 0;
  try {
    syncAll();
  } catch {
    // 单帧异常（节点在变 / 刚好被移除）不能把循环打死：下一帧重试。
    startLoop();
  }
}

/**
 * 票状态 / 任务列表更新后主动重算一次（2026-12-06）。
 * 后台任务从"跑着"变"完成"（或反过来）不一定经过聊天 DOM 的 syncCarrier；
 * 这里让全页管理器立刻接上 / 落定，不用等下一次鼠标交互。
 */
export function refreshRunGlow() {
  syncAll();
}

/**
 * 一轮的流光句柄（保留旧 API；实际是注册到全页管理器）。
 *
 * @param {Element} host 这一轮的 `.flow`（createToolChips 记在 turn.host 上）
 * @param {object} turn createTurnWork 的返回值
 * @returns {{syncNow: () => object, destroy: () => void}}
 */
export function createRunGlow(host, turn) {
  register(host, turn);
  const api = {
    /** 立即重算全页并返回本回合的判型（data 标记已由管理器同步打好）。 */
    syncNow() {
      register(host, turn);
      syncAll();
      const entry = entryOf(turn);
      return entry ? resolveView(entry) : { kind: "none", chip: null, group: null, targetEl: null, foldEl: null };
    },
    destroy() {
      unregister(turn);
      if (turn.glow === api) turn.glow = null;
      if (!registry.length) {
        clearMarks();
        unmountGlow();
        stopLoop();
      } else {
        syncAll();
      }
    },
  };
  return api;
}

/* 回到前台：把循环拉起来（startLoop 在 hidden / reduced 下会自己拒绝，这里只管重试）。
   切走时不必显式停——rAF 在后台本来就被浏览器节流，下次 tick 会因 document.hidden 停住。 */
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && registry.length) syncAll();
  });
}
