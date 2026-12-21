/**
 * 动作实现（项目引用 / 重试运行时 / 取消与重试 / 在飞票据判定）
 *
 * 2026-11-13 从 delegation-api.ts 的 L1053–L1243 整段切出；正文原文搬运，未改一行实现。
 */

import { runChancellor } from "@lifediary/chancellor";
import { listManagers } from "@lifediary/chancellor/manager/registry";
import { Store } from "@lifediary/chancellor/store";
import { cancellationOrder, emitOrchestrationState } from "./orchestrate.ts";
import { Ticket } from "@lifediary/chancellor/types";
import { currentApprovalLevel, currentAuthority } from "./delegation-authority.ts";
import { workerSteerEnabled } from "./delegation-gates.ts";
import { deadLetterStore } from "./delegation-jobs.ts";
import { DelegationReceipts, TERMINAL_TICKET_STATUS, requestFingerprint } from "./delegation-receipts.ts";
import type { DelegationRuntime } from "./delegation-delegation-kickoff.ts";
import { chancellorWorkRoot, emitDelegation } from "./delegation-delegation-kickoff.ts";
import { startDelegation } from "./delegation-start-delegation.ts";
import { scheduleTaskTitle } from "./task-title.ts";
import { ProjectRef } from "@lifediary/agent/projects.ts";
import { taskConversationExternalId } from "./task-conversation.ts";
import { recordWorkSettlement } from "@lifediary/agent/work-record.ts";
import fs from "node:fs";
import path from "node:path";
import { CANCEL_TERMINAL_STATUSES, RETRYABLE_STATUSES } from "./delegation-checks.ts";
import type { TicketActionResult } from "./delegation-checks.ts";
import { readTicketJson } from "./delegation-summary.ts";
import { findTicket } from "./delegation-mount.ts";
import { ticketRunDirs } from "./ticket-locate.ts";
import { abortWorkerTicket, abortTicket, sayWorker } from "./worker-control.ts";
import { flagEnabled } from "@lifediary/core/flags";
import { activeEscalationOf, clearEscalation } from "./escalation.ts";

function internalConversationId(
	ticket: Ticket,
	ticketId: string,
	store: DelegationReceipts,
): number | null {
	const raw = ticket.originConversationId;
	if (raw !== null && raw !== undefined && /^\d+$/.test(String(raw).trim())) {
		return Number(String(raw).trim());
	}
	const receipt = store.lookupByTicket(ticketId);
	if (receipt?.conversationId !== null && receipt?.conversationId !== undefined) {
		return receipt.conversationId;
	}
	const cancel = store.cancelInfo(ticketId);
	if (cancel?.conversationId !== null && cancel?.conversationId !== undefined) {
		return cancel.conversationId;
	}
	return null;
}

function toProjectRef(project: Ticket["options"]["project"]): ProjectRef | undefined {
	if (!project?.id || !project.rootPath) return undefined;
	return {
		id: project.id,
		name: project.name,
		rootPath: project.rootPath,
		vcs: project.vcs === "git" ? "git" : "none",
		...(project.head !== undefined ? { head: project.head } : {}),
		...(project.dataDir !== undefined ? { dataDir: project.dataDir } : {}),
	};
}

function defaultRetryRuntime(store: DelegationReceipts): DelegationRuntime {
	return {
		run: (request, options) =>
			runChancellor(
				{ ...request, workRoot: chancellorWorkRoot() },
				options,
			),
		emit: emitDelegation,
		// 汇报回原会话是异步动作，懒加载 agent 避免只读接口在启动期拉起整个运行时。
		// 唤醒（2026-11-15 回信送达兜底 §B）：重试单跑完同样要走"完成即唤醒"——
		// 以前这里只写汇报不唤醒，而且失败被静默吞掉，重试出来的结果执事永远不知道。
		report: (conversationId, report) => {
			void import("@lifediary/agent/agent/lifecycle.ts")
				.then((module) => module.reportDelegationResult(conversationId, report))
				.then(() =>
					import("./delegation-wake.ts").then((wake) =>
						wake.wakeOnDelegationReport(conversationId, report),
					),
				)
				.catch((error) => {
					console.warn(
						`[delegate] 汇报写回失败: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
		},
		autoReport: (process.env.DELEGATION_AUTO_REPORT?.trim() || "true").toLowerCase() !== "false",
		// 2026-12-10 收敛：提问结束本轮的单，settle 只更新状态，不再重复汇报 / 唤醒。
		hasActiveEscalation: (ticketId) => activeEscalationOf(ticketId) !== null,
		isCanceled: (id) => store.isCanceled(id),
		// 重派 / 回话续跑出来的新单也是一张真单，终态照样结算落履历（刀二 E2）。
		recordWork: recordWorkSettlement,
		// 重试重派的新单同样自动生成任务标题（2026-12-17）。
		generateTitle: scheduleTaskTitle,
		// 续跑授权重验（批 19 §六）：受理档位取回执，现在档位取运行时策略。
		authorityAtAccept: (id) => store.lookupByTicket(id)?.authority?.level ?? null,
		approvalLevelNow: () => currentApprovalLevel(),
		log: (line) => console.warn(line),
	};
}

export function cancelTicketAction(
	store: DelegationReceipts,
	workRoot: string,
	ticketId: string,
): TicketActionResult {
	const found = findTicket(workRoot, ticketId);
	if (!found) return { status: 404, body: { ok: false, error: "not_found" } };
		try {
			const originStatus = String(found.ticket.status ?? "");
			// E 批 O3：父票取消 → 递归停全部后代（先子后父），再把自己置终态。
			// 开关关着时这段不存在 = 旧行为（只停当前票）。
			if (flagEnabled("ORCHESTRATION_ENABLED")) {
				try {
					const order = cancellationOrder(found.store, ticketId);
					// order 末项是父票自己（本函数继续按既有路径取消它）；只停后代。
					for (const childId of order.slice(0, -1)) {
						const childTicket = readTicketJson(found.store.workRoot, childId);
						// 2026-12-20 缺陷修复：子票也要落作废位（此前只 abort 不 cancelTicket），
						// 否则子票 settle 仍按未作废搬运结果，重试/续跑也拦不住。
						store.cancelTicket(
							childId,
							childTicket ? internalConversationId(childTicket, childId, store) : null,
						);
						// 未终态的后代（含未启动的 deps/queue 票）直接置 aborted 终态：
						// 它们没有 settle 可等，停在 received 会让父汇总与依赖兄弟永久卡住。
						if (
							childTicket &&
							!TERMINAL_TICKET_STATUS.has(String(childTicket.status ?? ""))
						) {
							delete childTicket.blockedReason;
							found.store.setTicketStatus(childTicket, "aborted", "已取消（级联）");
						}
						if (abortTicket(childId)) {
							emitOrchestrationState(childId, "canceled", { cascade: true });
						} else {
							abortWorkerTicket(childTicket?.employee ?? found.ticket.employee, childId);
						}
					}
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					console.warn(`[orch] 级联取消异常（不影响本票取消）: ${detail.slice(0, 160)}`);
				}
			}
			if (CANCEL_TERMINAL_STATUSES.has(originStatus)) {
			return {
				status: 400,
				body: {
					ok: false,
					error: "ticket_terminal",
					message: `任务已终态（${originStatus}），不能再作废`,
				},
			};
		}
		store.cancelTicket(ticketId, internalConversationId(found.ticket, ticketId, store));
		// 决策上报/续行（2026-11-19 批2）：worker 可能正挂起等上报答复 / 预算内续轮。
		// 作废位在服务端的簿记库里，worker 自己查不到——停一次执行（M0 2026-11-22：
		// 按票的 AbortController，signal 会经 supervisor.run / employee.run 停掉 pool /
		// 外部 CLI），让它停止续行与等待、收完已受理的提交就退。
		// 没有控制器（已结算 / 旧进程）只记一行，不影响作废本身。
		// 2026-11-23：native 退役；历史 native 单 / 没有 employee 字段的老单也按池取消，
		// 池里子进程建的子单在 supervisor 槽位表里，能收到 /run/:id/abort。
		const employeeKind: string | undefined = found.ticket.employee;
		if (abortTicket(ticketId)) {
			console.log(`[ticket] 作废终止信号已发 ticket=${ticketId.slice(0, 12)}`);
		} else if (
			employeeKind === "pool" ||
			employeeKind === "native" ||
			// 2026-12-05 双运行时：host 与池同一个取消回落（各自的 supervisor），
			// 按 employee 选控制面。
			employeeKind === "host" ||
			employeeKind === undefined
		) {
			abortWorkerTicket(employeeKind, ticketId);
		} else {
			console.log(
				`[ticket] 没有可中止的控制器（可能已结算/旧进程）ticket=${ticketId.slice(0, 12)}`,
			);
		}
		return { status: 200, body: { ok: true, status: "canceled" } };
	} finally {
		found.store.close();
	}
}

/**
 * 一个编排组（票面 `groupId`）里的全部票（2026-12-12 二期 E）。
 *
 * 组可能落在顶层 workRoot，也可能落在某个领域的 `managers/<domain>/runs`；逐目录
 * 读 `ticketsInGroup`，去重后按创建时间稳定排序。读不出的目录跳过，不让一个坏目录
 * 把整组取消带成 500。组概念不是新实体——这里只读既有票表。
 */
export function groupTicketsOf(workRoot: string, groupId: string): Ticket[] {
	const safeGroup = groupId.trim();
	if (!safeGroup) return [];
	const seen = new Set<string>();
	const tickets: Ticket[] = [];
	for (const dir of ticketRunDirs(workRoot)) {
		let store: Store | null = null;
		try {
			store = new Store(dir);
			for (const ticket of store.ticketsInGroup(safeGroup)) {
				if (seen.has(ticket.id)) continue;
				seen.add(ticket.id);
				tickets.push(ticket);
			}
		} catch {
			/* 单个 runs 目录读不出来不影响其他目录 */
		} finally {
			store?.close();
		}
	}
	return tickets.sort(
		(a, b) =>
			String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) ||
			a.id.localeCompare(b.id),
	);
}

/**
 * 组取消顺序：组内有父子票时先子后父；只有同级票时按创建时间逐张停。
 *
 * 复用既有 `cancellationOrder`（后代在前、父在最后），但**只把组内票放进顶层清单**：
 * 组外父票不因「子票在组里」被顺带取消（组取消 = 停这一组，不是停它的上游）。
 * 每张组票自己的后代仍由 `cancelTicketAction` 的既有级联负责。
 */
export function groupCancellationOrder(workRoot: string, groupId: string): string[] {
	const tickets = groupTicketsOf(workRoot, groupId);
	if (tickets.length === 0) return [];
	const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
	const roots = tickets.filter(
		(ticket) => !ticket.parentTicketId || !byId.has(ticket.parentTicketId),
	);
	const seen = new Set<string>();
	const order: string[] = [];
	for (const root of roots) {
		const found = findTicket(workRoot, root.id);
		if (!found) {
			if (!seen.has(root.id)) {
				seen.add(root.id);
				order.push(root.id);
			}
			continue;
		}
		try {
			for (const id of cancellationOrder(found.store, root.id)) {
				if (!byId.has(id) || seen.has(id)) continue;
				seen.add(id);
				order.push(id);
			}
		} finally {
			found.store.close();
		}
	}
	// 防御异常数据（环 / 父票缺失）：没进过清单的组内票最后补上。
	for (const ticket of tickets) {
		if (seen.has(ticket.id)) continue;
		seen.add(ticket.id);
		order.push(ticket.id);
	}
	return order;
}

/**
 * 整组取消（2026-12-12 二期 E，`POST /agent/orchestration/groups/:groupId/cancel`）。
 *
 * 只逐张调用既有 `cancelTicketAction`，不另写停执行通道：
 * - 有父子票的组先子后父（`groupCancellationOrder`）；
 * - 无父票的组只停同级；
 * - 已终态的票记 `alreadyTerminal`，不回滚、不算失败；
 * - 已在作废簿记里的票记 `alreadyCanceled`（重试同一请求是幂等的）。
 *
 * 返回 404 = 组不存在 / 没有票；400 = 组存在但全部逐张取消都失败（附明细）；
 * 部分成功仍 200，`failed` 里给失败明细，调用方不静默吞掉。
 */
export function cancelGroupAction(
	store: DelegationReceipts,
	workRoot: string,
	groupId: string,
): TicketActionResult {
	const tickets = groupTicketsOf(workRoot, groupId);
	if (tickets.length === 0) {
		return {
			status: 404,
			body: { ok: false, error: "not_found", message: "组不存在或没有子会话" },
		};
	}
	const order = groupCancellationOrder(workRoot, groupId);
	const canceled: string[] = [];
	const alreadyCanceled: string[] = [];
	const alreadyTerminal: Array<{ ticketId: string; status: string }> = [];
	const failed: Array<{ ticketId: string; error: string; message?: string }> = [];
	for (const ticketId of order) {
		const found = findTicket(workRoot, ticketId);
		if (!found) {
			failed.push({ ticketId, error: "not_found", message: "票在索引里，但 ticket.json 读不出来" });
			continue;
		}
		try {
			const wasCanceled = store.isCanceled(ticketId);
			const result = cancelTicketAction(store, workRoot, ticketId);
			if (result.status === 200) {
				(wasCanceled ? alreadyCanceled : canceled).push(ticketId);
				continue;
			}
			if (result.status === 400 && result.body.error === "ticket_terminal") {
				alreadyTerminal.push({
					ticketId,
					status: String(found.ticket.status ?? ""),
				});
				continue;
			}
			failed.push({
				ticketId,
				error: String(result.body.error ?? "cancel_failed"),
				...(result.body.message ? { message: String(result.body.message) } : {}),
			});
		} finally {
			found.store.close();
		}
	}
	const ok = failed.length === 0;
	// 部分成功（至少一张真停了）仍算业务成功：200 + failed 明细；全部失败才 400。
	const changed = canceled.length + alreadyCanceled.length + alreadyTerminal.length;
	console.log(
		`[orch] 组取消 group=${groupId.slice(0, 12)} total=${tickets.length} canceled=${canceled.length} already=${alreadyCanceled.length + alreadyTerminal.length} failed=${failed.length}`,
	);
	return {
		status: ok || changed > 0 ? 200 : 400,
		body: {
			ok,
			partial: !ok && changed > 0,
			groupId,
			canceled,
			alreadyCanceled,
			alreadyTerminal,
			failed,
		},
	};
}

export function retryTicketAction(
	store: DelegationReceipts,
	workRoot: string,
	ticketId: string,
	runtime: DelegationRuntime,
): TicketActionResult {
	const found = findTicket(workRoot, ticketId);
	if (!found) return { status: 404, body: { ok: false, error: "not_found" } };
	try {
		const ticket = found.ticket;
		const originStatus = String(ticket.status ?? "");
		const canceled = store.isCanceled(ticketId);
		if (!RETRYABLE_STATUSES.has(originStatus) && !canceled) {
			return {
				status: 400,
				body: { ok: false, error: "not_retryable", message: "只有失败 / 中止 / 已作废的单能重试" },
			};
		}
		const requirement = String(ticket.prompt ?? "").trim();
		if (!requirement) {
			return {
				status: 400,
				body: { ok: false, error: "missing_requirement", message: "原单没有需求正文（prompt），无法重派" },
			};
		}
		const conversationId = internalConversationId(ticket, ticketId, store);
		if (conversationId === null) {
			return {
				status: 400,
				body: { ok: false, error: "missing_conversation", message: "原单没有来源会话信息，无法确定回写目标" },
			};
		}

		const domain = String(ticket.options?.domain ?? "");
		const project = toProjectRef(ticket.options?.project);
		const retryCount = store.countRetries(ticketId) + 1;
		const requestId = `retry:${ticketId}:${retryCount}`;
		const fingerprint = requestFingerprint({ ticketId, requirement, domain, retryCount });
		// 父子会话控制面（2026-12-12 二期 E）：组内单重试沿用票面 groupId / dependsOn，
		// 否则重试出来的新单会掉出组、父会话里看不到。编排总闸关着时不读这两个字段。
		const orchestrationOn = flagEnabled("ORCHESTRATION_ENABLED");
		const retryGroupId = orchestrationOn ? String(ticket.groupId ?? "").trim() : "";
		const retryDependsOn =
			orchestrationOn && Array.isArray(ticket.dependsOn)
				? ticket.dependsOn.filter((id): id is string => typeof id === "string" && id.trim() !== "")
				: [];
		const retryBudget = orchestrationOn ? ticket.budgetJson : undefined;
		const begun = store.begin(requestId, fingerprint, {
			explicit: true,
			workRoot,
			// HTTP 重试端点直接触发 → script（RUN_SOURCE=false 时 begin 不落列）。
			runSource: "script",
			// 授权依据（批 19 §六）：重试也是一次受理，记下当时的审批档位。
			authority: currentAuthority(),
		});
		if (begun.kind !== "new") {
			return {
				status: 409,
				body: { ok: false, error: "retry_conflict", message: "这次重派已经受理过，返回原单" },
			};
		}

		const { ticketId: newTicketId } = startDelegation(
			{
				conversationId,
				domain,
				requirement,
				requestId,
				...(project ? { project } : {}),
				...(retryGroupId ? { groupId: retryGroupId } : {}),
				...(retryDependsOn.length > 0 ? { dependsOn: retryDependsOn } : {}),
				...(retryBudget ? { budgetJson: retryBudget } : {}),
			},
			runtime,
		);
		if (newTicketId) store.accept(requestId, newTicketId, conversationId);
		else store.markFailed(requestId);
		return { status: 200, body: { ok: true, ticketId: newTicketId } };
	} finally {
		found.store.close();
	}
}

export function projectHasInFlightTickets(workRoot: string, projectId: string): boolean {
	const dirs = [workRoot];
	for (const entry of listManagers(workRoot)) {
		const runsDir = entry.meta?.runs_dir;
		if (runsDir && fs.existsSync(runsDir)) dirs.push(runsDir);
	}
	for (const dir of dirs) {
		const store = new Store(dir);
		try {
			for (const row of store.listTickets(500)) {
				if (TERMINAL_TICKET_STATUS.has(row.status)) continue;
				const ticket = readTicketJson(dir, row.id);
				if (ticket?.options?.project?.id === projectId) return true;
			}
		} catch {
			/* 单个 runs 目录读不出来不当成「有在飞单」，别把删除卡死 */
		} finally {
			store.close();
		}
	}
	return false;
}

/**
 * worker 插话转发（2026-11-19 插话统一 批1）。
 *
 * 把一条消息递给**正在跑**的 worker（M0 2026-11-22：按执行器分派——pool 走池的 `/say`；
 * 历史 native 单已并入 pool）。语义与会话侧 steer 一致：
 * mode=steer 插进当前轮（正文带 `[插话]` 标记行），followUp 排到本轮收尾之后。
 *
 * 发言权沿用任务专线口径：HTTP 端点（人/设备）与 `/tickets/:id/say` 同一道 API 鉴权，
 * 不另查会话；agent 调用方（`send_to_agent`）传 `senderConversationId`，必须是这张单
 * 的来源会话才能插话。`WORKER_STEER_ENABLED=false` 时通道整体下架（一律 400）。
 * 外部 CLI 执行器没有注入口，如实报 `worker_not_running`（明确不做，见方案 §6）。
 */
export async function forwardWorkerMessageAction(
	workRoot: string,
	ticketId: string,
	input: { mode: "steer" | "followUp"; text: string },
	senderConversationId: number | null = null,
): Promise<{ status: 202 | 400 | 404; body: Record<string, unknown> }> {
	if (!workerSteerEnabled()) {
		return {
			status: 400,
			body: {
				ok: false,
				error: "worker_steer_disabled",
				message: "worker 插话通道已下架（WORKER_STEER_ENABLED=false）",
			},
		};
	}
	const found = findTicket(workRoot, ticketId);
	if (!found) return { status: 404, body: { ok: false, error: "not_found" } };
	try {
		const ticketIdFound = found.ticket.id;
		let canceled = false;
		try {
			canceled = deadLetterStore().isCanceled(ticketIdFound);
		} catch {
			/* 簿记库挂了不挡插话判定 */
		}
		if (canceled) {
			return {
				status: 400,
				body: { ok: false, error: "ticket_canceled", message: "这张单已作废，插话不会送到执行端" },
			};
		}
		if (senderConversationId !== null) {
			const host = internalConversationId(found.ticket, ticketIdFound, deadLetterStore());
			if (host === null || host !== senderConversationId) {
				return {
					status: 400,
					body: {
						ok: false,
						error: "not_authorized",
						message: "这张单不是从你的会话派出去的，不能插话；想让打手改道请在派单会话里说",
					},
				};
			}
		}
		// 插话标记（2026-11-19 插话统一 批1）：只标 steer——模型据此知道这是半路引导；
		// followUp 是"下一轮再说"，不加标记。
		const text = input.mode === "steer" ? `[插话]\n${input.text}` : input.text;
		const delivered = await sayWorker(found.ticket.employee, ticketIdFound, text, input.mode);
		if (!delivered.ok) {
			return {
				status: 400,
				body: {
					ok: false,
					error: "worker_not_running",
					message: delivered.message ?? "这张单的打手现在没在跑，收不到插话",
				},
			};
		}
		// 日志只记单号 / 字数 / 模式，不记正文（日志不含对话内容）。
		console.log(
			`[ticket] 插话 ticket=${ticketIdFound.slice(0, 12)} chars=${input.text.length} mode=${input.mode}`,
		);
		return { status: 202, body: { ok: true, ticketId: ticketIdFound, mode: input.mode, status: "accepted" } };
	} finally {
		found.store.close();
	}
}

/**
 * 任务线程回话 / 返工（2026-12-02）：把一句话写进专线，再走 resume 链路。
 *
 * `continueDone=true` 时 chancellor 不再要求 blocked 任务，取最后一个 task 用同一个
 * worker 会话跑一轮；这就是"完成它不代表完成了，还要能返工"的入口。
 * 路由（delegation-mount 的 `/say`）与总管工具（task_control continue）共用这一份。
 */
export async function continueTaskReplyAction(
	workRoot: string,
	ticketId: string,
	text: string,
	runtime?: DelegationRuntime,
): Promise<{ status: 202 | 400 | 404 | 503; body: Record<string, unknown> }> {
	const found = findTicket(workRoot, ticketId);
	if (!found) return { status: 404, body: { ok: false, error: "not_found" } };
	try {
		const ticket = found.ticket;
		const status = String(ticket.status ?? "");
		const continueDone = CANCEL_TERMINAL_STATUSES.has(status);
		// 回滚开关：关掉后终态单一律回到旧的「已终态，不能再回话」。
		if (continueDone && !flagEnabled("TASK_CONTINUE_ENABLED")) {
			return {
				status: 400,
				body: {
					ok: false,
					error: "ticket_terminal",
					message: `任务已终态（${status}），不能再回话`,
				},
			};
		}
		let canceled = false;
		try {
			canceled = deadLetterStore().isCanceled(ticket.id);
		} catch {
			/* 簿记库挂了不挡回话 */
		}
		if (canceled) {
			return {
				status: 400,
				body: { ok: false, error: "ticket_canceled", message: "这张单已作废，回话不会送到执行端" },
			};
		}
		// 终态单没有 plan.json 才没有可续跑的任务；非终态仍按旧语义建专线 / 等模型。
		let hasPlan = false;
		try {
			const plan = JSON.parse(
				fs.readFileSync(path.join(found.store.ticketDir(ticket.id), "plan.json"), "utf8"),
			) as { tasks?: unknown };
			hasPlan = Array.isArray(plan.tasks) && plan.tasks.length > 0;
		} catch {
			hasPlan = false;
		}
		if (continueDone && !hasPlan) {
			return {
				status: 400,
				body: {
					ok: false,
					error: continueDone ? "continue_rejected" : "missing_conversation",
					message: continueDone ? "这单没有可续跑的任务计划" : "原单没有来源会话信息，无法确定回写目标",
				},
			};
		}
		let host = internalConversationId(ticket, ticket.id, deadLetterStore());
		// 2026-12-15 档 1 / 档 4：不预建展示会话、不预写 pi.user；owner 仅真实上层会话
		// （直派可无 = 0 → null）。输入由执行端首条 / 续跑输入承载。
		if (host === 0) host = null;
		const conversationExternalId = taskConversationExternalId(ticket.id);
		const { fellBack } = startDelegation(
			{
				conversationId: host ?? 0,
				domain: String(ticket.options?.domain ?? ""),
				requirement: text,
				resumeTicketId: ticket.id,
				...(continueDone ? { continueDone: true } : {}),
				resumeOnly: true,
				skipMessageMirror: true,
				sender: { kind: "chief", name: "主人" },
				resumeAuthor: { kind: "human" as const, name: "主人" },
			},
			runtime ?? defaultRetryRuntime(deadLetterStore()),
		);
		if (fellBack) {
			if (continueDone) {
				return {
					status: 400,
					body: {
						ok: false,
						error: "continue_rejected",
						message: "这单没能续跑：原单没有可用的工人会话或任务计划",
					},
				};
			}
			return {
				status: 202,
				body: { ok: true, ticketId: ticket.id, conversationId: conversationExternalId, status: "accepted" },
			};
		}
		// 2026-12-12 P0：任务线程里回答工人提问，也要清掉这张单的活跃上报。
		// 以前只有 escalation.ts 的 answerEscalation 会清；从任务线程回话这条路径不清，
		// questionPending 一直为真：后续 report 不唤醒、attention 不弹、新提问被限流拒。
		// 只在续跑真的被接住（上面 fellBack 分支已 return）后清，失败路径保留状态。
		clearEscalation(ticket.id);
		console.log(
			`[ticket] 回话 ticket=${ticket.id.slice(0, 12)} chars=${text.length} continue=${continueDone}`,
		);
		return {
			status: 202,
			body: { ok: true, ticketId: ticket.id, conversationId: conversationExternalId, status: "accepted" },
		};
	} finally {
		found.store.close();
	}
}

/**
 * 阶段 4.2：可执行检查未通过时的返工入口（复用 continueDone 同一条链）。
 *
 * 与 `continueTaskReplyAction` 的区别：
 * - **不写冒充主人的 pi.user / agent.message**，不按普通「回话」文案广播；
 * - feedback 只含固定模板（检查 key / 命令 / 退出码 / 尝试次数），不含 stdout/stderr；
 * - 是否允许返工（开关 / 次数 / 预算 / 取消）由调用方（execution-check-runner）先判。
 */
export async function resumeTicketForCheckRework(input: {
	ticketId: string;
	feedback: string;
}): Promise<{ ok: boolean; error?: string }> {
	const found = findTicket(chancellorWorkRoot(), input.ticketId);
	if (!found) return { ok: false, error: "not_found" };
	try {
		const ticket = found.ticket;
		let canceled = false;
		try {
			canceled = deadLetterStore().isCanceled(ticket.id);
		} catch {
			/* 簿记库挂了不挡返工判定 */
		}
		if (canceled) return { ok: false, error: "ticket_canceled" };
		let host = internalConversationId(ticket, ticket.id, deadLetterStore());
		// 2026-12-15 档 1 / 档 4（main）：不预建展示会话，任务专线写入口（ensureTaskConversation）
		// 已退役；owner 只认真实上层会话，直派可无（conversationId=0，输入由执行端续跑输入承载）。
		if (host === 0) host = null;
		const { fellBack } = startDelegation(
			{
				conversationId: host ?? 0,
				domain: String(ticket.options?.domain ?? ""),
				requirement: input.feedback,
				resumeTicketId: ticket.id,
				continueDone: true,
				resumeOnly: true,
				skipMessageMirror: true,
				trigger: "check_rework",
			},
			defaultRetryRuntime(deadLetterStore()),
		);
		if (fellBack) return { ok: false, error: "resume_rejected" };
		console.log(
			`[ticket] 检查返工 ticket=${ticket.id.slice(0, 12)} chars=${input.feedback.length}`,
		);
		return { ok: true };
	} finally {
		found.store.close();
	}
}

/**
 * 上报答复的续跑入口（2026-12-10 收敛）：worker 发完提问已结束本轮，答复作为
 * 同一会话新一轮的输入。与 `/tickets/:id/say` 的区别：不写第二条人类消息
 * （答复已由 escalation.ts 投影成 `agent.message`），只负责"续跑"这一半。
 */
export function resumeTicketFromEscalation(input: {
	ticketId: string;
	conversationId: number;
	domain: string;
	answer: string;
	answeredBy: "chief" | "user";
}): { ok: boolean; error?: string } {
	const { fellBack } = startDelegation(
		{
			conversationId: input.conversationId,
			domain: input.domain,
			requirement: input.answer,
			resumeTicketId: input.ticketId,
			resumeOnly: true,
			skipMessageMirror: true,
				sender:
					input.answeredBy === "chief"
						? { kind: "chief", name: "总管" }
						: { kind: "chief", name: "主人" },
				resumeAuthor:
					input.answeredBy === "chief"
						? { kind: "chief" as const, name: "总管" }
						: { kind: "human" as const, name: "主人" },
			},
		defaultRetryRuntime(deadLetterStore()),
	);
	if (fellBack) return { ok: false, error: "resume_rejected" };
	// 日志只记单号 / 字数，不记正文（日志不含对话内容）。
	console.log(
		`[ticket] 上报答复续跑 ticket=${input.ticketId.slice(0, 12)} chars=${input.answer.length}`,
	);
	return { ok: true };
}

export { defaultRetryRuntime, internalConversationId, toProjectRef };
