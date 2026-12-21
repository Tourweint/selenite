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
  type ChatKind,
  type DelegationPhase,
  type FinishReason,
  type ThinkingLevel,
  type TurnUsage,
} from "@lifediary/shared";
import { scopeKey } from "@lifediary/memory";
import { addReminder, applyChatMode, archiveChatGuarded, cancelReminder, chatKindOf, chatLastErrorEnabled, chatMetaSummary, chatWorkdirOf, clearChatLastError, pruneChatMetaOrphans, chatStream, chatTitles, configureTaskChat, contextUsageOf, externalChatIds, readChatLastError, truncateForEdit, listArchivedChats, listChats, listReminders, missingChats, openChat, openOrCreateChat, pinChat, readTranscript, reminderTaskById, renameChat, rescheduleReminder, restoreArchivedChats, sessionModelInfo, startChatCompaction, unarchiveChat, waitChatCompaction, searchTranscripts, stopChat, usageSummary } from "@lifediary/agent/agent/session.ts";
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
import { branchTaskConversation } from "./task-branch.ts";
// 任务会话统一只读投影（2026-12-15 档 1 单一事实源；档 4 删除旧投影开关）：
// 按票的 store 分发 main / host / pool / external / legacy_display。
import { readTaskTranscript } from "./host-transcript.ts";
import { locateTaskSessions } from "./task-transcript-route.ts";
import { latestWritePlanOf } from "@lifediary/agent/agent/session-transcript.ts";
import type { TaskPlan } from "@lifediary/shared";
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

import { chatEventStoreOf } from "./chat-event-store.ts";
import { streamMock } from "./mock-chat-stream.ts";
import { firstUserLineOf, appendBranchEntries } from "./chat-branch-append.ts";
import { parseThinkingLevel } from "./thinking-level.ts";
function handoffMemoryOf(internalId: number): HandoffMemory {
  if (!memoryEngine) return { enabled: false, scope: "", items: [] };
  const scope = scopeKey(preferenceScopeOf(internalId));
  try {
    const records = memoryEngine.list({ scopes: [scope], limit: 200 });
    const items = records
      .filter((record) => record.kind === "preference" || record.kind === "experience")
      .slice(0, HANDOFF_MEMORY_LIMIT)
      .map((record) => ({ kind: record.kind, content: record.content }));
    return { enabled: true, scope, items };
  } catch {
    // 只给枚举级说明：原始错误可能带上路径 / 正文
    console.warn("[export] 记忆摘要读取失败（本次不带记忆）");
    return { enabled: true, scope, items: [], note: "服务端读取记忆失败" };
  }
}

export function mountAgentChatMainApi(app: Hono): void {
/**
 * 附件上传（2026-11-13 附件走路径）：浏览器拿不到真实路径，收字节落盘、回服务端路径。
 *
 * 壳里不走这里（原生选择器直接给绝对路径，零拷贝）。`AGENT_FILE_ATTACHMENTS=false`
 * 时整条路由 404，`/agent/policy` 的 `fileAttachments` 同步为 false。
 * 响应只回路径/名字/字节，不回内容；日志只记数量（见 attachment-files.ts）。
 */
app.post("/api/v1/agent/attachments", async (c) => {
  if (!fileAttachmentsEnabled()) {
    return c.json(
      { error: "not_found", message: "文件附件未启用（AGENT_FILE_ATTACHMENTS=false）" },
      404,
    );
  }
  const body = (await c.req.json().catch(() => null)) as
    | { name?: unknown; mimeType?: unknown; data?: unknown }
    | null;
  const result = saveUploadedAttachment(body ?? {});
  if (!result.ok) {
    return c.json({ error: result.error, message: result.message }, result.status);
  }
  return c.json({ ok: true, file: result.file });
});

// 一轮真正收尾的统一动作在 `agent/settled.ts`（2026-11-08 批 10-A 下沉）：
// 普通轮 / 编辑重发 / 审批续跑共用；观察层在本文件启动处注入（见 setTurnSettledObserver）。
app.post("/api/v1/agent/chat", async (c) => {
  const raw = await c.req.json().catch(() => null);
  const parsed = ChatRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: "bad_request", issues: parsed.error.issues }, 400);
  }
  const request = parsed.data;

  // 附件口径（2026-11-08 扫尾批 4a）：先判开关，再拼内容。
  // 开关关着时**只拦分段请求**；纯字符串老客户端逐字节不变。
  const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
  if (!attachmentsEnabled() && lastUser && typeof lastUser.content !== "string") {
    return c.json(
      {
        error: "attachments_disabled",
        message: "附件已关闭（AGENT_ATTACHMENTS=false），请只发文字",
      },
      400,
    );
  }
  const assembled = assembleUserContent(lastUser?.content ?? "");
  if (!assembled.ok) {
    return c.json({ error: "bad_request", message: assembled.message }, 400);
  }
  const lastUserText = assembled.value.text;

  // 未配置模型时走 mock：链路能验证，但不建会话、不写库。
  if (!readLlmConfig()) {
    return streamMock(c, lastUserText);
  }

  // 会话 id 只能由服务端发出去：不带 = 新建，带了就必须是发过的那个。
  // durable 内部用的是自增整数，对外仍然映射成 uuid —— 整数猜得到，uuid 猜不到。
  const requestedId = request.conversationId;
  // 2026-12-15 档 3：任务会话（任何 store：main / host / pool / external）都是只读执行
  // 地址，不能直接对话 / 编辑。任务线程的人话只走两条既有通道：运行中
  // `POST /agent/delegations/:id/message`（steer / followUp），结束后
  // `POST /tickets/:id/say`（续跑）。这里明确拒绝，不新造排队状态。
  if (requestedId?.startsWith(TASK_CONVERSATION_PREFIX)) {
    return c.json(
      {
        error: "task_conversation_read_only",
        message:
          "任务会话是执行会话，不能直接对话。运行中请用任务页插话（steer / 排队），结束后请用任务回话。",
      },
      400,
    );
  }
  // 普通助手会话（2026-11-06 B2 回滚开关；2026-11-23 起默认关 = 产品退役）：
  // 只拦**新建**；已经落盘的 worker 保持原身份、照旧可读可续。前端已无任何新建入口，
  // 这道闸只兜外部客户端 / 旧深链，临时恢复把它开成 true 即可。
  if (!requestedId && request.chatKind === "worker" && !workerChatEnabled()) {
    return c.json(
      {
        error: "worker_chat_disabled",
        message: "普通助手会话已退役；新活请走「新建任务」（派给池）。要临时恢复旧入口，把 WORKER_CHAT_ENABLED 开成 true。",
      },
      400,
    );
  }
  // 新建时直接选目录（2026-11-17）：只认新建分支；续话带目录一概拒——
  // cwd 是创建时的快照，中途换目录会让模型前后的相对路径指向两个地方。
  let chatDir: ChatDirPick | undefined;
  //（CHAT_DIR_PICK 回滚开关 2026-11-21 退役，dirPath 恒收。）
  if (request.dirPath) {
    if (requestedId) {
      return c.json(
        { error: "bad_dir", message: "已有会话不能改工作目录；换目录请新建会话" },
        400,
      );
    }
    if (request.chatKind !== "worker") {
      return c.json({ error: "bad_dir", message: "只有 worker 会话需要工作目录" }, 400);
    }
    const pick = resolveChatDir(request.dirPath, projectsStore());
    if (!pick.ok) return c.json({ error: "bad_dir", message: pick.message }, 400);
    chatDir = pick.pick;
  }
  // 2026-11-19 会话级模型切换：新建会话可带一次模型选择；不传 = 服务端读全局默认。
  // 续话带 model 忽略（已有会话请走 POST /agent/chat/:id/model），不隐式改这条会话。
  // 2026-11-21 思考档兜底链：请求显式档（composer 拨盘）> 屏选模型里的档
  // > 全局默认思考档 > off。只带 thinking 没带 model 也按全局模型建档。
  let initialModel: { provider: string; modelId: string } | undefined;
  if (!requestedId && !isFaux() && chatSessionModelEnabled() && (request.model || request.thinking)) {
    const config = readLlmConfig();
    const providerId = request.model?.providerId ?? config?.model.provider;
    const baseModelId = request.model?.modelId ?? config?.model.modelId;
    if (providerId && baseModelId) {
      const levels = thinkingLevelsFor(providerId, baseModelId);
      const level = clampThinkingLevel(
        request.thinking ?? request.model?.thinking ?? runtimeThinking() ?? "off",
        levels,
      );
      try {
        initialModel = chatModelRefFor(providerId, baseModelId, level);
      } catch (error) {
        return c.json(
          {
            error: "bad_model",
            message: error instanceof Error ? error.message : "模型不可用",
          },
          400,
        );
      }
    }
  }
  let chat = await openChat(
    requestedId,
    initialModel,
    // 种类只在新建分支采用：续话不能靠这个字段改身份（下面另有不匹配校验）
    requestedId ? undefined : request.chatKind,
    chatDir,
  ).catch((error: unknown) => {
    console.error(`[chat] 打开会话失败: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  if (!chat) {
    return c.json({ error: "unknown_conversation", message: "会话不存在，请不带 conversationId 新建" }, 404);
  }

  if (requestedId) {
    const kind = await chatKindOf(chat);
    // 续话带不匹配的种类：400，不隐式改身份（2026-11-06 B2）
    if (request.chatKind && request.chatKind !== kind) {
      return c.json(
        { error: "chat_kind_mismatch", message: "该会话的种类已确定，不可通过续话更改" },
        400,
      );
    }
    // 主聊天续执事专线（2026-11-06 B2）：提交前对齐身份；暂停/归档不许继续跑。
    // 2026-11-17 批1：按链接角色分流——side 对齐这条副会话本身，不再折回 canonical；
    // canonical / group / routine 仍走原来的 partnerIdOfSession → ensurePartnerSession。
    if (kind === "partner" && COMPANIONS_ENABLED) {
      const store = partnersStore();
      const link = store.linkOfSession(chat.internalId);
      const plan = partnerContinuePlan(link?.role ?? null, sideSessionsEnabled());
      if (plan === "side") {
        const ok = await alignPartnerSideSession(chat, link!.partnerId).catch(() => false);
        if (!ok) {
          return c.json(
            { error: "partner_inactive", message: "执事当前是暂停或归档状态，先恢复再继续" },
            409,
          );
        }
      } else if (plan === "reject") {
        return c.json({ error: "side_session_disabled", message: "副会话已关闭" }, 409);
      } else {
        const partnerId = store.partnerIdOfSession(chat.internalId);
        if (partnerId) {
          const aligned = await ensurePartnerSession(partnerId).catch(() => null);
          if (!aligned) {
            return c.json(
              { error: "partner_inactive", message: "执事当前是暂停或归档状态，先恢复再继续" },
              409,
            );
          }
          chat = aligned;
        }
      }
    }
  }

  return streamSSE(c, async (stream) => {
    const id = crypto.randomUUID();

    // 时间线账（2026-11-17）：把本轮单号登记给内部会话 id，钩子按内部 id 挂事件。
    // 与 SSE start/done.id 是同一个 uuid——日志和对外帧共用单号，搜一个号看全一轮。
    beginTurn(chat.internalId, id);
    recordTimelineEvent({ turnId: id, conversationId: chat.internalId, kind: "start" });

    // seq 链（2026-11-04 seq 方案）：先落库再外发。落库失败的帧不外发——
    // 宁可客户端重拉，也不发"承诺过却补不回来"的帧。开关关着时 store 为空，退回直发。
    // 注意落库的是**带 seq 的帧**：重放出来必须和实发的一模一样（http 探针 §13 实测踩过）。
    const eventStore = chatEventStoreOf();
    // 看门狗（2026-11-09）：每帧记一次"最后事件时刻"，流结束移出跟踪。
    const stallWatch = stallWatchdog();
    const nextSeq = eventStore ? () => eventStore.nextSeq(chat.internalId) : null;
    const send = async (event: ChatEvent) => {
      stallWatch.note(chat.internalId, event.type);
      if (eventStore && nextSeq) {
        const seq = nextSeq();
        const stamped = { ...event, seq } as ChatEvent;
        await eventStore.append(chat.internalId, seq, stamped);
        await stream.writeSSE({ data: JSON.stringify(stamped) });
        return;
      }
      await stream.writeSSE({ data: JSON.stringify(event) });
    };

    const startedAt = Date.now();
    let chars = 0;
    // 这里只说"这条流怎么结束的"，不代表那一轮怎么结束的
    let streamEnd: FinishReason = "stop";
    // chatStream 在收尾时吐的内部用量事件，挂到 done.usage 上（2026-11-04 批次一）
    let turnUsage: TurnUsage | undefined;
    // 目标模式（2026-11-25）轮末结算要的两个数：回复原文（看末行标记）与工具调用数。
    // 开关关着时 settleGoalForChat 第一行就返回，这两个变量只是白累计，不影响输出。
    const replyPieces: string[] = [];
    let toolStarts = 0;

    await send({ type: "start", id, conversationId: chat.externalId });

    // 受限档下 read 也限根（2026-11-20），但用户附上来的文件必须能读：
    // 当前消息 + 上行历史里的附件路径记进本会话白名单（只放行 read，不放行写）。
    noteSessionFiles(chat.internalId, [
      ...(assembled.value.files ?? []).map((file) => file.path),
      // 上行历史里的文件在 content 分段里（`type: "file"`），没有顶层 files 字段
      ...request.messages.flatMap((message) =>
        typeof message.content === "string"
          ? []
          : message.content.flatMap((part) => (part.type === "file" ? [part.path] : [])),
      ),
    ]);

    try {
      for await (const event of chatStream({
        conversation: chat.conversation,
        text: lastUserText,
        // 带图才给 parts；纯文本仍走字符串（老链路形状不变）
        ...(assembled.value.parts ? { parts: assembled.value.parts } : {}),
        requestId: request.requestId,
        // 忙时投递方式（2026-11-07 消息即引导；2026-11-19 插话统一 批1 改缺省）：
        // 不传 = 服务端缺省 steer（插进当前轮），AGENT_STEER_DEFAULT=false 回排队旧口径；
        // 客户端显式传值时按传的算，缺省值收口在 userInputSubmission。
        ...(request.whenBusy ? { whenBusy: request.whenBusy } : {}),
        // 记忆挂在"这一轮真的结束"上，不挂在"这条流结束"上：
        // 用户关掉界面之后它还会跑完，那一轮的记忆照样得写。
        onSettled: turnSettledHandler(chat, request.messages),
      })) {
        // 客户端走了：只停止推送。那一轮还在服务端跑完并落库，
        // 下次打开用 GET .../messages 拿回来。
        if (stream.aborted) {
          streamEnd = "aborted";
          break;
        }
        if (event.type === "tool" && event.status === "start") toolStarts += 1;
        if (
          event.type === "progress" ||
          event.type === "tool" ||
          // 2026-11-03：派单进度与「需要你」也透传。前端靠 ticketId/domain/phase
          // 把多张单分开归并；老客户端按 type 分发，认不出的类型直接忽略。
          event.type === "delegate" ||
          event.type === "attention" ||
          // 决策上报（2026-11-19 批2）：worker 跑动中 escalate，派活方会话出上报卡
          event.type === "escalation" ||
          // 审批（2026-11-04 批次二）：写类工具等客户端答复，属纯增量事件
          event.type === "approval" ||
          // 思考正文增量（2026-11-04 批次一），同属纯增量事件
          event.type === "thinking" ||
          // 系统提示行（2026-11-07 消息即引导）：插话/排队的诚实回执。
          // 对外帧 shape 与群聊的 notice 一致，老客户端按 type 忽略即可。
          event.type === "notice" ||
          // Agent 消息现场推送（2026-12-08 P1）：消息本体已落 transcript，
          // 这一帧只负责立刻画出来；老客户端按 type 忽略。
          event.type === "agent_message"
        ) {
          await send(event as unknown as ChatEvent);
          continue;
        }
        if (event.type === "delta") {
          chars += event.text.length;
          replyPieces.push(event.text);
          await send({ type: "delta", text: event.text });
          continue;
        }
        // 本轮 token 用量（内部事件）：不单独发帧，挂到收尾的 done.usage 上
        if (event.type === "usage") {
          turnUsage = event.usage;
          recordTimelineEvent({
            turnId: id,
            conversationId: chat.internalId,
            kind: "usage",
            count: event.usage.input + event.usage.output + event.usage.cacheRead,
          });
          continue;
        }
        // 工具调用撞上限 / 一轮没给出回答（批 32）：都透成 error 帧。
        // `code`（稳定类别）与 `detail`（已脱敏摘要）跟着 unanswered 一起带给前端，
        // 供错误卡决定措辞与「详情」小窗内容；老客户端多收两个可选字段无害。
        streamEnd = "error";
        const described =
          event.type === "unanswered" ? { code: event.code, detail: event.detail } : {};
        // 时间线只记错误类别枚举（event.code 已脱敏），detail 正文绝不入账。
        recordTimelineEvent({
          turnId: id,
          conversationId: chat.internalId,
          kind: "error",
          name: event.type === "unanswered" ? event.code : "stream_error",
        });
        await send({
          type: "error",
          message: event.message,
          ...described,
        }).catch(() => undefined);
      }
    } catch (error) {
      streamEnd = "error";
      const detail = error instanceof Error ? error.message : String(error);
      // 时间线只记错误类别枚举，绝不记原始 message（可能带上游地址 / key 片段）。
      recordTimelineEvent({ turnId: id, conversationId: chat.internalId, kind: "error", name: "model_error" });
      // 原始错误只进服务端日志：里面可能带上游地址甚至 key 片段。
      console.error(`[chat ${id}] 生成失败: ${detail}`);
      // 这里的 detail 是异常 message（服务端内部错误，非上游原文），照旧脱敏后下发
      const described = describeStreamError("model_error", detail);
      await send({
        type: "error",
        message: described?.message ?? "生成失败，请稍后重试",
        ...(described?.code ? { code: described.code } : {}),
        ...(described?.detail ? { detail: described.detail } : {}),
      }).catch(() => undefined);
    }

    // 客户端已断开时这里会抛，属正常路径，吞掉。
    await send({
      type: "done",
      id,
      finishReason: streamEnd,
      ...(turnUsage ? { usage: turnUsage } : {}),
    }).catch(() => undefined);

    // 时间线收尾：结束状态 + 字数 + 耗时（都是枚举/数字，无正文）。
    recordTimelineEvent({
      turnId: id,
      conversationId: chat.internalId,
      kind: "done",
      name: streamEnd,
      ms: Date.now() - startedAt,
      chars,
    });

    // 目标模式（2026-11-25）：这一轮真跑完了（stop）才结算；出错 / 被打断的那一轮不结算，
    // 等下一次轮末。不 await——结算与排续跑不该拖住这条流的收尾。
    if (streamEnd === "stop") {
      void settleGoalForChat(chat, {
        replyText: replyPieces.join(""),
        toolCalls: toolStarts,
        ...(turnUsage ? { usage: turnUsage } : {}),
      });
    }
    // 只记行数/字数/耗时 —— 日志里绝不出现对话内容。
    console.log(
      `[chat ${id}] stream=${streamEnd} chars=${chars} ms=${Date.now() - startedAt}`,
    );
    // 这一轮的流结束（正常 / 报错 / 客户端断开），移出卡死跟踪。
    stallWatch.finish(chat.internalId);
  });
});

}

export function mountAgentChatEditApi(app: Hono): void {
/**
 * 编辑重发（2026-11-08 扫尾批 4a；2026-12-02 改为会话内截断）。
 *
 * `POST .../chat/:conversationId/edit`，body `{ messageId, text }`：
 * 校验消息属于本会话且是 user（会话在跑 → 409）→ 在同一会话里写一条 head marker，
 * 把 active range 截到**该条之前**（内核 append-only 的原生 head 能力，账本不删）→
 * 走 `chatStream` 主链路提交新文本 → `202 {ok:true}`。
 *
 * 旧会话就是当前会话：不新建、不切换；被编辑的那条及其后的回答从模型上下文与
 * `GET /messages` 中一起消失（账本里仍保留，但不可见）。这与 ZCode 的 rewind 同思路：
 * 持久层留旧分支，读取方只投影 active branch。
 *
 * 提交在后台消费同一条 `chatStream`：记忆抽取挂在 onSettled 上，与 `/chat` 完全同一套；
 * 客户端拿到 202 后原地重读当前会话即可。
 * 回滚：`AGENT_EDIT_RESEND=false` → 端点 404（见接口文档 §6）。
 */
app.post("/api/v1/agent/chat/:conversationId/edit", async (c) => {
  // 回滚开关：关着一律 404（"未启用"，与其它能力端点同口径）
  if (!editResendEnabled()) return c.json({ error: "not_found" }, 404);
  // 2026-12-15 档 3：任务会话一律拒绝编辑（任何 store）；服务端与前端同步禁用入口。
  if (c.req.param("conversationId").startsWith(TASK_CONVERSATION_PREFIX)) {
    return c.json(
      {
        error: "task_conversation_read_only",
        message:
          "任务会话是执行会话，不能编辑重发。运行中请用任务页插话（steer / 排队），结束后请用任务回话。",
      },
      400,
    );
  }
  if (!readLlmConfig()) return c.json({ ok: false, reason: "llm_not_configured" }, 503);

  const body = (await c.req.json().catch(() => null)) as
    | { messageId?: unknown; text?: unknown }
    | null;
  const messageId = typeof body?.messageId === "string" ? body.messageId.trim() : "";
  const text = typeof body?.text === "string" ? body.text : "";
  if (!messageId || !text.trim()) {
    return c.json({ error: "bad_request", message: "需要 messageId 和 text" }, 400);
  }

  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);

  const cut = await truncateForEdit(chat, messageId);
  if (!cut.ok) {
    return c.json({ error: cut.error, message: cut.message }, cut.status);
  }

  // 后台跑完整一轮：客户端断开/不读都不影响它跑完并落库（与 /chat 同语义）。
  void (async () => {
    try {
      for await (const _event of chatStream({
        conversation: chat.conversation,
        text,
        onSettled: turnSettledHandler(chat, [{ role: "user", content: text }]),
      })) {
        // 编辑没有客户端读这条流：事件只为驱动主链路，丢弃即可
      }
    } catch (error) {
      // 原始错误只进服务端日志（可能带上游地址）
      console.error(
        `[edit ${chat.externalId}] 生成失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  })();

  return c.json({ ok: true }, 202);
});

}

export function mountAgentChatBranchesApi(app: Hono): void {
/**
 * `POST .../chat/:conversationId/branches`，body `{ atMessageId, title? }`（2026-11-17 批3a）。
 *
 * 从某条**助手回答**另开一支：复制源会话从 1 到该回答的全部条目（usage 清零、
 * compaction head 重映射）到一条新会话；源会话只读、不改。
 * 执事会话的新分支 = 同一人设下的 side 会话（走 createPartnerSideSession，身份/记忆/项目照旧）；
 * worker / chief 则建一条独立会话并继承种类 / 项目 / 工作目录 / 模型。
 * 返回 `{ok:true, conversationId, entries}`；不写消息、不跑模型（分叉点就是最后一条）。
 */
app.post("/api/v1/agent/chat/:conversationId/branches", async (c) => {
  // 会话分叉回滚开关（2026-11-18 插件清单）：false → 404；前端按 /agent/policy 的 chatBranch 收起入口。
  if (!chatBranchEnabled()) {
    return c.json({ error: "chat_branch_disabled", message: "会话分叉已关闭（CHAT_BRANCH_ENABLED=false）" }, 404);
  }
  const body = (await c.req.json().catch(() => null)) as
    | { atMessageId?: unknown; title?: unknown }
    | null;
  const atMessageId = typeof body?.atMessageId === "string" ? body.atMessageId.trim() : "";
  if (!atMessageId) {
    return c.json({ error: "bad_request", message: "需要 atMessageId" }, 400);
  }
  const title = typeof body?.title === "string" ? body.title.trim().slice(0, 80) : "";
  const conversationId = c.req.param("conversationId");
  // 2026-12-15 档 3：任务会话分支（按 store 只读源 entries → 主库普通 worker 副本）。
  if (conversationId.startsWith(TASK_CONVERSATION_PREFIX)) {
    const result = await branchTaskConversation({ conversationId, atMessageId, title });
    if (!result.ok) {
      return c.json({ error: result.error, message: result.message }, result.status);
    }
    return c.json({ ok: true, conversationId: result.conversationId, entries: result.entries });
  }

  const chat = await openChat(conversationId);
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);
  if (await conversationIsBusy(chat.conversation)) {
    return c.json({ error: "conversation_busy", message: "这一轮还在跑，等它结束再分叉" }, 409);
  }

  const view = await chat.conversation.context(CTX);
  const index = view.entries.findIndex(
    (entry) =>
      entry.kind === "pi.assistant" &&
      messageIdOf(chat.externalId, Number(entry.id)) === atMessageId,
  );
  if (index < 0) {
    return c.json({ error: "branch_point_not_found", message: "这条回答不在这个会话里" }, 400);
  }
  const planned = planBranchCopy(view.entries as Parameters<typeof planBranchCopy>[0], index);
  if (!planned.ok) {
    const errorOf = {
      not_assistant: "branch_point_not_found",
      empty: "branch_point_empty",
      too_large: "branch_too_large",
    } as const;
    return c.json({ error: errorOf[planned.reason], message: planned.message }, 400);
  }

  const harness = await getHarness();
  const sourceAgent = await chat.conversation.agent(CTX);
  // 来源标题：用户改过名优先；没改过取首句首行（否则来源行只能写「一条会话」）。
  const sourceTitle = chatTitles()[chat.externalId] || firstUserLineOf(view.entries) || undefined;
  const origin = {
    source: chat.externalId,
    ...(sourceTitle ? { sourceTitle } : {}),
    at: Date.now(),
    // 分叉点（2026-11-17 画板批）：画板靠它把副本的第一张问卡挂回母会话那张答卡；
    // 老数据没有这个字段，画板按时间戳兜底。
    atMessageId,
  };
  const link = partnersStore().linkOfSession(chat.internalId);
  // 群成员 / 例行专线不能分支：落到下面的 worker/chief 会把它复制成一条总管会话，
  // 身份（群成员轮次 / 例行归属）就丢了（2026-11-17 批3b）。
  if (link && link.role !== "canonical" && link.role !== "side") {
    return c.json({ error: "branch_not_supported", message: "这类会话不能分支" }, 400);
  }
  const isPartnerLine = link && (link.role === "canonical" || link.role === "side");

  // 执事分支 = 新建 side：插件关时必须明确说"副会话已关闭"，不能落到看似的 partner_inactive。
  if (isPartnerLine && !sideSessionsEnabled()) {
    return c.json({ error: "side_sessions_disabled", message: "副会话已关闭" }, 400);
  }

  let destinationId: string;
  if (isPartnerLine && link) {
    // 执事：同一人设下新建 side 会话（内部已对齐身份、钉工作目录、登记链接）
    const dest = await createPartnerSideSession(link.partnerId);
    if (!dest) {
      return c.json({ error: "partner_inactive", message: "执事当前不可用，先恢复再分叉" }, 409);
    }
    destinationId = dest.externalId;
    await dest.conversation.commit(async (tx) => {
      await appendBranchEntries(tx, Number(dest.conversation.id), planned.plan);
      const origins = await tx.doc(ChatOrigins);
      origins.byExternal[dest.externalId] = origin;
    }, CTX);
  } else {
    // worker / chief：新建独立会话，init 同一事务里落映射表 + 复制条目 + 来源
    const externalId = crypto.randomUUID();
    const kind = (await chatKindOf(chat)) === "worker" ? "worker" : "chief";
    const sourceProjectId =
      kind === "worker"
        ? (await harness.snapshot(ChatProjects, CTX))?.byInternal?.[String(chat.internalId)]
        : undefined;
    const init = async (tx: Tx, conversationId: number) => {
      const chats = await tx.doc(ChatsDoc);
      chats.byExternal[externalId] = Number(conversationId);
      const kinds = await tx.doc(ChatKindsDoc);
      kinds.byInternal[String(conversationId)] = kind;
      if (sourceProjectId) {
        const projects = await tx.doc(ChatProjects);
        projects.byInternal[String(conversationId)] = sourceProjectId;
      }
      await appendBranchEntries(tx, conversationId, planned.plan);
      const origins = await tx.doc(ChatOrigins);
      origins.byExternal[externalId] = origin;
    };
    const conversation = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        // 同模型（含思考档后缀），不回到默认模型
        agent: { model: sourceAgent.model },
        init,
      },
      CTX,
    );
    destinationId = externalId;
    // cwd 继承：读得到才写（与 openChat 的会话绑定即快照同口径）
    if (sourceAgent.cwd) {
      try {
        await conversation.configure({ cwd: sourceAgent.cwd }, CTX);
      } catch (error) {
        console.warn(
          `[branch] 工作目录继承失败，按回落处理: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  // 副本默认带「副本 · <来源标题>」，否则列表里两条会话同名，只能靠来源行分。
  renameChat(destinationId, title || `副本 · ${sourceTitle || "一条会话"}`);
  console.log(
    `[branch] ${chat.externalId} → ${destinationId}：复制 ${planned.plan.count} 条` +
      (planned.plan.flattenedCompaction
        ? `，展平前向压缩 ${planned.plan.flattenedCompaction} 条`
        : "") +
      (planned.plan.droppedCompaction
        ? `，丢弃失效压缩 ${planned.plan.droppedCompaction} 条`
        : "") +
      (planned.plan.editRemaps.length ? `，重映射上下文覆盖 ${planned.plan.editRemaps.length} 条` : ""),
  );
  return c.json({ ok: true, conversationId: destinationId, entries: planned.plan.count });
});

}

export function mountAgentChatReadApi(app: Hono): void {
/**
 * 读会话历史。
 *
 * 一轮对话现在可以在没有客户端看着的情况下跑完，所以客户端下次打开必须能把结果拉回来 ——
 * 否则"关掉界面它照样跑完"对用户没有意义。
 *
 * `sinceSeq`（2026-11-04 seq 方案）：带上后响应多 `fromSeq` + `events`（seq > sinceSeq 的
 * 已落库帧），断线重连的客户端据此补帧。`fromSeq > sinceSeq + 1` = 窗口滑过，须全量重建。
 * 不带时响应形状与改动前完全一致；回滚开关关着时同样忽略。
 *
 * 分页（2026-11-13 方案「按天分组·上滑加载」）：可选 `page=1` / `before=<不透明游标>`，
 * 任一出现即走倒序游标分页 —— 服务端只读这一页 entry，响应多 `hasMore` / `nextBefore`。
 * **两个参数都不带时行为与改动前逐字一致**（手机端零改动）。
 *（CHAT_HISTORY_PAGING_ENABLED 回滚开关 2026-11-21 退役，分页恒生效。）
 */
/** 任务会话执行中（按票面状态推导；2026-12-15 档 1 不再依赖主库展示会话存在）。 */
function taskConversationRunning(workRoot: string, ticketId: string): boolean {
	const found = findTicket(workRoot, ticketId);
	if (!found) return false;
	try {
		const status = String(found.ticket.status ?? "");
		return ["received", "planning", "dispatching", "running"].includes(status);
	} finally {
		found.store.close();
	}
}

app.get("/api/v1/agent/chat/:conversationId/messages", async (c) => {
  if (!readLlmConfig()) return c.json({ messages: [] });

  const conversationId = c.req.param("conversationId");
  const beforeRaw = c.req.query("before");
  const paged = c.req.query("page") === "1" || (beforeRaw ?? "") !== "";
  const chat = await openChat(conversationId);
  const isTask = conversationId.startsWith(TASK_CONVERSATION_PREFIX);
  const ticketId = isTask ? conversationId.slice(TASK_CONVERSATION_PREFIX.length) : "";

  let messages: Awaited<ReturnType<typeof readTranscript>>;
  /** 分页模式才带；空对象 spread 后老响应形状不变 */
  const pageFields: { hasMore?: boolean; nextBefore?: string } = {};
  let taskPlan: TaskPlan | undefined;
  let running = false;
  let allowSinceReplay = true;

  if (isTask) {
    const workRoot = chancellorWorkRoot();
    const route = locateTaskSessions(workRoot, ticketId);
    const routeStore = route.ok ? route.store : null;
    const mainLike =
      routeStore === "main" ||
      routeStore === "external" ||
      routeStore === "legacy_display";
    // 主库任务会话保留分页 / 补帧；host / pool 只读投影只支持非分页 limit 尾部。
    if (paged && mainLike && chat) {
      const limitRaw = c.req.query("limit");
      const limit =
        limitRaw === undefined || limitRaw === "" ? HISTORY_PAGE_DEFAULT : Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE_MAX) {
        return c.json(
          { error: "bad_request", message: `limit 必须是 1..${HISTORY_PAGE_MAX} 的整数` },
          400,
        );
      }
      let beforeMaxEntryId: number | undefined;
      if ((beforeRaw ?? "") !== "") {
        const decoded = decodeHistoryCursor(chat.externalId, beforeRaw as string);
        if (decoded === null) {
          return c.json({ error: "bad_request", message: "before 游标无效" }, 400);
        }
        beforeMaxEntryId = decoded;
      }
      const page = await readTranscriptPage(chat, {
        limit,
        ...(beforeMaxEntryId === undefined ? {} : { beforeMaxEntryId }),
      });
      messages = page.messages;
      pageFields.hasMore = page.hasMore;
      if (page.nextBefore) pageFields.nextBefore = page.nextBefore;
      const view = await chat.conversation.context(CTX);
      taskPlan = latestWritePlanOf(view.entries);
    } else {
      const rawLimit = Number(c.req.query("limit") ?? 50);
      const bounded = Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50;
      const result = await readTaskTranscript({
        workRoot,
        ticketId,
        limit: bounded > 0 ? bounded : 0,
      });
      if (!result.ok) {
        return c.json({ error: "unknown_conversation", reason: result.reason }, 404);
      }
      messages = result.messages;
      taskPlan = result.taskPlan;
    }
    running = taskConversationRunning(workRoot, ticketId);
    if (mainLike && chat) {
      running =
        running || (await conversationIsBusy(chat.conversation).catch(() => false));
    }
    allowSinceReplay = mainLike && Boolean(chat);
  } else {
    if (!chat) return c.json({ error: "unknown_conversation" }, 404);
    if (paged) {
      const limitRaw = c.req.query("limit");
      const limit =
        limitRaw === undefined || limitRaw === "" ? HISTORY_PAGE_DEFAULT : Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE_MAX) {
        return c.json(
          { error: "bad_request", message: `limit 必须是 1..${HISTORY_PAGE_MAX} 的整数` },
          400,
        );
      }
      let beforeMaxEntryId: number | undefined;
      if ((beforeRaw ?? "") !== "") {
        const decoded = decodeHistoryCursor(chat.externalId, beforeRaw as string);
        if (decoded === null) {
          return c.json({ error: "bad_request", message: "before 游标无效" }, 400);
        }
        beforeMaxEntryId = decoded;
      }
      const page = await readTranscriptPage(chat, {
        limit,
        ...(beforeMaxEntryId === undefined ? {} : { beforeMaxEntryId }),
      });
      messages = page.messages;
      pageFields.hasMore = page.hasMore;
      if (page.nextBefore) pageFields.nextBefore = page.nextBefore;
    } else {
      const limit = Number(c.req.query("limit") ?? 50);
      const bounded = Number.isFinite(limit) ? limit : 50;
      messages = await readTranscript(chat, bounded);
    }
    running = await conversationIsBusy(chat.conversation).catch(() => false);
  }
  // 会话种类（2026-11-06 B2）：前端据此恢复"普通 worker / 总管"身份，不按 id 猜；
  // 只读执行源（主库无展示会话）时任务会话身份仍是 task。
  const chatKind = chat ? await chatKindOf(chat) : "task";
  // 分支来源（2026-11-17 批3b，纯增量）：只有副本会话才有；分页 / 全量与补帧两条路都带。
  const origin = chat
    ? (await (await getHarness()).snapshot(ChatOrigins, CTX))?.byExternal?.[chat.externalId]
    : undefined;
  // 会话工作归属（2026-11-18，纯增量）：只给普通 worker 会话，输入框左下角只读标签用。
  // 开关关着 = 不下发（回滚到旧响应形状）；总管 / 执事 / 任务专线不带。
  const chatWorkdir =
    chat && chatKind === "worker" && chatProjectLabelEnabled() ? await chatWorkdirOf(chat) : null;
  // 会话最后一次错误（2026-12-08 方案《会话错误持久化》）：刷新 / 重开会话时前端据此
  // 恢复同一张错误卡，直到下一次正常回合成功或用户主动关掉。没有错误 / 开关关着 = 不带字段。
  const lastError = chat
    ? await readChatLastError(chat.internalId).catch(() => undefined)
    : undefined;

  const sinceRaw = c.req.query("sinceSeq");
  const eventStore = chatEventStoreOf();
  // 投影-only（没有展示会话）没有可补的帧存储：直接回全量，客户端按重建处理。
  if (
    sinceRaw === undefined ||
    sinceRaw === "" ||
    !eventStore ||
    !chat ||
    !allowSinceReplay
  ) {
    return c.json({
      conversationId: chat?.externalId ?? conversationId,
      messages,
      ...(taskPlan ? { taskPlan } : {}),
      chatKind,
      running,
      ...(lastError ? { lastError } : {}),
      ...pageFields,
      ...(origin ? { origin } : {}),
      ...(chatWorkdir ? { chatWorkdir } : {}),
    });
  }
  const sinceSeq = Number(sinceRaw);
  if (!Number.isFinite(sinceSeq) || sinceSeq < 0) {
    return c.json({ error: "bad_request", message: "sinceSeq 必须是非负整数" }, 400);
  }
  const { from, events } = eventStore.replaySince(chat.internalId, Math.floor(sinceSeq));
  return c.json({
    conversationId: chat?.externalId ?? conversationId,
    messages,
    ...(taskPlan ? { taskPlan } : {}),
    chatKind,
    running,
    ...(lastError ? { lastError } : {}),
    ...pageFields,
    ...(origin ? { origin } : {}),
    ...(chatWorkdir ? { chatWorkdir } : {}),
    fromSeq: from,
    events,
  });
});

/**
 * 关闭错误卡（2026-12-08 方案《会话错误持久化》§2.3）。
 *
 * `DELETE /api/v1/agent/chat/:conversationId/last-error` → `{ ok: true }`。
 * 用户点了 × 就是"这条错误我不看了"，服务端要跟着清——只在前端隐藏的话，
 * 刷新后同一张卡又冒出来，等于没关。
 *
 * 幂等：本来没有错误也返回 `{ ok: true }`（前端不必先读一遍）。
 * 会话不存在 → 404 `unknown_conversation`（与其它会话端点同口径）。
 * `CHAT_LAST_ERROR=off` → 404 `chat_last_error_disabled`（一行回滚，与画板/分叉同款）。
 */
app.delete("/api/v1/agent/chat/:conversationId/last-error", async (c) => {
  if (!chatLastErrorEnabled()) {
    return c.json(
      { error: "chat_last_error_disabled", message: "会话错误持久化已关闭（CHAT_LAST_ERROR=off）" },
      404,
    );
  }
  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);
  await clearChatLastError(chat.internalId);
  return c.json({ ok: true });
});

/**
 * 会话画板（2026-11-17 画板批，方案 `docs/设计方案/2026-11-17-会话画板（单会话回合卡）.md`；
 * 2026-11-19 折叠批 `docs/设计方案/2026-11-19-会话地图折叠（长会话窗口与逐段展开）.md`）。
 *
 * `GET .../chat/:conversationId/map?turns=N`：一次回根会话 + 全部后代（来源链向上找根、向下 BFS），
 * 每节点只带最近 N 轮（缺省 10，夹在 1–100）与窗口元数据。只读，不写布局、不改会话。
 * `CHAT_MAP_ENABLED=false` → 404（一行回滚；前端按钮同时按 /agent/policy 的 chatMap 收起）。
 */
app.get("/api/v1/agent/chat/:conversationId/map", async (c) => {
  if (!chatMapEnabled()) {
    return c.json({ error: "chat_map_disabled", message: "会话地图已关闭" }, 404);
  }
  const map = await buildChatMap(c.req.param("conversationId"), { window: c.req.query("turns") });
  if (!map) return c.json({ error: "unknown_conversation" }, 404);
  return c.json(map);
});

/**
 * 画板逐段展开（2026-11-19 折叠批）：只取一条会话 `[floor, before)` 的最后 `limit` 轮。
 * `floor` = 节点 `startTurn`（前端传，服务端只夹取；分支不会展开到复制前缀里）。
 */
app.get("/api/v1/agent/chat/:conversationId/map/turns", async (c) => {
  if (!chatMapEnabled()) {
    return c.json({ error: "chat_map_disabled", message: "会话地图已关闭" }, 404);
  }
  const slice = await loadChatMapTurns(c.req.param("conversationId"), {
    floor: c.req.query("floor"),
    before: c.req.query("before"),
    limit: c.req.query("limit"),
  });
  if (!slice) return c.json({ error: "unknown_conversation" }, 404);
  return c.json(slice);
});

/**
 * 画板详情：按可寻址 id 取单条消息全文（地图接口只回 1200 字预览）。
 * 与 /messages 同一套回合投影，隐藏的定时触发不在列表里，因此也取不到（口径一致）。
 */
app.get("/api/v1/agent/chat/:conversationId/messages/:messageId", async (c) => {
  if (!chatMapEnabled()) {
    return c.json({ error: "chat_map_disabled", message: "会话地图已关闭" }, 404);
  }
  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);
  const message = await readSingleTranscriptMessage(chat, c.req.param("messageId"));
  if (!message) return c.json({ error: "unknown_message" }, 404);
  return c.json({ message });
});

/**
 * 注入审计（2026-11-10 批 26b §二 / #7 批 A；批 27 §四扩到全部注入）。
 *
 * `GET /api/v1/agent/chat/:conversationId/injections` → `[{id, source, scope, channel, length}]`：
 * 框架当前接管的注入清单（`source` 区分 `lifecycle` / `assist` / `partner-context`）。
 * **只回元数据、不回正文**（`length` 是正文字符数），所以即便正文是固定提示词也不会从这里泄露。
 *
 * 开关 `AGENT_INJECTION_AUDIT`（默认开；显式 `false` → 404，一行回滚，与导出同口径）。
 *
 * 会尽量把会话解析成内部 id / 种类 / 执事，好让 persona、执事纪律这些"按身份分流"的条目
 * 与真实一轮一致；解析不到（未配置 LLM / 会话不存在）就按原始 id 出清单，绝不 500。
 * `dryRun` 保证读端点无副作用：技能不冻结索引、任务近况不摄入日记；
 * 执事「当前在办」也不列（它要扫 runs/ 目录 + 开 SQLite，付不起这份代价）。
 */
app.get("/api/v1/agent/chat/:conversationId/injections", async (c) => {
  if (!injectionAuditEnabled()) return c.json({ error: "not_found" }, 404);
  const raw = c.req.param("conversationId");
  let conversationId: number | string = raw;
  let chatKind: ChatKind | null = null;
  let partnerId: string | null = null;
  let group = false;
  try {
    const chat = await openChat(raw);
    if (chat) {
      conversationId = chat.internalId;
      chatKind = (await chatKindOf(chat)) === "worker" ? "worker" : "chief";
      partnerId = COMPANIONS_ENABLED ? partnersStore().partnerIdOfSession(chat.internalId) : null;
      // 部分生命周期注入对群会话整段跳过；审计也要用同一口径，否则会列出真实请求里没有的段。
      group = COMPANIONS_ENABLED ? partnersStore().isGroupSession(chat.internalId) : false;
    }
  } catch {
    // 解析失败 = 只按原始 id 出静态清单（诊断端点不能因为会话读不到就 500）
  }
  return c.json(
    auditInjections(INJECTION_REGISTRY, {
      conversationId,
      chatKind,
      partnerId,
      group,
      dryRun: true,
    }),
  );
});

/**
 * 会话导出「接续文件」（2026-11-10 批 20 §一，接口文档 §2.2.1）。
 *
 * 一份 markdown：角色说明 + 读取说明 + 记忆摘要（最多 20 条）+ 最近 N 轮原文。
 * **一次性响应体，不落服务端磁盘**（隐私口径）；`format` 只支持 `handoff`。
 * 回滚：`CHAT_EXPORT_HANDOFF=false` → 404（与其它能力端点同口径）。
 */
app.get("/api/v1/agent/chat/:conversationId/export", async (c) => {
  if (!chatExportHandoffEnabled()) return c.json({ error: "not_found" }, 404);

  const rawFormat = (c.req.query("format") ?? "").trim().toLowerCase();
  if (rawFormat && rawFormat !== "handoff") {
    return c.json({ error: "bad_request", message: "只支持 format=handoff" }, 400);
  }
  const turns = parseHandoffLimit(c.req.query("limit"));
  if (turns === null) {
    return c.json({ error: "bad_request", message: "limit 必须是 1–200 的整数" }, 400);
  }
  if (!readLlmConfig()) return c.json({ ok: false, reason: "llm_not_configured" }, 503);

  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);

  const [messages, chatKind] = await Promise.all([readTranscript(chat, 0), chatKindOf(chat)]);
  const document = buildHandoff({
    conversationId: chat.externalId,
    title: chatTitles()[chat.externalId],
    kind: chatKind,
    messages,
    memory: handoffMemoryOf(chat.internalId),
    turns,
  });

  // 只作为一次性下载返回：不写盘、不进缓存。文件名只带会话 uuid 前 8 位，不含标题。
  return c.body(document.markdown, 200, {
    "content-type": "text/markdown; charset=utf-8",
    "content-disposition": `attachment; filename="${handoffFileName(chat.externalId)}"`,
    "cache-control": "no-store",
  });
});

/**
 * 手动停止当前这一轮。
 *
 * 跟"客户端断开"是两件事：这是人的明确意图。停了之后再说一句话就是新一轮。
 */
app.post("/api/v1/agent/chat/:conversationId/stop", async (c) => {
  if (!readLlmConfig()) return c.json({ ok: false, reason: "llm_not_configured" }, 503);

  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);

  // 目标模式（2026-11-25）：Stop 是人的明确意图，目标在推进就先暂停（reason=stopped），再停这一轮。
  await pauseGoalOnStop(chat);
  await stopChat(chat);
  return c.json({ ok: true, conversationId: chat.externalId });
});

/**
 * 让助手**在新会话里**主动说一句（2026-11-01，回顾页钩子：「每次尽量都出一个新对话」）。
 *
 * 与下面 `:id/say` 的区别：这里不带会话 id，服务端**新建**一个会话再把话说进去，
 * 返回新会话的 id 给客户端绑定。用户没接话的话，客户端会把这段空对话清掉。
 */
app.post("/api/v1/agent/say", async (c) => {
  if (!readLlmConfig()) return c.json({ ok: false, reason: "llm_not_configured" }, 503);

  const body = (await c.req.json().catch(() => null)) as { text?: string } | null;
  const text = body?.text?.trim();
  if (!text) return c.json({ error: "bad_request", message: "需要 text" }, 400);

  const chat = await openChat(undefined);
  if (!chat) return c.json({ ok: false, reason: "conversation_not_created" }, 503);

  await sayInChat(chat, text);
  return c.json({ ok: true, conversationId: chat.externalId }, 201);
});

/**
 * 让助手主动说一句话（2026-11-01，手机端回顾页钩子）。
 *
 * 与 `/chat` 的区别：**不调模型、不产生用户消息**，只把这句话以 assistant 身份写进会话，
 * 之后的回读/后续对话都能看到。手机端点回顾页的钩子卡片就走这里。
 */
app.post("/api/v1/agent/chat/:conversationId/say", async (c) => {
  if (!readLlmConfig()) return c.json({ ok: false, reason: "llm_not_configured" }, 503);

  const chat = await openChat(c.req.param("conversationId"));
  if (!chat) return c.json({ error: "unknown_conversation" }, 404);

  const body = (await c.req.json().catch(() => null)) as { text?: string } | null;
  const text = body?.text?.trim();
  if (!text) return c.json({ error: "bad_request", message: "需要 text" }, 400);

  await sayInChat(chat, text);
  return c.json({ ok: true, conversationId: chat.externalId }, 201);
});

}

