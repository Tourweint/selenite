/**
 * 侧栏列表的绿色选中块（2026-11-26）
 *
 * 执事列表（展开侧栏与收起轨道的悬停卡）、项目列表共用：在 .roster 容器后面
 * 垫一块 accent-soft 的胶囊，位置由当前行（`aria-current="true"`）的
 * offsetTop / offsetHeight 写进 --sel-y / --sel-h；过渡在 style-13。
 *
 * 为什么单开一个模块：`partner-roster` / `project-switch` 都要用它，而
 * `rail-card` 已经反向 import 它们（renderRoster / project-modal）。把这块
 * 不依赖任何业务模块的小函数抽出来，避免再加两条环。
 *
 * 2026-12-12：会话目录的选中滑行块（chat-plate.js）复用同一份「目标行余量」判断
 * 与弹簧常量——同样是 overflow-y:auto 的列表，贴边时过冲会被裁掉。
 */

/* 弹簧的峰值过冲约是移动距离的 9.8%（旧曲线 cubic-bezier(.34,1.56,.64,1) 实测）；
   判断余量时按 10% + 1px 算，宁可少弹一次也不越界被裁。 */
export const SPRING_OVERSHOOT_RATIO = 0.1;
export const SPRING_OVERSHOOT_PAD = 1;

/** 选中块会被谁裁：列表自己滚就是列表，否则找最近一个非 visible 的祖先（收起轨道的卡是弹层）。 */
function clipOf(list) {
  if (getComputedStyle(list).overflowY !== "visible") return list;
  for (let node = list.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowY !== "visible") return node;
  }
  return list;
}

/**
 * 目标行在「移动方向」上还有多少可见余量（px）。
 * down = 目标行在当前行下面（过冲会落在目标行下方）。
 * 边界取容器的 padding box（padding 里的过冲是可见的）；列表前后还有兄弟
 * （悬停卡的底部入口等）时，边界收在列表自身，别让高亮块盖过去。
 */
export function roomFor(list, row, down) {
  const clip = clipOf(list);
  const listRect = list.getBoundingClientRect();
  const clipRect = clip.getBoundingClientRect();
  const clipStyle = getComputedStyle(clip);
  const borderTop = parseFloat(clipStyle.borderTopWidth) || 0;
  const borderBottom = parseFloat(clipStyle.borderBottomWidth) || 0;
  // 列表自己滚：行位置要减 scrollTop；由外层弹层滚：列表 rect 已经跟着移，不用再减
  const rowTop = listRect.top + row.offsetTop - (clip === list ? list.scrollTop : 0);
  const rowBottom = rowTop + row.offsetHeight;
  const topLimit = list.previousElementSibling ? listRect.top : clipRect.top + borderTop;
  const bottomLimit = list.nextElementSibling ? listRect.bottom : clipRect.bottom - borderBottom;
  return down ? bottomLimit - rowBottom : rowTop - topLimit;
}

/**
 * 按容器里的当前行落位。列表隐藏（窄屏收起态 .sidebar-inner 是 display:none）时
 * 量不到行位置，先收掉，等展开时由 shell.js 补画。
 * 第一次出现（新建列表 / 之前没有选中）先落位再淡入；之后的当前行变化：
 * 移动方向上有足够余量才加 is-current-spring（带过冲），否则用默认的不过冲缓动。
 * @param {Element|null} list 带 .roster 的容器
 */
export function paintCurrentPill(list) {
  if (!list) return;
  if (!list.getClientRects().length) {
    list.classList.remove("is-current-visible", "is-current-spring");
    return;
  }
  const row = list.querySelector(':scope > .side-item[aria-current="true"]');
  if (!row) {
    list.classList.remove("is-current-visible", "is-current-spring");
    return;
  }
  const first = !list.classList.contains("is-current-visible");
  const nextY = row.offsetTop;
  const prevY = parseFloat(list.style.getPropertyValue("--sel-y"));
  let spring = false;
  if (!first && Number.isFinite(prevY)) {
    const dy = nextY - prevY;
    if (Math.abs(dy) > 2) {
      const room = roomFor(list, row, dy > 0);
      spring = room >= Math.abs(dy) * SPRING_OVERSHOOT_RATIO + SPRING_OVERSHOOT_PAD;
    }
  }
  list.classList.toggle("is-current-spring", spring);
  list.style.setProperty("--sel-y", `${nextY}px`);
  list.style.setProperty("--sel-h", `${row.offsetHeight}px`);
  list.classList.add("is-current-visible");
  if (first) {
    list.classList.add("is-current-instant");
    requestAnimationFrame(() => list.classList.remove("is-current-instant"));
  }
}
