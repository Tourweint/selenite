/**
 * 端点挂载（mountDelegationApi：票据列表 / 详情 / 取消与重试入口）
 *
 * 2026-11-13 从 delegation-api.ts 的 L644–L1052 整段切出；正文原文搬运，未改一行实现。
 */

import { listManagers } from "@lifediary/chancellor/manager/registry";
import { readJson, Store } from "@lifediary/chancellor/store";
import { Ticket } from "@lifediary/chancellor/types";
import { bashJobsDir, listBgJobs } from "./bash-background.ts";
import { DelegationReceipts } from "./delegation-receipts.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { appendTaskEvent, getTaskConversation, setTaskBaselineProvider } from "./task-conversation.ts";
import { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import { delegationCancelEnabled, fanoutGroupEnabled, ticketsHideArchived } from "./delegation-gates.ts";
import { projectTicketBgJobs, ticketBgJobsEnabled } from "./delegation-checks.ts";
import { applyCancelProjection, deadLetterStore, messagesOf, runSourceOfTicket, runStateOf } from "./delegation-jobs.ts";
import type { TicketLocation, TicketSummary } from "./delegation-jobs.ts";
import { chiefNamesLoader, conversationIdOf, conversationTitlesLoader, externalChatIdsLoader, summarizeFanoutGroup, summarizeTickets } from "./delegation-summary.ts";
import type { DelegationApiOptions } from "./delegation-summary.ts";
import { ticketWorkerView } from "./ticket-worker.ts";
import { cancelTicketAction, continueTaskReplyAction, defaultRetryRuntime, forwardWorkerMessageAction, internalConversationId, retryTicketAction } from "./delegation-actions.ts";
import { createDirectTask } from "./direct-task.ts";
import { CreateDirectTaskSchema } from "@lifediary/shared";
import { acceptanceInspectorEnabled, chancellorRuntimeEnabled, taskBillEnabled } from "@lifediary/core/flags";
import { readTaskWork } from "./task-work-log.ts";
import { buildTicketBill } from "./task-bill.ts";
import { acceptanceViewOf, readAcceptanceReport } from "./acceptance-inspect.ts";
import { readChatMeta } from "@lifediary/agent/agent/session-meta.ts";
import { TASK_CONVERSATION_PREFIX } from "@lifediary/agent/agent/shared.ts";
import { chiefChatReportEnabled, deliverReportToVisibleChiefChat } from "@lifediary/agent/agent/chief-chat-report.ts";

export function mountDelegationApi(app: Hono, opts: DelegationApiOptions = {}): void {
	const workRootOf = (): string => path.resolve(opts.workRoot ?? chancellorWorkRoot());
	// 与只读投影同一个懒建口径：注入了就用注入的，否则用进程内单例。
	const storeOf = (): DelegationReceipts => opts.store ?? deadLetterStore();

	// 键控基线的票面来源（2026-11-10 批 21 §四）：验收标准 = ticket.json 的 steps
	// + plan.json 里各任务的 writes。专线模块不 import 任务中心，由这里注入。
	// 任何读取失败都返回 null（不写基线），绝不挡专线本身的写入。
	setTaskBaselineProvider((ticketId) => {
		try {
			const found = findTicket(workRootOf(), ticketId);
			if (!found) return null;
			try {
				const steps = Array.isArray(found.ticket.steps) ? found.ticket.steps : [];
				let writes: string[] = [];
				try {
					const plan = JSON.parse(
						fs.readFileSync(path.join(found.store.ticketDir(ticketId), "plan.json"), "utf8"),
					) as { tasks?: Array<{ writes?: unknown }> };
					writes = (plan.tasks ?? []).flatMap((task) =>
						Array.isArray(task.writes)
							? task.writes.filter((item): item is string => typeof item === "string")
							: [],
					);
				} catch {
					// 还没规划 / 坏文件：只写 steps
				}
				return { id: ticketId, steps, writes: [...new Set(writes)] };
			} finally {
				found.store.close();
			}
		} catch {
			return null;
		}
	});

	// 前端直派任务（2026-11-22）：新建任务不再先开宿主助手会话；直接建票 + 本机运行时。
	// 2026-12-05 四档开关：执行器按 WORKER_RUNTIME 解析；`DIRECT_TASK_POOL=false` →
	// 完全跟随设置；`WORKER_RUNTIME=off` → 400 dispatch_disabled（见 direct-task.ts）。
	app.post("/api/v1/agent/tasks", async (c) => {
		// 2026-12-08：契约只有一份——建单 body 用 shared 的 CreateDirectTaskSchema 解析。
		// 解析失败（缺 requirement / 字段类型不对）沿用 bad_request 口径，不静默建单。
		const parsed = CreateDirectTaskSchema.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) {
			return c.json(
				{ ok: false, error: "bad_request", message: "建单请求字段不合法" },
				400,
			);
		}
		const body = parsed.data;
		const result = await createDirectTask({
			requirement: body.requirement,
			projectRef: body.project,
			executor: body.executor,
			model: body.model,
			providerId: body.providerId,
		});
		if (!result.ok) return c.json(result.body, result.status);
		return c.json(result, 201);
	});

	app.get("/api/v1/tickets", async (c) => {
		const workRoot = workRootOf();
		const domainFilter = (c.req.query("domain") ?? "").trim();
		const limit = Math.min(Math.max(Number(c.req.query("limit")) || 100, 1), 300);
		const rows: TicketSummary[] = [];
		const loadExternal = externalChatIdsLoader();
		const loadTitles = conversationTitlesLoader(300);
		const chiefNameOf = chiefNamesLoader();
		const canceledIds = (() => {
			try {
				return storeOf().canceledTicketIds();
			} catch {
				return new Set<string>();
			}
		})();

		// 顶层 workRoot：不分管的老单（domain = null）
		rows.push(
			...(await summarizeTickets(workRoot, null, limit, loadExternal, loadTitles, chiefNameOf, canceledIds)),
		);
		for (const entry of listManagers(workRoot)) {
			const runsDir = entry.meta?.runs_dir;
			if (!runsDir || !fs.existsSync(runsDir)) continue;
			rows.push(
				...(await summarizeTickets(
					runsDir,
					entry.domain,
					limit,
					loadExternal,
					loadTitles,
					chiefNameOf,
					canceledIds,
				)),
			);
		}

		let filtered = domainFilter
			? rows.filter((row) => row.domain === domainFilter)
			: rows;
		// 归档任务专线不进列表（2026-12-05）：归档的是会话 `task-<票号>`，按同一份
		// chat-meta.archived 排除（侧栏任务专线 task-chat-index.ts 同口径）。只改列表；
		// 详情端点不判归档，老链接仍可看。放在最终 slice 之前，limit 语义允许因过滤少于 limit。
		// 回滚：TICKETS_HIDE_ARCHIVED=false / 0 / off（delegation-gates.ts）。
		if (ticketsHideArchived()) {
			const archived = new Set(readChatMeta().archived);
			if (archived.size > 0) {
				filtered = filtered.filter((row) => !archived.has(`${TASK_CONVERSATION_PREFIX}${row.id}`));
			}
		}
		filtered.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
		return c.json({
			ok: true,
			tickets: filtered.slice(0, limit),
			// 回滚开关下发：前端据此决定渲不渲染取消/重试按钮（开关关时不渲染）。
			cancelEnabled: delegationCancelEnabled(),
		});
	});

	/**
	 * 多副本聚合（2026-11-10 批 26 §二）：一组副本到齐了没有。
	 *
	 * 只读、只数事实：`groupId` = 同一次 requestId 扇出的那几张单（批 19 已把它们标成同一组）。
	 * `status = settled` 仅当**全部都终态**（终态表同任务中心，含作废位——作废后 harness
	 * 不再搬这张单的结果，等待方没必要再等它）。**不自动消费、不改任何单**。
	 *
	 * **人的消息不在这组里**：主人回话走 `POST /tickets/:id/say`（单线），不进组、
	 * 不影响 settled 判定；所以要等的只有执行端那几张副本。
	 * 开关沿用 `DELEGATION_FANOUT_GROUP`：关着时组这个概念不存在 → 404。
	 */
	app.get("/api/v1/tickets/groups/:groupId", (c) => {
		const groupId = c.req.param("groupId").trim();
		if (!fanoutGroupEnabled() || !groupId) {
			return c.json({ ok: false, error: "not_found" }, 404);
		}
		let canceledIds: Set<string> = new Set();
		try {
			canceledIds = storeOf().canceledTicketIds();
		} catch {
			/* 簿记库挂了不挡聚合：按"没有作废位"数，最多把一张已作废的单多等一会儿 */
		}
		const summary = summarizeFanoutGroup(workRootOf(), groupId, canceledIds);
		if (summary.total === 0) return c.json({ ok: false, error: "not_found" }, 404);
		return c.json({ ok: true, ...summary });
	});

	app.get("/api/v1/tickets/:id", async (c) => {
		const found = findTicket(workRootOf(), c.req.param("id"));
		if (!found) return c.json({ ok: false, error: "not_found" }, 404);
		try {
			// 对外的来源对话给 uuid；ticket 原文里的内部 id 不下发（对外 id 一律 uuid）。
			const conversationId = await conversationIdOf(found.ticket, externalChatIdsLoader());
			const titles = await conversationTitlesLoader(300)(
				conversationId ? [conversationId] : [],
			);
			const ticketView = { ...found.ticket };
			delete ticketView.originConversationId;
			// 作废位投影（扫尾批 1 A1）：详情同样叠加 canceled + status=canceled，
			// 原始状态放 originStatus，不丢事实。
			let canceled = false;
			try {
				canceled = storeOf().isCanceled(found.ticket.id);
			} catch {
				/* 簿记库挂了不挡详情 */
			}
			const projected = applyCancelProjection(ticketView, canceled);
			const runSource = runSourceOfTicket(found.ticket.id);
			const groupId = fanoutGroupEnabled()
				? String(found.ticket.idempotencyKey ?? "").trim() || null
				: null;
			// 后台任务投影（批 23 §二）：只列该单时间窗口内的摘要，日志正文另走 bg-jobs 端点。
			const bgJobs = ticketBgJobsEnabled()
				? (() => {
						try {
							return projectTicketBgJobs(found.ticket, listBgJobs(bashJobsDir()));
						} catch {
							return [];
						}
					})()
				: [];
			const worker = ticketWorkerView(found.ticket);
			// 阶段 2.3 可选验收人（2026-12-20）：开关开且报告文件可读时才出现可选字段；
			// 开关关 / 文件缺 / JSON 坏都不出现、不 500（坏文件只 warn）。
			const acceptanceCheck = acceptanceInspectorEnabled()
				? (() => {
						try {
							const file = readAcceptanceReport(found.store, found.ticket.id);
							return file ? acceptanceViewOf(file) : null;
						} catch {
							return null;
						}
					})()
				: null;
			return c.json({
				ok: true,
				ticket: projected,
				// 2026-12-10 任务即会话：ticket 号就是会话 id；runState 只表示执行状态。
				sessionId: found.ticket.id,
				runState: runStateOf(found.ticket.status),
				domain: found.domain,
				conversationId,
				conversationTitle: conversationId ? titles.get(conversationId) ?? null : null,
				chiefName: chiefNamesLoader()(found.ticket.options.domain),
				// 派给谁（2026-11-30）：执行器池 · 模型 X（含权限）；老票按 employee 兜底，
				// 连 employee 都没有才不出现这个键。
				...(worker ? { worker } : {}),
				// 触发来源（2026-11-10 批 15 §三，纯增量）：老数据 null 视为 human；
				// 没有回执 / RUN_SOURCE=false 时**不出现**这个键（前端零影响）。
				...(runSource ? { runSource } : {}),
				// 多副本归并（批 19 §五）：同 requestId 的单带同一个 groupId。
				...(groupId ? { groupId } : {}),
				// 后台任务摘要（批 23 §二）：开关关 / 窗口内没有时**不出现**（正文在 /bg-jobs/:id/log）。
				...(bgJobs.length > 0 ? { bgJobs } : {}),
				cancelEnabled: delegationCancelEnabled(),
				// 任务专线（2026-11-08 扫尾批 8g）：确定性会话 id（`task-<票号>`）。
				// 未建过时也会给 id；前端回读 GET messages 得到 404 就按"还没有记录"展示。
				//（TASK_AS_CONVERSATION 回滚开关 2026-11-21 退役，恒 true，字段留给旧客户端。）
				taskConversationEnabled: true,
				taskConversationId: getTaskConversation(found.ticket.id)?.conversationId ?? null,
				// 派活留言（2026-11-07）：谁在什么时候说了什么。老单没有记录 = 空数组。
				// 2026-12-10：新单从 task-<票号> 会话投影，旧留言表只给存量单兜底。
				messages: await messagesOf(found.ticket.id),
				// 阶段 2.3 验收检查（2026-12-20）：开关开且有可读报告时才出现（纯增量）。
				...(acceptanceCheck ? { acceptanceCheck } : {}),
				// 路径只给相对项目信息，不把 workRoot 绝对路径下发给客户端。
				project: found.ticket.options.project ?? null,
				// 计划附件（2026-11-09 §2.3）：可选字段，不出现 = 前端零影响。
				...(Array.isArray(found.ticket.steps) && found.ticket.steps.length > 0
					? { steps: found.ticket.steps }
					: {}),
				tasks: found.store.tasksOf(found.ticket.id).map((task) => {
					// attempt 链（2026-11-22 M3）：sqlite 不存这一列，任务目录里的
					// attempt-<n>.json 明文才是事实源；老单没有这些文件 = 不出现额外字段。
					const last = lastAttemptOf(
						path.join(found.store.ticketDir(found.ticket.id), task.dir),
					);
					return last === null ? task : { ...task, ...last };
				}),
				children: found.store.childrenOf(found.ticket.id).map((child) => ({
					id: child.id,
					status: child.status,
					parentTicketId: child.parentTicketId ?? found.ticket.id,
					updated_at: child.updated_at,
				})),
				// 迟到子单死信（2026-11-05 批次A A2）：父单已终态后子单结果无处并入的记账。
				// 只读投影：库打不开时给空数组，明细接口不能因为记账库挂了就 500。
				deadLetters: (() => {
					try {
						return deadLetterStore().listDeadLetters(found.ticket.id);
					} catch {
						return [];
					}
				})(),
			});
		} finally {
			found.store.close();
		}
	});

	/**
	 * 任务账单（2026-12-20，方案：2026-12-20-任务账单（单票用量·耗时·工具调用）方案.md）。
	 *
	 * 只读单票投影：用量 / 耗时 / 工具调用 / 卡在哪。鉴权沿用 /api/v1/* 中间件（失败 403 空体）；
	 * 未知单 404；`TASK_BILL=false|0|off` → 404 `task_bill_disabled`（前端据此隐藏账单卡）。
	 * 不暴露内部 conversationId；未知（外部 CLI / 老单）用 null 表示「未采集」，不填 0。
	 */
	app.get("/api/v1/tickets/:id/bill", (c) => {
		if (!taskBillEnabled()) {
			return c.json({ ok: false, error: "task_bill_disabled" }, 404);
		}
		const found = findTicket(workRootOf(), c.req.param("id"));
		if (!found) return c.json({ ok: false, error: "not_found" }, 404);
		try {
			let canceled = false;
			try {
				canceled = storeOf().isCanceled(found.ticket.id);
			} catch {
				/* 簿记库挂了不挡账单：按未作废投影 */
			}
			const bill = buildTicketBill({
				ticket: found.ticket,
				tasks: found.store.tasksOf(found.ticket.id),
				ticketDir: found.store.ticketDir(found.ticket.id),
				canceled,
			});
			return c.json({ ok: true, ticketId: found.ticket.id, bill });
		} finally {
			found.store.close();
		}
	});

	// ── 取消 / 重试（扫尾批 1 A1）────────────────────────────
	// 回滚开关关着时两个端点一个都不挂（404）；前端由列表的 cancelEnabled 同步不渲染。
	// 四档开关（2026-12-05 全关语义）：off 时 retry 拒绝（不建新票），cancel 保留。
	if (delegationCancelEnabled()) {
		app.post("/api/v1/tickets/:id/cancel", (c) => {
			const result = cancelTicketAction(storeOf(), workRootOf(), c.req.param("id"));
			return c.json(result.body, result.status);
		});
		app.post("/api/v1/tickets/:id/retry", (c) => {
			if (!chancellorRuntimeEnabled()) {
				return c.json({ ok: false, error: "dispatch_disabled", message: "派活未开启" }, 400);
			}
			const runtime = opts.retryRuntime?.() ?? defaultRetryRuntime(storeOf());
			const result = retryTicketAction(storeOf(), workRootOf(), c.req.param("id"), runtime);
			return c.json(result.body, result.status);
		});
	}

	// ── worker 插话通道（2026-11-19 插话统一 批1）────────────
	// 人的插话入口：把一条消息经池控制面转给**正在跑**的 worker。
	// mode 默认 steer（插进当前轮）；回滚 WORKER_STEER_ENABLED=false → 端点 400
	// （通道下架但路由保留——404 是"没有这个功能"，400 是"功能被关了"，两者分开）。
	// 外部 CLI 打手没有注入口，命中时 400 worker_not_running（边界如实写）。
	app.post("/api/v1/agent/delegations/:ticketId/message", async (c) => {
		const body = (await c.req.json().catch(() => null)) as
			| { mode?: unknown; text?: unknown }
			| null;
		const text = typeof body?.text === "string" ? body.text.trim() : "";
		if (!text) return c.json({ ok: false, error: "bad_request", message: "需要 text" }, 400);
		const mode =
			body?.mode === undefined || body.mode === null
				? "steer"
				: body.mode === "steer" || body.mode === "followUp"
					? body.mode
					: null;
		if (mode === null) {
			return c.json({ ok: false, error: "bad_request", message: "mode 只能是 steer / followUp" }, 400);
		}
		const result = await forwardWorkerMessageAction(
			workRootOf(),
			c.req.param("ticketId"),
			{ mode, text },
			null,
		);
		return c.json(result.body, result.status);
	});

	// ── 任务回话（2026-11-08 扫尾批 8g）──────────────────────
	// 一次 POST 驱动两件事：① 以用户条目写进 `task-<票号>` 专线（忙时 followUp）；
	// ② 走既有续跑链路把这句话交给执行端（resumeOnly：被拒不改派新单）。
	//（TASK_AS_CONVERSATION 回滚开关 2026-11-21 退役，路由恒挂。）
	{
		app.post("/api/v1/tickets/:id/say", async (c) => {
			// 四档开关（2026-12-05 全关语义）：回话 = 续跑，off 时不接（不建新票、不续跑）。
			if (!chancellorRuntimeEnabled()) {
				return c.json({ ok: false, error: "dispatch_disabled", message: "派活未开启" }, 400);
			}
			const body = (await c.req.json().catch(() => null)) as { text?: unknown } | null;
			const text = typeof body?.text === "string" ? body.text.trim() : "";
			if (!text) return c.json({ ok: false, error: "bad_request", message: "需要 text" }, 400);

			const found = findTicket(workRootOf(), c.req.param("id"));
			if (!found) return c.json({ ok: false, error: "not_found" }, 404);
			const ticketId = found.ticket.id;
			try {
				// 回话 / 返工共用一份实现（2026-12-02）：终态单走 continueDone，
				// 没有 plan / 没有宿主会话时如实 400；不会偷偷改派新单。
				const result = await continueTaskReplyAction(
					workRootOf(),
					ticketId,
					text,
					opts.sayRuntime?.() ?? defaultRetryRuntime(storeOf()),
				);
				if (result.status === 400 && result.body.error === "continue_rejected") {
					void appendTaskEvent(ticketId, {
						kind: "notice",
						text: "【系统】这张单没能续跑：原单没有可用的工人会话或任务计划。",
					});
				}
				return c.json(result.body, result.status);
			} finally {
				found.store.close();
			}
		});

		/**
		 * 历史补发（2026-12-08）：把某张单当年写回来源会话的汇报，补投到可见总管聊天。
		 *
		 * 方案 docs/设计方案/2026-12-08-工人汇报到可见总管.md。只读来源会话 transcript
		 * 找 `【任务 <票号>` 原文（不重拼、不读票面），走与在线投递完全相同的
		 * `deliverReportToVisibleChiefChat`（落点 / 开关 / receipts 去重一致）。
		 * 不改票、不改历史、不唤醒模型；重复调用返回 duplicate。
		 */
		app.post("/api/v1/tickets/:id/report-to-chief", async (c) => {
			if (!chiefChatReportEnabled()) {
				return c.json(
					{ ok: false, error: "disabled", message: "DELEGATION_REPORT_TO_CHIEF_CHAT 未开启（缺省关）" },
					400,
				);
			}
			const requested = c.req.param("id").trim();
			const found = findTicket(workRootOf(), requested);
			let ticketId = requested;
			let origin: number | null = null;
			try {
				if (found) {
					ticketId = found.ticket.id;
					origin = internalConversationId(found.ticket, ticketId, storeOf());
				}
			} finally {
				found?.store.close();
			}
			if (origin === null) {
				try {
					// 票目录已被清掉的历史单：回执表里通常还留着来源会话。
					origin = storeOf().lookupByTicket(ticketId)?.conversationId ?? null;
				} catch {
					origin = null;
				}
			}
			if (origin === null) {
				return c.json(
					{ ok: false, error: "missing_conversation", message: "这张单没有来源会话" },
					409,
				);
			}
			try {
				const session = await import("@lifediary/agent/agent/session.ts");
				const externalId = (await session.externalChatIds()).get(origin);
				const chat = externalId ? await session.openChat(externalId) : null;
				if (!chat) {
					return c.json({ ok: false, error: "conversation_not_found" }, 404);
				}
				const messages = await session.readTranscript(chat, 0);
				const prefix = `【任务 ${ticketId}`;
				// 只认 assistant 且正文以汇报头开头的条目：唤醒提示词里的复述是 user 角色，
				// 模型后来引用单号也不是报告本身。
				const report = [...messages]
					.reverse()
					.find(
						(message) =>
							message.role === "assistant" && message.text.trimStart().startsWith(prefix),
					);
				if (!report) {
					return c.json({ ok: false, error: "report_not_found" }, 404);
				}
				const status = await deliverReportToVisibleChiefChat({
					originConversationId: origin,
					ticketId,
					phase: reportPhaseOfText(report.text),
					text: report.text,
				});
				// 日志只记单号与枚举，不记正文。
				console.log(`[chief-report] 补投 ticket=${ticketId.slice(0, 40)} status=${status}`);
				switch (status) {
					case "delivered":
					case "duplicate":
					case "same_chat":
						return c.json({ ok: true, ticketId, status });
					case "no_target":
						return c.json(
							{ ok: false, error: "no_visible_chief_chat", message: "没有可见的总管聊天" },
							409,
						);
					case "missing":
						return c.json({ ok: false, error: "conversation_missing" }, 409);
					case "disabled":
						return c.json({ ok: false, error: "disabled" }, 400);
					case "empty":
						return c.json({ ok: false, error: "report_empty" }, 400);
					case "error":
					default:
						return c.json({ ok: false, error: "internal" }, 500);
				}
			} catch (error) {
				console.warn(
					`[chief-report] 补投失败 ticket=${ticketId.slice(0, 40)}: ${
						error instanceof Error ? error.message.slice(0, 160) : String(error)
					}`,
				);
				return c.json({ ok: false, error: "internal" }, 500);
			}
		});

		// 工人工作过程（2026-12-01，方案《工人工作可见与续跑》Phase 1）：
		// 只读旁路日志，任务线程 2s 轮询 `?after=<n>`。开关关着 = 空数组、无 plan；
		// 不存在 / 非法票号 404。工作事件不写专线、不进模型上下文。
		app.get("/api/v1/tickets/:id/work", (c) => {
			const found = findTicket(workRootOf(), c.req.param("id"));
			if (!found) return c.json({ ok: false, error: "not_found" }, 404);
			const rawAfter = Number(c.req.query("after") ?? 0);
			const after = Number.isFinite(rawAfter) && rawAfter > 0 ? Math.floor(rawAfter) : 0;
			try {
				return c.json({ ok: true, ticketId: found.ticket.id, ...readTaskWork(found.ticket.id, after) });
			} finally {
				found.store.close();
			}
		});
	}
}

/** 汇报正文 → 阶段（补发端点的去重键用；前缀与 formatReport 的四行同源）。 */
function reportPhaseOfText(text: string): string {
	if (text.includes("】已完成：")) return "done";
	if (text.includes("】有一项需要你处理：")) return "needs_you";
	if (text.includes("】已中断：")) return "aborted";
	return "failed";
}

function findTicket(workRoot: string, ticketId: string): TicketLocation | null {
	const safeId = ticketId.trim();
	if (!safeId || safeId.includes("/") || safeId.includes("\\") || safeId.includes("..")) {
		return null;
	}
	const direct = readTicket(workRoot, safeId);
	if (direct) return { ticket: direct.ticket, store: direct.store, domain: null };
	for (const entry of listManagers(workRoot)) {
		const runsDir = entry.meta?.runs_dir;
		if (!runsDir) continue;
		const found = readTicket(runsDir, safeId);
		if (found) return { ticket: found.ticket, store: found.store, domain: entry.domain };
	}
	return null;
}

function readTicket(
	runsDir: string,
	ticketId: string,
): { ticket: Ticket; store: Store } | null {
	const file = path.join(runsDir, ticketId, "ticket.json");
	if (!fs.existsSync(file)) return null;
	try {
		const ticket = JSON.parse(fs.readFileSync(file, "utf8")) as Ticket;
		return { ticket, store: new Store(runsDir) };
	} catch {
		return null;
	}
}

/**
 * 任务目录里最近一次 attempt 的投影（2026-11-22 M3）。
 * 成功执行写的是 unknown，这里不展示（成功的任务不该带失败类）。
 * 文件缺失 / 坏了都不影响详情：返回 null，调用方原样给任务行。
 */
function lastAttemptOf(taskDir: string): { attempt: number; failureClass?: string } | null {
	let names: string[];
	try {
		names = fs.readdirSync(taskDir);
	} catch {
		return null;
	}
	let best: { attempt: number; failureClass?: string } | null = null;
	for (const name of names) {
		const matched = /^attempt-(\d+)\.json$/.exec(name);
		if (!matched) continue;
		const fileAttempt = Number(matched[1]);
		if (!Number.isFinite(fileAttempt)) continue;
		if (best !== null && fileAttempt <= best.attempt) continue;
		const record = readJson<{ attempt?: unknown; class?: unknown }>(
			path.join(taskDir, name),
		);
		if (record === null) continue;
		const attempt =
			typeof record.attempt === "number" ? record.attempt : fileAttempt;
		const cls = typeof record.class === "string" ? record.class : "";
		best = {
			attempt,
			...(cls !== "" && cls !== "unknown" ? { failureClass: cls } : {}),
		};
	}
	return best;
}

export { findTicket, readTicket };
