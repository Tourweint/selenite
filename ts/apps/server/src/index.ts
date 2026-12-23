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
import { mountDurableDelete, setDurableDeletePurgePort } from "@lifediary/agent/agent/durable-delete.ts";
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
import { initEscalationRouting, mountEscalationApi } from "./escalation-api.ts";
import { activeEscalationOf } from "./escalation.ts";
// 执行器设置（2026-11-16 多 CLI 打手适配）：任务中心派活用哪个 CLI + 模型/权限。
import { mountExecutorApi } from "./executor-mount.ts";
// 内部质检（2026-11-16）：拆单/验收/目标核对用核心模型，不再借 Qoder CLI。
import { installInternalAsk } from "@lifediary/llm";
import { installWorkerPersonaDispatch } from "./worker-persona.ts";
import { installWorkerToolsDispatch, mountWorkerToolsRoutes, workerToolsPayload } from "./worker-tools.ts";
import { mountWorkerContextRoutes, workerContextDisabled } from "./worker-context.ts";
import { mountWorkerMcpRoutes } from "./worker-mcp-api.ts";
import { mountCompanions } from "./companion-api.ts";
import { mountGroups } from "@lifediary/agent/group-api.ts";
// 搜索配置（2026-11-07，2026-11-12 多供应商）：设置页配搜索源 + 连接测试。
import { mountSearch } from "./search-api.ts";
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
import { mountOrchestrationApi } from "./orchestration-api.ts";
// 提问超时（2026-12-02）：到点结算 ask_user pending 并向会话续跑一轮；审批超时不在此列。
import { installAskUserTimeoutHandler, startAskUserTimeoutWatcher } from "@lifediary/agent/ask-user-timeout.ts";
import { continueConversation } from "@lifediary/agent/agent/session-transcript.ts";
// bash 后台任务管理面（2026-11-10 批 21 §二）：列表 / 日志尾部 / kill。
// 开关沿用 AGENT_BASH_BG_TIMEOUT，关着时整组 404（与 COMPANIONS 同口径）。
import { mountBgJobs } from "./bg-jobs-api.ts";
import { mountMemoryApi } from "./memory-api.ts";
import { startMemoryNightlyScheduler } from "./memory-nightly.ts";
import { startRetrospectivePeriodicScheduler } from "./retrospectives-periodic.ts";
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
// 任务会话删除（2026-12-11 方案 B）：agent 侧闸门需要的票据生命周期端口。
import { installTaskChatDeletePort } from "./task-chat-delete-port.ts";
import { purgePromotionSuggestionsByMemoryIds } from "./promotion-store.ts";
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
import { recoverDelegations, runChancellor, type RecoveredTicket } from "@lifediary/chancellor";
import { installExecutionChecksPort } from "./execution-checks-port.ts";
import { sweepStaleChecksOnStartup } from "./execution-check-runner.ts";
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
import { mountAllRoutes } from "./mount-all.ts";
import { startDefaultFeedScheduler } from "./feed-scheduler.ts";

// Node 20.12+ 自带 .env 加载；文件不存在时静默跳过，不让本地启动被环境文件卡住。
try {
  (process as unknown as { loadEnvFile?: (path?: string) => void }).loadEnvFile?.();
} catch {
  /* no .env, that's fine */
}

// 本地库迁移（2026-12-06 P0）：紧挨 env 加载，在任何 store 初始化与 new Hono() 之前。
// 失败即拒绝启动——宁可起不来，也不要让半新半旧的库继续对外服务。
try {
  const lifediaryDb = openLifediaryDb();
  try {
    const migrated = migrateLifediaryDb(lifediaryDb);
    if (migrated.applied.length > 0) {
      console.log(`[db] 迁移执行：${migrated.applied.join(", ")}`);
    }
  } finally {
    lifediaryDb.close();
  }
} catch (error) {
  const line =
    error instanceof MigrationError
      ? `迁移 ${error.file} 失败`
      : error instanceof Error
        ? error.message
        : String(error);
  console.error(`${line}，拒绝启动；原始错误见下方日志`);
  console.error(error);
  process.exit(1);
}

// 旧闸门审计迁入 event_log（2026-12-06 P3）：文件存在才动，成功后改名 `.migrated.bak`；
// 条数核对失败只 warn + 保留旧文件——审计迁移不能挡住服务启动（与 schema 迁移 fail-closed 不同）。
try {
  const imported = backfillGateBlocks(gateAuditPath());
  if (imported > 0) console.log(`[event-log] gate-blocks 回填 ${imported} 条`);
} catch (error) {
  const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);
  console.warn(`[event-log] gate-blocks 回填失败（旧文件保留）: ${message}`);
}

// 2026-11-05 密钥直填：启动时把 .data/provider-keys.json 注入进程 env。
// 必须放在 loadEnvFile 之后、任何模型配置读取之前——手写 .env / 部署 env 的已有值优先。
injectProviderKeys();

// 界面高级开关（2026-11-09）：.data/agent-flags.json 里用户改过的开关覆盖 env。
// 必须放在路由挂载之前——挂载期的开关（执事/群组/技能管理）要吃到覆盖值。
loadFlagOverrides();

// 内部质检模型（2026-11-16）：恒走核心 PI（回滚开关 2026-11-21 退役）。
// 必须在任何派活之前注入，崩溃恢复的自动续跑也走同一份内部调用。
installInternalAsk();
console.log("[internal] 拆单：核心模型");

// worker 人设派活注入（2026-11-16 批2）：普通助手那份人设，本机池与外部 CLI 同吃。
// `WORKER_PERSONA_DISPATCH=false` 回滚到无身份的纯 TASK.md。
const workerPersonaDispatch = installWorkerPersonaDispatch();
console.log(
  `[worker-persona] 派活注入人设：${workerPersonaDispatch ? "开（TASK.md「你是谁」段）" : "关（WORKER_PERSONA_DISPATCH=false）"}`,
);

// worker 工具面（2026-11-17 批4）：普通助手页勾选的取消名单补集，池按 `run.tools` 下发。
// 外部 CLI 不吃这层（用自己的工具）；`WORKER_TOOLS_DISPATCH=false` 回滚全开。
const workerToolsDispatch = installWorkerToolsDispatch();
console.log(
  `[worker-tools] worker 工具面勾选：${workerToolsDispatch ? "开（池按 run.tools 下发）" : "关（WORKER_TOOLS_DISPATCH=false，全开）"}`,
);

// 执行器池（2026-11-22 执行器池方案 §5.3）：接线是**懒的**——构造 supervisor 不起进程，
// 只有真的派第一票时 `run()` 才 `start()` 拉起池进程。其它执行器完全不受影响。
// 入口不可用（典型：`node dist/index.js` 单文件产物里没有 `src/pool/pool-main.ts`）时**不注入**：
// 2026-11-23 native 退役后本机只剩池，这一态下单票会如实报“池执行器未接线”，
// 不再把单子派进第二套运行时。
const workerPool = new WorkerPoolSupervisor();
if (workerPool.available()) {
	setPoolClient(workerPool);
	// 控制面同源接线：取消走每票 AbortController（signal 经 supervisor.run 触发 /abort），
	// 插话 / 上报答复走 supervisor.say。与 PoolClient 一样只在可用时接。
	setPoolControl(workerPool);
	console.log("[worker-pool] 执行器池已接线（按需起进程；默认派活走 pool）");
} else {
	console.warn(
		"[worker-pool] 池入口不存在（dist 单文件产物不支持池）：本机派活不可用；要池请用源码态启动（node --import tsx src/index.ts）",
	);
}

// host 运行时（2026-12-05 双运行时方案 §4 / §六步 4）：同进程、独立 Harness。
// 构造不建库、不开 Harness——第一次真跑票才懒开；默认路径（WORKER_RUNTIME=pool）
// 完全不受影响，回滚就是那一行 env。四档开关见 flags.ts 的 workerRuntime()。
const workerHost = new HostWorkerSupervisor();
setHostClient(workerHost);
setHostControl(workerHost);
console.log(
	`[worker-host] 宿主内运行时已接线（懒开 Harness；槽数 ${workerHost.size}；只在 WORKER_RUNTIME=host / both 时使用）`,
);

// partners → agent 端口（B6b）：partners 域不直接 import agent 实现，启动早期在这里接线。
setPartnerAgentPort({
	chatStream,
	openOrCreateChat,
	stopChat,
	configureTaskChat,
	sayInConversation,
	sessionCwd,
	conversationIsBusy,
	memoryEngine,
	lifediaryExt: () => lifediaryExt,
});

// agent → delegation 端口（B7）：agent 域不直接 import delegation 实现，启动早期在这里接线。
setAgentDelegationPort({
	setApprovalLevelSource,
	workerSteerEnabled,
	clarifyContractEnabled,
	clarifyContractFor,
	readWorkerPersona,
	chancellorWorkRoot,
	executorLine,
	emitDelegation,
	watchDelegation,
	wakeOnDelegationReport,
	wakeOnBgJobFinish,
	hasActiveEscalation: (ticketId: string) => activeEscalationOf(ticketId) !== null,
	forwardWorkerMessageAction,
	projectHasInFlightTickets,
	buildTaskProfileSections,
	workerContextDisabled,
	poolToolCatalog,
	workerToolsPayload,
});

// 任务会话删除端口（2026-12-11 方案 B）：票据目录 / chancellor 索引 / 派单回执 /
// 专线缓存的收尾实现在 server，启动早期注入 agent 的删除闸门。
installTaskChatDeletePort();
// 永久删除真删（2026-12-21）：会话作用域记忆删完后清指向被删记忆 id 的晋升建议行。
setDurableDeletePurgePort({ purgePromotionRowsByMemoryIds: purgePromotionSuggestionsByMemoryIds });

// 其余三个 agent 端口（2026-12-06 拆包）：审批 / 记忆库 / 工具 / 调度实现都在 server，
// 启动早期统一注入。纯工具底座已搬 @lifediary/tools，不在这里。
setAgentApprovalPort({ approvalStore });
setAgentMemoryBankPort({
	isExternalBankActive,
	activeBank,
	bankAsk,
	bankAskLight,
	bankWritable,
	bankWrite,
	closeMemoryBankMcp,
	startBankCatalogRefresh,
	bankCatalogCachedText,
	bankReadable,
	validTargetScope,
});
installExecutionChecksPort();
setAgentToolsPort({
	createTools,
	loadMcpTools,
	bgJobWakePayload,
	canceledResult,
	moveToBackground,
	replacedResult,
	timeoutSecondsFromResult,
	recordToolUse,
	emitEvent,
	appendTimelineRow,
	listTimelineByTurn,
	backfillTimeline,
});
setAgentSchedulerPort({
	schedulerTasks: () => [ReminderTask, RoutineTask],
	reminderTask: () => ReminderTask,
	routineTask: () => RoutineTask,
	routineEngine,
	routineSelfServiceEnabled,
	makeReminderAdviceSaver,
});

const app = new Hono();
// 中继反代执行体（dispatchRelayHttp）用 app.request 走内部路由；绑定供 relay-lifecycle 使用。
bindRelayApp(app);

/** 服务端错误日志落点：桌面壳拉起进程时没有终端，文件是唯一能回看的地方。 */
const SERVER_ERROR_LOG = process.env.AGENT_ERROR_LOG?.trim() || ".data/server-errors.log";

/** 追加一行错误（尽力而为：写不进去只 warn，绝不能因为记日志再把请求搞挂）。 */
function appendServerError(line: string): void {
  try {
    mkdirSync(dirname(SERVER_ERROR_LOG), { recursive: true });
    appendFileSync(SERVER_ERROR_LOG, line);
  } catch (error) {
    console.warn(`[error] 写 ${SERVER_ERROR_LOG} 失败: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * 未捕获错误的统一出口（2026-11-07）。
 *
 * 两个理由：
 * 1. **看得见**：Hono 默认只 `console.error` 一行，而桌面壳是 `cmd.Start()` 起的、
 *    没有重定向 stdout/stderr，服务端日志根本没人收——"页面 500"于是变成无头案。
 *    这里把错误追加到 `.data/server-errors.log`（只记时间/方法/路径/错误与栈，
 *    不记请求体与对话内容），出问题时能直接查。
 * 2. **说得清**：500 空体让前端只能显示"读历史失败：500"。这里回一个 `internal_error`
 *    加一句稳定的说明，前端能把它当"服务端内部错误"处理，而不是当成历史丢了。
 *    错误细节（message/stack）只进服务端日志，不下发客户端——它可能带上游地址或路径。
 */
app.onError((error, c) => {
  const message = error instanceof Error ? error.message : String(error);
  const at = new Date().toISOString();
  const line = `${at} ${c.req.method} ${c.req.path} :: ${message}\n${
    error instanceof Error && error.stack ? `${error.stack}\n` : ""
  }`;
  console.error(`[error] ${c.req.method} ${c.req.path}: ${message}`);
  appendServerError(line);
  return c.json({ error: "internal_error", message: "服务端内部错误，详见服务端日志" }, 500);
});

// M0 只在本机/局域网跑，放开来源方便真机调试。
// 上公网前必须收紧成具体来源，否则等于把私人 Agent 敞开。
app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    // X-Conversation-Id 是兼容层的会话绑定头，X-Task 是任务通道的任务名（原生客户端不发预检，但浏览器/WebView 会）
    allowHeaders: ["Content-Type", "Authorization", "X-Conversation-Id", "X-Task", "Accept"],
  }),
);

// 鉴权只作用于 API；调试页是静态 UI，真正的数据都要过 /api/v1
//
// 凭据两档（2026-10-29 配对）：共享令牌 `AGENT_TOKEN`（命令行/调试）+ 扫码换来的设备凭据。
// **配对的两个端点必须免鉴权**——手机在配对之前手里还没有任何凭据。
const pairing = new PairingStore();
// 同 WiFi 一键批准（2026-11-28 P1）：最新一条 pending claim，内存态、120 秒 TTL、不落盘。
const pairingClaims = new PendingClaimStore();

/**
 * 「未配对的外部连接」登记（2026-11-14 连接方式两分）：共享令牌从非本机地址进来的请求。
 *
 * 为什么需要它：手机里如果直接填了 `AGENT_TOKEN`（而不是扫码换设备凭据），它既不在本地配对
 * 名册、也不在中继名册，设置页上就是空白——用户的原话是"我平板在调试，但它还是看不到连接"。
 * 这里只在内存里留**最近 10 分钟、最多 8 个来源类别**，只记地址类别与时间，不记 IP 明文、
 * 不落盘（重启即清空，它本来就是"刚刚有人在用"的临时事实）。
 */
interface ForeignPeer {
  address: string;
  transport: "local" | "usb" | "direct";
  firstAt: number;
  lastAt: number;
  path: string;
}
const foreignPeers = new Map<string, ForeignPeer>();
const FOREIGN_PEER_TTL_MS = 10 * 60_000;
const FOREIGN_PEER_MAX = 8;

function noteForeignPeer(info: { transport: "local" | "usb" | "direct"; path: string; address: string | null }): void {
  const now = Date.now();
  for (const [key, peer] of foreignPeers) {
    if (now - peer.lastAt > FOREIGN_PEER_TTL_MS) foreignPeers.delete(key);
  }
  const address = info.address ?? "unknown";
  const existing = foreignPeers.get(address);
  foreignPeers.set(address, {
    address,
    transport: info.transport,
    firstAt: existing?.firstAt ?? now,
    lastAt: now,
    path: info.path,
  });
  // 上限兜底：只留最近活跃的几条，别让扫描器把内存当记事本
  if (foreignPeers.size > FOREIGN_PEER_MAX) {
    const oldest = [...foreignPeers.values()].sort((a, b) => a.lastAt - b.lastAt)[0];
    if (oldest) foreignPeers.delete(oldest.address);
  }
}

/**
 * 「此刻谁在跟这台机器说话」（2026-11-14 三次打磨）。
 *
 * 名册只回答"曾经配对过谁"，不回答"现在谁在用"——平板正连着、但凭据已撤销（或名册里根本没它），
 * 页面就一片空白，用户看到的是"平板明明在线，列表里没有它"。这里按**设备身份**记一笔：
 * 认出令牌属于哪台设备（哪怕已撤销）就用它的 id 当 key；主令牌从外部进来、或不认识这枚令牌，
 * 就用方式 + 地址类别当 key。5 分钟过期，最多 8 条，不存 IP 明文。
 */
interface LivePeer {
  key: string;
  id: string | null;
  name: string | null;
  kind: "device" | "main" | "unknown";
  revoked: boolean;
  transport: "local" | "usb" | "direct";
  path: string;
  /**
   * 这枚凭据的 sha256（2026-11-14 五次打磨）：认领要靠它把"此刻正连着的陌生令牌"
   * 登记成一台设备。只存哈希、不存明文，也不下发给页面（页面只拿前 8 位当短号）。
   */
  tokenHash: string | null;
  firstAt: number;
  lastAt: number;
}
const livePeers = new Map<string, LivePeer>();
/** 拒绝日志的节流表：同一枚凭据每分钟只留一行，避免扫描器把日志刷爆 */
const authFailLoggedAt = new Map<string, number>();
const LIVE_PEER_TTL_MS = 5 * 60_000;
const LIVE_PEER_MAX = 8;

function noteLivePeer(info: {
  id: string | null;
  name: string | null;
  kind: "device" | "main" | "unknown";
  revoked: boolean;
  transport: "local" | "usb" | "direct";
  path: string;
  tokenHash?: string | null;
}): void {
  const now = Date.now();
  for (const [key, peer] of livePeers) {
    if (now - peer.lastAt > LIVE_PEER_TTL_MS) livePeers.delete(key);
  }
  const key = info.id ? `device:${info.id}` : `anon:${info.kind}:${info.transport}`;
  const existing = livePeers.get(key);
  livePeers.set(key, {
    key,
    id: info.id,
    name: info.name,
    kind: info.kind,
    revoked: info.revoked,
    transport: info.transport,
    path: info.path,
    tokenHash: info.tokenHash ?? null,
    firstAt: existing?.firstAt ?? now,
    lastAt: now,
  });
  if (livePeers.size > LIVE_PEER_MAX) {
    const oldest = [...livePeers.values()].sort((a, b) => a.lastAt - b.lastAt)[0];
    if (oldest) livePeers.delete(oldest.key);
  }
}

const auth = createAuthMiddleware(process.env.AGENT_TOKEN?.trim() || null, {
  verifyDeviceToken: (token) => pairing.verifyDeviceToken(token),
  // 第二次调用带上方式：只补记录，鉴权结论已经由上面那次给出（令牌哈希比对是纯计算，够便宜）
  onDeviceSeen: (token, transport) => {
    pairing.verifyDeviceToken(token, Date.now(), transport);
    const who = pairing.identifyDeviceToken(token);
    if (who) {
      noteLivePeer({
        id: who.id,
        name: who.name,
        kind: "device",
        revoked: false,
        transport,
        path: "",
        tokenHash: hashToken(token),
      });
    }
  },
  onForeignPeer: (info) => {
    noteForeignPeer(info);
    noteLivePeer({ id: null, name: null, kind: "main", revoked: false, transport: info.transport, path: info.path });
  },
  // 凭据没过也记一笔（2026-11-14 三次打磨）：平板拿着已撤销的令牌来敲门时，
  // 不加这条页面就什么都看不见，用户只能看到"平板明明在线，列表里没有它"。
  onAuthFail: (info) => {
    // 没带任何凭据的请求不记（2026-11-15）：页面自己那次不带 Authorization 的请求也会走到这里，
    // 记下来就在列表里多一台「3 分钟前回话的未知凭据」——凭空长出来的幽灵设备，用户想认领也无从认领。
    if (!info.token) return;
    const who = info.token ? pairing.identifyDeviceToken(info.token) : null;
    noteLivePeer({
      id: who?.id ?? null,
      name: who?.name ?? null,
      kind: who ? "device" : "unknown",
      revoked: Boolean(who?.revoked),
      transport: info.transport,
      path: info.path,
      // 没认出来的凭据也留哈希：页面上的「认领」要凭它把这枚令牌登记进来。
      tokenHash: info.token ? hashToken(info.token) : null,
    });
    // 落一笔"这枚没登记的凭据来过"（五次打磨）：活口表 5 分钟就忘，可平板的 App 未必一直在问——
    // 只靠活口，用户过几分钟再看又是空白。认不出的才记，已撤销的不算（它在名册里有名有姓）。
    if (!who && info.token && pairAdoptEnabled()) {
      pairing.noteUnclaimed(hashToken(info.token), info.transport);
    }
    // 留一条可追溯的日志（同一枚凭据每 60 秒最多一行）：用户再问"平板明明在线"时，
    // 这里能直接回答"它到底有没有打到这台机器"。不写 IP、不写令牌。
    const logKey = who ? `device:${who.id}` : `unknown:${info.transport}`;
    const nowMs = Date.now();
    if (nowMs - (authFailLoggedAt.get(logKey) ?? 0) > 60_000) {
      authFailLoggedAt.set(logKey, nowMs);
      console.warn(
        `[auth] 拒绝${who ? `设备「${who.name}」` : "未知凭据"}（${who?.revoked ? "已撤销" : "无匹配记录"}） transport=${info.transport} path=${info.path}`,
      );
    }
  },
});


// 压缩摘要归档库（2026-12-04 P0）：store 建得起来就注入给 harness 装配；建不起来
//（坏路径 / 无权限）只 warn 一次，整块不启用——归档是旁路，绝不挡服务启动。
// 开关 `COMPACTION_ARCHIVE_ENABLED=false` 只停写入（库与已有归档保留），热生效。
let compactionArchiveStore: CompactionArchiveStore | null = null;
try {
  compactionArchiveStore = new CompactionArchiveStore();
  setCompactionArchiveStore(compactionArchiveStore);
} catch {
  console.warn("[archive] 压缩摘要归档库打不开，本次运行不归档（主对话不受影响）");
}
if (compactionArchiveStore) {
  console.log(
    `[archive] 压缩摘要归档：${flagEnabled("COMPACTION_ARCHIVE_ENABLED") ? "开" : "关（只读已有归档）"}`,
  );
  process.once("exit", () => {
    // 同步：flush 未落库的压缩摘要 + 关库。进程被强杀时走不到这里，靠回填兜底。
    closeCompactionArchiveStore();
  });
}
const PAIR_OPEN_PATHS = new Set([
  "/api/v1/pair/info",
  "/api/v1/pair/redeem",
  // 两段式 confirm 必须免鉴权：手机此刻还没有任何凭据（与单段 redeem 同口径）。
  // begin 是电脑端调用（要鉴权），故意不在此列。
  "/api/v1/pairing/confirm",
  // 同 WiFi 一键批准（2026-11-28 P1）：手机此刻还没有任何凭据，所以发起（POST /claim）免鉴权。
  // 列表（GET /claim）与 approve 是电脑浮层调的，故意不在此列（仍走鉴权）。
  "/api/v1/pair/claim",
]);
// 手机轮询的 `/pair/claim/<id>` 是动态段，Set 精确匹配够不着：只放行 GET，
// POST /pair/claim/approve（电脑端批准）仍走鉴权——"只有 phone 会调的两个"才免。
const PAIR_OPEN_CLAIM_PREFIX = "/api/v1/pair/claim/";
app.use("/api/v1/*", async (c, next) => {
  if (PAIR_OPEN_PATHS.has(c.req.path)) return next();
  if (c.req.method === "GET" && c.req.path.startsWith(PAIR_OPEN_CLAIM_PREFIX)) return next();
  return auth(c, next);
});

// redeem 限流：每 IP 每分钟 10 次（防有人对着 6 位码暴力枚举）
const redeemHits = new Map<string, { count: number; resetAt: number }>();
const REDEEM_PER_MINUTE = 10;
function redeemRateLimited(ip: string, now = Date.now()): boolean {
  const hit = redeemHits.get(ip);
  if (!hit || hit.resetAt <= now) {
    redeemHits.set(ip, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  hit.count += 1;
  return hit.count > REDEEM_PER_MINUTE;
}

// 集中 mount 区块已收口到 mount-all.ts（顺序逐字保留）
mountAllRoutes(app, { workerPool });
// 个人动态可选定时刷新（FEED_REFRESH_INTERVAL_MINUTES 默认 0 = 不注册；FEED_ENABLED=false 也不注册）
startDefaultFeedScheduler();


function currentPort(): number {
  return Number(process.env.PORT ?? 39847);
}


// 路由已外移：见对应 *-api.ts
mountPairApi(app, { pairing, pairingClaims, foreignPeers, livePeers, LIVE_PEER_TTL_MS, redeemRateLimited });

// 2026-12-07 修复 D 批拆分遗漏：会话索引（侧栏/手机历史列表）、check、archived/restore、pin/unpin。
// 原位置在 pair 路由之后、mountDurableDelete 之前（84f5c38 拆分时只搬了函数、漏了这两行调用）。
mountAgentChatsApi(app);
mountAgentChatsPinApi(app);






// ── 同一 WiFi 一键批准（2026-11-28 P1：全路径无感配对方案 §三，契约 §5）──────────




// ── 两段式配对（2026-11-10 批 28 §一）──────────────────────────────







/**
 * 归档一条会话：主入口（`/hide` 保留为兼容别名，同一 handler）。
 * 2026-11-13 对齐 ZCode 批A：**运行中禁止归档**（busy → 400 带说明），
 * 判定与拒绝语义都在 `archiveChatGuarded`（session.ts），这里只做参数与响应映射。
 */
const archiveChatHandler = async (c: Context) => {
  const conversationId = c.req.param("conversationId");
  if (!conversationId) return c.json({ error: "bad_request" }, 400);
  const result = await archiveChatGuarded(conversationId);
  if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
  return c.json({ ok: true });
};


mountDurableDelete(app);


// 路由已外移：见对应 *-api.ts
mountAgentPolicyApi(app);





// 路由已外移：见对应 *-api.ts
mountAgentModeModelApi(app);






// 路由已外移：见对应 *-api.ts
mountAgentModelApi(app);







// 路由已外移：见对应 *-api.ts
mountAgentChatMainApi(app);

// 一轮真正收尾的统一动作在 `agent/settled.ts`（2026-11-08 批 10-A 下沉）：
// 普通轮 / 编辑重发 / 审批续跑共用；观察层在本文件启动处注入（见 setTurnSettledObserver）。


// 路由已外移：见对应 *-api.ts
mountAgentChatEditApi(app);




// 路由已外移：见对应 *-api.ts
mountAgentChatBranchesApi(app);


// 路由已外移：见对应 *-api.ts
mountAgentChatReadApi(app);











// 路由已外移：见对应 *-api.ts
mountAgentUsageApi(app);


mountToolPoolRoutes(app, {
  catalog: () => modelToolCatalog(),
  summaryOf: toolSummaryOf,
});

// 本地 MCP（2026-11-30 方案）：配置 + 当前进程状态。工具本身在 openHarness 里挂
//（注册期属性，改配置需重启）；端点只负责"看 / 改 / 测"。
mountMcpRoutes(app, { applied: appliedMcpServers, states: mcpServerStates });

// 工具超时策略（2026-11-24 M0–M2，方案 2026-11-24-工具异常处理与超时转后台 §3.5）：
// 总开关 TOOL_TIMEOUT_POLICY 关 → 两个端点 404；开关是 hot 的，handler 现读。
// 旧记忆库两档（memory-bank.json timeouts）作为 legacy 层只读不改，新界面只写 tool-policy.json。
mountToolPolicyRoutes(app);


// 路由已外移：见对应 *-api.ts
mountAgentMiscApi(app);








// Worker 人设 GET/PUT（2026-11-16）：鉴权沿用 /api/v1/* 中间件，不另写。
mountWorkerPersonaRoutes(app);

// 关于我 GET/PUT（2026-11-19）：全局一份 + 每 Agent 读取开关；鉴权同上。
mountUserProfileRoutes(app);

// 本机 worker 工具面 GET/PUT（2026-11-17 批4）：普通助手页勾选，池按 run.tools 下发。
mountWorkerToolsRoutes(app);

// 派活工人注入九段 GET/PUT（2026-12-17）：池 / 宿主内各一份段覆盖；鉴权同上。
mountWorkerContextRoutes(app);

// 工人 MCP 宿主代理内部 API（2026-12-22 方案 A）：列定义 + 按最终名调用；鉴权同上。
mountWorkerMcpRoutes(app);

// 2026-12-07 修复 D 批拆分遗漏：内容级跨会话搜索（原位置在 worker 工具面之后）。
mountAgentSearchApi(app);

// 路由已外移：见对应 *-api.ts
mountAgentSessionsSearchApi(app);

// 2026-12-07 修复 D 批拆分遗漏：提醒的列表/新建/改/立即跑/运行记录/删除。
mountAgentReminderApi(app);













// 中继启动选择（.env / 页面接入 / 身份独占）已外移：见 relay-lifecycle.ts
initRelay();

// 中继的手机代理面（2026-11-05 手机端对接）：名册/远端单/跨机派活/执事归属，
// 走 /api/v1 既有鉴权；手机零新协议（见 relay-mobile-proxy.ts 头注）
mountRelayMobileProxy(app, {
  relayClient: relayClientOf,
  home: homeControllerOf,
  listChats,
});

// 中继状态（只暴露连接面，不暴露令牌与地址里的凭据）

// 路由已外移：见对应 *-api.ts
mountRelayApi(app);





/** 断开并清掉本机保存的接入信息；`.env` 来源的拒绝（改 `.env` 才是那条路）。 */

// ── 设备矩阵派活（2026-11-05 阶段二）────────────────────────────
// HTTP 入口给探针/界面用，与 delegate 工具的 targetDevice 分支同一条
// dispatchRemoteDelegation。DEVICE_MATRIX_ENABLED=off 时端点 404。


// ── 执事认主机（2026-11-05 阶段三底座；档案/记忆归批次B）──────────



// 立即与中继路由表对齐降级位（平时周期 60s；界面/探针用）


const port = Number(process.env.PORT ?? 39847);


// 定时任务到点投递（2026-11-17 定时主动轮）：
// - 默认：installScheduledRunHandler 注入"到点跑一轮模型 + 触发消息隐藏"的实现；
// - 回滚（SCHEDULED_TASK_MODEL_RUN=false）：下面这个旧 deliverer 写一条写死的 assistant 消息。
// 两路都用注册回调，避免 reminder.ts ↔ lifecycle.ts / agent 循环 import。
installScheduledRunHandler();
setReminderDeliverer(async (conversationId, text) => {
  await sayInConversation(conversationId, text);
});

serve({ fetch: app.fetch, port }, (info) => {
  // mDNS 广告（2026-11-28 P1）：监听成功后才广播，手机才扫得到这台电脑。
  // 开关 `LIFEDIARY_WIFI_TAP_PAIR=false` 时不广播（与四端点同进同退）；失败只 warn，不挡服务。
  // 服务关停时 unpublish：跟着现有 process exit 钩子走（本进程没有 gracefulShutdown）。
  const stopPairAdvertiser = wifiTapPairEnabled() ? startPairAdvertiser(info.port) : undefined;
  if (stopPairAdvertiser) process.once("exit", stopPairAdvertiser);
  // 常驻保码（2026-11-28 P0 增强）：每 30s 一轮给插着线的手机确保一枚可用码，手机清空令牌后
  // 不必插拔、也不必进浮层点按钮就能重连。开关 `LIFEDIARY_USB_AUTO_PAIRING=false` 时不启动（返回 undefined）。
  // 必须复用同一份 pairing 实例：另起一个 store 会各持一份内存副本，一边发的码另一边兑不出来。
  const stopUsbProvisionLoop = startUsbProvisionLoop(pairing, info.port);
  if (stopUsbProvisionLoop) process.once("exit", stopUsbProvisionLoop);
  const mode = readLlmConfig() ? "真实上游" : "mock（未配置 LLM_API_KEY）";
  // 批次D D1：首次启动播种总管（固定 id "chief"，SOUL.md = 旧 PERSONA 原文，幂等）。
  // CHIEF_PARTNER=false / 执事能力关闭时内部旁路；播种失败只 warn，主对话回落 PERSONA。
  seedChiefPartner();
  // 2026-11-04：派单崩溃恢复。只结算上一进程留下的 inflight 单：
  // 没跨合并点的自动续一次，跨过的转「待你处理」。只记计数，不记内容。
  // 批次四（A3b）：逐单收结果，结算完把终态单写回原对话（一行状态，不是结果正文）。
  const recovered: RecoveredTicket[] = [];
  void recoverDelegations(chancellorWorkRoot(), {
    log: (line) => console.log(line),
    onTicket: (entry) => {
      recovered.push(entry);
    },
  })
    .then(async (summary) => {
      if (summary.scanned > 0) {
        console.log(
          `[恢复] 扫描 ${summary.scanned}：仍在跑 ${summary.stillRunning}，已终态 ${summary.finished}，自动续跑 ${summary.resumed}，转待你处理 ${summary.needsYou}，未知 ${summary.unknown}`,
        );
      }
      await reportRecoveries(recovered);
      await recordDeadLetters(recovered);
    })
    .catch((error: unknown) => {
      console.warn(
        `[恢复] 启动恢复失败（不影响服务）: ${error instanceof Error ? error.message : error}`,
      );
    });
  // 唤醒队列恢复（2026-11-15 送达兜底 §C）：读回上一次进程没送完的唤醒队列并重排。
  restoreWakeQueue();
  // 提问超时（2026-12-02）：扫描器到点结算 ask_user pending，并用会话续跑把
  //「用户没有回应，你自己往下做」交回模型。定时器 unref，不挡探针 / 测试退出。
  installAskUserTimeoutHandler((conversationId, text) =>
    continueConversation(conversationId, text),
  );
  startAskUserTimeoutWatcher();
  // 目标模式（2026-11-25）：把轮末结算接进 runPartnerTurn。开关关着时 sink 第一行就返回。
  installGoalMode();
  // 阶段 4.2：启动清扫未收口的验证（running → abandoned，不自动重放）并复审父票汇总。
  void sweepStaleChecksOnStartup({
    run: (request, options) =>
      runChancellor({ ...request, workRoot: chancellorWorkRoot() }, options).then((r) => ({
        ticketId: r.ticketId,
        status: r.status,
        line: r.line,
      })),
    workRoot: chancellorWorkRoot(),
    log: (line) => console.warn(line),
  }).catch((error: unknown) => {
    console.warn(
      `[exec-checks] 启动清扫失败（不影响启动）: ${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`,
    );
  });
  // 例行任务引擎（2026-11-05 批次B B3）：接全局事件口 + 结算遗留 running。
  // phase/tool 的全局口在 agent.ts，这里喂给引擎；delegation 口引擎自己订。
  if (COMPANIONS_ENABLED) {
    routineEngine().subscribe();
    watchAllEvents((event) => routineEngine().onAgentEvent(event));
  }
  // 自动归档调度器（2026-11-13 批A）：ARCHIVE_AUTO_ENABLED=false/0/off 时不开定时器，零开销（2026-11-15 起默认开）
  autoArchiveScheduler().sync();
  // 本地表保留（2026-12-06 P2）：turn_timeline 留 30 天，删前先导出 `.data/archive/*.jsonl`。
  // 延迟一次 + 每 24h；STORAGE_RETENTION=off 关闭；失败只 warn，不挡服务。
  startStorageRetention();
  // 每晚记忆整理（2026-11-14）：每天 03:30 对我 + 各在职执事各跑一次"整理建议"。
  // 只出建议、不应用；MEMORY_NIGHTLY_REVIEW=false 时不挂定时器。
  startMemoryNightlyScheduler();
  // 阶段 4.3 周期复盘（2026-12-20）：每天 04:10 检查（RETROSPECTIVE_PERIODIC_AT），默认 7 天窗口，
  // 无完成工作只推进游标；RETROSPECTIVE_ENABLED=false 时整体 no-op。
  startRetrospectivePeriodicScheduler();
  // chat-meta 自愈（2026-11-13）：清库会在归档/置顶/改名单里留孤儿 id，
  // 归档页会显示"N 条"却取不出东西。启动时清一次，列归档清单时还会再兜一次。
  void pruneChatMetaOrphans().catch((error: unknown) => {
    console.warn(
      `[chats] 启动自愈 chat-meta 失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  const authLabel = process.env.AGENT_TOKEN?.trim()
    ? "共享令牌 + 配对设备凭据"
    : "未配 AGENT_TOKEN —— 仅本机 / 已配对设备可访问";
  console.log(`lifediary-ts server → http://127.0.0.1:${info.port}`);
  console.log(`  调试页: http://127.0.0.1:${info.port}/`);
  console.log(`  配对  : http://127.0.0.1:${info.port}/pair   ← 手机扫这一屏`);
  console.log(`  模式  : ${mode}`);
  console.log(`  鉴权  : ${authLabel}`);
});

export { app };






