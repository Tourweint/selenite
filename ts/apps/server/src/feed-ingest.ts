/**
 * 推送入口的纯校验层（2026-12-24）：`POST /api/v1/agent/feed/ingest`。
 *
 * 用途：把我自己的信息源（X 时间线 / 小黑盒 / 自选 RSS 采集器）推来的条目收进**个人池当候选**
 * （带正文），交给个人卡流程当可选输入——不是主要来源，主要来源仍是「模型凭记忆主动推理 + 联网检索」。
 *
 * 约定：
 * - body 是**数组**，单次 ≤ 50 条；每条 `{sourceKey, sourceName, externalId, title, text, url, publishedAt}`；
 * - 正文 `text` ≤ 2000 字（超长整条拒收，不做静默截断）；
 * - 去重键 `personal:<sourceKey>:<externalId>`；没有 `externalId` 用 url 哈希；两者都没有用「标题 + 正文」哈希；
 * - 逐条校验：坏条目只拒这一条（带 `index` + `reason`），不整批失败；只有「不是数组 / 超过 50 条」才整批 400；
 * - 纯函数：不碰数据库、不打日志、不回显正文（正文只进候选表）。
 */

import { createHash } from "node:crypto";

/** 单次最多收多少条。 */
export const FEED_INGEST_MAX_ITEMS = 50;
/** 正文最多多少字（超长整条拒收）。 */
export const FEED_INGEST_MAX_TEXT_CHARS = 2000;

const MAX_SOURCE_KEY_CHARS = 64;
const MAX_SOURCE_NAME_CHARS = 80;
const MAX_EXTERNAL_ID_CHARS = 200;
const MAX_TITLE_CHARS = 200;
const MAX_URL_CHARS = 500;

/** 校验通过、准备入库的一条候选。 */
export interface FeedIngestRow {
	sourceKey: string;
	sourceName: string | null;
	externalId: string | null;
	title: string;
	text: string;
	url: string | null;
	publishedAt: string;
	dedupeKey: string;
}

export interface FeedIngestRejection {
	/** 在请求数组里的下标（从 0 起）。 */
	index: number;
	reason: string;
}

export type FeedIngestParse =
	| { ok: true; received: number; items: FeedIngestRow[]; rejected: FeedIngestRejection[] }
	| { ok: false; error: "bad_request"; message: string };

function sha12(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

function trimmedString(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	return text ? text : null;
}

/**
 * 去重键：`personal:<sourceKey>:<externalId 或 url 哈希>`；
 * 两者都没有时退化成「标题 + 正文」哈希（保证同一批重复推送仍然只进一条）。
 */
export function ingestDedupeKey(
	sourceKey: string,
	externalId: string | null,
	url: string | null,
	seed: string,
): string {
	const tail = externalId ?? sha12(url ?? seed);
	return `personal:${sourceKey}:${tail}`;
}

function parseOne(
	raw: unknown,
	index: number,
	nowIso: string,
): { row: FeedIngestRow } | { reason: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { reason: "不是对象" };
	}
	const item = raw as Record<string, unknown>;

	const sourceKey = trimmedString(item.sourceKey);
	if (!sourceKey) return { reason: "sourceKey 缺失或为空" };
	if (sourceKey.length > MAX_SOURCE_KEY_CHARS) return { reason: "sourceKey 超过 64 字" };

	const title = trimmedString(item.title);
	if (!title) return { reason: "title 缺失或为空" };
	if (title.length > MAX_TITLE_CHARS) return { reason: "title 超过 200 字" };

	if (typeof item.text !== "string") return { reason: "text 需要是字符串" };
	const text = item.text.trim();
	if (text.length > FEED_INGEST_MAX_TEXT_CHARS) return { reason: "text 超过 2000 字" };

	const sourceNameRaw = trimmedString(item.sourceName);
	if (sourceNameRaw && sourceNameRaw.length > MAX_SOURCE_NAME_CHARS) {
		return { reason: "sourceName 超过 80 字" };
	}

	const externalIdRaw = trimmedString(item.externalId);
	if (externalIdRaw && externalIdRaw.length > MAX_EXTERNAL_ID_CHARS) {
		return { reason: "externalId 超过 200 字" };
	}

	let url: string | null = null;
	const urlRaw = trimmedString(item.url);
	if (urlRaw) {
		if (urlRaw.length > MAX_URL_CHARS) return { reason: "url 超过 500 字" };
		if (!/^https?:\/\//i.test(urlRaw)) return { reason: "url 需要是 http(s) 链接" };
		url = urlRaw;
	}

	let publishedAt = nowIso;
	const publishedRaw = trimmedString(item.publishedAt);
	if (publishedRaw) {
		const at = Date.parse(publishedRaw);
		if (!Number.isFinite(at)) return { reason: "publishedAt 不是可解析的时间" };
		publishedAt = new Date(at).toISOString();
	}

	return {
		row: {
			sourceKey,
			sourceName: sourceNameRaw,
			externalId: externalIdRaw,
			title,
			text,
			url,
			publishedAt,
			dedupeKey: ingestDedupeKey(sourceKey, externalIdRaw, url, `${title}\n${text}`),
		},
	};
}

/**
 * 校验整个请求体：不是数组 / 超过 50 条 → 整批 400；其余逐条校验，坏条目进 `rejected`。
 * `nowIso` 用于补 `publishedAt` 缺位。
 */
export function parseIngestBody(raw: unknown, nowIso: string): FeedIngestParse {
	if (!Array.isArray(raw)) {
		return { ok: false, error: "bad_request", message: "请求体需要是数组" };
	}
	if (raw.length > FEED_INGEST_MAX_ITEMS) {
		return {
			ok: false,
			error: "bad_request",
			message: `单次最多 ${FEED_INGEST_MAX_ITEMS} 条`,
		};
	}
	const items: FeedIngestRow[] = [];
	const rejected: FeedIngestRejection[] = [];
	const seenInBatch = new Set<string>();
	for (let index = 0; index < raw.length; index += 1) {
		const parsed = parseOne(raw[index], index, nowIso);
		if ("reason" in parsed) {
			rejected.push({ index, reason: parsed.reason });
			continue;
		}
		// 同一批里重复的条目只算一次（后面入库还有 dedupe_key 唯一约束兜底）。
		if (seenInBatch.has(parsed.row.dedupeKey)) continue;
		seenInBatch.add(parsed.row.dedupeKey);
		items.push(parsed.row);
	}
	return { ok: true, received: raw.length, items, rejected };
}
