import assert from "node:assert/strict";
import { test } from "node:test";

import { nextRevealCount, planCarrier, planRowChips } from "../web/tool-chips.js";
import { resolveCarrierView } from "../web/tool-chips-glow.js";

/**
 * 灰块"最多一行"的排布口径（2026-11-19）。
 *
 * 用户改的口径：一行装得下就全部摊开，装不下才收进行首那枚「工作 N 步」折叠条。
 * 判定只能按真实宽度算——块宽随目标文本变，旧实现按块数（8 枚）猜，
 * 于是 8 枚短块挤成两行、5 枚长块第一行就满了，两种都错。
 *
 * 这里守住四件事：装得下不动、装不下收到刚好一行、运行中的块不被收走、
 * 宽度还没量出来（0）时先全摊着。
 */

const gap = 5;

test("一行装得下：不收起，全部显示", () => {
  const widths = [100, 100, 100, 100, 100];
  const plan = planRowChips({ widths, containerWidth: 520, gap });
  // 500 + 4×5 = 520，正好压线
  assert.deepEqual(plan, { keep: 5, folded: false, pinnedShown: [] });
});

test("块自己刚好塞满、加上行首折叠条就超：必须收起，不能把最后一枚挤到第二行", () => {
  const widths = [100, 100, 100, 100, 100];
  // 块 520 正好压线；折叠条 40 再占就没地方了
  const plan = planRowChips({ widths, containerWidth: 520, gap, moreWidth: 40, foldWidth: 40 });
  assert.equal(plan.folded, true);
  assert.equal(plan.keep, 4);
  const used = 4 * 100 + gap * 4 + 40;
  assert.ok(used <= 520);
  assert.ok(used + 100 + gap > 520);
});

test("折叠条放得下、行尾 +N 放不下：保持全摊（+N 只有收起时才出现）", () => {
  const widths = [90, 90, 90, 90];
  // 块 375 + 折叠条 40 = 415 ≤ 420；再加 +N 的 50 就 465 > 420
  const plan = planRowChips({
    widths,
    containerWidth: 420,
    gap,
    foldWidth: 40,
    moreWidth: 90,
  });
  assert.deepEqual(plan, { keep: 4, folded: false, pinnedShown: [] });
});

test("差一点点就放不下：收起到刚好一行，并把行首折叠条的宽度算进去", () => {
  const widths = [100, 100, 100, 100, 100];
  const plan = planRowChips({ widths, containerWidth: 420, gap, moreWidth: 40 });
  assert.equal(plan.folded, true);
  assert.equal(plan.keep, 3);
  // 3 枚 + 3 个间隙 + 折叠条 = 300 + 15 + 40 = 355 ≤ 420，再多一枚就 460 > 420
  const used = 3 * 100 + gap * 3 + 40;
  assert.ok(used <= 420);
  assert.ok(used + 100 + gap > 420);
});

test("运行中的块不能被收走，宁可让前面的块先让位", () => {
  const widths = [100, 100, 100, 100, 100];
  const plan = planRowChips({ widths, containerWidth: 420, gap, moreWidth: 40, pinned: [4] });
  assert.equal(plan.folded, true);
  // 前 2 枚 + 末尾那枚运行中的 + 折叠条 = 200 + 100 + 15 + 40 = 355 ≤ 420
  assert.equal(plan.keep, 2);
  assert.deepEqual(plan.pinnedShown, [4]);
});

test("多个运行中的块放不下时只留最新的，绝不折成第二行", () => {
  const widths = [100, 100, 100, 100, 100];
  // 折叠条 40；keep=0 时只放得下一枚运行块（100 + 5 + 40 = 145 ≤ 160）
  const plan = planRowChips({ widths, containerWidth: 160, gap, moreWidth: 40, pinned: [2, 4] });
  assert.equal(plan.folded, true);
  assert.equal(plan.keep, 0);
  // 最新的 4 优先；2 让位（否则 145 + 105 = 250 > 160，会跨行）
  assert.deepEqual(plan.pinnedShown, [4]);
});

test("容器宽度还没量出来：先全摊着，等 ResizeObserver 再来一次", () => {
  const widths = [100, 100, 100];
  assert.deepEqual(planRowChips({ widths, containerWidth: 0, gap }), {
    keep: 3,
    folded: false,
    pinnedShown: [],
  });
});

test("一枚块都没有：不需要按钮，也不假装折叠", () => {
  assert.deepEqual(planRowChips({ widths: [], containerWidth: 300, gap }), {
    keep: 0,
    folded: false,
    pinnedShown: [],
  });
});

test("极窄容器：一枚都排不下时也只留行首计数条", () => {
  const widths = [300, 300];
  const plan = planRowChips({ widths, containerWidth: 200, gap, moreWidth: 40 });
  assert.deepEqual(plan, { keep: 0, folded: true, pinnedShown: [] });
});

/**
 * 分页展开的下一档枚数（2026-11-24，每页固定 30）。
 *
 * 口径：0 → 第一页 30；之后每次 +30；到顶停在总数；收起再展开也从 0 重新算。
 * 「+N」上显示的是**剩余总数**，不是本页大小。
 */
test("分页：从 0 开始铺第一页 30 枚", () => {
  assert.equal(nextRevealCount(0, 120), 30);
});

test("分页：每次点「+N」再加 30，不越过剩余总数", () => {
  assert.equal(nextRevealCount(30, 120), 60);
  assert.equal(nextRevealCount(90, 120), 120);
});

test("分页：已经到顶就不再增加", () => {
  assert.equal(nextRevealCount(120, 120), 120);
  assert.equal(nextRevealCount(140, 120), 120);
});

test("分页：总数不足一页时一次铺完", () => {
  assert.equal(nextRevealCount(0, 12), 12);
  assert.equal(nextRevealCount(0, 0), 0);
});

test("分页：page 可传（单测用），非正数按 1 兜底防死循环", () => {
  assert.equal(nextRevealCount(10, 100, 50), 60);
  assert.equal(nextRevealCount(10, 100, -5), 11);
});

/**
 * 整轮运行动画的唯一载体（2026-11-29）。
 *
 * 用户口径：运行中的持续动画，任何时候只能看见一份。判定只认三件事——
 * 整轮还有没有 run 块、R 露没露着、R 被藏时行尾有没有「+N」。
 * 收起态优先级最高：块全藏，折叠条是唯一露着的入口。
 */
test("载体：整轮没有 run 块 → 一个都不动", () => {
  for (const collapsed of [false, true]) {
    assert.equal(planCarrier({ hasRun: false, collapsed, runShown: false, pagerMore: false }), "none");
    assert.equal(planCarrier({ hasRun: false, collapsed, runShown: true, pagerMore: true }), "none");
  }
});

test("载体：收起态 → 折叠条（R 就算还在飞也轮不到它）", () => {
  assert.equal(planCarrier({ hasRun: true, collapsed: true, runShown: true, pagerMore: true }), "fold");
});

test("载体：跑动默认形态，R 露着 → R 这枚块", () => {
  assert.equal(planCarrier({ hasRun: true, collapsed: false, runShown: true, pagerMore: false }), "chip");
});

test("载体：R 被行宽挤进「+N」→ 该组「+N」", () => {
  assert.equal(planCarrier({ hasRun: true, collapsed: false, runShown: false, pagerMore: true }), "pager");
});

test("载体：展开分页，R 被藏在下一页 → 「+N」", () => {
  assert.equal(planCarrier({ hasRun: true, collapsed: false, runShown: false, pagerMore: true }), "pager");
});

test("载体：TOOL_CHIP_PAGING=false 兜底——R 被藏又没有 +N → 回退折叠条", () => {
  assert.equal(planCarrier({ hasRun: true, collapsed: false, runShown: false, pagerMore: false }), "fold");
});

/**
 * 流光层的判型（2026-12-01；2026-12-06 全页单活跃）。
 *
 * 和 planCarrier 的区别：载体"有没有布局可依附"由调用方量好——只看
 * rect / display / visibility，**不看 opacity，也不看是否在视口里**：
 * 发牌中的透明块、刚创建还透明的「+N」克隆、滚出视口的折叠条都仍是真实载体。
 * 只有连布局都没有时才 `hold`；管理器对 hold 的处理是隐藏，不再钉旧矩形。
 */
test("resolveCarrierView：整轮没有 run 块 → none（不论其它状态）", () => {
  assert.equal(
    resolveCarrierView({
      hasRun: false,
      collapsed: false,
      chipUsable: true,
      pagerMore: true,
      pagerUsable: true,
      foldUsable: true,
    }),
    "none",
  );
  assert.equal(
    resolveCarrierView({
      hasRun: false,
      collapsed: true,
      chipUsable: false,
      pagerMore: false,
      pagerUsable: false,
      foldUsable: false,
    }),
    "none",
  );
});

test("resolveCarrierView：收起且折叠条露着 → fold（R 就算还可见也让位）", () => {
  assert.equal(
    resolveCarrierView({
      hasRun: true,
      collapsed: true,
      chipUsable: true,
      pagerMore: true,
      pagerUsable: true,
      foldUsable: true,
    }),
    "fold",
  );
});

test("resolveCarrierView：收起时折叠条滚出屏幕、R 还在屏上 → 先跟 R（不空窗）", () => {
  assert.equal(
    resolveCarrierView({
      hasRun: true,
      collapsed: true,
      chipUsable: true,
      chipOnScreen: true,
      pagerMore: true,
      pagerUsable: false,
      foldUsable: true,
      foldOnScreen: false,
    }),
    "chip",
  );
});

test("resolveCarrierView：收起时折叠条和 R 都滚出屏幕 → 跟折叠条（不钉旧位置）", () => {
  assert.equal(
    resolveCarrierView({
      hasRun: true,
      collapsed: true,
      chipUsable: true,
      chipOnScreen: false,
      pagerMore: true,
      pagerUsable: false,
      foldUsable: true,
      foldOnScreen: false,
    }),
    "fold",
  );
});

test("resolveCarrierView：收起且折叠条没有布局（display:none / 还在收牌）→ hold", () => {
  assert.equal(
    resolveCarrierView({
      hasRun: true,
      collapsed: true,
      chipUsable: false,
      pagerMore: true,
      pagerUsable: true,
      foldUsable: false,
    }),
    "hold",
  );
});

test("resolveCarrierView：chip 优先于 pager 与 fold", () => {
  assert.equal(
    resolveCarrierView({
      hasRun: true,
      collapsed: false,
      chipUsable: true,
      pagerMore: true,
      pagerUsable: true,
      foldUsable: true,
    }),
    "chip",
  );
});

test("resolveCarrierView：R 被藏、「+N」有布局（就算 opacity 0 的克隆）→ pager", () => {
  assert.equal(
    resolveCarrierView({
      hasRun: true,
      collapsed: false,
      chipUsable: false,
      pagerMore: true,
      pagerUsable: true,
      foldUsable: true,
    }),
    "pager",
  );
});

test("resolveCarrierView：R 被藏、「+N」连布局都没有（克隆移除 / 真身 hidden）→ hold", () => {
  assert.equal(
    resolveCarrierView({
      hasRun: true,
      collapsed: false,
      chipUsable: false,
      pagerMore: true,
      pagerUsable: false,
      foldUsable: true,
    }),
    "hold",
  );
});

test("resolveCarrierView：没有 +N 时回退折叠条；折叠条也没有布局 → hold", () => {
  assert.equal(
    resolveCarrierView({
      hasRun: true,
      collapsed: false,
      chipUsable: false,
      pagerMore: false,
      pagerUsable: false,
      foldUsable: true,
    }),
    "fold",
  );
  assert.equal(
    resolveCarrierView({
      hasRun: true,
      collapsed: false,
      chipUsable: false,
      pagerMore: false,
      pagerUsable: false,
      foldUsable: false,
    }),
    "hold",
  );
});
