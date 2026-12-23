import { Type } from "typebox";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
	GenerationTask,
	ToolTask,
	defineExtension,
	defineTool,
	hook,
	type Extension,
	type HarnessSettings,
	type Registry,
	type RegistryReader,
	type ToolHookCall,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
	makeStep,
	stepRunEventsEnabled,
	toolDetail,
	type CliStepEvent,
	type PlanStep,
} from "@lifediary/chancellor/employee/steps";
import { POOL_TOOL_NAMES, pathBlockReason } from "@lifediary/chancellor/work-task-profile";
import type { ChancellorBillEvent } from "@lifediary/chancellor/types";
import { taskBillEnabled } from "@lifediary/core/flags";
import { agentMessageEnabled } from "../agent-message-write.ts";
import { loopGuardFor, loopGuardEnabled } from "../loop-guard.ts";
import { LOOP_GUARD_BLOCK_MESSAGE } from "./turn-gate.ts";
import { TASK_CONVERSATION_PREFIX } from "./shared.ts";

/**
 * 工人协议扩展（2026-12-12 切片 B 铺路第二步）。
 *
 * 把原先只活在 `apps/server` 的 `buildPoolRegistry` 里的工人能力抽成一个可安装到
 * 任意 registry / Harness 的扩展：
 * - 三件协议工具：`write_plan` / `escalate` / `reply`；
 * - `beforeTool` 钩子：白名单 → 回合上限 → 路径边界 → 防打转 → 起点上报 → bash 默认超时；
 * - `afterTool` / `afterResponse` 钩子：工作过程（工具终态 / 思考 / 正文）上报；
 * - 按会话号计数的回合额度与释放入口。
 *
 * **默认不改普通会话的工具面**：扩展本身不判断"我是谁"，它只负责被选中后生效。
 * 装配层用 `installWorkerExtension()` 拿到按外部会话 id 的选择器：
 * - 外部 id 以 `task-` 开头 → `{ add: [extension] }`（执行会话）；
 * - 其他会话 → `{ remove: [extension] }`（普通会话，工具面与安装前一致）。
 * `defaultSettings()` 还可把扩展从 Harness 的默认选择里去掉，这样没写过
 * `agent.extensions` 的旧普通会话也不会因为"装了新扩展"而多出三件工具。
 *
 * 池 / host 仍走 `buildPoolRegistry`（它内部就是安装这份扩展）；本批不切换执行路径。
 * 依赖方向：本模块在 `@lifediary/agent` 内，只依赖 `@lifediary/chancellor` 与同包模块，
 * 主 Harness（`lifecycle-harness.ts`）可以安全 import；`pool-tools.ts` 反向复用它。
 *
 * 与 chancellor 的 `worker-main.ts` 的关系：判据**照抄**，不另发明一套。
 * 两边各写一份"看起来差不多"的路径守卫，等于两个执行器有两种边界语义，
 * 出问题时没法用"宿主也是这么判的"互相印证。要改判据就连 chancellor 一起改。
 *
 * `defineExtension` 刻意**不带 `sections`**：系统提示词由装配层经会话 profile 传
 * （`buildTaskProfile` 的产物），不是 registry 闭包里的固定文本——一个池进程串行跑多票，
 * 每票的人设与任务都不同，registry 是进程级单例，塞不进去。同一个理由适用于目录边界：
 * `WorkerToolDeps.dirsOf(conversationId)` 每次现取，不烘焙进 registry，
 * 否则第二票会继续用第一票的 `taskDir` / `workDir`。池串行、可以无视会话号；
 * host / 主 Harness 并发多票，必须按会话号路由（2026-12-05 双运行时方案 §4.3）。
 */

/** 扩展名：registry 内唯一，也是 `agent.extensions` 选择的键。 */
export const WORKER_EXTENSION_NAME = "lifediary-worker";

/** 一次上报的载荷。`escalationId` 与长度裁剪由宿主负责（它才有 uuid 与持久化）。 */
export interface EscalationInput {
	question: string;
	context: string;
	urgency?: "low" | "normal" | "high";
	options?: string[];
}

export interface WorkerToolDeps {
	/**
	 * 当前会话的边界目录（`[taskDir, workDir, ...项目文件夹]`），按 `conversationId` 路由。
	 *
	 * 必须是**现取**的函数，不能传快照：registry 跨票复用、只建一次（设计文档 §4.3），
	 * 闭包进快照 = 第二票继续用第一票的目录边界 = 第二票能写第一票的 worktree。
	 * 池进程串行跑票、一次只有一张"当前票"，可以忽略会话号直接返回它；host / 主 Harness
	 * 并发多票，必须按会话号从自己的表里取。取不到会话 / 空闲（没有当前票）时返回空数组——
	 * `pathBlockReason` 对空目录列表一律 block，正是想要的。
	 * 2026-11-24：项目文件夹（主文件夹之外的根）共享读写真实目录，也在这里放行。
	 */
	dirsOf: (conversationId: number | undefined) => readonly string[];
	/** bash 默认超时秒数（`pool-settings.ts` 的 `bashTimeoutSeconds`）；<=0 = 不注入 */
	bashTimeoutSeconds: number;
	/**
	 * 上报出口：由装配层接 SSE / 队列，把问题送回宿主。
	 * `conversationId` 用来路由回该票的 run handle（池串行时可忽略）。
	 * 池进程**不**学 chancellor 往 stderr 写结构行——那套行协议是给"父进程 pipe 子进程"
	 * 设计的，池进程与宿主之间已经有 HTTP + SSE，另开一条 stderr 协议就是第二条通道。
	 */
	submitEscalation: (
		conversationId: number | undefined,
		input: EscalationInput,
	) =>
		| { ok: true; endsTurn?: boolean }
		| { ok: false; message: string }
		| Promise<{ ok: true; endsTurn?: boolean } | { ok: false; message: string }>;
	/**
	 * 工人中途发回一条消息（2026-12-08 P2-A `reply` 的 progress / report 两类）。
	 * 装配层负责构造 `AgentMessage` 并把它送上宿主事件流；**不唤醒** owner。
	 * `question` 不走这里——它复用 `submitEscalation` 的挂起 / 答复语义。
	 */
	submitReply: (
		conversationId: number | undefined,
		input: { messageKind: "progress" | "report"; body: string },
	) =>
		| { ok: true }
		| { ok: false; message: string }
		| Promise<{ ok: true } | { ok: false; message: string }>;
	/**
	 * 工人的工作过程出口（2026-12-01）：思考 / 工具 / 正文 / 目标卡。
	 * 装配层接 SSE，宿主落 `work.jsonl` 并给任务线程看；**不进模型上下文**。
	 * `conversationId` 用来路由回该票的 run handle（池串行时可忽略）。
	 */
	emitWork: (conversationId: number | undefined, step: CliStepEvent) => void;
	/**
	 * 任务账单出口（2026-12-20，合并 2026-12-21）：模型用量与顶层工具调用，只含数字与枚举。
	 * 装配层接 SSE（`TicketEvent.type="bill"`），宿主按 `eventId` 幂等落 `task_bill_events`。
	 * 不传 = 不记账单（单测 / 旧装配零改动）。
	 */
	emitBill?: (conversationId: number | undefined, bill: ChancellorBillEvent) => void;
	/**
	 * 票结束时清装配层自己的按会话表（host：目录表）。由 `releaseConversation` 调用；
	 * 池不用传——进程回收后自然清空。
	 */
	releaseConversation?: (conversationId: number) => void;
	/**
	 * 单轮工具调用上限（只认 `WORKER_POOL_MAX_TURNS`；缺省 0 = 不限）。
	 * `<=0` = 不限，因此默认情况下这段计数不生效；显式设了上限才拦。
	 */
	maxTurns?: number;
	/** 防打转日志前缀；缺省 `worker`。池 / host 传 `pool` 保持旧日志可 grep。 */
	logPrefix?: string;
	/**
	 * 扩容后装配层追加的工具（2026-12-22 设计 §三）：只读探索 / 技能 / 联网搜索 / 白名单 MCP。
	 * 执行回调由装配层接好：池进程不持 MCP 配置、不建连接；host 同进程直调宿主 MCP，
	 * pool 独立进程走宿主内部 HTTP 回调。不传 = 旧形态（只有协议三件 + 内核 CodingTools）。
	 */
	extraTools?: readonly ToolRegistration[];
	/** 追加工具的名字集合（含 `mcp__<server>__<tool>`）；`beforeTool` 白名单在此放行。 */
	extraToolNames?: readonly string[];
}

/**
 * 工具硬白名单。与 `task-profile.ts` 的 `POOL_TOOL_NAMES`（喂 profile 的那份）同源，
 * 不是抄的第二张表：定义层给七件、执行层拦到七件，两边必须永远是同一个列表。
 */
export const POOL_ALLOWED_TOOLS: ReadonlySet<string> = new Set<string>(POOL_TOOL_NAMES);

/**
 * 一次工具调用是否算进工作步骤（2026-12-01）。
 * 只报顶层调用：nested 是工具内部的实现细节；write_plan / escalate 各有
 * 自己的事件 / 上报，不再重复占一行；reply 自己会变成一条消息行，不再占一条工具
 * chip（设计 §9）。beforeTool 的起点与 afterTool 的终态必须共用这一条，否则会出现
 * 有开始没结束（或反过来）的悬空块。
 */
function reportsToolWork(call: ToolHookCall): boolean {
	return (
		call.parent === undefined &&
		call.name !== "write_plan" &&
		call.name !== "escalate" &&
		call.name !== "reply"
	);
}

/**
 * 从钩子 / 工具的 `api` 取会话号。
 * `api` 在单测里可能整个缺失（只测路径判定），取不到时返回 undefined；
 * 由装配层决定"没有当前票"的语义（池返回空目录，host 路由不到同样返回空）。
 */
function conversationIdOf(api: unknown): number | undefined {
	const value = (api as { conversationId?: unknown } | undefined)?.conversationId;
	return typeof value === "number" ? value : undefined;
}

/**
 * 工作事件的调用 id（2026-12-09 步骤起点上报）。
 *
 * 优先用内核的 `HookApi.taskId`：一次工具调用一个任务号，beforeTool / afterTool
 * 拿到的是同一个，跨轮也不会重号。拿不到（单测只给 conversationId、旧内核）时退回
 * 模型下发的 `ToolHookCall.id`（pi-ai `ToolCall.id`）；这个号只保证同一轮内唯一
 * （供应商可能每轮从 call_0 重数），跨轮复用是它已知的限制。两者都没有 = 无法与
 * 终态配对，调用方不发 `state:"run"`；afterTool 的终态照常发，读端按无 id 的旧口径处理。
 */
function stepCallIdOf(api: unknown, call: ToolHookCall): string {
	const taskId = (api as { taskId?: unknown } | undefined)?.taskId;
	if (typeof taskId === "number" && Number.isFinite(taskId)) return `t${taskId}`;
	return typeof call.id === "string" ? call.id.trim() : "";
}

/**
 * 决策上报工具。签名与 chancellor 的同名工具一致（question / context / urgency / options），
 * 差别只在出口：这里调 `deps.submitEscalation`，不走 stderr。
 * 2026-12-10 收敛：`submitEscalation` 回 `endsTurn` 时工具带 `control.terminate`，
 * 由内核在工具轮结束时收掉本轮（不等模型自己决定）；答复稍后由宿主投回、同一会话新起一轮。
 */
export function buildEscalateTool(submitEscalation: WorkerToolDeps["submitEscalation"]) {
	return defineTool({
		name: "escalate",
		description:
			"把一个需要人拍板 / 需要人回答的问题上报，发完本轮立刻结束、释放执行槽位。" +
			"只在**真有分叉**时用：两条都合理的路线要人选、缺一个只有人知道的事实、" +
			"要不要做一件不可逆 / 花钱的事。能从文件、任务书、项目记忆里查到的先自己查，别上报。" +
			"**一次只报一件事**；发出后不要自己猜答案、不要另找路子——答复会作为下一条消息回到本会话。",
		parameters: Type.Object({
			question: Type.String({
				description: "要拍板 / 要问的那一句话，具体到对方能直接回答（例：「目录结构选 A 还是 B」）",
			}),
			context: Type.String({
				description: "背景：为什么问、已经试过什么、各自的代价，让答的人不用猜",
			}),
			urgency: Type.Optional(
				Type.Union([Type.Literal("low"), Type.Literal("normal"), Type.Literal("high")], {
					description: "紧急度：high=卡着整单、normal=影响这一步、low=可以慢慢答；缺省 normal",
				}),
			),
			options: Type.Optional(
				Type.Array(Type.String(), {
					description: "候选答案，让人直接选；没有明确选项就不给",
				}),
			),
		}),
		async execute(args, api) {
			const result = await submitEscalation(conversationIdOf(api), {
				question: args.question,
				context: args.context,
				...(args.urgency ? { urgency: args.urgency } : {}),
				...(args.options ? { options: args.options } : {}),
			});
			const text = result.ok
				? "上报已受理，本轮到此结束（不要再调用工具）：不要自己猜答案、不要重试别的路、也不要再上报第二件事。" +
					"答复会作为下一条消息回到本会话，收到后按它继续。"
				: `上报没有发出：${result.message}`;
			return {
				output: [{ type: "text" as const, text }],
				...(result.ok ? {} : { isError: true }),
				...(result.ok && result.endsTurn ? { control: { terminate: true } } : {}),
			};
		},
	});
}

/**
 * 工人回话工具（2026-12-08 P2-A）。
 *
 * 三类共用一个入口，收件人由运行时绑定（线程 owner），schema 里**没有 `to`**：
 * - `question`：投影到既有 `escalate`（挂起 / 答复 / 唤醒总管），不另写状态机；
 * - `progress`：只落消息、不唤醒；
 * - `report`：终态交接（不唤醒；结算复用这条消息，不再补第二条汇报）。
 *
 * `escalate` 保留：旧会话的提示词 / 工具调用仍指向它，两者 question 语义完全一致。
 */
export function buildReplyTool(deps: Pick<WorkerToolDeps, "submitEscalation" | "submitReply">) {
	return defineTool({
		name: "reply",
		description:
			"给总管回一条消息。messageKind 可省，缺省 progress=同步进展（不唤醒对方，继续干活）；" +
			"question=需要人拍板/回答（发完本轮立刻结束、释放执行槽位，答复会作为下一条消息回到本会话）；" +
			"report=最终汇报（干完时发一次：运行层仍以 REPORT.md 结算，这条就是结算的汇报消息，不会再补第二条；" +
			"中途进展用 progress）。" +
			"一次只说一件事；能从文件、任务书、项目记忆里查到的先自己查，别拿 progress 当报备。",
		parameters: Type.Object({
			messageKind: Type.Optional(
				Type.Union(
					[Type.Literal("progress"), Type.Literal("question"), Type.Literal("report")],
					{
						description:
							"progress=进度 / question=提问（会等答复）/ report=最终汇报；缺省 progress",
					},
				),
			),
			body: Type.String({
				description:
					"要说的话，给人看的原话；question 时具体到对方能直接回答（例：「目录结构选 A 还是 B」）",
			}),
			options: Type.Optional(
				Type.Array(Type.String(), {
					description: "question 专用：候选答案，让人直接选；其它类型忽略",
				}),
			),
			urgency: Type.Optional(
				Type.Union([Type.Literal("low"), Type.Literal("normal"), Type.Literal("high")], {
					description: "question 专用紧急度：high=卡着整单、normal=影响这一步、low=可以慢慢答；缺省 normal",
				}),
			),
		}),
		async execute(args, api) {
			const conversationId = conversationIdOf(api);
			const body = String(args.body ?? "").trim();
			if (!body) {
				return {
					output: [{ type: "text" as const, text: "body 不能为空：把要对总管说的话写进 body。" }],
					isError: true,
				};
			}
			const kind = args.messageKind ?? "progress";
			if (kind === "question") {
				const result = await deps.submitEscalation(conversationId, {
					question: body,
					context: "",
					urgency: args.urgency ?? "normal",
					...(args.options && args.options.length > 0 ? { options: args.options } : {}),
				});
				const text = result.ok
					? "已上报，本轮到此结束（不要再调用工具）：不要自己猜答案、不要重试别的路、也不要再上报第二件事。" +
						"答复会作为下一条消息回到本会话，收到后按它继续。"
					: `上报没有发出：${result.message}`;
				return {
					output: [{ type: "text" as const, text }],
					...(result.ok ? {} : { isError: true }),
					...(result.ok && result.endsTurn ? { control: { terminate: true } } : {}),
				};
			}
			const result = await deps.submitReply(conversationId, {
				messageKind: kind,
				body,
			});
			const label = kind === "progress" ? "进度" : "汇报";
			const text = result.ok
				? kind === "report"
					? "已发送（最终汇报）。结论仍要写进 REPORT.md；结算会复用这条消息，不会再补一条。"
					: `已发送（${label}）。这不唤醒对方，继续干活；干完时把结论写进 REPORT.md。`
				: `消息没有发出：${result.message}`;
			return {
				output: [{ type: "text" as const, text }],
				...(result.ok ? {} : { isError: true }),
			};
		},
	});
}

/** 单条工作文本上限：思考/正文可能很长，任务线程只留一段可读的。 */
const WORK_TEXT_MAX = 4000;

function clipWorkText(value: unknown): string {
	if (typeof value !== "string") return "";
	const text = value.trim();
	if (!text) return "";
	return text.length <= WORK_TEXT_MAX ? text : `${text.slice(0, WORK_TEXT_MAX)}…`;
}

/**
 * 从 pi-ai 的 AssistantMessage 读 usage（2026-12-20）：只认数值字段，缺字段不编 0；
 * 有任意一个有限数值才算 provider 回了用量，全缺 = null（不记事件）。
 */
function usageOfMessage(
	message: unknown,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | null {
	if (!message || typeof message !== "object") return null;
	const rawUsage = (message as { usage?: unknown }).usage;
	if (!rawUsage || typeof rawUsage !== "object" || Array.isArray(rawUsage)) return null;
	const record = rawUsage as Record<string, unknown>;
	const keys = ["input", "output", "cacheRead", "cacheWrite"] as const;
	const out = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	let any = false;
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "number" && Number.isFinite(value)) {
			out[key] = Math.max(0, Math.floor(value));
			any = true;
		}
	}
	return any ? out : null;
}

/** 任务账单上报（2026-12-20）：开关关着 / 没有出口 = 空转；失败不影响工具执行。 */
function emitBill(
	deps: WorkerToolDeps,
	conversationId: number | undefined,
	bill: ChancellorBillEvent,
): void {
	if (!taskBillEnabled() || !deps.emitBill) return;
	try {
		deps.emitBill(conversationId, bill);
	} catch {
		// 旁路账不能挡主链路
	}
}

/**
 * 目标卡（2026-12-01）：工人一次调用写完整步骤清单，之后每完成一步再调用一次改状态。
 *
 * 为什么整份覆盖而不是逐条改：模型手里永远只有一份"当前计划"，整份覆盖不会出现
 * "旧步骤还在、新步骤又加一份"的分叉；UI 也只需要渲染最后一份快照。
 */
export function buildWritePlanTool(emitWork: WorkerToolDeps["emitWork"]) {
	return defineTool({
		name: "write_plan",
		description:
			"给这次任务建目标卡：一次写出完整步骤清单（按执行顺序，最多 30 步），之后每完成一步，" +
			"再调用本工具传整份清单并把那一步改成 done。步骤写**要交出的结果**，不要写「分析一下」这种动作；" +
			"只做一件事的小任务可以不调用。清单只给人看，不改文件、不影响执行。",
		parameters: Type.Object({
			steps: Type.Array(
				Type.Object({
					text: Type.String({ description: "这一步要交出的结果，1–200 字" }),
					status: Type.Optional(
						Type.Union([Type.Literal("todo"), Type.Literal("doing"), Type.Literal("done")], {
							description: "todo / doing / done，缺省 todo",
						}),
					),
				}),
				{ description: "完整步骤清单；更新状态时也传整份，不是只传改动的那一步" },
			),
		}),
		async execute(args, api) {
			const raw = Array.isArray(args.steps) ? args.steps : [];
			if (raw.length === 0) {
				return {
					output: [{ type: "text" as const, text: "steps 不能为空：至少给一步。" }],
					isError: true,
				};
			}
			if (raw.length > 30) {
				return {
					output: [{ type: "text" as const, text: `steps 最多 30 步，这次给了 ${raw.length} 步。` }],
					isError: true,
				};
			}
			const steps: PlanStep[] = [];
			for (const item of raw) {
				const text = String((item as { text?: unknown })?.text ?? "").trim();
				if (!text) {
					return {
						output: [{ type: "text" as const, text: "每一步都要有非空的 text。" }],
						isError: true,
					};
				}
				const rawStatus = (item as { status?: unknown })?.status;
				const status: PlanStep["status"] =
					rawStatus === "doing" || rawStatus === "done" ? rawStatus : "todo";
				steps.push({ text: text.length <= 200 ? text : `${text.slice(0, 200)}…`, status });
			}
			emitWork(conversationIdOf(api), makeStep({ type: "plan", steps }));
			const done = steps.filter((step) => step.status === "done").length;
			return {
				output: [
					{
						type: "text" as const,
						text:
							`计划已记录（${steps.length} 步，完成 ${done} 步）。继续干活；` +
							"每完成一步再调用 write_plan 把该步改成 done。",
					},
				],
			};
		},
	});
}

/** 一个扩展实例的按会话状态；reset / release 靠它清表。 */
export interface WorkerExtensionState {
	/** 每会话已用工具回合数（仅在显式设了上限时计数）。 */
	turnCalls: Map<number, number>;
}

/** 创建出来的扩展及它的按会话控制口。 */
export interface WorkerExtensionHandle {
	readonly extension: Extension;
	/** 新一轮开始：清零该会话的工具回合计数（续行轮 / 答复后的提交各自独立）。 */
	resetTurnCalls(conversationId: number): void;
	/**
	 * 票结束时调用：清该会话的回合计数，并通知 `deps.releaseConversation` 清装配层
	 * 自己的按会话表（目录表等）。池不主动调——进程回收天然有界；长活 Harness 不调
	 * 就是按会话泄漏（2026-12-05 双运行时方案 §4.3）。
	 */
	releaseConversation(conversationId: number): void;
}

/**
 * 创建工人扩展。返回句柄而不是裸 `Extension`，是因为回合计数表挂在扩展闭包里，
 * 装配层必须能按会话清它（`releaseConversation` / `resetTurnCalls`）。
 *
 * `deps.maxTurns` 缺省 0 = 不限；池装配层会把 `POOL_MAX_TURNS` 显式传进来。
 */
export function createWorkerExtension(deps: WorkerToolDeps): WorkerExtensionHandle {
	const turnCalls = new Map<number, number>();
	const logPrefix = deps.logPrefix ?? "worker";
	const extraToolSet = new Set(deps.extraToolNames ?? []);

	const extension = defineExtension({
		name: WORKER_EXTENSION_NAME,
		tools: [
			buildEscalateTool(deps.submitEscalation),
			buildWritePlanTool(deps.emitWork),
			// 回滚开关（设计 §11）：关掉 = 不注册 reply，工人回到只能 escalate 的旧形态。
			...(agentMessageEnabled() ? [buildReplyTool(deps)] : []),
			// 扩容追加工具（探索 / 技能 / 搜索 / MCP）：回调已在装配层接好。
			...(deps.extraTools ?? []),
		],
		hooks: [
			hook(ToolTask, {
				beforeTool: (call: ToolHookCall, api) => {
					// (a) 白名单：内核给的面比旧七件大（CodingTools 之外还可能有别的扩展），
					//     不在名单里的一律不解释参数，连路径都不必看。扩容追加的工具
					//     （探索 / 技能 / 搜索 / MCP）在 `extraToolSet` 里放行。
					if (!POOL_ALLOWED_TOOLS.has(call.name) && !extraToolSet.has(call.name)) {
						return { block: `工具 ${call.name} 未获授权` };
					}
					// (b) 单轮工具调用上限：宿主 `MAX_TURNS` 的同口径（内核 1.4.0 没有 maxTurns，
					//     宿主也是自己数的）。只数顶层调用，嵌套不喂。
					//     `api` 在单测里可能是空的（只测路径判定），缺会话号时跳过计数。
					const conversationId = conversationIdOf(api);
					const budget = deps.maxTurns ?? 0;
					if (budget > 0 && call.parent === undefined && conversationId !== undefined) {
						const used = turnCalls.get(conversationId) ?? 0;
						if (used >= budget) {
							// 收尾通道（2026-12-10）：额度用尽后仍允许写 REPORT.md。
							// 否则「请用已有信息收尾并写 REPORT」是句空话——连 write 都被拦，
							// worker 只能空手退场，宿主按 report_missing 判失败（实测踩到）。
							const target = (call.arguments as { path?: unknown }).path;
							const reportWrite =
								call.name === "write" &&
								typeof target === "string" &&
								path.basename(target) === "REPORT.md";
							if (!reportWrite) {
								return { block: `工具调用已达上限（${budget} 次），请用已有信息收尾并写 REPORT` };
							}
						} else {
							turnCalls.set(conversationId, used + 1);
						}
					}
					// (c) 写入边界：只读工具同样受限——读到别人的配置也是越界。
					//     目录每次现取（deps.dirsOf(conversationId)），不闭包：registry 是进程级单例，
					//     闭包快照会让下一票继续用上一票的边界；并发时还要按会话号路由，
					//     拿不到会话号就传 undefined（池 / 单测兼容，由 dirsOf 决定语义）。
					const block = pathBlockReason(call.name, call.arguments, deps.dirsOf(conversationId));
					if (block) return { block };
					// (d) 防打转：与宿主同一套守卫（同指纹/read 窗口/乒乓/轮转四档）。
					//     无人值守更需要它——模型陷在"读同一个文件"的循环里时回合数还没到上限。
					if (loopGuardEnabled() && call.parent === undefined && conversationId !== undefined) {
						const hit = loopGuardFor(conversationId).before(call.name, call.arguments);
						if (hit !== "ok") return { block: LOOP_GUARD_BLOCK_MESSAGE };
					}
					// (e) 工作步骤起点（2026-12-09）：被拦下的调用不报开始，所以放在所有
					//     拦截判断之后、改参数（bash 默认超时）之前。排除规则与 afterTool
					//     共用 reportsToolWork；id 必须能和 afterTool 配对（见 stepCallIdOf），
					//     配不上就不发 run，终态仍照常上报。
					if (stepRunEventsEnabled() && reportsToolWork(call)) {
						const stepId = stepCallIdOf(api, call);
						if (stepId !== "") {
							const detail = toolDetail(call.name, call.arguments);
							deps.emitWork(
								conversationId,
								makeStep({
									type: "tool",
									id: stepId,
									state: "run",
									name: call.name,
									...(detail ? { detail } : {}),
								}),
							);
						}
					}
					// (f) bash 默认超时：只补模型没传的 timeout。
					//     `timeout=0` 绝不能注入——内核 validateTimeout 对 <=0 直接抛错，
					//     所以 deps.bashTimeoutSeconds<=0（"不设默认超时"）时整段跳过。
					//     这是唯一改参数的一步，放在最后：被拦的调用不该拿到补过的参数。
					if (call.name === "bash" && deps.bashTimeoutSeconds > 0) {
						const args = call.arguments as { timeout?: number };
						if (args.timeout === undefined) {
							return { arguments: { ...call.arguments, timeout: deps.bashTimeoutSeconds } };
						}
					}
					return undefined;
				},
				// 防打转的记账在 afterTool：`LoopGuard.before` 只读 streak，streak 由 after 推进。
				// 只挂在 beforeTool 上等于装了个永远不 tick 的计数器（2026-11-22 探针实测踩到：
				// 同一 bash 连发 40 次全执行，一次都没拦）。
				afterTool: (call: ToolHookCall, result, api) => {
					const conversationId = conversationIdOf(api);
					// 工作过程（2026-12-01）：只报顶层调用，nested 是工具内部的实现细节；
					// write_plan / escalate 各有自己的事件/上报，不再重复占一行。
					// 2026-12-09：终态带 beforeTool 发的同一 id 与 state，前端合并成一枚块。
					if (reportsToolWork(call)) {
						const detail = toolDetail(call.name, call.arguments);
						const stepId = stepCallIdOf(api, call);
						deps.emitWork(
							conversationId,
							makeStep({
								type: "tool",
								...(stepId !== "" ? { id: stepId } : {}),
								state: result.isError === true ? "failed" : "done",
								name: call.name,
								...(detail ? { detail } : {}),
								...(result.isError === true ? { failed: true } : {}),
							}),
						);
					}
					// 任务账单（2026-12-20）：顶层真实执行完的调用记一次（含 write_plan / escalate / reply）；
					// 被 beforeTool 拦下的调用走不到 afterTool，天然不计（与 tool_usage 同口径）。
					if (call.parent === undefined) {
						emitBill(deps, conversationId, {
							kind: "tool",
							eventId: randomUUID(),
							at: Date.now(),
							...(call.name ? { tool: String(call.name).slice(0, 120) } : {}),
							ok: result.isError !== true,
						});
					}
					if (!loopGuardEnabled() || call.parent !== undefined) return undefined;
					if (conversationId === undefined) return undefined;
					const warned = loopGuardFor(conversationId).after(call.name, call.arguments, {
						isError: result.isError,
						output: result.output,
					});
					if (warned !== "ok") {
						console.warn(
							`[${logPrefix}][loop-guard] conversation=${conversationId} pattern=${warned.pattern} count=${warned.count} tool=${call.name}`,
						);
					}
					return undefined;
				},
			}),
			hook(GenerationTask, {
				// 思考与正文（2026-12-01）：一次响应结束后把已经定稿的块整段送出去。
				// 不在 delta 上做：池与宿主之间是 SSE，逐 token 推送会把任务线程写成流式日志；
				// 人要看的是「这一段想了什么、说了什么」，整段足够。
				afterResponse: (message, api) => {
					const conversationId = conversationIdOf(api);
					// 任务账单（2026-12-20）：一次模型响应结束就把 provider 回来的 usage 记下；
					// 缺 usage（外部 CLI / 旧内核 / 某些 provider）= 不记事件，账单显示「未采集」。
					const usage = usageOfMessage(message);
					if (usage) {
						emitBill(deps, conversationId, {
							kind: "usage",
							eventId: randomUUID(),
							at: Date.now(),
							...usage,
						});
					}
					if (!Array.isArray(message.content)) return;
					for (const block of message.content) {
						if (block.type === "thinking") {
							const text = clipWorkText(block.thinking);
							if (text) deps.emitWork(conversationId, makeStep({ type: "thinking", detail: text }));
						} else if (block.type === "text") {
							const text = clipWorkText(block.text);
							if (text) deps.emitWork(conversationId, makeStep({ type: "text", detail: text }));
						}
					}
				},
			}),
		],
	});

	return {
		extension,
		resetTurnCalls: (conversationId) => {
			turnCalls.delete(conversationId);
		},
		releaseConversation: (conversationId) => {
			turnCalls.delete(conversationId);
			deps.releaseConversation?.(conversationId);
		},
	};
}

/** `agent.extensions` 的编辑值（与 `AgentChange.extensions` 的结构兼容）。 */
export interface WorkerExtensionSelection {
	readonly add?: readonly Extension[];
	readonly remove?: readonly Extension[];
}

/**
 * 这个外部会话 id 是不是工人执行会话。
 * 只认 `task-` 前缀（`shared.ts` 的 `TASK_CONVERSATION_PREFIX`，与任务专线同源）。
 */
export function isTaskWorkerSession(externalId: string | undefined): boolean {
	return typeof externalId === "string" && externalId.startsWith(TASK_CONVERSATION_PREFIX);
}

/**
 * 按外部会话 id 决定工人扩展是否生效：
 * - `task-` 开头 → `{ add: [worker] }`；`without` 里的扩展（如 `lifediaryExt`）同时移除，
 *   执行会话不注入记忆 / 人格 / 审批；
 * - 其他（含 undefined）→ `{ remove: [worker] }`，工具面与安装前一致。
 *
 * 返回值直接放进 `createConversation({ agent: { extensions: … } })` 或
 * `conversation.configure({ extensions: … })`。
 */
export function workerExtensionSelection(
	externalId: string | undefined,
	worker: Extension,
	options: { without?: readonly Extension[] } = {},
): WorkerExtensionSelection {
	if (isTaskWorkerSession(externalId)) {
		const remove = options.without ?? [];
		return {
			add: [worker],
			...(remove.length > 0 ? { remove: [...remove] } : {}),
		};
	}
	return { remove: [worker] };
}

/**
 * Harness 默认扩展选择：已安装的扩展去掉工人扩展。
 *
 * 为什么要它：内核在会话未设置 `agent.extensions` 时默认选中**所有已安装扩展**。
 * 直接把工人扩展装进主 registry，会让所有普通会话（包括升级前已存在、从没写过
 * 扩展选择的旧会话）都看到三件协议工具。把这份设置交给 `Harness.open` 的
 * `settings` 访问器后，默认选择仍是安装前的那一组；只有显式 `add` 的 `task-`
 * 会话会拿到工人扩展。`base.extensions` 已显式给出时只在那一组里去掉工人扩展；
 * 否则按当前已安装扩展现算。
 *
 * 传访问器而不是快照：`settings` 在每次使用时重算，之后新装的扩展自动进默认选择。
 */
export function workerExtensionDefaultSettings(
	registry: RegistryReader,
	worker: Extension,
	base: HarnessSettings = {},
): HarnessSettings {
	const selected = base.extensions ?? registry.snapshot().installed();
	return {
		...base,
		extensions: selected.filter((extension) => extension.name !== worker.name),
	};
}

/**
 * 已安装到某个 registry 的工人扩展（按 registry 记一份）。
 *
 * 为什么需要：主 Harness 的 registry 不在装配层手里（`getHarness()` 不暴露），
 * 但跑票循环要按会话清回合计数（`resetPoolTurnCalls`）与释放目录表。按 registry
 * 反查安装句柄，让 `buildPoolRegistry` 之外的主 registry 也走同一套。
 */
const installedWorkerByRegistry = new WeakMap<object, InstalledWorkerExtension>();

/** 某个 registry 上装过的工人扩展；没装过 = undefined。 */
export function installedWorkerExtension(
	registry: object,
): InstalledWorkerExtension | undefined {
	return installedWorkerByRegistry.get(registry);
}

/** 已安装到某个 registry 的工人扩展：扩展句柄 + 按会话选择 / 默认设置。 */
export interface InstalledWorkerExtension extends WorkerExtensionHandle {
	/** 按外部会话 id 生成 `agent.extensions` 编辑值（见 `workerExtensionSelection`）。 */
	extensionSelection(
		externalId: string | undefined,
		options?: { without?: readonly Extension[] },
	): WorkerExtensionSelection;
	/** 保持普通会话默认看不到工人扩展的 `HarnessSettings`（见 `workerExtensionDefaultSettings`）。 */
	defaultSettings(base?: HarnessSettings): HarnessSettings;
}

/**
 * 把工人扩展安装到任意 registry，返回按会话 id 选择它所需的一切。
 *
 * 安装本身不改任何会话的工具面；普通会话的隔离由 `extensionSelection()`（显式
 * `remove`）和 `defaultSettings()`（默认选择里不含它）共同保证。典型用法：
 *
 * ```ts
 * const worker = installWorkerExtension(registry, deps);
 * const harness = await Harness.open(storage, {
 *   registry,
 *   settings: () => worker.defaultSettings(buildHarnessSettings(process.env)),
 * }, CTX);
 * await harness.createConversation({
 *   ownership: { kind: "ownerless" },
 *   agent: {
 *     extensions: worker.extensionSelection(externalId, { without: lifediaryExt ? [lifediaryExt] : [] }),
 *   },
 * }, CTX);
 * ```
 */
export function installWorkerExtension(
	registry: Registry,
	deps: WorkerToolDeps,
): InstalledWorkerExtension {
	const handle = createWorkerExtension(deps);
	registry.install(handle.extension);
	const installed: InstalledWorkerExtension = {
		...handle,
		extensionSelection: (externalId, options) =>
			workerExtensionSelection(externalId, handle.extension, options),
		defaultSettings: (base) =>
			workerExtensionDefaultSettings(registry, handle.extension, base),
	};
	installedWorkerByRegistry.set(registry, installed);
	return installed;
}
