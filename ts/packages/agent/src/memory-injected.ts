/**
 * 本轮已注入记忆的正文快照（2026-11-26 注入 / 召回去重；2026-12-20 阶段3.3 加 records）。
 *
 * 为什么需要：每轮自动召回会把同一批高重要度的偏好 / 事实注入到请求尾部；模型再调
 * `recall` 时，召回链路不知道"这些已经在上文里"，默认 limit=5 又会原样返回同一批
 * （用户实测两次查询同样五条）。这里只记**真正渲染进上文的正文**，recall 工具按正文
 * 子串把已注入的条目剔掉，不靠模型自觉"信任注入"。
 *
 * 为什么加 records：上下文页要逐条列出"到底注入了哪几条"（类型 / 来源 / 日期 / 正文），
 * 并复用记忆库既有端点标过时 / 删除。records 只在 `MEMORY_INJECT_TRACE` 开着时由装配层传入
 * （关掉则恒空，页面退回一行正文），不把 id 写进 prompt。
 *
 * 生命周期：每次注入覆盖；注入为空 / 自动注入被关时清掉；进程重启自然清空。
 */

import type { InjectedMemoryRecord } from "@lifediary/memory";

export interface InjectedMemorySnapshot {
	text: string;
	records: InjectedMemoryRecord[];
}

const injectedSnapshots = new Map<number, InjectedMemorySnapshot>();

/**
 * 记下这一轮真正注入的正文与记录；空串 = 清掉（不能拿上一次的旧快照继续剔）。
 * `records` 默认空数组（兼容只记正文的旧调用 / 回滚开关关闭时）。
 */
export function noteInjectedMemoryText(
	conversationId: number,
	text: string,
	records: InjectedMemoryRecord[] = [],
): void {
	const value = text.trim();
	if (!value) {
		injectedSnapshots.delete(conversationId);
		return;
	}
	injectedSnapshots.set(conversationId, {
		text: value,
		records: records.map((record) => ({ ...record })),
	});
}

/** 自动注入被关 / 本轮没注入时清掉，避免拿旧快照误剔。 */
export function clearInjectedMemoryText(conversationId: number): void {
	injectedSnapshots.delete(conversationId);
}

export function injectedMemoryTextOf(conversationId: number): string {
	return injectedSnapshots.get(conversationId)?.text ?? "";
}

/** 本轮真正渲染成功的记忆记录（开关关 / 没注入 = 空数组）。 */
export function injectedMemoryRecordsOf(conversationId: number): InjectedMemoryRecord[] {
	return injectedSnapshots.get(conversationId)?.records ?? [];
}

/** 正文 + 记录的整份快照（给上下文检查用，避免两次取值拿到不同轮次）。 */
export function injectedMemorySnapshotOf(conversationId: number): InjectedMemorySnapshot {
	return injectedSnapshots.get(conversationId) ?? { text: "", records: [] };
}

/** 与注入层同口径：换行压成空格、首尾去空白，正文按整条比对。 */
function flat(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * 剔除本轮已经注入过的命中：注入行里逐字包含这条正文（含项目标注前缀，不影响包含关系）。
 *
 * `proactive` 分组会把正文截到 80 字再加省略号，这类条目按全文匹配不到、会照旧返回；
 * 它是「也许值得提起」的小概率路径，不为了它放宽成前缀匹配（前缀匹配会误杀同主题条目）。
 */
export function dropInjectedHits<T extends { record: { content: string } }>(
	hits: readonly T[],
	injectedText: string,
): T[] {
	if (!injectedText.trim()) return [...hits];
	const haystack = flat(injectedText);
	return hits.filter((hit) => {
		const body = flat(hit.record.content);
		return !body || !haystack.includes(body);
	});
}
