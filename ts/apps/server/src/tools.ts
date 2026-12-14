/**
 * 我们自己的工具（C 批拆分后：registry + 装配）。
 *
 * 读/写/改/跑命令这四个不再自己写 —— durable 的 `CodingTools` 已经有一版更完整的。
 * 这里只做「按固定顺序拼 handler 列表」：领域 handler 各自在 createXxxTools 工厂里，
 * 工具名 / 描述 / schema / **注册顺序**都是缓存前缀资产，一字不改。
 */
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { COMPANIONS_ENABLED } from "@lifediary/agent/partner-contract.ts";
import { askUserEnabled, createAskUserTool } from "@lifediary/agent/ask-user.ts";
import { createRespondEscalationTool, respondEscalationAvailable } from "./escalation.ts";
import { executorConfigEnabled } from "./executor-config.ts";
import { type MemoryEngine, type MemoryScope } from "@lifediary/memory";
import { groupsAvailable, type GroupContext } from "@lifediary/agent/group-manage.ts";
import type { MinisterContext } from "@lifediary/agent/partner-manage.ts";
import { runChancellor } from "@lifediary/chancellor";
import type { DelegationMirrorEntry, DelegationReport } from "./delegation-delegation-kickoff.ts";
import { DelegationReceipts } from "./delegation-receipts.ts";
import { createSendToAgentTool, type PartnerRelayDeps } from "@lifediary/agent/partner-relay.ts";
import { createReportProgressTool } from "@lifediary/agent/progress-report.ts";
import { type ProjectRef, type ProjectsStore } from "@lifediary/agent/projects.ts";
import { workerRuntime } from "@lifediary/core";
import { policy } from "@lifediary/agent/agent/policy.ts";
import type { SkillStore } from "@lifediary/skills";
import type { SkillAdviceSaveResult } from "@lifediary/skills";
import type { SearchModule } from "@lifediary/llm";
import type { SessionSearchHit } from "@lifediary/agent/agent/session-search.ts";
import { err } from "@lifediary/tools";
import type { CompactionArchiveStore } from "@lifediary/agent/compaction-archive.ts";
import { hasDeferredToolNames } from "@lifediary/agent/tool-index.ts";
import { recordToolLoad } from "./tool-usage.ts";
import { disabledToolsOfConversation } from "@lifediary/agent/tool-visibility.ts";
// 领域 handler 工厂（C 批 2026-12-07）
import { createProposeProjectTool, createDelegateTool } from "./delegation-tools.ts";
import {
	createDelegateBatchTool,
	delegateBatchEnabled,
} from "./delegation-batch-tools.ts";
import { createRememberTool, createRecallTool } from "./memory-tools.ts";
import { createRecallSessionsTool } from "./session-tools.ts";
import { createSkillTool, createSaveSkillAdviceTool } from "./skill-tools.ts";
import { createWebSearchTool } from "./search-tools.ts";
import { createSetReminderTool, createRoutineManageTool, createSaveReminderAdviceTool } from "./scheduler-tools.ts";
import {
	createPartnerSkillWriteTool,
	createPartnerManageTool,
	createGroupManageTool,
	createPartnerSelfSessionTool,
} from "./partner-tool-factory.ts";
import { createQueryTools } from "./query-tools.ts";
import { createFileTools } from "./file-tools.ts";
import { createMaintenanceTools } from "./maintenance-tools.ts";
import { createPersonaTools } from "./persona-tools.ts";
import { createAdminTools } from "./admin-tools.ts";
import { createSettingsTools } from "./settings-tools.ts";
import { mcpEnabled } from "./mcp-config.ts";
import { envFlag, textToolResult } from "./tool-handler-common.ts";
import { settingsAdminToolsEnabled, type MemoryBankAccess } from "./tool-handler-support.ts";
import type { ReminderAdviceSaveResult } from "./reminder-advice.ts";
// 保持测试 / 探针按 ./tools.ts 的旧 import 路径不变（C 批搬迁不破坏对外面）。
export {
	type PersonaRecallGroup,
	type PersonaRecallHit,
	type PersonaRecallResult,
	type MemoryBankAccess,
	renderPersonaAsk,
	renderExternalBankAsk,
	WEB_SEARCH_MAX_RESULT_CHARS,
	shapeWebSearchHits,
	SELF_SESSION_MESSAGE_LIMIT,
	REMEMBER_MAX_CHARS,
	selfSessionHandoffBody,
	titleFromMessage,
} from "./tool-handler-support.ts";
export { isDeviceWorkerDelegation } from "./tool-handler-common.ts";


export interface ToolDeps {
	/** 记忆引擎；为 null 时 remember / recall 会明确报错而不是静默失败 */
	memory: MemoryEngine | null;
	/** 内部会话 id → 记忆作用域 */
	scopeOf: (conversationId: number) => MemoryScope;
	/** 技能库；为 null 时 skill 工具不上（技能目录不存在/为空，索引也不会渲染） */
	skills?: SkillStore | null;
	/**
	 * 技能可见性归属（2026-11-21 普通助手技能独立）：
	 * worker 会话返回保留键 `worker`；执事 / 主对话按原口径（执事 uuid / chief）。
	 * 不传 = 旧行为（`effectivePartnerIdOfSession`），单测 / 探针零改动。
	 */
	skillOwnerOf?: (conversationId: number) => string | null | Promise<string | null>;
	/**
	 * 派活能力；为 false 时 delegate 工具不上。
	 *
	 * 2026-11-02：默认开。装上 chancellor 之后主 agent 才有"把活派出去"的手。
	 * 关掉它（`CHANCELLOR_ENABLED=false`）时工具清单回到 8 个，行为与改动前完全一致。
	 */
	delegate?: boolean;
	/** 测试用：替换真正跑 chancellor 的入口；生产不传，直接用 runChancellor。 */
	delegateRun?: typeof runChancellor;
	/**
	 * 任务单跑完后回灌会话（2026-11-03）。
	 *
	 * 工具不直接碰会话对象：由 `agent.ts` 传入，内部走 `sayInChat`。
	 * 会话忙时 durable 会把这条写入排到本轮结束，不打断当前对话。
	 */
	reportDelegation?: (conversationId: number, report: DelegationReport) => void;
	/** 2026-12-10 收敛：这张单是否在等上报答复（settle 不再重复造汇报 / 唤醒）。 */
	hasActiveEscalation?: (ticketId: string) => boolean;
	/**
	 * 任务专线双写（2026-11-08 扫尾批 8g）。
	 *
	 * 装配层（`agent/lifecycle.ts`）传 `taskConversationMirror`；不传 = 只写留言表。
	 * 刻意用注入而不是在 tools.ts 里直接 import task-conversation：探针/单测也调
	 * `createTools`，那里没有 durable 上下文，不能因为"带了个默认值"就去开真实 Harness。
	 */
	mirrorDelegation?: (ticketId: string, entry: DelegationMirrorEntry) => void;
	/**
	 * 项目/工作区登记表（2026-11-03 方案 §5.5）。
	 * 派新活必须先过这里：没有已登记且仍在工作区内的项目一律返回 `needs_project`，
	 * 不建目录、不写文件、不建任务单。
	 */
	projects?: ProjectsStore | null;
	/**
	 * 执事能力（2026-11-05 批次B B2）：为 true 时 `partner_skill_write` 上架。
	 * agent.ts 传 `COMPANIONS_ENABLED`——开关关掉时工具不注册，行为与改动前一致（回滚开关）。
	 */
	partners?: boolean;
	/**
	 * 执事管理工具的存储 / chancellor 工作根（批次D D3）。测试注入临时目录，
	 * 不碰真实 .data/；不传用全局 partnersStore() + chancellorWorkRoot()。
	 */
	ministerContext?: () => MinisterContext;
	/**
	 * 群组能力（2026-11-07 群组入口统一）：为 true 时 `group_manage` 上架。
	 * agent.ts 不传 → 回落 `groupsAvailable()`（GROUPS_ENABLED + COMPANIONS_ENABLED 双闸）；
	 * 关掉任一个时工具不注册，模型也够不到建群（一行回滚）。
	 */
	groups?: boolean;
	/** 群组核心的存储（2026-11-07）。测试注入临时 store，不碰真实 .data/。 */
	groupContext?: () => GroupContext;
	/** 派单回执表；不传用默认 `.data/delegations.sqlite`。测试可注入临时库。 */
	receipts?: DelegationReceipts | null;
	/** 搜索适配层（2026-11-07）。测试注入假上游；缺省时不注册 `web_search`。 */
	search?: SearchModule | null;
	/**
	 * 执事间递话（2026-11-08 扫尾批 8d）：传了才注册 `send_to_agent`。
	 * 装配层按 `COMPANIONS_ENABLED && PARTNER_RELAY_ENABLED` 决定传不传
	 * ——不传 = 工具不上架（一行回滚），模型侧报 `tool_unavailable`。
	 */
	relay?: PartnerRelayDeps | null;
	/**
	 * 会话考古（2026-11-09 T4 §4）：传了才注册 `recall_sessions`。
	 * 装配层按 `AGENT_RECALL_SESSIONS`（默认开）决定传不传——不传 = 工具不上架
	 * （模型侧 tool_unavailable，一行回滚）。实现由 lifecycle 注入，tools 不碰 durable。
	 * `excludeInternalId` 由工具调用侧填当前会话：不搜自己正在说的这段（2026-11-26）。
	 */
	recallSessions?: ((query: string, options: { days?: number; limit?: number; excludeInternalId?: number }) => Promise<SessionSearchHit[]>) | null;
	/**
	 * 记忆库槽位（2026-11-23 外部记忆库接入）：按槽位分发 recall / remember。
	 * 装配层（lifecycle）恒注入；不传 = 内置引擎形态（单测 / 探针不需要真 python 路径）。
	 *
	 * 结构在 tools 这边声明（不 import memory-bank.ts）：单测 / 探针不需要真 python 路径
	 * 也能构造替身。
	 */
	memoryBank?: MemoryBankAccess | null;
	/**
	 * 自建巡逻（2026-11-08 刀二 E4）：为 true 时 `routine_manage` 工具上架。
	 * 装配层（lifecycle）按 `routineSelfServiceEnabled()` 传入；**不传 = 不上架**
	 * （单测 / 探针零改动，避免工具全集快照误伤）。`ROUTINE_SELF_SERVICE=false`
	 * 或 `COMPANIONS_ENABLED=false` → 不上架（模型侧 tool_unavailable，一行回滚）。
	 */
	routineSelfService?: boolean;
	/** 排 durable 闹钟；生产由 lifecycle 注入 `routineEngine().ensureScheduled`。 */
	scheduleRoutine?: (routineId: string) => Promise<void>;
	/**
	 * 执事给自己开新会话线（2026-11-30）：传了才注册 `partner_self_session`。
	 * 装配层按 `partnerSelfSessionEnabled()` 传入；**不传 = 不上架**
	 * （`PARTNER_SELF_SESSION_ENABLED=false` → 回到 18 件形态，一行回滚）。
	 * 实现由 lifecycle 注入（`createPartnerSideSession` + `renameChat`），
	 * tools 不碰 durable —— 单测 / 探针不传就是零改动。
	 */
	partnerSelfSession?: ((input: {
		partnerId: string;
		title?: string;
		/** 交接话（2026-11-30）：新线开好后立刻投递进新线；投递失败只报 messageError，线仍算开成功 */
		message?: string;
	}) => Promise<{
		conversationId: string;
		messageError?: { code: string; message: string };
	} | null>) | null;
	/**
	 * 自建规则标记（2026-11-10 批 15 §三）：routine_manage 建出来的规则，首轮
	 * runSource 记 `routine_self`。生产由 lifecycle 注入 `routineEngine().markSelfCreated`；
	 * 不传 = 不记（单测 / 探针零副作用）。
	 */
	markSelfRoutine?: (routineId: string) => void;
	/**
	 * agent 中途播报（2026-11-10 批 13 §三）：为 true 时 `report_progress` 上架。
	 * 装配层按 `AGENT_PROGRESS_REPORT`（默认开）传入；**不传 = 不上架**
	 * （单测 / 探针零改动）。任务专线的镜像由 `mirrorTaskNotice` 注入。
	 */
	progressReport?: boolean;
	/**
	 * 技能分类建议落盘（2026-11-10 批 30 修订）：传了才注册 `save_skill_advice`。
	 * 装配层按 `SKILL_ADVICE`（默认开）决定传不传——不传 = 工具不上架（一行回滚）。
	 * 实现由 lifecycle 注入（包住 skill-advice.ts 的清洗与原子写），tools 不碰文件系统。
	 */
	skillAdviceSave?: ((items: Record<string, string[]>) => SkillAdviceSaveResult) | null;
	/**
	 * 提醒沉淀建议落盘（2026-11-19 批4）：传了才注册 `save_reminder_advice`。
	 * 装配层按 `REMINDER_DISTILL_ENABLED`（默认开）决定传不传——不传 = 工具不上架（一行回滚）。
	 * 实现由 lifecycle 注入（包住 reminder-advice.ts 的清洗与原子写），tools 不碰文件系统。
	 * 收集端（reminder-distill.ts）与采纳端点共用同一开关。
	 */
	reminderAdviceSave?: ((items: string[]) => ReminderAdviceSaveResult) | null;
	mirrorTaskNotice?: (conversationId: number, text: string) => void;
	/**
	 * 压缩摘要归档库（2026-12-05 P1 `history_recall`）：传了才注册该工具。
	 * 装配层按 `COMPACTION_RECALL_ENABLED`（注册期，requires 归档父闸）且 store 已注入决定传不传；
	 * 不传 = 工具不上架（模型侧 tool_unavailable，一行回滚）。工具只读本会话、不跨会话。
	 */
	compactionArchive?: CompactionArchiveStore | null;
}





export function createTools(deps: ToolDeps) {
	const { memory, scopeOf } = deps;
	// 四档开关：runtime 参数只在 both 档进 schema（单档出现可选值只会诱导模型填一个必然失败的值）。
	const bothWorkerRuntimes = workerRuntime() === "both";

	// 派活闭包状态（续跑 / 项目沿用；不落库，进程重启后老单接不上）。
	const lastTicketByConversation = new Map<number, string>();
	const lastProjectByConversation = new Map<number, ProjectRef>();
	const run = deps.delegateRun ?? runChancellor;
	const projectRequired = envFlag("DELEGATION_PROJECT_REQUIRED", true);
	const deviceProjectExempt = envFlag("DELEGATION_DEVICE_PROJECT_EXEMPT", true);
	const delegationDeps = {
		projects: deps.projects,
		memory,
		reportDelegation: deps.reportDelegation,
		hasActiveEscalation: deps.hasActiveEscalation,
		mirrorDelegation: deps.mirrorDelegation,
		receipts: deps.receipts,
		delegateRun: deps.delegateRun,
		lastTicketByConversation,
		lastProjectByConversation,
		run,
		projectRequired,
		deviceProjectExempt,
		bothWorkerRuntimes,
	};
	const partnersOn = deps.partners ?? COMPANIONS_ENABLED;
	const groupsOn = deps.groups ?? groupsAvailable();

	// tool_search 保留在本文件（低频工具索引的入口，注册在末位）。
	const toolSearch = defineTool({
				name: "tool_search",
				description:
					"按名字取一个低频工具的完整定义并加载它。系统提示词里的「按需工具」清单只给名字和一句话；" +
					"要用其中某个工具，先调本工具，下一轮起它就能正常调用。只接受清单里出现过的名字。",
				parameters: Type.Object({
					name: Type.String({ description: "工具名，必须是「按需工具」清单里列出的名字" }),
				}),
				execute: async (args, api, context) => {
					const name = String(args.name ?? "").trim();
					// 当前会话的真实 agent：deferred = 已启用、还没加载的延迟工具，
					// 天然随勾选变化，也天然排除已经加载进 tools 的那些（不新加全局可变状态）。
					const agent = await api.agent(context);
					// 人设页取消勾选的工具不允许被加载：内核的 deferred 是「延迟 − 已 offer」，
					// 取消勾选只是不 offer，它仍留在 deferred 里，所以这里要按名单再挡一层。
					const disabled = disabledToolsOfConversation(Number(api.conversationId));
					const available = agent.deferred.filter(
						(tool) => tool.name === name && !disabled.has(tool.name),
					);
					if (available.length === 0) {
						const names = agent.deferred
							.filter((tool) => !disabled.has(tool.name))
							.map((tool) => tool.name);
						return {
							...textToolResult(
								err(
									"tool_not_loaded",
									`工具 ${name || "(空)"} 不在可加载清单里，没有加载任何工具。`,
									names.length
										? `当前可加载：${names.join("、")}`
										: "当前没有可加载的按需工具。",
								),
							),
							isError: true,
						};
					}
					const tool = available[0]!;
					// 工具用量账（2026-11-17）：记一次"被搜出来"——loads ≠ count，
					// 加载了没调用也留痕，这正是"被藏起来但老被要用"的信号。
					recordToolLoad(name);
					const text = [
						tool.name,
						tool.description,
						`参数：${JSON.stringify(tool.parameters)}`,
						"已加载，下一轮起可直接调用。",
					].join("\n");
					return {
						output: [{ type: "text" as const, text }],
						control: { addTools: [name] },
					};
				},
			});

	// ── 注册顺序（缓存前缀资产）：显式写死，不自动扫描、不按导出顺序 ──────────
	// 条件注册的项用条件展开占位；顺序与全开快照逐项一致。
	const tools: ToolRegistration[] = [
		createRememberTool(deps),
		createRecallTool(deps),
		createSetReminderTool(),
		...(deps.recallSessions ? [createRecallSessionsTool(deps)] : []),
		...(deps.skills ? [createSkillTool(deps)] : []),
		...(deps.relay ? [createSendToAgentTool(deps.relay)] : []),
		...(deps.skillAdviceSave ? [createSaveSkillAdviceTool(deps)] : []),
		...(deps.delegate !== false
			? [createDelegateTool(delegationDeps), createProposeProjectTool(delegationDeps)]
			: []),
		...(askUserEnabled() ? [createAskUserTool()] : []),
		...(respondEscalationAvailable() ? [createRespondEscalationTool()] : []),
		...(deps.progressReport === true
			? [createReportProgressTool({ mirrorTaskNotice: deps.mirrorTaskNotice })]
			: []),
		...(partnersOn ? [createPartnerSkillWriteTool(deps), createPartnerManageTool(deps)] : []),
		...(partnersOn && groupsOn ? [createGroupManageTool(deps)] : []),
		...(deps.routineSelfService === true ? [createRoutineManageTool(deps)] : []),
		...(deps.partnerSelfSession ? [createPartnerSelfSessionTool(deps)] : []),
		...(deps.search ? [createWebSearchTool(deps)] : []),
		...(deps.reminderAdviceSave ? [createSaveReminderAdviceTool(deps)] : []),
		...createQueryTools({ memory, scopeOf, compactionArchive: deps.compactionArchive ?? null }),
		...createFileTools({ access: () => policy.access }),
		...createAdminTools(),
		...createMaintenanceTools({ memory, scopeOf }),
		...createPersonaTools(),
		...(settingsAdminToolsEnabled()
			? createSettingsTools({
				includeExecutor: executorConfigEnabled(),
				includeMcp: mcpEnabled(),
			})
			: []),
		...(hasDeferredToolNames() ? [toolSearch] : []),
		// 批量建子会话（2026-12-12 二期 D）：注册在末位，既有工具顺序逐字不变；
		// DELEGATE_BATCH=false → 不注册（一行回滚）。派活总闸关闭时同样不上架。
		...(deps.delegate !== false && delegateBatchEnabled()
			? [createDelegateBatchTool(delegationDeps)]
			: []),
	];

	return tools;
}
