/**
 * 阶段 4.2：票终态后的可执行检查（旁路，不阻塞 / 不改写票终态）。
 *
 * 谁触发：delegation-start-delegation 的 settle 完成既有终态步骤后 fire-and-forget 调
 * `scheduleTicketChecksAfterTerminal`。终态字段、事件、汇报、预算/依赖钩子顺序不变。
 *
 * 失败处理：
 * - 可返工（EXECUTION_CHECKS 开 / 次数未耗尽 / TASK_CONTINUE_ENABLED 开 / 未取消 /
 *   预算未触发 / 无活跃上报）→ 走 `resumeTicketForCheckRework`（continueDone 同一条链），
 *   不写冒充主人的消息；等下一轮终态再跑 attempt+1；
 * - 停 → 证据 + 可读审计事件 + failureStreak 记一次 + 派活方系统 notice；
 * - 通过 / 停 / 清扫后复审父票汇总（barrier：子票检查收口才汇总）。
 *
 * 不抛到调用方：任何异常只 warn。
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJson, Store } from "@lifediary/chancellor/store";
import type { Ticket } from "@lifediary/chancellor/types";
import { executionCheckReworkMax, executionChecksEnabled, flagEnabled, stopLossEnabled } from "@lifediary/core/flags";
import { buildStopLine, stopLossDeduper } from "@lifediary/core/stop-loss";
import { failureStreak } from "@lifediary/core/failure-streak";
import { writeAgentMessageInConversation } from "@lifediary/agent/agent-message-write.ts";
import {
	aggregateStatus,
	buildCheckFeedback,
	reportArtifactsFromTaskDirs,
	runExecutionChecks,
	type CheckRunResult,
	type SpawnFn,
} from "./execution-checks.ts";
import {
	listSubjectChecks,
	nextAttempt,
	recordCheckResult,
	reworkUsedCount,
	startVerification,
	updateVerification,
	verificationClosed,
	sweepStaleVerifications,
} from "./execution-checks-store.ts";
import {
	emitOrchestrationState,
	evaluateTicketBudget,
	reviewParentSummaryForTicket,
	type OrchestrationRuntime,
} from "./orchestrate.ts";

export interface TicketCheckRunnerDeps {
	runtime: OrchestrationRuntime;
	enabled: boolean;
	spawnImpl?: SpawnFn;
	now?: () => number;
	env?: NodeJS.ProcessEnv;
	/** 测试注入：替换真实 continueDone 返工入口；生产缺省走 delegation-actions。 */
	rework?: (input: {
		ticketId: string;
		feedback: string;
	}) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
	/** 测试注入：绕过 deadLetterStore 取消位查询。 */
	isCanceled?: (ticketId: string) => boolean;
}

function readTicket(store: Store, ticketId: string): Ticket | null {
	return readJson<Ticket>(path.join(store.ticketDir(ticketId), "ticket.json"));
}

function taskDirsOf(store: Store, ticketId: string): string[] {
	const ticketDir = store.ticketDir(ticketId);
	const plan = readJson<{ tasks?: Array<{ slug?: string }> }>(path.join(ticketDir, "plan.json"));
	const dirs: string[] = [];
	if (Array.isArray(plan?.tasks)) {
		plan.tasks.forEach((task, index) => {
			const slug = typeof task?.slug === "string" ? task.slug : "";
			if (!slug) return;
			const seq = String(index + 1).padStart(2, "0");
			dirs.push(path.join(ticketDir, `${seq}-${slug}`));
		});
	}
	if (dirs.length === 0) {
		// 兜底：扫票目录下的 NN-* 子目录
		try {
			for (const entry of fs.readdirSync(ticketDir, { withFileTypes: true })) {
				if (entry.isDirectory() && /^\d{2}-/.test(entry.name)) {
					dirs.push(path.join(ticketDir, entry.name));
				}
			}
		} catch {
			/* ignore */
		}
	}
	return dirs;
}

function ticketRootOf(ticket: Ticket): string {
	return (
		ticket.options?.workDir?.trim() ||
		ticket.options?.project?.rootPath?.trim() ||
		""
	);
}

function outcomeSummary(results: readonly CheckRunResult[]): string {
	const failed = results.filter((r) => r.status !== "passed" && r.status !== "skipped");
	return (
		failed
			.map((r) => {
				const tag =
					r.status === "timeout"
						? "timeout"
						: r.exitCode === null
							? r.status
							: `exit=${r.exitCode}`;
				return `${r.checkKey}=${tag}`;
			})
			.join("；") || "unknown"
	);
}

async function notifyDispatcher(
	ticket: Ticket,
	ticketId: string,
	text: string,
): Promise<void> {
	try {
		const agent = {
			messageId: randomUUID(),
			threadId: ticketId,
			from: { kind: "system" as const, id: "execution-checks", name: "系统" },
			to: { kind: "chief" as const, id: "chief", name: "总管" },
			messageKind: "notice" as const,
			body: text.slice(0, 600),
			status: "delivered" as const,
			createdAt: new Date().toISOString(),
		};
		const raw = String(ticket.originConversationId ?? "").trim();
		const host = /^\d+$/.test(raw) ? Number(raw) : null;
		let taskInternalId: number | null = null;
		try {
			const mod = await import("./task-conversation.ts");
			const taskChat = await mod.ensureTaskConversation(ticketId);
			taskInternalId = taskChat?.internalId ?? null;
			if (host !== null) {
				await writeAgentMessageInConversation(host, { agent, direction: "in" });
				if (taskInternalId !== null && taskInternalId !== host) {
					await mod.appendTaskEvent(ticketId, {
						kind: "message",
						text: agent.body,
						entryKind: "agent.message",
						data: { ...agent, direction: "out" },
					});
				}
			} else if (taskInternalId !== null) {
				await writeAgentMessageInConversation(taskInternalId, { agent, direction: "in" });
			}
		} catch {
			// 通知失败不影响状态与证据
		}
	} catch {
		/* ignore */
	}
}

export function scheduleTicketChecksAfterTerminal(
	ticketId: string,
	deps: TicketCheckRunnerDeps,
): void {
	let on = false;
	try {
		on = executionChecksEnabled(deps.env);
	} catch {
		on = false;
	}
	if (!on || !ticketId) return;
	void runTicketChecksAfterTerminal(ticketId, deps).catch((error: unknown) => {
		const detail = error instanceof Error ? error.message : String(error);
		deps.runtime.log?.(`[orch] 票检查执行异常（不影响结算）: ${detail.slice(0, 160)}`);
	});
}

export async function runTicketChecksAfterTerminal(
	ticketId: string,
	deps: TicketCheckRunnerDeps,
): Promise<void> {
	const env = deps.env ?? process.env;
	const now = deps.now ?? (() => Date.now());
	if (!executionChecksEnabled(env) || !ticketId) return;
	try {
		const store = new Store(deps.runtime.workRoot);
		let ticket: Ticket | null = null;
		let taskDirs: string[] = [];
		try {
			ticket = readTicket(store, ticketId);
			if (!ticket) return;
			if (
				ticket.status !== "done" &&
				ticket.status !== "failed" &&
				ticket.status !== "needs_you" &&
				ticket.status !== "aborted"
			) {
				return;
			}
			taskDirs = taskDirsOf(store, ticketId);
		} finally {
			store.close();
		}
		const rows = listSubjectChecks("ticket", ticketId);
		if (rows.length === 0) return;
		const attempt = nextAttempt("ticket", ticketId);
		const reworkUsed = reworkUsedCount("ticket", ticketId);
		const trigger = attempt > 1 ? "rework" : "settle";
		const verificationId = startVerification("ticket", ticketId, attempt, trigger, now());
		if (!verificationId) return;
		const root = ticketRootOf(ticket);
		const results = await runExecutionChecks(
			rows.map((row) => row.spec),
			{
				root,
				reportArtifacts: () => reportArtifactsFromTaskDirs(taskDirs),
				env,
				now,
				...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}),
			},
		);
		for (const result of results) {
			recordCheckResult({
				verificationId,
				checkKey: result.checkKey,
				kind: result.kind,
				command: result.command,
				status: result.status,
				exitCode: result.exitCode,
				timeoutMs: result.timeoutMs,
				durationMs: result.durationMs,
				stdoutBytes: result.stdoutBytes,
				stderrBytes: result.stderrBytes,
				summary: result.summary,
				at: result.at,
			});
		}
		const status = aggregateStatus(results.map((r) => r.status));
		const finishedAt = now();
		const maxAttempts = executionCheckReworkMax(env) + 1;
		const baseData = {
			attempt,
			trigger,
			status,
			passed: results.filter((r) => r.status === "passed").length,
			total: results.length,
			timeout: results.filter((r) => r.status === "timeout").length,
		};

		if (status === "passed") {
			updateVerification(verificationId, {
				status,
				reworkScheduled: false,
				stopReason: null,
				finishedAt,
			});
			emitOrchestrationState(ticketId, "check_passed", baseData);
			reviewParentSummaryForTicket(ticketId, deps.runtime, deps.enabled);
			return;
		}

		emitOrchestrationState(ticketId, "check_failed", baseData);

		let canceled = false;
		try {
			if (deps.isCanceled) canceled = deps.isCanceled(ticketId);
			else {
				const jobs = await import("./delegation-jobs.ts");
				canceled = jobs.deadLetterStore().isCanceled(ticketId);
			}
		} catch {
			canceled = false;
		}
		const budget = evaluateTicketBudget(ticket);
		const budgetBlocked =
			budget !== null ||
			ticket.blockedReason === "budget" ||
			ticket.blockedReason === "budget_degraded";
		const continueOn = flagEnabled("TASK_CONTINUE_ENABLED", env);
		let activeEscalation = false;
		try {
			const esc = await import("./escalation.ts");
			activeEscalation = esc.activeEscalationOf(ticketId) !== null;
		} catch {
			activeEscalation = false;
		}
		const retryable = status === "failed" || status === "timeout";
		let stopReason: string | null = null;
		let rework = false;
		if (canceled) stopReason = "canceled";
		else if (!retryable) stopReason = status === "error" ? "error" : "not_allowed";
		else if (budgetBlocked) stopReason = "budget";
		else if (!continueOn) stopReason = "continue_disabled";
		else if (activeEscalation) stopReason = "not_allowed";
		else if (reworkUsed >= executionCheckReworkMax(env)) stopReason = "max_attempts";
		else rework = true;

		if (rework) {
			updateVerification(verificationId, {
				status,
				reworkScheduled: true,
				stopReason: null,
				finishedAt,
			});
			emitOrchestrationState(ticketId, "check_rework", {
				...baseData,
				reworkUsed: reworkUsed + 1,
				maxRework: executionCheckReworkMax(env),
			});
			const feedback = buildCheckFeedback(attempt, maxAttempts, results);
			let outcome: { ok: boolean; error?: string };
			try {
				if (deps.rework) {
					outcome = await deps.rework({ ticketId, feedback });
				} else {
					const mod = await import("./delegation-actions.ts");
					outcome = await mod.resumeTicketForCheckRework({ ticketId, feedback });
				}
			} catch {
				outcome = { ok: false, error: "rework_failed" };
			}
			if (outcome.ok) return;
			// 返工没起起来 → 按停收口（不改写票终态）
			updateVerification(verificationId, {
				reworkScheduled: false,
				stopReason: "error",
				finishedAt: now(),
			});
			emitOrchestrationState(ticketId, "check_stopped", {
				...baseData,
				stopReason: "error",
			});
			await finishStopped(ticket, ticketId, attempt, maxAttempts, status, results, deps, "error");
			reviewParentSummaryForTicket(ticketId, deps.runtime, deps.enabled);
			return;
		}

		const finalStop = stopReason ?? "error";
		updateVerification(verificationId, {
			status,
			reworkScheduled: false,
			stopReason: finalStop,
			finishedAt: now(),
		});
		emitOrchestrationState(ticketId, "check_stopped", {
			...baseData,
			stopReason: finalStop,
		});
		await finishStopped(
			ticket,
			ticketId,
			attempt,
			maxAttempts,
			status,
			results,
			deps,
			finalStop,
		);
		reviewParentSummaryForTicket(ticketId, deps.runtime, deps.enabled);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		deps.runtime.log?.(`[orch] 票检查异常（不影响结算）: ${detail.slice(0, 160)}`);
	}
}

async function finishStopped(
	ticket: Ticket,
	ticketId: string,
	attempt: number,
	maxAttempts: number,
	status: string,
	results: readonly CheckRunResult[],
	deps: TicketCheckRunnerDeps,
	stopReason: string,
): Promise<void> {
	if (stopReason !== "canceled") {
		if (status === "failed" || status === "timeout" || status === "error") {
			try {
				failureStreak().recordFailure(ticket.options?.domain || "worker", "unresolved");
			} catch {
				/* ignore */
			}
		}
		const rawBody = `检查未通过（${attempt}/${maxAttempts} 次）：${outcomeSummary(results)}；stop=${stopReason}`;
		if (!stopLossEnabled()) {
			await notifyDispatcher(ticket, ticketId, rawBody);
			return;
		}
		// 阶段 4.4：票检查停点收敛到统一停止入口（同一停点只发一条；正文保持 4.2 模板）。
		if (!stopLossDeduper.shouldReport(`ticket-check:${ticketId}:stopped:${attempt}`)) return;
		await notifyDispatcher(
			ticket,
			ticketId,
			buildStopLine({ cause: "check_failed", note: rawBody }),
		);
	}
}

/** 测试用：验证某子票是否已收口（复用 store 的判断）。 */
export function ticketChecksClosedForTest(ticketId: string): boolean {
	return verificationClosed("ticket", ticketId);
}

/**
 * 启动清扫：把上一进程留下的 running 验证标 abandoned，不自动重放；
 * 受影响父票复审汇总（幂等）。返回清扫的验证数（按主体计）。
 */
export async function sweepStaleChecksOnStartup(
	runtime: OrchestrationRuntime,
): Promise<number> {
	const affected = sweepStaleVerifications();
	if (affected.length === 0) return 0;
	for (const item of affected) {
		if (item.subjectType !== "ticket") continue;
		if (!flagEnabled("ORCHESTRATION_ENABLED")) continue;
		reviewParentSummaryForTicket(item.subjectId, runtime, true);
	}
	return affected.length;
}
