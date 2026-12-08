import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MIN_RUN_VISIBLE_MS,
  createSettleQueue,
  createTurnWork,
} from "../web/tool-chips.js";

/**
 * 工具块最小可见运行态（2026-12-08）。
 *
 * read / browse 几十毫秒就跑完，start→end 两帧内落定，转圈动画看不见。
 * 这里测的是落定调度器（纯逻辑，不碰 DOM）与整轮 flush 口径：
 * - 不足 420ms 保持 run，到点才 ok；
 * - 重复 settle 取消旧计时器、最后一次 patch 生效；
 * - remove / reset 清计时器；
 * - finish / seal / 判 aborted 之前 flush，running() 才不会把成功当没跑完。
 */

/** 假时钟 + 假计时器：不依赖真实 setTimeout，时间完全可控。 */
function makeClock(start = 0) {
  let t = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => t,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: t + ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    /** 推进时间：按到期顺序逐个触发，同一时刻按登记顺序。 */
    advance(ms) {
      const target = t + ms;
      for (let guard = 0; guard < 1000; guard += 1) {
        let dueId = 0;
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (!due || timer.at < due.at) {
            due = timer;
            dueId = id;
          }
        }
        if (!due) break;
        timers.delete(dueId);
        t = due.at;
        due.fn();
      }
      t = target;
    },
    pending: () => timers.size,
  };
}

/** 造一枚纯对象块 + 与生产同口径的 apply 回调。 */
function makeChip(id, startedAt) {
  const chip = { __spec: { id, startedAt }, dataset: { state: "run" } };
  const apply = (patch) => {
    Object.assign(chip.__spec, patch);
    chip.dataset.state = patch.state || (patch.ok === false ? "err" : "ok");
    chip.__spec.state = chip.dataset.state;
  };
  return { chip, apply };
}

function makeQueue(clock) {
  return createSettleQueue({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
}

test("MIN_RUN_VISIBLE_MS 是 420ms", () => {
  assert.equal(MIN_RUN_VISIBLE_MS, 420);
});

test("不足 420ms：保持 run，到点才落定 ok", () => {
  const clock = makeClock(0);
  const queue = makeQueue(clock);
  const { chip, apply } = makeChip("read", 0);

  const delayed = queue.settle(chip, chip.__spec.startedAt, { state: "ok" }, apply);

  assert.equal(delayed, true);
  assert.equal(chip.dataset.state, "run");
  assert.equal(queue.has(chip), true);

  clock.advance(419);
  assert.equal(chip.dataset.state, "run", "419ms 时还不到最小可见时长");
  assert.equal(queue.has(chip), true);

  clock.advance(1);
  assert.equal(chip.dataset.state, "ok");
  assert.equal(chip.__spec.state, "ok");
  assert.equal(queue.has(chip), false);
  assert.equal(clock.pending(), 0);
});

test("已满 420ms：立即落定，不排计时器", () => {
  const clock = makeClock(1000);
  const queue = makeQueue(clock);
  const { chip, apply } = makeChip("read", 500); // 已经跑了 500ms

  const delayed = queue.settle(chip, chip.__spec.startedAt, { state: "ok" }, apply);

  assert.equal(delayed, false);
  assert.equal(chip.dataset.state, "ok");
  assert.equal(queue.has(chip), false);
  assert.equal(clock.pending(), 0);
});

test("重复 settle：取消旧计时器并按第一次 start 重排，最后一次 patch 生效", () => {
  const clock = makeClock(0);
  const queue = makeQueue(clock);
  const { chip, apply } = makeChip("read", 0);

  queue.settle(chip, chip.__spec.startedAt, { state: "ok", output: "旧" }, apply);
  clock.advance(100);
  queue.settle(chip, chip.__spec.startedAt, { state: "err", output: "新" }, apply);

  // 只有一个计时器：第二次 settle 把旧的取消了。
  assert.equal(clock.pending(), 1);
  assert.equal(chip.dataset.state, "run");

  // 仍按 startedAt 起算：再等 319ms 还差 1ms，到第 320ms 落定。
  clock.advance(319);
  assert.equal(chip.dataset.state, "run");
  clock.advance(1);
  assert.equal(chip.dataset.state, "err");
  assert.equal(chip.__spec.output, "新", "最后一次 patch 生效");
  assert.equal(chip.__spec.state, "err");
});

test("重复 settle：后一次只带 ok 时，前一次的 state 不压掉它", () => {
  const clock = makeClock(0);
  const queue = makeQueue(clock);
  const { chip, apply } = makeChip("write", 0);

  queue.settle(chip, 0, { state: "ok" }, apply);
  clock.advance(10);
  queue.settle(chip, 0, { ok: false }, apply);
  clock.advance(410);

  assert.equal(chip.dataset.state, "err");
});

test("块被移除：cancelChip 清掉计时器，到点不会再改状态", () => {
  const clock = makeClock(0);
  const queue = makeQueue(clock);
  const { chip, apply } = makeChip("read", 0);

  queue.settle(chip, 0, { state: "ok" }, apply);
  queue.cancelChip(chip);

  assert.equal(queue.has(chip), false);
  assert.equal(clock.pending(), 0);
  clock.advance(1000);
  assert.equal(chip.dataset.state, "run");
});

test("flushAll：立即应用排队中的最后状态，之后计时器不再存在", () => {
  const clock = makeClock(0);
  const queue = makeQueue(clock);
  const a = makeChip("read", 0);
  const b = makeChip("browse", 0);

  queue.settle(a.chip, 0, { state: "ok" }, a.apply);
  queue.settle(b.chip, 0, { state: "ok", ok: true }, b.apply);

  queue.flushAll();

  assert.equal(a.chip.dataset.state, "ok");
  assert.equal(b.chip.dataset.state, "ok");
  assert.equal(clock.pending(), 0);
  clock.advance(1000);
  assert.equal(a.chip.dataset.state, "ok");
});

test("finish / seal 前 flush：turn.running() 从 true 变 false", () => {
  const clock = makeClock(0);
  const queue = makeQueue(clock);
  const turn = createTurnWork();
  const { chip, apply } = makeChip("read", 0);

  // 以 createToolChips 暴露给 turn 的同一组接口造一个假组。
  const group = {
    hasRunning: () => chip.dataset.state === "run",
    flushSettles: () => queue.flushAll(),
  };
  turn.groups.add(group);

  queue.settle(chip, 0, { state: "ok" }, apply);
  assert.equal(turn.running(), true, "延迟中的块仍算在跑");

  turn.flushSettles();
  assert.equal(chip.dataset.state, "ok");
  assert.equal(turn.running(), false, "flush 后不能再把成功判成没跑完");
});
