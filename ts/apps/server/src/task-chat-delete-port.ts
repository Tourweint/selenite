/**
 * 任务会话删除端口的真实实现（2026-12-11 任务会话可删除，方案 B）。
 *
 * agent 侧的删除流程只负责「会话子树」；票据目录 / chancellor 索引 / 派单回执
 * 都在 server，由本模块装配进端口：
 *   1. beginTicketRemoval：把 runs/<ticketId>/ rename 成墓碑（listTickets / findTicket
 *      立即看不到），会话没删成时 rollback 原样恢复；票本来就不在时只返回句柄；
 *   2. commit：删 tickets/tasks 行与墓碑目录、清三张 delegation 表。
 *      会话已删，后两步 best-effort：失败只 warn，不回滚（否则会留下指向已删会话的票）。
 * 2026-12-15 档 4：任务展示镜像 / 会话缓存已删，不再有进程内缓存需要清。
 */

import fs from "node:fs";
import path from "node:path";
import { setTaskChatDeletePort } from "@lifediary/agent/agent/task-chat-delete-port.ts";
import { chatHardDeletePurgeEnabled } from "@lifediary/agent/agent/durable-delete-delete-subtree-rows.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { deadLetterStore } from "./delegation-jobs.ts";
import { deleteTaskWorkLog } from "./task-bill.ts";
import { findTicket, ticketRunDirs } from "./ticket-locate.ts";

/**
 * 可删的票面状态（2026-12-11 口径）：只要 done / failed / aborted。
 * 不沿用 TERMINAL_TICKET_STATUS：那里含 needs_you / idle（留快照续跑的口径），
 * 这两种单还可能继续，删了会留下还会写消息的孤儿会话。作废位另行判定。
 */
const DELETE_SAFE_TICKET_STATUSES = new Set(["done", "failed", "aborted"]);

function safeTicketId(ticketId: string): string | null {
	const id = ticketId.trim();
	if (!id || id.includes("/") || id.includes("\\") || id.includes("..")) return null;
	return id;
}

function warn(message: string, error: unknown): void {
	console.warn(
		`[task-chat-delete] ${message}: ${error instanceof Error ? error.message.slice(0, 120) : String(error)}`,
	);
}

/** 任务工作日志清理（2026-12-21）：回滚开关关时不碰；失败只 warn 错误码，不记路径。 */
function purgeTaskWork(ticketId: string): void {
	if (!chatHardDeletePurgeEnabled()) return;
	try {
		deleteTaskWorkLog(ticketId);
	} catch (error) {
		const code =
			(error as { code?: unknown } | null)?.code ??
			(error instanceof Error ? error.name : "unknown");
		console.warn(`[task-chat-delete] 任务工作日志清理失败：code=${String(code).slice(0, 40)}`);
	}
}

export function installTaskChatDeletePort(): void {
	setTaskChatDeletePort({
		ticketState(ticketId) {
			const id = safeTicketId(ticketId);
			if (!id) return "unknown";
			const workRoot = chancellorWorkRoot();
			const found = findTicket(workRoot, id);
			if (!found) {
				// findTicket 把「文件在但 JSON 坏」也吞成 null：再按目录探一次，
				// 坏票按 unknown 拒绝，不能当成「票不存在」放行。
				for (const dir of ticketRunDirs(workRoot)) {
					if (fs.existsSync(path.join(dir, id, "ticket.json"))) return "unknown";
				}
				return "missing";
			}
			try {
				let canceled = false;
				try {
					canceled = deadLetterStore().isCanceled(id);
				} catch {
					// 簿记库读不到不影响票面判定：按未作废走
				}
				if (canceled) return "terminal";
				return DELETE_SAFE_TICKET_STATUSES.has(String(found.ticket.status ?? ""))
					? "terminal"
					: "active";
			} finally {
				found.store.close();
			}
		},

		beginTicketRemoval(ticketId) {
			const id = safeTicketId(ticketId);
			if (!id) return null;
			const found = findTicket(chancellorWorkRoot(), id);
			if (!found) {
				// 僵尸会话（票已不在）：没有目录 / 索引可清；旁路 task-work 日志仍按开关清。
				return {
					commit() {
						purgeTaskWork(id);
					},
					rollback() {
						/* 没有隐藏任何东西，无需恢复 */
					},
				};
			}

			const origin = found.store.ticketDir(id);
			const tombstone = path.join(
				path.dirname(origin),
				`${id}.deleted-${Date.now()}-${process.pid}`,
			);
			fs.renameSync(origin, tombstone);
			let settled = false;
			return {
				commit() {
					if (settled) return;
					settled = true;
					try {
						found.store.deleteTicket(id, tombstone);
					} catch (error) {
						warn("票据索引 / 目录清理失败（票已从列表隐藏）", error);
					} finally {
						found.store.close();
					}
					try {
						deadLetterStore().purgeTicket(id);
					} catch (error) {
						warn("派单回执清理失败", error);
					}
					purgeTaskWork(id);
				},
				rollback() {
					if (settled) return;
					settled = true;
					try {
						fs.renameSync(tombstone, origin);
					} catch (error) {
						warn("票据恢复失败（会话未删除）", error);
					} finally {
						found.store.close();
					}
				},
			};
		},
	});
}
