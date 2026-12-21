import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { flagEnabled } from "@lifediary/core/flags";
import { PERSONA_WRITE_BODY_MAX, PERSONA_WRITE_WHY_MAX, type PersonaAskResult, type PersonaHit, type PersonaWriteInput, type PersonaWriteResult } from "@lifediary/core/bank-types";
import {
	MCP_LIMITS,
	missingEnvVarsOf,
	validateMcpServerEntry,
	type McpServerConfig,
	type McpTransport,
	type McpValidationError,
} from "./mcp-config.ts";
import { McpCallFailed, McpCallTimeout, McpManager } from "./mcp-client.ts";
import {
	clearPersonaLightRecall,
	personaCatalogTrim,
	personaInjectGatesClosed,
} from "@lifediary/agent/persona-inject.ts";
import { resolveToolPolicy } from "@lifediary/agent/tool-policy.ts";

/**
 * 记忆库槽位（2026-12-05 改走 MCP，方案见
 * docs/设计方案/2026-12-05-记忆库槽位改走MCP（退役一读一写）.md）。
 *
 * 一句话：`recall` / `remember` 的工具名、schema、注册顺序不变；后面挂哪个库由槽位决定：
 *   - `builtin`：内置记忆引擎（`engine.recall` / `engine.remember`）；
 *   - `external`：一个用户配置的 MCP server（`.data/memory-bank.json` 内嵌 server 定义），
 *     经**私有 McpManager** 懒连接，不注册成 `mcp__` 工具、不引用 `.data/mcp.json` 的 server id。
 *
 * 边界（硬约束）：
 *   - 记忆库的 MCP 连接是槽位内部实现：不注册工具、不改通用 MCP 装配、不与 `.data/mcp.json`
 *     共用连接或权限口径；
 *   - 读/写失败一律 `ok:false`，**绝不回落内置库**；
 *   - 日志只记工具名 / 状态 / 耗时，不记 query / body / env / headers / 原始错误正文；
 *   - 配置读写原子写；v1（root/ask/repair）读到即视为不可用（`legacy:true`），
 *     不自动改写、不删除。
 *
 * 装配方向：本模块不 import `agent/*` 与 `tools.ts`（避免环）。它给 `tools.ts`（经 ToolDeps）
 * 与 `lifecycle-harness.ts`（注入 / 闸门）提供能力。
 */

export const MEMORY_BANK_FILE_DEFAULT = ".data/memory-bank.json";
const CONFIG_VERSION = 2;

export type MemoryBankActive = "builtin" | "external";
export type MemoryBankStatus =
	| "ok"
	| "disabled"
	| "invalid"
	| "missing_env"
	| "missing_tool"
	| "timeout"
	| "failed";
export type MemoryBankOrigin = "env" | "user";

/** 记忆工具两档超时：轻召回短、工具调用长，超时行为按调用形态分开。 */
export interface MemoryBankTimeouts {
	/** 每轮轻召回的单次预算（500..30000）。 */
	lightMs: number;
	/** 工具调用（recall / remember / catalog）的单次预算（1000..120000）。 */
	askMs: number;
}

export const DEFAULT_MEMORY_BANK_TIMEOUTS: Readonly<MemoryBankTimeouts> = {
	lightMs: 8_000,
	askMs: 15_000,
};

/** clamp 边界（写配置与 API 保存共用）：0 / 非数字回落默认，越界收进边界。 */
export const MEMORY_BANK_TIMEOUT_RANGES = {
	lightMs: { min: 500, max: 30_000 },
	askMs: { min: 1_000, max: 120_000 },
} as const;

/**
 * 外接库 = 内嵌的 MCP server 定义（不引用 `.data/mcp.json`）。
 * `env` / `headers` 的值支持 `${VAR}`，连接时从 process.env 展开。
 */
export interface ExternalBankRecord {
	id: string;
	name: string;
	transport: McpTransport;
	/** stdio 必填。 */
	command?: string;
	args: string[];
	cwd?: string;
	env: Record<string, string>;
	/** http 必填。 */
	url?: string;
	headers: Record<string, string>;
	/** true → recall mode=hybrid；false → keyword。轻召回永远 keyword。 */
	vector: boolean;
	origin: MemoryBankOrigin;
	addedAt: string;
}

export interface MemoryBankConfig {
	v: number;
	active: MemoryBankActive;
	external: ExternalBankRecord | null;
	timeouts: MemoryBankTimeouts;
	/** 读到 v1（root/ask/repair）：视为不可用，不自动改写、不删除。 */
	legacy: boolean;
}

export interface MemoryBankCapabilities {
	read: boolean;
	write: boolean;
	catalog: boolean;
}

/** GET /bank 用的投影：env / headers 只回 key 与 `***`，绝不回值。 */
export interface ExternalBankView {
	id: string;
	name: string;
	transport: McpTransport;
	command?: string;
	args: string[];
	cwd?: string;
	env: Record<string, string>;
	url?: string;
	headers: Record<string, string>;
	envKeys: string[];
	headerKeys: string[];
	vector: boolean;
	origin: MemoryBankOrigin;
	addedAt: string;
	status: MemoryBankStatus;
	capabilities: MemoryBankCapabilities;
	/** 最近一次连接缓存的工具名（未连接过 = []）。 */
	tools: string[];
	/** `${VAR}` 展开不到的变量名（非空 = 该 server 不可用）。 */
	missingEnv: string[];
}

export interface MemoryBankState {
	enabled: boolean;
	active: MemoryBankActive;
	external: ExternalBankView | null;
	timeouts: MemoryBankTimeouts;
	/** 读到 v1 配置：外接槽位不可用，页面提示重新接入。 */
	legacy: boolean;
	/** 当前记忆工具面（只列名字；注册发生在 createTools 的装配期）。 */
	tools: string[];
}

export interface BankProbeResult {
	ok: boolean;
	status: MemoryBankStatus;
	/** 连上后 tools/list 的结果（只列名字）。 */
	tools: string[];
	catalog?: { ok: boolean; lines: string[] };
	/** 给人看的短说明（不含路径细节与密钥）。 */
	message?: string;
	error?: string;
	/** 校验失败时的字段级错误（不含 env / headers 的值）。 */
	errors?: McpValidationError[];
}

export interface BankSwitchResult {
	ok: boolean;
	active: MemoryBankActive;
	status?: 400 | 404 | 409;
	error?: string;
	message?: string;
}

export interface BankSaveResult {
	ok: boolean;
	active: MemoryBankActive;
	external?: ExternalBankView | null;
	probe?: BankProbeResult;
	status?: 400 | 404 | 409;
	error?: string;
	message?: string;
}

export interface BankDeleteResult {
	ok: boolean;
	deleted?: string;
	active: MemoryBankActive;
	status?: 404;
	error?: string;
	message?: string;
}

export interface BankTimeoutsResult {
	ok: boolean;
	timeouts: MemoryBankTimeouts;
	status?: 400;
	error?: string;
	message?: string;
}

/** 测试注入口：只留 env（MCP 连接由 fixture server 进程承担，不再注入 spawn）。 */
export interface BankDeps {
	env?: NodeJS.ProcessEnv;
}

/** 配置文件落点（`MEMORY_BANK_PATH` 可覆盖；每次现读 env，测试可换临时文件）。 */
export function memoryBankConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	return resolve(env.MEMORY_BANK_PATH?.trim() || MEMORY_BANK_FILE_DEFAULT);
}

/**
 * 回滚开关（默认开）：`MEMORY_BANK_MCP=false` / `0` / `off` → 外接槽位整体不可用，
 * `active` 强制 builtin。刻意不复用 `MCP_ENABLED`：通用 MCP 关掉不应连带记忆库。
 */
export function memoryBankMcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.MEMORY_BANK_MCP ?? "").trim().toLowerCase();
	return !(raw === "false" || raw === "0" || raw === "off");
}

function emptyConfig(): MemoryBankConfig {
	return {
		v: CONFIG_VERSION,
		active: "builtin",
		external: null,
		timeouts: { ...DEFAULT_MEMORY_BANK_TIMEOUTS },
		legacy: false,
	};
}

function nowIsoWithOffset(): string {
	const d = new Date();
	const pad = (n: number): string => String(n).padStart(2, "0");
	const offset = -d.getTimezoneOffset();
	const sign = offset >= 0 ? "+" : "-";
	const abs = Math.abs(offset);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function newBankId(): string {
	return `bank_${randomBytes(4).toString("hex")}`;
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clampTimeout(value: unknown, range: { min: number; max: number }, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(range.max, Math.max(range.min, Math.round(value)));
}

function sanitizeTimeouts(raw: unknown): MemoryBankTimeouts {
	const row = isRecord(raw) ? raw : {};
	return {
		lightMs: clampTimeout(
			row.lightMs,
			MEMORY_BANK_TIMEOUT_RANGES.lightMs,
			DEFAULT_MEMORY_BANK_TIMEOUTS.lightMs,
		),
		askMs: clampTimeout(row.askMs, MEMORY_BANK_TIMEOUT_RANGES.askMs, DEFAULT_MEMORY_BANK_TIMEOUTS.askMs),
	};
}

/** 内嵌 server 定义 → 通用 McpServerConfig（连接用；不落盘）。 */
function recordToServer(record: ExternalBankRecord, timeouts: MemoryBankTimeouts): McpServerConfig {
	return {
		id: record.id,
		transport: record.transport,
		...(record.command === undefined ? {} : { command: record.command }),
		args: [...record.args],
		...(record.cwd === undefined ? {} : { cwd: record.cwd }),
		env: { ...record.env },
		...(record.url === undefined ? {} : { url: record.url }),
		headers: { ...record.headers },
		enabled: true,
		access: "write",
		connectTimeoutMs: Math.min(
			MCP_LIMITS.maxConnectTimeoutMs,
			Math.max(MCP_LIMITS.minConnectTimeoutMs, timeouts.askMs),
		),
		callTimeoutMs: Math.min(
			MCP_LIMITS.maxCallTimeoutMs,
			Math.max(MCP_LIMITS.minCallTimeoutMs, timeouts.askMs),
		),
		includeTools: [],
		appendTools: [],
	};
}

interface NormalizedExternal {
	record: ExternalBankRecord | null;
	errors: McpValidationError[];
}

/**
 * GET 视图把 env / headers 的值投影成 `***`；PUT / probe 收到 `***` 时保留旧值
 * （要清空就删 key）。与 `mcp-config.writeMcpConfig` 同一口径，避免把掩码字面量写进配置。
 */
function unmaskServerInput(raw: unknown, existing: ExternalBankRecord | undefined): unknown {
	if (!isRecord(raw) || !existing) return raw;
	const next: Record<string, unknown> = { ...raw };
	for (const field of ["env", "headers"] as const) {
		const values = next[field];
		if (!isRecord(values)) continue;
		const merged: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(values)) {
			if (value === "***") {
				const old = existing[field][key];
				if (old !== undefined) merged[key] = old;
				continue;
			}
			merged[key] = value;
		}
		next[field] = merged;
	}
	return next;
}

/**
 * 校验并归一一条内嵌 server 定义。复用 `mcp-config.ts` 的 `validateMcpServerEntry`
 * （id 白名单、command / url / cwd / args / env / headers 的上限与安全 key 规则），
 * 只保留记忆库需要的字段（enabled / access / 超时 / includeTools / appendTools 不落盘）。
 */
function normalizeExternal(raw: unknown, fallbackId: string, existing?: ExternalBankRecord): NormalizedExternal {
	const source = unmaskServerInput(raw, existing);
	if (!isRecord(source)) {
		return {
			record: null,
			errors: [{ server: fallbackId, field: "server", message: "server 配置必须是对象" }],
		};
	}
	const id = isString(source.id) && source.id.trim() ? source.id.trim() : (existing?.id ?? fallbackId);
	const candidate = {
		transport: source.transport,
		command: source.command,
		args: source.args,
		cwd: source.cwd,
		env: source.env,
		url: source.url,
		headers: source.headers,
		enabled: true,
		access: "write" as const,
		connectTimeoutMs: 15_000,
		callTimeoutMs: 120_000,
		includeTools: [],
		appendTools: [],
	};
	const validated = validateMcpServerEntry(id, candidate);
	if (validated.errors.length > 0 || !validated.server) {
		return { record: null, errors: validated.errors };
	}
	const server = validated.server;
	const name = isString(source.name) && source.name.trim() ? source.name.trim().slice(0, 60) : (existing?.name ?? "外部记忆库");
	return {
		record: {
			id: server.id,
			name,
			transport: server.transport,
			...(server.command === undefined ? {} : { command: server.command }),
			args: [...server.args],
			...(server.cwd === undefined ? {} : { cwd: server.cwd }),
			env: { ...server.env },
			...(server.url === undefined ? {} : { url: server.url }),
			headers: { ...server.headers },
			vector: source.vector === true,
			origin: source.origin === "env" ? "env" : (existing?.origin ?? "user"),
			addedAt:
				isString(source.addedAt) && source.addedAt.trim()
					? source.addedAt.trim()
					: (existing?.addedAt ?? nowIsoWithOffset()),
		},
		errors: [],
	};
}

/** v1 判定：出现 root / ask / repair 且没有 transport。 */
function looksLikeV1External(raw: unknown): boolean {
	if (!isRecord(raw)) return false;
	if (isString(raw.transport)) return false;
	return ["root", "ask", "repair"].some((key) => key in raw);
}

function sanitizeConfig(raw: unknown): MemoryBankConfig {
	const base = emptyConfig();
	if (!isRecord(raw)) return base;
	const legacy = raw.v === 1 || looksLikeV1External(raw.external);
	if (legacy) {
		// 不自动迁移：root + ask/repair 猜不出等价的 MCP command。只保留超时读口径。
		return { ...base, timeouts: sanitizeTimeouts(raw.timeouts), legacy: true };
	}
	const normalized = normalizeExternal(raw.external, "bank_unknown");
	const external = normalized.record;
	const active: MemoryBankActive = raw.active === "external" && external ? "external" : "builtin";
	return { v: CONFIG_VERSION, active, external, timeouts: sanitizeTimeouts(raw.timeouts), legacy: false };
}

interface ConfigCache {
	path: string;
	mtimeMs: number;
	size: number;
	config: MemoryBankConfig;
}
let configCache: ConfigCache | null = null;

function atomicWrite(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
	try {
		writeFileSync(temp, content, "utf8");
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

function errorCodeOf(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : "unknown";
}

function readRawConfigObject(path: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * 写盘前的合并：保留本模块不认识的顶层字段与 external 行上的扩展字段。
 * legacy 配置且没有显式更换 external 时，原样保留旧的 external（不删除、不改写）。
 */
function configForWrite(config: MemoryBankConfig, path: string): Record<string, unknown> {
	const raw = readRawConfigObject(path) ?? {};
	if (config.legacy && config.external === null) {
		return {
			...raw,
			v: raw.v ?? 1,
			// 不把内存里的"降级为 builtin"写回去：原文件的 active 原样保留。
			active: raw.active ?? config.active,
			external: raw.external ?? null,
			timeouts: config.timeouts,
		};
	}
	const rawExternal = raw.external;
	const sameBank =
		config.external &&
		isRecord(rawExternal) &&
		rawExternal.id === config.external.id;
	const external = config.external
		? { ...(sameBank ? (rawExternal as Record<string, unknown>) : {}), ...config.external }
		: null;
	return { ...raw, v: config.v, active: config.active, external, timeouts: config.timeouts };
}

function writeConfigFile(config: MemoryBankConfig, env: NodeJS.ProcessEnv): boolean {
	try {
		const path = memoryBankConfigPath(env);
		atomicWrite(path, `${JSON.stringify(configForWrite(config, path), null, 2)}\n`);
		return true;
	} catch (error) {
		console.warn(`[memory-bank] 配置写入失败（本次仍按内存值生效）: ${errorCodeOf(error)}`);
		return false;
	}
}

/**
 * 读配置。文件是唯一事实源；文件不存在 = 空配置（不再从 env 播种）。
 * mtime + size 缓存：PUT /bank 与页面轮询不反复读盘。
 */
export function readMemoryBankConfig(env: NodeJS.ProcessEnv = process.env): MemoryBankConfig {
	const path = memoryBankConfigPath(env);
	let mtimeMs = 0;
	let size = 0;
	let exists = false;
	try {
		const stat = statSync(path);
		mtimeMs = stat.mtimeMs;
		size = stat.size;
		exists = true;
	} catch {
		/* 文件不存在：空配置 */
	}
	if (configCache && configCache.path === path && configCache.mtimeMs === mtimeMs && configCache.size === size) {
		return configCache.config;
	}
	if (!exists) {
		const config = emptyConfig();
		configCache = { path, mtimeMs: 0, size: 0, config };
		return config;
	}
	let config = emptyConfig();
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		config = sanitizeConfig(parsed);
		if (config.legacy) {
			console.warn("[memory-bank] 读到 v1 配置（root/ask/repair）：外接槽位不可用，请重新接入 MCP server");
		} else if (config.active === "builtin" && (parsed as { active?: unknown })?.active === "external") {
			console.warn("[memory-bank] 外部库配置不完整（active=external 但 external 无效），按内置库处理");
		}
	} catch (error) {
		console.warn(`[memory-bank] 配置文件无法解析，按内置库处理: ${errorCodeOf(error)}`);
	}
	configCache = { path, mtimeMs, size, config };
	return config;
}

/** 测试 / 探针：清配置缓存（换 MEMORY_BANK_PATH 或同一文件被外部改写后）。 */
export function resetMemoryBankCacheForTests(): void {
	configCache = null;
	bankCatalogCache = null;
	bankCatalogFailedAt = 0;
	resetBankRuntime();
}

/** 当前槽位：external 只在「开关开 + 配置里有 external + active=external」时成立。 */
export function activeBank(env: NodeJS.ProcessEnv = process.env): MemoryBankActive {
	if (!memoryBankMcpEnabled(env)) return "builtin";
	const config = readMemoryBankConfig(env);
	return config.active === "external" && config.external ? "external" : "builtin";
}

export function isExternalBankActive(env: NodeJS.ProcessEnv = process.env): boolean {
	return activeBank(env) === "external";
}

export function isBuiltinBankActive(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isExternalBankActive(env);
}

/* ── 运行时：私有 McpManager（懒连接 + 工具名缓存） ───────── */

interface BankRuntime {
	key: string;
	manager: McpManager;
}

let bankRuntime: BankRuntime | null = null;
let bankConnecting: { key: string; promise: Promise<McpManager | null> } | null = null;
let bankTools: { key: string; names: Set<string> } | null = null;
let bankFailure: { key: string; status: "timeout" | "failed" | "missing_tool" } | null = null;

/** 配置的内容指纹（只在内存里；含 env 值，绝不进日志）。 */
function recordKey(record: ExternalBankRecord): string {
	return JSON.stringify(record);
}

function currentTools(record: ExternalBankRecord): Set<string> | null {
	if (!bankTools || bankTools.key !== recordKey(record)) return null;
	return bankTools.names;
}

function discardRuntime(): void {
	const runtime = bankRuntime;
	bankRuntime = null;
	if (runtime) {
		void runtime.manager.close().catch(() => undefined);
	}
}

/** 配置变更（PUT / DELETE external）或 harness 退出：关连接、清工具名缓存。 */
function resetBankRuntime(): void {
	discardRuntime();
	bankConnecting = null;
	bankTools = null;
	bankFailure = null;
	bankCatalogCache = null;
	bankCatalogFailedAt = 0;
	clearPersonaLightRecall();
}

/** harness 退出路径：只关连接，保留配置与（同一配置的）工具名缓存。 */
export function closeMemoryBankMcp(): void {
	discardRuntime();
}

/**
 * 配置是否能用于连接：transport / command / url 合法 + `${VAR}` 都能展开。
 * 校验本身在写入与读取时已经做过；这里只按当前 env 判 missing-env。
 */
function serverIssue(
	record: ExternalBankRecord,
	env: NodeJS.ProcessEnv,
): { status: MemoryBankStatus; error?: string; missing: string[] } {
	if (!memoryBankMcpEnabled(env)) return { status: "disabled", error: "外接记忆库已关闭（MEMORY_BANK_MCP=false）", missing: [] };
	const server = recordToServer(record, readMemoryBankConfig(env).timeouts);
	if (server.transport === "stdio" && !server.command) {
		return { status: "invalid", error: "MCP server 缺少 command", missing: [] };
	}
	if (server.transport === "http" && !server.url) {
		return { status: "invalid", error: "MCP server 缺少 url", missing: [] };
	}
	const missing = missingEnvVarsOf(server, env);
	if (missing.length > 0) {
		return { status: "missing_env", error: `缺少环境变量：${missing.join("、")}`, missing };
	}
	return { status: "ok", missing };
}

function usableExternal(env: NodeJS.ProcessEnv): ExternalBankRecord | null {
	if (!memoryBankMcpEnabled(env)) return null;
	if (!isExternalBankActive(env)) return null;
	const config = readMemoryBankConfig(env);
	if (!config.external) return null;
	if (serverIssue(config.external, env).status !== "ok") return null;
	return config.external;
}

/**
 * 懒连接。每个 harness / 进程持有一个私有 manager；同一配置只连一次。
 * 连接失败不无限重试：本次调用返回失败，下一次调用再重建一次。
 */
async function ensureConnection(
	env: NodeJS.ProcessEnv,
	timeoutMs: number,
): Promise<{ record: ExternalBankRecord; manager: McpManager } | null> {
	const record = usableExternal(env);
	if (!record) return null;
	const key = recordKey(record);
	if (bankRuntime && bankRuntime.key === key) return { record, manager: bankRuntime.manager };
	if (bankConnecting && bankConnecting.key === key) {
		const manager = await bankConnecting.promise;
		return manager ? { record, manager } : null;
	}

	const timeouts = readMemoryBankConfig(env).timeouts;
	const server = recordToServer(record, timeouts);
	const budget = Math.max(1_000, timeoutMs);
	const promise = (async (): Promise<McpManager | null> => {
		// 旧配置的连接先收掉；同一时刻只留一个私有 manager。
		discardRuntime();
		const manager = new McpManager();
		const results = await manager.connectAll([server], {
			totalBudgetMs: budget,
			listTimeoutMs: Math.min(5_000, budget),
		});
		const result = results[0];
		const names = new Set((result?.tools ?? []).map((tool) => tool.name));
		if (result && result.status === "ready") {
			bankRuntime = { key, manager };
			bankTools = { key, names };
			bankFailure = null;
			return manager;
		}
		await manager.close().catch(() => undefined);
		// no-tools 也是一种"连接成功但没有能力"：把空名单缓存下来，readable 直接 false。
		if (result?.status === "no-tools") bankTools = { key, names };
		bankFailure = {
			key,
			status: result?.status === "timeout" ? "timeout" : result?.status === "no-tools" ? "missing_tool" : "failed",
		};
		console.warn(`[memory-bank] MCP 连接未就绪 status=${result?.status ?? "failed"}`);
		return null;
	})();

	bankConnecting = { key, promise };
	try {
		return await promise.then((manager) => (manager ? { record, manager } : null));
	} finally {
		if (bankConnecting?.promise === promise) bankConnecting = null;
	}
}

interface ToolCallOutcome {
	ok: boolean;
	data?: Record<string, unknown>;
	error?: string;
	timedOut?: boolean;
}

/** 解析 MCP tools/call 的 content（只认第一段 text JSON）。 */
function parseToolResult(raw: unknown): ToolCallOutcome {
	if (!isRecord(raw)) return { ok: false, error: "外部记忆库返回结构不符" };
	const content = raw.content;
	const text = Array.isArray(content)
		? content
				.filter((item): item is Record<string, unknown> => isRecord(item) && item.type === "text")
				.map((item) => item.text)
				.find((value): value is string => typeof value === "string")
		: undefined;
	if (text === undefined) return { ok: false, error: "外部记忆库返回结构不符（缺 text）" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { ok: false, error: "外部记忆库返回不是合法 JSON" };
	}
	if (!isRecord(parsed)) return { ok: false, error: "外部记忆库返回结构不符" };
	const failed = raw.isError === true || (typeof parsed.error === "string" && parsed.error.length > 0);
	if (failed) {
		return { ok: false, error: typeof parsed.error === "string" ? parsed.error : "外部记忆库返回失败", data: parsed };
	}
	return { ok: true, data: parsed };
}

async function callTool(
	manager: McpManager,
	serverId: string,
	tool: string,
	args: Record<string, unknown>,
	timeoutMs: number,
	options: { discardOnError?: boolean; failureKey?: string } = {},
): Promise<ToolCallOutcome> {
	const started = Date.now();
	try {
		const raw = await manager.call(serverId, tool, args, timeoutMs);
		const outcome = parseToolResult(raw);
		if (options.failureKey) bankFailure = null;
		// 只记工具名 / 状态 / 耗时；不记参数与正文。
		console.log(`[memory-bank] tool=${tool} ok=${outcome.ok} ${Date.now() - started}ms`);
		return outcome;
	} catch (error) {
		const timedOut = error instanceof McpCallTimeout;
		const category = error instanceof McpCallFailed ? error.category : "unknown";
		// 连接类错误（closed / failed / timeout）丢弃连接并标失败；下一次调用重建一次。
		// 探测用的是临时 manager，不能连带把生产连接也丢掉。
		if (options.discardOnError !== false) {
			discardRuntime();
			if (options.failureKey) bankFailure = { key: options.failureKey, status: timedOut ? "timeout" : "failed" };
		}
		console.warn(`[memory-bank] tool=${tool} error=${timedOut ? "timeout" : category} ${Date.now() - started}ms`);
		return {
			ok: false,
			error: timedOut ? "外部记忆库调用超时" : "外部记忆库连接失败",
			...(timedOut ? { timedOut: true } : {}),
		};
	}
}

/** 当前配置下的工具名（未连接过 = null）。 */
/* ── 探测（不落盘） ──────────────────────────────────────── */

/**
 * 探测一条内嵌 server：连上 + `tools/list` + 试调 `catalog`，**不落盘**。
 * `recall` / `catalog` 缺失视为不可接入；`remember` 缺失 = 只读库（仍可接入）。
 */
export async function probeBank(serverInput: unknown, deps: BankDeps = {}): Promise<BankProbeResult> {
	const env = deps.env ?? process.env;
	const normalized = normalizeExternal(serverInput, "bank_probe", readMemoryBankConfig(env).external ?? undefined);
	if (!normalized.record) {
		const message = normalized.errors.map((error) => `${error.field}：${error.message}`).join("；") || "server 配置不合法";
		return { ok: false, status: "invalid", tools: [], message, error: "invalid_server", errors: normalized.errors };
	}
	const record = normalized.record;
	const timeouts = readMemoryBankConfig(env).timeouts;
	const issue = serverIssue(record, env);
	if (issue.status !== "ok") {
		return {
			ok: false,
			status: issue.status,
			tools: [],
			message: issue.error,
			error: issue.status,
		};
	}

	const manager = new McpManager();
	let tools: string[] = [];
	try {
		const results = await manager.connectAll([recordToServer(record, timeouts)], {
			totalBudgetMs: timeouts.askMs,
			listTimeoutMs: Math.min(5_000, timeouts.askMs),
		});
		const result = results[0];
		tools = (result?.tools ?? []).map((tool) => tool.name);
		if (!result || result.status !== "ready") {
			return {
				ok: false,
				status: result?.status === "timeout" ? "timeout" : "failed",
				tools,
				message: result?.error ?? "MCP server 没连上",
				error: result?.status ?? "failed",
			};
		}
		const names = new Set(tools);
		if (!names.has("catalog") || !names.has("recall")) {
			return {
				ok: false,
				status: "missing_tool",
				tools,
				message: "MCP server 缺少 catalog 或 recall 工具",
				error: "missing_tool",
			};
		}
		const outcome = await callTool(manager, record.id, "catalog", {}, timeouts.askMs, { discardOnError: false });
		if (!outcome.ok) {
			return {
				ok: false,
				status: outcome.timedOut ? "timeout" : "failed",
				tools,
				catalog: { ok: false, lines: [] },
				message: outcome.error ?? "catalog 调用失败",
				error: outcome.error,
			};
		}
		return {
			ok: true,
			status: "ok",
			tools,
			catalog: { ok: true, lines: catalogLines(outcome.data ?? {}) },
			...(names.has("remember") ? {} : { message: "没有 remember 工具：这个库只读" }),
		};
	} finally {
		await manager.close().catch(() => undefined);
	}
}

/* ── 接入 / 切换 / 删除 / 超时 ───────────────────────────── */

export interface BankSaveInput {
	/** 内嵌 MCP server 定义（未校验的原始对象）。 */
	server: unknown;
	name?: string;
	/** 缺省 = server.vector。 */
	vector?: boolean;
}

/**
 * 接入 / 更换外接库：探测通过才保存；**不自动切换**（切换仍走 `setActiveBank`）。
 * 保存前先关旧连接；env / headers 原样落盘（含 `${VAR}` 占位符），不出现在日志。
 */
export async function setExternalBank(input: BankSaveInput, deps: BankDeps = {}): Promise<BankSaveResult> {
	const env = deps.env ?? process.env;
	const config = readMemoryBankConfig(env);
	const normalized = normalizeExternal(input.server, config.external?.id ?? "bank_unknown", config.external ?? undefined);
	if (!normalized.record) {
		const message = normalized.errors.map((error) => `${error.field}：${error.message}`).join("；") || "server 配置不合法";
		return {
			ok: false,
			active: activeBank(env),
			status: 400,
			error: "invalid_server",
			message,
			probe: { ok: false, status: "invalid", tools: [], message, error: "invalid_server", errors: normalized.errors },
		};
	}
	const probe = await probeBank(input.server, deps);
	if (!probe.ok) {
		return {
			ok: false,
			active: activeBank(env),
			status: 400,
			error: "probe_failed",
			message: probe.message ?? "探测未通过",
			probe,
		};
	}
	const record: ExternalBankRecord = {
		...normalized.record,
		name: input.name?.trim().slice(0, 60) || normalized.record.name,
		vector: input.vector === undefined ? normalized.record.vector : input.vector === true,
		origin: "user",
		addedAt: nowIsoWithOffset(),
	};
	const next: MemoryBankConfig = { ...config, external: record, legacy: false };
	writeConfigFile(next, env);
	configCache = null;
	resetBankRuntime();
	// 当前正在用外接库时换了 server：立刻拉一次新目录，别让注入段等到下一个 10 分钟 tick。
	if (activeBank(env) === "external") void refreshBankCatalogInjection(env);
	console.log(`[memory-bank] 外部 MCP server 已保存 tools=${probe.tools.length}`);
	return { ok: true, active: activeBank(env), external: externalView(record, env), probe };
}

/**
 * 切换槽位。切 external 前校验配置可用；工具栏里没有 recall（已缓存）时拒绝。
 * 切成功后清目录缓存与轻召回节流账本。
 */
export function setActiveBank(active: MemoryBankActive, env: NodeJS.ProcessEnv = process.env): BankSwitchResult {
	if (active !== "builtin" && active !== "external") {
		return { ok: false, active: activeBank(env), status: 400, error: "bad_active", message: "active 只能是 builtin 或 external" };
	}
	const config = readMemoryBankConfig(env);
	if (active === "external") {
		if (!memoryBankMcpEnabled(env)) {
			return { ok: false, active: config.active, status: 400, error: "bank_mcp_disabled", message: "外接记忆库已关闭（MEMORY_BANK_MCP=false）" };
		}
		if (!config.external) {
			return { ok: false, active: config.active, status: 400, error: "no_external_bank", message: "还没有接入外部记忆库" };
		}
		const issue = serverIssue(config.external, env);
		if (issue.status !== "ok") {
			return { ok: false, active: config.active, status: 400, error: issue.status, message: issue.error ?? "外部记忆库配置不可用" };
		}
		const names = currentTools(config.external);
		if (names && !names.has("recall")) {
			return { ok: false, active: config.active, status: 400, error: "missing_tool", message: "外部记忆库没有 recall 工具" };
		}
	}
	const next: MemoryBankConfig = { ...config, active };
	writeConfigFile(next, env);
	configCache = null;
	invalidateBankCatalog();
	if (active === "external") void refreshBankCatalogInjection(env);
	console.log(`[memory-bank] 槽位切换：${active}`);
	return { ok: true, active };
}

/** 移除外接库；若当前正用着它，先切回 builtin。 */
export function deleteExternalBank(env: NodeJS.ProcessEnv = process.env): BankDeleteResult {
	const config = readMemoryBankConfig(env);
	if (!config.external) {
		return { ok: false, active: config.active, status: 404, error: "not_found", message: "还没有接入外部记忆库" };
	}
	const deleted = config.external.id;
	const next: MemoryBankConfig = {
		v: CONFIG_VERSION,
		active: config.active === "external" ? "builtin" : config.active,
		external: null,
		timeouts: config.timeouts,
		legacy: false,
	};
	writeConfigFile(next, env);
	configCache = null;
	resetBankRuntime();
	invalidateBankCatalog();
	console.log("[memory-bank] 外部库已移除");
	return { ok: true, deleted, active: next.active };
}

/** 保存两档超时（局部更新）：只改给了的字段，缺省字段保持当前值。 */
export function setMemoryBankTimeouts(
	input: { lightMs?: number; askMs?: number },
	env: NodeJS.ProcessEnv = process.env,
): BankTimeoutsResult {
	const config = readMemoryBankConfig(env);
	const timeouts = sanitizeTimeouts({
		lightMs: input.lightMs !== undefined ? input.lightMs : config.timeouts.lightMs,
		askMs: input.askMs !== undefined ? input.askMs : config.timeouts.askMs,
	});
	const next: MemoryBankConfig = { ...config, timeouts };
	writeConfigFile(next, env);
	configCache = null;
	console.log(`[memory-bank] 超时已保存 light=${timeouts.lightMs}ms ask=${timeouts.askMs}ms`);
	return { ok: true, timeouts };
}

/* ── 目录缓存（10 分钟，注入用）──────────────────────────── */

let bankCatalogCache: string | null = null;
let bankCatalogFailedAt = 0;
const BANK_CATALOG_FAILURE_COOLDOWN_MS = 60_000;
const BANK_CATALOG_REFRESH_MS = 10 * 60_000;
let bankCatalogTimer: ReturnType<typeof setInterval> | null = null;

interface CatalogResult {
	ok: boolean;
	lines: string[];
	error?: string;
}
let catalogResultCache: { key: string; at: number; result: CatalogResult } | null = null;
const CATALOG_RESULT_CACHE_MS = 10 * 60_000;

/** 当前外接库的（裁剪后）目录文本；没成功拉过 = null（整段不注）。 */
export function bankCatalogCachedText(): string | null {
	return bankCatalogCache;
}

function invalidateBankCatalog(): void {
	bankCatalogCache = null;
	bankCatalogFailedAt = 0;
	catalogResultCache = null;
	clearPersonaLightRecall();
}

/** MCP catalog → 文本行（counts / layers，≤20 行）。 */
function catalogLines(data: Record<string, unknown>): string[] {
	const lines: string[] = [];
	if (Array.isArray(data.lines)) {
		for (const line of data.lines) {
			if (typeof line === "string" && line.trim()) lines.push(line.trim());
		}
	} else {
		const counts = data.counts;
		if (isRecord(counts)) {
			for (const [key, value] of Object.entries(counts)) {
				if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
					lines.push(`${key}: ${String(value)}`);
				}
			}
		}
		const layers = data.layers;
		if (Array.isArray(layers)) {
			const names = layers.filter((layer): layer is string => typeof layer === "string" && layer.trim().length > 0);
			if (names.length > 0) lines.push(`层：${names.join(" / ")}`);
		}
		if (typeof data.note === "string" && data.note.trim()) lines.push(data.note.trim());
	}
	return [...new Set(lines)].slice(0, 20);
}

/**
 * 当前外接库的目录（MCP `catalog`，≤20 行；10 分钟成功缓存）。
 * builtin / 未接入 / 不可用时返回 ok:false（不抛）。
 */
export async function bankCatalog(deps: BankDeps = {}): Promise<CatalogResult> {
	const env = deps.env ?? process.env;
	if (activeBank(env) !== "external") return { ok: false, lines: [], error: "bank_builtin" };
	const record = usableExternal(env);
	if (!record) return { ok: false, lines: [], error: "bank_unavailable" };
	if (!flagEnabled("PERSONA_MEMORY_ENABLED", env)) {
		return { ok: false, lines: [], error: "外部记忆库已关闭（PERSONA_MEMORY_ENABLED=false）" };
	}
	const key = recordKey(record);
	if (catalogResultCache && catalogResultCache.key === key && Date.now() - catalogResultCache.at < CATALOG_RESULT_CACHE_MS) {
		return catalogResultCache.result;
	}
	const timeoutMs = readMemoryBankConfig(env).timeouts.askMs;
	const connection = await ensureConnection(env, timeoutMs);
	if (!connection) return { ok: false, lines: [], error: "bank_unavailable" };
	const outcome = await callTool(connection.manager, connection.record.id, "catalog", {}, timeoutMs, { failureKey: recordKey(connection.record) });
	if (!outcome.ok) return { ok: false, lines: [], error: outcome.error ?? "catalog_failed" };
	const result: CatalogResult = { ok: true, lines: catalogLines(outcome.data ?? {}) };
	catalogResultCache = { key, at: Date.now(), result };
	return result;
}

/**
 * 拉一次目录并落裁剪缓存（注入定时器调；失败保留旧文本）。
 * 槽位不是 external / 闸门关：不动缓存、不抛。
 */
export async function refreshBankCatalogInjection(
	env: NodeJS.ProcessEnv = process.env,
	deps: BankDeps = {},
): Promise<void> {
	if (activeBank(env) !== "external") return;
	if (personaInjectGatesClosed(env)) return;
	if (Date.now() - bankCatalogFailedAt < BANK_CATALOG_FAILURE_COOLDOWN_MS) return;
	try {
		const result = await bankCatalog({ ...deps, env });
		if (!result.ok || result.lines.length === 0) {
			bankCatalogFailedAt = Date.now();
			return;
		}
		bankCatalogCache = personaCatalogTrim(result.lines);
		bankCatalogFailedAt = 0;
	} catch {
		bankCatalogFailedAt = Date.now();
	}
}

/** 启动外接库目录的定期刷新（unref；槽位不是 external 的 tick 直接空转）。 */
export function startBankCatalogRefresh(): void {
	if (bankCatalogTimer) return;
	void refreshBankCatalogInjection();
	bankCatalogTimer = setInterval(() => void refreshBankCatalogInjection(), BANK_CATALOG_REFRESH_MS);
	bankCatalogTimer.unref?.();
}

export function stopBankCatalogTimer(): void {
	if (bankCatalogTimer) {
		clearInterval(bankCatalogTimer);
		bankCatalogTimer = null;
	}
}

/**
 * 两档超时（2026-11-24）：tool-policy 的 legacy 层读取。
 */
export function bankTimeouts(env: NodeJS.ProcessEnv = process.env): MemoryBankTimeouts {
	return readMemoryBankConfig(env).timeouts;
}

// ── 读 / 写路由 ────────────────────────────────────────────

/** 配置本身是否具备读能力（不要求当前槽位 = external；GET /bank 的能力位用）。 */
function readCapable(record: ExternalBankRecord, env: NodeJS.ProcessEnv): boolean {
	if (!memoryBankMcpEnabled(env)) return false;
	if (!flagEnabled("MEMORY_ENABLED", env)) return false;
	if (!flagEnabled("PERSONA_MEMORY_ENABLED", env)) return false;
	if (serverIssue(record, env).status !== "ok") return false;
	const names = currentTools(record);
	if (names && !names.has("recall")) return false;
	return true;
}

/** 配置本身是否具备写能力（不要求当前槽位 = external）。 */
function writeCapable(record: ExternalBankRecord, env: NodeJS.ProcessEnv): boolean {
	if (!memoryBankMcpEnabled(env)) return false;
	if (!flagEnabled("MEMORY_ENABLED", env)) return false;
	if (!flagEnabled("PERSONA_WRITE_ENABLED", env)) return false;
	if (serverIssue(record, env).status !== "ok") return false;
	const names = currentTools(record);
	if (names && !names.has("remember")) return false;
	return true;
}

/** 外接库是否可读（开关 + 配置有效 + recall 工具存在 + 当前槽位 external）。不连接。 */
export function bankReadable(env: NodeJS.ProcessEnv = process.env): boolean {
	if (!isExternalBankActive(env)) return false;
	const external = readMemoryBankConfig(env).external;
	return external ? readCapable(external, env) : false;
}

/**
 * 外接库是否可写（MEMORY_ENABLED + PERSONA_WRITE_ENABLED + 配置有效 + remember 工具存在）。
 * 刻意不与 `PERSONA_MEMORY_ENABLED`（读闸）耦合：写总闸只有 `PERSONA_WRITE_ENABLED`。
 */
export function bankWritable(env: NodeJS.ProcessEnv = process.env): boolean {
	if (!isExternalBankActive(env)) return false;
	const external = readMemoryBankConfig(env).external;
	return external ? writeCapable(external, env) : false;
}

function clampLimit(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(30, Math.max(1, Math.floor(value)));
}

/** MCP recall 结果 → 内部扁平命中（evidence → PersonaHit）。 */
function evidenceToHits(data: Record<string, unknown>): PersonaHit[] {
	const evidence = Array.isArray(data.evidence) ? data.evidence : [];
	const hits: PersonaHit[] = [];
	for (const item of evidence) {
		if (!isRecord(item)) continue;
		const id = isString(item.id) ? item.id.trim() : "";
		if (!id) continue;
		const ref = isRecord(item.ref) ? item.ref : null;
		const kind =
			(isString(item.kind) && item.kind.trim() ? item.kind.trim() : undefined) ??
			(ref && isString(ref.group) && ref.group.trim() ? ref.group.trim() : undefined);
		const date = isString(item.date) && item.date.trim() ? item.date.trim() : undefined;
		const text = isString(item.text) && item.text.trim() ? item.text.trim() : undefined;
		const source = isString(item.source) && item.source.trim() ? item.source.trim() : undefined;
		hits.push({
			id,
			...(date ? { date } : {}),
			...(text ? { text } : {}),
			...(kind ? { kind, group: kind } : {}),
			...(source ? { source } : {}),
		});
	}
	return hits;
}

interface RecallArgs {
	query: string;
	scope: "all";
	mode: "hybrid" | "keyword";
	limit: number;
	date_from: "";
	date_to: "";
}

async function recallViaMcp(
	question: string,
	args: RecallArgs,
	timeoutMs: number,
	deps: BankDeps,
): Promise<PersonaAskResult> {
	const env = deps.env ?? process.env;
	const connection = await ensureConnection(env, timeoutMs);
	if (!connection) {
		const external = readMemoryBankConfig(env).external;
		const timedOut =
			Boolean(external) &&
			bankFailure?.key === recordKey(external as ExternalBankRecord) &&
			bankFailure.status === "timeout";
		return {
			ok: false,
			question,
			error: timedOut ? "外部记忆库连接超时" : "外部记忆库不可用",
			...(timedOut ? { timedOut: true } : {}),
		};
	}
	const outcome = await callTool(connection.manager, connection.record.id, "recall", { ...args }, timeoutMs, { failureKey: recordKey(connection.record) });
	if (!outcome.ok) {
		return {
			ok: false,
			question,
			error: outcome.error ?? "外部记忆库检索失败",
			...(outcome.timedOut ? { timedOut: true } : {}),
		};
	}
	return { ok: true, question, hits: evidenceToHits(outcome.data ?? {}) };
}

/**
 * 经当前外接 MCP server 检索。失败一律 `ok:false`（不抛、不回落内置库）。
 * 工具调用按 configured `timeouts.askMs` 超时；policy 对 recall 的覆盖保留。
 * `vector=true` → mode=hybrid；否则 keyword。
 */
export async function bankAsk(
	question: string,
	options: { limit?: number } = {},
	deps: BankDeps = {},
): Promise<PersonaAskResult> {
	const env = deps.env ?? process.env;
	if (!memoryBankMcpEnabled(env)) {
		return { ok: false, question, error: "外部记忆库已关闭（MEMORY_BANK_MCP=false）" };
	}
	if (!isExternalBankActive(env)) {
		return { ok: false, question, error: "当前不在外部记忆库模式" };
	}
	const config = readMemoryBankConfig(env);
	if (!config.external) return { ok: false, question, error: "外部记忆库未配置" };
	if (!flagEnabled("MEMORY_ENABLED", env)) {
		return { ok: false, question, error: "记忆未启用（MEMORY_ENABLED=false）" };
	}
	if (!flagEnabled("PERSONA_MEMORY_ENABLED", env)) {
		return { ok: false, question, error: "外部记忆库已关闭（PERSONA_MEMORY_ENABLED=false）" };
	}
	const issue = serverIssue(config.external, env);
	if (issue.status !== "ok") return { ok: false, question, error: issue.error ?? "外部记忆库不可用" };

	// 工具超时策略：policy.tools.recall.timeoutMs 覆盖旧 timeouts.askMs。
	const policy = resolveToolPolicy(env, { recall: config.timeouts.askMs });
	const timeoutMs = policy.enabled
		? (policy.tools.recall?.effective.timeoutMs ?? config.timeouts.askMs)
		: config.timeouts.askMs;
	const mode = config.external.vector ? "hybrid" : "keyword";
	return recallViaMcp(
		question,
		{
			query: question,
			scope: "all",
			mode,
			limit: clampLimit(options.limit, 5),
			date_from: "",
			date_to: "",
		},
		timeoutMs,
		deps,
	);
}

/**
 * 每轮轻召回：固定 keyword、limit=2、超时 lightMs；**永不 hybrid/vector**。
 * 失败返回 ok:false（调用方静默成空行），不回落内置库。
 */
export async function bankAskLight(
	text: string,
	deps: BankDeps = {},
): Promise<PersonaAskResult> {
	const env = deps.env ?? process.env;
	if (!bankReadable(env)) {
		return { ok: false, question: text, error: "外部记忆库不可读" };
	}
	const timeoutMs = readMemoryBankConfig(env).timeouts.lightMs;
	return recallViaMcp(
		text,
		{
			query: text,
			scope: "all",
			mode: "keyword",
			limit: 2,
			date_from: "",
			date_to: "",
		},
		timeoutMs,
		deps,
	);
}

/** 文本字段长度校验：超限拒绝（错误信息回给模型，让它拆短或问主人）。 */
function validateWriteInput(input: PersonaWriteInput): string | null {
	const body = input.body?.trim() ?? "";
	if (!body) return "body 不能为空：要存的是主人的原话，请让主人说清楚要记什么。";
	if ([...body].length > PERSONA_WRITE_BODY_MAX) {
		return `body 超过 ${PERSONA_WRITE_BODY_MAX} 字：一条口述纠正不该是长文，请主人拆成几条或缩成一句。`;
	}
	const why = input.why?.trim() ?? "";
	if (!why) return "why 不能为空：每一刀都要留痕（写进 change_log），说明为什么要记这条。";
	if ([...why].length > PERSONA_WRITE_WHY_MAX) {
		return `why 超过 ${PERSONA_WRITE_WHY_MAX} 字，请压缩成一句理由。`;
	}
	return null;
}

/**
 * 经当前外接 MCP server 的 `remember` 生成一条待批准提案。
 * 失败返回 ok:false（不回落内置库）；`PERSONA_WRITE_ENABLED=false` 在这里再挡一次。
 */
export async function bankWrite(
	input: PersonaWriteInput,
	deps: BankDeps = {},
): Promise<PersonaWriteResult> {
	const env = deps.env ?? process.env;
	if (!memoryBankMcpEnabled(env)) {
		return { ok: false, error: "外部记忆库已关闭（MEMORY_BANK_MCP=false）" };
	}
	if (!isExternalBankActive(env)) {
		return { ok: false, error: "当前不在外部记忆库模式" };
	}
	if (!flagEnabled("PERSONA_WRITE_ENABLED", env)) {
		return { ok: false, error: "写入未开启（PERSONA_WRITE_ENABLED=false）" };
	}
	const problem = validateWriteInput(input);
	if (problem) return { ok: false, error: problem };
	const config = readMemoryBankConfig(env);
	if (!config.external) return { ok: false, error: "外部记忆库未配置" };
	const issue = serverIssue(config.external, env);
	if (issue.status !== "ok") return { ok: false, error: issue.error ?? "外部记忆库不可用" };
	const names = currentTools(config.external);
	if (names && !names.has("remember")) {
		return { ok: false, error: "这个外部记忆库没有 remember 工具（只读）" };
	}

	const connection = await ensureConnection(env, config.timeouts.askMs);
	if (!connection) return { ok: false, error: "外部记忆库不可用" };
	const args: Record<string, unknown> = { body: input.body.trim(), why: input.why.trim() };
	if (input.about?.trim()) args.about = input.about.trim();
	const outcome = await callTool(connection.manager, connection.record.id, "remember", args, config.timeouts.askMs, { failureKey: recordKey(connection.record) });
	if (!outcome.ok) return { ok: false, error: outcome.error ?? "外部记忆库写入失败" };
	const proposal = isRecord(outcome.data?.proposal) ? outcome.data.proposal : null;
	const proposalId = proposal && isString(proposal.proposal_id) ? proposal.proposal_id : undefined;
	const note = typeof outcome.data?.note === "string" ? outcome.data.note : undefined;
	return {
		ok: true,
		...(note ? { line: note } : {}),
		...(proposalId ? { statementId: proposalId } : {}),
	};
}

// ── 状态投影（GET /bank）──────────────────────────────────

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

function statusOf(record: ExternalBankRecord, env: NodeJS.ProcessEnv): MemoryBankStatus {
	if (!memoryBankMcpEnabled(env)) return "disabled";
	const issue = serverIssue(record, env);
	if (issue.status !== "ok") return issue.status;
	if (bankFailure && bankFailure.key === recordKey(record)) return bankFailure.status;
	const names = currentTools(record);
	if (names && !names.has("recall")) return "missing_tool";
	return "ok";
}

function capabilitiesOf(record: ExternalBankRecord, env: NodeJS.ProcessEnv): MemoryBankCapabilities {
	const status = statusOf(record, env);
	const names = currentTools(record);
	const read = readCapable(record, env) && status !== "invalid" && status !== "missing_env";
	const write = writeCapable(record, env) && status !== "invalid" && status !== "missing_env";
	return {
		read,
		write,
		catalog: read && (names === null || names.has("catalog")),
	};
}

function externalView(record: ExternalBankRecord, env: NodeJS.ProcessEnv): ExternalBankView {
	const status = statusOf(record, env);
	const names = currentTools(record);
	const missing = serverIssue(record, env).missing;
	return {
		id: record.id,
		name: record.name,
		transport: record.transport,
		...(record.command === undefined ? {} : { command: record.command }),
		args: [...record.args],
		...(record.cwd === undefined ? {} : { cwd: record.cwd }),
		env: maskValues(record.env),
		...(record.url === undefined ? {} : { url: record.url }),
		headers: maskValues(record.headers),
		envKeys: Object.keys(record.env),
		headerKeys: Object.keys(record.headers),
		vector: record.vector,
		origin: record.origin,
		addedAt: record.addedAt,
		status,
		capabilities: capabilitiesOf(record, env),
		tools: names ? [...names] : [],
		missingEnv: missing,
	};
}

/** 记忆工具面恒为两个：槽位只决定挂哪个库，不改工具名。 */
const MEMORY_BANK_TOOLS = ["recall", "remember"] as const;

/** GET /bank 的状态投影（不连接）。 */
export function memoryBankState(env: NodeJS.ProcessEnv = process.env): MemoryBankState {
	const config = readMemoryBankConfig(env);
	const external = config.external ? externalView(config.external, env) : null;
	const active: MemoryBankActive =
		memoryBankMcpEnabled(env) && config.active === "external" && external ? "external" : "builtin";
	return {
		// 槽位模块恒开；回滚用 MEMORY_BANK_MCP，语义固定为 true。
		enabled: true,
		active,
		external,
		timeouts: config.timeouts,
		legacy: config.legacy,
		tools: [...MEMORY_BANK_TOOLS],
	};
}
