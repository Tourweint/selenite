/**
 * 任务专线会话索引（2026-11-15 侧栏对话按创建者分组）。
 *
 * 方案：docs/设计方案/2026-11-15-侧栏对话按创建者分组.md。
 * `GET /agent/chats` 增量下发 `tasks` 键，把派活产生的 `task-<票号>` 专线会话
 * 带上"谁派的"（宿主会话 → 执事 / 总管）交给侧栏分文件夹。行粒度 = 每张根单
 * 一条任务专线（与任务中心"父单顶一行、子单收在行内"同口径）。
 *
 * 事实源口径（2026-12-15 档 2 起）：
 * - **行存在性**以票目录为准（`runs/<票号>/ticket.json` 能定位），不再要求主库存在
 *   `task-<票号>` 会话——pool / 旧 host / external 票无主库会话同样进侧栏；
 * - **活动时间 / 首句**用票面（`updated_at` / `lastHeartbeat` / `created_at` 与
 *   `ticket.prompt` 首行），不打开执行端库，也不逐会话读 durable；
 * - 归档排除与 listChats 同一份 chat-meta；
 * - 根单判定按 `parentTicketId` 是否存在同目录票（与"父单顶一行、子单收在行内"同口径）；
 * - 标题优先用 `ticket.title`（2026-12-17 派新单后杂活模型生成的短标题），没有回落
 *   `ticket.prompt` 首行（`ticket.json` intake 落盘），不用宿主对话标题——
 *   总管名下所有单的宿主都是同一条总管主会话，用宿主标题全是重名。
 *
 * 回滚：`SIDEBAR_TASK_GROUPS` 2026-11-21 退役，`tasks` 键恒下发；2026-12-12 P0 起为
 * 过渡期保留（旧前端还在读），P0b 前端切到 `chats[]` 后删除。
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Ticket } from "@lifediary/chancellor/types";
import { externalChatIds } from "@lifediary/agent/agent/session.ts";
import { readChatMeta } from "@lifediary/agent/agent/session-meta.ts";
import { TASK_CONVERSATION_PREFIX } from "@lifediary/agent/agent/shared.ts";
import { ticketRunDirs } from "./ticket-locate.ts";
import { applyCancelProjection, deadLetterStore } from "./delegation-jobs.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import { dispatchOwnerOf, taskChatTitle } from "./task-chat-owner.ts";
import { ticketWorkerView, type TaskWorkerView } from "./ticket-worker.ts";
import { readLlmConfig } from "@lifediary/llm";

export interface TaskChatEntry {
	/** 任务专线会话对外 id（`task-<票号>`），前端直接 openConversation 用它 */
	conversationId: string;
	ticketId: string;
	/** 票的需求原文首行（≤60 字）——不是宿主对话标题，总管名下不重名 */
	title: string;
	/** 单状态（作废投影后：canceled 单显示 canceled，原始状态留 originStatus） */
	status: string;
	canceled: boolean;
	originStatus?: string;
	/** 会话最近活动时间（readConversationActivity 口径，epoch 毫秒） */
	lastAt: number;
	/** 创建者：宿主会话是 `partner-<uuid>` → 该执事 uuid；直派单 → "direct"；其余 → "chief" */
	dispatchedBy: string;
	/** 执事的显示名（服务端解析好；chief 恒 null，前端用总管条目名） */
	dispatchedByName: string | null;
	/** 发起这张单的宿主会话对外 id；解析不到 → null */
	hostConversationId: string | null;
	/** 派给谁（2026-11-30）：执行器 / 模型 / 权限快照；老票连 employee 都没有 → 不出现 */
	worker?: TaskWorkerView;
}

/**
 * 任务行的执行投影事实（2026-12-12 智能体目录统一 P0）。
 *
 * 只给 `/agent/chats` 的 `chats[]` 用；过渡期保留的 `tasks` 键仍出旧形状
 * （`TaskChatEntry`），不把执行细节混进旧列表。票面九态只放 `status` 供详情，
 * 列表行状态统一看 `runStateOf(status)`（delegation-jobs.ts）。
 */
export interface TaskChatExecution {
	/** 票面状态（作废投影后：作废单是 canceled，原始状态仍留在 originStatus） */
	status: string;
	error: string | null;
	lastAction: string | null;
	/** ticket.lastHeartbeat（ISO）→ epoch 毫秒；读不出 → null */
	lastHeartbeat: number | null;
	waitingOn: string | null;
	/** 票面 groupId（编排批次）；老票没有 → null */
	groupId: string | null;
	/**
	 * 发起这张单的宿主会话（票面 `originConversationId` 解析成对外会话 id）。
	 * 不是父票——父票在 `parentTicketId`，两者语义不同。
	 */
	parentConversationId: string | null;
	/** `runs/<票号>/` 下的任务目录（01-xxx）；没有 → [] */
	productDirs: string[];
}

/** 任务专线的列表详情：旧 tasks 字段 + 会话活动 + 票据执行事实。 */
export interface TaskChatDetail extends TaskChatEntry {
	/** 会话首条活动文本（readConversationActivity 口径，user / assistant 任一） */
	firstText: string;
	/** 会话首条活动时间（epoch 毫秒） */
	createdAt: number;
	/** 票面 created_at（epoch 毫秒）；读不出 → null */
	ticketCreatedAt: number | null;
	execution: TaskChatExecution;
}

function isoMs(value: unknown): number | null {
	if (typeof value !== "string" || !value.trim()) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

function trimmed(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	return text || null;
}

/**
 * 任务产物目录：只认 `runs/<票号>/` 下两位序号开头的任务目录（`01-xxx`）。
 * 返回展示口径的相对路径；目录读不出来 → []，不让列表失败。
 */
export function taskProductDirs(ticketDir: string, ticketId: string): string[] {
	try {
		return readdirSync(ticketDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && /^\d{2}-/.test(entry.name))
			.map((entry) => `runs/${ticketId}/${entry.name}`)
			.sort();
	} catch {
		return [];
	}
}

/** 作废簿记：读不到就当没有作废单（与 /tickets 的兜底同口径）。 */
function canceledTicketIds(): Set<string> {
	try {
		return deadLetterStore().canceledTicketIds();
	} catch {
		return new Set<string>();
	}
}

/**
 * 枚举侧栏要显示的任务专线会话。limit 与 /agent/chats 的 chats 同参（默认 50），
 * 按最近活动倒序截断。读单失败只跳过该条，不让整张索引失败（与 listChats 同口径）。
 */
export async function listTaskChats(limit = 50): Promise<TaskChatEntry[]> {
	return (await listTaskChatDetails(limit)).map(taskChatEntryOf);
}

/** 旧 `tasks` 键的形状：把 P0 新增的详情字段剥掉，旧客户端读到的字段逐字节不变。 */
export function taskChatEntryOf(detail: TaskChatDetail): TaskChatEntry {
	const { firstText: _firstText, createdAt: _createdAt, ticketCreatedAt: _ticketCreatedAt, execution: _execution, ...entry } = detail;
	return entry;
}

/**
 * 票目录枚举（2026-12-15 档 2 / 方案 §2.7）：事实源从「主库有 task-<id> 会话」
 * 改为「票目录里存在票」。只读 `ticket.json`，不打开执行端库（host/pool sqlite）。
 */
function enumerateTickets(workRoot: string): Array<{ ticketId: string; ticket: Ticket; ticketDir: string }> {
	const seen = new Set<string>();
	const out: Array<{ ticketId: string; ticket: Ticket; ticketDir: string }> = [];
	for (const runsDir of ticketRunDirs(workRoot)) {
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(runsDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const ticketId = entry.name;
			if (seen.has(ticketId)) continue;
			const ticketDir = path.join(runsDir, ticketId);
			let ticket: Ticket;
			try {
				ticket = JSON.parse(readFileSync(path.join(ticketDir, "ticket.json"), "utf8")) as Ticket;
			} catch {
				continue; // 坏票 / 墓碑目录：跳过该条，不让整张索引失败
			}
			if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) continue;
			seen.add(ticketId);
			out.push({ ticketId, ticket, ticketDir });
		}
	}
	return out;
}

/**
 * 任务专线详情（2026-12-12 智能体目录统一 P0；2026-12-15 档 2 改票目录枚举）：
 * 在旧 tasks 行的字段上补票面活动与执行事实，供 `/agent/chats` 把任务会话并进 `chats[]`。
 *
 * 票存在即可见（pool / 旧 host 票没有主库会话也进侧栏）；lastAt / createdAt / firstText
 * 取票面时间戳与 prompt 首行，不再逐会话读 durable（避免列表 N×SQLite），也不打开
 * 执行端库。归档过滤仍走同一份 chat-meta。
 */
export async function listTaskChatDetails(limit = 50): Promise<TaskChatDetail[]> {
	if (!readLlmConfig()) return [];
	const archived = new Set(readChatMeta().archived);
	const canceled = canceledTicketIds();
	const externalByInternal = await externalChatIds();
	const workRoot = chancellorWorkRoot();

	const tickets = enumerateTickets(workRoot);
	// 根单判定：按票存在性（父单也在目录里 → 收进行内，不单列）。
	const ticketIds = new Set(tickets.map((item) => item.ticketId));

	const partnerNames = new Map<string, string | null>();
	const partnerNameOf = (partnerId: string): string | null => {
		if (!partnerNames.has(partnerId)) {
			try {
				partnerNames.set(partnerId, partnersStore().get(partnerId)?.name ?? null);
			} catch {
				partnerNames.set(partnerId, null);
			}
		}
		return partnerNames.get(partnerId) ?? null;
	};

	/** 宿主会话对外 id：origin 记的是宿主内部 id（数字串）居多，回执兜底；uuid 原样用。 */
	const hostExternalOf = (ticket: Ticket, ticketId: string): string | null => {
		let raw: string | number | null | undefined = ticket.originConversationId;
		if (raw === null || raw === undefined || raw === "") {
			try {
				raw = deadLetterStore().lookupByTicket(ticketId)?.conversationId ?? null;
			} catch {
				raw = null;
			}
		}
		if (raw === null || raw === undefined || raw === "") return null;
		const text = String(raw).trim();
		if (!text) return null;
		if (/^\d+$/.test(text)) return externalByInternal.get(Number(text)) ?? null;
		return text;
	};

	const entries: TaskChatDetail[] = [];
	for (const { ticketId, ticket, ticketDir } of tickets) {
		const externalId = `${TASK_CONVERSATION_PREFIX}${ticketId}`;
		if (archived.has(externalId)) continue;
		try {
			// 根单口径：有父单且父单也在票目录里 → 收进行内，不单列
			const parentTicketId = typeof ticket.parentTicketId === "string" ? ticket.parentTicketId : "";
			if (parentTicketId && ticketIds.has(parentTicketId)) continue;

			const hostExternal = hostExternalOf(ticket, ticketId);
			// 直派单特征（2026-12-08）：票的宿主就是这张单自己的任务专线。
			const direct = Boolean(hostExternal && hostExternal === externalId);
			const { dispatchedBy, isPartnerHost } = dispatchOwnerOf(hostExternal, direct);
			const projected = applyCancelProjection({ status: String(ticket.status) }, canceled.has(ticketId));
			const worker = ticketWorkerView(ticket);
			const ticketCreatedAt = isoMs(ticket.created_at);
			const heartbeatAt = isoMs(ticket.lastHeartbeat);
			const updatedAt = isoMs(ticket.updated_at);
			const lastAt = Math.max(updatedAt ?? 0, heartbeatAt ?? 0, ticketCreatedAt ?? 0);
			const title = taskChatTitle(ticket.prompt, ticket.title);
			entries.push({
				conversationId: externalId,
				ticketId,
				title,
				status: projected.status,
				canceled: projected.canceled,
				...(projected.originStatus ? { originStatus: projected.originStatus } : {}),
				lastAt,
				dispatchedBy,
				dispatchedByName: isPartnerHost ? partnerNameOf(dispatchedBy) : null,
				hostConversationId: hostExternal,
				...(worker ? { worker } : {}),
				// 票面活动（不再读 durable 条目）：firstText 用标题（ticket.title 或 prompt 首行），时间用票面时间戳。
				firstText: title,
				createdAt: ticketCreatedAt ?? lastAt,
				ticketCreatedAt,
				execution: {
					status: projected.status,
					error: trimmed(ticket.error),
					lastAction: trimmed(ticket.lastAction),
					lastHeartbeat: heartbeatAt,
					waitingOn: trimmed(ticket.waitingOn),
					groupId: trimmed(ticket.groupId),
					parentConversationId: hostExternal,
					productDirs: taskProductDirs(ticketDir, ticketId),
				},
			});
		} catch (error) {
			// 单张票读失败不该让整张索引失败（listChats 同款口径）
			console.warn(
				`[task-chats] 读取任务行 ${externalId} 失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	return entries.sort((a, b) => b.lastAt - a.lastAt).slice(0, Math.max(1, limit));
}
