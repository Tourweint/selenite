/**
 * 定时任务专用会话（2026-12-14，方案 docs/设计方案/2026-12-13-定时任务落点专用会话与历史合并.md §4）。
 *
 * 一个定时任务只落一条会话：
 *   1. 任务自己的 `conversationId` 可用 → 就用它；
 *   2. canonical / `task-` / 群 / 已删除 → 视为不可用；
 *   3. 不可用 → 按需建一条只属于这个 `reminderId` 的会话，并把它写进下一次 durable 任务行。
 *
 * 这里只做“解析 / 建会话 / 标题 / 开关”，不碰任务行绑定（那在 reminder.deliver 里）；
 * 存储操作全部走 `ScheduledLandingOps`，单测用内存假实现，不碰真实 `.data/`。
 * 归档不算不可用：自动归档老任务会话后，下一轮仍应在原会话跑，而不是每周新建。
 */

import { createHash } from "node:crypto";
import { CHIEF_PARTNER_ID } from "./partner-contract.ts";
import { partnersStore } from "./partner-rows.ts";
import { parsePartnerExternalId } from "./partner-session-role.ts";
import {
	alignPartnerSideSession,
	partnerSideExternalId,
} from "./partner-runtime-run-partner-turn.ts";
import { externalChatIds, openChat, openOrCreateChat, renameChat } from "./agent/session.ts";
import { CTX, TASK_CONVERSATION_PREFIX, type ResolvedChat } from "./agent/shared.ts";

/** 总管任务会话的外部 id 前缀；刻意不碰 `task-` / `partner-` / `oa-` 这些有语义的前缀。 */
export const SCHEDULED_CHIEF_PREFIX = "sched-chief-";
/** 任务标题前缀。 */
export const SCHEDULED_TASK_TITLE_PREFIX = "定时任务：";

/** 一行“任务标题”的截断规则（与服务端复算同一段；见 settings-reminders.js 的 taskTitleOf）。 */
const TASK_TITLE_LIMIT = 40;
const TASK_TITLE_BREAK = /[，,。；;！!？?、（）()【】「」『』《》\[\]]/;

/**
 * 回滚开关（2026-12-14）：默认开。
 * `false` / `0` / `off` = 逐字回到旧链路（resolvePartnerId + canonical + persistent），
 * 执行侧不建会话、deliver 不把下一次任务行绑到新会话。
 */
export function scheduledTaskSessionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.SCHEDULED_TASK_SESSION ?? "").trim().toLowerCase();
	return !(raw === "false" || raw === "0" || raw === "off");
}

/**
 * 会话能不能当定时任务落点（纯判定，§4.2）。
 * - `task-` 是派活展示专线（会摘工具/人格），不能跑任务；
 * - canonical / 群是共享或多人会话，不满足“一个任务一条会话”；
 * - 普通 chief / worker、partner side 都可用；
 * - 归档不在这里判死（归档只是 UI 状态）。
 */
export function isUsableLandingExternalId(externalId: string | null | undefined): boolean {
	if (!externalId) return false;
	if (externalId.startsWith(TASK_CONVERSATION_PREFIX)) return false;
	const parsed = parsePartnerExternalId(externalId);
	if (parsed?.role === "canonical") return false;
	if (parsed?.role === "group") return false;
	return true;
}

/** 任务会话的确定性外部 id：同一 `reminderId` 永远得到同一个 id（§4.4）。 */
export function scheduledTaskExternalId(owner: string, reminderId: string): string {
	if (owner === CHIEF_PARTNER_ID) return `${SCHEDULED_CHIEF_PREFIX}${reminderId}`;
	const token = createHash("sha256").update(reminderId).digest("hex").slice(0, 8);
	return partnerSideExternalId(owner, token);
}

/** 任务名：长任务取第一行第一个分句符号之前；短任务整行（与前端 taskTitleOf 同规则）。 */
export function scheduledTaskName(text: string | null | undefined): string {
	const line =
		String(text ?? "")
			.split(/\r?\n/)
			.map((value) => value.trim())
			.find(Boolean) ?? "";
	if (!line) return "未命名";
	if (line.length > TASK_TITLE_LIMIT) {
		const cut = line.search(TASK_TITLE_BREAK);
		const before = cut > 0 ? line.slice(0, cut).trim() : "";
		if (before && !/^\d+$/.test(before)) return before.slice(0, TASK_TITLE_LIMIT);
	}
	return line.slice(0, TASK_TITLE_LIMIT) || "未命名";
}

export function scheduledTaskTitle(text: string | null | undefined): string {
	return `${SCHEDULED_TASK_TITLE_PREFIX}${scheduledTaskName(text)}`;
}

export interface ScheduledLandingTask {
	/** 任务自己的 owner 会话（durable ReminderTask.conversationId，内部自增 id） */
	conversationId: number;
	/** 人格/模型归属（不再决定落点）；缺省按会话链接或总管 */
	partnerId?: string | null;
	/** 稳定任务 id；用于派生确定性会话 id */
	reminderId?: string | null;
	/** 任务正文，用来生成会话标题 */
	text?: string | null;
}

export interface ScheduledLandingResult {
	chat: ResolvedChat;
	source: "task-conversation" | "created";
}

/** 进程内并发去重：deliver 与 run_now 同时首跑时，同一外部 id 只开一次。 */
const sessionOpenings = new Map<string, Promise<ResolvedChat>>();

async function openOrCreateOnce(
	ops: ScheduledLandingOps,
	externalId: string,
): Promise<ResolvedChat> {
	const inflight = sessionOpenings.get(externalId);
	if (inflight) return inflight;
	const opening = ops.createOrOpen(externalId).finally(() => {
		sessionOpenings.delete(externalId);
	});
	sessionOpenings.set(externalId, opening);
	return opening;
}

export interface ScheduledLandingOps {
	/** 按内部 id 打开会话；不存在/已删除返回 null。 */
	openByInternal(internalId: number): Promise<ResolvedChat | null>;
	/** 按外部 id 打开已有会话；不存在返回 null（不创建）。 */
	openByExternal(externalId: string): Promise<ResolvedChat | null>;
	/** 按外部 id 创建或打开（幂等）。 */
	createOrOpen(externalId: string): Promise<ResolvedChat>;
	/** 会话链接表：内部会话 id → 执事 id。 */
	partnerIdOfSession(internalId: number): string | null;
	/** side 链接：同外部 id 是否已经登记给这个执事。 */
	findSideLink(owner: string, routeKey: string): { sessionId: number } | null;
	/** 登记 side 链接。 */
	linkSide(owner: string, routeKey: string, sessionId: number): void;
	/** 建好后对齐人格/工作目录/模型，并写标题。失败不阻断返回会话。 */
	prepare(chat: ResolvedChat, owner: string, originInternalId: number | null, title: string): Promise<void>;
}

/**
 * 落点解析（§4.3）：
 *   任务自己的会话可用 → 用它；否则按 need 建一条并返回 `source:"created"`。
 * `owner` 只影响新会话的人格/模型归属；已有会话不会因为 `partnerId` 被改写。
 */
export async function resolveLanding(
	task: ScheduledLandingTask,
	ops: ScheduledLandingOps,
): Promise<ScheduledLandingResult | null> {
	const own = await ops.openByInternal(task.conversationId);
	if (own && isUsableLandingExternalId(own.externalId)) {
		return { chat: own, source: "task-conversation" };
	}
	const reminderId = String(task.reminderId ?? "").trim();
	if (!reminderId) {
		console.warn("[scheduled-landing] 任务没有 reminderId，无法派生专用会话；回退当前会话");
		return null;
	}
	const owner =
		String(task.partnerId ?? "").trim() ||
		ops.partnerIdOfSession(task.conversationId) ||
		CHIEF_PARTNER_ID;
	try {
		const chat = await ensureScheduledTaskSessionWith(ops, owner, reminderId, {
			originInternalId: task.conversationId,
			text: task.text ?? "",
		});
		if (!chat || !isUsableLandingExternalId(chat.externalId)) return null;
		return { chat, source: "created" };
	} catch (error) {
		console.warn(
			`[scheduled-landing] 建任务会话失败（回退旧链路）: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return null;
	}
}

/**
 * 按需建会话（§4.4）：同一 `(owner, reminderId)` 幂等返回同一条。
 * routeKey 冲突（同外部 id 已登记到别的内部会话）不覆盖、不猜，返回 null 让调用方回退旧链路。
 */
export async function ensureScheduledTaskSessionWith(
	ops: ScheduledLandingOps,
	owner: string,
	reminderId: string,
	options: { originInternalId?: number | null; text?: string | null } = {},
): Promise<ResolvedChat | null> {
	const cleanReminderId = reminderId.trim();
	if (!cleanReminderId || cleanReminderId.includes("/")) {
		console.warn("[scheduled-landing] reminderId 不可用于外部 id");
		return null;
	}
	const externalId = scheduledTaskExternalId(owner, cleanReminderId);
	const originInternalId = options.originInternalId ?? null;
	const title = scheduledTaskTitle(options.text);

	let chat = await ops.openByExternal(externalId);
	if (owner !== CHIEF_PARTNER_ID) {
		const existingLink = ops.findSideLink(owner, externalId);
		if (existingLink && existingLink.sessionId > 0) {
			if (chat && chat.internalId !== existingLink.sessionId) {
				console.warn(
					`[scheduled-landing] 外部 id ${externalId} 的链接指向 ${existingLink.sessionId}，实际会话是 ${chat.internalId}；拒绝复用`,
				);
				return null;
			}
			if (!chat) chat = await ops.openByInternal(existingLink.sessionId);
			if (!chat || chat.externalId !== externalId) {
				console.warn(
					`[scheduled-landing] 外部 id ${externalId} 的链接会话已不存在或外部 id 不一致；拒绝复用`,
				);
				return null;
			}
		}
	}

	if (!chat) chat = await openOrCreateOnce(ops, externalId);

	if (owner !== CHIEF_PARTNER_ID) {
		const currentLink = ops.findSideLink(owner, externalId);
		if (!currentLink) {
			ops.linkSide(owner, externalId, chat.internalId);
		}
		const verified = ops.findSideLink(owner, externalId);
		if (!verified || verified.sessionId !== chat.internalId) {
			console.warn(
				`[scheduled-landing] 外部 id ${externalId} 登记冲突（期望 ${chat.internalId}，实际 ${verified?.sessionId ?? "无"}）；拒绝复用`,
			);
			return null;
		}
	}

	try {
		await ops.prepare(chat, owner, originInternalId, title);
	} catch (error) {
		// 人格/模型/标题都是尽力而为：配不上不该让任务跑不起来。
		console.warn(
			`[scheduled-landing] 任务会话准备失败（这一轮仍用这条会话）: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
	return chat;
}

/** 生产实现：把存储 / 执事 / 会话操作接到真实实现上。 */
export function defaultScheduledLandingOps(): ScheduledLandingOps {
	const openByExternal = async (externalId: string): Promise<ResolvedChat | null> => {
		try {
			return await openChat(externalId);
		} catch {
			return null;
		}
	};
	const openByInternal = async (internalId: number): Promise<ResolvedChat | null> => {
		try {
			const externalByInternal = await externalChatIds();
			const externalId = externalByInternal.get(internalId);
			if (!externalId) return null;
			return await openByExternal(externalId);
		} catch {
			return null;
		}
	};
	return {
		openByInternal,
		openByExternal,
		async createOrOpen(externalId: string) {
			return openOrCreateChat(externalId);
		},
		partnerIdOfSession(internalId: number) {
			try {
				return partnersStore().partnerIdOfSession(internalId);
			} catch {
				return null;
			}
		},
		findSideLink(owner: string, routeKey: string) {
			try {
				return partnersStore().findSessionLink(owner, "side", routeKey);
			} catch {
				return null;
			}
		},
		linkSide(owner: string, routeKey: string, sessionId: number) {
			try {
				partnersStore().linkSession({ partnerId: owner, role: "side", routeKey, sessionId });
			} catch (error) {
				console.warn(
					`[scheduled-landing] 登记 side 会话失败: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		},
		async prepare(
			chat: ResolvedChat,
			owner: string,
			originInternalId: number | null,
			title: string,
		) {
			try {
				await alignPartnerSideSession(chat, owner);
			} catch (error) {
				console.warn(
					`[scheduled-landing] 人格对齐失败: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (originInternalId !== null) {
				try {
					const origin = await openByInternal(originInternalId);
					if (origin) {
						const agent = await origin.conversation.agent(CTX).catch(() => null);
						const patch: Record<string, unknown> = {};
						if (agent?.model) patch.model = agent.model;
						if (agent?.cwd) patch.cwd = agent.cwd;
						if (Object.keys(patch).length > 0) {
							await chat.conversation.configure(patch, CTX);
						}
					}
				} catch (error) {
					console.warn(
						`[scheduled-landing] 复制原会话模型/目录失败: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			try {
				renameChat(chat.externalId, title);
			} catch (error) {
				console.warn(
					`[scheduled-landing] 写任务会话标题失败: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		},
	};
}

/** 生产入口：解析落点（内部 id 不对外）。 */
export async function resolveScheduledLanding(
	task: ScheduledLandingTask,
): Promise<ScheduledLandingResult | null> {
	return resolveLanding(task, defaultScheduledLandingOps());
}

/** 生产入口：按需建任务会话（幂等）。 */
export async function ensureScheduledTaskSession(
	owner: string,
	reminderId: string,
	options: { originInternalId?: number | null; text?: string | null } = {},
): Promise<ResolvedChat | null> {
	return ensureScheduledTaskSessionWith(
		defaultScheduledLandingOps(),
		owner,
		reminderId,
		options,
	);
}
