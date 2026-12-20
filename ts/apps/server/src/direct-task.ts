/**
 * 前端直派任务（2026-11-22「底层工人统一进池」）。
 *
 * 侧栏「任务 → 新建任务」不再只开一个宿主助手会话：它直接建一张票。
 * 2026-12-05 四档开关起，执行器由 WORKER_RUNTIME 决定：单档 = 那一档；
 * both = 设置默认是 pool / host 就用它，否则 pool；DIRECT_TASK_POOL=false = 跟随设置；
 * off = 端点 400 dispatch_disabled，不建票。
 *
 * 单号先分配、任务专线先建、用户那句话先落成 `pi.user`，然后再落单——
 * 这样专线里第一条永远是主人说的话，而不是“已受理”的进度镜像；
 * 回话 / 重试也能从 `originConversationId` 找回这条线程。
 */

import process from "node:process";

import { allocateTicketId } from "@lifediary/chancellor/intake";
import { runChancellor } from "@lifediary/chancellor";
import { deadLetterStore } from "./delegation-jobs.ts";
import { requestFingerprint } from "./delegation-receipts.ts";
import type { EmployeePermission } from "@lifediary/chancellor/types";
import type { ExecutionCheck } from "@lifediary/shared";
import { executionChecksEnabled } from "@lifediary/core/flags";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { startDelegation } from "./delegation-start-delegation.ts";
import type { DelegationMirrorEntry, DelegationRuntime } from "./delegation-delegation-kickoff.ts";
import {
	executorCustomEnabled,
	executorForDelegation,
	executorPluginsEnabled,
	executorRuntimeIssue,
	isKnownExecutorId,
	isLoadedExecutorId,
	isSelectableExecutorKind,
	readExecutorConfig,
} from "./executor-config.ts";
import { taskExecutorPickerEnabled, workerRuntime } from "@lifediary/core/flags";
import { projectsStore, resolveDelegationProject } from "@lifediary/agent/projects.ts";
import {
	appendTaskEvent,
	appendTaskUserMessage,
	ensureTaskConversation,
	taskConversationExternalId,
	taskConversationMirror,
} from "./task-conversation.ts";
import { recordWorkSettlement } from "@lifediary/agent/work-record.ts";

export interface DirectTaskInput {
	requirement: string;
	/** 项目 id；不传 = 项目登记表里的默认项目（与 delegate 工具同口径）。 */
	projectRef?: string;
	/** 2026-12-08 建单指定执行器 kind；不传 = 旧逻辑（全局设置 / 四档开关）。 */
	executor?: string;
	/** 2026-12-08 建单指定模型；留空 = 跟随设置 / CLI 配置。 */
	model?: string;
	/** 2026-12-08 建单指定模型所属供应商（pool/host 消歧）。 */
	providerId?: string;
	/** 阶段 2.7（2026-12-20）：幂等键（走既有回执簿；不传时行为不变）。 */
	requestId?: string;
	/** E 批编排字段（2026-12-20 阶段 2.7 建父/子票用）：只对新单生效，不传时旧票形状。 */
	parentTicketId?: string;
	groupId?: string;
	dependsOn?: string[];
	/** 权限档（父票只读汇总锚点用）；不传 = 跟随全局默认。 */
	employeePermission?: EmployeePermission;
	/** 阶段 4.2：显式可执行检查（开关关时忽略，不落表） */
	checks?: ExecutionCheck[];
}

export type DirectTaskResponse =
	| {
			ok: true;
			ticketId: string;
			conversationId: string;
			/** false = 专线没建起来（模型未配置 / 存储不可用），前端落到任务详情。 */
			conversationReady: boolean;
	  }
	| { ok: false; status: 400; body: Record<string, unknown> };

/** 需求正文上限：与池 `/run` 的 instruction 上限同量级，防一次请求撑爆票面。 */
const MAX_REQUIREMENT_CHARS = 200_000;

function directTaskPoolEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.DIRECT_TASK_POOL ?? "").trim().toLowerCase();
	return raw !== "false" && raw !== "0" && raw !== "off";
}

/**
 * 直派任务固定哪个本机运行时（2026-12-05 四档开关 §3.2 第 3 条）：
 * - DIRECT_TASK_POOL 默认开 = 「固定本机默认运行时」：单档 = 那一档；
 *   both = 设置默认若是 pool / host 就用它，否则 pool。
 * - DIRECT_TASK_POOL=false = 完全跟随设置（返回 undefined，由 executorForDelegation 决定）。
 * off 档由 createDirectTask 上游直接 400，不会走到这里。
 *
 * 2026-12-05 自定义 CLI（§六.3）：默认执行器是**自定义 CLI** 且开关开着时返回
 * undefined，让 `executorForDelegation()` 跟随设置——否则页面加的自定义 CLI 永远
 * 接不到网页新建的任务。默认是 pool / host / 内置外部 CLI（claude-code 等）时行为不变。
 * 未加载 / 未知的自定义 id 在 `readExecutorConfig()` 已归一成 pool，这里不误判。
 *
 * 导出仅为单测直接验证规则；生产调用点只有 createDirectTask。
 */
export function directTaskExecutorKind(
	env: NodeJS.ProcessEnv = process.env,
): "pool" | "host" | undefined {
	if (!directTaskPoolEnabled(env)) return undefined;
	const config = readExecutorConfig(env);
	if (
		executorPluginsEnabled(env) &&
		executorCustomEnabled(env) &&
		config.custom.some((def) => def.id === config.employee)
	) {
		return undefined;
	}
	const runtime = workerRuntime(env);
	if (runtime === "pool" || runtime === "host") return runtime;
	if (runtime === "both") {
		return config.employee === "host" ? "host" : "pool";
	}
	return undefined;
}

function escalationText(event: {
	question?: string;
	context?: string;
	options?: readonly string[];
}): string {
	const head = `【需要你】${event.question ?? "工人有一个问题等你回答"}`;
	const context = event.context?.trim();
	const options = event.options?.filter(Boolean) ?? [];
	return [
		head,
		...(context ? [`背景：${context}`] : []),
		...(options.length > 0 ? [`候选：${options.join(" / ")}`] : []),
	].join("\n");
}

export async function createDirectTask(input: DirectTaskInput): Promise<DirectTaskResponse> {
	// 四档开关（2026-12-05 §3.3）：off = 派活关闭，直派任务端点直接拒绝、不建票。
	if (workerRuntime() === "off") {
		return {
			ok: false,
			status: 400,
			body: { ok: false, error: "dispatch_disabled", message: "派活未开启" },
		};
	}
	const requirement = String(input.requirement ?? "").trim();
	if (!requirement) {
		return {
			ok: false,
			status: 400,
			body: { ok: false, error: "bad_request", message: "requirement 不能为空" },
		};
	}
	if (requirement.length > MAX_REQUIREMENT_CHARS) {
		return {
			ok: false,
			status: 400,
			body: {
				ok: false,
				error: "bad_request",
				message: `requirement 超过上限（${requirement.length} > ${MAX_REQUIREMENT_CHARS} 字符）`,
			},
		};
	}

	const gate = resolveDelegationProject(input.projectRef, projectsStore());
	if (!gate.ok) {
		return {
			ok: false,
			status: 400,
			body: { ok: false, error: "needs_project", message: gate.text },
		};
	}

	// 四档开关（2026-12-05 §3.2）+ 按单覆盖（2026-12-08）：
	// - TASK_EXECUTOR_PICKER=false：三字段一律忽略，完全回到旧逻辑；
	// - 显式 executor：用它解析（不再走 directTaskExecutorKind），未知/未加载/不可选
	//   一律 400 executor_unavailable，绝不静默回落 pool；
	// - 不选 executor：保留原四档 / 设置默认逻辑；model / providerId 若给了则覆盖在
	//   解析出的 profile 上（三个字段都留空 = 与 2026-12-08 行为逐字一致）。
	const pickerEnabled = taskExecutorPickerEnabled(process.env);
	const wantedExecutor = pickerEnabled && typeof input.executor === "string"
		? input.executor.trim()
		: "";
	let executor;
	if (wantedExecutor) {
		if (!isSelectableExecutorKind(wantedExecutor, process.env)) {
			return {
				ok: false,
				status: 400,
				body: {
					ok: false,
					error: "executor_unavailable",
					message: `执行器「${wantedExecutor}」不可用（未知 / 未加载 / 不可选）`,
				},
			};
		}
		executor = executorForDelegation(process.env, {}, wantedExecutor);
	} else {
		const forcedKind = directTaskExecutorKind(process.env);
		executor = forcedKind
			? executorForDelegation(process.env, {}, forcedKind)
			: executorForDelegation();
	}
	if (pickerEnabled) {
		const model = typeof input.model === "string" ? input.model.trim() : "";
		const providerId = typeof input.providerId === "string" ? input.providerId.trim() : "";
		if (model || providerId) {
			executor = {
				...executor,
				profile: {
					...executor.profile,
					...(model ? { model } : {}),
					...(providerId ? { providerId } : {}),
				},
			};
		}
	}
	// 定出来的执行器现在能不能派新单（host 未开等）→ 明确失败，不静默换档。
	const executorIssue = executorRuntimeIssue(executor.employee);
	if (executorIssue) {
		return {
			ok: false,
			status: 400,
			body: { ok: false, error: "executor_disabled", message: executorIssue },
		};
	}

	const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
	const receipts = requestId ? deadLetterStore() : null;
	if (receipts && requestId) {
		const fingerprint = requestFingerprint({
			kind: "direct-task",
			requirement,
			projectId: gate.project.id,
			...(input.parentTicketId ? { parentTicketId: input.parentTicketId } : {}),
			...(input.groupId ? { groupId: input.groupId } : {}),
			...(input.dependsOn && input.dependsOn.length > 0 ? { dependsOn: input.dependsOn } : {}),
			...(input.employeePermission ? { employeePermission: input.employeePermission } : {}),
			...(input.executor ? { executor: input.executor } : {}),
			...(input.model ? { model: input.model } : {}),
			...(input.providerId ? { providerId: input.providerId } : {}),
			...(input.checks && input.checks.length > 0 && executionChecksEnabled()
				? { checks: input.checks }
				: {}),
		});
		const begun = receipts.begin(requestId, fingerprint, {
			explicit: true,
			workRoot: chancellorWorkRoot(),
		});
		if (begun.kind === "existing" || begun.kind === "conflict") {
			const existing = begun.receipt?.ticketId ?? "";
			if (existing) {
				return {
					ok: true,
					ticketId: existing,
					conversationId: taskConversationExternalId(existing),
					conversationReady: false,
				};
			}
			return {
				ok: false,
				status: 400,
				body: {
					ok: false,
					error: begun.kind === "conflict" ? "request_conflict" : "request_in_progress",
					message: begun.kind === "conflict" ? "同一请求号内容不一致" : "同一请求正在处理中",
				},
			};
		}
		if (begun.kind === "uncertain") {
			return {
				ok: false,
				status: 400,
				body: {
					ok: false,
					error: "request_uncertain",
					message: "同一请求号结果未知，不重复建单",
				},
			};
		}
	}

	const workRoot = chancellorWorkRoot();
	const ticketId = allocateTicketId(workRoot);
	// 先把线程建起来、把主人这句话落成 pi.user；专线不可用也不挡派活（只影响可见线程）。
	const chat = await ensureTaskConversation(ticketId);
	if (chat) await appendTaskUserMessage(ticketId, requirement);

	const store = deadLetterStore();
	const runtime: DelegationRuntime = {
		run: (request, options) => runChancellor({ ...request, workRoot }, options),
		// 直派任务没有“派活人会话”可回灌：进度 / 汇报走专线 mirror；上报写进专线，
		// 不触发全局“总管代答”轮（那条链要求一个真实的上层会话）。
		emit: (_conversationId, event) => {
			if (event.type === "escalation") {
				void appendTaskEvent(event.ticketId, {
					kind: "notice",
					text: escalationText(event),
				});
			} else if (event.type === "attention") {
				void appendTaskEvent(event.ticketId, {
					kind: "notice",
					text: `【需要你】${event.question}`,
				});
			} else if (event.type === "agent_message" && event.terminal !== true) {
				// 工人主动发回的 progress/report：直派任务没有上层会话，收件人就是主人；
				// 专线里这条是工人说的话（direction=out）。终态汇报已由 settle 的 mirror
				// 写过，这里跳过，避免同一 messageId 两条。
				const message = event.message;
				void appendTaskEvent(message.threadId, {
					kind: "message",
					text: message.body,
					entryKind: "agent.message",
					data: {
						...message,
						to: { kind: "human", id: "owner", name: "主人" },
						direction: "out",
					},
				});
			}
		},
		mirror: (id: string, entry: DelegationMirrorEntry) => taskConversationMirror(id, entry),
		autoReport: false,
		isCanceled: (id) => store.isCanceled(id),
		recordWork: recordWorkSettlement,
		log: (line) => console.warn(line),
	};

	const { ticketId: accepted, outcome } = startDelegation(
		{
			conversationId: chat?.internalId ?? 0,
			domain: "",
			requirement,
			project: gate.project,
			ticketId,
			executor,
			// 留言表照写；专线镜像跳过——那句话已经以真 pi.user 落过了。
			sender: { kind: "chief", name: "主人" },
			skipMessageMirror: true,
			...(requestId ? { requestId } : {}),
			...(input.parentTicketId ? { parentTicketId: input.parentTicketId } : {}),
			...(input.groupId ? { groupId: input.groupId } : {}),
			...(input.dependsOn && input.dependsOn.length > 0
				? { dependsOn: input.dependsOn }
				: {}),
			...(input.employeePermission ? { employeePermission: input.employeePermission } : {}),
			...(input.checks && input.checks.length > 0 && executionChecksEnabled()
				? { checks: input.checks.map((check) => ({ check })) }
				: {}),
		},
		runtime,
	);
	void outcome.catch((error: unknown) => {
		// 原始错误只进服务端日志；专线已经有留言与进度，不在这里重复播报。
		console.warn(
			`[direct-task] 单 ${ticketId.slice(0, 12)} 结算异常: ${
				error instanceof Error ? error.message.slice(0, 200) : "unknown"
			}`,
		);
	});

	const finalTicketId = accepted || ticketId;
	if (receipts && requestId) receipts.accept(requestId, finalTicketId, chat?.internalId);
	return {
		ok: true,
		ticketId: finalTicketId,
		conversationId: taskConversationExternalId(finalTicketId),
		// 单号被 chancellor 回落自生成（极端撞号）时，预建的那条线程是孤儿；
		// 真实线程由 mirror 首次写入时创建，前端落到任务详情更稳。
		conversationReady: chat !== null && finalTicketId === ticketId,
	};
}
