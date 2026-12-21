/**
 * delegation-start-delegation
 *
 * 2026-11-14 从 delegation.ts 的 L532–L895 整段切出；正文原文搬运，未改一行实现。
 * 内含：startDelegation
 */

import { ChancellorEvent, ChancellorRequest, TicketResult } from "@lifediary/chancellor";
import type { EmployeePermission, EmployeeProfile } from "@lifediary/chancellor/types";
import { CHIEF_PARTNER_ID } from "@lifediary/agent/partner-contract.ts";
import { agentMessageDeliveryOf, agentMessageEnabled } from "@lifediary/agent/agent-message-write.ts";
import { randomUUID } from "node:crypto";
import { TAKEOVER_HINT_TEXT as TAKEOVER_HINT } from "@lifediary/core/stop-loss";
import { authorityRecheckEnabled, recheckAuthority } from "./delegation-authority.ts";
import {
	executorForDelegation,
	ticketWorkerOf,
	EXECUTOR_KIND_INFO,
	RUNTIME_EXECUTOR_KINDS,
	DEPLOYMENT_EXECUTOR_KINDS,
	type CustomExecutorDef,
	type ExecutorKind,
} from "./executor-config.ts";
import { POOL_TOOL_NAMES } from "@lifediary/chancellor/work-task-profile";
import { isAcpTargetKind } from "@lifediary/chancellor/employee/acp/targets";
import type { WorkerProfileSnapshot } from "@lifediary/chancellor/types";
import { failureStreak, takeoverHintEnabled } from "@lifediary/core/failure-streak";
import { noteWorkSettlementForConversation } from "@lifediary/agent/partner-living.ts";
import { WorkStatus } from "@lifediary/agent/work-record.ts";
import { AgentMessageSchema, DelegationPhase, type AgentMessage } from "@lifediary/shared";
import {
	chancellorWorkRoot,
	formatReport,
	truncate,
	type DelegationSenderKind,
} from "./delegation-delegation-kickoff.ts";
import type { DelegationKickoff, DelegationReport, DelegationRuntime } from "./delegation-delegation-kickoff.ts";
import { registerTicketAbort, unregisterTicketAbort } from "./worker-control.ts";
import { executionChecksEnabled, flagEnabled, stopLossEnabled } from "@lifediary/core/flags";
import { emitEvent } from "./event-log.ts";
import { budgetNoticeLine, onTicketTerminal } from "./orchestrate.ts";
import { firstInputOf } from "./pool/run-ticket.ts";
import {
	executorIsExternalKind,
	isExternalTicketId,
	recordExternalTaskInput,
	recordExternalTaskReport,
} from "./external-task-record.ts";
import { saveSubjectChecks } from "./execution-checks-store.ts";
import { scheduleTicketChecksAfterTerminal } from "./execution-check-runner.ts";
import { recordTaskBillEvent, recordTaskBillSettle } from "./task-bill.ts";

/** 输入作者推导：主人 → human；执事 → partner；总管 → chief；其余缺省保持旧文案。 */
function authorOfSender(
	sender: { kind: DelegationSenderKind; name: string; id?: string } | undefined,
): { kind: "human" | "chief" | "partner"; name: string; id?: string } | undefined {
	if (!sender) return undefined;
	if (sender.name === "主人") return { kind: "human", name: "主人" };
	if (sender.kind === "partner") {
		return { kind: "partner", name: sender.name, ...(sender.id ? { id: sender.id } : {}) };
	}
	if (sender.kind === "chief") {
		return {
			kind: "chief",
			name: sender.name || "总管",
			...(sender.id ? { id: sender.id } : {}),
		};
	}
	return undefined;
}

export function startDelegation(
	kick: DelegationKickoff,
	runtime: DelegationRuntime,
): {
	ticketId: string;
	outcome: Promise<TicketResult>;
	/** 续跑被拒、已改派新单（单号对不上，不能当成续跑成功）。 */
	fellBack: boolean;
	/** 新单实际用的执行器（2026-11-16）：续跑不返回，沿用原单。 */
	executor?: {
		employee: ExecutorKind;
		profile: EmployeeProfile;
		/** 自定义 CLI 的完整定义快照（2026-12-05）；内置执行器不落这个键。 */
		custom?: CustomExecutorDef;
	};
	/**
	 * 派出去的那条 Agent 消息 id（2026-12-08 P1，纯增量）。
	 * `AGENT_MESSAGE_ENABLED=false`、没有 sender、或单号没出来时缺省。
	 */
	messageId?: string;
} {
	let ticketId = "";
	let total = 0;
	let done = 0;
	let current = "";
	let settled = false;
	/** 事件表（P3）：一张单只记一次 created（续跑的事件流也会带 ticket 帧）。 */
	let createdEmitted = false;
	/** 出站消息 id（2026-12-08 P1）：建好后挂到后续 delegate 帧上，旧路径恒空。 */
	let outMessageId: string | undefined;
	/**
	 * 工人在本轮用 `reply(report)` 发回的终态汇报（2026-12-11）。
	 * 设计口径：`reply(report)` 就是终态交接的即时消息投影；结算时若已有这条，
	 * 不再新建第二条汇报消息，只复用它去唤醒（见 settle 的 reusedReport）。
	 */
	let lastWorkerReport: AgentMessage | null = null;
	/**
	 * 最后一条工人 report 是不是外部运行时的终态合成（2026-12-12 F 第 3 档）。
	 * 合成消息在 settle 之前已经由 worker-message 写进 owner + task；settle 必须
	 * 复用同一 messageId，不能再造第二条（done 以外的终态同样复用）。
	 */
	let lastWorkerReportSynthesized = false;
	// M0 取消语义（2026-11-22 合并方案 §5.3）：每次派单一个控制器，只由"取消这张单"触发，
	// 不跟聊天轮次结束挂钩；signal 经 runtime.run 传到 supervisor / employee.run。
	const ticketAbort = new AbortController();
	// 新消息路径开关（2026-12-08 P2-B）：发射帧与出站消息共用同一判定。
	// 必须在 launch 之前求值：accepted 帧在 launch 的同步段就会发出去。
	const messagePathOn = agentMessageEnabled();
	// 首条 / 续跑输入的作者：新单用 inputAuthor，续跑用 resumeAuthor；缺省从 sender 推导。
	const inputAuthor = kick.inputAuthor ?? authorOfSender(kick.sender);
	const resumeAuthor = kick.resumeAuthor ?? authorOfSender(kick.sender);

	const projectName = kick.project?.name || kick.project?.id;
	const emitProgress = (phase: DelegationPhase, next?: string, waitingOn?: string): void => {
		if (next !== undefined) current = next;
		// 单号还没出来时先不发：前端要靠 ticketId 归并，发空号只会多一条噪声。
		if (!ticketId) return;
		// 作废单点 2：已取消就不再转发进度事件（SSE 安静）。
		if (runtime.isCanceled?.(ticketId)) return;
		runtime.emit(kick.conversationId, {
			type: "delegate",
			ticketId,
			domain: kick.domain,
			phase,
			done,
			total,
			current,
			lastAction: current,
			lastHeartbeat: new Date().toISOString(),
			...(projectName ? { project: projectName } : {}),
			...(workerEvent ? { worker: workerEvent } : {}),
			...(waitingOn ? { waitingOn } : {}),
			// 新消息路径（2026-12-08 P1）：旧路径没有这个键。
			...(outMessageId ? { messageId: outMessageId } : {}),
			// 新消息路径标记（P2-B）：accepted 帧还没有 messageId，前端靠它不画旧 chip。
			...(messagePathOn ? { messagePath: true } : {}),
		});
		// 双写（8g）：同一刻、同一内容进专线会话，不额外合并进度。
		// 2026-12-15 档 4：进度 / 工作过程由执行会话 transcript 承载，work.jsonl 旁路已删；
		// 任务中心的 delegate 事件照旧发。
	};

	/** 阶段 4.2：随新单带入的检查在拿到单号后立即落盘（单号可能在同步段/事件里出现）。 */
	let checksPersisted = false;
	const persistChecks = (id: string): void => {
		if (checksPersisted) return;
		if (!kick.checks || kick.checks.length === 0) return;
		if (!id || (kick.resumeTicketId && id === kick.resumeTicketId)) return;
		if (!executionChecksEnabled()) return;
		if (saveSubjectChecks("ticket", id, kick.checks)) checksPersisted = true;
	};
	const translate = (event: ChancellorEvent): void => {
		if (event.ticketId && !ticketId) {
			ticketId = event.ticketId;
			// 单号一出现就挂上控制器：取消端点按 ticketId 查得到它。
			registerTicketAbort(ticketId, ticketAbort);
			persistChecks(ticketId);
		}
		switch (event.type) {
			case "ticket":
				if (!createdEmitted && ticketId) {
					createdEmitted = true;
					emitEvent({
						scope: "ticket",
						scopeId: ticketId,
						kind: "created",
						actor: "system",
						data: { domain: kick.domain || "", phase: "accepted" },
					});
				}
				emitProgress("accepted", event.message ?? "已受理");
				break;
			case "planned":
				total = event.total ?? total;
				emitEvent({
					scope: "ticket",
					scopeId: ticketId,
					kind: "state",
					actor: "system",
					data: { phase: "planned", total },
				});
				emitProgress("running", "拆好了，开始派");
				break;
			case "task-start":
				emitProgress("running", event.slug ?? current);
				break;
			case "task-done":
				done += 1;
				emitEvent({
					scope: "ticket",
					scopeId: ticketId,
					kind: "state",
					actor: "system",
					data: { phase: "running", done, total },
				});
				emitProgress("running", event.slug ?? current);
				break;
			case "task-waiting":
				// 租约没拿到：任务没启动，不算完成；把等待对象带给前端。
				emitProgress("running", event.message ?? current, event.waitingOn);
				break;
			// 外部 CLI 的一步（2026-11-23 流式事件）：只更新任务中心的「最近动作」。
			// **不 mirror 进专线会话**——过程事件不许变成任何模型可见的上下文消息；
			// 直接 emit 复用既有 delegate 契约，不新增对外事件类型。
			case "step": {
				if (runtime.isCanceled?.(event.ticketId)) break;
				// 工作过程随 transcript 投影（`steps`）展示，`work.jsonl` 旁路已在 2026-12-15 档 4 删除。
				const stepLine = (event.message ?? "").trim();
				if (stepLine === "") break;
				current = stepLine;
				runtime.emit(kick.conversationId, {
					type: "delegate",
					ticketId: event.ticketId,
					domain: kick.domain,
					phase: "running",
					done,
					total,
					current: stepLine,
					lastAction: stepLine,
					lastHeartbeat: new Date().toISOString(),
					...(projectName ? { project: projectName } : {}),
					...(workerEvent ? { worker: workerEvent } : {}),
					...(outMessageId ? { messageId: outMessageId } : {}),
					...(messagePathOn ? { messagePath: true } : {}),
				});
				break;
			}
			// worker 决策上报（2026-11-19 批2）：原样发到派活方会话出上报卡；
			// 路由（唤醒总管 / 升级用户 / 限流）由 escalation.ts 的全局订阅接手，
			// 这里只管"事件到会话"这一跳。
			case "escalation":
				if (event.escalation) {
					if (runtime.isCanceled?.(event.ticketId)) break;
					runtime.emit(kick.conversationId, {
						type: "escalation",
						ticketId: event.ticketId,
						domain: kick.domain,
						escalationId: event.escalation.escalationId,
						question: event.escalation.question,
						context: event.escalation.context,
						...(event.escalation.options && event.escalation.options.length > 0
							? { options: event.escalation.options }
							: {}),
						urgency: event.escalation.urgency,
						...(event.escalation.messageId
							? { messageId: event.escalation.messageId }
							: {}),
						...(event.escalation.endsTurn ? { endsTurn: true } : {}),
					});
				}
				break;
			// 工人主动回话（2026-12-08 P2-A `reply` progress / report）：池 / host 经
			// `agent_message` 事件上送，这里校验形状后转成会话级事件；**不唤醒**——
			// progress/report 只落会话，唤醒仍只由 escalation 与 settle 的 REPORT 触发。
			case "agent_message": {
				if (runtime.isCanceled?.(event.ticketId)) break;
				// 合成标记在消息本体上是纯增量字段（AgentMessageSchema 会剥掉它），
				// 所以在 parse 之前读原始值，再单独带给下游投影。
				const raw = event.agentMessage;
				const synthesized =
					raw !== null &&
					typeof raw === "object" &&
					(raw as { synthesized?: unknown }).synthesized === true;
				const parsed = AgentMessageSchema.safeParse(raw);
				if (!parsed.success) {
					runtime.log?.(
						`[delegate] 工人消息形状不对，已忽略 ticket=${event.ticketId.slice(0, 12)}`,
					);
					break;
				}
				// 记下最后一条工人主动汇报：settle 时若已有它，就不再补第二条终态汇报。
				if (parsed.data.from.kind === "worker" && parsed.data.messageKind === "report") {
					lastWorkerReport = parsed.data;
					lastWorkerReportSynthesized = synthesized;
				}
				// 外部运行时（无真实执行会话）：synthesized report 落主库 `task-<id>` 合成记录。
				// pool / host 票由工人执行会话自写，不走这里；owner 会话由既有链路照旧接收。
				if (
					parsed.data.from.kind === "worker" &&
					parsed.data.messageKind === "report" &&
					synthesized
				) {
					const reportTicketId = event.ticketId || ticketId;
					if (reportTicketId && isExternalTicketId(reportTicketId)) {
						void recordExternalTaskReport(reportTicketId, parsed.data, { synthesized: true });
					}
				}
				runtime.emit(kick.conversationId, {
					type: "agent_message",
					message: parsed.data,
					direction: "in",
					...(synthesized ? { synthesized: true } : {}),
				});
				break;
			}
			// 任务账单（2026-12-20）：池 / host 执行器的用量与工具调用，只含数字与枚举；
			// 写失败只 warn（task-bill 内部兜住），不挡派单 / 进度 / 汇报。
			case "bill": {
				if (event.bill) recordTaskBillEvent(event.ticketId || ticketId, event.bill);
				break;
			}
			default:
				break;
		}
	};

	/** 阶段 4.4：票预算 escalate 额外一条系统 notice（派活方会话可见，单独可注意）。 */
	const notifyBudgetEscalation = (
		tid: string,
		action: "pause" | "degrade" | "escalate",
		budget: Parameters<typeof budgetNoticeLine>[1],
		spent: Parameters<typeof budgetNoticeLine>[2],
		groupEffect: boolean,
	): void => {
		if (action !== "escalate" || !stopLossEnabled()) return;
		try {
			const notice = budgetNoticeLine(action, budget, spent, groupEffect);
			const sender = kick.sender;
			const to = sender
				? {
						kind: sender.kind,
						id:
							sender.id ??
							(sender.kind === "chief" ? CHIEF_PARTNER_ID : sender.name),
						name: sender.name,
					}
				: { kind: "chief" as const, id: CHIEF_PARTNER_ID, name: "总管" };
			const agent: AgentMessage = {
				messageId: randomUUID(),
				threadId: tid,
				from: { kind: "system", id: "stop-loss", name: "系统·止损" },
				to,
				messageKind: "notice",
				body: notice,
				status: "delivered",
				createdAt: new Date().toISOString(),
			};
			if (agentMessageEnabled() && runtime.writeMessage) {
				void Promise.resolve(
					runtime.writeMessage({
						conversationId: kick.conversationId,
						agent,
						direction: "in",
					}),
				).catch((error: unknown) => {
					runtime.log?.(
						`[stop-loss] 预算上报 notice 写入失败（不影响结算）：${
							error instanceof Error ? error.message.slice(0, 120) : "unknown"
						}`,
					);
				});
			} else {
				runtime.emit(kick.conversationId, { type: "notice", text: notice });
			}
		} catch {
			/* 通知失败不影响结算 */
		}
	};

	/**
	 * E 批 O1/O3 终态钩子（2026-12-20 缺陷修复）：settle / fail 共用；canceled / failed
	 * 也调用（父汇总能收齐、失败依赖能传播）。预算超限时把上报行带回来附进终态汇报。
	 */
	const emitTerminalHook = (tid: string, status: string): string => {
		let notice = "";
		if (!flagEnabled("ORCHESTRATION_ENABLED") || !tid) return notice;
		try {
			onTicketTerminal(
				tid,
				status,
				{
					run: (request, options) => {
						const launched = runtime.run(request, options);
						return launched.then((r) => ({
							ticketId: r.ticketId,
							status: r.status,
							line: r.line,
						}));
					},
					workRoot: chancellorWorkRoot(),
					log: (line) => runtime.log?.(line),
					notifyBudget: (ticket, action, budget, spent, groupEffect) => {
						const withEffect = stopLossEnabled() && groupEffect === true;
						notice = budgetNoticeLine(action, budget, spent, withEffect);
						notifyBudgetEscalation(
							ticket.id || tid,
							action,
							budget,
							spent,
							withEffect,
						);
					},
				},
				true,
			);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			runtime.log?.(`[orch] 终态钩子异常（不影响结算）: ${detail.slice(0, 200)}`);
		}
		return notice;
	};

	/** 检查收口后的父票汇总复审用（与 emitTerminalHook 同一 Runtime 形状）。 */
	const checkRuntime = {
		run: (request: Parameters<DelegationRuntime["run"]>[0], options: { signal?: AbortSignal }) => {
			const launched = runtime.run(request, options);
			return launched.then((r) => ({
				ticketId: r.ticketId,
				status: r.status,
				line: r.line,
			}));
		},
		workRoot: chancellorWorkRoot(),
		log: (line: string) => runtime.log?.(line),
	};

	const settle = (result: TicketResult): void => {
		if (settled) return;
		settled = true;
		ticketId = result.ticketId || ticketId;
		// 结算即摘控制器（回退改派时原单号也摘，避免留下永远不会再用的入口）。
		unregisterTicketAbort(ticketId, ticketAbort);
		if (kick.resumeTicketId) unregisterTicketAbort(kick.resumeTicketId, ticketAbort);
		// 终态结算（2026-11-08 刀二 E2）：真终态落一条 work 履历，settled 守卫保证一次。
		//
		// 放在作废位判断**之前**：取消 / 中止也要结算（终态=canceled / aborted）。
		// needs_you / idle 是"等回答 / 等子单"的中间态，不落账——否则续跑后会
		// 对同一单再落一条，违反"每单一条、终态写一次、中间态不写"。
		// 写失败只 warn，不影响结算主流程（recordWork 自身也兜了一层）。
		const canceled = runtime.isCanceled?.(ticketId) ?? false;
		// 任务账单（2026-12-20）：终态时间记一笔；写失败只 warn，不挡结算。
		recordTaskBillSettle(ticketId, result.status, canceled);
		// 事件表（P3）：终态只记一次；status 是枚举，line/failure 正文不落。
		emitEvent({
			scope: "ticket",
			scopeId: ticketId,
			kind: "settled",
			actor: "system",
			data: { status: result.status, done, total, canceled },
		});
		// E 批 O1/O3：编排终态钩子——预算止损 / 失败依赖传播 / 依赖释放 / 父票汇总 / 双闸排队唤醒。
		// 挂在 settled 守卫之后；canceled 也调用（传 "canceled"），由钩子把依赖它的兄弟
		// 置明确 failed 终态并让父汇总收齐；全程只 warn、不抛；开关关着时直接返回旧行为。
		const budgetNotice = emitTerminalHook(
			ticketId,
			canceled ? "canceled" : result.status,
		);
		const workStatus: WorkStatus | null = canceled
			? "canceled"
			: result.status === "done" || result.status === "failed" || result.status === "aborted"
				? result.status
				: null;
		if (workStatus && runtime.recordWork) {
			try {
				runtime.recordWork({
					ticketId,
					requirement: kick.requirement,
					status: workStatus,
					line: result.line,
					productDirs: (result.tasks ?? []).map((task) => task.dir).filter(Boolean),
					originConversationId: kick.conversationId,
					domain: kick.domain,
				});
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				console.warn(`[work] 履历落账异常（不影响结算）: ${detail.slice(0, 200)}`);
			}
			// 人格活模块（2026-11-15 批2）：连续两单失败 / 中止 → 心情低落（可见规则）。
			// 与履历落账同一处结算点、同一判据认执事；模块关着时内部直接返回。
			noteWorkSettlementForConversation(kick.conversationId, workStatus);
		}
		// 作废单点 1：已取消的单既不写回会话（不发 agent.message、不发 report），
		// 也不为它发任何事件（作废单点 4：SSE 不再为该单发事件）。
		// 执行端照常跑完、产物照常落盘——只是 harness 不再搬运结果。
		if (canceled) return;
		// 同类失败连击（2026-11-10 批 12 §一.4）：按来源（领域，无领域退回 worker）
		// 记连续失败，成功一次清零。取消是用户动作，不记（上面已 return）。
		// 只有 needs_you / failed / aborted 算失败；idle 是等子单的中间态，不记。
		const streakSource = kick.domain || "worker";
		let takeover = false;
		if (result.status === "done") {
			failureStreak().recordSuccess(streakSource);
		} else if (
			result.status === "needs_you" ||
			result.status === "failed" ||
			result.status === "aborted"
		) {
			const streak = failureStreak().recordFailure(
				streakSource,
				result.status === "needs_you" ? "needs_you" : "unresolved",
			);
			// 开关只决定"追不追加那句话"；连击记账照常（关掉后仍可在别处观察）。
			takeover = streak.suggestTakeover && takeoverHintEnabled();
		}
		const report = formatReport(result, kick.domain, { takeover });
		const rawReportBody = (result.line || report.text).slice(0, 20_000);
		const reportBody = budgetNotice
			? `${rawReportBody}\n${budgetNotice}`
			: rawReportBody;
		// 2026-12-10 收敛：提问结束本轮的单，settle 只更新执行状态（ticket → needs_you），
		// 不再造"汇报"消息、不再挂 attention、不再唤醒——问题已经作为 agent.message
		// 由 escalation 路由唤醒过总管；再做一份就是同一条事实的第二次投影。
		const questionPending = runtime.hasActiveEscalation?.(ticketId) === true;
		// 2026-12-11 用户口径：工人已经用 `reply(report)` 把终态汇报发回来了，
		// 结算就不再补第二条（会话里一条汇报就够）。只在正常 done 时复用；
		// failed / aborted 仍要写一条失败汇报，不能让一条"看起来成功"的旧消息当终态。
		// 2026-12-12 F 第 3 档：外部运行时没有 reply 通道，终态 report 由入口层在
		// settle 之前合成。done 以外的终态（needs_you / failed / idle）也复用它——
		// 否则合成一条 + settle 再补一条，会话里会出现两条终态。pool / host 的
		// reply(report) 仍只按 done 复用（行为不变）。
		const synthesizedReuse =
			lastWorkerReportSynthesized && result.status !== "aborted";
		const reusedReport =
			(result.status === "done" || synthesizedReuse) &&
			!questionPending &&
			agentMessageEnabled() &&
			lastWorkerReport &&
			(!ticketId || lastWorkerReport.threadId === ticketId)
				? lastWorkerReport
				: null;
		// 新消息路径（2026-12-08 P1）：一条 worker → 总管的 report 消息，
		// 与 agent.message / 任务专线 / 回执共享同一个 messageId。
		// 2026-12-08 P2-B：`to` 按派单方定——执事派的活汇报回执事，其余仍是总管。
		// 可见总管补投仍用这同一封消息（to=执事在总管聊天里是一条通知，不改收件人）。
		const partnerSender = kick.sender?.kind === "partner" ? kick.sender : null;
		const inbound =
			!questionPending && !reusedReport && agentMessageEnabled() && ticketId
				? ({
						messageId: randomUUID(),
						threadId: ticketId,
						from: { kind: "worker", id: ticketId, name: "工人" },
						to: partnerSender
							? {
									kind: "partner",
									id: partnerSender.id ?? partnerSender.name,
									name: partnerSender.name,
								}
							: { kind: "chief", id: CHIEF_PARTNER_ID, name: "总管" },
						messageKind: "report",
						body: reportBody,
						status: "delivered",
						createdAt: new Date().toISOString(),
					} satisfies AgentMessage)
				: null;
	let reportPayload: DelegationReport;
		if (reusedReport) {
			// 汇报已经由 worker-message 写进 owner 会话与任务专线；这里只把它交给唤醒链路，
			// `alreadyDelivered` 让 reportDelegationResult 跳过第二次写入。
			// 但"写了"只是旁路的异步动作，可能失败：把投递 promise 一并交过去，
			// 由写入端等结果，失败时补一条等价文本（2026-12-12）。
			const delivery = agentMessageDeliveryOf(reusedReport.messageId);
			reportPayload = {
				...report,
				messageId: reusedReport.messageId,
				messageKind: "report",
				// 唤醒提示词直接用工人原话；与旧路径一样截 20k，别让一条超长汇报顶爆上下文。
				body: budgetNotice
					? `${reusedReport.body.slice(0, 20_000)}\n${budgetNotice}`
					: reusedReport.body.slice(0, 20_000),
				agent: reusedReport,
				alreadyDelivered: true,
				...(delivery ? { delivery } : {}),
			};
		} else if (inbound) {
			reportPayload = {
				...report,
				messageId: inbound.messageId,
				messageKind: "report",
				body: inbound.body,
				// 完整消息（P2-B）：写入端按 to 投递，不再从 messageId 反推收件人。
				agent: inbound,
			};
			// 现场推送：origin 会话正在流式时立刻画出这条入站消息。
			// `terminal`：这份汇报由 reportDelegationResult 自己写回 owner 并唤醒，
			// 全局订阅（worker-message）跳过，否则同一 messageId 会落两遍。
			runtime.emit(kick.conversationId, {
				type: "agent_message",
				message: inbound,
				direction: "in",
				terminal: true,
			});
		} else {
			reportPayload = { ...report };
		}
		runtime.emit(kick.conversationId, {
			type: "delegate",
			ticketId,
			domain: kick.domain,
			phase: report.phase,
			done,
			total,
			current: "",
			lastAction: result.line,
			lastHeartbeat: new Date().toISOString(),
			...(projectName ? { project: projectName } : {}),
			...(workerEvent ? { worker: workerEvent } : {}),
			// 新消息路径标记（2026-12-08 P1）：优先用这条汇报消息的 id。
			...(inbound
				? { messageId: inbound.messageId }
				: reusedReport
					? { messageId: reusedReport.messageId }
					: outMessageId
						? { messageId: outMessageId }
						: {}),
			...(messagePathOn ? { messagePath: true } : {}),
			message: result.line,
		});
		if (!questionPending && result.attention) {
			runtime.emit(kick.conversationId, {
				type: "attention",
				ticketId,
				domain: kick.domain,
				kind: result.attention.kind,
				// 接管建议只追加在卡片文案末尾（批 12 §一.4.3）；问题原文不动。
				question: takeover
					? `${result.attention.question}\n${TAKEOVER_HINT}`
					: result.attention.question,
			});
		}
		// idle = 父单还有子任务没终态，或等下一个触发：只更新事件，不汇报。
		if (!questionPending && runtime.autoReport && runtime.report && result.status !== "idle") {
			runtime.report(kick.conversationId, reportPayload);
		}
		// 阶段 4.2：终态步骤全部完成后，异步跑该票的显式可执行检查（不阻塞 / 不改终态）。
		if (!canceled && ticketId) {
			try {
				scheduleTicketChecksAfterTerminal(ticketId, {
					runtime: checkRuntime,
					enabled: flagEnabled("ORCHESTRATION_ENABLED"),
				});
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				runtime.log?.(`[orch] 票检查排程异常（不影响结算）: ${detail.slice(0, 160)}`);
			}
		}
	};

	const fail = (error: unknown, fallbackTicketId: string): void => {
		if (settled) return;
		settled = true;
		// 续跑在派活前被拒时没有新单号；这时失败归属原单，不要发成「(未受理)」。
		ticketId = ticketId || kick.resumeTicketId || fallbackTicketId;
		// 结算即摘控制器（回退改派时原单号也摘）。
		unregisterTicketAbort(ticketId, ticketAbort);
		if (kick.resumeTicketId) unregisterTicketAbort(kick.resumeTicketId, ticketAbort);
		const line = error instanceof Error ? error.message : String(error);
		// 原始错误只进服务端日志：可能带上游地址甚至 key 片段。
		runtime.log?.(`[delegate] 失败: ${line}`);
		// 终态结算（刀二 E2）：派单失败也是一条终态（failed）；没有单号就不记
		// （没有可归属的单）。作废单的失败照样结算，但终态按用户的取消记 canceled
		// （与 settle 口径一致）。结果行固定，不把原始错误写进履历（日志纪律）。
		const canceled = runtime.isCanceled?.(ticketId) ?? false;
		// 任务账单（2026-12-20）：派单失败也是终态；只记枚举与时间。
		recordTaskBillSettle(ticketId, canceled ? "canceled" : "failed", canceled);
		// 事件表（P3）：派单失败也是终态；原始错误只在服务端日志，不进 data。
		emitEvent({
			scope: "ticket",
			scopeId: ticketId,
			kind: "settled",
			actor: "system",
			data: { status: canceled ? "canceled" : "failed", done, total, canceled },
		});
		// 派单失败也触发编排终态钩子（2026-12-20）：失败依赖传播 / 父汇总收齐。
		emitTerminalHook(ticketId, canceled ? "canceled" : "failed");
		if (runtime.recordWork && ticketId) {
			try {
				runtime.recordWork({
					ticketId,
					requirement: kick.requirement,
					status: canceled ? "canceled" : "failed",
					line: "派单失败，请稍后再试",
					productDirs: [],
					originConversationId: kick.conversationId,
					domain: kick.domain,
				});
			} catch (recordError) {
				const detail = recordError instanceof Error ? recordError.message : String(recordError);
				console.warn(`[work] 履历落账异常（不影响结算）: ${detail.slice(0, 200)}`);
			}
			// 同一个结算点（2026-11-15 批2）：派单失败也参与"连续两单没成"的心情规则。
			noteWorkSettlementForConversation(kick.conversationId, canceled ? "canceled" : "failed");
		}
		// 作废单失败也保持静默：不往对话里发 failed 帧、不汇报。
		if (canceled) return;
		runtime.emit(kick.conversationId, {
			type: "delegate",
			ticketId: ticketId || "(未受理)",
			domain: kick.domain,
			phase: "failed",
			done,
			total,
			current: "",
			...(workerEvent ? { worker: workerEvent } : {}),
			...(messagePathOn ? { messagePath: true } : {}),
			message: "派单失败，请稍后再试",
		});
		if (runtime.autoReport && runtime.report) {
			runtime.report(kick.conversationId, {
				ticketId: ticketId || "(未受理)",
				phase: "failed",
				text: truncate(
					`【任务 ${ticketId || "未受理"}${kick.domain ? ` · ${kick.domain}` : ""}】派单失败，请稍后再试`,
					80,
				),
			});
		}
	};

	let dispatchedExecutor: {
		employee: ExecutorKind;
		profile: EmployeeProfile;
		custom?: CustomExecutorDef;
	} | null = null;
	/** 派给谁（2026-11-30）：单号出来后每一帧 delegate 事件都带上，灰块才能写「执行器池」 */
	let workerEvent: { kind: string; label: string } | null = null;

	const launch = (request: ChancellorRequest): { id: string; promise: Promise<TicketResult> } => {
		// 2026-11-16 多 CLI：每次派单懒读执行器设置，新单带上 employee / profile。
		// 续跑时 chancellor 按 ticket.employee 与原单快照走，这两个字段不会改派。
		// 2026-11-22 前端直派任务：kick.executor 固定 pool（只对新单生效）。
		const executor = !request.resumeTicketId && kick.executor ? kick.executor : executorForDelegation();
		// 2026-12-05 自定义 CLI：完整定义只随**新单**下发；续跑由 chancellor 读票面
		// `ticket.options.customEmployee` 快照，不拿当前配置覆盖老票。
		const customEmployee = !request.resumeTicketId ? executor.custom : undefined;
		// 命名工人配置（2026-12-11）：只随新单下发；续跑由 chancellor 读票面快照。
		const workerProfile = !request.resumeTicketId ? kick.workerProfile : undefined;
		// 2026-11-17：按单指定的权限档只覆盖**新单**；续跑沿用原单快照，不在这里改。
		// 2026-12-12：显式档、profile 推导档、执行器设置档三层取更窄（只减不加）；
		// 收窄表达不了时建单阶段已由调用方拒绝，这里只做防御性兜底（不再静默放宽）。
		const isNewOrder = !request.resumeTicketId;
		const permissionPlan = planProfilePermission({
			...(isNewOrder && kick.workerProfile ? { profile: kick.workerProfile } : {}),
			kind: executor.employee,
			...(customEmployee ? { custom: customEmployee } : {}),
			...(executor.profile.permission ? { executorPermission: executor.profile.permission } : {}),
			...(isNewOrder && kick.employeePermission
				? { explicitPermission: kick.employeePermission }
				: {}),
		});
		if (!permissionPlan.ok && isNewOrder) {
			// 正常链路（delegate / 直派任务）在解析阶段就带 message 拒了；走到这里说明是
			// 其它调用方把不兼容的 profile 硬塞进来——不假装收窄生效，也不放宽。
			runtime.log?.(`[delegate] ${permissionPlan.message}`);
		}
		const effectivePermission = permissionPlan.ok ? permissionPlan.permission : undefined;
		const profile: EmployeeProfile = effectivePermission
			? { ...executor.profile, permission: effectivePermission }
			: executor.profile;
		// 只有新单才把执行器回传给工具层；续跑沿用原单，不在结果里谎报当前默认。
		if (!request.resumeTicketId) {
			dispatchedExecutor = {
				employee: executor.employee,
				profile,
				...(customEmployee ? { custom: customEmployee } : {}),
			};
		}
		// 「派给谁」快照（2026-11-30）：只对新单落盘——续跑沿用原单的工人，写当前默认等于说谎。
		const worker = !request.resumeTicketId
			? ticketWorkerOf(executor.employee, profile, customEmployee, {
					...(kick.workerProfile?.name ? { profileName: kick.workerProfile.name } : {}),
					...(profile.reasoning ? { reasoning: profile.reasoning } : {}),
				})
			: null;
		if (worker) workerEvent = { kind: worker.kind, label: worker.label };
		const promise = runtime.run(
			{
				...request,
				employee: executor.employee,
				employeeProfile: profile,
				// 2026-12-15 档 1：首条 / 续跑输入的作者随 run 载荷进执行端。
				...(request.resumeTicketId
					? resumeAuthor
						? { resumeAuthor }
						: {}
					: inputAuthor
						? { inputAuthor }
						: {}),
				// 新单把完整定义交给 chancellor 落进票面；续跑不带。
				...(customEmployee ? { customEmployee } : {}),
				...(workerProfile ? { workerProfile } : {}),
				...(worker ? { worker } : {}),
			},
			{ onEvent: translate, signal: ticketAbort.signal },
		);
		persistChecks(kick.ticketId || request.ticketId || ticketId);
		// 这里必须同步读：run 的同步段已经把单号发出来了。
		return { id: ticketId, promise };
	};

	const projectField = kick.project ? { project: kick.project } : {};
	const idempotency = kick.requestId ? { idempotencyKey: kick.requestId } : {};
	// 授权重验（批 19 §六）：续跑前把"受理时的审批档位"和"现在的档位"对一遍。
	// **不阻断**：更严 / 读不到都只记一行 warning；档位变了不是撤销授权。
	if (kick.resumeTicketId && authorityRecheckEnabled() && runtime.authorityAtAccept) {
		try {
			const check = recheckAuthority(
				runtime.authorityAtAccept(kick.resumeTicketId),
				runtime.approvalLevelNow?.() ?? null,
			);
			if (check.warning) {
				runtime.log?.(`${check.warning} ticket=${kick.resumeTicketId.slice(0, 12)}`);
			}
		} catch {
			// 回执 / 策略读取异常：不挡续跑；只记一句枚举式告警。
			runtime.log?.(
				`[delegate] 续跑授权重验读取失败（照常续跑） ticket=${kick.resumeTicketId.slice(0, 12)}`,
			);
		}
	}
	// 续跑：run 的同步段未必先发事件，launch 前先用原单号挂上取消控制器。
	if (kick.resumeTicketId) registerTicketAbort(kick.resumeTicketId, ticketAbort);
	const first = launch(
		kick.resumeTicketId
			? {
					resumeTicketId: kick.resumeTicketId,
					answer: kick.requirement,
					...(kick.continueDone ? { continueDone: true } : {}),
					// ticket 准入优先级（2026-11-22 M1b）：续跑也排队，不许绕过闸门。
					...(kick.priority !== undefined ? { priority: kick.priority } : {}),
				}
				: {
						requirement: kick.requirement,
						// 预分配单号（2026-11-22 前端直派任务）：宿主先建专线再落单。
						...(kick.ticketId ? { ticketId: kick.ticketId } : {}),
						// 新单同理：优先级由宿主按触发来源推导，chancellor 只用来排队。
						...(kick.priority !== undefined ? { priority: kick.priority } : {}),
						...(kick.domain ? { domain: kick.domain } : {}),
						...projectField,
						...idempotency,
					// 计划附件（2026-11-09 §2）：只有新派带；续跑沿用原单，不覆盖。
					...(kick.steps && kick.steps.length > 0 ? { steps: kick.steps } : {}),
					...(kick.tasks !== undefined ? { tasks: kick.tasks } : {}),
					// 工作目录（2026-11-17）：只有新派带；续跑沿用原单快照。
					...(kick.workDir ? { workDir: kick.workDir } : {}),
					// 按单隔离（2026-11-23）：auto / 不传都不写快照，交给 chancellor 的全局缺省；
					// 只有 worktree / direct 才落进 ticket.options。
					...(kick.isolation && kick.isolation !== "auto"
						? { isolation: kick.isolation }
						: {}),
					// 质检方式（2026-11-19 批2）：只有新派带；续跑沿用现状（内部请求）。
						// 来源对话只透传（2026-11-05 跨仓契约）：chancellor 落 ticket.json，
						// 子单从父单继承；这里给内部会话 id 的字符串形式，接口层再换对外 uuid。
						...(kick.conversationId > 0
							? { originConversationId: String(kick.conversationId) }
							: {}),
						// E 批：编排字段只在新派带；续跑沿用原单，不覆盖。
						...(kick.parentTicketId ? { parentTicketId: kick.parentTicketId } : {}),
						...(kick.groupId ? { groupId: kick.groupId } : {}),
						...(kick.dependsOn && kick.dependsOn.length > 0
							? { dependsOn: kick.dependsOn }
							: {}),
						...(kick.budgetJson ? { budgetJson: kick.budgetJson } : {}),
					},
	);
	// 双保险：事件通道之外再按 launch 同步返回的单号挂一次（同一张单，后者覆盖前者）。
	if (first.id) registerTicketAbort(first.id, ticketAbort);
	let accepted = first;
	let fellBack = false;
	let dispatched = true;
	if (kick.resumeTicketId && first.id === "") {
		// 续跑在派活之前就被拒了（单子已完成/找不到）：没有可续的单，按新活派。
		// 拒跑之前不会动 worker，所以不会和原单抢同一个屏幕。
		fellBack = true;
		first.promise.catch(() => undefined);
		if (kick.resumeOnly) {
			// 任务回话（8g）：主人回答的是这张单，被拒就明确失败，绝不悄悄重开一件。
			dispatched = false;
		} else {
			accepted = launch({
				requirement: kick.requirement,
				// 回退重派也是一张新单：优先级照带（2026-11-22 M1b）。
				...(kick.priority !== undefined ? { priority: kick.priority } : {}),
				...(kick.domain ? { domain: kick.domain } : {}),
				...projectField,
				...idempotency,
				...(kick.steps && kick.steps.length > 0 ? { steps: kick.steps } : {}),
				...(kick.tasks !== undefined ? { tasks: kick.tasks } : {}),
				// 回退重派也是一张新单：工作目录照传。
				...(kick.workDir ? { workDir: kick.workDir } : {}),
				// 回退重派也是一张新单：按单隔离照传（auto 仍不写快照）。
				...(kick.isolation && kick.isolation !== "auto"
					? { isolation: kick.isolation }
					: {}),
				// 质检方式（批2）：回退重派同为新单，照带。
				...(kick.conversationId > 0
					? { originConversationId: String(kick.conversationId) }
					: {}),
			});
		}
	}

	// resumeOnly 被拒：这次没有可跑的活，撤销 launch 前登记的控制器，
	// 别给一张永远不会再跑的票留一个取消入口。
	if (!dispatched && kick.resumeTicketId) {
		unregisterTicketAbort(kick.resumeTicketId, ticketAbort);
	}
	// 阶段 4.2：随新单带入的显式检查在拿到单号后、等待结果前落盘（同步路径也先落）。
	if (dispatched) persistChecks(accepted.id || ticketId || kick.ticketId || "");

	// 派新单后异步生成任务标题（2026-12-17）：拿派活消息正文（body，缺省 requirement）
	// 调一次杂活模型概括短标题写进 ticket.json；续跑不重生成，续跑被拒改派的新单要生成。
	// 不阻塞派单：钩子不传 / 异常都不影响主流程，标题缺失时侧栏回落 prompt 首行。
	if (dispatched && (!kick.resumeTicketId || fellBack)) {
		const titleTicketId = accepted.id || ticketId;
		const titleSource = (kick.body ?? kick.requirement ?? "").trim();
		if (titleTicketId && titleSource && runtime.generateTitle) {
			try {
				runtime.generateTitle(titleTicketId, titleSource);
			} catch (error) {
				runtime.log?.(
					`[delegate] 任务标题生成触发失败（不影响派单） ticket=${titleTicketId.slice(0, 12)}: ${
						error instanceof Error ? error.message.slice(0, 120) : "unknown"
					}`,
				);
			}
		}
	}

	// 派活留言（2026-11-07）：单号一确定就落一条"谁在什么时候说了什么"。
	// 放在 launch 之后而不是之前：ticketId 要等 chancellor 的同步段发出来才有值。
	// 2026-12-08 P1：开关开着时同一个动作再写成一条出站 `agent.message`
	// （发送方会话 + 任务专线 + 现场推送 + 留言表共享同一个 messageId）。
	const targetThread = accepted.id || ticketId || kick.resumeTicketId || "";
	// workerEvent 只在 launch 闭包里赋值，TS 的收窄看不见闭包写入，这里显式取一次。
	const targetName =
		(workerEvent as { label?: string } | null)?.label || kick.targetName || "工人";
	const emitOutboundMessage = (body: string, messageKind: AgentMessage["messageKind"]): void => {
		if (!kick.sender || !targetThread) return;
		// resumeOnly 被拒 = 这句话根本没送到工人：不发"已送达"的消息。
		if (!dispatched) return;
		const agent: AgentMessage = {
			messageId: randomUUID(),
			threadId: targetThread,
			from: {
				kind: kick.sender.kind,
				id:
					kick.sender.id ??
					(kick.sender.kind === "chief" ? CHIEF_PARTNER_ID : kick.sender.name),
				name: kick.sender.name,
			},
			to: { kind: "worker", id: targetThread, name: targetName },
			messageKind,
			body,
			status: "delivered",
			createdAt: new Date().toISOString(),
		};
		outMessageId = agent.messageId;
		// 发送方会话：写入失败只告警——工具结果里的 ack 已经回了模型，
		// 会话写不进去不该让派单失败（与留言表同口径）。
		if (runtime.writeMessage) {
			Promise.resolve(
				runtime.writeMessage({
					conversationId: kick.conversationId,
					agent,
					direction: "out",
				}),
			)
				.then((written) => {
					if (!written) {
						runtime.log?.(
							`[delegate] 出站消息写入会话 ${kick.conversationId} 失败（会话不存在）`,
						);
					}
				})
				.catch((error: unknown) => {
					runtime.log?.(
						`[delegate] 出站消息写入失败（不挡派单）：${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				});
		}
		runtime.emit(kick.conversationId, { type: "agent_message", message: agent, direction: "out" });
	};
	if (kick.sender && !kick.resumeTicketId) {
		// 主人自己的话（直派任务 / 任务回话）已经以 pi.user 写进执行会话，不造 Agent 消息。
		if (messagePathOn && !kick.skipMessageMirror) {
			emitOutboundMessage(kick.body ?? kick.requirement, kick.messageKind ?? "request");
		}
	}
	if (kick.sender && kick.resumeTicketId) {
		// 续跑也是一句话：谁在回答、答了什么。方向仍是 out（从发出方看）。
		if (messagePathOn && !kick.skipMessageMirror) {
			// 续线程的消息意图缺省是 answer（旧前缀 `（回答上一轮的提问）` 不再进正文）。
			emitOutboundMessage(kick.body ?? kick.requirement, kick.messageKind ?? "answer");
		}
	}

	// 2026-12-15 档 3：external 票的输入行直接落主库 `task-<id>` 合成记录（按需建会话，
	// 不预建空会话）。首条 / 续跑共用 firstInputOf 生成与执行端同一份文本（保留来源前缀）。
	if (dispatched) {
		const recordId = accepted.id || ticketId || kick.resumeTicketId || "";
		if (recordId) {
			// `dispatchedExecutor` 只在 launch 闭包里赋值，TS 的收窄看不见闭包写入。
			const dispatched = dispatchedExecutor as {
				employee: ExecutorKind;
				custom?: CustomExecutorDef;
			} | null;
			const external = dispatched
				? executorIsExternalKind(dispatched.employee, dispatched.custom)
				: isExternalTicketId(recordId);
			if (external) {
				const text = kick.resumeTicketId
					? firstInputOf({
							resumeText: kick.requirement,
							...(resumeAuthor ? { resumeAuthor } : {}),
						})
					: firstInputOf({
							messageBody: kick.requirement,
							...(inputAuthor ? { inputAuthor } : {}),
						});
				void recordExternalTaskInput(recordId, text).catch((error: unknown) => {
					runtime.log?.(
						`[external-task] 写输入行失败 ticket=${recordId.slice(0, 12)}: ${
							error instanceof Error ? error.message.slice(0, 120) : "unknown"
						}`,
					);
				});
			}
		}
	}

	// resumeOnly 且续跑被拒：没有可结算的东西（没建新单，原单也不动），
	// 调用方从 `fellBack` 拿到结论自己提示；这里不再走 fail 的"派单失败"播报。
	if (dispatched) {
		accepted.promise.then(settle).catch((error: unknown) => fail(error, accepted.id));
	}

	return {
		ticketId,
		outcome: accepted.promise,
		fellBack,
		...(dispatchedExecutor ? { executor: dispatchedExecutor } : {}),
		...(outMessageId ? { messageId: outMessageId } : {}),
	};
}

/** 权限档的宽窄：read < edit < full。 */
const PERMISSION_RANK: Record<EmployeePermission, number> = { read: 0, edit: 1, full: 2 };

function narrowerPermission(
	a: EmployeePermission,
	b: EmployeePermission,
): EmployeePermission {
	return PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b;
}

/**
 * 模板工具子集 → 外部 CLI 权限档（2026-12-11 一期）。
 *
 * 只减不加：`bash` 在场才可能 `full`；`write` / `edit` 只要一个就到 `edit`；
 * 只剩 read + 协议三件 = `read`。`permission` 显式值再与工具推导取更窄的一档，
 * 避免「写了 permission: full 却只给 read 工具」把收窄反向打开。
 */
function permissionFromProfileTools(tools: readonly string[]): EmployeePermission {
	if (tools.includes("bash")) return "full";
	if (tools.includes("write") || tools.includes("edit")) return "edit";
	return "read";
}

/** 权限档的中文短标签（与执行器设置页同一套文案；只用于用户可见的拒绝原因）。 */
const PERMISSION_TEXT: Record<EmployeePermission, string> = {
	read: "只读",
	edit: "可改",
	full: "全权",
};

export type ProfilePermissionFailureCode = "profile_not_supported" | "permission_not_supported";

export interface ProfilePermissionPlan {
	/** 新单最终生效的权限档；undefined = 不动执行器设置 / 执行器不读权限档。 */
	permission?: EmployeePermission;
}

export type ProfilePermissionVerdict =
	| ({ ok: true } & ProfilePermissionPlan)
	| { ok: false; code: ProfilePermissionFailureCode; message: string };

/**
 * 命名工人配置的工具 / 权限 → 实际权限档（2026-12-12 三运行时对齐）。
 *
 * 只减不加，三层取最窄：**显式** `delegate.permission`、**profile 推导档**
 *（`permission` 与工具子集推导取更窄）、**执行器设置档**。显式参数只能收窄，
 * 不能把 profile 的只读反向放开。
 *
 * 收窄表达不了时返回明确失败，由建单阶段（delegate / 直派任务）带着 message 拒绝：
 * - ACP（qwen / kimi / minimax）：协议本身没有工具白名单与预设权限档 → `profile_not_supported`；
 * - 外部 CLI 没有对应档（如 Copilot / PI / Amp 没有只读档）→ `permission_not_supported`。
 *
 * 运行时（pool / host）的工具收窄走 run payload，权限档不适用；部署形态（phone / mcp）
 * 沿用旧口径不读 profile 权限——这两类都不在这里改动。
 */
export function planProfilePermission(args: {
	profile?: WorkerProfileSnapshot;
	kind: ExecutorKind;
	custom?: CustomExecutorDef;
	executorPermission?: EmployeePermission;
	explicitPermission?: EmployeePermission;
}): ProfilePermissionVerdict {
	const { profile, kind, custom } = args;
	const info = EXECUTOR_KIND_INFO.find((item) => item.id === kind);
	const label = custom?.label ?? info?.label ?? kind;
	const notCli =
		(RUNTIME_EXECUTOR_KINDS as readonly string[]).includes(kind) ||
		(DEPLOYMENT_EXECUTOR_KINDS as readonly string[]).includes(kind);
	const supported: readonly EmployeePermission[] = custom
		? (Object.keys(custom.permissions ?? {}) as EmployeePermission[])
		: (info?.permissions ?? []);
	const narrowedTools = profile !== undefined && profile.tools.length < POOL_TOOL_NAMES.length;
	const expressesNarrowing = Boolean(profile?.permission) || narrowedTools;

	// 没有 profile = 旧口径（显式档直接生效，不在这里改）；运行时 / 部署形态也不映射。
	if (!profile || notCli) {
		return {
			ok: true,
			...(args.explicitPermission ? { permission: args.explicitPermission } : {}),
		};
	}

	const restoreHint = "请换一个执行器，或把配置的 tools 恢复全开并去掉 permission。";
	if (isAcpTargetKind(kind)) {
		if (!expressesNarrowing) {
			return {
				ok: true,
				...(args.explicitPermission ? { permission: args.explicitPermission } : {}),
			};
		}
		const what = [
			narrowedTools ? "工具白名单" : "",
			profile.permission ? "预设权限档" : "",
		]
			.filter(Boolean)
			.join(" / ");
		return {
			ok: false,
			code: "profile_not_supported",
			message: `派活失败：执行器「${label}」走 ACP 协议，无法表达${what}；配置「${profile.name}」的收窄不会生效。${restoreHint}`,
		};
	}

	if (supported.length === 0) {
		if (!expressesNarrowing) {
			return {
				ok: true,
				...(args.explicitPermission ? { permission: args.explicitPermission } : {}),
			};
		}
		return {
			ok: false,
			code: "permission_not_supported",
			message: `派活失败：执行器「${label}」没有可表达的预设权限档；配置「${profile.name}」的收窄无法生效。${restoreHint}`,
		};
	}

	const caps: EmployeePermission[] = [];
	if (expressesNarrowing) {
		caps.push(
			profile.permission
				? narrowerPermission(profile.permission, permissionFromProfileTools(profile.tools))
				: permissionFromProfileTools(profile.tools),
		);
	}
	if (args.executorPermission) caps.push(args.executorPermission);
	if (args.explicitPermission) caps.push(args.explicitPermission);
	if (caps.length === 0) return { ok: true };
	const capped = caps.reduce(narrowerPermission);

	// 在支持档里取「不超过 capped」的最宽一档；一档都没有 = 这个收窄表达不了。
	const usable = supported
		.filter((item) => PERMISSION_RANK[item] <= PERMISSION_RANK[capped])
		.sort((a, b) => PERMISSION_RANK[b] - PERMISSION_RANK[a]);
	if (usable.length === 0) {
		return {
			ok: false,
			code: "permission_not_supported",
			message:
				`派活失败：执行器「${label}」没有「${PERMISSION_TEXT[capped]}」或更窄的权限档` +
				`（支持：${supported.map((item) => PERMISSION_TEXT[item]).join(" / ")}）；` +
				`配置「${profile.name}」的收窄无法表达。请换一个执行器，或调整配置的 tools / permission。`,
		};
	}
	return { ok: true, permission: usable[0] };
}
