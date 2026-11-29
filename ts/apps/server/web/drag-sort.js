/**
 * 纵向列表拖拽排序（2026-11-29）
 *
 * 为什么不用 HTML5 DnD：drag 的幽灵图在 WebView 里样式不受控，dragover 坐标还要自己算，
 * 拖完那一下的 click 也得另外压。pointer 事件把「按下 → 移动 → 松手」握在手里，
 * 点击抑制和取消恢复都能自己决定。
 *
 * 触屏不启用（`pointerType === "touch"`）：那个手势归滚动，抢了列表就滚不动了；
 * 手机端有独立客户端，这里只服务桌面 / WebView 的鼠标与触控笔。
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

export function makeSortable(container, options) {
  const bound = bindings.get(container);
  if (bound) {
    bound.options = options;
    return;
  }
  const state = { options };
  bindings.set(container, state);

  /** @type {{row: HTMLElement, pointerId: number, startY: number, active: boolean, original: HTMLElement[]} | null} */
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

  container.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (event.pointerType === "touch") return;
    const row = event.target.closest?.(state.options.item);
    if (!row || row.parentElement !== container) return;
    if (state.options.ignore && event.target.closest(state.options.ignore)) return;
    const items = itemsOf();
    if (items.length < 2) return;
    drag = { row, pointerId: event.pointerId, startY: event.clientY, active: false, original: items };
  });

  container.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      if (Math.abs(event.clientY - drag.startY) < DRAG_THRESHOLD) return;
      drag.active = true;
      drag.row.classList.add("is-dragging");
      container.classList.add("is-sorting");
      document.body.classList.add("is-drag-sorting");
      try {
        drag.row.setPointerCapture(event.pointerId);
      } catch {
        /* 捕获失败（节点刚被替换）：靠容器上的事件继续拖，能拖到哪算哪 */
      }
    }
    const under = document.elementFromPoint(event.clientX, event.clientY);
    const hit = under?.closest?.(state.options.item) ?? null;
    if (!hit || hit === drag.row || hit.parentElement !== container) return;
    // 越过目标行中线就换位：直接挪节点，省掉占位符那套状态。
    const rect = hit.getBoundingClientRect();
    const after = event.clientY > rect.top + rect.height / 2;
    container.insertBefore(drag.row, after ? hit.nextSibling : hit);
    event.preventDefault();
  });

  const finish = (commit) => {
    const current = drag;
    drag = null;
    if (!current || !current.active) return;
    current.row.classList.remove("is-dragging");
    container.classList.remove("is-sorting");
    document.body.classList.remove("is-drag-sorting");
    if (!commit) {
      // Esc / 指针被系统取消：把节点放回拖动前的顺序，不发请求。
      for (const node of current.original) container.append(node);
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
  container.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !drag?.active) return;
    event.preventDefault();
    event.stopPropagation();
    finish(false);
  });
}
