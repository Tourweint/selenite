import assert from "node:assert/strict";
import { test } from "node:test";

import {
	FEED_INGEST_MAX_ITEMS,
	FEED_INGEST_MAX_TEXT_CHARS,
	ingestDedupeKey,
	parseIngestBody,
} from "./feed-ingest.ts";

/**
 * 推送入口纯校验（2026-12-24）：`POST /api/v1/agent/feed/ingest` 的 body 校验与去重键。
 * - body 必须是数组，单次 ≤50 条；正文 ≤2000 字；
 * - 去重键 `personal:<sourceKey>:<externalId 或 url 哈希>`；
 * - 坏条目只拒这一条（带 index + reason），不整批失败。
 */

const NOW = "2026-12-24T04:00:00.000Z";

function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		sourceKey: "x-feed",
		sourceName: "X / @someone",
		externalId: "tweet-1",
		title: "一条推文",
		text: "推文正文",
		url: "https://x.com/someone/status/1",
		publishedAt: "2026-12-24T03:00:00.000Z",
		...overrides,
	};
}

test("校验：合法数组全部通过，publishedAt 归一成 ISO", () => {
	const parsed = parseIngestBody([item(), item({ externalId: "tweet-2", title: "第二条" })], NOW);
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.equal(parsed.received, 2);
	assert.equal(parsed.items.length, 2);
	assert.equal(parsed.rejected.length, 0);
	assert.equal(parsed.items[0]!.sourceKey, "x-feed");
	assert.equal(parsed.items[0]!.sourceName, "X / @someone");
	assert.equal(parsed.items[0]!.externalId, "tweet-1");
	assert.equal(parsed.items[0]!.url, "https://x.com/someone/status/1");
	assert.equal(parsed.items[0]!.publishedAt, "2026-12-24T03:00:00.000Z");
	assert.equal(parsed.items[0]!.dedupeKey, "personal:x-feed:tweet-1");
});

test("校验：不是数组 / 超过 50 条 → 整批 400", () => {
	for (const bad of [{}, "x", 1, null, { items: [] }]) {
		const parsed = parseIngestBody(bad, NOW);
		assert.equal(parsed.ok, false, `不是数组应整批拒绝：${JSON.stringify(bad)}`);
	}
	const tooMany = Array.from({ length: FEED_INGEST_MAX_ITEMS + 1 }, (_, index) =>
		item({ externalId: `tweet-${index}` }),
	);
	const parsed = parseIngestBody(tooMany, NOW);
	assert.equal(parsed.ok, false);
	if (parsed.ok) return;
	assert.match(parsed.message, /50/);
	// 正好 50 条可以
	const exact = parseIngestBody(tooMany.slice(0, FEED_INGEST_MAX_ITEMS), NOW);
	assert.equal(exact.ok, true);
});

test("校验：坏条目只拒这一条，带 index + reason", () => {
	const parsed = parseIngestBody(
		[
			item(),
			null,
			item({ sourceKey: "  " }),
			item({ title: "" }),
			item({ text: 123 }),
			item({ text: "字".repeat(FEED_INGEST_MAX_TEXT_CHARS + 1) }),
			item({ url: "javascript:alert(1)" }),
			item({ publishedAt: "不是时间" }),
			item({ sourceKey: "k".repeat(65) }),
			item({ externalId: "ok-2", title: "最后一条好的" }),
		],
		NOW,
	);
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.equal(parsed.received, 10);
	assert.equal(parsed.items.length, 2, "两条合法条目入库");
	assert.deepEqual(
		parsed.rejected.map((row) => row.index),
		[1, 2, 3, 4, 5, 6, 7, 8],
	);
	for (const row of parsed.rejected) assert.ok(row.reason.length > 0, "每条拒收都带原因");
	// 正文正好 2000 字可以
	const edge = parseIngestBody([item({ text: "字".repeat(FEED_INGEST_MAX_TEXT_CHARS) })], NOW);
	assert.equal(edge.ok, true);
});

test("校验：缺 publishedAt 用当前时间；sourceName / externalId / url 可缺位", () => {
	const parsed = parseIngestBody(
		[{ sourceKey: "rss", title: "只有标题和正文", text: "正文" }],
		NOW,
	);
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.equal(parsed.items.length, 1);
	const row = parsed.items[0]!;
	assert.equal(row.publishedAt, NOW);
	assert.equal(row.sourceName, null);
	assert.equal(row.externalId, null);
	assert.equal(row.url, null);
	assert.match(row.dedupeKey, /^personal:rss:[0-9a-f]{12}$/, "没有 externalId / url 时用标题+正文哈希");
});

test("去重键：externalId 优先，其次 url 哈希；同一批重复只算一次", () => {
	assert.equal(ingestDedupeKey("s", "e1", "https://a.example/1", "seed"), "personal:s:e1");
	const byUrl = ingestDedupeKey("s", null, "https://a.example/1", "seed");
	assert.match(byUrl, /^personal:s:[0-9a-f]{12}$/);
	assert.equal(ingestDedupeKey("s", null, "https://a.example/1", "other-seed"), byUrl, "url 哈希不受 seed 影响");
	assert.notEqual(ingestDedupeKey("s", null, "https://a.example/2", "seed"), byUrl);
	assert.notEqual(ingestDedupeKey("s", "e1", null, "seed"), ingestDedupeKey("s", "e2", null, "seed"));

	const parsed = parseIngestBody([item(), item(), item({ externalId: "tweet-2" })], NOW);
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.equal(parsed.items.length, 2, "同一批里重复的条目只留一条");
});
