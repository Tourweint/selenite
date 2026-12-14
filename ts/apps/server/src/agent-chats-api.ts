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
import {
  assembleUserContent,
  attachmentsEnabled,
  editResendEnabled,
  fileAttachmentsEnabled,
} from "@lifediary/core";
// 浏览器上传的附件落盘（2026-11-13 附件走路径）：壳里走原生选择器，这里只服务浏览器。
import { saveUploadedAttachment } from "@lifediary/core";
import { createAuthMiddleware, isLoopback } from "@lifediary/core";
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
import { stallWatchdog } from "@lifediary/core";
import { mountOpenAiCompat } from "./openai-compat.ts";
import {
  PairingStore,
  PendingClaimStore,
  buildPairUrl,
  hardwareHashForRequest,
  hashToken,
  issuePairCode,
  normalizeClaimField,
  pairAdoptEnabled,
  pairTwoStepEnabled,
  provisionUsbDevices,
  resolvePairBase,
  startUsbProvisionLoop,
  usbAutoPairingEnabled,
  wifiTapPairEnabled,
} from "@lifediary/core";
import { pairPage } from "./pair-page.ts";
import { mountPhoneWorker } from "./phone-worker.ts";
import { mountProjects, projectsStore, resolveChatDir, seedDefaultWorkspace, type ChatDirPick } from "@lifediary/agent/projects.ts";
import {
  chatProjectLabelEnabled,
  flagCascadeEnabled,
  flagEnabled,
  flagsUiEnabled,
  loadFlagOverrides,
  mountFlags,
} from "@lifediary/core";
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
  TASK_CONVERSATION_PREFIX,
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
import { mountAppearanceWallpaper, wallpaperEnabled } from "@lifediary/core";
import { mountDelegationApi } from "./delegation-api.ts";
import { initEscalationRouting, mountEscalationApi } from "./escalation-api.ts";
// 执行器设置（2026-11-16 多 CLI 打手适配）：任务中心派活用哪个 CLI + 模型/权限。
import { mountExecutorApi } from "./executor-mount.ts";
// 内部质检（2026-11-16）：拆单/验收/目标核对用核心模型，不再借 Qoder CLI。
import { installInternalAsk } from "@lifediary/llm";
import { installWorkerPersonaDispatch } from "./worker-persona.ts";
import { installWorkerToolsDispatch, mountWorkerToolsRoutes, workerToolsPayload } from "./worker-tools.ts";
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
import { mirrorTaskNotice, taskConversationMirror } from "./task-conversation.ts";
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
import { listTaskChatDetails, taskChatEntryOf } from "./task-chat-index.ts";
import { agentDirectoryV2Enabled, buildAgentDirectoryChats } from "./agent-directory.ts";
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
import { gateAuditPath } from "@lifediary/core";
import { backfillGateBlocks } from "./event-log.ts";

/**
 * 请求里 `task-<票号>` 的票是否还在盘上（2026-12-12 P0）。
 *
 * `/chats/check` 不能只按 `task-` 前缀判死：任务会话已并进 `/agent/chats` 的 `chats`，
 * 无脑回收会让手机删掉有效任务行。这里用票据事实源 `runs/<票号>/ticket.json` 判定；
 * 读盘异常按“还在”保守处理——宁可少回收。
 */
function existingTaskIdsOf(ids: readonly string[]): ReadonlySet<string> {
  const ticketIds = [
    ...new Set(
      ids
        .filter((id) => id.startsWith(TASK_CONVERSATION_PREFIX))
        .map((id) => id.slice(TASK_CONVERSATION_PREFIX.length))
        .filter(Boolean),
    ),
  ];
  if (ticketIds.length === 0) return new Set();
  let workRoot: string;
  try {
    workRoot = chancellorWorkRoot();
  } catch {
    return new Set(ticketIds);
  }
  const existing = new Set<string>();
  for (const ticketId of ticketIds) {
    try {
      if (findTicket(workRoot, ticketId)) existing.add(ticketId);
    } catch {
      existing.add(ticketId);
    }
  }
  return existing;
}

const archiveChatHandler = async (c: Context) => {
  const conversationId = c.req.param("conversationId");
  if (!conversationId) return c.json({ error: "bad_request" }, 400);
  const result = await archiveChatGuarded(conversationId);
  if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
  return c.json({ ok: true });
};

/**
 * `tasks` 键回滚开关（2026-12-12 P0b 退役）。
 *
 * `chats[]` 已是唯一列表数据源（任务会话带 `execution`），响应默认不再带 `tasks`。
 * 只有显式 `true` / `1` / `on` 才照旧下发，给旧前端 / 联调旧形状留一口；
 * 与 `AGENT_DIRECTORY_V2=false` 同时开才是完整的 P0 前形状回滚。
 */
export function agentChatsTasksKeyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.AGENT_CHATS_TASKS_KEY?.trim().toLowerCase();
	return raw === "true" || raw === "1" || raw === "on";
}

export function mountAgentChatsApi(app: Hono): void {
/** 会话索引（只元数据，供手机重装后重建历史列表） */
app.get("/api/v1/agent/chats", async (c) => {
  const limit = Number(c.req.query("limit") ?? 50);
  const safeLimit = Number.isFinite(limit) ? limit : 50;
  const [chats, taskChats] = await Promise.all([
    listChats(safeLimit),
    listTaskChatDetails(safeLimit),
  ]);
  // 2026-11-12 归档模块：`removed` → `archived`（计数）。手机端只读 `chats`，改名不断手机。
  // 2026-11-15 侧栏按创建者分组：曾增量下发 `tasks` 键带任务专线会话。
  // 2026-12-12 P0b：`tasks` 键退役，`chats[]` 是唯一列表数据源（任务行带 execution）；
  // 仅 AGENT_CHATS_TASKS_KEY=true/1/on 时照旧下发（回滚）。AGENT_DIRECTORY_V2=false
  // 只回滚 chats 过滤，旧形状需两个开关同时打开。
  const directoryChats = agentDirectoryV2Enabled()
    ? buildAgentDirectoryChats(chats, taskChats, safeLimit)
    : chats.map((chat) => ({ ...chat, execution: null }));
  const body: Record<string, unknown> = {
    chats: directoryChats,
    archived: chatMetaSummary().archived,
  };
  if (agentChatsTasksKeyEnabled()) body.tasks = taskChats.map(taskChatEntryOf);
  return c.json(body);
});

/**
 * 会话存活核对（2026-11-17，手机同步回收）。
 *
 * 手机把本地绑定过的 conversationId 发来，只回「已经不在电脑上」的那些（删了 / 归档了 /
 * 任务专线）。手机据此软删本地映射行——电脑上删掉的对话，手机上不再留着。
 *
 * 只查 durable 的会话表与 chat-meta 归档表，**不读正文**（对比 `GET /agent/chats`
 * 逐会话读 context 的已知代价），可以跟着列表刷新同频调用。
 * 请求非法 / 空 → `{missing: []}`（宁可少回收，不可误删）。
 *
 * 2026-12-12 P0：`task-` 前缀不再一律判 missing。只有「会话表没有 + 归档没有 +
 * 票也不存在」才算 missing；票存在性在服务端用 `findTicket` 判定后注入。
 */
app.post("/api/v1/agent/chats/check", async (c) => {
	const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
	const ids = Array.isArray(body?.ids)
		? [
				...new Set(
					body.ids.filter(
						(id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200,
					),
				),
			].slice(0, 500)
		: [];
	return c.json({
		missing: await missingChats(ids, { existingTaskIds: existingTaskIdsOf(ids) }),
	});
});

/**
 * 归档会话清单（2026-11-12 归档模块 §3）。
 *
 * 按 chat-meta 的归档 id 反查，不受活跃清单 limit 截断；`limit` 只截最终结果
 * （非法值回落 200）。`total` 是归档总数（chat-meta 口径），可能大于本页条数。
 */
app.get("/api/v1/agent/chats/archived", async (c) => {
  const raw = Number(c.req.query("limit") ?? 200);
  const limit = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 200;
  const chats = await listArchivedChats(limit);
  return c.json({ chats, total: chatMetaSummary().archived });
});

/**
 * 会话改名 / 归档（2026-11-03；2026-11-12 改名「归档」）。
 *
 * durable 没有标题和删除的概念，所以这两件事只写我们自己的 `chat-meta.json`：
 * 改名不影响内核；「归档」只是不在活跃列表里出现，会话与记忆都还在。
 */
app.post("/api/v1/agent/chat/:conversationId/rename", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { title?: string } | null;
  const title = body?.title ?? "";
  return c.json({ ok: true, ...renameChat(c.req.param("conversationId"), title) });
});

app.post("/api/v1/agent/chat/:conversationId/archive", archiveChatHandler);

app.post("/api/v1/agent/chat/:conversationId/hide", archiveChatHandler);

/** 单条恢复（幂等：不在归档里也返回 ok）。恢复无害，不判忙。 */
app.post("/api/v1/agent/chat/:conversationId/unarchive", (c) => {
  unarchiveChat(c.req.param("conversationId"));
  return c.json({ ok: true });
});

/**
 * 全部恢复 → `{ok, restored}`。
 * 2026-11-13 对齐 ZCode 批A：**UI 不再暴露页级"全部恢复"**（组级恢复取代之），
 * 端点保留不删——旧客户端 / 探针 / 回滚不 404（方案 §1）。
 */
app.post("/api/v1/agent/chats/restore", (c) =>
  c.json({ ok: true, restored: restoreArchivedChats() }),
);

}

export function mountAgentChatsPinApi(app: Hono): void {
/** 置顶 / 取消置顶（2026-11-04 批次一）：只影响列表顺序，写 chat-meta，不碰会话本身 */
app.post("/api/v1/agent/chat/:conversationId/pin", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { pinned?: boolean } | null;
  const pinned = body?.pinned !== false;
  return c.json({ ok: true, pinned: pinChat(c.req.param("conversationId"), pinned) });
});

}

