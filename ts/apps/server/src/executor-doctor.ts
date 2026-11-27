/**
 * 本机 CLI 体检（2026-11-27，方案 `docs/设计方案/2026-11-27-本机CLI体检.md`）。
 *
 * 只回答一个问题：**这台机器上，派活能不能找到并起这些外部 CLI？**
 * 执行器池（`pool`）不在这里：它是常驻进程，不依赖任何 CLI。
 * - 解析必须复用派活那一套（`resolveCliLauncher` / `resolveCodeBuddyLauncher` /
 *   `resolveQoderBinary`），否则体检说"可用"、派活却起不来，这个界面就是在撒谎。
 * - 只跑 `--version`：不调模型、不耗额度、不验证登录。登录与模型可用仍由现有 probe 负责。
 * - 不写任何配置、不改 PATH、不重启服务；回滚开关在 mount 层（`EXECUTOR_DOCTOR`）。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import process from "node:process";
import {
	CLAUDE_BIN,
	CODEBUDDY_BIN,
	CODEX_BIN,
	DOUBAO_BIN,
	OPENCODE_BIN,
	QODER_BIN,
	QODER_CN_BIN,
} from "../../../packages/chancellor/src/config.ts";
import {
	resolveCliLauncher,
	resolveExecutable,
} from "../../../packages/chancellor/src/employee/cli.ts";
import { resolveCodeBuddyLauncher } from "../../../packages/chancellor/src/employee/codebuddy.ts";
import { killTree } from "../../../packages/chancellor/src/employee/kill.ts";
import { resolveQoderBinary } from "../../../packages/chancellor/src/employee/qoder.ts";
import {
	EXECUTOR_KIND_INFO,
	SELECTABLE_EXECUTOR_KINDS,
	type SelectableExecutorKind,
} from "./executor-config.ts";

const VERSION_TIMEOUT_MS = 8_000;

/**
 * 体检只覆盖外部 CLI（2026-11-27 用户口径）。
 * 执行器分两类：本机执行器池（pool，常驻进程）与外部 CLI；池不依赖任何 CLI，
 * 不该出现在 CLI 体检里，也不算进"几档可用"的分母。
 */
const DOCTOR_KINDS = SELECTABLE_EXECUTOR_KINDS.filter(
	(kind): kind is Exclude<SelectableExecutorKind, "pool"> => kind !== "pool",
);

export type DoctorKind = (typeof DOCTOR_KINDS)[number];

export type DoctorStatus = "ok" | "missing" | "error";

export interface DoctorEntry {
	id: DoctorKind;
	label: string;
	status: DoctorStatus;
	/** 版本首行；失败时为 null。 */
	version: string | null;
	/** 与派活实际会 spawn 的文件同源；解析不到时 null。 */
	path: string | null;
	/** env = 用户设了对应 CHANCELLOR_*_BIN；default = 用代码默认值。 */
	source: "env" | "default";
	/** 失败分类文案；成功时 null。 */
	detail: string | null;
	elapsedMs: number;
}

export interface DoctorReport {
	checkedAt: number;
	results: DoctorEntry[];
}

export interface DoctorLauncher {
	command: string;
	prefixArgs: string[];
	/** 解析到的真实文件（shim 解开后的 exe / js）；Qoder 档为二进制本身。 */
	file: string | null;
}

interface DoctorTarget {
	bin: string;
	envKey: string;
}

const TARGETS: Record<DoctorKind, DoctorTarget> = {
	codebuddy: { bin: CODEBUDDY_BIN, envKey: "CHANCELLOR_CODEBUDDY_BIN" },
	"qoder-intl": { bin: QODER_BIN, envKey: "CHANCELLOR_QODER_BIN" },
	"qoder-cn": { bin: QODER_CN_BIN, envKey: "CHANCELLOR_QODER_CN_BIN" },
	"claude-code": { bin: CLAUDE_BIN, envKey: "CHANCELLOR_CLAUDE_BIN" },
	codex: { bin: CODEX_BIN, envKey: "CHANCELLOR_CODEX_BIN" },
	opencode: { bin: OPENCODE_BIN, envKey: "CHANCELLOR_OPENCODE_BIN" },
	doubao: { bin: DOUBAO_BIN, envKey: "CHANCELLOR_DOUBAO_BIN" },
};

export interface DoctorDeps {
	resolve?: (kind: DoctorKind) => DoctorLauncher;
	run?: typeof runVersion;
}

export async function inspectLocalClis(
	env: NodeJS.ProcessEnv = process.env,
	deps: DoctorDeps = {},
): Promise<DoctorReport> {
	const resolve = deps.resolve ?? ((kind) => resolveTarget(kind, env));
	const run = deps.run ?? runVersion;
	const results = await Promise.all(
		DOCTOR_KINDS.map((kind) => inspectOne(kind, env, resolve, run)),
	);
	return { checkedAt: Date.now(), results };
}

async function inspectOne(
	kind: DoctorKind,
	env: NodeJS.ProcessEnv,
	resolve: (kind: DoctorKind) => DoctorLauncher,
	run: typeof runVersion,
): Promise<DoctorEntry> {
	const target = TARGETS[kind];
	const label = EXECUTOR_KIND_INFO.find((info) => info.id === kind)?.label ?? kind;
	const startedAt = Date.now();

	const source = env[target.envKey]?.trim() ? "env" : "default";
	const launcher = resolve(kind);
	if (!launcher.file) {
		return {
			id: kind,
			label,
			status: "missing",
			version: null,
			path: null,
			source,
			detail: missingDetail(kind, target),
			elapsedMs: Date.now() - startedAt,
		};
	}

	const outcome = await run(launcher.command, [...launcher.prefixArgs, "--version"]);
	const elapsedMs = Date.now() - startedAt;
	if (outcome.error) {
		// 原始错误只进服务端日志；界面只给分类。
		console.warn(`[executor-doctor] ${kind} 起进程失败：${outcome.error.slice(0, 200)}`);
		return {
			id: kind,
			label,
			status: "missing",
			version: null,
			path: launcher.file,
			source,
			detail: "起进程失败（详见服务端日志）",
			elapsedMs,
		};
	}
	if (outcome.timedOut) {
		return {
			id: kind,
			label,
			status: "error",
			version: null,
			path: launcher.file,
			source,
			detail: `命令超时（${VERSION_TIMEOUT_MS / 1000} 秒）`,
			elapsedMs,
		};
	}
	const version = firstLine(outcome.stdout) || firstLine(outcome.stderr);
	if (outcome.code !== 0) {
		return {
			id: kind,
			label,
			status: "error",
			version: version || null,
			path: launcher.file,
			source,
			detail: `退出码 ${outcome.code === null ? "null" : outcome.code}`,
			elapsedMs,
		};
	}
	if (!version) {
		return {
			id: kind,
			label,
			status: "error",
			version: null,
			path: launcher.file,
			source,
			detail: "没有输出版本号",
			elapsedMs,
		};
	}
	return {
		id: kind,
		label,
		status: "ok",
		version,
		path: launcher.file,
		source,
		detail: null,
		elapsedMs,
	};
}

/** 解析与派活完全一致：六档走 shim 解析，Qoder 两档走它自己的二进制回退。 */
function resolveTarget(kind: DoctorKind, env: NodeJS.ProcessEnv): DoctorLauncher {
	const target = TARGETS[kind];

	if (kind === "qoder-intl" || kind === "qoder-cn") {
		const configured = resolveQoderBinary(target.bin);
		const file =
			isAbsolute(configured) || configured.includes("/") || configured.includes("\\")
				? existsSync(configured)
					? configured
					: null
				: resolveExecutable(configured, env);
		return { command: configured, prefixArgs: [], file };
	}

	if (kind === "codebuddy") {
		const shim = resolveExecutable(target.bin, env);
		const launcher = resolveCodeBuddyLauncher(target.bin, env);
		return { ...launcher, file: actualFile(launcher, shim) };
	}

	const shim = resolveExecutable(target.bin, env);
	const launcher = resolveCliLauncher(target.bin, env);
	return { ...launcher, file: actualFile(launcher, shim) };
}

/**
 * 体检展示的是**派活真正 spawn 的文件**（2026-11-27）：npm `.cmd` 只是壳，
 * 派活会把它解成 `.exe` 或 `node <script>`。报告 `claude.cmd` 会让人以为
 * 排障点在壳上；真正的路径以 launcher 为准。
 */
function actualFile(
	launcher: { command: string; prefixArgs: string[] },
	shim: string | null,
): string | null {
	const script = launcher.prefixArgs.find(
		(arg) => isAbsolute(arg) && existsSync(arg),
	);
	if (launcher.command === process.execPath && script) return script;
	if (isAbsolute(launcher.command) && existsSync(launcher.command)) {
		return launcher.command;
	}
	return shim;
}

function missingDetail(kind: DoctorKind, target: DoctorTarget): string {
	if (kind === "qoder-intl" || kind === "qoder-cn") {
		// 默认值是占位串：这一档本来就不支持 PATH 命令名（见 config.ts）。
		if (target.bin.includes("<")) {
			return `未配置 ${target.envKey}：该档要求绝对路径，不走 PATH 命令名`;
		}
		return `路径不存在：${target.bin}`;
	}
	return `PATH 上找不到 ${target.bin}`;
}

export function runVersion(
	command: string,
	args: string[],
	timeoutMs: number = VERSION_TIMEOUT_MS,
): Promise<{
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	error: string | null;
}> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timedOut = false;
		let timer: NodeJS.Timeout | null = null;

		const finish = (
			result: {
				code: number | null;
				timedOut?: boolean;
				error?: string;
			},
		): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			resolve({
				code: result.code,
				stdout,
				stderr,
				timedOut: result.timedOut === true,
				error: result.error ?? null,
			});
		};

		let child;
		try {
			child = spawn(command, args, {
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
				env: process.env,
			});
		} catch (error) {
			finish({
				code: null,
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}

		timer = setTimeout(() => {
			timedOut = true;
			killTree(child);
			finish({ code: null, timedOut: true });
		}, timeoutMs);

		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", (error) => {
			finish({ code: null, error: error.message });
		});
		child.on("close", (code) => {
			if (timedOut) return;
			finish({ code });
		});
	});
}

function firstLine(text: string): string {
	return (
		text
			.replace(/\r/g, "")
			.split("\n")
			.map((line) => line.trim())
			.find(Boolean) ?? ""
	);
}