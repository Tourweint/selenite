import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EntryDraft } from "@earendil-works/pi-durable";

/**
 * 任务专线索引（2026-11-30 修「池派出的单进不了侧栏」）。
 *
 * 真 Harness + 真临时 SQLite + 真 ticket.json：事实源是 durable `Chats.byExternal`
 * 与会话条目，不能用桩。钉子：
 *   1. 专线里只有系统写的 `pi.assistant`（主人一句没说）→ 索引仍列出，且 lastAt 来自那一条；
 *   2. worker（2026-11-30）从 ticket.options.worker 下发，旧票按 employee 兜底；
 *   3. 归档排除 / 孤儿票跳过 照旧（口径不许被这次改动放宽）。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-task-chat-index-"));
const workRoot = join(root, "runs");
mkdirSync(workRoot, { recursive: true });
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHANCELLOR_WORK_ROOT = workRoot;
process.env.MEMORY_ENABLED = "false";
process.env.LLM_PROVIDER = "faux";

// B7：agent → delegation 端口（测试不是发布代码，装真实实现）。
const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { CTX } = await import("@lifediary/agent/agent/shared.ts");
const { chatKindOf, openOrCreateChat } = await import("@lifediary/agent/agent/session.ts");
const { archiveChat } = await import("@lifediary/agent/agent/session-meta.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
const { listTaskChatDetails, listTaskChats, taskChatEntryOf } = await import("./task-chat-index.ts");

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 没开过 */
	}
	try {
		partnersStore().close();
	} catch {
		/* 没开过 */
	}
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* Windows 句柄延迟释放：留给系统清 */
	}
});

/** 专线里系统写的那一条（与 mirror 落进专线的 assistant 条目同形）。 */
function assistantEntry(text: string): EntryDraft {
	const at = Date.now();
	return {
		kind: "pi.assistant",
		data: { mirror: "notice" },
		model: [
			{
				role: "assistant",
				content: [{ type: "text", text }],
				api: "lifediary.task",
				provider: "lifediary",
				model: "lifediary.task",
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
	};
}

/** 建一条任务专线（可选）+ 盘上的票据。2026-12-15 档 2 起列表按票目录枚举，主库会话可缺。 */
async function makeTaskTicket(input: {
	ticketId: string;
	prompt: string;
	status?: string;
	worker?: Record<string, unknown>;
	employee?: string;
	/** 票面额外字段（P0 执行投影：error / lastAction / lastHeartbeat / waitingOn / groupId …） */
	ticketExtra?: Record<string, unknown>;
	/** 要在 `runs/<票号>/` 下建的任务目录名（`01-task` 这类） */
	taskDirs?: string[];
	/** true = 不建主库 `task-<id>` 会话（pool / 旧 host 票 / 无会话场景） */
	noMainChat?: boolean;
}): Promise<string> {
	const externalId = `task-${input.ticketId}`;
	if (!input.noMainChat) {
		const chat = await openOrCreateChat(externalId);
		assert.ok(chat, "任务专线要真建出来");
		await chat!.conversation.submit({ type: "write", entry: assistantEntry("【进度】已受理") }, CTX);
	}
	const dir = join(workRoot, input.ticketId);
	mkdirSync(dir, { recursive: true });
	for (const name of input.taskDirs ?? []) mkdirSync(join(dir, name), { recursive: true });
	const now = new Date().toISOString();
	writeFileSync(
		join(dir, "ticket.json"),
		JSON.stringify({
			id: input.ticketId,
			prompt: input.prompt,
			status: input.status ?? "done",
			created_at: now,
			updated_at: now,
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				...(input.worker ? { worker: input.worker } : {}),
			},
			...(input.employee ? { employee: input.employee } : {}),
			...(input.ticketExtra ?? {}),
		}),
	);
	return externalId;
}

test("只有系统进度（pi.assistant）的专线也进索引：工人一句没说不再被当成空壳", async () => {
	const ticketId = "T-only-assistant";
	await makeTaskTicket({
		ticketId,
		prompt: "整理上周周报并出摘要",
		worker: { kind: "pool", label: "进程外运行时", model: "auto/deepseek-v4.1-flash" },
		employee: "pool",
	});
	const entries = await listTaskChats(50);
	const hit = entries.find((entry) => entry.ticketId === ticketId);
	assert.ok(hit, "assistant-only 的任务专线必须出现在 tasks 里");
	assert.equal(hit!.conversationId, `task-${ticketId}`);
	assert.equal(hit!.status, "done");
	assert.ok(hit!.lastAt > 0, "lastAt 取系统那一条的时间，不是 0");
	assert.equal(hit!.title, "整理上周周报并出摘要");
	assert.equal(hit!.worker?.kind, "pool");
	assert.equal(hit!.worker?.text, "进程外运行时 · 模型 auto/deepseek-v4.1-flash");
	assert.equal(hit!.dispatchedBy, "chief", "没有宿主会话 → 归总管");
});

test("旧票没有 worker：按 employee 兜底，字段不至于整块消失", async () => {
	const ticketId = "T-old-ticket";
	await makeTaskTicket({
		ticketId,
		prompt: "旧票也要能看见",
		employee: "claude-code",
	});
	const entries = await listTaskChats(50);
	const hit = entries.find((entry) => entry.ticketId === ticketId);
	assert.ok(hit);
	assert.equal(hit!.worker?.kind, "claude-code");
	assert.equal(hit!.worker?.label, "Claude Code");
	assert.equal(hit!.worker?.text, "Claude Code");
});

test("归档排除 / 孤儿票跳过：既有过滤口径不变", async () => {
 const archivedId = await makeTaskTicket({
		ticketId: "T-archived",
		prompt: "归档掉的任务",
		employee: "pool",
	});
	archiveChat(archivedId, Date.now());
	// 会话在 durable、票在盘上，但没有 ticket.json → 孤儿，侧栏不露头
	const orphanId = `task-T-orphan`;
	await openOrCreateChat(orphanId);

	const entries = await listTaskChats(50);
	assert.equal(
		entries.some((entry) => entry.conversationId === archivedId),
		false,
		"归档的专线不出现",
	);
	assert.equal(
		entries.some((entry) => entry.conversationId === orphanId),
		false,
		"盘上没有票的孤儿会话不出现",
	);
});

// ── P0 执行投影（2026-12-12 智能体目录统一）────────────────

test("任务行详情带票面执行事实与 runs/<票号>/ 产物目录；tasks 键仍出旧形状", async () => {
	const ticketId = "T-exec";
	const heartbeat = "2026-12-12T03:04:05.000Z";
	await makeTaskTicket({
		ticketId,
		prompt: "把侧栏任务并进目录",
		status: "needs_you",
		employee: "pool",
		taskDirs: ["01-task", "02-review", "notes"],
		ticketExtra: {
			error: "需要确认目录归属",
			lastAction: "等确认",
			lastHeartbeat: heartbeat,
			waitingOn: "src/agent-chats-api.ts",
			groupId: "g-42",
			originConversationId: "chief-conversation-uuid",
		},
	});

	const details = await listTaskChatDetails(50);
	const hit = details.find((entry) => entry.ticketId === ticketId);
	assert.ok(hit, "详情索引要有这一条");
	assert.equal(hit!.firstText, "把侧栏任务并进目录", "firstText 用 ticket.prompt 首行（票面事实源）");
	assert.ok(hit!.createdAt > 0);
	assert.ok(hit!.ticketCreatedAt && hit!.ticketCreatedAt > 0);
	assert.ok(hit!.lastAt >= Date.parse(heartbeat), "lastAt 取票面时间戳（updated_at / lastHeartbeat / created_at）");
	assert.deepEqual(hit!.execution, {
		status: "needs_you",
		error: "需要确认目录归属",
		lastAction: "等确认",
		lastHeartbeat: Date.parse(heartbeat),
		waitingOn: "src/agent-chats-api.ts",
		groupId: "g-42",
		parentConversationId: "chief-conversation-uuid",
		productDirs: [`runs/${ticketId}/01-task`, `runs/${ticketId}/02-review`],
	});

	const oldShape = taskChatEntryOf(hit!);
	assert.equal("execution" in oldShape, false, "tasks 键不带 execution");
	assert.equal("firstText" in oldShape, false);
	assert.equal("createdAt" in oldShape, false);
	const tasks = await listTaskChats(50);
	const listed = tasks.find((entry) => entry.ticketId === ticketId);
	assert.ok(listed);
	assert.equal("execution" in listed!, false, "listTaskChats 仍是旧形状");
});

test("没有主库会话的票（pool / 旧 host / external）仍进侧栏；lastAt / firstText 用票面", async () => {
	const ticketId = "T-no-main-chat";
	const created = "2026-12-14T01:02:03.000Z";
	await makeTaskTicket({
		ticketId,
		prompt: "【目标】\n没有主库会话的票也要可见",
		employee: "pool",
		noMainChat: true,
	});
	// 覆盖 ticket.json 的时间戳，验证 firstText / lastAt / createdAt 来自票面
	const file = join(workRoot, ticketId, "ticket.json");
	const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	raw.created_at = created;
	raw.updated_at = created;
	raw.lastHeartbeat = "2026-12-14T02:03:04.000Z";
	writeFileSync(file, JSON.stringify(raw));

	const entries = await listTaskChats(50);
	const hit = entries.find((entry) => entry.ticketId === ticketId);
	assert.ok(hit, "无主库 task-<id> 会话的票必须出现");
	assert.equal(hit!.conversationId, `task-${ticketId}`);
	assert.equal(hit!.title, "没有主库会话的票也要可见");
	assert.equal(hit!.lastAt, Date.parse("2026-12-14T02:03:04.000Z"));

	const details = await listTaskChatDetails(50);
	const detail = details.find((entry) => entry.ticketId === ticketId);
	assert.ok(detail);
	assert.equal(detail!.firstText, "没有主库会话的票也要可见");
	assert.equal(detail!.createdAt, Date.parse(created));
	assert.equal(detail!.ticketCreatedAt, Date.parse(created));

	// 无主库会话也能归档：只写 chat-meta，不报 404；归档后从列表消失
	const { Hono } = await import("hono");
	const { mountAgentChatsApi } = await import("./agent-chats-api.ts");
	const app = new Hono();
	mountAgentChatsApi(app);
	const listRes = await app.request("/api/v1/agent/chats?limit=50");
	assert.equal(listRes.status, 200);
	const listed = (await listRes.json()) as {
		chats: Array<{ conversationId: string; chatKind?: string; execution?: { ticketId?: string } | null }>;
	};
	const row = listed.chats.find((entry) => entry.conversationId === `task-${ticketId}`);
	assert.ok(row, "GET /agent/chats 未要求主库 task-<id> 会话也列出该任务行");
	assert.equal(row!.chatKind, "task");
	assert.equal(row!.execution?.ticketId, ticketId);
	const checkRes = await app.request("/api/v1/agent/chats/check", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ ids: [`task-${ticketId}`] }),
	});
	assert.equal(checkRes.status, 200);
	const checked = (await checkRes.json()) as { missing: string[] };
	assert.deepEqual(checked.missing, [], "票存在即视为存活，不依赖主库 Chats.byExternal");
	const archiveRes = await app.request(`/api/v1/agent/chat/task-${ticketId}/archive`, {
		method: "POST",
	});
	assert.equal(archiveRes.status, 200);
	const parked = (await listTaskChats(50)).some((entry) => entry.ticketId === ticketId);
	assert.equal(parked, false, "归档过滤照旧按 chat-meta");
	const checkArchived = (await (
		await app.request("/api/v1/agent/chats/check", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ids: [`task-${ticketId}`] }),
		})
	).json()) as { missing: string[] };
	assert.deepEqual(checkArchived.missing, [`task-${ticketId}`], "已归档算 missing（原口径）");
});

test("missingChats：有票的任务会话不被当空壳回收；票没了且会话也没了才回收", async () => {
	const { missingChats } = await import("@lifediary/agent/agent/session-index.ts");
	const ticketId = "T-check";
	const externalId = await makeTaskTicket({
		ticketId,
		prompt: "存活核对也要认任务会话",
		employee: "pool",
	});
	// 专线只有 assistant 条目：readChatStats 为 null，但任务会话不该走空壳判定
	assert.deepEqual(await missingChats([externalId], { existingTaskIds: new Set([ticketId]) }), []);
	// 票不存在、会话表也没有、未归档 → 真删了才回收
	assert.deepEqual(
		await missingChats(["task-T-check-gone"], { existingTaskIds: new Set([ticketId]) }),
		["task-T-check-gone"],
	);
	// 票不存在但会话还在、未归档 → 宁可少回收
	assert.deepEqual(await missingChats([externalId], { existingTaskIds: new Set() }), []);
});

// ── 任务会话身份（2026-12-08 ChatKind 增 task）────────────────

test("服务端建任务会话写 ChatKinds=task，回读 chatKind 是 task", async () => {
	const chat = await openOrCreateChat(`task-T-kind-${Date.now()}`, undefined, "task");
	assert.equal(await chatKindOf(chat), "task");
});

test("CHAT_KIND_TASK=false：不写 task，回读按旧规则回落 chief", async () => {
	const saved = process.env.CHAT_KIND_TASK;
	process.env.CHAT_KIND_TASK = "false";
	try {
		const chat = await openOrCreateChat(`task-T-kind-off-${Date.now()}`, undefined, "task");
		assert.equal(await chatKindOf(chat), "chief");
	} finally {
		if (saved === undefined) delete process.env.CHAT_KIND_TASK;
		else process.env.CHAT_KIND_TASK = saved;
	}
});
