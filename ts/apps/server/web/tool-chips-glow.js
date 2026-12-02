/**
 * 工作块的运行流光层（2026-12-01）。
 *
 * 以前整轮"还在跑"的持续动画挂在载体元素的 `::after` 上（R 块 / 折叠条 / 行尾
 * 「+N」），标记由 tool-chips.js 的 turn.syncCarrier 按 planCarrier 打。载体一换、
 * 一藏、一发牌，动画就跟着空窗：展开的牌还在排队（opacity 0）、点「+N」时真身
 * 被 visibility:hidden 而克隆还是透明的、收牌途中块先藏——这些时刻屏幕上会出现
 * 一段没有流光的时间，连续点几下就特别明显。
 *
 * 现在改成**每轮一个独立的流光层**：`.tchip-run-glow` 常驻在 `.flow` 上，整块
 * 动画跑在它自己的 `::after` 上（外层只负责定位，transform 不会被动画覆盖）。
 * 每帧按当前载体重新量一次 `getBoundingClientRect()`，发牌 / ghost 滑动时都能跟住；
 * 载体暂时不可见就 `hold`——钉在最后的位置上不跳不灭，`none` 才淡出。
 *
 * 分工：
 * - `planCarrier` / `resolveCarrierView`：纯函数判型，单测覆盖；
 * - `createRunGlow`：DOM 与 rAF 循环，只认传入的 turn / 组 API，不 import
 *   tool-chips.js（避免循环依赖）。载体标记（转圈图标、accent 配色、expand-in
 *   排除）仍由 tool-chips.js 打；rAF 里判型变了会回调 `turn.applyCarrierMarks`，
 *   让发牌延迟期结束、块真正露出来的那一帧也能补上标记。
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
 * 纯函数：只判型，不碰 DOM 也不量宽度——取 R、判可见在 createRunGlow。
 */
export function planCarrier({ hasRun, collapsed, runShown, pagerMore }) {
  if (!hasRun) return "none";
  if (collapsed) return "fold";
  if (runShown) return "chip";
  if (pagerMore) return "pager";
  return "fold";
}

/**
 * 流光层这一刻该跟谁（2026-12-01）。
 *
 * 比 planCarrier 多两个东西：载体"有没有效可见"由调用方量好传进来，判型结果
 * 多了 `hold`——有 run 块、但当前没有任何载体真的露着（发牌排队、+N 克隆冻结、
 * 折叠条滚出视口……）。`hold` 不换位置：流光钉在最后露过的地方，等下一个载体
 * 出现再接过去；这是修掉动画空窗的核心。
 */
export function resolveCarrierView({ hasRun, collapsed, chipVisible, pagerMore, pagerVisible, foldVisible }) {
  if (!hasRun) return "none";
  if (collapsed) return foldVisible ? "fold" : "hold";
  if (chipVisible) return "chip";
  if (pagerMore) return pagerVisible ? "pager" : "hold";
  return foldVisible ? "fold" : "hold";
}

/** 元素这一刻是不是真的看得见（虚线盒子 / visibility / 透明度都算）。 */
function effectivelyVisible(node) {
  if (!node) return false;
  if (!node.getClientRects().length) return false;
  const style = getComputedStyle(node);
  if (style.display === "none" || style.visibility === "hidden") return false;
  return (parseFloat(style.opacity) || 0) > 0.05;
}

/** 折叠条在滚动容器（.thread）的视口内：滚出屏幕的折叠条不算可用载体。 */
function foldInThreadView(foldEl) {
  const rect = foldEl.getBoundingClientRect();
  if (!rect.width && !rect.height) return false;
  const thread = typeof foldEl.closest === "function" ? foldEl.closest(".thread") : null;
  if (!thread) return rect.bottom > 0 && rect.top < window.innerHeight;
  const view = thread.getBoundingClientRect();
  return rect.bottom > view.top && rect.top < view.bottom;
}

/**
 * 一轮的流光层（元素常驻，不因载体切换重建）。
 *
 * @param {Element} host 这一轮的 `.flow`（createToolChips 记在 turn.host 上）
 * @param {object} turn createTurnWork 的返回值
 * @returns {{syncNow: () => object, destroy: () => void}}
 */
export function createRunGlow(host, turn) {
  const glow = document.createElement("div");
  glow.className = "tchip-run-glow";
  glow.setAttribute("aria-hidden", "true");
  host.append(glow);
  host.classList.add("has-run-glow");

  let raf = 0;
  let lastRect = null;
  let lastOpacity = 0;
  let lastKind = null;

  /** 取 R（跨组最后一枚 run 块）与这一刻的判型；只读 DOM，不写状态。 */
  const resolveNow = () => {
    let chip = null;
    let group = null;
    for (const item of turn.groups || []) {
      for (const candidate of item.allChips()) {
        if (candidate.dataset.state === "run") {
          chip = candidate;
          group = item;
        }
      }
    }
    const hasRun = Boolean(chip);
    const collapsed = Boolean(turn.collapsed);
    const chipVisible = hasRun && !collapsed && effectivelyVisible(chip);
    const pagerMore = Boolean(group && group.pagerIsMore());
    const pagerEl = group ? group.pagerViewEl() : null;
    const pagerVisible = Boolean(pagerEl && effectivelyVisible(pagerEl));
    const foldEl = turn.master ? turn.master.foldEl() : null;
    const foldVisible = Boolean(foldEl && effectivelyVisible(foldEl) && foldInThreadView(foldEl));
    const kind = resolveCarrierView({
      hasRun,
      collapsed,
      chipVisible,
      pagerMore,
      pagerVisible,
      foldVisible,
    });
    let targetEl = null;
    if (kind === "chip") targetEl = chip;
    else if (kind === "pager") targetEl = pagerEl;
    else if (kind === "fold") targetEl = foldEl;
    return { kind, chip, group, targetEl };
  };

  /**
   * 跟住目标；`hold` 不更新位置——保持最后露过的矩形与透明度。
   * 目标透明度直接取 computed opacity（发牌 / ghost 滑动的飞行值都在里面），
   * 下限 0.35：牌开始透明时流光别淡到看不见。
   */
  const render = (view) => {
    if (view.kind === "none") {
      glow.classList.add("is-idle");
      glow.style.opacity = "0";
      return;
    }
    glow.classList.remove("is-idle");
    if (view.kind === "hold") {
      if (lastRect) glow.style.opacity = String(lastOpacity);
      return;
    }
    const target = view.targetEl;
    if (!target) return;
    const hostRect = host.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    const left = rect.left - hostRect.left;
    const top = rect.top - hostRect.top;
    glow.style.left = `${left}px`;
    glow.style.top = `${top}px`;
    glow.style.width = `${rect.width}px`;
    glow.style.height = `${rect.height}px`;
    const opacity = Math.max(0.35, parseFloat(getComputedStyle(target).opacity) || 0);
    glow.style.opacity = String(opacity);
    lastRect = { left, top, width: rect.width, height: rect.height };
    lastOpacity = opacity;
  };

  const stopLoop = () => {
    if (!raf) return;
    cancelAnimationFrame(raf);
    raf = 0;
  };

  const destroy = () => {
    stopLoop();
    glow.remove();
    // 同一个 host 上可能还挂着别的轮的流光层（多轮共用 .flow 的极端情形）。
    if (!host.querySelector(".tchip-run-glow")) host.classList.remove("has-run-glow");
    if (turn.glow === api) turn.glow = null;
  };

  const tick = () => {
    raf = 0;
    if (!host.isConnected) {
      destroy();
      return;
    }
    const view = resolveNow();
    render(view);
    const changed = view.kind !== lastKind;
    lastKind = view.kind;
    // 判型变化往往晚于显式 syncCarrier（发牌排队期 opacity=0 → 亮出来才变 chip）：
    // 这一帧把载体标记补上，别让转圈图标要等下一次交互才出现。
    if (changed) turn.applyCarrierMarks?.(view);
    if (view.kind !== "none" && !raf) raf = requestAnimationFrame(tick);
  };

  const api = {
    /**
     * 立即解析一次并渲染，返回 {kind, chip, group, targetEl} 给 tool-chips.js 打
     * data 标记；有 run 块就确保 rAF 循环在跑，`none` 则停循环并淡出。
     */
    syncNow() {
      const view = resolveNow();
      render(view);
      lastKind = view.kind;
      if (view.kind === "none") stopLoop();
      else if (!raf && typeof requestAnimationFrame === "function") raf = requestAnimationFrame(tick);
      return view;
    },
    destroy,
  };
  return api;
}
