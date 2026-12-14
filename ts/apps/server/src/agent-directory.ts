/**
 * 智能体目录行（2026-12-12 智能体目录统一 P0，纯函数）。
 *
 * `/api/v1/agent/chats` 的 `chats[]` 是唯一列表数据源：普通会话 + 任务专线会话
 * （`task-<票号>`）归一化成一个数组，任务行带 `execution` 执行投影。过渡期仍下发
 * 旧 `tasks` 键（P0b 前端切换后删）；本模块只做形状归一，不读库、不读盘，单测直接测。
 *
 * 分层：这里不 import chancellor / 票据存储，任务行的票据事实由
 * `task-chat-index.ts`（server 层）算好传来；`execution.runState` 复用
 * `delegation-jobs.ts` 的唯一映射 `runStateOf`。
 */

import type { ChatIndexEntry } from "@lifediary/agent/agent/session-meta.ts";
import { runStateOf, type SessionRunState } from "./delegation-jobs.ts";
import type { TaskChatDetail } from "./task-chat-index.ts";

/** 列表行的执行投影；无执行记录的会话为 null（纯增量，手机旧版忽略即可）。 */
export interface AgentExecutionView {
	ticketId: string;
	/** 列表行唯一状态口径；票面九态只放 status 供详情用 */
	runState: SessionRunState;
	/** 票面状态（作废投影后） */
	status: string;
	executor: { kind: string; label: string } | null;
	model: string | null;
	lastAction: string | null;
	lastHeartbeat: number | null;
	waitingOn: string | null;
	error: string | null;
	groupId: string | null;
	/** 发起这张单的宿主会话（票面 originConversationId），不是父票 */
	parentConversationId: string | null;
	productDirs: string[];
	/** 派发者（2026-12-12 侧栏按派发人分组）：`chief` / 执事 uuid / `direct` */
	dispatchedBy: string | null;
	/** 执事显示名；chief / direct / 解析不到 → null */
	dispatchedByName: string | null;
}

export interface AgentDirectoryChat extends ChatIndexEntry {
	execution: AgentExecutionView | null;
}

/**
 * 统一目录回滚开关：`AGENT_DIRECTORY_V2=false` / `0` / `off`
 * → `chats[]` 回到旧过滤（不含任务行），`tasks` 键照旧；前端走旧路径。
 */
export function agentDirectoryV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.AGENT_DIRECTORY_V2?.trim().toLowerCase();
	return !(raw === "false" || raw === "0" || raw === "off");
}

/** 任务专线 → 目录行。活动时间以任务条目的 readConversationActivity 为准，不因无 user 轮次丢掉。 */
export function taskChatRowOf(entry: TaskChatDetail): AgentDirectoryChat {
	return {
		conversationId: entry.conversationId,
		// 任务会话的首条活动可能只有系统写的 assistant；没有时间戳时退回票面创建时间 / 最后活动。
		createdAt: entry.createdAt || entry.ticketCreatedAt || entry.lastAt,
		lastAt: entry.lastAt,
		firstText: entry.firstText || entry.title,
		// 任务行的活动不按用户轮次计；占位 1，避免客户端把任务会话当 0 轮空壳隐藏。
		turns: 1,
		title: entry.title,
		chatKind: "task",
		execution: {
			ticketId: entry.ticketId,
			runState: runStateOf(entry.execution.status),
			status: entry.execution.status,
			executor: entry.worker ? { kind: entry.worker.kind, label: entry.worker.label } : null,
			model: entry.worker?.model ?? null,
			lastAction: entry.execution.lastAction,
			lastHeartbeat: entry.execution.lastHeartbeat,
			waitingOn: entry.execution.waitingOn,
			error: entry.execution.error,
			groupId: entry.execution.groupId,
			parentConversationId: entry.execution.parentConversationId,
			productDirs: entry.execution.productDirs,
			dispatchedBy: entry.dispatchedBy ?? null,
			dispatchedByName: entry.dispatchedByName ?? null,
		},
	};
}

/**
 * 合并普通会话与任务会话。同一 conversationId 以任务行为准（普通更新），
 * 统一按 lastAt 倒序，再按 `limit` 截断——两路各自已截断，合并后可能到 2×limit。
 */
export function buildAgentDirectoryChats(
	chats: readonly ChatIndexEntry[],
	tasks: readonly TaskChatDetail[],
	limit?: number,
): AgentDirectoryChat[] {
	const byId = new Map<string, AgentDirectoryChat>();
	for (const chat of chats) byId.set(chat.conversationId, { ...chat, execution: null });
	for (const task of tasks) byId.set(task.conversationId, taskChatRowOf(task));
	const rows = [...byId.values()].sort((a, b) => b.lastAt - a.lastAt);
	return limit && limit > 0 ? rows.slice(0, limit) : rows;
}
