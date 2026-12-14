import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Harness, Registry } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { QueuedRun, RunHandle, RunResult, TicketEvent } from "../pool/run-queue.ts";
import { runTicketOnHarness } from "../pool/run-ticket.ts";
import { HostWorkerSupervisor, hostDbDir, hostWorkerSize } from "./host-worker.ts";

/**
 * host 运行时装配（2026-12-05 双运行时方案 §4）：只验"选槽 / 路由 / 失败"，
 * 不真起 Harness、不建库。跑票那一步用注入的假 runner 顶替。
 */

function makeRun(ticketId: string): QueuedRun {
	return {
		ticketId,
		dir: `/tmp/tasks/${ticketId}`,
		workDir: "/tmp/repo",
		instruction: "do it",
		doneWhen: "done",
	};
}

function tick(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 200; i += 1) {
		if (predicate()) return;
		await tick();
	}
	throw new Error("waitFor 超时");
}

test("WORKER_HOST_SIZE：默认 1，只收 1–8 的整数", () => {
	assert.equal(hostWorkerSize({}), 1);
	assert.equal(hostWorkerSize({ WORKER_HOST_SIZE: "" }), 1);
	assert.equal(hostWorkerSize({ WORKER_HOST_SIZE: "2" }), 2);
	assert.equal(hostWorkerSize({ WORKER_HOST_SIZE: "8" }), 8);
	assert.equal(hostWorkerSize({ WORKER_HOST_SIZE: "3.7" }), 3);
	// 越界 / 非法一律回落 1：host 与宿主同进程，默认保 /chat 延迟。
	assert.equal(hostWorkerSize({ WORKER_HOST_SIZE: "0" }), 1);
	assert.equal(hostWorkerSize({ WORKER_HOST_SIZE: "9" }), 1);
	assert.equal(hostWorkerSize({ WORKER_HOST_SIZE: "abc" }), 1);
});

test("库目录：WORKER_HOST_DB_DIR 缺省 .data/worker-host", () => {
	assert.match(hostDbDir({}), /worker-host$/);
	assert.match(hostDbDir({ WORKER_HOST_DB_DIR: "custom-dir" }), /custom-dir$/);
});

test("槽数 1：两票串行，第二票等第一票结算后才开跑", async () => {
	const started: string[] = [];
	const releases = new Map<string, () => void>();
	const supervisor = new HostWorkerSupervisor({
		size: 1,
		runTicket: (run) => {
			started.push(run.ticketId);
			return new Promise<RunResult>((resolve) => {
				releases.set(run.ticketId, () => resolve({ ok: true }));
			});
		},
	});

	const first = supervisor.run(makeRun("a"), () => {});
	const second = supervisor.run(makeRun("b"), () => {});
	await waitFor(() => started.includes("a"));
	assert.deepEqual(started, ["a"], "槽数 1 时第二票不能与第一票同时开跑");

	releases.get("a")?.();
	assert.deepEqual(await first, { ok: true, reason: "done" });
	await waitFor(() => started.includes("b"));
	releases.get("b")?.();
	assert.deepEqual(await second, { ok: true, reason: "done" });
});

test("槽数 2：两票各占一槽并发开跑", async () => {
	const started: string[] = [];
	const releases = new Map<string, () => void>();
	const supervisor = new HostWorkerSupervisor({
		size: 2,
		runTicket: (run) => {
			started.push(run.ticketId);
			return new Promise<RunResult>((resolve) => {
				releases.set(run.ticketId, () => resolve({ ok: true }));
			});
		},
	});

	const first = supervisor.run(makeRun("a"), () => {});
	const second = supervisor.run(makeRun("b"), () => {});
	await waitFor(() => started.length === 2);
	assert.deepEqual([...started].sort(), ["a", "b"], "两槽应各接一票并发跑");

	releases.get("a")?.();
	releases.get("b")?.();
	await Promise.all([first, second]);
});

test("事件转发：runner 的 emit 经 onEvent 送到调用方", async () => {
	const supervisor = new HostWorkerSupervisor({
		size: 1,
		runTicket: async (run, handle) => {
			handle.emit({ type: "progress", message: "开工" });
			handle.emit({ type: "report", raw: "REPORT" });
			return { ok: true };
		},
	});

	const events: TicketEvent[] = [];
	await supervisor.run(makeRun("a"), (event) => events.push(event));
	assert.deepEqual(
		events.map((event) => event.type),
		["progress", "report", "settled"],
	);
});

test("say：按票号路由到对应槽位，票不在跑时如实回失败", async () => {
	let captured: RunHandle | null = null;
	const said: Array<[string, string]> = [];
	const supervisor = new HostWorkerSupervisor({
		size: 1,
		runTicket: (run, handle) => {
			captured = handle;
			handle.onSay((text, mode) => said.push([text, mode]));
			return new Promise<RunResult>((resolve) => {
				// 等测试把票收掉
				handle.signal.addEventListener("abort", () => resolve({ ok: false, reason: "aborted" }));
			});
		},
	});

	const running = supervisor.run(makeRun("a"), () => {});
	await waitFor(() => captured !== null);

	assert.deepEqual(await supervisor.say("a", "换成 A", "steer"), { ok: true });
	assert.deepEqual(said, [["换成 A", "steer"]]);
	const missing = await supervisor.say("nope", "在吗");
	assert.equal(missing.ok, false);

	await supervisor.abort("a");
	assert.deepEqual(await running, { ok: false, reason: "aborted" });
});

test("abort：排队中的票被移出并结算为 aborted", async () => {
	const supervisor = new HostWorkerSupervisor({
		size: 1,
		runTicket: (_run, handle) =>
			new Promise<RunResult>((resolve) => {
				// 第一票永不自己结束，只由 abort 收尾（RunQueue 对 active 只发信号）。
				handle.signal.addEventListener("abort", () => resolve({ ok: false, reason: "aborted" }));
			}),
	});

	const first = supervisor.run(makeRun("a"), () => {});
	await tick();
	const second = supervisor.run(makeRun("b"), () => {});

	assert.deepEqual(await supervisor.abort("b"), { ok: true });
	assert.deepEqual(await second, { ok: false, reason: "aborted" });
	await supervisor.abort("a");
	await first;
});

test("enqueue 失败：队列满时 run 返回结构化失败，不假装收单", async () => {
	const supervisor = new HostWorkerSupervisor({
		size: 1,
		maxQueue: 0,
		runTicket: (_run, handle) =>
			new Promise<RunResult>((resolve) => {
				handle.signal.addEventListener("abort", () => resolve({ ok: false, reason: "aborted" }));
			}),
	});

	const first = supervisor.run(makeRun("a"), () => {});
	await tick();
	const rejected = await supervisor.run(makeRun("b"), () => {});
	assert.deepEqual(rejected, { ok: false, reason: "queue_full" });
	await supervisor.abort("a");
	await first;
});

test("signal 已中止：不进队列，直接返回 aborted", async () => {
	const started: string[] = [];
	const supervisor = new HostWorkerSupervisor({
		size: 1,
		runTicket: async (run) => {
			started.push(run.ticketId);
			return { ok: true };
		},
	});
	const controller = new AbortController();
	controller.abort();
	const result = await supervisor.run(makeRun("a"), () => {}, controller.signal);
	assert.deepEqual(result, { ok: false, reason: "aborted" });
	assert.deepEqual(started, []);
});

/** 2026-12-05 双运行时方案 §六：host 票的 system prompt 用人设参数、工具按 run.tools。 */
test("host 跑票载荷：persona 原样进 instructions；run.tools 决定工具面", async () => {
	const root = mkdtempSync(join(tmpdir(), "host-ticket-persona-"));
	try {
		const dir = join(root, "T-1", "01-task");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "REPORT.md"),
			'```json\n{"status":"ready","summary":"完成"}\n```\n',
			"utf8",
		);
		const toolNames = ["read", "write", "edit", "bash", "escalate", "write_plan", "reply"];
		const conversation = {
			id: 901,
			submit: async () => ({ wait: async () => undefined }),
			context: async () => ({ messages: [] }),
			abort: async () => undefined,
		};
		let captured: Record<string, unknown> | null = null;
		const harness = {
			createConversation: async (init: Record<string, unknown>) => {
				captured = init;
				return conversation;
			},
			conversation: async () => undefined,
		} as unknown as Harness;
		const registry = {
			snapshot: () => ({
				tools: () => toolNames.map((name) => ({ tool: { name } })),
			}),
		} as unknown as Registry;
		const run: QueuedRun = {
			ticketId: "T-1",
			dir,
			workDir: dir,
			instruction: "写 REPORT",
			doneWhen: "REPORT 存在",
			tools: ["write", "edit", "bash"],
		};
		const controller = new AbortController();
		const handle: RunHandle = {
			emit: () => undefined,
			signal: controller.signal,
			onSay: () => () => undefined,
		};
		const result: RunResult = await runTicketOnHarness({
			harness,
			registry,
			ctx: BACKGROUND_CONTEXT,
			run,
			handle,
			model: { provider: "faux", modelId: "faux-1" },
			persona: "宿主内专用人设正文。",
			logPrefix: "[host]",
			bind: () => undefined,
			unbind: () => undefined,
			sessionExtra: { runtime: "host" },
			store: "host",
			sessionDir: dir,
			agentCwd: dir,
		});
		assert.deepEqual(result, { ok: true });
		assert.ok(captured, "已新建会话");
		const agent = (captured as { agent: { instructions: string; tools: Array<{ name: string }> } })
			.agent;
		assert.match(agent.instructions, /宿主内专用人设正文/);
			assert.deepEqual(
				agent.tools.map((tool) => tool.name),
				["write", "edit", "bash", "escalate", "write_plan", "reply"],
				"run.tools 生效，escalate / reply / write_plan 恒开",
			);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("thinkingLevel：新会话写进 agent；续跑把快照档位 configure 回同一会话（2026-12-12 一期 C）", async () => {
	const root = mkdtempSync(join(tmpdir(), "host-ticket-reasoning-"));
	try {
		const dir = join(root, "T-1", "01-task");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "REPORT.md"),
			'```json\n{"status":"ready","summary":"完成"}\n```\n',
			"utf8",
		);
		const configured: Array<Record<string, unknown>> = [];
		const conversation = {
			id: 902,
			submit: async () => ({ wait: async () => undefined }),
			context: async () => ({ messages: [] }),
			abort: async () => undefined,
			configure: async (change: Record<string, unknown>) => {
				configured.push(change);
			},
		};
		let captured: Record<string, unknown> | null = null;
		const harness = {
			createConversation: async (init: Record<string, unknown>) => {
				captured = init;
				return conversation;
			},
			conversation: async () => conversation,
		} as unknown as Harness;
		const registry = {
			snapshot: () => ({
				tools: () =>
					["read", "write", "edit", "bash", "escalate", "write_plan", "reply"].map((name) => ({
						tool: { name },
					})),
			}),
		} as unknown as Registry;
		const controller = new AbortController();
		const handle: RunHandle = {
			emit: () => undefined,
			signal: controller.signal,
			onSay: () => () => undefined,
		};
		const base = {
			ticketId: "T-1",
			dir,
			workDir: dir,
			instruction: "写 REPORT",
			doneWhen: "REPORT 存在",
			tools: ["write"],
		};
		const args = {
			harness,
			registry,
			ctx: BACKGROUND_CONTEXT,
			handle,
			model: { provider: "faux", modelId: "faux-1" },
			persona: "人设",
			logPrefix: "[host]",
			bind: () => undefined,
			unbind: () => undefined,
			sessionExtra: { runtime: "host" },
			store: "host" as const,
			sessionDir: dir,
			agentCwd: dir,
		};

		await runTicketOnHarness({ ...args, run: { ...base, reasoning: "high" } });
		assert.ok(captured, "已新建会话");
		assert.equal(
			(captured as { agent?: { thinkingLevel?: string } }).agent?.thinkingLevel,
			"high",
		);

		await runTicketOnHarness({
			...args,
			run: { ...base, reasoning: "max", resumeConversationId: 902 },
		});
		assert.deepEqual(configured, [{ thinkingLevel: "max" }]);
		// 续跑没有 reasoning 的旧单：一个字节都不动。
		configured.length = 0;
		await runTicketOnHarness({
			...args,
			run: { ...base, resumeConversationId: 902 },
		});
		assert.deepEqual(configured, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
