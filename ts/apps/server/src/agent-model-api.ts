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
  EmbeddingModelSettingsSchema,
  ThinkingLevelSchema,
  type ChatEvent,
  type DelegationPhase,
  type EmbeddingModelSettings,
  type FinishReason,
  type ThinkingLevel,
  type TurnUsage,
} from "@lifediary/shared";
import { createOpenAiEmbeddingProvider, scopeKey } from "@lifediary/memory";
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
  previewProviderModels,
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

import { policyProjection } from "./policy-projection.ts";
import { parseThinkingLevel } from "./thinking-level.ts";

export function mountAgentPolicyApi(app: Hono): void {
/**
 * 访问档位（2026-11-03）：只读 / 在工作区内修改（内部值 no-shell）/ 完全访问。
 * 改完立刻生效——beforeTool 每次调用都重新判断，不用重启服务。
 *
 * 2026-11-08（扫尾批 4a）：响应顺带投影两个能力开关（`attachments` / `editResend`），
 * 前端据此决定渲染不渲染入口。它们是**环境变量**、不是可写档位，所以 POST 不收、
 * 但响应里照样带着（读一次 policy 就知道当前能力面）。
 */
app.get("/api/v1/agent/policy", (c) => c.json(policyProjection()));

app.post("/api/v1/agent/policy", async (c) => {
  const body = (await c.req.json().catch(() => null)) as
    | { access?: string; blocked?: string[]; approvalLevel?: unknown; confirmWrites?: unknown }
    | null;
  const access = body?.access;
  if (access && access !== "full" && access !== "read-only" && access !== "no-shell") {
    return c.json({ error: "bad_request", message: "access 只能是 full / read-only / no-shell" }, 400);
  }
  // 三档（2026-11-08 扫尾批 10-C）：新字段优先，旧布尔照旧收（true→ask-all / false→none）
  if (
    body &&
    "approvalLevel" in body &&
    body.approvalLevel !== "ask-all" &&
    body.approvalLevel !== "ask-critical" &&
    body.approvalLevel !== "none"
  ) {
    return c.json(
      { error: "bad_request", message: "approvalLevel 只能是 ask-all / ask-critical / none" },
      400,
    );
  }
  if (body && "confirmWrites" in body && typeof body.confirmWrites !== "boolean") {
    return c.json({ error: "bad_request", message: "confirmWrites 只能是布尔值" }, 400);
  }
  const approvalLevel =
    body?.approvalLevel === "ask-all" ||
    body?.approvalLevel === "ask-critical" ||
    body?.approvalLevel === "none"
      ? body.approvalLevel
      : undefined;
  setPolicy({
    ...(access ? { access: access as "full" | "read-only" | "no-shell" } : {}),
    ...(Array.isArray(body?.blocked) ? { blocked: body!.blocked! } : {}),
    ...(approvalLevel ? { approvalLevel } : {}),
    ...(typeof body?.confirmWrites === "boolean" ? { confirmWrites: body.confirmWrites } : {}),
  });
  // 与改动前一致：POST 回的是写后的策略本身（不含 label），额外带上只读能力投影
  const next = getPolicy();
  return c.json({
    ok: true,
    access: next.access,
    blocked: next.blocked,
    approvalLevel: next.approvalLevel,
    // 派生字段：旧客户端只认布尔
    confirmWrites: next.confirmWrites,
    // 2026-11-08 扫尾批 8c：审批形态是 env（不可写），这里只回显，形状与 GET 对齐
    approvalMode: next.approvalMode,
    attachments: attachmentsEnabled(),
    // 2026-11-13：任意文件（路径引用）与浏览器上传入口；关着时前端只留图片
    fileAttachments: fileAttachmentsEnabled(),
    editResend: editResendEnabled(),
  });
});

}

export function mountAgentModeModelApi(app: Hono): void {
/**
 * 思考强度档（2026-11-04 思考档位方案 D4；2026-11-26 增 max）：同一个模型的五条思考变体，不换模型。
 *
 * body：`{ thinking: "off"|"low"|"medium"|"high"|"max" }`；旧 `{ mode: "fast"|"deep" }` 兼容映射
 * （fast→off、deep→high）。按**当前模型支持域**校验：未知值或未声明档位 → 400。
 * 写入即 configure 持久化到 durable 会话（重启保留）；faux 下 chatModelRef 原样返回，空操作 ok。
 */
app.post("/api/v1/agent/chat/:conversationId/mode", async (c) => {
  if (!readLlmConfig()) return c.json({ ok: false, reason: "llm_not_configured" }, 503);
  const body = (await c.req.json().catch(() => null)) as
    | { thinking?: unknown; mode?: unknown }
    | null;
  const level = parseThinkingLevel(body);
  if (!level) {
    return c.json(
      {
        error: "bad_request",
        message: "thinking 只能是 off / minimal / low / medium / high / xhigh / max（旧 mode 兼容 fast / deep）",
      },
      400,
    );
  }
  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);
  // 2026-11-19 会话级模型切换：支持域按**本会话模型**算，不再按全局默认。
  // 回滚开关关掉时回到全局模型的支持域。
  const info = chatSessionModelEnabled() ? await sessionModelInfo(chat) : null;
  const supported = info?.levels ?? currentThinkingLevels();
  // 支持域不在 = 上游大概率 400（medium 对 glm-5.3 实测如此）；在入口说清楚，别让它变成一次失败的生成
  if (!supported.includes(level)) {
    return c.json(
      {
        error: "bad_request",
        message: `当前会话模型不支持思考档 ${level}；支持：${supported.join(" / ")}`,
      },
      400,
    );
  }

  await applyChatMode(chat, level);
  const applied = await sessionModelInfo(chat);
  return c.json({ ok: true, thinking: applied?.thinking ?? level });
});

/**
 * 本会话切模型（2026-11-19 会话级模型切换）：只改这一条会话，不写全局默认。
 *
 * body `{ providerId, modelId, thinking? }`；`thinking` 缺省 = 保留会话当前档位，
 * 再按新模型支持域 clamp。下一轮生效；忙时也照常受理（configure 作用于下一轮）。
 */
app.post("/api/v1/agent/chat/:conversationId/model", async (c) => {
  if (!readLlmConfig()) return c.json({ ok: false, reason: "llm_not_configured" }, 503);
  const body = (await c.req.json().catch(() => null)) as
    | { providerId?: unknown; modelId?: unknown; thinking?: unknown; mode?: unknown }
    | null;
  const providerId =
    typeof body?.providerId === "string" ? body.providerId.trim() : "";
  const modelId = typeof body?.modelId === "string" ? body.modelId.trim() : "";
  if (!providerId || !modelId) {
    return c.json(
      { error: "bad_request", message: "需要 providerId 和 modelId" },
      400,
    );
  }
  if (isFaux()) {
    return c.json(
      { error: "faux", message: "faux 是假模型，没有可切换的真实模型" },
      400,
    );
  }
  if (!chatSessionModelEnabled()) {
    return c.json(
      {
        error: "session_model_disabled",
        message: "会话级模型切换已关闭（CHAT_SESSION_MODEL=false）；请用设置 → 模型的全局默认",
      },
      400,
    );
  }
  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);
  const info = await sessionModelInfo(chat);
  const levels = thinkingLevelsFor(providerId, modelId);
  const requested = parseThinkingLevel(body);
  const level = clampThinkingLevel(requested ?? info?.thinking ?? "off", levels);
  let target: { provider: string; modelId: string };
  try {
    target = chatModelRefFor(providerId, modelId, level);
  } catch (error) {
    return c.json(
      {
        error: "bad_model",
        message: error instanceof Error ? error.message : "模型不可用",
      },
      400,
    );
  }
  await chat.conversation.configure({ model: target }, CTX);
  rememberLevel(chat.internalId, level);
  console.log(
    `[model] 会话 ${chat.internalId} 切到 ${providerId}/${modelId}（档位 ${level}）`,
  );
  return c.json({
    ok: true,
    provider: providerId,
    model: modelId,
    thinking: level,
    thinkingLevels: levels,
  });
});

/**
 * 手动压缩（扫尾批 1 B1，方案 §二）：`POST .../agent/chat/:conversationId/compact`。
 * body `{ "instructions"?: string }`；受理即回 `{ok:true,taskId}`，压缩在后台做。
 * `?wait=1` 时再等 `harness.waitForTask` 至多 `AGENT_COMPACT_WAIT_MS`（默认 60000）：
 * 完成回 `{ok:true,compacted:true}`；超时回 `{ok:true,waited:false,taskId}`（受理仍有效）。
 * 会话不存在 404、模型未配置 503，与 `/mode` 同口径；压缩事件内核本就发，SSE 透传不动。
 */
app.post("/api/v1/agent/chat/:conversationId/compact", async (c) => {
  if (!readLlmConfig()) return c.json({ ok: false, reason: "llm_not_configured" }, 503);
  const body = (await c.req.json().catch(() => null)) as { instructions?: unknown } | null;
  const instructions = typeof body?.instructions === "string" ? body.instructions : undefined;
  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);
  const taskId = await startChatCompaction(chat, instructions);
  if (c.req.query("wait") === "1") {
    const raw = Number(process.env.AGENT_COMPACT_WAIT_MS ?? 60000);
    const waitMs = Number.isFinite(raw) && raw > 0 ? raw : 60000;
    const compacted = await waitChatCompaction(taskId, waitMs);
    if (compacted) return c.json({ ok: true, compacted: true });
    return c.json({ ok: true, waited: false, taskId });
  }
  return c.json({ ok: true, taskId });
});

}

export function mountAgentModelApi(app: Hono): void {
app.get("/healthz", (c) => {
  // model/models 给"这台机器现在用什么模型"一个扁平答案（2026-11-04 批次五）：
  // models = **当前模型所在供应商的清单**（2026-11-26 起不再有默认供应商）；
  // 要分组 / 要 key 状态请走 /agent/model 与 /agent/providers。
  // mock 时 model=null；faux 时 model="faux"、清单为空。
  const info = runtimeModelInfo();
  return c.json({
    ok: true,
    llm: info.model ? "upstream" : "mock",
    model: info.model,
    models: info.models,
  });
});

/**
 * composer 投影（2026-11-04 批次五，接口文档 §2.8）：当前选择 + 可选供应商。
 * 刻意不含 baseUrl / keyEnv：那是设置页的投影，composer 不需要上游地址。
 *
 * 2026-11-19 会话级模型切换：带 `?chat=<对外会话 id>` 时，`current / thinking`
 * 返回**这条会话**的模型与档位；不带 = 全局默认（设置页默认模型卡继续用）。
 */
app.get("/api/v1/agent/model", async (c) => {
  const catalog = modelCatalog();
  const sessionModel = chatSessionModelEnabled();
  const chatId = c.req.query("chat")?.trim();
  if (!chatId) {
    // 全局默认思考档（2026-11-21）：设置页默认模型卡与 composer 全局回退显示共用。
    // 按当前全局模型的支持域 clamp 后下发，没设过 = off（与建档兜底同口径）。
    const globalLevels = currentThinkingLevels();
    return c.json({
      ...catalog,
      thinking: clampThinkingLevel(runtimeThinking() ?? "off", globalLevels),
      thinkingLevels: globalLevels,
      sessionModel,
    });
  }
  const chat = await openChat(chatId);
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);
  // 回滚开关关掉时，带 chat 也只回全局投影；前端据此把 pill 切回全局模式。
  if (!sessionModel) {
    return c.json({ ...catalog, default: catalog.current, session: false, sessionModel });
  }
  const info = await sessionModelInfo(chat);
  return c.json({
    ...catalog,
    current: info ? { providerId: info.provider, modelId: info.modelId } : catalog.current,
    // 支持域可能不含 off（如上游只给 low/high/max）：展示档一律 clamp 后回，避免回一个下游不能用的值。
    thinking: info ? clampThinkingLevel(info.thinking ?? "off", info.levels ?? []) : null,
    thinkingLevels: info?.levels ?? [],
    default: catalog.current,
    session: Boolean(info),
    sessionModel,
  });
});

/**
 * 运行时切换模型（2026-11-04，接口文档 §2.8）：改的是选择，env / 文件是默认；
 * 下一轮对话生效，校验与持久化都在 provider.ts 的 setRuntimeModel 里。
 */
app.post("/api/v1/agent/model", async (c) => {
  const body = (await c.req.json().catch(() => null)) as
    | { model?: unknown; modelId?: unknown; providerId?: unknown; thinking?: unknown }
    | null;
  // 兼容旧形状 `{model}`：不区分供应商时按默认供应商解析
  const legacy = typeof body?.model === "string" ? body.model.trim() : "";
  const modelId = typeof body?.modelId === "string" ? body.modelId.trim() : legacy;
  const providerId = typeof body?.providerId === "string" ? body.providerId.trim() : undefined;
  // 全局默认思考档（2026-11-21）：只带 thinking = 只改档不换模型；带模型则换完再设档。
  const wantsThinking = typeof body?.thinking === "string" && body.thinking.trim() !== "";
  const level = wantsThinking ? parseThinkingLevel(body) : null;
  if (wantsThinking && !level) {
    return c.json(
      { error: "bad_request", message: "thinking 只能是 off / minimal / low / medium / high / xhigh / max（旧 mode 兼容 fast / deep）" },
      400,
    );
  }
  if (!modelId) {
    if (wantsThinking) {
      const result = setRuntimeThinking(level!);
      if (!result.ok) {
        const status = result.reason === "llm_not_configured" ? 503 : 400;
        return c.json({ error: result.reason, message: result.message }, status);
      }
      console.log(`[model] 全局默认思考档 → ${result.thinking}`);
      return c.json({
        ok: true,
        provider: result.provider,
        model: result.model,
        thinking: result.thinking,
      });
    }
    return c.json({ error: "bad_request", message: "需要 modelId（或旧的 model）" }, 400);
  }

  const result = setRuntimeModel({ modelId, ...(providerId ? { providerId } : {}) });
  if (!result.ok) {
    const status = result.reason === "llm_not_configured" ? 503 : 400;
    return c.json({ error: result.reason, message: result.message }, status);
  }
  // 换模型时带档：设完模型再设档（按新模型支持域 clamp，域内最低支持档兜底）
  let applied: string | undefined;
  if (level) {
    const thinkingResult = setRuntimeThinking(level);
    applied = thinkingResult.ok ? thinkingResult.thinking : undefined;
  }
  // 模型 id / 供应商 id 不是对话内容，可以进日志
  console.log(`[model] 运行时切换 → ${result.provider}/${result.model}`);
  // 2026-11-04 D1：从没声明过档位的模型，切过去后后台探一遍（不阻塞本响应、不进响应体）。
  // 已声明 / faux / MODEL_PROBE_LEVELS=false 都在 provider.ts 内部直接挡掉。
  scheduleThinkingProbe(result.provider, result.model);
  // model / models 是旧字段（现有 web 与兼容层依赖），provider 是新增
  return c.json({
    ok: true,
    provider: result.provider,
    model: result.model,
    models: result.models,
    ...(applied ? { thinking: applied } : {}),
  });
});

/** 设置页投影（接口文档 §2.10）：比 composer 多 baseUrl / keyEnv，仍无密钥值 */
app.get("/api/v1/agent/providers", (c) => c.json(providerCatalog()));

/** 新增 / 更新供应商；`test:true` 不写文件。密钥只出现在 env 里，请求只带变量名。 */
app.post("/api/v1/agent/providers", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return c.json({ error: "bad_request", message: "需要 JSON 请求体" }, 400);
  }
  // 显式拒收密钥值字段（不是静默忽略）：这里只接受环境变量名
  for (const field of ["apiKey", "key", "headers"]) {
    if (field in body) {
      return c.json(
        { error: "secret_field_forbidden", message: `${field} 不允许出现：只填 keyEnv 变量名，值放 .env` },
        400,
      );
    }
  }
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const result = await saveProvider({
    id: text(body.id),
    previousId: text(body.previousId),
    name: text(body.name),
    baseUrl: text(body.baseUrl),
    keyEnv: text(body.keyEnv),
    models: body.models,
    modelsUrl: text(body.modelsUrl),
    test: body.test === true,
    modelMeta: body.modelMeta,
    modelThinkingLevels: body.modelThinkingLevels,
    modelApis: body.modelApis,
    defaultApi: body.defaultApi,
    allowEmptyModels: body.allowEmptyModels === true,
  });
  if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
  return c.json({
    ok: true,
    provider: result.provider,
    ...(result.message ? { message: result.message } : {}),
  });
});

/**
 * 临时预览上游模型清单（2026-12-13，接口文档 §2.10）：**不落盘、不记 Key**。
 * 放在 `:id` 路由之前；`models/preview` 是静态段，不会和 `:id` 冲突。
 * 鉴权沿用 `/api/v1/*` 中间件，不新增豁免。
 */
app.post("/api/v1/agent/providers/models/preview", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "bad_request", message: "需要 JSON 请求体" }, 400);
  }
  const result = await previewProviderModels({
    baseUrl: body.baseUrl,
    apiKey: body.apiKey,
    providerId: body.providerId,
  });
  if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
  // items = 同一批模型的 id + 推荐协议（2026-12-13 追加）；models 保留给旧客户端
  return c.json({ ok: true, models: result.models, items: result.items });
});

/**
 * 密钥直填（2026-11-05，接口文档 §2.10）：界面填的 API Key 落服务端密钥文件并热注入 env。
 * 响应只回变量名，**绝不回显密钥值**；providers.json 仍然只存 keyEnv。
 */
app.put("/api/v1/agent/providers/:id/secret", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { apiKey?: unknown } | null;
  const apiKey = typeof body?.apiKey === "string" ? body.apiKey : "";
  const result = setProviderSecret(c.req.param("id"), apiKey);
  if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
  return c.json({ ok: true, keyEnv: result.keyEnv });
});

/** 删除供应商：默认 / 在用 / 最后一家都可删（2026-11-23）；删默认后默认顺延到下一家（接口文档 §2.10） */
app.delete("/api/v1/agent/providers/:id", (c) => {
  const result = removeProvider(c.req.param("id"));
  if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
  return c.json({ ok: true });
});

/**
 * 单模型检测（2026-11-05 模型元数据方案）：只读，不写配置、不动密钥。
 * 允许检测尚未加入 models[] 的模型 id——添加流程本来就是先检测再添加。
 */
app.post("/api/v1/agent/providers/:id/models/detect", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { modelId?: unknown } | null;
  const modelId = typeof body?.modelId === "string" ? body.modelId : "";
  const result = await detectProviderModel(c.req.param("id"), modelId);
  if (!result.ok) return c.json({ error: result.error, message: result.message }, result.status);
  return c.json(result);
});

// ── 向量模型（2026-12-24 记忆语义召回；接口文档 §2.10）──────────────
/**
 * 向量模型设置：与对话 / 决策模型并列的第三类模型。
 *
 * - 配置落 `.data/embedding-model.json`，**只存变量名不存密钥**（AGENTS.md）；
 * - 响应与日志都不含密钥值；连通性测试失败只给脱敏短句，详情进服务端日志；
 * - 装配层（`assist.ts` / `memory-inject.ts`）本票不改：这里只负责"配得上、测得通"，
 *   真正的启用（建 provider、每轮 prepare、回填）由总管收口时接。
 */
const EMBEDDING_MODEL_CONFIG = ".data/embedding-model.json";
const EMBEDDING_MODEL_DEFAULTS: EmbeddingModelSettings = {
  enabled: false,
  baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  keyEnv: "DASHSCOPE_API_KEY",
  model: "text-embedding-v3",
  dimensions: 1024,
  topN: 40,
  threshold: 0.5,
};

function readEmbeddingModelSettings(): EmbeddingModelSettings {
  try {
    const parsed = EmbeddingModelSettingsSchema.safeParse(
      JSON.parse(readFileSync(EMBEDDING_MODEL_CONFIG, "utf8")),
    );
    if (parsed.success) return parsed.data;
    console.warn("[embedding-model] 配置不合法，回落到默认值");
  } catch {
    // 没配过 = 用默认值（首次打开设置页）
  }
  return { ...EMBEDDING_MODEL_DEFAULTS };
}

function embeddingModelView() {
  const settings = readEmbeddingModelSettings();
  return {
    ok: true as const,
    settings,
    hasKey: Boolean(process.env[settings.keyEnv]?.trim()),
    defaults: EMBEDDING_MODEL_DEFAULTS,
  };
}

/** 读设置（设置页投影）：不含任何密钥值，只给 `hasKey`。 */
app.get("/api/v1/agent/embedding-model", (c) => c.json(embeddingModelView()));

/** 保存设置；显式拒收密钥字段（只收 keyEnv 变量名）。 */
app.put("/api/v1/agent/embedding-model", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "bad_request", message: "需要 JSON 请求体" }, 400);
  }
  for (const field of ["apiKey", "key", "secret"]) {
    if (field in body) {
      return c.json(
        {
          error: "secret_field_forbidden",
          message: `${field} 不允许出现：只填 keyEnv 变量名，值放 .env`,
        },
        400,
      );
    }
  }
  const parsed = EmbeddingModelSettingsSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: "bad_request", message: parsed.error.issues[0]?.message ?? "设置不合法" },
      400,
    );
  }
  mkdirSync(dirname(EMBEDDING_MODEL_CONFIG), { recursive: true });
  writeFileSync(EMBEDDING_MODEL_CONFIG, `${JSON.stringify(parsed.data, null, 2)}\n`, "utf8");
  console.log(
    `[embedding-model] 已保存 model=${parsed.data.model} keyEnv=${parsed.data.keyEnv} enabled=${parsed.data.enabled}`,
  );
  return c.json(embeddingModelView());
});

/** 连通性测试：真调一次上游，返回维度与耗时；**不落盘、不回显密钥**。 */
app.post("/api/v1/agent/embedding-model/test", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  // 带请求体 = 测未保存的设置（设置页"先测再存"）；不带 = 测已保存的。
  const candidate =
    body && typeof body === "object" && !Array.isArray(body)
      ? EmbeddingModelSettingsSchema.safeParse(body)
      : null;
  const settings = candidate?.success ? candidate.data : readEmbeddingModelSettings();
  const apiKey = process.env[settings.keyEnv]?.trim() ?? "";
  if (!apiKey) {
    return c.json(
      { error: "missing_key", message: `环境变量 ${settings.keyEnv} 没有值：先在 .env 里配好` },
      400,
    );
  }
  const provider = createOpenAiEmbeddingProvider({
    baseUrl: settings.baseUrl,
    apiKey,
    model: settings.model,
    ...(settings.dimensions ? { dimensions: settings.dimensions } : {}),
    timeoutMs: 15_000,
  });
  const started = Date.now();
  try {
    const [vector] = await provider.embed(["记忆召回连通性测试"]);
    return c.json({
      ok: true,
      model: settings.model,
      dim: vector?.length ?? 0,
      latencyMs: Date.now() - started,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[embedding-model] 连通性测试失败 model=${settings.model}：${reason}`);
    return c.json(
      { error: "upstream_failed", message: "上游调用失败（详情见服务端日志）" },
      502,
    );
  }
});

}

