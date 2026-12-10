/**
 * 本机 CLI 体检（2026-11-27 方案；2026-12-05 可插拔执行器扩展）。
 *
 * 只回答一个问题：**这台机器上，派活能不能找到并起这些外部 CLI？**
 * 执行器池（`pool`）/ 宿主内运行时（`host`）不在这里：它们依赖常驻进程而非 CLI。
 *
 * 2026-12-05（方案 `docs/设计方案/2026-12-05-自定义CLI执行器与派活页可配置.md` §五）：
 * - 目标 = 13 个内置 CLI（含 Qoder / 一次性三档 / qwen / kimi / minimax）+ 已定义的自定义执行器；
 *   是否加载只影响 `loaded` 字段，不影响扫不扫（`scope:"unloaded"` 例外）。
 * - Qoder 两档按「profiles.bin → env → PATH 候选名 → 已知安装目录」找，
 *   刻意不把 `qoder` / `qoder-cn` 当候选：2026-12-05 本机实测那是 IDE 启动器 /
 *   entry 包装，不是 `-p` 协议 CLI，误认会起错东西。
 * - `source` 标明这次解析实际用的是哪一路（profile / env / path / known-path /
 *   custom / default），界面据此解释「为什么扫到了 / 为什么没扫到」。
 * - 自定义执行器用定义的 `command` 走同一套 launcher + `doctorArgs`（默认 `--version`）。
 *
 * 解析必须复用派活那一套（`resolveCliLauncher` / `resolveCodeBuddyLauncher` /
 * `resolveQoderBinary`），否则体检说"可用"、派活却起不来，这个界面就是在撒谎。
 * 只跑 `--version` / `doctorArgs`：不调模型、不耗额度、不验证登录。
 * 不写任何配置、不改 PATH、不重启服务；回滚开关在 mount 层（`EXECUTOR_DOCTOR`）。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import process from "node:process";
import {
	resolveCliLauncher,
	resolveExecutable,
} from "@lifediary/chancellor/employee/cli";
import { resolveCodeBuddyLauncher } from "@lifediary/chancellor/employee/codebuddy";
import { resolveAcpLauncher } from "@lifediary/chancellor/employee/acp/targets";
import { killTree } from "@lifediary/chancellor/employee/kill";
import { resolveQoderBinary } from "@lifediary/chancellor/employee/qoder";
import {
	BUILTIN_CLI_KINDS,
	EXECUTOR_KIND_INFO,
	executorCustomEnabled,
	executorPluginsEnabled,
	readExecutorConfig,
	type CustomExecutorDef,
	type ExecutorConfig,
} from "./executor-config.ts";

const VERSION_TIMEOUT_MS = 8_000;

/**
 * 体检只覆盖外部 CLI（2026-11-27 用户口径）。
 * 执行器分两类：本机运行时（pool / host，常驻进程 / 同进程）与外部 CLI；本机运行时不依赖
 * 任何 CLI，不该出现在 CLI 体检里，也不算进"几档可用"的分母。
 */
export type DoctorKind = (typeof BUILTIN_CLI_KINDS)[number];

export type DoctorStatus = "ok" | "missing" | "error";

export type DoctorOrigin = "builtin" | "custom";

/** 解析来源：profile.bin / env 覆盖 / PATH 候选 / 已知安装目录 / 自定义定义 / 默认命令。 */
export type DoctorSource =
	| "profile"
	| "env"
	| "path"
	| "known-path"
	| "custom"
	| "default";

export interface DoctorEntry {
	/** 内置 kind 或自定义执行器 id。 */
	id: string;
	label: string;
	origin: DoctorOrigin;
	/** 当前是否已加载（`EXECUTOR_PLUGINS=false` 时一律 true：回到静态清单口径）。 */
	loaded: boolean;
	status: DoctorStatus;
	/** 版本首行；失败时为 null。 */
	version: string | null;
	/** 与派活实际会 spawn 的文件同源；解析不到时 null。 */
	path: string | null;
	source: DoctorSource;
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

/** 一次解析的结果：launcher + 来源 + 参与解析的原始 bin（失败文案用）。 */
export interface DoctorTarget {
	launcher: DoctorLauncher;
	source: DoctorSource;
	bin: string;
}

export type DoctorScope = "all" | "unloaded";

export interface DoctorOptions {
	/** all（默认）= 全部；unloaded = 只扫 loaded === false 的条目。 */
	scope?: DoctorScope;
	/** 可注入（测试 / 调用方已读过配置时复用）；缺省 readExecutorConfig(env)。 */
	config?: ExecutorConfig;
}

export interface DoctorDeps {
	/** 测试注入：按 id 返回 launcher 或完整的 target；缺省走真实解析。 */
	resolve?: (id: string) => DoctorLauncher | DoctorTarget;
	run?: typeof runVersion;
}

interface QoderTargetSpec {
	/** PATH 候选命令名（刻意不含 qoder / qoder-cn，见文件头）。 */
	pathName: string;
	/** 已知安装目录（相对用户主目录；2026-12-05 本机实测存在）。 */
	knownPath: string[];
}

interface BuiltinTargetSpec {
	/** env 覆盖变量名。 */
	envKey: string;
	/** 默认命令名（与 chancellor config.ts 缺省一致；从传入 env 读覆盖，便于测试）。 */
	defaultBin: string;
	qoder?: QoderTargetSpec;
}

const TARGET_SPECS: Record<DoctorKind, BuiltinTargetSpec> = {
	codebuddy: { envKey: "CHANCELLOR_CODEBUDDY_BIN", defaultBin: "codebuddy" },
	"qoder-intl": {
		envKey: "CHANCELLOR_QODER_BIN",
		defaultBin: "qodercli",
		qoder: {
			pathName: "qodercli",
			knownPath: [".qoder", "bin", "qodercli", "qodercli.exe"],
		},
	},
	"qoder-cn": {
		envKey: "CHANCELLOR_QODER_CN_BIN",
		defaultBin: "qoderclicn",
		qoder: {
			pathName: "qoderclicn",
			knownPath: [".qoder-cn", "bin", "qoderclicn", "qoderclicn.exe"],
		},
	},
	"claude-code": { envKey: "CHANCELLOR_CLAUDE_BIN", defaultBin: "claude" },
	codex: { envKey: "CHANCELLOR_CODEX_BIN", defaultBin: "codex" },
	opencode: { envKey: "CHANCELLOR_OPENCODE_BIN", defaultBin: "opencode" },
	doubao: { envKey: "CHANCELLOR_DOUBAO_BIN", defaultBin: "doubao" },
	// 2026-12-09 一次性三档：缺省命令名与 chancellor config.ts 一致（都在 PATH）。
	copilot: { envKey: "CHANCELLOR_COPILOT_BIN", defaultBin: "copilot" },
	pi: { envKey: "CHANCELLOR_PI_BIN", defaultBin: "pi" },
	amp: { envKey: "CHANCELLOR_AMP_BIN", defaultBin: "amp" },
	// 2026-12-09 ACP 三档：缺省命令名与 chancellor config.ts 一致。
	qwen: { envKey: "CHANCELLOR_QWEN_BIN", defaultBin: "qwen" },
	kimi: { envKey: "CHANCELLOR_KIMI_BIN", defaultBin: "kimi" },
	minimax: { envKey: "CHANCELLOR_MINIMAX_BIN", defaultBin: "mcode" },
};

interface DoctorScanTarget {
	id: string;
	origin: DoctorOrigin;
	loaded: boolean;
	/** 自定义执行器定义（内置条目没有）。 */
	def?: CustomExecutorDef;
}

export async function inspectLocalClis(
	env: NodeJS.ProcessEnv = process.env,
	deps: DoctorDeps = {},
	options: DoctorOptions = {},
): Promise<DoctorReport> {
	const config = options.config ?? readExecutorConfig(env);
	const scope = options.scope ?? "all";
	const plugins = executorPluginsEnabled(env);
	const run = deps.run ?? runVersion;

	const targets: DoctorScanTarget[] = [];
	// 内置 CLI 不管 loaded 与否都扫；plugins 关闭时回到静态清单口径（全部算已加载）。
	for (const kind of BUILTIN_CLI_KINDS) {
		targets.push({
			id: kind,
			origin: "builtin",
			loaded: plugins ? config.loaded.includes(kind) : true,
		});
	}
	// 自定义：EXECUTOR_CUSTOM=false 时不返回；定义坏了在配置归一里已丢弃。
	if (executorCustomEnabled(env)) {
		for (const def of config.custom) {
			targets.push({
				id: def.id,
				origin: "custom",
				loaded: plugins ? config.loaded.includes(def.id) : true,
				def,
			});
		}
	}

	const selected =
		scope === "unloaded" ? targets.filter((target) => !target.loaded) : targets;
	const results = await Promise.all(
		selected.map((target) => inspectOne(target, env, config, deps.resolve, run)),
	);
	return { checkedAt: Date.now(), results };
}

/**
 * 浅检测结果（2026-12-05 对话工具 `executor_scan`）：
 * 只回答「解析得到可执行路径吗、当前加载吗」，不跑 `--version`、不调模型。
 * 与深度体检 `inspectLocalClis` 同源（同一套 `resolveBuiltinTarget` / `resolveCustomTarget`），
 * 区别只在于这里不 spawn。
 */
export interface LocalCliDetection {
	/** 内置 kind 或自定义执行器 id。 */
	id: string;
	label: string;
	origin: "builtin" | "custom";
	/** 当前是否已加载（`EXECUTOR_PLUGINS=false` 时一律 true）。 */
	loaded: boolean;
	/** 解析到了可执行文件 / 命令。 */
	detected: boolean;
	/** 与派活实际会 spawn 的文件同源；解析不到时 null。 */
	path: string | null;
	source: DoctorSource;
	/** 该适配器是否需要显式命令路径（Qoder 两项为 true）。 */
	requiresBin: boolean;
}

/**
 * 浅检测（2026-12-05 方案 §三 `executor_scan`）：13 个内置 CLI（含 Qoder / 一次性三档 / ACP 三档）+ 已定义自定义。
 *
 * 刻意不调用 `runVersion`：扫描是只读工具，不能因为「看一眼」就起一堆子进程。
 * `scope:"unloaded"` 的过滤由工具层做（这里返回全集，保持纯解析）。
 */
export function detectLocalClis(
	env: NodeJS.ProcessEnv = process.env,
	options: { config?: ExecutorConfig } = {},
): LocalCliDetection[] {
	const config = options.config ?? readExecutorConfig(env);
	const plugins = executorPluginsEnabled(env);

	const targets: DoctorScanTarget[] = [];
	for (const kind of BUILTIN_CLI_KINDS) {
		targets.push({
			id: kind,
			origin: "builtin",
			loaded: plugins ? config.loaded.includes(kind) : true,
		});
	}
	if (executorCustomEnabled(env)) {
		for (const def of config.custom) {
			targets.push({
				id: def.id,
				origin: "custom",
				loaded: plugins ? config.loaded.includes(def.id) : true,
				def,
			});
		}
	}

	return targets.map((target) => {
		const label =
			target.def?.label ??
			EXECUTOR_KIND_INFO.find((info) => info.id === target.id)?.label ??
			target.id;
		let resolved: DoctorTarget;
		try {
			resolved = target.def
				? resolveCustomTarget(target.def, env)
				: resolveBuiltinTarget(target.id as DoctorKind, env, config);
		} catch (error) {
			// 与深度体检同一套兜底：单档解析失败不拖垮整次扫描，按未检测到报。
			console.warn(
				`[executor-doctor] 浅检测 ${target.id} 解析失败：${
					error instanceof Error ? error.message.slice(0, 200) : "unknown"
				}`,
			);
			const fallbackBin = target.def?.command ?? target.id;
			resolved = {
				launcher: { command: fallbackBin, prefixArgs: [], file: null },
				source: target.def ? "custom" : "default",
				bin: fallbackBin,
			};
		}
		return {
			id: target.id,
			label,
			origin: target.origin,
			loaded: target.loaded,
			detected: resolved.launcher.file !== null,
			path: resolved.launcher.file,
			source: resolved.source,
			requiresBin:
				target.def !== undefined
					? false
					: EXECUTOR_KIND_INFO.find((info) => info.id === target.id)?.requiresBin === true,
		};
	});
}

async function inspectOne(
	target: DoctorScanTarget,
	env: NodeJS.ProcessEnv,
	config: ExecutorConfig,
	injectedResolve: DoctorDeps["resolve"],
	run: typeof runVersion,
): Promise<DoctorEntry> {
	const startedAt = Date.now();
	const label =
		target.def?.label ??
		EXECUTOR_KIND_INFO.find((info) => info.id === target.id)?.label ??
		target.id;
	const base = {
		id: target.id,
		label,
		origin: target.origin,
		loaded: target.loaded,
	};

	let resolved: DoctorTarget;
	try {
		resolved = injectedResolve
			? normalizeInjectedTarget(injectedResolve(target.id), target, env, config)
			: target.def
				? resolveCustomTarget(target.def, env)
				: resolveBuiltinTarget(target.id as DoctorKind, env, config);
	} catch (error) {
		// 原始错误只进服务端日志（可能含本机路径）；界面只给分类。
		console.warn(
			`[executor-doctor] ${target.id} 解析失败：${
				error instanceof Error ? error.message.slice(0, 200) : "unknown"
			}`,
		);
		return {
			...base,
			status: "missing",
			version: null,
			path: null,
			source: "default",
			detail: "解析命令失败（详见服务端日志）",
			elapsedMs: Date.now() - startedAt,
		};
	}

	if (!resolved.launcher.file) {
		return {
			...base,
			status: "missing",
			version: null,
			path: null,
			source: resolved.source,
			detail: missingDetail(target, resolved),
			elapsedMs: Date.now() - startedAt,
		};
	}

	const args = target.def
		? (target.def.doctorArgs ?? ["--version"])
		: ["--version"];
	const outcome = await run(
		resolved.launcher.command,
		[...resolved.launcher.prefixArgs, ...args],
		VERSION_TIMEOUT_MS,
	);
	const elapsedMs = Date.now() - startedAt;
	if (outcome.error) {
		// 原始错误只进服务端日志；界面只给分类。
		console.warn(
			`[executor-doctor] ${target.id} 起进程失败：${outcome.error.slice(0, 200)}`,
		);
		return {
			...base,
			status: "missing",
			version: null,
			path: resolved.launcher.file,
			source: resolved.source,
			detail: "起进程失败（详见服务端日志）",
			elapsedMs,
		};
	}
	if (outcome.timedOut) {
		return {
			...base,
			status: "error",
			version: null,
			path: resolved.launcher.file,
			source: resolved.source,
			detail: `命令超时（${VERSION_TIMEOUT_MS / 1000} 秒）`,
			elapsedMs,
		};
	}
	const version = firstLine(outcome.stdout) || firstLine(outcome.stderr);
	if (outcome.code !== 0) {
		return {
			...base,
			status: "error",
			version: version || null,
			path: resolved.launcher.file,
			source: resolved.source,
			detail: `退出码 ${outcome.code === null ? "null" : outcome.code}`,
			elapsedMs,
		};
	}
	if (!version) {
		return {
			...base,
			status: "error",
			version: null,
			path: resolved.launcher.file,
			source: resolved.source,
			detail: "没有输出版本号",
			elapsedMs,
		};
	}
	return {
		...base,
		status: "ok",
		version,
		path: resolved.launcher.file,
		source: resolved.source,
		detail: null,
		elapsedMs,
	};
}

/**
 * 内置 CLI 的 bin 优先级（2026-12-05 §5.2）：profile.bin → env → 默认命令。
 * 这与派活一致：显式覆盖即使失效也不会静默换用别的命令（体检如实报 missing），
 * 否则体检说"可用"、派活起不来。
 */
function resolveBuiltinTarget(
	kind: DoctorKind,
	env: NodeJS.ProcessEnv,
	config: ExecutorConfig,
): DoctorTarget {
	if (kind === "qoder-intl" || kind === "qoder-cn") {
		return resolveQoderDoctorTarget(kind, env, config);
	}
	const spec = TARGET_SPECS[kind];
	const profileBin = (config.profiles[kind]?.bin ?? "").trim();
	const envBin = (env[spec.envKey] ?? "").trim();
	const bin = profileBin || envBin || spec.defaultBin;
	const source: DoctorSource = profileBin ? "profile" : envBin ? "env" : "default";
	return { launcher: launcherForBuiltin(kind, bin, env), source, bin };
}

/**
 * Qoder 检测顺序（2026-12-05 §5.2，修「扫不到」）：依次取第一个可用的
 * 1. profiles[id].bin（用户上次添加时存的路径）；
 * 2. env CHANCELLOR_QODER_BIN / CHANCELLOR_QODER_CN_BIN；
 * 3. PATH 候选名 qodercli / qoderclicn；
 * 4. 已知安装目录 ~/.qoder/bin/qodercli/qodercli.exe 等；
 * 每个候选都过 resolveQoderBinary（0 字节壳 / 带版本号真身回退）。
 *
 * 导出供纯函数测试（临时 HOME/USERPROFILE + 注入 env，不依赖真机安装）。
 */
export function resolveQoderDoctorTarget(
	id: "qoder-intl" | "qoder-cn",
	env: NodeJS.ProcessEnv = process.env,
	config?: ExecutorConfig,
): DoctorTarget {
	const spec = TARGET_SPECS[id];
	const qoder = spec.qoder as QoderTargetSpec;
	const profileBin = (config?.profiles[id]?.bin ?? "").trim();
	const envBin = (env[spec.envKey] ?? "").trim();

	const candidates: { bin: string; source: DoctorSource }[] = [];
	if (profileBin) candidates.push({ bin: profileBin, source: "profile" });
	if (envBin) candidates.push({ bin: envBin, source: "env" });
	candidates.push({ bin: qoder.pathName, source: "path" });
	candidates.push({
		bin: join(homeDirOf(env), ...qoder.knownPath),
		source: "known-path",
	});

	for (const candidate of candidates) {
		const file = resolveQoderFile(candidate.bin, env);
		if (file) {
			return {
				launcher: { command: file, prefixArgs: [], file },
				source: candidate.source,
				bin: candidate.bin,
			};
		}
	}
	return {
		launcher: { command: qoder.pathName, prefixArgs: [], file: null },
		source: profileBin ? "profile" : envBin ? "env" : "default",
		bin: profileBin || envBin || qoder.pathName,
	};
}

/** 一个 Qoder 候选 → 真实文件；先按 PATH/路径解析，再交给版本号回退。 */
function resolveQoderFile(candidate: string, env: NodeJS.ProcessEnv): string | null {
	const raw = candidate.trim();
	if (!raw) return null;
	const configured = resolveQoderBinary(raw);
	let file: string | null;
	if (looksLikePath(configured)) {
		file = existsSync(configured) ? configured : null;
	} else {
		file = resolveExecutable(configured, env);
	}
	if (!file) return null;
	// PATH 上可能是 0 字节壳 / 软链壳，再交回同一套回退找带版本号的真身。
	const actual = resolveQoderBinary(file);
	return existsSync(actual) ? actual : file;
}

/** 其他内置 CLI 沿用派活的 launcher；解析抛错时按 missing 报，不让单档拖垮整次体检。 */
function launcherForBuiltin(
	kind: DoctorKind,
	bin: string,
	env: NodeJS.ProcessEnv,
): DoctorLauncher {
	const label =
		EXECUTOR_KIND_INFO.find((info) => info.id === kind)?.label ?? kind;
	try {
		const shim = resolveExecutable(bin, env);
		// 2026-12-09：ACP 三档必须走 ACP 的解析（qwen / minimax 的包装 .cmd 要解成
		// node + 入口脚本，通用 resolveCliLauncher 会把 .cmd 当命令直接 spawn）。
		const acpKind =
			kind === "qwen" || kind === "kimi" || kind === "minimax" ? kind : null;
		const launcher = acpKind
			? resolveAcpLauncher(acpKind, bin, env)
			: kind === "codebuddy"
				? resolveCodeBuddyLauncher(bin, env)
				: resolveCliLauncher(bin, env, label);
		return { ...launcher, file: actualFile(launcher, shim) };
	} catch (error) {
		console.warn(
			`[executor-doctor] ${kind} 解析 ${bin} 失败：${
				error instanceof Error ? error.message.slice(0, 200) : "unknown"
			}`,
		);
		return { command: bin, prefixArgs: [], file: null };
	}
}

/**
 * 自定义执行器：command 走与派活同一个 launcher；doctorArgs 缺省 --version。
 * 自定义的 profile.bin 不参与解析（Chancellor 的 runCustom 只认定义里的 command，
 * 体检必须同源，不能报一个派活不会用的路径）。
 */
function resolveCustomTarget(
	def: CustomExecutorDef,
	env: NodeJS.ProcessEnv,
): DoctorTarget {
	return {
		launcher: launcherForCustom(def, env),
		source: "custom",
		bin: def.command,
	};
}

function launcherForCustom(
	def: CustomExecutorDef,
	env: NodeJS.ProcessEnv,
): DoctorLauncher {
	try {
		const shim = resolveExecutable(def.command, env);
		const launcher = resolveCliLauncher(def.command, env, def.label || def.id);
		return { ...launcher, file: actualFile(launcher, shim) };
	} catch (error) {
		console.warn(
			`[executor-doctor] 自定义执行器 ${def.id} 解析 ${def.command} 失败：${
				error instanceof Error ? error.message.slice(0, 200) : "unknown"
			}`,
		);
		return { command: def.command, prefixArgs: [], file: null };
	}
}

/** 测试注入的 resolve 可能只给 launcher；来源按配置 / env 推断。 */
function normalizeInjectedTarget(
	value: DoctorLauncher | DoctorTarget,
	target: DoctorScanTarget,
	env: NodeJS.ProcessEnv,
	config: ExecutorConfig,
): DoctorTarget {
	if ("launcher" in value) return value;
	return {
		launcher: value,
		source: inferredSource(target, env, config),
		bin: inferredBin(target, env, config),
	};
}

function inferredSource(
	target: DoctorScanTarget,
	env: NodeJS.ProcessEnv,
	config: ExecutorConfig,
): DoctorSource {
	if (target.def) return "custom";
	if ((config.profiles[target.id]?.bin ?? "").trim()) return "profile";
	const spec = TARGET_SPECS[target.id as DoctorKind];
	if (spec && (env[spec.envKey] ?? "").trim()) return "env";
	return "default";
}

function inferredBin(
	target: DoctorScanTarget,
	env: NodeJS.ProcessEnv,
	config: ExecutorConfig,
): string {
	if (target.def) return target.def.command;
	const spec = TARGET_SPECS[target.id as DoctorKind];
	if (!spec) return target.id;
	return (
		(config.profiles[target.id]?.bin ?? "").trim() ||
		(env[spec.envKey] ?? "").trim() ||
		spec.defaultBin
	);
}

function missingDetail(target: DoctorScanTarget, resolved: DoctorTarget): string {
	if (target.def) {
		const command = target.def.command;
		return looksLikePath(command)
			? `路径不存在：${command}`
			: `PATH 上找不到 ${command}`;
	}
	if (target.id === "qoder-intl" || target.id === "qoder-cn") {
		const spec = TARGET_SPECS[target.id];
		const qoder = spec.qoder as QoderTargetSpec;
		const knownDir = `~/${qoder.knownPath.slice(0, -1).join("/")}`;
		return (
			`未检测到：PATH 上没有 ${qoder.pathName}，也不在 ${knownDir}；` +
			`可手填路径或设 ${spec.envKey}`
		);
	}
	const bin = resolved.bin;
	return looksLikePath(bin) ? `路径不存在：${bin}` : `PATH 上找不到 ${bin}`;
}

function looksLikePath(bin: string): boolean {
	return isAbsolute(bin) || bin.includes("/") || bin.includes("\\");
}

/**
 * 用户主目录：优先读传入 env 的 USERPROFILE / HOME（生产传 process.env，与
 * os.homedir() 同源；测试注入临时目录，不依赖真机安装）。
 */
function homeDirOf(env: NodeJS.ProcessEnv): string {
	const fromEnv = (env.USERPROFILE ?? "").trim() || (env.HOME ?? "").trim();
	return fromEnv || homedir();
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
	// 2026-12-09：Qwen 自带 node.exe（不是 process.execPath），同样优先展示入口脚本，
	// 否则体检路径会显示成 node.exe，看不出是哪个 CLI。
	const commandName = basename(launcher.command).toLowerCase();
	if ((launcher.command === process.execPath || commandName === "node.exe") && script) return script;
	if (isAbsolute(launcher.command) && existsSync(launcher.command)) {
		return launcher.command;
	}
	return shim;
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
