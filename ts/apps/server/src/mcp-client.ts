/**
 * 本地 MCP 客户端（2026-11-30 方案「本地 MCP 加载」§5.1 / §10）。
 *
 * 只做一件事：把若干条已校验的 server 配置连起来，暴露 `call(server, tool, args)`，
 * 并在进程退出时把 stdio 子进程收干净。**不生成工具面**（那是 mcp-tools 的事），
 * 也**不读配置文件**（那是 mcp-config 的事）。
 *
 * 连接策略（为什么这样）：
 *   - 所有 enabled server **并行**连接，每台自己的 `connectTimeoutMs`，整批总预算 8s；
 *     到点没连上的跳过并记 `timeout`——总管/执事启动不能被一台坏 server 拖住；
 *   - `tools/list` 每台 5s；失败 / 超时 / 零工具都只影响这一台；
 *   - 连接失败的 server 不挂工具，但状态留给 API/UI，不假装"它没有工具"。
 *
 * 日志纪律（AGENTS.md「密钥不进日志」「日志不含对话内容」）：只记 server id、耗时、
 * 错误类别枚举；command / args / env / headers / 原始错误正文一律不落日志。
 * API 的 `error` 字段也只回可读摘要，不回命令行。
 *
 * stdio 的 Windows shim 解析复用 chancellor 的 `resolveCliLauncher`（相对 import，
 * 与 `tools.ts` 引 chancellor 同一口径）：`npx` / `.cmd` shim 要解开才能真正起进程。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { spawn, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { resolveCliLauncher } from "../../../packages/chancellor/src/employee/cli.ts";
import {
	missingEnvVarsOf,
	resolveMcpServerValues,
	type McpAccess,
	type McpServerConfig,
	type McpTransport,
} from "./mcp-config.ts";

/** API / UI 的状态枚举（顺序不是优先级，只是类型集合）。 */
export type McpServerStatus =
	| "ready"
	/** 配置已启用，但当前进程还没装配（Harness 未打开）——不是连接失败。 */
	| "not-loaded"
	| "disabled"
	| "invalid-config"
	| "missing-env"
	| "timeout"
	| "failed"
	| "no-tools"
	| "truncated"
	| "schema-simplified";

export type McpErrorCategory =
	| "launcher"
	| "cwd"
	| "spawn"
	| "connect"
	| "handshake"
	| "list"
	| "call"
	| "timeout"
	| "closed"
	| "unknown";

export interface McpRemoteTool {
	name: string;
	description?: string;
	inputSchema: unknown;
}

/** 注册到工具面之后，给 API 展示的一条工具（name 是 mcp__ 前缀后的最终名）。 */
export interface McpToolState {
	name: string;
	description: string;
	tokens: number;
}

export interface McpServerRuntimeState {
	id: string;
	transport: McpTransport;
	enabled: boolean;
	access: McpAccess;
	status: McpServerStatus;
	toolCount: number;
	durationMs: number | null;
	error: string | null;
	tools: McpToolState[];
}

export interface McpConnectResult {
	server: McpServerConfig;
	status: McpServerStatus;
	error: string | null;
	durationMs: number;
	tools: McpRemoteTool[];
}

export interface McpProbeResult {
	ok: boolean;
	toolCount: number;
	tools: Array<{ name: string; description: string }>;
	durationMs: number;
	error: string | null;
}

interface OpenedSession {
	client: Client;
	transport: StdioClientTransport | StreamableHTTPClientTransport;
	/** stdio 才有；进程清理用。 */
	stdio: StdioClientTransport | null;
}

interface Session extends OpenedSession {
	server: McpServerConfig;
}

const DEFAULT_TOTAL_BUDGET_MS = 8000;
const TOOLS_LIST_TIMEOUT_MS = 5000;
const PROBE_TIMEOUT_MS = 15000;

/** 所有还活着的 stdio transport（含正在 connect 的、/test 的临时连接）。 */
const liveStdioTransports = new Set<StdioClientTransport>();
/** 主动关闭中的 transport：此时触发的 onclose 不是"中途断开"，不能把状态改成 failed。 */
const closingTransports = new WeakSet<object>();
let hooksInstalled = false;

/**
 * 进程级清理钩子（幂等）。
 *
 * `exit` 里只做同步 kill；SIGINT / SIGTERM 先 kill 再退出，退出码用 128+signal
 * （130 / 143），保留"被信号终止"的常规语义。不 await：这个路径上没人等得起。
 */
export function installMcpProcessHooks(): void {
	if (hooksInstalled) return;
	hooksInstalled = true;
	const killAll = (): void => {
		for (const transport of liveStdioTransports) {
			const pid = transport.pid;
			if (typeof pid === "number" && pid > 0) killTreeSync(pid);
		}
	};
	process.once("exit", killAll);
	process.once("SIGINT", () => {
		killAll();
		process.exit(130);
	});
	process.once("SIGTERM", () => {
		killAll();
		process.exit(143);
	});
}

export class McpManager {
	private readonly sessions = new Map<string, Session>();
	private readonly stateById = new Map<string, McpServerRuntimeState>();

	constructor() {
		installMcpProcessHooks();
	}

	/**
	 * 并行连接并拉工具清单。只有 enabled、校验通过、`${VAR}` 都能展开的 server 才该进来。
	 * 每台失败只落在自己的结果里，不 reject 整批。
	 */
	async connectAll(
		servers: readonly McpServerConfig[],
		options: { totalBudgetMs?: number; listTimeoutMs?: number } = {},
	): Promise<McpConnectResult[]> {
		const budget = AbortSignal.timeout(options.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS);
		const listTimeoutMs = options.listTimeoutMs ?? TOOLS_LIST_TIMEOUT_MS;
		// 先按配置顺序占位：连接完成顺序是并行的，UI 列表仍应稳定。
		for (const server of servers) {
			this.stateById.set(server.id, {
				id: server.id,
				transport: server.transport,
				enabled: server.enabled,
				access: server.access,
				status: "failed",
				toolCount: 0,
				durationMs: null,
				error: "尚未加载",
				tools: [],
			});
		}
		const results = await Promise.all(
			servers.map((server) => this.connectOne(server, budget, listTimeoutMs)),
		);
		for (const result of results) {
			// 极端窗口：connectOne 返回 ready 之后、这里写状态之前连接就断了。
			// 以 sessions 是否还在为准，别把死连接显示成"已连接"。
			const disconnected = result.status === "ready" && !this.sessions.has(result.server.id);
			this.stateById.set(result.server.id, {
				id: result.server.id,
				transport: result.server.transport,
				enabled: result.server.enabled,
				access: result.server.access,
				status: disconnected ? "failed" : result.status,
				toolCount: disconnected ? 0 : result.tools.length,
				durationMs: result.durationMs,
				error: disconnected ? "连接已断开" : result.error,
				tools: [],
			});
		}
		return results;
	}

	private async connectOne(
		server: McpServerConfig,
		budget: AbortSignal,
		listTimeoutMs: number,
	): Promise<McpConnectResult> {
		const started = Date.now();
		const serverTimeout = AbortSignal.timeout(server.connectTimeoutMs);
		const connectSignal = AbortSignal.any([serverTimeout, budget]);
		let session: OpenedSession | null = null;
		try {
			session = await openSession(server, connectSignal, {
				onDisconnected: (kind) => this.handleDisconnect(server.id, kind),
			});
			const listTimeout = AbortSignal.timeout(listTimeoutMs);
			const listSignal = AbortSignal.any([listTimeout, budget]);
			let listed: unknown;
			try {
				listed = await session.client.listTools(undefined, { signal: listSignal });
			} catch (error) {
				throw new ListToolsFailure(error, listTimeout.aborted || budget.aborted);
			}
			const tools = normalizeTools(listed);
			const durationMs = Date.now() - started;
			if (tools.length === 0) {
				await closeSession(session);
				logMcpEvent(server.id, "no-tools", durationMs);
				return {
					server,
					status: "no-tools",
					error: "连接成功，但没有可用的工具",
					durationMs,
					tools: [],
				};
			}
			this.sessions.set(server.id, { ...session, server });
			logMcpEvent(server.id, "ready", durationMs);
			return { server, status: "ready", error: null, durationMs, tools };
		} catch (error) {
			if (session) await closeSession(session);
			const durationMs = Date.now() - started;
			const timedOut =
				error instanceof ListToolsFailure
					? error.timedOut
					: serverTimeout.aborted || budget.aborted;
			const category = categorize(error, timedOut);
			logMcpEvent(server.id, category, durationMs);
			return {
				server,
				status: timedOut ? "timeout" : "failed",
				error: readableError(category, timedOut),
				durationMs,
				tools: [],
			};
		}
	}

	/** 调一次工具。没连接 / 连接类错误抛 `McpCallFailed`，超时抛 `McpCallTimeout`。 */
	async call(
		serverId: string,
		toolName: string,
		args: Record<string, unknown>,
		timeoutMs: number,
	): Promise<unknown> {
		const session = this.sessions.get(serverId);
		if (!session) throw new McpCallFailed("closed", "MCP server 未连接");
		const started = Date.now();
		const timeout = AbortSignal.timeout(timeoutMs);
		try {
			return await session.client.callTool(
				{ name: toolName, arguments: args },
				undefined,
				{ signal: timeout },
			);
		} catch (error) {
			const durationMs = Date.now() - started;
			const timedOut = timeout.aborted;
			const category = categorize(error, timedOut);
			logMcpEvent(serverId, category, durationMs);
			if (timedOut) throw new McpCallTimeout(`调用超时（${Math.round(timeoutMs / 1000)}s）`);
			throw new McpCallFailed(category, "连接或协议错误");
		}
	}

	/**
	 * transport 中途关闭 / 报错：把这一台标成 failed、清掉死 session。
	 * 主动 close 时 `closingTransports` 会挡住，不会误报。
	 */
	private handleDisconnect(serverId: string, kind: "closed" | "error"): void {
		const session = this.sessions.get(serverId);
		if (!session) return;
		this.sessions.delete(serverId);
		markServerDisconnected(this.stateById.get(serverId));
		logMcpEvent(serverId, kind === "error" ? "disconnected-error" : "disconnected", 0);
	}

	/** mcp-tools 注册完工具后回填：UI 看到的是最终注册名与描述。 */
	noteTools(serverId: string, tools: readonly McpToolState[]): void {
		const state = this.stateById.get(serverId);
		if (!state) return;
		state.tools = tools.map((tool) => ({ ...tool }));
		state.toolCount = state.tools.length;
	}

	/** 直接覆盖状态（例如 includeTools 过滤后没有任何工具 → no-tools）。 */
	markStatus(serverId: string, status: McpServerStatus, error: string | null): void {
		const state = this.stateById.get(serverId);
		if (!state) return;
		state.status = status;
		state.error = error;
	}

	/** 工具数被截断 / schema 被降级时，把状态抬到对应枚举（ready 才抬，失败保持失败）。 */
	raiseStatus(serverId: string, status: "truncated" | "schema-simplified", error?: string): void {
		const state = this.stateById.get(serverId);
		if (!state) return;
		if (state.status !== "ready" && state.status !== "schema-simplified") return;
		if (status === "truncated" || state.status === "ready") state.status = status;
		if (error) state.error = error;
	}

	state(serverId: string): McpServerRuntimeState | undefined {
		const state = this.stateById.get(serverId);
		return state ? cloneState(state) : undefined;
	}

	states(): McpServerRuntimeState[] {
		return [...this.stateById.values()].map(cloneState);
	}

	/** 正常退出路径：await 关闭（先按进程树收尾，再关 SDK transport）。 */
	async close(): Promise<void> {
		const sessions = [...this.sessions.values()];
		this.sessions.clear();
		await Promise.all(sessions.map((session) => closeSession(session)));
	}

	/**
	 * `exit` / 信号路径的同步兜底：只发信号 / 同步 taskkill，不 await。
	 *
	 * Windows 必须 `taskkill /T /F` 杀整棵树：`npx` 这类 shim 会再拉一层真正的 server，
	 * 只杀直接子进程会留孙进程（思路同 `packages/chancellor/src/employee/kill.ts`）。
	 * 非 Windows：SIGTERM，2s 后对还活着的 PID SIGKILL（unref 定时器，正常退出不拖住进程）。
	 */
	killAllSync(): void {
		const pids: number[] = [];
		for (const session of this.sessions.values()) {
			const pid = session.stdio?.pid;
			if (typeof pid === "number" && pid > 0) pids.push(pid);
		}
		if (pids.length === 0) return;
		for (const pid of pids) killTreeSync(pid);
		if (process.platform === "win32") return;
		const timer = setTimeout(() => {
			for (const pid of pids) {
				try {
					process.kill(pid, 0);
					process.kill(pid, "SIGKILL");
				} catch {
					/* 已经退出 */
				}
			}
		}, 2000);
		timer.unref();
	}
}

class ListToolsFailure extends Error {
	readonly timedOut: boolean;
	constructor(cause: unknown, timedOut: boolean) {
		super(cause instanceof Error ? cause.message : String(cause));
		this.timedOut = timedOut;
	}
}

export class McpCallTimeout extends Error {}

/** 调用没连上 / 连接类失败。`category` 是枚举，供工具层日志使用；message 只给一句摘要。 */
export class McpCallFailed extends Error {
	readonly category: McpErrorCategory;
	constructor(category: McpErrorCategory, message: string) {
		super(message);
		this.category = category;
	}
}

/** 断开时统一改状态：失败 + 工具数归零（单测与 manager 共用这一份）。 */
export function markServerDisconnected(state: McpServerRuntimeState | undefined): void {
	if (!state) return;
	state.status = "failed";
	state.error = "连接已断开";
	state.toolCount = 0;
	state.tools = [];
}

export type McpDisconnectKind = "closed" | "error";

/**
 * 挂 transport 的关闭 / 错误回调（在 `client.connect` 之前调用；SDK 会保留并链式调用）。
 *
 * `isClosing()` 用来区分"主动 close"与"中途断开"：主动关闭触发的 onclose 不能再把
 * 状态改成 failed。单测用假 transport 直接驱动这两个回调，不需要起进程。
 */
export function attachTransportLifecycle(
	transport: Pick<Transport, "onclose" | "onerror">,
	isClosing: () => boolean,
	onDisconnected: (kind: McpDisconnectKind) => void,
): void {
	const previousClose = transport.onclose;
	transport.onclose = () => {
		previousClose?.();
		if (!isClosing()) onDisconnected("closed");
	};
	const previousError = transport.onerror;
	transport.onerror = (error) => {
		previousError?.(error);
		if (!isClosing()) onDisconnected("error");
	};
}

/* ── 单次测试连接（POST /test）────────────────────────────── */

/**
 * 临时连接一条配置：连接 + `tools/list` + 断开，不注册、不落盘、不进全局 manager。
 * 总上限由调用方给（端点 15s）；错误只回可读摘要，不回命令行 / env / headers。
 */
export async function probeMcpServer(
	server: McpServerConfig,
	options: { timeoutMs?: number; listTimeoutMs?: number } = {},
): Promise<McpProbeResult> {
	const started = Date.now();
	const missing = missingEnvVarsOf(server);
	if (missing.length > 0) {
		return {
			ok: false,
			toolCount: 0,
			tools: [],
			durationMs: 0,
			error: `缺少环境变量：${missing.join("、")}`,
		};
	}

	const budget = AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS);
	const serverTimeout = AbortSignal.timeout(server.connectTimeoutMs);
	let session: OpenedSession | null = null;
	try {
		session = await openSession(server, AbortSignal.any([serverTimeout, budget]));
		const listTimeout = AbortSignal.timeout(options.listTimeoutMs ?? TOOLS_LIST_TIMEOUT_MS);
		const listed = await session.client.listTools(undefined, {
			signal: AbortSignal.any([listTimeout, budget]),
		});
		// 测试连接给用户看的是"保存后实际会挂上的工具"，所以 includeTools 在这里先过滤；
		// 与 planMcpServerTools 的装配口径保持一致。
		const all = normalizeTools(listed);
		const include = new Set(server.includeTools);
		const tools = include.size === 0 ? all : all.filter((tool) => include.has(tool.name));
		const durationMs = Date.now() - started;
		if (tools.length === 0) {
			return {
				ok: false,
				toolCount: 0,
				tools: [],
				durationMs,
				error:
					all.length === 0
						? "连接成功，但没有暴露任何工具"
						: "连接成功，但 includeTools 过滤后没有工具",
			};
		}
		return {
			ok: true,
			toolCount: tools.length,
			tools: tools.map((tool) => ({ name: tool.name, description: tool.description ?? "" })),
			durationMs,
			error: null,
		};
	} catch (error) {
		const durationMs = Date.now() - started;
		const timedOut =
			error instanceof ListToolsFailure
				? error.timedOut
				: serverTimeout.aborted || budget.aborted;
		return {
			ok: false,
			toolCount: 0,
			tools: [],
			durationMs,
			error: readableError(categorize(error, timedOut), timedOut),
		};
	} finally {
		if (session) await closeSession(session);
	}
}

/* ── 连接原语 ─────────────────────────────────────────────── */

async function openSession(
	server: McpServerConfig,
	signal: AbortSignal,
	options: { onDisconnected?: (kind: McpDisconnectKind) => void } = {},
): Promise<OpenedSession> {
	let transport: StdioClientTransport | StreamableHTTPClientTransport;
	if (server.transport === "stdio") {
		if (!server.command) throw new LauncherFailure("stdio 缺少 command");
		let launcher: { command: string; prefixArgs: string[] };
		try {
			launcher = resolveCliLauncher(server.command, process.env, "MCP server");
		} catch {
			throw new LauncherFailure("启动命令无法解析");
		}
		if (server.cwd) {
			try {
				if (!statSync(server.cwd).isDirectory()) throw new Error("not dir");
			} catch {
				throw new CwdFailure("工作目录不存在");
			}
		}
		const values = resolveMcpServerValues(server);
		transport = new StdioClientTransport({
			command: launcher.command,
			args: [...launcher.prefixArgs, ...server.args],
			env: envStrings({ ...process.env, ...values.env }),
			...(server.cwd ? { cwd: server.cwd } : {}),
			// 捕获 stderr 并丢掉：既不让第三方输出污染服务端 stdout，也不把内容记进日志。
			stderr: "pipe",
		});
	} else {
		if (!server.url) throw new Error("http 缺少 url");
		let url: URL;
		try {
			url = new URL(server.url);
		} catch {
			throw new Error("url 不合法");
		}
		const values = resolveMcpServerValues(server);
		transport = new StreamableHTTPClientTransport(url, {
			requestInit: { headers: values.headers },
		});
	}

	const stderr = transport instanceof StdioClientTransport ? transport.stderr : null;
	// 不消费 stderr 会让管道写满、子进程卡住；内容直接丢弃（日志纪律）。
	stderr?.on("data", () => undefined);

	if (transport instanceof StdioClientTransport) {
		liveStdioTransports.add(transport);
		// /test 的临时连接不经过 McpManager；这里兜底装钩子，进程退出时也能收掉子进程。
		installMcpProcessHooks();
	}
	attachTransportLifecycle(
		transport,
		() => closingTransports.has(transport),
		(kind) => {
			if (transport instanceof StdioClientTransport) liveStdioTransports.delete(transport);
			options.onDisconnected?.(kind);
		},
	);

	const client = new Client(
		{ name: "lifediary-mcp", version: "0.1.0" },
		{ capabilities: {} },
	);
	// 服务器反向请求（sampling / elicitation）一律拒绝，只记一条枚举日志。
	client.fallbackRequestHandler = async () => {
		logMcpEvent(server.id, "reverse-request", 0);
		throw new McpError(ErrorCode.MethodNotFound, "lifediary 不支持 MCP 反向请求");
	};

	try {
		await client.connect(transport, { signal });
	} catch (error) {
		// connect 失败时会触发 transport 的 close/error；这是"没连上"，由 connectOne 收口，
		// 不算"中途断开"，先标记主动关闭避免多改一次状态。
		closingTransports.add(transport);
		if (transport instanceof StdioClientTransport) liveStdioTransports.delete(transport);
		await closeClient(client);
		throw error;
	}
	return {
		client,
		transport,
		stdio: transport instanceof StdioClientTransport ? transport : null,
	};
}

async function closeSession(session: OpenedSession): Promise<void> {
	closingTransports.add(session.transport);
	if (session.stdio) liveStdioTransports.delete(session.stdio);
	// 先按进程树收尾：SDK 的 transport.close() 只保证直接子进程退出，
	// `npx` / `.cmd` shim 拉起的孙进程要单独处理（见 killTreeAsync）。
	const pid = session.stdio?.pid;
	if (typeof pid === "number" && pid > 0) await killTreeAsync(pid);
	await closeClient(session.client);
}

async function closeClient(client: Client): Promise<void> {
	try {
		await client.close();
	} catch {
		/* 连接已经断了也不能盖住原始错误 */
	}
}

/** 异步杀进程树（正常关闭路径）；Windows 用 taskkill /T /F，非 Windows SIGTERM。 */
async function killTreeAsync(pid: number): Promise<void> {
	if (process.platform !== "win32") {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			/* 已经退出 */
		}
		return;
	}
	await new Promise<void>((resolve) => {
		try {
			const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			killer.on("error", () => resolve());
			killer.on("close", () => resolve());
		} catch {
			resolve();
		}
	});
}

/** 同步杀进程树（exit / 信号路径）；exit 里只能做同步操作。 */
function killTreeSync(pid: number): void {
	if (process.platform === "win32") {
		try {
			spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			return;
		} catch {
			/* 回落到单进程 kill */
		}
	}
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		/* 已经退出 */
	}
}

function normalizeTools(listed: unknown): McpRemoteTool[] {
	const source = isRecord(listed) && Array.isArray(listed.tools) ? listed.tools : [];
	const tools: McpRemoteTool[] = [];
	for (const item of source) {
		if (!isRecord(item) || typeof item.name !== "string" || item.name === "") continue;
		tools.push({
			name: item.name,
			description: typeof item.description === "string" ? item.description : undefined,
			inputSchema: item.inputSchema,
		});
	}
	return tools;
}

/* ── 错误分类 / 日志 ──────────────────────────────────────── */

class LauncherFailure extends Error {}
class CwdFailure extends Error {}

function categorize(error: unknown, timedOut: boolean): McpErrorCategory {
	if (error instanceof LauncherFailure) return "launcher";
	if (error instanceof CwdFailure) return "cwd";
	if (error instanceof ListToolsFailure) return error.timedOut ? "timeout" : "list";
	if (timedOut) return "timeout";
	const message = error instanceof Error ? error.message : String(error);
	if (/ENOENT/i.test(message)) return "spawn";
	if (/ECONNREFUSED|ENOTFOUND|fetch failed|network/i.test(message)) return "connect";
	if (/closed|not connected|disconnect/i.test(message)) return "closed";
	if (/initialize|handshake|protocol/i.test(message)) return "handshake";
	return "unknown";
}

function readableError(category: McpErrorCategory, timedOut: boolean): string {
	if (timedOut) return "连接或读取工具清单超时";
	switch (category) {
		case "launcher":
			return "启动命令无法解析";
		case "cwd":
			return "工作目录不存在";
		case "spawn":
			return "起不来（命令不存在或无法执行）";
		case "connect":
			return "连不上（网络或握手失败）";
		case "handshake":
			return "已连接，但协议握手失败";
		case "list":
			return "已连接，但拉取工具清单失败";
		case "closed":
			return "连接已断开";
		case "timeout":
			return "连接或读取工具清单超时";
		default:
			return "连接失败";
	}
}

/**
 * 只记三个枚举字段：server id、事件/错误类别、耗时。
 * 不记 command / args / env / headers / 原始错误正文——原始错误可能含上游地址或凭据。
 */
function logMcpEvent(serverId: string, event: string, durationMs: number): void {
	console.warn(`[mcp] server=${serverId} event=${event} durationMs=${durationMs}`);
}

function envStrings(source: NodeJS.ProcessEnv): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (typeof value === "string") out[key] = value;
	}
	return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneState(state: McpServerRuntimeState): McpServerRuntimeState {
	return {
		...state,
		tools: state.tools.map((tool) => ({ ...tool })),
	};
}
