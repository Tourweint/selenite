/**
 * 工人主动发回的消息 → 宿主落点（2026-12-08 双向消息方案 P2-A）。
 *
 * 池 / host 的 `reply` 工具（progress / report）把 `AgentMessage` 送上事件流，
 * 经 chancellor 的 `agent_message` 事件回到这里的全局订阅（`watchAllDelegationEvents`）。
 * 两类消息都**只落库、不唤醒**：
 *
 * - owner 会话（总管 / 执事 canonical）：写 `agent.message`（接收方视角 direction=in），
 *   `writeAgentMessageInConversation` 会附带一条 `[来源]` 说明的 user 模型消息——
 *   这是"看见了"，不是"跑一轮"。progress 不该把总管从空闲里拉起来。
 * - 任务专线 `task-<ticket>`：写同一条消息的投影（方向相对专线是 out，即工人说的）。
 *
 * **唤醒只留给两类既有路径**：`question` 走 escalation（挂起 / 答复 / 唤醒总管），
 * 终态 report 走 settle 的 `wakeOnDelegationReport`。这里再唤醒一次就是重复。
 *
 * 失败只 warn，不影响工人执行：消息是旁路，执行是主链路。
 */

import { randomUUID } from "node:crypto";
import { AgentMessageSchema, type AgentMessage, type AgentParty } from "@lifediary/shared";
import {
	agentMessageEnabled,
	trackAgentMessageDelivery,
	writeAgentMessageInConversation,
} from "@lifediary/agent/agent-message-write.ts";
import { CHIEF_PARTNER_ID } from "@lifediary/agent/partner-contract.ts";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import { watchAllDelegationEvents } from "./delegation-delegation-kickoff.ts";
import type { DelegationEvent, DelegationMirrorEntry } from "./delegation-delegation-kickoff.ts";
import { isMainTaskConversation, taskConversationMirror } from "./task-conversation.ts";

/** 缺省收件人：总管。与 P1 结算路径同一口径（id 用 `CHIEF_PARTNER_ID`）。 */
export function defaultMessageOwner(): AgentParty {
	return { kind: "chief", id: CHIEF_PARTNER_ID, name: "总管" };
}

/**
 * 收件方 = 派活方会话所属执事；拿不到执事档案就总管（与 escalation 的
 * `ownerPartyOf` 同一口径）。工人消息在池进程里先按总管造，落到宿主时按真实
 * 会话改写 `to`，否则执事派单的消息行会显示成「工人 → 总管」。
 */
export function ownerPartyOf(conversationId: number): AgentParty {
	try {
		const partnerId = partnersStore().canonicalPartnerIdOfSession(conversationId);
		if (partnerId) {
			const partner = partnersStore().get(partnerId);
			if (partner) {
				return {
					kind: "partner",
					id: partner.id,
					name: partner.name,
					...(partner.domain ? { domain: partner.domain } : {}),
				};
			}
		}
	} catch {
		// 读档失败按总管：消息投影是旁路，不挡工人执行。
	}
	return defaultMessageOwner();
}

/**
 * 构造一条工人 → owner 的消息。
 *
 * `threadId = ticketId`（方案 §3：一个线程只有一张工单）；`from.id` 也用 ticketId
 * ——工人是"线程内的一个人"，线程内稳定即可。`messageId` 由调用方或这里生成，
 * 两端共享同一个 id。
 */
export function workerMessageOf(input: {
	ticketId: string;
	messageKind: "progress" | "report";
	body: string;
	owner?: AgentParty;
	messageId?: string;
	createdAt?: string;
}): AgentMessage {
	return {
		messageId: input.messageId ?? randomUUID(),
		threadId: input.ticketId,
		from: { kind: "worker", id: input.ticketId, name: "工人" },
		to: input.owner ?? defaultMessageOwner(),
		messageKind: input.messageKind,
		body: input.body,
		status: "delivered",
		createdAt: input.createdAt ?? new Date().toISOString(),
	};
}

/** 可注入的落点（单测换替身，不碰 durable / harness）。 */
export interface WorkerMessageDeps {
	writeOwner: (
		conversationId: number,
		input: { agent: AgentMessage; direction: "in"; synthesized?: boolean },
	) => Promise<boolean>;
	mirror: (ticketId: string, entry: DelegationMirrorEntry) => void;
	log: (line: string) => void;
}

export const defaultWorkerMessageDeps: WorkerMessageDeps = {
	writeOwner: (conversationId, input) => writeAgentMessageInConversation(conversationId, input),
	mirror: (ticketId, entry) => taskConversationMirror(ticketId, entry),
	log: (line) => console.warn(line),
};

type AgentMessageEvent = Extract<DelegationEvent, { type: "agent_message" }>;

/**
 * 处理一条 `agent_message` 事件（导出给单测直喂）。
 *
 * 只认「相对派活方会话的入站」+「发送者是工人」：发送方自己的 out 投影
 * 与总管 → 工人的回话不在这里重复落库。
 */
export async function handleWorkerAgentMessage(
	event: AgentMessageEvent,
	conversationId: number,
	deps: WorkerMessageDeps = defaultWorkerMessageDeps,
): Promise<void> {
	if (!agentMessageEnabled()) return;
	if (event.direction !== "in") return;
	// 终态汇报（settle）已经在 reportDelegationResult 里写回 owner 并触发唤醒；
	// 这里再写一遍就是同一 messageId 的两份条目 + 模型上下文里的两条 user。
	if (event.terminal === true) return;
	const raw = event.message as unknown;
	// 形状先校验再落库：坏消息只 warn，不把一条畸形数据写进两个 transcript。
	const parsed = AgentMessageSchema.safeParse(raw);
	if (!parsed.success) {
		deps.log(
			`[worker-message] 消息形状不对，已忽略 conversation=${conversationId}`,
		);
		return;
	}
	// 池进程先按缺省总管造消息；落到宿主时按真实会话改写收件方。
	const message = { ...parsed.data, to: ownerPartyOf(conversationId) };
	if (message.from.kind !== "worker") return;
	// 外部运行时没有真实执行 transcript，终态 report 由入口层合成（2026-12-12
	// F 第 3 档）：标记只进条目 data，`AgentMessage` 契约本身不变。
	const synthesized = event.synthesized === true;

	// settle 复用的就是这条 `reply(report)`（2026-12-12）：把「owner 是否真写下」
	// 记成 promise，交给 reportDelegationResult 判断要不要补文本。必须在第一个
	// `await` 之前登记，否则 settle 在 emit 返回后立刻查可能还看不到。
	let settleDelivery: ((delivered: boolean) => void) | null = null;
	if (message.messageKind === "report") {
		let resolveDelivery!: (delivered: boolean) => void;
		const delivery = new Promise<boolean>((resolve) => {
			resolveDelivery = resolve;
		});
		trackAgentMessageDelivery(message.messageId, delivery);
		settleDelivery = resolveDelivery;
	}

	// owner 会话 == 这张票的主 Harness 执行会话（B3b）：消息本来就在工人的
	// transcript 里，再按「入站消息」写一条 model 消息只会让工人看见自己的话
	// 被当成别人说的；只保留下面任务专线的展示投影（不带 model）。
	const ownerIsExecution = await isMainTaskConversation(conversationId, message.threadId).catch(
		() => false,
	);
	let ownerWritten = true;
	// owner 会话：失败（会话不存在 / 存储异常）只告警；投递结果交给 settle 兜底。
	try {
		if (!ownerIsExecution) {
			const written = await deps.writeOwner(conversationId, {
				agent: message,
				direction: "in",
				...(synthesized ? { synthesized: true } : {}),
			});
			if (!written) {
				ownerWritten = false;
				deps.log(
					`[worker-message] owner 会话 ${conversationId} 不存在，消息未落库 ticket=${short(message.threadId)}`,
				);
			}
		}
	} catch (error) {
		ownerWritten = false;
		deps.log(
			`[worker-message] 写 owner 会话失败 ticket=${short(message.threadId)}: ${
				error instanceof Error ? error.message.slice(0, 120) : "unknown"
			}`,
		);
	}

	let mirrorWritten = true;
	// 任务专线：同一组条目的人类可读投影；方向相对专线是 out（工人说的话）。
	try {
		deps.mirror(message.threadId, {
			kind: "message",
			text: message.body,
			entryKind: "agent.message",
			data: {
				...message,
				direction: "out",
				...(synthesized ? { synthesized: true } : {}),
			},
		});
	} catch (error) {
		mirrorWritten = false;
		deps.log(
			`[worker-message] 写任务专线失败 ticket=${short(message.threadId)}: ${
				error instanceof Error ? error.message.slice(0, 120) : "unknown"
			}`,
		);
	}

	// 「送到父会话」的口径：owner 不是执行会话时看 owner 写入；owner 就是执行
	// 会话时那条话本来就在工人上下文里，看任务专线投影。任一失败 = 未交付。
	settleDelivery?.(ownerIsExecution ? mirrorWritten : ownerWritten);
}

function short(ticketId: string): string {
	return (ticketId || "?").slice(0, 12);
}

let unsubscribe: (() => void) | null = null;

/**
 * 启动时调一次（`mount-all.ts`，紧跟 `initEscalationRouting`）。
 * 幂等；重复调用不会挂第二个订阅。
 */
export function initWorkerMessageRouting(deps: WorkerMessageDeps = defaultWorkerMessageDeps): void {
	if (unsubscribe) return;
	unsubscribe = watchAllDelegationEvents((event, conversationId) => {
		if (event.type !== "agent_message") return;
		void handleWorkerAgentMessage(event, conversationId, deps).catch((error: unknown) => {
			deps.log(
				`[worker-message] 处理失败: ${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`,
			);
		});
	});
}

/** 测试用：摘掉订阅、清掉标记（生产不需要）。 */
export function resetWorkerMessageRoutingForTest(): void {
	unsubscribe?.();
	unsubscribe = null;
}
