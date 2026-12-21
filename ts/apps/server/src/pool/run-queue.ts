import { basename, isAbsolute } from "node:path";
import type { AgentMessage, AgentParty, ThinkingLevel } from "@lifediary/shared";
import type { CliStepEvent } from "@lifediary/chancellor/employee/steps";
import type { EscalationInput } from "./pool-tools.ts";
import type { ChancellorBillEvent } from "@lifediary/chancellor/types";

/** 池的一票要用的项目文件夹（2026-11-24）：结构对齐 chancellor 的 ProjectRootRef。 */
export interface PoolProjectRoot {
	label: string;
	path: string;
	role: "primary" | "extra";
}

/** 一票最多认这么多文件夹：项目登记侧本来就不会很多，这里是防手写 body 塞爆。 */
const MAX_PROJECT_ROOTS = 32;

/**
 * `/run` body 里的 `roots` 收敛（bridge 与 pool-server 共用）：
 * 只收绝对路径 + 两档 role；label 缺省用目录名。缺省 / 空数组 = 旧行为。
 */
export function parsePoolRoots(
	raw: unknown,
): { ok: true; roots?: PoolProjectRoot[] } | { ok: false; message: string } {
	if (raw === undefined) return { ok: true };
	if (!Array.isArray(raw) || raw.length > MAX_PROJECT_ROOTS) {
		return { ok: false, message: `roots 必须是数组（最多 ${MAX_PROJECT_ROOTS} 条）` };
	}
	const roots: PoolProjectRoot[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			return { ok: false, message: "roots 每项必须是对象" };
		}
		const row = item as Record<string, unknown>;
		const rootPath = typeof row.path === "string" ? row.path.trim() : "";
		if (!rootPath || !isAbsolute(rootPath)) {
			return { ok: false, message: "roots[].path 必须是绝对路径" };
		}
		if (row.label !== undefined && typeof row.label !== "string") {
			return { ok: false, message: "roots[].label 必须是字符串" };
		}
		if (row.role !== "primary" && row.role !== "extra") {
			return { ok: false, message: "roots[].role 必须是 primary 或 extra" };
		}
		const label = typeof row.label === "string" && row.label.trim() ? row.label.trim() : basename(rootPath);
		roots.push({ label, path: rootPath, role: row.role });
	}
	return { ok: true, ...(roots.length > 0 ? { roots } : {}) };
}

/**
 * 池进程的长度 1 队列（设计文档 §4.3「隔离单位 = 活跃会话」、§5.2 IPC 契约）。
 *
 * 纯状态机：不碰 IO、不碰 Harness。真正跑一票的 `runTicket` 由装配层注入，
 * 单测塞 fake。每个池进程同一时刻最多一个 runner 在跑，结束（成功 / 抛错）后自动拉下一票。
 *
 * 事件流按票缓冲：`subscribe` 先同步回放缓冲、再接实时推送，因此「先 /run 后连 SSE」
 * 也不丢前面的 progress。结算后缓冲仍保留，晚连的订阅者还能看到 `settled`。
 */

/** 首条 / 续跑输入的作者（与 chancellor 的 `RunInputAuthor` 同形）。 */
export interface RunInputAuthor {
	kind: "human" | "chief" | "partner";
	name: string;
	id?: string;
}

/** 一票的事件。SSE 按顺序推给宿主，同时进缓冲供后连的订阅者回放。 */
export type TicketEvent =
	| { type: "progress"; message: string }
	| {
			type: "escalation";
			escalation: EscalationInput & {
				escalationId: string;
				endsTurn?: boolean;
				/** 2026-12-15 档 1：执行会话里那条 question `agent.message` 的 id。 */
				messageId?: string;
			};
	  }
	/** 工人的真实工作过程（2026-12-01）：思考 / 工具 / 正文 / 目标卡快照。 */
	| { type: "work"; work: CliStepEvent }
	/**
	 * 工人主动发回的一条消息（2026-12-08 P2-A `reply` 工具）。
	 * `direction` 相对收件人（总管）的会话，恒为 `in`；宿主按 `threadId` 落专线、按会话落 owner。
	 */
	| { type: "agent_message"; message: AgentMessage; direction: "in" }
	/** 任务账单事件（2026-12-20）：用量 / 工具调用，只含数字与枚举；宿主按 eventId 幂等落库。 */
	| { type: "bill"; bill: ChancellorBillEvent }
	| { type: "report"; raw: string }
	| { type: "settled"; ok: boolean; reason: string };

export interface QueuedRun {
	ticketId: string;
	dir: string;
	workDir: string;
	instruction: string;
	doneWhen: string;
	upstream?: string;
	model?: string;
	/**
	 * 这一票用哪个供应商端点（2026-11-19 模型分工的同一条 route，2026-11-22 补到池）：
	 * `baseUrl` 给池内 provider，`keyEnv` 只是变量名——池进程从自己的 env 里取 key，
	 * 密钥本身不过 HTTP、不进日志。
	 */
	modelRoute?: { baseUrl: string; keyEnv: string };
	/**
	 * 思考档（2026-12-12 一期 C）：建单快照解析好的七档之一；不传 = 关（旧行为）。
	 * 池 / host 用它设置会话的 `thinkingLevel`，续跑沿用同一快照。
	 */
	reasoning?: ThinkingLevel;
	tools?: string[];
	/**
	 * 命名工人模板（2026-12-11 一期）：7 件工具子集 + 追加人设。
	 * `profileTools` 不传 = 旧行为（只按全局 `tools`）；传了就在全局之上再收窄（只减不加）。
	 */
	profileTools?: string[];
	profilePersona?: string;
	/** 本任务声明的可写路径（项目内相对路径）；不传 = 池按只读渲染边界。 */
	writes?: string[];
	/**
	 * 项目文件夹（2026-11-24）：主文件夹之外的根共享读写真实目录，不进 worktree。
	 * 隔离形态下不含 primary；非隔离形态含全部 roots。缺省 = 旧行为（只知道 workDir）。
	 */
	roots?: PoolProjectRoot[];
	/**
	 * 续跑同一个池会话（2026-12-02）：上一轮落盘的 conversation id。
	 * 池进程用 `harness.conversation(id)` 重新打开，而不是新建一条。
	 */
	resumeConversationId?: number;
	/** 续跑时第一条输入（主人的返工说明）；缺省 = "开始"。 */
	resumeText?: string;
	/**
	 * 总管发来的消息正文（2026-12-08 P2-A）：新跑的首条输入用它，不再把 instruction
	 * 当正文重复一遍。只在**非续跑**时带——续跑的首条输入是 resumeText（总管回话）。
	 */
	messageBody?: string;
	/** 新派首条输入的作者（2026-12-15 档 1）；缺省 = 旧「总管」文案。 */
	inputAuthor?: RunInputAuthor;
	/** 续跑输入的作者；缺省 = 旧「总管回话」文案。 */
	resumeAuthor?: RunInputAuthor;
	/** 工人回话的收件人（2026-12-08 P2-A `reply`）；缺省 = 总管。 */
	messageOwner?: AgentParty;
	/** 上一轮在哪个池槽位跑的：supervisor 优先等这个槽位，保证读到同一个 sqlite。 */
	poolIndex?: number;
}

/** runner 拿到的一票的运行时把手。 */
export interface RunHandle {
	emit: (event: TicketEvent) => void;
	/** 取消信号：abort 时必须让 runner 停下 */
	signal: AbortSignal;
	/** runner 收话（对应 `say()`）；返回退订函数。 */
	onSay: (listener: (text: string, mode: "steer" | "followUp") => void) => () => void;
}

export type RunResult = { ok: true } | { ok: false; reason: string };

export interface RunQueueOptions {
	/** 队列上限（不含正在跑的那一票），默认 64 */
	maxQueue?: number;
	/** 每票缓冲多少条事件供回放，默认 200 */
	eventBuffer?: number;
	runTicket: (run: QueuedRun, handle: RunHandle) => Promise<RunResult>;
	/** 可注入时钟，默认 Date.now（单测不用） */
	now?: () => number;
}

export type EnqueueResult =
	| { accepted: true; ticketId: string; queued: number }
	| { accepted: false; reason: "queue_full" | "duplicate" };

export interface QueueSnapshot {
	activeTicket: string | null;
	queued: string[];
	finishedTickets: number;
}

/** 默认队列上限，只算排队、不算正在跑的那一票。 */
const DEFAULT_MAX_QUEUE = 64;
/** 默认每票缓冲条数。 */
const DEFAULT_EVENT_BUFFER = 200;
/**
 * 已结算票的缓冲保留上限。超了淘汰最老的已结算票——
 * 晚连的 SSE 仍能回放最近这些票，内存又有界。正在跑 / 排队中的票永不淘汰。
 */
export const MAX_RETAINED_SETTLED = 64;
/** 失败原因摘要上限，避免把上游长文塞进事件。 */
const MAX_REASON_CHARS = 200;

interface TicketRecord {
	readonly run: QueuedRun;
	readonly events: TicketEvent[];
	readonly listeners: Set<(event: TicketEvent) => void>;
	readonly sayListeners: Set<(text: string, mode: "steer" | "followUp") => void>;
	settled: boolean;
	controller?: AbortController;
}

function truncateReason(reason: string): string {
	if (reason.length <= MAX_REASON_CHARS) return reason;
	return `${reason.slice(0, MAX_REASON_CHARS - 1)}…`;
}

function summarizeError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return truncateReason(message || "runner failed");
}

export class RunQueue {
	private readonly maxQueue: number;
	private readonly eventBuffer: number;
	private readonly runTicket: RunQueueOptions["runTicket"];

	private readonly records = new Map<string, TicketRecord>();
	private readonly queue: TicketRecord[] = [];
	/** 已结算票，按结算顺序；用于淘汰最老的缓冲。 */
	private readonly retainedSettled: TicketRecord[] = [];
	private readonly idleWaiters: Array<() => void> = [];

	private active: TicketRecord | null = null;
	private finished = 0;

	constructor(options: RunQueueOptions) {
		this.maxQueue = Math.max(0, options.maxQueue ?? DEFAULT_MAX_QUEUE);
		this.eventBuffer = Math.max(1, options.eventBuffer ?? DEFAULT_EVENT_BUFFER);
		this.runTicket = options.runTicket;
	}

	enqueue(run: QueuedRun): EnqueueResult {
		const existing = this.records.get(run.ticketId);
		if (existing && !existing.settled) {
			return { accepted: false, reason: "duplicate" };
		}
		// 已结算过的票允许重派：丢掉旧缓冲，按新票重新开始。
		if (existing) {
			this.records.delete(run.ticketId);
			const index = this.retainedSettled.indexOf(existing);
			if (index >= 0) this.retainedSettled.splice(index, 1);
		}
		if (this.queue.length >= this.maxQueue) {
			return { accepted: false, reason: "queue_full" };
		}
		const record: TicketRecord = {
			run,
			events: [],
			listeners: new Set(),
			sayListeners: new Set(),
			settled: false,
		};
		this.records.set(run.ticketId, record);
		this.queue.push(record);
		this.pump();
		return { accepted: true, ticketId: run.ticketId, queued: this.queue.length };
	}

	/** 订阅一票的事件流；先回放缓冲，再实时推。返回退订函数。 */
	subscribe(ticketId: string, listener: (event: TicketEvent) => void): () => void {
		const record = this.records.get(ticketId);
		if (!record) return () => {};
		for (const event of record.events) {
			this.safeCall(() => listener(event));
		}
		if (record.settled) return () => {};
		record.listeners.add(listener);
		return () => {
			record.listeners.delete(listener);
		};
	}

	/** 插话：转给正在跑的那一票；不在跑返回 ok:false */
	say(ticketId: string, text: string, mode: "steer" | "followUp" = "steer"): { ok: boolean; message?: string } {
		const record = this.records.get(ticketId);
		if (!record || record.settled || this.active !== record) {
			return { ok: false, message: `票 ${ticketId} 当前不在跑` };
		}
		for (const listener of [...record.sayListeners]) {
			this.safeCall(() => listener(text, mode));
		}
		return { ok: true };
	}

	/** 中止：正在跑的 → abort signal；还在排队的 → 直接移出队列并结算为 settled(false) */
	abort(ticketId: string): { ok: boolean; message?: string } {
		const record = this.records.get(ticketId);
		if (!record || record.settled) {
			return { ok: false, message: `票 ${ticketId} 不在跑也不在队列` };
		}
		if (this.active === record) {
			// runner 的 settled 仍是权威：这里只发信号，不提前结算。
			record.controller?.abort();
			return { ok: true };
		}
		this.settle(record, false, "aborted");
		return { ok: true };
	}

	snapshot(): QueueSnapshot {
		return {
			activeTicket: this.active?.run.ticketId ?? null,
			queued: this.queue.map((record) => record.run.ticketId),
			finishedTickets: this.finished,
		};
	}

	/** 等队列彻底空掉（单测用） */
	idle(): Promise<void> {
		if (this.isIdle()) return Promise.resolve();
		return new Promise((resolve) => {
			this.idleWaiters.push(resolve);
		});
	}

	private pump(): void {
		if (this.active) return;
		const next = this.queue.shift();
		if (!next) return;
		this.start(next);
	}

	private start(record: TicketRecord): void {
		this.active = record;
		const controller = new AbortController();
		record.controller = controller;
		const handle: RunHandle = {
			emit: (event) => {
				// settled 的发布权归队列：runner 晚到的尾巴一律忽略。
				if (record.settled || event.type === "settled") return;
				this.pushEvent(record, event);
			},
			signal: controller.signal,
			onSay: (listener) => {
				record.sayListeners.add(listener);
				return () => {
					record.sayListeners.delete(listener);
				};
			},
		};
		void (async () => {
			try {
				const result = await this.runTicket(record.run, handle);
				if (controller.signal.aborted) {
					this.settle(record, false, "aborted");
					return;
				}
				if (result.ok) {
					this.settle(record, true, "done");
				} else {
					this.settle(record, false, result.reason || "failed");
				}
			} catch (error) {
				this.settle(record, false, controller.signal.aborted ? "aborted" : summarizeError(error));
			}
		})();
	}

	private settle(record: TicketRecord, ok: boolean, reason: string): void {
		if (record.settled) return;
		record.settled = true;
		const event: TicketEvent = { type: "settled", ok, reason: truncateReason(reason) };
		this.pushEvent(record, event);
		if (ok) this.finished += 1;
		if (this.active === record) this.active = null;
		const index = this.queue.indexOf(record);
		if (index >= 0) this.queue.splice(index, 1);
		this.retainedSettled.push(record);
		this.evictSettled();
		this.pump();
		this.checkIdle();
	}

	private pushEvent(record: TicketRecord, event: TicketEvent): void {
		record.events.push(event);
		const overflow = record.events.length - this.eventBuffer;
		if (overflow > 0) record.events.splice(0, overflow);
		for (const listener of [...record.listeners]) {
			this.safeCall(() => listener(event));
		}
		if (event.type === "settled") record.listeners.clear();
	}

	private evictSettled(): void {
		while (this.retainedSettled.length > MAX_RETAINED_SETTLED) {
			const oldest = this.retainedSettled.shift();
			if (!oldest) break;
			if (this.records.get(oldest.run.ticketId) === oldest) {
				this.records.delete(oldest.run.ticketId);
			}
		}
	}

	private isIdle(): boolean {
		return this.active === null && this.queue.length === 0;
	}

	private checkIdle(): void {
		if (!this.isIdle()) return;
		for (const resolve of this.idleWaiters.splice(0)) resolve();
	}

	private safeCall(fn: () => void): void {
		try {
			fn();
		} catch {
			// 订阅者异常不能反噬队列状态机。
		}
	}
}