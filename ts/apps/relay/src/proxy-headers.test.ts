import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { RelayInvokePayload } from "@lifediary/shared";
import type { RelayHub } from "./hub.ts";
import { createRelayApp } from "./server.ts";
import { RelayStore } from "./store.ts";

/**
 * 手机反代业务头透传（2026-12-11 修）。
 *
 * 不起真实 HTTP/WS：直接调 Hono handler，用假 hub 截获 invoke payload——
 * 断言的就是中继交给主机的 headers（`RelayInvokePayload.headers`）原样。
 */

interface Invocation {
	deviceId: string;
	payload: RelayInvokePayload;
}

function setup(): {
	app: ReturnType<typeof createRelayApp>;
	token: string;
	homeDeviceId: string;
	invocations: Invocation[];
} {
	const store = new RelayStore(join(mkdtempSync(join(tmpdir(), "relay-proxy-headers-")), `${randomUUID()}.json`));
	const { code } = store.issueCode();
	const paired = store.redeem(code, "手机", "android", []);
	assert.ok(typeof paired === "object");
	store.setHomeDevice(paired.deviceId);

	const invocations: Invocation[] = [];
	const hub = {
		isOnline: (deviceId: string) => deviceId === paired.deviceId,
		// 2026-12-11 流式转发：反代改走 invokeSmart；这里仍回整包，覆盖旧路径透传断言。
		invokeSmart: async (deviceId: string, payload: RelayInvokePayload) => {
			invocations.push({ deviceId, payload });
			return { ok: true as const, mode: "full" as const, status: 200, body: "{}" };
		},
	} as unknown as RelayHub;

	return {
		app: createRelayApp(store, hub),
		token: paired.deviceToken,
		homeDeviceId: paired.deviceId,
		invocations,
	};
}

const CHAT_PATH = "/api/v1/llm/chat/completions";

describe("手机反代业务头透传（2026-12-11）", () => {
	it("会话 / 模式 / 任务 / 内容协商头进入 invoke payload，键统一小写", async () => {
		const { app, token, homeDeviceId, invocations } = setup();
		const res = await app.request(CHAT_PATH, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				accept: "text/event-stream",
				"X-Conversation-Id": "conv-123",
				"X-Mode": "deacon",
				"X-Task": "weekly",
			},
			body: JSON.stringify({ model: "lifediary", messages: [{ role: "user", content: "在吗" }] }),
		});

		assert.equal(res.status, 200);
		assert.equal(invocations.length, 1);
		const [call] = invocations;
		assert.equal(call.deviceId, homeDeviceId);
		assert.equal(call.payload.path, CHAT_PATH);
		assert.deepEqual(call.payload.headers, {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			accept: "text/event-stream",
			"x-conversation-id": "conv-123",
			"x-mode": "deacon",
			"x-task": "weekly",
		});
	});

	it("未带的业务头不出现在 payload；白名单外的头不转发", async () => {
		const { app, token, invocations } = setup();
		const res = await app.request(CHAT_PATH, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				"x-not-forwarded": "should-not-leak",
			},
			body: "{}",
		});

		assert.equal(res.status, 200);
		assert.equal(invocations.length, 1);
		assert.deepEqual(invocations[0].payload.headers, {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
		});
	});
});
