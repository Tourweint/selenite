/**
 * pool 读穿 Batch 3 性能探针：只读投影的延迟与主进程事件循环停顿。
 *
 * 构造（临时目录，真 durable 库）：
 * - 1 个 pool conversation，110 轮「用户消息 + 工具调用 + 工具结果 + 工人正文」；
 * - 折出 ≥200 条 transcript 消息、≥100 个 tool step；
 * - 每个库都重新只读打开（与真实任务页一次请求一致）。
 *
 * 指标：
 * - 只读投影总耗时 p50 / p95（含打开库、读 entries、折叠 transcript）；
 * - 投影期间主进程事件循环延迟 p95 / max（`monitorEventLoopDelay`）。
 *
 * 结论门槛（用户口径）：p95 < 500ms、事件循环单次停顿 < 100ms。
 * 任一超限退出码 1；只用于评估，不改产品默认开关。
 *
 * 用法（cwd = ts/apps/server）：
 *   pnpm probe --suite=pool-read-perf
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import {
	seedDurableDb,
	seedTicket,
	type FixtureEntry,
} from "../../../src/pool-read.test-support.ts";
import { projectTaskTranscript } from "../../../src/host-transcript.ts";

const ROUNDS = 110;
const RUNS = 20;
const WARMUPS = 3;
const PROJECT_P95_LIMIT_MS = 500;
const EVENT_LOOP_MAX_LIMIT_MS = 100;

function percentile(sorted: readonly number[], fraction: number): number {
	if (sorted.length === 0) return 0;
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
	return sorted[index]!;
}

async function main(): Promise<void> {
	process.env.TASK_SESSION_POOL_READ = "on";
	delete process.env.TASK_SESSION_UNIFY;

	const root = mkdtempSync(join(tmpdir(), "lifediary-pool-perf-"));
	const workRoot = join(root, "runs");
	const poolDbDir = join(root, "worker-pool");
	mkdirSync(workRoot, { recursive: true });
	mkdirSync(poolDbDir, { recursive: true });

	try {
		const fixture: FixtureEntry[][] = [];
		const conversation: FixtureEntry[] = [];
		const baseAt = 1_700_000_000_000;
		for (let round = 0; round < ROUNDS; round += 1) {
			const at = baseAt + round * 10_000;
			conversation.push({
				kind: "user",
				text: `第 ${round + 1} 轮：请执行检查`,
				at,
			});
			conversation.push({
				kind: "toolCall",
				name: "bash",
				callId: `call-${round}`,
				at: at + 100,
			});
			conversation.push({
				kind: "toolResult",
				callId: `call-${round}`,
				text: `output-${round}`,
				at: at + 200,
			});
			conversation.push({
				kind: "assistant",
				text: `第 ${round + 1} 轮完成`,
				at: at + 300,
			});
		}
		fixture.push(conversation);

		const seedStarted = performance.now();
		const ids = await seedDurableDb(join(poolDbDir, "pool-0.sqlite"), fixture);
		const seedMs = performance.now() - seedStarted;

		const ticketId = "t-20261212-000000-perf";
		seedTicket(workRoot, ticketId, {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: ids[0], poolIndex: 0 } }],
		});

		const project = () =>
			projectTaskTranscript({
				workRoot,
				ticketId,
				poolDbDir,
				displayMessages: [],
				limit: 0,
			});

		// 先确认夹具规模：≥200 条消息、≥100 个 tool step。
		const shape = await project();
		assert.ok(shape.ok, "夹具投影应成功");
		const steps = shape.messages.reduce(
			(total, message) => total + (message.steps?.length ?? 0),
			0,
		);
		assert.ok(shape.messages.length >= 200, `消息数 ${shape.messages.length} 应 ≥ 200`);
		assert.ok(steps >= 100, `tool step 数 ${steps} 应 ≥ 100`);
		console.log(
			`[pool-read-perf] fixture messages=${shape.messages.length} steps=${steps} seed=${seedMs.toFixed(1)}ms`,
		);

		// 预热：JIT / OS 文件缓存稳定后再计时。
		for (let index = 0; index < WARMUPS; index += 1) {
			const warm = await project();
			assert.ok(warm.ok, "预热投影应成功");
		}

		const durations: number[] = [];
		const histogram = monitorEventLoopDelay({ resolution: 1 });
		histogram.enable();
		for (let index = 0; index < RUNS; index += 1) {
			const started = performance.now();
			const result = await project();
			const elapsed = performance.now() - started;
			assert.ok(result.ok, `第 ${index + 1} 次投影应成功`);
			durations.push(elapsed);
		}
		histogram.disable();

		durations.sort((left, right) => left - right);
		const p50 = percentile(durations, 0.5);
		const p95 = percentile(durations, 0.95);
		const maxProject = durations[durations.length - 1] ?? 0;
		const eventP95 = histogram.percentile(95) / 1e6;
		const eventMax = histogram.max / 1e6;

		console.log(
			`[pool-read-perf] project p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${maxProject.toFixed(1)}ms runs=${RUNS}`,
		);
		console.log(
			`[pool-read-perf] event-loop p95=${eventP95.toFixed(1)}ms max=${eventMax.toFixed(1)}ms`,
		);

		const projectOk = p95 < PROJECT_P95_LIMIT_MS;
		const loopOk = eventMax < EVENT_LOOP_MAX_LIMIT_MS;
		console.log(
			`[pool-read-perf] p95<${PROJECT_P95_LIMIT_MS}ms=${projectOk ? "PASS" : "FAIL"} ` +
				`max-pause<${EVENT_LOOP_MAX_LIMIT_MS}ms=${loopOk ? "PASS" : "FAIL"}`,
		);
		if (!projectOk || !loopOk) {
			throw new Error(
				`性能门槛未过：p95=${p95.toFixed(1)}ms event-max=${eventMax.toFixed(1)}ms`,
			);
		}
	} finally {
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// Windows 句柄延迟释放：留给系统清。
		}
	}
}

void main().catch((error: unknown) => {
	console.error("[pool-read-perf] FAIL", error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
