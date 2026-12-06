/**
 * agent → 调度（提醒 / 例行 / 定时上下文 / 提醒建议）的端口。
 *
 * 提醒与例行的 durable 任务实例、引擎单例、建议文件路径都留在 server；
 * agent 只注册任务、读引擎能力与纯模型（频率/可见性/下一次触发已下沉
 * `@lifediary/core` 的 reminder-types）。装配层启动早期注入。
 */

export type SchedulerTaskLike = any;

export interface AgentSchedulerPort {
	/** 注册给 harness 的 durable 任务：提醒 + 例行。 */
	schedulerTasks(): SchedulerTaskLike[];
	/** 单个任务实例：agent 建提醒任务时传给 `tx.createTask`。 */
	reminderTask(): SchedulerTaskLike;
	routineTask(): SchedulerTaskLike;
	routineEngine(): any;
	routineSelfServiceEnabled(): boolean;
	makeReminderAdviceSaver(...args: any[]): any;
}

let port: AgentSchedulerPort | null = null;

export function setAgentSchedulerPort(next: AgentSchedulerPort): void {
	port = next;
}

export function getAgentSchedulerPort(): AgentSchedulerPort {
	if (!port) {
		throw new Error(
			"[agent] 装配层未注入 AgentSchedulerPort：请在 index.ts 启动早期调用 setAgentSchedulerPort()",
		);
	}
	return port;
}

export function schedulerTasks(): SchedulerTaskLike[] {
	return getAgentSchedulerPort().schedulerTasks();
}
export function reminderTask(): SchedulerTaskLike {
	return getAgentSchedulerPort().reminderTask();
}
export function routineTask(): SchedulerTaskLike {
	return getAgentSchedulerPort().routineTask();
}
export function routineEngine(): any {
	return getAgentSchedulerPort().routineEngine();
}
export function routineSelfServiceEnabled(): boolean {
	return getAgentSchedulerPort().routineSelfServiceEnabled();
}
export function makeReminderAdviceSaver(...args: any[]): any {
	return getAgentSchedulerPort().makeReminderAdviceSaver(...args);
}
