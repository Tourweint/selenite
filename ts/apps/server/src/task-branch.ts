/**
 * 任务会话分支（2026-12-15 档 3 / 方案 §2.8 / §3.3）。
 *
 * `POST /agent/chat/task-<票号>/branches` 仍以 assistant 回答为分叉点，但源可能是
 * 主 Harness（`store:"main"`）、旧 host（`host.sqlite`）或池（`pool-<n>.sqlite`）。
 * 实现按 store 只读读源 entries（与投影同一种子定位 `pi.assistant`），用
 * `planBranchCopy` / `appendBranchEntries` 把副本条目复制到主 Harness 的**普通 worker
 * 会话**（随机 uuid 外部 id、`ChatKind=worker`、不建票、不写 session.json）。
 *
 * 读不到 / 超时 / 外部运行时 / legacy 一律明确失败，不拿镜像凑、不写半份。
 */

import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EntryRecord, Tx } from "@earendil-works/pi-durable";
import type { Ticket } from "@lifediary/chancellor/types";
import type { TaskStoreRoute } from "./task-transcript-route.ts";
import {
	ChatKinds as ChatKindsDoc,
	ChatOrigins,
	Chats as ChatsDoc,
} from "@lifediary/agent/agent/shared.ts";
import { planBranchCopy } from "@lifediary/agent/agent/branch-copy.ts";
import { messageIdOf } from "@lifediary/agent/agent/session-transcript.ts";
import { conversationIsBusy } from "@lifediary/agent/agent/session-stream.ts";
import { renameChat } from "@lifediary/agent/agent/session-meta.ts";
import { getHarness } from "@lifediary/agent/agent/lifecycle.ts";
import { appendBranchEntries, firstUserLineOf } from "./chat-branch-append.ts";
import { locateTaskSessions } from "./task-transcript-route.ts";
import { findTicket } from "./ticket-locate.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { taskChatTitle } from "./task-chat-owner.ts";
import { taskTranscriptTimeoutMs } from "./task-session-unify.ts";
import {
	readHostBranchSources,
	withTranscriptTimeout,
} from "./host-transcript.ts";
import { readPoolBranchSources } from "./pool/pool-transcript.ts";

const CTX = BACKGROUND_CONTEXT;

/** 票还在执行（含排队 / 规划 / 调度）时不允许分支（与任务页 running 同口径）。 */
const ACTIVE_TICKET_STATUSES = new Set([
	"received",
	"planned",
	"planning",
	"dispatching",
	"reviewing",
	"running",
]);

export type TaskBranchOutcome =
	| { ok: true; conversationId: string; entries: number }
	| {
			ok: false;
			status: 400 | 404 | 409 | 503;
			error: string;
			message: string;
	  };

interface BranchSource {
	seed: string;
	entries: readonly EntryRecord[];
	agent?: { model?: unknown; cwd?: string };
}

interface BranchSourceRead {
	ok: true;
	sources: BranchSource[];
}

interface BranchSourceError {
	ok: false;
	reason: string;
}

async function readMainBranchSource(conversationId: string): Promise<BranchSourceRead | BranchSourceError> {
	try {
		const session = await import("@lifediary/agent/agent/session.ts");
		const chat = await session.openChat(conversationId);
		if (!chat) return { ok: false, reason: "conversation_missing" };
		const view = await chat.conversation.context(CTX);
		let agent: { model?: unknown; cwd?: string } | undefined;
		try {
			const info = await chat.conversation.agent(CTX);
			agent = {
				...(info?.model !== undefined ? { model: info.model } : {}),
				...(info?.cwd !== undefined ? { cwd: info.cwd } : {}),
			};
		} catch {
			agent = undefined;
		}
		return {
			ok: true,
			sources: [
				{
					seed: conversationId,
					entries: view.entries,
					...(agent ? { agent } : {}),
				},
			],
		};
	} catch {
		return { ok: false, reason: "read_failed" };
	}
}

async function readBranchSources(
	route: Extract<TaskStoreRoute, { ok: true }>,
	conversationId: string,
): Promise<BranchSourceRead | BranchSourceError> {
	if (route.store === "main") return readMainBranchSource(conversationId);
	if (route.store === "host") {
		const result = await readHostBranchSources(
			route.sessions.map((session) => ({
				conversationId: session.conversationId,
				dir: session.dir,
			})),
		);
		return result.ok
			? { ok: true, sources: result.sources }
			: { ok: false, reason: result.reason };
	}
	const result = await readPoolBranchSources(
		route.sessions.map((session) => ({
			conversationId: session.conversationId,
			poolIndex: session.poolIndex!,
			dir: session.dir,
		})),
	);
	return result.ok
		? { ok: true, sources: result.sources }
		: { ok: false, reason: result.reason };
}

function findBranchPoint(
	sources: readonly BranchSource[],
	atMessageId: string,
): { entries: readonly EntryRecord[]; index: number; agent?: { model?: unknown; cwd?: string } } | null {
	for (const source of sources) {
		const index = source.entries.findIndex(
			(entry) =>
				entry.kind === "pi.assistant" &&
				Number.isInteger(Number(entry.id)) &&
				messageIdOf(source.seed, Number(entry.id)) === atMessageId,
		);
		if (index >= 0) {
			return { entries: source.entries, index, ...(source.agent ? { agent: source.agent } : {}) };
		}
	}
	return null;
}

/**
 * 任务会话分支主流程（只读源、写主库普通 worker 副本）。非 task 会话由旧分支路径处理。
 */
export async function branchTaskConversation(input: {
	conversationId: string;
	atMessageId: string;
	title: string;
}): Promise<TaskBranchOutcome> {
	const { conversationId, atMessageId, title } = input;
	const ticketId = conversationId.startsWith("task-")
		? conversationId.slice("task-".length)
		: "";
	if (!ticketId) {
		return { ok: false, status: 404, error: "unknown_conversation", message: "没有这个任务会话" };
	}
	const workRoot = chancellorWorkRoot();
	let ticket: Ticket | null = null;
	const found = findTicket(workRoot, ticketId);
	if (found) {
		ticket = found.ticket;
		found.store.close();
	}
	if (ACTIVE_TICKET_STATUSES.has(String(ticket?.status ?? ""))) {
		return {
			ok: false,
			status: 409,
			error: "conversation_busy",
			message: "任务还在执行，等它结束再分叉",
		};
	}

	const route = locateTaskSessions(workRoot, ticketId);
	if (!route.ok) {
		if (route.reason === "no_ticket") {
			return { ok: false, status: 404, error: "unknown_conversation", message: "没有这个任务会话" };
		}
		return {
			ok: false,
			status: 503,
			error: "branch_source_unavailable",
			message: "读不到任务执行记录，不能分叉",
		};
	}
	if (route.store === "external" || route.store === "legacy_display") {
		return {
			ok: false,
			status: 400,
			error: "branch_not_supported",
			message: "这类任务会话没有真实执行记录，不能分叉",
		};
	}

	// 主库执行会话可能还在跑（票面状态还没来得及刷新）：同样拦 busy。
	if (route.store === "main") {
		try {
			const session = await import("@lifediary/agent/agent/session.ts");
			const chat = await session.openChat(conversationId);
			if (chat && (await conversationIsBusy(chat.conversation))) {
				return {
					ok: false,
					status: 409,
					error: "conversation_busy",
					message: "这一轮还在跑，等它结束再分叉",
				};
			}
		} catch {
			/* 判忙失败交给下面读源按不可用处理 */
		}
	}

	const source = await withTranscriptTimeout(
		readBranchSources(route, conversationId).catch(
			(): BranchSourceError => ({ ok: false, reason: "read_failed" }),
		),
		taskTranscriptTimeoutMs(),
		{ ok: false, reason: "timeout" } as BranchSourceError,
	);
	if (!source.ok) {
		if (source.reason === "timeout") {
			return {
				ok: false,
				status: 503,
				error: "branch_timeout",
				message: "读取任务执行记录超时，不能分叉",
			};
		}
		return {
			ok: false,
			status: 503,
			error: "branch_source_unavailable",
			message: "读不到任务执行记录，不能分叉",
		};
	}

	const hit = findBranchPoint(source.sources, atMessageId);
	if (!hit) {
		return {
			ok: false,
			status: 400,
			error: "branch_point_not_found",
			message: "这条回答不在这个任务会话里",
		};
	}
	const planned = planBranchCopy(hit.entries as Parameters<typeof planBranchCopy>[0], hit.index);
	if (!planned.ok) {
		const errorOf = {
			not_assistant: "branch_point_not_found",
			empty: "branch_point_empty",
			too_large: "branch_too_large",
		} as const;
		return {
			ok: false,
			status: 400,
			error: errorOf[planned.reason],
			message: planned.message,
		};
	}

	const sourceTitle =
		(ticket ? taskChatTitle(ticket.prompt, ticket.title) : "") ||
		firstUserLineOf(hit.entries) ||
		undefined;
	const origin = {
		source: conversationId,
		...(sourceTitle ? { sourceTitle } : {}),
		at: Date.now(),
		atMessageId,
	};
	const harness = await getHarness();
	const externalId = randomUUID();
	// 副本固定普通 worker 会话（不建票、不写 session.json、不注册任务会话）。
	const init = async (tx: Tx, newConversationId: number) => {
		const chats = await tx.doc(ChatsDoc);
		chats.byExternal[externalId] = Number(newConversationId);
		const kinds = await tx.doc(ChatKindsDoc);
		kinds.byInternal[String(newConversationId)] = "worker";
		await appendBranchEntries(tx, Number(newConversationId), planned.plan);
		const origins = await tx.doc(ChatOrigins);
		origins.byExternal[externalId] = origin;
	};
	const conversation = await harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			...(hit.agent?.model !== undefined
				? { agent: { model: hit.agent.model as never } }
				: {}),
			init,
		},
		CTX,
	);
	// cwd 继承：读得到才写（与普通分支同口径）
	if (hit.agent?.cwd) {
		try {
			await conversation.configure({ cwd: hit.agent.cwd }, CTX);
		} catch (error) {
			console.warn(
				`[branch] 工作目录继承失败，按回落处理: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	renameChat(externalId, title || `副本 · ${sourceTitle || "一条会话"}`);
	console.log(
		`[branch] ${conversationId} → ${externalId}：复制 ${planned.plan.count} 条` +
			(planned.plan.flattenedCompaction
				? `，展平前向压缩 ${planned.plan.flattenedCompaction} 条`
				: "") +
			(planned.plan.droppedCompaction
				? `，丢弃失效压缩 ${planned.plan.droppedCompaction} 条`
				: "") +
			(planned.plan.editRemaps.length
				? `，重映射上下文覆盖 ${planned.plan.editRemaps.length} 条`
				: ""),
	);
	return { ok: true, conversationId: externalId, entries: planned.plan.count };
}
