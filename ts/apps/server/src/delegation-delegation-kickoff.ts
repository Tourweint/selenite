/**
 * 派活的进度与「需要你」事件（2026-11-02；2026-11-03 补异步任务单字段）。
 *
 * 为什么单独一个模块：发事件的是工具（`tools.ts` 里的 `delegate`），
 * 收事件的是对话流（`agent.ts` 的 `chatStream`）。这两个文件本来就互相引用，
 * 再把通道塞进其中一边就会成环。放中间，两边都只依赖它。
 *
 * 2026-11-03：派单改成"立即受理、后台执行"。`startDelegation` 是这一段的最小骨架：
 * 同步返回任务单号，后台跑完再发事件 / 写汇报。真正的进程管理仍然在 chancellor 里。
 *
 * 2026-11-04：审批事件**借道本通道**（`type: "approval"`），因为它与派活同样是
 * "工具钩子写、对话流读"的一对多通道。只是借传输，与派活语义无关。
 */

import { ChancellorEvent, ChancellorRequest, TicketResult } from "@lifediary/chancellor";
import type { EmployeeProfile, RunInputAuthor, WorkerProfileSnapshot } from "@lifediary/chancellor/types";
import { TAKEOVER_HINT } from "@lifediary/agent/agent/turn-gate.ts";
import type { CustomExecutorDef, ExecutorKind } from "./executor-config.ts";
import { CHIEF_PARTNER_ID } from "@lifediary/agent/partner-contract.ts";
import { ProjectRef } from "@lifediary/agent/projects.ts";
import { taskConversationExternalId } from "./task-conversation.ts";
import { WorkSettlementInput } from "@lifediary/agent/work-record.ts";
import { DelegationPhase, type AgentMessage, type AgentMessageKind, type ExecutionCheck } from "@lifediary/shared";
import { chancellorWorkRoot } from "./ticket-locate.ts";
// 事件 / 汇报 / 镜像类型与派活纪律提示词已下沉 delegation-vocab.ts（B7）：
// agent 与 delegation 都要用，放任一侧都会造成反向依赖；这里再导出保持旧引用。
import type {
	DelegationEvent,
	DelegationReport,
} from "@lifediary/agent/delegation-vocab.ts";
export type { DelegationEvent, DelegationReport };
export {
	ATTENTION_ONE_QUESTION,
	ATTENTION_REPLY_GUIDANCE,
	GROUNDING_DISCIPLINE,
	WORK_REVIEW_HINT,
	WORK_SILENCE_DISCIPLINE,
} from "@lifediary/agent/delegation-vocab.ts";

/**
 * 按单隔离（2026-11-23）：auto = 跟随全局 `CHANCELLOR_TASK_ISOLATION`（且只在
 * git 项目上开 worktree）；worktree / direct 只对新单生效，续跑沿用原单快照。
 */
export type DelegationIsolation = "auto" | "worktree" | "direct";

/**
 * 参数值校验：非法值明确拒绝，不静默改成 direct / worktree。
 * 返回的 `isolation` 缺省 = 没传或 auto，调用方据此决定写不写 ticket 快照。
 */
export function normalizeDelegationIsolation(
	raw: unknown,
): { ok: true; isolation?: DelegationIsolation } | { ok: false; message: string } {
	if (raw === undefined || raw === null || raw === "") return { ok: true };
	if (raw === "auto" || raw === "worktree" || raw === "direct") {
		return { ok: true, isolation: raw };
	}
	return { ok: false, message: "isolation 必须是 auto / worktree / direct" };
}

export interface DelegationRuntime {
	/** 真正跑 chancellor 的入口；测试可替换 */
	run: (
		request: ChancellorRequest,
		options: { onEvent?: (event: ChancellorEvent) => void; signal?: AbortSignal },
	) => Promise<TicketResult>;
	emit: (conversationId: number, event: DelegationEvent) => void;
	/** 后台跑完后回灌会话；不传 = 不汇报 */
	report?: (conversationId: number, report: DelegationReport) => void;
	/**
	 * Agent 消息写入缝（2026-12-08 双向消息 P1）。
	 *
	 * 出站消息（总管→工人）落发送方会话；入站消息由 `report` 链路写回，
	 * 这里只给出站 + 任务专线镜像共用的一次性写入。不传 = 只落留言表与
	 * 镜像（单测 / 旧装配零改动）。`AGENT_MESSAGE_ENABLED=false` 时不调用。
	 */
	writeMessage?: (input: {
		conversationId: number;
		agent: AgentMessage;
		direction: "in" | "out";
	}) => Promise<boolean>;
	/** `DELEGATION_AUTO_REPORT`，默认 true */
		autoReport: boolean;
	/**
	 * 这张单当前有没有活跃上报（2026-12-10 收敛）。
	 *
	 * settle 时用它区分「正常结束」与「提问结束本轮」：后者的问题已经作为
	 * `agent.message` 唤醒过总管，settle 不再造汇报消息 / attention / 第二次唤醒。
	 * 不传 = 旧行为（单测与旧装配零改动）。
	 */
	hasActiveEscalation?: (ticketId: string) => boolean;
		/**
		 * 作废位查询（2026-11-07 扫尾批 1 A1）：单子被取消后，进度与终局都不再外发/回写。
		 * 不传 = 没有作废概念（单测与旧调用方零改动）。由装配层读 delegations 库现查，
		 * 这样取消发生后哪怕单子还在后台跑，也能立刻静默。
		 */
		isCanceled?: (ticketId: string) => boolean;
		/**
		 * 派新单后的任务标题生成（2026-12-17 任务自动标题）：只在新单派发成功时调一次，
		 * 传（票号, 派活消息正文）。不传 = 不生成（单测与旧调用方零改动）；异常不许冒泡。
		 * 由装配层注入 `task-title.ts` 的 `scheduleTaskTitle`（杂活模型一次调用，异步写票面）。
		 */
		generateTitle?: (ticketId: string, message: string) => void;
		/**
		 * 终态结算落一条 work 履历（2026-11-08 刀二 E2）。只在真终态调一次：
		 * done / failed / aborted / canceled；needs_you / idle 是中间态，不落账。
		 * 不传 = 不落账（单测与旧调用方零改动）。由装配层注入，内核不碰记忆库。
		 */
		recordWork?: (input: WorkSettlementInput) => void;
		/**
		 * 续跑前的授权重验（2026-11-10 批 19 §六）：按单号读受理回执里的审批档位。
		 * 不传 = 不重验（单测与旧调用方零改动）。
		 */
		authorityAtAccept?: (ticketId: string) => string | null;
		/** 现在的审批档位（`ask-all` / `ask-critical` / `none`）；不传 = 读不到，按更严处理。 */
		approvalLevelNow?: () => string | null;
		log?: (line: string) => void;
	}

/**
 * 派活方类型（原 delegation-messages 的 `DelegationSenderKind`，2026-12-10 随留言表退役
 * 搬到这里）：只用于出站消息的 `from` 与旧文本镜像的署名，不参与路由。
 */
export type DelegationSenderKind = "chief" | "partner" | "worker" | "system";

export interface DelegationKickoff {
	conversationId: number;
	/** 领域负责人；空串表示按 v0.3 直接派 worker（兼容旧行为） */
	domain: string;
	requirement: string;
	/**
	 * 预分配单号（2026-11-22 前端直派任务）：宿主先按这个号建任务专线，再落单。
	 * 只对新派生效；不传 = chancellor 自己生成。
	 */
	ticketId?: string;
	/**
	 * 强制执行器（2026-11-22 前端直派任务固定 pool）：不传 = 设置里的默认。
	 * 只对新派生效；续跑按原单快照走。
	 * 2026-12-05：自定义 CLI 的完整定义随 `custom` 一起带到这里，新单原样交给
	 * chancellor（`ChancellorRequest.customEmployee`）；没有自定义时形状不变。
	 */
	executor?: {
		employee: ExecutorKind;
		profile: EmployeeProfile;
		custom?: CustomExecutorDef;
	};
	/**
	 * ticket 准入优先级（2026-11-22 M1b）：0 最高，缺省 5。
	 * 由 delegate 工具按触发来源推导（`priorityOfRunSource`）；不来自模型参数，
	 * 也不落回执，只在派单时交给 chancellor 排队用。
	 */
	priority?: number;
	/** 这张单落在哪个已登记项目里（2026-11-03 方案 §5.5）；续跑时沿用原单 */
	project?: ProjectRef;
	/** 有值 = 续跑这张单；没有 = 新派 */
	resumeTicketId?: string;
	/**
	 * 续跑一张已经到终态的单（2026-12-02 返工）：chancellor 不再要求有 blocked 任务，
	 * 取最后一个 task 再用同一个 worker 会话跑一轮。只由任务线程的 `/say` 带。
	 */
	continueDone?: boolean;
	/** 幂等键；回执先落再入队，重启后同 id 只返回原单号。 */
	requestId?: string;
	/**
	 * 这条派活是谁说的（2026-11-07 派活留言）。
	 *
	 * 只用于**旁路簿记**：派单落一条"来自 X · 时间 · 原文"的留言，让任务详情
	 * 能回答"谁让我干这个"。不影响派单语义，也不改 chancellor 的任何输入。
	 * 缺省 = 不记留言（单测与旧调用方零改动）。
	 * 2026-12-08 P1：`id` 是可选的对外 id（总管 / 执事 uuid）；缺省按 kind 兜底。
	 */
	sender?: { kind: DelegationSenderKind; name: string; id?: string };
	/** 新派首条输入的作者（2026-12-15 档 1）；缺省按 sender 推导 / 旧「总管」文案。 */
	inputAuthor?: RunInputAuthor;
	/** 续跑输入的作者；缺省按 sender 推导 / 旧「总管回话」文案。 */
	resumeAuthor?: RunInputAuthor;
	/**
	 * 新消息路径（2026-12-08 双向消息 P1）：要发出的那条消息的意图与正文。
	 * `requirement` 仍是交给 chancellor 的执行要求（可能拼了项目记忆）；
	 * `body` 是给工人看的那句话，缺省 = `requirement`。
	 */
	messageKind?: AgentMessageKind;
	body?: string;
	/** `to` 解析出来的展示名（执行器 label）；缺省 "工人"。 */
	targetName?: string;
	/**
	 * 计划附件（2026-11-09 保证实现纵深 §2）：这条要求拆成的可核对动作序列。
	 * 已由 `normalizeDelegationSteps` 校验；缺省 = 旧行为（不落字段、不进提示词）。
	 */
	steps?: string[];
	/** 总管/领域经理直接拆好的任务（2026-11-23）；不传 = 整单一个任务。由 chancellor 校验。 */
	tasks?: unknown;
	/**
	 * 这张单在哪个目录里干活（2026-11-17）。绝对路径，已由 delegate 工具校验
	 * （存在 + 是目录 + 落在已登记根内）。只对新派生效；续跑沿用原单快照。
	 */
	workDir?: string;
	/**
	 * 这张单的工具权限档（2026-11-17）。覆盖执行器设置里的默认 permission，
	 * 与 `employee` / `model` 一样落进 ticket 快照；不传 = 跟随全局默认。
	 */
	employeePermission?: EmployeeProfile["permission"];
	/**
	 * 命名工人模板快照（2026-12-11 一期）：delegate 已解析好；只对新派生效。
	 * 续跑按原单票面快照走，不重新解析 profile 文件。
	 */
	workerProfile?: WorkerProfileSnapshot;
	/**
	 * 按单隔离（2026-11-23）：auto / 不传 = 跟随全局 `CHANCELLOR_TASK_ISOLATION`；
	 * worktree = 这张单强制隔离；direct = 直接在项目目录干。只对新单生效，
	 * 续跑沿用原单快照。
	 */
	isolation?: DelegationIsolation;
	/**
	 * 只续跑、不许改派（2026-11-08 扫尾批 8g 任务回话）。
	 *
	 * `delegate` 工具的既有语义是"续跑被拒就按新活派"；任务详情里的回话不能这样——
	 * 主人是回答这张单，不是让总管重开一件。true 时续跑在派活前被拒就只返回
	 * `fellBack=true`，不建新单（调用方据此提示"这单已经不在等回答"）。
	 */
	resumeOnly?: boolean;
	/**
	 * 任务回话的提示标记：任务线程回话不复述来源留言（留言表已退役，字段保留给既有调用方）。
	 */
	skipMessageMirror?: boolean;
	/** E 批 O1：编排批次 id；同一次父派活的全部子票共享。 */
	parentTicketId?: string;
	groupId?: string;
	dependsOn?: string[];
	/** E 批 O2：每票预算；缺省由 chancellor 按 ORCH_* env 填。 */
	budgetJson?: import("@lifediary/chancellor/types").TicketBudget;
	/** 阶段 4.2：随新单落盘的显式可执行检查（taskSeq 来自 tasks[] 序号）。 */
	checks?: Array<{ check: ExecutionCheck; taskSeq?: number }>;
	/**
	 * 阶段 4.2：本次续跑的触发来源。`check_rework` = 宿主检查未通过发起的返工：
	 * 不写冒充主人的 agent.message、不触发普通回话文案。
	 */
	trigger?: "check_rework";
}

// 工作根定义已下沉到 ticket-locate.ts（B3b）；这里原样转出，旧调用方零改动。
export { chancellorWorkRoot };

type Sink = (event: DelegationEvent) => void;

const sinks = new Map<number, Set<Sink>>();

export function watchDelegation(conversationId: number, sink: Sink): () => void {
	let set = sinks.get(conversationId);
	if (!set) {
		set = new Set();
		sinks.set(conversationId, set);
	}
	set.add(sink);
	return () => {
		set.delete(sink);
		if (set.size === 0) sinks.delete(conversationId);
	};
}

const delegationSinks = new Set<(event: DelegationEvent, conversationId: number) => void>();

export function watchAllDelegationEvents(
	sink: (event: DelegationEvent, conversationId: number) => void,
): () => void {
	delegationSinks.add(sink);
	return () => delegationSinks.delete(sink);
}

export function emitDelegation(conversationId: number, event: DelegationEvent): void {
	for (const sink of delegationSinks) {
		try {
			sink(event, conversationId);
		} catch {
			/* 订阅方异常不该影响派活 */
		}
	}
	const set = sinks.get(conversationId);
	if (!set) return;
	for (const sink of set) {
		try {
			sink(event);
		} catch {
			/* 订阅方异常不该影响派活 */
		}
	}
}

export function truncate(text: string, max: number): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

export const DELEGATION_STEPS_MAX = 12;

export const DELEGATION_STEP_MAX_CHARS = 200;

export function normalizeDelegationSteps(
	raw: unknown,
): { ok: true; steps?: string[] } | { ok: false; message: string } {
	if (raw === undefined || raw === null) return { ok: true };
	if (!Array.isArray(raw)) return { ok: false, message: "steps 必须是字符串数组" };
	if (raw.length === 0) return { ok: true };
	if (raw.length > DELEGATION_STEPS_MAX) {
		return { ok: false, message: `steps 最多 ${DELEGATION_STEPS_MAX} 条（当前 ${raw.length}）` };
	}
	const steps: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") return { ok: false, message: "steps 每一项都必须是字符串" };
		const text = item.trim();
		if (!text) return { ok: false, message: "steps 里不能有空步骤" };
		if (text.length > DELEGATION_STEP_MAX_CHARS) {
			return {
				ok: false,
				message: `每条步骤最多 ${DELEGATION_STEP_MAX_CHARS} 字（当前 ${text.length}）`,
			};
		}
		steps.push(text);
	}
	return { ok: true, steps };
}

// 2026-11-30 P7：四行口径与工人侧 REPORT 模板统一——不再各说各的（工人回的是 JSON REPORT，
// 这里给的是同一件事的四行说法；status 枚举 / 解锁行写法两个仓一个版本）。
export const REPORT_FOUR_LINES = [
	"状态：完成 = ready / 部分完成 = waiting / 卡住 = blocked / 失败 = failed / 不用做 = dropped",
	"结果：summary —— 一句话说清做成了什么（不是过程）",
	"证据：artifacts 里的产物相对路径 + 写完读回自检；没产物就写清跑了什么、看到什么输出",
	"解锁：blocked 时填 attention.question（kind：need_input / need_decision / need_action）；没卡住就不带 attention，等同「无」",
].join("\n");

export const CLARIFY_CONTRACT = [
	"【开工前先问清】",
	"- 大活（要改 3 个以上文件 / 要跑命令 / 涉及不可逆操作）开工前，先用 ask_user 确认三件事：",
	"  ① 对象是什么（哪个文件 / 哪个 App / 哪段时间）② 你期望的结果长什么样 ③ 怎么算做好了。",
	"- 一次只问一个，别把三个问题塞进一次；上一问答完再问下一句。",
	"- 小活不问（一句话能答的、单文件小改）——问多了是骚扰。",
].join("\n");

export function clarifyContractEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.AGENT_CLARIFY_CONTRACT ?? "").trim().toLowerCase();
	if (!raw) return true;
	return !["false", "0", "off"].includes(raw);
}

export function clarifyContractFor(partnerId: string | null): string | undefined {
	if (!clarifyContractEnabled()) return undefined;
	if (partnerId && partnerId !== CHIEF_PARTNER_ID) return undefined;
	return CLARIFY_CONTRACT;
}

export function formatReport(
	result: TicketResult,
	domain: string,
	options: {
		/**
		 * 同类失败连击已达阈值（2026-11-10 批 12 §一.4）：在 needs_you 那行末尾
		 * 追加接管建议。默认 false，旧调用方逐字节不变。
		 */
		takeover?: boolean;
	} = {},
): DelegationReport {
	const phase: DelegationPhase =
		result.status === "done"
			? "done"
			: result.status === "needs_you"
				? "needs_you"
				: result.status === "aborted"
					? "aborted"
					: "failed";
	const head = `【任务 ${result.ticketId}${domain ? ` · ${domain}` : ""}】`;
	const body =
		phase === "done"
			? `已完成：${result.line}`
			: phase === "needs_you"
				? `有一项需要你处理：${result.attention?.question ?? result.line}${
						options.takeover ? `（${TAKEOVER_HINT}）` : ""
					}`
				: phase === "aborted"
					? `已中断：${result.line}`
					: `未完成：${result.line}`;
	// 可续接信息（2026-11-13 批次二）：只挂在失败 / 中断单上；成功与 needs_you 不带（验收口径）。
	const resume =
		phase === "failed" || phase === "aborted"
			? {
					id: result.ticketId,
					conversationId: taskConversationExternalId(result.ticketId),
					partialReport: truncate(result.line, 160),
				}
			: undefined;
	return {
		ticketId: result.ticketId,
		phase,
		text: truncate(`${head}${body}`, 80),
		...(result.tasks?.some((task) => task.dir)
			? { productDirs: result.tasks.map((task) => task.dir).filter(Boolean).slice(0, 3) }
			: {}),
		...(resume ? { resume } : {}),
		...(result.failure ? { failure: result.failure } : {}),
	};
}

const PROGRESS_LABEL: Partial<Record<DelegationPhase, string>> = {
	accepted: "已受理",
	planning: "规划中",
	running: "进行中",
	reviewing: "核对中",
};

export function formatProgressLine(input: {
	phase: DelegationPhase;
	done: number;
	total: number;
	current: string;
	waitingOn?: string;
}): string {
	const label = PROGRESS_LABEL[input.phase] ?? input.phase;
	const count = input.total > 0 ? `（${input.done}/${input.total}）` : "";
	const waiting = input.waitingOn ? `，等 ${input.waitingOn}` : "";
	return `【进度】${label}：${input.current || "…"}${count}${waiting}`;
}

export function formatMessageLine(name: string, body: string): string {
	return `【留言】${name}：${body}`;
}

export { PROGRESS_LABEL, delegationSinks, sinks };
export type { Sink };
