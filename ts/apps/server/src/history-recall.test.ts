/**
 * `history_recall` 输出单测（2026-12-05 P1）。
 *
 * 只测纯格式化函数：单条 / 总输出上限、打码、无命中兜底文案。
 * 检索本身（FTS / LIKE / 会话隔离 / 失效过滤）在 `compaction-archive.test.ts`。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ArchiveSearchHit } from "@lifediary/agent/compaction-archive.ts";
import {
	HISTORY_RECALL_ITEM_MAX_CHARS,
	HISTORY_RECALL_TOTAL_MAX_CHARS,
	formatArchiveHits,
} from "./query-tools.ts";

function hit(seq: number, summary: string, matched = true): ArchiveSearchHit {
	return { seq, createdAt: 1_760_000_000_000 + seq, reason: "threshold", summary, matched };
}

test("格式化：单条摘要超过 1200 字截断并补省略号，长度不超上限", () => {
	const data = formatArchiveHits([hit(1, "字".repeat(HISTORY_RECALL_ITEM_MAX_CHARS + 500))]);
	assert.equal(data.count, 1);
	assert.equal(data.matched, true);
	const excerpt = data.items[0]?.excerpt ?? "";
	assert.equal(excerpt.length, HISTORY_RECALL_ITEM_MAX_CHARS);
	assert.ok(excerpt.endsWith("…"));
});

test("格式化：总输出 ≤4000 字，预算用完后面的条目不再出现", () => {
	const hits = Array.from({ length: 5 }, (_, index) => hit(index + 1, "字".repeat(1_500)));
	const data = formatArchiveHits(hits);
	const total = data.items.reduce((sum, item) => sum + item.excerpt.length, 0);
	assert.ok(total <= HISTORY_RECALL_TOTAL_MAX_CHARS, `总长 ${total} 超上限`);
	assert.equal(data.items.length, 4, "第 5 条装不进预算");
	assert.equal(data.items.at(-1)?.excerpt.length, HISTORY_RECALL_TOTAL_MAX_CHARS - 3 * HISTORY_RECALL_ITEM_MAX_CHARS);
});

test("格式化：摘要先过 redactSecrets 再截断", () => {
	const data = formatArchiveHits([hit(1, "配置里写了 sk-abcdefghijk123456 这个 key")]);
	const excerpt = data.items[0]?.excerpt ?? "";
	assert.match(excerpt, /«redacted»/);
	assert.equal(excerpt.includes("abcdefghijk"), false, "凭据原文不得出现");
});

test("格式化：无命中带兜底说明；完全没有归档时说明为空", () => {
	const fallback = formatArchiveHits([hit(2, "最近一份", false), hit(1, "更早一份", false)]);
	assert.equal(fallback.matched, false);
	assert.equal(fallback.count, 2);
	assert.match(fallback.message ?? "", /没有关键词命中/);

	const empty = formatArchiveHits([]);
	assert.equal(empty.count, 0);
	assert.equal(empty.matched, false);
	assert.match(empty.message ?? "", /还没有已归档的压缩摘要/);

	const matched = formatArchiveHits([hit(1, "命中")]);
	assert.equal(matched.message, undefined, "命中时不带兜底说明");
});
