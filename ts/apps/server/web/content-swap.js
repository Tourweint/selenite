/**
 * 胶囊 / segmented 内容切换的通用过渡（2026-12-13 用户口径，定稿）
 *
 * 单入单出：淡出 → 切换 → 淡入，纯 opacity。
 * - 位置变化（pane hidden 切换、scrollTop 落定、内容替换）全部发生在 opacity 0 时，
 *   用户看不到位移/滚动/旧高度占位；
 * - 不碰 transform、不滚 scrollTop、不设 min-height。
 * - 所有胶囊 / segmented 切换内容的地方统一用这一套；连续切换由调用方用代际编号
 *   只执行最新目标，本函数负责 cancel 旧动画并恢复 opacity 1。
 *
 * 三条用法（2026-12-14 铺到全部切换点时定）：
 * 1. 只淡「被切换的那块」，胶囊自己不淡——点击当下先给胶囊反馈（选中态 + 滑行）。
 *    `content` 可以是一组元素（左清单 + 右详情共用同一条时间线）。
 * 2. 切换会连带页面上别的东西动时（见 swapRegionFade），把淡的范围升到整页。
 * 3. 要等接口的（见 swapFadeLoad）等数据落地再淡入，超时先淡入「读取中」。
 */
const fades = new WeakMap();

const targetsOf = (content) => (Array.isArray(content) ? content : [content]).filter(Boolean);

/** 这一块（或其中任何一个）正在单入单出的途中：别的进场动画别再叠一套。 */
function isSwapFading(content) {
  return targetsOf(content).some((target) => fades.has(target));
}

function swapFade({ content, swap, outMs = 110, inMs = 180 }) {
  const targets = targetsOf(content);
  if (typeof swap !== "function") return Promise.resolve();
  // 没有可淡的元素（这一页已经不在了）：切换照做，只是没有动画。
  if (!targets.length) {
    swap();
    return Promise.resolve();
  }
  // 接替上一趟：从当前不透明度接着淡出——淡到一半被新目标接管时不先弹回 1 再重淡。
  const resume = targets.map((target) =>
    fades.has(target) ? Number(getComputedStyle(target).opacity) : 1,
  );
  for (const target of targets) fades.get(target)?.cancel();
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    for (const target of targets) target.style.opacity = "";
    swap();
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const animations = [];
    let cancelled = false;
    let swapped = false;
    let inStarted = false;
    let finished = false;
    let outTimer = 0;
    let inTimer = 0;
    const forget = () => {
      for (const target of targets) {
        if (fades.get(target) === state) fades.delete(target);
      }
    };
    const state = {
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        window.clearTimeout(outTimer);
        window.clearTimeout(inTimer);
        for (const animation of animations) animation.cancel();
        for (const target of targets) target.style.opacity = "1";
        forget();
        resolve();
      },
    };
    const cleanup = () => {
      for (const animation of animations) animation.cancel();
      for (const target of targets) target.style.opacity = "";
      forget();
    };
    const finish = () => {
      if (cancelled || finished) return;
      finished = true;
      cleanup();
      resolve();
    };
    const startIn = () => {
      if (cancelled || inStarted) return;
      inStarted = true;
      for (const target of targets) {
        animations.push(target.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: inMs,
          fill: "forwards",
        }));
      }
      // 定时器提前约 20ms 吸收主线程渲染 + 合成延迟：动画时长不变，但 290ms 采样点能看到 1。
      inTimer = window.setTimeout(finish, Math.max(0, inMs - 20));
      animations[animations.length - 1].finished.then(finish).catch(() => {});
    };
    const doSwap = () => {
      if (cancelled || swapped) return;
      swapped = true;
      window.clearTimeout(outTimer);
      let result;
      try {
        result = swap();
      } catch (error) {
        cleanup();
        reject(error);
        return;
      }
      Promise.resolve(result).then(startIn).catch((error) => {
        cleanup();
        reject(error);
      });
    };
    for (const target of targets) fades.set(target, state);
    let slowest = null;
    let slowestMs = 0;
    targets.forEach((target, index) => {
      // 已经淡了一半的，剩下那段按比例缩短（下限 40ms），几个元素总在同一时刻淡完。
      const raw = resume[index];
      const from = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 1;
      const duration = Math.max(40, Math.round(outMs * from));
      if (from < 1) target.style.opacity = String(from);
      const out = target.animate([{ opacity: from }, { opacity: 0 }], {
        duration,
        fill: "forwards",
      });
      animations.push(out);
      if (duration > slowestMs) {
        slowest = out;
        slowestMs = duration;
      }
    });
    // 定时器提前约 12ms 吸收主线程渲染延迟；opacity 已接近 0，位置变化仍发生在不可见时。
    outTimer = window.setTimeout(doSwap, Math.max(0, slowestMs - 12));
    slowest.finished.then(doSwap).catch(() => {});
  });
}

/**
 * 区域切换：默认只淡区域自己；但这次切换会连带区域外的东西动时，升到整页淡出——
 * 让所有位移（页面滚动位置被压缩、标题被拉回视野、下方区块被顶走）都发生在不可见时。
 * `moves()` 在点击当下同步回答「区域外会不会动」；量不出来按不会动处理。
 */
function swapRegionFade({ region, root, moves, swap }) {
  let content = region;
  if (root && region !== root && typeof moves === "function") {
    let outside = false;
    try {
      outside = moves() === true;
    } catch {
      /* 量不出来就只淡区域 */
    }
    if (outside) content = root;
  }
  return swapFade({ content, swap });
}

/**
 * 带数据的单入单出：淡出后才开始取数（swap 里发请求），数据落地再淡入。
 * 最多等 waitMs——超时先淡入「读取中」（loading），数据回来照常落画，界面不会干等一片空白。
 * 取数中途连点：swapFade 会 cancel 掉上一趟，上一趟的请求由各页自己的代际守卫丢弃。
 */
function swapFadeLoad({ content, load, loading, waitMs = 600 }) {
  return swapFade({
    content,
    swap: () => {
      let timedOut = false;
      const timer = new Promise((resolve) => {
        window.setTimeout(() => {
          timedOut = true;
          resolve();
        }, waitMs);
      });
      const pending = Promise.resolve()
        .then(() => load())
        .catch(() => {});
      return Promise.race([pending, timer]).then(() => {
        if (timedOut) loading?.();
      });
    },
  });
}

export { isSwapFading, swapFade, swapFadeLoad, swapRegionFade };
