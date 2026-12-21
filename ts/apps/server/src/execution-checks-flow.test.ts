import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Store } from "@lifediary/chancellor/store";
import type { Ticket } from "@lifediary/chancellor/types";
import { failureStreak } from "@lifediary/core/failure-streak";
import {
	CHECK_FAILED_MARK,
	collectSummaryInputs,
	buildSummaryMessage,
	NO_EVIDENCE_MARK,
	onTicketTerminal,
	resetSummarizingForTest,
	type OrchestrationRuntime,
} from "./orchestrate.ts";
import {
	runTicketChecksAfterTerminal,
	type TicketCheckRunnerDeps,
} from "./execution-check-runner.ts";
import {
	listVerifications,
	listVerificationResults,
	saveSubjectChecks,
} from "./execution-checks-store.ts";
import { resetStorageDbForTest } from "./storage-tables.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lifediary-exec-flow-"));
let seq = 0;

function freshEnv(): void {
	resetStorageDbForTest();
	resetSummarizingForTest();
	process.env.LIFEDIARY_DB_MIGRATE = "1";
	process.env.EVENT_LOG = "1";
	process.env.LIFEDIARY_DB_PATH = path.join(root, `events-${++seq}.sqlite`);
	process.env.EXECUTION_CHECKS = "true";
	process.env.ORCHESTRATION_ENABLED = "true";
	process.env.CHANCELLOR_ENABLED = "true";
	process.env.TASK_CONTINUE_ENABLED = "true";
	delete process.env.EXECUTION_CHECK_REWORK_MAX;
}

after(() => {
	resetStorageDbForTest();
	fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeProject(tag: string, files: Record<string, string> = {}): string {
	const dir = path.join(root, `proj-${tag}-${seq}`);
	fs.mkdirSync(dir, { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		const full = path.join(dir, name);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content, "utf8");
	}
	return dir;
}

function makeTicket(store: Store, id: string, extra: Partial<Ticket> = {}): Ticket {
	const base: Ticket = {
		id,
		prompt: `任务 ${id}`,
		status: "done",
		created_at: "2026-12-20T00:00:00.000Z",
		updated_at: "2026-12-20T00:00:00.000Z",
		options: { dry: false, maxTasks: 1, workRoot: store.workRoot, domain: "worker" },
		employee: "host",
		...extra,
	};
	fs.mkdirSync(store.ticketDir(id), { recursive: true });
	fs.writeFileSync(path.join(store.ticketDir(id), "ticket.json"), JSON.stringify(base), "utf8");
	store.saveTicket(base);
	return base;
}

function runtimeOf(workRoot: string, requests: unknown[]): OrchestrationRuntime {
	return {
		workRoot,
		run: async (req) => {
			requests.push(req);
			return { ticketId: String(req.resumeTicketId ?? req.wakeTicketId ?? ""), status: "done", line: "" };
		},
		log: () => undefined,
	};
}

function depsOf(
	workRoot: string,
	requests: unknown[],
	extra: Partial<TicketCheckRunnerDeps> = {},
): TicketCheckRunnerDeps {
	return {
		runtime: runtimeOf(workRoot, requests),
		enabled: true,
		...extra,
	};
}

test("终态后检查：不阻塞/不改终态；父汇总等子票收口后才触发并带「检查 <key> 通过」", async () => {
	freshEnv();
	const projectDir = makeProject("pass", { "package.json": "{}" });
	const workRoot = path.join(root, `runs-pass-${seq}`);
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-pass", { status: "done" });
		const child = makeTicket(store, "C-pass", {
			status: "done",
			parentTicketId: "P-pass",
			groupId: "P-pass",
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				domain: "worker",
				project: { id: "p1", name: "demo", rootPath: projectDir },
			},
		});
		saveSubjectChecks("ticket", "C-pass", [
			{ check: { kind: "assert", key: "pkg", op: "path_exists", path: "package.json" } },
		]);
		const requests: unknown[] = [];
		const runtime = runtimeOf(workRoot, requests);
		// 终态钩子先到：检查尚未收口 → 暂不汇总。
		onTicketTerminal("C-pass", "done", runtime, true);
		await new Promise((r) => setImmediate(r));
		assert.equal(requests.length, 0, "检查未收口时不触发父汇总");

		await runTicketChecksAfterTerminal("C-pass", depsOf(workRoot, requests));
		const verifications = listVerifications("ticket", "C-pass");
		assert.equal(verifications.length, 1);
		assert.equal(verifications[0]!.status, "passed");
		assert.equal(verifications[0]!.trigger, "settle");
		const results = listVerificationResults(verifications[0]!.id);
		assert.equal(results[0]!.status, "passed");
		assert.equal(results[0]!.exitCode, null);
		assert.ok(results[0]!.summary.includes("status=passed"));
		// 票终态不被改写
		const fresh = JSON.parse(fs.readFileSync(path.join(store.ticketDir(child.id), "ticket.json"), "utf8"));
		assert.equal(fresh.status, "done");
		await new Promise((r) => setImmediate(r));
		assert.equal(requests.length, 1, "检查通过后触发父汇总");
		const answer = String((requests[0] as any).answer ?? "");
		assert.ok(answer.includes("检查 pkg 通过"), answer);
		assert.ok(!answer.includes(NO_EVIDENCE_MARK));
	} finally {
		store.close();
	}
});

test("失败返工：attempt1 排 continueDone（固定 feedback 无输出正文）→ attempt2 耗尽停 + 父汇总带 CHECK_FAILED_MARK + failureStreak 记一次", async () => {
	freshEnv();
	const projectDir = makeProject("fail", {});
	const workRoot = path.join(root, `runs-fail-${seq}`);
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-fail", { status: "done" });
		const child = makeTicket(store, "C-fail", {
			status: "done",
			parentTicketId: "P-fail",
			groupId: "P-fail",
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				domain: "domain-exec-fail",
				project: { id: "p2", name: "demo", rootPath: projectDir },
			},
		});
		saveSubjectChecks("ticket", "C-fail", [
			{ check: { kind: "assert", key: "missing", op: "path_exists", path: "missing.txt" } },
		]);
		const requests: unknown[] = [];
		const reworkCalls: Array<{ ticketId: string; feedback: string }> = [];
		const deps = depsOf(workRoot, requests, {
			rework: ({ ticketId, feedback }) => {
				reworkCalls.push({ ticketId, feedback });
				return { ok: true };
			},
			isCanceled: () => false,
		});
		const before = failureStreak().countOf("domain-exec-fail", "unresolved");

		onTicketTerminal("C-fail", "done", runtimeOf(workRoot, requests), true);
		await runTicketChecksAfterTerminal("C-fail", deps);
		assert.equal(reworkCalls.length, 1);
		assert.equal(reworkCalls[0]!.feedback.includes("missing=exit"), false);
		assert.ok(reworkCalls[0]!.feedback.includes("missing="));
		assert.ok(!reworkCalls[0]!.feedback.includes("SECRET"));
		let verifications = listVerifications("ticket", "C-fail");
		assert.equal(verifications.length, 1);
		assert.equal(verifications[0]!.status, "failed");
		assert.equal(verifications[0]!.reworkScheduled, true);
		assert.equal(verifications[0]!.stopReason, null);
		await new Promise((r) => setImmediate(r));
		assert.equal(requests.length, 0, "已排返工（待收口）时不汇总");

		// 返工轮终态回来 → attempt 2；返工上限 1 已用尽 → 停。
		const again = makeTicket(store, "C-fail", {
			status: "done",
			parentTicketId: "P-fail",
			groupId: "P-fail",
			options: child.options,
		});
		assert.equal(again.status, "done");
		await runTicketChecksAfterTerminal("C-fail", deps);
		assert.equal(reworkCalls.length, 1, "次数用尽不再返工");
		verifications = listVerifications("ticket", "C-fail");
		assert.equal(verifications.length, 2);
		assert.equal(verifications[1]!.trigger, "rework");
		assert.equal(verifications[1]!.status, "failed");
		assert.equal(verifications[1]!.reworkScheduled, false);
		assert.equal(verifications[1]!.stopReason, "max_attempts");
		assert.equal(failureStreak().countOf("domain-exec-fail", "unresolved"), before + 1);
		// 票终态仍是 done
		const fresh = JSON.parse(fs.readFileSync(path.join(store.ticketDir("C-fail"), "ticket.json"), "utf8"));
		assert.equal(fresh.status, "done");
		await new Promise((r) => setImmediate(r));
		assert.equal(requests.length, 1, "停后才触发父汇总");
		const answer = String((requests[0] as any).answer ?? "");
		assert.ok(answer.includes(CHECK_FAILED_MARK), answer);
		assert.ok(answer.includes("不得当作已完成"));
		assert.ok(!answer.includes("SECRET"));

		const inputs = collectSummaryInputs(store, "P-fail");
		assert.ok(inputs[0]!.evidence.includes(CHECK_FAILED_MARK));
		const message = buildSummaryMessage("P-fail", inputs);
		assert.ok(message.includes(CHECK_FAILED_MARK));
		assert.ok(message.includes("检查未通过"));
	} finally {
		store.close();
	}
});

test("返工条件：预算阻断 / TASK_CONTINUE_ENABLED 关 → 不返工落停；取消 → stop=canceled", async () => {
	freshEnv();
	const projectDir = makeProject("block", {});
	const workRoot = path.join(root, `runs-block-${seq}`);
	const store = new Store(workRoot);
	try {
		makeTicket(store, "T-budget", {
			status: "done",
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				domain: "d-budget",
				project: { id: "p3", name: "demo", rootPath: projectDir },
			},
		});
		const budgetTicket = JSON.parse(
			fs.readFileSync(path.join(store.ticketDir("T-budget"), "ticket.json"), "utf8"),
		) as Ticket;
		budgetTicket.budgetJson = {
			maxTokens: 10,
			maxMinutes: 30,
			maxToolCalls: 200,
			onExceed: "pause",
		};
		budgetTicket.spentJson = { tokens: 99, minutes: 0, toolCalls: 0 };
		fs.writeFileSync(
			path.join(store.ticketDir("T-budget"), "ticket.json"),
			JSON.stringify(budgetTicket),
			"utf8",
		);
		saveSubjectChecks("ticket", "T-budget", [
			{ check: { kind: "assert", key: "m", op: "path_exists", path: "missing" } },
		]);
		const calls: string[] = [];
		let reworked = 0;
		await runTicketChecksAfterTerminal(
			"T-budget",
			depsOf(workRoot, calls, {
				rework: () => {
					reworked += 1;
					return { ok: true };
				},
				isCanceled: () => false,
			}),
		);
		assert.equal(reworked, 0);
		assert.equal(listVerifications("ticket", "T-budget")[0]!.stopReason, "budget");

		// TASK_CONTINUE_ENABLED=false
		makeTicket(store, "T-nocont", {
			status: "done",
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				domain: "d-nocont",
				project: { id: "p3", name: "demo", rootPath: projectDir },
			},
		});
		saveSubjectChecks("ticket", "T-nocont", [
			{ check: { kind: "assert", key: "m", op: "path_exists", path: "missing" } },
		]);
		const env = { ...process.env, TASK_CONTINUE_ENABLED: "false", AGENT_FLAGS_PATH: path.join(root, "no-flags.json") };
		const prev = process.env.TASK_CONTINUE_ENABLED;
		const prevPath = process.env.AGENT_FLAGS_PATH;
		process.env.TASK_CONTINUE_ENABLED = "false";
		process.env.AGENT_FLAGS_PATH = path.join(root, "no-flags.json");
		try {
			await runTicketChecksAfterTerminal(
				"T-nocont",
				depsOf(workRoot, calls, {
					rework: () => {
						reworked += 1;
						return { ok: true };
					},
					isCanceled: () => false,
					env,
				}),
			);
		} finally {
			if (prev === undefined) delete process.env.TASK_CONTINUE_ENABLED;
			else process.env.TASK_CONTINUE_ENABLED = prev;
			if (prevPath === undefined) delete process.env.AGENT_FLAGS_PATH;
			else process.env.AGENT_FLAGS_PATH = prevPath;
		}
		assert.equal(reworked, 0);
		assert.equal(listVerifications("ticket", "T-nocont")[0]!.stopReason, "continue_disabled");

		// 取消
		makeTicket(store, "T-cancel", {
			status: "done",
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				domain: "d-cancel",
				project: { id: "p3", name: "demo", rootPath: projectDir },
			},
		});
		saveSubjectChecks("ticket", "T-cancel", [
			{ check: { kind: "assert", key: "m", op: "path_exists", path: "missing" } },
		]);
		await runTicketChecksAfterTerminal(
			"T-cancel",
			depsOf(workRoot, calls, {
				rework: () => {
					reworked += 1;
					return { ok: true };
				},
				isCanceled: () => true,
			}),
		);
		assert.equal(reworked, 0);
		assert.equal(listVerifications("ticket", "T-cancel")[0]!.stopReason, "canceled");
	} finally {
		store.close();
	}
});

test("汇总证据：JSON REPORT 契约块优先；无 JSON 回落旧中文正则；开关关旧抽取不变", () => {
	freshEnv();
	const workRoot = path.join(root, `runs-report-${seq}`);
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-json", { status: "done" });
		makeTicket(store, "C-json", { status: "done", parentTicketId: "P-json", groupId: "P-json" });
		fs.writeFileSync(
			path.join(store.ticketDir("C-json"), "REPORT.md"),
			'说明\n```json\n{"status":"ready","summary":"JSON 摘要","artifacts":["src/a.ts"]}\n```\n',
			"utf8",
		);
		const on = collectSummaryInputs(store, "P-json");
		assert.equal(on[0]!.summary, "JSON 摘要");
		assert.deepEqual(on[0]!.evidence, ["src/a.ts"]);

		makeTicket(store, "C-legacy", { status: "done", parentTicketId: "P-json", groupId: "P-json" });
		fs.writeFileSync(
			path.join(store.ticketDir("C-legacy"), "REPORT.md"),
			"结果：中文摘要\n证据：x.ts, y.ts",
			"utf8",
		);
		const fallback = collectSummaryInputs(store, "P-json").find((i) => i.ticketId === "C-legacy")!;
		assert.equal(fallback.summary, "中文摘要");
		assert.deepEqual(fallback.evidence, ["x.ts", "y.ts"]);

		// 开关关：只认旧中文正则（JSON REPORT 抽不到 → 无证据），逐字节旧行为
		process.env.EXECUTION_CHECKS = "false";
		const off = collectSummaryInputs(store, "P-json");
		const jsonOff = off.find((i) => i.ticketId === "C-json")!;
		assert.deepEqual(jsonOff.evidence, [NO_EVIDENCE_MARK]);
		assert.equal(jsonOff.summary, "(无摘要)");
		const legacyOff = off.find((i) => i.ticketId === "C-legacy")!;
		assert.deepEqual(legacyOff.evidence, ["x.ts", "y.ts"]);
	} finally {
		store.close();
	}
});

test("开关关：终态后检查不跑、不写新表", async () => {
	freshEnv();
	process.env.EXECUTION_CHECKS = "false";
	const projectDir = makeProject("off", { "package.json": "{}" });
	const workRoot = path.join(root, `runs-off-${seq}`);
	const store = new Store(workRoot);
	try {
		makeTicket(store, "T-off", {
			status: "done",
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				project: { id: "p4", name: "demo", rootPath: projectDir },
			},
		});
		// 即使库里有行，开关关也不读不跑（不新增验证）
		const requests: unknown[] = [];
		await runTicketChecksAfterTerminal("T-off", depsOf(workRoot, requests));
		assert.equal(listVerifications("ticket", "T-off").length, 0);
		assert.equal(requests.length, 0);
	} finally {
		store.close();
	}
});
