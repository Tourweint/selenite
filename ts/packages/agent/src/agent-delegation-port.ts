/**
 * agent → delegation 的端口（B7，2026-12-06）。
 *
 * agent 域不直接 import delegation 的实现：有行为 / 有状态的依赖全部从这里取，
 * 装配层（index.ts）在启动时把 delegation 的真实实现注入进来。agent 侧对
 * delegation 域的值导入因此只剩「端口 -> 装配层 -> delegation」一条。
 *
 * 类型口径：事件 / 汇报 / 镜像类型在 `delegation-vocab.ts`（纯类型，双方共享）。
 */

import type {
	DelegationEvent,
	DelegationReport,
	WorkerConfigRuntime,
} from "./delegation-vocab.ts";

/** 后台任务唤醒载荷的消费侧形状（实现侧有自己的完整类型）。 */
export type DelegationBgJobWakePayload = any;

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
	/**
	 * 2026-12-10 收敛：这张单当前有没有活跃上报。
	 * settle 时用它避免为「提问结束本轮」的单再写一条汇报、再唤醒一次（问题已单独送达）。
	 */
	hasActiveEscalation(ticketId: string): boolean;
	wakeOnBgJobFinish(conversationId: number, payload: DelegationBgJobWakePayload): void;
	forwardWorkerMessageAction(
		workRoot: string,
		ticketId: string,
		input: { mode: "steer" | "followUp"; text: string },
		senderConversationId?: number | null,
	): Promise<{ status: 202 | 400 | 404; body: Record<string, unknown> }>;
	/** 项目是否还有在途派单（project-api 删除前守卫）。 */
	projectHasInFlightTickets(workRoot: string, projectId: string): boolean;
	/** worker 任务档案段（context-defaults 的 worker 预览）。 */
	buildTaskProfileSections(input: any): any[];
	/** 生效的禁用的注入段（worker-context disabled；编辑开关关/未配置 = 空）。 */
	workerContextDisabled(env?: NodeJS.ProcessEnv, runtime?: WorkerConfigRuntime): string[];
	/** 池工具目录（context-defaults 的 worker 工具清单）。 */
	poolToolCatalog(): any[];
	/** worker 工具载荷（context-defaults 的 worker 预览）。 */
	workerToolsPayload(env?: NodeJS.ProcessEnv, runtime?: WorkerConfigRuntime): any;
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

// 与 delegation 实现同名同形的代理出口：agent 内部模块只改 import 路径。
export function emitDelegation(
	conversationId: number,
	event: DelegationEvent,
): void {
	getAgentDelegationPort().emitDelegation(conversationId, event);
}

export function chancellorWorkRoot(): string {
	return getAgentDelegationPort().chancellorWorkRoot();
}

export function projectHasInFlightTickets(
	workRoot: string,
	projectId: string,
): boolean {
	return getAgentDelegationPort().projectHasInFlightTickets(workRoot, projectId);
}

export function buildTaskProfileSections(input: any): any[] {
	return getAgentDelegationPort().buildTaskProfileSections(input);
}

export function workerContextDisabled(
	env?: NodeJS.ProcessEnv,
	runtime?: WorkerConfigRuntime,
): string[] {
	return getAgentDelegationPort().workerContextDisabled(env, runtime);
}

export function poolToolCatalog(): any[] {
	return getAgentDelegationPort().poolToolCatalog();
}

export function workerToolsPayload(
	env?: NodeJS.ProcessEnv,
	runtime?: WorkerConfigRuntime,
): any {
	return getAgentDelegationPort().workerToolsPayload(env, runtime);
}
