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
import { injectedMemoryRecordsOf } from "@lifediary/agent/memory-injected.ts";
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

const EXPORT_CHAT_LIMIT = 5000;
const EXPORT_MESSAGE_LIMIT = 500;

export function mountAgentUsageApi(app: Hono): void {
/**
 * 用量与花费：按模型累计，来自 durable 自己维护的 pi.usage。
 *
 * 2026-11-15 加 `range=7d|30d`：近 N 个自然日（含今天）改用每条 assistant entry
 * 自带的 `timestamp` + `usage` 还原（pi.usage 只有按会话累计，没有逐日流水）。
 * 不带 `range` 或值不认识 = 原来的全部累计，旧客户端零改动。
 */
app.get("/api/v1/agent/usage", async (c) => {
  if (!readLlmConfig()) return c.json({ models: [] });
  const range = c.req.query("range")?.trim();
  if (range === "7d" || range === "30d") {
    return c.json(await usageSummary({ days: range === "7d" ? 7 : 30 }));
  }
  return c.json(await usageSummary());
});

/**
 * 工具用量（2026-11-17，方案 docs/设计方案/2026-11-17-工具调用计数.md）：
 * 每个工具真实执行的次数（成败分桶）+ 被 tool_search 按需加载的次数，
 * 全部累计、无区间——给"按使用频率动态调整上下文"当数据底座。
 * 开关 TOOL_USAGE=false → 404（前端据此整卡隐藏），与账本停记同一行回滚。
 */
app.get("/api/v1/agent/tool-usage", (c) => {
  if (!toolUsageEnabled()) return c.json({ error: "tool_usage_disabled" }, 404);
  return c.json({ tools: toolUsageRows() });
});

}

export function mountAgentMiscApi(app: Hono): void {
/**
 * 一轮对话的时间线（2026-11-17）：按 SSE 流 id（`turnId`，即 /chat 的 start/done.id）
 * 把该轮的工具调用 / 闸门拦截 / 模型回合 / token 用量 / 收尾聚合成一条时间线。
 * 只返回脱敏字段（枚举 / 计数 / 字数 / 耗时），不含任何对话正文或内部 id。
 * 开关 TURN_TIMELINE=false → 404（与账本停记同一行回滚）。
 */
app.get("/api/v1/agent/turn-timeline", (c) => {
  if (!turnTimelineEnabled()) return c.json({ error: "turn_timeline_disabled" }, 404);
  const turnId = c.req.query("turnId")?.trim();
  if (!turnId) return c.json({ error: "bad_request", message: "缺少 turnId" }, 400);
  return c.json({ turnId, events: readTurnTimeline(turnId) });
});

app.get("/api/v1/agent/export", async (c) => {
  const format = (c.req.query("format") ?? "json").trim().toLowerCase();

  if (format === "zip") {
    // 回滚开关：关 = 这个形态不存在（json 形态不受影响）
    if (!exportBundleEnabled()) return c.json({ error: "not_found" }, 404);

    const parts = parseExportParts(c.req.query("parts"));
    if (!parts) {
      return c.json(
        {
          error: "bad_request",
          message: `parts 只能是 ${EXPORT_PART_IDS.join(" / ")} 里的值，逗号分隔`,
        },
        400,
      );
    }
    const images = parseExportImages(c.req.query("images"));
    if (images === null) {
      return c.json({ error: "bad_request", message: "images 只能是 0 或 1" }, 400);
    }

    try {
      const bundle = await buildExportBundle({ parts, images });
      const partRows = bundle.manifest["parts"] as { status?: string }[] | undefined;
      if (partRows?.every((part) => part.status === "failed")) {
        return c.json({ error: "export_failed", message: "请求的每一块都没读出来" }, 503);
      }

      // 只记块名 / 条数 / 字节，不含任何对话内容
      console.log(
        `[export] zip parts=${parts.join(",")} files=${bundle.files} bytes=${bundle.bytes} partial=${bundle.partial}`,
      );
      c.header("Content-Type", "application/zip");
      c.header("Content-Disposition", `attachment; filename="${bundle.fileName}"`);
      c.header("Cache-Control", "no-store");
      c.header("X-Export-Files", String(bundle.files));
      c.header("X-Export-Bytes", String(bundle.bytes));
      if (bundle.partial) c.header("X-Export-Partial", "1");
      return c.body(bundle.buffer as unknown as ArrayBuffer);
    } catch (error) {
      if (error instanceof ExportTooLargeError) {
        return c.json({ error: "export_too_large", message: error.message }, 413);
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[export] zip 失败: ${message}`);
      return c.json({ error: "export_failed", message }, 503);
    }
  }

  if (format !== "json") {
    return c.json({ error: "bad_request", message: "format 只能是 json 或 zip" }, 400);
  }

  try {
    const catalog = modelCatalog();
    const chats = await listChats(EXPORT_CHAT_LIMIT);
    const conversations: {
      id: string;
      title: string;
      pinned: boolean;
      messages: {
        role: string;
        at: number;
        text: string;
        /** 用户消息的图片（2026-11-08 4a）：导出是"全部数据"，不能把图悄悄丢掉 */
        images?: { mimeType: string; data: string }[];
      }[];
    }[] = [];
    let messageCount = 0;

    for (const chat of chats) {
      const resolved = await openChat(chat.conversationId);
      if (!resolved) throw new Error(`会话 ${chat.conversationId} 打不开`);
      const messages = await readTranscript(resolved, EXPORT_MESSAGE_LIMIT);
      messageCount += messages.length;
      conversations.push({
        id: chat.conversationId,
        title: chat.title || chat.firstText,
        pinned: Boolean(chat.pinned),
        messages: messages.map(({ role, at, text, images, files }) => ({
          role,
          at,
          text,
          ...(images ? { images } : {}),
          ...(files ? { files } : {}),
        })),
      });
    }

    const usage = readLlmConfig() ? await usageSummary() : { models: [] };
    const exportedAt = new Date().toISOString();
    const stamp = exportedAt.slice(0, 10);

    // 只记条数，不含任何对话内容
    console.log(`[export] ${conversations.length} conversations / ${messageCount} messages`);
    c.header("Content-Disposition", `attachment; filename="selenite-export-${stamp}.json"`);
    return c.json({
      exportedAt,
      conversations,
      providers: catalog.providers,
      modelSelection: catalog.current,
      usage,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[export] 失败: ${message}`);
    return c.json({ error: "export_failed", message }, 503);
  }
});

/**
 * 上下文占用（批次二）：给标题栏「已用/窗口」徽标用；mock 下两者皆 null。
 *
 * 2026-11-10 批 20 §四在同一条路径上加了**定点找回**（`?aroundIndex=<n>&radius=5`）：
 * 无 `aroundIndex` 时逐字节保持旧语义（`{used, window}`），因为早先已有客户端在用；
 * 带 `aroundIndex` 时走「旧会话定点找回」。两条语义靠参数分流，回滚开关只管新语义。
 */
app.get("/api/v1/agent/chat/:conversationId/context", async (c) => {
  const rawIndex = c.req.query("aroundIndex");

  // ── 旧语义：上下文占用（无 aroundIndex 时行为不变）──
  if (rawIndex === undefined) {
    if (!readLlmConfig()) return c.json({ used: null, window: null });
    const chat = await openChat(c.req.param("conversationId"));
    if (!chat) return c.json({ error: "unknown_conversation" }, 404);
    return c.json(await contextUsageOf(chat.conversation));
  }

  // ── 新语义：旧会话定点找回（2026-11-10 批 20 §四，接口文档 §2.2.2）──
  if (!chatContextLookupEnabled()) return c.json({ error: "not_found" }, 404);

  const aroundIndex = parseAroundIndex(rawIndex);
  if (aroundIndex === null) {
    return c.json(
      { error: "bad_request", message: "aroundIndex 必须是非负整数（消息数组下标，从 0 开始）" },
      400,
    );
  }
  const radius = parseContextRadius(c.req.query("radius"));
  if (radius === null) {
    return c.json({ error: "bad_request", message: "radius 必须是 0–50 的整数" }, 400);
  }
  if (!readLlmConfig()) return c.json({ ok: false, reason: "llm_not_configured" }, 503);

  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);

  // transcript 没有 seq（前置勘察确认）：用消息数组下标寻址，不为这个改内核。
  const messages = await readTranscript(chat, 0);
  const total = messages.length;
  if (total === 0) {
    return c.json({
      conversationId: chat.externalId,
      total,
      aroundIndex,
      radius,
      from: 0,
      to: -1,
      messages: [],
    });
  }
  if (aroundIndex >= total) {
    return c.json(
      { error: "bad_request", message: `aroundIndex 超出范围（共 ${total} 条）`, total },
      400,
    );
  }

  const slice = sliceAroundIndex(messages, aroundIndex, radius);
  return c.json({
    conversationId: chat.externalId,
    total,
    aroundIndex,
    radius,
    from: slice.from,
    to: slice.to,
    messages: slice.messages.map((message, offset) =>
      contextMessageOf(message, slice.from + offset),
    ),
  });
});

/**
 * 设置 → 上下文（2026-11-16，接口文档 §2.2.4）。
 *
 * 只读：从 conversation.context() 重放当前 system prompt / tools，加上 beforeRequest
 * 首轮记下的临时注入实文；不重新跑记忆召回（recall 会回写使用计数）。
 * 回滚：`CHAT_CONTEXT_INSPECT=false` → 404。
 */
app.get("/api/v1/agent/chat/:conversationId/context-inspect", async (c) => {
  if (!chatContextInspectEnabled()) return c.json({ error: "not_found" }, 404);
  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);

  const view = await chat.conversation.context(CTX).catch(() => null);
  if (!view) return c.json({ error: "context_unavailable" }, 503);
  const usage = await contextUsageOf(chat.conversation, view).catch(() => null);
  const chatKind = await chatKindOf(chat).catch(() => null);
  c.header("cache-control", "no-store");
  return c.json(
    contextInspectPayloadOf({
      conversationId: chat.externalId,
      title: chatTitles()[chat.externalId] ?? null,
      chatKind,
      usage: usage ? { used: usage.used, window: usage.window } : null,
      view,
      memoryEnabled: Boolean(memoryEngine),
      lastInjections: lastRequestInjectionsOf(chat.internalId),
      memoryRecords: injectedMemoryRecordsOf(chat.internalId),
    }),
  );
});

/**
 * 设置 → 上下文 · 请求缓存统计（2026-11-19，接口文档 §2.2.6/§2.2.7）。
 *
 * 不落新存储：从 durable 的 `pi.assistant` entry 还原最近的模型请求。
 * `page` 从 1 起；`pageSize` 上限 100；保留窗口默认 500 条（方案 §3.3）。
 * 回滚：`CHAT_CACHE_STATS=false` → 两个端点 404。
 */
app.get("/api/v1/agent/chat/:conversationId/requests", async (c) => {
  if (!chatContextInspectEnabled() || !cacheStatsEnabled()) return c.json({ error: "not_found" }, 404);
  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);
  const page = Number(c.req.query("page") ?? "1");
  const pageSize = Number(c.req.query("pageSize") ?? "100");
  const payload = await requestStatsOf(chat.conversation, CTX, chat.externalId, { page, pageSize });
  c.header("cache-control", "no-store");
  return c.json(payload);
});

app.get("/api/v1/agent/chat/:conversationId/requests/:entryId/context", async (c) => {
  if (!chatContextInspectEnabled() || !cacheStatsEnabled()) return c.json({ error: "not_found" }, 404);
  const entryId = Number(c.req.param("entryId"));
  if (!Number.isFinite(entryId) || entryId <= 0) {
    return c.json({ error: "bad_request", message: "entryId 必须是正整数" }, 400);
  }
  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);
  const payload = await requestContextOf(chat.conversation, CTX, chat.externalId, entryId);
  if (!payload) return c.json({ error: "unknown_request" }, 404);
  c.header("cache-control", "no-store");
  return c.json(payload);
});

/**
 * 设置 → 上下文 · 默认开销（2026-11-16 续）。
 *
 * 不创建会话、不读聊天记录：按角色（总管 / 每个活跃执事 / 派活工人（池））显式装配
 * “全新会话会读到的固定前缀”。工具取真实 extension；技能走预览索引不冻结；
 * 记忆只回预算，不回召回正文。
 * 回滚同上：`CHAT_CONTEXT_INSPECT=false` → 404。
 */
app.get("/api/v1/agent/context-defaults", async (c) => {
  if (!chatContextInspectEnabled()) return c.json({ error: "not_found" }, 404);
  const role = c.req.query("role") || undefined;
  let payload: Awaited<ReturnType<typeof contextDefaultPayload>>;
  try {
    payload = await contextDefaultPayload(role);
  } catch {
    return c.json({ error: "context_defaults_unavailable" }, 503);
  }
  if (!payload) return c.json({ error: "unknown_role" }, 404);
  c.header("cache-control", "no-store");
  return c.json(payload);
});

}

export function mountAgentSearchApi(app: Hono): void {
/** 内容级跨会话搜索（批次二）：逐会话 LIKE，q 最少 2 字符（见接口文档 §2.5） */
app.get("/api/v1/agent/search", async (c) => {
  const q = c.req.query("q") ?? "";
  if (q.trim().length < 2) return c.json({ hits: [] });
  if (!readLlmConfig()) return c.json({ hits: [] });
  return c.json({ hits: await searchTranscripts(q, 20) });
});

}

export function mountAgentSessionsSearchApi(app: Hono): void {
/**
 * 旧会话「找旧事」只读搜索（2026-11-10 批 28 §二，接口文档 §2.5）。
 *
 * 与上面的 `/agent/search` 刻意分开：那条走 `searchTranscripts`（跳过任务专线与隐藏会话），
 * 这条复用 `recall_sessions` 的 `searchSessions`（覆盖全部会话、snippet 脱敏截断），
 * 并给每条命中补一个 `aroundIndex`（定位口径与 §2.2.2 同源）。
 *
 * 消费方（2026-11-12 起）：独立搜索页 `#/search` 的原文段走本端点（界面只留这一个搜索）；
 * 点一条按 `at` 跳回原会话并定位到那一句。分页用 `offset + limit`，响应额外回 `total`
 * （未分页的命中总数）给"还有 N 处 / 查看更多"用；`total` 不是稳定快照，只作展示。
 * `aroundIndex` 仍是稳定的绝对下标，留给需要前后文窗口的消费者（§2.2.2 端点保留）。
 *
 * 只读：只 `getHarness()` / `openChat()` / `readTranscript()` 读 durable，不写、不开新会话。
 * 回滚：`AGENT_SESSIONS_SEARCH=false` → 404（整组端点不启用）。
 */
app.get("/api/v1/agent/sessions/search", async (c) => {
  if (!sessionSearchApiEnabled()) return c.json({ error: "not_found" }, 404);
  const parsed = parseSessionSearchQuery({
    q: c.req.query("q") ?? undefined,
    days: c.req.query("days") ?? undefined,
    limit: c.req.query("limit") ?? undefined,
    offset: c.req.query("offset") ?? undefined,
  });
  if (!parsed) {
    return c.json({ error: "bad_request", message: "q 至少 2 个字符" }, 400);
  }

  const page = await searchSessionsPage(await getHarness(), parsed.query, parsed.options);
  // 每条命中补一个与定点找回同源的下标：按会话缓存正文，避免同会话多命中重复读。
  const messagesByConversation = new Map<string, Awaited<ReturnType<typeof readTranscript>>>();
  const enriched: Array<(typeof page.hits)[number] & { aroundIndex: number }> = [];
  for (const hit of page.hits) {
    let messages = messagesByConversation.get(hit.conversationId);
    if (!messages) {
      const chat = await openChat(hit.conversationId);
      messages = chat ? await readTranscript(chat, 0) : [];
      messagesByConversation.set(hit.conversationId, messages);
    }
    enriched.push({ ...hit, aroundIndex: findAroundIndex(messages, hit, parsed.query) });
  }
  return c.json({ hits: enriched, total: page.total });
});

}

