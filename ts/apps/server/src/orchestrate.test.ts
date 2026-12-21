import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Store } from "@lifediary/chancellor/store";
import type { Ticket } from "@lifediary/chancellor/types";
import {
	buildOrchestrationView,
	buildSummaryMessage,
	cancellationOrder,
	checkBudget,
	collectSummaryInputs,
	cycleIfCreate,
	decideAdmission,
	defaultBudget,
	depsSatisfied,
	findDependencyCycle,
	gateSnapshot,
	nextQueued,
	NO_EVIDENCE_MARK,
	onTicketTerminal,
	parseBudget,
	parseSpent,
	prepareApprovalAggregate,
	readyBlockedTickets,
	resetSummarizingForTest,
	resetWakingForTest,
	shouldSummarize,
	wakeRequest,
	type OrchestrationRuntime,
} from "./orchestrate.ts";
import { queryEvents } from "./event-log.ts";
import { resetStorageDbForTest } from "./storage-tables.ts";
import { stopLossDeduper } from "@lifediary/core/stop-loss";
import type { ChancellorRequest } from "@lifediary/chancellor/types";

/** 每份测试独立临时 runs/，不碰 live 库。 */
function tempRoot(): string {
	return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "orch-test-")), "runs");
}

function makeTicket(
	store: Store,
	id: string,
	extra: Partial<Ticket> = {},
): Ticket {
	const base: Ticket = {
		id,
		prompt: `任务 ${id}`,
		status: "received",
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
		options: { dry: false, maxTasks: 1, workRoot: store.workRoot },
		employee: "pool",
		...extra,
	};
	fs.mkdirSync(store.ticketDir(id), { recursive: true });
	fs.writeFileSync(path.join(store.ticketDir(id), "ticket.json"), JSON.stringify(base), "utf8");
	store.saveTicket(base);
	return base;
}

test("O1：环检测——A→B→A 被拒绝；DAG 不报环", () => {
	assert.ok(findDependencyCycle(new Map([["A", ["B"]], ["B", ["A"]]])));
	assert.equal(findDependencyCycle(new Map([["A", []], ["B", ["A"]], ["C", ["A", "B"]]])), null);
});

test("O1：建票前环检测——新票依赖现有票且反向形成环时拒绝", () => {
	const a = { id: "A", dependsOn: ["NEW"] } as Ticket;
	const cycle = cycleIfCreate([a], "NEW", ["A"]);
	assert.ok(cycle);
	assert.deepEqual(cycle, ["A", "NEW", "A"]);
	assert.equal(cycleIfCreate([a], "NEW", []), null);
});

test("O1：B 依赖 A——A 完成前 B 不动，依赖释放后 B 进入就绪", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		const a = makeTicket(store, "A", { groupId: "g1", status: "done" });
		const b = makeTicket(store, "B", { groupId: "g1", dependsOn: ["A"], blockedReason: "deps" });
		assert.equal(depsSatisfied(b, [a, b]), true);
		// A 还没 done 时 B 不就绪。
		const pending = { ...a, status: "dispatching" as const };
		assert.equal(depsSatisfied(b, [pending, b]), false);
		assert.equal(readyBlockedTickets(store, "g1").some((t) => t.id === "B"), true);
	} finally {
		store.close();
	}
});

test("O1：终态钩子唤醒依赖兄弟票（A done → B 被 wake）", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "A", { groupId: "g2", status: "done" });
		makeTicket(store, "B", { groupId: "g2", dependsOn: ["A"], blockedReason: "deps" });
		const woken: string[] = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				woken.push(String(req.wakeTicketId));
				return { ticketId: String(req.wakeTicketId), status: "done", line: "" };
			},
			log: () => undefined,
		};
		onTicketTerminal("A", "done", runtime, true);
		assert.deepEqual(woken, ["B"]);
	} finally {
		store.close();
	}
});

test("O1：cancelled 的单不触发依赖释放；开关关闭时什么都不做", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "A", { groupId: "g3", status: "aborted" });
		makeTicket(store, "B", { groupId: "g3", dependsOn: ["A"], blockedReason: "deps" });
		const woken: string[] = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				woken.push(String(req.wakeTicketId));
				return { ticketId: "", status: "done", line: "" };
			},
		};
		onTicketTerminal("A", "aborted", runtime, true);
		assert.deepEqual(woken, []);
		onTicketTerminal("A", "done", runtime, false);
		assert.deepEqual(woken, []);
	} finally {
		store.close();
	}
});

test("O1：父汇总幂等——第二次 shouldSummarize 返回 false", () => {
	// 用 EVENT_LOG=1 + 临时库隔离 event_log；shouldSummarize 写 summarized 事件去重。
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "orch-events-"));
	const dbPath = path.join(root, "events.sqlite");
	process.env.LIFEDIARY_DB_MIGRATE = "1";
	process.env.EVENT_LOG = "1";
	process.env.LIFEDIARY_DB_PATH = dbPath;
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P", { status: "done" });
		makeTicket(store, "C1", { parentTicketId: "P", status: "done" });
		const seen = new Set<string>();
		const already = (id: string) => seen.has(id);
		// 第一次：写 summarized 事件（通过 emitEvent），返回 true。
		assert.equal(shouldSummarize(store, "P", already), true);
		seen.add("P");
		assert.equal(shouldSummarize(store, "P", already), false);
	} finally {
		store.close();
	}
});

test("O2：默认预算 + env 覆盖 + 坏数据容错 + 超限动作", () => {
	const b = defaultBudget();
	assert.equal(b.maxTokens, 200_000);
	assert.equal(b.maxMinutes, 30);
	assert.equal(b.maxToolCalls, 200);
	assert.equal(b.onExceed, "pause");
	assert.deepEqual(parseBudget("not json"), null);
	assert.deepEqual(parseSpent("bad"), { tokens: 0, minutes: 0, toolCalls: 0 });
	assert.equal(checkBudget(b, { tokens: 300_000, minutes: 1, toolCalls: 1 }), "pause");
	assert.equal(checkBudget({ ...b, onExceed: "degrade" }, { tokens: 300_000, minutes: 1, toolCalls: 1 }), "degrade");
	assert.equal(checkBudget({ ...b, onExceed: "escalate" }, { tokens: 1, minutes: 31, toolCalls: 1 }), "escalate");
	assert.equal(checkBudget(b, { tokens: 1, minutes: 1, toolCalls: 1 }), "none");
});

test("O2：双闸——超票数排队不失败，FIFO 出队", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		// 默认 maxTickets=3；放一个已跑的票，第二张就绪票就该排队。
		makeTicket(store, "run-1", { groupId: "gate", status: "dispatching" });
		makeTicket(store, "ready-2", { groupId: "gate", status: "received" });
		// 两张非终态票，第二张应排队（running < 3 已满足？当前 2 个在跑，<3 放行）。
		// 再加到 3 个在跑，第四张才排队。
		makeTicket(store, "run-2", { groupId: "gate", status: "dispatching" });
		makeTicket(store, "run-3", { groupId: "gate", status: "dispatching" });
		makeTicket(store, "queued-1", { groupId: "gate", status: "received", blockedReason: "queue", created_at: "2026-12-07T00:00:00Z" });
		makeTicket(store, "queued-2", { groupId: "gate", status: "received", blockedReason: "queue", created_at: "2026-12-07T00:01:00Z" });
		assert.equal(decideAdmission(store, "gate", "queued-1"), "queue");
		assert.equal(nextQueued(store, "gate")?.id, "queued-1");
		const snap = gateSnapshot(store, "gate");
		assert.equal(snap.maxTickets, 3);
		assert.equal(snap.queued, 2);
	} finally {
		store.close();
	}
});

test("O2：进程闸真生效——maxProcesses 比 maxTickets 严时取严者", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	const prev = process.env.ORCH_MAX_PROCESSES;
	try {
		process.env.ORCH_MAX_PROCESSES = "1";
		makeTicket(store, "run-1", { groupId: "gate2", status: "dispatching" });
		makeTicket(store, "ready-2", { groupId: "gate2", status: "received" });
		// maxTickets 默认 3 但 maxProcesses=1：已在跑 1 张，第二张必须排队。
		assert.equal(decideAdmission(store, "gate2", "ready-2"), "queue");
		const snap = gateSnapshot(store, "gate2");
		assert.equal(snap.maxTickets, 3);
		assert.equal(snap.maxProcesses, 1);
	} finally {
		if (prev === undefined) delete process.env.ORCH_MAX_PROCESSES;
		else process.env.ORCH_MAX_PROCESSES = prev;
		store.close();
	}
});

test("O3：级联取消顺序——后代在前、父在后", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P", { status: "dispatching" });
		makeTicket(store, "C1", { parentTicketId: "P", status: "dispatching" });
		makeTicket(store, "G1", { parentTicketId: "C1", status: "dispatching" });
		const order = cancellationOrder(store, "P");
		assert.equal(order[order.length - 1], "P");
		assert.ok(order.indexOf("G1") < order.indexOf("C1"));
		assert.ok(order.indexOf("C1") < order.indexOf("P"));
	} finally {
		store.close();
	}
});

test("O3：审批聚合按 group 分组（只准备数据，逐条落库语义不动）", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P", { groupId: "grp-a", status: "done" });
		makeTicket(store, "C1", { groupId: "grp-a", parentTicketId: "P", status: "dispatching" });
		makeTicket(store, "C2", { groupId: "grp-a", parentTicketId: "P", status: "dispatching" });
		const agg = prepareApprovalAggregate(store, "grp-a", (id) => (id === "C1" ? 2 : 0));
		assert.equal(agg.groupId, "grp-a");
		assert.deepEqual(agg.tickets.map((t) => t.pending), [0, 2, 0]);
	} finally {
		store.close();
	}
});

test("O4：观察面板数据——票树/预算/最后动作/三数/回放入口；关掉时空态", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P", {
			groupId: "g4",
			status: "dispatching",
			budgetJson: { maxTokens: 100, maxMinutes: 5, maxToolCalls: 10, onExceed: "pause" },
			spentJson: { tokens: 20, minutes: 1, toolCalls: 2 },
			lastAction: "正在查证",
		});
		makeTicket(store, "B", {
			groupId: "g4",
			parentTicketId: "P",
			status: "received",
			dependsOn: ["A"],
			blockedReason: "deps",
		});
		const view = buildOrchestrationView(store, "g4", true);
		assert.equal(view.enabled, true);
		assert.equal(view.nodes.length, 2);
		assert.equal(view.nodes[0]!.budget?.maxTokens, 100);
		assert.equal(view.nodes[0]!.spent.tokens, 20);
		assert.equal(view.nodes[0]!.lastAction, "正在查证");
		assert.deepEqual(view.nodes[1]!.dependsOn, ["A"]);
		assert.deepEqual(view.replay.ids.sort(), ["B", "P"]);
		const off = buildOrchestrationView(store, "g4", false);
		assert.equal(off.enabled, false);
		assert.deepEqual(off.nodes, []);
	} finally {
		store.close();
	}
});

test("O4：二期 E 字段——profileName / childrenCount / employee / canceled 纯增量", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P", {
			groupId: "g-e",
			employee: "pool",
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				workerProfile: {
					name: "reviewer",
					description: "审查",
					persona: "",
					tools: [],
				},
			},
		});
		makeTicket(store, "C", { groupId: "g-e", parentTicketId: "P" });
		const view = buildOrchestrationView(store, "g-e", true, new Set(["C"]));
		const parent = view.nodes.find((node) => node.ticketId === "P");
		const child = view.nodes.find((node) => node.ticketId === "C");
		assert.equal(parent?.profileName, "reviewer");
		assert.equal(parent?.employee, "pool");
		assert.equal(parent?.childrenCount, 1);
		assert.equal(child?.childrenCount, 0);
		assert.equal(child?.canceled, true);
		assert.equal(parent?.canceled, undefined);
	} finally {
		store.close();
	}
});

test("观察收口：带 group 用并集口径（组列 ∪ 递归子票 ∪ 票号=group 父票）", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "G-P", { groupId: "batch-1", status: "dispatching" });
		makeTicket(store, "G-C", { parentTicketId: "G-P", status: "dispatching" });
		makeTicket(store, "G-GC", { parentTicketId: "G-C", status: "received" });
		makeTicket(store, "G-OTHER", { groupId: "batch-2", status: "dispatching" });

		const byBatch = buildOrchestrationView(store, "batch-1", true);
		assert.deepEqual(byBatch.nodes.map((n) => n.ticketId).sort(), ["G-C", "G-GC", "G-P"]);

		const byParent = buildOrchestrationView(store, "G-P", true);
		assert.deepEqual(byParent.nodes.map((n) => n.ticketId).sort(), ["G-C", "G-GC", "G-P"]);

		const agg = prepareApprovalAggregate(store, "G-P", () => 1);
		assert.deepEqual(agg.tickets.map((t) => t.ticketId).sort(), ["G-C", "G-GC", "G-P"]);
	} finally {
		store.close();
	}
});

test("观察收口：不带 group 走最近模式，过滤无痕迹票并补父票", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "plain", { created_at: "2026-12-20T05:00:00.000Z" });
		makeTicket(store, "parent", { created_at: "2026-12-20T00:00:00.000Z" });
		makeTicket(store, "child", {
			created_at: "2026-12-20T04:00:00.000Z",
			parentTicketId: "parent",
			status: "dispatching",
		});
		const view = buildOrchestrationView(store, "", true);
		assert.equal(view.enabled, true);
		assert.equal(view.groupId, "");
		assert.deepEqual(view.nodes.map((n) => n.ticketId), ["child", "parent"]);

		const agg = prepareApprovalAggregate(store, "", (id) => (id === "child" ? 2 : 0));
		assert.equal(agg.groupId, "");
		assert.deepEqual(agg.tickets, [
			{ ticketId: "child", pending: 2 },
			{ ticketId: "parent", pending: 0 },
		]);
	} finally {
		store.close();
	}
});

test("O2：wake 请求复用原票号（不另建执行器）", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		const t = makeTicket(store, "X", { status: "received", blockedReason: "deps" });
		const req = wakeRequest(t, workRoot);
		assert.equal(req.wakeTicketId, "X");
		assert.equal(req.workRoot, workRoot);
	} finally {
		store.close();
	}
});

// ---------------------------------------------------------------------------
// 父票汇总轮（E 批缺口补齐）
// ---------------------------------------------------------------------------

/** 汇总测试：独立 event_log 库 + 清进程内占位，避免跨用例串扰。 */
function summaryTestEnv(tag: string): void {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `orch-summary-${tag}-`));
	resetStorageDbForTest();
	process.env.LIFEDIARY_DB_MIGRATE = "1";
	process.env.EVENT_LOG = "1";
	process.env.LIFEDIARY_DB_PATH = path.join(root, "events.sqlite");
	resetSummarizingForTest();
}

/** 让 fire-and-forget 的 .then/.catch 跑完。 */
function flush(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/** 构造一张已终态子票，带可选的 REPORT.md 证据。 */
function makeChild(
	store: Store,
	id: string,
	parentId: string,
	extra: Partial<Ticket> = {},
	report?: string,
): void {
	makeTicket(store, id, { groupId: `sum-g-${parentId}`, parentTicketId: parentId, status: "done", ...extra });
	if (report !== undefined) {
		fs.writeFileSync(path.join(store.ticketDir(id), "REPORT.md"), report, "utf8");
	}
}

test("汇总轮：3 个子票全部 done → 触发一次汇总（resume 父票 + continueDone + 带证据的汇总消息）", async () => {
	summaryTestEnv("all-done");
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-summary-1", { status: "done" });
		makeChild(store, "C1", "P-summary-1", {}, "结果：完成接口改造\n证据：src/a.ts, src/b.ts");
		makeChild(store, "C2", "P-summary-1", {}, "结果：跑通测试\n证据：pnpm test");
		makeChild(store, "C3", "P-summary-1", {}, "结果：更新文档\n证据：docs/x.md");
		const requests: ChancellorRequest[] = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				requests.push(req);
				return { ticketId: String(req.resumeTicketId), status: "done", line: "" };
			},
		};
		onTicketTerminal("C3", "done", runtime, true);
		await flush();
		assert.equal(requests.length, 1);
		const req = requests[0]!;
		assert.equal(req.resumeTicketId, "P-summary-1");
		assert.equal(req.continueDone, true);
		assert.ok(req.answer?.includes("编排汇总"));
		assert.ok(req.answer?.includes("src/a.ts"));
		assert.ok(req.answer?.includes("pnpm test"));
		assert.ok(!req.answer?.includes(NO_EVIDENCE_MARK));
	} finally {
		store.close();
	}
});

test("汇总轮：再有一次终态事件 → 不重复汇总（幂等）", async () => {
	summaryTestEnv("idempotent");
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-summary-2", { status: "done" });
		makeChild(store, "C1", "P-summary-2", {}, "结果：A\n证据：a.ts");
		makeChild(store, "C2", "P-summary-2", {}, "结果：B\n证据：b.ts");
		makeChild(store, "C3", "P-summary-2", {}, "结果：C\n证据：c.ts");
		let calls = 0;
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async () => {
				calls += 1;
				return { ticketId: "P-summary-2", status: "done", line: "" };
			},
		};
		onTicketTerminal("C3", "done", runtime, true);
		await flush();
		assert.equal(calls, 1);
		// 又来一次终态（同一个子票重放）→ 不应再触发。
		onTicketTerminal("C1", "done", runtime, true);
		await flush();
		assert.equal(calls, 1);
	} finally {
		store.close();
	}
});

test("汇总轮：子票无证据 → 汇总消息标「无证据（不得当作已证实结论）」", async () => {
	summaryTestEnv("no-evidence");
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-summary-3", { status: "done" });
		makeChild(store, "C1", "P-summary-3", {}, "结果：有证据\n证据：x.ts");
		// C2 没有 REPORT.md，也没有 evidence 字段。
		makeChild(store, "C2", "P-summary-3");
		const inputs = collectSummaryInputs(store, "P-summary-3");
		const c2 = inputs.find((i) => i.ticketId === "C2");
		assert.deepEqual(c2?.evidence, [NO_EVIDENCE_MARK]);
		const message = buildSummaryMessage("P-summary-3", inputs);
		assert.ok(message.includes(NO_EVIDENCE_MARK));
		assert.ok(message.includes("不得当作已证实事实"));

		const requests: ChancellorRequest[] = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				requests.push(req);
				return { ticketId: "P-summary-3", status: "done", line: "" };
			},
		};
		onTicketTerminal("C2", "done", runtime, true);
		await flush();
		assert.equal(requests.length, 1);
		assert.ok(requests[0]!.answer?.includes(NO_EVIDENCE_MARK));
	} finally {
		store.close();
	}
});

test("汇总轮：enabled=false（ORCHESTRATION_ENABLED 关）→ 完全不触发", async () => {
	summaryTestEnv("disabled");
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-summary-4", { status: "done" });
		makeChild(store, "C1", "P-summary-4", {}, "结果：A\n证据：a.ts");
		makeChild(store, "C2", "P-summary-4", {}, "结果：B\n证据：b.ts");
		let calls = 0;
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async () => {
				calls += 1;
				return { ticketId: "", status: "done", line: "" };
			},
		};
		onTicketTerminal("C2", "done", runtime, false);
		await flush();
		assert.equal(calls, 0);
		// 没有任何 summarized 事件（连标记都没写）。
		const events = queryEvents({ scope: "ticket", scopeId: "P-summary-4", limit: 1000 });
		assert.equal(
			events.events.some((e) => (e.data as Record<string, unknown> | null)?.phase === "summarized"),
			false,
		);
	} finally {
		store.close();
	}
});

test("汇总轮：汇总执行失败 → 不抛、不影响结算（写 error 事件，只记枚举不记正文）", async () => {
	summaryTestEnv("failed");
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-summary-5", { status: "done" });
		makeChild(store, "C1", "P-summary-5", {}, "结果：敏感正文不要落库\n证据：SECRET_KEY=abc");
		const warnings: string[] = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async () => {
				throw new Error("executor exploded");
			},
			log: (line) => warnings.push(line),
		};
		// 不抛：钩子内部 fire-and-forget 捕获。
		assert.doesNotThrow(() => onTicketTerminal("C1", "done", runtime, true));
		await flush();
		assert.ok(warnings.some((w) => w.includes("汇总轮失败")));
		const events = queryEvents({ scope: "ticket", scopeId: "P-summary-5", limit: 1000 });
		const err = events.events.find((e) => e.kind === "error");
		assert.ok(err);
		assert.equal((err.data as Record<string, unknown>)?.phase, "summary_failed");
		// 正文（摘要 / 证据）不得进事件 data。
		const raw = JSON.stringify(err.data);
		assert.ok(!raw.includes("SECRET_KEY"));
		assert.ok(!raw.includes("敏感正文"));
	} finally {
		store.close();
	}
});


// ---------------------------------------------------------------------------
// 2026-12-20 阶段 2 缺陷批：P4 双闸 / P5 预算止损 / P6 取消级联
// ---------------------------------------------------------------------------

test("P4：双闸 running 计入带 dependsOn 的在跑票（唤醒后仍带依赖字段）", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	const prev = process.env.ORCH_MAX_PROCESSES;
	try {
		process.env.ORCH_MAX_PROCESSES = "1";
		makeTicket(store, "P4-run-1", {
			groupId: "gate-dep",
			status: "dispatching",
			dependsOn: ["root"],
		});
		makeTicket(store, "P4-ready-2", {
			groupId: "gate-dep",
			status: "received",
			blockedReason: "queue",
		});
		assert.equal(decideAdmission(store, "gate-dep", "P4-ready-2"), "queue");
		const snap = gateSnapshot(store, "gate-dep");
		assert.equal(snap.running, 1);
	} finally {
		if (prev === undefined) delete process.env.ORCH_MAX_PROCESSES;
		else process.env.ORCH_MAX_PROCESSES = prev;
		store.close();
	}
});

test("P4：同批就绪兄弟票按双闸排队，nextQueued FIFO 出队", () => {
	resetWakingForTest();
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	const prev = process.env.ORCH_MAX_PROCESSES;
	try {
		process.env.ORCH_MAX_PROCESSES = "1";
		makeTicket(store, "P4-P", { groupId: "gate-batch", status: "done", created_at: "2026-12-20T00:00:00Z" });
		makeTicket(store, "P4-B", {
			groupId: "gate-batch",
			status: "received",
			dependsOn: ["P4-P"],
			blockedReason: "deps",
			created_at: "2026-12-20T00:01:00Z",
		});
		makeTicket(store, "P4-C", {
			groupId: "gate-batch",
			status: "received",
			dependsOn: ["P4-P"],
			blockedReason: "deps",
			created_at: "2026-12-20T00:02:00Z",
		});
		makeTicket(store, "P4-D", {
			groupId: "gate-batch",
			status: "received",
			dependsOn: ["P4-P"],
			blockedReason: "deps",
			created_at: "2026-12-20T00:03:00Z",
		});
		const woken: string[] = [];
		const pending = new Promise<{ ticketId: string; status: string; line: string }>(() => undefined);
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				woken.push(String(req.wakeTicketId));
				return pending;
			},
			log: () => undefined,
		};
		onTicketTerminal("P4-P", "done", runtime, true);
		assert.deepEqual(woken, ["P4-B"], "并发上限 1 时只放行第一张");
		const afterFirst = new Store(workRoot);
		try {
			assert.equal(readTicketOf(afterFirst, "P4-C")?.blockedReason, "queue");
			assert.equal(readTicketOf(afterFirst, "P4-D")?.blockedReason, "queue");
			const snap = gateSnapshot(afterFirst, "gate-batch");
			assert.equal(snap.running, 1);
			assert.equal(snap.queued, 2);
			assert.equal(nextQueued(afterFirst, "gate-batch")?.id, "P4-C");
		} finally {
			afterFirst.close();
		}

		// 模拟 B 跑完（wakeTicket 已清阻塞标记并落 done）→ 队列头 C 出队，D 仍排队。
		resetWakingForTest();
		const b = readTicketOf(store, "P4-B")!;
		delete b.blockedReason;
		store.setTicketStatus(b, "done");
		const woken2: string[] = [];
		const pending2 = new Promise<{ ticketId: string; status: string; line: string }>(() => undefined);
		const runtime2: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				woken2.push(String(req.wakeTicketId));
				return pending2;
			},
			log: () => undefined,
		};
		onTicketTerminal("P4-B", "done", runtime2, true);
		assert.deepEqual(woken2, ["P4-C"], "FIFO 出队最早排队的 C");
		assert.equal(readTicketOf(store, "P4-D")?.blockedReason, "queue");
	} finally {
		resetWakingForTest();
		if (prev === undefined) delete process.env.ORCH_MAX_PROCESSES;
		else process.env.ORCH_MAX_PROCESSES = prev;
		store.close();
	}
});

function readTicketOf(store: Store, id: string): Ticket | null {
	try {
		return JSON.parse(fs.readFileSync(path.join(store.ticketDir(id), "ticket.json"), "utf8")) as Ticket;
	} catch {
		return null;
	}
}

test("P5：超预算 pause 置预算标记且不调度新票，并通知宿主", () => {
	summaryTestEnv("budget-pause");
	resetWakingForTest();
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P5-PAUSE-A", {
			groupId: "budget-pause",
			status: "done",
			budgetJson: { maxTokens: 10, maxMinutes: 30, maxToolCalls: 200, onExceed: "pause" },
			spentJson: { tokens: 20, minutes: 1, toolCalls: 1 },
		});
		makeTicket(store, "P5-PAUSE-B", {
			groupId: "budget-pause",
			status: "received",
			dependsOn: ["P5-PAUSE-A"],
			blockedReason: "deps",
		});
		const woken: string[] = [];
		const notices: string[] = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				woken.push(String(req.wakeTicketId));
				return { ticketId: String(req.wakeTicketId), status: "done", line: "" };
			},
			notifyBudget: (_ticket, action) => notices.push(action),
		};
		onTicketTerminal("P5-PAUSE-A", "done", runtime, true);
		assert.deepEqual(woken, [], "pause 不调度新票");
		assert.deepEqual(notices, ["pause"]);
		assert.equal(readTicketOf(store, "P5-PAUSE-A")?.blockedReason, "budget");
		assert.equal(readTicketOf(store, "P5-PAUSE-B")?.blockedReason, "deps");
		const events = queryEvents({ scope: "ticket", scopeId: "P5-PAUSE-A", limit: 100 });
		const budgetEvent = events.events.find(
			(e) => e.kind === "state" && (e.data as Record<string, unknown> | null)?.phase === "budget",
		);
		assert.ok(budgetEvent);
		assert.equal((budgetEvent?.data as Record<string, unknown>)?.action, "pause");
	} finally {
		resetWakingForTest();
		store.close();
	}
});

test("P5：超预算 degrade 跳过父汇总、依赖仍释放；escalate 上报不阻断", async () => {
	summaryTestEnv("budget-degrade");
	resetWakingForTest();
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P5-DEG-P", { status: "done" });
		makeTicket(store, "P5-DEG-C1", {
			groupId: "budget-deg",
			parentTicketId: "P5-DEG-P",
			status: "done",
			budgetJson: { maxTokens: 10, maxMinutes: 30, maxToolCalls: 200, onExceed: "degrade" },
			spentJson: { tokens: 99, minutes: 1, toolCalls: 1 },
		});
		makeTicket(store, "P5-DEG-C2", {
			groupId: "budget-deg",
			parentTicketId: "P5-DEG-P",
			status: "done",
		});
		makeTicket(store, "P5-DEG-D", {
			groupId: "budget-deg",
			status: "received",
			dependsOn: ["P5-DEG-C1"],
			blockedReason: "deps",
		});
		const woken: string[] = [];
		const requests: ChancellorRequest[] = [];
		const notices: string[] = [];
		const pending = new Promise<{ ticketId: string; status: string; line: string }>(() => undefined);
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				if (req.resumeTicketId) requests.push(req);
				if (req.wakeTicketId) woken.push(req.wakeTicketId);
				return pending;
			},
			notifyBudget: (_ticket, action) => notices.push(action),
		};
		onTicketTerminal("P5-DEG-C1", "done", runtime, true);
		assert.deepEqual(woken, ["P5-DEG-D"], "degrade 仍释放依赖");
		assert.equal(requests.length, 0, "degrade 跳过父票汇总轮");
		assert.deepEqual(notices, ["degrade"]);
		assert.equal(readTicketOf(store, "P5-DEG-C1")?.blockedReason, "budget_degraded");

		// escalate：不阻断调度，通知上报
		makeTicket(store, "P5-ESC-A", {
			groupId: "budget-esc",
			status: "done",
			budgetJson: { maxTokens: 10, maxMinutes: 30, maxToolCalls: 200, onExceed: "escalate" },
			spentJson: { tokens: 99, minutes: 1, toolCalls: 1 },
		});
		const escNotices: string[] = [];
		const escRuntime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => ({ ticketId: String(req.wakeTicketId ?? ""), status: "done", line: "" }),
			notifyBudget: (_ticket, action) => escNotices.push(action),
		};
		onTicketTerminal("P5-ESC-A", "done", escRuntime, true);
		assert.deepEqual(escNotices, ["escalate"]);
		assert.equal(readTicketOf(store, "P5-ESC-A")?.blockedReason, undefined);
	} finally {
		resetWakingForTest();
		store.close();
	}
});

test("P6：failed 票让依赖它的兄弟明确 failed（递归，不永久阻塞）", () => {
	resetWakingForTest();
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P6-FAIL-A", { groupId: "dep-fail", status: "failed" });
		makeTicket(store, "P6-FAIL-B", {
			groupId: "dep-fail",
			status: "received",
			dependsOn: ["P6-FAIL-A"],
			blockedReason: "deps",
		});
		makeTicket(store, "P6-FAIL-C", {
			groupId: "dep-fail",
			status: "received",
			dependsOn: ["P6-FAIL-B"],
			blockedReason: "deps",
		});
		const woken: string[] = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				woken.push(String(req.wakeTicketId));
				return { ticketId: String(req.wakeTicketId), status: "done", line: "" };
			},
		};
		onTicketTerminal("P6-FAIL-A", "failed", runtime, true);
		assert.deepEqual(woken, [], "失败不唤醒");
		const b = readTicketOf(store, "P6-FAIL-B");
		const c = readTicketOf(store, "P6-FAIL-C");
		assert.equal(b?.status, "failed");
		assert.equal(b?.blockedReason, undefined);
		assert.match(String(b?.error), /依赖未完成：P6-FAIL-A/);
		assert.equal(c?.status, "failed");
		assert.match(String(c?.error), /依赖未完成：P6-FAIL-B/);
	} finally {
		resetWakingForTest();
		store.close();
	}
});

test("P6：canceled 子票也触发父汇总（父票能收齐）", async () => {
	summaryTestEnv("cancel-summary");
	resetWakingForTest();
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P6-SUM-P", { status: "done" });
		makeTicket(store, "P6-SUM-C1", {
			groupId: "cancel-sum",
			parentTicketId: "P6-SUM-P",
			status: "aborted",
		});
		makeTicket(store, "P6-SUM-C2", {
			groupId: "cancel-sum",
			parentTicketId: "P6-SUM-P",
			status: "done",
		});
		const requests: ChancellorRequest[] = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				requests.push(req);
				return { ticketId: String(req.resumeTicketId ?? ""), status: "done", line: "" };
			},
		};
		onTicketTerminal("P6-SUM-C1", "canceled", runtime, true);
		await flush();
		assert.equal(requests.length, 1);
		assert.equal(requests[0]?.resumeTicketId, "P6-SUM-P");
	} finally {
		resetWakingForTest();
		store.close();
	}
});


// ── 阶段 4.4：票预算组级去重 / escalate 每票一次 / STOP_LOSS 回滚 ──

test("P5-4.4：同组两张票先后超同一预算 pause → 只发一次事件/通知，第二张不写组标记", () => {
	summaryTestEnv("budget-group-dedupe");
	resetWakingForTest();
	stopLossDeduper.reset();
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		const budgetJson = { maxTokens: 10, maxMinutes: 30, maxToolCalls: 200, onExceed: "pause" as const };
		const spentJson = { tokens: 99, minutes: 1, toolCalls: 1 };
		makeTicket(store, "P5G-A", { groupId: "group-pause-dedupe", status: "done", budgetJson, spentJson });
		makeTicket(store, "P5G-B", { groupId: "group-pause-dedupe", status: "done", budgetJson, spentJson });
		const notices: Array<{ action: string; groupEffect?: boolean }> = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => ({ ticketId: String(req.wakeTicketId ?? ""), status: "done", line: "" }),
			notifyBudget: (_ticket, action, _budget, _spent, groupEffect) =>
				notices.push({ action, groupEffect }),
		};
		onTicketTerminal("P5G-A", "done", runtime, true);
		onTicketTerminal("P5G-B", "done", runtime, true);
		assert.deepEqual(notices, [{ action: "pause", groupEffect: true }], "同组只报一次");
		assert.equal(readTicketOf(store, "P5G-A")?.blockedReason, "budget");
		assert.equal(readTicketOf(store, "P5G-B")?.blockedReason, undefined, "第二张不再写组标记");
		const eventsA = queryEvents({ scope: "ticket", scopeId: "P5G-A", limit: 100 }).events.filter(
			(e) => (e.data as Record<string, unknown> | null)?.phase === "budget",
		);
		const eventsB = queryEvents({ scope: "ticket", scopeId: "P5G-B", limit: 100 }).events.filter(
			(e) => (e.data as Record<string, unknown> | null)?.phase === "budget",
		);
		assert.equal(eventsA.length, 1);
		assert.equal(eventsB.length, 0);
		assert.equal(stopLossDeduper.shouldReport("ticket-group:group-pause-dedupe:budget:pause"), false);
	} finally {
		stopLossDeduper.reset();
		resetWakingForTest();
		store.close();
	}
});

test("P5-4.4：同组 degrade 只报一次且父汇总仍跳过；escalate 每票一次并带组效果文案", () => {
	summaryTestEnv("budget-group-escalate");
	resetWakingForTest();
	stopLossDeduper.reset();
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		const budgetDeg = { maxTokens: 10, maxMinutes: 30, maxToolCalls: 200, onExceed: "degrade" as const };
		const spent = { tokens: 99, minutes: 1, toolCalls: 1 };
		makeTicket(store, "P5D-P", { status: "done" });
		makeTicket(store, "P5D-A", {
			groupId: "group-deg-dedupe",
			parentTicketId: "P5D-P",
			status: "done",
			budgetJson: budgetDeg,
			spentJson: spent,
		});
		makeTicket(store, "P5D-B", {
			groupId: "group-deg-dedupe",
			parentTicketId: "P5D-P",
			status: "done",
			budgetJson: budgetDeg,
			spentJson: spent,
		});
		const requests: ChancellorRequest[] = [];
		const degNotices: string[] = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => {
				requests.push(req);
				return { ticketId: String(req.resumeTicketId ?? ""), status: "done", line: "" };
			},
			notifyBudget: (_ticket, action) => degNotices.push(action),
		};
		onTicketTerminal("P5D-A", "done", runtime, true);
		onTicketTerminal("P5D-B", "done", runtime, true);
		assert.deepEqual(degNotices, ["degrade"]);
		assert.equal(readTicketOf(store, "P5D-A")?.blockedReason, "budget_degraded");
		assert.equal(readTicketOf(store, "P5D-B")?.blockedReason, undefined);
		assert.equal(requests.length, 0, "父汇总已跳过");

		const budgetEsc = { maxTokens: 10, maxMinutes: 30, maxToolCalls: 200, onExceed: "escalate" as const };
		makeTicket(store, "P5E-A", {
			groupId: "group-esc-dedupe",
			status: "done",
			budgetJson: budgetEsc,
			spentJson: spent,
		});
		const escNotices: Array<{ action: string; groupEffect?: boolean }> = [];
		const escRuntime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => ({ ticketId: String(req.wakeTicketId ?? ""), status: "done", line: "" }),
			notifyBudget: (_ticket, action, _budget, _spent, groupEffect) =>
				escNotices.push({ action, groupEffect }),
		};
		onTicketTerminal("P5E-A", "done", escRuntime, true);
		onTicketTerminal("P5E-A", "done", escRuntime, true);
		assert.deepEqual(escNotices, [{ action: "escalate", groupEffect: true }], "同票只报一次");
		assert.equal(readTicketOf(store, "P5E-A")?.blockedReason, undefined);
		assert.equal(
			stopLossDeduper.shouldReport("ticket:P5E-A:escalate"),
			false,
			"escalate 去重键已占",
		);
	} finally {
		stopLossDeduper.reset();
		resetWakingForTest();
		store.close();
	}
});

test("P5-4.4：STOP_LOSS=false 回到旧行为（仅单票 alreadyMarked，同组第二张仍上报）", () => {
	summaryTestEnv("budget-stop-loss-off");
	resetWakingForTest();
	stopLossDeduper.reset();
	const previous = process.env.STOP_LOSS;
	process.env.STOP_LOSS = "false";
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		const budgetJson = { maxTokens: 10, maxMinutes: 30, maxToolCalls: 200, onExceed: "pause" as const };
		const spentJson = { tokens: 99, minutes: 1, toolCalls: 1 };
		makeTicket(store, "P5O-A", { groupId: "group-off-dedupe", status: "done", budgetJson, spentJson });
		makeTicket(store, "P5O-B", { groupId: "group-off-dedupe", status: "done", budgetJson, spentJson });
		const notices: Array<{ action: string; groupEffect?: boolean }> = [];
		const runtime: OrchestrationRuntime = {
			workRoot,
			run: async (req) => ({ ticketId: String(req.wakeTicketId ?? ""), status: "done", line: "" }),
			notifyBudget: (_ticket, action, _budget, _spent, groupEffect) =>
				notices.push({ action, groupEffect }),
		};
		onTicketTerminal("P5O-A", "done", runtime, true);
		onTicketTerminal("P5O-B", "done", runtime, true);
		assert.deepEqual(notices, [
			{ action: "pause", groupEffect: false },
			{ action: "pause", groupEffect: false },
		]);
		assert.equal(readTicketOf(store, "P5O-A")?.blockedReason, "budget");
		assert.equal(readTicketOf(store, "P5O-B")?.blockedReason, "budget");
	} finally {
		if (previous === undefined) delete process.env.STOP_LOSS;
		else process.env.STOP_LOSS = previous;
		stopLossDeduper.reset();
		resetWakingForTest();
		store.close();
	}
});
