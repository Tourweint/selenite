/**
 * 任务会话删除端口（2026-12-11 任务会话可删除，方案 B）。
 *
 * `durable-delete-plan-chat-deletion.ts` 在 agent 包，票据目录 / sqlite / 回执库
 * 都在 server 侧；这里只留一个窄端口，由装配层（index.ts）注入真实实现。
 * 端口未注入时任务会话保持原 kind 拒绝——安全默认，绝不半删。
 */

/** 票据对删除闸门的可见状态。`terminal` 只表示可以删，不表示业务成功。 */
export type TaskTicketDeleteState = "missing" | "terminal" | "active" | "unknown";

/** 票据移除句柄：`commit` / `rollback` 只调用一次。 */
export interface TaskTicketRemoval {
	/** 会话已删：清票据行、目录、回执与进程内缓存（实现方内部 best-effort）。 */
	commit(): void;
	/** 会话没删成：把已隐藏的票据原样恢复。 */
	rollback(): void;
}

export interface TaskChatDeletePort {
	ticketState(ticketId: string): TaskTicketDeleteState;
	/** 先把票据从列表 / 查找里隐藏；票本来就不在时返回只清缓存的句柄。失败应 throw。 */
	beginTicketRemoval(ticketId: string): TaskTicketRemoval | null;
}

let port: TaskChatDeletePort | null = null;

export function setTaskChatDeletePort(next: TaskChatDeletePort | null): void {
	port = next;
}

export function getTaskChatDeletePort(): TaskChatDeletePort | null {
	return port;
}
