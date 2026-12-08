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
});
