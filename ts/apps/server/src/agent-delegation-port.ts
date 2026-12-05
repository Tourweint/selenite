/**
 * agent → delegation 的端口（B7，2026-12-06）。
 *
 * agent 域不直接 import delegation 的实现：有行为 / 有状态的依赖全部从这里取，
 * 装配层（index.ts）在启动时把 delegation 的真实实现注入进来。agent 侧对
 * delegation 域的值导入因此只剩「端口 -> 装配层 -> delegation」一条。
 *
 * 类型口径：事件 / 汇报 / 镜像类型在 `delegation-vocab.ts`（纯类型，双方共享）；
 * `DelegationMessages` 是 `import type`（编译期擦除，不产生运行期依赖）。
 */

import type { BgJobWakePayload } from "./bash-background.ts";
import type { DelegationMessages } from "./delegation-messages.ts";
import type {
	DelegationEvent,
	DelegationMirrorEntry,
	DelegationReport,
	WorkerConfigRuntime,
} from "./delegation-vocab.ts";

export interface AgentDelegationPort {
	/** 审批档位来源（delegation-authority 的 setter）。 */
	setApprovalLevelSource(source: () => string): void;
	workerSteerEnabled(): boolean;
	clarifyContractEnabled(): boolean;
	clarifyContractFor(partnerId: string | null): string | undefined;
	readWorkerPersona(env?: NodeJS.ProcessEnv, runtime?: WorkerConfigRuntime): string;
	chancellorWorkRoot(): string;
	/** 派活默认交给谁的运行时说明（读 `.data/executor.json`，不是纯格式化）。 */
	executorLine(): string;
	emitDelegation(conversationId: number, event: DelegationEvent): void;
	watchDelegation(conversationId: number, sink: (event: DelegationEvent) => void): () => void;
	wakeOnDelegationReport(conversationId: number, report: DelegationReport): void;
	wakeOnBgJobFinish(conversationId: number, payload: BgJobWakePayload): void;
	delegationMessages(): DelegationMessages;
	taskConversationMirror(ticketId: string, entry: DelegationMirrorEntry): void;
	mirrorTaskNotice(conversationId: number, text: string): void;
	forwardWorkerMessageAction(
		workRoot: string,
		ticketId: string,
		input: { mode: "steer" | "followUp"; text: string },
		senderConversationId?: number | null,
	): Promise<{ status: 202 | 400 | 404; body: Record<string, unknown> }>;
}

let port: AgentDelegationPort | null = null;
/**
 * `agent/lifecycle-harness.ts` 在**模块求值期**就要把 `() => policy.approvalLevel` 交给
 * delegation-authority；那一刻 index.ts 还没执行到注入点。先暂存，注入时补投。
 * 生产装配注入早于任何会读档位的调用，行为与改动前一致；其余方法未注入一律抛错。
 */
let pendingApprovalLevelSource: (() => string) | null = null;

export function setAgentDelegationPort(next: AgentDelegationPort): void {
	port = next;
	if (pendingApprovalLevelSource) {
		next.setApprovalLevelSource(pendingApprovalLevelSource);
		pendingApprovalLevelSource = null;
	}
}

export function getAgentDelegationPort(): AgentDelegationPort {
	if (!port) {
		throw new Error(
			"[agent-delegation] 装配层未注入 AgentDelegationPort：请在 index.ts 启动早期调用 setAgentDelegationPort()",
		);
	}
	return port;
}

/** 模块求值期的档位来源注册：端口已注入则直接转交，否则暂存到注入时。 */
export function registerApprovalLevelSource(source: () => string): void {
	if (port) {
		port.setApprovalLevelSource(source);
	} else {
		pendingApprovalLevelSource = source;
	}
}
