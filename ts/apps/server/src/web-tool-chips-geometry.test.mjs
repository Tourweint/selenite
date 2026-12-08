import assert from "node:assert/strict";
import { test } from "node:test";

import { foldPhaseLabel } from "../web/tool-chips.js";
import { localRect, localScale } from "../web/tool-chips-glow.js";
import { shouldMountBody } from "../web/tool-flow.js";

/**
 * 几何统一（2026-12-07 方案 §2.5）。
 *
 * `#view-chat` 带 `zoom: var(--zoom-chat)`：`getBoundingClientRect()` 是视觉坐标，
 * 直接写回本地 left/top/width/height 会被 zoom 再乘一次（z=1.25 偏 31.6px，
 * 载体越靠下越严重）。localRect 用 rect/offsetWidth 求有效缩放，折回本地 px，
 * 再减 host 的 border（clientLeft/clientTop）。
 */

/** 造一个 host：视觉宽 = 布局宽 × scale（zoom 的测量效果）。 */
function makeHost({ scale = 1, left = 10, top = 20, layoutWidth = 600, clientLeft = 0, clientTop = 0 }) {
  return {
    offsetWidth: layoutWidth,
    clientLeft,
    clientTop,
    getBoundingClientRect: () => ({
      left,
      top,
      width: layoutWidth * scale,
      height: 40 * scale,
    }),
  };
}

/** 造一个 target：给它本地坐标（含 border 偏移），换回视觉坐标供 localRect 量。 */
function makeTarget(host, { x = 0, y = 0, w = 100, h = 24, scale = 1 }) {
  const hostRect = host.getBoundingClientRect();
  const localLeft = host.clientLeft + x;
  const localTop = host.clientTop + y;
  return {
    getBoundingClientRect: () => ({
      left: hostRect.left + localLeft * scale,
      top: hostRect.top + localTop * scale,
      width: w * scale,
      height: h * scale,
    }),
  };
}

test("localRect：四档缩放下坐标与宽高都折回本地 px", () => {
  for (const scale of [0.9, 1, 1.12, 1.25]) {
    const host = makeHost({ scale, left: 37, top: 53, clientLeft: 2, clientTop: 3 });
    const target = makeTarget(host, { x: 123.5, y: 44.25, w: 180, h: 24, scale });
    const rect = localRect(host, target);
    assert.ok(Math.abs(rect.x - 123.5) < 1e-9, `scale=${scale} x=${rect.x}`);
    assert.ok(Math.abs(rect.y - 44.25) < 1e-9, `scale=${scale} y=${rect.y}`);
    assert.ok(Math.abs(rect.w - 180) < 1e-9, `scale=${scale} w=${rect.w}`);
    assert.ok(Math.abs(rect.h - 24) < 1e-9, `scale=${scale} h=${rect.h}`);
  }
});

test("localRect：clientLeft/clientTop 的 border 偏移只减一次", () => {
  const host = makeHost({ scale: 1.12, clientLeft: 6, clientTop: 4 });
  // 目标就在 host 的 padding 起点：本地 x/y 应为 0，而不是 6/4。
  const target = makeTarget(host, { x: 0, y: 0, w: 50, h: 20, scale: 1.12 });
  const rect = localRect(host, target);
  assert.ok(Math.abs(rect.x) < 1e-9);
  assert.ok(Math.abs(rect.y) < 1e-9);
  assert.ok(Math.abs(rect.w - 50) < 1e-9);
  assert.ok(Math.abs(rect.h - 20) < 1e-9);
});

test("localRect：offsetWidth 为 0（隐藏 / 未挂载）时按 scale=1 兜底", () => {
  const host = {
    offsetWidth: 0,
    clientLeft: 0,
    clientTop: 0,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 600, height: 40 }),
  };
  const target = {
    getBoundingClientRect: () => ({ left: 30, top: 50, width: 100, height: 24 }),
  };
  assert.equal(localScale(host), 1);
  assert.deepEqual(localRect(host, target), { x: 20, y: 30, w: 100, h: 24 });
});

test("localRect：缺元素时返回零矩形，不抛错", () => {
  assert.deepEqual(localRect(null, null), { x: 0, y: 0, w: 0, h: 0 });
});

/**
 * 空正文段收口（2026-12-07 方案 §2.6）。
 *
 * 助手空正文 + 无 steps 不再挂 `.body`（气泡模式下会变成 30×22 的空灰块）；
 * 现场流式占位必须挂（delta 要往里面写）；用户消息沿用旧口径。
 */
test("shouldMountBody：助手空正文不挂 body", () => {
  assert.equal(shouldMountBody({ role: "assistant", text: "" }), false);
  assert.equal(shouldMountBody({ role: "assistant", text: undefined }), false);
  assert.equal(shouldMountBody({ role: "assistant", text: "   \n" }), false);
});

test("shouldMountBody：助手有正文才挂", () => {
  assert.equal(shouldMountBody({ role: "assistant", text: "答" }), true);
  assert.equal(shouldMountBody({ role: "assistant", text: "```js\n1\n```" }), true);
});

test("shouldMountBody：现场流式占位即使空正文也要挂", () => {
  assert.equal(shouldMountBody({ role: "assistant", text: "", streaming: true }), true);
});

test("shouldMountBody：用户消息沿用旧口径（有字符就挂）", () => {
  assert.equal(shouldMountBody({ role: "user", text: "" }), false);
  assert.equal(shouldMountBody({ role: "user", text: "hi" }), true);
  // 旧实现用 Boolean(text)（不 trim）；纯空格仍按有正文处理，避免改变用户消息行为。
  assert.equal(shouldMountBody({ role: "user", text: " " }), true);
});

/**
 * 折叠条三态文案（2026-12-07 方案 §2.3）：用词与分隔符照设计，不自创。
 */
test("foldPhaseLabel：running / done / aborted 三态文案", () => {
  assert.equal(foldPhaseLabel("running", 19), "工作 19 步 · 进行中");
  assert.equal(foldPhaseLabel("done", 19), "工作 19 步");
  assert.equal(foldPhaseLabel("aborted", 19), "工作 19 步 · 已中止");
  // 未知状态按中性（done）处理。
  assert.equal(foldPhaseLabel("queued", 1), "工作 1 步");
});
