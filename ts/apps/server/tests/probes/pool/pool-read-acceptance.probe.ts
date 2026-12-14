/**
 * pool 读穿 Batch 3/4：真实 `.data` 旧 pool 票只读对照。
 *
 * 只读口径：
 * - pool 库用产品同一条只读路径（`projectTaskTranscript`，SQLite read-only）；
 * - 主库 `agent.sqlite` **先复制到临时目录**再挂 `/messages`，绝不让服务端打开 / 迁移
 *   真实 `.data`；所有 app 模块都在 env 指向临时副本之后才动态 import；
 * - 对照前后对真实 `pool-<n>.sqlite` / `-wal` 做 sha256，断言不变（`-shm` 允许变）。
 *
 * 对照内容：
 * - 任务详情投影（`toTaskSessionMessages`）与 `/messages` 是否都来自同一份 pool transcript；
 * - report（`reply` 工具参数 `messageKind:"report"`）最多一次；messageId 不重复；
 * - 工具步骤存在；`[续行]` / `[插话]` 不显示、`[来源]` 不冒充主人。
 *
 * 用法（cwd = ts/apps/server）：
 *   pnpm probe --suite=pool-read-acceptance
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const WORK_ROOT = join(SERVER_DIR, "runs");
const POOL_DB_DIR = join(SERVER_DIR, ".data", "worker-pool");
const REAL_AGENT_DB = join(SERVER_DIR, ".data", "agent.sqlite");

interface RealTicket {
	ticketId: string;
	tasks: Array<{ dir: string; conversationId: number; poolIndex: number }>;
}

function discoverTickets(): RealTicket[] {
	if (!existsSync(WORK_ROOT)) return [];
	const out: RealTicket[] = [];
	for (const entry of readdirSync(WORK_ROOT, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const ticketId = entry.name;
		const ticketDir = join(WORK_ROOT, ticketId);
		if (!existsSync(join(ticketDir, "ticket.json"))) continue;
		const tasks: RealTicket["tasks"] = [];
		for (const task of readdirSync(ticketDir, { withFileTypes: true })) {
			if (!task.isDirectory()) continue;
			const sessionFile = join(ticketDir, task.name, "session.json");
			if (!existsSync(sessionFile)) continue;
			try {
				const record = JSON.parse(readFileSync(sessionFile, "utf8")) as {
					conversationId?: unknown;
					poolIndex?: unknown;
					store?: unknown;
					runtime?: unknown;
				};
				const conversationId = Number(record.conversationId);
				const poolIndex = Number(record.poolIndex);
				if (
					Number.isInteger(conversationId) &&
					conversationId > 0 &&
					Number.isInteger(poolIndex) &&
					poolIndex >= 0 &&
					(record.store === undefined || record.store === "pool") &&
					(record.runtime === undefined || record.runtime === "pool")
				) {
					tasks.push({ dir: task.name, conversationId, poolIndex });
				}
			} catch {
				// 坏 session.json 不是本探针的对照对象。
			}
		}
		if (tasks.length > 0) out.push({ ticketId, tasks });
	}
	return out;
}

function hashFile(file: string): string | null {
	if (!existsSync(file)) return null;
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function poolFiles(ticket: RealTicket): string[] {
	const files: string[] = [];
	for (const task of ticket.tasks) {
		const db = join(POOL_DB_DIR, `pool-${task.poolIndex}.sqlite`);
		files.push(db, `${db}-wal`);
	}
	return [...new Set(files)];
}

function argsOf(step: { args?: string }): Record<string, unknown> | null {
	if (!step.args) return null;
	try {
		return JSON.parse(step.args) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** 把真实主库复制到临时目录，并把所有 app 存储 env 指到临时目录。 */
function isolateRealData(): { dir: string; hasMainDb: boolean } {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-pool-acceptance-"));
	const hasMainDb = existsSync(REAL_AGENT_DB);
	if (hasMainDb) {
		for (const suffix of ["", "-wal", "-shm"]) {
			const source = `${REAL_AGENT_DB}${suffix}`;
			if (existsSync(source)) copyFileSync(source, join(dir, `agent.sqlite${suffix}`));
		}
	}
	process.env.AGENT_DB_PATH = join(dir, "agent.sqlite");
	process.env.AGENT_CHAT_META_PATH = join(dir, "chat-meta.json");
	process.env.AGENT_APPROVALS_PATH = join(dir, "approvals.json");
	process.env.AGENT_POLICY_PATH = join(dir, "policy.json");
	process.env.AGENT_FLAGS_PATH = join(dir, "agent-flags.json");
	process.env.AGENT_SSE_SEQ_DB_PATH = join(dir, "chat-events.sqlite");
	process.env.PARTNERS_DB_PATH = join(dir, "partners.sqlite");
	process.env.PARTNER_HOMES_ROOT = join(dir, "partner-homes");
	process.env.MEMORY_ENABLED = "false";
	process.env.CHANCELLOR_ENABLED = "false";
	process.env.PROJECTS_DB_PATH = join(dir, "projects.sqlite");
	process.env.LLM_PROVIDER = "faux";
	process.env.CHANCELLOR_WORK_ROOT = WORK_ROOT;
	process.env.WORKER_POOL_DB_DIR = POOL_DB_DIR;
	process.env.TASK_SESSION_POOL_READ = "on";
	delete process.env.TASK_SESSION_UNIFY;
	mkdirSync(join(dir, "partner-homes"), { recursive: true });
	return { dir, hasMainDb };
}

async function main(): Promise<void> {
	if (!existsSync(POOL_DB_DIR)) {
		console.log(`[pool-read-acceptance] SKIP pool db dir missing: ${POOL_DB_DIR}`);
		return;
	}
	const tickets = discoverTickets();
	if (tickets.length === 0) {
		console.log(`[pool-read-acceptance] SKIP no real pool tickets under ${WORK_ROOT}`);
		return;
	}

	const isolated = isolateRealData();
	const {
		projectTaskTranscript,
		resetHostTranscriptWarningsForTest,
		toTaskSessionMessages,
	} = await import("../../../src/host-transcript.ts");
	resetHostTranscriptWarningsForTest();

	try {
		const before = new Map<string, string | null>();
		for (const ticket of tickets) {
			for (const file of poolFiles(ticket)) before.set(file, hashFile(file));
		}

		const directResults = new Map<
			string,
			Awaited<ReturnType<typeof projectTaskTranscript>>
		>();
		for (const ticket of tickets) {
			const result = await projectTaskTranscript({
				workRoot: WORK_ROOT,
				ticketId: ticket.ticketId,
				poolDbDir: POOL_DB_DIR,
				displayMessages: [],
				limit: 0,
			});
			assert.ok(
				result.ok,
				`${ticket.ticketId} 真实 pool 票应能只读投影：${result.ok ? "" : result.reason}`,
			);
			directResults.set(ticket.ticketId, result);

			const messages = result.messages;
			const steps = messages.flatMap((message) => message.steps ?? []);
			const stepNames = new Map<string, number>();
			for (const step of steps) stepNames.set(step.name, (stepNames.get(step.name) ?? 0) + 1);
			const replySteps = steps.filter((step) => step.name === "reply");
			const reportReplies = replySteps.filter(
				(step) => argsOf(step)?.messageKind === "report",
			);
			const text = messages.map((message) => message.text);
			const hiddenLeaks = text.filter(
				(value) =>
					value.includes("[续行]") || value.includes("[插话]") || value.includes("[来源]"),
			);
			const ownerLikeHidden = messages.filter(
				(message) =>
					message.role === "user" &&
					!message.agent &&
					!message.author &&
					(message.text.includes("[续行]") || message.text.includes("[插话]")),
			);
			const chiefMessages = messages.filter((message) => message.author?.kind === "chief");
			const detail = toTaskSessionMessages(messages, 200);
			const detailKeys = detail.map(
				(message) => `${message.direction}|${message.fromKind}|${message.createdAt}|${message.body}`,
			);

			assert.ok(messages.length > 0, `${ticket.ticketId} 应有消息`);
			assert.ok(steps.length > 0, `${ticket.ticketId} 应有工具步骤`);
			assert.equal(hiddenLeaks.length, 0, "内部前缀不应泄漏到展示文本");
			assert.equal(ownerLikeHidden.length, 0, "内部注入不应冒充主人");
			assert.ok(reportReplies.length <= 1, `${ticket.ticketId} report 最多一次`);
			assert.equal(
				new Set(detailKeys).size,
				detailKeys.length,
				"任务详情消息不应重复",
			);

			console.log(
				`[pool-read-acceptance] ticket=${ticket.ticketId} tasks=${result.tasks} messages=${messages.length} steps=${steps.length} detail=${detail.length} chief=${chiefMessages.length} hiddenLeaks=${hiddenLeaks.length} reply=${replySteps.length} reportReplies=${reportReplies.length}`,
			);
			console.log(
				`[pool-read-acceptance] ticket=${ticket.ticketId} stepNames=${JSON.stringify(Object.fromEntries([...stepNames.entries()].sort()))}`,
			);
		}

		// 真实 `/messages`：主库副本 + 真 pool 只读库；env 已在 app 模块加载前指向临时目录。
		let httpStatus = isolated.hasMainDb ? "PASS" : "SKIP(no real agent.sqlite)";
		if (isolated.hasMainDb) {
			const { installRealAgentDelegationPort } = await import(
				"../../../src/agent-delegation-port.test-support.ts"
			);
			installRealAgentDelegationPort();
			const { Hono } = await import("hono");
			const { mountAgentChatReadApi } = await import("../../../src/agent-chat-api.ts");
			const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");
			try {
				const app = new Hono();
				mountAgentChatReadApi(app);
				for (const ticket of tickets) {
					const response = await app.request(
						`/api/v1/agent/chat/task-${ticket.ticketId}/messages?limit=200`,
					);
					const body = await response.text();
					assert.equal(response.status, 200, `真实 /messages 必须 200：${body.slice(0, 120)}`);
					const payload = JSON.parse(body) as {
						messages?: Array<{
							text?: string;
							agent?: { messageId?: string; messageKind?: string };
							author?: { kind?: string };
							steps?: Array<{ name?: string; args?: string }>;
						}>;
					};
					const messages = payload.messages ?? [];
					const ids = messages
						.map((message) => message.agent?.messageId)
						.filter((id): id is string => typeof id === "string");
					assert.equal(new Set(ids).size, ids.length, "messageId 不应重复");
					const reportMessages = messages.filter(
						(message) => message.agent?.messageKind === "report",
					);
					assert.ok(reportMessages.length <= 1, "report 消息最多一条");
					const texts = messages.map((message) => message.text ?? "");
					assert.equal(
						texts.some(
							(value) =>
								value.includes("[续行]") ||
								value.includes("[插话]") ||
								value.includes("[来源]"),
						),
						false,
						"真实 /messages 不应泄漏内部前缀",
					);
					const steps = messages.flatMap((message) => message.steps ?? []);
					const reportReplies = steps.filter(
						(step) => step.name === "reply" && argsOf(step)?.messageKind === "report",
					);
					const direct = directResults.get(ticket.ticketId);
					assert.ok(direct && direct.ok);
					const directTexts = direct.messages
						.filter((message) => !message.agent)
						.map((message) => message.text)
						.filter((value) => value !== "");
					const missing = directTexts.filter((value) => !texts.includes(value));
					assert.deepEqual(missing, [], "非 agent 执行消息应全部出现在 /messages");
					console.log(
						`[pool-read-acceptance] http ticket=${ticket.ticketId} status=${response.status} messages=${messages.length} steps=${steps.length} reportMessages=${reportMessages.length} reportReplies=${reportReplies.length} directMissing=${missing.length}`,
					);
				}
			} finally {
				await lifecycle.closeHarnessForMaintenance().catch(() => undefined);
			}
		}

		const changed: string[] = [];
		for (const [file, hash] of before) {
			if (hashFile(file) !== hash) changed.push(file);
		}
		assert.deepEqual(changed, [], "真实 pool db / -wal 不应变化（-shm 允许变）");
		console.log(`[pool-read-acceptance] http=${httpStatus} real-pool-files-unchanged=true`);
	} finally {
		try {
			rmSync(isolated.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// Windows 句柄延迟释放：留给系统清。
		}
	}
}

main().then(
	() => process.exit(0),
	(error: unknown) => {
		console.error(
			"[pool-read-acceptance] FAIL",
			error instanceof Error ? error.message : String(error),
		);
		process.exit(1);
	},
);
