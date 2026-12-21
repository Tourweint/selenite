/**
 * 阶段 4.2：把 apps/server 的检查存储 / 执行器接进 packages/agent 的目标模式端口。
 * 装配层（index.ts / 测试支持）启动早期调用 installExecutionChecksPort()。
 */

import { goalExecutionChecksEnabled, executionCheckReworkMax } from "@lifediary/core/flags";
import type { ExecutionCheck } from "@lifediary/shared";
import { setExecutionChecksPort } from "@lifediary/agent/execution-checks-port.ts";
import {
	aggregateStatus,
	runExecutionChecks,
	type SpawnFn,
} from "./execution-checks.ts";
import {
	deleteSubjectChecks,
	listSubjectChecks,
	nextAttempt,
	recordCheckResult,
	reworkUsedCount,
	saveSubjectChecks,
	startVerification,
	updateVerification,
} from "./execution-checks-store.ts";

let spawnOverride: SpawnFn | null = null;

/** 测试用：注入假 spawn（生产不调用）。 */
export function setExecutionChecksSpawnForTest(spawn: SpawnFn | null): void {
	spawnOverride = spawn;
}

function publicCheck(spec: ExecutionCheck & { projectRoot?: string }): ExecutionCheck {
	if (spec.kind === "cmd") {
		return {
			kind: "cmd",
			key: spec.key,
			argv: [...spec.argv],
			...(spec.cwd ? { cwd: spec.cwd } : {}),
			...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
		};
	}
	return {
		kind: "assert",
		key: spec.key,
		op: spec.op,
		...(spec.path ? { path: spec.path } : {}),
	};
}

export function installExecutionChecksPort(): void {
	setExecutionChecksPort({
		goalEnabled: () => goalExecutionChecksEnabled(),
		reworkMax: () => executionCheckReworkMax(),
		listGoalChecks(partnerId) {
			if (!goalExecutionChecksEnabled()) return [];
			return listSubjectChecks("goal", partnerId).map((row) => publicCheck(row.spec));
		},
		saveGoalChecks(partnerId, checks, projectRoot) {
			if (!goalExecutionChecksEnabled()) return;
			saveSubjectChecks(
				"goal",
				partnerId,
				checks.map((check) => ({ check })),
				{ ...(projectRoot ? { projectRoot } : {}) },
			);
		},
		clearGoalChecks(partnerId) {
			deleteSubjectChecks("goal", partnerId);
		},
		async runGoalChecks(input) {
			if (!goalExecutionChecksEnabled()) {
				return {
					verificationId: null,
					status: "skipped",
					attempt: 1,
					reworkUsed: 0,
					results: [],
				};
			}
			const rows = listSubjectChecks("goal", input.partnerId);
			if (rows.length === 0) {
				return {
					verificationId: null,
					status: "skipped",
					attempt: 1,
					reworkUsed: 0,
					results: [],
				};
			}
			const attempt = nextAttempt("goal", input.partnerId);
			const reworkUsed = reworkUsedCount("goal", input.partnerId);
			const trigger = attempt > 1 ? "rework" : "settle";
			const verificationId = startVerification("goal", input.partnerId, attempt, trigger);
			const root = rows.find((row) => row.spec.projectRoot)?.spec.projectRoot ?? "";
			const results = await runExecutionChecks(
				rows.map((row) => row.spec),
				{
					root,
					env: process.env,
					...(spawnOverride ? { spawnImpl: spawnOverride } : {}),
				},
			);
			if (verificationId) {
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
				updateVerification(verificationId, {
					status,
					finishedAt: Date.now(),
				});
				return {
					verificationId,
					status,
					attempt,
					reworkUsed,
					results: results.map((r) => ({
						checkKey: r.checkKey,
						kind: r.kind,
						status: r.status,
						exitCode: r.exitCode,
						command: r.command,
						timeoutMs: r.timeoutMs,
					})),
				};
			}
			return {
				verificationId: null,
				status: aggregateStatus(results.map((r) => r.status)),
				attempt,
				reworkUsed,
				results: results.map((r) => ({
					checkKey: r.checkKey,
					kind: r.kind,
					status: r.status,
					exitCode: r.exitCode,
					command: r.command,
					timeoutMs: r.timeoutMs,
				})),
			};
		},
		updateGoalVerification(verificationId, patch) {
			updateVerification(verificationId, {
				...(patch.reworkScheduled !== undefined
					? { reworkScheduled: patch.reworkScheduled }
					: {}),
				...(patch.stopReason !== undefined ? { stopReason: patch.stopReason } : {}),
			});
		},
	});
}
