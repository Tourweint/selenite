/** session.ts */

/* 2026-11-13 按职责整段切到同目录的多个文件；本文件只做 re-export，保持原路径的导入方零改动。 */

export { applyChatMode, chatKindOf, chatKindOfInternal, configureInspectChat, configureJudgeChat, configureTaskChat, conversationThinkingLevel, externalChatIds, truncateForEdit, openChat, openOrCreateChat, sessionModelInfo, startChatCompaction, waitChatCompaction } from "./session-open.ts";
export type { CompactTaskId } from "./session-open.ts";
// 执行会话模型隔离（2026-12-12 切片 B）：给 `task-` 会话按票面模型 / 推理档建 provider 与配置。
export { configureTaskSessionModel, isTaskSessionModelRef, planTaskSessionModel, taskSessionModelIsolationEnabled } from "./task-session-model.ts";
export type { TaskSessionModelPlan, TaskSessionModelSpec } from "./task-session-model.ts";
export { chatStream, conversationIsBusy, stopChat } from "./session-stream.ts";
export type { ChatStreamEvent, ChatStreamInput } from "./session-stream.ts";
// 会话最后一次错误（2026-12-08 方案《会话错误持久化》）：GET /messages 下发 + 关闭错误卡时清除。
export { chatLastErrorEnabled, clearChatLastError, readChatLastError, sanitizeLastError, saveChatLastError } from "./chat-last-error.ts";
export { addReminder, cancelReminder, collapseSettlementReports, contextUsageOf, continueConversation, conversationExists, findLatestWritePlan, foldTranscriptEntries, latestWritePlanOf, listReminders, messageIdOf, readTranscript, reminderTaskById, rescheduleReminder, usageSummary } from "./session-transcript.ts";
export type { ReminderSummary, ReminderTaskDetail, TranscriptMessage, UsageSummary } from "./session-transcript.ts";
export { archiveChat, archiveChatGuarded, chatMetaSummary, hideChat, pinChat, pruneChatMetaOrphans, purgeChatMetaEntries, readChatMeta, renameChat, restoreArchivedChats, restoreChats, unarchiveChat } from "./session-meta.ts";
export type { ChatIndexEntry, ChatMeta } from "./session-meta.ts";
export { archiveChatsOfProject, archivedChatPairs, chatTitles, chatWorkdirOf, forgetMemory, listChats, listChatsForExport, memoryOverview, missingChats, projectChatExternalIds, readChatStats, rebindChatsOfProject, restoreMemory, supersedeMemory } from "./session-index.ts";
export type { ChatStats, ChatWorkdir, ChatWorkdirKind, MemoryOverview, MemoryView } from "./session-index.ts";
export { listArchivedChats, searchTranscripts } from "./session-evidence.ts";
export type { SearchHit } from "./session-evidence.ts";
