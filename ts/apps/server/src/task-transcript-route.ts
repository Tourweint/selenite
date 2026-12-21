/**
 * 任务执行 transcript 的按票分发（2026-12-12 pool 读穿 Batch 2）。
 *
 * 一张票的多个 task 目录可能落在不同库：host 票在 `host.sqlite`、pool 票在
 * `pool-<n>.sqlite`、`host-main` 新票在主 Harness（`store:"main"`，执行会话就是
 * 展示会话）。展示端点只能读**整张票同一来源**的全量 transcript；一半 host 一半
 * pool、或夹着外部 CLI / 未知 store，就没有一份完整事实，整单回退旧镜像。
 *
 * 只读 `ticket.json` 与各任务目录的 `session.json`，不打开任何执行端库；原因码与
 * host / pool 两个定位器同口径，额外增加 `mixed_store` / `unknown_store`。
 */

import fs from "node:fs";
import path from "node:path";
import { sessionStoreHint } from "@lifediary/chancellor/employee/session-store";
import { findTicket } from "./ticket-locate.ts";

export interface LocatedTaskSession {
	store: "host" | "pool" | "main";
	conversationId: number;
	/** pool 票必填；host / main 没有。 */
	poolIndex?: number;
	/** 任务目录名（`01-task`）；只用于排序 / 日志，不含正文。 */
	dir: string;
}

export type TaskStoreRouteReason =
	| "no_ticket"
	| "no_task_session"
	| "partial_session"
	| "bad_session"
	/** 只有外部 CLI 的 `session_id` 形态：没有宿主 transcript。 */
	| "external_session"
	/** 显式写了不认识的 store：不猜。 */
	| "foreign_store"
	/** 旧票没有任何 store / runtime 标记：不猜成 host 或 pool。 */
	| "unknown_store"
	/** 显式 `store:"pool"` 但缺数字 `poolIndex`：无法定位槽位库。 */
	| "no_pool_index"
	/** 同一张票里既有 host 又有 pool（或夹着 main）：没有一份完整事实。 */
	| "mixed_store"
	/** 只有外部运行时（`session_id`）：无宿主执行 transcript，读主库合成记录。 */
	| "external_only";

export type TaskStoreRoute =
	| { ok: true; store: "main" | "host" | "pool"; sessions: LocatedTaskSession[] }
	/** 外部运行时：读主库 `task-<id>` 合成记录。 */
	| { ok: true; store: "external"; sessions: [] }
	/** 无 `session.json` 的极老票：回退读主库旧展示会话（只读兼容）。 */
	| { ok: true; store: "legacy_display"; sessions: [] }
	| { ok: false; reason: TaskStoreRouteReason };

interface SessionRecord {
	conversationId?: unknown;
	poolIndex?: unknown;
	store?: unknown;
	runtime?: unknown;
	session_id?: unknown;
}

function positiveInteger(value: unknown): number | null {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function nonNegativeInteger(value: unknown): number | null {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function externalSessionId(record: SessionRecord): boolean {
	return typeof record.session_id === "string" && record.session_id.trim() !== "";
}

/**
 * 按票号分类执行会话来源。
 *
 * 遇到外部 CLI / 未知 store / 缺字段时**整单回退**（不返回半份）：这些任务没有
 * 可读的宿主 transcript，混进一份投影会让任务页看起来「少了一段过程」。
 */
export function locateTaskSessions(workRoot: string, ticketId: string): TaskStoreRoute {
	const found = findTicket(workRoot, ticketId);
	if (!found) return { ok: false, reason: "no_ticket" };
	try {
		const ticketDir = found.store.ticketDir(ticketId);
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(ticketDir, { withFileTypes: true });
		} catch {
			return { ok: false, reason: "no_ticket" };
		}
		const dirs = entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();

		const hosts: LocatedTaskSession[] = [];
		const pools: LocatedTaskSession[] = [];
		const mains: LocatedTaskSession[] = [];
		const seenHost = new Set<number>();
		const seenPool = new Set<string>();
		let sawSession = false;
		let sawExternal = false;
		let sawNonExternalSession = false;

		const pushPool = (conversationId: number, poolIndex: number, dir: string): void => {
			const key = `${poolIndex}:${conversationId}`;
			if (seenPool.has(key)) return;
			seenPool.add(key);
			pools.push({ store: "pool", conversationId, poolIndex, dir });
		};

		for (const dir of dirs) {
			const taskDir = path.join(ticketDir, dir);
			const sessionFile = path.join(taskDir, "session.json");
			if (!fs.existsSync(sessionFile)) {
				// 任务目录已经建了（dispatch 先写 TASK.md），会话还没落 = 部分缺失。
				if (fs.existsSync(path.join(taskDir, "TASK.md"))) {
					return { ok: false, reason: "partial_session" };
				}
				continue;
			}
			sawSession = true;
			let record: SessionRecord;
			try {
				record = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as SessionRecord;
			} catch {
				return { ok: false, reason: "bad_session" };
			}
			if (record === null || typeof record !== "object" || Array.isArray(record)) {
				return { ok: false, reason: "bad_session" };
			}
			if (externalSessionId(record)) {
				sawExternal = true;
				continue;
			}
			sawNonExternalSession = true;
			const hint = sessionStoreHint(record);
			if (hint.kind === "foreign") return { ok: false, reason: "foreign_store" };

			if (hint.kind === "store" && hint.store === "main") {
				const conversationId = positiveInteger(record.conversationId);
				if (conversationId === null) return { ok: false, reason: "bad_session" };
				mains.push({ store: "main", conversationId, dir });
				continue;
			}

			if (hint.kind === "store" && hint.store === "host") {
				const conversationId = positiveInteger(record.conversationId);
				if (conversationId === null) return { ok: false, reason: "bad_session" };
				if (seenHost.has(conversationId)) continue;
				seenHost.add(conversationId);
				hosts.push({ store: "host", conversationId, dir });
				continue;
			}

			if (hint.kind === "store" && hint.store === "pool") {
				const conversationId = positiveInteger(record.conversationId);
				if (conversationId === null) return { ok: false, reason: "bad_session" };
				const poolIndex = nonNegativeInteger(record.poolIndex);
				if (poolIndex === null) return { ok: false, reason: "no_pool_index" };
				pushPool(conversationId, poolIndex, dir);
				continue;
			}

			// 旧票：真实旧 pool 票只有 `{conversationId, poolIndex}`。两者都有才认领；
			// 只有 conversationId 的裸旧票来源不明，不猜成 host / pool。
			const conversationId = positiveInteger(record.conversationId);
			const poolIndex = nonNegativeInteger(record.poolIndex);
			if (conversationId !== null && poolIndex !== null) {
				pushPool(conversationId, poolIndex, dir);
				continue;
			}
			if (conversationId !== null && poolIndex === null) {
				return { ok: false, reason: "unknown_store" };
			}
			return { ok: false, reason: "bad_session" };
		}

		if (sawExternal && sawNonExternalSession) return { ok: false, reason: "mixed_store" };
		const stores = (hosts.length > 0 ? 1 : 0) + (pools.length > 0 ? 1 : 0) + (mains.length > 0 ? 1 : 0);
		if (stores > 1) return { ok: false, reason: "mixed_store" };
		if (sawExternal) return { ok: true, store: "external", sessions: [] };
		if (mains.length > 0) return { ok: true, store: "main", sessions: mains };
		if (hosts.length > 0) return { ok: true, store: "host", sessions: hosts };
		if (pools.length > 0) return { ok: true, store: "pool", sessions: pools };
		if (!sawSession && dirs.length > 0) {
			// 极老票：没有 `session.json`，主库可能仍留着旧 `task-<id>` 展示会话。
			return { ok: true, store: "legacy_display", sessions: [] };
		}
		return { ok: false, reason: "no_task_session" };
	} finally {
		found.store.close();
	}
}
