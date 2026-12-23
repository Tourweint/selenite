import path from "node:path";
import process from "node:process";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";

import { Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { serve } from "@hono/node-server";

import { RunQueue, type QueuedRun, type RunHandle, type RunResult, type TicketEvent } from "./run-queue.ts";
import { createPoolServer } from "./pool-server.ts";
import { buildPoolRegistry, releasePoolConversation } from "./pool-tools.ts";
import {
  buildWorkerExtraTools,
  createWorkerMcpHttpClient,
  type WorkerMcpCall,
} from "./worker-expanded.ts";
import type { WorkerMcpToolDef } from "../mcp-tools.ts";
import { bashTimeoutSeconds, poolHarnessSettings, questionEndsTurn } from "./pool-settings.ts";
import { createPoolModels, configurePoolModel } from "./pool-models.ts";
import { runTicketOnHarness, type TicketRunState } from "./run-ticket.ts";
import { workerMessageOf } from "../worker-message.ts";
import { readWorkerPersona } from "../worker-persona.ts";

/**
 * 池进程入口（P2 骨架，设计文档 §4.3 / §5.2 / §5.9）。
 *
 * 一个进程 = 一条长度 1 的队列 + 一个常开 Harness：每票建独立会话、跑完关会话，
 * 下一票来了串行接着跑。HTTP 面在 `pool-server.ts`、队列状态机在 `run-queue.ts`，
 * 这里只做装配：env 读数、storage / models / registry / harness 的接线、续行主循环、优雅退出。
 *
 * 崩溃后**不** resume 半截会话（由宿主按票重派，方案 §4.5）。
 */

const CTX = BACKGROUND_CONTEXT;

const poolIndex = Number(process.env.WORKER_POOL_INDEX ?? 0) || 0;
const dbDir = process.env.WORKER_POOL_DB_DIR?.trim() || ".data/worker-pool";
const token = process.env.WORKER_POOL_TOKEN?.trim() ?? "";
const port = Number(process.env.WORKER_POOL_PORT ?? 0) || 0;

/**
 * 池进程的"当前票"：共享跑票状态（边界目录 / 上报等待）加上本进程自己的出口与工作目录。
 * 池串行，一次只有一张；host 运行时并发多票，会把这些按会话号放进 Map。
 */
type PoolCurrentTicket = TicketRunState & {
	emit: (event: TicketEvent) => void;
	/** Harness env 的 cwd 每票现取（同旧 CurrentTicket.workDir）。 */
	workDir: string;
};
/** 正在跑的那一票；工具边界、faux 脚本、escalate 出口都靠它取"当前"。 */
let current: PoolCurrentTicket | null = null;

/**
 * 池进程启动时从宿主内部 API 拉本票白名单 MCP 工具定义（2026-12-22 方案 A）。
 * 池进程不持 MCP 配置 / 连接；拉不到（宿主未起 / 鉴权失败 / 无白名单）就回空集，
 * 不影响其余工具面。
 */
async function loadPoolWorkerMcp(): Promise<{ defs: WorkerMcpToolDef[]; call: WorkerMcpCall | undefined }> {
	const baseUrl = process.env.WORKER_HOST_URL?.trim();
	const token = process.env.AGENT_TOKEN?.trim() ?? "";
	if (!baseUrl) return { defs: [], call: undefined };
	try {
		const res = await fetch(`${baseUrl}/api/v1/agent/worker-mcp/tools?runtime=pool`, {
			headers: { authorization: token ? `Bearer ${token}` : "" },
		});
		if (!res.ok) return { defs: [], call: undefined };
		const body = (await res.json().catch(() => null)) as { tools?: unknown };
		const defs = Array.isArray(body.tools)
			? (body.tools as WorkerMcpToolDef[]).filter(
					(def) => def && typeof def.name === "string" && typeof def.serverId === "string",
				)
			: [];
		return { defs, call: createWorkerMcpHttpClient(baseUrl, token) };
	} catch {
		return { defs: [], call: undefined };
	}
}

async function main(): Promise<void> {
	if (!token) {
		console.error("[pool] WORKER_POOL_TOKEN 为空：只监听回环、不校验鉴权（仅本机调试）");
	}

	await mkdir(dbDir, { recursive: true });
	const storage = await openNodeSqliteStorage(path.join(dbDir, `pool-${poolIndex}.sqlite`));

	// faux 脚本按票现取 taskDir：工厂里读 current，不能烘焙成启动时的 cwd。
	// `armFaux` 每票开工前重装一次——faux 的 setResponses 不重置 callCount，
	// 跨票复用会让第二票跳到"收尾话"分支（2026-11-22 冒烟实测）。
	const { models, armFaux } = createPoolModels(process.env);

	let currentModel = { provider: "pool-bailian", modelId: "" };
	let currentContextWindow = 200_000;

	// 扩容工具（ls/glob/grep、skill、web_search、白名单 MCP 代理）：目录边界按当前票现取；
	// MCP 走 HTTP 回调宿主（方案 A），池进程不建连接。
	const poolMcp = await loadPoolWorkerMcp();
	const extra = buildWorkerExtraTools({
		env: process.env,
		rootsOf: () => current?.dirs ?? [],
		workDirOf: () => current?.workDir ?? process.cwd(),
		mcpDefs: poolMcp.defs,
		mcpCall: poolMcp.call,
	});

	const registry = buildPoolRegistry({
		// 池进程串行跑票、一次只有一张"当前票"：忽略会话号，行为与旧的 currentDirs 闭包等价。
		// host 运行时并发多票时才会按 conversationId 路由（2026-12-05 双运行时方案 §4.3）。
		dirsOf: () => current?.dirs ?? [],
		...extra,
		bashTimeoutSeconds: bashTimeoutSeconds(process.env),
		submitEscalation: async (_conversationId, input) => {
			if (!current) return { ok: false, message: "当前没有在跑的票" };
			const state = current;
			// 2026-12-15 档 1：问题同时写进工人自己的执行会话（无 model），并与对外事件
			// 共享同一个 messageId；owner 会话由 escalation 投影写入同 id 的消息。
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
						`[pool] 自写问题进执行会话失败 ticket=${state.ticketId.slice(0, 12)}: ${
							error instanceof Error ? error.message.slice(0, 120) : "unknown"
						}`,
					);
				}
			}
			// 2026-12-10 收敛：默认「发消息 + 结束本轮」——事件照发（宿主路由 / 唤醒不变），
			// 但不再让 worker 挂起等答复；工具据 endsTurn 带 control.terminate 收掉本轮，
			// 主循环补 blocked REPORT 后释放槽位。答复由宿主投回、同一会话新起一轮。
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
			// 回滚形态：主循环停在"等答复"，不自动接续轮（与 worker-main 同语义）。
			state.escalation.pending = true;
			return { ok: true };
		},
		submitReply: async (_conversationId, input) => {
			if (!current) return { ok: false, message: "当前没有在跑的票" };
			const state = current;
			// 收件人由运行时绑定（线程 owner），模型改不了；消息经事件流回到宿主落库，不唤醒。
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
						`[pool] 自写回复进执行会话失败 ticket=${state.ticketId.slice(0, 12)}: ${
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
		emitWork: (_conversationId, step) => {
			current?.emit({ type: "work", work: step });
		},
		// 任务账单（2026-12-20）：用量与工具调用走事件流回宿主落库（只含数字/枚举）。
		emitBill: (_conversationId, bill) => {
			current?.emit({ type: "bill", bill });
		},
	});

	const harness = await Harness.open(
		storage,
		{
			models: () => models,
			registry,
			env: () => new NodeExecutionEnv({ cwd: current?.workDir ?? process.cwd() }),
			// 函数形态：同进程串行跑下一票时按那一票的模型窗口重算，而不是沿用上一票的。
			settings: () =>
				poolHarnessSettings(
					process.env,
					currentContextWindow,
					`${currentModel.provider}/${currentModel.modelId}`,
				),
			onReport: (report) => {
				const detail = report.error instanceof Error ? report.error.message : String(report.error);
				console.error(`[pool] ${report.kind}: ${detail}`);
			},
		},
		CTX,
	);
	// 刻意不调 harness.resume()：崩溃后由宿主 supervisor 按票重派，见方案 §4.5。

	const runTicket = async (run: QueuedRun, handle: RunHandle): Promise<RunResult> => {
		// 跨供应商：route 只带 baseUrl + keyEnv，密钥从本进程 env 现读（值不过 HTTP）。
		// 上下文窗口按**这一票的模型**取供应商目录元数据（写死一个值会让小窗口模型
		// 永远压不到、最后撞 400）。目录读不到才回落 200000（宿主缺省同值）。
		// 模型目录是池进程自己的装配面（faux / 真实 provider / 按票 route），共享跑票循环只收结果。
		try {
			const windowModelId =
				(run.model ?? "").trim() ||
				(process.env.CHANCELLOR_LLM_MODEL ?? process.env.LLM_MODEL ?? "deepseek-v4.1-flash").trim();
			currentContextWindow = contextWindowOf(windowModelId);
			currentModel = configurePoolModel(
				models,
				run.model,
				process.env,
				run.modelRoute,
				currentContextWindow,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`[pool] ticket=${run.ticketId} failed: ${message.slice(0, 200)}`);
			return { ok: false, reason: message.slice(0, 200) };
		}
		return runTicketOnHarness({
			harness,
			registry,
			ctx: CTX,
			run,
			handle,
			model: currentModel,
			// 池票读池人设（2026-12-05 双运行时方案 §六）：host 票由 host-worker 传 host 人设。
			persona: readWorkerPersona(process.env, "pool"),
			// 注入段覆盖也按档读（2026-12-17 九段可编辑）：池只读池文件。
			runtime: "pool",
			logPrefix: "[pool]",
			bind: (_conversationId, state) => {
				current = { ...state, emit: handle.emit, workDir: run.workDir };
			},
			unbind: (conversationId) => {
				current = null;
				releasePoolConversation(registry, conversationId);
			},
			sessionExtra: { poolIndex },
			// 会话在池库；旧票没有这个字段时读取方按 runtime / 旧路径处理。
			store: "pool",
			...(armFaux ? { armFaux } : {}),
			sessionDir: run.dir,
		});
	};

	const queue = new RunQueue({
		runTicket,
		maxQueue: Number(process.env.WORKER_POOL_QUEUE_MAX ?? 64) || 64,
	});
	const { app, close } = createPoolServer({
		queue,
		token,
		poolIndex,
		rssMb: () => Math.round(process.memoryUsage().rss / 1048576),
	});

	const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info) => {
		process.stdout.write(`[pool] ready port=${info.port} index=${poolIndex}\n`);
	});

	let shuttingDown = false;
	const shutdown = async (signal: string): Promise<void> => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.log(`[pool] ${signal} 收到，收尾退出`);
		try {
			close();
			server.close();
			await harness.close(CTX);
		} catch (error) {
			console.error(`[pool] 关闭失败: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			process.exit(0);
		}
	};
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));

	// 孤儿保护：宿主被强杀（Windows 上 taskkill / 壳崩溃很常见）时子进程不会自动退出，
	// 池进程会一直占着 pool-<n>.sqlite。每 5 秒确认父进程还在，父没了立即自退
	// （与 worker-main 的 parentAlive 同口径）。
	const parentWatch = setInterval(() => {
		try {
			if (process.ppid <= 0) throw new Error("no parent");
			process.kill(process.ppid, 0);
		} catch {
			clearInterval(parentWatch);
			void shutdown("parent-gone");
		}
	}, 5_000);
	parentWatch.unref?.();
}

/**
 * 这一票模型的上下文窗口（读 `.data/providers.json` 的 `modelMeta`）。
 *
 * 池进程 cwd 可能是 `apps/server`（桌面壳）也可能是 `ts/`（手工起），三种落点都试。
 * 读不到 / 模型未登记 → 回落 200000（与宿主 `CUSTOM_CONTEXT_WINDOW` 同值）。
 * 缓存一次：同一池进程里 providers.json 不会每票变。
 */
let contextCatalog: Array<Record<string, unknown>> | null = null;

function contextWindowOf(modelId: string): number {
	if (contextCatalog === null) {
		contextCatalog = [];
		for (const candidate of [
			".data/providers.json",
			"apps/server/.data/providers.json",
			"../.data/providers.json",
		]) {
			try {
				const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
				const list = Array.isArray(parsed)
					? parsed
					: (parsed as { providers?: unknown })?.providers;
				if (Array.isArray(list)) {
					contextCatalog = list as Array<Record<string, unknown>>;
					break;
				}
			} catch {
				// 试下一个落点
			}
		}
	}
	for (const entry of contextCatalog) {
		const metas = entry.modelMeta as Record<string, { contextWindow?: unknown }> | undefined;
		const window = metas?.[modelId]?.contextWindow;
		if (typeof window === "number" && Number.isFinite(window) && window > 0) return window;
	}
	return 200_000;
}

main().catch((error: unknown) => {
	console.error(
		`[pool] fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
	);
	process.exitCode = 1;
});