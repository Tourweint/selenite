/**
 * 归档列表与检索（列表 / 搜索）
 *
 * 2026-11-13 从 session.ts 的 L2262–L2457 整段切出；正文原文搬运，未改一行实现。
 * 证据引文查找 `findEvidence` 已退役（2026-11-17，方案 docs/设计方案/2026-11-17-整理建议证据引文退役.md）。
 */

import { partnersStore } from "../partner-rows.ts";
import { projectsStore } from "../projects.ts";
import { readLlmConfig } from "@lifediary/llm";
import { getHarness } from "./lifecycle.ts";
import { CTX, ChatKinds, ChatProjects, Chats } from "./shared.ts";
import { openChat } from "./session-open.ts";
import { readTranscript } from "./session-transcript.ts";
import { pruneChatMetaOrphans, readChatMeta } from "./session-meta.ts";
import type { ChatIndexEntry } from "./session-meta.ts";
import {
	archivedChatPairs,
	chatEntryOf,
	listChats,
	readChatStats,
	readConversationActivity,
} from "./session-index.ts";
import type { ChatStats, HarnessHandle } from "./session-index.ts";

/**
 * 归档条目的统计（2026-12-10）：只写过 `pi.assistant` / `agent.message` 的任务专线
 * 没有 `pi.user`，`readChatStats` 会判成 null；但归档会话只要有过条目就该在归档清单里
 * 可见（界面不能显示「还没有归档的会话」）。兜底走活动口径（user / assistant 都算），
 * 首句按「用户首句 → agent 消息 body → assistant 文本」回退；活动为空（真空白壳）仍返回 null。
 */
async function archivedChatStats(
	harness: HarnessHandle,
	internalId: number,
): Promise<ChatStats | null> {
	const stats = await readChatStats(harness, internalId);
	if (stats) return stats;
	const activity = await readConversationActivity(harness, internalId);
	if (!activity) return null;
	return {
		firstText: activity.firstText,
		turns: 0,
		createdAt: activity.createdAt,
		lastAt: activity.lastAt,
	};
}

export async function listArchivedChats(limit = 200): Promise<ChatIndexEntry[]> {
	if (!readLlmConfig()) return [];
	// 先自愈孤儿（2026-11-13）：清库后 chat-meta 里的 id 会指向不存在的会话，
	// 不剔除的话调用方拿到的 total 是 120、列表是 0 条。没有孤儿时不写文件。
	await pruneChatMetaOrphans().catch((error) => {
		console.warn(
			`[chats] 归档清单自愈失败，按现状返回: ${error instanceof Error ? error.message : String(error)}`,
		);
	});
	const harness = await getHarness();
	const chats = await harness.snapshot(Chats, CTX);
	const meta = readChatMeta();
	// 种类表读一次（与 listChats 同口径）
	const kinds = (await harness.snapshot(ChatKinds, CTX))?.byInternal ?? {};
	const chatProjects = (await harness.snapshot(ChatProjects, CTX))?.byInternal ?? {};
	// 链接表一次取快照（2026-11-17 批1）：与 listChats 同口径，chatEntryOf 自己不查库
	const links = partnersStore().sessionLinksMap();
	const byExternal = chats?.byExternal ?? {};

	const projectNames = new Map<string, string>();
	if (Object.keys(chatProjects).length > 0) {
		try {
			// 项目库读不出来就不显示项目标签，不影响归档清单本身
			for (const project of projectsStore().listProjects(true)) {
				projectNames.set(project.id, project.name);
			}
		} catch {
			/* 同上 */
		}
	}

	const entries: ChatIndexEntry[] = [];
	for (const { conversationId, internalId } of archivedChatPairs(meta.archived, byExternal)) {
		try {
			const stats = await archivedChatStats(harness, internalId);
			if (!stats) continue;
			const projectId = chatProjects[String(internalId)];
			const projectName = projectId ? projectNames.get(projectId) : undefined;
			entries.push({
				...chatEntryOf(conversationId, internalId, stats, meta, kinds, links.get(internalId)),
				archived: true,
				// 旧数据没有归档时间：按方案回退到最后一句时间（不是 0，排序才有意义）
				archivedAt: meta.archivedAt[conversationId] ?? stats.lastAt,
				...(projectId && projectName ? { projectId, projectName } : {}),
			});
		} catch (error) {
			// 单个会话读失败不该让整张归档清单失败
			console.warn(
				`[chats] 读取归档会话 ${conversationId} 失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 200;
	return entries
		.sort((a, b) => (b.archivedAt ?? b.lastAt) - (a.archivedAt ?? a.lastAt))
		.slice(0, cap);
}

export interface SearchHit {
	conversationId: string;
	/** 会话标题（没有就用首句），展示用 */
	title: string;
	role: "user" | "assistant";
	at: number;
	/** 命中处附近 ±40/80 字的片段，前端做高亮 */
	text: string;
}

export async function searchTranscripts(q: string, limit = 20): Promise<SearchHit[]> {
	const needle = q.trim().toLowerCase();
	if (needle.length < 2) return [];
	const chats = await listChats(200);
	const hits: SearchHit[] = [];
	for (const chat of chats) {
		try {
			const resolved = await openChat(chat.conversationId);
			if (!resolved) continue;
			const messages = await readTranscript(resolved, 200);
			for (const message of messages) {
				const index = message.text.toLowerCase().indexOf(needle);
				if (index === -1) continue;
				hits.push({
					conversationId: chat.conversationId,
					title: chat.title || chat.firstText,
					role: message.role,
					at: message.at,
					text: message.text.slice(Math.max(0, index - 40), index + needle.length + 80),
				});
				if (hits.length >= limit) return hits;
			}
		} catch (error) {
			// 单会话读失败不挡整查
			console.warn(
				`[search] 会话 ${chat.conversationId} 读取失败: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return hits;
}
