import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MEMORY_KIND_LABEL, MEMORY_KIND_ORDER, MEMORY_KIND_TIPS } from "../web/settings-memory.js";

/**
 * 记忆页「晋升建议」卡静态护栏（2026-12-20 阶段3.1）。
 *
 * 页面模块依赖 DOM，这里只做源码级接线断言 + 共享常量断言：
 * 有独立卡片、逐条确认/暂不、确认走二次确认框、无批量确认入口；
 * 行为由 memory-promotion.test.ts 与 memory selftest 守。
 */
const page = readFileSync(new URL("../web/memory-page.js", import.meta.url), "utf8");
const items = readFileSync(new URL("../web/memory-items.js", import.meta.url), "utf8");

test("分类常量：contract = 契约，排第一并带解释", () => {
	assert.equal(MEMORY_KIND_LABEL.contract, "契约");
	assert.equal(MEMORY_KIND_ORDER[0], "contract");
	assert.match(MEMORY_KIND_TIPS.contract ?? "", /契约|规矩/);
});

test("记忆页：晋升建议卡容器、加载、逐条确认（二次确认）与暂不，没有批量确认", () => {
	assert.match(page, /id="mem-a-promocard"/);
	assert.match(page, /id="mem-a-promo-list"/);
	assert.match(page, /id="mem-a-promo-count"/);
	assert.match(page, /\/api\/v1\/agent\/memory\/promotions\?scope=/);
	assert.match(page, /\/api\/v1\/agent\/memory\/promotions\/\$\{encodeURIComponent\(id\)\}\/confirm/);
	assert.match(page, /\/api\/v1\/agent\/memory\/promotions\/\$\{encodeURIComponent\(id\)\}\/reject/);
	assert.match(page, /async function loadMemoryPromotions\(/);
	assert.match(page, /async function confirmMemoryPromotion\(/);
	assert.match(page, /async function rejectMemoryPromotion\(/);
	assert.match(page, /openConfirm\(/);
	assert.match(page, /会作为你的规矩每轮置顶注入/);
	assert.match(page, /data-promo-confirm/);
	assert.match(page, /data-promo-reject/);
	assert.match(page, /loadMemoryPromotions\(gen\)/);
	assert.doesNotMatch(page, /全部确认|data-promo-confirm-all|confirmAllPromotions/, "不提供批量确认");
});

test("建议行渲染：标签、证据行、确认 / 暂不按钮；正文过长有看全文", () => {
	assert.match(items, /function memoryPromotionMarkupA\(/);
	assert.match(items, /data-promo-id=/);
	assert.match(items, /data-promo-target=/);
	assert.match(items, /data-promo-confirm>确认晋升/);
	assert.match(items, /data-promo-reject>暂不/);
	assert.match(items, /你说过「记住」/);
	assert.match(items, /被召回过/);
	assert.match(items, /重复提及/);
	assert.match(items, /看全文/);
	assert.match(items, /memoryPromotionMarkupA/);
	assert.doesNotMatch(items, /全部确认|全部晋升/);
});

test("建议行两级标签：episode 显示「情节」，兼容 情节/事实/人事物 → 偏好 与 偏好 → 契约", () => {
	assert.match(items, /episode:\s*"情节"/);
	assert.match(items, /fact:\s*"事实"/);
	assert.match(items, /entity:\s*"人事物"/);
	assert.match(items, /preference:\s*"偏好"/);
	assert.match(items, /contract:\s*"契约"/);
	assert.match(items, /sourceLabel/);
	assert.match(items, /targetLabel/);
	assert.match(items, /\$\{esc\(`\$\{sourceLabel\} → \$\{targetLabel\}`\)\}/);
});

test("确认交互：偏好→契约仍走二次确认并提示置顶；情节/事实→偏好一次确认、提示已记为用户偏好", () => {
	assert.match(page, /if \(target === "contract"\)\s*\{\s*const ok = await openConfirm\(/);
	assert.match(page, /已晋升：契约会每轮置顶注入/);
	assert.match(page, /已晋升：已记为用户偏好/);
	assert.match(page, /情节 \/ 事实 \/ 人事物可升为偏好/);
});

test("契约条目隐藏「删除」按钮（只允许标过时 / 恢复，与 contract_locked 一致）", () => {
	assert.match(items, /item\.kind === "contract" \? "" : `<button[^`]*data-mem-forget/);
});
