import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHostEmployee, setHostClient } from "@lifediary/chancellor/employee/host";
import type { EmployeeTask } from "@lifediary/chancellor/employee/index";

/**
 * host 工人（2026-12-05 双运行时方案 §4.5）：与池同一份 run 载荷映射，但
 * `session.json` 只读 conversationId（host 没有槽位），续跑首条输入是主人的返工说明。
 *
 * 不起真 Harness：`setHostClient` 注入一个记录载荷的假客户端。
 */

const root = mkdtempSync(join(tmpdir(), "host-employee-"));
test.after(() => {
	setHostClient(null);
	rmSync(root, { recursive: true, force: true });
});

function taskAt(dir: string): EmployeeTask {
	return { instruction: "把提醒去重键改掉", doneWhen: "测试全绿", upstream: "", dir };
}

test("未接线：run 返回结构化失败，文案指明 host 未注入", async () => {
	setHostClient(null);
	const dir = join(root, "T-0", "01-task");
	mkdirSync(dir, { recursive: true });
	const outcome = await createHostEmployee().run(taskAt(dir), undefined);
	assert.equal(outcome.processOk, false);
	assert.match(outcome.error ?? "", /host 执行器未接线/);
});

test("resume：读 session.json 的 conversationId，忽略 poolIndex", async () => {
	const dir = join(root, "T-1", "01-task");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "session.json"),
		JSON.stringify({ conversationId: 77, poolIndex: 2, runtime: "host" }),
	);
	const calls: Array<Record<string, unknown>> = [];
	setHostClient({
		run: async (body: Record<string, unknown>) => {
			calls.push(body);
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	});

	const employee = createHostEmployee();
	assert.equal(employee.kind, "host");
	assert.ok(employee.resume, "host 工人必须声明 resume");
	await employee.resume(taskAt(dir), "再补一个边界用例", undefined);

	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.resumeConversationId, 77);
	assert.equal(calls[0]?.resumeText, "再补一个边界用例");
	assert.equal("poolIndex" in calls[0]!, false, "host 不带槽位");
	assert.equal(calls[0]?.ticketId, "T-1");
	assert.equal(calls[0]?.workDir, dir);
});

test("resume：新票显式 store:host 直接认领（不依赖 runtime）", async () => {
	const dir = join(root, "T-1b", "01-task");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "session.json"), JSON.stringify({ conversationId: 78, store: "host" }));
	const calls: Array<Record<string, unknown>> = [];
	setHostClient({
		run: async (body: Record<string, unknown>) => {
			calls.push(body);
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	});

	await createHostEmployee().resume!(taskAt(dir), "继续", undefined);
	assert.equal(calls[0]?.resumeConversationId, 78);
});

test("resume：旧票没有 store 时按 runtime 推断，runtime:pool 不续（不猜 host 库）", async () => {
	const dir = join(root, "T-1c", "01-task");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "session.json"),
		JSON.stringify({ conversationId: 79, poolIndex: 1, runtime: "pool" }),
	);
	const calls: Array<Record<string, unknown>> = [];
	setHostClient({
		run: async (body: Record<string, unknown>) => {
			calls.push(body);
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	});

	await createHostEmployee().resume!(taskAt(dir), "继续", undefined);
	assert.equal("resumeConversationId" in calls[0]!, false);
	assert.equal(calls[0]?.resumeText, "继续");
});

test("resume：显式 store:pool / main 都不由 host 雇员续（不回退旧路径）", async () => {
	for (const [index, store] of ["pool", "main"].entries()) {
		const dir = join(root, `T-1d-${index}`, "01-task");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "session.json"),
			JSON.stringify({ conversationId: 80 + index, store, runtime: "host" }),
		);
		const calls: Array<Record<string, unknown>> = [];
		setHostClient({
			run: async (body: Record<string, unknown>) => {
				calls.push(body);
				return { ok: true, reason: "" };
			},
			say: async () => ({ ok: true }),
			abort: async () => ({ ok: true }),
		});

		await createHostEmployee().resume!(taskAt(dir), "继续", undefined);
		assert.equal("resumeConversationId" in calls[0]!, false, `store=${store} 不能续`);
	}
});

test("事件映射：escalation 走 onEscalation，work 走 onStep", async () => {
	const dir = join(root, "T-2", "01-task");
	mkdirSync(dir, { recursive: true });
	const escalations: unknown[] = [];
	const steps: unknown[] = [];
	setHostClient({
		run: async (
			_body: Parameters<NonNullable<Parameters<typeof setHostClient>[0]>["run"]>[0],
			onEvent: Parameters<NonNullable<Parameters<typeof setHostClient>[0]>["run"]>[1],
		) => {
			onEvent({ type: "escalation", escalation: { question: "A 还是 B？", urgency: "normal" } });
			onEvent({ type: "work", work: { type: "tool", name: "read" } });
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	});

	const outcome = await createHostEmployee().run(
		{
			...taskAt(dir),
			onEscalation: (escalation) => escalations.push(escalation),
			onStep: (step) => steps.push(step),
		},
		undefined,
	);
	assert.equal(outcome.processOk, true);
	assert.equal(escalations.length, 1);
	assert.deepEqual(steps, [{ type: "tool", name: "read" }]);
});

test("失败原因映射：ok=false 时 error 与 exitCode 如实带回", async () => {	const dir = join(root, "T-3", "01-task");
	mkdirSync(dir, { recursive: true });
	setHostClient({
		run: async () => ({ ok: false, reason: "queue_full" }),
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	});
	const outcome = await createHostEmployee().run(taskAt(dir), undefined);
	assert.equal(outcome.processOk, false);
	assert.equal(outcome.exitCode, 1);
	assert.equal(outcome.error, "queue_full");
	assert.equal(outcome.timedOut, false);
	assert.equal(outcome.aborted, false);
});

test("reasoning：建单快照里的思考档随 run 载荷下发给 host（2026-12-12 一期 C）", async () => {
	const dir = join(root, "T-4", "01-task");
	mkdirSync(dir, { recursive: true });
	const calls: Array<Record<string, unknown>> = [];
	setHostClient({
		run: async (body: Record<string, unknown>) => {
			calls.push(body);
			return { ok: true, reason: "" };
		},
		say: async () => ({ ok: true }),
		abort: async () => ({ ok: true }),
	});
	await createHostEmployee().run(
		{ ...taskAt(dir), settings: { model: "m1", reasoning: "max" } },
		undefined,
	);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.reasoning, "max");
	assert.equal(calls[0]?.model, "m1");
});
