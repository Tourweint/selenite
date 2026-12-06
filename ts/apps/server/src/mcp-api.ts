/**
 * 本地 MCP 的三个端点（2026-11-30 方案「本地 MCP 加载」§7）。
 *
 *   GET  /api/v1/agent/mcp      配置 + 当前进程状态 + restartPending
 *   PUT  /api/v1/agent/mcp      整体替换；字段级 400；`"***"` 保留旧值；原子写
 *   POST /api/v1/agent/mcp/test 临时连接一条配置（不落盘，15s 上限）
 *
 * 安全口径：GET/PUT 只回 `env` / `headers` 的 key 名与 `***`，绝不回值；错误只回可读摘要，
 * 不回命令行 / env / headers。鉴权沿用主 app 的 `/api/v1/*` 中间件，这里不另写。
 */
import type { Hono } from "hono";
import {
	maskedConfigView,
	connectableMcpServers,
	mcpConfigSignature,
	mcpEnabled,
	missingEnvVarsOf,
	readMcpConfig,
	validateMcpServerEntry,
	writeMcpConfig,
	type McpConfigRead,
	type McpAccess,
	type McpServerConfig,
	type McpTransport,
} from "./mcp-config.ts";
import {
	probeMcpServer,
	type McpProbeResult,
	type McpServerRuntimeState,
	type McpServerStatus,
} from "./mcp-client.ts";
import { appliedMcpServers, appliedMcpSignature, mcpServerStates } from "./mcp-tools.ts";

export interface McpApiTool {
	name: string;
	description: string;
	tokens: number;
}

export interface McpApiServer {
	id: string;
	/** 非法条目的 transport 未知，回 null；其余是 stdio / http。 */
	transport: McpTransport | null;
	enabled: boolean;
	access: McpAccess;
	status: McpServerStatus;
	toolCount: number;
	envKeys: string[];
	headerKeys: string[];
	tools: McpApiTool[];
	error: string | null;
	/**
	 * 完整可编辑配置：设置页回填与"开关保存"都依赖这些字段，不能只回 key 名。
	 * `env` / `headers` 的值恒为 `***`，绝不回真实值。
	 */
	command: string;
	args: string[];
	cwd: string;
	url: string;
	env: Record<string, string>;
	headers: Record<string, string>;
	connectTimeoutMs: number;
	callTimeoutMs: number;
	includeTools: string[];
	appendTools: string[];
	/** 按 critical 能力覆盖的原工具名（缺省 `[]`）。 */
	criticalTools: string[];
}

export interface McpApiPayload {
	ok: true;
	enabled: boolean;
	path: string;
	restartPending: boolean;
	applied: string[];
	servers: McpApiServer[];
	/** 扁平目录（按 server 分组那份在 servers[].tools 里）。 */
	tools: Array<McpApiTool & { serverId: string }>;
}

export interface McpApiDeps {
	env?: NodeJS.ProcessEnv;
	applied?: () => readonly string[];
	/** 当前进程装配的配置指纹；null = 还没装配过（与 applied 的 id 集合一起兜底）。 */
	appliedSignature?: () => string | null;
	states?: () => readonly McpServerRuntimeState[];
	probe?: (server: McpServerConfig) => Promise<McpProbeResult>;
}

/** 配置里"重启后应当被加载"的 server id：enabled、校验通过、`${VAR}` 都能展开。 */
export function connectableServerIds(config: McpConfigRead): string[] {
	return connectableMcpServers(config).map((server) => server.id);
}

/**
 * 配置与当前进程实际装配的配置不同 = 已保存、待重启。
 *
 * 优先比配置指纹（只改 access / includeTools / appendTools / criticalTools / 超时 / 密钥也会翻 true）。
 * `appliedSignature === null` 且 `applied` 为空 = Harness 还没装配过：这不是"待重启"，
 * 是 `not-loaded`（发第一条消息时才装配），所以返回 false；装配过但指纹缺失
 * （极端失败）才回落 id 集合比较。
 */
export function mcpRestartPending(
	config: McpConfigRead,
	applied: readonly string[],
	appliedSignature: string | null = null,
): boolean {
	const configured = connectableMcpServers(config);
	if (appliedSignature !== null) {
		return mcpConfigSignature(configured) !== appliedSignature;
	}
	if (applied.length === 0) return false;
	const configuredIds = new Set(configured.map((server) => server.id));
	const runtime = new Set(applied);
	return (
		configuredIds.size !== runtime.size ||
		[...configuredIds].some((id) => !runtime.has(id))
	);
}

/** GET / PUT 共用的响应体。 */
export function mcpPayload(deps: McpApiDeps = {}): McpApiPayload {
	const env = deps.env ?? process.env;
	const view = maskedConfigView(env);
	const config = readMcpConfig(env);
	const applied = [...(deps.applied?.() ?? appliedMcpServers())];
	const signature = deps.appliedSignature?.() ?? appliedMcpSignature();
	const states = new Map(
		(deps.states?.() ?? mcpServerStates()).map((state) => [state.id, state]),
	);
	const missing = new Map(config.missingEnv.map((entry) => [entry.id, entry.vars]));

	const servers: McpApiServer[] = view.servers.map((server) => {
		const state = states.get(server.id);
		const missingVars = missing.get(server.id) ?? [];
		let status: McpServerStatus;
		let error: string | null;
		if (!server.enabled) {
			status = "disabled";
			error = null;
		} else if (missingVars.length > 0) {
			status = "missing-env";
			error = `缺少环境变量：${missingVars.join("、")}`;
		} else if (state) {
			status = state.status;
			error = state.error;
		} else {
			// 配置启用了，但 Harness 还没打开（服务刚起 / 还没发过消息）：不是连接失败。
			status = "not-loaded";
			error = "尚未加载（发一条消息后加载）";
		}
		const tools = (state?.tools ?? []).map((tool) => ({
			name: tool.name,
			description: tool.description,
			tokens: tool.tokens,
		}));
		return {
			id: server.id,
			transport: server.transport,
			enabled: server.enabled,
			access: server.access,
			status,
			toolCount: tools.length,
			envKeys: server.envKeys,
			headerKeys: server.headerKeys,
			tools,
			error,
			command: server.command ?? "",
			args: server.args,
			cwd: server.cwd ?? "",
			url: server.url ?? "",
			env: server.env,
			headers: server.headers,
			connectTimeoutMs: server.connectTimeoutMs,
			callTimeoutMs: server.callTimeoutMs,
			includeTools: server.includeTools,
			appendTools: server.appendTools,
			criticalTools: server.criticalTools ?? [],
		};
	});

	// 非法条目不是可连接的 server，但必须出现在列表里，别让用户以为"没写进去"。
	for (const entry of view.invalid) {
		servers.push({
			id: entry.id,
			transport: null,
			enabled: false,
			access: "write",
			status: "invalid-config",
			toolCount: 0,
			envKeys: [],
			headerKeys: [],
			tools: [],
			error: entry.message,
			command: "",
			args: [],
			cwd: "",
			url: "",
			env: {},
			headers: {},
			connectTimeoutMs: 15000,
			callTimeoutMs: 120000,
			includeTools: [],
			appendTools: [],
			criticalTools: [],
		});
	}

	const tools = servers.flatMap((server) =>
		server.tools.map((tool) => ({ ...tool, serverId: server.id })),
	);

	return {
		ok: true,
		enabled: view.enabled,
		path: view.path,
		restartPending: view.enabled && mcpRestartPending(config, applied, signature),
		applied,
		servers,
		tools,
	};
}

/** GET / PUT 挂载；鉴权沿用主 app 的 /api/v1/* 中间件。 */
export function mountMcpRoutes(app: Hono, deps: McpApiDeps = {}): void {
	const env = deps.env ?? process.env;

	app.get("/api/v1/agent/mcp", (c) => {
		c.header("cache-control", "no-store");
		return c.json(mcpPayload(deps));
	});

	app.put("/api/v1/agent/mcp", async (c) => {
		const body = (await c.req.json().catch(() => null)) as unknown;
		const result = writeMcpConfig(body, env);
		if (!result.ok) {
			return c.json(
				{
					error: "bad_request",
					message: result.errors[0]?.message ?? "配置不合法",
					errors: result.errors,
				},
				400,
			);
		}
		c.header("cache-control", "no-store");
		return c.json(mcpPayload(deps));
	});

	app.post("/api/v1/agent/mcp/test", async (c) => {
		const body = (await c.req.json().catch(() => null)) as unknown;
		const parsed = extractTestServer(body);
		if (!parsed.ok) {
			return c.json({ ok: false, toolCount: 0, tools: [], durationMs: 0, error: parsed.message });
		}
		// 前端直接 JSON.stringify(config)，env / headers 里可能是 GET 回的 `***`。
		// 先按 id 从已保存配置还原真实值；还原不了就报字段级错误，绝不拿 *** 去起进程。
		const restored = restoreTestMasks(parsed.id, parsed.raw, env);
		if (!restored.ok) {
			return c.json({
				ok: false,
				toolCount: 0,
				tools: [],
				durationMs: 0,
				error: restored.message,
				...(restored.field ? { field: restored.field } : {}),
			});
		}
		const validated = validateMcpServerEntry(parsed.id, restored.raw);
		if (!validated.server) {
			const first = validated.errors[0];
			return c.json({
				ok: false,
				toolCount: 0,
				tools: [],
				durationMs: 0,
				error: first ? `配置不合法：${first.field}：${first.message}` : "配置不合法",
			});
		}
		if (!mcpEnabled(env)) {
			return c.json({
				ok: false,
				toolCount: 0,
				tools: [],
				durationMs: 0,
				error: "MCP 已关闭（MCP_ENABLED=false）",
			});
		}
		const missing = missingEnvVarsOf(validated.server, env);
		if (missing.length > 0) {
			return c.json({
				ok: false,
				toolCount: 0,
				tools: [],
				durationMs: 0,
				error: `缺少环境变量：${missing.join("、")}`,
			});
		}
		const probe = deps.probe ?? ((server: McpServerConfig) => probeMcpServer(server, { timeoutMs: 15000 }));
		const result = await probe(validated.server);
		return c.json(result);
	});
}

/**
 * POST /test 的 `***` 还原。
 *
 * 规则（与 PUT 同源，但测试不落盘）：
 *   - 配置里没有 `***`：新增后未保存也能直接测；
 *   - 有 `***` 且 id 在已保存配置里：按同 key 取旧值；
 *   - 有 `***` 但 id 不存在：说明这是新条目，旧值无处可取 → 「请先保存再测试」；
 *   - id 存在但某个 key 不存在：字段级错误，不拿 `***` 当字面值。
 */
function restoreTestMasks(
	id: string,
	raw: unknown,
	env: NodeJS.ProcessEnv,
): { ok: true; raw: unknown } | { ok: false; message: string; field?: string } {
	if (!isPlainObject(raw)) return { ok: true, raw };
	const maskedFields = (["env", "headers"] as const).filter((field) => {
		const values = raw[field];
		return isPlainObject(values) && Object.values(values).some((value) => value === "***");
	});
	if (maskedFields.length === 0) return { ok: true, raw };

	// MCP_ENABLED=false 时 readMcpConfig 按约定返回空，但测试端点前面已经拒绝了这种情形；
	// 这里强制读文件，口径与 PUT 的 `***` 还原一致。
	const saved = readMcpConfig({ ...env, MCP_ENABLED: "true" }).servers.find(
		(server) => server.id === id,
	);
	if (!saved) {
		return {
			ok: false,
			field: "id",
			message: "配置里有 *** 掩码，但这条 server 还没保存；请先保存再测试",
		};
	}

	// null 原型：测试请求体在通过校验前不可信，`merged["__proto__"] = ...` 不能改原型。
	const patched: Record<string, unknown> = Object.create(null);
	for (const field of maskedFields) {
		const values = raw[field] as Record<string, unknown>;
		const merged: Record<string, unknown> = Object.create(null);
		for (const [key, value] of Object.entries(values)) {
			if (value !== "***") {
				merged[key] = value;
				continue;
			}
			const old = saved[field][key];
			if (old === undefined) {
				return {
					ok: false,
					field: `${field}.${key}`,
					message: `已保存配置里没有 ${field}.${key}，无法还原 ***；请先保存再测试`,
				};
			}
			merged[key] = old;
		}
		patched[field] = merged;
	}
	return { ok: true, raw: patched };
}

/**
 * POST /test 的请求体收口：接受
 *   - `{ server: {...}, id?: "..." }`（设置页单条表单）；
 *   - `{ servers: { "<id>": {...} } }` 且恰好一条（与 PUT 同形，导入时复用）；
 *   - 直接一条 server 配置（含 `transport`）。
 */
function extractTestServer(
	body: unknown,
): { ok: true; id: string; raw: unknown } | { ok: false; message: string } {
	if (!isPlainObject(body)) return { ok: false, message: "请求体必须是 JSON 对象" };
	if (isPlainObject(body.server)) {
		const id = typeof body.id === "string" && body.id !== "" ? body.id : "test";
		return { ok: true, id, raw: body.server };
	}
	if (isPlainObject(body.servers)) {
		const entries = Object.entries(body.servers);
		if (entries.length !== 1) return { ok: false, message: "servers 必须恰好包含一条配置" };
		const [id, raw] = entries[0]!;
		return { ok: true, id, raw };
	}
	if (typeof body.transport === "string") {
		const id = typeof body.id === "string" && body.id !== "" ? body.id : "test";
		return { ok: true, id, raw: body };
	}
	return { ok: false, message: "缺少 server 配置" };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
