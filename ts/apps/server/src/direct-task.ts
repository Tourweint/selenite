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
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { startDelegation } from "./delegation-start-delegation.ts";
import type { DelegationMirrorEntry, DelegationRuntime } from "./delegation-delegation-kickoff.ts";
import {
	executorCustomEnabled,
	executorForDelegation,
	executorPluginsEnabled,
	executorRuntimeIssue,
	readExecutorConfig,
} from "./executor-config.ts";
import { workerRuntime } from "@lifediary/core";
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

	// 四档开关（2026-12-05 §3.2）：直派任务按档位定执行器；定出来的本机运行时没开
	// （典型：DIRECT_TASK_POOL=false 且设置默认存着 host）→ 明确失败，不静默换档。
	const forcedKind = directTaskExecutorKind(process.env);
	const executor = forcedKind
		? executorForDelegation(process.env, {}, forcedKind)
		: executorForDelegation();
	const executorIssue = executorRuntimeIssue(executor.employee);
	if (executorIssue) {
		return {
			ok: false,
			status: 400,
			body: { ok: false, error: "executor_disabled", message: executorIssue },
		};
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
	return {
		ok: true,
		ticketId: finalTicketId,
		conversationId: taskConversationExternalId(finalTicketId),
		// 单号被 chancellor 回落自生成（极端撞号）时，预建的那条线程是孤儿；
		// 真实线程由 mirror 首次写入时创建，前端落到任务详情更稳。
		conversationReady: chat !== null && finalTicketId === ticketId,
	};
}
