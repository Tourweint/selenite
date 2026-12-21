/**
 * 票据摘要（消息库 / 会话映射 / 标题与主伙伴名 / 群发汇总）
 *
 * 2026-11-13 从 delegation-api.ts 的 L367–L643 整段切出；正文原文搬运，未改一行实现。
 */

import { listManagers } from "@lifediary/chancellor/manager/registry";
import { Store, TicketRow } from "@lifediary/chancellor/store";
import { Ticket } from "@lifediary/chancellor/types";
import { DelegationReceipts, TERMINAL_TICKET_STATUS } from "./delegation-receipts.ts";
import type { DelegationRuntime } from "./delegation-delegation-kickoff.ts";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import { TASK_CONVERSATION_PREFIX } from "@lifediary/agent/agent/shared.ts";
import fs from "node:fs";
import path from "node:path";
import { fanoutGroupEnabled } from "./delegation-gates.ts";
import { flagEnabled } from "@lifediary/core/flags";
import { applyCancelProjection, deadLetterStore, runStateOf } from "./delegation-jobs.ts";
import type { TicketSummary } from "./delegation-jobs.ts";
import { ticketWorkerView } from "./ticket-worker.ts";
import { taskBillEnabled } from "@lifediary/core/flags";
import { buildTicketBillBrief } from "./task-bill.ts";

function externalChatIdsLoader(): () => Promise<Map<number, string>> {
	let pending: Promise<Map<number, string>> | null = null;
	return () => {
		pending ??= import("@lifediary/agent/agent/session.ts")
			.then((module) => module.externalChatIds())
			.catch(() => new Map<number, string>());
		return pending;
	};
}

async function resolveConversationId(
	raw: string | number | null | undefined,
	loadExternal: () => Promise<Map<number, string>>,
): Promise<string | null> {
	if (raw === null || raw === undefined) return null;
	const text = String(raw).trim();
	if (!text) return null;
	if (!/^\d+$/.test(text)) return text;
	return (await loadExternal()).get(Number(text)) ?? null;
}

async function conversationIdOf(
	ticket: Ticket,
	loadExternal: () => Promise<Map<number, string>>,
): Promise<string | null> {
	let raw: string | number | null | undefined = ticket.originConversationId;
	if (raw === null || raw === undefined || raw === "") {
		try {
			raw = deadLetterStore().lookupByTicket(ticket.id)?.conversationId ?? null;
		} catch {
			raw = null;
		}
	}
	return resolveConversationId(raw, loadExternal);
}

function conversationTitlesLoader(
	maxChats: number,
): (conversationIds: Array<string | null>) => Promise<Map<string, string>> {
	let pendingNamed: Promise<Record<string, string>> | null = null;
	let pendingFirstText: Promise<Map<string, string>> | null = null;
	const namedOf = (): Promise<Record<string, string>> => {
		pendingNamed ??= import("@lifediary/agent/agent/session.ts")
			.then((module) => module.chatTitles())
			.catch(() => ({}));
		return pendingNamed;
	};
	const firstTextOf = (): Promise<Map<string, string>> => {
		pendingFirstText ??= import("@lifediary/agent/agent/session.ts")
			.then(async (module) => {
				const map = new Map<string, string>();
				for (const entry of await module.listChats(maxChats)) {
					const text = (entry.title ?? entry.firstText).trim();
					if (text) map.set(entry.conversationId, text);
				}
				return map;
			})
			.catch(() => new Map<string, string>());
		return pendingFirstText;
	};
	return async (conversationIds) => {
		const wanted = [...new Set(conversationIds.filter((id): id is string => Boolean(id)))];
		const found = new Map<string, string>();
		if (!wanted.length) return found;
		const named = await namedOf();
		for (const id of wanted) {
			const title = named[id]?.trim();
			if (title) found.set(id, title);
		}
		if (found.size === wanted.length) return found;
		const firstText = await firstTextOf();
		for (const id of wanted) {
			const text = found.get(id) ?? firstText.get(id);
			if (text) found.set(id, text);
		}
		return found;
	};
}

function chiefNamesLoader(): (domain: string | null | undefined) => string | null {
	const cache = new Map<string, string | null>();
	return (domain) => {
		const key = (domain ?? "").trim();
		if (!key) return null;
		const cached = cache.get(key);
		if (cached !== undefined) return cached;
		let name: string | null = null;
		try {
			const store = partnersStore();
			const partnerId = store.partnerIdByDomain(key);
			name = partnerId ? store.get(partnerId)?.name ?? null : null;
		} catch {
			name = null;
		}
		cache.set(key, name);
		return name;
	};
}

/**
 * 派活人（2026-11-16 任务中心分人）：originConversationId 是宿主内部会话 id（数字串），
 * 经 partner_session_links 反查执事专线；前端直派单（宿主就是自己的任务专线）→「直接派出」；
 * 查不到 / 总管会话 / 系统自动派单 → 总管。
 * 花名册读不出来也按总管兜底——这张单本身不能因为分人失败而不显示。
 */
function dispatcherOf(
	ticket: Ticket | null,
	conversationId: string | null = null,
): { id: string | null; name: string; kind: "chief" | "partner" | "direct" } {
	const raw = ticket?.originConversationId;
	const text = raw === null || raw === undefined ? "" : String(raw).trim();
	// 直派单判定：票的宿主会话就是 `task-<这张单>` 自己（2026-12-08）。
	if (ticket && conversationId === `${TASK_CONVERSATION_PREFIX}${ticket.id}`) {
		return { id: null, name: "直接派出", kind: "direct" };
	}
	if (/^\d+$/.test(text)) {
		try {
			const partnerId = partnersStore().partnerIdOfSession(Number(text));
			if (partnerId) {
				const partner = partnersStore().get(partnerId);
				return {
					id: partnerId,
					name: (partner?.name ?? "").trim() || "执事",
					kind: "partner",
				};
			}
		} catch {
			// 花名册读不出来按总管兜底，不让任务列表失败
		}
	}
	return { id: null, name: "总管", kind: "chief" };
}

async function summarizeTickets(
	runsDir: string,
	domain: string | null,
	limit: number,
	loadExternal: () => Promise<Map<number, string>>,
	loadTitles: (conversationIds: Array<string | null>) => Promise<Map<string, string>>,
	chiefNameOf: (domain: string | null | undefined) => string | null,
	canceledIds: Set<string>,
): Promise<TicketSummary[]> {
	const store = new Store(runsDir);
	try {
		const rows = store.listTickets(limit).map((row: TicketRow) => ({
			row,
			ticket: readTicketJson(runsDir, row.id),
		}));
		// 编排组（2026-12-12 二期 E）：总闸关着时不读票面 groupId（回滚路径连新字段都不投影）。
		const orchestrationOn = flagEnabled("ORCHESTRATION_ENABLED");
		const summaries = await Promise.all(
			rows.map(async ({ row, ticket }) => {
				// 派给谁（2026-11-30，纯增量）：新票读 options.worker，旧票按 employee 兜底；
				// 两者都读不出 → 不出现这个键（老数据零影响）。
				const worker = ticketWorkerView(ticket);
				const conversationId = ticket ? await conversationIdOf(ticket, loadExternal) : null;
				return {
					id: row.id,
					sessionId: row.id,
					runState: runStateOf(row.status),
					prompt: row.prompt,
					status: row.status,
					domain,
					project: ticket?.options.project?.name ?? null,
					total: row.total,
					passed: row.passed,
					employee: row.employee,
					...(worker ? { worker } : {}),
					updated_at: ticket?.updated_at ?? ticket?.created_at ?? "",
					error: ticket?.error ?? null,
					parentTicketId: ticket?.parentTicketId ?? null,
					// 2026-11-04：近况字段落盘在 ticket.json，列表与详情都必须能直接看到。
					lastAction: ticket?.lastAction ?? null,
					lastHeartbeat: ticket?.lastHeartbeat ?? null,
					waitingOn: ticket?.waitingOn ?? null,
					conversationId,
					chiefName: chiefNameOf(ticket?.options.domain),
					dispatcher: dispatcherOf(ticket, conversationId),
					// 多副本归并（批 19 §五）：requestId 就是 groupId；开关关 / 没 requestId → null。
					groupId: fanoutGroupEnabled()
						? String(ticket?.idempotencyKey ?? "").trim() || null
						: null,
					// 编排组号 / 命名工人配置（2026-12-12 二期 E，纯增量）。
					orchGroupId: orchestrationOn
						? String(ticket?.groupId ?? "").trim() || null
						: null,
					profileName: String(ticket?.options?.workerProfile?.name ?? "").trim() || null,
					// 任务账单短摘要（2026-12-20）：只读账单事件 + 票面时间（不扫任务目录）。
					...(taskBillEnabled() && ticket
						? {
								brief: buildTicketBillBrief({
									ticket,
									canceled: canceledIds.has(row.id),
								}),
							}
						: {}),
				};
			}),
		);
		// 标题只用本请求出现过的 conversationId 批量查一次（listChats 逐会话 open，不能逐行调）。
		const titles = await loadTitles(summaries.map((summary) => summary.conversationId));
		return summaries.map((summary) =>
			applyCancelProjection(
				{
					...summary,
					conversationTitle: summary.conversationId
						? titles.get(summary.conversationId) ?? null
						: null,
				},
				// 作废位投影：status 显示成 canceled，原始状态留在 originStatus。
				// 没作废的单也带 canceled:false（纯增量，老客户端按字段忽略即可）。
				canceledIds.has(summary.id),
			),
		);
	} catch {
		return [];
	} finally {
		store.close();
	}
}

function readTicketJson(runsDir: string, ticketId: string): Ticket | null {
	try {
		return JSON.parse(
			fs.readFileSync(path.join(runsDir, ticketId, "ticket.json"), "utf8"),
		) as Ticket;
	} catch {
		return null;
	}
}

interface FanoutGroupSummary {
	groupId: string;
	total: number;
	done: number;
	pending: number;
	status: "settled" | "pending";
}

function summarizeFanoutGroup(
	workRoot: string,
	groupId: string,
	canceledIds: Set<string>,
): FanoutGroupSummary {
	const runsDirs = [workRoot];
	for (const entry of listManagers(workRoot)) {
		if (entry.meta?.runs_dir) runsDirs.push(entry.meta.runs_dir);
	}
	let total = 0;
	let done = 0;
	for (const runsDir of runsDirs) {
		const store = new Store(runsDir);
		try {
			for (const row of store.listTickets(500)) {
				const ticket = readTicketJson(runsDir, row.id);
				if (!ticket) continue;
				if (String(ticket.idempotencyKey ?? "").trim() !== groupId) continue;
				total += 1;
				if (TERMINAL_TICKET_STATUS.has(row.status) || canceledIds.has(row.id)) done += 1;
			}
		} catch {
			// 单个库打不开就跳过；少读一个库最多让等待方多等一轮，不会把 pending 说成 settled。
		} finally {
			store.close();
		}
	}
	return {
		groupId,
		total,
		done,
		pending: total - done,
		status: total > 0 && done === total ? "settled" : "pending",
	};
}

export interface DelegationApiOptions {
	workRoot?: string;
	store?: DelegationReceipts;
	retryRuntime?: () => DelegationRuntime;
	/** 回话端点（8g）的续跑运行时；探针替换成假 runner，生产走真 chancellor。 */
	sayRuntime?: () => DelegationRuntime;
}

export { chiefNamesLoader, conversationIdOf, conversationTitlesLoader, dispatcherOf, externalChatIdsLoader, readTicketJson, resolveConversationId, summarizeFanoutGroup, summarizeTickets };
export type { FanoutGroupSummary };
