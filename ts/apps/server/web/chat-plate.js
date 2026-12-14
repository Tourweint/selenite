/**
 * 侧栏会话目录的选中滑行块（2026-12-12）。
 *
 * 视觉与行为照 roster-pill.js（项目 / 执事列表的绿色选中块）与 .segmented-plate：
 * 一块 absolute 胶囊垫在行下面，translateY / height 由选中行（`.chat[aria-current="true"]`）
 * 的 offsetTop / offsetHeight 写进 --chat-plate-y / --chat-plate-h；切换会话时 CSS 弹簧
 * 把块从旧行滑到新行，首帧 / 整表重绘 / 组折叠结束直接落位（.is-chat-plate-instant）。
 *
 * 为什么是 #chats::before 而不是插一个节点：renderGroupedChats 每次整表
 * replaceChildren，插进去的节点会被重建，过渡在重建那一帧就断了；伪元素挂在
 * #chats 自身，整表重绘不影响它，位置变量续着写，过渡天然接得上。
 *
 * 选中行可以嵌在 .chat-folder-body 里（P4 按派发人分组）。.chats 设 position:relative
 * 后，行的 offsetTop 就是相对列表的布局坐标；行被折叠组裁掉（clientHeight 归零）
 * 时块收起，等组展开动画结束再落位（holdChatPlateDuringFold）。
 */

import { plateLayoutOf, plateShouldAnimate } from "./chat-plate-geometry.js";
import { el } from "./dom.js";
import { roomFor, SPRING_OVERSHOOT_PAD, SPRING_OVERSHOOT_RATIO } from "./roster-pill.js";

const PLATE_VISIBLE = "is-chat-plate-visible";
const PLATE_CLAMPED = "is-chat-plate-clamped";
const PLATE_INSTANT = "is-chat-plate-instant";

/** 上一次落位时的选中会话与几何；首帧为 null（首帧不滑入）。 */
let lastConv = null;
let lastLayout = null;
let mounted = false;
/** 正在播的组开合数：开合会改 #chats 高度，ResizeObserver 每帧回调，动画期间一律不落位。 */
let foldDepth = 0;

/**
 * 行是否真的看得见：行自己或任一祖先 clientHeight 归零（display:none、折叠组的
 * .chat-folder-body、收起的分区裁切层）就算不可见。只看 getBoundingClientRect
 * 不够——被 overflow:hidden 裁掉的元素仍然报自己的高度。
 */
function rowVisible(row, list) {
	for (let node = row; node; node = node.parentElement) {
		if (node.clientHeight === 0) return false;
		if (node === list) return true;
	}
	return false;
}

function hidePlate(list) {
	list.classList.remove(PLATE_VISIBLE, PLATE_CLAMPED);
}

/** 只挂一次：窗口 / 列表尺寸 / 字体变化都按「不滑」重新量。 */
function mount() {
	if (mounted) return;
	mounted = true;
	const resync = () => syncChatPlate({ animate: false });
	window.addEventListener("resize", resync);
	if (typeof ResizeObserver !== "undefined" && el.chats) {
		const observer = new ResizeObserver(resync);
		observer.observe(el.chats);
	}
	// 字体晚到会改行高：首帧量的是回退字体，落定后补量一次
	if (document.fonts?.ready) void document.fonts.ready.then(resync);
}

/**
 * 按当前选中行落位。
 * @param {{ animate?: boolean }} [options]
 *   animate 省略 = 自动：选中会话变了且位置真的挪了才滑（切会话）；显式 false 直切
 *   （resize / 整表重绘 / 组折叠结束）；显式 true 强制滑（当前没有调用方依赖）。
 */
export function syncChatPlate({ animate } = {}) {
	const list = el.chats;
	if (!list) return;
	mount();

	// 组开合动画中：行在连续位移，块先收起，等 holdChatPlateDuringFold 收尾时再落位
	if (foldDepth > 0) {
		hidePlate(list);
		return;
	}

	// 侧栏收起（.sidebar-inner display:none）量不到行：只收块，保留上次几何，
	// 展开后 shell.js 会再调一次，位置没变就不会播动画。
	if (!list.getClientRects().length) {
		hidePlate(list);
		return;
	}

	const row = list.querySelector('.chat[aria-current="true"]');
	const layout = row && rowVisible(row, list) ? plateLayoutOf(row) : null;
	if (!layout) {
		hidePlate(list);
		lastConv = null;
		lastLayout = null;
		return;
	}

	const conv = String(row.dataset.conv || "");
	const prev = lastLayout;
	const changed = conv !== lastConv;
	const should =
		animate === true || (animate === undefined && changed && plateShouldAnimate(prev, layout));

	// 位置没变（轮询重绘、别的组开合不影响这一行）：只确保可见，不重写变量——
	// 重写同一帧会打断正在跑的滑行过渡，切会话刚滑到一半就被按到终点。
	if (prev && !changed && !plateShouldAnimate(prev, layout)) {
		list.classList.add(PLATE_VISIBLE);
		return;
	}

	if (!should) {
		// 直切：先关过渡、写值、强制一次样式计算，下一帧再恢复，避免把这一帧的变化
		// 补成一次滑行（首帧从左上角滑进来就是这么来的）。
		list.classList.add(PLATE_INSTANT);
	} else {
		list.classList.remove(PLATE_INSTANT);
	}

	// 移动方向上余量不够时换成不过冲的减速曲线：.chats 是 overflow-y:auto，
	// 贴顶 / 贴底那一格弹簧的 9.8% 过冲会被裁掉（与 roster-pill 同一口径）。
	const dy = prev && should ? layout.y - prev.y : 0;
	const spring =
		should &&
		Math.abs(dy) > 2 &&
		roomFor(list, row, dy > 0) >= Math.abs(dy) * SPRING_OVERSHOOT_RATIO + SPRING_OVERSHOOT_PAD;
	list.classList.toggle(PLATE_CLAMPED, should && !spring);

	list.style.setProperty("--chat-plate-y", `${layout.y}px`);
	list.style.setProperty("--chat-plate-h", `${layout.h}px`);
	list.classList.add(PLATE_VISIBLE);

	if (!should) {
		void list.offsetWidth;
		requestAnimationFrame(() => list.classList.remove(PLATE_INSTANT));
	}

	lastConv = conv;
	lastLayout = layout;
}

/**
 * 组头开合（chats-list 的 onToggle）专用：开合动画期间行在连续位移，块跟着每帧
 * 追会打架，先收掉；动画结束（transitionend；reduced-motion 直接结束，另有
 * 300ms 兜底）再按最终布局直切落位——不在一半位置跳。
 * @param {Element|null} folder .chat-folder 节点
 */
export function holdChatPlateDuringFold(folder) {
	const list = el.chats;
	if (!list) return;
	const row = list.querySelector('.chat[aria-current="true"]');
	// 开合只影响组自身与它后面的行：选中行在它前面时块的位置不动，不用收。
	// （folder 在 row 前面 → row 跟着位移；folder 包含 row → 行可能被裁掉。）
	const affected =
		Boolean(row && folder) &&
		(folder.contains(row) ||
			Boolean(folder.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING));
	if (!affected) return;
	hidePlate(list);
	lastConv = null;
	lastLayout = null;
	foldDepth += 1;

	const fold = folder?.querySelector(".chat-folder-fold");
	let done = false;
	const finish = () => {
		if (done) return;
		done = true;
		fold?.removeEventListener("transitionend", onEnd);
		foldDepth = Math.max(0, foldDepth - 1);
		syncChatPlate({ animate: false });
	};
	const onEnd = (event) => {
		if (event.target === fold && event.propertyName === "grid-template-rows") finish();
	};
	fold?.addEventListener("transitionend", onEnd);
	// reduced-motion 下没有 transitionend；过渡被别处打断时也没有——用 240ms 展开时长兜底。
	if (matchMedia("(prefers-reduced-motion: reduce)").matches) finish();
	else setTimeout(finish, 300);
}
