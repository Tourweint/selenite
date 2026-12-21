import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ChancellorBillEvent } from "@lifediary/chancellor/types";
import type {
	TicketBill,
	TicketBillBrief,
	TicketBillFailure,
	TicketBillStuck,
	TicketBillTools,
} from "@lifediary/shared";
import { taskBillEnabled } from "@lifediary/core/flags";
import { getStorageDb } from "./storage-tables.ts";
import { runStateOf } from "./delegation-jobs.ts";

/**
 * 任务账单（2026-12-20，方案 docs/设计方案/2026-12-20-任务账单（单票用量·耗时·工具调用）方案.md）。
 *
 * 新表 `task_bill_events`（迁移 0005）只追加事件：
 *   usage   — 池/宿主 afterResponse 的 token 用量（数字）
 *   tool    — 池/宿主 afterTool 的顶层工具调用（工具名 + 成败）
 *   settled — 票终态结算时间
 * 幂等：`event_id` 唯一（SSE 重放同一事件不会重复计数）。
 * 纪律：只写数字 / 工具名 / 枚举，不写对话正文、参数、输出；失败只 warn，不挡主链路。
 *
 * 老单 / 外部 CLI 没有用量回传：tokens=null（未采集），不能填 0；
 * 工具数可用 `.data/task-work/<票号>.jsonl` 回算时标 `backfilled`，界面标「部分」。
 */

/**
 * 老口径工作日志落点（`.data/task-work/<票号>.jsonl`）：只读回算老单 / 外部 CLI 用。
 *
 * 2026-12-21 合并 main 后 `task-work-log.ts` 已删（统一走 transcript，不再新写旁路日志）：
 * 回算只读历史文件，落点规则按原实现内联在此，避免复活写入口。
 */
function taskWorkFileOf(ticketId: string): string | null {
	const override = process.env.TASK_WORK_DIR?.trim();
	const dir = override ? path.resolve(override) : path.resolve(".data/task-work");
	const id = String(ticketId ?? "").trim();
	if (!/^[A-Za-z0-9._-]{1,120}$/.test(id)) return null;
	return path.join(dir, `${id}.jsonl`);
}

export interface TaskBillTicketInput {
	id: string;
	status: string;
	created_at?: string;
	updated_at?: string;
	waitingOn?: string;
	blockedReason?: string;
	error?: string;
	lastAction?: string;
	lastHeartbeat?: string;
}

export interface TaskBillTaskInput {
	seq: number;
	slug: string;
	dir?: string;
}

export interface BuildTicketBillInput {
	ticket: TaskBillTicketInput;
	tasks?: readonly TaskBillTaskInput[];
	ticketDir?: string;
	/** 作废位（delegation store 里记的 canceled）；详情投影同口径。 */
	canceled?: boolean;
	now?: Date;
}

export interface BuildTicketBillBriefInput {
	ticket: TaskBillTicketInput;
	canceled?: boolean;
	now?: Date;
}

const MAX_ID = 200;
const MAX_TOOL = 120;

function nonNegInt(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	return Math.max(0, Math.floor(value));
}

function clipText(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	return text ? text.slice(0, max) : null;
}

function errorLine(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 200);
}

function cleanTicketId(ticketId: string): string {
	return String(ticketId ?? "").trim().slice(0, MAX_ID);
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
}

function insertEvent(
	eventId: string,
	ticketId: string,
	at: number,
	kind: "usage" | "tool" | "settled",
	actor: string,
	data: Record<string, unknown>,
): boolean {
	if (!taskBillEnabled()) return false;
	const tid = cleanTicketId(ticketId);
	const eid = clipText(eventId, MAX_ID);
	if (!tid || !eid) return false;
	const atMs = Number.isFinite(at) ? Math.max(0, Math.floor(at)) : Date.now();
	try {
		const result = getStorageDb()
			.prepare(
				"INSERT OR IGNORE INTO task_bill_events (event_id, ticket_id, at, kind, actor, data) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(eid, tid, atMs, kind, actor, JSON.stringify(data));
		return Number(result.changes ?? 0) > 0;
	} catch (error) {
		console.warn(`[task-bill] 写入失败（不影响主链路）: ${errorLine(error)}`);
		return false;
	}
}

/**
 * 写一条账单事件（usage / tool）。`eventId` 已由事件产生处生成；
 * 重放同一 `eventId` 时 `INSERT OR IGNORE` 静默忽略。
 */
export function recordTaskBillEvent(ticketId: string, event: ChancellorBillEvent): boolean {
	if (!taskBillEnabled()) return false;
	if (!event || typeof event !== "object") return false;
	const at = Number.isFinite(event.at) ? Math.floor(event.at) : Date.now();
	if (event.kind === "usage") {
		const input = nonNegInt(event.input);
		const output = nonNegInt(event.output);
		const cacheRead = nonNegInt(event.cacheRead);
		const cacheWrite = nonNegInt(event.cacheWrite);
		if (input === null && output === null && cacheRead === null && cacheWrite === null) return false;
		return insertEvent(event.eventId, ticketId, at, "usage", "executor", {
			input: input ?? 0,
			output: output ?? 0,
			cacheRead: cacheRead ?? 0,
			cacheWrite: cacheWrite ?? 0,
		});
	}
	if (event.kind === "tool") {
		const tool = clipText(event.tool, MAX_TOOL);
		return insertEvent(event.eventId, ticketId, at, "tool", "executor", {
			...(tool ? { tool } : {}),
			ok: event.ok === true,
		});
	}
	return false;
}

/** 终态结算时间（settle / fail 各写一条；查询取最新一条）。 */
export function recordTaskBillSettle(
	ticketId: string,
	status: string,
	canceled = false,
	at: number = Date.now(),
): boolean {
	if (!taskBillEnabled()) return false;
	return insertEvent(randomUUID(), ticketId, at, "settled", "system", {
		status: (clipText(status, 40) ?? "unknown"),
		canceled: canceled === true,
	});
}

interface BillRow {
	kind: string;
	at: number;
	data: Record<string, unknown> | null;
}

function readBillRows(ticketId: string): BillRow[] {
	const tid = cleanTicketId(ticketId);
	if (!tid) return [];
	try {
		const rows = getStorageDb()
			.prepare(
				"SELECT kind, at, data FROM task_bill_events WHERE ticket_id = ? ORDER BY at ASC, id ASC",
			)
			.all(tid) as Array<{ kind: string; at: number; data: string | null }>;
		return rows.map((row) => ({
			kind: String(row.kind ?? ""),
			at: Number(row.at) || 0,
			data: parseJsonObject(row.data ?? null),
		}));
	} catch (error) {
		console.warn(`[task-bill] 读取失败（按空账处理）: ${errorLine(error)}`);
		return [];
	}
}

interface AggregatedRows {
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } | null;
	toolCalls: number;
	toolErrors: number;
	hasToolEvent: boolean;
	settleAt: number | null;
}

function aggregateRows(rows: readonly BillRow[]): AggregatedRows {
	let usageCount = 0;
	const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	let toolCalls = 0;
	let toolErrors = 0;
	let hasToolEvent = false;
	let settleAt: number | null = null;
	for (const row of rows) {
		if (row.kind === "usage") {
			const data = row.data ?? {};
			const input = nonNegInt(data.input) ?? 0;
			const output = nonNegInt(data.output) ?? 0;
			const cacheRead = nonNegInt(data.cacheRead) ?? 0;
			const cacheWrite = nonNegInt(data.cacheWrite) ?? 0;
			sum.input += input;
			sum.output += output;
			sum.cacheRead += cacheRead;
			sum.cacheWrite += cacheWrite;
			usageCount += 1;
		} else if (row.kind === "tool") {
			toolCalls += 1;
			if (row.data?.ok === false) toolErrors += 1;
			hasToolEvent = true;
		} else if (row.kind === "settled") {
			if (Number.isFinite(row.at) && row.at > 0) {
				settleAt = settleAt === null ? row.at : Math.max(settleAt, row.at);
			}
		}
	}
	const tokens =
		usageCount > 0
			? {
					...sum,
					total: sum.input + sum.output + sum.cacheRead + sum.cacheWrite,
				}
			: null;
	return { tokens, toolCalls, toolErrors, hasToolEvent, settleAt };
}

/**
 * 删除一份旧任务工作日志（2026-12-21 永久删除真删）：仍按 `taskWorkFileOf` 的落点规则，
 * 只删这一个文件，不导出路径 helper、不复活写入口。文件不存在返回 false。
 */
export function deleteTaskWorkLog(ticketId: string): boolean {
	const file = taskWorkFileOf(ticketId);
	if (!file || !existsSync(file)) return false;
	unlinkSync(file);
	return true;
}

/**
 * 任务工作日志回算（老单 / 外部 CLI）：读 `.data/task-work/<票号>.jsonl`。
 * 文件不存在 / 坏行不计；至少有一条可解析事件才返回（空文件 = 未记录，不冒充 0）。
 * 工具调用只数终态事件（`state:"run"` 是同一调用的起点，不重复计数）。
 */
export function backfillToolsFromWorkLog(
	ticketId: string,
): { calls: number; errors: number } | null {
	const file = taskWorkFileOf(ticketId);
	if (!file || !existsSync(file)) return null;
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return null;
	}
	let valid = 0;
	let calls = 0;
	let errors = 0;
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
		const record = parsed as Record<string, unknown>;
		valid += 1;
		if (record.type !== "tool") continue;
		if (record.state === "run") continue;
		calls += 1;
		if (record.failed === true || record.state === "failed") errors += 1;
	}
	return valid > 0 ? { calls, errors } : null;
}

interface AttemptScan {
	attempts: number;
	activeMs: number | null;
	queueMs: number | null;
	failure: TicketBillFailure | null;
}

function scanAttempts(
	ticketDir: string | undefined,
	tasks: readonly TaskBillTaskInput[] | undefined,
): AttemptScan {
	const scan: AttemptScan = { attempts: 0, activeMs: null, queueMs: null, failure: null };
	if (!ticketDir || !tasks?.length) return scan;
	let active = 0;
	let queue = 0;
	let activeSeen = false;
	let queueSeen = false;
	for (const task of tasks) {
		const dirName = typeof task.dir === "string" ? task.dir.trim() : "";
		if (!dirName) continue;
		const dir = path.isAbsolute(dirName) ? dirName : path.join(ticketDir, dirName);
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			const matched = /^attempt-(\d+)\.json$/.exec(name);
			if (!matched) continue;
			const record = parseJsonObject(readFileSyncSafe(path.join(dir, name)));
			if (!record) continue;
			scan.attempts += 1;
			const durationMs = nonNegInt(record.durationMs);
			if (durationMs !== null) {
				active += durationMs;
				activeSeen = true;
			}
			const queueMs = nonNegInt(record.queueMs);
			if (queueMs !== null) {
				queue += queueMs;
				queueSeen = true;
			}
			const failureClass = clipText(record.class, 40);
			const attempt = nonNegInt(record.attempt) ?? Number(matched[1]);
			if (
				failureClass &&
				failureClass !== "unknown" &&
				failureClass !== "" &&
				(scan.failure === null || attempt >= scan.failure.attempt)
			) {
				scan.failure = {
					taskSeq: Number.isFinite(task.seq) ? Math.floor(task.seq) : 0,
					taskSlug: String(task.slug ?? ""),
					attempt,
					failureClass,
				};
			}
		}
	}
	if (activeSeen) scan.activeMs = active;
	if (queueSeen) scan.queueMs = queue;
	return scan;
}

function readFileSyncSafe(file: string): string | null {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return null;
	}
}

function parseIsoMs(value: unknown): number | null {
	if (typeof value !== "string" || !value.trim()) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

const TERMINAL_STATUSES = new Set(["done", "needs_you", "idle", "failed", "aborted", "canceled"]);

function effectiveStatusOf(ticket: TaskBillTicketInput, canceled: boolean | undefined): string {
	return canceled ? "canceled" : String(ticket.status ?? "");
}

function elapsedOf(
	ticket: TaskBillTicketInput,
	status: string,
	settleAt: number | null,
	now: Date,
): { elapsedMs: number | null; source: "recorded" | "estimated" } {
	const createdMs = parseIsoMs(ticket.created_at);
	const terminal = TERMINAL_STATUSES.has(status);
	// 在跑（含续跑中）的票用当前时间算墙钟；已落定的优先用 settle 事件时间，没有才用 updated_at。
	const endMs = terminal ? (settleAt ?? parseIsoMs(ticket.updated_at)) : now.getTime();
	const elapsedMs =
		createdMs !== null && endMs !== null && Number.isFinite(endMs)
			? Math.max(0, endMs - createdMs)
			: null;
	return {
		elapsedMs,
		source: terminal && settleAt !== null ? "recorded" : "estimated",
	};
}

function waitingForOf(
	status: string,
	blockedReason: string | null,
	waitingOn: string | null,
	runState: TicketBillStuck["runState"],
): TicketBillStuck["waitingFor"] {
	if (status === "canceled") return "none";
	if (status === "needs_you") return "user";
	if (status === "idle") return "next_step";
	if (blockedReason === "deps") return "dependencies";
	if (blockedReason === "queue") return "queue";
	if (blockedReason === "budget") return "budget";
	if (waitingOn && (runState === "running" || runState === "waiting" || runState === "queued")) {
		return "file_lease";
	}
	if (runState === "running" || runState === "queued") return "worker";
	if (runState === "failed" || runState === "stopped") return "none";
	return "unknown";
}

function toolsOf(
	aggregated: AggregatedRows,
	ticketId: string,
	allowBackfill = true,
): TicketBillTools {
	if (aggregated.hasToolEvent) {
		return {
			calls: aggregated.toolCalls,
			errors: aggregated.toolErrors,
			source: "recorded",
		};
	}
	// 有 usage 事件 = 这票的执行器确实接了账单钩子；没工具事件就是 0 次真实调用。
	if (aggregated.tokens !== null) {
		return { calls: 0, errors: 0, source: "recorded" };
	}
	const backfilled = allowBackfill ? backfillToolsFromWorkLog(ticketId) : null;
	if (backfilled) {
		return { calls: backfilled.calls, errors: backfilled.errors, source: "backfilled" };
	}
	return { calls: null, errors: null, source: "unrecorded" };
}

/** 单票完整账单（详情端点用）。 */
export function buildTicketBill(input: BuildTicketBillInput): TicketBill {
	const now = input.now ?? new Date();
	const ticket = input.ticket;
	const ticketId = cleanTicketId(ticket.id);
	const status = effectiveStatusOf(ticket, input.canceled);
	const rows = readBillRows(ticketId);
	const aggregated = aggregateRows(rows);
	const attempts = scanAttempts(input.ticketDir, input.tasks);
	const elapsed = elapsedOf(ticket, status, aggregated.settleAt, now);
	const tools = toolsOf(aggregated, ticketId);
	const blockedReason = clipText(ticket.blockedReason, 80);
	const waitingOn = clipText(ticket.waitingOn, 300);
	const runState = runStateOf(status);
	const stuck: TicketBillStuck = {
		runState,
		status: status.slice(0, 40),
		waitingFor: waitingForOf(status, blockedReason, waitingOn, runState),
		waitingOn,
		blockedReason,
		error: clipText(ticket.error, 1000),
		lastAction: clipText(ticket.lastAction, 300),
		lastHeartbeat: clipText(ticket.lastHeartbeat, 60),
		failure: attempts.failure,
	};
	const sources: TicketBill["sources"] = {
		tokens: aggregated.tokens ? "recorded" : "unrecorded",
		tools: tools.source,
		elapsed: elapsed.source,
	};
	return {
		ticketId,
		generatedAt: now.toISOString(),
		tokens: aggregated.tokens,
		elapsed: {
			elapsedMs: elapsed.elapsedMs,
			activeMs: attempts.activeMs,
			queueMs: attempts.queueMs,
			attempts: attempts.attempts,
		},
		tools,
		stuck,
		sources,
		partial: aggregated.tokens === null || tools.calls === null || elapsed.source === "estimated",
	};
}

/** 列表行短摘要：只读账单事件 + 票面时间，不读任务目录 / 工作日志（避免拖慢列表）。 */
export function buildTicketBillBrief(input: BuildTicketBillBriefInput): TicketBillBrief {
	const now = input.now ?? new Date();
	const ticket = input.ticket;
	const ticketId = cleanTicketId(ticket.id);
	const status = effectiveStatusOf(ticket, input.canceled);
	const rows = readBillRows(ticketId);
	const aggregated = aggregateRows(rows);
	const elapsed = elapsedOf(ticket, status, aggregated.settleAt, now);
	// 列表不读 task-work：没有账单事件就留 null（详情会再回算并标 partial）。
	const tools = toolsOf(aggregated, ticketId, false);
	return {
		tokens: aggregated.tokens?.total ?? null,
		calls: tools.calls,
		elapsedMs: elapsed.elapsedMs,
		partial:
			aggregated.tokens === null || tools.calls === null || elapsed.source === "estimated",
	};
}
