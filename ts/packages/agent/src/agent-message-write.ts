/**
 * Agent 消息写入缝（2026-12-08 双向消息方案 P1）。
 *
 * P0 的 `agent-message.ts` 只生成条目形状；这里负责**提交到 durable**：
 *
 * - `direction === "in"`：接收方。除条目本身外再写一条 user 模型消息，
 *   让接收方模型看见"谁对我说了什么"；正文只放原话，来源由一句 `[来源]` 说明。
 * - `direction === "out"`：发送方。**不写 model**——发送动作本身是工具调用，
 *   工具结果已经回了 ack；再塞一条 assistant 只会让同一句话进两次上下文。
 *
 * 界面永远读 `agent.body`，不要用这句模型侧文案。
 *
 * 回滚：`AGENT_MESSAGE_ENABLED=false` / `0` / `off`（大小写不敏感）时，调用方
 * 走旧文本路径；本模块自身不做判定（判在调用点，写入口保持纯粹）。
 */

import type { AgentMessage } from "@lifediary/shared";
import type { EntryDraft } from "@earendil-works/pi-durable";
import { agentMessageEntryOf } from "./agent-message.ts";
import { CTX, type ResolvedChat } from "./agent/shared.ts";

/**
 * 回滚开关：缺省开；`false` / `0` / `off` 才关（与 `CHIEF_CHAT_REPORT` 同款）。
 * 每次调用懒读 env，改完即生效。
 */
export function agentMessageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.AGENT_MESSAGE_ENABLED ?? "").trim().toLowerCase();
	return !(raw === "false" || raw === "0" || raw === "off");
}

/**
 * 模型侧正文：只给接收方模型看，界面不要用。
 *
 * 正文原话在前、来源说明在前置一行，避免模型把"谁说的"当成用户自己的话。
 */
export function agentMessageModelText(agent: AgentMessage): string {
	return `[来源] 这条来自「${agent.from.name}」（${agent.from.kind}），不是主人本人输入。\n\n${agent.body}`;
}

/** 一条消息写进一个已解析的会话。失败抛给调用方。 */
export async function writeAgentMessageInChat(
	chat: ResolvedChat,
	input: { agent: AgentMessage; direction: "in" | "out" },
): Promise<void> {
	const shape = agentMessageEntryOf(input.agent, input.direction);
	const entry = {
		kind: shape.kind,
		// 条目 data 只允许 JSON 值；这里来自已校验的 AgentMessage，形状确定可序列化。
		data: shape.data as never,
		...(input.direction === "in"
			? {
					model: [
						{
							role: "user" as const,
							content: agentMessageModelText(input.agent),
							timestamp: Date.parse(input.agent.createdAt) || Date.now(),
						},
					],
				}
			: {}),
	} satisfies EntryDraft;
	await chat.conversation.submit({ type: "write", entry }, CTX);
}

/** 测试注入口：把「按内部 id 打开会话」换成替身（生产不传）。 */
export interface AgentMessageWriteDeps {
	openChat?: (conversationId: number) => Promise<ResolvedChat | null>;
}

async function openConversation(conversationId: number): Promise<ResolvedChat | null> {
	// 动态 import：lifecycle-harness → lifecycle-thinking → 本模块，静态引进来会成环。
	const { getHarness } = await import("./agent/lifecycle-harness.ts");
	const harness = await getHarness();
	const conversation = await harness.conversation(conversationId as never, CTX);
	if (!conversation) return null;
	return { conversation, externalId: "", internalId: conversationId };
}

/**
 * 按内部会话 id 写一条消息。会话不存在返回 `false`，**不抛**（与
 * `sayInConversation` 同一口径）；其它失败照常抛给调用方记账。
 */
export async function writeAgentMessageInConversation(
	conversationId: number,
	input: { agent: AgentMessage; direction: "in" | "out" },
	deps: AgentMessageWriteDeps = {},
): Promise<boolean> {
	const chat = await (deps.openChat ?? openConversation)(conversationId);
	if (!chat) return false;
	await writeAgentMessageInChat(chat, input);
	return true;
}
