/**
 * 档 3 分支 / 编辑拒绝（2026-12-15 / 方案 §2.8 / §3.3）。
 *
 * 真 Hono 端点 + 临时目录 + 真 durable 库（主 Harness / host.sqlite / pool-0.sqlite）：
 * - main / pool / 旧 host 单 task 票分支得到普通 worker 会话（不建票 / 不写 session.json）；
 * - 跨库只读读源 entries，池 / host 库文件字节不变；
 * - busy / missing entry / external / legacy / 源库缺失 返回明确错误且不建半份；
 * - /edit 与 /chat 对 task-* 一律 400 task_conversation_read_only。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Hono } from "hono";

const CTX = BACKGROUND_CONTEXT;
const root = mkdtempSync(join(tmpdir(), "lifediary-task-branch-"));
const workRoot = join(root, "runs");
const poolDbDir = join(root, "worker-pool");
const hostDbDir = join(root, "worker-host");
mkdirSync(workRoot, { recursive: true });
mkdirSync(poolDbDir, { recursive: true });
mkdirSync(hostDbDir, { recursive: true });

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
process.env.CHANCELLOR_WORK_ROOT = workRoot;
process.env.WORKER_POOL_DB_DIR = poolDbDir;
process.env.WORKER_HOST_DB_DIR = hostDbDir;
process.env.TASK_SESSION_POOL_READ = "on";
delete process.env.TASK_SESSION_UNIFY;
delete process.env.CHAT_BRANCH_ENABLED;

const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
const session = await import("@lifediary/agent/agent/session.ts");
const { mountAgentChatBranchesApi, mountAgentChatEditApi, mountAgentChatMainApi } =
	await import("./agent-chat-api.ts");
const { messageIdOf } = await import("@lifediary/agent/agent/session-transcript.ts");
const { Chats, ChatKinds, ChatOrigins } = await import("@lifediary/agent/agent/shared.ts");
const { hashFile, seedDurableDb } = await import("./pool-read.test-support.ts");
const { withTranscriptTimeout } = await import("./host-transcript.ts");

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 没开过 */
	}
	try {
		const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
		partnersStore().close();
	} catch {
		/* 没开过 */
	}
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	} catch {
		/* Windows 句柄延迟释放 */
	}
});

function branchApp(): InstanceType<typeof Hono> {
	const app = new Hono();
	mountAgentChatBranchesApi(app);
	return app;
}

function seedBranchTicket(
	ticketId: string,
	input: {
		status?: string;
		employee?: string;
		prompt?: string;
		session?: Record<string, unknown> | null;
		taskMd?: boolean;
	},
): void {
	const ticketDir = join(workRoot, ticketId);
	mkdirSync(join(ticketDir, "01-task"), { recursive: true });
	if (input.taskMd !== false) {
		writeFileSync(join(ticketDir, "01-task", "TASK.md"), "# fixture\n", "utf8");
	}
	writeFileSync(
		join(ticketDir, "ticket.json"),
		JSON.stringify({
			id: ticketId,
			prompt: input.prompt ?? "分支夹具任务",
			status: input.status ?? "done",
			employee: input.employee ?? "pool",
			created_at: new Date(1_000).toISOString(),
			updated_at: new Date(1_000).toISOString(),
		}),
		"utf8",
	);
	if (input.session !== undefined && input.session !== null) {
		writeFileSync(
			join(ticketDir, "01-task", "session.json"),
			JSON.stringify(input.session),
			"utf8",
		);
	}
}

async function writeAssistant(
	chat: Awaited<ReturnType<typeof session.openOrCreateChat>>,
	text: string,
	at = 2000,
): Promise<void> {
	await chat.conversation.submit(
		{
			type: "write",
			entry: {
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [{ type: "text", text }],
						api: "test",
						provider: "test",
						model: "test",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: at,
					},
				],
			},
		},
		CTX,
	);
}

async function writeUser(
	chat: Awaited<ReturnType<typeof session.openOrCreateChat>>,
	text: string,
	at = 1000,
): Promise<void> {
	await chat.conversation.submit(
		{
			type: "write",
			entry: { kind: "pi.user", model: [{ role: "user", content: text, timestamp: at }] },
		},
		CTX,
	);
}

async function mappings() {
	const harness = await lifecycle.getHarness();
	const chats = await harness.snapshot(Chats, CTX);
	const kinds = await harness.snapshot(ChatKinds, CTX);
	const origins = await harness.snapshot(ChatOrigins, CTX);
	return {
		chats: { ...(chats?.byExternal ?? {}) },
		kinds: { ...(kinds?.byInternal ?? {}) },
		origins: { ...(origins?.byExternal ?? {}) },
	};
}

test("main 票分支：按主库 entries 复制到普通 worker 会话，继承 model / cwd，不建票", async () => {
	const ticketId = "T-branch-main";
	const externalId = `task-${ticketId}`;
	seedBranchTicket(ticketId, {
		employee: "host",
		prompt: "主库里的一张单",
		session: { conversationId: 1, store: "main" },
	});
	const chat = await session.openOrCreateChat(externalId, undefined, "task");
	await writeUser(chat, "第一问");
	await writeAssistant(chat, "第一答");
	const view = await chat.conversation.context(CTX);
	const assistant = [...view.entries].reverse().find((entry) => entry.kind === "pi.assistant");
	assert.ok(assistant);
	const atMessageId = messageIdOf(externalId, Number(assistant!.id));
	const sourceAgent = await chat.conversation.agent(CTX);

	const res = await branchApp().request(`/api/v1/agent/chat/${externalId}/branches`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ atMessageId, title: "我的副本" }),
	});
	assert.equal(res.status, 200, await res.clone().text());
	const body = (await res.json()) as { ok: boolean; conversationId: string; entries: number };
	assert.equal(body.ok, true);
	assert.equal(body.entries, 2, "复制到分叉点（user + assistant）");
	assert.notEqual(body.conversationId, externalId);
	assert.match(body.conversationId, /^[0-9a-f-]{36}$/i, "随机 uuid 外部 id");

	const copy = await session.openChat(body.conversationId);
	assert.ok(copy, "副本应是主 Harness 普通会话");
	assert.equal(await session.chatKindOf(copy!), "worker", "副本固定 worker，不落 chief / task");
	const copyView = await copy!.conversation.context(CTX);
	assert.equal(copyView.entries.length, 2, "副本条目数 = 分叉点之前");
	const copyAgent = await copy!.conversation.agent(CTX);
	assert.deepEqual(copyAgent.model, sourceAgent.model, "model 继承源");
	assert.equal(copyAgent.cwd, sourceAgent.cwd, "cwd 继承源");
	const after = await mappings();
	assert.equal(after.kinds[String(copy!.internalId)], "worker");
	const origin = after.origins[body.conversationId];
	assert.equal(origin?.source, externalId);
	assert.equal(origin?.sourceTitle, "主库里的一张单");
	assert.equal(origin?.atMessageId, atMessageId);
	assert.equal(session.chatTitles()[body.conversationId], "我的副本");
	assert.equal(existsSync(join(workRoot, body.conversationId)), false, "不建票目录");
	const sourceSession = JSON.parse(
		readFileSync(join(workRoot, ticketId, "01-task", "session.json"), "utf8"),
	) as { store?: string; conversationId?: number };
	assert.equal(sourceSession.store, "main", "源票 session.json 不被改写");
	assert.equal(sourceSession.conversationId, 1);
});

test("pool 票分支：只读池库 entries 复制到主库 worker；池库字节不变", async () => {
	const poolDb = join(poolDbDir, "pool-0.sqlite");
	const [convId] = await seedDurableDb(poolDb, [
		[
			{ kind: "user", text: "池里问一句", at: 1000 },
			{ kind: "assistant", text: "池里答一句", at: 2000 },
		],
	]);
	const ticketId = "T-branch-pool";
	const externalId = `task-${ticketId}`;
	seedBranchTicket(ticketId, {
		employee: "pool",
		prompt: "池里的一张单",
		session: { conversationId: convId, poolIndex: 0, store: "pool" },
	});
	const seed = `pool-0-${convId}`;
	// 定位池会话里的 assistant entry id：直接读池库拿 entries id。
	const { Harness, createRegistry } = await import("@earendil-works/pi-durable");
	const { createModels } = await import("@earendil-works/pi-ai");
	const { openReadOnlyStorage } = await import("./transcript-readonly.ts");
	const storage = await openReadOnlyStorage(poolDb);
	const reader = await Harness.open(storage, { models: createModels(), registry: createRegistry(), readOnly: true }, CTX);
	const poolConversation = await reader.conversation(convId as never, CTX);
	const poolView = await poolConversation!.context(CTX);
	const poolAssistant = [...poolView.entries].reverse().find((entry) => entry.kind === "pi.assistant");
	await reader.close(CTX);
	assert.ok(poolAssistant);
	const atMessageId = messageIdOf(seed, Number(poolAssistant!.id));
	const beforeHash = hashFile(poolDb);

	const res = await branchApp().request(`/api/v1/agent/chat/${externalId}/branches`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ atMessageId }),
	});
	assert.equal(res.status, 200, await res.clone().text());
	const body = (await res.json()) as { ok: boolean; conversationId: string; entries: number };
	assert.equal(body.entries, 2);
	const copy = await session.openChat(body.conversationId);
	assert.ok(copy);
	assert.equal(await session.chatKindOf(copy!), "worker");
	const copyView = await copy!.conversation.context(CTX);
	const copiedAssistant = copyView.entries.find((entry) => entry.kind === "pi.assistant");
	assert.ok(copiedAssistant);
	const copiedText = JSON.stringify(copiedAssistant);
	assert.match(copiedText, /池里答一句/);
	const after = await mappings();
	assert.equal(after.origins[body.conversationId]?.source, externalId);
	assert.equal(after.origins[body.conversationId]?.sourceTitle, "池里的一张单");
	assert.equal(hashFile(poolDb), beforeHash, "只读源池库，一个字节不写");
	assert.equal(existsSync(join(workRoot, body.conversationId)), false);
});

test("旧 host 票分支：只读 host.sqlite entries 复制到主库 worker；host 库字节不变", async () => {
	const hostDb = join(hostDbDir, "host.sqlite");
	const [convId] = await seedDurableDb(hostDb, [
		[
			{ kind: "user", text: "旧主机问一句", at: 1000 },
			{ kind: "assistant", text: "旧主机答一句", at: 2000 },
		],
	]);
	const ticketId = "T-branch-host";
	const externalId = `task-${ticketId}`;
	seedBranchTicket(ticketId, {
		employee: "host",
		prompt: "旧 host 的一张单",
		session: { conversationId: convId, store: "host" },
	});
	const { Harness, createRegistry } = await import("@earendil-works/pi-durable");
	const { createModels } = await import("@earendil-works/pi-ai");
	const { openReadOnlyStorage } = await import("./transcript-readonly.ts");
	const storage = await openReadOnlyStorage(hostDb);
	const reader = await Harness.open(storage, { models: createModels(), registry: createRegistry(), readOnly: true }, CTX);
	const hostConversation = await reader.conversation(convId as never, CTX);
	const hostView = await hostConversation!.context(CTX);
	const hostAssistant = [...hostView.entries].reverse().find((entry) => entry.kind === "pi.assistant");
	await reader.close(CTX);
	assert.ok(hostAssistant);
	const atMessageId = messageIdOf(`host-${convId}`, Number(hostAssistant!.id));
	const beforeHash = hashFile(hostDb);

	const res = await branchApp().request(`/api/v1/agent/chat/${externalId}/branches`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ atMessageId }),
	});
	assert.equal(res.status, 200, await res.clone().text());
	const body = (await res.json()) as { ok: boolean; conversationId: string; entries: number };
	assert.equal(body.entries, 2);
	const copy = await session.openChat(body.conversationId);
	assert.ok(copy);
	assert.equal(await session.chatKindOf(copy!), "worker");
	const copiedText = JSON.stringify((await copy!.conversation.context(CTX)).entries);
	assert.match(copiedText, /旧主机答一句/);
	assert.equal(hashFile(hostDb), beforeHash, "只读源 host 库，一个字节不写");
	const after = await mappings();
	assert.equal(after.origins[body.conversationId]?.source, externalId);
	assert.equal(after.origins[body.conversationId]?.sourceTitle, "旧 host 的一张单");
});

test("分支错误：running 409 / 找不到分叉点 400 / external·legacy 400 / 源不可读 503，且不建副本", async () => {
	const app = branchApp();
	const countChats = (m: Awaited<ReturnType<typeof mappings>>) => Object.keys(m.chats).length;

	// busy：票面 running
	seedBranchTicket("T-branch-busy", {
		status: "running",
		prompt: "还在跑的票",
		session: { conversationId: 9, store: "main" },
	});
	const busy = await app.request("/api/v1/agent/chat/task-T-branch-busy/branches", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ atMessageId: "anything" }),
	});
	assert.equal(busy.status, 409);
	assert.equal(((await busy.json()) as { error: string }).error, "conversation_busy");

	// main 票找不到分叉点
	const externalId = "task-T-branch-miss";
	seedBranchTicket("T-branch-miss", {
		employee: "host",
		session: { conversationId: 1, store: "main" },
	});
	const chat = await session.openOrCreateChat(externalId, undefined, "task");
	await writeUser(chat, "问");
	await writeAssistant(chat, "答");
	const before = await mappings();
	const miss = await app.request(`/api/v1/agent/chat/${externalId}/branches`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ atMessageId: "00000000-0000-4000-8000-000000000000" }),
	});
	assert.equal(miss.status, 400);
	assert.equal(((await miss.json()) as { error: string }).error, "branch_point_not_found");

	// external 票不可分支
	seedBranchTicket("T-branch-ext", {
		employee: "claude-code",
		session: { session_id: "sess-ext" },
	});
	const ext = await app.request("/api/v1/agent/chat/task-T-branch-ext/branches", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ atMessageId: "anything" }),
	});
	assert.equal(ext.status, 400);
	assert.equal(((await ext.json()) as { error: string }).error, "branch_not_supported");

	// legacy（无 session.json）不可分支
	seedBranchTicket("T-branch-legacy", {
		employee: "host",
		session: null,
		taskMd: false,
	});
	const legacy = await app.request("/api/v1/agent/chat/task-T-branch-legacy/branches", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ atMessageId: "anything" }),
	});
	assert.equal(legacy.status, 400);
	assert.equal(((await legacy.json()) as { error: string }).error, "branch_not_supported");

	// 源库缺失（host.sqlite 不在该目录）
	const missingTicket = "T-branch-nosource";
	seedBranchTicket(missingTicket, {
		employee: "host",
		session: { conversationId: 77, store: "host" },
	});
	const previousHostDir = process.env.WORKER_HOST_DB_DIR;
	process.env.WORKER_HOST_DB_DIR = join(root, "missing-host-dir");
	let missing: Response;
	try {
		missing = await app.request(`/api/v1/agent/chat/task-${missingTicket}/branches`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ atMessageId: "anything" }),
		});
	} finally {
		if (previousHostDir === undefined) delete process.env.WORKER_HOST_DB_DIR;
		else process.env.WORKER_HOST_DB_DIR = previousHostDir;
	}
	assert.equal(missing.status, 503);
	assert.equal(((await missing.json()) as { error: string }).error, "branch_source_unavailable");

	const after = await mappings();
	assert.equal(countChats(after), countChats(before), "失败分支都不建副本");
});

test("分支整体超时：withTranscriptTimeout 返回超时占位（同投影口径）", async () => {
	const slow = new Promise<string>((resolve) => setTimeout(() => resolve("late"), 50));
	const result = await withTranscriptTimeout<string>(slow, 1, "timeout");
	assert.equal(result, "timeout");
});

test("编辑与直聊对 task-* 一律 400 task_conversation_read_only（任何 store）", async () => {
	seedBranchTicket("T-branch-pool-edit", {
		employee: "pool",
		session: { conversationId: 5, poolIndex: 0, store: "pool" },
	});
	const editApp = new Hono();
	mountAgentChatEditApi(editApp);
	const edit = await editApp.request("/api/v1/agent/chat/task-T-branch-pool-edit/edit", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ messageId: "m-1", text: "改一句" }),
	});
	assert.equal(edit.status, 400);
	assert.equal(((await edit.json()) as { error: string }).error, "task_conversation_read_only");

	const chatApp = new Hono();
	mountAgentChatMainApi(chatApp);
	const chat = await chatApp.request("/api/v1/agent/chat", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			conversationId: "task-T-branch-pool-edit",
			messages: [{ role: "user", content: "直接说一句" }],
		}),
	});
	assert.equal(chat.status, 400);
	assert.equal(((await chat.json()) as { error: string }).error, "task_conversation_read_only");
});
