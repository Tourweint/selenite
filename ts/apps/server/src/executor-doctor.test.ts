import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import {
	type DoctorLauncher,
	inspectLocalClis,
	runVersion,
} from "./executor-doctor.ts";
import { SELECTABLE_EXECUTOR_KINDS } from "./executor-config.ts";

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

const CLI_KINDS = SELECTABLE_EXECUTOR_KINDS.filter((kind) => kind !== "pool");

test("inspectLocalClis：只覆盖外部 CLI（七档），不把执行器池当 CLI", async () => {
	const report = await inspectLocalClis(
		{},
		{ resolve: () => launcher("C:\\fake\\cli.exe"), run: OK_RUN },
	);
	assert.deepEqual(
		report.results.map((entry) => entry.id),
		[...CLI_KINDS],
	);
});

test("inspectLocalClis：可用时回版本首行与解析路径", async () => {
	const report = await inspectLocalClis(
		{},
		{ resolve: () => launcher("C:\\fake\\claude.exe"), run: OK_RUN },
	);
	const claude = report.results.find((entry) => entry.id === "claude-code");
	assert.equal(claude?.status, "ok");
	assert.equal(claude?.version, "1.2.3 (fake)");
	assert.equal(claude?.path, "C:\\fake\\claude.exe");
	assert.equal(claude?.detail, null);
	assert.equal(typeof report.checkedAt, "number");
});

test("inspectLocalClis：设了 CHANCELLOR_*_BIN 时来源标 env", async () => {
	const report = await inspectLocalClis(
		{ CHANCELLOR_CLAUDE_BIN: "D:\\bin\\claude.exe" },
		{ resolve: () => launcher("D:\\bin\\claude.exe"), run: OK_RUN },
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
	);
	const opencode = silent.results.find((e) => e.id === "opencode");
	assert.equal(opencode?.status, "error");
	assert.equal(opencode?.detail, "没有输出版本号");
});

test("runVersion：真起一个进程读版本（node --version）", async () => {
	const result = await runVersion(process.execPath, ["--version"], 10_000);
	assert.equal(result.error, null);
	assert.equal(result.timedOut, false);
	assert.equal(result.code, 0);
	assert.match(result.stdout.trim(), /^v\d+\./);
});

test("POST /api/v1/agent/executor/doctor：契约形状与回滚开关", async () => {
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

		const response = await app.request("/api/v1/agent/executor/doctor", {
			method: "POST",
		});
		assert.equal(response.status, 200);
		const body = (await response.json()) as {
			checkedAt: number;
			results: Array<{ id: string; label: string; status: string; source: string }>;
		};
		assert.equal(typeof body.checkedAt, "number");
		assert.equal(Array.isArray(body.results), true);
		assert.equal(body.results.length, CLI_KINDS.length);
		for (const entry of body.results) {
			assert.equal(typeof entry.id, "string");
			assert.equal(typeof entry.label, "string");
			assert.ok(["ok", "missing", "error"].includes(entry.status));
			assert.ok(entry.source === "env" || entry.source === "default");
		}
		assert.equal(
			body.results.some((entry: { id: string }) => entry.id === "pool"),
			false,
		);
	} finally {
		if (prevFlags === undefined) delete process.env.AGENT_FLAGS_PATH;
		else process.env.AGENT_FLAGS_PATH = prevFlags;
	}
});