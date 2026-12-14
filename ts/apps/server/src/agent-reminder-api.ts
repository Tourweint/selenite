import { contentText } from "@earendil-works/pi-ai";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serve } from "@hono/node-server";
import Bonjour from "bonjour-service";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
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
import { resolveNewScheduledTaskOwner } from "@lifediary/agent/scheduled-task-owner.ts";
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
import { gateAuditPath } from "@lifediary/core";
import { backfillGateBlocks } from "./event-log.ts";

import { parseReminderSchedule, type ReminderScheduleBody } from "./reminder-schedule.ts";

export function mountAgentReminderApi(app: Hono): void {
/** 还没响的提醒（读 durable 的任务图）；`includePaused=1` 才带暂停中的任务。 */
app.get("/api/v1/agent/reminders", async (c) => {
  if (!readLlmConfig()) return c.json({ reminders: [] });
  const reminders = await listReminders();
  // 2026-11-17：手机端不传这个参数 → 继续只同步真会响的；桌面设置页传 1 才能看到暂停项。
  const includePaused = c.req.query("includePaused") === "1";
  const visible = includePaused ? reminders : reminders.filter((item) => item.enabled);
  // 2026-12-07 定时任务回复落点可见性：列表行按最新一次运行给"上次回复在…"入口。
  // lastRun = null 表示没有执行记录；对象里的 conversationId 为 null 表示旧记录未记录落点。
  return c.json({
    reminders: visible.map((item) => {
      const run = listReminderRuns(item.reminderId, 1)[0] ?? null;
      return {
        ...item,
        lastRun: run ? { conversationId: run.conversationId, endedAt: run.endedAt } : null,
      };
    }),
  });
});

/**
 * 直接加一个提醒，不经过模型。
 *
 * 2026-11-12 扩展：`repeat`（每天自动续排）、`partnerId`（目标执事）；
 * 2026-11-14 扩展：weekly / monthly / `until` 区间（手动图形化创建的三种新规则）。
 * 不传 `partnerId` 时行为与旧版一致（`conversationId` 或默认会话）。
 */
app.post("/api/v1/agent/reminders", async (c) => {
  const body = (await c.req.json().catch(() => null)) as
    | (ReminderScheduleBody & {
        conversationId?: string;
        text?: string;
        partnerId?: unknown;
        enabled?: unknown;
        visibility?: unknown;
      })
    | null;
  const text = body?.text?.trim();
  if (!text || !body?.at) {
    return c.json({ error: "bad_request", message: "需要 text 和 at" }, 400);
  }
  if (text.length > 100_000) {
    return c.json({ error: "bad_request", message: "text 超过 100k 上限" }, 400);
  }
  if (body?.enabled !== undefined && typeof body.enabled !== "boolean") {
    return c.json({ error: "bad_request", message: "enabled 必须是布尔值" }, 400);
  }
  if (
    body?.visibility !== undefined &&
    body.visibility !== "hidden" &&
    body.visibility !== "visible"
  ) {
    return c.json({ error: "bad_request", message: "visibility 只能是 hidden / visible" }, 400);
  }
  const schedule = parseReminderSchedule(body);
  if ("error" in schedule) return c.json({ error: "bad_request", message: schedule.error }, 400);

  const partnerId =
    typeof body?.partnerId === "string" && body.partnerId.trim()
      ? body.partnerId.trim()
      : null;
  if (partnerId === null && body?.partnerId !== undefined && body.partnerId !== null) {
    return c.json({ error: "bad_request", message: "partnerId 必须是字符串或 null" }, 400);
  }

  if (
    body?.conversationId !== undefined &&
    body.conversationId !== null &&
    typeof body.conversationId !== "string"
  ) {
    return c.json({ error: "bad_request", message: "conversationId 必须是字符串" }, 400);
  }
  const requestedConversationId =
    typeof body?.conversationId === "string" && body.conversationId.trim()
      ? body.conversationId.trim()
      : null;
  // 2026-12-14 定时任务落点专用会话（方案 §4.6）：
  //   1. 带 conversationId → 任务 owner 就是这条会话，partnerId 只留作人格/模型归属；
  //   2. 只带 partnerId（设置页全局新建）→ 临时绑 canonical 作为 owner，执行侧判它不可用，
  //      首跑再建专用会话并绑定；
  //   3. 两者都不带 → 400，不在创建时新建一条随机 chief 会话（避免"预建了却不是任务会话"）。
  let chat;
  if (requestedConversationId) {
    chat = await openChat(requestedConversationId);
    if (!chat) return c.json({ error: "unknown_conversation" }, 404);
  } else if (partnerId) {
    chat = await ensurePartnerSession(partnerId);
    if (!chat) return c.json({ error: "partner_not_found", message: "执事不存在或已暂停" }, 404);
  } else {
    return c.json({ error: "bad_request", message: "需要 conversationId 或 partnerId" }, 400);
  }
  const enabled = reminderEnabledOf(body?.enabled);
  const visibility = reminderVisibilityOf(body?.visibility);
  const reminderId = randomUUID();
  // 2026-12-14 方案 §4.4 / §12-6：目标会话已有另一个 live 定时任务时，这条新任务
  // 另开一条专用会话；原会话不动。回滚开关关 / 判定失败时仍留在原会话。
  const owner = await resolveNewScheduledTaskOwner(chat.internalId, {
    reminderId,
    partnerId,
    text,
  });
  const taskChat = owner.chat ?? chat;
  const taskId = await addReminder(taskChat, {
    text,
    ...schedule,
    partnerId,
    reminderId,
    enabled,
    visibility,
  });
  return c.json(
    {
      ok: true,
      taskId,
      conversationId: taskChat.externalId,
      repeat: schedule.repeat,
      ...(schedule.weekdays ? { weekdays: schedule.weekdays } : {}),
      ...(schedule.dayOfMonth ? { dayOfMonth: schedule.dayOfMonth } : {}),
      ...(schedule.until ? { until: schedule.until } : {}),
      partnerId,
      enabled,
      visibility,
    },
    201,
  );
});

/**
 * 改一条提醒（2026-11-14 只改时间；2026-11-17 扩内容 / 暂停 / 可见性）。
 * 服务端用同一个 `reminderId` 重排，列表不会多出一行"已结束"。
 * 只给 `text` / `enabled` / `visibility` 时沿用原时间规则；给 `at` 才按新规则归一化。
 */
app.patch("/api/v1/agent/reminders/:taskId", async (c) => {
  const taskId = Number(c.req.param("taskId"));
  if (!Number.isInteger(taskId) || taskId <= 0) {
    return c.json({ error: "bad_request", message: "taskId 必须是正整数" }, 400);
  }
  const body = (await c.req.json().catch(() => null)) as
    | (ReminderScheduleBody & {
        text?: unknown;
        enabled?: unknown;
        visibility?: unknown;
      })
    | null;
  if (body?.text !== undefined && (typeof body.text !== "string" || !body.text.trim())) {
    return c.json({ error: "bad_request", message: "text 必须是非空字符串" }, 400);
  }
  if (typeof body?.text === "string" && body.text.length > 100_000) {
    return c.json({ error: "bad_request", message: "text 超过 100k 上限" }, 400);
  }
  if (body?.enabled !== undefined && typeof body.enabled !== "boolean") {
    return c.json({ error: "bad_request", message: "enabled 必须是布尔值" }, 400);
  }
  if (
    body?.visibility !== undefined &&
    body.visibility !== "hidden" &&
    body.visibility !== "visible"
  ) {
    return c.json({ error: "bad_request", message: "visibility 只能是 hidden / visible" }, 400);
  }

  const origin = (await listReminders()).find(
    (item) => item.id === taskId && item.status !== "terminal",
  );
  if (!origin) {
    return c.json({ error: "not_found", message: "没有这条提醒，或已经结束" }, 404);
  }

  let schedule: {
    at: number;
    repeat: ReminderRepeat;
    weekdays?: number[];
    dayOfMonth?: number;
    until?: number;
  };
  if (body?.at !== undefined) {
    const parsed = parseReminderSchedule(body);
    if ("error" in parsed) return c.json({ error: "bad_request", message: parsed.error }, 400);
    schedule = parsed;
  } else {
    schedule = {
      at: origin.at,
      repeat: origin.repeat,
      ...(origin.weekdays ? { weekdays: origin.weekdays } : {}),
      ...(origin.dayOfMonth ? { dayOfMonth: origin.dayOfMonth } : {}),
      ...(origin.until !== undefined ? { until: origin.until } : {}),
    };
  }

  const text = typeof body?.text === "string" ? body.text.trim() : origin.text;
  const enabled = body?.enabled === undefined ? origin.enabled : Boolean(body.enabled);
  const visibility: ReminderVisibility =
    body?.visibility === undefined ? origin.visibility : reminderVisibilityOf(body.visibility);
  const nextId = await rescheduleReminder(taskId, {
    ...schedule,
    text,
    enabled,
    visibility,
  });
  if (nextId === null) {
    return c.json({ error: "not_found", message: "没有这条提醒，或已经结束" }, 404);
  }
  return c.json({
    ok: true,
    taskId: nextId,
    text,
    enabled,
    visibility,
    repeat: schedule.repeat,
    at: schedule.at,
    ...(schedule.weekdays ? { weekdays: schedule.weekdays } : {}),
    ...(schedule.dayOfMonth ? { dayOfMonth: schedule.dayOfMonth } : {}),
    ...(schedule.until !== undefined ? { until: schedule.until } : {}),
  });
});

/**
 * 立即跑一次（2026-11-17 定时任务重做）：手动触发一轮，不动定时链。
 * `SCHEDULED_TASK_MODEL_RUN=false`（回滚形态）时拒绝——那套形态本来就不调模型。
 */
app.post("/api/v1/agent/reminders/:taskId/run_now", async (c) => {
  if (!flagEnabled("SCHEDULED_TASK_MODEL_RUN")) {
    return c.json(
      { error: "bad_request", message: "定时任务当前是回滚形态（不调模型），不能立即跑" },
      400,
    );
  }
  const taskId = Number(c.req.param("taskId"));
  if (!Number.isInteger(taskId) || taskId <= 0) {
    return c.json({ error: "bad_request", message: "taskId 必须是正整数" }, 400);
  }
  const task = await reminderTaskById(taskId);
  if (!task || !task.live) {
    return c.json({ error: "not_found", message: "没有这条提醒，或已经结束" }, 404);
  }
  const result = await invokeScheduledRun({
    conversationId: task.conversationId,
    partnerId: task.partnerId,
    text: task.text,
    visible: task.visibility === "visible",
    reminderId: task.reminderId,
  });
  if (!result) {
    return c.json(
      { error: "run_unavailable", message: "到点执行器未装配，稍后再试" },
      503,
    );
  }
  recordReminderRun({
    reminderId: task.reminderId,
    partnerId: task.partnerId,
    conversationId: result.conversationId ?? null,
    trigger: "manual",
    status: result.ok ? "success" : "failed",
    at: task.at,
    summary: result.ok ? result.text : "这一轮没跑完（详情看服务端日志）",
  });
  return c.json(
    {
      ok: result.ok,
      text: result.text ?? "",
      ...(result.ok ? {} : { error: result.error ?? "这一轮没跑完" }),
    },
    result.ok ? 200 : 400,
  );
});

/** 某条提醒的执行历史（2026-11-17）：按稳定 reminderId 归组，重排后仍能查到。 */
app.get("/api/v1/agent/reminders/:reminderId/runs", (c) => {
  const reminderId = c.req.param("reminderId").trim();
  if (!reminderId) return c.json({ error: "bad_request", message: "reminderId 不能为空" }, 400);
  return c.json({ ok: true, runs: listReminderRuns(reminderId) });
});

/** 取消一条提醒（2026-11-12）：每日续排的链在取消当前任务后不再续。 */
app.delete("/api/v1/agent/reminders/:taskId", async (c) => {
  const taskId = Number(c.req.param("taskId"));
  if (!Number.isInteger(taskId) || taskId <= 0) {
    return c.json({ error: "bad_request", message: "taskId 必须是正整数" }, 400);
  }
  const cancelled = await cancelReminder(taskId);
  if (!cancelled) {
    return c.json({ error: "not_found", message: "没有这条提醒，或已经结束" }, 404);
  }
  return c.json({ ok: true });
});

}

