import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import {
	clearChatLastErrorWith,
	readChatLastErrorWith,
	sanitizeLastError,
	saveChatLastErrorWith,
} from "@lifediary/agent/agent/chat-last-error.ts";

/**
 * 会话错误持久化的落库 / 回读 / 清除（2026-12-08 方案《会话错误持久化》）。
 *
 * 真 Harness + 临时 SQLite（不碰 live `.data`）：证明错误真的落进 durable 文档、
 * 跨「重开 Harness」仍读得到（等价刷新页面），以及正常回合成功 / 用户关掉后确实清掉。
 */

const CTX = BACKGROUND_CONTEXT;

async function openHarness(dbPath: string): Promise<Harness> {
	const storage = await openNodeSqliteStorage(dbPath);
	const registry = createRegistry();
	return Harness.open(
		storage,
		{
			models: createModels(),
			registry,
			settings: { retry: { enabled: false }, progress: { partialIntervalMs: 0, outputIntervalMs: 0 } },
		},
		CTX,
	);
}

async function withTempDb(fn: (dbPath: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-chat-last-error-"));
	const dbPath = join(dir, "agent.sqlite");
	try {
		await fn(dbPath);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("错误落库 → 重开 Harness 仍读得到（刷新页面场景）", async () => {
	await withTempDb(async (dbPath) => {
		const first = await openHarness(dbPath);
		try {
			const conversation = await first.createConversation({ ownership: { kind: "ownerless" } }, CTX);
			const internalId = Number(conversation.id);
			const record = sanitizeLastError(
				"model_error",
				"Error 429 Too Many Requests from https://api.example.com/v1/chat/completions?key=sk-secret123",
				1_700_000_000_000,
			);
			assert.ok(record);
			await saveChatLastErrorWith(first, internalId, record);
			const read = await readChatLastErrorWith(first, internalId);
			assert.deepEqual(read, record);
		} finally {
			await first.close(CTX);
		}

		// 重开 = 用户刷新页面 / 服务重启：错误还在，且不含上游主机与 key
		const second = await openHarness(dbPath);
		try {
			const doc = await second.snapshot(
				(await import("@lifediary/agent/agent/shared.ts")).ChatErrors,
				CTX,
			);
			const entries = Object.entries(doc?.byInternal ?? {});
			assert.equal(entries.length, 1, "重开后错误记录仍在");
			const [, stored] = entries[0]!;
			assert.equal(stored.code, "rate_limited");
			assert.doesNotMatch(stored.detail ?? "", /api\.example\.com|sk-secret/);
		} finally {
			await second.close(CTX);
		}
	});
});

test("正常回合成功 / 用户关掉 → 清除", async () => {
	await withTempDb(async (dbPath) => {
		const harness = await openHarness(dbPath);
		try {
			const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, CTX);
			const internalId = Number(conversation.id);
			const record = sanitizeLastError("model_error", "boom", 1);
			assert.ok(record);

			await saveChatLastErrorWith(harness, internalId, record);
			assert.ok(await readChatLastErrorWith(harness, internalId));

			await clearChatLastErrorWith(harness, internalId);
			assert.equal(await readChatLastErrorWith(harness, internalId), undefined);
		} finally {
			await harness.close(CTX);
		}
	});
});

test("失败重试仍失败 → 覆盖成最新一条，不叠加", async () => {
	await withTempDb(async (dbPath) => {
		const harness = await openHarness(dbPath);
		try {
			const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, CTX);
			const internalId = Number(conversation.id);
			const first = sanitizeLastError("model_error", "429 Too Many Requests", 1);
			const second = sanitizeLastError("model_error", "401 Invalid API key", 2);
			assert.ok(first && second);
			await saveChatLastErrorWith(harness, internalId, first);
			await saveChatLastErrorWith(harness, internalId, second);
			const read = await readChatLastErrorWith(harness, internalId);
			assert.equal(read?.at, 2, "留下的是后一条");
			assert.equal(read?.code, "auth");
		} finally {
			await harness.close(CTX);
		}
	});
});

test("开关关闭时不写不读", async () => {
	await withTempDb(async (dbPath) => {
		const previous = process.env.CHAT_LAST_ERROR;
		process.env.CHAT_LAST_ERROR = "off";
		const harness = await openHarness(dbPath);
		try {
			const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, CTX);
			const internalId = Number(conversation.id);
			const record = sanitizeLastError("model_error", "boom", 1);
			assert.ok(record);
			await saveChatLastErrorWith(harness, internalId, record);
			assert.equal(await readChatLastErrorWith(harness, internalId), undefined, "开关关着读不到");
		} finally {
			if (previous === undefined) delete process.env.CHAT_LAST_ERROR;
			else process.env.CHAT_LAST_ERROR = previous;
			await harness.close(CTX);
		}
	});
});
