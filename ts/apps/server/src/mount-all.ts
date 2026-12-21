import { contentText } from "@earendil-works/pi-ai";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serve } from "@hono/node-server";
import Bonjour from "bonjour-service";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { hostname } from "node:os";
import QRCode from "qrcode";
import {
  ChatRequestSchema,
  ThinkingLevelSchema,
  type ChatEvent,
  type DelegationPhase,
  type FinishReason,
  type ThinkingLevel,
  type TurnUsage,
} from "@lifediary/shared";
import { scopeKey } from "@lifediary/memory";
import { addReminder, applyChatMode, archiveChatGuarded, cancelReminder, chatKindOf, chatMetaSummary, chatWorkdirOf, pruneChatMetaOrphans, chatStream, chatTitles, configureTaskChat, contextUsageOf, externalChatIds, truncateForEdit, listArchivedChats, listChats, listReminders, missingChats, openChat, openOrCreateChat, pinChat, readTranscript, reminderTaskById, renameChat, rescheduleReminder, restoreArchivedChats, sessionModelInfo, startChatCompaction, unarchiveChat, waitChatCompaction, searchTranscripts, stopChat, usageSummary } from "@lifediary/agent/agent/session.ts";
import { getHarness, lifediaryExt, rememberLevel, sayInChat, sayInConversation } from "@lifediary/agent/agent/lifecycle.ts";
import { getPolicy, setPolicy } from "@lifediary/agent/agent/policy.ts";
import { memoryEngine, preferenceScopeOf, refreshSkillStore, seedChiefPartner, workerChatEnabled } from "@lifediary/agent/agent/assist.ts";
import { turnSettledHandler } from "@lifediary/agent/agent/settled.ts";
import { setPartnerAgentPort } from "@lifediary/agent/partner-agent-port.ts";
// 对话历史倒序游标分页（2026-11-13）：/messages 的可选 page/before 走这条。
import { HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX, decodeHistoryCursor, readTranscriptPage } from "@lifediary/agent/agent/transcript-page.ts";
// 会话画板（2026-11-17 画板批）：只读投影 + 单条消息详情；开关 CHAT_MAP_ENABLED。
import {
  buildChatMap,
  chatMapEnabled,
  loadChatMapTurns,
  readSingleTranscriptMessage,
} from "@lifediary/agent/agent/chat-map.ts";
import { assembleUserContent, attachmentsEnabled, editResendEnabled, fileAttachmentsEnabled } from "@lifediary/core/attachments";
// 浏览器上传的附件落盘（2026-11-13 附件走路径）：壳里走原生选择器，这里只服务浏览器。
import { saveUploadedAttachment } from "@lifediary/core/attachment-files";
import { createAuthMiddleware, isLoopback } from "@lifediary/core/auth";
// 导出数据打包（2026-11-13）：format=zip 的采集与拼包全在这个模块，端点只管参数与响应头。
import {
  buildExportBundle,
  EXPORT_PART_IDS,
  ExportTooLargeError,
  exportBundleEnabled,
  parseExportImages,
  parseExportParts,
} from "./export-bundle.ts";
import { ChatEventStore, sseSeqEnabled } from "@lifediary/agent/chat-events.ts";
// 压缩摘要归档（2026-12-04 P0）：独立库、独立生命周期；打不开就整块不启用，主对话照跑。
import { CompactionArchiveStore } from "@lifediary/agent/compaction-archive.ts";
import { closeCompactionArchiveStore, setCompactionArchiveStore } from "@lifediary/agent/agent/lifecycle.ts";
// stream_stalled 看门狗（2026-11-09 任务书 T3 §4）：只记账，不改行为、不中断。
import { stallWatchdog } from "@lifediary/core/watchdog";
import { mountOpenAiCompat } from "./openai-compat.ts";
import { PairingStore, PendingClaimStore, buildPairUrl, hardwareHashForRequest, hashToken, issuePairCode, normalizeClaimField, pairAdoptEnabled, pairTwoStepEnabled, provisionUsbDevices, resolvePairBase, startUsbProvisionLoop, usbAutoPairingEnabled, wifiTapPairEnabled } from "@lifediary/core/pairing";
import { pairPage } from "./pair-page.ts";
import { mountPhoneWorker } from "./phone-worker.ts";
import { mountProjects, projectsStore, resolveChatDir, seedDefaultWorkspace, type ChatDirPick } from "@lifediary/agent/projects.ts";
import { chatProjectLabelEnabled, flagCascadeEnabled, flagEnabled, flagsUiEnabled, loadFlagOverrides, mountFlags } from "@lifediary/core/flags";
import { toolUsageEnabled, toolUsageRows } from "./tool-usage.ts";
// 全局工具池（2026-11-17 设置→工具页）：目录与摘要复用 partner-tools，避免另抄一份。
import { modelToolCatalog, toolSummaryOf } from "@lifediary/agent/partner-tools.ts";
import { mountToolPoolRoutes } from "@lifediary/tools";
// 本地 MCP（2026-11-30 方案 §7）：GET/PUT/POST /api/v1/agent/mcp。
// MCP_ENABLED=false 时 GET 回空形状；测试连接端点也拒绝起进程（整族回滚）。
import { mountMcpRoutes } from "./mcp-api.ts";
import { appliedMcpServers, mcpServerStates } from "./mcp-tools.ts";
// 工具超时策略（2026-11-24 M0）：GET/PUT /api/v1/agent/tool-policy；TOOL_TIMEOUT_POLICY 关时 handler 回 404。
import { mountToolPolicyRoutes } from "./tool-policy-api.ts";
// 一轮对话时间线（2026-11-17）：按 SSE 流 id 把工具/闸门/回合/token/收尾串成一条账。
import {
	beginTurn,
	readTurnTimeline,
	recordTimelineEvent,
	turnTimelineEnabled,
} from "@lifediary/agent/turn-timeline.ts";
// 自动归档调度器（2026-11-13 归档管理对齐 ZCode 批A）：启动 sync 一次，
// ARCHIVE_AUTO_ENABLED=false/0/off 时才零行为（2026-11-15 起默认开）；flags 端点改开关后由 onChange 动态开停。
import { autoArchiveScheduler } from "@lifediary/agent/agent/auto-archive.ts";
// 永久删除端点（同批）：mountDurableDelete 挂 deletion-preview / delete 两组路由。
import { mountDurableDelete } from "@lifediary/agent/agent/durable-delete.ts";
import { mountFiles } from "./files.ts";
// 设置 → 上下文（2026-11-16）：只读重放当前装配 + 首轮注入实文，不重跑召回。
import { chatContextInspectEnabled, contextInspectPayloadOf, lastRequestInjectionsOf } from "@lifediary/agent/context-inspect.ts";
import { cacheStatsEnabled, requestContextOf, requestStatsOf } from "./request-stats.ts";
import { contextDefaultPayload } from "@lifediary/agent/context-defaults.ts";
// Worker（普通任务助手）人设：全局一份可编辑，GET/PUT /api/v1/agent/worker-persona；
// 路由定义收在模块里（可挂载给 HTTP 测试），挂载点放在 context-defaults 附近。
import { mountWorkerPersonaRoutes } from "./worker-persona.ts";
// 关于我（2026-11-19）：全局一份 + 每 Agent 读取开关，GET/PUT /api/v1/agent/user-profile。
import { mountUserProfileRoutes } from "@lifediary/agent/user-profile.ts";
import {
  ChatOrigins,
  ChatProjects,
  Chats as ChatsDoc,
  ChatKinds as ChatKindsDoc,
  CTX,
  noteSessionFiles,
  sessionCwd,
} from "@lifediary/agent/agent/shared.ts";
// 从回答分支（2026-11-17 批3a）：复制计划是纯函数，真正的 append 在 init / commit 事务里做。
import { chatBranchEnabled, planBranchCopy, type BranchPlan } from "@lifediary/agent/agent/branch-copy.ts";
import { conversationIsBusy } from "@lifediary/agent/agent/session-stream.ts";
import { messageIdOf } from "@lifediary/agent/agent/session-transcript.ts";
import { createPartnerSideSession } from "@lifediary/agent/partner-runtime-run-partner-turn.ts";
import type { Tx } from "@earendil-works/pi-durable";
// 壁纸（2026-11-14 外观页扩展）：.data/appearance 存一张图 + GET/POST/DELETE 三个端点。
// AGENT_APPEARANCE_WALLPAPER=0 时整组不挂（界面那块也自己藏掉）。
import { mountAppearanceWallpaper, wallpaperEnabled } from "@lifediary/core/appearance-wallpaper";
import { mountDelegationApi } from "./delegation-api.ts";
import { mountAcceptanceCheckApi } from "./acceptance-check-api.ts";
import { initEscalationRouting, mountEscalationApi } from "./escalation-api.ts";
// 工人回话落点（2026-12-08 P2-A）：订阅 agent_message，写 owner 会话与任务专线，不唤醒。
import { initWorkerMessageRouting } from "./worker-message.ts";
// 执行器设置（2026-11-16 多 CLI 打手适配）：任务中心派活用哪个 CLI + 模型/权限。
import { mountExecutorApi } from "./executor-mount.ts";
// 命名工人模板管理（2026-12-12）：设置页列表 / 编辑 / 删除；AGENT_PROFILE=false 整组 404。
import { mountWorkerProfilesApi } from "./worker-profiles-api.ts";
// 内部质检（2026-11-16）：拆单/验收/目标核对用核心模型，不再借 Qoder CLI。
import { installInternalAsk } from "@lifediary/llm";
import { installWorkerPersonaDispatch } from "./worker-persona.ts";
import { installWorkerToolsDispatch, mountWorkerToolsRoutes, workerToolsPayload } from "./worker-tools.ts";
import { mountCompanions } from "./companion-api.ts";
import { mountGroups } from "@lifediary/agent/group-api.ts";
// 搜索配置（2026-11-07，2026-11-12 多供应商）：设置页配搜索源 + 连接测试。
import { mountSearch } from "./search-api.ts";
import { mountFeedApi } from "./feed-api.ts";
import { COMPANIONS_ENABLED } from "@lifediary/agent/partner-contract.ts";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import { ensurePartnerSession } from "@lifediary/agent/partner-runtime.ts";
// 定时任务重做（2026-11-17）：暂停/可见性归一 + 执行历史存储 + 立即跑回调。
import { reminderEnabledOf, reminderVisibilityOf, type ReminderRepeat, type ReminderVisibility } from "./reminder.ts";
import { listReminderRuns, recordReminderRun } from "./reminder-runs.ts";
import { invokeScheduledRun } from "./scheduled-run-deliverer.ts";
// 一人多会话批1（2026-11-17）：续话按链接角色分流，side 不再折回 canonical。
import { partnerContinuePlan, sideSessionsEnabled } from "@lifediary/agent/partner-session-role.ts";
import { alignPartnerSideSession } from "@lifediary/agent/partner-runtime-run-partner-turn.ts";
import { nextReminderAt, setReminderDeliverer } from "./reminder.ts";
import { installScheduledRunHandler } from "./scheduled-run-handler.ts";
import { routineEngine } from "./routines.ts";
// 目标模式（2026-11-25，默认关 GOAL_MODE）：装配 sink、首页主对话轮末结算、Stop 即暂停。
import { installGoalMode, pauseGoalOnStop, settleGoalForChat } from "@lifediary/agent/goal-mode.ts";
import { watchAllEvents } from "@lifediary/agent/agent/shared.ts";
import { mountApprovalApi } from "./approval-api.ts";
// 审批卡按 group 聚合（E 批 O3）：只读 GET，挂在审批答复同一区块。
import { mountApprovalOrchApi } from "./approval-orch-api.ts";
// 事件回放（2026-12-06 P3）：GET /api/v1/agent/events；EVENT_LOG=off 时回空列表。
import { mountEventsApi } from "./events-api.ts";
import { mountExecutionChecksApi } from "./execution-checks-api.ts";
import { mountAuditApi } from "./audit-api.ts";
import { mountOrchestrationApi } from "./orchestration-api.ts";
// 阶段 2.7 自动拆解建议端点（2026-12-20）：挂在同一道 /api/v1/* 鉴权之内。
import { mountOrchestrationSuggestApi } from "./orchestration-suggest-api.ts";
// 阶段 2.6 任务模板端点（2026-12-20）：挂在同一道 /api/v1/* 鉴权之内。
import { mountTaskTemplateApi } from "./task-template-api.ts";
// 阶段 4.3 复盘与改进端点（2026-12-20）：挂在同一道 /api/v1/* 鉴权之内。
import { mountRetrospectiveApi } from "./retrospectives-api.ts";
// 阶段 4.1 目标与里程碑端点（2026-12-20）：挂在同一道 /api/v1/* 鉴权之内。
import { mountMilestonesApi } from "./milestones-api.ts";
// 提问超时（2026-12-02）：到点结算 ask_user pending 并向会话续跑一轮；审批超时不在此列。
import { installAskUserTimeoutHandler, startAskUserTimeoutWatcher } from "@lifediary/agent/ask-user-timeout.ts";
import { continueConversation } from "@lifediary/agent/agent/session-transcript.ts";
// bash 后台任务管理面（2026-11-10 批 21 §二）：列表 / 日志尾部 / kill。
// 开关沿用 AGENT_BASH_BG_TIMEOUT，关着时整组 404（与 COMPANIONS 同口径）。
import { mountBgJobs } from "./bg-jobs-api.ts";
import { mountMemoryApi } from "./memory-api.ts";
import { startMemoryNightlyScheduler } from "./memory-nightly.ts";
// 技能管理（2026-11-08 扫尾批 9-S）：设置页「技能」分区的增删改查，写操作锁死在技能目录内。
// SKILLS_ADMIN=false 时 mountSkills 内部直接返回，整组路由 404（同 COMPANIONS 口径）。
import { mountSkills } from "@lifediary/skills";
// 提醒沉淀（2026-11-19 批4）：候选收集（reminder-distill）与建议快照 / 采纳（reminder-advice）。
// REMINDER_DISTILL_ENABLED=false 时两组路由各回 404（= 未启用）。
import { mountReminderCandidates } from "./reminder-distill.ts";
import { mountReminderAdvice } from "./reminder-advice.ts";
import { mountWeb } from "./web.ts";
import { mountWorkerShell } from "./worker-shell.ts";
import { RelayClient } from "./relay-client.ts";
import { RelayChannelHub, type RelayChannelDeps, type RelayHttpRequest } from "./relay-channels.ts";
import {
  relayEnabled,
  relaySettings,
  deviceMatrixEnabled,
  deviceAutoDispatchEnabled,
  companionHomeEnabled,
  relayMobileProxyEnabled,
  relayConfigPushEnabled,
  relayLinkUiEnabled,
  normalizeRelayHttpBase,
  type RelaySettings,
} from "./relay-config.ts";
import {
  clearRelayLink,
  issueRelayJoinCode,
  joinRelay,
  readRelayLink,
  relaySettingsFromLink,
  writeRelayLink,
  RelayLinkError,
} from "./relay-link.ts";
import { companionHomeController, type CompanionHomeController } from "./relay-home.ts";
import { mountRelayMobileProxy } from "./relay-mobile-proxy.ts";
import { createMatrixChannels, dispatchRemoteDelegation, listRemoteDelegations } from "./relay-matrix.ts";
import { RelayInvokeError } from "./relay-client.ts";
import { approvalStore } from "./approvals.ts";
import {
  chatModelRefFor,
  chatSessionModelEnabled,
  clampThinkingLevel,
  currentThinkingLevels,
  detectProviderModel,
  isFaux,
  modelCatalog,
  providerCatalog,
  readLlmConfig,
  removeProvider,
  runtimeModelInfo,
  runtimeThinking,
  saveProvider,
  scheduleThinkingProbe,
  setProviderSecret,
  setRuntimeModel,
  setRuntimeThinking,
  thinkingLevelsFor,
} from "@lifediary/llm";
import { injectProviderKeys } from "@lifediary/llm";
// 会话导出「接续文件」（2026-11-10 批 20 §一）：拼接是纯函数，正文只在响应体里出现。
import {
  buildHandoff,
  chatExportHandoffEnabled,
  HANDOFF_MEMORY_LIMIT,
  handoffFileName,
  parseHandoffLimit,
  type HandoffMemory,
} from "@lifediary/agent/chat-handoff.ts";
// 旧会话定点找回（2026-11-10 批 20 §四）：按消息下标取窗口，不改内核加 seq。
import {
  chatContextLookupEnabled,
  contextMessageOf,
  parseAroundIndex,
  parseContextRadius,
  sliceAroundIndex,
} from "@lifediary/agent/chat-context.ts";
// 旧会话「找旧事」只读搜索端点（2026-11-10 批 28 §二）：复用 recall_sessions 的检索核心。
import {
  findAroundIndex,
  parseSessionSearchQuery,
  searchSessionsPage,
  sessionSearchApiEnabled,
} from "@lifediary/agent/agent/session-search.ts";
import { chancellorWorkRoot, clarifyContractEnabled, clarifyContractFor, emitDelegation, watchDelegation } from "./delegation-delegation-kickoff.ts";
import { DelegationReceipts } from "./delegation-receipts.ts";
import { findTicket } from "./delegation-mount.ts";
import { restoreDelegationWakeQueue, wakeOnBgJobFinish, wakeOnDelegationReport } from "./delegation-wake.ts";
import { setApprovalLevelSource } from "./delegation-authority.ts";
import { workerSteerEnabled } from "./delegation-gates.ts";
import { executorLine } from "./executor-config.ts";
import { forwardWorkerMessageAction, projectHasInFlightTickets } from "./delegation-actions.ts";
import { buildTaskProfileSections } from "./pool/task-profile.ts";
import { poolToolCatalog } from "./pool/pool-tools.ts";
import { readWorkerPersona } from "./worker-persona.ts";
import { setAgentApprovalPort } from "@lifediary/agent/agent-approval-port.ts";
import { setAgentMemoryBankPort } from "@lifediary/agent/agent-memory-bank-port.ts";
import { setAgentSchedulerPort } from "@lifediary/agent/agent-scheduler-port.ts";
import { setAgentToolsPort } from "@lifediary/agent/agent-tools-port.ts";
import { activeBank, bankAsk, bankAskLight, bankCatalogCachedText, bankReadable, bankWritable, bankWrite, closeMemoryBankMcp, isExternalBankActive, startBankCatalogRefresh } from "./memory-bank.ts";
import { validTargetScope } from "./memory-consolidate.ts";
import { createTools } from "./tools.ts";
import { loadMcpTools } from "./mcp-tools.ts";
import { bgJobWakePayload, canceledResult, moveToBackground, replacedResult, timeoutSecondsFromResult } from "./bash-background.ts";
import { recordToolUse } from "./tool-usage.ts";
import { emitEvent } from "./event-log.ts";
import { appendTimelineRow, backfillTimeline, listTimelineByTurn } from "./storage-tables.ts";
import { ReminderTask } from "./reminder.ts";
import { makeReminderAdviceSaver } from "./reminder-advice.ts";
import { RoutineTask, routineSelfServiceEnabled } from "./routines.ts";
import { setAgentDelegationPort } from "@lifediary/agent/agent-delegation-port.ts";
import { listTaskChats } from "./task-chat-index.ts";
import {
	collectDeadLetters,
	recoverReportEnabled,
	reportRecoveredTickets,
	type DeadLetterChild,
} from "./recovery-report.ts";
import { recoverDelegations, type RecoveredTicket } from "@lifediary/chancellor";
// 恢复注记（2026-11-09 任务书 T3 §5）：只有进程内记账，无存储依赖。
import { markRecoverResume, recoverNoteEnabled } from "@lifediary/agent/agent/recover-note.ts";
// 注入审计（2026-11-10 批 26b §二）：只回元数据、不回正文的框架注入清单。
import { auditInjections, injectionAuditEnabled } from "@lifediary/agent/agent/injection.ts";
import { INJECTION_REGISTRY } from "@lifediary/agent/agent/injection-registry.ts";
// 错误分类（2026-11-10 批 32）：上游/模型错误 → 脱敏短句 + 稳定 code，给前端错误卡。
import { describeStreamError } from "@lifediary/llm";
import { Store } from "@lifediary/chancellor/store";
import { listManagers } from "@lifediary/chancellor/manager/registry";
// 执行器池（2026-11-22 方案 §5.3/§5.4）：池进程由宿主 supervisor 起，client 推给 chancellor。
// 依赖方向单向：chancellor 不 import 宿主，只收宿主注入的 PoolClient（同 workerPersona 先例）。
import { setPoolClient } from "@lifediary/chancellor/employee/pool";
import { setHostClient } from "@lifediary/chancellor/employee/host";
import { WorkerPoolSupervisor } from "./pool/supervisor.ts";
// host 运行时（2026-12-05 双运行时方案 §4）：同进程、独立 Harness，懒开——构造不建库。
import { HostWorkerSupervisor } from "./host-worker/host-worker.ts";
// 控制面窄桥（2026-11-22 M0）：取消 / 插话 / 上报答复按执行器分派，池走 supervisor。
import { setPoolControl } from "./worker-control.ts";
import { setHostControl } from "./worker-control.ts";
// 调度状态只读投影（2026-11-22 M2b，方案 §5.5）：票据队列 / 车道 / 池快照拼一份给任务中心。
// 闸门状态只向 chancellor 要（不在宿主重算容量），池状态只向 supervisor 要。
import { admissionSnapshot } from "@lifediary/chancellor/admission";
import { laneCooldown, laneSnapshot } from "@lifediary/chancellor/lane";
import { collectSchedulerStatus, schedulerEnabledFromEnv } from "./scheduler-status.ts";
// 本地库 schema 版本与迁移（2026-12-06 P0）：只建版本表、跑占位迁移，不碰其它 store 的库。
import { MigrationError, migrateLifediaryDb, openLifediaryDb } from "./db-migrate.ts";
// 本地表保留策略与删前归档（2026-12-06 P2）：启动后延迟一次 + 每 24h，定时器 unref。
import { startStorageRetention } from "./storage-retention.ts";
// 事件表（2026-12-06 P3）：旧 gate-blocks 一次性迁入 + 回放接口。
import { gateAuditPath } from "@lifediary/core/gate-audit";
import { backfillGateBlocks } from "./event-log.ts";
import { mountPairApi } from "./pair-api.ts";
import { mountAgentChatsApi, mountAgentChatsPinApi } from "./agent-chats-api.ts";
import { mountAgentPolicyApi, mountAgentModeModelApi, mountAgentModelApi } from "./agent-model-api.ts";
import { mountAgentChatMainApi, mountAgentChatEditApi, mountAgentChatBranchesApi, mountAgentChatReadApi } from "./agent-chat-api.ts";
import { mountAgentUsageApi, mountAgentMiscApi, mountAgentSearchApi, mountAgentSessionsSearchApi } from "./agent-misc-api.ts";
import { mountAgentReminderApi } from "./agent-reminder-api.ts";
import { mountRelayApi, bindRelayApp, initRelay, relayClientOf, homeControllerOf } from "./relay-lifecycle.ts";
import { startPairAdvertiser } from "./pair-advertiser.ts";
import { reportRecoveries, recordDeadLetters, restoreWakeQueue } from "./recovery-tasks.ts";
import { chatEventStoreOf } from "./chat-event-store.ts";
import { SERVER_VERSION } from "./server-version.ts";


export interface MountAllDeps {
  workerPool: WorkerPoolSupervisor;
}

/**
 * 集中区块的全部 mount（2026-12-07 D 批收口）。
 * 顺序逐字照搬原 index.ts 782-888，Hono 按注册顺序匹配，不重排。
 * mountOrchestrationApi / mountApprovalOrchApi 保持在 mountWeb 之前。
 */
export function mountAllRoutes(app: Hono, deps: MountAllDeps): void {
  const { workerPool } = deps;
// OpenAI 兼容端点：手机 App 已经在按这个协议说话，服务端适配比改客户端便宜
mountOpenAiCompat(app);

// 手机 worker 通道（2026-11-02）：poll / model / result，鉴权沿用上面的 /api/v1/* 中间件
mountPhoneWorker(app);

// 受限 shell（2026-11-02 第四个接口）：只放行虚拟屏需要的那几种 adb shell 形状
mountWorkerShell(app);

// 项目与工作区（2026-11-03 方案 §5.5）：派单前置。新建项目根目录只提交待确认请求，
// 用户在设置页确认后才建目录、登记。界面上线前用 HTTP 也能完成同一流程。
mountProjects(app);
// 默认工作区（2026-11-08 用户拍板）：首次使用不再要引导，没设过就静默落 <主目录>/lifediary。
// LIFEDIARY_DEFAULT_WORKSPACE=off 退回旧行为（不播种）；已设置过的一律不动。
seedDefaultWorkspace();

// 文件浏览入口（2026-11-06）：open-explorer + files 只读浏览。回滚开关
// EXPLORER_OPEN=false / FILE_BROWSE=false（方案：docs/设计方案/2026-11-06-文件浏览入口（桌面资源管理器与手机端）.md）。
mountFiles(app);

// 外观壁纸（2026-11-14）：只负责存图与回传，可见度/模糊在前端。
if (wallpaperEnabled()) mountAppearanceWallpaper(app);

// 任务中心只读接口（2026-11-03 方案 §5.9）：领域列表 + 单 ticket 明细。
mountDelegationApi(app);
// 调度状态只读（2026-11-22 调度层 M2b，方案 §5.5）：任务中心拿「排队 N」。
// 挂在 mountDelegationApi 之后 = 同一道 /api/v1/* 鉴权之内；只读、无副作用。
// 三份快照各自兜错（读不到只让该段为空 / null），观测接口不能把任务中心带成 500。
app.get("/api/v1/scheduler", (c) =>
  c.json(
    collectSchedulerStatus({
      enabled: schedulerEnabledFromEnv(),
      tickets: admissionSnapshot,
      lanes: () =>
        laneSnapshot().map((lane) => ({ ...lane, cooldownUntil: laneCooldown(lane.lane) })),
      pool: () => (workerPool.available() ? workerPool.snapshot() : null),
    }),
  ),
);

// 决策上报链（2026-11-19 批2）：上报卡动作（总管代答 / 升级给用户）+ 活跃上报列表。
// 挂 /api/v1/* 之下走同一道鉴权中间件（批1 教训：裸路径 = 无鉴权注入口）；
//（ESCALATION_CHAIN_ENABLED 回滚开关 2026-11-21 退役，上报路由恒挂。）
mountEscalationApi(app);
// 上报路由订阅（watchAllDelegationEvents）：注册 / 限流 / 唤醒总管。幂等，启动调一次。
initEscalationRouting();
// 工人回话订阅（2026-12-08 P2-A）：progress / report 只落 owner 会话与任务专线，不唤醒。
// 与上报订阅同一处初始化、同样幂等；question 仍走 escalation，终态 report 仍由 settle 唤醒。
initWorkerMessageRouting();

// 执行器设置（2026-11-16）：派活用哪个 CLI + 各 CLI 的模型/权限；落 .data/executor.json。
mountExecutorApi(app);
// 命名工人模板管理（2026-12-12）：模板就是 `.data/worker-profiles/*.md`，不建表。
mountWorkerProfilesApi(app);

// 执事管理（2026-11-05 批次B B2）：档案 CRUD + 手动跑一轮。开关关着一个路由都不挂（404 = 未启用）。
mountCompanions(app);

// 群组（2026-11-06 群组方案）：执事群聊 + 共享时间线 + 确定性调度。
// GROUPS_ENABLED / COMPANIONS_ENABLED 任一关着一个路由都不挂（404 = 未启用）。
mountGroups(app);

// 搜索配置：模型工具 web_search 与设置页搜索源共用这层（未配源时工具返回引导错误）。
mountSearch(app);

// 个人动态（推荐流，2026-12-17 E-2）：挂 /api/v1/* 鉴权之内；FEED_ENABLED=false 时
// handler 返回 404 feed_disabled（仍挂载以便运行期活读 env），不打开 feed.sqlite。
mountFeedApi(app);

// 审批答复（2026-11-04 批次二）：待批列表 + 幂等答复。开关关着时列表恒为空。
mountApprovalApi(app);
// 审批卡按 group 聚合（E 批 O3）：只读 GET，紧跟审批答复，不重排既有 mount。
mountApprovalOrchApi(app);
// 事件回放（2026-12-06 P3）：挂在 /api/v1/* 鉴权之内；只读、无副作用。
mountEventsApi(app);
// 可执行验收证据（2026-12-20 阶段 4.2）：挂在 /api/v1/* 鉴权之内；只读，开关关 404。
mountExecutionChecksApi(app);
// 自主动作审计（2026-12-20 阶段 4.5）：时间线回放 + NDJSON 导出；开关 AUDIT_TIMELINE 关时 404。
mountAuditApi(app);
// bash 后台任务管理面（2026-11-10 批 21 §二）：转后台之后要能看见、能收尾。
mountBgJobs(app);
// 高级开关（2026-11-09）：界面读写运行时开关（.data/agent-flags.json）。AGENT_FLAGS_UI=false 整组不挂。
mountFlags(app, {
  // 自动归档的开关/天数写成功后立刻开停调度器（hot 开关的运行中生效路径；
  // 没有这一步，运行中打开 ARCHIVE_AUTO_ENABLED 要等重启）
  onChange: (key) => {
    if (key === "ARCHIVE_AUTO_ENABLED" || key === "ARCHIVE_AUTO_DAYS") {
      autoArchiveScheduler().sync();
    }
  },
});
// 记忆管理（2026-11-06）：看 / 删 / 标过时。只读列表不碰 durable，删改直接落记忆库。
// 2026-11-16：enabled 改成活读函数——运行期关掉记忆总闸后 /memory/* 立即 404；
// 启动时关着、运行期再打开仍受 memoryEngine=null 限制（要重启才真正上架）。
mountMemoryApi(app, { enabled: () => memoryEngine !== null && flagEnabled("MEMORY_ENABLED") });
// 技能管理（2026-11-08 扫尾批 9-S）：目录解析 = AGENT_SKILLS_DIR → 用户目录 → 自加位置（2026-11-23）
// → `.agents/skills`（只读）→ 应用目录兜底。技能增删只影响下一个会话（D5 既有取舍），UI 文案已如实说明；
// 位置 / 文件变了就地重扫（refreshSkillStore），已开会话的索引仍按冻结快照。
mountSkills(app, { onChange: refreshSkillStore });

// 提醒沉淀（2026-11-19 批4）：候选收集（0 token）+ 建议快照 / 采纳。
// 挂 /api/v1/* 之下走同一道鉴权中间件；REMINDER_DISTILL_ENABLED=false 两组都 404。
// engine 活读（同 mountMemoryApi）：记忆总闸关着时 ②③ 段为空、采纳 400 memory_disabled。
mountReminderCandidates(app, {
  reader: () => getHarness(),
  engine: () => (flagEnabled("MEMORY_ENABLED") ? memoryEngine : null),
});
mountReminderAdvice(app, {
  engine: () => (flagEnabled("MEMORY_ENABLED") ? memoryEngine : null),
});

// 多智能体编排观察面板（E 批 O4）：挂在 mount 集中区块末尾、mountWeb 之前，
// 不重排既有 mount 顺序（Hono 按注册顺序匹配）。ORCHESTRATION_ENABLED=false 时返回空态。
mountOrchestrationApi(app);
// 自动拆解建议 4 端点（2026-12-20 阶段 2.7）：开关关时各回 404 split_suggest_disabled。
mountOrchestrationSuggestApi(app);
// 任务模板 6 端点（2026-12-20 阶段 2.6）：开关关时各回 404 task_templates_disabled。
mountTaskTemplateApi(app);
// 阶段 4.3 复盘与改进 7 端点（2026-12-20）：开关关时各回 404 retrospective_disabled。
mountRetrospectiveApi(app);
// 阶段 4.1 目标与里程碑（2026-12-20）：开关关时各回 404 milestones_disabled。
mountMilestonesApi(app);
// 阶段 2.3 可选验收人手动触发（2026-12-20）：挂在同一道 /api/v1/* 鉴权之内；开关关 404。
mountAcceptanceCheckApi(app);

// 界面（2026-11-03）：原来那张 M0 调试页换成了真界面，仍然是同源静态文件。
// 桌面壳和浏览器打开的都是这个 `/`。
mountWeb(app);
}
