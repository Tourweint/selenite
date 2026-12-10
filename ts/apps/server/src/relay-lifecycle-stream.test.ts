import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import type { RelayHttpStreamSink } from "./relay-client.ts";
import { bindRelayApp, dispatchRelayHttpStream } from "./relay-lifecycle.ts";

/**
 * 中继流式反代的 harness 侧（2026-12-11，504 修复）。
 *
 * 不起真实网络：把一条进程内 Hono app 绑给 relay-lifecycle，直接调
 * `dispatchRelayHttpStream`，断言 SSE 边读边交、非 SSE 整包、异常 abort、
 * 响应头白名单。relay-client 的帧形态在 relay-client.test.ts 覆盖。
 */

interface RecordedSink {
	sink: RelayHttpStreamSink;
	headers: Array<{ status: number; headers: Record<string, string> }>;
	chunks: string[];
	ended: number;
	aborted: string[];
}

function recordingSink(): RecordedSink {
	const recorded: RecordedSink = {
		sink: {
			headers: (status, headers) => recorded.headers.push({ status, headers }),
			chunk: (data) => recorded.chunks.push(data),
			end: () => {
				recorded.ended += 1;
			},
			abort: (message) => recorded.aborted.push(message ?? ""),
		},
		headers: [],
		chunks: [],
		ended: 0,
		aborted: [],
	};
	return recorded;
}

const REQUEST = {
	method: "GET",
	path: "/api/v1/test/stream",
	query: "?since=1",
	headers: { authorization: "Bearer mobile-token" },
	body: null,
};

test("SSE 响应：先发 headers，再逐段 chunk，最后 end", async () => {
	const app = new Hono();
	app.get("/api/v1/test/stream", () => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("data: 你"));
				controller.enqueue(new TextEncoder().encode("好\n\n"));
				controller.close();
			},
		});
		return new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "x-internal": "no" },
		});
	});
	bindRelayApp(app);
	const recorded = recordingSink();

	const outcome = await dispatchRelayHttpStream(REQUEST, recorded.sink);

	assert.equal(outcome, undefined);
	assert.equal(recorded.headers.length, 1);
	assert.equal(recorded.headers[0].status, 200);
	assert.deepEqual(recorded.headers[0].headers, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache",
	});
	assert.equal(recorded.chunks.join(""), "data: 你好\n\n");
	assert.equal(recorded.ended, 1);
	assert.equal(recorded.aborted.length, 0);
});

test("非 SSE 响应：返回整包，不发 headers", async () => {
	const app = new Hono();
	app.get("/api/v1/test/stream", (c) => c.json({ ok: true }, 201));
	bindRelayApp(app);
	const recorded = recordingSink();

	const outcome = await dispatchRelayHttpStream(REQUEST, recorded.sink);

	assert.deepEqual(outcome, { status: 201, body: '{"ok":true}' });
	assert.equal(recorded.headers.length, 0);
	assert.equal(recorded.chunks.length, 0);
	assert.equal(recorded.ended, 0);
});

test("SSE 读到一半失败：已发 headers → abort，不再 end", async () => {
	const app = new Hono();
	app.get("/api/v1/test/stream", () => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("data: 一半\n\n"));
				controller.error(new Error("upstream broke"));
			},
		});
		return new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	});
	bindRelayApp(app);
	const recorded = recordingSink();

	const outcome = await dispatchRelayHttpStream(REQUEST, recorded.sink);

	assert.equal(outcome, undefined);
	assert.equal(recorded.headers.length, 1);
	assert.deepEqual(recorded.aborted, ["stream_error"]);
	assert.equal(recorded.ended, 0);
});

test("内部调用仍映射 AGENT_TOKEN 为 Authorization（手机令牌不直通）", async () => {
	const previous = process.env.AGENT_TOKEN;
	process.env.AGENT_TOKEN = "host-token";
	const app = new Hono();
	let seen = "";
	app.get("/api/v1/test/stream", (c) => {
		seen = c.req.header("authorization") ?? "";
		return c.json({ ok: true });
	});
	bindRelayApp(app);
	try {
		await dispatchRelayHttpStream(REQUEST, recordingSink().sink);
		assert.equal(seen, "Bearer host-token");
	} finally {
		if (previous === undefined) delete process.env.AGENT_TOKEN;
		else process.env.AGENT_TOKEN = previous;
	}
});
