import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MEMORY_KIND_LABEL, MEMORY_KIND_ORDER, MEMORY_KIND_TIPS } from "../web/settings-memory.js";

/**
 * 记忆页「晋升建议」卡静态护栏（2026-12-20 阶段3.1；2026-12-23 更新批量口径）。
 *
 * 页面模块依赖 DOM，这里只做源码级接线断言 + 共享常量断言：
 * 有独立卡片、逐条确认/暂不、确认走二次确认框；
 * 批量在 2026-12-23 收成一个入口「全部接受」（用户拍板：去掉三张卡各自的批量按钮），
 * 护栏改成「唯一入口必须先过二次确认框再打 confirm-all，且三张卡上不再有批量按钮」。
 * 行为由 memory-promotion.test.ts 与 memory selftest 守。
 */
const page = readFileSync(new URL("../web/memory-page.js", import.meta.url), "utf8");
const items = readFileSync(new URL("../web/memory-items.js", import.meta.url), "utf8");

test("分类常量：contract = 契约，排第一并带解释；印象在表里（2026-12-23 修「概览 1 条、列表空」）", () => {
	assert.equal(MEMORY_KIND_LABEL.contract, "契约");
	assert.equal(MEMORY_KIND_ORDER[0], "contract");
	assert.match(MEMORY_KIND_TIPS.contract ?? "", /契约|规矩/);
	assert.equal(MEMORY_KIND_LABEL.impression, "印象");
	assert.ok(MEMORY_KIND_ORDER.includes("impression"), "印象必须在顺序表里");
	assert.match(MEMORY_KIND_TIPS.impression ?? "", /印象/);
});

test("记忆页：晋升建议卡容器、加载、逐条确认（二次确认）与暂不；批量只有统一入口且必须先过二次确认框", () => {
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
	// 批量：唯一入口在概览条（data-mem-accept-all），动作必须先 openConfirm 再打 confirm-all。
	assert.match(page, /data-mem-accept-all/);
	assert.match(page, /async function acceptAllMemorySuggestions\(/);
	assert.match(page, /async function confirmAllPromotionsCore\(/);
	assert.match(page, /\/api\/v1\/agent\/memory\/promotions\/confirm-all/);
	// 晋升跟随当前范围（服务端目前只接受 global；非 global 时卡片不出现）。
	assert.match(page, /JSON\.stringify\(\{ scope: memoryPageState\.scope \}\)/);
	// 三张卡各自的批量按钮已下线。
	assert.doesNotMatch(page, /data-promo-confirm-all|data-prop-apply-all|data-rem-adopt-all/);
	assert.doesNotMatch(items, /data-promo-confirm-all|data-prop-apply-all|data-rem-adopt-all/);
});

test("统一「全部接受」：先确认再逐类执行，无待处理建议时按钮不出现", () => {
	assert.match(page, /id="mem-a-accept-all"/);
	assert.match(page, /function pendingSuggestionCounts\(/);
	assert.match(page, /function updateAcceptAllButton\(/);
	assert.match(page, /button\.hidden = total === 0/);
	assert.match(page, /title: "全部接受"/);
	assert.match(page, /await applyAllProposalsCore\(\)/);
	assert.match(page, /await adoptAllAdviceCore\(\)/);
	assert.match(page, /await confirmAllPromotionsCore\(\)/);
	// 三类逐个 try/catch：一类失败不阻断其它类。
	assert.match(page, /errors\.push\(`整理：\$\{error\.message\}`\)/);
	assert.match(page, /errors\.push\(`沉淀：\$\{error\.message\}`\)/);
	assert.match(page, /errors\.push\(`晋升：\$\{error\.message\}`\)/);
});

test("分类口径：表外的类型也进 chip 与分组（概览总数不再大于分组之和）", () => {
	assert.match(page, /function memoryKindsFor\(/);
	assert.match(page, /!MEMORY_KIND_ORDER\.includes\(kind\)/);
	assert.match(page, /memoryKindsFor\(counts\)/);
	assert.match(page, /memoryKindsFor\(memoryPageState\.counts\)/);
	assert.match(page, /都不在分类表里/);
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
