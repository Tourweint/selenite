import assert from "node:assert/strict";
import { test } from "node:test";
import type { FeedRefreshResponse } from "@lifediary/shared";
import { createFeedScheduler, startDefaultFeedScheduler } from "./feed-scheduler.ts";

const NOW = new Date("2026-12-17T12:00:00.000Z");

function flush(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function result(added: number): FeedRefreshResponse {
	return {
		ok: true,
		added,
		skipped: 0,
		total: added,
		generatedBy: "local",
		at: NOW.toISOString(),
	};
}

test("定时器：间隔 0 或 FEED_ENABLED=false 时零任务、不坏任何依赖", async () => {
	let refreshCalls = 0;
	let lastCalls = 0;
	let timeoutCalls = 0;
	let intervalCalls = 0;
	const scheduler = createFeedScheduler({
		enabled: () => false,
		intervalMinutes: () => 5,
		refresh: async () => {
			refreshCalls += 1;
			return result(0);
		},
		getLastRefreshAt: () => {
			lastCalls += 1;
			return null;
		},
		now: () => NOW,
		setTimeoutFn: ((..._args: unknown[]) => {
			timeoutCalls += 1;
			return 1 as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout,
		setIntervalFn: ((..._args: unknown[]) => {
			intervalCalls += 1;
			return 1 as unknown as ReturnType<typeof setInterval>;
		}) as typeof setInterval,
	});
	assert.equal(scheduler.active, false);
	scheduler.start();
	await scheduler.tick();
	assert.equal(timeoutCalls, 0);
	assert.equal(intervalCalls, 0);
	assert.equal(refreshCalls, 0);
	assert.equal(lastCalls, 0, "未激活时不读取 meta（不打开存储）");

	let zeroRefresh = 0;
	const zero = createFeedScheduler({
		enabled: () => true,
		intervalMinutes: () => 0,
		refresh: async () => {
			zeroRefresh += 1;
			return result(0);
		},
		getLastRefreshAt: () => null,
		setTimeoutFn: ((..._args: unknown[]) => 1 as unknown as ReturnType<typeof setTimeout>) as typeof setTimeout,
	});
	assert.equal(zero.active, false);
	zero.start();
	await zero.tick();
	assert.equal(zeroRefresh, 0);

	const prevInterval = process.env.FEED_REFRESH_INTERVAL_MINUTES;
	const prevEnabled = process.env.FEED_ENABLED;
	process.env.FEED_REFRESH_INTERVAL_MINUTES = "0";
	process.env.FEED_ENABLED = "true";
	try {
		assert.equal(startDefaultFeedScheduler(), null);
		process.env.FEED_REFRESH_INTERVAL_MINUTES = "5";
		process.env.FEED_ENABLED = "false";
		assert.equal(startDefaultFeedScheduler(), null);
	} finally {
		if (prevInterval === undefined) delete process.env.FEED_REFRESH_INTERVAL_MINUTES;
		else process.env.FEED_REFRESH_INTERVAL_MINUTES = prevInterval;
		if (prevEnabled === undefined) delete process.env.FEED_ENABLED;
		else process.env.FEED_ENABLED = prevEnabled;
	}
});

test("定时器：tick 只在距上次成功刷新 ≥ 间隔时刷新，失败不抛出且日志不含原始错误", async () => {
	const calls: Array<boolean | undefined> = [];
	const logs: string[] = [];
	let last: string | null = "2026-12-17T11:56:00.000Z"; // 4 分钟前
	let fail = false;
	const scheduler = createFeedScheduler({
		enabled: () => true,
		intervalMinutes: () => 5,
		refresh: async (force) => {
			calls.push(force);
			if (fail) throw new Error("secret upstream body");
			last = NOW.toISOString();
			return result(2);
		},
		getLastRefreshAt: () => last,
		now: () => NOW,
		log: (line) => logs.push(line),
	});
	assert.equal(scheduler.active, true);

	await scheduler.tick();
	assert.equal(calls.length, 0, "距上次刷新 4 分钟 < 5 分钟，应跳过");

	last = "2026-12-17T11:00:00.000Z"; // 60 分钟前
	await scheduler.tick();
	assert.deepEqual(calls, [false]);
	assert.match(logs.join("\n"), /\[feed\] scheduler tick added=2 skipped=0/);

	last = null;
	fail = true;
	await scheduler.tick();
	assert.equal(calls.length, 2);
	assert.ok(logs.some((line) => line === "[feed] scheduler tick failed"));
	for (const line of logs) {
		assert.ok(line.startsWith("[feed] "));
		assert.ok(!line.includes("secret upstream body"));
	}
});

test("定时器：start 延迟 10 秒起注册检查、周期运行、stop 清理；timer unref 不挂进程", async () => {
	const timers: Array<{ fn: () => void; ms: number; kind: "timeout" | "interval" }> = [];
	const cleared: Array<{ kind: "timeout" | "interval"; id: number }> = [];
	let unrefCount = 0;
	let nextId = 1;
	const makeHandle = (id: number) => ({
		unref() {
			unrefCount += 1;
		},
		ref() {
			return this;
		},
	}) as unknown as ReturnType<typeof setTimeout>;
	let refreshCalls = 0;
	let last: string | null = null;
	const scheduler = createFeedScheduler({
		enabled: () => true,
		intervalMinutes: () => 5,
		initialDelayMs: 10_000,
		refresh: async () => {
			refreshCalls += 1;
			last = NOW.toISOString();
			return result(1);
		},
		getLastRefreshAt: () => last,
		now: () => NOW,
		log: () => undefined,
		setTimeoutFn: ((fn: () => void, ms: number) => {
			const id = nextId++;
			timers.push({ fn, ms, kind: "timeout" });
			return makeHandle(id);
		}) as typeof setTimeout,
		clearTimeoutFn: ((id: number) => {
			cleared.push({ kind: "timeout", id });
		}) as typeof clearTimeout,
		setIntervalFn: ((fn: () => void, ms: number) => {
			const id = nextId++;
			timers.push({ fn, ms, kind: "interval" });
			return makeHandle(id);
		}) as typeof setInterval,
		clearIntervalFn: ((id: number) => {
			cleared.push({ kind: "interval", id });
		}) as typeof clearInterval,
	});
	scheduler.start();
	assert.equal(timers.length, 1);
	assert.equal(timers[0]!.kind, "timeout");
	assert.equal(timers[0]!.ms, 10_000);
	assert.ok(unrefCount >= 1, "初始定时器应 unref");

	timers[0]!.fn();
	await flush();
	assert.equal(refreshCalls, 1);
	assert.equal(timers.length, 2, "首轮检查后注册周期 interval");
	assert.equal(timers[1]!.kind, "interval");
	assert.equal(timers[1]!.ms, 5 * 60_000);
	assert.ok(unrefCount >= 2, "周期定时器应 unref");

	// 同一分钟内周期回调：上次刚刷新 < 5 分钟，不重复刷新
	timers[1]!.fn();
	await flush();
	assert.equal(refreshCalls, 1);

	// 过 6 分钟后周期回调：应刷新
	last = "2026-12-17T11:00:00.000Z";
	timers[1]!.fn();
	await flush();
	assert.equal(refreshCalls, 2);

	scheduler.stop();
	assert.ok(cleared.some((entry) => entry.kind === "interval"));
	scheduler.stop(); // 重复 stop 安全
	assert.equal(timers.filter((t) => t.kind === "interval").length, 1, "start 幂等，不重复注册");
});
