/**
 * 任务专线会话索引（2026-11-15 侧栏对话按创建者分组）。
 *
 * 方案：docs/设计方案/2026-11-15-侧栏对话按创建者分组.md。
 * `GET /agent/chats` 增量下发 `tasks` 键，把派活产生的 `task-<票号>` 专线会话
 * 带上"谁派的"（宿主会话 → 执事 / 总管）交给侧栏分文件夹。行粒度 = 每张根单
 * 一条任务专线（与任务中心"父单顶一行、子单收在行内"同口径）。
 *
 * 事实源口径：
 * - **会话存在性**以 durable `Chats.byExternal` 的 `task-` 键为准——
 *   `TASK_AS_CONVERSATION` 关闭或 8g 前的旧单天然不出现，不用前端猜；
 * - **活动时间**走 `readConversationActivity`（user / assistant 都算），不是 `readChatStats`
 *   ——专线里的进度 / 汇报是系统写的 assistant，主人未必发过话；只数 user 会把整条
 *   专线判成空壳跳过（2026-11-30 修：执事派出的单侧栏一条都不显示）；
 * - 归档排除与 listChats 同一份 chat-meta；
 * - 票在盘上找不到的孤儿会话跳过（终态单闲置后由自动归档收走，口径一致）；
 * - 标题用 ticket.prompt 首行（ticket.json intake 落盘），不用宿主对话标题——
 *   总管名下所有单的宿主都是同一条总管主会话，用宿主标题全是重名。
 *
 * 回滚：`SIDEBAR_TASK_GROUPS` 2026-11-21 退役，`tasks` 键恒下发；2026-12-12 P0 起为
 * 过渡期保留（旧前端还在读），P0b 前端切到 `chats[]` 后删除。
 */

import { readdirSync } from "node:fs";
import type { Ticket } from "@lifediary/chancellor/types";
import { externalChatIds } from "@lifediary/agent/agent/session.ts";
import { getHarness } from "@lifediary/agent/agent/lifecycle.ts";
import { readChatMeta } from "@lifediary/agent/agent/session-meta.ts";
import { PARTNER_CONVERSATION_PREFIX, readConversationActivity } from "@lifediary/agent/agent/session-index.ts";
import { Chats, CTX, TASK_CONVERSATION_PREFIX } from "@lifediary/agent/agent/shared.ts";
import { findTicket } from "./delegation-mount.ts";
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
 * 任务专线详情（2026-12-12 智能体目录统一 P0）：在旧 tasks 行的字段上补会话活动
 * 与票面执行事实，供 `/agent/chats` 把任务会话并进 `chats[]`。
 */
export async function listTaskChatDetails(limit = 50): Promise<TaskChatDetail[]> {
	if (!readLlmConfig()) return [];
	const harness = await getHarness();
	const chats = await harness.snapshot(Chats, CTX);
	const byExternal = chats?.byExternal ?? {};
	const archived = new Set(readChatMeta().archived);

	const canceled = canceledTicketIds();
	const externalByInternal = await externalChatIds();
	const workRoot = chancellorWorkRoot();

	// 先扫一遍拿到全部存在的任务专线键，根单判定要用（父单没有专线时孤儿子单顶一行）
	const taskInternalIds = new Map<number, string>();
	for (const [externalId, internalId] of Object.entries(byExternal)) {
		if (!externalId.startsWith(TASK_CONVERSATION_PREFIX)) continue;
		if (archived.has(externalId)) continue;
		const id = Number(internalId);
		if (Number.isFinite(id)) taskInternalIds.set(id, externalId);
	}
	const ticketIdsWithChat = new Set(
		[...taskInternalIds.values()].map((externalId) =>
			externalId.slice(TASK_CONVERSATION_PREFIX.length),
		),
	);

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
	for (const [internalId, externalId] of taskInternalIds) {
		const ticketId = externalId.slice(TASK_CONVERSATION_PREFIX.length);
		if (!ticketId) continue;
		try {
			const activity = await readConversationActivity(harness, internalId);
			if (!activity) continue;
			const found = findTicket(workRoot, ticketId);
			const ticket = found?.ticket;
			// 孤儿会话（票已被清掉）：侧栏不露头，终态后由自动归档收走
			if (!ticket || !found) continue;
			// 根单口径：有父单且父单自己也有任务专线 → 收进行内，不单列
			const parentTicketId = typeof ticket.parentTicketId === "string" ? ticket.parentTicketId : "";
			if (parentTicketId && ticketIdsWithChat.has(parentTicketId)) continue;

			const hostExternal = hostExternalOf(ticket, ticketId);
			// 直派单特征（2026-12-08）：票的宿主就是这张单自己的任务专线。
			const direct = Boolean(hostExternal && hostExternal === externalId);
			const { dispatchedBy, isPartnerHost } = dispatchOwnerOf(hostExternal, direct);
			const projected = applyCancelProjection({ status: String(ticket.status) }, canceled.has(ticketId));
			const worker = ticketWorkerView(ticket);
			entries.push({
				conversationId: externalId,
				ticketId,
				title: taskChatTitle(ticket.prompt),
				status: projected.status,
				canceled: projected.canceled,
				...(projected.originStatus ? { originStatus: projected.originStatus } : {}),
				lastAt: activity.lastAt,
				dispatchedBy,
				dispatchedByName: isPartnerHost ? partnerNameOf(dispatchedBy) : null,
				hostConversationId: hostExternal,
				...(worker ? { worker } : {}),
				firstText: activity.firstText,
				createdAt: activity.createdAt,
				ticketCreatedAt: isoMs(ticket.created_at),
				execution: {
					status: projected.status,
					error: trimmed(ticket.error),
					lastAction: trimmed(ticket.lastAction),
					lastHeartbeat: isoMs(ticket.lastHeartbeat),
					waitingOn: trimmed(ticket.waitingOn),
					groupId: trimmed(ticket.groupId),
					parentConversationId: hostExternal,
					productDirs: taskProductDirs(found.store.ticketDir(ticketId), ticketId),
				},
			});
		} catch (error) {
			// 单个会话读失败不该让整张索引失败（listChats 同款口径）
			console.warn(
				`[task-chats] 读取任务会话 ${externalId} 失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	// 盘上管得着的目录也要兜住"票存在但没有任务专线"的缺口吗？不用：
	// 本索引的事实源是"会话存在"，票存在而会话不存在的单（8g 前 / 开关关过）不进侧栏。
	return entries.sort((a, b) => b.lastAt - a.lastAt).slice(0, Math.max(1, limit));
}
