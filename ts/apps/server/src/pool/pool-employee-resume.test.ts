import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createPoolEmployee,
	setPoolClient,
	type PoolClient,
} from "@lifediary/chancellor/employee/pool";
import { setWorkerToolsSource } from "@lifediary/chancellor/worker-tools-source";
import type { EmployeeTask } from "@lifediary/chancellor/employee/index";

/**
 * 池工人续跑（2026-12-02）：session.json 里的 conversation id / poolIndex 要原样
 * 带进 `/run`，续跑首条输入是主人的返工说明，不是 "开始"。
 *
 * 不起真池进程：`setPoolClient` 注入一个记录载荷的假客户端。
 */

const root = mkdtempSync(join(tmpdir(), "pool-employee-resume-"));

test.after(() => {
	setPoolClient(null);
	setWorkerToolsSource(null, "pool");
	rmSync(root, { recursive: true, force: true });
});

function taskAt(dir: string): EmployeeTask {
	return {
		instruction: "把提醒去重键改掉",
		doneWhen: "测试全绿",
		upstream: "",
		dir,
	};
}

test("resume：读 session.json，带 conversationId / poolIndex / 返工正文", async () => {
	const dir = join(root, "T-1", "01-task");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "session.json"), JSON.stringify({ conversationId: 42, poolIndex: 3 }));

	const calls: Array<Record<string, unknown>> = [];
	const client = {
		run: async (body: Record<string, unknown>) => {
			calls.push(body);
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	} as unknown as Parameters<typeof setPoolClient>[0];
	setPoolClient(client);

	const employee = createPoolEmployee();
	assert.ok(employee.resume, "池工人必须声明 resume");
	await employee.resume(taskAt(dir), "再补一个边界用例", undefined);

	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.resumeConversationId, 42);
	assert.equal(calls[0]?.poolIndex, 3);
	assert.equal(calls[0]?.resumeText, "再补一个边界用例");
	assert.equal(calls[0]?.instruction, "把提醒去重键改掉");
	// 2026-12-08 P2-A：续跑的首条输入是 resumeText，不能同时带 messageBody（否则正文被顶掉）。
	assert.equal("messageBody" in calls[0]!, false);
});

test("resume：新票显式 store:pool 直接认领；旧票 runtime:pool 按推断认领", async () => {
	for (const [index, session] of [
		{ conversationId: 43, store: "pool", poolIndex: 1 },
		{ conversationId: 44, runtime: "pool" },
	].entries()) {
		const dir = join(root, `T-1b-${index}`, "01-task");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "session.json"), JSON.stringify(session));
		const calls: Array<Record<string, unknown>> = [];
		setPoolClient({
			run: async (body: Record<string, unknown>) => {
				calls.push(body);
				return { ok: true, reason: "" };
			},
			say: async () => ({ ok: true }),
			abort: async () => ({ ok: true }),
		} as unknown as Parameters<typeof setPoolClient>[0]);

		await createPoolEmployee().resume!(taskAt(dir), "继续", undefined);
		assert.equal(calls[0]?.resumeConversationId, session.conversationId);
	}
});

test("resume：显式 store:host / 未知 store 不续（不拿别人的 id 去池库碰运气）", async () => {
	for (const [index, store] of ["host", "main"].entries()) {
		const dir = join(root, `T-1c-${index}`, "01-task");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "session.json"),
			JSON.stringify({ conversationId: 45 + index, poolIndex: 2, runtime: "pool", store }),
		);
		const calls: Array<Record<string, unknown>> = [];
		setPoolClient({
			run: async (body: Record<string, unknown>) => {
				calls.push(body);
				return { ok: true, reason: "" };
			},
			say: async () => ({ ok: true }),
			abort: async () => ({ ok: true }),
		} as unknown as Parameters<typeof setPoolClient>[0]);

		await createPoolEmployee().resume!(taskAt(dir), "继续", undefined);
		assert.equal("resumeConversationId" in calls[0]!, false, `store=${store} 不能续`);
		assert.equal("poolIndex" in calls[0]!, false, `store=${store} 不能带槽位`);
	}
});

test("run：没有 session.json 时不带续跑字段", async () => {
	const dir = join(root, "T-2", "01-task");
	mkdirSync(dir, { recursive: true });
	const calls: Array<Record<string, unknown>> = [];
	setPoolClient({
		run: async (body: Record<string, unknown>) => {
			calls.push(body);
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	} as unknown as Parameters<typeof setPoolClient>[0]);

	const employee = createPoolEmployee();
	await employee.run(taskAt(dir), undefined);
	assert.equal(calls.length, 1);
	assert.equal("resumeConversationId" in calls[0]!, false);
	assert.equal("resumeText" in calls[0]!, false);
	// 2026-12-08 P2-A：新跑把任务正文作为首条消息下发。
	assert.equal(calls[0]?.messageBody, "把提醒去重键改掉");
	// 2026-12-11 一期：没有 profile 时载荷不加新键（旧行为）。
	assert.equal("profileTools" in calls[0]!, false);
	assert.equal("profilePersona" in calls[0]!, false);
	assert.equal("tools" in calls[0]!, false, "全局工具面未配置 = 不传 tools（旧行为）");
});

test("profile：人设与工具子集原样下发给池；全局工具面仍是单独一层上限", async () => {	const dir = join(root, "T-3", "01-task");
	mkdirSync(dir, { recursive: true });
	setWorkerToolsSource(() => ["read"], "pool");
	const calls: Array<Record<string, unknown>> = [];
	setPoolClient({
		run: async (body: Record<string, unknown>) => {
			calls.push(body);
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	} as unknown as Parameters<typeof setPoolClient>[0]);

	try {
		const employee = createPoolEmployee();
		await employee.run(
			{
				...taskAt(dir),
				profilePersona: "你是只读审查员。",
				profileTools: ["read", "write", "bash"],
			},
			undefined,
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.profilePersona, "你是只读审查员。");
		assert.deepEqual(calls[0]?.profileTools, ["read", "write", "bash"]);
		// 全局勾选（read）仍单独下发；池里再把两者取交集（只减不加）。
		assert.deepEqual(calls[0]?.tools, ["read", "write_plan", "escalate", "reply"]);
	} finally {
		setWorkerToolsSource(null, "pool");
	}
});

test("roots：任务的项目根列表以 roots 进池载荷（2026-12-12 断链修复）", async () => {
	const dir = join(root, "T-5", "01-task");
	mkdirSync(dir, { recursive: true });
	const calls: Array<Record<string, unknown>> = [];
	setPoolClient({
		run: async (body: Record<string, unknown>) => {
			calls.push(body);
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	} as unknown as Parameters<typeof setPoolClient>[0]);

	const roots = [
		{ label: "主仓", path: dir, role: "primary" as const },
		{ label: "手机端", path: join(root, "phone"), role: "extra" as const },
	];
	await createPoolEmployee().run({ ...taskAt(dir), projectRoots: roots }, undefined);

	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0]?.roots, roots);
	// 运行时的载荷契约只认 roots；任务层的 projectRoots 不外泄到 /run 形状。
	assert.equal("projectRoots" in calls[0]!, false);
});

test("reasoning：建单快照里的思考档随 /run 下发（2026-12-12 一期 C）", async () => {
	const dir = join(root, "T-4", "01-task");
	mkdirSync(dir, { recursive: true });
	const calls: Array<Record<string, unknown>> = [];
	setPoolClient({
		run: async (body: Record<string, unknown>) => {
			calls.push(body);
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	} as unknown as Parameters<typeof setPoolClient>[0]);

	const employee = createPoolEmployee();
	await employee.run(
		{ ...taskAt(dir), settings: { model: "m1", reasoning: "xhigh" } },
		undefined,
	);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.reasoning, "xhigh");
	assert.equal(calls[0]?.model, "m1");
});
