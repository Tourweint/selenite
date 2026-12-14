import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { QueuedRun } from "./run-queue.ts";
import { WorkerPoolSupervisor, type ChildLike } from "./supervisor.ts";

/**
 * 监督者 → 池进程的 `/run` 载荷（2026-12-12 三运行时 profile 对齐）。
 *
 * 只测监督者自己的序列化：池服务端 / run-ticket 早就支持 profileTools / profilePersona，
 * 但 `toRunBody()` 漏了转发，选只读 profile 仍然按全局工具面跑。这里用假子进程 + 假 fetch
 * 走一遍 `WorkerPoolSupervisor.run()`，断言真正 POST 出去的 JSON——不是桩客户端的中间载荷。
 */

const root = mkdtempSync(join(tmpdir(), "pool-supervisor-transport-"));

test.after(() => {
	rmSync(root, { recursive: true, force: true });
});

function fakeChild(): ChildLike {
	const child = new EventEmitter() as EventEmitter & ChildLike;
	child.pid = 4242;
	child.stdout = new EventEmitter() as ChildLike["stdout"];
	child.stderr = new EventEmitter() as ChildLike["stderr"];
	child.kill = () => true;
	return child;
}

function sseResponse(frames: string): Response {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(frames));
			controller.close();
		},
	});
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("run 载荷：profileTools / profilePersona 经监督者原样进池", async () => {
	const posted: Array<Record<string, unknown>> = [];
	const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.endsWith("/run")) {
			posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}
		if (url.includes("/events")) {
			return sseResponse('data: {"type":"settled","ok":true,"reason":"done"}\n\n');
		}
		if (url.endsWith("/health")) {
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}
		return new Response("", { status: 404 });
	}) as typeof fetch;

	const supervisor = new WorkerPoolSupervisor({
		config: { poolSize: 1 },
		dbDir: join(root, "db"),
		logPath: join(root, "pool.jsonl"),
		onLog: () => undefined,
		spawn: () => {
			const child = fakeChild();
			const stdout = child.stdout as EventEmitter;
			// 下一拍再报 ready：launch 先把 stdout/exit 监听挂上。
			queueMicrotask(() => {
				stdout.emit("data", Buffer.from("[pool] ready port=51234 index=0\n"));
			});
			return child;
		},
		fetchFn,
	});

	const run: QueuedRun = {
		ticketId: "T-profile",
		dir: join(root, "task"),
		workDir: join(root, "work"),
		instruction: "审查这次改动",
		doneWhen: "给出结论",
		tools: ["read", "write_plan", "escalate", "reply"],
		profileTools: ["read", "reply"],
		profilePersona: "你是只读审查员。",
	};
	const result = await supervisor.run(run, () => undefined);

	assert.equal(result.ok, true, `这票应正常结算：${result.reason}`);
	assert.equal(posted.length, 1);
	const body = posted[0]!;
	assert.deepEqual(body.profileTools, ["read", "reply"]);
	assert.equal(body.profilePersona, "你是只读审查员。");
	// 全局工具面仍单独转发，收窄在池进程里取交集。
	assert.deepEqual(body.tools, ["read", "write_plan", "escalate", "reply"]);
});

test("run 载荷：续跑字段经监督者原样进池，新跑不加键", async () => {
	const posted: Array<Record<string, unknown>> = [];
	const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.endsWith("/run")) {
			posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}
		if (url.includes("/events")) {
			return sseResponse('data: {"type":"settled","ok":true,"reason":"done"}\n\n');
		}
		if (url.endsWith("/health")) {
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}
		return new Response("", { status: 404 });
	}) as typeof fetch;

	const supervisor = new WorkerPoolSupervisor({
		config: { poolSize: 1 },
		dbDir: join(root, "db"),
		logPath: join(root, "pool.jsonl"),
		onLog: () => undefined,
		spawn: () => {
			const child = fakeChild();
			const stdout = child.stdout as EventEmitter;
			queueMicrotask(() => {
				stdout.emit("data", Buffer.from("[pool] ready port=51234 index=0\n"));
			});
			return child;
		},
		fetchFn,
	});

	// 2026-12-12：续跑同一个池会话的三个字段。poolIndex 用 0 钉住"非真值判断"。
	const resumed: QueuedRun = {
		ticketId: "T-resume",
		dir: join(root, "task-resume"),
		workDir: join(root, "work"),
		instruction: "把提醒去重键改掉",
		doneWhen: "测试全绿",
		resumeConversationId: 42,
		resumeText: "再补一个边界用例",
		poolIndex: 0,
	};
	const first = await supervisor.run(resumed, () => undefined);
	assert.equal(first.ok, true, `续跑票应正常结算：${first.reason}`);
	assert.equal(posted.length, 1);
	const resumeBody = posted[0]!;
	assert.equal(resumeBody.resumeConversationId, 42);
	assert.equal(resumeBody.resumeText, "再补一个边界用例");
	assert.equal(resumeBody.poolIndex, 0, "poolIndex 0 是合法槽位，不能被真值判断吞掉");
	assert.equal("messageBody" in resumeBody, false, "续跑的首条输入是 resumeText，不带 messageBody");

	// 新跑：三个键一个都不加，旧载荷逐字节不变。
	const fresh: QueuedRun = {
		ticketId: "T-fresh",
		dir: join(root, "task-fresh"),
		workDir: join(root, "work"),
		instruction: "审查这次改动",
		doneWhen: "给出结论",
	};
	const second = await supervisor.run(fresh, () => undefined);
	assert.equal(second.ok, true, `新跑票应正常结算：${second.reason}`);
	assert.equal(posted.length, 2);
	for (const key of ["resumeConversationId", "resumeText", "poolIndex"]) {
		assert.equal(key in posted[1]!, false, `新跑不应带 ${key}`);
	}
});

test("run 载荷：roots（项目文件夹）原样进池，无 roots 不加键", async () => {
	const posted: Array<Record<string, unknown>> = [];
	const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url.endsWith("/run")) {
			posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}
		if (url.includes("/events")) {
			return sseResponse('data: {"type":"settled","ok":true,"reason":"done"}\n\n');
		}
		if (url.endsWith("/health")) {
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}
		return new Response("", { status: 404 });
	}) as typeof fetch;

	const supervisor = new WorkerPoolSupervisor({
		config: { poolSize: 1 },
		dbDir: join(root, "db"),
		logPath: join(root, "pool.jsonl"),
		onLog: () => undefined,
		spawn: () => {
			const child = fakeChild();
			const stdout = child.stdout as EventEmitter;
			queueMicrotask(() => {
				stdout.emit("data", Buffer.from("[pool] ready port=51234 index=0\n"));
			});
			return child;
		},
		fetchFn,
	});

	// 派活的真实形状：chancellor 把 EmployeeTask.projectRoots 映射成载荷的 roots。
	const roots = [
		{ label: "主仓", path: join(root, "repo"), role: "primary" as const },
		{ label: "手机端", path: join(root, "phone"), role: "extra" as const },
	];
	const withRoots: QueuedRun = {
		ticketId: "T-roots",
		dir: join(root, "task-roots"),
		workDir: join(root, "repo"),
		instruction: "改手机端接口",
		doneWhen: "两端测试全绿",
		roots,
	};
	const first = await supervisor.run(withRoots, () => undefined);
	assert.equal(first.ok, true, `带 roots 的票应正常结算：${first.reason}`);
	assert.deepEqual(posted[0]!.roots, roots);

	// 没有 roots：旧载荷逐字节不变。
	const noRoots: QueuedRun = {
		ticketId: "T-no-roots",
		dir: join(root, "task-no-roots"),
		workDir: join(root, "repo"),
		instruction: "只改本仓",
		doneWhen: "测试全绿",
	};
	const second = await supervisor.run(noRoots, () => undefined);
	assert.equal(second.ok, true, `没有 roots 的票应正常结算：${second.reason}`);
	assert.equal("roots" in posted[1]!, false);
});


