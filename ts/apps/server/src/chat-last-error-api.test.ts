import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * `GET /messages` 的 `lastError` 与 `DELETE .../last-error`（2026-12-08 方案《会话错误持久化》）。
 *
 * 真挂 Hono + 真 Harness + 临时 SQLite（不碰 live `.data`）：验的是**端点接线**本身——
 * 只测 `chat-last-error.ts` 的读写证明不了路由把它接上了（漏接是这类改动最常见的形态）。
 * 不是真起服务的 HTTP 探针，`app.request()` 只走路由与序列化，不经过网络与鉴权中间件。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-chat-last-error-api-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_GATE_AUDIT_PATH = join(root, "gate-blocks.jsonl");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.MEMORY_ENABLED = "false";
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHIEF_PARTNER = "false";
process.env.COMPANIONS_ENABLED = "false";
process.env.CHANCELLOR_ENABLED = "false";
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
// 只为 readLlmConfig() 不空（`GET /messages` 首行就判它）：faux 假模型，零模型调用。
process.env.LLM_PROVIDER = "faux";
delete process.env.CHAT_LAST_ERROR;

// openHarness 会读 delegation / runtime 端口；测试不是发布代码，装真实实现（与 durable-delete 同款）。
const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { Hono } = await import("hono");
const { mountAgentChatReadApi } = await import("./agent-chat-api.ts");
const session = await import("@lifediary/agent/agent/session.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 已关 */
	}
	try {
		const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
		partnersStore().close();
	} catch {
		/* 没开过 */
	}
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* Windows 句柄延迟释放：留给 OS 清 */
	}
});

function makeApp(): InstanceType<typeof Hono> {
	const app = new Hono();
	mountAgentChatReadApi(app);
	return app;
}

async function newChat(): Promise<{ externalId: string; internalId: number }> {
	const chat = await session.openChat(undefined, undefined, "worker");
	if (!chat) throw new Error("夹具建会话失败（readLlmConfig 为空？）");
	return { externalId: chat.externalId, internalId: chat.internalId };
}

async function readMessages(app: InstanceType<typeof Hono>, externalId: string) {
	const response = await app.request(`/api/v1/agent/chat/${externalId}/messages`);
	assert.equal(response.status, 200, `GET /messages 应为 200，实际 ${response.status}`);
	return (await response.json()) as { lastError?: { message: string; code?: string; at: number } };
}

test("GET /messages 带 lastError；DELETE 后不再带（幂等）", async () => {
	const app = makeApp();
	const chat = await newChat();

	const clean = await readMessages(app, chat.externalId);
	assert.equal(clean.lastError, undefined, "没有错误时不带字段");

	const record = session.sanitizeLastError(
		"model_error",
		"Error 429 Too Many Requests from https://api.example.com/v1/chat/completions?key=sk-secret123",
		1_700_000_000_000,
	);
	assert.ok(record);
	await session.saveChatLastError(chat.internalId, record);

	const withError = await readMessages(app, chat.externalId);
	assert.ok(withError.lastError, "刷新后应读回同一张错误卡");
	assert.equal(withError.lastError.code, "rate_limited");
	assert.equal(withError.lastError.at, 1_700_000_000_000);
	assert.doesNotMatch(
		JSON.stringify(withError.lastError),
		/api\.example\.com|sk-secret/,
		"响应里不得出现上游主机与 key",
	);

	const first = await app.request(`/api/v1/agent/chat/${chat.externalId}/last-error`, {
		method: "DELETE",
	});
	assert.equal(first.status, 200);
	assert.deepEqual(await first.json(), { ok: true });
	assert.equal((await readMessages(app, chat.externalId)).lastError, undefined, "关掉后不再带");

	// 幂等：本来没有也 200 { ok: true }
	const again = await app.request(`/api/v1/agent/chat/${chat.externalId}/last-error`, {
		method: "DELETE",
	});
	assert.equal(again.status, 200);
	assert.deepEqual(await again.json(), { ok: true });
});

test("带 sinceSeq 的补帧响应同样带 lastError", async () => {
	const app = makeApp();
	const chat = await newChat();
	const record = session.sanitizeLastError("timeout", "request timed out", 42);
	assert.ok(record);
	await session.saveChatLastError(chat.internalId, record);

	const response = await app.request(
		`/api/v1/agent/chat/${chat.externalId}/messages?sinceSeq=0`,
	);
	assert.equal(response.status, 200);
	const payload = (await response.json()) as { lastError?: { code?: string } };
	assert.equal(payload.lastError?.code, "timeout");
	await session.clearChatLastError(chat.internalId);
});

test("DELETE 未知会话 → 404；开关关闭 → 404 chat_last_error_disabled", async () => {
	const app = makeApp();

	const unknown = await app.request("/api/v1/agent/chat/no-such-chat/last-error", {
		method: "DELETE",
	});
	assert.equal(unknown.status, 404);
	assert.equal(((await unknown.json()) as { error?: string }).error, "unknown_conversation");

	const chat = await newChat();
	const record = session.sanitizeLastError("model_error", "boom", 1);
	assert.ok(record);
	await session.saveChatLastError(chat.internalId, record);

	const previous = process.env.CHAT_LAST_ERROR;
	process.env.CHAT_LAST_ERROR = "off";
	try {
		const off = await app.request(`/api/v1/agent/chat/${chat.externalId}/last-error`, {
			method: "DELETE",
		});
		assert.equal(off.status, 404);
		assert.equal(((await off.json()) as { error?: string }).error, "chat_last_error_disabled");
		assert.equal(
			(await readMessages(app, chat.externalId)).lastError,
			undefined,
			"开关关闭时响应不带 lastError",
		);
	} finally {
		if (previous === undefined) delete process.env.CHAT_LAST_ERROR;
		else process.env.CHAT_LAST_ERROR = previous;
	}
});
