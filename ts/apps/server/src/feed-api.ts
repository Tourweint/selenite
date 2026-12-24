/**
 * 个人动态（推荐流）HTTP 端点（2026-12-17 E-2）。
 *
 * 方案：`docs/设计方案/2026-12-17-Muse式个人动态（推荐流）方案.md` §7。
 * 七个端点（全部挂在 `/api/v1/*` 既有鉴权中间件之后，鉴权失败 403 空体由中间件负责）：
 *   GET  /api/v1/agent/feed                     分页读取已持久化卡片
 *   POST /api/v1/agent/feed/refresh             采集 + 生成 + 入库（单飞 + 节流）
 *   POST /api/v1/agent/feed/ingest              推送入口：把个人源条目收进个人池当候选（≤50 条 / 正文 ≤2000 字）
 *   GET  /api/v1/agent/feed/instruction         读取「动态版块说明」（未保存过返回默认说明）
 *   POST /api/v1/agent/feed/instruction         保存「动态版块说明」（trim 后 1–1000 字符）
 *   POST /api/v1/agent/feed/:id/feedback        喜欢 / 不感兴趣 / 清除反馈
 *   POST /api/v1/agent/feed/:id/read            标记已读（幂等）
 * 所有响应带 `Cache-Control: no-store`（私人动态）。
 * `FEED_ENABLED=false`：七个端点均 404 `feed_disabled`，不读任何数据源、不打开 feed SQLite。
 */

import type { Context, Hono } from "hono";
import {
	FeedFeedbackRequestSchema,
	FeedInstructionRequestSchema,
	type FeedKind,
	type FeedRefreshResponse,
} from "@lifediary/shared";
import { DEFAULT_FEED_INSTRUCTION, feedDbPath, feedEnabled } from "./feed-config.ts";
import { decodeFeedCursor, encodeFeedCursor, feedItemView, FeedStore } from "./feed-store.ts";
import { createFeedRuntime, type FeedRuntime } from "./feed-generate.ts";
import { parseIngestBody } from "./feed-ingest.ts";

const FEED_KINDS: readonly FeedKind[] = ["memory", "conversation", "agent", "news", "personal"];

export interface FeedApiDeps {
	/** 总开关（默认活读 env `FEED_ENABLED`）。 */
	enabled?: () => boolean;
	/** 打开 / 取 feed 存储（默认懒建单例，路径读 `FEED_DB_PATH`）。 */
	getStore?: () => FeedStore;
	/** 刷新入口（默认懒建 runtime，复用同一 store / 来源 / 模型配置）。 */
	refresh?: (force?: boolean) => Promise<FeedRefreshResponse>;
	now?: () => Date;
}

let defaultStore: FeedStore | null = null;
let defaultRuntime: FeedRuntime | null = null;

/** 懒建默认 feed 库：仅在启用且真正访问端点 / 定时刷新时打开。 */
export function defaultFeedStore(env: NodeJS.ProcessEnv = process.env): FeedStore {
	if (!defaultStore) defaultStore = new FeedStore(feedDbPath(env));
	return defaultStore;
}

/** 默认刷新 runtime（与 HTTP 端点共用同一 store，保证单例 / 单飞）。 */
export function defaultFeedRuntime(): FeedRuntime {
	if (!defaultRuntime) {
		defaultRuntime = createFeedRuntime({ store: defaultFeedStore() });
	}
	return defaultRuntime;
}

type FeedStatus = 200 | 400 | 404 | 500;

function sendFeedJson(c: Context, body: unknown, status: FeedStatus = 200) {
	c.header("Cache-Control", "no-store");
	return c.json(body as Record<string, unknown>, status);
}

const DISABLED_BODY = {
	error: "feed_disabled",
	message: "动态未启用（FEED_ENABLED=false）",
};

function parseLimit(raw: string | undefined): number | null {
	if (raw === undefined) return 20;
	const text = raw.trim();
	if (!/^\d+$/.test(text)) return null;
	const value = Number(text);
	if (!Number.isInteger(value) || value < 1 || value > 50) return null;
	return value;
}

function parseKind(raw: string | undefined): FeedKind | null | "invalid" {
	if (raw === undefined) return null;
	const text = raw.trim();
	if (!text) return "invalid";
	return (FEED_KINDS as readonly string[]).includes(text) ? (text as FeedKind) : "invalid";
}

export function mountFeedApi(app: Hono, deps: FeedApiDeps = {}): void {
	const enabled = deps.enabled ?? (() => feedEnabled(process.env));
	const getStore = deps.getStore ?? defaultFeedStore;
	const refreshFn = deps.refresh ?? ((force?: boolean) => defaultFeedRuntime().refresh(force));
	const now = deps.now ?? (() => new Date());

	// ── 列表（分页游标）────────────────────────────────────────
	app.get("/api/v1/agent/feed", (c) => {
		if (!enabled()) return sendFeedJson(c, DISABLED_BODY, 404);

		const limit = parseLimit(c.req.query("limit"));
		if (limit === null) {
			return sendFeedJson(c, { error: "bad_request", message: "limit 需要 1–50" }, 400);
		}
		const kind = parseKind(c.req.query("kind"));
		if (kind === "invalid") {
			return sendFeedJson(
				c,
				{ error: "bad_request", message: "kind 需要 memory / conversation / agent / news / personal" },
				400,
			);
		}
		const includeDislikedRaw = (c.req.query("includeDisliked") ?? "").trim().toLowerCase();
		const includeDisliked = includeDislikedRaw === "1" || includeDislikedRaw === "true";
		const cursorRaw = (c.req.query("cursor") ?? "").trim();
		let cursor = null;
		if (cursorRaw) {
			cursor = decodeFeedCursor(cursorRaw);
			if (!cursor) {
				return sendFeedJson(c, { error: "bad_cursor", message: "cursor 不合法" }, 400);
			}
		}
		try {
			const store = getStore();
			const result = store.list({
				limit,
				cursor,
				kind,
				includeDisliked,
			});
			const items = result.rows.map(feedItemView);
			const last = result.rows[result.rows.length - 1];
			const nextCursor = result.hasMore && last ? encodeFeedCursor(last) : null;
			return sendFeedJson(c, {
				ok: true,
				items,
				nextCursor,
				hasMore: result.hasMore,
				total: result.total,
			});
		} catch {
			return sendFeedJson(c, { error: "internal_error", message: "动态读取失败" }, 500);
		}
	});

	// ── 刷新（单飞 + 节流）────────────────────────────────────
	app.post("/api/v1/agent/feed/refresh", async (c) => {
		if (!enabled()) return sendFeedJson(c, DISABLED_BODY, 404);

		const raw = await c.req.text().catch(() => null);
		if (raw === null) {
			return sendFeedJson(c, { error: "bad_request", message: "请求体不合法" }, 400);
		}
		let body: Record<string, unknown> = {};
		if (raw.trim()) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw);
			} catch {
				return sendFeedJson(c, { error: "bad_request", message: "请求体不是合法 JSON" }, 400);
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return sendFeedJson(c, { error: "bad_request", message: "请求体需要是 JSON 对象" }, 400);
			}
			body = parsed as Record<string, unknown>;
		}
		if ("force" in body && typeof body.force !== "boolean") {
			return sendFeedJson(c, { error: "bad_request", message: "force 需要是布尔" }, 400);
		}
		const force = body.force === true;
		try {
			const result = await refreshFn(force);
			return sendFeedJson(c, result, 200);
		} catch {
			return sendFeedJson(c, { error: "refresh_failed", message: "动态刷新失败" }, 500);
		}
	});

	// ── 推送入口（个人池候选，2026-12-24）────────────────────────
	app.post("/api/v1/agent/feed/ingest", async (c) => {
		if (!enabled()) return sendFeedJson(c, DISABLED_BODY, 404);

		let parsedBody: unknown;
		try {
			parsedBody = await c.req.json();
		} catch {
			return sendFeedJson(c, { error: "bad_request", message: "请求体不是合法 JSON" }, 400);
		}
		const at = now().toISOString();
		const checked = parseIngestBody(parsedBody, at);
		if (!checked.ok) {
			return sendFeedJson(c, { error: checked.error, message: checked.message }, 400);
		}
		try {
			const store = getStore();
			const result = store.insertInbox(checked.items, at);
			return sendFeedJson(
				c,
				{
					ok: true,
					received: checked.received,
					accepted: result.accepted,
					duplicates: result.duplicates,
					rejected: checked.rejected,
					pending: store.countInboxPending(),
				},
				200,
			);
		} catch {
			return sendFeedJson(c, { error: "internal_error", message: "候选入库失败" }, 500);
		}
	});

	// ── 动态版块说明（instruction）──────────────────────────────
	app.get("/api/v1/agent/feed/instruction", (c) => {
		if (!enabled()) return sendFeedJson(c, DISABLED_BODY, 404);
		try {
			const stored = getStore().getInstruction();
			return sendFeedJson(c, {
				ok: true,
				instruction: stored?.instruction ?? DEFAULT_FEED_INSTRUCTION,
				updatedAt: stored?.updatedAt ?? null,
			});
		} catch {
			return sendFeedJson(c, { error: "internal_error", message: "动态版块说明读取失败" }, 500);
		}
	});

	app.post("/api/v1/agent/feed/instruction", async (c) => {
		if (!enabled()) return sendFeedJson(c, DISABLED_BODY, 404);

		let parsedBody: unknown;
		try {
			parsedBody = await c.req.json();
		} catch {
			return sendFeedJson(c, { error: "bad_request", message: "请求体不是合法 JSON" }, 400);
		}
		const checked = FeedInstructionRequestSchema.safeParse(parsedBody);
		if (!checked.success) {
			return sendFeedJson(
				c,
				{ error: "bad_request", message: "instruction 需要 1–1000 字符的非空字符串" },
				400,
			);
		}
		const instruction = checked.data.instruction;
		const updatedAt = now().toISOString();
		try {
			getStore().setInstruction(instruction, updatedAt);
			return sendFeedJson(c, { ok: true, instruction, updatedAt }, 200);
		} catch {
			return sendFeedJson(c, { error: "internal_error", message: "动态版块说明保存失败" }, 500);
		}
	});

	// ── 反馈 ─────────────────────────────────────────────────
	app.post("/api/v1/agent/feed/:id/feedback", async (c) => {
		if (!enabled()) return sendFeedJson(c, DISABLED_BODY, 404);

		let parsedBody: unknown;
		try {
			parsedBody = await c.req.json();
		} catch {
			return sendFeedJson(c, { error: "bad_request", message: "请求体不是合法 JSON" }, 400);
		}
		const checked = FeedFeedbackRequestSchema.safeParse(parsedBody);
		if (!checked.success) {
			return sendFeedJson(
				c,
				{ error: "bad_request", message: "action 需要 like / dislike / clear" },
				400,
			);
		}
		const id = c.req.param("id");
		try {
			const row = getStore().setFeedback(id, checked.data.action, now().toISOString());
			if (!row) {
				return sendFeedJson(c, { error: "not_found", message: "动态不存在" }, 404);
			}
			const feedback = row.feedback === "like" || row.feedback === "dislike" ? row.feedback : null;
			return sendFeedJson(c, {
				ok: true,
				id: row.id,
				feedback,
				updatedAt: row.updated_at,
			});
		} catch {
			return sendFeedJson(c, { error: "internal_error", message: "反馈保存失败" }, 500);
		}
	});

	// ── 已读（幂等）────────────────────────────────────────────
	app.post("/api/v1/agent/feed/:id/read", async (c) => {
		if (!enabled()) return sendFeedJson(c, DISABLED_BODY, 404);
		const id = c.req.param("id");
		const at = now().toISOString();
		try {
			const row = getStore().markRead(id, at);
			if (!row) {
				return sendFeedJson(c, { error: "not_found", message: "动态不存在" }, 404);
			}
			return sendFeedJson(c, {
				ok: true,
				id: row.id,
				read: true,
				readAt: row.read_at ?? at,
			});
		} catch {
			return sendFeedJson(c, { error: "internal_error", message: "已读保存失败" }, 500);
		}
	});
}
