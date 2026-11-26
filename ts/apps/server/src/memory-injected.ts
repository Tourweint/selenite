/**
 * 本轮已注入记忆的正文快照（2026-11-26 注入 / 召回去重）。
 *
 * 为什么需要：每轮自动召回会把同一批高重要度的偏好 / 事实注入到请求尾部；模型再调
 * `recall` 时，召回链路不知道"这些已经在上文里"，默认 limit=5 又会原样返回同一批
 * （用户实测两次查询同样五条）。这里只记**真正渲染进上文的正文**，recall 工具按正文
 * 子串把已注入的条目剔掉，不靠模型自觉"信任注入"。
 *
 * 只存字符串、不存 id：注入层与工具层在同一个进程里，记忆包不必为此改契约。
 * 生命周期：每次注入覆盖；注入为空 / 自动注入被关时清掉；进程重启自然清空。
 */

const injectedTexts = new Map<number, string>();

/** 记下这一轮真正注入的正文；空串 = 清掉（不能拿上一次的旧快照继续剔）。 */
export function noteInjectedMemoryText(conversationId: number, text: string): void {
	const value = text.trim();
	if (!value) {
		injectedTexts.delete(conversationId);
		return;
	}
	injectedTexts.set(conversationId, value);
}

/** 自动注入被关 / 本轮没注入时清掉，避免拿旧快照误剔。 */
export function clearInjectedMemoryText(conversationId: number): void {
	injectedTexts.delete(conversationId);
}

export function injectedMemoryTextOf(conversationId: number): string {
	return injectedTexts.get(conversationId) ?? "";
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
