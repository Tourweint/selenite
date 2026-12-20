import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	aggregateStatus,
	buildCheckFeedback,
	buildResultSummary,
	extractTaskChecks,
	matchesAllowlist,
	parseReportArtifacts,
	reportArtifactsFromTaskDirs,
	resolveWindowsShim,
	runExecutionChecks,
	validateExecutionChecks,
	type SpawnFn,
	type SpawnHandleLike,
} from "./execution-checks.ts";
import type { StoredCheckSpec } from "./execution-checks-store.ts";

const root = mkdtempSync(join(tmpdir(), "lifediary-exec-checks-"));
after(() => {
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function spec(check: Record<string, unknown>): StoredCheckSpec {
	return check as StoredCheckSpec;
}

test("校验：合法 assert/cmd 通过；key/长度/元字符/shell/绝对路径/.. / 超时越界一律拒绝", () => {
	const ok = validateExecutionChecks([
		{ kind: "assert", key: "has-pkg", op: "path_exists", path: "package.json" },
		{ kind: "assert", key: "non-empty", op: "file_nonempty", path: "docs/a.md" },
		{ kind: "assert", key: "artifacts", op: "report_artifacts_exist" },
		{ kind: "cmd", key: "test", argv: ["pnpm", "test"], cwd: "sub", timeoutMs: 5000 },
	]);
	assert.equal(ok.ok, true);
	assert.equal(ok.ok && ok.checks.length, 4);

	const bads: unknown[] = [
		"not-array",
		[{ kind: "assert", key: "BAD KEY", op: "path_exists", path: "a" }],
		[{ kind: "assert", key: "a", op: "path_exists", path: "../x" }],
		[{ kind: "assert", key: "a", op: "path_exists", path: "/abs/x" }],
		[{ kind: "assert", key: "a", op: "file_nonempty" }],
		[{ kind: "assert", key: "a", op: "bogus", path: "x" }],
		[{ kind: "assert", key: "a", op: "report_artifacts_exist", path: "x" }],
		[{ kind: "cmd", key: "a", argv: [] }],
		[{ kind: "cmd", key: "a", argv: ["pnpm", "test", "x;y"] }],
		[{ kind: "cmd", key: "a", argv: ["bash", "-c", "ls"] }],
		[{ kind: "cmd", key: "a", argv: ["cmd.exe", "/c", "dir"] }],
		[{ kind: "cmd", key: "a", argv: ["pnpm", "test"], cwd: "../x" }],
		[{ kind: "cmd", key: "a", argv: ["pnpm", "test"], timeoutMs: 99 }],
		[{ kind: "cmd", key: "a", argv: ["pnpm", "test"], timeoutMs: 120001 }],
		[{ kind: "cmd", key: "a", argv: ["pnpm", "test"] }, { kind: "cmd", key: "a", argv: ["pnpm", "test"] }],
		Array.from({ length: 13 }, (_, i) => ({
			kind: "assert",
			key: `k${i}`,
			op: "path_exists",
			path: "a",
		})),
	];
	for (const bad of bads) {
		assert.equal(validateExecutionChecks(bad).ok, false, JSON.stringify(bad).slice(0, 80));
	}
	assert.deepEqual(validateExecutionChecks(undefined), { ok: true, checks: [] });
});

test("白名单：命中前缀 + ≤4 个安全参数；不命中/元字符/空清单不通过（not_allowed → skipped 不算过）", () => {
	const env = (value?: string): NodeJS.ProcessEnv => ({
		...(value === undefined ? {} : { EXECUTION_CHECK_ALLOWLIST: value }),
	});
	const testCheck = { kind: "cmd" as const, key: "t", argv: ["pnpm", "test", "--run-in-band"] };
	assert.equal(matchesAllowlist(testCheck, env()), true);
	assert.equal(matchesAllowlist({ kind: "cmd", key: "t", argv: ["pnpm", "test", "--a", "--b", "--c", "--d"] }, env()), true);
	assert.equal(matchesAllowlist({ kind: "cmd", key: "t", argv: ["pnpm", "test", "--a", "--b", "--c", "--d", "--e"] }, env()), false);
	assert.equal(matchesAllowlist({ kind: "cmd", key: "t", argv: ["pnpm", "test", "foo"] }, env()), false);
	assert.equal(matchesAllowlist({ kind: "cmd", key: "t", argv: ["rm", "-rf", "."] }, env()), false);
	assert.equal(matchesAllowlist(testCheck, env("")), false);
	assert.equal(matchesAllowlist({ kind: "cmd", key: "t", argv: ["node", "--test"] }, env()), true);
	assert.equal(matchesAllowlist({ kind: "assert", key: "t", op: "path_exists", path: "a" }, env()), false);
});

test("extractTaskChecks：按 tasks 序号收集；跨任务 key 重复拒绝；开关关忽略", () => {
	const prev = process.env.EXECUTION_CHECKS;
	try {
		process.env.EXECUTION_CHECKS = "true";
		const ok = extractTaskChecks([
			{ checks: [{ kind: "assert", key: "a", op: "path_exists", path: "a" }] },
			{ checks: [{ kind: "assert", key: "b", op: "path_exists", path: "b" }] },
		]);
		assert.equal(ok.ok, true);
		assert.deepEqual(ok.ok && ok.checks.map((c) => c.taskSeq), [1, 2]);
		const dup = extractTaskChecks([
			{ checks: [{ kind: "assert", key: "a", op: "path_exists", path: "a" }] },
			{ checks: [{ kind: "assert", key: "a", op: "path_exists", path: "b" }] },
		]);
		assert.equal(dup.ok, false);
		process.env.EXECUTION_CHECKS = "false";
		const ignored = extractTaskChecks([
			{ checks: [{ kind: "cmd", key: "BAD", argv: ["x"] }] },
		]);
		assert.deepEqual(ignored, { ok: true, checks: [] });
	} finally {
		if (prev === undefined) delete process.env.EXECUTION_CHECKS;
		else process.env.EXECUTION_CHECKS = prev;
	}
});

test("断言：path_exists / file_nonempty / 路径越界 / report_artifacts_exist 读 REPORT JSON", async () => {
	const dir = join(root, "assert-proj");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "ok.txt"), "hello", "utf8");
	writeFileSync(join(dir, "empty.txt"), "", "utf8");
	const checks: StoredCheckSpec[] = [
		spec({ kind: "assert", key: "exists", op: "path_exists", path: "ok.txt" }),
		spec({ kind: "assert", key: "missing", op: "path_exists", path: "missing.txt" }),
		spec({ kind: "assert", key: "nonempty", op: "file_nonempty", path: "ok.txt" }),
		spec({ kind: "assert", key: "empty", op: "file_nonempty", path: "empty.txt" }),
		spec({ kind: "assert", key: "escape", op: "path_exists", path: "../outside" }),
		spec({ kind: "assert", key: "arts", op: "report_artifacts_exist" }),
	];
	const results = await runExecutionChecks(checks, {
		root: dir,
		reportArtifacts: () => ["ok.txt"],
	});
	assert.equal(results.find((r) => r.checkKey === "exists")?.status, "passed");
	assert.equal(results.find((r) => r.checkKey === "missing")?.status, "failed");
	assert.equal(results.find((r) => r.checkKey === "nonempty")?.status, "passed");
	assert.equal(results.find((r) => r.checkKey === "empty")?.status, "failed");
	assert.equal(results.find((r) => r.checkKey === "escape")?.status, "error");
	assert.equal(results.find((r) => r.checkKey === "arts")?.status, "passed");

	const missingArt = await runExecutionChecks(
		[spec({ kind: "assert", key: "arts", op: "report_artifacts_exist" })],
		{ root: dir, reportArtifacts: () => ["ok.txt", "nope.txt"] },
	);
	assert.equal(missingArt[0]?.status, "failed");
	const noReport = await runExecutionChecks(
		[spec({ kind: "assert", key: "arts", op: "report_artifacts_exist" })],
		{ root: dir, reportArtifacts: () => null },
	);
	assert.equal(noReport[0]?.status, "failed");
	const emptyArtifacts = await runExecutionChecks(
		[spec({ kind: "assert", key: "arts", op: "report_artifacts_exist" })],
		{ root: dir, reportArtifacts: () => [] },
	);
	assert.equal(emptyArtifacts[0]?.status, "failed");
	assert.ok(emptyArtifacts[0]?.summary.includes("no_artifacts"));

	const reportDir = join(root, "report-tasks", "01-x");
	mkdirSync(reportDir, { recursive: true });
	writeFileSync(
		join(reportDir, "REPORT.md"),
		'```json\n{"status":"ready","summary":"s","artifacts":["a.txt","b.txt"]}\n```',
		"utf8",
	);
	assert.deepEqual(parseReportArtifacts('```json\n{"artifacts":["a.txt"]}\n```'), ["a.txt"]);
	assert.equal(reportArtifactsFromTaskDirs([reportDir])?.length, 2);
	assert.equal(reportArtifactsFromTaskDirs([join(root, "nope")]), null);
});

test("cmd：白名单外 skipped 不算过；shell:false；env 剥离密钥；输出只计字节、摘要不含 stdout", async () => {
	const dir = join(root, "cmd-proj");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "check.mjs"),
		[
			"const bad = ['LLM_API_KEY','AGENT_TOKEN','TYPESAFE_API_KEY','SOME_SECRET'].filter((k) => process.env[k]);",
			"if (bad.length) { console.error('leaked'); process.exit(2); }",
			"if (process.env.NODE_ENV !== 'test') process.exit(3);",
			"process.stdout.write('SECRET_STDOUT_BODY');",
			"process.stderr.write('SECRET_STDERR_BODY');",
			"process.exit(0);",
		].join("\n"),
		"utf8",
	);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		LLM_API_KEY: "sk-secret",
		AGENT_TOKEN: "tok-secret",
		TYPESAFE_API_KEY: "ts-secret",
		SOME_SECRET: "x",
		EXECUTION_CHECK_ALLOWLIST: "node check.mjs",
	};
	const results = await runExecutionChecks(
		[
			spec({ kind: "cmd", key: "ok", argv: ["node", "check.mjs"], timeoutMs: 10_000 }),
			spec({ kind: "cmd", key: "denied", argv: ["pnpm", "test"], timeoutMs: 10_000 }),
		],
		{ root: dir, env },
	);
	const ok = results.find((r) => r.checkKey === "ok")!;
	assert.equal(ok.status, "passed", ok.summary);
	assert.equal(ok.exitCode, 0);
	assert.equal(ok.command, "node check.mjs");
	assert.equal(ok.stdoutBytes, "SECRET_STDOUT_BODY".length);
	assert.equal(ok.stderrBytes, "SECRET_STDERR_BODY".length);
	assert.ok(!ok.summary.includes("SECRET"));
	assert.ok(ok.summary.includes("stdoutBytes="));
	const denied = results.find((r) => r.checkKey === "denied")!;
	assert.equal(denied.status, "skipped");
	assert.ok(denied.summary.includes("not_allowed"));
	assert.equal(aggregateStatus(results.map((r) => r.status)), "skipped");
});

test("cmd 注入 spawn：options.shell=false、最小 env、超时杀进程树标 timeout", async () => {
	const dir = join(root, "spawn-proj");
	mkdirSync(dir, { recursive: true });
	const calls: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
	let killed = false;
	const fakeSpawn: SpawnFn = (cmd, args, opts) => {
		calls.push({ cmd, args, opts });
		if (cmd === "taskkill") {
			return {
				pid: 999,
				stdout: null,
				stderr: null,
				on: () => undefined,
				kill: () => true,
			} as SpawnHandleLike;
		}
		const listeners = new Map<string, Array<(...a: any[]) => void>>();
		const handle: SpawnHandleLike = {
			pid: 4242,
			stdout: { on: (_e, listener) => listeners.set("stdout", [listener]) },
			stderr: { on: (_e, listener) => listeners.set("stderr", [listener]) },
			on: (event, listener) => {
				listeners.set(event, [...(listeners.get(event) ?? []), listener as any]);
				return handle;
			},
			kill: () => {
				killed = true;
				return true;
			},
		};
		setTimeout(() => {
			for (const listener of listeners.get("stdout") ?? []) listener(Buffer.from("output body"));
			for (const listener of listeners.get("stderr") ?? []) listener(Buffer.from("err!"));
		}, 5);
		return handle;
	};
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		LLM_API_KEY: "sk-never",
		AGENT_TOKEN: "tok-never",
		EXECUTION_CHECK_ALLOWLIST: "node --test",
	};
	const results = await runExecutionChecks(
		[spec({ kind: "cmd", key: "hang", argv: ["node", "--test"], timeoutMs: 100 })],
		{ root: dir, env, spawnImpl: fakeSpawn },
	);
	const result = results[0]!;
	assert.equal(result.status, "timeout");
	assert.ok(killed || calls.some((c) => c.cmd === "taskkill"));
	assert.ok(!result.summary.includes("output"));
	assert.ok(result.summary.includes("timeout"));
	const spawnCall = calls.find((c) => c.cmd !== "taskkill")!;
	assert.equal(spawnCall.opts.shell, false);
	const childEnv = spawnCall.opts.env as Record<string, string>;
	assert.equal(childEnv.LLM_API_KEY, undefined);
	assert.equal(childEnv.AGENT_TOKEN, undefined);
	assert.equal(childEnv.NODE_ENV, "test");
	assert.equal(childEnv.PATH, process.env.PATH);
});

test("聚合优先级 failed > timeout > error > skipped > passed；summary 固定模板 ≤160", () => {
	assert.equal(aggregateStatus(["passed", "skipped"]), "skipped");
	assert.equal(aggregateStatus(["passed", "error"]), "error");
	assert.equal(aggregateStatus(["error", "timeout"]), "timeout");
	assert.equal(aggregateStatus(["timeout", "failed"]), "failed");
	assert.equal(aggregateStatus(["passed", "passed"]), "passed");
	const s = buildResultSummary({
		status: "failed",
		exitCode: 1,
		timeoutMs: 1000,
		durationMs: 12,
		stdoutBytes: 5,
		stderrBytes: 6,
	});
	assert.equal(s, "status=failed; exit=1; timeoutMs=1000; durationMs=12; stdoutBytes=5; stderrBytes=6");
	assert.ok(s.length <= 160);
	const feedback = buildCheckFeedback(1, 2, [
		{
			checkKey: "a",
			kind: "cmd",
			command: "pnpm test",
			status: "failed",
			exitCode: 1,
			timeoutMs: 1000,
			durationMs: 1,
			stdoutBytes: 0,
			stderrBytes: 0,
			summary: "status=failed; exit=1",
			at: 1,
		},
	]);
	assert.ok(feedback.includes("a=exit=1"));
	assert.ok(feedback.includes("1/2"));
	assert.ok(!feedback.includes("SECRET"));
});

test(
	"Windows：真实 .cmd 解析归为不支持（skipped/unsupported_shim，不 spawn）；.exe 照常执行",
	{ skip: process.platform !== "win32" },
	async () => {
		const winDir = mkdtempSync(join(tmpdir(), "lifediary-win-shim-"));
		try {
			writeFileSync(join(winDir, "fake-tool.cmd"), "@echo off\r\n", "utf8");
			writeFileSync(join(winDir, "fake-bat.bat"), "@echo off\r\n", "utf8");
			writeFileSync(join(winDir, "fake-exe.exe"), "MZ", "utf8");
			const resolvedCmd = resolveWindowsShim("fake-tool", { PATH: winDir });
			assert.deepEqual(resolvedCmd, {
				ok: false,
				reason: "unsupported_shim",
				executable: join(winDir, "fake-tool.cmd"),
			});
			const resolvedBat = resolveWindowsShim("fake-bat", { PATH: winDir });
			assert.equal(resolvedBat.ok, false);
			assert.equal(!resolvedBat.ok && resolvedBat.reason, "unsupported_shim");
			const resolvedAbs = resolveWindowsShim(join(winDir, "fake-tool.cmd"), { PATH: winDir });
			assert.equal(resolvedAbs.ok, false);
			const resolvedExe = resolveWindowsShim("fake-exe", { PATH: winDir });
			assert.deepEqual(resolvedExe, {
				ok: true,
				executable: join(winDir, "fake-exe.exe"),
			});

			const calls: Array<{ cmd: string; args: readonly string[] }> = [];
			const fakeSpawn: SpawnFn = (cmd, args) => {
				calls.push({ cmd, args });
				const listeners = new Map<string, Array<(...a: any[]) => void>>();
				const handle: SpawnHandleLike = {
					pid: 4243,
					stdout: { on: () => undefined },
					stderr: { on: () => undefined },
					on: (event, listener) => {
						listeners.set(event, [...(listeners.get(event) ?? []), listener as any]);
						return handle;
					},
					kill: () => true,
				};
				setTimeout(() => {
					for (const listener of listeners.get("close") ?? []) listener(0, null);
				}, 5);
				return handle;
			};
			const env: NodeJS.ProcessEnv = {
				PATH: winDir,
				EXECUTION_CHECK_ALLOWLIST: "fake-tool test, fake-exe test",
			};
			const results = await runExecutionChecks(
				[
					spec({ kind: "cmd", key: "shim", argv: ["fake-tool", "test"], timeoutMs: 1000 }),
					spec({ kind: "cmd", key: "exe", argv: ["fake-exe", "test"], timeoutMs: 1000 }),
				],
				{ root: winDir, env, spawnImpl: fakeSpawn },
			);
			const shim = results.find((r) => r.checkKey === "shim")!;
			assert.equal(shim.status, "skipped");
			assert.ok(shim.summary.includes("unsupported_shim"));
			assert.equal(shim.exitCode, null);
			const exe = results.find((r) => r.checkKey === "exe")!;
			assert.equal(exe.status, "passed", exe.summary);
			assert.equal(calls.length, 1);
			assert.equal(calls[0]!.cmd, join(winDir, "fake-exe.exe"));
			assert.equal(aggregateStatus(results.map((r) => r.status)), "skipped");
		} finally {
			rmSync(winDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		}
	},
);
