/**
 * 永久删除「真删」端口（2026-12-21）。
 *
 * 会话删除在 agent 包，记忆晋升建议表 `memory_promotion_suggestions` 在 server 的
 * `promotion-store.ts`。这里只留一个窄端口：agent 删完会话作用域记忆后把被删记忆 id
 * 交给装配层注入的实现 best-effort 清掉指向它们的晋升建议行。
 * 端口未注入时跳过（不影响删除主链路）。
 */

export interface DurableDeletePurgePort {
	/** 按被删记忆 id 清晋升建议行（source_id / result_id 命中），返回删除条数。 */
	purgePromotionRowsByMemoryIds(memoryIds: readonly string[]): number;
}

let port: DurableDeletePurgePort | null = null;

export function setDurableDeletePurgePort(next: DurableDeletePurgePort | null): void {
	port = next;
}

export function getDurableDeletePurgePort(): DurableDeletePurgePort | null {
	return port;
}
