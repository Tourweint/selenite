/**
 * partners → agent 的端口（B6b）。
 *
 * partners 域不直接 import agent 的实现：行为依赖全部从这里取，装配层
 * （index.ts）在启动时把 agent 的真实实现注入进来。运行时依赖因此只剩
 * 「端口 -> 装配层 -> agent」一条，partners 侧对 `agent/` 的值导入为 0。
 *
 * 类型口径：`ChatStreamEvent` 是 `import type`（编译期擦除，不产生运行期依赖）；
 * `PartnerChat` 是消费侧结构类型，与 `agent/shared.ts` 的 `ResolvedChat` 同形。
 */

import type {
	Conversation,
	Extension,
	SettledSubmissionRecord,
} from "@earendil-works/pi-durable";
import type { MemoryEngine } from "@lifediary/memory";
import type { OutgoingPart } from "@lifediary/core/attachments";
import type { ChatStreamEvent } from "./agent/session-stream.ts";

/** 与 agent/shared.ts 的 ResolvedChat 结构一致；此处声明为消费侧结构类型。 */
export interface PartnerChat {
	conversation: Conversation;
	/** 对外 id，客户端存的是这个 */
	externalId: string;
	/** 存储内部 id，记忆作用域用它（稳定，且不对客户端暴露） */
	internalId: number;
}

/** partners 真正使用到的 chatStream 入参子集。 */
export interface PartnerChatStreamInput {
	conversation: Conversation;
	text: string;
	/**
	 * 带图消息的分段（2026-12-07 群聊附件）：有值就按 `parts` 提交，没有仍提交 `text`。
	 * `text` 始终是完整纯文本口径（日志 / 回读 / 记忆判定用）。
	 */
	parts?: OutgoingPart[];
	requestId?: string;
	onSettled?: (record: SettledSubmissionRecord, replyText?: () => Promise<string>) => void;
}

export interface PartnerAgentPort {
	chatStream(input: PartnerChatStreamInput): AsyncGenerator<ChatStreamEvent, void, unknown>;
	openOrCreateChat(
		externalId: string,
		modelRef?: { provider: string; modelId: string },
	): Promise<PartnerChat>;
	stopChat(chat: PartnerChat): Promise<void>;
	configureTaskChat(
		chat: PartnerChat,
		prompt: string,
		model?: { provider: string; modelId: string },
	): Promise<void>;
	sayInConversation(conversationId: number, text: string): Promise<boolean>;
	sessionCwd(conversationId?: number | string): string;
	conversationIsBusy(conversation: Conversation): Promise<boolean>;
	/** 记忆引擎（MEMORY_ENABLED=false 时为 null），装配时取 agent 的实例。 */
	memoryEngine: MemoryEngine | null;
	/** `lifediaryExt` 是 `let`，必须每次现读，不能用快照。 */
	lifediaryExt(): Extension | null;
}

let port: PartnerAgentPort | null = null;

export function setPartnerAgentPort(next: PartnerAgentPort): void {
	port = next;
}

export function getPartnerAgentPort(): PartnerAgentPort {
	if (!port) {
		throw new Error(
			"[partners] 装配层未注入 PartnerAgentPort：请在 index.ts 启动早期调用 setPartnerAgentPort()",
		);
	}
	return port;
}
