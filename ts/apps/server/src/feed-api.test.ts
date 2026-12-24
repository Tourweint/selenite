import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import { createAuthMiddleware } from "@lifediary/core/auth";
import {
	FeedFeedbackResponseSchema,
	FeedInstructionResponseSchema,
	FeedListResponseSchema,
	FeedReadResponseSchema,
	FeedRefreshResponseSchema,
} from "@lifediary/shared";
import { FeedStore } from "./feed-store.ts";
import {
	DEFAULT_FEED_INSTRUCTION,
	FEED_INSTRUCTION_MAX_CHARS,
	feedEnabled,
} from "./feed-config.ts";
import { mountFeedApi, type FeedApiDeps } from "./feed-api.ts";

const TOKEN = "feed-test-token";
const NOW = new Date("2026-12-17T12:00:00.000Z");

function tempStore(): FeedStore {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-api-"));
	return new FeedStore(join(root, "feed.sqlite"));
}

function makeApp(deps: FeedApiDeps): Hono {
	const app = new Hono();
	app.use("/api/v1/*", createAuthMiddleware(TOKEN));
	mountFeedApi(app, deps);
	return app;
}

function auth(token: string | null = TOKEN): Record<string, string> {
	return token === null ? {} : { Authorization: `Bearer ${token}` };
}

function insert(
	store: FeedStore,
	dedupeKey: string,
	overrides: Partial<Parameters<FeedStore["insertItem"]>[0]> = {},
): string {
	const id = store.insertItem(
		{
			kind: "memory",
			category: null,
			dedupeKey,
			title: `标题 ${dedupeKey}`,
			summary: "摘要",
			reason: "理由",
			tags: ["标签"],
			link: null,
			sourceRef: dedupeKey,
			sourceName: null,
			publishedAt: "2026-12-16T00:00:00.000Z",
			rankScore: 0.5,
			generator: "local",
			...overrides,
		},
		NOW.toISOString(),
	);
	assert.ok(id);
	return id!;
}

test("开关：FEED_ENABLED 默认开，仅 false / 0 / off 关", () => {
	assert.equal(feedEnabled({}), true);
	assert.equal(feedEnabled({ FEED_ENABLED: "" }), true);
	assert.equal(feedEnabled({ FEED_ENABLED: "true" }), true);
	assert.equal(feedEnabled({ FEED_ENABLED: "1" }), true);
	assert.equal(feedEnabled({ FEED_ENABLED: "on" }), true);
	assert.equal(feedEnabled({ FEED_ENABLED: "false" }), false);
	assert.equal(feedEnabled({ FEED_ENABLED: "0" }), false);
	assert.equal(feedEnabled({ FEED_ENABLED: "off" }), false);
	assert.equal(feedEnabled({ FEED_ENABLED: "OFF" }), false);
});

test("鉴权：全部端点无令牌 / 错令牌均 403 且响应体为空", async () => {
	const store = tempStore();
	const id = insert(store, "memory:auth");
	const app = makeApp({
		enabled: () => true,
		getStore: () => store,
		refresh: async () => ({
			ok: true,
			added: 0,
			skipped: 0,
			total: 1,
			generatedBy: "local",
			at: NOW.toISOString(),
		}),
		now: () => NOW,
	});
	const cases: Array<{ method: "GET" | "POST"; path: string; body?: string }> = [
		{ method: "GET", path: "/api/v1/agent/feed" },
		{ method: "POST", path: "/api/v1/agent/feed/refresh", body: "{}" },
		{ method: "POST", path: "/api/v1/agent/feed/ingest", body: "[]" },
		{ method: "GET", path: "/api/v1/agent/feed/instruction" },
		{ method: "POST", path: "/api/v1/agent/feed/instruction", body: JSON.stringify({ instruction: "x" }) },
		{ method: "POST", path: `/api/v1/agent/feed/${id}/feedback`, body: JSON.stringify({ action: "like" }) },
		{ method: "POST", path: `/api/v1/agent/feed/${id}/read`, body: "{}" },
	];
	for (const item of cases) {
		for (const token of [null, "wrong-token"]) {
			const response = await app.request(item.path, {
				method: item.method,
				headers: {
					...auth(token),
					...(item.body ? { "Content-Type": "application/json" } : {}),
				},
				...(item.body ? { body: item.body } : {}),
			});
			assert.equal(response.status, 403, `${item.method} ${item.path} token=${String(token)}`);
			assert.equal(await response.text(), "", "鉴权失败响应体必须为空");
		}
	}
	// 正确令牌可访问
	const ok = await app.request("/api/v1/agent/feed", { headers: auth() });
	assert.equal(ok.status, 200);
});

test("回滚开关：FEED_ENABLED=false（deps 与 env 两路）全部端点 404 feed_disabled，不碰存储 / 不刷新", async () => {
	let storeTouched = 0;
	let refreshTouched = 0;
	const deps: FeedApiDeps = {
		enabled: () => false,
		getStore: () => {
			storeTouched += 1;
			throw new Error("不应打开存储");
		},
		refresh: async () => {
			refreshTouched += 1;
			throw new Error("不应刷新");
		},
	};
	const app = makeApp(deps);
	const id = "11111111-1111-4111-8111-111111111111";
	const calls: Array<{ method: "GET" | "POST"; path: string; body?: string }> = [
		{ method: "GET", path: "/api/v1/agent/feed" },
		{ method: "GET", path: "/api/v1/agent/feed?limit=999&kind=bogus&cursor=bad" },
		{ method: "POST", path: "/api/v1/agent/feed/refresh", body: "{}" },
		{ method: "POST", path: "/api/v1/agent/feed/ingest", body: "[]" },
		{ method: "GET", path: "/api/v1/agent/feed/instruction" },
		{ method: "POST", path: "/api/v1/agent/feed/instruction", body: JSON.stringify({ instruction: "x" }) },
		{ method: "POST", path: `/api/v1/agent/feed/${id}/feedback`, body: JSON.stringify({ action: "like" }) },
		{ method: "POST", path: `/api/v1/agent/feed/${id}/read` },
	];
	for (const call of calls) {
		const response = await app.request(call.path, {
			method: call.method,
			headers: {
				...auth(),
				...(call.body ? { "Content-Type": "application/json" } : {}),
			},
			...(call.body ? { body: call.body } : {}),
		});
		assert.equal(response.status, 404);
		assert.equal(response.headers.get("cache-control"), "no-store");
		assert.deepEqual(await response.json(), {
			error: "feed_disabled",
			message: "动态未启用（FEED_ENABLED=false）",
		});
	}
	assert.equal(storeTouched, 0, "关闭时不能打开 feed.sqlite");
	assert.equal(refreshTouched, 0, "关闭时不能触发采集 / 生成");

	// 走默认 enabled（活读 env）也生效
	const prev = process.env.FEED_ENABLED;
	process.env.FEED_ENABLED = "false";
	try {
		const envApp = makeApp({
			getStore: () => {
				storeTouched += 1;
				throw new Error("不应打开存储");
			},
			refresh: async () => {
				refreshTouched += 1;
				throw new Error("不应刷新");
			},
		});
		const disabled = await envApp.request("/api/v1/agent/feed", { headers: auth() });
		assert.equal(disabled.status, 404);
		assert.equal(((await disabled.json()) as { error: string }).error, "feed_disabled");
	} finally {
		if (prev === undefined) delete process.env.FEED_ENABLED;
		else process.env.FEED_ENABLED = prev;
	}
	assert.equal(storeTouched, 0);
	assert.equal(refreshTouched, 0);
});

test("动态版块说明：GET 默认 / POST trim 保存与持久化 / 非法输入 400 / 不触发刷新 / no-store", async () => {
	const root = mkdtempSync(join(tmpdir(), "lifediary-feed-api-instruction-"));
	const dbPath = join(root, "feed.sqlite");
	const store = new FeedStore(dbPath);
	let refreshCalls = 0;
	let clock = new Date(NOW);
	const app = makeApp({
		enabled: () => true,
		getStore: () => store,
		refresh: async () => {
			refreshCalls += 1;
			throw new Error("保存说明不应触发刷新");
		},
		now: () => clock,
	});
	const get = () => app.request("/api/v1/agent/feed/instruction", { headers: auth() });
	const post = (body?: string) =>
		app.request("/api/v1/agent/feed/instruction", {
			method: "POST",
			headers: {
				...auth(),
				...(body !== undefined ? { "Content-Type": "application/json" } : {}),
			},
			...(body !== undefined ? { body } : {}),
		});

	// 未保存过：返回默认说明 + updatedAt=null，且不写库
	const initial = await get();
	assert.equal(initial.status, 200);
	assert.equal(initial.headers.get("cache-control"), "no-store");
	const initialParsed = FeedInstructionResponseSchema.parse(await initial.json());
	assert.equal(initialParsed.ok, true);
	assert.equal(initialParsed.instruction, DEFAULT_FEED_INSTRUCTION);
	assert.equal(initialParsed.updatedAt, null);
	assert.equal(store.getMeta("instruction"), null);
	assert.equal(store.getMeta("instruction_updated_at"), null);

	// 保存：trim 后存 feed_meta，返回 trim 值与 ISO updatedAt
	const saved = await post(JSON.stringify({ instruction: "  只看 摄影 与 徒步 的内容  " }));
	assert.equal(saved.status, 200);
	assert.equal(saved.headers.get("cache-control"), "no-store");
	const savedParsed = FeedInstructionResponseSchema.parse(await saved.json());
	assert.equal(savedParsed.ok, true);
	assert.equal(savedParsed.instruction, "只看 摄影 与 徒步 的内容");
	assert.equal(savedParsed.updatedAt, NOW.toISOString());
	assert.equal(store.getMeta("instruction"), "只看 摄影 与 徒步 的内容");
	assert.equal(store.getMeta("instruction_updated_at"), NOW.toISOString());

	// 再 GET 返回保存值
	const after = await get();
	assert.equal(after.status, 200);
	assert.equal(after.headers.get("cache-control"), "no-store");
	const afterParsed = FeedInstructionResponseSchema.parse(await after.json());
	assert.equal(afterParsed.instruction, "只看 摄影 与 徒步 的内容");
	assert.equal(afterParsed.updatedAt, NOW.toISOString());

	// 重新打开同一库仍能读到（持久化）
	const reopened = new FeedStore(dbPath);
	try {
		assert.deepEqual(reopened.getInstruction(), {
			instruction: "只看 摄影 与 徒步 的内容",
			updatedAt: NOW.toISOString(),
		});
	} finally {
		reopened.close();
	}

	// 非法输入：缺 body / 坏 JSON / 非对象 / 缺字段 / 非字符串 / 空串 / 纯空白 / 超长 → 400
	const badBodies: Array<string | undefined> = [
		undefined,
		"{bad json",
		"null",
		"[]",
		JSON.stringify({}),
		JSON.stringify({ instruction: 123 }),
		JSON.stringify({ instruction: null }),
		JSON.stringify({ instruction: "" }),
		JSON.stringify({ instruction: "   \t\n " }),
		JSON.stringify({ instruction: "字".repeat(FEED_INSTRUCTION_MAX_CHARS + 1) }),
	];
	for (const body of badBodies) {
		const before = refreshCalls;
		const response = await post(body);
		assert.equal(response.status, 400, String(body));
		assert.equal(response.headers.get("cache-control"), "no-store");
		const json = (await response.json()) as { error: string; message?: string };
		assert.equal(json.error, "bad_request");
		assert.equal(typeof json.message, "string");
		assert.equal(refreshCalls, before, "非法请求不应触发刷新");
		assert.equal(store.getMeta("instruction"), "只看 摄影 与 徒步 的内容", "非法请求不覆盖已存说明");
	}

	// 边界：trim 后恰好 1000 字符可保存；保存不自动刷新
	clock = new Date(NOW.getTime() + 60_000);
	const maxText = "字".repeat(FEED_INSTRUCTION_MAX_CHARS);
	const maxSaved = await post(JSON.stringify({ instruction: ` ${maxText} ` }));
	assert.equal(maxSaved.status, 200);
	assert.equal(maxSaved.headers.get("cache-control"), "no-store");
	const maxParsed = FeedInstructionResponseSchema.parse(await maxSaved.json());
	assert.equal(maxParsed.instruction, maxText);
	assert.equal(maxParsed.updatedAt, clock.toISOString());
	assert.equal(refreshCalls, 0, "保存说明不自动触发 refresh");
});

test("列表：分页游标、字段完整、排序稳定、kind / includeDisliked / 参数校验、no-store", async () => {
	const store = tempStore();
	const ids = [
		insert(store, "memory:a", { title: "低分卡", rankScore: 0.2, kind: "memory" }),
		insert(store, "news:b", {
			title: "高分资讯",
			rankScore: 0.9,
			kind: "news",
			category: "ai-models",
			link: "https://example.com/b",
			sourceName: "TechCrunch：AI（RSS）",
		}),
		insert(store, "agent:c", { title: "中分活动", rankScore: 0.5, kind: "agent" }),
	];
	store.setFeedback(ids[2]!, "dislike", NOW.toISOString());
	const app = makeApp({
		enabled: () => true,
		getStore: () => store,
		refresh: async () => {
			throw new Error("列表不触发刷新");
		},
		now: () => NOW,
	});

	const first = await app.request("/api/v1/agent/feed?limit=2", { headers: auth() });
	assert.equal(first.status, 200);
	assert.equal(first.headers.get("cache-control"), "no-store");
	const firstJson = (await first.json()) as Record<string, unknown>;
	const parsedFirst = FeedListResponseSchema.safeParse(firstJson);
	assert.equal(parsedFirst.success, true, JSON.stringify(parsedFirst));
	const body = parsedFirst.data!;
	assert.equal(body.ok, true);
	assert.equal(body.total, 2, "默认过滤 dislike");
	assert.equal(body.items.length, 2);
	assert.equal(body.hasMore, false);
	assert.equal(body.nextCursor, null);
	assert.equal(body.items[0]!.kind, "news");
	assert.equal(body.items[0]!.link, "https://example.com/b");
	assert.equal(body.items[0]!.sourceName, "TechCrunch：AI（RSS）", "sourceName 独立字段随列表返回");
	assert.equal(body.items[0]!.category, "ai-models", "category 独立字段随列表返回");
	assert.equal(body.items[1]!.kind, "memory");
	assert.equal(body.items[1]!.sourceName, null, "非资讯 sourceName = null");
	assert.equal(body.items[1]!.category, null, "非资讯 category = null");
	for (const item of body.items) {
		assert.match(item.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
		for (const key of [
			"id",
			"kind",
			"category",
			"title",
			"summary",
			"reason",
			"tags",
			"link",
			"sourceRef",
			"sourceName",
			"publishedAt",
			"createdAt",
			"feedback",
			"read",
			"generator",
		]) {
			assert.ok(key in item, `缺少字段 ${key}`);
		}
	}

	const includeDisliked = await app.request("/api/v1/agent/feed?includeDisliked=1", {
		headers: auth(),
	});
	const includeJson = FeedListResponseSchema.parse(await includeDisliked.json());
	assert.equal(includeJson.total, 3);
	assert.ok(includeJson.items.some((item) => item.feedback === "dislike"));

	const kindFiltered = await app.request("/api/v1/agent/feed?kind=news", { headers: auth() });
	const kindJson = FeedListResponseSchema.parse(await kindFiltered.json());
	assert.equal(kindJson.total, 1);
	assert.equal(kindJson.items[0]!.kind, "news");

	// 造 25 条翻页，验证游标无重无漏
	const root2 = mkdtempSync(join(tmpdir(), "lifediary-feed-api-page-"));
	const store2 = new FeedStore(join(root2, "feed.sqlite"));
	for (let i = 0; i < 25; i += 1) {
		insert(store2, `memory:page${i}`, {
			title: `分页 ${i}`,
			rankScore: Math.round((0.1 + i * 0.03) * 100) / 100,
			publishedAt: new Date(NOW.getTime() - i * 60_000).toISOString(),
		});
	}
	const pageApp = makeApp({ enabled: () => true, getStore: () => store2, now: () => NOW });
	const seen = new Set<string>();
	let cursor: string | null = null;
	let pages = 0;
	while (true) {
		const url = `/api/v1/agent/feed?limit=10${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
		const response = await pageApp.request(url, { headers: auth() });
		assert.equal(response.status, 200);
		const page = FeedListResponseSchema.parse(await response.json());
		assert.equal(page.total, 25);
		for (const item of page.items) {
			assert.ok(!seen.has(item.id), "分页不能重复");
			seen.add(item.id);
		}
		pages += 1;
		if (!page.hasMore) {
			assert.equal(page.nextCursor, null);
			break;
		}
		assert.ok(page.nextCursor);
		cursor = page.nextCursor;
		if (pages > 5) break;
	}
	assert.equal(seen.size, 25);
	assert.equal(pages, 3);

	for (const bad of ["limit=0", "limit=51", "limit=abc", "limit=1.5", "kind=social"]) {
		const response = await app.request(`/api/v1/agent/feed?${bad}`, { headers: auth() });
		assert.equal(response.status, 400, bad);
		assert.equal(response.headers.get("cache-control"), "no-store");
		const json = (await response.json()) as { error: string };
		assert.equal(json.error, "bad_request");
	}
	const badCursor = await app.request("/api/v1/agent/feed?cursor=not-valid-cursor", {
		headers: auth(),
	});
	assert.equal(badCursor.status, 400);
	assert.equal(((await badCursor.json()) as { error: string }).error, "bad_cursor");
});

test("刷新端点：body 可选 / force 严格布尔 / 非法 JSON 400 / 内部失败 500 不泄密", async () => {
	const calls: boolean[] = [];
	let behavior: "ok" | "throw" = "ok";
	const app = makeApp({
		enabled: () => true,
		getStore: () => tempStore(),
		refresh: async (force) => {
			calls.push(Boolean(force));
			if (behavior === "throw") throw new Error("secret upstream message");
			return {
				ok: true,
				added: 1,
				skipped: 2,
				total: 3,
				generatedBy: force ? "llm" : "local",
				...(force ? {} : { throttled: false }),
				at: NOW.toISOString(),
			} as never;
		},
		now: () => NOW,
	});
	const cases: Array<{ body?: string; status: number; force?: boolean }> = [
		{ status: 200, force: false },
		{ body: "", status: 200, force: false },
		{ body: "{}", status: 200, force: false },
		{ body: JSON.stringify({ force: true }), status: 200, force: true },
		{ body: JSON.stringify({ force: false }), status: 200, force: false },
		{ body: "{bad json", status: 400 },
		{ body: JSON.stringify({ force: "yes" }), status: 400 },
		{ body: JSON.stringify({ force: 1 }), status: 400 },
		{ body: "[]", status: 400 },
		{ body: "null", status: 400 },
	];
	for (const item of cases) {
		const before = calls.length;
		const response = await app.request("/api/v1/agent/feed/refresh", {
			method: "POST",
			headers: auth(),
			...(item.body !== undefined ? { body: item.body } : {}),
		});
		assert.equal(response.status, item.status, JSON.stringify(item));
		assert.equal(response.headers.get("cache-control"), "no-store");
		if (item.status === 200) {
			const parsed = FeedRefreshResponseSchema.parse(await response.json());
			assert.equal(parsed.ok, true);
			assert.equal(calls.length, before + 1);
			assert.equal(calls[calls.length - 1], item.force);
		} else {
			assert.equal(calls.length, before, "非法请求不应触发刷新");
			assert.equal(((await response.json()) as { error: string }).error, "bad_request");
		}
	}

	behavior = "throw";
	const failed = await app.request("/api/v1/agent/feed/refresh", {
		method: "POST",
		headers: auth(),
		body: "{}",
	});
	assert.equal(failed.status, 500);
	assert.equal(failed.headers.get("cache-control"), "no-store");
	const failedBody = (await failed.json()) as { error: string; message: string };
	assert.equal(failedBody.error, "refresh_failed");
	assert.ok(!failedBody.message.includes("secret upstream"));
});

test("反馈 / 已读端点：持久化、幂等、400 / 404 契约与 no-store", async () => {
	const store = tempStore();
	const id = insert(store, "memory:fb", { title: "反馈卡" });
	let clock = new Date(NOW);
	const app = makeApp({
		enabled: () => true,
		getStore: () => store,
		now: () => clock,
	});
	const post = (path: string, body?: string) =>
		app.request(path, {
			method: "POST",
			headers: {
				...auth(),
				...(body !== undefined ? { "Content-Type": "application/json" } : {}),
			},
			...(body !== undefined ? { body } : {}),
		});

	for (const action of ["like", "dislike", "clear"] as const) {
		const response = await post(`/api/v1/agent/feed/${id}/feedback`, JSON.stringify({ action }));
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("cache-control"), "no-store");
		const parsed = FeedFeedbackResponseSchema.parse(await response.json());
		assert.equal(parsed.ok, true);
		assert.equal(parsed.id, id);
		assert.equal(parsed.feedback, action === "clear" ? null : action);
		const list = await app.request("/api/v1/agent/feed", { headers: auth() });
		const listed = FeedListResponseSchema.parse(await list.json());
		assert.equal(listed.total, action === "dislike" ? 0 : 1);
	}

	for (const body of [
		undefined,
		"{bad",
		JSON.stringify({}),
		JSON.stringify({ action: "love" }),
		JSON.stringify({ action: "like", extra: "ok" }),
	]) {
		const response = await post(`/api/v1/agent/feed/${id}/feedback`, body);
		if (body === JSON.stringify({ action: "like", extra: "ok" })) {
			assert.equal(response.status, 200, "多余字段不拒绝");
			assert.equal(FeedFeedbackResponseSchema.parse(await response.json()).feedback, "like");
		} else {
			assert.equal(response.status, 400, String(body));
			assert.equal(((await response.json()) as { error: string }).error, "bad_request");
		}
	}
	const missing = await post(
		"/api/v1/agent/feed/11111111-1111-4111-8111-111111111111/feedback",
		JSON.stringify({ action: "like" }),
	);
	assert.equal(missing.status, 404);
	assert.equal(missing.headers.get("cache-control"), "no-store");
	assert.equal(((await missing.json()) as { error: string }).error, "not_found");

	// 已读（幂等且不覆盖已有 readAt；现在时间推进后仍是首次时间）
	const read1 = await post(`/api/v1/agent/feed/${id}/read`);
	assert.equal(read1.status, 200);
	assert.equal(read1.headers.get("cache-control"), "no-store");
	const parsedRead = FeedReadResponseSchema.parse(await read1.json());
	assert.equal(parsedRead.read, true);
	assert.equal(parsedRead.readAt, NOW.toISOString());
	clock = new Date(NOW.getTime() + 60_000);
	const read2 = await post(`/api/v1/agent/feed/${id}/read`, "{}");
	assert.equal(read2.status, 200);
	const parsedRead2 = FeedReadResponseSchema.parse(await read2.json());
	assert.equal(parsedRead2.readAt, parsedRead.readAt, "重复 read 幂等");
	const list = await app.request("/api/v1/agent/feed", { headers: auth() });
	const listed = FeedListResponseSchema.parse(await list.json());
	assert.equal(listed.items[0]!.read, true);

	const missingRead = await post("/api/v1/agent/feed/11111111-1111-4111-8111-111111111111/read");
	assert.equal(missingRead.status, 404);
	assert.equal(missingRead.headers.get("cache-control"), "no-store");
	assert.equal(((await missingRead.json()) as { error: string }).error, "not_found");
});

test("列表（2026-12-24）：kind=personal 可筛、generator=agent 出参、未知 kind 仍 400", async () => {
	const store = tempStore();
	insert(store, "personal:url:1", {
		kind: "personal",
		title: "个人卡",
		rankScore: 0.9,
		generator: "agent",
		link: "https://example.com/p/1",
		sourceName: "example.com",
	});
	insert(store, "news:b", { kind: "news", rankScore: 0.5 });
	const app = makeApp({
		enabled: () => true,
		getStore: () => store,
		refresh: async () => {
			throw new Error("列表不触发刷新");
		},
		now: () => NOW,
	});

	const filtered = await app.request("/api/v1/agent/feed?kind=personal", { headers: auth() });
	assert.equal(filtered.status, 200);
	const json = FeedListResponseSchema.parse(await filtered.json());
	assert.equal(json.total, 1);
	assert.equal(json.items[0]!.kind, "personal");
	assert.equal(json.items[0]!.generator, "agent");
	assert.equal(json.items[0]!.sourceName, "example.com");
	assert.equal(json.items[0]!.category, null, "个人卡不占资讯分类");

	const bad = await app.request("/api/v1/agent/feed?kind=social", { headers: auth() });
	assert.equal(bad.status, 400);
});

test("推送入口（2026-12-24）：数组 body 收进个人池当候选；去重 / 拒收 / 超量 400；不写卡片", async () => {
	const store = tempStore();
	const app = makeApp({
		enabled: () => true,
		getStore: () => store,
		refresh: async () => {
			throw new Error("推送不触发刷新");
		},
		now: () => NOW,
	});
	const post = (body: unknown) =>
		app.request("/api/v1/agent/feed/ingest", {
			method: "POST",
			headers: { ...auth(), "Content-Type": "application/json" },
			body: typeof body === "string" ? body : JSON.stringify(body),
		});

	const good = {
		sourceKey: "x-feed",
		sourceName: "X / @someone",
		externalId: "tweet-1",
		title: "一条推文",
		text: "推文正文",
		url: "https://x.com/someone/status/1",
		publishedAt: "2026-12-17T11:00:00.000Z",
	};

	const first = await post([good, { sourceKey: "x-feed", title: "缺正文类型", text: 1 }]);
	assert.equal(first.status, 200);
	assert.equal(first.headers.get("cache-control"), "no-store");
	const firstJson = (await first.json()) as {
		ok: boolean;
		received: number;
		accepted: number;
		duplicates: number;
		rejected: Array<{ index: number; reason: string }>;
		pending: number;
	};
	assert.equal(firstJson.ok, true);
	assert.equal(firstJson.received, 2);
	assert.equal(firstJson.accepted, 1);
	assert.equal(firstJson.duplicates, 0);
	assert.equal(firstJson.rejected.length, 1);
	assert.equal(firstJson.rejected[0]!.index, 1);
	assert.equal(firstJson.pending, 1);

	// 候选进了个人池（带正文），且没有变成卡片
	const pending = store.listInbox(10);
	assert.equal(pending.length, 1);
	assert.equal(pending[0]!.source_key, "x-feed");
	assert.equal(pending[0]!.title, "一条推文");
	assert.equal(pending[0]!.text, "推文正文");
	assert.equal(pending[0]!.url, "https://x.com/someone/status/1");
	assert.equal(pending[0]!.dedupe_key, "personal:x-feed:tweet-1");
	assert.equal(store.countAll(), 0, "推送只进候选表，不写 feed_items");

	// 重复推送同一 externalId → duplicates
	const again = await post([good]);
	const againJson = (await again.json()) as { accepted: number; duplicates: number; pending: number };
	assert.equal(againJson.accepted, 0);
	assert.equal(againJson.duplicates, 1);
	assert.equal(againJson.pending, 1);

	// 不是数组 / 超过 50 条 → 400
	const notArray = await post({ items: [good] });
	assert.equal(notArray.status, 400);
	const tooMany = await post(
		Array.from({ length: 51 }, (_, index) => ({ ...good, externalId: `tweet-${index}` })),
	);
	assert.equal(tooMany.status, 400);

	// 空数组：合法但什么都不做
	const empty = await post([]);
	assert.equal(empty.status, 200);
	assert.equal(((await empty.json()) as { accepted: number }).accepted, 0);

	// 消费后不再出现在候选里
	const consumed = store.markInboxConsumed([pending[0]!.id], NOW.toISOString());
	assert.equal(consumed, 1);
	assert.equal(store.listInbox(10).length, 0);
	assert.equal(store.countInboxPending(), 0);
});
