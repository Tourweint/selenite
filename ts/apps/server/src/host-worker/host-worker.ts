import path from "node:path";
import process from "node:process";
import { randomUUID } from "node:crypto";

import { Harness, type Registry } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";

import type {
	EnqueueResult,
	QueuedRun,
	RunHandle,
	RunResult,
	TicketEvent,
} from "../pool/run-queue.ts";
import { RunQueue } from "../pool/run-queue.ts";
import { buildPoolRegistry, releasePoolConversation } from "../pool/pool-tools.ts";
import { bashTimeoutSeconds, poolHarnessSettings, questionEndsTurn } from "../pool/pool-settings.ts";
import { createPoolModels, configurePoolModel } from "../pool/pool-models.ts";
import { runTicketOnHarness, type TicketRunState } from "../pool/run-ticket.ts";
import { workerMessageOf } from "../worker-message.ts";
import { contextWindowsByRef } from "@lifediary/llm";
import { readWorkerPersona } from "../worker-persona.ts";

/**
 * host 运行时（2026-12-05 双运行时方案 §4）。
 *
 * 与池的差别只有一条：**不另起进程**。同一个服务进程里再开一个独立的 Harness
 * （独立 SQLite、独立 registry），每票一个 ownerless 会话；工具面 / 提示词 / 续行主循环
 * 全部复用池的 `buildPoolRegistry` / `buildTaskProfile` / `runTicketOnHarness`，
 * 不另写一套。并发的路由口径与池相反：池是进程级"当前票"，host 按 `conversationId`
 * 放进 Map（方案 §4.3）。
 *
 * 刻意不做：
 * - 不调 `harness.resume()`：在跑的票由 chancellor 的 inflight 恢复，重启后按"进程死了"结算；
 * - 四档开关见 flags.ts 的 `WORKER_RUNTIME`；
 * - 失败半径 = 整个服务进程（同进程的定义，不是能靠补丁消掉的缺陷，方案 §4.6）。
 */

const CTX = BACKGROUND_CONTEXT;

/** 每槽的票循环状态：共享的边界 / 上报等待 + 本票的出口与工作目录。 */
type HostTicketState = TicketRunState & {
	emit: (event: TicketEvent) => void;
	workDir: string;
};

export interface HostRunResult {
	ok: boolean;
	reason: string;
}

export interface HostWorkerOptions {
	/** 并发槽数；缺省读 `WORKER_HOST_SIZE`（默认 1，夹到 1–8）。 */
	size?: number;
	/** 库目录；缺省读 `WORKER_HOST_DB_DIR`（默认 `.data/worker-host`）。 */
	dbDir?: string;
	/** 每个 RunQueue 的排队上限；缺省 64（与池同值）。 */
	maxQueue?: number;
	/**
	 * 单测注入：替换真正跑票的那一步。注入后**不会**懒开 Harness / 建库，
	 * 只验队列选槽、事件转发与 say / abort 路由。
	 */
	runTicket?: (run: QueuedRun, handle: RunHandle) => Promise<RunResult>;
}

/**
 * `WORKER_HOST_SIZE` 解析：默认 1，只收 1–8 的整数；非法 / 越界一律回落 1
 * （host 与宿主同进程，默认按一个池槽的并发保 `/chat` 延迟，方案 §4.5）。
 */
export function hostWorkerSize(env: Record<string, string | undefined> = process.env): number {
	const raw = env.WORKER_HOST_SIZE;
	if (raw === undefined || raw.trim() === "") return 1;
	const value = Number(raw);
	if (!Number.isFinite(value)) return 1;
	const size = Math.floor(value);
	return size >= 1 && size <= 8 ? size : 1;
}

/** 库目录：`WORKER_HOST_DB_DIR` 默认 `.data/worker-host`，按启动 cwd 解析（与池 supervisor 同口径）。 */
export function hostDbDir(env: Record<string, string | undefined> = process.env): string {
	return path.resolve(process.cwd(), env.WORKER_HOST_DB_DIR?.trim() || ".data/worker-host");
}

/**
 * 这一票模型的上下文窗口：复用宿主 `contextWindowsByRef()` 的供应商目录
 * （键是 `${providerId}/${modelId}`，按模型 id 跨供应商取第一个登记值）。
 * faux / 未配置 → 空表 → 回落 200000（与池 `contextWindowOf` 同值）。
 */
function contextWindowOf(modelId: string): number {
	const windows = contextWindowsByRef();
	for (const [key, window] of windows) {
		if (!key.endsWith(`/${modelId}`)) continue;
		if (Number.isFinite(window) && window > 0) return window;
	}
	return 200_000;
}

export class HostWorkerSupervisor {
	private readonly queues: RunQueue[];
	private readonly ticketQueues = new Map<string, RunQueue>();
	private readonly states = new Map<number, HostTicketState>();
	private readonly dbDir: string;
	private readonly injectedRunTicket?: HostWorkerOptions["runTicket"];
	private cursor = 0;

	// 懒开：首次 run 才建库 / 开 Harness，启动时零副作用（方案 §4.1）。
	private harness: Harness | null = null;
	private harnessReady: Promise<Harness> | null = null;
	private models: ReturnType<typeof createPoolModels>["models"] | null = null;
	private armFaux: ((factory: Parameters<NonNullable<ReturnType<typeof createPoolModels>["armFaux"]>>[0]) => void) | null =
		null;
	private registry: Registry | null = null;
	/** 最近一票的模型窗口 / 模型键：`HarnessOptions.settings` 是全局的，按最后一次配置取。 */
	private lastContextWindow = 200_000;
	private lastModelKey = "";

	constructor(options: HostWorkerOptions = {}) {
		const size = options.size ?? hostWorkerSize();
		this.dbDir = options.dbDir ?? hostDbDir();
		this.injectedRunTicket = options.runTicket;
		const maxQueue = options.maxQueue;
		this.queues = Array.from(
			{ length: size },
			() =>
				new RunQueue({
					runTicket: (run, handle) =>
						this.injectedRunTicket
							? this.injectedRunTicket(run, handle)
							: this.runTicket(run, handle),
					...(maxQueue !== undefined ? { maxQueue } : {}),
				}),
		);
	}

	/** 槽数（排障 / 日志用）。 */
	get size(): number {
		return this.queues.length;
	}

	async run(
		run: QueuedRun,
		onEvent: (event: TicketEvent) => void,
		signal?: AbortSignal,
	): Promise<HostRunResult> {
		if (signal?.aborted) return { ok: false, reason: "aborted" };
		const { queue, result } = this.place(run);
		if (!result.accepted) return { ok: false, reason: result.reason };
		const ticketId = run.ticketId;

		return new Promise<HostRunResult>((resolve) => {
			let done = false;
			let unsubscribe: (() => void) | null = null;
			function onAbort(): void {
				queue.abort(ticketId);
			}
			const finish = (value: HostRunResult): void => {
				if (done) return;
				done = true;
				unsubscribe?.();
				signal?.removeEventListener("abort", onAbort);
				if (this.ticketQueues.get(ticketId) === queue) this.ticketQueues.delete(ticketId);
				resolve(value);
			};
			// 先订阅：队列会同步回放缓冲，晚订阅不会漏掉前面的事件（run-queue.ts 的既有语义）。
			unsubscribe = queue.subscribe(ticketId, (event) => {
				try {
					onEvent(event);
				} catch {
					// 订阅者异常不能反噬队列 / 监督者
				}
				if (event.type === "settled") finish({ ok: event.ok, reason: event.reason });
			});
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	async say(
		ticketId: string,
		text: string,
		mode: "steer" | "followUp" = "steer",
	): Promise<{ ok: boolean; message?: string }> {
		const queue = this.ticketQueues.get(ticketId);
		if (!queue) return { ok: false, message: `票 ${ticketId} 不在跑` };
		return queue.say(ticketId, text, mode);
	}

	async abort(ticketId: string): Promise<{ ok: boolean; message?: string }> {
		const queue = this.ticketQueues.get(ticketId);
		if (!queue) return { ok: false, message: `票 ${ticketId} 不在跑` };
		return queue.abort(ticketId);
	}

	/**
	 * 关掉懒开的 Harness（服务退出 / 探针收尾）。没开过就什么都不做；
	 * 幂等：重复调用不重复 close。
	 */
	async close(): Promise<void> {
		const harness = this.harness;
		this.harness = null;
		this.harnessReady = null;
		this.states.clear();
		if (!harness) return;
		try {
			await harness.close(CTX);
		} catch (error) {
			console.error(
				`[host] 关闭 Harness 失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	// ---- 选槽 --------------------------------------------------------------
	/**
	 * 轮询选一个队列并投递。先试这票原来所在的队列（重派同号要落回原槽），
	 * 再从游标往后逐个试；都满才回失败。
	 */
	private place(run: QueuedRun): { queue: RunQueue; result: EnqueueResult } {
		const existing = this.ticketQueues.get(run.ticketId);
		const start = this.cursor;
		this.cursor = (this.cursor + 1) % this.queues.length;
		const order: RunQueue[] = [];
		if (existing) order.push(existing);
		for (let i = 0; i < this.queues.length; i += 1) {
			const queue = this.queues[(start + i) % this.queues.length]!;
			if (!order.includes(queue)) order.push(queue);
		}
		let last: EnqueueResult = { accepted: false, reason: "queue_full" };
		for (const queue of order) {
			const result = queue.enqueue(run);
			if (result.accepted) {
				this.ticketQueues.set(run.ticketId, queue);
				return { queue, result };
			}
			last = result;
			// duplicate = 这张票已经在这个队列里跑着，换槽只会造成第二份执行。
			if (result.reason === "duplicate") break;
		}
		return { queue: order[0]!, result: last };
	}

	// ---- 懒开 Harness -------------------------------------------------------

	private ensureHarness(): Promise<Harness> {
		if (this.harness) return Promise.resolve(this.harness);
		this.harnessReady ??= this.openHarness();
		return this.harnessReady;
	}

	private async openHarness(): Promise<Harness> {
		const { models, armFaux } = createPoolModels(process.env);
		this.models = models;
		this.armFaux = armFaux ?? null;

		const registry = buildPoolRegistry({
			// host 并发多票：按会话号路由，取不到（票已结算 / 空闲）= 空数组 = 一律 block。
			dirsOf: (conversationId) =>
				conversationId === undefined ? [] : (this.states.get(conversationId)?.dirs ?? []),
			bashTimeoutSeconds: bashTimeoutSeconds(process.env),
			submitEscalation: (conversationId, input) => {
				const state = conversationId === undefined ? undefined : this.states.get(conversationId);
				if (!state) return { ok: false, message: "当前没有在跑的票" };
				// 2026-12-10 收敛：默认「发消息 + 结束本轮」，与池同语义。
				const endsTurn = questionEndsTurn(process.env);
				state.emit({
					type: "escalation",
					escalation: { ...input, escalationId: randomUUID(), ...(endsTurn ? { endsTurn: true } : {}) },
				});
				if (endsTurn) {
					state.escalation.asked = { question: input.question, context: input.context };
					return { ok: true, endsTurn: true };
				}
				// 回滚形态：主循环停在"等答复"，不自动接续轮（与池同语义）。
				state.escalation.pending = true;
				return { ok: true };
			},
			submitReply: (conversationId, input) => {
				const state = conversationId === undefined ? undefined : this.states.get(conversationId);
				if (!state) return { ok: false, message: "当前没有在跑的票" };
				state.emit({
					type: "agent_message",
					message: workerMessageOf({
						ticketId: state.ticketId,
						messageKind: input.messageKind,
						body: input.body,
						...(state.messageOwner ? { owner: state.messageOwner } : {}),
					}),
					direction: "in",
				});
				return { ok: true };
			},
			emitWork: (conversationId, step) => {
				if (conversationId === undefined) return;
				this.states.get(conversationId)?.emit({ type: "work", work: step });
			},
			// 任务账单（2026-12-20）：用量与工具调用走事件流回宿主落库（只含数字/枚举）。
			emitBill: (conversationId, bill) => {
				if (conversationId === undefined) return;
				this.states.get(conversationId)?.emit({ type: "bill", bill });
			},
			releaseConversation: (conversationId) => {
				this.states.delete(conversationId);
			},
		});
		this.registry = registry;

		const harness = await Harness.open(
			await openNodeSqliteStorage(path.join(this.dbDir, "host.sqlite")),
			{
				models: () => this.models ?? models,
				registry,
				// 关键：按会话的 cwd 建环境，不看进程级"当前票"——并发两票时 cwd 不能串。
				env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? process.cwd() }),
				// 全局设置只能取最后一次配置的窗口（与池的单票假设一致；并发不同窗口见下方注释）。
				settings: () =>
					poolHarnessSettings(process.env, this.lastContextWindow, this.lastModelKey),
				onReport: (report) => {
					const detail = report.error instanceof Error ? report.error.message : String(report.error);
					console.error(`[host] ${report.kind}: ${detail}`);
				},
			},
			CTX,
		);
		this.harness = harness;
		return harness;
	}

	/**
	 * 真正跑一票：模型按这一票现配（与池同一条供应商配置），再交给共享的跑票循环。
	 *
	 * 已知边界（方案 §4.5 之外的实现限制）：`configurePoolModel` 写的是同一个
	 * `pool-bailian` provider，`settings` 也是全局一份。`WORKER_HOST_SIZE>1` 且两票
	 * **模型不同**时会互相覆盖——默认 1 不受影响，调大并发前要先确认模型一致。
	 */
	private async runTicket(run: QueuedRun, handle: RunHandle): Promise<RunResult> {
		let harness: Harness;
		try {
			harness = await this.ensureHarness();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`[host] 打开 Harness 失败: ${message.slice(0, 200)}`);
			return { ok: false, reason: message.slice(0, 200) };
		}
		const models = this.models;
		const registry = this.registry;
		if (!models || !registry) {
			return { ok: false, reason: "host Harness 未就绪" };
		}

		let model;
		try {
			const modelId = (run.model ?? "").trim() || "deepseek-v4.1-flash";
			this.lastContextWindow = contextWindowOf(modelId);
			model = configurePoolModel(
				models,
				run.model,
				process.env,
				run.modelRoute,
				this.lastContextWindow,
			);
			this.lastModelKey = `${model.provider}/${model.modelId}`;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`[host] ticket=${run.ticketId} failed: ${message.slice(0, 200)}`);
			return { ok: false, reason: message.slice(0, 200) };
		}

		const result = await runTicketOnHarness({
			harness,
			registry,
			ctx: CTX,
			run,
			handle,
			model,
			// host 票读宿主人设（2026-12-05 双运行时方案 §六）：与池文件分开，缺文件回内置默认。
			persona: readWorkerPersona(process.env, "host"),
			logPrefix: "[host]",
			bind: (conversationId, state) => {
				this.states.set(conversationId, { ...state, emit: handle.emit, workDir: run.workDir });
			},
			unbind: (conversationId) => {
				this.states.delete(conversationId);
				releasePoolConversation(registry, conversationId);
			},
			sessionExtra: { runtime: "host" },
			...(this.armFaux ? { armFaux: this.armFaux } : {}),
			sessionDir: run.dir,
			agentCwd: run.workDir,
		});
		return result;
	}
}
