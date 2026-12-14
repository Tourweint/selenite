/**
 * 任务单定位（2026-12-11 从 delegation-mount.ts 的 findTicket / readTicket 提出）。
 *
 * 提出原因：任务会话删除端口（task-chat-delete-port.ts）也要按票号找 ticket.json
 * 与它所在的 runs 目录；路由模块不该成为唯一入口。函数正文原文搬运，行为不变。
 */

import fs from "node:fs";
import path from "node:path";
import { listManagers } from "@lifediary/chancellor/manager/registry";
import { Store } from "@lifediary/chancellor/store";
import type { Ticket } from "@lifediary/chancellor/types";

export interface TicketLocation {
	ticket: Ticket;
	store: Store;
	domain: string | null;
}

/**
 * 派活工作根（`CHANCELLOR_WORK_ROOT`，缺省 `cwd/runs`）。
 *
 * 2026-12-12 B3b 从 `delegation-delegation-kickoff.ts` 下沉到这里：
 * `task-execution-route.ts` 与 `task-conversation.ts` 都要按根定位票目录，
 * 而 kickoff 反向 import task-conversation，直接引用会成环。函数正文不变。
 */
export function chancellorWorkRoot(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.CHANCELLOR_WORK_ROOT?.trim();
	return path.resolve(configured || path.join(process.cwd(), "runs"));
}

/** 单可能落在的目录：顶层 workRoot + 各领域 `managers/<domain>/runs`。 */
export function ticketRunDirs(workRoot: string): string[] {
	const dirs = [workRoot];
	for (const entry of listManagers(workRoot)) {
		const runsDir = entry.meta?.runs_dir;
		if (runsDir) dirs.push(runsDir);
	}
	return dirs;
}

export function findTicket(workRoot: string, ticketId: string): TicketLocation | null {
	const safeId = ticketId.trim();
	if (!safeId || safeId.includes("/") || safeId.includes("\\") || safeId.includes("..")) {
		return null;
	}
	const direct = readTicket(workRoot, safeId);
	if (direct) return { ticket: direct.ticket, store: direct.store, domain: null };
	for (const entry of listManagers(workRoot)) {
		const runsDir = entry.meta?.runs_dir;
		if (!runsDir) continue;
		const found = readTicket(runsDir, safeId);
		if (found) return { ticket: found.ticket, store: found.store, domain: entry.domain };
	}
	return null;
}

export function readTicket(
	runsDir: string,
	ticketId: string,
): { ticket: Ticket; store: Store } | null {
	const file = path.join(runsDir, ticketId, "ticket.json");
	if (!fs.existsSync(file)) return null;
	try {
		const ticket = JSON.parse(fs.readFileSync(file, "utf8")) as Ticket;
		return { ticket, store: new Store(runsDir) };
	} catch {
		return null;
	}
}
