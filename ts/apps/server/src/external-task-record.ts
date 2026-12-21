/**
 * 外部运行时（外部 CLI / ACP / 自定义一次性 CLI）的合成记录（2026-12-15 档 3 / 方案 §2.9）。
 *
 * 外部运行时没有宿主可读的真实执行 transcript：唯一呈现是主库 `task-<id>` 的合成记录——
 * 输入行（`pi.user`）+ 终态 synthesized `agent.message`（`synthesized:true`）。不预建空
 * 会话：只有真正要写输入 / 终态报告时才 `openOrCreateChat('task-<id>', …, "task")`，
 * 且只对 external 票（pool / host 票由执行会话自身承载，不走这里）。
 *
 * 不写假步骤 / progress（真实步骤由任务页按任务目录 `steps.jsonl` 只读投影）；
 * `EXTERNAL_REPORT_SYNTH=false` 时不会收到 synthesized report，
 * 这里自然只留下输入行（回滚保留）。
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { isExternalCli } from "@lifediary/chancellor/dispatch";
import type { Ticket } from "@lifediary/chancellor/types";
import { agentMessageEntryOf } from "@lifediary/agent/agent-message.ts";
import type { AgentMessage } from "@lifediary/shared";
import { taskConversationExternalId } from "./task-conversation.ts";
import { findTicket } from "./ticket-locate.ts";
import { chancellorWorkRoot } from "./ticket-locate.ts";

const CTX = BACKGROUND_CONTEXT;

/** 执行器是否属于外部运行时（外部 CLI / ACP / 自定义一次性 CLI），不含 pool / host / 部署形态。 */
export function executorIsExternalKind(
	kind: string | undefined,
	custom?: { id?: unknown } | null,
): boolean {
	const id = String(kind ?? "").trim();
	if (!id) return false;
	if (custom && typeof custom.id === "string" && custom.id === id) return true;
	return isExternalCli(id as Parameters<typeof isExternalCli>[0]);
}

/** 票是否由外部运行时执行（票面 employee / worker.kind 与 customEmployee 快照）。 */
export function ticketIsExternal(ticket: Pick<Ticket, "employee" | "options">): boolean {
	const kind = String(ticket.employee ?? ticket.options?.worker?.kind ?? "");
	return executorIsExternalKind(kind, ticket.options?.customEmployee);
}

/** 按票号判定是否 external 票；票不存在 / 读不出返回 false。 */
export function isExternalTicketId(ticketId: string, workRoot = chancellorWorkRoot()): boolean {
	const safe = String(ticketId ?? "").trim();
	if (!safe) return false;
	const found = findTicket(workRoot, safe);
	if (!found) return false;
	try {
		return ticketIsExternal(found.ticket);
	} finally {
		found.store.close();
	}
}

function warn(ticketId: string, what: string, error: unknown): void {
	console.warn(
		`[external-task] ${what}失败 ticket=${ticketId.slice(0, 12)}: ${
			error instanceof Error ? error.message.slice(0, 120) : "unknown"
		}`,
	);
}

/**
 * 同一张票的合成记录写入排队：输入行与终态报告几乎同时到，若不串行会并发
 * `openOrCreateChat` 建出两条会话（先写的丢在另一条里）。
 */
const writeQueues = new Map<string, Promise<void>>();

function enqueueWrite(ticketId: string, work: () => Promise<void>): Promise<void> {
	const previous = writeQueues.get(ticketId) ?? Promise.resolve();
	const next = previous.then(work, work);
	writeQueues.set(ticketId, next);
	const cleanup = (): void => {
		if (writeQueues.get(ticketId) === next) writeQueues.delete(ticketId);
	};
	void next.then(cleanup, cleanup);
	return next;
}

/**
 * 写一条外部票输入行到主库合成记录（按需建会话，不预建空会话）。
 * 输入文本由调用方按执行端首条输入的同一规则（`firstInputOf`）生成，保留来源前缀。
 */
export function recordExternalTaskInput(ticketId: string, text: string): Promise<void> {
	const id = String(ticketId ?? "").trim();
	const content = String(text ?? "");
	if (!id || !content.trim()) return Promise.resolve();
	return enqueueWrite(id, async () => {
		try {
			const session = await import("@lifediary/agent/agent/session.ts");
			const chat = await session.openOrCreateChat(
				taskConversationExternalId(id),
				undefined,
				"task",
			);
			const at = Date.now();
			await chat.conversation.submit(
				{
					type: "write",
					entry: {
						kind: "pi.user",
						model: [{ role: "user", content, timestamp: at }],
					},
				},
				CTX,
			);
		} catch (error) {
			warn(id, "写外部票输入行", error);
		}
	});
}

/**
 * 写 external 终态 synthesized report 到主库合成记录（无 model、`synthesized:true`，
 * `messageId` 与 settle 复用同一对象）。只落 `agent.message`，不写假步骤 / progress
 *（真实步骤由任务页按 `steps.jsonl` 只读投影）。
 */
export function recordExternalTaskReport(
	ticketId: string,
	agent: AgentMessage,
	options: { synthesized?: boolean } = {},
): Promise<void> {
	const id = String(ticketId ?? "").trim();
	if (!id) return Promise.resolve();
	return enqueueWrite(id, async () => {
		try {
			const session = await import("@lifediary/agent/agent/session.ts");
			const chat = await session.openOrCreateChat(
				taskConversationExternalId(id),
				undefined,
				"task",
			);
			const shape = agentMessageEntryOf(agent, "out", {
				...(options.synthesized === true ? { synthesized: true } : {}),
			});
			await chat.conversation.submit(
				{
					type: "write",
					entry: { kind: shape.kind, data: shape.data as never },
				},
				CTX,
			);
		} catch (error) {
			warn(id, "写外部票终态合成记录", error);
		}
	});
}
