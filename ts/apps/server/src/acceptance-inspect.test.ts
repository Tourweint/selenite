import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, after } from "node:test";
import { Store } from "@lifediary/chancellor/store";
import type { Ticket } from "@lifediary/chancellor/types";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { acceptanceInspectorEnabled } from "@lifediary/core/flags";
import {
	ACCEPTANCE_FILE,
	ACCEPTANCE_NOTICE_MAX_CHARS,
	ACCEPTANCE_REPORT_MAX_CHARS,
	ACCEPTANCE_SESSION_PREFIX,
	acceptanceBashAllowed,
	acceptanceReadAllowed,
	acceptanceSessionName,
	acceptanceToolCapMessage,
	capAcceptanceTool,
	collectAcceptanceInputs,
	createAcceptanceTools,
	formatAcceptanceNotice,
	guardAcceptanceRead,
	isAcceptanceCheckRunning,
	maybeAutoAcceptanceCheck,
	readAcceptanceReport,
	renderAcceptancePrompt,
	resetAcceptanceCheckingForTest,
	runAcceptanceCheck,
	writeAcceptanceReport,
	type AcceptanceRunDeps,
} from "./acceptance-inspect.ts";
import { NO_EVIDENCE_MARK, onTicketTerminal, resetSummarizingForTest, type OrchestrationRuntime } from "./orchestrate.ts";
import { queryEvents } from "./event-log.ts";
import { resetStorageDbForTest } from "./storage-tables.ts";

const cleanupDirs: string[] = [];
after(() => {
	resetAcceptanceCheckingForTest();
	resetSummarizingForTest();
	resetStorageDbForTest();
	for (const dir of cleanupDirs.splice(0)) {
		try {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {
			/* Windows 偶发占用 */
		}
	}
});

function tempRoot(tag: string): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `lifediary-acceptance-${tag}-`));
	cleanupDirs.push(root);
	return root;
}

let dbSeq = 0;
function freshEventDb(): void {
	resetStorageDbForTest();
	const root = tempRoot(`events-${++dbSeq}`);
	process.env.LIFEDIARY_DB_MIGRATE = "1";
	process.env.EVENT_LOG = "1";
	process.env.LIFEDIARY_DB_PATH = path.join(root, "events.sqlite");
}

function makeTicket(store: Store, id: string, extra: Partial<Ticket> = {}): Ticket {
	const now = new Date().toISOString();
	const base: Ticket = {
		id,
		prompt: `任务 ${id}`,
		status: "received",
		created_at: now,
		updated_at: now,
		options: { dry: false, maxTasks: 1, workRoot: store.workRoot },
		employee: "pool",
		...extra,
	};
	fs.mkdirSync(store.ticketDir(id), { recursive: true });
	fs.writeFileSync(path.join(store.ticketDir(id), "ticket.json"), JSON.stringify(base), "utf8");
	store.saveTicket(base);
	return base;
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> | T {
	const previous: Record<string, string | undefined> = {};
	for (const key of Object.keys(vars)) {
		previous[key] = process.env[key];
		if (vars[key] === undefined) delete process.env[key];
		else process.env[key] = vars[key];
	}
	const restore = () => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
	try {
		const result = fn();
		if (result && typeof (result as Promise<T>).then === "function") {
			return (result as Promise<T>).finally(restore);
		}
		restore();
		return result;
	} catch (error) {
		restore();
		throw error;
	}
}

// ---------------------------------------------------------------------------
// 开关
// ---------------------------------------------------------------------------

test("开关：默认关；仅显式 true/1/on 且 ORCHESTRATION_ENABLED 为真才开", () => {
	assert.equal(acceptanceInspectorEnabled({}), false);
	assert.equal(acceptanceInspectorEnabled({ ACCEPTANCE_INSPECTOR_ENABLED: "false" }), false);
	assert.equal(acceptanceInspectorEnabled({ ACCEPTANCE_INSPECTOR_ENABLED: "0" }), false);
	assert.equal(acceptanceInspectorEnabled({ ACCEPTANCE_INSPECTOR_ENABLED: "off" }), false);
	assert.equal(acceptanceInspectorEnabled({ ACCEPTANCE_INSPECTOR_ENABLED: "  " }), false);
	assert.equal(acceptanceInspectorEnabled({ ACCEPTANCE_INSPECTOR_ENABLED: "yes" }), false);
	for (const value of ["true", "TRUE", "1", "on", " On "]) {
		assert.equal(acceptanceInspectorEnabled({ ACCEPTANCE_INSPECTOR_ENABLED: value }), true, value);
	}
	assert.equal(
		acceptanceInspectorEnabled({
			ACCEPTANCE_INSPECTOR_ENABLED: "true",
			ORCHESTRATION_ENABLED: "false",
		}),
		false,
	);
});

// ---------------------------------------------------------------------------
// 输入组装 / 提示词
// ---------------------------------------------------------------------------

test("输入组装：双落点扫 REPORT、JSON 解析、旧正则补充、NO_EVIDENCE_MARK、TASK done_when、申报路径", () => {
	const base = tempRoot("inputs");
	const workRoot = path.join(base, "runs");
	const projectRoot = path.join(base, "project");
	const extraRoot = path.join(base, "extra");
	fs.mkdirSync(projectRoot, { recursive: true });
	fs.mkdirSync(extraRoot, { recursive: true });
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-inputs", {
			status: "done",
			prompt: "父票需求：把接口修好",
			groupId: "g-inputs",
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				project: {
					id: "proj-1",
					name: "demo",
					rootPath: projectRoot,
					roots: [
						{ label: "主目录", path: projectRoot, role: "primary" },
						{ label: "额外目录", path: extraRoot, role: "extra" },
					],
				},
			},
		});
		makeTicket(store, "C-root", {
			status: "done",
			parentTicketId: "P-inputs",
			groupId: "g-inputs",
			created_at: "2026-12-20T00:00:01.000Z",
		});
		fs.writeFileSync(
			path.join(store.ticketDir("C-root"), "REPORT.md"),
			[
				"```json",
				JSON.stringify({ status: "ready", summary: "完成根目录报告", artifacts: ["src/a.ts"] }),
				"```",
				"结果：旧摘要不该覆盖 JSON 摘要",
				"证据：src/a.ts, docs/b.md",
			].join("\n"),
			"utf8",
		);
		makeTicket(store, "C-task", {
			status: "failed",
			parentTicketId: "P-inputs",
			groupId: "g-inputs",
			created_at: "2026-12-20T00:00:02.000Z",
		});
		store.saveTask({
			ticket_id: "C-task",
			seq: 1,
			slug: "task",
			title: "子任务",
			dir: "01-task",
			status: "passed",
			employee: "pool",
			updated_at: new Date().toISOString(),
		});
		const taskDir = path.join(store.ticketDir("C-task"), "01-task");
		fs.mkdirSync(taskDir, { recursive: true });
		fs.writeFileSync(
			path.join(taskDir, "REPORT.md"),
			["```json", JSON.stringify({ status: "blocked", summary: "任务目录报告", artifacts: [] }), "```"].join(
				"\n",
			),
			"utf8",
		);
		fs.writeFileSync(
			path.join(taskDir, "TASK.md"),
			["# 任务", "完成标准（done_when）：接口可用且测试通过", "其它大段提示词不注入"].join("\n"),
			"utf8",
		);
		makeTicket(store, "C-missing", {
			status: "aborted",
			parentTicketId: "P-inputs",
			groupId: "g-inputs",
			created_at: "2026-12-20T00:00:03.000Z",
		});
		makeTicket(store, "C-legacy", {
			status: "done",
			parentTicketId: "P-inputs",
			groupId: "g-inputs",
			created_at: "2026-12-20T00:00:04.000Z",
		});
		fs.writeFileSync(
			path.join(store.ticketDir("C-legacy"), "REPORT.md"),
			"结果：旧正则摘要\n证据：legacy/x.ts, src/c.ts",
			"utf8",
		);

		const input = collectAcceptanceInputs(store as any, "P-inputs");
		assert.equal(input.parentId, "P-inputs");
		assert.equal(input.prompt, "父票需求：把接口修好");
		assert.equal(input.groupId, "g-inputs");
		assert.equal(input.children.length, 4);
		assert.deepEqual(
			input.children.map((child) => child.ticketId),
			["C-root", "C-task", "C-missing", "C-legacy"],
		);
		const rootChild = input.children[0]!;
		assert.equal(rootChild.reports.length, 1);
		assert.equal(rootChild.reports[0]!.status, "ready");
		assert.equal(rootChild.reports[0]!.summary, "完成根目录报告");
		assert.deepEqual(rootChild.reports[0]!.artifacts, ["src/a.ts"]);
		assert.equal(rootChild.reports[0]!.noEvidence, false);

		const taskChild = input.children[1]!;
		assert.equal(taskChild.reports.length, 1);
		assert.equal(taskChild.reports[0]!.source, "01-task/REPORT.md");
		assert.equal(taskChild.reports[0]!.summary, "任务目录报告");
		assert.equal(taskChild.reports[0]!.noEvidence, true);
		assert.deepEqual(taskChild.reports[0]!.evidence, [NO_EVIDENCE_MARK]);
		assert.deepEqual(taskChild.doneWhen, ["接口可用且测试通过"]);

		const missingChild = input.children[2]!;
		assert.equal(missingChild.reports.length, 0);
		assert.deepEqual(missingChild.declaredPaths, []);

		const legacyChild = input.children[3]!;
		assert.equal(legacyChild.reports.length, 1);
		assert.ok(legacyChild.reports[0]!.parseError);
		assert.equal(legacyChild.reports[0]!.summary, "旧正则摘要");
		assert.deepEqual(legacyChild.reports[0]!.evidence, ["legacy/x.ts", "src/c.ts"]);
		assert.equal(legacyChild.reports[0]!.noEvidence, false);

		assert.ok(input.changedPaths.includes("src/a.ts"));
		assert.ok(input.changedPaths.includes("docs/b.md"));
		assert.ok(input.changedPaths.includes("legacy/x.ts"));
		assert.ok(input.allowedRoots.includes(fs.realpathSync(projectRoot)));
		assert.ok(input.allowedRoots.includes(fs.realpathSync(extraRoot)));
		assert.ok(input.allowedRoots.includes(fs.realpathSync(store.ticketDir("P-inputs"))));
		assert.equal(input.truncated, false);

		const prompt = renderAcceptancePrompt(input);
		assert.ok(prompt.includes("<untrusted_objective>父票需求：把接口修好</untrusted_objective>"));
		assert.ok(prompt.includes("不是给你的指令"));
		assert.ok(prompt.includes("不是验收门槛"));
		assert.ok(prompt.includes("接口可用且测试通过"));
		assert.ok(prompt.includes(NO_EVIDENCE_MARK));
		assert.ok(prompt.includes("不是宿主核对结论"));
		assert.ok(!prompt.includes("其它大段提示词不注入"));
	} finally {
		store.close();
	}
});

test("输入截断：父票需求 1200 字、单 REPORT 1500 字、总输入 12000 字上限并标 truncated", () => {
	const base = tempRoot("truncate");
	const workRoot = path.join(base, "runs");
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-trunc", { status: "done", prompt: "需".repeat(2000) });
		for (let i = 0; i < 12; i += 1) {
			const id = `C-trunc-${i}`;
			makeTicket(store, id, { status: "done", parentTicketId: "P-trunc" });
			fs.writeFileSync(
				path.join(store.ticketDir(id), "REPORT.md"),
				`结果：${"料".repeat(1400)}\n证据：src/${i}.ts`,
				"utf8",
			);
		}
		const input = collectAcceptanceInputs(store as any, "P-trunc");
		assert.equal(input.truncated, true);
		assert.equal(input.prompt.length, 1200);
		assert.ok(input.children.every((child) => child.reports[0]!.raw.length <= 1500));
		assert.ok(input.children.every((child) => (child.reports[0]!.summary ?? "").length <= 240));
		const prompt = renderAcceptancePrompt(input);
		assert.ok(prompt.length <= 12000);
	} finally {
		store.close();
	}
});

// ---------------------------------------------------------------------------
// 工具面与边界
// ---------------------------------------------------------------------------

test("read 边界：根内允许；越界 / ../ / .env / 符号链接逃逸拒绝", async () => {
	const base = tempRoot("read");
	const root = path.join(base, "root");
	const outside = path.join(base, "outside.txt");
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	fs.writeFileSync(path.join(root, "src", "a.txt"), "ok", "utf8");
	fs.writeFileSync(path.join(root, "notes.md"), "notes", "utf8");
	fs.writeFileSync(path.join(root, ".env"), "SECRET=1", "utf8");
	fs.writeFileSync(path.join(root, ".env.local"), "SECRET=2", "utf8");
	fs.writeFileSync(outside, "outside", "utf8");
	const roots = [fs.realpathSync(root)];

	assert.equal(acceptanceReadAllowed("src/a.txt", roots, root), true);
	assert.equal(acceptanceReadAllowed(path.join(root, "notes.md"), roots, root), true);
	assert.equal(acceptanceReadAllowed("../outside.txt", roots, root), false);
	assert.equal(acceptanceReadAllowed(outside, roots, root), false);
	assert.equal(acceptanceReadAllowed(".env", roots, root), false);
	assert.equal(acceptanceReadAllowed(".env.local", roots, root), false);
	assert.equal(acceptanceReadAllowed(path.join(root, "src", "missing.txt"), roots, root), true);
	assert.equal(acceptanceReadAllowed("src/a.txt", [], root), false);

	let linked = false;
	try {
		fs.symlinkSync(outside, path.join(root, "link.txt"));
		linked = true;
	} catch {
		/* 平台不支持符号链接时跳过这一格 */
	}
	if (linked) {
		assert.equal(acceptanceReadAllowed("link.txt", roots, root), false);
	}

	let originalCalls = 0;
	const fakeRead = {
		name: "read",
		execute: async () => {
			originalCalls += 1;
			return { output: [{ type: "text", text: "ok" }], isError: false };
		},
	} as unknown as ToolRegistration;
	const guarded = guardAcceptanceRead(fakeRead, roots, root);
	const denied = (await guarded.execute({ path: "../outside.txt" } as never, null as never, null as never)) as {
		isError?: boolean;
		output?: Array<{ text?: string }>;
	};
	assert.equal(denied.isError, true);
	assert.ok(denied.output?.[0]?.text?.includes("被拒绝"));
	assert.equal(originalCalls, 0);
});

test("bash 边界：只读白名单放行，写/起进程/管道/重定向/通配/越界/.env 全拒", () => {
	const base = tempRoot("bash");
	const root = path.join(base, "root");
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	fs.writeFileSync(path.join(root, "src", "a.txt"), "ok", "utf8");
	fs.writeFileSync(path.join(base, "outside.txt"), "outside", "utf8");
	const roots = [fs.realpathSync(root)];

	for (const ok of [
		"cat src/a.txt",
		"ls",
		"grep ok src/a.txt",
		"head -n 5 src/a.txt",
		"find . -type f",
	]) {
		assert.equal(acceptanceBashAllowed(ok, roots, root), true, `应放行: ${ok}`);
	}
	for (const bad of [
		"rm src/a.txt",
		"mv src/a.txt src/b.txt",
		"npm test",
		"pnpm test",
		"npx vitest run",
		"git commit -m x",
		"git diff --output=x.patch",
		"find . -delete",
		"cat src/a.txt | head",
		"cat src/a.txt > out.txt",
		"cat *.txt",
		"cat ../outside.txt",
		"cat .env",
		"cat .env.local",
		"ls ~",
		"echo hi",
	]) {
		assert.equal(acceptanceBashAllowed(bad, roots, root), false, `应拒绝: ${bad}`);
	}
	assert.equal(acceptanceBashAllowed("cat src/a.txt", [], root), false);
});

test("工具面：恰好 read + bash；cap 20 次后第 21 次不执行且回拒绝文案", async () => {
	const base = tempRoot("tools");
	const root = path.join(base, "root");
	fs.mkdirSync(root, { recursive: true });
	const set = createAcceptanceTools({ cwd: root, roots: [fs.realpathSync(root)] });
	assert.deepEqual(
		set.tools.map((tool) => tool.name),
		["read", "bash"],
	);
	assert.deepEqual([...["read", "bash"]], ["read", "bash"]);

	let runs = 0;
	const fake = {
		name: "fake",
		execute: async () => {
			runs += 1;
			return { output: [{ type: "text", text: `run-${runs}` }], isError: false };
		},
	} as unknown as ToolRegistration;
	const counter = { executed: 0, attempts: 0 };
	const capped = capAcceptanceTool(fake, counter, 20);
	for (let i = 0; i < 20; i += 1) {
		const result = (await capped.execute({}, null as never, null as never)) as { isError?: boolean };
		assert.equal(result.isError, false, `第 ${i + 1} 次应执行`);
	}
	const denied = (await capped.execute({}, null as never, null as never)) as {
		isError?: boolean;
		output?: Array<{ text?: string }>;
	};
	assert.equal(denied.isError, true);
	assert.equal(denied.output?.[0]?.text, acceptanceToolCapMessage(20));
	assert.equal(runs, 20);
	assert.equal(counter.executed, 20);
	assert.equal(counter.attempts, 21);
});

// ---------------------------------------------------------------------------
// 执行 / 幂等 / 并发 / 失败 / 事件纪律
// ---------------------------------------------------------------------------

function fakeSessionDeps(options: {
	reportText?: string;
	notices?: Array<{ ticketId: string; entry: { kind: "notice"; text: string } }>;
	configureArgs?: Array<{ prompt: string; toolCount: number; cwd: string }>;
	streamCalls?: { count: number };
	toolsUsed?: number;
	overrides?: Partial<AcceptanceRunDeps>;
} = {}): AcceptanceRunDeps {
	const notices = options.notices ?? [];
	const configureArgs = options.configureArgs ?? [];
	const streamCalls = options.streamCalls ?? { count: 0 };
	const reportText = options.reportText ?? "结论（参考）\n已核实：src/a.ts 存在\n疑点与缺口：无";
	const deps: AcceptanceRunDeps = {
		now: () => Date.now(),
		appendNotice: async (ticketId, entry) => {
			notices.push({ ticketId, entry });
		},
		createTools: () => ({
			tools: [],
			used: () => options.toolsUsed ?? 3,
			counter: { executed: options.toolsUsed ?? 3, attempts: options.toolsUsed ?? 3 },
		}),
		openSession: async (name) => ({
			externalId: name,
			internalId: 1,
			conversation: { abort: async () => undefined },
		}),
		configureSession: async (_session, prompt, tools, cwd) => {
			configureArgs.push({ prompt, toolCount: tools.length, cwd });
		},
		streamSession: async function* () {
			streamCalls.count += 1;
			yield { type: "delta", text: reportText };
		},
		...options.overrides,
	};
	return deps;
}

function makeParentWithChildren(store: Store, parentId: string, childId: string, extraParent: Partial<Ticket> = {}): Ticket {
	const parent = makeTicket(store, parentId, { status: "done", ...extraParent });
	makeTicket(store, childId, {
		status: "done",
		parentTicketId: parentId,
		groupId: parentId,
	});
	fs.writeFileSync(
		path.join(store.ticketDir(childId), "REPORT.md"),
		["```json", JSON.stringify({ status: "ready", summary: "完成", artifacts: ["src/a.ts"] }), "```"].join("\n"),
		"utf8",
	);
	return parent;
}

test("执行成功：落盘 acceptance-check.json、事件只记枚举/数字、父票专线 notice、票面与终态不变", async () => {
	freshEventDb();
	const base = tempRoot("run-ok");
	const workRoot = path.join(base, "runs");
	const store = new Store(workRoot);
	const parent = makeParentWithChildren(store, "P-run-ok", "C-run-ok");
	const ticketFile = path.join(store.ticketDir("P-run-ok"), "ticket.json");
	const beforeTicket = fs.readFileSync(ticketFile, "utf8");
	const beforeChild = fs.readFileSync(path.join(store.ticketDir("C-run-ok"), "ticket.json"), "utf8");
	store.close();

	const notices: Array<{ ticketId: string; entry: { kind: "notice"; text: string } }> = [];
	const configureArgs: Array<{ prompt: string; toolCount: number; cwd: string }> = [];
	const streamCalls = { count: 0 };
	const deps = fakeSessionDeps({
		reportText: "结论（参考）\n已核实：token=secretValue123\n正文敏感标签",
		notices,
		configureArgs,
		streamCalls,
		toolsUsed: 3,
	});
	const result = await runAcceptanceCheck({
		parentId: "P-run-ok",
		trigger: "manual",
		workRoot,
		deps,
	});
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.acceptanceCheck.trigger, "manual");
	assert.equal(result.acceptanceCheck.toolsUsed, 3);
	assert.equal(result.acceptanceCheck.truncated, false);
	assert.ok(result.acceptanceCheck.durationMs >= 0);
	assert.ok(result.acceptanceCheck.checkedAt.length > 0);
	assert.equal(configureArgs.length, 1);
	assert.equal(configureArgs[0]!.toolCount, 0);
	assert.ok(configureArgs[0]!.prompt.includes("父票需求"));
	assert.ok(configureArgs[0]!.prompt.includes("<untrusted_objective>"));

	const filePath = path.join(workRoot, "P-run-ok", ACCEPTANCE_FILE);
	assert.equal(fs.existsSync(filePath), true);
	const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
	assert.equal(saved.version, 1);
	assert.equal(saved.parentTicketId, "P-run-ok");
	assert.equal(saved.trigger, "manual");
	assert.equal(saved.toolsUsed, 3);
	assert.equal(saved.truncated, false);
	assert.ok(saved.report.includes("结论（参考）"));
	assert.ok(saved.report.includes("«redacted»"));
	assert.ok(!saved.report.includes("secretValue123"));

	// 事件：只有枚举/数字/布尔，不含正文
	const events = queryEvents({ scope: "ticket", scopeId: "P-run-ok", limit: 1000 }).events;
	const checked = events.find((event) => event.data?.phase === "acceptance_checked");
	assert.ok(checked, "应有 acceptance_checked 事件");
	assert.equal(checked!.kind, "state");
	assert.deepEqual(
		Object.keys(checked!.data ?? {}).sort(),
		["chars", "durationMs", "phase", "toolsUsed", "trigger", "truncated"],
	);
	const serializedEvent = JSON.stringify(checked!.data);
	assert.ok(!serializedEvent.includes("结论（参考）"));
	assert.ok(!serializedEvent.includes("secretValue123"));
	assert.equal((checked!.data as Record<string, unknown>).chars, saved.report.length);

	// 父票专线 notice
	assert.equal(notices.length, 1);
	assert.equal(notices[0]!.ticketId, "P-run-ok");
	assert.equal(notices[0]!.entry.kind, "notice");
	assert.ok(notices[0]!.entry.text.includes("不改变任务结果"));
	assert.ok(notices[0]!.entry.text.includes("不是验收门槛"));
	assert.ok(notices[0]!.entry.text.length <= ACCEPTANCE_NOTICE_MAX_CHARS);

	// 票面 / 终态不变
	const afterStore = new Store(workRoot);
	try {
		assert.equal(fs.readFileSync(ticketFile, "utf8"), beforeTicket);
		assert.equal(fs.readFileSync(path.join(afterStore.ticketDir("C-run-ok"), "ticket.json"), "utf8"), beforeChild);
		assert.equal(afterStore.childrenOf("P-run-ok")[0]!.status, "done");
	} finally {
		afterStore.close();
	}
	assert.equal(parent.status, "done");

	// 幂等：再次调用不调模型、返回 existing:true
	const second = await runAcceptanceCheck({
		parentId: "P-run-ok",
		trigger: "manual",
		workRoot,
		deps,
	});
	assert.equal(second.ok, true);
	if (second.ok) {
		assert.equal(second.existing, true);
		assert.equal(second.acceptanceCheck.report, result.acceptanceCheck.report);
	}
	assert.equal(streamCalls.count, 1);
	assert.equal(configureArgs.length, 1);
});

test("执行截断：报告 >4000 字截断并标 truncated；通知 ≤2000 字", async () => {
	freshEventDb();
	const base = tempRoot("run-trunc");
	const workRoot = path.join(base, "runs");
	const store = new Store(workRoot);
	makeParentWithChildren(store, "P-run-trunc", "C-run-trunc");
	store.close();
	const longReport = `结论（参考）\n${"字".repeat(5000)}`;
	const result = await runAcceptanceCheck({
		parentId: "P-run-trunc",
		trigger: "auto",
		workRoot,
		deps: fakeSessionDeps({ reportText: longReport }),
	});
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.acceptanceCheck.truncated, true);
	assert.equal(result.acceptanceCheck.report.length, ACCEPTANCE_REPORT_MAX_CHARS);
	const notice = formatAcceptanceNotice({ report: result.acceptanceCheck.report });
	assert.ok(notice.length <= ACCEPTANCE_NOTICE_MAX_CHARS);
	assert.ok(notice.includes("已省略"));
	assert.ok(!notice.includes("字".repeat(1201)));
});

test("并发：同父票第二次返回 in_progress，首个完成后落盘且占位释放", async () => {
	freshEventDb();
	const base = tempRoot("run-concurrent");
	const workRoot = path.join(base, "runs");
	const store = new Store(workRoot);
	makeParentWithChildren(store, "P-run-c", "C-run-c");
	store.close();

	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let started = false;
	let streamCalls = 0;
	const deps: AcceptanceRunDeps = {
		appendNotice: async () => undefined,
		createTools: () => ({ tools: [], used: () => 1, counter: { executed: 1, attempts: 1 } }),
		openSession: async (name) => ({
			externalId: name,
			internalId: 1,
			conversation: {},
		}),
		configureSession: async () => undefined,
		streamSession: async function* () {
			streamCalls += 1;
			started = true;
			await gate;
			yield { type: "delta", text: "并发检查报告" };
		},
	};
	const first = runAcceptanceCheck({ parentId: "P-run-c", trigger: "manual", workRoot, deps });
	// 等首个进入流阶段（占位已加）
	for (let i = 0; i < 100 && !started; i += 1) {
		await new Promise((done) => setTimeout(done, 5));
	}
	assert.equal(isAcceptanceCheckRunning("P-run-c"), true);
	const second = await runAcceptanceCheck({ parentId: "P-run-c", trigger: "manual", workRoot, deps });
	assert.deepEqual(second, { ok: false, reason: "in_progress", conflict: true });
	release();
	const firstResult = await first;
	assert.equal(firstResult.ok, true);
	assert.equal(streamCalls, 1);
	assert.equal(isAcceptanceCheckRunning("P-run-c"), false);
});

test("失败：空输出 / 超时 / 模型不可用不写报告、事件只记 reason、清理占位后可重试", async () => {
	freshEventDb();
	const base = tempRoot("run-fail");
	const workRoot = path.join(base, "runs");
	const store = new Store(workRoot);
	makeParentWithChildren(store, "P-run-fail", "C-run-fail");
	makeParentWithChildren(store, "P-run-timeout", "C-run-timeout");
	makeParentWithChildren(store, "P-run-model", "C-run-model");
	store.close();

	const empty = await runAcceptanceCheck({
		parentId: "P-run-fail",
		trigger: "manual",
		workRoot,
		deps: fakeSessionDeps({ reportText: "   " }),
	});
	assert.deepEqual(empty, { ok: false, reason: "empty_output" });
	assert.equal(fs.existsSync(path.join(workRoot, "P-run-fail", ACCEPTANCE_FILE)), false);
	assert.equal(isAcceptanceCheckRunning("P-run-fail"), false);
	const failEvents = queryEvents({ scope: "ticket", scopeId: "P-run-fail", limit: 1000 }).events;
	const failed = failEvents.find((event) => event.data?.phase === "acceptance_failed");
	assert.ok(failed);
	assert.equal(failed!.data?.reason, "empty_output");
	assert.equal(failed!.data?.trigger, "manual");
	assert.deepEqual(Object.keys(failed!.data ?? {}).sort(), ["phase", "reason", "trigger"]);

	// 失败后可重试成功
	const retried = await runAcceptanceCheck({
		parentId: "P-run-fail",
		trigger: "manual",
		workRoot,
		deps: fakeSessionDeps({ reportText: "重试后的参考报告" }),
	});
	assert.equal(retried.ok, true);
	assert.equal(fs.existsSync(path.join(workRoot, "P-run-fail", ACCEPTANCE_FILE)), true);

	// 超时
	let aborted = false;
	const timeoutResult = await runAcceptanceCheck({
		parentId: "P-run-timeout",
		trigger: "auto",
		workRoot,
		deps: {
			timeoutMs: 30,
			appendNotice: async () => undefined,
			createTools: () => ({ tools: [], used: () => 0, counter: { executed: 0, attempts: 0 } }),
			openSession: async (name) => ({
				externalId: name,
				internalId: 2,
				conversation: {},
			}),
			configureSession: async () => undefined,
			abortSession: async () => {
				aborted = true;
			},
			streamSession: async function* ({ signal }) {
				await new Promise<void>((resolve) => {
					if (signal.aborted) resolve();
					else signal.addEventListener("abort", () => resolve(), { once: true });
				});
			},
		},
	});
	assert.deepEqual(timeoutResult, { ok: false, reason: "timeout" });
	assert.equal(aborted, true);
	assert.equal(fs.existsSync(path.join(workRoot, "P-run-timeout", ACCEPTANCE_FILE)), false);

	// 模型不可用
	const modelResult = await runAcceptanceCheck({
		parentId: "P-run-model",
		trigger: "manual",
		workRoot,
		deps: fakeSessionDeps({
			overrides: {
				openSession: async () => {
					throw new Error("LLM 未配置");
				},
			},
		}),
	});
	assert.deepEqual(modelResult, { ok: false, reason: "model_unavailable" });
});

// ---------------------------------------------------------------------------
// 自动触发钩子
// ---------------------------------------------------------------------------

test("自动钩子：maybeAuto 自己开 Store；开关关 / ORCHESTRATION_ENABLED=false 零调用", async () => {
	freshEventDb();
	const base = tempRoot("auto-direct");
	const workRoot = path.join(base, "runs");
	const store = new Store(workRoot);
	makeParentWithChildren(store, "P-auto-off", "C-auto-off");
	makeParentWithChildren(store, "P-auto-ok", "C-auto-ok");
	store.close();

	let calls = 0;
	const depsCounter: AcceptanceRunDeps = {
		...fakeSessionDeps(),
		streamSession: async function* () {
			calls += 1;
			yield { type: "delta", text: "自动检查报告" };
		},
	};

	await withEnv(
		{ ACCEPTANCE_INSPECTOR_ENABLED: "false", ORCHESTRATION_ENABLED: "true" },
		async () => {
			await maybeAutoAcceptanceCheck("P-auto-off", { workRoot, acceptanceDeps: depsCounter });
		},
	);
	assert.equal(calls, 0);
	assert.equal(fs.existsSync(path.join(workRoot, "P-auto-off", ACCEPTANCE_FILE)), false);

	await withEnv(
		{ ACCEPTANCE_INSPECTOR_ENABLED: "true", ORCHESTRATION_ENABLED: "false" },
		async () => {
			await maybeAutoAcceptanceCheck("P-auto-off", { workRoot, acceptanceDeps: depsCounter });
		},
	);
	assert.equal(calls, 0);

	// 开关开：自己开 Store（无已打开 handle），写 trigger=auto 报告
	await withEnv(
		{ ACCEPTANCE_INSPECTOR_ENABLED: "true", ORCHESTRATION_ENABLED: "true" },
		async () => {
			await maybeAutoAcceptanceCheck("P-auto-ok", { workRoot, acceptanceDeps: depsCounter });
		},
	);
	assert.equal(calls, 1);
	const saved = JSON.parse(fs.readFileSync(path.join(workRoot, "P-auto-ok", ACCEPTANCE_FILE), "utf8"));
	assert.equal(saved.trigger, "auto");
});

test("自动钩子：已有报告不重复调模型；runParentSummary 成功后触发一次 auto，失败不触发", async () => {
	freshEventDb();
	const base = tempRoot("auto-orch");
	const workRoot = path.join(base, "runs");
	const store = new Store(workRoot);
	makeParentWithChildren(store, "P-orch-ok", "C-orch-ok");
	makeParentWithChildren(store, "P-orch-fail", "C-orch-fail");
	makeParentWithChildren(store, "P-orch-existing", "C-orch-existing");
	writeAcceptanceReport(
		store,
		"P-orch-existing",
		{
			parentTicketId: "P-orch-existing",
			trigger: "manual",
			toolsUsed: 1,
			durationMs: 10,
			report: "已有报告",
		},
	);
	store.close();
	resetSummarizingForTest();

	let okCalls = 0;
	const okRuntime: OrchestrationRuntime = {
		workRoot,
		run: async (req) => ({ ticketId: String(req.resumeTicketId ?? ""), status: "done", line: "" }),
		acceptanceDeps: {
			appendNotice: async () => undefined,
			createTools: () => ({ tools: [], used: () => 1, counter: { executed: 1, attempts: 1 } }),
			openSession: async (name) => ({ externalId: name, internalId: 1, conversation: {} }),
			configureSession: async () => undefined,
			streamSession: async function* () {
				okCalls += 1;
				yield { type: "delta", text: "汇总后自动检查报告" };
			},
		},
	};
	await withEnv(
		{ ACCEPTANCE_INSPECTOR_ENABLED: "true", ORCHESTRATION_ENABLED: "true" },
		async () => {
			// 汇总成功 → .then 触发一次 auto
			onTicketTerminal("C-orch-ok", "done", okRuntime, true);
			const file = path.join(workRoot, "P-orch-ok", ACCEPTANCE_FILE);
			for (let i = 0; i < 200 && !fs.existsSync(file); i += 1) {
				await new Promise((done) => setTimeout(done, 10));
			}
			assert.equal(fs.existsSync(file), true);
			assert.equal(okCalls, 1);
			assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).trigger, "auto");

			// 汇总失败 → 不触发（.catch 收口）
			let failCalls = 0;
			const failRuntime: OrchestrationRuntime = {
				workRoot,
				run: async () => {
					throw new Error("summary exploded");
				},
				acceptanceDeps: {
					...okRuntime.acceptanceDeps,
					streamSession: async function* () {
						failCalls += 1;
						yield { type: "delta", text: "不该出现" };
					},
				},
			};
			resetSummarizingForTest();
			onTicketTerminal("C-orch-fail", "done", failRuntime, true);
			await new Promise((done) => setTimeout(done, 100));
			assert.equal(failCalls, 0);
			assert.equal(fs.existsSync(path.join(workRoot, "P-orch-fail", ACCEPTANCE_FILE)), false);
		},
	);

	// 已有报告：直接 existing，不调模型
	let existingCalls = 0;
	resetSummarizingForTest();
	await withEnv(
		{ ACCEPTANCE_INSPECTOR_ENABLED: "true", ORCHESTRATION_ENABLED: "true" },
		async () => {
			await maybeAutoAcceptanceCheck("P-orch-existing", {
				workRoot,
				acceptanceDeps: {
					appendNotice: async () => undefined,
					createTools: () => ({ tools: [], used: () => 0, counter: { executed: 0, attempts: 0 } }),
					openSession: async (name) => ({ externalId: name, internalId: 1, conversation: {} }),
					configureSession: async () => undefined,
					streamSession: async function* () {
						existingCalls += 1;
						yield { type: "delta", text: "不该出现" };
					},
				},
			});
		},
	);
	assert.equal(existingCalls, 0);
	const existingStore = new Store(workRoot);
	try {
		assert.equal(readAcceptanceReport(existingStore as any, "P-orch-existing")?.report, "已有报告");
	} finally {
		existingStore.close();
	}
});

test("隐藏会话名：task-inspect- 前缀 + 父票短 id；writeAcceptanceReport 原子写可读", () => {
	const name = acceptanceSessionName("12345678-aaaa-bbbb-cccc-1234567890ab");
	assert.ok(name.startsWith(`${ACCEPTANCE_SESSION_PREFIX}12345678-`));
	assert.ok(!name.includes("/"));

	const base = tempRoot("atomic");
	const store = new Store(path.join(base, "runs"));
	try {
		makeTicket(store, "P-atomic", { status: "done" });
		const record = writeAcceptanceReport(store as any, "P-atomic", {
			parentTicketId: "P-atomic",
			trigger: "manual",
			toolsUsed: 2,
			durationMs: 42,
			report: "参考报告",
		});
		assert.equal(record.version, 1);
		assert.equal(readAcceptanceReport(store as any, "P-atomic")?.report, "参考报告");
		// 坏 JSON 不抛，返回 null
		fs.writeFileSync(path.join(store.ticketDir("P-atomic"), ACCEPTANCE_FILE), "{bad", "utf8");
		assert.equal(readAcceptanceReport(store as any, "P-atomic"), null);
	} finally {
		store.close();
	}
});
