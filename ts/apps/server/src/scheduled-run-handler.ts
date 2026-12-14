/**
 * 定时主动轮的到点实现（2026-11-17）。
 *
 * 由 index.ts 装配时注入 scheduled-run-deliverer 的回调槽。单独成文件是为了解环：
 * 这里可以放心 import runPartnerTurn（它在 agent → lifecycle-harness → reminder 下游），
 * 而 reminder.ts 只认无依赖的回调槽，不反过来 import 本文件。
 *
 * 2026-12-14 定时任务专用会话：
 *   - `resolvePartnerId` 只决定人格/模型归属，不再决定落点；
 *   - 落点由 `resolveLanding` 解析（任务自己的会话优先，没有可用会话才按需建）；
 *   - `SCHEDULED_TASK_SESSION=false/0/off` 时逐字回到旧链路（canonical + persistent）。
 */

import { PROACTIVE_HIDDEN_MARKER } from "@lifediary/shared";
import { CHIEF_PARTNER_ID } from "@lifediary/agent/partner-contract.ts";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import { ensurePartnerSession, runPartnerTurn } from "@lifediary/agent/partner-runtime.ts";
import { openChat } from "@lifediary/agent/agent/session.ts";
import type { ResolvedChat } from "@lifediary/agent/agent/shared.ts";
import {
	resolveScheduledLanding as resolveTaskLanding,
	scheduledTaskSessionEnabled,
} from "@lifediary/agent/scheduled-task-session.ts";
import {
	setScheduledLandingResolver,
	setScheduledRunHandler,
	type ScheduledLanding,
	type ScheduledRunInput,
	type ScheduledRunResult,
} from "./scheduled-run-deliverer.ts";

/** 人格/模型归属：显式指定 → 建任务的会话所属执事 → 兜底总管。**不决定落点**。 */
function resolvePartnerId(input: ScheduledRunInput): string {
	if (input.partnerId) return input.partnerId;
	const fromSession = partnersStore().partnerIdOfSession(input.conversationId);
	return fromSession ?? CHIEF_PARTNER_ID;
}

function promptOf(input: ScheduledRunInput): string {
	// 触发指令：默认加隐藏标记；2026-11-17 定时任务重做后，手动新建可选"可见"，
	// 这时正文就是用户写的那段话。runPartnerTurn 会再拼 autonomous 透明头，
	// 模型靠它知道"自主"；隐藏/可见只影响回读展示，不影响模型上下文。
	return input.visible ? input.text : `${PROACTIVE_HIDDEN_MARKER}\n${input.text}`;
}

/** 旧链路：执事 canonical 主会话 + persistent。回滚开关关时逐字走这里。 */
async function runLegacy(input: ScheduledRunInput): Promise<ScheduledRunResult> {
	const partnerId = resolvePartnerId(input);
	// 先取一次 ensurePartnerSession 只为拿对外会话 id，**不重跑模型轮**；
	// 取不到就按"落点未知"记账，不影响本轮执行。2026-12-07 定时任务回复落点可见性。
	let conversationId: string | undefined;
	try {
		conversationId = (await ensurePartnerSession(partnerId))?.externalId;
	} catch (error) {
		console.warn(
			`[scheduled-run] 取落点会话失败（这一轮仍按原链路跑）: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const result = await runPartnerTurn(partnerId, promptOf(input), {
		authority: "autonomous",
		sessionMode: "persistent",
		// 到点就是要"主动说一句"，接住任务就是产出——不适用例行轮的安静契约
		// （同派活唤醒口径）；否则执事一句短话会被判 quiet 剔除，界面只剩空回复。
		quiet: false,
	});
	if (!result.ok) {
		console.warn(`[scheduled-run] 会话 ${input.conversationId} 到点跑模型失败: ${result.error ?? "未知原因"}`);
	}
	// 把结果交回 reminder.deliver / run_now 端点记账；错误原文只留在上面的服务端日志。
	return {
		ok: result.ok,
		text: result.text,
		error: result.ok ? undefined : "这一轮没跑完",
		...(conversationId ? { conversationId } : {}),
	};
}

/** 解析落点；回滚开关关 / 未配置模型 / 解析失败都返回 null。 */
async function resolveLanding(input: ScheduledRunInput): Promise<ScheduledLanding | null> {
	if (!scheduledTaskSessionEnabled()) return null;
	try {
		const result = await resolveTaskLanding({
			conversationId: input.conversationId,
			partnerId: input.partnerId,
			reminderId: input.reminderId,
			text: input.text,
		});
		if (!result) return null;
		return { internalId: result.chat.internalId, externalId: result.chat.externalId };
	} catch (error) {
		console.warn(
			`[scheduled-run] 解析任务落点失败（回退旧链路）: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return null;
	}
}

/**
 * 拿到这一轮的完整会话：
 *   - deliver 已解析并传下 landing → 重新打开（跨阶段只传 id，不带会话句柄）；
 *   - 未解析 → 现场解析；
 *   - `landingResolved` 且无 landing → 已经失败过，不再重试。
 */
async function landingChat(
	input: ScheduledRunInput,
): Promise<{ chat: ResolvedChat; externalId: string } | null> {
	if (input.landing) {
		try {
			const chat = await openChat(input.landing.externalId);
			return chat ? { chat, externalId: chat.externalId } : null;
		} catch {
			return null;
		}
	}
	if (input.landingResolved) return null;
	if (!scheduledTaskSessionEnabled()) return null;
	try {
		const result = await resolveTaskLanding({
			conversationId: input.conversationId,
			partnerId: input.partnerId,
			reminderId: input.reminderId,
			text: input.text,
		});
		return result ? { chat: result.chat, externalId: result.chat.externalId } : null;
	} catch (error) {
		console.warn(
			`[scheduled-run] 解析任务落点失败（回退旧链路）: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return null;
	}
}

/** 装配注入：到点让目标执事跑一轮自主模型；可见触发原样保留，隐藏触发加标记。 */
export function installScheduledRunHandler(): void {
	// deliver 在提交下一次任务行之前先调这里：拿到内部 id 才能把下一行绑到专用会话。
	setScheduledLandingResolver(async (input) => {
		try {
			return await resolveLanding(input);
		} catch (error) {
			console.warn(
				`[scheduled-run] 解析任务落点失败（下一次任务行不绑定）: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			return null;
		}
	});

	setScheduledRunHandler(async (input) => {
		// 回滚：逐字回到旧链路，不解析、不建会话。
		if (!scheduledTaskSessionEnabled()) return runLegacy(input);

		const landing = await landingChat(input);
		if (!landing) {
			// 解析失败：回退旧链路，并且不记落点（记 null 比记错的 canonical 诚实）。
			const fallback = await runLegacy(input);
			return { ...fallback, conversationId: undefined };
		}

		const partnerId = resolvePartnerId(input);
		const result = await runPartnerTurn(partnerId, promptOf(input), {
			authority: "autonomous",
			sessionMode: "persistent",
			quiet: false,
			// 落点已由 resolveLanding 定好；这里不再让 runPartnerTurn 打开 canonical。
			chat: landing.chat,
		});
		if (!result.ok) {
			console.warn(
				`[scheduled-run] 任务会话 ${landing.externalId} 到点跑模型失败: ${result.error ?? "未知原因"}`,
			);
		}
		return {
			ok: result.ok,
			text: result.text,
			error: result.ok ? undefined : "这一轮没跑完",
			conversationId: landing.externalId,
		};
	});
}
