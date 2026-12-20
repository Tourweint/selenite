/**
 * agent → 外部记忆库 / 记忆抽取的端口。
 *
 * 记忆库实现（MCP 连接、配置、超时）和抽取器选择留在 server；agent 只读
 * 能力位、检索/写入结果与抽取器实例。装配层启动早期注入。
 */

import type { PersonaAskResult, PersonaWriteInput, PersonaWriteResult } from "@lifediary/core/bank-types";

export type MemoryBankActive = "builtin" | "external";
export type MemoryExtractMode = "auto" | "llm" | "rule" | "off";

/** 抽取器 / MCP 依赖的形状由实现侧约束，端口只保证可调用。 */
export type ExtractorLike = any;
export type BankDepsLike = any;

export interface AgentMemoryBankPort {
	isExternalBankActive(env?: NodeJS.ProcessEnv): boolean;
	activeBank(env?: NodeJS.ProcessEnv): MemoryBankActive;
	bankAsk(
		question: string,
		options?: { limit?: number },
		deps?: BankDepsLike,
	): Promise<PersonaAskResult>;
	bankAskLight(text: string, deps?: BankDepsLike): Promise<PersonaAskResult>;
	bankWritable(env?: NodeJS.ProcessEnv): boolean;
	bankWrite(
		input: PersonaWriteInput,
		deps?: BankDepsLike,
	): Promise<PersonaWriteResult>;
	closeMemoryBankMcp(): void;
	startBankCatalogRefresh(): void;
	bankCatalogCachedText(): string | null;
	bankReadable(env?: NodeJS.ProcessEnv): boolean;
	validTargetScope(scope: string): boolean;
}

let port: AgentMemoryBankPort | null = null;

export function setAgentMemoryBankPort(next: AgentMemoryBankPort): void {
	port = next;
}

export function getAgentMemoryBankPort(): AgentMemoryBankPort {
	if (!port) {
		throw new Error(
			"[agent] 装配层未注入 AgentMemoryBankPort：请在 index.ts 启动早期调用 setAgentMemoryBankPort()",
		);
	}
	return port;
}

export function isExternalBankActive(env?: NodeJS.ProcessEnv): boolean {
	return getAgentMemoryBankPort().isExternalBankActive(env);
}
export function activeBank(env?: NodeJS.ProcessEnv): MemoryBankActive {
	return getAgentMemoryBankPort().activeBank(env);
}
export function bankAsk(
	question: string,
	options?: { limit?: number },
	deps?: BankDepsLike,
): Promise<PersonaAskResult> {
	return getAgentMemoryBankPort().bankAsk(question, options, deps);
}
export function bankAskLight(
	text: string,
	deps?: BankDepsLike,
): Promise<PersonaAskResult> {
	return getAgentMemoryBankPort().bankAskLight(text, deps);
}
export function bankWritable(env?: NodeJS.ProcessEnv): boolean {
	return getAgentMemoryBankPort().bankWritable(env);
}
export function bankWrite(
	input: PersonaWriteInput,
	deps?: BankDepsLike,
): Promise<PersonaWriteResult> {
	return getAgentMemoryBankPort().bankWrite(input, deps);
}
export function closeMemoryBankMcp(): void {
	getAgentMemoryBankPort().closeMemoryBankMcp();
}
export function startBankCatalogRefresh(): void {
	getAgentMemoryBankPort().startBankCatalogRefresh();
}
export function bankCatalogCachedText(): string | null {
	return getAgentMemoryBankPort().bankCatalogCachedText();
}
export function bankReadable(env?: NodeJS.ProcessEnv): boolean {
	return getAgentMemoryBankPort().bankReadable(env);
}
export function validTargetScope(scope: string): boolean {
	return getAgentMemoryBankPort().validTargetScope(scope);
}
