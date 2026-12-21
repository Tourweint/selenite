/**
 * 派活类工具工厂（2026-12-07 C 批：tools.ts 拆分 / delegation 域）。
 *
 * propose_project / delegate 从 tools.ts 原文逐字搬来，不改 schema / 描述 / 行为。
 * 两个工厂由 tools.ts 在**原注册位置**（save_skill_advice 之后）调用——
 * 注意定义顺序 ≠ 注册顺序，顺序是缓存前缀资产。
 */
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { runChancellor } from "@lifediary/chancellor";
import { MAX_TASKS_DEFAULT } from "@lifediary/chancellor/config";
import { validateTaskInput } from "@lifediary/chancellor/plan";
import {
	WORK_REVIEW_HINT,
	chancellorWorkRoot,
	emitDelegation,
	normalizeDelegationIsolation,
	normalizeDelegationSteps,
} from "./delegation-delegation-kickoff.ts";
import { planProfilePermission, startDelegation } from "./delegation-start-delegation.ts";
import type { DelegationReport } from "./delegation-delegation-kickoff.ts";
import {
	appendDelegationProjectMemory,
	delegationProjectMemoryText,
} from "./delegation-project-memory.ts";
import {
	ProjectError,
	projectsStore,
	resolveChatDir,
	resolveDelegationProject,
	type ProjectRef,
	type ProjectsStore,
} from "@lifediary/agent/projects.ts";
import { workerRuntimeAllows } from "@lifediary/core/flags";
import {
	currentRelayClient,
	deviceAutoDispatchEnabled,
	deviceMatrixEnabled,
} from "./relay-config.ts";
import { RelayInvokeError } from "./relay-client.ts";
import { dispatchRemoteDelegation } from "./relay-matrix.ts";
import {
	autoRequestId,
	requestFingerprint,
	DelegationReceipts,
} from "./delegation-receipts.ts";
import { delegationRunSource, priorityOfRunSource, runSourceEnabled } from "./run-source.ts";
import { currentApprovalLevel, currentAuthority } from "./delegation-authority.ts";
import { isRoutineTurn } from "@lifediary/agent/unattended.ts";
import {
	executorConfigEnabled,
	executorRuntimeIssue,
	executorForDelegation,
	executorSummary,
	ticketWorkerOf,
} from "./executor-config.ts";
import { recordWorkSettlement } from "@lifediary/agent/work-record.ts";
import { writeAgentMessageInConversation } from "@lifediary/agent/agent-message-write.ts";
import type { MemoryEngine } from "@lifediary/memory";
import {
	agentProfileEnabled,
	readWorkerProfile,
	workerProfileSnapshot,
} from "./worker-profiles.ts";
import { selectWorkerModel } from "./worker-model-selection.ts";
import { err, ok } from "@lifediary/tools";
import {
	envFlag,
	combineAbortSignals,
	senderOf,
	callerDomainOf,
	isDeviceWorkerDelegation,
	receiptsOf,
	delegateResult,
	delegateFailedResult,
	delegateNeedsProject,
	writeToolResult,
	textToolResult,
} from "./tool-handler-common.ts";
import { executionChecksEnabled, flagEnabled } from "@lifediary/core/flags";
import { extractTaskChecks } from "./execution-checks.ts";
import { cycleIfCreate, defaultBudget } from "./orchestrate.ts";
import { scheduleTaskTitle } from "./task-title.ts";
import { readJson, Store } from "@lifediary/chancellor/store";
import path from "node:path";

export interface DelegationToolDeps {
	projects?: ProjectsStore | null;
	memory: MemoryEngine | null;
	reportDelegation?: (conversationId: number, report: DelegationReport) => void;
	/** 2026-12-10 收敛：settle 时判断这张单是否在等上报答复（问题已单独唤醒过）。 */
	hasActiveEscalation?: (ticketId: string) => boolean;
	receipts?: DelegationReceipts | null;
	delegateRun?: typeof runChancellor;
	/** createTools 作用域里的闭包状态（续跑 / 项目沿用）由装配层持有并传入。 */
	lastTicketByConversation: Map<number, string>;
	lastProjectByConversation: Map<number, ProjectRef>;
	run: typeof runChancellor;
	projectRequired: boolean;
	deviceProjectExempt: boolean;
	/** 四档开关：both 档才进 delegate 的 schema。 */
	bothWorkerRuntimes: boolean;
}


/** propose_project（注册在 save_skill_advice 之后） */
export function createProposeProjectTool(deps: DelegationToolDeps): ToolRegistration {
	const proposeProject = defineTool({
			name: "propose_project",
			description:
				"在用户已选定工作区的前提下，提出新建一个项目根目录。" +
				"它只提交待用户确认的请求，**不会创建目录、也不会登记项目**；用户在项目设置里确认后才真正建目录。" +
				"只有用户明确要新建一个项目（新的根目录）时才调用；项目内部的子目录不需要、也不应该新建项目。",
			parameters: Type.Object({
				name: Type.String({ description: "项目名，给用户看的短名，例如 手机端 / 桌面壳 / 文档站" }),
				path: Type.String({
					description: "工作区内的相对路径，例如 projects/新的小工具；不要写绝对路径，不要包含 ..",
				}),
			}),
			execute: async (args) => {
				if (!deps.projects) {
					// 业务分支（不是调用失败）：保留旧字段名 error 与文案，只去掉内层 ok，
					// 外层由统一契约给 ok: true（同 delegate 的 needs_project 口径）。
					return writeToolResult("项目登记表不可用", { error: "needs_project" });
				}
				try {
					const proposal = deps.projects.proposeProject(args.name, args.path);
					return writeToolResult(
						"已提交待确认：用户在项目设置里确认后才会创建目录并登记。" +
							"确认之前不要派工到它，也不要自己建这个目录。",
						{
							proposalId: proposal.id,
							name: proposal.name,
							path: proposal.relativePath,
						},
					);
				} catch (error) {
					const code = error instanceof ProjectError ? error.code : "failed";
					const message = error instanceof Error ? error.message : String(error);
					// 没有工作区是"下一步该干什么"明确的失败：给 hint，别让模型反复重试。
					return textToolResult(
						err(
							code,
							message,
							code === "no_workspace"
								? "先让用户在设置里选定工作区，再提项目。"
								: undefined,
						),
					);
				}
			},
		})
	return proposeProject;
}

/** delegate（注册在 propose_project 之后） */
export function createDelegateTool(deps: DelegationToolDeps): ToolRegistration {
	const { lastTicketByConversation, lastProjectByConversation, run, projectRequired, deviceProjectExempt, bothWorkerRuntimes } = deps;
	const delegate = defineTool({
			name: "delegate",
			description:
				// 2026-11-16 裁剪 A：政策全文挪进 skills/delegate.md。2026-11-18 去重二刀：
				// 领域名规则与清单只在 domain 参数、resume 怎么填只在 requirement 参数、
				// steps 规则只在 steps 参数；描述只留「何时用、怎么调」+ 指路句
				//（delegate 是 core 技能，始终可取）。
				// 2026-12-08 双向消息 P1：语义从"调一个派活工具"改为"给某个工人发一条消息"；
				// `to` 只负责找人，`execution` 才是开单。工具名保留 delegate（不让审批清单 /
				// 工具面 / 既有提示词一起改），返回话术仍是「派活成功 / 派活失败」。
				"给某个工人（执行者）发一条消息；`to` 用来找人，`execution` 才是开单。" +
				"适合：改多个文件、跑命令、查证之后再动手、在手机上操作 App；" +
				"不适合：闲聊、一次 read 就能答的事、需要边做边问对方的事。" +
				"**发出去立即返回任务单号与消息 id；对方回话时会写进本会话，不要等、不要重复发**；" +
				"**先看工具结果的第一句**：写「派活成功」才是发出去了，可以告诉用户「已发出，对方回话时会通知你」；" +
				"写「派活失败」/「派活已提交」就照实告诉用户没派成（或还在受理）与下一步，不要嘴上说已派出。" +
				"`body` 是要说的话（与旧 `requirement` 同义，优先用 body）；续线程用 `threadId` 或 `to:\"t-…\"`，" +
				"续线程缺省意图是 answer；旧 `resume: true` 仍然可用（接上一张单）。" +
				"**新活必须带 `project`**（已登记项目名或 id；手机/设备活豁免）；" +
				"没有可用项目会返回 needs_project 和项目清单——先问用户、用 `propose_project` 提交、等确认再派。" +
				"多张单并行改同一项目时用 `isolation:\"worktree\"` 隔离副本；只读查证 / 单张小改可用 `isolation:\"direct\"`；不填 = auto（跟随全局默认）。" +
					"**注意**：写文件用相对路径；手机工人碰不到你电脑上的文件，交回来的是一句话。" +
					'**第一次派活前先调 skill({name:"delegate"}) 读完整手册**：任务书四段 / tasks / resume / 四行回报 / 裁决纪律。' +
					// 2026-12-11 AgentProfile 一期：只追加末尾一句，不重排既有参数（前缀资产）。
					"`profile` 可指定命名工人配置（只对新单生效）：配置的人设追加在全局人设之后，" +
					"工具只从固定 7 件里收窄、不能新增；未知模板明确报错，不静默回落。" +
					// 2026-12-12 一期 C：只追加末尾一句，不重排既有参数（前缀资产）。
					" `model` / `reasoning` 可按单覆盖模型与思考档（显式 > 模板 > 执行器干活模型），" +
					"同样只对新单生效；外部 CLI 不支持思考档时会明确拒绝。",
			parameters: Type.Object({
				requirement: Type.Optional(
					Type.String({
						description:
							"要做的事（旧字段，与 `body` 同义；二者至少给一个，`body` 优先）。" +
							"按四段写清：① 目标（要达成什么）② 怎么算好（验收标准）" +
							"③ 可自主范围（哪些你可以自己定）④ 必须请示（哪些要先问你）。" +
							"带岗位契约时，后两段照契约的「决策分级」「验收标准」写。" +
							"续线程时只写用户的那句回答，不要重述任务。" +
							"要写文件时给相对路径；要读的文件给绝对路径没问题。",
					}),
				),
				project: Type.Optional(
					Type.String({
						description:
							"已登记的项目名或 id。派新活时必填；续跑（resume）时可以省略，沿用原单的项目。" +
							"不知道有哪些项目时，先不带，工具会返回 needs_project 和项目清单。",
					}),
				),
				targetDevice: Type.Optional(
					Type.String({
						description:
							"把活派给**另一台电脑**的 harness 执行（设备矩阵）。填中结名册里的设备 id。" +
							"`\"auto\"` = 电脑自己挑一台（DEVICE_AUTO_DISPATCH 开启时）：**优先主机**（用户在设置里指定的那台），" +
							"主机满载或离线才按忙碌度外流到别的机器；挑不出就在本机执行并说明原因；不填仍是本机执行。" +
							"设备描述（如「存储机」）与主机位可在 /relay/overview 看到，供点名参考，不参与自动挑选。" +
							"填了就跑远程分支：本机的项目登记表不参与，`project` 由目标机判；" +
							"目标离线会直接失败（不排队）。",
					}),
				),
				resume: Type.Optional(
					Type.Boolean({
						description: "续跑上一张单（触发时机见描述；requirement 只写用户那句回答）。不填 = 新派一件。",
					}),
				),
				requestId: Type.Optional(
					Type.String({
						description:
							"幂等键。同一次派活在重试/重启后要用同一个 id，工具会返回原任务单号，" +
							"不会重复起一张单。不填时服务端按会话 + 需求自动生成。",
					}),
				),
				steps: Type.Optional(
					Type.Array(Type.String(), {
						description:
							"这条要求拆成的可核对动作序列（≤12 条，每条 ≤200 字）。" +
							"多步活（≥3 个动作或跨文件）必写；一句话的小活不写。" +
							"验收项用 `验：` 开头写（如 `验：npm test 全绿`），其余每条算一个动作；" +
							"验收项会在任务详情里单独列出，不要和动作混在一句里。",
					}),
				),
				tasks: Type.Optional(
					Type.Array(
						Type.Object({
							title: Type.String({ description: "任务标题，一句话" }),
							slug: Type.String({ description: "小写字母/数字/连字符，如 write-hello" }),
							instruction: Type.String({ description: "这个任务具体要做什么" }),
							done_when: Type.String({ description: "可机械验证的完成标准" }),
							dependsOn: Type.Optional(
								Type.Array(Type.Number(), {
									description: "依赖的前置 seq（1 起，只能依赖更小的 seq）",
								}),
							),
							writes: Type.Array(Type.String(), {
								description: "这个任务会写的项目内相对路径；只读任务给空数组 []",
							}),
							...(executionChecksEnabled()
								? {
									checks: Type.Optional(
										Type.Array(
											Type.Object({
												kind: Type.Union([Type.Literal("assert"), Type.Literal("cmd")]),
												key: Type.String(),
												op: Type.Optional(Type.String()),
												path: Type.Optional(Type.String()),
												argv: Type.Optional(Type.Array(Type.String())),
												cwd: Type.Optional(Type.String()),
												timeoutMs: Type.Optional(Type.Number()),
											}),
										),
									),
								}
								: {}),
						}),
						{
							description:
								"多步活直接给出任务列表（1-5 个）；不传 = 整单一个任务。写同一个文件的任务必须串成依赖。格式与规则见 skill(delegate)。",
						},
					),
				),
				workdir: Type.Optional(
					Type.String({
						description:
							"这张单在哪个目录里干活。可以是绝对路径，也可以是相对项目主文件夹的路径；" +
							"必须落在已登记的项目 / 主工作区内（登记表外的一律拒绝）。" +
							"不填 = 项目主文件夹。续跑（resume）时不生效，沿用原单目录。",
					}),
				),
					permission: Type.Optional(
						Type.Union([Type.Literal("read"), Type.Literal("edit"), Type.Literal("full")], {
							description:
								"这张单的工具权限档：read=只读、edit=可改文件、full=可跑任意命令；只对 CLI 执行器生效（豆包没有只读档，read 只是不额外放权）。" +
								"各执行器的实际档位见 skill(delegate) 的「权限」一节。" +
								"不填 = 跟随设置里「派活」的默认档。续跑不生效。",
						}),
					),
					isolation: Type.Optional(
						Type.Union(
							[Type.Literal("auto"), Type.Literal("worktree"), Type.Literal("direct")],
							{
								description:
									"这张单的隔离方式：auto=跟随全局默认（CHANCELLOR_TASK_ISOLATION，且只有 git 项目才开 worktree）；" +
									"worktree=这张单强制在副本里改（非 git 项目回落 direct，并在结果里如实说明）；direct=直接在项目目录干。" +
									"多张单并行改同一项目建议 worktree；只读查证 / 单张小改可用 direct。不填 = auto。续跑不生效（沿用原单快照）。",
							},
						),
					),
					// 四档开关（2026-12-05 §3.1）：只有 both 档才出现；pool / host 单档没有可选项。
					...(bothWorkerRuntimes
						? {
								runtime: Type.Optional(
									Type.Union([Type.Literal("pool"), Type.Literal("host")], {
										description:
											"这张单交给哪个本机运行时：pool=进程外运行时，host=进程内运行时（与宿主同进程）。" +
											"不填 = 设置里的默认执行器。",
									}),
								),
							}
						: {}),
					// E 批 O1/O2：编排字段。开关关着时一律忽略（保留旧行为）。
					// 追加在参数表末尾，不动既有参数顺序 / 描述。
					...(flagEnabled("ORCHESTRATION_ENABLED")
						? {
								parentTicketId: Type.Optional(Type.String({ description: "编排：这张子票的父票 id。" })),
								groupId: Type.Optional(Type.String({ description: "编排：同一次父派活共享的批次 id。" })),
								dependsOn: Type.Optional(
									Type.Array(Type.String(), {
										description: "编排：依赖的兄弟票 id；全部 done 前不启动。",
									}),
								),
								budget: Type.Optional(
									Type.Object({
										maxTokens: Type.Optional(Type.Number()),
										maxMinutes: Type.Optional(Type.Number()),
										maxToolCalls: Type.Optional(Type.Number()),
										onExceed: Type.Optional(
											Type.Union([
												Type.Literal("pause"),
												Type.Literal("degrade"),
												Type.Literal("escalate"),
											]),
										),
									}),
								),
							}
						: {}),
				// ── 消息化（2026-12-08 双向消息 P1，纯增量）─────────────────────
				// 旧字段全部保留：`body` 与 `requirement` 同义（body 优先），
				// `threadId` 等价旧 `resume:true` 的上一张单，`to` 只负责找人。
				body: Type.Optional(
					Type.String({
						description: "要发给对方的话（与 `requirement` 同义，二者至少给一个，`body` 优先）。",
					}),
				),
				to: Type.Optional(
					Type.String({
						description:
							"发给谁：工人 / 执行器名，或已存在的线程号（t- 开头）。不填 = 默认执行器。" +
							"`to` 只负责找人；开新单的条件由 `execution` 或旧顶层字段决定。P1 不支持执事名。",
					}),
				),
				threadId: Type.Optional(
					Type.String({
						description: "续这条线程（工单号 t-…）；等价旧 `resume:true` 的上一张单，且优先于它。",
					}),
				),
				messageKind: Type.Optional(
					Type.Union(
						[
							Type.Literal("request"),
							Type.Literal("reply"),
							Type.Literal("question"),
							Type.Literal("answer"),
							Type.Literal("notice"),
						],
						{ description: "消息意图；缺省 request（续线程缺省 answer）。" },
					),
				),
				// 开单参数的分组写法；逐个映射到现有顶层参数，旧顶层字段仍然优先。
				execution: Type.Optional(
					Type.Object({
						project: Type.Optional(Type.String()),
						targetDevice: Type.Optional(Type.String()),
						steps: Type.Optional(Type.Array(Type.String())),
						tasks: Type.Optional(
							Type.Array(
								Type.Object({
									title: Type.String(),
									slug: Type.String(),
									instruction: Type.String(),
									done_when: Type.String(),
									dependsOn: Type.Optional(Type.Array(Type.Number())),
									writes: Type.Array(Type.String()),
									...(executionChecksEnabled()
										? {
											checks: Type.Optional(
												Type.Array(
													Type.Object({
														kind: Type.Union([Type.Literal("assert"), Type.Literal("cmd")]),
														key: Type.String(),
														op: Type.Optional(Type.String()),
														path: Type.Optional(Type.String()),
														argv: Type.Optional(Type.Array(Type.String())),
														cwd: Type.Optional(Type.String()),
														timeoutMs: Type.Optional(Type.Number()),
													}),
												),
											),
										}
										: {}),
								}),
							),
						),
						workdir: Type.Optional(Type.String()),
						permission: Type.Optional(
							Type.Union([Type.Literal("read"), Type.Literal("edit"), Type.Literal("full")]),
						),
						isolation: Type.Optional(
							Type.Union([
								Type.Literal("auto"),
								Type.Literal("worktree"),
								Type.Literal("direct"),
							]),
						),
						runtime: Type.Optional(
							Type.Union([Type.Literal("pool"), Type.Literal("host")]),
						),
						requestId: Type.Optional(Type.String()),
						budget: Type.Optional(
							Type.Object({
								maxTokens: Type.Optional(Type.Number()),
								maxMinutes: Type.Optional(Type.Number()),
								maxToolCalls: Type.Optional(Type.Number()),
								onExceed: Type.Optional(
									Type.Union([
										Type.Literal("pause"),
										Type.Literal("degrade"),
										Type.Literal("escalate"),
									]),
								),
							}),
						),
						dependsOn: Type.Optional(Type.Array(Type.String())),
						parentTicketId: Type.Optional(Type.String()),
						groupId: Type.Optional(Type.String()),
						profile: Type.Optional(Type.String()),
						// 2026-12-12 一期 C：按单覆盖 profile / 干活模型（纯增量，追加在组尾）。
						model: Type.Optional(Type.String()),
						providerId: Type.Optional(Type.String()),
						reasoning: Type.Optional(
							Type.Union([
								Type.Literal("off"),
								Type.Literal("minimal"),
								Type.Literal("low"),
								Type.Literal("medium"),
								Type.Literal("high"),
								Type.Literal("xhigh"),
								Type.Literal("max"),
							]),
						),
					}),
				),
				// 2026-12-11 AgentProfile 一期：追加在参数表末尾，不动既有参数顺序 / 描述。
				profile: Type.Optional(
					Type.String({
						description:
							"命名工人配置名（`.data/worker-profiles/<name>.md` 的文件名）。只对新单生效；" +
							"模板只收窄工具子集、追加人设，模型 / 推理档只能从本机已配置清单里选。未知模板会返回 unknown_profile 与候选名单；" +
							"续跑沿用原单快照、忽略本参数。",
					}),
				),
				// 2026-12-12 一期 C：按单模型 / 思考档（只对新单生效；续跑沿用快照）。
				model: Type.Optional(
					Type.String({
						description:
							"这次派单用的模型（覆盖 profile 与执行器干活模型；只对 pool / host 校验本机模型清单）。" +
							"不填 = 按 profile → 执行器干活模型 → 默认。续跑不生效。",
					}),
				),
				providerId: Type.Optional(
					Type.String({
						description: "模型所属供应商 id（同名模型消歧；必须和 model 一起给）。只对新单生效。",
					}),
				),
				reasoning: Type.Optional(
					Type.Union(
						[
							Type.Literal("off"),
							Type.Literal("minimal"),
							Type.Literal("low"),
							Type.Literal("medium"),
							Type.Literal("high"),
							Type.Literal("xhigh"),
							Type.Literal("max"),
						],
						{
							description:
								"思考档（off / minimal / low / medium / high / xhigh / max）。覆盖 profile；" +
								"只对能表达的 runtime（pool / host）生效，外部 CLI 会明确拒绝、不传假参数。只对新单生效。",
						},
					),
				),
			}),
				execute: async (args, api, context) => {
				// 派活的进度和「需要你」要能实时到客户端，否则那几分钟界面是死的。
				// 这里把 chancellor 的事件翻译成两种：正在办第几件、需要你回答什么。
				const conversationId = Number(api.conversationId);
				// 四档开关（2026-12-05 §3.3）：取 runtime（仅 both 档在 schema 里）。
				// 越档值先记下来，等远端分支之后、真正走本机派活时再拦——远程设备单不看
				// 发起端的 WORKER_RUNTIME（方案 §3.2），由目标机按自己的档位执行。
				// 2026-12-08 P1：`execution.runtime` 与旧顶层 runtime 同义，顶层优先。
				const execution = args.execution ?? {};
				const pickField = <T,>(top: T | undefined, nested: T | undefined): T | undefined =>
					top ?? nested;
				// 命名工人模板（2026-12-11）：回滚开关关着时整段当没传——先记一条日志，
				// 让「为什么模板没生效」在服务端查得到；不报错（回滚语义是忽略，不是拒单）。
				const rawProfile = (pickField(args.profile, execution.profile) ?? "").trim();
				const profileOn = agentProfileEnabled();
				if (rawProfile && !profileOn) {
					console.log(`[delegate] AGENT_PROFILE=false，忽略 profile「${rawProfile}」`);
				}
				const requestedProfile = profileOn ? rawProfile : "";
				const requestedRuntime = pickField(
					(args as { runtime?: unknown }).runtime,
					execution.runtime,
				);
				const runtimeKind: "pool" | "host" | null =
					requestedRuntime === "pool" || requestedRuntime === "host" ? requestedRuntime : null;
				// 消息正文（2026-12-08 P1）：body 与 requirement 同义，body 非空时优先。
				const bodyText = (args.body ?? "").trim() || (args.requirement ?? "").trim();
				if (!bodyText) {
					return delegateFailedResult(
						err("missing_body", "派活失败：body 和 requirement 至少给一个。"),
					);
				}
				// `to` 只负责找人（2026-12-08 P1）：t- 开头当线程；否则匹配当前执行器的
				// id / label。**不按调用选执行器**——执行器选择仍走 executorForDelegation。
				const rawTo = (args.to ?? "").trim();
				let toThreadId: string | undefined;
				let targetName: string | undefined;
				if (rawTo) {
					if (rawTo.startsWith("t-")) {
						toThreadId = rawTo;
					} else {
						const current = executorForDelegation(process.env, {}, runtimeKind ?? undefined);
						const label = ticketWorkerOf(
							current.employee,
							current.profile,
							current.custom,
						).label;
						const names = [
							current.employee,
							label,
							current.custom?.id,
							current.custom?.label,
						].filter((name): name is string => Boolean(name));
						if (names.includes(rawTo)) targetName = label;
						else {
							return delegateFailedResult(
								err(
									"unknown_target",
									`派活失败：找不到「${rawTo}」。可用：${names.join("、")}；` +
										"续线程请用 t- 开头的单号。",
								),
							);
						}
					}
				}
				// `threadId` 优先于旧 `resume:true` 的上一张单（2026-12-08 P1）。
				const explicitThreadId = (args.threadId ?? "").trim() || toThreadId;
				const resumeRequested = args.resume === true || Boolean(explicitThreadId);
				// 计划附件（2026-11-09 §2.1）：先校验，超限不建单、不发送任何副作用。
				const stepsCheck = normalizeDelegationSteps(pickField(args.steps, execution.steps));
				if (!stepsCheck.ok) {
					return delegateFailedResult(
						ok({ error: "invalid_steps", message: `派活失败：${stepsCheck.message}` }),
					);
				}
				const steps = stepsCheck.steps;
				const tasksInput = pickField(args.tasks, execution.tasks);
				if (tasksInput !== undefined) {
					try {
						validateTaskInput(tasksInput, MAX_TASKS_DEFAULT);
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						return delegateFailedResult(ok({ error: "invalid_tasks", message: `派活失败：${message}` }));
					}
				}
				const taskChecks = extractTaskChecks(tasksInput);
				if (!taskChecks.ok) {
					return delegateFailedResult(
						ok({ error: "invalid_checks", message: `派活失败：${taskChecks.message}` }),
					);
				}
				// 按单隔离（2026-11-23）：非法值明确拒绝，不静默改成 direct / worktree。
				const isolationCheck = normalizeDelegationIsolation(
					pickField(args.isolation, execution.isolation),
				);
				if (!isolationCheck.ok) {
					return delegateFailedResult(
						ok({ error: "invalid_isolation", message: `派活失败：${isolationCheck.message}` }),
					);
				}
				const isolation = isolationCheck.isolation;
				// 分管已撤（2026-12-05）：领域只作标签随票落盘。
				// 调用方是执事就带上他自己的领域，主人 / 总管会话没有领域（空串）。
				const domain = callerDomainOf(conversationId)?.trim() ?? "";
				// 远程分支（2026-11-05 阶段二）：点名另一台电脑执行。
				// 本机的项目前置不参与（project 语义归目标机）；离线直接失败不排队。
				const targetDevice = (pickField(args.targetDevice, execution.targetDevice) ?? "").trim();
				// profile 是**本机** `.data/worker-profiles` 里的模板；远端设备不一定有同名文件。
				// 不静默忽略：点名设备 + profile 直接拒绝，让模型改派本机或去掉 profile。
				if (targetDevice && requestedProfile) {
					return delegateFailedResult(
						err(
							"profile_remote_unsupported",
							`派活失败：profile「${requestedProfile}」只在本机生效，不能和 targetDevice 一起用；` +
								"请去掉 profile 或改为本机派活。",
						),
					);
				}
				const projectArg = pickField(args.project, execution.project);
				const permission = pickField(args.permission, execution.permission);
				// 自动挑机落回本机时，给最终的派活回话加一行前缀（方案 §2.4：挑不出必须可见）
				let fallbackNotice = "";
				if (targetDevice) {
					// "auto" 是第三态：开关关着就按非法参数拒绝，不让它悄悄降级成本机
					if (targetDevice === "auto" && !deviceAutoDispatchEnabled()) {
						return delegateFailedResult(
							err("auto_disabled", "派活失败：自动挑机未开启（DEVICE_AUTO_DISPATCH）"),
						);
					}
					const client = currentRelayClient();
					if (!deviceMatrixEnabled() || !client) {
						return delegateFailedResult(
							err(
								"device_matrix_unavailable",
								"派活失败：设备矩阵未开启（DEVICE_MATRIX_ENABLED=off 或中继未连接），targetDevice 不可用。",
							),
						);
					}
					if (resumeRequested) {
						return delegateFailedResult(
							err(
								"remote_resume_unsupported",
								"派活失败：远端单的续跑（resume / threadId）暂不支持，请直接重派一张新单到该设备。",
							),
						);
					}
					try {
						const result = await dispatchRemoteDelegation(client, {
							targetDeviceId: targetDevice,
							requirement: bodyText,
							project: projectArg?.trim() || undefined,
							domain: domain || undefined,
							originInternalId: conversationId,
						});
						if ("fallbackToLocal" in result) {
							// 挑不出不是失败：本机照常走下面的本地派活路径，只把原因带到回话里。
							fallbackNotice = `自动挑机未成（${result.reason}），已在本机执行。\n`;
						} else {
							// 主机位与设备描述是"点名参考"：给模型/用户看活去了哪台、那台是干什么的
							// （描述只给人看，决策器不读——2026-11-05 主机优先制）。
							const tags = [
								result.pickedHome ? "主机" : "",
								result.deviceDescription ?? "",
							].filter(Boolean);
							return delegateResult(
								`派活成功：已交由设备「${result.deviceName}」${tags.length > 0 ? `（${tags.join("，")}）` : ""}执行（远端请求 ${result.requestId.slice(0, 8)}）。` +
									"它在后台跑，对方回消息时会写进本会话。不要重复派、不要轮询。",
								{
									deviceName: result.deviceName,
									requestId: result.requestId,
									...(result.pickedHome ? { pickedHome: true } : {}),
								},
							);
						}
					} catch (error) {
						const code = error instanceof RelayInvokeError ? error.code : "internal";
						const message = error instanceof Error ? error.message.slice(0, 200) : "派发失败";
						return delegateFailedResult(err(code, `派活失败：${message}`));
					}
				}
				// 本机派活：单档下旧会话 / 旧调用硬带的越档 runtime 在这里拦——不静默回落。
				if (runtimeKind && !workerRuntimeAllows(runtimeKind)) {
					return delegateFailedResult(
						err("executor_disabled", "派活失败：这个执行器没开，请派另一个。"),
					);
				}
				const asyncMode = envFlag("DELEGATION_ASYNC", true);
				const autoReport = asyncMode && envFlag("DELEGATION_AUTO_REPORT", true);
				const resumeTicketId =
					explicitThreadId ??
					(resumeRequested ? lastTicketByConversation.get(conversationId) : undefined);
				if (resumeRequested) {
					console.log(
						`[delegate resume] 会话 ${conversationId} 续跑 ${resumeTicketId ?? "(无)"}` +
							`，回答=${JSON.stringify(bodyText.slice(0, 120))}`,
					);
				}
				// 命名工人模板（2026-12-11）：只对新单解析一次并落快照；续跑 / 跟进
				// 只读原单 `ticket.options.workerProfile`，不重读文件（改 profile 只影响下一单）。
				let workerProfile: ReturnType<typeof workerProfileSnapshot> | undefined;
				if (requestedProfile) {
					if (resumeTicketId !== undefined) {
						console.log(`[delegate] 续跑忽略 profile「${requestedProfile}」（沿用原单快照）`);
					} else {
						const found = readWorkerProfile(requestedProfile);
						if (!found.ok) {
							return delegateFailedResult(
								ok({
									error: found.code,
									message: `派活失败：${found.message}`,
									...(found.candidates && found.candidates.length > 0
										? { candidates: found.candidates }
										: {}),
								}),
							);
						}
						workerProfile = workerProfileSnapshot(found.profile);
					}
				}
	
				// 项目前置（方案 §5.5）：派新活必须过登记表；续跑沿用原单 / 上一轮的项目。
				// 没有项目时**不建单、不建目录、不写文件**，只把清单交回给模型。
				// 设备 worker（手机 / 点名设备的跨机派发）不落本机磁盘：豁免前置，按无项目单
				// 受理（2026-11-08 扫尾批 3-H B3）。豁免只放行这一段，resolveDelegationProject
				// 的 realpath / 工作区复核一点不动——设备活根本不该进那段。
				const deviceWork = deviceProjectExempt && isDeviceWorkerDelegation({ targetDevice });
				let project: ProjectRef | undefined;
				if (projectRequired && !deviceWork) {
					if (projectArg?.trim()) {
						const gate = resolveDelegationProject(projectArg, deps.projects ?? null);
						// needs_project 是"没派成"：项目清单仍进 data（模型要用来问用户），
						// 但工具结果标 isError，界面不再画成成功。
						if (!gate.ok) return delegateNeedsProject(gate.text);
						project = gate.project;
					} else if (resumeTicketId === undefined) {
						const gate = resolveDelegationProject(undefined, deps.projects ?? null);
						if (!gate.ok) return delegateNeedsProject(gate.text);
						project = gate.project;
					} else {
						// 老会话重启后可能记不住项目；续跑本身不需要新项目。
						project = lastProjectByConversation.get(conversationId);
					}
				}
	
				// 新单的执行器在这里先定死（2026-12-05 §3.2）：both 下 runtime 参数覆盖设置，
				// 不填 / 单档时按设置。设置存的是当前档没开的本机运行时 → 明确失败，不静默换档。
				// 续跑不读（chancellor 按原单 ticket.employee 走）。
				const plannedExecutor =
					resumeTicketId === undefined
						? executorForDelegation(process.env, {}, runtimeKind ?? undefined)
						: undefined;
				if (plannedExecutor) {
					const executorIssue = executorRuntimeIssue(plannedExecutor.employee);
					if (executorIssue) {
						return delegateFailedResult(err("executor_disabled", executorIssue));
					}
					// 2026-12-12 三运行时对齐：配置的收窄表达不了（ACP 没有工具 / 权限档，
					// CLI 没有对应权限档）就在建单阶段明确拒绝，不静默按执行器默认档跑。
					const permissionPlan = planProfilePermission({
						...(workerProfile ? { profile: workerProfile } : {}),
						kind: plannedExecutor.employee,
						...(plannedExecutor.custom ? { custom: plannedExecutor.custom } : {}),
						...(plannedExecutor.profile.permission
							? { executorPermission: plannedExecutor.profile.permission }
							: {}),
						...(permission ? { explicitPermission: permission } : {}),
					});
					if (!permissionPlan.ok) {
						return delegateFailedResult(
							ok({ error: permissionPlan.code, message: permissionPlan.message }),
						);
					}
					// 2026-12-12 一期 C：模型 / 思考档优先级
					// 显式 > profile > 执行器干活模型 > 默认；只对新单解析，续跑只读快照。
					const selected = selectWorkerModel({
						executorKind: plannedExecutor.employee,
						...(plannedExecutor.custom ? { custom: plannedExecutor.custom } : {}),
						...(plannedExecutor.profile.model !== undefined
							? { workModel: plannedExecutor.profile.model }
							: {}),
						...(plannedExecutor.profile.providerId
							? { workProviderId: plannedExecutor.profile.providerId }
							: {}),
						...(workerProfile?.model ? { profileModel: workerProfile.model } : {}),
						...(workerProfile?.providerId ? { profileProviderId: workerProfile.providerId } : {}),
						...(workerProfile?.reasoning ? { profileReasoning: workerProfile.reasoning } : {}),
						...(pickField(args.model, execution.model)
							? { explicitModel: pickField(args.model, execution.model) }
							: {}),
						...(pickField(args.providerId, execution.providerId)
							? { explicitProviderId: pickField(args.providerId, execution.providerId) }
							: {}),
						...(pickField(args.reasoning, execution.reasoning)
							? { explicitReasoning: pickField(args.reasoning, execution.reasoning) }
							: {}),
					});
					if (!selected.ok) {
						return delegateFailedResult(
							ok({
								error: selected.code,
								message: `派活失败：${selected.message}`,
								...(selected.candidates && selected.candidates.length > 0
									? { candidates: selected.candidates }
									: {}),
							}),
						);
					}
					const pick = selected.selection;
					const nextProfile = {
						...plannedExecutor.profile,
						...(pick.model ? { model: pick.model } : {}),
						...(pick.providerId ? { providerId: pick.providerId } : {}),
						...(pick.reasoning ? { reasoning: pick.reasoning } : {}),
					};
					// route=null 表示显式 / profile 换了模型但该模型没有可用 key：必须清掉旧 route，
					// 不能把新模型指向旧供应商（池进程会回落到自己的启动 env）。
					if (pick.route === null) delete nextProfile.modelRoute;
					else if (pick.route) nextProfile.modelRoute = pick.route;
					plannedExecutor.profile = nextProfile;
				}
	
				// 工作目录（2026-11-17）：总管按单指定，不填 = 项目主文件夹。
				// 只对新派生效（续跑沿用原单快照）；必须落在已登记项目 / 主工作区内，
				// 登记表之外的路径直接拒绝建单——那是"目录越界"，不是能力限制。
				let workDir: string | undefined;
				const rawWorkDir = (pickField(args.workdir, execution.workdir) ?? "").trim();
				//（DELEGATE_WORKDIR 回滚开关 2026-11-21 退役，按单指定目录恒生效。）
				if (resumeTicketId === undefined && rawWorkDir) {
					const store = deps.projects ?? projectsStore();
					const base = project?.rootPath ?? store.getWorkspace()?.rootPath;
					const pick = resolveChatDir(rawWorkDir, store, base);
					if (!pick.ok) {
						return delegateFailedResult(
							ok({ error: "bad_workdir", message: `派活失败：${pick.message}` }),
						);
					}
					workDir = pick.pick.path;
				}
	
				// 派活注入项目记忆（2026-11-16）：只拼进交给 chancellor 的 requirement，
				// **不参与上面的幂等指纹**——同一请求不能因为记忆更新而变成"内容不同"。
				// 记忆库读不出来 / 开关关着 → 空串，requirement 原样。
				const projectMemory = delegationProjectMemoryText(deps.memory, project, bodyText);
				const delegationRequirement = appendDelegationProjectMemory(bodyText, projectMemory);
				// 总管直给 tasks 时拆单器不再分发 requirement，项目记忆必须显式拼进每个 task。
				const tasksForDispatch =
					tasksInput !== undefined && projectMemory !== ""
						? tasksInput.map((task) => ({
								...task,
								instruction: `${task.instruction}\n\n${projectMemory}`,
							}))
						: tasksInput;

				// 幂等回执（方案 §5.1）：新派先落回执再入队；续跑不建新单，
				// 只补一行 `resume:<原单id>:<次数>` 的会话映射（见下方受理之后那段）。
				const receipts = resumeTicketId === undefined ? receiptsOf(deps) : null;
				const explicitRequestId = (
					pickField(args.requestId, execution.requestId) ?? ""
				).trim();
				const requestId = receipts
					? explicitRequestId || autoRequestId(conversationId, bodyText)
					: "";
				const fingerprint = requestId
					? requestFingerprint({
							conversationId,
							requirement: bodyText,
							domain,
							projectId: project?.id ?? "",
						})
					: "";
				// 触发来源（批 15 §三）：回执簿记与 ticket 准入优先级共用同一次判定。
				// 优先级是内部推导（2026-11-22 M1b），不给 delegate 工具加参数、不暴露给模型。
				const runSource = delegationRunSource({
					device: deviceWork,
					routineTurn: isRoutineTurn(conversationId),
				});
				if (receipts && requestId) {
					const begun = receipts.begin(requestId, fingerprint, {
						explicit: Boolean(explicitRequestId),
						workRoot: chancellorWorkRoot(),
						// 授权依据（批 19 §六）：受理这一刻的审批档位 + 时间，只记录不判定。
						authority: currentAuthority(),
						// 触发来源（批 15 §三）：例行轮 / 设备 / 人；开关关着不写。
						...(runSourceEnabled() ? { runSource } : {}),
					});
					if (begun.kind === "conflict") {
						// 同一 requestId 但内容不同：不报冲突、不让模型换号重派，直接把原单交回。
						const existing = begun.receipt?.ticketId ?? "";
						if (existing) lastTicketByConversation.set(conversationId, existing);
						return delegateResult(
							`派活成功（沿用原单）：该请求号已受理过，返回原单${existing ? ` ${existing}` : "（原单还在受理中）"}，没有重复派。` +
								"后台跑完会汇报。",
							existing ? { ticketId: existing } : {},
						);
					}
					if (begun.kind === "uncertain") {
						// 结果未知是**业务分支**：ticketId 必须留在 data 里，模型要先用它确认，不能重派。
						// 对外仍按"没确认成功"处理（isError），别在界面上画成派成功。
						return delegateFailedResult(
							ok({
								error: "uncertain",
								ticketId: begun.receipt?.ticketId ?? "",
								message:
									"派活未确认：这张单在受理时中断过，结果未知。先确认它是否已经在跑，不要盲目重派。",
							}),
						);
					}
					if (begun.kind === "existing") {
						const existing = begun.receipt?.ticketId ?? "";
						if (existing) lastTicketByConversation.set(conversationId, existing);
						return delegateResult(
							`派活成功（沿用原单）：这次派活已经受理过，沿用原任务单 ${existing || "(受理中)"}，没有重复派。` +
								"后台跑完会汇报。",
							existing ? { ticketId: existing } : {},
						);
					}
				}
	
				// E 批 O1：编排字段（开关关着时全部当没传，走旧行为）。
				const orchOn = flagEnabled("ORCHESTRATION_ENABLED");
				const dependsOn = orchOn
					? (
							pickField(
								(args as { dependsOn?: string[] }).dependsOn,
								execution.dependsOn,
							) ?? []
						).filter((id) => typeof id === "string" && id.trim())
					: undefined;
				const groupId = orchOn
					? pickField(
							(args as { groupId?: string }).groupId,
							execution.groupId,
						)?.trim()
					: undefined;
				const parentTicketId = orchOn
					? pickField(
							(args as { parentTicketId?: string }).parentTicketId,
							execution.parentTicketId,
						)?.trim()
					: undefined;
				// 环检测放建票前：有环 400 拒绝，不猜、不自动断环。
				if (orchOn && dependsOn && dependsOn.length > 0 && parentTicketId) {
					try {
						const store = new Store(path.resolve(chancellorWorkRoot()));
						const siblings = groupId ? store.ticketsInGroup(groupId) : store.childrenOf(parentTicketId);
						const freshId = `t-pending-${Date.now().toString(36)}`;
						const cycle = cycleIfCreate(siblings, freshId, dependsOn);
						store.close();
						if (cycle) {
							return delegateFailedResult(
								ok({ error: "dependency_cycle", message: `派活失败：依赖成环（${cycle.join(" → ")}），已拒绝建票。` }),
							);
						}
					} catch {
						// 环检测失败不挡派单（读不到同组票就按无环处理，执行层仍会判依赖）。
					}
				}
				let budgetJson: ReturnType<typeof defaultBudget> | undefined;
				if (orchOn) {
					const raw = pickField(
						(args as { budget?: Partial<ReturnType<typeof defaultBudget>> }).budget,
						execution.budget,
					);
					if (raw && typeof raw === "object") {
						const base = defaultBudget();
						budgetJson = {
							maxTokens: typeof raw.maxTokens === "number" && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0
								? Math.floor(raw.maxTokens) : base.maxTokens,
							maxMinutes: typeof raw.maxMinutes === "number" && Number.isFinite(raw.maxMinutes) && raw.maxMinutes > 0
								? Math.floor(raw.maxMinutes) : base.maxMinutes,
							maxToolCalls: typeof raw.maxToolCalls === "number" && Number.isFinite(raw.maxToolCalls) && raw.maxToolCalls > 0
								? Math.floor(raw.maxToolCalls) : base.maxToolCalls,
							onExceed: raw.onExceed === "degrade" || raw.onExceed === "escalate" ? raw.onExceed : base.onExceed,
						};
					}
				}

				// 立即受理：同步拿到任务单号，后台跑完再发事件/回灌。
				const { ticketId, outcome, fellBack, executor, messageId } = startDelegation(
					{
						conversationId,
						domain,
						requirement: delegationRequirement,
						// 消息化（2026-12-08 P1）：body 是真正发出去的那句话（不含项目记忆），
						// messageKind / targetName 决定 Agent 消息的意图与收件人展示名。
						body: bodyText,
						...(args.messageKind ? { messageKind: args.messageKind } : {}),
						...(targetName ? { targetName } : {}),
						// ticket 准入优先级（2026-11-22 M1b）：按触发来源推导，不来自模型参数。
							priority: priorityOfRunSource(runSource),
							resumeTicketId,
							// 四档开关（2026-12-05）：新单的执行器已在上文按 runtime / 设置定好；
							// 续跑没有这个键，chancellor 沿用原单 ticket.employee。
							...(plannedExecutor ? { executor: plannedExecutor } : {}),
							project,
							// 命名工人模板快照（2026-12-11）：只对新单；chancellor 原样落 ticket.options。
							...(workerProfile ? { workerProfile } : {}),
						...(steps ? { steps } : {}),
						...(tasksForDispatch !== undefined ? { tasks: tasksForDispatch } : {}),
						...(requestId ? { requestId } : {}),
						// 工作目录与权限档（2026-11-17）：只写进新单；续跑由 chancellor 沿用原单。
						//（DELEGATE_WORKDIR 回滚开关 2026-11-21 退役，恒生效。）
						...(workDir ? { workDir } : {}),
						...(permission ? { employeePermission: permission } : {}),
						// 按单隔离（2026-11-23）：auto 也带上，由 startDelegation 决定不写快照。
						...(isolation ? { isolation } : {}),
						// 派活留言（2026-11-07）：谁在什么身份下说的这句话，落进任务详情
						...(senderOf(conversationId)
							? { sender: senderOf(conversationId)! }
							: {}),
						// E 批：编排字段（开关关着时上面已收敛为 undefined，旧行为不变）。
						...(parentTicketId ? { parentTicketId } : {}),
						...(groupId ? { groupId } : {}),
						...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
						...(budgetJson ? { budgetJson } : {}),
						...(taskChecks.checks.length > 0 && executionChecksEnabled()
							? { checks: taskChecks.checks }
							: {}),
					},
					{
						run: (request, options) =>
							run(
								{ ...request, workRoot: chancellorWorkRoot() },
								{
									...options,
									// 后台执行不能挂本轮对话的 abortSignal：用户这一轮结束不该杀掉任务。
									// M0（2026-11-22）：async 只挂每票的取消 controller（options.signal，
									// 由 startDelegation 传入并注册）；同步回滚路径两路都挂，任一中断都停。
									signal: combineAbortSignals(
										options.signal,
										asyncMode ? undefined : context.abortSignal,
									),
								},
							),
						emit: emitDelegation,
						report: deps.reportDelegation,
						autoReport,
						...(deps.hasActiveEscalation
							? { hasActiveEscalation: deps.hasActiveEscalation }
							: {}),
						// Agent 消息写入缝（2026-12-08 P1）：出站消息写进发送方会话。
						// 开关关着时 startDelegation 根本不调用；写入失败只告警、不挡派单。
						writeMessage: (input) =>
							writeAgentMessageInConversation(input.conversationId, {
								agent: input.agent,
								direction: input.direction,
							}),
						// 作废位（扫尾批 1 A1）：后台 settle / 进度帧现查一次，取消后立刻静默。
						// 用可选调用兜住单测注入的 receipts 替身（它可能没有这个方法）。
						isCanceled: (id) => receiptsOf(deps).isCanceled?.(id) ?? false,
						// 终态结算落一条 work 履历到发起执事 scope（刀二 E2）；中间态 / 无执事
						// / 写失败都在 work-record.ts 与 delegation.ts 内部兜住，不挡派单。
						recordWork: recordWorkSettlement,
						// 派新单后异步生成任务标题（2026-12-17）：一次杂活模型调用，不挡派单。
						generateTitle: scheduleTaskTitle,
						// 续跑授权重验（批 19 §六）：受理档位取回执，现在档位取运行时策略。
						authorityAtAccept: (id) =>
							receiptsOf(deps).lookupByTicket(id)?.authority?.level ?? null,
						approvalLevelNow: () => currentApprovalLevel(),
						log: (line) => console.warn(line),
					},
				);
				if (ticketId) lastTicketByConversation.set(conversationId, ticketId);
				if (project) lastProjectByConversation.set(conversationId, project);
				// 续跑回执（2026-11-08 扫尾批 7a）：resume 沿用原单、不建新单，
				// 回执也必须写一行，把这张单映射到**这次发起 resume 的会话**——
				// 否则完成/重启恢复（A3b）按最初派单那行回灌，回答过的人看不到下文。
				// 键用 `resumeTicketId` 而不是 `ticketId`：后者要等事件同步段填，且续跑本来就
				// 只可能落在原单上（chancellor `resumeTicket()` 返回的就是 ticket.id）。
				if (resumeTicketId !== undefined && !fellBack) {
					receiptsOf(deps).recordResume(resumeTicketId, conversationId);
				}
				// 改派回执（2026-11-08 批 10-A，上位计划 §四⑤）：续跑被拒改派时，
				// `startDelegation` 建的是一张**新单**，而这条路径 `receipts` 为 null（上面按
				// "resume 不建新单"跳过 begin），新单就一条映射都没有——完成/重启回灌查
				// `lookupByTicket(新单号)` 落空。与 7a 同款键法补一行 `resume:<新单号>:<次数>`，
				// 指向**发起续跑的会话**，汇报才回得到提问的人。
				if (fellBack && ticketId) {
					receiptsOf(deps).recordResume(ticketId, conversationId);
				}
				if (receipts && requestId) {
					if (ticketId) receipts.accept(requestId, ticketId, conversationId);
					// 失败时回执要跟着落：拿到单号记 failed，没拿到记 uncertain（不自动重派）。
					void outcome
						.then((result) => {
							if (result.ticketId) receipts.accept(requestId, result.ticketId, conversationId);
						})
						.catch(() => receipts.markFailed(requestId));
				}
	
				// 想续跑但没有老单（空会话 / 重启后），也算走了"没单可续"。
				const noTicket = fellBack || (resumeRequested && resumeTicketId === undefined);

				// 回滚路径（DELEGATION_ASYNC=false）：保持 2026-11-02 的同步行为。
				if (!asyncMode) {
					try {
						const result = await outcome;
						lastTicketByConversation.set(conversationId, result.ticketId);
						const line = result.line || "派出去的活没有返回结论。";
						const ticket = result.ticketId ? { ticketId: result.ticketId } : {};
						// 同步路径等到了终态：成功 / 失败说在明面上（2026-11-25 用户口径）。
						const head =
							result.status === "done"
								? "派活成功："
								: result.status === "failed" || result.status === "aborted"
									? "派活失败："
									: `派活未完成（${result.status}）：`;
						if (noTicket) {
							return delegateResult(
								`${head}${fallbackNotice}${line}\n（没有可续的单，已按新活派）`,
								ticket,
							);
						}
						if (resumeTicketId) {
							return delegateResult(
								`${head}${fallbackNotice}${line}\n（已把用户的回答交回原单，它在接着做。）`,
								ticket,
							);
						}
						return delegateResult(head + fallbackNotice + line, ticket);
					} catch {
						return delegateFailedResult(
							err("delegate_failed", `${fallbackNotice}派活失败：派单失败，请稍后再试。`),
						);
					}
				}

				const ticket = ticketId ? { ticketId } : {};
				const domainField = domain ? { domain } : {};
				const executorText = executor
					? executorSummary(executor.employee, executor.profile)
					: "";
				// 还没拿到单号 ≠ 已受理：如实说"已提交、受理中"，不冒充成功。
				const ticketText = ticketId ? `任务单 ${ticketId}` : "任务单还在受理中（还没拿到单号）";
				// 消息语气（2026-12-08 P1）：第一句仍是「派活成功 / 派活失败」，
				// 既有提示词与测试照旧能认；细节换成"发给谁、哪条线程、哪条消息"。
				const targetLabel = targetName || executorText || "工人";
				const messageText = messageId ? `（消息 ${messageId}，已送达）` : "";
				const messageField = messageId ? { messageId } : {};
				if (noTicket) {
					return delegateResult(
						`${ticketId ? "派活成功" : "派活已提交"}（没有可续的单，已按新活派）：` +
							`已发给「${targetLabel}」：${ticketText}${messageText}${fallbackNotice}` +
							`${domain ? `（领域：${domain}）` : ""}${executorText ? `；交给 ${executorText}` : ""}。` +
							"它在后台执行，对方回消息时会写进本会话。",
						{ ...ticket, ...domainField, ...messageField },
					);
				}
				if (resumeTicketId) {
					return delegateResult(
						`派活成功：已发给「${targetLabel}」：${ticketId || resumeTicketId}${messageText}` +
							`${fallbackNotice}；已把回答交回原单（续跑沿用原单的工人），它继续在后台跑，对方回消息时会写进本会话。`,
						{ ...ticket, ...messageField },
					);
				}
				return delegateResult(
					`${ticketId ? "派活成功" : "派活已提交"}：已发给「${targetLabel}」：` +
						`${ticketText}${messageText}${fallbackNotice}` +
						`${domain ? `（领域：${domain}）` : ""}。` +
						"它在后台执行，对方回消息时会写进本会话；不要等，也不要重复派。",
					{ ...ticket, ...domainField, ...messageField },
				);
			},
		})
	return delegate;
}
