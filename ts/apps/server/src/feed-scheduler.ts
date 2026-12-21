/**
 * 个人动态（推荐流）可选后台定时刷新（2026-12-17 E-2）。
 *
 * 方案：`docs/设计方案/2026-12-17-Muse式个人动态（推荐流）方案.md` §4.2 / §7.3 / §9。
 * - `FEED_REFRESH_INTERVAL_MINUTES` 默认 0（关）；只有正整数才注册定时器。
 * - `FEED_ENABLED=false` 或间隔为 0：零任务、不打开 feed SQLite、不读数据源。
 * - 正数：启动后延迟 10 秒起，每隔 N 分钟检查一次；距上次成功刷新 ≥ N 分钟才跑
 *   （`refresh(false)` 自身仍单飞 + 节流）。后台异步，不阻塞启动；日志只记枚举/计数。
 */

import type { FeedRefreshResponse } from "@lifediary/shared";
import { feedEnabled, feedRefreshIntervalMinutes } from "./feed-config.ts";
import { defaultFeedRuntime, defaultFeedStore } from "./feed-api.ts";

export interface FeedSchedulerDeps {
	enabled?: () => boolean;
	intervalMinutes?: () => number;
	refresh?: (force?: boolean) => Promise<FeedRefreshResponse>;
	getLastRefreshAt?: () => string | null;
	log?: (line: string) => void;
	now?: () => Date;
	initialDelayMs?: number;
	setTimeoutFn?: typeof setTimeout;
	clearTimeoutFn?: typeof clearTimeout;
	setIntervalFn?: typeof setInterval;
	clearIntervalFn?: typeof clearInterval;
	unrefTimers?: boolean;
}

export interface FeedScheduler {
	/** 当前闸门是否允许定时（开关 + 正整数间隔）。 */
	readonly active: boolean;
	start(): void;
	stop(): void;
	tick(): Promise<void>;
}

export function createFeedScheduler(deps: FeedSchedulerDeps = {}): FeedScheduler {
	const env = process.env;
	const enabled = deps.enabled ?? (() => feedEnabled(env));
	const intervalMinutes = deps.intervalMinutes ?? (() => feedRefreshIntervalMinutes(env));
	const log = deps.log ?? ((line: string) => console.log(line));
	const now = deps.now ?? (() => new Date());
	const refresh =
		deps.refresh ?? ((force?: boolean) => defaultFeedRuntime().refresh(force));
	const getLastRefreshAt =
		deps.getLastRefreshAt ?? (() => defaultFeedStore().getMeta("last_refresh_at"));
	const initialDelayMs = deps.initialDelayMs ?? 10_000;
	const setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
	const clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
	const setIntervalFn = deps.setIntervalFn ?? setInterval;
	const clearIntervalFn = deps.clearIntervalFn ?? clearInterval;

	let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
	let intervalHandle: ReturnType<typeof setInterval> | null = null;
	let started = false;

	const isActive = (): boolean => {
		if (!enabled()) return false;
		const minutes = intervalMinutes();
		return Number.isFinite(minutes) && minutes > 0;
	};

	const maybeUnref = (handle: unknown): void => {
		if (deps.unrefTimers === false) return;
		const timer = handle as { unref?: () => void };
		if (timer && typeof timer.unref === "function") timer.unref();
	};

	const tick = async (): Promise<void> => {
		if (!isActive()) return;
		try {
			const minutes = intervalMinutes();
			const intervalMs = minutes * 60_000;
			const lastRaw = getLastRefreshAt();
			const lastMs = Date.parse(lastRaw ?? "");
			const nowMs = now().getTime();
			if (Number.isFinite(lastMs) && nowMs - lastMs < intervalMs) return;
			const result = await refresh(false);
			if (result && result.ok) {
				log(`[feed] scheduler tick added=${result.added} skipped=${result.skipped}`);
			}
		} catch {
			log("[feed] scheduler tick failed");
		}
	};

	return {
		get active(): boolean {
			return isActive();
		},
		start(): void {
			if (started || !isActive()) return;
			started = true;
			timeoutHandle = setTimeoutFn(() => {
				timeoutHandle = null;
				void tick();
				if (!started || !isActive()) return;
				intervalHandle = setIntervalFn(() => {
					void tick();
				}, Math.max(1, intervalMinutes()) * 60_000);
				maybeUnref(intervalHandle);
			}, Math.max(0, initialDelayMs));
			maybeUnref(timeoutHandle);
		},
		stop(): void {
			started = false;
			if (timeoutHandle) {
				clearTimeoutFn(timeoutHandle);
				timeoutHandle = null;
			}
			if (intervalHandle) {
				clearIntervalFn(intervalHandle);
				intervalHandle = null;
			}
		},
		tick,
	};
}

/** 生产装配：仅在 `FEED_ENABLED` 开且间隔 >0 时注册定时器；否则返回 null（零任务）。 */
export function startDefaultFeedScheduler(): FeedScheduler | null {
	const scheduler = createFeedScheduler();
	if (!scheduler.active) return null;
	scheduler.start();
	return scheduler;
}
