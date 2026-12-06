/**
 * agent → 工具运行时（创建工具表 / MCP 工具 / 后台 bash / 工具用量 / 事件日志）的端口。
 *
 * 这些模块持有进程内状态或直接驱动 MCP / 子进程，属于工具面实现，留在 server；
 * agent 只经端口取用。装配层启动早期注入。
 *
 * 纯工具底座（能力声明 / 审批判定 / 结果包装 / 投影 / 分组 / 按需池）已搬到
 * `@lifediary/tools`，不在此端口里。
 */

import type { ToolRegistration } from "@earendil-works/pi-durable";

export type ToolDepsLike = any;
export type BgJobRecordLike = any;
export type BgJobWakePayload = any;
export type GlobalAgentEventLike = any;

/** 时间线存储行的消费侧形状（storage-tables 的 StoredTimelineRow）。 */
export interface StoredTimelineRow {
	n?: number;
	at: string;
	turnId: string;
	conversationId?: number;
	kind: string;
	name?: string;
	ok?: boolean;
	count?: number;
	ms?: number;
	chars?: number;
}

export interface AgentToolsPort {
	createTools(deps: ToolDepsLike): ToolRegistration[];
	loadMcpTools(): Promise<ToolRegistration[]>;
	bgJobWakePayload(
		record: BgJobRecordLike,
		tail: string,
		status: "done" | "failed" | "running",
	): BgJobWakePayload;
	canceledResult(message: string): BgJobWakePayload;
	moveToBackground(input: BgJobRecordLike): { message: string; record?: BgJobRecordLike };
	replacedResult(message: string): BgJobWakePayload;
	timeoutSecondsFromResult(result: unknown): number | null;
	recordToolUse(name: string, ok: boolean): void;
	emitEvent(event: GlobalAgentEventLike): void;
	appendTimelineRow(row: StoredTimelineRow): void;
	listTimelineByTurn(turnId: string): StoredTimelineRow[];
	backfillTimeline(file: string): number;
}

let port: AgentToolsPort | null = null;

export function setAgentToolsPort(next: AgentToolsPort): void {
	port = next;
}

export function getAgentToolsPort(): AgentToolsPort {
	if (!port) {
		throw new Error(
			"[agent] 装配层未注入 AgentToolsPort：请在 index.ts 启动早期调用 setAgentToolsPort()",
		);
	}
	return port;
}

export function createTools(deps: ToolDepsLike): ToolRegistration[] {
	return getAgentToolsPort().createTools(deps);
}
export function loadMcpTools(): Promise<ToolRegistration[]> {
	return getAgentToolsPort().loadMcpTools();
}
export function bgJobWakePayload(
	record: BgJobRecordLike,
	tail: string,
	status: "done" | "failed" | "running",
): BgJobWakePayload {
	return getAgentToolsPort().bgJobWakePayload(record, tail, status);
}
export function canceledResult(message: string): BgJobWakePayload {
	return getAgentToolsPort().canceledResult(message);
}
export function moveToBackground(input: BgJobRecordLike): {
	message: string;
	record?: BgJobRecordLike;
} {
	return getAgentToolsPort().moveToBackground(input);
}
export function replacedResult(message: string): BgJobWakePayload {
	return getAgentToolsPort().replacedResult(message);
}
export function timeoutSecondsFromResult(result: unknown): number | null {
	return getAgentToolsPort().timeoutSecondsFromResult(result);
}
export function recordToolUse(name: string, ok: boolean): void {
	getAgentToolsPort().recordToolUse(name, ok);
}
export function emitEvent(event: GlobalAgentEventLike): void {
	getAgentToolsPort().emitEvent(event);
}
export function appendTimelineRow(row: StoredTimelineRow): void {
	getAgentToolsPort().appendTimelineRow(row);
}
export function listTimelineByTurn(turnId: string): StoredTimelineRow[] {
	return getAgentToolsPort().listTimelineByTurn(turnId);
}
export function backfillTimeline(file: string): number {
	return getAgentToolsPort().backfillTimeline(file);
}
