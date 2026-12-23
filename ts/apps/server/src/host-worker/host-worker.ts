import path from "node:path";
import process from "node:process";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { Harness, type Conversation, type ConversationId, type Registry } from "@earendil-works/pi-durable";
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
import { buildWorkerExtraTools } from "../pool/worker-expanded.ts";
import {
	callWorkerMcpTool,
	filterWorkerMcpDefs,
	loadMcpTools,
	workerMcpDefinitions,
} from "../mcp-tools.ts";
import { workerMcpEnabled } from "@lifediary/core/flags";
import { workerToolsPayload } from "../worker-tools.ts";
import { bashTimeoutSeconds, poolHarnessSettings, questionEndsTurn } from "../pool/pool-settings.ts";
import { createPoolModels, configurePoolModel } from "../pool/pool-models.ts";
import { runTicketOnHarness, type TicketRunState } from "../pool/run-ticket.ts";
import { workerMessageOf } from "../worker-message.ts";
import { contextWindowsByRef } from "@lifediary/llm";
import { readWorkerPersona } from "../worker-persona.ts";
import { Chats, TASK_CONVERSATION_PREFIX } from "@lifediary/agent/agent/shared.ts";
import {
	ensureMainWorkerExtension,
	getHarness,
	lifediaryExt,
	registryOfHarness,
} from "@lifediary/agent/agent/lifecycle.ts";
import { ensureChatIdentityOn, openOrCreateChatOn } from "@lifediary/agent/agent/session-open.ts";
import {
	planTaskSessionModel,
	type TaskSessionModelSpec,
} from "@lifediary/agent/agent/task-session-model.ts";
import type { InstalledWorkerExtension } from "@lifediary/agent/agent/worker-extension.ts";
import { markTaskSession } from "@lifediary/agent/unattended.ts";
import { sessionStoreHint } from "@lifediary/chancellor/employee/session-store";
import { hostMainExecutionEnabled } from "../task-session-unify.ts";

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

/** 主 Harness 的跑票依赖（切片 B 第一步）：库、registry、已安装的工人扩展。 */
export interface HostMainRuntime {
	harness: Harness;
	registry: Registry;
	worker: InstalledWorkerExtension;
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
	/** 单测注入：替换主 Harness 运行时（默认 `getHarness()` + 主 registry 工人扩展）。 */
	mainRuntime?: () => Promise<HostMainRuntime>;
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

// ── 执行选路（2026-12-12 切片 B 第一步）────────────────────────────────────

type SessionFileRead =
	| { kind: "missing" }
	| { kind: "bad" }
	| { kind: "ok"; hint: ReturnType<typeof sessionStoreHint>; conversationId?: number };

/** 读任务目录里的 `session.json`；坏 JSON 与文件缺失分开，坏文件按旧库处理。 */
function readSessionFile(taskDir: string): SessionFileRead {
	const file = path.join(taskDir, "session.json");
	if (!existsSync(file)) return { kind: "missing" };
	try {
		const record = JSON.parse(readFileSync(file, "utf8")) as {
			conversationId?: unknown;
			store?: unknown;
			runtime?: unknown;
		};
		const conversationId = Number(record.conversationId);
		return {
			kind: "ok",
			hint: sessionStoreHint(record),
			...(Number.isInteger(conversationId) && conversationId > 0
				? { conversationId }
				: {}),
		};
	} catch {
		return { kind: "bad" };
	}
}

/** 票面任务数：`runs/<ticketId>/plan.json` 的 `tasks`。读不到 = null（按旧库）。 */
function ticketTaskCount(taskDir: string): number | null {
	try {
		const plan = JSON.parse(
			readFileSync(path.join(path.dirname(taskDir), "plan.json"), "utf8"),
		) as { tasks?: unknown };
		return Array.isArray(plan.tasks) ? plan.tasks.length : null;
	} catch {
		return null;
	}
}

export type HostExecutionRoute =
	/** 主 Harness：`task-<票号>` 执行（`resumeConversationId` 来自 session.json store=main）。 */
	| { route: "main"; resumeConversationId?: number }
	/** 旧 `host.sqlite`：旧票 / 多 task / 开关关 / 无法判断。 */
	| { route: "host"; reason: string }
	/** 显式标记属于主库但会话号坏了：不猜、不回退旧库。 */
	| { route: "fail"; reason: string };

/**
 * 这一票用哪个 Harness 跑（2026-12-12 切片 B 第一步）。
 *
 * 规则（顺序即优先级）：
 * 1. 票面 `plan.json` 的任务数 > 1：多 task 票一律旧库（硬规则，先于 session 标记）；
 * 2. `session.json store:"main"`：续跑主 Harness 的 `task-<票号>` 会话（显式标记优先，
 *    与开关无关——切回 off 也不能把已有主库会话续到旧库去）；
 * 3. 已有 `session.json`（store=host / 旧票无标记 / 他库）：旧库，不猜；
 * 4. 没有 `session.json`（新票）+ 单 task + 开关 `host-main`（2026-12-12 起缺省）：主 Harness；
 * 5. 其余（开关 off / host-read / 读不到 plan）：旧库，行为与切片前一致。
 */
export function planHostTicketRoute(
	run: Pick<QueuedRun, "dir">,
	env: NodeJS.ProcessEnv = process.env,
): HostExecutionRoute {
	const session = readSessionFile(run.dir);
	// 多 task 是硬规则（票面拆过的单永远不进主库），先于 session 标记判。
	const tasks = ticketTaskCount(run.dir);
	if (tasks !== null && tasks > 1) return { route: "host", reason: "multi_task" };
	if (session.kind === "ok" && session.hint.kind === "store" && session.hint.store === "main") {
		return session.conversationId !== undefined
			? { route: "main", resumeConversationId: session.conversationId }
			: { route: "fail", reason: "bad_main_session" };
	}
	if (session.kind === "bad") return { route: "host", reason: "bad_session" };
	if (session.kind === "ok") {
		return {
			route: "host",
			reason: session.hint.kind === "legacy" ? "legacy_session" : "other_store",
		};
	}
	// 到这里 session 一定是 missing：新票。
	if (!hostMainExecutionEnabled(env)) return { route: "host", reason: "switch_off" };
	if (tasks === 1) return { route: "main" };
	return { route: "host", reason: tasks === null ? "no_plan" : "not_single_task" };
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
	/** 旧 `host.sqlite` 的按会话表。 */
	private readonly states = new Map<number, HostTicketState>();
	/**
	 * 主 Harness 的按会话表（2026-12-12 切片 B 第一步）。与 `states` 分开：
	 * 两个库的自增 id 各有自己的空间，同一个数字可能同时属于两张票。
	 */
	private readonly mainStates = new Map<number, HostTicketState>();
	private readonly dbDir: string;
	private readonly injectedRunTicket?: HostWorkerOptions["runTicket"];
	private readonly injectedMainRuntime?: HostWorkerOptions["mainRuntime"];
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
		this.injectedMainRuntime = options.mainRuntime;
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
		this.mainStates.clear();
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

	/**
	 * host 侧扩容工具装配（2026-12-22 扩容 §三）：目录边界按会话号路由；MCP 白名单取
	 * host 档 `worker-tools.json`，定义来自宿主已加载表，调用直连宿主执行函数（不过 HTTP）。
	 */
	private hostExtraTools(states: Map<number, HostTicketState>): ReturnType<typeof buildWorkerExtraTools> {
		const whitelist = workerToolsPayload(process.env, "host").mcpServers;
		const defs = filterWorkerMcpDefs([...workerMcpDefinitions().values()], whitelist);
		return buildWorkerExtraTools({
			env: process.env,
			rootsOf: (conversationId) =>
				conversationId === undefined ? [] : (states.get(conversationId)?.dirs ?? []),
			workDirOf: (conversationId) =>
				(conversationId === undefined ? undefined : states.get(conversationId)?.workDir) ?? process.cwd(),
			mcpDefs: defs,
			mcpCall: callWorkerMcpTool,
		});
	}

	/**
	 * 一份 registry 依赖：按**给定的**按会话表路由（旧 host 库 / 主 Harness 各一份）。
	 * 闭包里只拿 Map 引用，不拿"当前票"——票结束时表自然清。
	 */
	private workerDeps(states: Map<number, HostTicketState>): Parameters<typeof buildPoolRegistry>[0] {
		return {
			// host 并发多票：按会话号路由，取不到（票已结算 / 空闲）= 空数组 = 一律 block。
			dirsOf: (conversationId) =>
				conversationId === undefined ? [] : (states.get(conversationId)?.dirs ?? []),
			// 扩容工具（ls/glob/grep、skill、web_search、白名单 MCP 代理）；host 同进程直调宿主 MCP。
			...this.hostExtraTools(states),
			bashTimeoutSeconds: bashTimeoutSeconds(process.env),
			submitEscalation: async (conversationId, input) => {
				const state = conversationId === undefined ? undefined : states.get(conversationId);
				if (!state) return { ok: false, message: "当前没有在跑的票" };
				// 2026-12-15 档 1：问题同时写进当前执行会话（无 model），与对外事件共享 messageId。
				const message = workerMessageOf({
					ticketId: state.ticketId,
					messageKind: "question",
					body: input.question,
					...(state.messageOwner ? { owner: state.messageOwner } : {}),
				});
				if (state.appendSelfMessage) {
					try {
						await state.appendSelfMessage(message);
					} catch (error) {
						console.warn(
							`[host] 自写问题进执行会话失败 ticket=${state.ticketId.slice(0, 12)}: ${
								error instanceof Error ? error.message.slice(0, 120) : "unknown"
							}`,
						);
					}
				}
				// 2026-12-10 收敛：默认「发消息 + 结束本轮」，与池同语义。
				const endsTurn = questionEndsTurn(process.env);
				state.emit({
					type: "escalation",
					escalation: {
						...input,
						escalationId: randomUUID(),
						...(endsTurn ? { endsTurn: true } : {}),
						messageId: message.messageId,
					},
				});
				if (endsTurn) {
					state.escalation.asked = { question: input.question, context: input.context };
					return { ok: true, endsTurn: true };
				}
				// 回滚形态：主循环停在"等答复"，不自动接续轮（与池同语义）。
				state.escalation.pending = true;
				return { ok: true };
			},
			submitReply: async (conversationId, input) => {
				const state = conversationId === undefined ? undefined : states.get(conversationId);
				if (!state) return { ok: false, message: "当前没有在跑的票" };
				const message = workerMessageOf({
					ticketId: state.ticketId,
					messageKind: input.messageKind,
					body: input.body,
					...(state.messageOwner ? { owner: state.messageOwner } : {}),
				});
				if (state.appendSelfMessage) {
					try {
						await state.appendSelfMessage(message);
					} catch (error) {
						console.warn(
							`[host] 自写回复进执行会话失败 ticket=${state.ticketId.slice(0, 12)}: ${
								error instanceof Error ? error.message.slice(0, 120) : "unknown"
							}`,
						);
					}
				}
				state.emit({
					type: "agent_message",
					message,
					direction: "in",
				});
				return { ok: true };
			},
			emitWork: (conversationId, step) => {
				if (conversationId === undefined) return;
				states.get(conversationId)?.emit({ type: "work", work: step });
			},
			// 任务账单（2026-12-20）：用量与工具调用走事件流回宿主落库（只含数字/枚举）。
			emitBill: (conversationId, bill) => {
				if (conversationId === undefined) return;
				this.states.get(conversationId)?.emit({ type: "bill", bill });
			},
			releaseConversation: (conversationId) => {
				states.delete(conversationId);
			},
		};
	}

	private async openHarness(): Promise<Harness> {
		const { models, armFaux } = createPoolModels(process.env);
		this.models = models;
		this.armFaux = armFaux ?? null;

		// host 旧库独立 Harness 不走主 Harness 的 openHarness：worker 白名单非空且宿主
		// MCP 还没装配时先懒加载一次，让 hostExtraTools 拿得到定义（loadMcpTools 同配置幂等）。
		const hostWhitelist = workerToolsPayload(process.env, "host").mcpServers;
		if (
			hostWhitelist.length > 0 &&
			workerMcpEnabled(process.env) &&
			workerMcpDefinitions().size === 0
		) {
			await loadMcpTools();
		}
		const registry = buildPoolRegistry(this.workerDeps(this.states));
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
	 * 真正跑一票：先按 session.json / plan.json 选库（2026-12-12 切片 B 第一步），
	 * 再交给对应路径。off / 旧票 / 多 task 逐字节走 `runTicketOnHost`。
	 */
	private async runTicket(run: QueuedRun, handle: RunHandle): Promise<RunResult> {
		const route = planHostTicketRoute(run);
		if (route.route === "fail") {
			console.error(`[host] ticket=${run.ticketId} 主库会话标记损坏，按失败处理`);
			return { ok: false, reason: route.reason };
		}
		if (route.route === "main") {
			console.log(
				`[host] ticket=${run.ticketId} runtime=main${route.resumeConversationId !== undefined ? " resume" : ""}`,
			);
			return this.runTicketOnMain(run, handle, route.resumeConversationId);
		}
		return this.runTicketOnHost(run, handle);
	}

	/**
	 * 旧 `host.sqlite` 路径：模型按这一票现配（与池同一条供应商配置），再交给共享的跑票循环。
	 *
	 * 已知边界（方案 §4.5 之外的实现限制）：`configurePoolModel` 写的是同一个
	 * `pool-bailian` provider，`settings` 也是全局一份。`WORKER_HOST_SIZE>1` 且两票
	 * **模型不同**时会互相覆盖——默认 1 不受影响，调大并发前要先确认模型一致。
	 */
	private async runTicketOnHost(run: QueuedRun, handle: RunHandle): Promise<RunResult> {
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
			// 注入段覆盖按 host 档读（2026-12-17 九段可编辑）：不读池文件。
			runtime: "host",
			logPrefix: "[host]",
			bind: (conversationId, state) => {
				this.states.set(conversationId, { ...state, emit: handle.emit, workDir: run.workDir });
			},
			unbind: (conversationId) => {
				this.states.delete(conversationId);
				releasePoolConversation(registry, conversationId);
			},
			sessionExtra: { runtime: "host" },
			// 会话在 host 库；旧票缺 store 时读取方按 runtime:"host" 推断。
			store: "host",
			...(this.armFaux ? { armFaux: this.armFaux } : {}),
			sessionDir: run.dir,
			agentCwd: run.workDir,
		});
		return result;
	}

	/** 主 Harness 运行时：懒开主库 + 主 registry 的工人扩展（每 Harness 只装一次）。 */
	private async openMainRuntime(): Promise<HostMainRuntime> {
		const harness = await getHarness();
		const registry = registryOfHarness(harness);
		if (!registry) throw new Error("主 Harness registry 未就绪");
		const worker = await ensureMainWorkerExtension(harness, this.workerDeps(this.mainStates));
		return { harness, registry, worker };
	}

	/**
	 * 主 Harness 路径（2026-12-12 切片 B 第一步）：展示会话 = 执行会话，
	 * 外部 id 恒为 `task-<票号>`；首次建 / 续跑都先按 main 库的会话号（session.json）
	 * 打开，再在提交前把任务提示词 / 工具面 / 扩展 / 模型 / 推理档 / cwd 整套 configure。
	 */
	private async runTicketOnMain(
		run: QueuedRun,
		handle: RunHandle,
		resumeConversationId: number | undefined,
	): Promise<RunResult> {
		const modelId = (run.model ?? "").trim() || "deepseek-v4.1-flash";
		const spec: TaskSessionModelSpec = {
			...(run.model ? { model: run.model } : {}),
			...(run.modelRoute ? { route: run.modelRoute } : {}),
			...(run.reasoning ? { reasoning: run.reasoning } : {}),
			contextWindow: contextWindowOf(modelId),
		};
		let plan;
		try {
			plan = planTaskSessionModel(spec);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`[host] ticket=${run.ticketId} 主会话模型不可用: ${message.slice(0, 200)}`);
			return { ok: false, reason: message.slice(0, 200) };
		}
		if (!plan.model) {
			return { ok: false, reason: "主 Harness 执行会话没有可用模型" };
		}

		let runtime: HostMainRuntime;
		try {
			runtime = this.injectedMainRuntime
				? await this.injectedMainRuntime()
				: await this.openMainRuntime();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`[host] ticket=${run.ticketId} 主 Harness 不可用: ${message.slice(0, 200)}`);
			return { ok: false, reason: message.slice(0, 200) };
		}

		const externalId = `${TASK_CONVERSATION_PREFIX}${run.ticketId}`;
		const extensions = runtime.worker.extensionSelection(externalId, {
			...(lifediaryExt ? { without: [lifediaryExt] } : {}),
		});

		let conversation: Conversation | undefined;
		try {
			if (resumeConversationId !== undefined) {
				// 映射指向别的会话 = 票目录与主库对不上，宁可失败也不把两张单接在一起。
				const chats = await runtime.harness.snapshot(Chats, CTX);
				const mapped = chats?.byExternal?.[externalId];
				if (mapped !== undefined && mapped !== resumeConversationId) {
					return { ok: false, reason: "session_mapping_mismatch" };
				}
				const direct = await runtime.harness.conversation(
					resumeConversationId as ConversationId,
					CTX,
				);
				if (direct) {
					await ensureChatIdentityOn(runtime.harness, externalId, resumeConversationId, "task");
					markTaskSession(resumeConversationId);
					conversation = direct;
				}
			}
			if (!conversation) {
				// 新票：展示路径可能已经建过 `task-<票号>`；openOrCreate 复用并补齐身份表。
				const chat = await openOrCreateChatOn(
					runtime.harness,
					externalId,
					plan.model,
					"task",
					undefined,
					{ extensions },
				);
				conversation = chat.conversation;
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`[host] ticket=${run.ticketId} 主会话打开失败: ${message.slice(0, 200)}`);
			return { ok: false, reason: message.slice(0, 200) };
		}

		const runForTicket: QueuedRun =
			resumeConversationId !== undefined
				? { ...run, resumeConversationId }
				: run;
		const result = await runTicketOnHarness({
			harness: runtime.harness,
			registry: runtime.registry,
			ctx: CTX,
			run: runForTicket,
			handle,
			model: plan.model,
			persona: readWorkerPersona(process.env, "host"),
			// 主 Harness 同样是宿主内运行时（2026-12-17 九段可编辑）：段覆盖读 host 档。
			runtime: "host",
			logPrefix: "[host]",
			bind: (conversationId, state) => {
				this.mainStates.set(conversationId, { ...state, emit: handle.emit, workDir: run.workDir });
			},
			unbind: (conversationId) => {
				this.mainStates.delete(conversationId);
				releasePoolConversation(runtime.registry, conversationId);
			},
			sessionExtra: { runtime: "host" },
			// 主库（2026-12-12 切片 B 第一步）：数字 id 只在主 Harness 里有效。
			store: "main",
			sessionDir: run.dir,
			agentCwd: run.workDir,
			conversation,
			externalId,
			configure: {
				extensions,
				model: plan.model,
				thinkingLevel: plan.thinkingLevel ?? null,
				cwd: run.workDir,
			},
		});
		return result;
	}
}
