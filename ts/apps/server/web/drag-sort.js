/**
 * 纵向列表拖拽排序（2026-11-29 建，2026-11-30 加落点占位与 FLIP）
 *
 * 为什么不用 HTML5 DnD：drag 的幽灵图在 WebView 里样式不受控，dragover 坐标还要自己算，
 * 拖完那一下的 click 也得另外压。pointer 事件把「按下 → 移动 → 松手」握在手里，
 * 点击抑制和取消恢复都能自己决定。
 *
 * 触屏不启用（`pointerType === "touch"`）：那个手势归滚动，抢了列表就滚不动了；
 * 手机端有独立客户端，这里只服务桌面 / WebView 的鼠标与触控笔。
 *
 * 2026-11-30：原行不再跟着指针跳，而是留在列表里当**落点占位**（内容透明、只画一块
 * 浅色槽），另起一张跟手的影子（`.drag-ghost`）；占位移动时其余行用 FLIP 滑过去。
 * 这样「松手会插到哪」在拖的时候一直看得见，也不会整行瞬移。
 *
 * 用法：
 *   makeSortable(container, {
 *     item: ".proj-row.is-project",       // 参与排序的直接子节点
 *     ignore: ".proj-act",                // 这些子元素上按下不开始拖（行内按钮）
 *     idOf: (node) => node.dataset.projectId,
 *     onDrop: (ids) => { ... },           // 松手时按新 DOM 顺序回调；取消不调
 *   });
 *
 * 容器会被反复 replaceChildren（侧栏每次刷新都重建）：监听只绑一次（WeakMap），
 * 选项每次调用覆盖，回调里读 state.options，所以换选项不用重新绑。
 */

const bindings = new WeakMap();

/** 拖动阈值（px）：低于它算点击，不算拖。 */
const DRAG_THRESHOLD = 4;
/** 其余行让位的动画时长；太长会跟不上指针，太短等于瞬移。 */
const SHIFT_MS = 160;
const SHIFT_EASE = "cubic-bezier(.2, .7, .2, 1)";

/** 上次给哪几行跑过让位动画（重复移动时先取消，从当前位置接着算）。 */
let shiftAnimations = new WeakMap();

function shiftTo(nodes, beforeTop) {
  for (const node of nodes) {
    for (const anim of shiftAnimations.get(node) || []) anim.cancel();
    const dy = beforeTop.get(node) - node.getBoundingClientRect().top;
    if (Math.abs(dy) < 0.5) continue;
    const anim = node.animate(
      [{ transform: `translateY(${dy}px)` }, { transform: "none" }],
      { duration: SHIFT_MS, easing: SHIFT_EASE },
    );
    const list = shiftAnimations.get(node) || [];
    list.push(anim);
    shiftAnimations.set(node, list);
    anim.finished.catch(() => {}).finally(() => {
      const now = shiftAnimations.get(node);
      if (now) shiftAnimations.set(node, now.filter((item) => item !== anim));
    });
  }
}

function topsOf(nodes) {
  const map = new Map();
  for (const node of nodes) map.set(node, node.getBoundingClientRect().top);
  return map;
}

export function makeSortable(container, options) {
  const bound = bindings.get(container);
  if (bound) {
    bound.options = options;
    return;
  }
  const state = { options };
  bindings.set(container, state);

  /** @type {null | {
   *   row: HTMLElement, pointerId: number, startY: number, active: boolean,
   *   original: HTMLElement[], endAnchor: Node | null, ghost: HTMLElement | null,
   *   grabX: number, grabY: number
   * }} */
  let drag = null;

  const itemsOf = () =>
    Array.from(container.children).filter((node) => node.matches?.(state.options.item));

  // 拖完的 pointerup 之后浏览器还会派发一次 click（落在行上），那一下不能当成「点行切换项目」。
  // 用一次性捕获监听吃掉；万一这次拖动没有跟 click，就在下一次 pointerdown 时清掉，
  // 不会把之后某次真正的点击白白吞掉。
  let swallowClick = null;
  const dropSwallow = () => {
    if (!swallowClick) return;
    document.removeEventListener("click", swallowClick, true);
    swallowClick = null;
  };
  const swallowNextClick = () => {
    dropSwallow();
    swallowClick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      dropSwallow();
    };
    document.addEventListener("click", swallowClick, true);
  };
  document.addEventListener("pointerdown", dropSwallow, true);

  /** 拖动中挂 window 捕获：Esc 取消。不挂在行上——指针捕获不保证焦点落在行里，
   *  在真实页面里试过 focus 会停在 body，Esc 就漏了。 */
  const onEscape = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    finish(false);
  };
  const armEscape = () => window.addEventListener("keydown", onEscape, true);
  const disarmEscape = () => window.removeEventListener("keydown", onEscape, true);

  container.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (event.pointerType === "touch") return;
    const row = event.target.closest?.(state.options.item);
    if (!row || row.parentElement !== container) return;
    if (state.options.ignore && event.target.closest(state.options.ignore)) return;
    const items = itemsOf();
    if (items.length < 2) return;
    // 抓点按按下那一刻算：等过了 4px 阈值再算的话，影子会跟着多出来的位移往下跳一格
    const rect = row.getBoundingClientRect();
    drag = {
      row,
      pointerId: event.pointerId,
      startY: event.clientY,
      active: false,
      original: items,
      // 取消时按这个锚点把原顺序插回去（弹层里列表后面还有分隔线 / 底部按钮，
      // 直接 append 会把项目挪到它们后面）
      endAnchor: items[items.length - 1].nextSibling,
      ghost: null,
      grabX: event.clientX - rect.left,
      grabY: event.clientY - rect.top,
    };
  });

  container.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const row = drag.row;
    if (!drag.active) {
      if (Math.abs(event.clientY - drag.startY) < DRAG_THRESHOLD) return;
      const rect = row.getBoundingClientRect();
      drag.active = true;
      row.classList.add("is-dragging");
      container.classList.add("is-sorting");
      document.body.classList.add("is-drag-sorting");
      armEscape();
      const ghost = /** @type {HTMLElement} */ (row.cloneNode(true));
      ghost.classList.remove("is-dragging");
      ghost.classList.add("drag-ghost");
      ghost.removeAttribute("id");
      // 克隆行会带着同一份 data / aria：留着会让别处按 id 查节点时撞到两份
      ghost.removeAttribute("data-project-id");
      ghost.removeAttribute("aria-current");
      // 几何与皮都写内联：行自己的 .proj-row.is-project / [aria-current] 规则比 .drag-ghost
      // 更具体（position、底色都会被改回去），内联才是稳的那一层。
      // 比原行窄 8px、抬 5px：留出落点槽的边，松手前一直看得见会插到哪。
      Object.assign(ghost.style, {
        position: "fixed",
        left: "0",
        top: "0",
        zIndex: "90",
        pointerEvents: "none",
        cursor: "grabbing",
        width: `${Math.max(80, rect.width - 8)}px`,
        height: `${rect.height}px`,
        boxSizing: "border-box",
        background: "var(--surface)",
        border: "1px solid var(--composer-border)",
        borderRadius: "var(--r-sm)",
        boxShadow: "var(--shadow-menu)",
      });
      document.body.append(ghost);
      drag.ghost = ghost;
      try {
        row.setPointerCapture(event.pointerId);
      } catch {
        /* 捕获失败（节点刚被替换）：靠容器上的事件继续拖，能拖到哪算哪 */
      }
    }

    // 影子跟手（按按下时的抓点对齐，左 4px / 上抬 5px 给落点槽留边）
    if (drag.ghost) {
      drag.ghost.style.transform = `translate3d(${event.clientX - drag.grabX + 4}px, ${
        event.clientY - drag.grabY - 5
      }px, 0)`;
    }

    // 落点：按其余行的中线判断插到谁前面（不依赖指针底下是谁——影子盖着也不影响）
    const rest = itemsOf().filter((node) => node !== row);
    if (!rest.length) return;
    let anchor = null;
    for (const node of rest) {
      const box = node.getBoundingClientRect();
      if (event.clientY < box.top + box.height / 2) {
        anchor = node;
        break;
      }
    }
    const target = anchor || rest[rest.length - 1].nextSibling;
    if (row === target || row.nextSibling === target) return;

    // FLIP：先量视觉位置（含正在跑的让位动画），挪完再按差值反向补一帧滑回去
    const before = topsOf(rest);
    container.insertBefore(row, target);
    shiftTo(rest, before);
  });

  const finish = (commit) => {
    const current = drag;
    drag = null;
    if (!current || !current.active) return;
    current.ghost?.remove();
    disarmEscape();
    current.row.classList.remove("is-dragging");
    container.classList.remove("is-sorting");
    document.body.classList.remove("is-drag-sorting");
    if (!commit) {
      // Esc / 指针被系统取消：把节点放回拖动前的顺序，不发请求。
      const before = topsOf(current.original);
      for (const node of current.original) {
        container.insertBefore(
          node,
          current.endAnchor?.parentNode === container ? current.endAnchor : null,
        );
      }
      shiftTo(current.original, before);
      return;
    }
    swallowNextClick();
    const ids = itemsOf()
      .map((node) => state.options.idOf(node))
      .filter((id) => typeof id === "string" && id);
    if (ids.length) state.options.onDrop?.(ids);
  };

  container.addEventListener("pointerup", () => finish(true));
  container.addEventListener("pointercancel", () => finish(false));
}
