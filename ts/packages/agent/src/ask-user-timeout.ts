import { askUserTimeoutInstruction } from "./agent/turn-gate.ts";
import { approvalStore } from "./agent-approval-port.ts";
import type { ApprovalRecord } from "@lifediary/core/approval-types";

/**
 * 提问超时结算器（2026-12-02）。
 *
 * `ask_user` 的 pending 有真实的截止时间（`AGENT_ASK_USER_TIMEOUT_S`，默认 120 秒，0 = 不限制）。
 * 到点后：先按 `timeout` 结算那条 pending，**只有结算真的发生**才向会话投一条
 * 「用户在 N 秒内没有回答…自己往下做」的续跑指令。已答 / 已拒 / 已中止的记录一律不动，
 * 同一个 callId 因此最多续跑一次。
 *
 * 为什么单独成文件：扫描器要调 `continueConversation`，而 approvals / ask-user 都在它下游，
 * 直接 import 会绕成环。这里只留一个回调槽，装配关系由 index.ts 注入
 * （与 scheduled-run-deliverer / scheduled-run-handler 同一模式）。
 *
 * **审批不在此列**：blocking 审批的超时仍然按拒绝处理（fail-closed），
 * 这里只处理 `kind === "ask_user"`；绝不把"没人回答"自动当成批准。
 */

export type AskUserTimeoutHandler = (
	conversationId: number,
	text: string,
) => void | Promise<void>;

let handler: AskUserTimeoutHandler | null = null;

/** 启动装配调用一次；传 null 只给单测清理 / 探针换实现用。 */
export function installAskUserTimeoutHandler(next: AskUserTimeoutHandler | null): void {
	handler = next;
}

/** 扫描间隔：提问不是秒级实时面，5 秒足够；启动时另立即扫一次。 */
export const ASK_USER_TIMEOUT_TICK_MS = 5_000;

export interface AskUserTimeoutSweepResult {
	/** 本次真正结算成 timeout 的条数 */
	expired: number;
	/** 本次真的投出续跑指令的条数（handler 缺失 / 抛错时不计） */
	continued: number;
}

function timeoutSecondsOf(createdAt: number, deadlineAt: string): number {
	const deadline = Date.parse(deadlineAt);
	if (!Number.isFinite(deadline)) return 0;
	return Math.max(1, Math.round((deadline - createdAt) / 1000));
}

/**
 * 扫一遍到期的提问。返回本次结算 / 续跑的条数，供单测与探针断言。
 *
 * 幂等来自 `ApprovalStore.expire()`：已决记录返回 false，这里就不会再调 handler。
 * handler 抛错只 warn——提问超时本身已经结算，续跑失败不能把扫描器带崩。
 */
export function sweepAskUserTimeouts(now: number = Date.now()): AskUserTimeoutSweepResult {
	const result: AskUserTimeoutSweepResult = { expired: 0, continued: 0 };
	let due: ApprovalRecord[] = [];
	try {
		due = approvalStore()
			.pendingRecords()
			.filter((record) => {
				if (record.kind !== "ask_user" || record.status !== "pending") return false;
				const deadline = Date.parse(record.deadlineAt);
				return Number.isFinite(deadline) && deadline <= now;
			});
	} catch (error) {
		console.warn(
			`[ask-user-timeout] 读取待办失败（本轮跳过）: ${error instanceof Error ? error.message : String(error)}`,
		);
		return result;
	}

	for (const record of due) {
		if (!approvalStore().expire(record.callId, "timeout")) continue;
		result.expired += 1;
		if (!handler) {
			console.warn(`[ask-user-timeout] 会话 ${record.conversationId} 的提问已超时，但没有续跑处理器`);
			continue;
		}
		const text = askUserTimeoutInstruction(timeoutSecondsOf(record.createdAt, record.deadlineAt));
		try {
			const pending = handler(record.conversationId, text);
			result.continued += 1;
			if (pending && typeof pending.then === "function") {
				void pending.catch((error: unknown) => {
					console.warn(
						`[ask-user-timeout] 会话 ${record.conversationId} 超时续跑失败（提问已结算）: ` +
							`${error instanceof Error ? error.message : String(error)}`,
					);
				});
			}
		} catch (error) {
			console.warn(
				`[ask-user-timeout] 会话 ${record.conversationId} 超时续跑失败（提问已结算）: ` +
					`${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return result;
}

let timer: ReturnType<typeof setInterval> | null = null;

/** 启动扫描器：立即扫一次（重启后不留下永久挂起的提问），之后每 5 秒一轮。`unref` 不挂住进程。 */
export function startAskUserTimeoutWatcher(): void {
	if (timer) return;
	sweepAskUserTimeouts();
	timer = setInterval(() => {
		sweepAskUserTimeouts();
	}, ASK_USER_TIMEOUT_TICK_MS);
	timer.unref?.();
}

/** 单测 / 探针用：停掉定时器。 */
export function stopAskUserTimeoutWatcher(): void {
	if (!timer) return;
	clearInterval(timer);
	timer = null;
}
