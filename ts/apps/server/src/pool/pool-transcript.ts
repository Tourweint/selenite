/**
 * pool 执行会话的只读定位 / 读取（2026-12-12 pool 读穿 Batch 1）。
 *
 * pool 进程仍写自己的 `pool-<n>.sqlite`（`pool-main.ts:57`），本模块只按票目录里的
 * `session.json` 找到会话号与槽位，**只读**打开对应库，把 durable entries 折成
 * 展示 transcript。不迁移、不写库、不改 pool 执行路径。
 *
 * 认领规则（与 host 投影同一套 store 标记）：
 * - `store:"pool"` / `runtime:"pool"`：认领（必须同时有数字 `conversationId` 与 `poolIndex`）；
 * - 无 `store` / `runtime` 的旧票：只有同时有数字 `conversationId` + 数字 `poolIndex` 才认领
 *   （真实旧 pool 票就是 `{conversationId, poolIndex}`）；缺 `poolIndex` 的 legacy 不猜；
 * - `session_id` 形态（外部 CLI）、未知 `store`、host / main 一律不认领；
 * - 有 `TASK.md` 但缺 `session.json` → 整单 `partial_session`，不返回半份。
 *
 * 读取失败一律返回原因码、不抛：库缺失 / 库版本不兼容 / 会话缺失 / 读失败。
 * 每个库只读打开一次，读该槽位下的多个 conversation。
 */

import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
	Harness,
	createRegistry,
	type ConversationId,
	type EntryRecord,
	type Storage,
} from "@earendil-works/pi-durable";
import {
	foldTranscriptEntries,
	findLatestWritePlan,
	type TranscriptMessage,
} from "@lifediary/agent/agent/session.ts";
import type { TaskPlan } from "@lifediary/shared";
import { sessionStoreHint } from "@lifediary/chancellor/employee/session-store";
import { findTicket } from "../ticket-locate.ts";
import { openReadOnlyStorage } from "../transcript-readonly.ts";

const CTX = BACKGROUND_CONTEXT;

/** 池库目录：与 supervisor 同口径（`WORKER_POOL_DB_DIR`，缺省 `.data/worker-pool`）。 */
export function poolDbDir(env: NodeJS.ProcessEnv = process.env): string {
	return path.resolve(
		process.cwd(),
		env.WORKER_POOL_DB_DIR?.trim() ?? ".data/worker-pool",
	);
}

// ── 定位 ───────────────────────────────────────────────────────────────────

export interface PoolSessionRef {
	/** pool 库里的内部会话 id（`session.json` 的 `conversationId`）。 */
	conversationId: number;
	/** 会话所在的槽位库（`pool-<poolIndex>.sqlite`）。 */
	poolIndex: number;
	/** 任务目录名（`01-task`）；只用于排序 / 日志，不含正文。 */
	dir: string;
}

export type PoolLocateReason =
	| "no_ticket"
	| "no_task_session"
	| "partial_session"
	| "bad_session"
	/** 显式 `store:"pool"` 或旧 pool 票缺数字 `poolIndex`：无法定位槽位库。 */
	| "no_pool_index"
	/** 只有外部 CLI 的 `session_id` 形态：不属于 pool。 */
	| "external_session"
	/** 显式写了不认识的 store：不猜。 */
	| "foreign_store"
	/** 票里的会话都属于 host / main：没有 pool 可读。 */
	| "no_pool_session";

export type PoolLocateResult =
	| { ok: true; sessions: PoolSessionRef[] }
	| { ok: false; reason: PoolLocateReason };

interface PoolSessionRecord {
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

function externalSessionId(record: PoolSessionRecord): boolean {
	return typeof record.session_id === "string" && record.session_id.trim() !== "";
}

/**
 * 按票号定位 pool 执行会话：`runs/<ticketId>/<任务目录>/session.json`。
 *
 * 只读 `ticket.json` 与 `session.json`，不读 chancellor 索引库、不打开 pool 库。
 * 认领 / 拒绝规则见文件头。
 */
export function locatePoolSessions(workRoot: string, ticketId: string): PoolLocateResult {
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
		const sessions: PoolSessionRef[] = [];
		const seen = new Set<string>();
		let sawSession = false;
		let sawExternal = false;
		let sawForeign = false;
		let sawLegacyWithoutIndex = false;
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
			let record: PoolSessionRecord;
			try {
				record = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as PoolSessionRecord;
			} catch {
				return { ok: false, reason: "bad_session" };
			}
			if (record === null || typeof record !== "object") {
				return { ok: false, reason: "bad_session" };
			}
			// 外部 CLI 的会话号是字符串 session_id；pool 永远不认。
			if (externalSessionId(record)) {
				sawExternal = true;
				continue;
			}
			const hint = sessionStoreHint(record);
			if (hint.kind === "foreign") {
				sawForeign = true;
				continue;
			}
			const explicitPool = hint.kind === "store" && hint.store === "pool";
			// host / main / 其它显式 store：不是 pool 的库，跳过。
			if (hint.kind === "store" && hint.store !== "pool") continue;

			const conversationId = positiveInteger(record.conversationId);
			const poolIndex = nonNegativeInteger(record.poolIndex);
			if (conversationId === null) {
				if (explicitPool) return { ok: false, reason: "bad_session" };
				// legacy 连会话号都没有：不是可认领的票。
				if (poolIndex !== null) return { ok: false, reason: "bad_session" };
				continue;
			}
			if (poolIndex === null) {
				if (explicitPool) return { ok: false, reason: "no_pool_index" };
				// 旧 host 票只有 conversationId：不猜成 pool。
				sawLegacyWithoutIndex = true;
				continue;
			}
			const key = `${poolIndex}:${conversationId}`;
			if (seen.has(key)) continue;
			seen.add(key);
			sessions.push({ conversationId, poolIndex, dir });
		}
		if (sessions.length > 0) return { ok: true, sessions };
		if (sawLegacyWithoutIndex) return { ok: false, reason: "no_pool_index" };
		if (sawExternal) return { ok: false, reason: "external_session" };
		if (sawForeign) return { ok: false, reason: "foreign_store" };
		if (sawSession) return { ok: false, reason: "no_pool_session" };
		return { ok: false, reason: "no_task_session" };
	} finally {
		found.store.close();
	}
}

// ── 读取 ───────────────────────────────────────────────────────────────────

/** 只读投影需要的最小 Harness 形状（真 Harness 结构上满足）。 */
export interface PoolConversationReader {
	context(context: Context): Promise<{ entries: readonly EntryRecord[] }>;
	/** 分支副本继承模型 / cwd 用；读不到不影响源 entries。 */
	agent?(context: Context): Promise<{ model?: unknown; cwd?: string }>;
}

export interface PoolHarnessReader {
	conversation(
		id: ConversationId,
		context: Context,
	): Promise<PoolConversationReader | undefined>;
	close(context: Context): Promise<void>;
}

export interface PoolTranscriptDeps {
	/** 测试注入：替换只读 storage 的打开方式。 */
	openStorage?: (dbPath: string) => Promise<Storage>;
	/** 测试注入：替换 Harness 打开方式（假 harness，不碰真库）。 */
	openHarness?: (storage: Storage) => Promise<PoolHarnessReader>;
}

export type PoolReadReason =
	| "no_task_session"
	| "db_missing"
	| "open_failed"
	/** 库版本落后（需要真迁移）或更新：只读 facade 拒绝改写，不猜。 */
	| "schema_incompatible"
	| "conversation_missing"
	| "read_failed";

export type PoolReadResult =
	| { ok: true; messages: TranscriptMessage[]; tasks: number; taskPlan?: TaskPlan }
	| { ok: false; reason: PoolReadReason; tasks: number };

function openFailureReason(error: unknown): PoolReadReason {
	const message = error instanceof Error ? error.message : String(error);
	if (
		/schema version .* newer than supported/i.test(message) ||
		/schema metadata is missing/i.test(message) ||
		/no such table: .*durable_schema/i.test(message) ||
		/read_only_storage_write/i.test(message)
	) {
		return "schema_incompatible";
	}
	return "open_failed";
}

/**
 * 只读读取多个 pool conversation。
 *
 * 返回**未排序**的拼接结果；跨 task 的顺序由调用方按 `at` 合并。任何失败整单返回
 * `ok:false`，不返回半份。`poolDbDir` 缺省按 `WORKER_POOL_DB_DIR` 与 supervisor 同口径。
 */
export interface PoolBranchSource {
	/** 与投影同一种子（`pool-<poolIndex>-<conversationId>`），用于定位分支点 messageId。 */
	seed: string;
	entries: readonly EntryRecord[];
	agent?: { model?: unknown; cwd?: string };
}

export type PoolBranchReadResult =
	| { ok: true; sources: PoolBranchSource[]; tasks: number }
	| { ok: false; reason: PoolReadReason; tasks: number };

/**
 * 分支跨库只读读源 entries（2026-12-15 档 3 / 方案 §2.8）：
 * 复用 `readPoolTranscripts` 的只读打开口径（`openReadOnlyStorage` + `Harness.open`),
 * 按会话返回原始 entries（含 id）与可选 model / cwd，供 `planBranchCopy` 复制到主库。
 */
export async function readPoolBranchSources(
	sessions: readonly PoolSessionRef[],
	options: { poolDbDir?: string; deps?: PoolTranscriptDeps } = {},
): Promise<PoolBranchReadResult> {
	const tasks = sessions.length;
	if (tasks === 0) return { ok: false, reason: "no_task_session", tasks };
	const groups = new Map<number, PoolSessionRef[]>();
	for (const session of sessions) {
		const group = groups.get(session.poolIndex);
		if (group) group.push(session);
		else groups.set(session.poolIndex, [session]);
	}
	const dbDir = options.poolDbDir ?? poolDbDir();
	const sources: PoolBranchSource[] = [];
	for (const [poolIndex, refs] of [...groups.entries()].sort(
		([left], [right]) => left - right,
	)) {
		const dbPath = path.join(dbDir, `pool-${poolIndex}.sqlite`);
		if (!fs.existsSync(dbPath)) return { ok: false, reason: "db_missing", tasks };
		let storage: Storage | null = null;
		let harness: PoolHarnessReader | null = null;
		let phase: "open" | "read" = "open";
		try {
			const openStorage = options.deps?.openStorage ?? openReadOnlyStorage;
			storage = await openStorage(dbPath);
			const openHarness =
				options.deps?.openHarness ??
				((opened: Storage) =>
					Harness.open(
						opened,
						{ models: createModels(), registry: createRegistry(), readOnly: true },
						CTX,
					));
			harness = await openHarness(storage);
			phase = "read";
			for (const ref of refs) {
				const conversation = await harness.conversation(
					ref.conversationId as ConversationId,
					CTX,
				);
				if (!conversation) return { ok: false, reason: "conversation_missing", tasks };
				const view = await conversation.context(CTX);
				let agent: { model?: unknown; cwd?: string } | undefined;
				if (conversation.agent) {
					try {
						const info = await conversation.agent(CTX);
						agent = {
							...(info?.model !== undefined ? { model: info.model } : {}),
							...(info?.cwd !== undefined ? { cwd: info.cwd } : {}),
						};
					} catch {
						agent = undefined;
					}
				}
				sources.push({
					seed: `pool-${ref.poolIndex}-${ref.conversationId}`,
					entries: view.entries,
					...(agent ? { agent } : {}),
				});
			}
		} catch (error) {
			return {
				ok: false,
				reason: phase === "open" ? openFailureReason(error) : "read_failed",
				tasks,
			};
		} finally {
			if (harness) await harness.close(CTX).catch(() => undefined);
			else if (storage) await storage.close(CTX).catch(() => undefined);
		}
	}
	return { ok: true, sources, tasks };
}

export async function readPoolTranscripts(
	sessions: readonly PoolSessionRef[],
	options: { poolDbDir?: string; deps?: PoolTranscriptDeps } = {},
): Promise<PoolReadResult> {
	const tasks = sessions.length;
	if (tasks === 0) return { ok: false, reason: "no_task_session", tasks };

	const groups = new Map<number, PoolSessionRef[]>();
	for (const session of sessions) {
		const group = groups.get(session.poolIndex);
		if (group) group.push(session);
		else groups.set(session.poolIndex, [session]);
	}
	const dbDir = options.poolDbDir ?? poolDbDir();
	const messages: TranscriptMessage[] = [];
	let bestPlan: { plan: TaskPlan; at: number } | undefined;

	for (const [poolIndex, refs] of [...groups.entries()].sort(
		([left], [right]) => left - right,
	)) {
		const dbPath = path.join(dbDir, `pool-${poolIndex}.sqlite`);
		if (!fs.existsSync(dbPath)) return { ok: false, reason: "db_missing", tasks };

		let storage: Storage | null = null;
		let harness: PoolHarnessReader | null = null;
		let phase: "open" | "read" = "open";
		try {
			const openStorage = options.deps?.openStorage ?? openReadOnlyStorage;
			storage = await openStorage(dbPath);
			const openHarness =
				options.deps?.openHarness ??
				((opened: Storage) =>
					Harness.open(
						opened,
						{ models: createModels(), registry: createRegistry(), readOnly: true },
						CTX,
					));
			harness = await openHarness(storage);
			phase = "read";
			for (const ref of refs) {
				const conversation = await harness.conversation(
					ref.conversationId as ConversationId,
					CTX,
				);
				if (!conversation) return { ok: false, reason: "conversation_missing", tasks };
				const view = await conversation.context(CTX);
				messages.push(
					...foldTranscriptEntries(
						// 外部 id 带槽位：不同池库的自增会话号 / 条目号会重复，只用
						// `pool-<conversationId>` 会让跨库消息拿到同一个可寻址 id
						// （2026-12-12 Batch 2 多池合并实测）。
						`pool-${ref.poolIndex}-${ref.conversationId}`,
						view.entries,
					),
				);
				const plan = findLatestWritePlan(view.entries);
				if (plan && (!bestPlan || plan.at >= bestPlan.at)) bestPlan = plan;
			}
		} catch (error) {
			return {
				ok: false,
				reason: phase === "open" ? openFailureReason(error) : "read_failed",
				tasks,
			};
		} finally {
			if (harness) {
				// 已读到的结果不受关闭失败影响。
				await harness.close(CTX).catch(() => undefined);
			} else if (storage) {
				await storage.close(CTX).catch(() => undefined);
			}
		}
	}

	return {
		ok: true,
		messages,
		tasks,
		...(bestPlan ? { taskPlan: bestPlan.plan } : {}),
	};
}
