import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { createAuthMiddleware, isRelayInternalRequest, runRelayInternal } from "./auth.ts";

/**
 * 中继反代内部请求不算"外部活口"（2026-12-13）：
 * `relayAppRequest()` 在进程内调 `app.request()` 没有真实 socket，`isLoopback()` 为 false；
 * 不加标记时会被 `onForeignPeer` 记成"主令牌从外部直连"，设置页长出一台幽灵设备。
 */

const TOKEN = "relay-internal-test-token";

function makeApp(seen: unknown[]): Hono {
	const app = new Hono();
	app.use(
		"/api/*",
		createAuthMiddleware(TOKEN, {
			onForeignPeer: (info) => {
				seen.push(info);
			},
		}),
	);
	app.get("/api/ping", (c) => c.text("pong"));
	return app;
}

/** 进程内调 Hono（无真实 socket，等价中继反代的调用方式）。 */
function ping(app: Hono): Promise<Response> {
	return Promise.resolve(app.request("/api/ping", { headers: { Authorization: `Bearer ${TOKEN}` } }));
}

async function withEnv<T>(
	patch: Record<string, string | undefined>,
	run: () => Promise<T>,
): Promise<T> {
	const previous: Record<string, string | undefined> = {};
	for (const key of Object.keys(patch)) previous[key] = process.env[key];
	try {
		for (const [key, value] of Object.entries(patch)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		return await run();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

test("runRelayInternal 包裹：带正确主令牌的内部请求不触发 onForeignPeer", async () => {
	await withEnv({ RELAY_INTERNAL_PEER_AUDIT: undefined }, async () => {
		const seen: unknown[] = [];
		const app = makeApp(seen);
		assert.equal(isRelayInternalRequest(), false, "包裹外不在中继上下文里");
		const response = await runRelayInternal(() => {
			assert.equal(isRelayInternalRequest(), true, "包裹内应标记为中继内部请求");
			return ping(app);
		});
		assert.equal(response.status, 200);
		assert.deepEqual(seen, [], "中继内部请求不该被记成外部设备");
	});
});

test("不加包裹：同类请求仍按旧行为触发 onForeignPeer", async () => {
	await withEnv({ RELAY_INTERNAL_PEER_AUDIT: undefined }, async () => {
		const seen: unknown[] = [];
		const app = makeApp(seen);
		const response = await ping(app);
		assert.equal(response.status, 200);
		assert.equal(seen.length, 1, "没有中继标记时保留旧的误报行为（回滚后可观察）");
	});
});

test("RELAY_INTERNAL_PEER_AUDIT=off 回滚：包裹下仍触发 onForeignPeer", async () => {
	await withEnv({ RELAY_INTERNAL_PEER_AUDIT: "off" }, async () => {
		const seen: unknown[] = [];
		const app = makeApp(seen);
		const response = await runRelayInternal(() => ping(app));
		assert.equal(response.status, 200);
		assert.equal(seen.length, 1, "开关关掉后回到旧行为");
	});
});
