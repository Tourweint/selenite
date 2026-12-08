import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * 会话错误持久化的**写入点**（2026-12-08 方案《会话错误持久化》§2.3）。
 *
 * 前面的 `chat-last-error.test.ts` 测消毒、`-store` 测落库、`-api` 测端点接线，
 * 这一份测最容易漏的一环：`chatStream` 收尾真的写了 / 真的清了。
 * 漏接时上面三份全绿而线上照样"刷新就没了"。
 *
 * 真 Harness + 真 faux 模型 + 临时 SQLite，零真模型调用：
 * - 第一轮把会话模型指到一个不存在的模型 → 内核以 `unanswered reason=no_model` 收尾；
 * - 第二轮把模型改回 faux → 正常 `done`。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-chat-last-error-stream-"));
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
process.env.LLM_PROVIDER = "faux";
process.env.EVENT_LOG = "off";
delete process.env.CHAT_LAST_ERROR;

const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const session = await import("@lifediary/agent/agent/session.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
type Conversation = import("@earendil-works/pi-durable").Conversation;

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

/** 跑完一轮，收集事件类型。 */
async function runTurn(conversation: Conversation, text: string): Promise<string[]> {
	const types: string[] = [];
	for await (const event of session.chatStream({ conversation, text })) {
		types.push(event.type);
	}
	return types;
}

test("chatStream：unanswered 落库 → 下一轮 done 清掉", async () => {
	const chat = await session.openChat(undefined, undefined, "worker");
	assert.ok(chat, "夹具建会话失败（readLlmConfig 为空？）");

	// 第一轮：模型引用指向不存在的模型 → no_model
	await chat.conversation.configure(
		{ model: { provider: "faux", modelId: "no-such-model" } },
		BACKGROUND_CONTEXT,
	);
	const failed = await runTurn(chat.conversation, "第一句");
	assert.ok(failed.includes("unanswered"), `第一轮应以 unanswered 收尾，实际 ${failed.join(",")}`);

	const stored = await session.readChatLastError(chat.internalId);
	assert.ok(stored, "unanswered 之后必须能在服务端读回错误");
	assert.equal(stored.code, "auth", "no_model 归到 auth（去设置页检查 key）");
	assert.ok(stored.message.length > 0);
	assert.equal(typeof stored.at, "number");

	// 第二轮：模型改回可用的 faux → done → 旧错误作废
	await chat.conversation.configure(
		{ model: { provider: "faux", modelId: "faux" } },
		BACKGROUND_CONTEXT,
	);
	const ok = await runTurn(chat.conversation, "第二句");
	assert.ok(!ok.includes("unanswered"), `第二轮应正常收尾，实际 ${ok.join(",")}`);

	// 清除是 fire-and-forget（不挡收尾），给一个事件循环窗口
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(await session.readChatLastError(chat.internalId), undefined, "done 之后旧错误应清掉");
});
