/**
 * 全局悬停提示
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { el } from "./dom.js";
import { request } from "./net.js";
import { formatTokenCount } from "./providers.js";
import { KEY_MODEL_PROVIDER, KEY_THINKING, THINKING_LABELS, THINKING_LEVELS, clampThinking, currentThinking, setThinkingLevel } from "./shell.js";
import { state } from "./state.js";
import { createThinkingSlider } from "./thinking-slider.js";
import { closePopover, markNativePopupsBroken, nativePopupsReady, openPopover, popoverOpen, toast } from "./ui-atoms.js";

/* ── 全局悬停提示（2026-11-08，原「收起轨道 tooltip」泛化）──────────
 * 任何带 data-tip 的元素（轨道按钮 / 侧栏分区头 / 设置页标签 / 记忆组头…）
 * 悬停 ~450ms 后弹出小签，离开即收。12px 圆角、纯 opacity 进场、无箭头。
 * 挂 body 下（fixed 定位）：侧栏收起动画靠 overflow:hidden 裁内容，伪元素会被一起裁掉，
 * 设置页的分区滚动容器同理——fixed + body 挂载躲开一切裁切。
 *
 * 2026-11-14 统一口径：界面里所有原生 `title` 一律收编成 data-tip（`adoptTitleTip`）。
 * 之前 title 与 data-tip 混用，同一个元素会同时弹出浏览器默认小框和这枚浮签
 * （侧栏「群组」分区头就有 title + data-tip 两份）；现在 title 只当数据源读一次，
 * 读完即删，页面上只留一种提示。 */
const TIP_SHOW_DELAY_MS = 450;
// 指针按下后这段时间内的 focusin 算「点出来的焦点」，不弹提示（键盘 Tab 不会先有 pointerdown）。
// 2026-11-17 用户反馈：点击时小黑块会冒出来闪一下——点按钮会聚焦，focusin 分支把它当键盘聚焦了。
const POINTER_FOCUS_GUARD_MS = 600;
// 2026-12-16：滚动容差。嵌套容器滚动事件里只有锚点自身矩形真的漂移超过 1px 才收提示，
// 无关容器（如聊天流式自动滚底）滚动时保留 450ms 计时器，不再误杀全站悬停。
const TIP_RECT_MOVE_TOLERANCE = 1;
const hoverTipState = {
  timer: 0,
  anchor: null,
  pendingAnchor: null,
  anchorRect: null,
  pendingRect: null,
  x: null,
  y: null,
  pointerDownAt: 0,
  pressedAnchor: null,
  nativeShown: false,
};

/** 量一个提示目标当前的矩形快照；滚动时拿它和快照比位移。 */
function rectSnapshot(target) {
  if (!target || typeof target.getBoundingClientRect !== "function") return null;
  const box = target.getBoundingClientRect();
  if (!box) return null;
  const left = Number(box.left);
  const top = Number(box.top);
  const right = Number(box.right);
  const bottom = Number(box.bottom);
  return {
    left,
    top,
    right: Number.isFinite(right) ? right : left + (Number(box.width) || 0),
    bottom: Number.isFinite(bottom) ? bottom : top + (Number(box.height) || 0),
  };
}

/** 快照相对当前矩形是否实际移动（超过 ~1px 容差）。 */
function rectMoved(before, after) {
  if (!before || !after) return false;
  for (const key of ["left", "top", "right", "bottom"]) {
    const a = Number(before[key]);
    const b = Number(after[key]);
    if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) > TIP_RECT_MOVE_TOLERANCE) {
      return true;
    }
  }
  return false;
}

/* 主对话页整页退役悬停提示（2026-11-26 用户拍板）：对话页的工具灰块在流式期间每帧
 * 重渲染，胶囊弹出后锚点节点被替换摘掉，浏览器不再从脱链节点发 mouseout，
 * 「鼠标挪走了胶囊还钉在屏上」就是这个链路。用户口径是删掉，不是修：
 * #view-chat（对话页 + 输入区 + 会话地图 #chat-map，地图在 main 里面）内的任何元素
 * 一律不弹 data-tip 小胶囊；title 也不再收编，原生 title 留给浏览器自己处理
 * （点开详情看完整目标这条信息路径不变）。其他页面（侧栏 / 设置 / 任务 / 群聊）照旧。
 *
 * 例外（2026-11-26 用户追加）：顶栏「会话地图」「对话快捷设置」两颗纯图标按钮——
 * 没有文字标签，不挂提示就认不出是干什么的。它们是静态节点、不参与流式重渲染，
 * 不会踩上面那个脱链卡死的坑，故单独放行。 */
const CHAT_TIP_ALLOWLIST = "#chat-map-btn, #chat-settings-btn";
function tipSuppressed(target) {
  if (target?.closest?.(CHAT_TIP_ALLOWLIST)) return false;
  return Boolean(target?.closest?.("#view-chat"));
}

/** 原生 title → data-tip（一次性收编）。
 *  - 手写的 data-tip 优先：title 只删不加，别覆盖更长的解释（分区头就是这种形状）。
 *  - 从 title 自动收编的提示打 `data-tip-auto` 标记：之后 JS 再改 `.title`
 *    （模型 pill、上下文环、归档按钮都是动态文案）会跟着更新，不会停在旧值。
 *  - 空 title（如发送键在空闲时 `title=""`）只清不建，避免留下一个空签。 */
function adoptTitleTip(node) {
  if (!node || typeof node.getAttribute !== "function" || !node.hasAttribute("title")) return false;
  // 主对话页不收编：原生 title 原样留在元素上（hover-tip 系统整页退役，见 tipSuppressed）
  if (tipSuppressed(node)) return false;
  const title = (node.getAttribute("title") || "").trim();
  const authored = node.hasAttribute("data-tip") && node.dataset.tipAuto !== "1";
  if (title && !authored) {
    node.setAttribute("data-tip", title);
    node.dataset.tipAuto = "1";
  } else if (!title && node.dataset.tipAuto === "1") {
    node.removeAttribute("data-tip");
    delete node.dataset.tipAuto;
  }
  node.removeAttribute("title");
  return true;
}

/** 启动时扫一遍静态 DOM；之后新渲染的节点在悬停/聚焦时按需收编，
 *  动态改 `.title` 由下面的属性观察器接住。 */
function adoptAllTitleTips(root = document.body) {
  if (!root) return 0;
  let count = 0;
  if (adoptTitleTip(root)) count += 1;
  for (const node of root.querySelectorAll?.("[title]") || []) {
    if (adoptTitleTip(node)) count += 1;
  }
  return count;
}

// 盯 title 属性的变化 + 新插入的子树：都是代码渲染那一刻的少量节点，
// 不会因为流式输出的文本追加而抖动（纯文本节点直接跳过）。
// 批次合并到一个微任务里跑：一次历史回读插几百个节点也只扫一遍。
let titleObserver = null;
let titleFlushQueued = false;
const titleInsertQueue = new Set();

function flushInsertedTitles() {
  titleFlushQueued = false;
  const batch = [...titleInsertQueue];
  titleInsertQueue.clear();
  for (const node of batch) {
    if (node.isConnected) adoptAllTitleTips(node);
  }
}

function watchTitleAttribute() {
  if (!document.body || typeof MutationObserver === "undefined") return;
  titleObserver?.disconnect();
  titleObserver = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") {
        adoptTitleTip(record.target);
        continue;
      }
      for (const added of record.addedNodes) {
        if (added.nodeType !== 1) continue;
        titleInsertQueue.add(added);
      }
    }
    if (titleInsertQueue.size && !titleFlushQueued) {
      titleFlushQueued = true;
      queueMicrotask(flushInsertedTitles);
    }
  });
  titleObserver.observe(document.body, {
    attributes: true,
    attributeFilter: ["title"],
    childList: true,
    subtree: true,
  });
}

function hideHoverTip(options = {}) {
  clearTimeout(hoverTipState.timer);
  hoverTipState.timer = 0;
  hoverTipState.anchor = null;
  hoverTipState.pendingAnchor = null;
  hoverTipState.anchorRect = null;
  hoverTipState.pendingRect = null;
  hoverTipState.x = null;
  hoverTipState.y = null;
  // pressedAnchor 不随手清（点完指针还在原处，轻挪不能立刻又冒提示）；
  // 路由收起（hashchange）或锚点已经脱链时它没意义了，这时才清，别带到后续页面。
  if (
    options?.clearPressed ||
    (hoverTipState.pressedAnchor && hoverTipState.pressedAnchor.isConnected === false)
  ) {
    hoverTipState.pressedAnchor = null;
  }
  stopAnchorWatch();
  // 原生提示还开着就收壳那枚（2026-11-19 批1）
  if (hoverTipState.nativeShown) {
    hoverTipState.nativeShown = false;
    shellHideTip();
  }
  if (el.hoverTip) el.hoverTip.hidden = true;
}

/* 锚点脱链自愈（2026-12-02）：提示挂着的锚点节点可能被重渲染整块换掉（侧栏项目行、
 * 设置页轮询重画的设备行、任务行…）。节点被摘掉时浏览器不再从它派发 mouseout，
 * 「鼠标挪走了、黑卡还钉在屏上」就是这条链路（主对话页 2026-11-26 因此整页退役）。
 * 提示可见期间盯一次子树的 childList：锚点脱链就收；隐藏即刻断开，不常驻观察。
 * 只在有提示时观察，流式重绘再密也只是每批 mutation 做一次 isConnected 判断。 */
let anchorWatcher = null;
function startAnchorWatch() {
  if (anchorWatcher || typeof MutationObserver === "undefined" || !document.body) return;
  anchorWatcher = new MutationObserver(() => {
    const anchor = hoverTipState.anchor;
    if (anchor && anchor.isConnected) return;
    hideHoverTip();
  });
  anchorWatcher.observe(document.body, { childList: true, subtree: true });
}

function stopAnchorWatch() {
  anchorWatcher?.disconnect();
  anchorWatcher = null;
}

/** 让壳收提示：火后不理，失败不打扰（原生路径、启动清理与离开收口共用；桥不在/老壳无此能力都静默）。 */
function shellHideTip() {
  const bridge = window.mygo;
  if (typeof bridge?.call !== "function") return;
  try {
    const result = bridge.call.call(bridge, "Shell.HideTip");
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch { /* 桥不在：随它 */ }
}

/** 让壳画提示（desktop/popovers.go 的 flyout）：true=壳接了。
 *  锚点口径与 web 定位算法一致——有鼠标落点贴光标（零尺寸矩形），键盘聚焦
 *  贴元素矩形；翻转、夹边、伸出窗口边缘都是壳的事（2026-11-16 的落点反馈
 *  在原生侧同口径成立）。 */
function shellShowTip(target, text) {
  const bridge = window.mygo;
  if (typeof bridge?.call !== "function") return false;
  const box = target.getBoundingClientRect();
  const anchor = Number.isFinite(hoverTipState.x) && Number.isFinite(hoverTipState.y)
    ? { x: Math.round(hoverTipState.x), y: Math.round(hoverTipState.y), width: 0, height: 0 }
    : { x: Math.round(box.left), y: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) };
  try {
    const result = bridge.call.call(bridge, "Shell.ShowTip", { anchor, tip: text });
    if (result && typeof result.catch === "function") {
      result.catch(() => markNativePopupsBroken());
    }
    return true;
  } catch {
    return false;
  }
}

/** 450ms 等待期间原锚点被轮询/重绘换掉时，按最后鼠标落点重新解析当前 [data-tip]。
 *  坐标不可用、无命中、落在退役页（tipSuppressed）或 elementFromPoint 异常都静默返回 null。 */
function hoverTipTargetAtPointer() {
  const { x, y } = hoverTipState;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (typeof document.elementFromPoint !== "function") return null;
  try {
    const hit = document.elementFromPoint(x, y);
    const target = hit?.closest?.("[data-tip]") || null;
    if (!target || target.isConnected === false || tipSuppressed(target)) return null;
    return target;
  } catch {
    return null;
  }
}

function showHoverTip(target) {
  clearTimeout(hoverTipState.timer);
  hoverTipState.timer = 0;
  hoverTipState.pendingAnchor = null;
  hoverTipState.pendingRect = null;
  if (!target) return;
  // 定时器等待的 450ms 里节点可能被重渲染摘掉：用脱链节点量出来的是 0,0，
  // 提示就会飘到屏幕左上角。先按最后鼠标落点找当前节点；找不到就静默不出，不报错。
  if (target.isConnected === false) {
    target = hoverTipTargetAtPointer();
    if (!target) return;
  }
  if (tipSuppressed(target)) return;
  const text = target.getAttribute("data-tip");
  if (!text) return;
  // 展开态轨道整体 pointer-events:none；键盘 Tab 进来时也别弹一个看不见的提示
  const rail = target.closest(".side-rail");
  if (rail && getComputedStyle(rail).pointerEvents === "none") return;
  hoverTipState.anchor = target;
  hoverTipState.anchorRect = rectSnapshot(target);
  // 从这枚提示挂上到收起的这段时间盯住锚点是否被重渲染摘掉（见 startAnchorWatch）
  startAnchorWatch();
  // 原生弹出层（2026-11-19 批1）：壳里画 flyout，页面不再建 DOM 小黑签。
  // 不依赖 el.hoverTip 存在——原生路不需要 DOM 签。
  // 探测说有但调用没成（老壳刚被换回、开关刚翻走）就粘性回 DOM 路。
  if (nativePopupsReady() && shellShowTip(target, text)) {
    hoverTipState.nativeShown = true;
    return;
  }
  const tipEl = el.hoverTip;
  if (!tipEl) return;
  tipEl.textContent = text;
  tipEl.hidden = false;
  const tipBox = tipEl.getBoundingClientRect();
  const gap = 10;
  let top;
  let left;
  if (Number.isFinite(hoverTipState.x) && Number.isFinite(hoverTipState.y)) {
    // 2026-11-16 用户反馈：提示有时离文字很远。宽行/整卡的左缘可能和鼠标停的字隔着半屏，
    // 所以有鼠标坐标时贴着落点走，不再拿元素的左缘当锚。
    left = hoverTipState.x - 2;
    top = hoverTipState.y - tipBox.height - gap;
    if (top < 8) top = hoverTipState.y + 18;
    if (left + tipBox.width > window.innerWidth - 8) left = window.innerWidth - 8 - tipBox.width;
  } else {
    // 键盘聚焦没有鼠标落点：退回元素矩形（旧行为）
    const box = target.getBoundingClientRect();
    top = box.top - tipBox.height - gap;
    if (top < 8) top = box.bottom + gap;
    left = box.left;
    if (left + tipBox.width > window.innerWidth - 8) left = window.innerWidth - 8 - tipBox.width;
  }
  tipEl.style.left = `${Math.round(Math.max(8, left))}px`;
  tipEl.style.top = `${Math.round(Math.max(8, top))}px`;
}

document.addEventListener("mouseover", (event) => {
  // 先把这一支上最近的原生 title 收编：浏览器默认小框和浮签不能同时出现
  // （主对话页不收编：title 原样留给浏览器默认小框，页内也不弹浮签）
  if (!tipSuppressed(event.target)) adoptTitleTip(event.target.closest?.("[title]"));
  // 指针已经离开「刚点过」的元素：解除抑制，回到普通悬停
  const pressed = hoverTipState.pressedAnchor;
  if (pressed && (!pressed.isConnected || !pressed.contains(event.target))) {
    hoverTipState.pressedAnchor = null;
  }
  const target = event.target.closest?.("[data-tip]");
  if (!target) {
    // 提示还挂着、指针已经不在锚点里：锚点可能刚被整块重渲染摘掉（摘掉那一刻
    // 不会派发 mouseout），这里补收，不等下一次离开事件。
    if (hoverTipState.anchor && !hoverTipState.anchor.contains(event.target)) hideHoverTip();
    return;
  }
  // 主对话页整页退役：连计时器都不起，已经挂着的也顺手收掉
  if (tipSuppressed(target)) {
    clearTimeout(hoverTipState.timer);
    hoverTipState.timer = 0;
    hideHoverTip();
    return;
  }
  // 同一元素里从一段文字挪到另一段时也更新落点，提示才不会停在进入元素时的位置
  hoverTipState.x = event.clientX;
  hoverTipState.y = event.clientY;
  // 点过的元素，指针离开前不再弹：点击的目的是操作，不是读解释。
  // 只压制按下点对应的那个锚点自身；它子树里带自己 data-tip 的子控件照常弹。
  if (hoverTipState.pressedAnchor === target) {
    clearTimeout(hoverTipState.timer);
    hoverTipState.timer = 0;
    hoverTipState.pendingAnchor = null;
    hoverTipState.pendingRect = null;
    return;
  }
  // 同一锚点内部挪到子节点（或已显示的锚点）只更新落点，不重置 450ms 计时；
  // 否则在宽行/卡片里移一下鼠标，等待时间会被无限续命。
  if (target === hoverTipState.pendingAnchor || target === hoverTipState.anchor) return;
  clearTimeout(hoverTipState.timer);
  hoverTipState.pendingAnchor = target;
  hoverTipState.pendingRect = rectSnapshot(target);
  hoverTipState.timer = setTimeout(() => showHoverTip(target), TIP_SHOW_DELAY_MS);
});
document.addEventListener("mouseout", (event) => {
  // 指针彻底离开按下的元素（或移出窗口）：解除抑制
  const pressed = hoverTipState.pressedAnchor;
  if (pressed && (!event.relatedTarget || !pressed.contains(event.relatedTarget))) {
    hoverTipState.pressedAnchor = null;
  }
  const target = event.target.closest?.("[data-tip]");
  if (!target) return;
  // 同一元素内部挪动（穿过 svg/文字）不算离开
  if (event.relatedTarget && target.contains(event.relatedTarget)) return;
  hideHoverTip();
});
/* 指针按下就收（2026-11-17）：原来只收在 click 上，但 mousedown 的默认动作会先给按钮
 * 聚焦，focusin 的「键盘可达」分支立刻弹提示，按住到松开之间就闪一下。
 * 这里同时记住按下的是哪个提示元素：点完指针常还停在原地，离开它之前不再弹。 */
document.addEventListener("pointerdown", (event) => {
  hoverTipState.pointerDownAt = Date.now();
  hoverTipState.pressedAnchor = event.target instanceof Element ? event.target.closest("[data-tip]") : null;
  hideHoverTip();
}, true);
// 右键菜单弹出的同一刻也收（pointerdown 已收一次，这里是兜底：部分场景只来 contextmenu）
document.addEventListener("contextmenu", hideHoverTip);
// 键盘可达：Tab 聚焦立即出（不等延迟），移走即收。
// 鼠标/触屏点出来的焦点不走这条，判据是刚发生过 pointerdown。
document.addEventListener("focusin", (event) => {
  if (!tipSuppressed(event.target)) adoptTitleTip(event.target.closest?.("[title]"));
  if (Date.now() - hoverTipState.pointerDownAt < POINTER_FOCUS_GUARD_MS) return;
  const target = event.target.closest?.("[data-tip]");
  if (tipSuppressed(target)) return;
  if (target && target !== hoverTipState.anchor) {
    // 键盘聚焦没有鼠标落点，别沿用上一次悬停的位置
    hoverTipState.x = null;
    hoverTipState.y = null;
    showHoverTip(target);
  }
});
document.addEventListener("focusout", hideHoverTip);
// 点了就走：别让提示压在刚打开的弹层/新页面上面；缩放时直接收（滚动见下，按锚点位移判断）
document.addEventListener("click", hideHoverTip);
window.addEventListener("resize", hideHoverTip);
/* 滚动（捕获）不再一律收提示：聊天流式自动贴底等无关嵌套滚动每帧都来，
 * 以前一滚就清掉 450ms 计时器，鼠标不动就不会再起 mouseover，全站悬停都不弹。
 * 现在只看当前锚点/待显示目标的矩形快照：脱链或真的移动超过 1px 才收。 */
function onHoverTipScroll() {
  const tracked = [];
  if (hoverTipState.pendingAnchor) tracked.push([hoverTipState.pendingAnchor, hoverTipState.pendingRect]);
  if (hoverTipState.anchor) tracked.push([hoverTipState.anchor, hoverTipState.anchorRect]);
  for (const [target, snapshot] of tracked) {
    if (target.isConnected === false) {
      hideHoverTip();
      return;
    }
    if (rectMoved(snapshot, rectSnapshot(target))) {
      hideHoverTip();
      return;
    }
  }
}
window.addEventListener("scroll", onHoverTipScroll, true);
// 切走窗口 / 最小化（2026-12-02）：壳的原生浮签不抢焦点、不会自己收，页面补一手；
// 否则 Alt+Tab 后那枚黑卡会留在桌面上。
window.addEventListener("blur", hideHoverTip);
// 路由收起：页面换了，刚点过的锚点不再代表后续页面的悬停状态（仅 hash 变化时清，不影响点完原地轻挪）。
window.addEventListener("hashchange", () => hideHoverTip({ clearPressed: true }));
document.addEventListener("visibilitychange", () => {
  if (document.hidden) hideHoverTip();
});
/* 刷新/卸载时补收壳原生浮签（2026-12-16 追加）：壳的 tipWin 是非焦点 flyout，
 * 不随页面刷新自己消失；旧页没有离开收口时，F5 后壳里的浮签会留在屏幕上。
 * 新页启动先收一次残留；旧页 pagehide/beforeunload 再无条件收一次（不依赖 nativeShown，
 * 防止异常时页面状态与壳不一致）。普通浏览器没有 window.mygo，全程静默跳过。 */
let startupNativeTipCleaned = false;
function clearStaleNativeTip() {
  if (startupNativeTipCleaned) return;
  if (typeof window.mygo?.call !== "function") return;
  startupNativeTipCleaned = true;
  shellHideTip();
}
clearStaleNativeTip();
window.addEventListener("pageshow", onHoverTipPageShow);
window.addEventListener("load", clearStaleNativeTip);
document.addEventListener("DOMContentLoaded", clearStaleNativeTip);
let pageLeaveTipCleaned = false;
function onHoverTipPageShow() {
  pageLeaveTipCleaned = false;
  clearStaleNativeTip();
}
function onHoverTipPageLeave() {
  if (pageLeaveTipCleaned) return;
  pageLeaveTipCleaned = true;
  if (typeof window.mygo?.call === "function") {
    // 下面 hideHoverTip 看到 nativeShown=false 就不会再发一次，避免 pagehide/beforeunload 重复
    hoverTipState.nativeShown = false;
    shellHideTip();
  }
  hideHoverTip();
}
window.addEventListener("pagehide", onHoverTipPageLeave);
window.addEventListener("beforeunload", onHoverTipPageLeave);

/**
 * 模型目录投影。
 * - 不传 `chat`：全局默认（设置页默认模型卡 / 供应商变化后的刷新）；
 * - 传 `chat`：这条会话自己的模型 + 档位（2026-11-19 会话级模型切换）。
 */
async function fetchModelCatalog(chatId = "") {
  const query = chatId ? `?chat=${encodeURIComponent(chatId)}` : "";
  const response = await request(`/api/v1/agent/model${query}`, { cache: "no-store" });
  // 群聊 / 特殊会话不是普通 durable 会话：查不到就退回全局投影，别让 pill / 抽屉打不开。
  if (response.status === 404 && chatId) {
    const fallback = await request("/api/v1/agent/model", { cache: "no-store" });
    if (!fallback.ok) throw new Error(`HTTP ${fallback.status}`);
    const body = await fallback.json();
    // 查不到这条会话（群聊 / 特殊会话）：明确标成"非本会话"，pill 走全局切换。
    body.session = false;
    return body;
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** pill 文字：只留模型名（2026-11-13 用户口径：供应商不必显示，思考档也不再挂小点） */
function modelLabel(catalog) {
  const current = catalog && catalog.current;
  if (!current) return "未配置模型";
  return current.modelId;
}

/** 完整标签（供应商 + 模型）：只给悬停 title / 提示用，不进 pill 文字 */
function modelFullLabel(catalog) {
  const current = catalog && catalog.current;
  if (!current) return "未配置模型";
  const provider = (catalog.providers || []).find((item) => item.id === current.providerId);
  return `${provider ? provider.name : current.providerId} · ${current.modelId}`;
}

/** pill 文字滚动（2026-11-05，ZCode RollingToolbarLabel 同拍 200ms）：
 *  换模型时旧字向上滚出淡去、新字从下方滚入。外层 span 是裁切罩
 *  （沿用 .composer-pill > span 的 overflow），真正动的是内层 .pill-label-text。
 *  文字没变（例行刷新）不播。 */
function setModelPillLabel(text) {
  const wrap = el.modelPillLabel;
  if (!wrap) return;
  const current = wrap.querySelector(".pill-label-text");
  if ((current ? current.textContent : wrap.textContent) === text) return;
  const enter = document.createElement("span");
  enter.className = "pill-label-text";
  enter.textContent = text;
  if (!current || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    wrap.replaceChildren(enter);
    return;
  }
  const exit = document.createElement("span");
  exit.className = "pill-label-text pill-label-exit";
  exit.setAttribute("aria-hidden", "true");
  exit.textContent = current.textContent;
  enter.classList.add("pill-label-enter");
  wrap.replaceChildren(enter, exit);
  // 播完归位：enter 摘掉动画类，exit 拆走；定时器兜底 animationend 丢失
  const clean = () => {
    enter.classList.remove("pill-label-enter");
    exit.remove();
  };
  enter.addEventListener("animationend", clean, { once: true });
  setTimeout(() => { if (exit.isConnected) clean(); }, 300);
}

function updateModelPill(catalog = state.modelCatalog) {
  if (!el.modelPillLabel) return;
  setModelPillLabel(modelLabel(catalog));
  updatePillThink(catalog);
}

/** pill 上的思考强度小字（2026-11-26）：当前会话的档 + 该模型支持域。
 *  - 当前档优先读目录里的 `thinking`（服务端说的实际值），没有才退回 localStorage；
 *  - 档位列表优先读目录级 `thinkingLevels`，没有才按当前模型行找；
 *  - 支持域 < 2 档（含空）不显示：没什么可调的，不摆装饰。
 *  改档路径 chooseCurrentThinking 会先把 state.modelCatalog.thinking 同步成落地值再调
 *  updateModelPill，否则这里会读到目录里的旧档。 */
function updatePillThink(catalog = state.modelCatalog) {
  const node = el.modelPillThink;
  const level = typeof catalog?.thinking === "string" ? catalog.thinking : currentThinking();
  const model = findCatalogModel(catalog, catalog?.current);
  const levels =
    Array.isArray(catalog?.thinkingLevels) && catalog.thinkingLevels.length
      ? catalog.thinkingLevels
      : model && Array.isArray(model.thinkingLevels)
        ? model.thinkingLevels
        : [];
  const show = levels.length >= 2;
  if (node) {
    // 分隔符进文本（· 低）：innerText 读得到，也省一层伪元素；不占 pill 的额外高度
    node.textContent = show ? `· ${THINKING_LABELS[level] || level}` : "";
    node.hidden = !show;
  }
  // pill 的可读名带上模型名与思考档（主对话页的 data-tip 悬停提示已整体退役，
  // 这里只写 aria-label，保留原来「切换模型」这个动作语义）
  el.modelPill?.setAttribute(
    "aria-label",
    show
      ? `切换模型（下一轮生效）：${modelLabel(catalog)} · ${THINKING_LABELS[level] || level}`
      : `切换模型（下一轮生效）：${modelLabel(catalog)}`,
  );
}

async function refreshModelPill(chatId = state.conversationId || "") {
  try {
    const catalog = await fetchModelCatalog(chatId);
    // 切会话是异步的：旧会话的响应不许盖到新会话的 pill 上。
    if (chatId !== (state.conversationId || "")) return;
    // 新会话屏：本地 pending 选择优先于全局默认（还没落盘，服务端不知道它）。
    // 回滚 CHAT_SESSION_MODEL=false 时 sessionModel=false，pill 回到全局。
    if (
      !chatId &&
      state.pendingModel &&
      catalog.sessionModel !== false &&
      catalog.session !== false
    ) {
      catalog.current = { ...state.pendingModel };
    }
    // 2026-11-19：档位是会话级的；服务端返回什么，pill 就显示什么。
    if (typeof catalog?.thinking === "string") {
      localStorage.setItem(KEY_THINKING, catalog.thinking);
    }
    state.modelCatalog = catalog;
    updateModelPill();
  } catch (error) {
    if (error.message !== "forbidden") updateModelPill(null);
  }
}

function closeModelMenu() {
  if (!el.modelMenu) return;
  closePopover(el.modelMenu, el.modelPill);
}

/** 模型行兼容两种形状：新的 `{id, thinkingLevels}` 与旧的裸字符串（后端未上线时兜底） */
function normalizeModelRow(row) {
  if (typeof row === "string") {
    return { id: row, thinkingLevels: ["off", "low", "high"], contextWindow: null, maxTokens: null };
  }
  if (!row || typeof row.id !== "string") return null;
  const declared = Array.isArray(row.thinkingLevels) ? row.thinkingLevels : [];
  const levels = THINKING_LEVELS.filter((level) => declared.includes(level));
  return {
    id: row.id,
    thinkingLevels: levels.length ? levels : ["off", "low", "high"],
    contextWindow: Number.isFinite(row.contextWindow) ? row.contextWindow : null,
    maxTokens: Number.isFinite(row.maxTokens) ? row.maxTokens : null,
  };
}

/** 菜单里能上分段行的供应商：凡有模型的都上（2026-11-05）。
 *  没 key 的段照常显示，沿用「缺 env」徽标；点它的模型也能切（服务端允许），
 *  成功后 toast 提醒去环境里补 key。全家都 keyless 时菜单照样能看。 */
function menuProviders(catalog) {
  return (catalog.providers || []).filter(
    (provider) => Array.isArray(provider.models) && provider.models.length > 0,
  );
}

/** 打开时的落点：当前供应商 > 上次看的 > 第一家；点段则钉在点的那家 */
function resolveMenuProvider(catalog, providers, preferredId) {
  const currentId = (catalog.current && catalog.current.providerId) || "";
  const wanted = preferredId || currentId || localStorage.getItem(KEY_MODEL_PROVIDER) || "";
  return providers.find((provider) => provider.id === wanted) || providers[0];
}

function renderModelMenu(catalog, preferredProviderId, menu = el.modelMenu) {
  if (!menu) return;
  menu.replaceChildren();  const current = catalog.current || null;
  const providers = menuProviders(catalog);
  if (!providers.length) {
    const row = document.createElement("div");
    row.className = "model-menu-empty";
    row.textContent = "还没有可选模型：到设置 → 模型里添加供应商";
    menu.append(row);
    return;
  }
  const active = resolveMenuProvider(catalog, providers, preferredProviderId);

  // 供应商分段（D2）：一次只看一家，点段只换筛、不发请求；没有「全部」段
  const rail = document.createElement("div");
  rail.className = "provider-seg";
  rail.setAttribute("role", "group");
  rail.setAttribute("aria-label", "供应商");
  for (const provider of providers) {
    const opt = document.createElement("button");
    opt.type = "button";
    opt.className = "provider-opt";
    opt.dataset.provider = provider.id;
    opt.setAttribute("aria-pressed", String(provider.id === active.id));
    opt.setAttribute("data-tip", provider.name || provider.id);
    const name = document.createElement("span");
    name.textContent = provider.name || provider.id;
    opt.append(name);
    if (!provider.hasKey) {
      const badge = document.createElement("span");
      badge.className = "model-menu-warn";
      badge.textContent = "缺 env";
      opt.append(badge);
    }
    opt.addEventListener("click", () => {
      if (provider.id === active.id) return;
      localStorage.setItem(KEY_MODEL_PROVIDER, provider.id);
      renderModelMenu(catalog, provider.id, menu);
      // 重渲染换掉了刚点的按钮：焦点跟到新段上，键盘 Tab 还能继续走
      menu.querySelector('.provider-opt[aria-pressed="true"]')?.focus();
      // 宿主（对话快捷设置面板）靠这个事件同步「加到：某家」标签；模型菜单无人监听，无害
      menu.dispatchEvent(new CustomEvent("providerchange", { bubbles: true }));
    });
    rail.append(opt);
  }
  menu.append(rail);

  // 只列这一家的模型：分组头省了，段上已经写明是哪家
  for (const raw of active.models) {
    const model = normalizeModelRow(raw);
    if (!model) continue;
    const selected = Boolean(current && current.providerId === active.id && current.modelId === model.id);

    // 行 = 模型名（可点）；思考强度不再挂在行里，统一进菜单底部的常驻条
    const row = document.createElement("div");
    row.className = "model-row";
    // 统一写 "1"/"0"：CSS 当前行样式与 syncThinkingSegments / 焦点回位选择器都按 "1" 找
    // （原来写 "true"/"false"，那两处从来没命中过）
    row.dataset.current = selected ? "1" : "0";
    row.setAttribute("role", "none");

    const item = document.createElement("button");
    item.type = "button";
    item.className = "model-item";
    item.setAttribute("role", "menuitemradio");
    item.setAttribute("aria-checked", String(Boolean(selected)));
    const contextText = model.contextWindow ? formatTokenCount(model.contextWindow) : "";
    item.setAttribute(
      "data-tip",
      `${active.name || active.id} · ${model.id}${contextText ? ` · ${contextText} 上下文` : ""}`,
    );
    const name = document.createElement("span");
    name.className = "model-name";
    name.textContent = model.id;
    item.append(name);
    if (contextText) {
      const meta = document.createElement("span");
      meta.className = "model-meta";
      meta.textContent = `上下文 ${contextText}`;
      item.append(meta);
    }
    // 选中行不放 ✓（2026-11-05 用户口径，同 cindy UnifiedModelRow 的裁决）：
    // 选中态已有强调色 + 加粗，再挂勾是重复信号
    // 选中后菜单不关：就地重渲染，档位分段跟着当前模型刷新（D2 的「先选模型再选强度」）
    item.addEventListener("click", () => {
      void chooseModel(active, model.id, model.thinkingLevels, { keepOpen: true, menu });
    });
    row.append(item);
    menu.append(row);
  }

  /* 思考强度（2026-11-14 用户口径：选模型时一定要在这个界面看得见）。
   * 原来分段只挂在「当前模型那一行」里，浏览别家供应商时整块消失，只剩四个没有标题的
   * 小按钮；现在改成菜单底部常驻一条，带「思考强度」标签、跟着当前模型的支持域重建。
   * 位置 sticky 贴底：模型再多也不用滚到底才看得见。设置页的「更换」弹层仍标
   * data-no-thinking（那里只换默认模型，思考强度是会话级偏好），不进这条。 */
  const foot = thinkingFoot(catalog, menu);
  if (foot) {
    // 常驻条是 sticky 覆盖在滚动口底部的：末尾垫一段等高空白，最后一行才能滚到
    // 条上方，不会被永久裁掉半行（2026-11-14 实测 7 行时最后一行的下沿被压住）。
    const spacer = document.createElement("div");
    spacer.className = "think-spacer";
    spacer.setAttribute("aria-hidden", "true");
    spacer.hidden = true;
    menu.append(spacer, foot);
    scheduleThinkSpacerSync(menu);
  }
}

/** 只有内容真的溢出时才给末尾留白：短菜单不摆一截空档。
 *  先量「没有 spacer」时是否溢出，再决定显不显示，避免 spacer 自己把高度撑出溢出。 */
function syncThinkSpacer(menu) {
  const spacer = menu?.querySelector?.(".think-spacer");
  if (!spacer || !menu.getClientRects().length) return;
  spacer.hidden = true;
  const overflow = menu.scrollHeight > menu.clientHeight + 1;
  spacer.hidden = !overflow;
}

function scheduleThinkSpacerSync(menu) {
  if (!menu || menu.hidden) return;
  requestAnimationFrame(() => syncThinkSpacer(menu));
}

/** 当前模型在整份目录里的行：浏览别家供应商时，档位仍按当前模型的支持域画 */
function findCatalogModel(catalog, current) {
  if (!current) return null;
  for (const provider of catalog.providers || []) {
    for (const raw of provider.models || []) {
      const model = normalizeModelRow(raw);
      if (model && model.id === current.modelId) return model;
    }
  }
  return null;
}

/** 菜单底部的常驻档位条；只有「能调」的模型才出现（单档 / 无档不摆假控件）。
 *  2026-11-21 用户拍板 B·填充滑轨（对比页三版挑的）翻掉分段按钮，滑块本体抽到
 *  thinking-slider.js（2026-11-23 设置页默认模型卡复用同一件）；
 *  换模型重开菜单时 levels 跟着重画（只支持两档的自动退化成双态）。 */
function thinkingFoot(catalog, menu) {
  if (!menu || menu.dataset.noThinking === "1") return null;
  const model = findCatalogModel(catalog, catalog.current);
  const levels = model && Array.isArray(model.thinkingLevels) ? model.thinkingLevels : [];
  if (levels.length < 2) return null;

  const foot = document.createElement("div");
  foot.className = "think-foot";
  foot.setAttribute("role", "group");
  foot.setAttribute("aria-label", "思考强度");

  const label = document.createElement("span");
  label.className = "think-foot-label";
  label.textContent = "思考强度";
  // 不枚举档位（2026-11-26 补 max 后档数会变，写死「低 / 中 / 高」就是说谎）
  label.setAttribute("data-tip", "只作用于当前会话：关 = 直接答；档位越高想得越多。改完下一轮生效。");

  const { slider } = createThinkingSlider({
    levels,
    level: currentThinking(),
    ariaLabel: "思考强度",
    onCommit: (next) => void chooseCurrentThinking(next),
  });
  foot.append(label, slider);
  return foot;
}

async function toggleModelMenu() {
  if (!el.modelMenu) return;
  if (popoverOpen(el.modelMenu)) {
    closeModelMenu();
    return;
  }
  el.modelPill.disabled = true;
  const chatId = state.conversationId || "";
  try {
    // 每次打开都现拉：不缓存陈旧目录（审查 S2）；带 chat = 本会话模型。
    const catalog = await fetchModelCatalog(chatId);
    if (chatId !== (state.conversationId || "")) return;
    if (!chatId && state.pendingModel) {
      catalog.current = { ...state.pendingModel };
    }
    if (typeof catalog?.thinking === "string") {
      localStorage.setItem(KEY_THINKING, catalog.thinking);
    }
    state.modelCatalog = catalog;
    // 回滚 CHAT_SESSION_MODEL=false 时服务端回 sessionModel:false；群聊 / 特殊会话回 session:false。
    // 两种都让 pill 回到旧的全局切换。
    el.modelMenu.dataset.scope =
      catalog.sessionModel === false || catalog.session === false ? "global" : "session";
    updateModelPill();
    renderModelMenu(catalog);
    openPopover(el.modelMenu, el.modelPill);
    scheduleThinkSpacerSync(el.modelMenu);
  } catch (error) {
    if (error.message !== "forbidden") toast("拿不到模型清单");
  } finally {
    el.modelPill.disabled = false;
  }
}

/**
 * 选一个模型。scope（2026-11-19 会话级模型切换）：
 * - session：只改当前会话；新会话屏还没有 id，先记 pendingModel，随第一条消息建会话；
 * - global：设置页默认模型卡（写 `.data/runtime.json`，只影响之后新建的会话）。
 * 菜单宿主上的 `data-scope` 决定走哪条；缺省 global。
 */
async function chooseModel(provider, modelId, levels, { keepOpen = false, menu = null } = {}) {
  if (!keepOpen) closeModelMenu();
  const host = menu || el.modelMenu;
  const scope = host?.dataset.scope === "session" ? "session" : "global";
  try {
    let providerId = provider.id;
    let selectedId = modelId;

    if (scope === "session" && state.conversationId) {
      const response = await request(
        `/api/v1/agent/chat/${encodeURIComponent(state.conversationId)}/model`,
        {
          method: "POST",
          body: JSON.stringify({ providerId: provider.id, modelId }),
        },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        toast(`没切成：${data.message || data.error || `HTTP ${response.status}`}`);
        return false;
      }
      providerId = data.provider || provider.id;
      selectedId = data.model || modelId;
      state.modelCatalog = {
        ...(state.modelCatalog || {}),
        current: { providerId, modelId: selectedId },
        ...(typeof data.thinking === "string" ? { thinking: data.thinking } : {}),
        ...(Array.isArray(data.thinkingLevels) && data.thinkingLevels.length
          ? { thinkingLevels: data.thinkingLevels }
          : {}),
      };
      // 服务端按新模型支持域 clamp 了档位；pill 跟着显示实际值。
      if (typeof data.thinking === "string") {
        localStorage.setItem(KEY_THINKING, data.thinking);
      }
      updateModelPill();
      toast(
        provider.hasKey === false
          ? "已切换；该供应商缺 API Key，聊天前请在服务端环境设置对应变量"
          : `下一轮起这条会话用 ${provider.name || providerId} · ${selectedId}`,
      );
    } else if (scope === "session") {
      // 新会话屏：先记本地，不发全局；第一条消息建会话时随 ChatRequest.model 带上。
      state.pendingModel = { providerId: provider.id, modelId };
      state.modelCatalog = {
        ...(state.modelCatalog || {}),
        current: { providerId, modelId },
      };
      // 新模型支持域决定 pill 上可选的思考档；选不了就落回 ≤ 当前档。
      if (Array.isArray(levels) && levels.length) {
        localStorage.setItem(KEY_THINKING, clampThinking(currentThinking(), levels));
      }
      updateModelPill();
      toast(
        provider.hasKey === false
          ? "新会话将使用该模型；它缺 API Key，聊天前请在服务端环境设置对应变量"
          : `新会话将使用 ${provider.name || provider.id} · ${modelId}`,
      );
    } else {
      // 全局默认：设置页默认模型卡 / 兼容旧入口。
      const response = await request("/api/v1/agent/model", {
        method: "POST",
        body: JSON.stringify({ providerId: provider.id, modelId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        toast(`没切成：${data.message || data.error || `HTTP ${response.status}`}`);
        return false;
      }
      providerId = data.provider || provider.id;
      selectedId = data.model || modelId;
      state.modelCatalog = {
        ...(state.modelCatalog || {}),
        current: { providerId, modelId: selectedId },
      };
      // 服务端换模型会把不支持的档位落回 ≤ 当前档（off 兜底），本地跟着对齐。
      if (Array.isArray(levels) && levels.length) {
        localStorage.setItem(KEY_THINKING, clampThinking(currentThinking(), levels));
      }
      updateModelPill();
      toast(
        provider.hasKey === false
          ? "已切换；该供应商缺 API Key，聊天前请在服务端环境设置对应变量"
          : `下一轮起用 ${provider.name || providerId} · ${selectedId}`,
      );
    }

    // 菜单没关就就地重渲染：✓ 挪到新行、档位分段出现（D2：先选模型再选强度）
    if (keepOpen && host) {
      renderModelMenu(state.modelCatalog, providerId, host);
      // 重渲染把刚点的按钮换掉了：焦点跟到新行，键盘 Tab 能直接进档位
      host.querySelector('.model-row[data-current="1"] .model-item')?.focus();
    }
    // 宿主同步钩子（2026-11-08）：抽屉主选的触发钮靠 modelchange 把名字跟上去
    host?.dispatchEvent(new CustomEvent("modelchange", { bubbles: true }));
    return true;
  } catch (error) {
    if (error.message !== "forbidden") toast(`没切成：${error.message}`);
    return false;
  }
}

/** 当前模型换档：菜单不关，选中态就地刷新；pill 的模型名 / 思考档跟着改。
 *  setThinkingLevel 先写 localStorage、/mode 回来若被 clamp 还会再改一次，所以这里
 *  把目录里的 `thinking` 也同步成落地值——否则 updatePillThink 读到目录里的旧档，
 *  pill 会停在换档前的档位（目录下一次现拉才会覆盖它）。 */
async function chooseCurrentThinking(level) {
  if (level === currentThinking()) return;
  await setThinkingLevel(level);
  if (state.modelCatalog) {
    state.modelCatalog = { ...state.modelCatalog, thinking: currentThinking() };
  }
  updateModelPill();
}

export { TIP_SHOW_DELAY_MS, adoptAllTitleTips, adoptTitleTip, chooseCurrentThinking, chooseModel, closeModelMenu, fetchModelCatalog, findCatalogModel, hideHoverTip, hoverTipState, menuProviders, modelFullLabel, modelLabel, normalizeModelRow, refreshModelPill, renderModelMenu, resolveMenuProvider, setModelPillLabel, showHoverTip, thinkingFoot, toggleModelMenu, updateModelPill, watchTitleAttribute };
