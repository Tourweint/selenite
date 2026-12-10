import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * 归档清单可见性（2026-12-10 回归）。
 *
 * 两条已归档任务专线只有 `pi.assistant` / `agent.message`、0 条 `pi.user`，
 * `readChatStats` 判 null 后 `listArchivedChats` 直接跳过，接口给出 total=2 / chats=[]，
 * 界面显示「还没有归档的会话」。这里钉住：0 条 pi.user 但有条目的归档会话必须可见；
 * 标题按「用户首句 → agent 消息 body → assistant 文本」回退；真有 pi.user 的会话统计
 * 逐字段不变；真正空白壳仍不出现。
 *
 * 与 durable-delete.test.ts 同一隔离套路：先设 env 再动态 import，起真 Harness +
 * 真临时 SQLite（LLM_PROVIDER=faux 只为 readLlmConfig 不空，条目全走 write submission）。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-archive-list-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_GATE_AUDIT_PATH = join(root, "gate-blocks.jsonl");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.MEMORY_ENABLED = "false";
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHIEF_PARTNER = "false";
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.LLM_PROVIDER = "faux";

// B7：agent → delegation 端口（测试不是发布代码，装真实实现）。
const { installRealAgentDelegationPort } = await import("../agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { BACKGROUND_CONTEXT: CTX } = await import("@earendil-works/chord/context");
const session = await import("@lifediary/agent/agent/session.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
const { agentMessageEntryOf } = await import("@lifediary/agent/agent-message.ts");
const { listArchivedChats } = await import("@lifediary/agent/agent/session-evidence.ts");

after(async () => {
	// 收尾把 Harness / 惰性单例的句柄都交出来（Windows 下不关干净 rmSync 会 EPERM）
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
		/* 句柄被系统延迟释放：临时目录留给 OS 清 */
	}
});

async function writeUserEntry(externalId: string, text: string, at: number): Promise<void> {
	const chat = await session.openChat(externalId);
	if (!chat) throw new Error(`夹具会话不存在: ${externalId}`);
	await chat.conversation.submit(
		{
			type: "write",
			entry: {
				kind: "pi.user",
				model: [{ role: "user", content: [{ type: "text", text }], timestamp: at }],
			},
		},
		CTX,
	);
}

/** 系统写入的 assistant 消息（与任务专线 mirror 落进来的条目同形，task-chat-index.test.ts）。 */
function assistantModelMessage(text: string, at: number) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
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
		stopReason: "stop" as const,
		timestamp: at,
	};
}

async function writeAssistantEntry(externalId: string, text: string, at: number): Promise<void> {
	const chat = await session.openChat(externalId);
	if (!chat) throw new Error(`夹具会话不存在: ${externalId}`);
	await chat.conversation.submit(
		{
			type: "write",
			entry: {
				kind: "pi.assistant",
				model: [assistantModelMessage(text, at)],
			},
		},
		CTX,
	);
}

async function writeAgentMessageEntry(
	externalId: string,
	body: string,
	at: number,
): Promise<void> {
	const chat = await session.openChat(externalId);
	if (!chat) throw new Error(`夹具会话不存在: ${externalId}`);
	const entry = agentMessageEntryOf(
		{
			messageId: `m-regression-${at}`,
			threadId: "t-regression-archive-list",
			from: { kind: "chief", id: "chief-regression", name: "总管" },
			to: { kind: "worker", id: "worker-regression", name: "工人" },
			messageKind: "request",
			body,
			status: "delivered",
			createdAt: new Date(at).toISOString(),
		},
		"out",
	);
	await chat.conversation.submit(
		{
			type: "write",
			entry: {
				kind: entry.kind,
				// 条目 data 只允许 JSON 值；来自已校验的 AgentMessage（同 agent-message-write.ts 的写法）
				data: entry.data as never,
				// 真实任务专线里这条同时带模型侧正文（与 transcript 的 agent 消息条目同形）
				model: [assistantModelMessage(body, at)],
			},
		},
		CTX,
	);
}

test("归档清单：0 条 pi.user 的任务专线可见，标题按 agent 目标 → assistant 文本回退；有 pi.user 的统计不变；空白壳仍跳过", async () => {
	const base = Date.now();

	// 复现真实数据：任务专线只有 agent.message（任务目标）+ 系统写的 pi.assistant，主人一句没说
	const goal = "① 目标：在项目根目录新建一个文件 ui-check.md，里面写一份 UI 检查清单。";
	const taskWithGoal = await session.openOrCreateChat("task-REGRESSION-GOAL", undefined, "task");
	const goalAt = base - 90_000;
	await writeAgentMessageEntry(taskWithGoal.externalId, goal, goalAt);
	const goalAssistantAt = base - 80_000;
	await writeAssistantEntry(taskWithGoal.externalId, "进度：已开始整理检查项", goalAssistantAt);
	const goalArchivedAt = base - 30_000;
	session.archiveChat(taskWithGoal.externalId, goalArchivedAt);

	// 回退链末端：只有 pi.assistant、没有 agent.message 的专线用 assistant 文本当标题
	const taskAssistantOnly = await session.openOrCreateChat(
		"task-REGRESSION-ASSISTANT",
		undefined,
		"task",
	);
	const assistantOnlyAt = base - 70_000;
	const assistantOnlyText = "进度：已改完登录超时";
	await writeAssistantEntry(taskAssistantOnly.externalId, assistantOnlyText, assistantOnlyAt);
	const assistantOnlyArchivedAt = base - 25_000;
	session.archiveChat(taskAssistantOnly.externalId, assistantOnlyArchivedAt);

	// 对照：普通会话有 pi.user，统计必须逐字段不变（标题仍取用户首句）
	const worker = await session.openChat(undefined, undefined, "worker");
	if (!worker) throw new Error("夹具建普通会话失败");
	const userAt = base - 120_000;
	await writeUserEntry(worker.externalId, "主人说的第一句", userAt);
	const workerArchivedAt = base - 20_000;
	session.archiveChat(worker.externalId, workerArchivedAt);

	// 对照：真正空白的归档会话（一条条目都没有）仍不应出现
	const empty = await session.openChat(undefined, undefined, "worker");
	if (!empty) throw new Error("夹具建空会话失败");
	session.archiveChat(empty.externalId, base - 10_000);

	const chats = await listArchivedChats(50);

	const goalEntry = chats.find((chat) => chat.conversationId === taskWithGoal.externalId);
	assert.ok(goalEntry, "0 条 pi.user 的已归档任务专线必须出现在归档清单");
	assert.equal(goalEntry.turns, 0, "轮数仍按 pi.user 口径为 0");
	assert.equal(goalEntry.firstText, goal.slice(0, 40), "标题取 agent.message 的 body，截断 40 字");
	assert.ok(goalEntry.firstText.startsWith("① 目标"), "标题是任务目标而不是系统进度");
	assert.notEqual(goalEntry.firstText, "进度：已开始整理检查项", "有 agent 目标时不回退到 assistant");
	// agent.message 不算活动条目（活动口径仍是 user / assistant），时间取 pi.assistant
	assert.equal(goalEntry.createdAt, goalAssistantAt, "创建时间取活动条目时间");
	assert.equal(goalEntry.lastAt, goalAssistantAt, "最近活动时间取活动条目时间");
	assert.equal(goalEntry.archived, true);
	assert.equal(goalEntry.archivedAt, goalArchivedAt, "归档时间仍用 chat-meta 的记录");

	const assistantEntry = chats.find(
		(chat) => chat.conversationId === taskAssistantOnly.externalId,
	);
	assert.ok(assistantEntry, "只有 pi.assistant 的归档专线也可见");
	assert.equal(assistantEntry.firstText, assistantOnlyText, "没有 agent 目标时回退到 assistant 文本");
	assert.equal(assistantEntry.createdAt, assistantOnlyAt);
	assert.equal(assistantEntry.lastAt, assistantOnlyAt);
	assert.equal(assistantEntry.archivedAt, assistantOnlyArchivedAt);

	const workerEntry = chats.find((chat) => chat.conversationId === worker.externalId);
	assert.ok(workerEntry, "有 pi.user 的归档会话照常在清单里");
	assert.equal(workerEntry.turns, 1, "轮数不变");
	assert.equal(workerEntry.firstText, "主人说的第一句", "首句不变");
	assert.equal(workerEntry.createdAt, userAt);
	assert.equal(workerEntry.lastAt, userAt);

	assert.equal(
		chats.some((chat) => chat.conversationId === empty.externalId),
		false,
		"没有任何条目的归档空壳仍跳过",
	);
});
