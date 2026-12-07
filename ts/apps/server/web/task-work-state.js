/**
 * 工人任务视图的纯状态判型（2026-12-06）。
 *
 * 只回答两个问题：
 * 1. 这张单现在算不算「还在执行」；
 * 2. 最新一步应该画成 run 还是 ok。
 *
 * 放在独立模块里是为了能在 Node 单测里直接跑（task-work-view.js 依赖 DOM / state）。
 */

/** 票 / 任务线程里表示「执行端还在干活」的状态。 */
const ACTIVE_STATUSES = new Set(["received", "planning", "dispatching", "running"]);

/**
 * 还在执行？（2026-12-06 口径）
 *
 * 与 `syncTaskWorkStatus` 同一条时间线：
 * - 票状态是 received / planning / dispatching / running → 在执行；
 * - 状态已经落成 done / failed 等，但最近 15 秒还有真实工作事件 → 仍按在执行
 *   （续跑刚发出去时侧栏状态会滞后）；
 * - 状态未知：现场新开的轮（live）或最近有事件才算在跑，历史回读不冒充。
 */
export function taskIsExecuting({
  status,
  lastEventAt = 0,
  running = true,
  live = false,
  now = Date.now(),
} = {}) {
  if (!running) return false;
  const value = String(status || "");
  const recent = lastEventAt > 0 && now - lastEventAt < 15_000;
  if (ACTIVE_STATUSES.has(value)) return true;
  if (recent) return true;
  if (value) return false;
  return Boolean(live);
}

/**
 * 最新一步的块状态：执行中 = run；已落定 = ok；这一步真的失败 = err。
 * 失败的步骤不冒充 run——调用方应另起一枚「执行中」状态块接住动画。
 */
export function taskChipState({ executing = false, failed = false } = {}) {
  if (failed) return "err";
  return executing ? "run" : "ok";
}
