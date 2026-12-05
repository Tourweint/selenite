import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createCustomEmployee,
	CUSTOM_CAPABILITIES,
} from "../../../packages/chancellor/src/employee/custom.ts";
import { capabilitiesOf } from "../../../packages/chancellor/src/employee/index.ts";
import { resolveProfile } from "../../../packages/chancellor/src/config.ts";
import {
	decideResume,
	dispatchTask,
	RESUME_NOTICE_UNSUPPORTED,
} from "../../../packages/chancellor/src/dispatch.ts";
import { classifyRun } from "../../../packages/chancellor/src/stage.ts";
import type {
	CustomEmployeeSpec,
	EmployeeProfile,
	Ticket,
} from "../../../packages/chancellor/src/types.ts";

/**
 * 自定义 CLI 通用适配器（2026-12-05）。
 *
 * 用 `process.execPath` + 临时 `.mjs` 脚本做假 CLI，验证：
 * argv / stdin 两种提示交付、占位符丢弃、权限参数追加、text / json 输出解析、
 * REPORT.md 兜底与非零退出码判失败。临时目录一律 `os.tmpdir()` + `mkdtemp`，用完清掉。
 */

const roots: string[] = [];

function makeRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "custom-cli-"));
	roots.push(root);
	return root;
}

function makeScript(root: string, name: string, body: string): string {
	const file = join(root, name);
	writeFileSync(file, body, "utf8");
	return file;
}

interface FakeTask {
	instruction: string;
	doneWhen: string;
	upstream: string;
	dir: string;
	settings?: EmployeeProfile;
}

/** 任务目录 + 固定 TASK.md，避免提示词里混进时间 / 上下文。 */
function makeTask(root: string, name: string, prompt: string): FakeTask {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "TASK.md"), prompt, "utf8");
	return { instruction: prompt, doneWhen: "REPORT.md", upstream: "", dir };
}

function makeSpec(
	script: string,
	patch: Partial<CustomEmployeeSpec> = {},
): CustomEmployeeSpec {
	return {
		id: "fake-cli",
		label: "Fake CLI",
		command: process.execPath,
		args: [script],
		promptMode: "arg",
		output: { format: "text" },
		...patch,
	};
}

/** 脚本把 argv（去掉 node 与脚本路径）原样打成 JSON，便于断言参数组成。 */
const ECHO_ARGV = "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";

test.after(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

test("arg 模式：{prompt} 字面替换进 argv，最终回答兜底写 REPORT.md", async () => {
	const root = makeRoot();
	const script = makeScript(root, "echo-arg.mjs", "process.stdout.write(process.argv.slice(2).join('|'));\n");
	const task = makeTask(root, "task-arg", "ARG-PROMPT");
	const employee = createCustomEmployee(
		makeSpec(script, { args: [script, "--ask", "{prompt}"] }),
	);
	assert.equal(employee.kind, "fake-cli");
	assert.equal(employee.capabilities, CUSTOM_CAPABILITIES);

	const outcome = await employee.run(task);
	assert.equal(outcome.processOk, true);
	assert.equal(outcome.exitCode, 0);
	assert.equal(outcome.sessionId, null);
	// 脚本没写 REPORT.md：成功 + 最终回答非空时由适配器落盘。
	assert.equal(outcome.reportRaw, "--ask|ARG-PROMPT");
	const reportPath = join(task.dir, "REPORT.md");
	assert.equal(existsSync(reportPath), true);
	assert.equal(readFileSync(reportPath, "utf8"), "--ask|ARG-PROMPT");
});

test("stdin 模式：prompt 走标准输入，不进 argv", async () => {
	const root = makeRoot();
	const script = makeScript(
		root,
		"echo-stdin.mjs",
		[
			"let data = '';",
			"process.stdin.setEncoding('utf8');",
			"process.stdin.on('data', (chunk) => { data += chunk; });",
			"process.stdin.on('end', () => { process.stdout.write(data); });",
			"",
		].join("\n"),
	);
	const task = makeTask(root, "task-stdin", "STDIN-PROMPT");
	const employee = createCustomEmployee(
		makeSpec(script, {
			args: [script, "--quiet", "{prompt}"],
			promptMode: "stdin",
		}),
	);

	const outcome = await employee.run(task);
	assert.equal(outcome.processOk, true);
	// {prompt} 参数项被丢弃（不把提示再塞 argv），stdin 原样回显。
	assert.equal(outcome.reportRaw, "STDIN-PROMPT");
});

test("模型为空时含 {model} 的参数整项丢弃；有模型时字面替换", async () => {
	const root = makeRoot();
	const script = makeScript(root, "echo-model.mjs", ECHO_ARGV);
	const spec = makeSpec(script, {
		args: [script, "--out", "{model}"],
		modelArgs: ["--model", "{model}"],
	});

	const withoutModel = await createCustomEmployee(spec).run(
		makeTask(root, "task-no-model", "P"),
	);
	assert.equal(withoutModel.processOk, true);
	// 只丢「含 {model} 的那一项」，不替用户猜它的前导参数（--out）。
	assert.deepEqual(JSON.parse(withoutModel.reportRaw ?? ""), ["--out"]);

	const withModel = await createCustomEmployee(spec).run({
		...makeTask(root, "task-with-model", "P"),
		settings: { model: " m-1 " },
	});
	assert.equal(withModel.processOk, true);
	assert.deepEqual(JSON.parse(withModel.reportRaw ?? ""), [
		"--out",
		"m-1",
		"--model",
		"m-1",
	]);
});

test("权限档命中定义时追加参数，未定义不追加", async () => {
	const root = makeRoot();
	const script = makeScript(root, "echo-perm.mjs", ECHO_ARGV);
	const spec = makeSpec(script, {
		permissions: {
			read: ["--read"],
			edit: ["--edit"],
			full: ["--full"],
		},
	});

	for (const permission of ["read", "edit", "full"] as const) {
		const outcome = await createCustomEmployee(spec).run({
			...makeTask(root, `task-${permission}`, "P"),
			settings: { permission },
		});
		assert.equal(outcome.processOk, true);
		assert.deepEqual(JSON.parse(outcome.reportRaw ?? ""), [`--${permission}`]);
	}

	// 定义里没给权限组：不追加任何参数，也不报错。
	const bare = makeSpec(script);
	const outcome = await createCustomEmployee(bare).run({
		...makeTask(root, "task-bare", "P"),
		settings: { permission: "edit" },
	});
	assert.equal(outcome.processOk, true);
	assert.deepEqual(JSON.parse(outcome.reportRaw ?? ""), []);
});

test("json 输出：跳过日志行取最后一行、整段多行 JSON 兜底、字段缺失明确报错", async () => {
	const root = makeRoot();
	const lastLine = makeScript(
		root,
		"json-last-line.mjs",
		[
			"process.stdout.write('starting...\\n');",
			"process.stdout.write(JSON.stringify({ result: 'JSON-ANSWER' }) + '\\n');",
			"",
		].join("\n"),
	);
	const fromLine = await createCustomEmployee(
		makeSpec(lastLine, { output: { format: "json", field: "result" } }),
	).run(makeTask(root, "task-json-line", "P"));
	assert.equal(fromLine.processOk, true);
	assert.equal(fromLine.reportRaw, "JSON-ANSWER");

	const pretty = makeScript(
		root,
		"json-pretty.mjs",
		"process.stdout.write(JSON.stringify({ result: 'PRETTY-ANSWER' }, null, 2));\n",
	);
	const fromWhole = await createCustomEmployee(
		makeSpec(pretty, { output: { format: "json", field: "result" } }),
	).run(makeTask(root, "task-json-whole", "P"));
	assert.equal(fromWhole.processOk, true);
	assert.equal(fromWhole.reportRaw, "PRETTY-ANSWER");

	const missing = makeScript(
		root,
		"json-missing.mjs",
		"process.stdout.write(JSON.stringify({ other: 1 }) + '\\n');\n",
	);
	const missingTask = makeTask(root, "task-json-missing", "P");
	const missingOutcome = await createCustomEmployee(
		makeSpec(missing, { output: { format: "json", field: "result" } }),
	).run(missingTask);
	assert.equal(missingOutcome.processOk, false);
	assert.match(missingOutcome.error ?? "", /result/);
	assert.equal(missingOutcome.reportRaw, null);
	assert.equal(existsSync(join(missingTask.dir, "REPORT.md")), false);
});

test("已有 REPORT.md 不被兜底覆盖", async () => {
	const root = makeRoot();
	const script = makeScript(root, "echo-keep.mjs", "process.stdout.write('final-answer');\n");
	const task = makeTask(root, "task-keep", "P");
	writeFileSync(join(task.dir, "REPORT.md"), "KEEP", "utf8");

	const outcome = await createCustomEmployee(makeSpec(script)).run(task);
	assert.equal(outcome.processOk, true);
	assert.equal(outcome.reportRaw, "KEEP");
	assert.equal(readFileSync(join(task.dir, "REPORT.md"), "utf8"), "KEEP");
});

test("非零退出码判失败，不写 REPORT.md 兜底", async () => {
	const root = makeRoot();
	const script = makeScript(
		root,
		"exit-nonzero.mjs",
		"process.stdout.write('partial');\nprocess.exit(3);\n",
	);
	const task = makeTask(root, "task-fail", "P");

	const outcome = await createCustomEmployee(makeSpec(script)).run(task);
	assert.equal(outcome.processOk, false);
	assert.equal(outcome.exitCode, 3);
	assert.match(outcome.error ?? "", /退出码 3/);
	assert.equal(outcome.reportRaw, null);
	assert.equal(existsSync(join(task.dir, "REPORT.md")), false);
});

test("capabilitiesOf：只有 custom 命中才返回自定义能力，未知内置 id 仍抛错", () => {
	const spec = makeSpec("unused.mjs");
	assert.deepEqual(capabilitiesOf("fake-cli", spec), CUSTOM_CAPABILITIES);
	assert.equal(CUSTOM_CAPABILITIES.resumeWithSession, false);
	assert.equal(CUSTOM_CAPABILITIES.note, "自定义 CLI：只取最终回答");
	// id 对不上：自定义定义不算命中，未知 id 照旧报错。
	assert.throws(() => capabilitiesOf("other-cli", spec), /未知雇员/);
	assert.throws(() => capabilitiesOf("no-such-cli"), /未知雇员/);
});

test("resolveProfile：自定义档原样保留 model / permission / bin，不给权限就不塞 full", () => {
	const spec = makeSpec("unused.mjs");
	assert.deepEqual(
		resolveProfile("fake-cli", { model: " m ", permission: "edit", bin: " C:\\tool.exe " }, spec),
		{ model: "m", permission: "edit", bin: "C:\\tool.exe" },
	);
	assert.deepEqual(resolveProfile("fake-cli", { model: "m" }, spec), { model: "m" });
	// 没给 permission：不出现默认 full。
	assert.equal("permission" in resolveProfile("fake-cli", {}, spec), false);
	// 自定义定义 id 对不上 = 走内置分支，bin 不透传给未知 id。
	assert.equal(resolveProfile("other-cli", { bin: "C:\\x.exe" }, spec).bin, undefined);
});

test("resolveProfile：内置外部 CLI 透传 bin（内置 pool / phone 不吃）", () => {
	assert.equal(
		resolveProfile("claude-code", { bin: " C:\\claude.exe " }).bin,
		"C:\\claude.exe",
	);
	assert.equal(resolveProfile("doubao", { bin: "D:\\doubao.exe" }).bin, "D:\\doubao.exe");
	assert.equal(resolveProfile("pool", { bin: "C:\\x.exe" }).bin, undefined);
	assert.equal(resolveProfile("phone", { bin: "C:\\x.exe" }).bin, undefined);
});

test("decideResume：自定义一律重派且如实回报；内置有会话号仍真续接", () => {
	const spec = makeSpec("unused.mjs");
	assert.deepEqual(decideResume("fake-cli", "s-1", spec), {
		mode: "redispatch",
		notice: RESUME_NOTICE_UNSUPPORTED,
	});
	// 自定义不读 sessionId / 不看能力表：没有会话号也给同一条说明。
	assert.equal(decideResume("fake-cli", null, spec).notice, RESUME_NOTICE_UNSUPPORTED);
	assert.equal(decideResume("claude-code", "s-1").mode, "session");
	assert.equal(decideResume("claude-code", null).mode, "redispatch");
});

test("dispatchTask：票面 customEmployee 快照直派，不依赖派单参数", async () => {
	const root = makeRoot();
	const script = makeScript(
		root,
		"dispatch-echo.mjs",
		"process.stdout.write('DISPATCH-ANSWER');\n",
	);
	const spec = makeSpec(script);
	const ticketDir = join(root, "ticket");
	mkdirSync(ticketDir, { recursive: true });
	const now = new Date().toISOString();
	const ticket: Ticket = {
		id: "t-test",
		prompt: "P",
		status: "dispatching",
		created_at: now,
		updated_at: now,
		employee: "fake-cli",
		options: {
			dry: false,
			maxTasks: 1,
			workRoot: root,
			customEmployee: spec,
		},
	};
	const task = {
		title: "T",
		slug: "t",
		instruction: "do it",
		done_when: "REPORT.md",
		dependsOn: [],
		writes: [],
	};

	// 不给 options.customEmployee：dispatch 必须从 ticket.options 读快照。
	const run = await dispatchTask(ticket, task, 1, ticketDir, undefined, [], {
		employeeKind: "fake-cli",
	});
	assert.equal(run.employee, "fake-cli");
	assert.equal(run.processOk, true);
	assert.equal(run.exitCode, 0);
	assert.equal(run.sessionId, null);
	assert.equal(run.reportExists, true);
	// 自定义 CLI 的最终回答是纯文本：契约解析失败不算失败，任务按 ready 收。
	assert.equal(run.report, null);
	assert.equal(classifyRun(run), "ready");
});
