import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const { listTaskChats } = await import("./task-chat-index.ts");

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

/** 建一条"只有系统进度、没有主人发言"的任务专线 + 盘上的票据。 */
async function makeTaskTicket(input: {
	ticketId: string;
	prompt: string;
	status?: string;
	worker?: Record<string, unknown>;
	employee?: string;
}): Promise<string> {
	const externalId = `task-${input.ticketId}`;
	const chat = await openOrCreateChat(externalId);
	assert.ok(chat, "任务专线要真建出来");
	await chat!.conversation.submit({ type: "write", entry: assistantEntry("【进度】已受理") }, CTX);
	const dir = join(workRoot, input.ticketId);
	mkdirSync(dir, { recursive: true });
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
