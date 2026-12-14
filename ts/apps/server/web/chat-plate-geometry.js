/**
 * 会话目录选中滑行块的几何（2026-12-12，纯函数，不碰 DOM）。
 *
 * 由 chat-plate.js 调用；抽出来是为了单测能直接验证「行布局 → 块位置 / 高度」
 * 与「这次要不要播滑行动画」两条判断，不用起浏览器。
 */

/**
 * 选中行 → 滑行块的位置与高度。
 * 行可以嵌在 .chat-folder-body 里：.chats 设 position:relative 后，
 * 行的 offsetTop / offsetHeight 就是相对列表的布局坐标，直接沿用。
 * 行没量到（display:none、高度 0）返回 null，调用方按「块收起」处理。
 * @param {{ offsetTop?: number, offsetHeight?: number } | null | undefined} row
 * @returns {{ y: number, h: number } | null}
 */
export function plateLayoutOf(row) {
	if (!row) return null;
	const y = Number(row.offsetTop);
	const h = Number(row.offsetHeight);
	if (!Number.isFinite(y) || !Number.isFinite(h) || h <= 0) return null;
	return { y, h };
}

/**
 * 这次位置变化要不要播滑行动画：有旧位置、且新位置真的挪了（或行高变了）才播。
 * 首帧（prev 为 null）不播——否则块会从列表左上角滑进来；整表重绘但选中行没动
 * 也不播，避免轮询刷新时块自己抖一下。
 * @param {{ y: number, h: number } | null} prev
 * @param {{ y: number, h: number } | null} next
 */
export function plateShouldAnimate(prev, next) {
	if (!prev || !next) return false;
	return Math.abs(next.y - prev.y) > 0.5 || Math.abs(next.h - prev.h) > 0.5;
}
