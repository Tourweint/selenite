import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import type { RelayInvokePayload } from "@lifediary/shared";
import { RelayClient, type RelayClientOptions } from "./relay-client.ts";

/**
 * 中继客户端的心跳与半开检测（2026-11-14 稳定性补丁）。
 *
 * 背景见 relay-client.ts 文件头：握手后长时间没有出站帧时，家用宽带 / 运营商 NAT
 * 会在几十秒内回收"静默连接"，表现成"连上几十秒又掉、掉完又连上"。
 * 这组测试用假中继（本机 ws 服务，端口 0）验证两件事：
 * 1. 心跳真的在发，且链路一直活着（不产生重连）；
 * 2. 对端不回应（半开）时，客户端会按 livenessMs 主动断开并重连，而不是干等到超时。
 *
 * 不碰真中继、不落盘、不读 env：纯传输层行为。
 */

interface FakeFrame {
	kind?: string;
	id?: string;
	payload?: unknown;
}

interface FakeRelay {
	url: string;
	close: () => Promise<void>;
	pings: () => number;
	pongs: () => number;
	/** 客户端发来的帧（流式回包断言用） */
	frames: () => FakeFrame[];
	waitFor: (kind: string, timeoutMs?: number) => Promise<FakeFrame>;
	waitForCount: (kind: string, count: number, timeoutMs?: number) => Promise<FakeFrame[]>;
	send: (frame: unknown) => void;
}

/** 假中继：hello → welcome；`replyPing=false` 时装死（模拟半开死链）。 */
async function startFakeRelay(options: {
	replyPing: boolean;
	capabilities?: string[];
}): Promise<FakeRelay> {
	const wss = new WebSocketServer({ port: 0 });
	let pingCount = 0;
	let pongCount = 0;
	let current: WebSocket | null = null;
	const sockets = new Set<WebSocket>();
	const received: FakeFrame[] = [];
	const waiters: Array<{ kind: string; resolve: (frame: FakeFrame) => void; timer: ReturnType<typeof setTimeout> }> = [];

	wss.on("connection", (socket) => {
		sockets.add(socket);
		current = socket;
		socket.on("message", (raw: Buffer) => {
			let frame: FakeFrame = {};
			try {
				frame = JSON.parse(raw.toString("utf8")) as FakeFrame;
			} catch {
				return;
			}
			if (frame.kind === "ping") {
				pingCount += 1;
				if (options.replyPing) socket.send(JSON.stringify({ kind: "pong", at: Date.now() }));
				return;
			}
			if (frame.kind === "hello") {
				socket.send(
					JSON.stringify({
						kind: "welcome",
						deviceId: "fake-device",
						devices: [],
						...(options.capabilities ? { capabilities: options.capabilities } : {}),
					}),
				);
				return;
			}
			received.push(frame);
			const index = waiters.findIndex((waiter) => waiter.kind === frame.kind);
			if (index >= 0) {
				const [waiter] = waiters.splice(index, 1);
				clearTimeout(waiter.timer);
				waiter.resolve(frame);
			}
		});
		socket.on("close", () => {
			pongCount += 1;
			sockets.delete(socket);
			if (current === socket) current = null;
		});
	});

	await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
	const port = (wss.address() as { port: number }).port;
	return {
		url: `ws://127.0.0.1:${port}`,
		pings: () => pingCount,
		pongs: () => pongCount,
		frames: () => [...received],
		waitFor: (kind, timeoutMs = 1_000) =>
			new Promise<FakeFrame>((resolve, reject) => {
				const existing = received.find((frame) => frame.kind === kind);
				if (existing) {
					resolve(existing);
					return;
				}
				const timer = setTimeout(() => {
					const index = waiters.findIndex((item) => item.timer === timer);
					if (index >= 0) waiters.splice(index, 1);
					reject(new Error(`等待帧 ${kind} 超时`));
				}, timeoutMs);
				waiters.push({ kind, resolve, timer });
			}),
		waitForCount: (kind, count, timeoutMs = 1_000) =>
			new Promise<FakeFrame[]>((resolve, reject) => {
				const startedAt = Date.now();
				const poll = (): void => {
					const matches = received.filter((frame) => frame.kind === kind);
					if (matches.length >= count) {
						resolve(matches);
						return;
					}
					if (Date.now() - startedAt > timeoutMs) {
						reject(new Error(`等待 ${count} 个 ${kind} 帧超时（现有 ${matches.length}）`));
						return;
					}
					setTimeout(poll, 10);
				};
				poll();
			}),
		send: (frame) => {
			if (!current) throw new Error("假中继还没有连接");
			current.send(JSON.stringify(frame));
		},
		close: async () => {
			for (const socket of sockets) {
				try {
					socket.terminate();
				} catch {
					/* 已在关闭途中 */
				}
			}
			await new Promise<void>((resolve) => wss.close(() => resolve()));
		},
	};
}

function makeClient(url: string, overrides: { heartbeatMs: number; livenessMs: number }): RelayClient {
	return new RelayClient({
		url,
		token: "secret-token",
		deviceName: "test-host",
		platform: "win32",
		capabilities: [],
		onInvoke: async () => null,
		heartbeatMs: overrides.heartbeatMs,
		livenessMs: overrides.livenessMs,
		log: () => {
			/* 测试里不刷屏 */
		},
	});
}

test("心跳：对端回 pong 时链路一直活着，不触发重连", async () => {
	const relay = await startFakeRelay({ replyPing: true });
	const client = makeClient(relay.url, { heartbeatMs: 40, livenessMs: 400 });
	try {
		client.start();
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(client.connected, true, "心跳正常时应保持连接");
		assert.equal(client.stats.reconnects, 0, "不应发生重连");
		assert.equal(client.stats.lastCloseCode, null, "不应有断开记录");
		assert.ok(relay.pings() >= 5, `心跳至少发 5 次，实际 ${relay.pings()} 次`);
		assert.ok(client.stats.lastPongAt !== null, "应收到过 pong");
	} finally {
		client.stop();
		await relay.close();
	}
});

test("半开检测：对端不回应时按 livenessMs 主动断开并重连", async () => {
	const relay = await startFakeRelay({ replyPing: false });
	const client = makeClient(relay.url, { heartbeatMs: 40, livenessMs: 120 });
	try {
		client.start();
		// 先等握手完成，再等一个 liveness 窗口（不回应 → 判死）
		await new Promise((resolve) => setTimeout(resolve, 600));
		assert.ok(client.stats.reconnects >= 1, "静默应被判成死链并重连");
		assert.notEqual(client.stats.lastCloseCode, null, "应记录关闭码");
	} finally {
		client.stop();
		await relay.close();
	}
});

/** 2026-12-11 流式转发：反代帧的三种回包形态。 */
const INVOKE_PAYLOAD: RelayInvokePayload = {
	method: "POST",
	path: "/api/v1/chat",
	query: "",
	headers: { authorization: "Bearer mobile" },
	body: "{}",
};

async function waitConnected(client: RelayClient, timeoutMs = 1_000): Promise<void> {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		if (client.connected) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("客户端未在超时内连上假中继");
}

function streamClient(relay: FakeRelay, options: Partial<RelayClientOptions>): RelayClient {
	return new RelayClient({
		url: relay.url,
		token: "secret-token",
		deviceName: "test-host",
		platform: "win32",
		capabilities: ["invoke_stream"],
		onInvoke: async () => null,
		heartbeatMs: 40,
		livenessMs: 2_000,
		log: () => {
			/* 测试里不刷屏 */
		},
		...options,
	});
}

test("welcome 宣告 invoke_stream：SSE 回调产生 headers + chunk + end，不发整包", async () => {
	const relay = await startFakeRelay({ replyPing: true, capabilities: ["invoke_stream"] });
	const client = streamClient(relay, {
		onInvokeHttpStream: async (_payload, sink) => {
			sink.headers(200, { "content-type": "text/event-stream; charset=utf-8" });
			sink.chunk("data: 你");
			sink.chunk("好\n\n");
			sink.end();
		},
	});
	try {
		client.start();
		await waitConnected(client);
		assert.equal(client.supportsInvokeStream, true);
		relay.send({ kind: "invoke", id: "inv-1", payload: INVOKE_PAYLOAD });
		const headers = await relay.waitFor("invoke_headers");
		assert.equal(headers.id, "inv-1");
		assert.deepEqual(headers.payload, {
			status: 200,
			headers: { "content-type": "text/event-stream; charset=utf-8" },
		});
		const chunks = await relay.waitForCount("invoke_chunk", 2);
		assert.deepEqual(
			chunks.map((frame) => (frame.payload as { data: string }).data),
			["data: 你", "好\n\n"],
		);
		await relay.waitFor("invoke_end");
		assert.equal(relay.frames().some((frame) => frame.kind === "invoke_result"), false);
	} finally {
		client.stop();
		await relay.close();
	}
});

test("流式回调返回整包（非 SSE）→ 仍发 invoke_result", async () => {
	const relay = await startFakeRelay({ replyPing: true, capabilities: ["invoke_stream"] });
	const client = streamClient(relay, {
		onInvokeHttpStream: async () => ({ status: 200, body: '{"ok":true}' }),
	});
	try {
		client.start();
		await waitConnected(client);
		relay.send({ kind: "invoke", id: "inv-2", payload: INVOKE_PAYLOAD });
		const result = await relay.waitFor("invoke_result");
		assert.deepEqual(result.payload, { status: 200, body: '{"ok":true}' });
		assert.equal(relay.frames().some((frame) => frame.kind === "invoke_headers"), false);
	} finally {
		client.stop();
		await relay.close();
	}
});

test("中继未宣告 invoke_stream → 降级整包（旧路径）", async () => {
	const relay = await startFakeRelay({ replyPing: true });
	const client = streamClient(relay, {
		onInvokeHttp: async () => ({ status: 204, body: "" }),
		onInvokeHttpStream: async () => {
			throw new Error("不应走流式");
		},
	});
	try {
		client.start();
		await waitConnected(client);
		assert.equal(client.supportsInvokeStream, false);
		relay.send({ kind: "invoke", id: "inv-3", payload: INVOKE_PAYLOAD });
		const result = await relay.waitFor("invoke_result");
		assert.deepEqual(result.payload, { status: 204, body: "" });
	} finally {
		client.stop();
		await relay.close();
	}
});

test("本端 RELAY_STREAMING_ENABLED=off → 即使中继宣告能力也走整包", async () => {
	const relay = await startFakeRelay({ replyPing: true, capabilities: ["invoke_stream"] });
	const client = streamClient(relay, {
		streamingEnabled: false,
		onInvokeHttp: async () => ({ status: 200, body: "{}" }),
		onInvokeHttpStream: async () => {
			throw new Error("不应走流式");
		},
	});
	try {
		client.start();
		await waitConnected(client);
		relay.send({ kind: "invoke", id: "inv-4", payload: INVOKE_PAYLOAD });
		const result = await relay.waitFor("invoke_result");
		assert.deepEqual(result.payload, { status: 200, body: "{}" });
	} finally {
		client.stop();
		await relay.close();
	}
});

test("流式回调 abort → 发 invoke_abort，不再发整包", async () => {
	const relay = await startFakeRelay({ replyPing: true, capabilities: ["invoke_stream"] });
	const client = streamClient(relay, {
		onInvokeHttpStream: async (_payload, sink) => {
			sink.headers(200, { "content-type": "text/event-stream" });
			sink.chunk("data: 一半\n\n");
			sink.abort("boom");
		},
	});
	try {
		client.start();
		await waitConnected(client);
		relay.send({ kind: "invoke", id: "inv-5", payload: INVOKE_PAYLOAD });
		await relay.waitFor("invoke_headers");
		const abort = await relay.waitFor("invoke_abort");
		assert.deepEqual(abort.payload, { message: "boom" });
		assert.equal(relay.frames().some((frame) => frame.kind === "invoke_end"), false);
		assert.equal(relay.frames().some((frame) => frame.kind === "invoke_result"), false);
	} finally {
		client.stop();
		await relay.close();
	}
});
