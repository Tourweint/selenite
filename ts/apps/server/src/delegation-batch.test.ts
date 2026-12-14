import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ProjectsStore } from "@lifediary/agent/projects.ts";
import { accessBlockReason } from "@lifediary/agent/agent/policy.ts";
import { capabilityOf, WRITE_TOOLS } from "@lifediary/tools";
import type { ChancellorEvent, ChancellorRequest, TicketResult } from "@lifediary/chancellor";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import { DelegationReceipts } from "./delegation-receipts.ts";
import {
	DELEGATE_BATCH_MAX_CHILDREN,
	validateBatchDependencies,
} from "./delegation-batch-tools.ts";
import { createTools } from "./tools.ts";

/**
 * delegate_batch（2026-12-12 子智能体建设 二期 D）。
 *
 * 只验服务端这一跳：一次调用建多个独立子票、索引 → ticketId 映射、父 = 发起会话、
 * 幂等重试、部分失败语义、工具 schema 边界与闸门。真派单（chancellor 真起 worker）
 * 不在单测范围，用假 run 顶替。
 */

const ENV_KEYS = [
	"CHANCELLOR_WORK_ROOT",
	"EXECUTOR_CONFIG_PATH",
	"CHANCELLOR_EMPLOYEE",
	"WORKER_RUNTIME",
	"ORCHESTRATION_ENABLED",
	"DELEGATE_BATCH",
	"DELEGATION_ASYNC",
	"DELEGATION_AUTO_REPORT",
	"WORKER_PROFILES_DIR",
	"AGENT_PROFILE",
	"AGENT_FLAGS_PATH",
	"AGENT_MESSAGE_ENABLED",
] as const;

interface FakeRunOptions {
	failAt?: number;
}

interface Harness {
	root: string;
	workRoot: string;
	store: ProjectsStore;
	receipts: DelegationReceipts;
	projectName: string;
	tools: ToolRegistration[];
	batch: ToolRegistration;
	requests: ChancellorRequest[];
	cleanup: () => void;
}

function makeHarness(
	options: FakeRunOptions & { profiles?: Record<string, string> } = {},
): Harness {
	const root = mkdtempSync(join(tmpdir(), "lifediary-batch-"));
	const workspace = join(root, "ws");
	mkdirSync(workspace);
	const workRoot = join(root, "runs");
	mkdirSync(workRoot);
	const profilesDir = join(root, "profiles");
	mkdirSync(profilesDir);
	for (const [name, content] of Object.entries(options.profiles ?? {})) {
		writeFileSync(join(profilesDir, `${name}.md`), content, "utf8");
	}

	const store = new ProjectsStore(join(root, "projects.sqlite"));
	store.setWorkspace(workspace);
	const project = store.confirmProposal(store.proposeProject("演示项目", "demo").id);
	const receipts = new DelegationReceipts(join(root, "delegations.sqlite"));

	const previous = new Map<string, string | undefined>();
	for (const key of ENV_KEYS) previous.set(key, process.env[key]);
	process.env.CHANCELLOR_WORK_ROOT = workRoot;
	process.env.EXECUTOR_CONFIG_PATH = join(root, "executor.json");
	process.env.CHANCELLOR_EMPLOYEE = "pool";
	process.env.WORKER_RUNTIME = "pool";
	process.env.ORCHESTRATION_ENABLED = "true";
	process.env.DELEGATE_BATCH = "true";
	process.env.DELEGATION_ASYNC = "true";
	process.env.DELEGATION_AUTO_REPORT = "false";
	process.env.WORKER_PROFILES_DIR = profilesDir;
	process.env.AGENT_PROFILE = "true";
	process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
	// 假 run 不需要 durable 会话；关掉 Agent 消息写入，测试不碰会话库。
	process.env.AGENT_MESSAGE_ENABLED = "false";

	let call = 0;
	const requests: ChancellorRequest[] = [];
	const run = (
		request: ChancellorRequest,
		runtime: { onEvent?: (event: ChancellorEvent) => void; signal?: AbortSignal },
	): Promise<TicketResult> => {
		const index = call;
		call += 1;
		requests.push(request);
		if (options.failAt === index) throw new Error("fake dispatch failure");
		const ticketId = `T${index}`;
		const dir = join(workRoot, ticketId);
		mkdirSync(dir, { recursive: true });
		// 只写重试时恢复 groupId 需要的字段；真票由 chancellor 落盘。
		writeFileSync(
			join(dir, "ticket.json"),
			JSON.stringify({ id: ticketId, groupId: request.groupId, status: "received" }),
			"utf8",
		);
		runtime.onEvent?.({ type: "ticket", ticketId, message: "已受理" });
		// 挂起：结算 / 汇报不在本批单测范围，避免后台微任务干扰断言。
		return new Promise<TicketResult>(() => undefined);
	};

	const tools = createTools({
		memory: null,
		scopeOf: () => ({ type: "global" }),
		projects: store,
		receipts,
		delegateRun: run as never,
	});
	const batch = tools.find((tool) => tool.name === "delegate_batch");
	assert.ok(batch, "默认应注册 delegate_batch");

	return {
		root,
		workRoot,
		store,
		receipts,
		projectName: project.name,
		tools,
		batch,
		requests,
		cleanup: () => {
			for (const key of ENV_KEYS) {
				const value = previous.get(key);
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			receipts.close();
			store.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

function textOf(result: { output?: Array<{ type: string; text?: string }> }): string {
	return (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text ?? "" : ""))
		.join("");
}

interface BatchData {
	message: string;
	error?: string;
	groupId?: string;
	batchRequestId?: string;
	tickets?: Array<{
		index: number;
		ticketId: string;
		messageId?: string;
		status: "created" | "reused";
	}>;
	failed?: Array<{
		index: number;
		status: "failed";
		error: string;
		ticketId?: string;
		message: string;
	}>;
	blocked?: Array<{
		index: number;
		status: "blocked";
		dependsOn: number[];
		reason: string;
		message: string;
	}>;
	index?: number;
	candidates?: string[];
}

function dataOf(result: {
	output?: Array<{ type: string; text?: string }>;
}): BatchData {
	return (JSON.parse(textOf(result)) as { data: BatchData }).data;
}

async function callBatch(
	batch: ToolRegistration,
	args: unknown,
	conversationId = 4242,
): Promise<{ output?: Array<{ type: string; text?: string }>; isError?: boolean }> {
	return batch.execute(
		args as never,
		{ conversationId } as never,
		{ abortSignal: new AbortController().signal } as never,
	);
}

function child(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		title: "子任务",
		body: "把这个子任务做完。",
		done_when: "产物写回并自检通过",
		writes: [],
		...overrides,
	};
}

// ── 1. 上限 ───────────────────────────────────────────────────

test("children 超过 5 个：全量校验阶段拒绝，不建任何单", async () => {
	const h = makeHarness();
	try {
		const result = await callBatch(h.batch, {
			project: h.projectName,
			children: Array.from({ length: DELEGATE_BATCH_MAX_CHILDREN + 1 }, (_, index) =>
				child({ title: `子任务 ${index}` }),
			),
		});
		const data = dataOf(result);
		assert.equal(result.isError, true);
		assert.equal(data.error, "invalid_batch");
		assert.match(data.message, /1–5/);
		assert.equal(h.requests.length, 0, "校验不过不能进 chancellor");
	} finally {
		h.cleanup();
	}
});

// ── 2. 索引映射 + 父 = 发起会话 ───────────────────────────────

test("依赖索引映射成 ticketId；父 = 发起会话，不建父票、共享 groupId", async () => {
	const h = makeHarness();
	try {
		const result = await callBatch(
			h.batch,
			{
				project: h.projectName,
				children: [
					child({ title: "A", body: "做 A", done_when: "A 完成", writes: ["a.txt"] }),
					child({
						title: "B",
						body: "做 B",
						done_when: "B 完成",
						writes: ["b.txt"],
						dependsOn: [0],
					}),
					child({ title: "C", body: "做 C", done_when: "C 完成", writes: [] }),
				],
			},
			4242,
		);
		const data = dataOf(result);
		assert.equal(result.isError, undefined);
		assert.equal(data.tickets?.length, 3);
		assert.equal(data.failed?.length, 0);
		assert.equal(data.blocked?.length, 0);

		const [a, b, c] = h.requests;
		assert.equal(a?.originConversationId, "4242", "子票来源会话 = 调用方会话");
		assert.equal("parentTicketId" in (a ?? {}), false, "不建合成父票");
		assert.equal(a?.groupId, data.groupId);
		assert.equal(b?.groupId, data.groupId);
		assert.equal(c?.groupId, data.groupId);
		assert.deepEqual(b?.dependsOn, [data.tickets?.[0]?.ticketId], "索引 0 映射成 A 的 ticketId");
		assert.equal("dependsOn" in (a ?? {}), false, "无依赖不落 dependsOn");

		// 子会话自己 write_plan：父只给单任务（目标 / 验收 / 写集），不塞 tasks/steps 子字段。
		const tasks = a?.tasks as Array<Record<string, unknown>> | undefined;
		assert.equal(tasks?.length, 1);
		assert.deepEqual(tasks?.[0]?.writes, ["a.txt"]);
		assert.equal(tasks?.[0]?.done_when, "A 完成");
		assert.equal(tasks?.[0]?.slug, "child-1");
		assert.match(data.message ?? "", /派活成功/);
		assert.match(data.message ?? "", new RegExp(data.groupId ?? ""));
	} finally {
		h.cleanup();
	}
});

// ── 3. 依赖规则：环 / 向前引用 / 越界 ────────────────────────

test("依赖成环（A 等 B、B 等 A）：拒绝建单", async () => {
	const h = makeHarness();
	try {
		const result = await callBatch(h.batch, {
			project: h.projectName,
			children: [
				child({ title: "A", dependsOn: [1] }),
				child({ title: "B", dependsOn: [0] }),
			],
		});
		const data = dataOf(result);
		assert.equal(result.isError, true);
		assert.equal(data.error, "dependency_cycle");
		assert.match(data.message, /成环/);
		assert.equal(h.requests.length, 0);
	} finally {
		h.cleanup();
	}
});

test("只向前引用但不形成环：按「只能依赖更小索引」拒绝", async () => {
	const h = makeHarness();
	try {
		const result = await callBatch(h.batch, {
			project: h.projectName,
			children: [child({ title: "A", dependsOn: [1] }), child({ title: "B" })],
		});
		const data = dataOf(result);
		assert.equal(data.error, "invalid_depends_on");
		assert.match(data.message, /只能引用更小的索引/);
		assert.equal(h.requests.length, 0);
	} finally {
		h.cleanup();
	}
});

test("依赖索引越界 / 非整数：明确拒绝", () => {
	const outOfRange = validateBatchDependencies([{ dependsOn: [2] }, {}]);
	assert.equal(outOfRange.ok, false);
	if (!outOfRange.ok) assert.match(outOfRange.message, /越界/);
	const notInteger = validateBatchDependencies([{ dependsOn: ["0"] }]);
	assert.equal(notInteger.ok, false);
	if (!notInteger.ok) assert.match(notInteger.message, /整数索引/);
});

// ── 4. 部分失败 ──────────────────────────────────────────────

test("中途建单失败：已建单不回滚；依赖失败索引的子票标 blocked，不建", async () => {
	const h = makeHarness({ failAt: 1 });
	try {
		const result = await callBatch(h.batch, {
			project: h.projectName,
			batchRequestId: "partial-1",
			children: [
				child({ title: "A", writes: ["a.txt"] }),
				child({ title: "B（建单会失败）" }),
				child({ title: "C（依赖 B）", dependsOn: [1] }),
				child({ title: "D（独立）" }),
			],
		});
		const data = dataOf(result);
		assert.equal(result.isError, true);
		assert.equal(data.error, "partial_failure");
		assert.deepEqual(
			data.tickets?.map((entry) => entry.index),
			[0, 3],
			"独立子项照建；失败索引不掩盖",
		);
		assert.equal(data.failed?.[0]?.index, 1);
		assert.equal(data.failed?.[0]?.status, "failed");
		assert.equal(data.blocked?.[0]?.index, 2);
		assert.equal(data.blocked?.[0]?.status, "blocked");
		assert.deepEqual(data.blocked?.[0]?.dependsOn, [1]);
		assert.match(data.message, /派活未全部成功/);
		assert.match(data.message, new RegExp(data.tickets?.[0]?.ticketId ?? ""));
		assert.match(data.message, new RegExp(data.tickets?.[1]?.ticketId ?? ""));
		// 已建单不回滚：A 的票面还在。
		assert.ok(existsSync(join(h.workRoot, "T0", "ticket.json")));
		// C 不建：请求里只有 A、B（抛错前记录）、D。
		assert.equal(h.requests.length, 3);
	} finally {
		h.cleanup();
	}
});

// ── 5. 幂等重试 ──────────────────────────────────────────────

test("同一 batchRequestId 重试：返回原 ticketId 与组号，不重复建单", async () => {
	const h = makeHarness();
	try {
		const args = {
			project: h.projectName,
			batchRequestId: "retry-1",
			children: [
				child({ title: "A", writes: ["a.txt"] }),
				child({ title: "B", writes: ["b.txt"], dependsOn: [0] }),
				child({ title: "C", writes: [] }),
			],
		};
		const first = dataOf(await callBatch(h.batch, args));
		const callsAfterFirst = h.requests.length;
		assert.equal(callsAfterFirst, 3);
		assert.ok(first.groupId);

		const second = dataOf(await callBatch(h.batch, args));
		assert.equal(h.requests.length, callsAfterFirst, "重试不能再起单");
		assert.equal(second.groupId, first.groupId, "重试沿用原组号");
		assert.equal(second.batchRequestId, "retry-1");
		assert.deepEqual(
			second.tickets?.map((entry) => [entry.index, entry.ticketId, entry.status]),
			first.tickets?.map((entry) => [entry.index, entry.ticketId, "reused"]),
		);
	} finally {
		h.cleanup();
	}
});

// ── 6. schema 边界 ───────────────────────────────────────────

test("children schema 不含 tasks / steps；dependsOn 是 0 起索引", () => {
	const h = makeHarness();
	try {
		const parameters = h.batch.parameters as {
			properties: Record<string, unknown>;
		};
		const children = parameters.properties.children as {
			minItems?: number;
			maxItems?: number;
			items: { properties: Record<string, unknown> };
		};
		assert.equal(children.minItems, 1);
		assert.equal(children.maxItems, DELEGATE_BATCH_MAX_CHILDREN);
		const props = children.items.properties;
		assert.equal("tasks" in props, false, "children 不提供 tasks 子字段");
		assert.equal("steps" in props, false, "children 不提供 steps 子字段");
		for (const key of ["title", "body", "writes", "done_when", "dependsOn"]) {
			assert.ok(key in props, `children 缺字段 ${key}`);
		}
	} finally {
		h.cleanup();
	}
});

// ── 7. 闸门 ──────────────────────────────────────────────────

test("工具闸门：delegate_batch 进 WRITE_TOOLS，只读档拒绝", () => {
	assert.ok(WRITE_TOOLS.has("delegate_batch"));
	const capability = capabilityOf("delegate_batch");
	assert.equal(capability?.destructive, true);
	assert.equal(capability?.needsApproval, "critical");
	assert.match(accessBlockReason("read-only", "delegate_batch") ?? "", /只读/);
	assert.equal(accessBlockReason("full", "delegate_batch"), undefined);
});

// ── 8. 回滚开关 ──────────────────────────────────────────────

test("DELEGATE_BATCH=false：工具不注册；默认注册", () => {
	const previous = process.env.DELEGATE_BATCH;
	try {
		process.env.DELEGATE_BATCH = "false";
		const off = createTools({ memory: null, scopeOf: () => ({ type: "global" }) });
		assert.ok(!off.some((tool) => tool.name === "delegate_batch"));

		process.env.DELEGATE_BATCH = "true";
		const on = createTools({ memory: null, scopeOf: () => ({ type: "global" }) });
		assert.ok(on.some((tool) => tool.name === "delegate_batch"));

		delete process.env.DELEGATE_BATCH;
		const fallback = createTools({ memory: null, scopeOf: () => ({ type: "global" }) });
		assert.ok(fallback.some((tool) => tool.name === "delegate_batch"), "默认开");

		// 与 delegate 同权限口径：派活总闸关闭（deps.delegate=false）时也不上架。
		const noDelegate = createTools({
			memory: null,
			scopeOf: () => ({ type: "global" }),
			delegate: false,
		});
		assert.ok(!noDelegate.some((tool) => tool.name === "delegate_batch"));
	} finally {
		if (previous === undefined) delete process.env.DELEGATE_BATCH;
		else process.env.DELEGATE_BATCH = previous;
	}
});

// ── 9. 编排总闸 / profile 与工具子集 ────────────────────────

test("ORCHESTRATION_ENABLED=false：明确拒绝，不静默丢掉 dependsOn", async () => {
	const h = makeHarness();
	const previous = process.env.ORCHESTRATION_ENABLED;
	try {
		process.env.ORCHESTRATION_ENABLED = "false";
		const result = await callBatch(h.batch, {
			project: h.projectName,
			children: [child()],
		});
		const data = dataOf(result);
		assert.equal(result.isError, true);
		assert.equal(data.error, "orchestration_disabled");
		assert.equal(h.requests.length, 0);
	} finally {
		if (previous === undefined) delete process.env.ORCHESTRATION_ENABLED;
		else process.env.ORCHESTRATION_ENABLED = previous;
		h.cleanup();
	}
});

test("profile 与按单 tools：工具只减不加（交集），快照进新单", async () => {
	const h = makeHarness({
		profiles: {
			reviewer: [
				"---",
				"name: reviewer",
				"description: 只读审查",
				"tools: read, write, reply",
				"---",
				"你是审查员。",
				"",
			].join("\n"),
		},
	});
	try {
		const result = await callBatch(h.batch, {
			project: h.projectName,
			children: [
				child({ profile: "reviewer", tools: ["read"], writes: ["review.md"] }),
			],
		});
		assert.equal(dataOf(result).error, undefined);
		const request = h.requests[0];
		assert.equal(request?.workerProfile?.name, "reviewer");
		assert.deepEqual(request?.workerProfile?.tools, ["read"], "与 profile 取交集");
		assert.equal(request?.worker?.profileName, "reviewer");
	} finally {
		h.cleanup();
	}
});

test("未知 profile：全量校验阶段拒绝，带候选名单，不建单", async () => {
	const h = makeHarness({
		profiles: {
			reviewer: ["---", "tools: read", "---", "审查。"].join("\n"),
		},
	});
	try {
		const result = await callBatch(h.batch, {
			project: h.projectName,
			children: [child({ profile: "nobody" })],
		});
		const data = dataOf(result);
		assert.equal(result.isError, true);
		assert.equal(data.error, "unknown_profile");
		assert.deepEqual(data.candidates, ["reviewer"]);
		assert.equal(h.requests.length, 0);
	} finally {
		h.cleanup();
	}
});
