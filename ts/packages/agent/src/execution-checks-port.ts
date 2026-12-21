/**
 * 目标模式 → 可执行验收的端口（2026-12-20 阶段 4.2）。
 *
 * 检查定义存储（主存储库三张表）与检查执行器在 apps/server；packages/agent 不反向
 * import apps。装配层启动早期注入真实实现；没注入 / 没配置检查时 goal-mode 走旧路径。
 */

import type { ExecutionCheck } from "@lifediary/shared";

export interface GoalCheckRunResultLine {
	checkKey: string;
	kind: "cmd" | "assert";
	status: "passed" | "failed" | "timeout" | "error" | "skipped";
	exitCode: number | null;
	command: string;
	timeoutMs: number;
}

export interface GoalCheckRunOutcome {
	verificationId: string | null;
	status:
		| "passed"
		| "failed"
		| "timeout"
		| "error"
		| "skipped"
		| "abandoned"
		| "running";
	attempt: number;
	reworkUsed: number;
	results: GoalCheckRunResultLine[];
}

export interface ExecutionChecksPort {
	/** 目标检查是否生效（EXECUTION_CHECKS 开且 GOAL_MODE 开） */
	goalEnabled(): boolean;
	reworkMax(): number;
	listGoalChecks(partnerId: string): ExecutionCheck[];
	saveGoalChecks(partnerId: string, checks: readonly ExecutionCheck[], projectRoot: string): void;
	clearGoalChecks(partnerId: string): void;
	runGoalChecks(input: {
		partnerId: string;
		trigger: "settle" | "rework";
		mode: "settle";
	}): Promise<GoalCheckRunOutcome>;
	updateGoalVerification(
		verificationId: string,
		patch: { reworkScheduled?: boolean; stopReason?: string | null },
	): void;
}

let port: ExecutionChecksPort | null = null;

export function setExecutionChecksPort(next: ExecutionChecksPort | null): void {
	port = next;
}

export function getExecutionChecksPort(): ExecutionChecksPort | null {
	return port;
}
