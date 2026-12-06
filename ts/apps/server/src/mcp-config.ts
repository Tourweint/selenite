/**
 * 本地 MCP 配置（2026-11-30 方案「本地 MCP 加载」§4）。
 *
 * 落点 `.data/mcp.json`（`MCP_CONFIG_PATH` 可覆盖；`MCP_ENABLED=false` 整族回滚）。
 * 文件缺失 = 没有 MCP server = 行为与改动前逐字节相同。坏 JSON / 非法条目只进
 * `invalid` 列表并跳过，**不在读取时改写用户文件**——配置是用户写的，读取只负责报告。
 *
 * 几条口径固定在这里，别在调用方另抄一份：
 *   - server id 只认 `^[a-z0-9][a-z0-9_-]{0,31}$`，并显式拒绝会破坏对象 key 的名字；
 *   - `env` / `headers` 的值支持 `${VAR}`，从 `process.env` 展开；展开不到 → 该 server
 *     不连接（状态 `missing-env`），但配置本身仍算合法；
 *   - GET 用的视图把 `env` / `headers` 的值一律投影成 `***`；PUT 收到 `***` 时保留旧值
 *     （要清空就删 key）——这是「密钥不下发客户端」的落点；
 *   - 写文件走同目录临时文件 + rename，读到的永远是整份配置（与 `tool-pool.ts` 同款）。
 *
 * 本模块只做 IO + 校验 + 投影，不 import 客户端；单测可以只碰纯函数与临时目录。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";

export type McpTransport = "stdio" | "http";

/** `read` = 按只读工具对待（只读档放行）；`write` = 按写工具对待（只读档拦、审批问）。 */
export type McpAccess = "read" | "write";

export interface McpServerConfig {
	id: string;
	transport: McpTransport;
	/** stdio 必填；可执行文件名或绝对路径。Windows 的 .cmd shim 由客户端层解开。 */
	command?: string;
	args: string[];
	/** 追加到继承环境之上；值里的 `${VAR}` 在连接时展开。 */
	env: Record<string, string>;
	/** stdio 的工作目录；空 = 服务进程 cwd。 */
	cwd?: string;
	/** http 必填；只接受 http: / https:，且不允许 username / password。 */
	url?: string;
	headers: Record<string, string>;
	enabled: boolean;
	access: McpAccess;
	connectTimeoutMs: number;
	callTimeoutMs: number;
	/** 空 = 全部；非空 = 只挂列出的原工具名。 */
	includeTools: string[];
	/**
	 * 按「只追加」对待的原工具名（2026-12-06 记忆库写入）：非只读、非破坏、免审批。
	 * 与 includeTools 同形，但只影响能力映射，不参与工具过滤；可以和 includeTools 不一致。
	 */
	appendTools: string[];
	/**
	 * 按「高危」对待的原工具名（2026-12-06）：在 appendTools / access 的能力映射之上再覆盖一次——
	 * 命中后登记为 destructive + riskLevel:"critical" + needsApproval:"critical"。
	 * 与 appendTools 同形（原工具名数组，缺省 `[]`），只影响能力映射、不参与工具过滤，
	 * 同样不要求出现在 includeTools 里。
	 */
	criticalTools?: string[];
}

export interface McpConfigInvalidEntry {
	/** 出错的 server id；整份文件出错时是 `(config)`。 */
	id: string;
	message: string;
}

export interface McpConfigMissingEnv {
	id: string;
	vars: string[];
}

export interface McpConfigRead {
	enabled: boolean;
	path: string;
	servers: McpServerConfig[];
	invalid: McpConfigInvalidEntry[];
	missingEnv: McpConfigMissingEnv[];
}

/** 掩码视图：env / headers 只回 key 与 `***`，其余字段足以让设置页回填表单。 */
export interface McpConfigViewServer {
	id: string;
	transport: McpTransport;
	command?: string;
	args: string[];
	cwd?: string;
	url?: string;
	env: Record<string, string>;
	headers: Record<string, string>;
	envKeys: string[];
	headerKeys: string[];
	enabled: boolean;
	access: McpAccess;
	connectTimeoutMs: number;
	callTimeoutMs: number;
	includeTools: string[];
	appendTools: string[];
	criticalTools: string[];
}

export interface McpConfigView {
	enabled: boolean;
	path: string;
	servers: McpConfigViewServer[];
	invalid: McpConfigInvalidEntry[];
	missingEnv: McpConfigMissingEnv[];
}

export interface McpValidationError {
	/** server id；整份输入出错时是 `(root)`。 */
	server: string;
	field: string;
	message: string;
}

export interface McpValidationResult {
	servers: McpServerConfig[];
	errors: McpValidationError[];
}

/** 上限集中在这里：校验、文档与设置页提示都读同一份。 */
export const MCP_LIMITS = {
	maxCommandChars: 2048,
	maxArgs: 64,
	maxArgChars: 4096,
	maxEnvKeys: 64,
	maxEnvKeyChars: 128,
	maxEnvValueChars: 8192,
	maxHeaders: 64,
	maxHeaderKeyChars: 128,
	maxHeaderValueChars: 8192,
	maxUrlChars: 2048,
	maxIncludeTools: 256,
	maxIncludeToolChars: 256,
	/** criticalTools 的条数上限（比 includeTools 窄：高危名单不该长到需要翻页）。 */
	maxCriticalTools: 64,
	minConnectTimeoutMs: 3000,
	maxConnectTimeoutMs: 60000,
	minCallTimeoutMs: 1000,
	maxCallTimeoutMs: 600000,
} as const;

/** server id 白名单：小写字母 / 数字开头，32 字符以内。 */
export const MCP_SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * 会把对象 key / 原型玩坏的名字。server id 与 env / headers 的 key 共用这份名单：
 * JSON.parse 出来的 `__proto__` 是 own property，普通 `obj[key] = value` 会走原型 setter
 * （局部原型污染）。
 */
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ENV_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** 控制字符（不含 \t / \n 时另行判断）。 */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const LINE_BREAKS = /[\r\n]/;

export function mcpConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	return resolve(env.MCP_CONFIG_PATH?.trim() || ".data/mcp.json");
}

/** `MCP_ENABLED=false`（兼容 0 / off）= 不读配置、不连 server、不挂工具。 */
export function mcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.MCP_ENABLED ?? "").trim().toLowerCase();
	return !(raw === "false" || raw === "0" || raw === "off");
}

/* ── 读 ────────────────────────────────────────────────────── */

interface RawCacheEntry {
	path: string;
	mtimeMs: number;
	size: number;
	servers: McpServerConfig[];
	invalid: McpConfigInvalidEntry[];
}

let rawCache: RawCacheEntry | null = null;

function emptyRead(enabled: boolean, path: string): McpConfigRead {
	return { enabled, path, servers: [], invalid: [], missingEnv: [] };
}

/**
 * 读配置并逐条校验。
 *
 * 坏 JSON / 缺 `servers` 对象 → `invalid` 里一条 `(config)`；单条非法 → 其它条目照常返回。
 * 任何情况都不抛：服务启动不能被一份坏配置挡住。
 */
export function readMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfigRead {
	const path = mcpConfigPath(env);
	if (!mcpEnabled(env)) return emptyRead(false, path);

	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(path);
	} catch {
		rawCache = null;
		return emptyRead(true, path);
	}

	if (
		rawCache &&
		rawCache.path === path &&
		rawCache.mtimeMs === stat.mtimeMs &&
		rawCache.size === stat.size
	) {
		return withMissingEnv(rawCache, true, path, env);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		rawCache = {
			path,
			mtimeMs: stat.mtimeMs,
			size: stat.size,
			servers: [],
			invalid: [{ id: "(config)", message: "配置文件不是合法 JSON" }],
		};
		return withMissingEnv(rawCache, true, path, env);
	}

	if (!isPlainObject(parsed) || !isPlainObject(parsed.servers)) {
		rawCache = {
			path,
			mtimeMs: stat.mtimeMs,
			size: stat.size,
			servers: [],
			invalid: [{ id: "(config)", message: "配置缺少 servers 对象" }],
		};
		return withMissingEnv(rawCache, true, path, env);
	}

	const validated = validateMcpServers(parsed.servers);
	rawCache = {
		path,
		mtimeMs: stat.mtimeMs,
		size: stat.size,
		servers: validated.servers,
		invalid: groupInvalid(validated.errors),
	};
	return withMissingEnv(rawCache, true, path, env);
}

function withMissingEnv(
	cache: RawCacheEntry,
	enabled: boolean,
	path: string,
	env: NodeJS.ProcessEnv,
): McpConfigRead {
	const missingEnv: McpConfigMissingEnv[] = [];
	for (const server of cache.servers) {
		const vars = missingEnvVarsOf(server, env);
		if (vars.length > 0) missingEnv.push({ id: server.id, vars });
	}
	return {
		enabled,
		path,
		servers: cache.servers.map(cloneServer),
		invalid: cache.invalid.map((entry) => ({ ...entry })),
		missingEnv,
	};
}

/** 同一 server 的多条字段错误合并成一行，设置页一行一条 server 更好读。 */
function groupInvalid(errors: readonly McpValidationError[]): McpConfigInvalidEntry[] {
	const byServer = new Map<string, string[]>();
	for (const error of errors) {
		const id = error.server === "(root)" ? "(config)" : error.server;
		const list = byServer.get(id) ?? [];
		list.push(`${error.field}：${error.message}`);
		byServer.set(id, list);
	}
	return [...byServer.entries()].map(([id, messages]) => ({ id, message: messages.join("；") }));
}

/* ── 校验 ──────────────────────────────────────────────────── */

/**
 * 逐条校验 `servers` 对象。
 *
 * 返回**所有**错误而不是遇错即停：PUT 要一次回全部字段级问题；读配置要保留合法条目、
 * 把非法条目聚合成 `invalid`。合法条目按输入顺序返回。
 */
export function validateMcpServers(input: unknown): McpValidationResult {
	if (!isPlainObject(input)) {
		return {
			servers: [],
			errors: [{ server: "(root)", field: "servers", message: "servers 必须是对象" }],
		};
	}
	const servers: McpServerConfig[] = [];
	const errors: McpValidationError[] = [];
	for (const [rawId, raw] of Object.entries(input)) {
		const result = validateMcpServerEntry(rawId, raw);
		if (result.server) servers.push(result.server);
		errors.push(...result.errors);
	}
	return { servers, errors };
}

/** 单条 server 校验；设置页「测试连接」也走这里，保证与 PUT 同一口径。 */
export function validateMcpServerEntry(
	rawId: string,
	raw: unknown,
): { server: McpServerConfig | null; errors: McpValidationError[] } {
	const errors: McpValidationError[] = [];
	const fail = (field: string, message: string): void => {
		errors.push({ server: rawId, field, message });
	};

	if (UNSAFE_OBJECT_KEYS.has(rawId)) {
		fail("id", "不安全的 server id（会破坏配置对象的 key）");
	} else if (!MCP_SERVER_ID_PATTERN.test(rawId)) {
		fail("id", "只允许小写字母 / 数字开头，后续小写字母、数字、_、-，最多 32 字符");
	}
	if (!isPlainObject(raw)) {
		fail("server", "server 配置必须是对象");
		return { server: null, errors };
	}

	const transport = raw.transport;
	if (transport !== "stdio" && transport !== "http") {
		fail("transport", '必须是 "stdio" 或 "http"');
	}

	const enabled = raw.enabled === undefined ? true : raw.enabled;
	if (typeof enabled !== "boolean") fail("enabled", "必须是布尔值");

	const access = raw.access === undefined ? "write" : raw.access;
	if (access !== "read" && access !== "write") fail("access", '必须是 "read" 或 "write"');

	const connectTimeoutMs = raw.connectTimeoutMs === undefined ? 15000 : raw.connectTimeoutMs;
	if (!isIntegerInRange(connectTimeoutMs, MCP_LIMITS.minConnectTimeoutMs, MCP_LIMITS.maxConnectTimeoutMs)) {
		fail(
			"connectTimeoutMs",
			`必须是 ${MCP_LIMITS.minConnectTimeoutMs}–${MCP_LIMITS.maxConnectTimeoutMs} 之间的整数（毫秒）`,
		);
	}

	const callTimeoutMs = raw.callTimeoutMs === undefined ? 120000 : raw.callTimeoutMs;
	if (!isIntegerInRange(callTimeoutMs, MCP_LIMITS.minCallTimeoutMs, MCP_LIMITS.maxCallTimeoutMs)) {
		fail(
			"callTimeoutMs",
			`必须是 ${MCP_LIMITS.minCallTimeoutMs}–${MCP_LIMITS.maxCallTimeoutMs} 之间的整数（毫秒）`,
		);
	}

	const args = validateStringArray(
		raw.args,
		"args",
		MCP_LIMITS.maxArgs,
		MCP_LIMITS.maxArgChars,
		fail,
		false,
	);
	const includeTools = validateStringArray(
		raw.includeTools,
		"includeTools",
		MCP_LIMITS.maxIncludeTools,
		MCP_LIMITS.maxIncludeToolChars,
		fail,
		true,
	);
	// appendTools 不与 includeTools 强绑定：includeTools 为空表示「全部工具」，
	// 此时 appendTools 里的名字依然有意义，绑定会把合法配置误判成非法。
	const appendTools = validateStringArray(
		raw.appendTools,
		"appendTools",
		MCP_LIMITS.maxIncludeTools,
		MCP_LIMITS.maxIncludeToolChars,
		fail,
		true,
		true,
	);
	// criticalTools 与 appendTools 同口径：不要求出现在 includeTools 里，理由同上。
	const criticalTools = validateStringArray(
		raw.criticalTools,
		"criticalTools",
		MCP_LIMITS.maxCriticalTools,
		MCP_LIMITS.maxIncludeToolChars,
		fail,
		true,
		true,
	);
	const env = validateKeyValueMap(raw.env, "env", MCP_LIMITS.maxEnvKeys, MCP_LIMITS.maxEnvValueChars, fail, {
		keyPattern: null,
		allowLineBreaks: false,
	});
	const headers = validateKeyValueMap(
		raw.headers,
		"headers",
		MCP_LIMITS.maxHeaders,
		MCP_LIMITS.maxHeaderValueChars,
		fail,
		{ keyPattern: /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, allowLineBreaks: false },
	);

	let command: string | undefined;
	if (transport === "stdio") {
		if (typeof raw.command !== "string" || raw.command.trim() === "") {
			fail("command", "stdio 必须提供非空 command");
		} else if (raw.command.length > MCP_LIMITS.maxCommandChars) {
			fail("command", `不能超过 ${MCP_LIMITS.maxCommandChars} 字符`);
		} else if (CONTROL_CHARS.test(raw.command) || LINE_BREAKS.test(raw.command)) {
			fail("command", "不能包含换行或控制字符");
		} else {
			command = raw.command;
		}
	}

	let cwd: string | undefined;
	if (typeof raw.cwd === "string" && raw.cwd.trim() !== "") {
		if (raw.cwd.length > MCP_LIMITS.maxCommandChars) {
			fail("cwd", `不能超过 ${MCP_LIMITS.maxCommandChars} 字符`);
		} else {
			try {
				if (!statSync(raw.cwd).isDirectory()) fail("cwd", "必须是已存在的目录");
				else cwd = raw.cwd;
			} catch {
				fail("cwd", "必须是已存在的目录");
			}
		}
	} else if (raw.cwd !== undefined && typeof raw.cwd !== "string") {
		fail("cwd", "必须是字符串");
	}

	let url: string | undefined;
	if (transport === "http") {
		if (typeof raw.url !== "string" || raw.url.trim() === "") {
			fail("url", "http 必须提供非空 url");
		} else if (raw.url.length > MCP_LIMITS.maxUrlChars) {
			fail("url", `不能超过 ${MCP_LIMITS.maxUrlChars} 字符`);
		} else {
			try {
				const parsed = new URL(raw.url);
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
					fail("url", "只接受 http: / https:");
				} else if (parsed.username !== "" || parsed.password !== "") {
					fail("url", "不允许在 URL 里带 username / password（凭据请放 headers）");
				} else {
					url = raw.url;
				}
			} catch {
				fail("url", "不是合法 URL");
			}
		}
	}

	if (errors.length > 0) return { server: null, errors };

	return {
		server: {
			id: rawId,
			transport: transport as McpTransport,
			...(command === undefined ? {} : { command }),
			args,
			env,
			...(cwd === undefined ? {} : { cwd }),
			...(url === undefined ? {} : { url }),
			headers,
			enabled: enabled as boolean,
			access: access as McpAccess,
			connectTimeoutMs: connectTimeoutMs as number,
			callTimeoutMs: callTimeoutMs as number,
			includeTools,
			appendTools,
			criticalTools,
		},
		errors: [],
	};
}

function validateStringArray(
	input: unknown,
	field: string,
	maxItems: number,
	maxChars: number,
	fail: (field: string, message: string) => void,
	dedupe: boolean,
	rejectEmpty = false,
): string[] {
	if (input === undefined) return [];
	if (!Array.isArray(input)) {
		fail(field, "必须是字符串数组");
		return [];
	}
	if (input.length > maxItems) {
		fail(field, `最多 ${maxItems} 项`);
		return [];
	}
	const out: string[] = [];
	for (const item of input) {
		if (typeof item !== "string") {
			fail(field, "元素必须是字符串");
			return [];
		}
		if (rejectEmpty && item === "") {
			fail(field, "元素不能为空字符串");
			return [];
		}
		if (item.length > maxChars) {
			fail(field, `单项不能超过 ${maxChars} 字符`);
			return [];
		}
		out.push(item);
	}
	return dedupe ? [...new Set(out)] : out;
}

function validateKeyValueMap(
	input: unknown,
	field: string,
	maxKeys: number,
	maxValueChars: number,
	fail: (field: string, message: string) => void,
	options: { keyPattern: RegExp | null; allowLineBreaks: boolean },
): Record<string, string> {
	if (input === undefined) return {};
	if (!isPlainObject(input)) {
		fail(field, "必须是对象（key → 字符串值）");
		return {};
	}
	const entries = Object.entries(input);
	if (entries.length > maxKeys) {
		fail(field, `最多 ${maxKeys} 项`);
		return {};
	}
	const out: Record<string, string> = {};
	for (const [key, value] of entries) {
		if (key === "") {
			fail(field, "key 不能为空");
			return {};
		}
		if (UNSAFE_OBJECT_KEYS.has(key)) {
			// 不把 key 原文拼进错误：GET 的 invalid message 会回给客户端，
			// 没必要让 __proto__ 这类名字再出现在响应里。
			fail(field, "包含不安全的 key（__proto__ / constructor / prototype）");
			return {};
		}
		if (key.length > MCP_LIMITS.maxEnvKeyChars) {
			fail(field, `key 不能超过 ${MCP_LIMITS.maxEnvKeyChars} 字符`);
			return {};
		}
		if (options.keyPattern && !options.keyPattern.test(key)) {
			fail(field, `key「${key}」不是合法的 HTTP header 名`);
			return {};
		}
		if (CONTROL_CHARS.test(key) || LINE_BREAKS.test(key)) {
			fail(field, `key「${key}」不能包含控制字符`);
			return {};
		}
		if (!options.keyPattern && key.includes("=")) {
			// 进程环境变量的 key 不能带 =，否则 spawn 传下去的 env 会被拆坏。
			fail(field, `key「${key}」不能包含 =`);
			return {};
		}
		if (typeof value !== "string") {
			fail(field, `「${key}」的值必须是字符串`);
			return {};
		}
		if (value.length > maxValueChars) {
			fail(field, `「${key}」的值不能超过 ${maxValueChars} 字符`);
			return {};
		}
		if (CONTROL_CHARS.test(value) || (!options.allowLineBreaks && LINE_BREAKS.test(value))) {
			fail(field, `「${key}」的值不能包含换行或控制字符`);
			return {};
		}
		// 不用 `out[key] = value`：即便前面已拒绝 __proto__，这里也用 defineProperty
		// 双保险，任何 key 都只能成为 own data property，不会触发原型 setter。
		Object.defineProperty(out, key, {
			value,
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	return out;
}

/* ── ${VAR} 展开 ───────────────────────────────────────────── */

/** 展开单个值；返回展开结果与展开不到的变量名（保留原占位符，便于人排查）。 */
export function expandMcpValue(
	value: string,
	env: NodeJS.ProcessEnv = process.env,
): { value: string; missing: string[] } {
	const missing: string[] = [];
	const expanded = value.replace(ENV_PLACEHOLDER, (match, name: string) => {
		const resolved = env[name];
		if (resolved === undefined) {
			if (!missing.includes(name)) missing.push(name);
			return match;
		}
		return resolved;
	});
	return { value: expanded, missing };
}

/** 这个 server 在 `env` / `headers` 里引用了但 `process.env` 没有的变量（去重、稳定顺序）。 */
export function missingEnvVarsOf(
	server: McpServerConfig,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const missing: string[] = [];
	for (const value of [...Object.values(server.env), ...Object.values(server.headers)]) {
		for (const name of expandMcpValue(value, env).missing) {
			if (!missing.includes(name)) missing.push(name);
		}
	}
	return missing;
}

/** 连接前展开 env / headers；缺失变量原样保留，由调用方按 `missingEnvVarsOf` 跳过。 */
export function resolveMcpServerValues(
	server: McpServerConfig,
	env: NodeJS.ProcessEnv = process.env,
): { env: Record<string, string>; headers: Record<string, string>; missing: string[] } {
	const missing: string[] = [];
	const expandMap = (source: Record<string, string>): Record<string, string> => {
		const out: Record<string, string> = {};
		for (const [key, value] of Object.entries(source)) {
			const result = expandMcpValue(value, env);
			for (const name of result.missing) {
				if (!missing.includes(name)) missing.push(name);
			}
			Object.defineProperty(out, key, {
				value: result.value,
				enumerable: true,
				configurable: true,
				writable: true,
			});
		}
		return out;
	};
	return { env: expandMap(server.env), headers: expandMap(server.headers), missing };
}

/**
 * 实际会被装进本进程的 server：enabled、校验通过、`${VAR}` 都能展开。
 * `loadMcpTools` 与 `restartPending` 必须用同一份判据，否则"配置没变"会说谎。
 */
export function connectableMcpServers(
	config: McpConfigRead,
	env: NodeJS.ProcessEnv = process.env,
): McpServerConfig[] {
	const missing = new Set(config.missingEnv.map((entry) => entry.id));
	return config.servers.filter(
		(server) =>
			server.enabled && !missing.has(server.id) && missingEnvVarsOf(server, env).length === 0,
	);
}

/**
 * 装配指纹：当前会装进进程的 server 配置的稳定哈希。
 *
 * `restartPending` 不能只比 server id 集合——只改 `access` / `includeTools` / `appendTools` /
 * `criticalTools` / 超时 / 密钥 / 参数，同样要重启才生效。这里把归一化配置（含 env / headers 的真实值）排序后
 * 取 sha256；只存哈希，不把密钥写进任何响应或日志。
 */
export function mcpConfigSignature(servers: readonly McpServerConfig[]): string {
	const stable = [...servers]
		.sort((a, b) => a.id.localeCompare(b.id))
		.map((server) => ({
			id: server.id,
			transport: server.transport,
			command: server.command ?? "",
			args: [...server.args],
			env: Object.fromEntries(Object.entries(server.env).sort(([a], [b]) => a.localeCompare(b))),
			cwd: server.cwd ?? "",
			url: server.url ?? "",
			headers: Object.fromEntries(
				Object.entries(server.headers).sort(([a], [b]) => a.localeCompare(b)),
			),
			enabled: server.enabled,
			access: server.access,
			connectTimeoutMs: server.connectTimeoutMs,
			callTimeoutMs: server.callTimeoutMs,
			includeTools: [...server.includeTools].sort(),
			appendTools: [...server.appendTools].sort(),
			criticalTools: [...(server.criticalTools ?? [])].sort(),
		}));
	return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

/* ── 写（原子）────────────────────────────────────────────── */

export type McpWriteResult =
	| { ok: true; servers: McpServerConfig[] }
	| { ok: false; errors: McpValidationError[] };

/**
 * 整体替换配置并原子落盘。
 *
 * `"***"` 的语义：保留旧值；旧配置里没有这个 key 就丢弃（绝不把 `***` 当真实值写进去）。
 * 校验失败一条都不写，返回全部字段级错误。
 */
export function writeMcpConfig(
	input: unknown,
	env: NodeJS.ProcessEnv = process.env,
): McpWriteResult {
	if (!isPlainObject(input) || !isPlainObject(input.servers)) {
		return {
			ok: false,
			errors: [{ server: "(root)", field: "servers", message: "请求体必须是 { servers: { ... } }" }],
		};
	}

	// 读旧值只为还原 `***`：MCP_ENABLED=false 时 readMcpConfig 按约定返回空，
	// 但 PUT 仍可能被调用（先把配置改好、下次启动再开）。这里强制读文件，避免把
	// 掩码值当成真实值落盘。
	const previous = readMcpConfig({ ...env, MCP_ENABLED: "true" }).servers;
	const previousById = new Map(previous.map((server) => [server.id, server]));
	// null 原型：PUT 的 server id / env key 在通过校验前还不能信任，
	// `patched["__proto__"] = ...` 不能去改原型（校验随后会拒绝这一类名字）。
	const patched: Record<string, unknown> = Object.create(null);
	for (const [id, raw] of Object.entries(input.servers)) {
		if (!isPlainObject(raw)) {
			patched[id] = raw;
			continue;
		}
		const next: Record<string, unknown> = { ...raw };
		for (const field of ["env", "headers"] as const) {
			const values = next[field];
			if (!isPlainObject(values)) continue;
			const merged: Record<string, unknown> = Object.create(null);
			for (const [key, value] of Object.entries(values)) {
				if (value === "***") {
					const old = previousById.get(id)?.[field]?.[key];
					if (old !== undefined) merged[key] = old;
					continue;
				}
				merged[key] = value;
			}
			next[field] = merged;
		}
		patched[id] = next;
	}

	const validated = validateMcpServers(patched);
	if (validated.errors.length > 0) return { ok: false, errors: validated.errors };

	const path = mcpConfigPath(env);
	mkdirSync(dirname(path), { recursive: true });
	const body = `${JSON.stringify(
		{ servers: Object.fromEntries(validated.servers.map((server) => [server.id, serverToRaw(server)])) },
		null,
		"\t",
	)}\n`;
	const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
	try {
		writeFileSync(temp, body, "utf8");
		renameSync(temp, path);
		rawCache = null;
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
	return { ok: true, servers: validated.servers };
}

function serverToRaw(server: McpServerConfig): Record<string, unknown> {
	return {
		transport: server.transport,
		...(server.command === undefined ? {} : { command: server.command }),
		args: [...server.args],
		env: { ...server.env },
		...(server.cwd === undefined ? {} : { cwd: server.cwd }),
		...(server.url === undefined ? {} : { url: server.url }),
		headers: { ...server.headers },
		enabled: server.enabled,
		access: server.access,
		connectTimeoutMs: server.connectTimeoutMs,
		callTimeoutMs: server.callTimeoutMs,
		includeTools: [...server.includeTools],
		appendTools: [...server.appendTools],
		criticalTools: [...(server.criticalTools ?? [])],
	};
}

/* ── GET 用的掩码投影 ─────────────────────────────────────── */

/** `env` / `headers` 只回 key 名与 `***`；绝不回值。 */
export function maskedConfigView(env: NodeJS.ProcessEnv = process.env): McpConfigView {
	const config = readMcpConfig(env);
	return {
		enabled: config.enabled,
		path: config.path,
		servers: config.servers.map((server) => ({
			id: server.id,
			transport: server.transport,
			...(server.command === undefined ? {} : { command: server.command }),
			args: [...server.args],
			...(server.cwd === undefined ? {} : { cwd: server.cwd }),
			...(server.url === undefined ? {} : { url: server.url }),
			env: maskValues(server.env),
			headers: maskValues(server.headers),
			envKeys: Object.keys(server.env),
			headerKeys: Object.keys(server.headers),
			enabled: server.enabled,
			access: server.access,
			connectTimeoutMs: server.connectTimeoutMs,
			callTimeoutMs: server.callTimeoutMs,
			includeTools: [...server.includeTools],
			appendTools: [...server.appendTools],
			criticalTools: [...(server.criticalTools ?? [])],
		})),
		invalid: config.invalid,
		missingEnv: config.missingEnv,
	};
}

function maskValues(values: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of Object.keys(values)) {
		Object.defineProperty(out, key, {
			value: "***",
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	return out;
}

/* ── 小工具 ───────────────────────────────────────────────── */

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function cloneServer(server: McpServerConfig): McpServerConfig {
	return {
		...server,
		args: [...server.args],
		env: { ...server.env },
		headers: { ...server.headers },
		includeTools: [...server.includeTools],
		appendTools: [...server.appendTools],
		criticalTools: [...(server.criticalTools ?? [])],
	};
}
