import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runChancellor } from "@lifediary/chancellor";
import { dispatchTask, taskDirName } from "@lifediary/chancellor/dispatch";
import { classifyRun } from "@lifediary/chancellor/stage";
import type { Employee, EmployeeTask } from "@lifediary/chancellor/employee/index";
import type {
	ChancellorEvent,
	ChancellorRequest,
	PlannedTask,
	Ticket,
	WorkerProfileSnapshot,
} from "@lifediary/chancellor/types";

import { planProfilePermission, startDelegation } from "./delegation-start-delegation.ts";
import { ticketWorkerOf } from "./executor-config.ts";

/**
 * 命名工人模板 · 派单链路（2026-12-11 子智能体建设 一期 A/B）。
 *
 * 只验服务端这一跳：delegate 解析出的快照随**新单**交给 chancellor、续跑不带；
 * 外部 CLI 的工具子集映射到权限档，池 / host 不动 permission。
 */

const snapshot: WorkerProfileSnapshot = {
	name: "reviewer",
	description: "只读审查",
	persona: "你是只读审查员。",
	tools: ["read", "reply"],
};

function runtime(seen: (request: ChancellorRequest) => void) {
	return {
		run: async (
			request: ChancellorRequest,
			options: { onEvent?: (event: ChancellorEvent) => void; signal?: AbortSignal },
		) => {
			seen(request);
			options.onEvent?.({ type: "ticket", ticketId: "T-1", message: "已受理" });
			return { ticketId: "T-1", status: "done" as const, line: "好了", tasks: [] };
		},
		emit: () => undefined,
		autoReport: false,
	};
}

test("新单：workerProfile 快照原样交给 chancellor", async () => {
	let seen: ChancellorRequest | undefined;
	startDelegation(
		{
			conversationId: 7,
			domain: "",
			requirement: "审查 X",
			workerProfile: snapshot,
		},
		runtime((request) => {
			seen = request;
		}),
	);
	assert.deepEqual(seen?.workerProfile, snapshot);
});

test("续跑：不带 workerProfile（沿用原单票面快照，不重新解析 profile）", async () => {
	let seen: ChancellorRequest | undefined;
	startDelegation(
		{
			conversationId: 7,
			domain: "",
			requirement: "按这个改",
			resumeTicketId: "t-old",
			// 即便上层误传，startDelegation 也不把它交给续跑请求。
			workerProfile: snapshot,
		},
		runtime((request) => {
			seen = request;
		}),
	);
	assert.equal(seen?.resumeTicketId, "t-old");
	assert.equal("workerProfile" in (seen ?? {}), false);
});

test("外部 CLI：只读工具子集映射成 read 权限档", async () => {
	let seen: ChancellorRequest | undefined;
	startDelegation(
		{
			conversationId: 7,
			domain: "",
			requirement: "审查 X",
			executor: { employee: "claude-code", profile: {} },
			workerProfile: snapshot,
		},
		runtime((request) => {
			seen = request;
		}),
	);
	assert.equal(seen?.employeeProfile?.permission, "read");
});

test("pool / host：profile 的 permission 不写进执行器参数（只对 CLI 生效）", async () => {	let seen: ChancellorRequest | undefined;
	startDelegation(
		{
			conversationId: 7,
			domain: "",
			requirement: "审查 X",
			executor: { employee: "pool", profile: {} },
			workerProfile: { ...snapshot, permission: "full" },
		},
		runtime((request) => {
			seen = request;
		}),
	);
	assert.equal(seen?.employeeProfile?.permission, undefined);
});

test("模型 / 档位：新单落进 employeeProfile 与「派给谁」快照；续跑不带（2026-12-12 一期 C）", async () => {
	let seen: ChancellorRequest | undefined;
	startDelegation(
		{
			conversationId: 7,
			domain: "",
			requirement: "审查 X",
			executor: {
				employee: "pool",
				profile: {
					model: "m1",
					providerId: "p1",
					modelRoute: { baseUrl: "https://p1.example/v1", keyEnv: "P1_KEY" },
					reasoning: "high",
				},
			},
			workerProfile: { ...snapshot, model: "m1", providerId: "p1", reasoning: "high" },
		},
		runtime((request) => {
			seen = request;
		}),
	);
	assert.equal(seen?.employeeProfile?.model, "m1");
	assert.equal(seen?.employeeProfile?.providerId, "p1");
	assert.equal(seen?.employeeProfile?.reasoning, "high");
	assert.deepEqual(seen?.employeeProfile?.modelRoute, {
		baseUrl: "https://p1.example/v1",
		keyEnv: "P1_KEY",
	});
	assert.equal(seen?.worker?.profileName, "reviewer");
	assert.equal(seen?.worker?.reasoning, "high");

	let resumed: ChancellorRequest | undefined;
	startDelegation(
		{
			conversationId: 7,
			domain: "",
			requirement: "继续",
			resumeTicketId: "t-old",
			executor: { employee: "pool", profile: { reasoning: "max" } },
			workerProfile: { ...snapshot, reasoning: "max" },
		},
		runtime((request) => {
			resumed = request;
		}),
	);
	assert.equal("worker" in (resumed ?? {}), false, "续跑不谎报当前模型 / 档位");
	assert.equal("workerProfile" in (resumed ?? {}), false);
});

test("票面快照：chancellor 把 workerProfile 落进 ticket.options", async () => {
	const root = mkdtempSync(join(tmpdir(), "worker-profile-snapshot-"));
	try {
		await runChancellor({
			requirement: "审查项目结构",
			domain: "frontend",
			dry: true,
			workRoot: root,
			employee: "pool",
			workerProfile: snapshot,
		});
		const dir = readdirSync(root).find((name) => name.startsWith("t-"));
		assert.ok(dir, "chancellor 没建单");
		const ticket = JSON.parse(readFileSync(join(root, dir, "ticket.json"), "utf8")) as Ticket;
		assert.deepEqual(ticket.options.workerProfile, snapshot);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test("不传 profile：ticket.options 不落 workerProfile（旧 shape）", async () => {
	const root = mkdtempSync(join(tmpdir(), "worker-profile-absent-"));
	try {
		await runChancellor({
			requirement: "看下项目结构",
			domain: "frontend",
			dry: true,
			workRoot: root,
			employee: "pool",
		});
		const dir = readdirSync(root).find((name) => name.startsWith("t-"));
		assert.ok(dir, "chancellor 没建单");
		const ticket = JSON.parse(readFileSync(join(root, dir, "ticket.json"), "utf8")) as Ticket;
		assert.equal("workerProfile" in ticket.options, false);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

// ── 只读 profile 的结算兜底（2026-12-12）────────────────────────────

const readOnlyProfile: WorkerProfileSnapshot = {
	name: "reviewer",
	description: "只读审查",
	persona: "你是只读审查员。",
	tools: ["read", "reply"],
};

const plannedTask: PlannedTask = {
	title: "审查",
	slug: "review",
	instruction: "审查并给结论",
	done_when: "有结论",
	dependsOn: [],
	writes: [],
};

function ticketFor(root: string, profile?: WorkerProfileSnapshot): Ticket {
	return {
		id: "t-test",
		prompt: "审查并给结论",
		status: "dispatching",
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
		options: {
			dry: false,
			maxTasks: 1,
			workRoot: root,
			...(profile ? { workerProfile: profile } : {}),
		},
		employee: "pool",
	};
}

function reportMessage(body: string): Record<string, unknown> {
	return {
		messageId: "m-report",
		threadId: "t-test",
		from: { kind: "worker", id: "t-test", name: "工人" },
		to: { kind: "chief", id: "chief", name: "总管" },
		messageKind: "report",
		body,
		status: "delivered",
		createdAt: new Date().toISOString(),
	};
}

function fakeEmployee(
	onRun: (task: EmployeeTask) => { reportRaw: string | null },
): Employee {
	return {
		kind: "pool",
		capabilities: { artifacts: "taskDir", canWriteFiles: true },
		run: async (task) => {
			const result = onRun(task);
			return {
				processOk: true,
				exitCode: 0,
				timedOut: false,
				aborted: false,
				reportRaw: result.reportRaw,
				stderrTail: "",
			};
		},
	};
}

test("只读 profile：没有 REPORT.md 时用最后一条 reply(report) 结算", async () => {
	const root = mkdtempSync(join(tmpdir(), "profile-report-msg-"));
	try {
		const body = JSON.stringify({
			status: "ready",
			summary: "审查完了，只有一处小问题",
			artifacts: ["review.md"],
		});
		const run = await dispatchTask(
			ticketFor(root, readOnlyProfile),
			plannedTask,
			1,
			root,
			undefined,
			[],
			{
				employeeKind: "pool",
				employeeFactory: () =>
					fakeEmployee((task) => {
						task.onAgentMessage?.(reportMessage(body));
						return { reportRaw: null };
					}),
			},
		);
		assert.equal(run.reportExists, true);
		assert.equal(run.reportError, null);
		assert.equal(run.report?.status, "ready");
		assert.equal(run.report?.summary, "审查完了，只有一处小问题");
		assert.deepEqual(run.report?.artifacts, ["review.md"]);
		// 走与 REPORT.md 完全相同的 stage 判定：ready → 可交验收，不是 report_missing。
		assert.equal(classifyRun(run), "ready");
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test("有 REPORT.md 时文件优先：同票的 reply(report) 不覆盖文件", async () => {
	const root = mkdtempSync(join(tmpdir(), "profile-report-file-"));
	try {
		const taskDir = join(root, taskDirName(1, plannedTask.slug));
		mkdirSync(taskDir, { recursive: true });
		const fileRaw = [
			"## 结论",
			"",
			"```json",
			JSON.stringify({ status: "ready", summary: "文件里的结论", artifacts: [] }),
			"```",
			"",
		].join("\n");
		writeFileSync(join(taskDir, "REPORT.md"), fileRaw, "utf8");
		const run = await dispatchTask(
			ticketFor(root, { ...readOnlyProfile, tools: ["read", "write", "reply"] }),
			plannedTask,
			1,
			root,
			undefined,
			[],
			{
				employeeKind: "pool",
				employeeFactory: () =>
					fakeEmployee((task) => {
						task.onAgentMessage?.(
							reportMessage(
								JSON.stringify({ status: "blocked", summary: "消息里的结论", artifacts: [] }),
							),
						);
						return { reportRaw: fileRaw };
					}),
			},
		);
		assert.equal(run.reportExists, true);
		assert.equal(run.report?.status, "ready");
		assert.equal(run.report?.summary, "文件里的结论");
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test("文件与消息都没有：仍按 REPORT.md 缺失失败", async () => {
	const root = mkdtempSync(join(tmpdir(), "profile-report-none-"));
	try {
		const run = await dispatchTask(
			ticketFor(root, readOnlyProfile),
			plannedTask,
			1,
			root,
			undefined,
			[],
			{
				employeeKind: "pool",
				employeeFactory: () => fakeEmployee(() => ({ reportRaw: null })),
			},
		);
		assert.equal(run.reportExists, false);
		assert.equal(run.report, null);
		assert.match(run.reportError ?? "", /REPORT\.md 缺失/);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test("无 profile 的旧单：只有 reply(report) 也仍按缺失失败（行为不变）", async () => {
	const root = mkdtempSync(join(tmpdir(), "profile-report-legacy-"));
	try {
		const run = await dispatchTask(
			ticketFor(root),
			plannedTask,
			1,
			root,
			undefined,
			[],
			{
				employeeKind: "pool",
				employeeFactory: () =>
					fakeEmployee((task) => {
						task.onAgentMessage?.(
							reportMessage(JSON.stringify({ status: "ready", summary: "消息里的结论", artifacts: [] })),
						);
						return { reportRaw: null };
					}),
			},
		);
		assert.equal(run.reportExists, false);
		assert.match(run.reportError ?? "", /REPORT\.md 缺失/);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

test("report 消息里没有 status / JSON：不猜，仍按缺失失败", async () => {
	const root = mkdtempSync(join(tmpdir(), "profile-report-bad-"));
	try {
		const run = await dispatchTask(
			ticketFor(root, readOnlyProfile),
			plannedTask,
			1,
			root,
			undefined,
			[],
			{
				employeeKind: "pool",
				employeeFactory: () =>
					fakeEmployee((task) => {
						task.onAgentMessage?.(reportMessage("我审完了，看起来还行。"));
						return { reportRaw: null };
					}),
			},
		);
		assert.equal(run.reportExists, false);
		assert.match(run.reportError ?? "", /REPORT\.md 缺失/);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
});

/* ── 2026-12-12 三运行时对齐：工具 / 权限收窄表达不了就明确拒绝 ───────────── */

const FULL_TOOLS = ["read", "write", "edit", "bash", "write_plan", "escalate", "reply"];

test("ACP：profile 表达工具 / 权限收窄 → profile_not_supported（不再只记日志）", () => {
	const narrowed = planProfilePermission({ profile: snapshot, kind: "qwen" });
	assert.equal(narrowed.ok, false);
	assert.equal(narrowed.code, "profile_not_supported");
	assert.match(narrowed.message ?? "", /ACP/);
	assert.match(narrowed.message ?? "", /工具白名单/);

	const permissionOnly = planProfilePermission({
		profile: { ...snapshot, tools: FULL_TOOLS, permission: "read" },
		kind: "kimi",
	});
	assert.equal(permissionOnly.ok, false);
	assert.equal(permissionOnly.code, "profile_not_supported");

	// 全开且没写 permission = 没有收窄意图：不拒，照旧按执行器自己的审批跑。
	const plain = planProfilePermission({
		profile: { ...snapshot, tools: FULL_TOOLS },
		kind: "minimax",
	});
	assert.deepEqual(plain, { ok: true });
});

test("外部 CLI 没有对应权限档：permission_not_supported（Copilot 没有只读档）", () => {
	const verdict = planProfilePermission({ profile: snapshot, kind: "copilot" });
	assert.equal(verdict.ok, false);
	assert.equal(verdict.code, "permission_not_supported");
	assert.match(verdict.message ?? "", /只读/);
	assert.match(verdict.message ?? "", /可改 \/ 全权/);
});

test("权限只减不加：显式档与 profile 推导档、执行器设置档取更窄", () => {
	// 显式 full 不能把 profile 的只读反向放开。
	const explicitFull = planProfilePermission({
		profile: snapshot,
		kind: "claude-code",
		explicitPermission: "full",
	});
	assert.equal(explicitFull.ok, true);
	assert.equal(explicitFull.permission, "read");

	// 执行器设置 read 时，显式 full 也收窄到 read（三层取最窄）。
	const capped = planProfilePermission({
		profile: { ...snapshot, tools: FULL_TOOLS },
		kind: "claude-code",
		executorPermission: "read",
		explicitPermission: "full",
	});
	assert.equal(capped.ok, true);
	assert.equal(capped.permission, "read");

	// 显式 read + profile 全开：read 生效。
	const explicitRead = planProfilePermission({
		profile: { ...snapshot, tools: FULL_TOOLS },
		kind: "claude-code",
		explicitPermission: "read",
	});
	assert.equal(explicitRead.ok, true);
	assert.equal(explicitRead.permission, "read");
});

test("派给谁：只对真能表达权限档的执行器落 permission（不写假档）", () => {
	assert.equal("permission" in ticketWorkerOf("pool", { permission: "read" }), false);
	assert.equal("permission" in ticketWorkerOf("host", { permission: "read" }), false);
	assert.equal("permission" in ticketWorkerOf("qwen", { permission: "read" }), false);
	assert.equal(ticketWorkerOf("claude-code", { permission: "read" }).permission, "read");
});
