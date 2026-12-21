import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";
import type { Ticket } from "@lifediary/chancellor/types";
import type { ChancellorRequest } from "@lifediary/chancellor";
import { Store } from "@lifediary/chancellor/store";
import {
	cancelGroupAction,
	cancelTicketAction,
	continueTaskReplyAction,
	forwardWorkerMessageAction,
	groupCancellationOrder,
	groupTicketsOf,
	retryTicketAction,
} from "./delegation-actions.ts";
import {
	activeEscalationOf,
	onEscalationEvent,
	resetEscalationState,
	type EscalationRoutingDeps,
} from "./escalation.ts";
import type { DelegationRuntime } from "./delegation-delegation-kickoff.ts";
import { mountOrchestrationApi } from "./orchestration-api.ts";
import { deadLetterStore } from "./delegation-jobs.ts";
import { DelegationReceipts } from "./delegation-receipts.ts";
import { abortTicket, registerTicketAbort, setPoolControl } from "./worker-control.ts";

const root = mkdtempSync(join(tmpdir(), "lifediary-actions-"));
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.WORKER_STEER_ENABLED = "true";
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.ORCHESTRATION_ENABLED = "true";

after(() => {
	try {
		deadLetterStore().close();
	} catch {
		/* 没建过 / 已关 */
	}
	rmSync(root, { recursive: true, force: true });
});

function makeTicket(id: string, employee: Ticket["employee"]): Ticket {
	const now = new Date().toISOString();
	return {
		id,
		prompt: "测试任务",
		status: "dispatching",
		created_at: now,
		updated_at: now,
		employee,
		options: { dry: true, maxTasks: 8, workRoot: join(root, "runs") },
	};
}

function writeTicket(workRoot: string, ticket: Ticket): void {
	mkdirSync(join(workRoot, ticket.id), { recursive: true });
	writeFileSync(join(workRoot, ticket.id, "ticket.json"), JSON.stringify(ticket));
}

test("取消：中止注册过的票级控制器，并正常返回 canceled", () => {
	const workRoot = join(root, "runs-cancel");
	const ticket = makeTicket("T-cancel-1", "pool");
	writeTicket(workRoot, ticket);
	const receipts = new DelegationReceipts(join(root, "receipts-cancel.sqlite"));
	const controller = new AbortController();
	registerTicketAbort(ticket.id, controller);
	try {
		const result = cancelTicketAction(receipts, workRoot, ticket.id);
		assert.equal(result.status, 200);
		assert.deepEqual(result.body, { ok: true, status: "canceled" });
		assert.equal(controller.signal.aborted, true, "取消必须让这张单的 signal 中止");
		// 用过的控制器已摘除，同一票不会重复触发。
		assert.equal(abortTicket(ticket.id), false);
	} finally {
		receipts.close();
	}
});

test("取消：没有控制器（已结算 / 旧进程）也照常返回 canceled", () => {
	const workRoot = join(root, "runs-cancel-legacy");
	const ticket = makeTicket("T-cancel-2", "pool");
	writeTicket(workRoot, ticket);
	const receipts = new DelegationReceipts(join(root, "receipts-cancel-legacy.sqlite"));
	try {
		const result = cancelTicketAction(receipts, workRoot, ticket.id);
		assert.equal(result.status, 200);
		assert.deepEqual(result.body, { ok: true, status: "canceled" });
	} finally {
		receipts.close();
	}
});

test("插话：pool 票走池控制面 say", async () => {
	const workRoot = join(root, "runs-say-pool");
	const ticket = makeTicket("T-say-pool", "pool");
	writeTicket(workRoot, ticket);
	const calls: Array<{ ticketId: string; text: string; mode: string }> = [];
	setPoolControl({
		abort: async () => ({ ok: true }),
		say: async (ticketId, text, mode) => {
			calls.push({ ticketId, text, mode });
			return { ok: true };
		},
	});
	try {
		const result = await forwardWorkerMessageAction(
			workRoot,
			ticket.id,
			{ mode: "steer", text: "第 2 条换成 A" },
			null,
		);
		assert.equal(result.status, 202);
		assert.equal(result.body.ok, true);
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0], {
			ticketId: ticket.id,
			text: "[插话]\n第 2 条换成 A",
			mode: "steer",
		});
	} finally {
		setPoolControl(null);
	}
});

test("插话：pool 未接线时如实回 worker_not_running", async () => {
	const workRoot = join(root, "runs-say-pool-off");
	const ticket = makeTicket("T-say-pool-off", "pool");
	writeTicket(workRoot, ticket);
	setPoolControl(null);
	const result = await forwardWorkerMessageAction(
		workRoot,
		ticket.id,
		{ mode: "followUp", text: "下轮再说" },
		null,
	);
	assert.equal(result.status, 400);
	assert.equal(result.body.error, "worker_not_running");
	assert.match(String(result.body.message), /未接线/);
});

test("插话：外部 CLI 票说清没有注入口", async () => {
	const workRoot = join(root, "runs-say-cli");
	const ticket = makeTicket("T-say-cli", "claude-code");
	writeTicket(workRoot, ticket);
	const result = await forwardWorkerMessageAction(
		workRoot,
		ticket.id,
		{ mode: "steer", text: "插一句" },
		null,
	);
	assert.equal(result.status, 400);
	assert.equal(result.body.error, "worker_not_running");
	assert.equal(result.body.message, "外部 CLI 打手没有注入口");
});

/* ── 父子会话控制面（2026-12-12 二期 E）────────────────────── */

function groupTicket(
	id: string,
	options: {
		groupId: string;
		parentTicketId?: string;
		status?: Ticket["status"];
		createdAt?: string;
		profileName?: string;
	} = { groupId: "g-test" },
): Ticket {
	const ticket = makeTicket(id, "pool");
	const createdAt = options.createdAt ?? ticket.created_at;
	return {
		...ticket,
		status: options.status ?? "dispatching",
		created_at: createdAt,
		updated_at: createdAt,
		groupId: options.groupId,
		...(options.parentTicketId ? { parentTicketId: options.parentTicketId } : {}),
		...(options.profileName
			? {
					options: {
						...ticket.options,
						workerProfile: {
							name: options.profileName,
							description: "",
							persona: "",
							tools: [],
						},
					},
				}
			: {}),
	};
}

/** 按票面写 ticket.json + 索引（组查询读 sqlite，不能只写明文）。 */
function indexTickets(workRoot: string, tickets: Ticket[]): void {
	const store = new Store(workRoot);
	try {
		for (const ticket of tickets) store.saveTicket(ticket);
	} finally {
		store.close();
	}
}

test("组取消：同级组全停，按创建时间顺序逐张走既有取消", () => {
	const workRoot = join(root, "runs-group-siblings");
	const tickets = [
		groupTicket("G-A", { groupId: "g-siblings", createdAt: "2026-12-12T00:00:01.000Z" }),
		groupTicket("G-B", { groupId: "g-siblings", createdAt: "2026-12-12T00:00:02.000Z" }),
		groupTicket("G-C", { groupId: "g-siblings", createdAt: "2026-12-12T00:00:03.000Z" }),
	];
	indexTickets(workRoot, tickets);
	const receipts = new DelegationReceipts(join(root, "receipts-group-siblings.sqlite"));
	try {
		assert.deepEqual(
			groupTicketsOf(workRoot, "g-siblings").map((ticket) => ticket.id),
			["G-A", "G-B", "G-C"],
		);
		assert.deepEqual(groupCancellationOrder(workRoot, "g-siblings"), ["G-A", "G-B", "G-C"]);
		const result = cancelGroupAction(receipts, workRoot, "g-siblings");
		assert.equal(result.status, 200);
		assert.deepEqual(result.body.canceled, ["G-A", "G-B", "G-C"]);
		assert.deepEqual(result.body.failed, []);
		for (const id of ["G-A", "G-B", "G-C"]) {
			assert.equal(receipts.isCanceled(id), true, `${id} 必须进作废簿记`);
		}
	} finally {
		receipts.close();
	}
});

test("组取消：有父子票先子后父（后代在前，父在最后）", () => {
	const workRoot = join(root, "runs-group-parent");
	const tickets = [
		groupTicket("G-P", { groupId: "g-parent", createdAt: "2026-12-12T00:00:01.000Z" }),
		groupTicket("G-C1", {
			groupId: "g-parent",
			parentTicketId: "G-P",
			createdAt: "2026-12-12T00:00:02.000Z",
		}),
		groupTicket("G-C2", {
			groupId: "g-parent",
			parentTicketId: "G-P",
			createdAt: "2026-12-12T00:00:03.000Z",
		}),
	];
	indexTickets(workRoot, tickets);
	const receipts = new DelegationReceipts(join(root, "receipts-group-parent.sqlite"));
	const aborted: string[] = [];
	for (const id of ["G-P", "G-C1", "G-C2"]) {
		const controller = new AbortController();
		controller.signal.addEventListener("abort", () => aborted.push(id));
		registerTicketAbort(id, controller);
	}
	try {
		assert.deepEqual(groupCancellationOrder(workRoot, "g-parent"), ["G-C1", "G-C2", "G-P"]);
		const result = cancelGroupAction(receipts, workRoot, "g-parent");
		assert.equal(result.status, 200);
		assert.deepEqual(result.body.canceled, ["G-C1", "G-C2", "G-P"]);
		assert.deepEqual(aborted, ["G-C1", "G-C2", "G-P"]);
	} finally {
		receipts.close();
	}
});

test("组取消：单票取消不影响别组；已完成票不回滚、未知组 404、重复取消幂等", () => {
	const workRoot = join(root, "runs-group-mixed");
	indexTickets(workRoot, [
		groupTicket("M-A", { groupId: "g-a", createdAt: "2026-12-12T00:00:01.000Z" }),
		groupTicket("M-B", { groupId: "g-b", createdAt: "2026-12-12T00:00:02.000Z" }),
		groupTicket("M-DONE", {
			groupId: "g-mixed",
			status: "done",
			createdAt: "2026-12-12T00:00:03.000Z",
		}),
		groupTicket("M-RUN", { groupId: "g-mixed", createdAt: "2026-12-12T00:00:04.000Z" }),
	]);
	const receipts = new DelegationReceipts(join(root, "receipts-group-mixed.sqlite"));
	try {
		// 单票取消只停自己，别组不受影响。
		assert.equal(cancelTicketAction(receipts, workRoot, "M-A").status, 200);
		assert.equal(receipts.isCanceled("M-A"), true);
		assert.equal(receipts.isCanceled("M-B"), false);

		const first = cancelGroupAction(receipts, workRoot, "g-mixed");
		assert.equal(first.status, 200);
		assert.deepEqual(first.body.canceled, ["M-RUN"]);
		assert.deepEqual(first.body.alreadyTerminal, [{ ticketId: "M-DONE", status: "done" }]);

		const second = cancelGroupAction(receipts, workRoot, "g-mixed");
		assert.equal(second.status, 200);
		assert.deepEqual(second.body.canceled, []);
		assert.deepEqual(second.body.alreadyCanceled, ["M-RUN"]);

		const missing = cancelGroupAction(receipts, workRoot, "g-nobody");
		assert.equal(missing.status, 404);
		assert.equal(missing.body.error, "not_found");
	} finally {
		receipts.close();
	}
});

test("组取消端点：ORCH_CONTROL_PLANE=false → 404；编排总闸关 → 400 带说明", async () => {
	const workRoot = join(root, "runs-group-gate");
	indexTickets(workRoot, [groupTicket("G-GATE", { groupId: "g-gate" })]);
	const app = new Hono();
	mountOrchestrationApi(app);
	const previousRoot = process.env.CHANCELLOR_WORK_ROOT;
	const previousGate = process.env.ORCH_CONTROL_PLANE;
	const previousOrch = process.env.ORCHESTRATION_ENABLED;
	process.env.CHANCELLOR_WORK_ROOT = workRoot;
	try {
		process.env.ORCH_CONTROL_PLANE = "false";
		const off = await app.request("/api/v1/agent/orchestration/groups/g-gate/cancel", {
			method: "POST",
		});
		assert.equal(off.status, 404);

		process.env.ORCH_CONTROL_PLANE = "true";
		process.env.ORCHESTRATION_ENABLED = "false";
		const orchOff = await app.request(
			"/api/v1/agent/orchestration/groups/g-gate/cancel",
			{ method: "POST" },
		);
		assert.equal(orchOff.status, 400);
		const orchOffBody = (await orchOff.json()) as { error: string };
		assert.equal(orchOffBody.error, "orchestration_disabled");

		process.env.ORCHESTRATION_ENABLED = "true";
		const ok = await app.request("/api/v1/agent/orchestration/groups/g-gate/cancel", {
			method: "POST",
		});
		assert.equal(ok.status, 200);
		const body = (await ok.json()) as { canceled: string[] };
		assert.deepEqual(body.canceled, ["G-GATE"]);
	} finally {
		if (previousRoot === undefined) delete process.env.CHANCELLOR_WORK_ROOT;
		else process.env.CHANCELLOR_WORK_ROOT = previousRoot;
		if (previousGate === undefined) delete process.env.ORCH_CONTROL_PLANE;
		else process.env.ORCH_CONTROL_PLANE = previousGate;
		if (previousOrch === undefined) delete process.env.ORCHESTRATION_ENABLED;
		else process.env.ORCHESTRATION_ENABLED = previousOrch;
	}
});

test("组内单重试：新单沿用票面 groupId / dependsOn，不掉出组", () => {
	const workRoot = join(root, "runs-group-retry");
	indexTickets(workRoot, [
		groupTicket("R-DEP", { groupId: "g-retry", status: "done" }),
		groupTicket("R-OLD", {
			groupId: "g-retry",
			status: "failed",
			createdAt: "2026-12-12T00:00:02.000Z",
		}),
	]);
	const store = new Store(workRoot);
	const old = store.ticketsInGroup("g-retry").find((ticket) => ticket.id === "R-OLD");
	store.close();
	assert.ok(old);
	const withDeps: Ticket = {
		...old!,
		dependsOn: ["R-DEP"],
		originConversationId: "7",
		budgetJson: { maxTokens: 100, maxMinutes: 5, maxToolCalls: 10, onExceed: "pause" },
	};
	const index = new Store(workRoot);
	index.saveTicket(withDeps);
	index.close();

	const receipts = new DelegationReceipts(join(root, "receipts-group-retry.sqlite"));
	let seen: ChancellorRequest | undefined;
	const runtime: DelegationRuntime = {
		run: (request, options) => {
			seen = request;
			options.onEvent?.({ type: "ticket", ticketId: "R-NEW", message: "已受理" });
			return new Promise(() => undefined);
		},
		emit: () => undefined,
		report: () => undefined,
		autoReport: false,
	};
	try {
		const result = retryTicketAction(receipts, workRoot, "R-OLD", runtime);
		assert.equal(result.status, 200);
		assert.equal(result.body.ticketId, "R-NEW");
		assert.equal(seen?.groupId, "g-retry");
		assert.deepEqual(seen?.dependsOn, ["R-DEP"]);
		assert.equal(seen?.budgetJson?.maxTokens, 100);
	} finally {
		receipts.close();
	}
});

/* ── 任务线程答复工人提问（2026-12-12 P0）：答复后必须清活跃上报 ── */

/** 上报路由的最小 deps 替身：只记录唤醒 / 拒收回投，不碰真件。 */
function escalationDepsForTest(): {
	deps: EscalationRoutingDeps;
	calls: { wake: number; forward: string[] };
} {
	const calls = { wake: 0, forward: [] as string[] };
	const deps: EscalationRoutingDeps = {
		companionsEnabled: () => true,
		canonicalPartnerIdOfSession: () => "partner-1",
		partnerStatus: () => "active",
		partnerOf: (partnerId) => ({ id: partnerId, name: "信使甲", domain: "inbox" }),
		maxPerTask: () => 5,
		wakePartner: () => {
			calls.wake += 1;
		},
		continueTurn: () => undefined,
		createAsk: () => ({ ok: true, callId: "call-escalation-1" }),
		forwardToWorker: (_ticketId, text) => {
			calls.forward.push(text);
			return Promise.resolve({ ok: true });
		},
		resumeWorker: () => Promise.resolve({ ok: true }),
		writeAgentMessage: () => Promise.resolve(true),
		log: () => undefined,
	};
	return { deps, calls };
}

function escalationEventFor(ticketId: string, escalationId: string, question: string) {
	return {
		type: "escalation" as const,
		ticketId,
		domain: "frontend",
		escalationId,
		question,
		context: "两种都可行",
		options: ["A", "B"],
		urgency: "normal" as const,
	};
}

test("任务线程答复工人提问：续跑接住后清活跃上报，report 照常唤醒、新提问不被拒", async () => {
	resetEscalationState();
	const workRoot = join(root, "runs-reply-question");
	const ticket: Ticket = { ...makeTicket("T-reply-question", "pool"), status: "needs_you" };
	writeTicket(workRoot, ticket);

	const { deps, calls } = escalationDepsForTest();
	// 工人先提一个问：活跃上报登记。
	onEscalationEvent(
		escalationEventFor(ticket.id, "esc-1", "目录结构选 A 还是 B？"),
		42,
		deps,
	);
	assert.ok(activeEscalationOf(ticket.id), "前提：先有活跃上报");

	const reported: unknown[] = [];
	const runtime: DelegationRuntime = {
		run: (_request, options) => {
			// 续跑的同步段先发单号：startDelegation 据此判定"接住了"，不走 fellBack。
			options.onEvent?.({ type: "ticket", ticketId: ticket.id, message: "续跑已受理" });
			return Promise.resolve({
				ticketId: ticket.id,
				status: "done",
				line: "✓ 1/1 过。完成。",
				tasks: [],
			});
		},
		emit: () => undefined,
		report: (_conversationId, report) => {
			reported.push(report);
		},
		// 与 defaultRetryRuntime 同一条判定：settle 的 questionPending 就看它。
		hasActiveEscalation: (id) => activeEscalationOf(id) !== null,
		autoReport: true,
	};

	const result = await continueTaskReplyAction(workRoot, ticket.id, "用 A。", runtime);
	assert.equal(result.status, 202);
	assert.equal(
		activeEscalationOf(ticket.id),
		null,
		"答复送达且续跑接住后，这张单的活跃上报必须清掉",
	);

	// settle 在微任务里跑：让汇报 / 唤醒路径落地。
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(
		reported.length,
		1,
		"questionPending 已清，report 不再被吞掉，正常唤醒/写回",
	);

	// 新的提问不被拒：还能进代答轮，没有「已有一条上报在等答复」的回投。
	onEscalationEvent(escalationEventFor(ticket.id, "esc-2", "再问一个？"), 42, deps);
	assert.equal(calls.wake, 2, "第二次提问照常唤醒代答轮");
	assert.equal(calls.forward.length, 0, "没有被当成重复上报拒掉");
});

test("取消级联：后代真正作废（cancelTicket）且未终态子票置 aborted", () => {
	const workRoot = join(root, "runs-cascade");
	const prevOrch = process.env.ORCHESTRATION_ENABLED;
	process.env.ORCHESTRATION_ENABLED = "true";
	const parent = makeTicket("T-cascade-P", "pool");
	const child = {
		...makeTicket("T-cascade-C", "pool"),
		parentTicketId: parent.id,
		groupId: "g-cascade",
		status: "received" as const,
		dependsOn: [parent.id],
		blockedReason: "deps",
	};
	const grandchild = {
		...makeTicket("T-cascade-G", "pool"),
		parentTicketId: child.id,
		groupId: "g-cascade",
		status: "dispatching" as const,
	};
	writeTicket(workRoot, parent);
	writeTicket(workRoot, child);
	writeTicket(workRoot, grandchild);
	// childrenOf 走 sqlite 索引，把三张票也写进 Store 索引。
	const seed = new Store(workRoot);
	seed.saveTicket(parent);
	seed.saveTicket(child);
	seed.saveTicket(grandchild);
	seed.close();
	const receipts = new DelegationReceipts(join(root, "receipts-cascade.sqlite"));
	const controller = new AbortController();
	registerTicketAbort(child.id, controller);
	try {
		const result = cancelTicketAction(receipts, workRoot, parent.id);
		assert.equal(result.status, 200);
		assert.equal(receipts.isCanceled(parent.id), true);
		assert.equal(receipts.isCanceled(child.id), true, "子票必须落作废位");
		assert.equal(receipts.isCanceled(grandchild.id), true, "孙票也必须落作废位");
		assert.equal(controller.signal.aborted, true);
		const childOnDisk = JSON.parse(
			readFileSync(join(workRoot, child.id, "ticket.json"), "utf8"),
		) as Ticket;
		const grandOnDisk = JSON.parse(
			readFileSync(join(workRoot, grandchild.id, "ticket.json"), "utf8"),
		) as Ticket;
		assert.equal(childOnDisk.status, "aborted");
		assert.equal(childOnDisk.blockedReason, undefined);
		assert.equal(grandOnDisk.status, "aborted");
	} finally {
		if (prevOrch === undefined) delete process.env.ORCHESTRATION_ENABLED;
		else process.env.ORCHESTRATION_ENABLED = prevOrch;
		receipts.close();
	}
});
