import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * 记忆页四层 Tab 静态护栏（2026-12-23 记忆四层与归属）。
 * DOM 行为靠真页面自检；这里只守接线别被改名 / 删漏。
 */
const page = readFileSync(new URL("../web/memory-page.js", import.meta.url), "utf8");
const layers = readFileSync(new URL("../web/memory-layers.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../web/style.css", import.meta.url), "utf8");

test("记忆页四层 Tab：骨架与接线齐全", () => {
  assert.match(page, /memoryLayerTabsMarkup\(\)/, "记忆页应插入四层 Tab");
  assert.match(page, /memoryLayerViewsMarkup\(\)/, "记忆页应插入四层视图容器");
  assert.match(page, /wireMemoryLayerTabs\(gen/, "记忆页应接线四层 Tab");
  assert.match(page, /id="mem-layer-index"/, "原记忆索引保留为第一层");
  assert.match(page, /id="mem-a-groups"/, "原分组容器仍在（旧测试与轮询依赖）");
});

test("四层视图：注入层 / 每日原始层 / 主题画像 / 检索统计 / 项目记忆", () => {
  for (const layer of ["inject", "daily", "profiles", "stats", "projects"]) {
    assert.match(layers, new RegExp(`id: "${layer}"`), `缺 ${layer} 层`);
  }
  assert.match(layers, /\/api\/v1\/agent\/memory\/inject\?scope=/, "注入层拉 /memory/inject");
  assert.match(layers, /\/api\/v1\/agent\/memory\/daily\?scope=/, "每日层拉 /memory/daily");
  assert.match(layers, /\/api\/v1\/agent\/memory\/profiles\?scope=/, "画像层拉 /memory/profiles");
  assert.match(layers, /\/api\/v1\/agent\/memory\/stats\?scope=/, "统计层拉 /memory/stats");
  assert.match(layers, /\/api\/v1\/agent\/memory\/project-docs/, "项目记忆拉 /memory/project-docs");
  assert.match(layers, /\/api\/v1\/agent\/memory\/layers\/rebuild/, "重新拼装走 /layers/rebuild");
  assert.match(layers, /\/promote-shared/, "执事私有记忆应可手动提升为共享");
  assert.match(layers, /\/api\/v1\/agent\/memory\/claim\//, "画像 derived_from 可点回 claim");
});

test("四层样式已引入入口", () => {
  assert.match(css, /style-36-memory-layers\.css/, "style.css 应 import 四层样式");
});