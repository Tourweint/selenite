/**
 * 阶段 4.3 周期复盘定时器（2026-12-20）：仿 `memory-nightly.ts`。
 *
 * - 每天在 `RETROSPECTIVE_PERIODIC_AT`（缺省 04:10）检查一次；
 * - 距上次窗口游标达到 `RETROSPECTIVE_PERIODIC_DAYS`（缺省 7，0=关闭）才生成；
 * - 按项目挑窗口内已完成组；无完成工作只推进游标、不调模型、不落复盘行；
 * - 状态文件 `.data/retrospective-periodic.json`（随 LIFEDIARY_DB_PATH 同目录）记
 *   `lastRunDay / lastWindowEnd`，跨重启不重复；
 * - 启动时补跑一次（延迟 90 秒）；失败只 warn，不拖垮主循环。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { retrospectiveEnabled, retrospectivePeriodicAt, retrospectivePeriodicDays } from "@lifediary/core/flags";
import { findPeriodicWorkProjects, localDayKey, requestRetrospective, type RetrospectiveRequestDeps } from "./retrospectives.ts";
import { recoverInterruptedRetrospectives } from "./retrospectives-store.ts";

const CATCH_UP_DELAY_MS = 90_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

interface PeriodicState {
	lastRunDay: string;
	lastWindowEnd: number | null;
}

interface TimerHandle {
	unref?: () => void;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;

function statePath(env: NodeJS.ProcessEnv = process.env): string {
	const db = env.LIFEDIARY_DB_PATH?.trim();
	if (db) return join(dirname(resolve(db)), "retrospective-periodic.json");
	return resolve(".data/retrospective-periodic.json");
}

function readState(env: NodeJS.ProcessEnv = process.env): PeriodicState {
	try {
		const parsed = JSON.parse(readFileSync(statePath(env), "utf8")) as Partial<PeriodicState>;
		return {
			lastRunDay: typeof parsed.lastRunDay === "string" ? parsed.lastRunDay : "",
			lastWindowEnd:
				typeof parsed.lastWindowEnd === "number" && Number.isFinite(parsed.lastWindowEnd)
					? parsed.lastWindowEnd
					: null,
		};
	} catch {
		return { lastRunDay: "", lastWindowEnd: null };
	}
}

function writeState(state: PeriodicState, env: NodeJS.ProcessEnv = process.env): void {
	const file = statePath(env);
	const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
		renameSync(temp, file);
	} catch (error) {
		console.warn(
			`[retrospective] 周期状态落盘失败: ${error instanceof Error ? error.message.slice(0, 120) : String(error)}`,
		);
	}
}

export interface PeriodicRunDeps {
	workRoot?: string;
	requestDeps?: RetrospectiveRequestDeps;
	now?: Date;
}

export interface PeriodicRunResult {
	ran: boolean;
	reason?: "disabled" | "periodic_disabled" | "already_ran_today" | "not_due";
	generated: number;
	projects: number;
}

/** 跑一次周期检查（导出供测试 / 探针直接调用）。 */
export async function runRetrospectivePeriodic(
	now: Date = new Date(),
	deps: PeriodicRunDeps = {},
): Promise<PeriodicRunResult> {
	if (!retrospectiveEnabled()) return { ran: false, reason: "disabled", generated: 0, projects: 0 };
	const days = retrospectivePeriodicDays();
	if (days === 0) return { ran: false, reason: "periodic_disabled", generated: 0, projects: 0 };
	if (running) return { ran: false, reason: "already_ran_today", generated: 0, projects: 0 };
	const day = localDayKey(now.getTime());
	const state = readState();
	if (state.lastRunDay === day) {
		return { ran: false, reason: "already_ran_today", generated: 0, projects: 0 };
	}
	const windowEnd = now.getTime();
	if (state.lastWindowEnd !== null && windowEnd - state.lastWindowEnd < days * DAY_MS) {
		writeState({ lastRunDay: day, lastWindowEnd: state.lastWindowEnd });
		return { ran: false, reason: "not_due", generated: 0, projects: 0 };
	}
	const windowStart = state.lastWindowEnd ?? windowEnd - days * DAY_MS;
	running = true;
	let generated = 0;
	let projects = 0;
	try {
		const projectIds = findPeriodicWorkProjects({
			windowStart,
			windowEnd,
			...(deps.workRoot ? { workRoot: deps.workRoot } : {}),
		});
		projects = projectIds.length;
		for (const projectId of projectIds) {
			try {
				const result = await requestRetrospective(
					{
						triggerKind: "periodic",
						subjectType: "period",
						subjectId: projectId === "global" ? "global" : projectId,
						projectId: projectId === "global" ? null : projectId,
						windowStart,
						windowEnd,
					},
					{
						...(deps.requestDeps ?? {}),
						...(deps.workRoot ? { workRoot: deps.workRoot } : {}),
						now: windowEnd,
					},
				);
				if (result.ok && !result.skipped && result.created) generated += 1;
				if (!result.ok) {
					console.warn(
						`[retrospective] 周期生成失败 project=${projectId.slice(0, 12)} error=${result.error}`,
					);
				}
			} catch (error) {
				console.warn(
					`[retrospective] 周期生成异常 project=${projectId.slice(0, 12)}: ${error instanceof Error ? error.message.slice(0, 120) : String(error)}`,
				);
			}
		}
		console.log(
			`[retrospective] 周期检查完成 projects=${projects} generated=${generated} day=${day}`,
		);
		return { ran: true, generated, projects };
	} finally {
		running = false;
		writeState({ lastRunDay: day, lastWindowEnd: windowEnd });
	}
}

export function nextPeriodicAt(now: Date, at: string = retrospectivePeriodicAt()): Date {
	const [hourText, minuteText] = at.split(":");
	const next = new Date(now);
	next.setHours(Number(hourText), Number(minuteText), 0, 0);
	if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
	return next;
}

function schedule(delayMs: number): void {
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => {
		void runRetrospectivePeriodic()
			.catch((error: unknown) => {
				console.warn(
					`[retrospective] 周期检查异常: ${error instanceof Error ? error.message.slice(0, 120) : String(error)}`,
				);
			})
			.finally(() => {
				schedule(Math.max(1000, nextPeriodicAt(new Date()).getTime() - Date.now()));
			});
	}, Math.max(1000, delayMs));
	timer.unref?.();
}

/**
 * 启动调度（幂等）。即使 `RETROSPECTIVE_PERIODIC_DAYS=0` 也做一次重启清扫：
 * 上次进程遗留的 `generating` 标 failed(interrupted)，不自动重放。
 */
export function startRetrospectivePeriodicScheduler(): void {
	if (!retrospectiveEnabled()) return;
	try {
		const recovered = recoverInterruptedRetrospectives();
		if (recovered > 0) console.warn(`[retrospective] 重启清扫：${recovered} 条生成中复盘标为失败`);
	} catch (error) {
		console.warn(
			`[retrospective] 重启清扫失败（不影响启动）: ${error instanceof Error ? error.message.slice(0, 120) : String(error)}`,
		);
	}
	if (retrospectivePeriodicDays() === 0) return;
	if (timer) return;
	const now = new Date();
	const at = retrospectivePeriodicAt();
	const todayAt = new Date(now);
	const [hour, minute] = at.split(":").map(Number);
	todayAt.setHours(hour ?? 4, minute ?? 10, 0, 0);
	const ranToday = readState().lastRunDay === localDayKey(now.getTime());
	const delay = ranToday
		? Math.max(1000, nextPeriodicAt(now, at).getTime() - now.getTime())
		: todayAt.getTime() <= now.getTime()
			? CATCH_UP_DELAY_MS
			: Math.max(1000, todayAt.getTime() - now.getTime());
	schedule(delay);
	console.log(
		`[retrospective] 周期检查已挂：每天 ${at}，${ranToday ? "今天已跑过" : "今天待补跑"}，下次 ${new Date(Date.now() + delay).toISOString()}`,
	);
}

export function stopRetrospectivePeriodicScheduler(): void {
	if (timer) clearTimeout(timer);
	timer = null;
	running = false;
}

export function restartRetrospectivePeriodicScheduler(): void {
	stopRetrospectivePeriodicScheduler();
	startRetrospectivePeriodicScheduler();
}
