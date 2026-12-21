/**
 * 阶段 4.2 可执行验收（2026-12-20）：
 *
 * - 检查定义校验：`validateExecutionChecks`（白名单 / 断言 / 长度上限，非法即拒绝）；
 * - 命令白名单匹配：`matchesAllowlist`（纯 env 前缀 + ≤4 个安全参数，不启 shell）；
 * - 断言执行：`assert` 纯 fs 只读（路径 realpath 后必须落在主体工作根内）；
 * - `runExecutionChecks`：可注入 spawn（单测不真起进程），超时杀进程树、最小 env、
 *   stdout/stderr 只计字节不落盘、固定模板 summary（≤160 字，只含枚举/数字）。
 *
 * 硬边界（D13 不回归）：不做快照 / 文件前后比对 / 语义裁判 / 自动修复 / 合并。
 * 白名单 + shell:false + 路径限制 + 最小 env 不是 OS 沙箱；失败只回证据状态，不抛调用方。
 */

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExecutionCheck } from "@lifediary/shared";
import {
	executionCheckAllowlist,
	executionCheckTimeoutMs,
	executionChecksEnabled,
} from "@lifediary/core/flags";
import type { CheckResultStatus, StoredCheckSpec } from "./execution-checks-store.ts";

export const EXECUTION_CHECK_MAX_PER_SUBJECT = 12;
export const EXECUTION_CHECK_KEY_RE = /^[a-z0-9_-]{1,40}$/;
export const EXECUTION_CHECK_MAX_ARGV = 8;
export const EXECUTION_CHECK_MAX_ARGV_ITEM = 200;
export const EXECUTION_CHECK_TIMEOUT_MIN = 100;
export const EXECUTION_CHECK_TIMEOUT_MAX = 120_000;
export const EXECUTION_CHECK_TOTAL_CAP_MS = 180_000;
export const EXECUTION_CHECK_MAX_COMMAND_CHARS = 512;
export const EXECUTION_CHECK_MAX_SUMMARY_CHARS = 160;
const EXECUTION_CHECK_MAX_EXTRA_ARGS = 4;

const META_CHARS = /[;&|<>`$()\r\n]/;
const SAFE_EXTRA_ARG = /^--?[a-z0-9-]+$/;
const SHELL_NAMES = new Set([
	"sh",
	"bash",
	"zsh",
	"dash",
	"ksh",
	"fish",
	"csh",
	"cmd",
	"cmd.exe",
	"powershell",
	"powershell.exe",
	"pwsh",
	"pwsh.exe",
]);

export function validateExecutionChecks(
	raw: unknown,
	options: { max?: number } = {},
): { ok: true; checks: ExecutionCheck[] } | { ok: false; message: string } {
	const max = options.max ?? EXECUTION_CHECK_MAX_PER_SUBJECT;
	if (raw === undefined || raw === null) return { ok: true, checks: [] };
	if (!Array.isArray(raw)) {
		return { ok: false, message: "checks 必须是数组" };
	}
	if (raw.length > max) {
		return { ok: false, message: `checks 最多 ${max} 条` };
	}
	const checks: ExecutionCheck[] = [];
	const seenKeys = new Set<string>();
	for (let index = 0; index < raw.length; index += 1) {
		const item = raw[index];
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			return { ok: false, message: `checks[${index}] 必须是对象` };
		}
		const obj = item as Record<string, unknown>;
		const key = typeof obj.key === "string" ? obj.key.trim() : "";
		if (!EXECUTION_CHECK_KEY_RE.test(key)) {
			return {
				ok: false,
				message: `checks[${index}].key 必须是 1–40 位小写字母/数字/_/-`,
			};
		}
		if (seenKeys.has(key)) {
			return { ok: false, message: `checks 的 key 不能重复：${key}` };
		}
		seenKeys.add(key);
		if (obj.kind === "assert") {
			const op = typeof obj.op === "string" ? obj.op : "";
			if (op !== "path_exists" && op !== "file_nonempty" && op !== "report_artifacts_exist") {
				return {
					ok: false,
					message: `checks[${index}].op 必须是 path_exists / file_nonempty / report_artifacts_exist`,
				};
			}
			const rawPath = obj.path;
			if (rawPath !== undefined && rawPath !== null && typeof rawPath !== "string") {
				return { ok: false, message: `checks[${index}].path 必须是相对路径字符串` };
			}
			const checkPath = typeof rawPath === "string" ? rawPath.trim() : "";
			if (op === "report_artifacts_exist") {
				if (checkPath) {
					return {
						ok: false,
						message: `checks[${index}] report_artifacts_exist 不接受 path`,
					};
				}
			} else {
				if (!checkPath || !isSafeRelativePath(checkPath)) {
					return {
						ok: false,
						message: `checks[${index}].path 必须是工作根内的相对路径（不能绝对路径 / ..）`,
					};
				}
			}
			checks.push({
				kind: "assert",
				key,
				op,
				...(op === "report_artifacts_exist" ? {} : { path: checkPath }),
			});
			continue;
		}
		if (obj.kind === "cmd") {
			const argvRaw = obj.argv;
			if (!Array.isArray(argvRaw) || argvRaw.length < 1 || argvRaw.length > EXECUTION_CHECK_MAX_ARGV) {
				return {
					ok: false,
					message: `checks[${index}].argv 需要 1–${EXECUTION_CHECK_MAX_ARGV} 项`,
				};
			}
			const argv: string[] = [];
			for (let argIndex = 0; argIndex < argvRaw.length; argIndex += 1) {
				const token = argvRaw[argIndex];
				if (typeof token !== "string" || !token.trim()) {
					return { ok: false, message: `checks[${index}].argv[${argIndex}] 必须是非空字符串` };
				}
				if (token.length > EXECUTION_CHECK_MAX_ARGV_ITEM) {
					return {
						ok: false,
						message: `checks[${index}].argv[${argIndex}] 超过 ${EXECUTION_CHECK_MAX_ARGV_ITEM} 字`,
					};
				}
				if (META_CHARS.test(token)) {
					return { ok: false, message: `checks[${index}].argv[${argIndex}] 含不允许的元字符` };
				}
				argv.push(token);
			}
			const base = path.basename(argv[0]!).toLowerCase();
			if (SHELL_NAMES.has(base)) {
				return { ok: false, message: `checks[${index}] 不允许直接调用 shell` };
			}
			let cwd: string | undefined;
			if (obj.cwd !== undefined && obj.cwd !== null) {
				if (typeof obj.cwd !== "string" || !isSafeRelativePath(obj.cwd.trim())) {
					return {
						ok: false,
						message: `checks[${index}].cwd 必须是工作根内的相对路径（不能绝对路径 / ..）`,
					};
				}
				cwd = obj.cwd.trim();
			}
			let timeoutMs: number | undefined;
			if (obj.timeoutMs !== undefined && obj.timeoutMs !== null) {
				const t = obj.timeoutMs;
				if (
					typeof t !== "number" ||
					!Number.isFinite(t) ||
					Math.floor(t) < EXECUTION_CHECK_TIMEOUT_MIN ||
					Math.floor(t) > EXECUTION_CHECK_TIMEOUT_MAX
				) {
					return {
						ok: false,
						message: `checks[${index}].timeoutMs 必须是 ${EXECUTION_CHECK_TIMEOUT_MIN}–${EXECUTION_CHECK_TIMEOUT_MAX} 的整数`,
					};
				}
				timeoutMs = Math.floor(t);
			}
			checks.push({
				kind: "cmd",
				key,
				argv,
				...(cwd ? { cwd } : {}),
				...(timeoutMs !== undefined ? { timeoutMs } : {}),
			});
			continue;
		}
		return { ok: false, message: `checks[${index}].kind 必须是 cmd / assert` };
	}
	return { ok: true, checks };
}

export function isSafeRelativePath(value: string): boolean {
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	if (!trimmed || trimmed.includes("\0")) return false;
	if (path.isAbsolute(trimmed)) return false;
	if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) return false;
	const parts = trimmed.split(/[\\/]+/);
	if (parts.some((part) => part === "..")) return false;
	return true;
}

function prefixMatches(argv: readonly string[], prefix: readonly string[]): boolean {
	if (argv.length < prefix.length) return false;
	for (let i = 0; i < prefix.length; i += 1) {
		if (argv[i] !== prefix[i]) return false;
	}
	const extra = argv.slice(prefix.length);
	if (extra.length > EXECUTION_CHECK_MAX_EXTRA_ARGS) return false;
	return extra.every((token) => SAFE_EXTRA_ARG.test(token));
}

export function matchesAllowlist(
	check: ExecutionCheck,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (check.kind !== "cmd") return false;
	const allowlist = executionCheckAllowlist(env);
	if (allowlist.length === 0) return false;
	return allowlist.some((prefix) => prefixMatches(check.argv, prefix));
}

export function commandDescriptor(check: ExecutionCheck): string {
	const raw =
		check.kind === "cmd"
			? check.argv.join(" ")
			: `assert:${check.op}${check.kind === "assert" && check.path ? `:${check.path}` : ""}`;
	return raw.slice(0, EXECUTION_CHECK_MAX_COMMAND_CHARS);
}

export function buildResultSummary(input: {
	status: CheckResultStatus;
	exitCode: number | null;
	timeoutMs: number;
	durationMs: number;
	stdoutBytes: number;
	stderrBytes: number;
	reason?: string;
}): string {
	const parts = [
		`status=${input.status}`,
		`exit=${input.exitCode === null ? "null" : input.exitCode}`,
		`timeoutMs=${Math.max(0, Math.floor(input.timeoutMs))}`,
		`durationMs=${Math.max(0, Math.floor(input.durationMs))}`,
		`stdoutBytes=${Math.max(0, Math.floor(input.stdoutBytes))}`,
		`stderrBytes=${Math.max(0, Math.floor(input.stderrBytes))}`,
	];
	if (input.reason) parts.splice(1, 0, `reason=${input.reason}`);
	return parts.join("; ").slice(0, EXECUTION_CHECK_MAX_SUMMARY_CHARS);
}

export type AggregateStatus = CheckResultStatus;

const AGGREGATE_PRIORITY: readonly AggregateStatus[] = [
	"failed",
	"timeout",
	"error",
	"skipped",
	"passed",
];

export function aggregateStatus(statuses: readonly CheckResultStatus[]): AggregateStatus {
	const set = new Set(statuses);
	for (const candidate of AGGREGATE_PRIORITY) {
		if (set.has(candidate)) return candidate;
	}
	return "passed";
}

export interface CheckRunResult {
	checkKey: string;
	kind: "cmd" | "assert";
	command: string;
	status: CheckResultStatus;
	exitCode: number | null;
	timeoutMs: number;
	durationMs: number;
	stdoutBytes: number;
	stderrBytes: number;
	summary: string;
	at: number;
}

export interface SpawnHandleLike {
	pid?: number;
	stdout?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
	stderr?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
	on(event: "close", listener: (code: number | null, signal: string | null) => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	kill(signal?: NodeJS.Signals | string): boolean;
}

export type SpawnFn = (
	command: string,
	args: readonly string[],
	options: Record<string, unknown>,
) => SpawnHandleLike;

export interface RunChecksContext {
	/** 主体工作根（realpath 后的绝对路径） */
	root: string;
	/** 读取该票 REPORT.md 的 artifacts 相对路径；没有 REPORT / 解析失败返回 null */
	reportArtifacts?: () => string[] | null;
	env?: NodeJS.ProcessEnv;
	spawnImpl?: SpawnFn;
	now?: () => number;
	/** 测试用：允许直接给工作目录（不 realpath 根） */
	skipRealpathRoot?: boolean;
}

function realpathOrResolve(p: string): string | null {
	try {
		return fs.realpathSync(p);
	} catch {
		return path.resolve(p);
	}
}

export function isPathInside(root: string, candidate: string): boolean {
	const rel = path.relative(root, candidate);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveRoot(root: string, skipRealpath = false): string | null {
	try {
		const abs = path.resolve(root);
		const real = skipRealpath ? abs : fs.realpathSync(abs);
		const stat = fs.statSync(real);
		return stat.isDirectory() ? real : null;
	} catch {
		return null;
	}
}

function childEnvOf(env: NodeJS.ProcessEnv): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of ["PATH", "HOME", "TMP", "TEMP", "SystemRoot", "ComSpec"]) {
		const value = env[key];
		if (typeof value === "string" && value) out[key] = value;
	}
	// 明确剥离所有 *_KEY / *_TOKEN / *_SECRET / AGENT_TOKEN / LLM_API_KEY：只从白名单拷。
	out.NODE_ENV = "test";
	return out;
}

export type ResolvedSpawnCommand =
	| { ok: true; executable: string }
	| { ok: false; reason: "unsupported_shim"; executable: string };

function isWindowsBatchShim(file: string): boolean {
	return /\.(cmd|bat)$/i.test(file);
}

/**
 * Windows 上解析 PATH 里的可执行文件。
 *
 * `.cmd` / `.bat` 是批处理脚本，Node `spawn(..., { shell: false })` 直接起会
 * `EINVAL`；它们归为不支持，不 spawn，由调用方以 `skipped(reason=unsupported_shim)`
 * 收口（不当作 error、不记失败连击、不触发返工）。`.exe` / `.com` 与 Unix 命令照常。
 * 裸命令只按扩展名查（不优先取 PATH 里无扩展名的 sh 脚本，避免把 npm/npx 的
 * extensionless launcher 当成可执行文件）；显式带扩展名的命令按原名查。
 */
export function resolveWindowsShim(
	command: string,
	env: Record<string, string>,
): ResolvedSpawnCommand {
	if (process.platform !== "win32") return { ok: true, executable: command };
	let resolved = command;
	if (!path.isAbsolute(command) && !/[\\/]/.test(command)) {
		const pathValue = env.PATH || env.Path || "";
		const exts = [".exe", ".com", ".cmd", ".bat"];
		const hasExt = Boolean(path.extname(command));
		let found: string | null = null;
		for (const dir of pathValue.split(path.delimiter)) {
			if (!dir) continue;
			if (hasExt) {
				const direct = path.join(dir, command);
				try {
					if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
						found = direct;
						break;
					}
				} catch {
					/* ignore */
				}
				continue;
			}
			const base = path.join(dir, command);
			for (const ext of exts) {
				const candidate = `${base}${ext}`;
				try {
					if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
						found = candidate;
						break;
					}
				} catch {
					/* ignore */
				}
			}
			if (found) break;
		}
		if (found) resolved = found;
	}
	if (isWindowsBatchShim(resolved)) {
		return { ok: false, reason: "unsupported_shim", executable: resolved };
	}
	return { ok: true, executable: resolved };
}

function killProcessTree(
	child: SpawnHandleLike,
	spawnImpl: SpawnFn,
): void {
	const pid = child.pid;
	if (!pid) {
		try {
			child.kill("SIGKILL");
		} catch {
			/* ignore */
		}
		return;
	}
	if (process.platform === "win32") {
		try {
			const killer = spawnImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
				shell: false,
				windowsHide: true,
				stdio: "ignore",
			});
			killer.on("error", () => undefined);
		} catch {
			/* 杀不掉时再直接 kill 一次 */
		}
		try {
			child.kill();
		} catch {
			/* ignore */
		}
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			/* ignore */
		}
	}
}

function runAssert(
	spec: StoredCheckSpec,
	ctx: RunChecksContext,
	now: () => number,
	rootReal: string,
): CheckRunResult {
	const startedAt = now();
	const timeoutMs = 0;
	const command = commandDescriptor(spec);
	const base = {
		checkKey: spec.key,
		kind: "assert" as const,
		command,
		exitCode: null as number | null,
		timeoutMs,
		stdoutBytes: 0,
		stderrBytes: 0,
	};
	const finish = (
		status: CheckResultStatus,
		reason?: string,
	): CheckRunResult => {
		const durationMs = Math.max(0, now() - startedAt);
		return {
			...base,
			status,
			durationMs,
			summary: buildResultSummary({
				status,
				exitCode: null,
				timeoutMs,
				durationMs,
				stdoutBytes: 0,
				stderrBytes: 0,
				...(reason ? { reason } : {}),
			}),
			at: now(),
		};
	};
	if (spec.kind !== "assert") return finish("error", "kind_mismatch");
	if (spec.op === "report_artifacts_exist") {
		let artifacts: string[] | null = null;
		try {
			artifacts = ctx.reportArtifacts ? ctx.reportArtifacts() : null;
		} catch {
			artifacts = null;
		}
		if (!artifacts) return finish("failed", "report_missing");
		if (artifacts.length === 0) return finish("failed", "no_artifacts");
		for (const rel of artifacts) {
			if (typeof rel !== "string" || !isSafeRelativePath(rel)) {
				return finish("failed", "bad_artifact_path");
			}
			const candidate = path.resolve(rootReal, rel);
			if (!isPathInside(rootReal, candidate)) return finish("failed", "path_outside_root");
			let real: string;
			try {
				real = fs.realpathSync(candidate);
			} catch {
				return finish("failed", "artifact_missing");
			}
			if (!isPathInside(rootReal, real)) return finish("failed", "path_outside_root");
		}
		return finish("passed");
	}
	const rel = spec.path ?? "";
	if (!isSafeRelativePath(rel)) return finish("error", "bad_path");
	const candidate = path.resolve(rootReal, rel);
	if (!isPathInside(rootReal, candidate)) return finish("error", "path_outside_root");
	let realCandidate: string;
	try {
		realCandidate = fs.realpathSync(candidate);
	} catch {
		return finish("failed", "path_missing");
	}
	if (!isPathInside(rootReal, realCandidate)) return finish("error", "path_outside_root");
	if (spec.op === "path_exists") return finish("passed");
	if (spec.op === "file_nonempty") {
		try {
			const stat = fs.statSync(realCandidate);
			if (!stat.isFile()) return finish("failed", "not_file");
			return finish(stat.size > 0 ? "passed" : "failed", stat.size > 0 ? undefined : "empty");
		} catch {
			return finish("failed", "path_missing");
		}
	}
	return finish("error", "unknown_op");
}

async function runCommand(
	spec: StoredCheckSpec,
	ctx: RunChecksContext,
	now: () => number,
	rootReal: string,
	remainingCapMs: number,
): Promise<CheckRunResult> {
	const startedAt = now();
	const env = ctx.env ?? process.env;
	const configured = spec.kind === "cmd" && typeof spec.timeoutMs === "number"
		? spec.timeoutMs
		: executionCheckTimeoutMs(env);
	const timeoutMs = Math.max(
		EXECUTION_CHECK_TIMEOUT_MIN,
		Math.min(configured, Math.max(0, remainingCapMs)),
	);
	const command = commandDescriptor(spec);
	const base = {
		checkKey: spec.key,
		kind: "cmd" as const,
		command,
		timeoutMs,
	};
	const finish = (
		status: CheckResultStatus,
		fields: Partial<Pick<CheckRunResult, "exitCode" | "durationMs" | "stdoutBytes" | "stderrBytes">> & { reason?: string } = {},
	): CheckRunResult => {
		const durationMs = fields.durationMs ?? Math.max(0, now() - startedAt);
		const exitCode = fields.exitCode ?? null;
		const stdoutBytes = fields.stdoutBytes ?? 0;
		const stderrBytes = fields.stderrBytes ?? 0;
		return {
			...base,
			status,
			exitCode,
			durationMs,
			stdoutBytes,
			stderrBytes,
			summary: buildResultSummary({
				status,
				exitCode,
				timeoutMs,
				durationMs,
				stdoutBytes,
				stderrBytes,
				...(fields.reason ? { reason: fields.reason } : {}),
			}),
			at: now(),
		};
	};
	if (spec.kind !== "cmd") return finish("error", { reason: "kind_mismatch" });
	if (!matchesAllowlist(spec, env)) return finish("skipped", { reason: "not_allowed" });
	if (remainingCapMs <= 0) return finish("timeout", { reason: "total_cap" });

	let cwd = rootReal;
	if (spec.cwd) {
		if (!isSafeRelativePath(spec.cwd)) return finish("error", { reason: "bad_cwd" });
		const candidate = path.resolve(rootReal, spec.cwd);
		if (!isPathInside(rootReal, candidate)) return finish("error", { reason: "path_outside_root" });
		try {
			const real = fs.realpathSync(candidate);
			if (!isPathInside(rootReal, real)) return finish("error", { reason: "path_outside_root" });
			if (!fs.statSync(real).isDirectory()) return finish("error", { reason: "cwd_not_dir" });
			cwd = real;
		} catch {
			return finish("error", { reason: "cwd_missing" });
		}
	}

	const spawnImpl: SpawnFn = ctx.spawnImpl ?? (nodeSpawn as unknown as SpawnFn);
	const envObj = childEnvOf(env);
	const resolved = resolveWindowsShim(spec.argv[0]!, envObj);
	if (!resolved.ok) return finish("skipped", { reason: resolved.reason });
	const executable = resolved.executable;
	let child: SpawnHandleLike;
	try {
		child = spawnImpl(executable, spec.argv.slice(1), {
			cwd,
			env: envObj,
			shell: false,
			windowsHide: true,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch {
		return finish("error", { reason: "spawn_failed" });
	}
	return await new Promise<CheckRunResult>((resolve) => {
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let timedOut = false;
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			timedOut = true;
			killProcessTree(child, spawnImpl);
			done("timeout", null, "timeout");
		}, timeoutMs);
		if (typeof timer.unref === "function") timer.unref();
		child.stdout?.on("data", (chunk) => {
			stdoutBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
		});
		child.stderr?.on("data", (chunk) => {
			stderrBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
		});
		const done = (
			status: CheckResultStatus,
			exitCode: number | null,
			reason?: string,
		): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(
				finish(status, {
					exitCode,
					stdoutBytes,
					stderrBytes,
					reason,
				}),
			);
		};
		child.on("error", () => done("error", null, "spawn_failed"));
		child.on("close", (code) => {
			if (timedOut) {
				done("timeout", code ?? null, "timeout");
				return;
			}
			if (code === 0) done("passed", 0);
			else done("failed", code ?? null);
		});
	});
}

/** 顺序执行一组检查；不抛（任何内部异常都收口为 error 结果）。 */
export async function runExecutionChecks(
	checks: readonly StoredCheckSpec[],
	ctx: RunChecksContext,
): Promise<CheckRunResult[]> {
	const results: CheckRunResult[] = [];
	const now = ctx.now ?? (() => Date.now());
	const rootReal = resolveRoot(ctx.root, ctx.skipRealpathRoot);
	if (!rootReal) {
		return checks.map((check) => {
			const at = now();
			const timeoutMs = check.kind === "cmd" ? check.timeoutMs ?? executionCheckTimeoutMs(ctx.env) : 0;
			return {
				checkKey: check.key,
				kind: check.kind,
				command: commandDescriptor(check),
				status: "error" as const,
				exitCode: null,
				timeoutMs,
				durationMs: 0,
				stdoutBytes: 0,
				stderrBytes: 0,
				summary: buildResultSummary({
					status: "error",
					exitCode: null,
					timeoutMs,
					durationMs: 0,
					stdoutBytes: 0,
					stderrBytes: 0,
					reason: "bad_root",
				}),
				at,
			};
		});
	}
	const started = now();
	for (const check of checks) {
		const remaining = EXECUTION_CHECK_TOTAL_CAP_MS - Math.max(0, now() - started);
		try {
			if (check.kind === "assert") {
				results.push(runAssert(check, ctx, now, rootReal));
			} else {
				results.push(await runCommand(check, ctx, now, rootReal, remaining));
			}
		} catch {
			const at = now();
			const timeoutMs = check.kind === "cmd" ? check.timeoutMs ?? executionCheckTimeoutMs(ctx.env) : 0;
			results.push({
				checkKey: check.key,
				kind: check.kind,
				command: commandDescriptor(check),
				status: "error",
				exitCode: null,
				timeoutMs,
				durationMs: 0,
				stdoutBytes: 0,
				stderrBytes: 0,
				summary: buildResultSummary({
					status: "error",
					exitCode: null,
					timeoutMs,
					durationMs: 0,
					stdoutBytes: 0,
					stderrBytes: 0,
					reason: "internal",
				}),
				at,
			});
		}
	}
	return results;
}

/** 从 REPORT.md 文本里取 ```json 块的 artifacts（纯读，不校验 REPORT 完整契约）。 */
export function parseReportArtifacts(raw: string): string[] | null {
	if (!raw) return null;
	const match = /```json\s*([\s\S]*?)```/i.exec(raw);
	if (!match || match[1] === undefined) return null;
	try {
		const parsed = JSON.parse(match[1]) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const artifacts = (parsed as Record<string, unknown>).artifacts;
		if (!Array.isArray(artifacts)) return [];
		return artifacts.filter((item): item is string => typeof item === "string");
	} catch {
		return null;
	}
}

/** 汇总票各任务目录的 REPORT.md：返回 artifacts 合并（去重）；任一 REPORT 解析失败返回 null。 */
export function reportArtifactsFromTaskDirs(taskDirs: readonly string[]): string[] | null {
	const seen = new Set<string>();
	let sawReport = false;
	for (const dir of taskDirs) {
		let raw: string;
		try {
			raw = fs.readFileSync(path.join(dir, "REPORT.md"), "utf8");
		} catch {
			continue;
		}
		sawReport = true;
		const parsed = parseReportArtifacts(raw);
		if (parsed === null) return null;
		for (const item of parsed) {
			if (typeof item === "string" && item.trim()) seen.add(item.trim());
		}
	}
	return sawReport ? [...seen] : null;
}

/** 固定模板的反馈文本（返工 / 续跑用；只含 key / 命令 / 退出码 / 状态）。 */
export function buildCheckFeedback(
	attempt: number,
	maxAttempts: number,
	results: readonly CheckRunResult[],
): string {
	const failed = results.filter((r) => r.status !== "passed" && r.status !== "skipped");
	const lines = failed.map((r) => {
		const outcome =
			r.status === "timeout"
				? "timeout"
				: r.exitCode === null
					? r.status
					: `exit=${r.exitCode}`;
		return `${r.checkKey}=${outcome}`;
	});
	const head = `检查未通过（第 ${attempt}/${maxAttempts} 次）：${lines.join("；") || "unknown"}`;
	const detail = failed
		.map((r) => `- ${r.checkKey}（${r.command}）：${r.status}${r.exitCode !== null ? ` exit=${r.exitCode}` : ""}`)
		.join("\n");
	return detail ? `${head}\n${detail}` : head;
}

/**
 * 从 delegate 的 `tasks[]` 提取并校验 checks：每任务各自校验（key 同任务内唯一），
 * 合并后再查跨任务 key 重复；taskSeq = 任务序号（1 起）。开关关时忽略（返回空）。
 */
export function extractTaskChecks(
	rawTasks: unknown,
): { ok: true; checks: Array<{ check: ExecutionCheck; taskSeq?: number }> } | { ok: false; message: string } {
	if (!executionChecksEnabled()) return { ok: true, checks: [] };
	if (!Array.isArray(rawTasks)) return { ok: true, checks: [] };
	const out: Array<{ check: ExecutionCheck; taskSeq?: number }> = [];
	const seenKeys = new Set<string>();
	for (let i = 0; i < rawTasks.length; i += 1) {
		const task = rawTasks[i];
		if (!task || typeof task !== "object" || Array.isArray(task)) continue;
		const rawChecks = (task as Record<string, unknown>).checks;
		if (rawChecks === undefined || rawChecks === null) continue;
		const validated = validateExecutionChecks(rawChecks);
		if (!validated.ok) {
			return { ok: false, message: `tasks[${i}] 的 ${validated.message}` };
		}
		for (const check of validated.checks) {
			if (seenKeys.has(check.key)) {
				return { ok: false, message: `tasks 的检查 key 不能重复：${check.key}` };
			}
			seenKeys.add(check.key);
			out.push({ check, taskSeq: i + 1 });
		}
	}
	return { ok: true, checks: out };
}
