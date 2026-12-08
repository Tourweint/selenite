/**
 * 思考档与回话（粘滞档位 / 工具触发切换 / 会话内发言 / 派活回报）
 *
 * 2026-11-13 从 lifecycle.ts 的 L1161–L1360 整段切出；正文原文搬运，未改一行实现。
 */

import type { DelegationReport } from "../delegation-vocab.ts";
import { getAgentDelegationPort } from "../agent-delegation-port.ts";
import { agentMessageEnabled, writeAgentMessageInConversation } from "../agent-message-write.ts";
import { CHIEF_PARTNER_ID } from "../partner-contract.ts";
import { deliverReportToVisibleChiefChat } from "./chief-chat-report.ts";
import { chatModelRef, clampThinkingLevel, currentThinkingLevels, readLlmConfig } from "@lifediary/llm";
import { CTX, ResolvedChat } from "./shared.ts";
import { Context } from "@earendil-works/chord/context";
import type { Conversation, HookApi } from "@earendil-works/pi-durable";
import { ThinkingLevel, ThinkingLevelSchema, type AgentMessage } from "@lifediary/shared";
import { getHarness } from "./lifecycle-harness.ts";

const stickyLevels = new Map<number, ThinkingLevel>();

const thinkingRefused = new Set<number>();

export function stickyThinkingLevel(internalId: number): ThinkingLevel | null {
	return stickyLevels.get(internalId) ?? null;
}

export function rememberLevel(internalId: number, level: ThinkingLevel): void {
	if (level === "off") stickyLevels.delete(internalId);
	else stickyLevels.set(internalId, level);
}

function thinkingTokenLimit(): number {
	const raw = Number(process.env.AGENT_THINK_TOKEN_LIMIT);
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 4000;
}

async function lastTurnInputTokens(
	conversation: Conversation,
	context: Context,
): Promise<number | null> {
	const view = await conversation.context(context);
	for (let index = view.entries.length - 1; index >= 0; index -= 1) {
		const entry = view.entries[index];
		if (!entry || entry.kind !== "pi.assistant") continue;
		const message = entry.model?.[0] as { usage?: { input?: number } } | undefined;
		if (message && typeof message.usage?.input === "number") return message.usage.input;
	}
	return null;
}

async function switchThinkingOnTool(api: HookApi, context: Context): Promise<void> {
	// 已经切过/已判定不切的，不再碰库（每次工具调用都去 configure/读上下文是白付的）
	if (stickyThinkingLevel(api.conversationId) || thinkingRefused.has(api.conversationId)) return;
	// 2026-10-31 命名整改（方案 D11）：这个名字以前叫 AGENT_TOOL_UPGRADE，
	// 语义是"升级到更贵的模型"，会把读代码的人（包括我自己）带偏成"换模型"；
	// 现在它做的是"把思考档切上去"。旧别名 AGENT_TOOL_UPGRADE 已于 2026-11-07 删除。
	if ((process.env.AGENT_THINK_ON_TOOL ?? "on").trim().toLowerCase() === "off") {
		return;
	}

	const config = readLlmConfig();
	if (!config) return;
	// 目标档：非法值回退 low；off = "不切"，与总开关关掉同义（切一次只为了多思考）
	const wanted = thinkingToolLevel();
	if (wanted === "off") return;

	try {
		const harness = await getHarness();
		const conversation = await harness.conversation(api.conversationId as never, context);
		if (!conversation) return;
		const lastInput = await lastTurnInputTokens(conversation, context);
		const limit = thinkingTokenLimit();
		if (lastInput !== null && lastInput >= limit) {
			thinkingRefused.add(api.conversationId);
			console.log(
				`[agent] 会话 ${api.conversationId} 首次工具调用时 prompt≈${lastInput} ≥ ${limit}，保持当前档（长会话不切，方案 D3）`,
			);
			return;
		}
		// 目标档可能不在当前模型支持域（例如默认模型没有 medium）→ 按序落回
		const level = clampThinkingLevel(wanted, currentThinkingLevels());
		const target = chatModelRef(level);
		const agent = await conversation.agent(context);
		// 成对比较：同名模型换了供应商也要重配（审查 S1）
		if (agent.model?.provider === target.provider && agent.model?.modelId === target.modelId) {
			rememberLevel(api.conversationId, level);
			return;
		}
		await conversation.configure({ model: target }, context);
		rememberLevel(api.conversationId, level);
		console.log(
			`[agent] 会话 ${api.conversationId} 首次工具调用 → 档位 ${level}${
				level !== wanted ? `（${wanted} 不在支持域）` : ""
			}（prompt≈${lastInput ?? "首轮"} < ${limit}；本次前缀重算约 ${lastInput ?? "?"} token）`,
		);
	} catch (error) {
		// 切档失败不影响这一轮：大不了这轮继续按原来的档跑
		console.warn(
			`[agent] 会话 ${api.conversationId} 切思考档失败: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function thinkingToolLevel(): ThinkingLevel {
	const raw = (process.env.AGENT_THINK_TOOL_LEVEL ?? "").trim().toLowerCase();
	if (!raw) return "low";
	// 档位白名单跟 shared 契约同源（2026-11-26 增 max）
	const parsed = ThinkingLevelSchema.safeParse(raw);
	if (parsed.success) return parsed.data;
	console.warn(`[agent] AGENT_THINK_TOOL_LEVEL=${raw} 不是合法档位，按 low 处理`);
	return "low";
}

export async function sayInConversation(
	conversationId: number,
	text: string,
): Promise<boolean> {
	const harness = await getHarness();
	const conversation = await harness.conversation(conversationId as never, CTX);
	if (!conversation) return false;
	await sayInChat({ conversation, externalId: "", internalId: conversationId }, text);
	return true;
}

/**
 * 派活汇报写回宿主会话（2026-11-15 送达记账改造，方案见
 * docs/设计方案/2026-11-15-派活回信送达兜底）。
 *
 * 返回送达状态，调用方可以据此记账；不做记账的旧调用方忽略返回值即可：
 * - `"ok"`：正文已写进宿主会话；
 * - `"missing"`：宿主会话已不存在（写回永远不会再成功，记账销为"跳过"）；
 * - `"error"`：写回抛异常（留"待送达"，下次启动由补送扫描兜底）。
 *
 * 2026-12-08 双向消息 P1：带 `messageId` 的汇报写成入站 `agent.message`
 * （接收方模型看得见，方向相对本会话是 `in`）；旧路径 / 外部调用没有 messageId
 * 时退回 `sayInConversation(text)`，保证汇报不丢。控制开关 `AGENT_MESSAGE_ENABLED`。
 *
 * 2026-12-08 起旁路再投一条到用户可见的总管聊天（方案
 * docs/设计方案/2026-12-08-工人汇报到可见总管.md）：定时任务 / 自主轮的来源是
 * `partner-chief`，用户看不到；投递失败只 warn，不改变上面的返回值与销账。
 * 新路径用**同一个 messageId** 写同一封消息（不再复制文本）。
 */
export async function reportDelegationResult(
	conversationId: number,
	report: DelegationReport,
): Promise<"ok" | "missing" | "error"> {
	const agent = agentMessageEnabled() ? reportAgentMessageOf(report) : null;
	let status: "ok" | "missing" | "error";
	try {
		const delivered = agent
			? await writeAgentMessageInConversation(conversationId, { agent, direction: "in" })
			: await sayInConversation(conversationId, report.text);
		if (!delivered) {
			console.warn(`[agent] 任务 ${report.ticketId} 的会话 ${conversationId} 已不存在，跳过汇报`);
			settleReportDelivery(report, 2);
			status = "missing";
		} else {
			settleReportDelivery(report, 1);
			status = "ok";
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`[agent] 任务 ${report.ticketId} 写回会话失败: ${detail}`);
		// 留 0 不销账：正文没写进去，下次启动的补送扫描会再试一次。
		status = "error";
	}
	await forwardToVisibleChiefChat(conversationId, report, agent);
	return status;
}

/**
 * 从汇报还原成入站消息（worker → 收件人）。
 *
 * 2026-12-08 P2-B：优先用 `report.agent`（完整消息，`to` 可能是派单的执事）；
 * 旧调用方只有 `messageId` 时退回 P1 的组装（to=总管）。
 * 没有 messageId = 旧路径，返回 null。
 */
export function reportAgentMessageOf(report: DelegationReport): AgentMessage | null {
	if (report.agent) return report.agent;
	if (!report.messageId) return null;
	return {
		messageId: report.messageId,
		threadId: report.ticketId,
		from: { kind: "worker", id: report.ticketId, name: "工人" },
		to: { kind: "chief", id: CHIEF_PARTNER_ID, name: "总管" },
		messageKind: report.messageKind ?? "report",
		body: report.body ?? report.text,
		status: "delivered",
		createdAt: new Date().toISOString(),
	};
}

/**
 * 汇报补投到可见总管聊天（2026-12-08）。
 *
 * 与写回原会话并列、不是它的替代：原会话写失败也照投（那正是需要兜底的场景）。
 * 任何异常都在这里收口——投递是旁路，不能影响任务结算。
 * 新消息路径用同一个 `agent`（同一个 messageId）写同一封消息，不再复制正文。
 */
async function forwardToVisibleChiefChat(
	conversationId: number,
	report: DelegationReport,
	agent: AgentMessage | null,
): Promise<void> {
	try {
		const outcome = await deliverReportToVisibleChiefChat(
			{
				originConversationId: conversationId,
				ticketId: report.ticketId,
				phase: report.phase,
				text: report.text,
				...(agent ? { agent } : {}),
			},
			agent
				? {
						writeMessage: (id, message) =>
							writeAgentMessageInConversation(id, { agent: message, direction: "in" }),
					}
				: {},
		);
		if (outcome === "missing" || outcome === "error" || outcome === "no_target" || outcome === "empty") {
			// 只记枚举与单号；正文不落日志。
			console.warn(`[agent] 任务 ${report.ticketId} 汇报到可见总管聊天：${outcome}`);
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`[agent] 任务 ${report.ticketId} 汇报到可见总管聊天失败: ${detail.slice(0, 200)}`);
	}
}

/** 送达销账（簿记失败只 warn，不拖累汇报主流程）。 */
function settleReportDelivery(report: DelegationReport, state: 1 | 2): void {
	if (report.deliveryMessageId == null) return;
	try {
		getAgentDelegationPort().delegationMessages().markDelivery(report.deliveryMessageId, state);
	} catch (error) {
		console.warn(
			`[agent] 任务 ${report.ticketId} 送达销账失败（留待启动重扫）: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

export async function sayInChat(chat: ResolvedChat, text: string): Promise<void> {
	const at = Date.now();
	await chat.conversation.submit(
		{
			type: "write",
			entry: {
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [{ type: "text", text }],
						api: "lifediary.say",
						provider: "lifediary",
						model: "lifediary.say",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: at,
					},
				],
			},
		},
		CTX,
	);
}

export { lastTurnInputTokens, stickyLevels, switchThinkingOnTool, thinkingRefused, thinkingTokenLimit, thinkingToolLevel };
