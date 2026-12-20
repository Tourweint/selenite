import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CliStepEvent } from "@lifediary/chancellor/employee/steps";
import { flagEnabled } from "@lifediary/core/flags";

/**
 * 工人工作过程旁路日志（2026-12-01，方案《工人工作可见与续跑》Phase 1）。
 *
 * 为什么落 `.data/task-work/` 而不是任务专线：专线会被专线模型与续跑工人读，
 * 把思考/工具/正文写进去就是第二份模型上下文。这里只给任务线程轮询展示，
 * 不参与任何 prompt 拼装。
 *
 * 形状：一行一个事件，`n` 单调递增（进程内缓存，文件丢了就从头再数）。
 * 与 chancellor 的 `CliStepEvent` 同形，避免池 / 外部 CLI 两套字段。
 *
 * 回滚：`WORKER_WORK_VIEW=false` → append 空转、read 返回空；任务线程回到旧口径。
 */

const DEFAULT_DIR = ".data/task-work";
const WORK_TYPES = new Set(["tool", "status", "text", "thinking", "plan"]);
const MAX_READ = 500;

export interface TaskWorkItem extends CliStepEvent {
	n: number;
}

export interface TaskWorkRead {
	items: TaskWorkItem[];
	/** 最新一份目标卡快照；没有就是 null。 */
	plan: { n: number; at: string; steps: NonNullable<CliStepEvent["steps"]> } | null;
	/** 已读到的最新 n（前端下次 after 用它）。 */
	lastN: number;
}

/** 票号只允许安全字符：文件名直接由它拼，不能让外部 id 带路径。 */
function safeTicketId(ticketId: string): string {
	const id = String(ticketId ?? "").trim();
	return /^[A-Za-z0-9._-]{1,120}$/.test(id) ? id : "";
}

function workDir(): string {
	const override = process.env.TASK_WORK_DIR?.trim();
	return override ? resolve(override) : resolve(DEFAULT_DIR);
}

function fileOf(ticketId: string): string | null {
	const id = safeTicketId(ticketId);
	return id ? join(workDir(), `${id}.jsonl`) : null;
}

/** 任务工作日志落点（任务账单回算用；非法票号 / 空串返回 null，不碰文件系统）。 */
export function taskWorkFileOf(ticketId: string): string | null {
	return fileOf(ticketId);
}

/** 进程内记住每张票最后写到的 n；首次写时从文件末行恢复。 */
const lastWritten = new Map<string, number>();

function lastSeqInFile(path: string): number {
	try {
		const raw = readFileSync(path, "utf8");
		const lines = raw.split(/\r?\n/).filter(Boolean);
		for (let index = lines.length - 1; index >= 0; index -= 1) {
			try {
				const parsed = JSON.parse(lines[index]!) as { n?: unknown };
				const n = Number(parsed?.n);
				if (Number.isFinite(n) && n > 0) return Math.floor(n);
			} catch {
				// 坏行跳过，继续往前找
			}
		}
	} catch {
		// 文件不存在 / 读不到 = 从 0 开始
	}
	return 0;
}

function asWorkItem(raw: unknown): TaskWorkItem | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	const n = Number(record.n);
	const at = typeof record.at === "string" ? record.at : "";
	const type = typeof record.type === "string" ? record.type : "";
	if (!Number.isFinite(n) || n <= 0 || !at || !WORK_TYPES.has(type)) return null;
	const item: TaskWorkItem = { n: Math.floor(n), at, type: type as CliStepEvent["type"] };
	if (typeof record.name === "string") item.name = record.name;
	if (typeof record.detail === "string") item.detail = record.detail;
	if (record.failed === true) item.failed = true;
	// 2026-12-09 步骤起点上报：id / state 是纯增量字段，旧行没有就保持缺省。
	if (typeof record.id === "string") item.id = record.id;
	if (record.state === "run" || record.state === "done" || record.state === "failed") {
		item.state = record.state;
	}
	if (Array.isArray(record.steps)) item.steps = record.steps as NonNullable<CliStepEvent["steps"]>;
	return item;
}

/** 追加一条工作事件；开关关着 / 票号不合法 = 不写（不抛错，不挡主链路）。 */
export function appendTaskWork(ticketId: string, step: CliStepEvent): void {
	if (!flagEnabled("WORKER_WORK_VIEW")) return;
	const path = fileOf(ticketId);
	if (!path || !step || typeof step !== "object") return;
	const id = safeTicketId(ticketId);
	try {
		mkdirSync(workDir(), { recursive: true });
		let last = lastWritten.get(id);
		if (last === undefined) last = lastSeqInFile(path);
		const n = last + 1;
		appendFileSync(path, `${JSON.stringify({ n, ...step })}\n`, "utf8");
		lastWritten.set(id, n);
	} catch {
		// 展示层的旁路日志：写失败不能影响派活 / 汇报
	}
}

/** 读增量；`after` = 前端手里最大的 n。返回最新目标卡快照，便于增量轮询也不丢卡。 */
export function readTaskWork(ticketId: string, after = 0): TaskWorkRead {
	const empty: TaskWorkRead = { items: [], plan: null, lastN: 0 };
	if (!flagEnabled("WORKER_WORK_VIEW")) return empty;
	const path = fileOf(ticketId);
	if (!path || !existsSync(path)) return empty;
	let lines: string[];
	try {
		lines = readFileSync(path, "utf8").split(/\r?\n/);
	} catch {
		return empty;
	}
	const all: TaskWorkItem[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const item = asWorkItem(JSON.parse(line));
			if (item) all.push(item);
		} catch {
			// 坏行跳过
		}
	}
	if (all.length === 0) return empty;
	const lastN = all[all.length - 1]!.n;
	const since = all.filter((item) => item.n > Math.max(0, Math.floor(after)));
	const items = since.length > MAX_READ ? since.slice(since.length - MAX_READ) : since;
	let plan: TaskWorkRead["plan"] = null;
	for (const item of all) {
		if (item.type === "plan" && Array.isArray(item.steps)) {
			plan = { n: item.n, at: item.at, steps: item.steps };
		}
	}
	return { items, plan, lastN };
}

/** 测试用：清进程内计数（不删文件）。 */
export function resetTaskWorkSeq(): void {
	lastWritten.clear();
}
