/**
 * 侧栏任务行的创建者归属（2026-11-15 侧栏对话按创建者分组，纯函数）。
 *
 * 单独成模块的理由：归属判定是开关无关的纯逻辑，单测要能直接测；
 * 放进 `task-chat-index.ts` 会连带拉起 agent 装配（单测会碰真实存储）。
 *
 * 口径：宿主会话对外 id 是 `partner-<id>` / `partner-<id>-side-<hex>` /
 * `partner-<id>-group-<gid>` → 该执事 uuid（走 partner-session-role 的解析器，
 * partnerId 含 `-` 也不会被拆错）；`direct=true`（前端直派：票的宿主就是这张单自己的
 * 任务专线）→ `"direct"`；其余（总管主会话 / 普通对话 / 解析不到的旧单）→ `"chief"`。
 * 真实派活落进 ticket.json 的是宿主**内部数字 id**，调用方先用 Chats.byExternal
 * 换成对外 id 再进来。
 */

// 对外 id 解析收在纯函数模块（2026-11-17 一人多会话）：canonical / side / group 三种
// partner- 前缀都归到真正的 partnerId；顺手修掉群会话被当成 `<id>-group-<gid>` 的旧 bug。
import { parsePartnerExternalId } from "@lifediary/agent/partner-session-role.ts";

export function dispatchOwnerOf(
	hostExternalId: string | null,
	direct = false,
): {
	dispatchedBy: string;
	isPartnerHost: boolean;
} {
	const parsed = parsePartnerExternalId(hostExternalId);
	if (parsed) return { dispatchedBy: parsed.partnerId, isPartnerHost: true };
	// 直派单（2026-12-08）：宿主就是专线自己，不属于总管名下。判定由调用方传入
	// （纯函数不读盘），保持单测可直接测。
	if (direct) return { dispatchedBy: "direct", isPartnerHost: false };
	return { dispatchedBy: "chief", isPartnerHost: false };
}

/** 需求首行截断长度：一行人话，长了在侧栏里也读不完 */
export const TASK_CHAT_TITLE_MAX = 60;

/**
 * 任务行标题：优先用票面自动生成的 `title`（2026-12-17），没有回落需求原文首行
 * （压空格 + 截断；空 → 占位文案）。
 */
export function taskChatTitle(prompt: string, generatedTitle?: string | null): string {
	const generated = String(generatedTitle ?? "").replace(/\s+/g, " ").trim();
	if (generated) return clipTaskChatTitle(generated);
	// 2026-11-30：派单 prompt 常用「【目标】」「【验收标准】」这类方括号头行分节，
	// 旧实现取第一行，现网侧栏标题就成了「【目标】」。现在跳过纯头行，取第一句真实需求；
	// 若头行后面同一行还有正文（`【目标】把登录页对齐`），取正文部分。
	const lines = String(prompt ?? "").split(/\r?\n/);
	for (const raw of lines) {
		const text = raw.replace(/\s+/g, " ").trim();
		if (!text) continue;
		const header = text.match(/^【[^】]{1,24}】\s*(.*)$/u);
		if (header) {
			const rest = (header[1] ?? "").trim();
			if (rest) return clipTaskChatTitle(rest);
			continue; // 纯方括号头行：跳过，继续找第一句真实需求
		}
		return clipTaskChatTitle(text);
	}
	return "（没有说明）";
}

function clipTaskChatTitle(text: string): string {
	return text.length > TASK_CHAT_TITLE_MAX ? `${text.slice(0, TASK_CHAT_TITLE_MAX)}…` : text;
}
