import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import {
	type DoctorLauncher,
	detectLocalClis,
	inspectLocalClis,
	resolveQoderDoctorTarget,
	runVersion,
} from "./executor-doctor.ts";
import {
	BUILTIN_CLI_KINDS,
	type CustomExecutorDef,
	type ExecutorConfig,
} from "./executor-config.ts";

const OK_RUN = async () => ({
	code: 0,
	stdout: "1.2.3 (fake)\nsecond line\n",
	stderr: "",
	timedOut: false,
	error: null,
});

function launcher(file: string | null): DoctorLauncher {
	return file
		? { command: file, prefixArgs: [], file }
		: { command: "missing-cli", prefixArgs: [], file: null };
}

/** 最小执行器配置：默认什么都没加载，用例按需覆盖。 */
function emptyConfig(overrides: Partial<ExecutorConfig> = {}): ExecutorConfig {
	return {
		employee: "pool",
		loaded: ["pool"],
		profiles: {},
		custom: [],
		...overrides,
	};
}

function customDef(
	id: string,
	command: string,
	extra: Partial<CustomExecutorDef> = {},
): CustomExecutorDef {
	return {
		id,
		label: `自定义 ${id}`,
		command,
		args: ["-p", "{prompt}"],
		promptMode: "arg",
		output: { format: "text" },
		...extra,
	};
}

function writeFakeFile(path: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "fake executable\n", "utf8");
}

function tempRoot(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("inspectLocalClis：默认 all 扫 13 个内置 CLI + 自定义（注入 config）", async () => {
	const config = emptyConfig({
		loaded: ["pool", ...BUILTIN_CLI_KINDS, "my-cli"],
		custom: [customDef("my-cli", "mycli")],
	});
	const report = await inspectLocalClis(
		{},
		{ resolve: () => launcher("C:\\fake\\cli.exe"), run: OK_RUN },
		{ config },
	);
	assert.deepEqual(
		report.results.map((entry) => entry.id),
		[...BUILTIN_CLI_KINDS, "my-cli"],
	);
	assert.equal(
		report.results.slice(0, BUILTIN_CLI_KINDS.length).every((e) => e.origin === "builtin"),
		true,
	);
	const custom = report.results.find((entry) => entry.id === "my-cli");
	assert.equal(custom?.origin, "custom");
	assert.equal(custom?.label, "自定义 my-cli");
	assert.equal(custom?.loaded, true);
	assert.equal(custom?.status, "ok");
	assert.equal(typeof report.checkedAt, "number");
});

test("inspectLocalClis：available 时回版本首行与解析路径", async () => {
	const report = await inspectLocalClis(
		{},
		{ resolve: () => launcher("C:\\fake\\claude.exe"), run: OK_RUN },
		{ config: emptyConfig({ loaded: [...BUILTIN_CLI_KINDS] }) },
	);
	const claude = report.results.find((entry) => entry.id === "claude-code");
	assert.equal(claude?.status, "ok");
	assert.equal(claude?.version, "1.2.3 (fake)");
	assert.equal(claude?.path, "C:\\fake\\claude.exe");
	assert.equal(claude?.detail, null);
	assert.equal(claude?.origin, "builtin");
	assert.equal(claude?.loaded, true);
	assert.equal(typeof report.checkedAt, "number");
});

test("inspectLocalClis：设了 CHANCELLOR_*_BIN 时来源标 env", async () => {
	const report = await inspectLocalClis(
		{ CHANCELLOR_CLAUDE_BIN: "D:\\bin\\claude.exe" },
		{ resolve: () => launcher("D:\\bin\\claude.exe"), run: OK_RUN },
		{ config: emptyConfig() },
	);
	assert.equal(
		report.results.find((entry) => entry.id === "claude-code")?.source,
		"env",
	);
	assert.equal(
		report.results.find((entry) => entry.id === "codex")?.source,
		"default",
	);
});

test("inspectLocalClis：解析不到文件 → missing，不起进程", async () => {
	let spawned = false;
	const report = await inspectLocalClis(
		{},
		{
			resolve: () => launcher(null),
			run: async () => {
				spawned = true;
				return { code: 0, stdout: "", stderr: "", timedOut: false, error: null };
			},
		},
		{ config: emptyConfig() },
	);
	const codex = report.results.find((entry) => entry.id === "codex");
	assert.equal(codex?.status, "missing");
	assert.equal(codex?.detail, "PATH 上找不到 codex");
	assert.equal(spawned, false);
});

test("inspectLocalClis：Qoder 未配绝对路径时提示 env 名", async () => {
	const report = await inspectLocalClis(
		{},
		{ resolve: () => launcher(null), run: OK_RUN },
		{ config: emptyConfig() },
	);
	const qoder = report.results.find((entry) => entry.id === "qoder-intl");
	assert.equal(qoder?.status, "missing");
	assert.match(qoder?.detail ?? "", /CHANCELLOR_QODER_BIN/);
});

test("inspectLocalClis：超时 / 非零退出 / 空输出都算 error", async () => {
	const timedOut = await inspectLocalClis(
		{},
		{
			resolve: () => launcher("C:\\fake\\cli.exe"),
			run: async () => ({
				code: null,
				stdout: "",
				stderr: "",
				timedOut: true,
				error: null,
			}),
		},
		{ config: emptyConfig() },
	);
	assert.equal(timedOut.results.find((e) => e.id === "claude-code")?.status, "error");
	assert.match(
		timedOut.results.find((e) => e.id === "claude-code")?.detail ?? "",
		/超时/,
	);

	const failed = await inspectLocalClis(
		{},
		{
			resolve: () => launcher("C:\\fake\\cli.exe"),
			run: async () => ({
				code: 3,
				stdout: "boom\n",
				stderr: "",
				timedOut: false,
				error: null,
			}),
		},
		{ config: emptyConfig() },
	);
	const codex = failed.results.find((e) => e.id === "codex");
	assert.equal(codex?.status, "error");
	assert.equal(codex?.detail, "退出码 3");
	assert.equal(codex?.version, "boom");

	const silent = await inspectLocalClis(
		{},
		{
			resolve: () => launcher("C:\\fake\\cli.exe"),
			run: async () => ({
				code: 0,
				stdout: "   \n",
				stderr: "",
				timedOut: false,
				error: null,
			}),
		},
		{ config: emptyConfig() },
	);
	const opencode = silent.results.find((e) => e.id === "opencode");
	assert.equal(opencode?.status, "error");
	assert.equal(opencode?.detail, "没有输出版本号");
});

test("inspectLocalClis：loaded 字段与 scope:unloaded 过滤", async () => {
	const config = emptyConfig({
		loaded: ["pool", "codebuddy", "claude-code", "my-cli"],
		custom: [customDef("my-cli", "mycli"), customDef("other-cli", "othercli")],
	});
	const deps = { resolve: () => launcher("C:\\fake\\cli.exe"), run: OK_RUN };

	const all = await inspectLocalClis({}, deps, { config });
	assert.equal(all.results.find((e) => e.id === "codebuddy")?.loaded, true);
	assert.equal(all.results.find((e) => e.id === "qoder-intl")?.loaded, false);
	assert.equal(all.results.find((e) => e.id === "my-cli")?.loaded, true);
	assert.equal(all.results.find((e) => e.id === "other-cli")?.loaded, false);

	const unloaded = await inspectLocalClis({}, deps, { config, scope: "unloaded" });
	assert.deepEqual(
		unloaded.results.map((entry) => entry.id),
		[
			"qoder-intl",
			"qoder-cn",
			"codex",
			"opencode",
			"doubao",
			"copilot",
			"pi",
			"amp",
			"qwen",
			"kimi",
			"minimax",
			"other-cli",
		],
	);
	assert.equal(unloaded.results.every((entry) => entry.loaded === false), true);
});

test("inspectLocalClis：EXECUTOR_CUSTOM=false 不返回自定义；EXECUTOR_PLUGINS=false 内置全算已加载", async () => {
	const config = emptyConfig({
		loaded: ["pool", "codebuddy"],
		custom: [customDef("my-cli", "mycli")],
	});
	const deps = { resolve: () => launcher("C:\\fake\\cli.exe"), run: OK_RUN };

	const noCustom = await inspectLocalClis(
		{ EXECUTOR_CUSTOM: "false" },
		deps,
		{ config },
	);
	assert.equal(noCustom.results.some((entry) => entry.origin === "custom"), false);
	assert.equal(noCustom.results.length, BUILTIN_CLI_KINDS.length);

	const pluginsOff = await inspectLocalClis(
		{ EXECUTOR_PLUGINS: "false" },
		deps,
		{ config },
	);
	assert.equal(
		pluginsOff.results
			.slice(0, BUILTIN_CLI_KINDS.length)
			.every((entry) => entry.loaded === true),
		true,
	);
	assert.equal(pluginsOff.results.find((e) => e.id === "qoder-intl")?.loaded, true);
});

test("resolveQoderDoctorTarget：profile.bin > env > PATH qodercli/qoderclicn", () => {
	const root = tempRoot("doctor-qoder-order-");
	try {
		const profileFile = join(root, "profile", "qodercli.exe");
		const envFile = join(root, "env", "qodercli.exe");
		const pathDir = join(root, "bin");
		writeFakeFile(profileFile);
		writeFakeFile(envFile);
		writeFakeFile(join(pathDir, "qodercli"));
		writeFakeFile(join(pathDir, "qodercli.exe"));
		writeFakeFile(join(pathDir, "qoderclicn"));
		writeFakeFile(join(pathDir, "qoderclicn.exe"));

		const home = join(root, "home");
		const baseEnv = { PATH: pathDir, USERPROFILE: home, HOME: home };

		const fromProfile = resolveQoderDoctorTarget(
			"qoder-intl",
			{ ...baseEnv, CHANCELLOR_QODER_BIN: envFile },
			emptyConfig({ profiles: { "qoder-intl": { bin: profileFile } } }),
		);
		assert.equal(fromProfile.source, "profile");
		assert.equal(fromProfile.launcher.file, profileFile);
		assert.equal(fromProfile.launcher.command, profileFile);

		const fromEnv = resolveQoderDoctorTarget(
			"qoder-intl",
			{ ...baseEnv, CHANCELLOR_QODER_BIN: envFile },
			emptyConfig(),
		);
		assert.equal(fromEnv.source, "env");
		assert.equal(fromEnv.launcher.file, envFile);

		const fromPath = resolveQoderDoctorTarget("qoder-intl", baseEnv, emptyConfig());
		assert.equal(fromPath.source, "path");
		assert.equal(
			fromPath.launcher.file?.toLowerCase(),
			join(pathDir, process.platform === "win32" ? "qodercli.exe" : "qodercli").toLowerCase(),
		);

		const fromPathCn = resolveQoderDoctorTarget("qoder-cn", baseEnv, emptyConfig());
		assert.equal(fromPathCn.source, "path");
		assert.equal(
			fromPathCn.launcher.file?.toLowerCase(),
			join(pathDir, process.platform === "win32" ? "qoderclicn.exe" : "qoderclicn").toLowerCase(),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resolveQoderDoctorTarget：PATH 扫不到时回退已知安装目录（临时 USERPROFILE）", () => {
	const root = tempRoot("doctor-qoder-known-");
	try {
		const home = join(root, "home");
		const knownIntl = join(home, ".qoder", "bin", "qodercli", "qodercli.exe");
		const knownCn = join(home, ".qoder-cn", "bin", "qoderclicn", "qoderclicn.exe");
		writeFakeFile(knownIntl);
		writeFakeFile(knownCn);
		const emptyBin = join(root, "empty-bin");
		mkdirSync(emptyBin, { recursive: true });
		const env = { PATH: emptyBin, USERPROFILE: home, HOME: home };

		const intl = resolveQoderDoctorTarget("qoder-intl", env);
		assert.equal(intl.source, "known-path");
		assert.equal(intl.launcher.file, knownIntl);

		const cn = resolveQoderDoctorTarget("qoder-cn", env);
		assert.equal(cn.source, "known-path");
		assert.equal(cn.launcher.file, knownCn);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resolveQoderDoctorTarget：不把 qoder / qoder-cn 当候选（防 IDE 启动器误认）", async () => {
	const root = tempRoot("doctor-qoder-ide-");
	try {
		const binDir = join(root, "bin");
		writeFakeFile(join(binDir, "qoder"));
		writeFakeFile(join(binDir, "qoder.exe"));
		writeFakeFile(join(binDir, "qoder-cn"));
		writeFakeFile(join(binDir, "qoder-cn.exe"));
		writeFakeFile(join(binDir, "qoder-cn.cmd"));
		const home = join(root, "home");
		mkdirSync(home, { recursive: true });
		const env = { PATH: binDir, USERPROFILE: home, HOME: home };

		assert.equal(resolveQoderDoctorTarget("qoder-intl", env).launcher.file, null);
		assert.equal(resolveQoderDoctorTarget("qoder-cn", env).launcher.file, null);

		// 体检入口同样不能把 IDE 启动器当成 CLI。
		const report = await inspectLocalClis(
			env,
			{ run: OK_RUN },
			{ config: emptyConfig() },
		);
		const intl = report.results.find((entry) => entry.id === "qoder-intl");
		assert.equal(intl?.status, "missing");
		assert.match(intl?.detail ?? "", /qodercli/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("inspectLocalClis：自定义执行器解析 command 并按 doctorArgs 跑版本", async () => {
	const root = tempRoot("doctor-custom-");
	try {
		const cli = join(root, "my-cli.exe");
		writeFakeFile(cli);
		const emptyBin = join(root, "empty-bin");
		mkdirSync(emptyBin, { recursive: true });
		// 隔离 USERPROFILE：否则 Qoder 会按真机 ~/.qoder 解析到真实 CLI。
		const home = join(root, "home");
		mkdirSync(home, { recursive: true });

		const calls: string[][] = [];
		const report = await inspectLocalClis(
			{ PATH: emptyBin, USERPROFILE: home, HOME: home },
			{
				run: async (command, args) => {
					calls.push([command, ...args]);
					return {
						code: 0,
						stdout: "my-cli 9.9.9\n",
						stderr: "",
						timedOut: false,
						error: null,
					};
				},
			},
			{
				config: emptyConfig({
					loaded: ["pool", "my-cli"],
					custom: [
						customDef("my-cli", cli, { doctorArgs: ["--version", "--json"] }),
					],
				}),
			},
		);
		const entry = report.results.find((item) => item.id === "my-cli");
		assert.equal(entry?.origin, "custom");
		assert.equal(entry?.loaded, true);
		assert.equal(entry?.source, "custom");
		assert.equal(entry?.status, "ok");
		assert.equal(entry?.version, "my-cli 9.9.9");
		assert.equal(entry?.path, cli);
		assert.deepEqual(calls, [[cli, "--version", "--json"]]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("inspectLocalClis：自定义执行器没写 doctorArgs 时默认 --version", async () => {
	const root = tempRoot("doctor-custom-default-");
	try {
		const cli = join(root, "plain-cli.exe");
		writeFakeFile(cli);
		const emptyBin = join(root, "empty-bin");
		mkdirSync(emptyBin, { recursive: true });
		const home = join(root, "home");
		mkdirSync(home, { recursive: true });

		const calls: string[][] = [];
		await inspectLocalClis(
			{ PATH: emptyBin, USERPROFILE: home, HOME: home },
			{
				run: async (command, args) => {
					calls.push([command, ...args]);
					return {
						code: 0,
						stdout: "plain 1.0\n",
						stderr: "",
						timedOut: false,
						error: null,
					};
				},
			},
			{
				config: emptyConfig({
					loaded: ["pool", "plain-cli"],
					custom: [customDef("plain-cli", cli)],
				}),
			},
		);
		assert.deepEqual(calls, [[cli, "--version"]]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("detectLocalClis：ACP 三档按派活同源解析（qwen / minimax 的包装 .cmd 不报错）", () => {
	const root = tempRoot("doctor-acp-");
	try {
		const binDir = join(root, "bin");
		// Qwen：PATH 上是 qwen.cmd，真身在同级 qwen-code/{node/node.exe, lib/cli-entry.js}。
		writeFakeFile(join(binDir, "qwen.cmd"));
		const qwenNode = join(root, "qwen-code", "node", "node.exe");
		const qwenEntry = join(root, "qwen-code", "lib", "cli-entry.js");
		writeFakeFile(qwenNode);
		writeFakeFile(qwenEntry);
		// Kimi：PATH 上就是真 exe。
		const kimiExe = join(binDir, "kimi.exe");
		writeFakeFile(kimiExe);
		// MiniMax：mcode.cmd + current 版本文件 + releases/<ver>/…/cli.js。
		writeFakeFile(join(binDir, "mcode.cmd"));
		writeFileSync(join(binDir, "current"), "0.8.5\n", "utf8");
		const miniEntry = join(
			binDir,
			"releases",
			"0.8.5",
			"node_modules",
			"@minimax-ai",
			"code",
			"cli.js",
		);
		writeFakeFile(miniEntry);

		const home = join(root, "home");
		mkdirSync(home, { recursive: true });
		const env = { PATH: binDir, USERPROFILE: home, HOME: home };
		const detected = detectLocalClis(env, {
			config: emptyConfig({ loaded: ["pool", "qwen", "kimi", "minimax"] }),
		});

		const qwen = detected.find((entry) => entry.id === "qwen");
		assert.equal(qwen?.detected, true, "qwen 包装 .cmd 必须解成 node 入口，不能报 missing");
		assert.equal(qwen?.path, qwenEntry);
		assert.equal(qwen?.requiresBin, true);

		const kimi = detected.find((entry) => entry.id === "kimi");
		assert.equal(kimi?.detected, true);
		assert.equal(kimi?.path?.toLowerCase(), kimiExe.toLowerCase());
		assert.equal(kimi?.requiresBin, false);

		const minimax = detected.find((entry) => entry.id === "minimax");
		assert.equal(minimax?.detected, true);
		assert.equal(minimax?.path, miniEntry);
		assert.equal(minimax?.requiresBin, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("detectLocalClis：一次性三档（copilot / pi / amp）有 TARGET_SPECS，PATH 解析与派活同源", () => {
	const root = tempRoot("doctor-oneshot-");
	try {
		const binDir = join(root, "bin");
		for (const name of ["copilot", "pi", "amp"]) writeFakeFile(join(binDir, `${name}.exe`));
		const home = join(root, "home");
		mkdirSync(home, { recursive: true });
		const env = { PATH: binDir, USERPROFILE: home, HOME: home };
		const detected = detectLocalClis(env, {
			config: emptyConfig({ loaded: ["pool", "copilot", "pi", "amp"] }),
		});
		for (const id of ["copilot", "pi", "amp"]) {
			const entry = detected.find((item) => item.id === id);
			assert.ok(entry, `${id} 必须在扫描结果里（TARGET_SPECS 覆盖）`);
			assert.equal(entry!.detected, true);
			assert.equal(
				(entry!.path ?? "").toLowerCase(),
				join(binDir, `${id}.exe`).toLowerCase(),
			);
			assert.equal(entry!.requiresBin, false, "三档都在 PATH，不强制写路径");
		}

		// 机器上没有时只报未检测到，不抛错、不起进程（浅扫描是纯解析）。
		const emptyBin = join(root, "empty-bin");
		mkdirSync(emptyBin, { recursive: true });
		const missing = detectLocalClis(
			{ PATH: emptyBin, USERPROFILE: home, HOME: home },
			{ config: emptyConfig({ loaded: ["pool"] }) },
		);
		for (const id of ["copilot", "pi", "amp"]) {
			const entry = missing.find((item) => item.id === id);
			assert.ok(entry, `${id} 即使在 PATH 上找不到也要出现在结果里`);
			assert.equal(entry!.detected, false);
			assert.equal(entry!.path, null);
		}

		// env 覆盖（CHANCELLOR_*_BIN）优先，来源标 env。
		const override = detectLocalClis(
			{ PATH: emptyBin, USERPROFILE: home, HOME: home, CHANCELLOR_AMP_BIN: join(binDir, "amp.exe") },
			{ config: emptyConfig({ loaded: ["pool", "amp"] }) },
		).find((item) => item.id === "amp");
		assert.equal(override?.detected, true);
		assert.equal(override?.source, "env");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("runVersion：真起一个进程读版本（node --version）", async () => {
	const result = await runVersion(process.execPath, ["--version"], 10_000);
	assert.equal(result.error, null);
	assert.equal(result.timedOut, false);
	assert.equal(result.code, 0);
	assert.match(result.stdout.trim(), /^v\d+\./);
});

test("POST /api/v1/agent/executor/doctor：契约形状、scope 校验与回滚开关", async () => {
	const { Hono } = await import("hono");
	const { mountExecutorApi } = await import("./executor-mount.ts");
	const app = new Hono();
	mountExecutorApi(app);

	const prevFlags = process.env.AGENT_FLAGS_PATH;
	// 开关值全程走隔离文件：不然用户在界面关过体检，这两个用例会跟着红。
	process.env.AGENT_FLAGS_PATH = join(tmpdir(), `doctor-flags-${process.pid}.json`);
	try {
		const prev = process.env.EXECUTOR_DOCTOR;
		process.env.EXECUTOR_DOCTOR = "false";
		try {
			const off = await app.request("/api/v1/agent/executor/doctor", { method: "POST" });
			assert.equal(off.status, 400);
		} finally {
			if (prev === undefined) delete process.env.EXECUTOR_DOCTOR;
			else process.env.EXECUTOR_DOCTOR = prev;
		}

		// 非法 scope：400（在 3 秒节流之前拦掉，不占扫描额度）。
		const badScope = await app.request("/api/v1/agent/executor/doctor", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope: "everything" }),
		});
		assert.equal(badScope.status, 400);

		const response = await app.request("/api/v1/agent/executor/doctor", {
			method: "POST",
		});
		assert.equal(response.status, 200);
		const body = (await response.json()) as {
			checkedAt: number;
			results: Array<{
				id: string;
				label: string;
				origin: string;
				loaded: boolean;
				status: string;
				version: string | null;
				path: string | null;
				source: string;
				detail: string | null;
				elapsedMs: number;
			}>;
		};
		assert.equal(typeof body.checkedAt, "number");
		assert.equal(Array.isArray(body.results), true);
		assert.ok(body.results.length >= BUILTIN_CLI_KINDS.length);
		const ids = body.results.map((entry) => entry.id);
		for (const kind of BUILTIN_CLI_KINDS) {
			assert.ok(ids.includes(kind), `体检结果应包含 ${kind}`);
		}
		assert.equal(new Set(ids).size, ids.length);
		const sources = ["profile", "env", "path", "known-path", "custom", "default"];
		for (const entry of body.results) {
			assert.equal(typeof entry.id, "string");
			assert.equal(typeof entry.label, "string");
			assert.ok(entry.origin === "builtin" || entry.origin === "custom");
			assert.equal(typeof entry.loaded, "boolean");
			assert.ok(["ok", "missing", "error"].includes(entry.status));
			assert.ok(sources.includes(entry.source));
			assert.equal(typeof entry.elapsedMs, "number");
		}
		assert.equal(ids.includes("pool"), false);
		assert.equal(ids.includes("host"), false);
	} finally {
		if (prevFlags === undefined) delete process.env.AGENT_FLAGS_PATH;
		else process.env.AGENT_FLAGS_PATH = prevFlags;
	}
});
