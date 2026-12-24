/**
 * harness 装配与维护（开闭缓存 / 维护窗口 / 伙伴中继 / openHarness / 生命周期小节）
 *
 * 2026-11-13 从 lifecycle.ts 的 L1–L1160 整段切出；正文原文搬运，未改一行实现。
 */

import type { ApprovalVerdict } from "@lifediary/tools";
import { approvalTimeoutSeconds, denialReason, externalRememberApproval, needsApproval, WRITE_TOOLS } from "@lifediary/tools";
import { approvalStore } from "../agent-approval-port.ts";
import { emitEvent } from "../agent-tools-port.ts";
import { ASK_USER_TOOL_NAME, ASK_USER_WAITING_MESSAGE, askUserEnabled, createAskUserPending } from "../ask-user.ts";

import { isAutonomyTurn, writeToolAuditAuto } from "../autonomy-state.ts";
import { bgJobWakePayload, canceledResult, moveToBackground, replacedResult, timeoutSecondsFromResult } from "../agent-tools-port.ts";
import { getAgentDelegationPort, registerApprovalLevelSource } from "../agent-delegation-port.ts";
import { runIdentityKey } from "../delegation-vocab.ts";
import { failureStreak } from "@lifediary/core/failure-streak";
import type { GateBlockCategory } from "@lifediary/core/gate-audit";
import { auditGateBlock } from "@lifediary/core/gate-audit";
import { loopGuardEnabled, loopGuardFor, resetLoopGuard } from "../loop-guard.ts";
import type { RelayDeliverResult, RelaySenderContext } from "../partner-relay.ts";
import { RELAY_AUTONOMY_BLOCK_MESSAGE, RELAY_CALLER_BLOCK_MESSAGE, RELAY_CHIEF_BLOCK_MESSAGE, RELAY_GROUP_BLOCK_MESSAGE, RELAY_HOP_BLOCK_MESSAGE, RELAY_TOOL_NAME, beginRelayRun, claimRelayTarget, clearRelayTarget, currentRelayRunKey, emitRelayReceipt, isRelayRun, markRelayRun, markRelayTarget, partnerRelayEnabled, partnerRelayReceiptEnabled, partnerRelayWhenBusy, relayDeliveryEntryOf, relayOutcomeEntry, relaySettledText } from "../partner-relay.ts";
import { CHIEF_PARTNER_ID, COMPANIONS_ENABLED } from "../partner-contract.ts";
import { partnersStore } from "../partner-rows.ts";
import { partnerFixedSectionsSystemEnabled, partnerFixedSystemBlocks } from "./partner-context.ts";
import { createPartnerSideSession, ensurePartnerSession } from "../partner-runtime.ts";
import { partnerSelfSessionEnabled } from "../partner-session-role.ts";
import { pathGuardBlockReason } from "@lifediary/core/path-guard";
// 记忆库槽位（2026-11-23 外部记忆库接入；2026-11-24 旧形态退役）：recall / remember 恒按槽位分发。
import {
	activeBank,
	bankAsk,
	bankAskLight,
	bankWritable,
	bankWrite,
	closeMemoryBankMcp,
	isExternalBankActive,
	startBankCatalogRefresh,
} from "../agent-memory-bank-port.ts";
import { PROGRESS_TOOL_NAME, progressReportAllowed, progressReportEnabled } from "../progress-report.ts";
import { projectsStore, workspaceRootsReal } from "../projects.ts";
import { currentModels, contextWindowsByRef, readLlmConfig } from "@lifediary/llm";
import { compactionSummary, readCompactionConfig } from "../compaction-settings.ts";
import { isReadOnlyShellCommand, readAllowlistEnabled } from "@lifediary/core/read-allowlist";
import { noteRequestInjections } from "../context-inspect.ts";
import { buildHarnessSettings, reliabilitySummary } from "../reliability.ts";
import { reminderTask, routineTask, routineEngine, routineSelfServiceEnabled } from "../agent-scheduler-port.ts";

import { GoalContinueTask } from "../goal-mode.ts";
import { searchModule } from "@lifediary/llm";
import { makeSkillAdviceSaver, skillAdviceEnabled, skillAdvicePath } from "@lifediary/skills";
import { WORKER_SKILL_OWNER, workerSkillScopeEnabled } from "@lifediary/skills";
import { makeReminderAdviceSaver } from "../agent-scheduler-port.ts";
import { reminderAdviceEnabled, reminderAdvicePath } from "@lifediary/core/reminder-types";
import { capabilityOf } from "@lifediary/tools";
import { markDeferred } from "../tool-index.ts";
import { recordToolUse } from "../agent-tools-port.ts";
import { recordTimelineEvent } from "../turn-timeline.ts";
import { disabledToolsOfConversation } from "../tool-visibility.ts";
import { createTools } from "../agent-tools-port.ts";
// 本地 MCP（2026-11-30 方案 §5.1）：空配置 / MCP_ENABLED=false 时返回 []，既有工具面逐字节不变。
import { loadMcpTools } from "../agent-tools-port.ts";
import { UNATTENDED_SKIP_MESSAGE, isUnattended, noteTurnToolError, noteUnattendedSkip, resolveUnattendedVerdict, unattendedDenyReason, unattendedPolicyEnabled } from "../unattended.ts";
import { WORLD_STATE_TOOLS, confirmWorldStateEnabled, verifyWorldState, worldStateTarget } from "@lifediary/core/world-state";
import { approvalArgsHash } from "./approval-key.ts";
import { firstStackFrame } from "./error-log.ts";
import { chancellorEnabled, memoryEngine, memoryOwnerScopeOf, scopeOf, skillStore, warmMemoryRecallQuery } from "./assist.ts";
import { acquireSessionDbLock } from "./db-single-writer-lock.ts";
import { setChatKindsSource, setProjectBindingsSource, setProjectLabelResolver, setProjectStateResolver } from "./project-scope.ts";
import { guardRelayDelivery } from "./injection-guard.ts";
import {
	INJECTION_CONTEXT_HEADER,
	INJECTION_ORDER,
	collectInjections,
	guardProvider,
} from "./injection.ts";
import { externalBankCatalogProvider, lifecycleMessageProviders, personaRecallLightTextFor, clarifyContractProvider, currentProjectProvider, personaProvider, skillsProvider, userProfileProvider, verificationIronLawProvider } from "./lifecycle-injections.ts";
import { assertLiveDataAllowed } from "./live-data-gate.ts";
import {
	getCompactionArchiveStore,
	setCompactionArchiveStore as setRegistryCompactionArchiveStore,
} from "./compaction-archive-registry.ts";
import { BASH_TIMEOUT_S, EXTERNAL_REMEMBER_CAPABILITY, approvalMode, externalRememberBlockReason, policy, readOnlyBlockReason } from "./policy.ts";
import { resolveToolPolicy, shellTimeoutDecision, shellTimeoutInjectionSeconds } from "../tool-policy.ts";
import { markRecoverResume } from "./recover-note.ts";
import { replayThinkingEnabled, stripReplayedThinking } from "./reasoning-replay.ts";
import { recallSessionsEnabled, searchSessions } from "./session-search.ts";
import { guardTaskSessionResume, taskSessionResumeGuardEnabled } from "./task-resume-guard.ts";
import { CTX, ChatKinds, ChatProjects, Chats, DB_PATH, emitPhase, emitTool, noteSessionCwd, sessionCwd, sessionFilesOf, toolArgs, toolDiff, toolLabel, toolOutput } from "./shared.ts";
import { APPROVAL_WAITING_MESSAGE, HARD_STOP_GRACE, LOOP_GUARD_BLOCK_MESSAGE, MAX_TURNS, aborting, limitHits, runTurns, toolsBlocked, waitForApproval } from "./turn-gate.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { setProjectionDeps, wrapShellTool } from "@lifediary/tools";
import type { AgentState, EntryRecord, Extension, PromptSection, ToolExecutionResult, ToolHookCall } from "@earendil-works/pi-durable";
import type { CompactionArchiveStore } from "../compaction-archive.ts";
import { flagEnabled } from "@lifediary/core/flags";
import { AgentDoc, GenerationTask, Harness, LiveDoc, ProviderDoc, ToolTask, createRegistry, defineExtension, hook, type Registry } from "@earendil-works/pi-durable";
import {
	installWorkerExtension,
	type InstalledWorkerExtension,
	type WorkerToolDeps,
} from "./worker-extension.ts";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { applyReadFileState } from "../read-file-state.ts";
import { spillToolResult } from "../tool-result-spill.ts";
import { applyToolResultTokenBudget } from "../tool-result-token-budget.ts";
import { noteModelRequestTurn, noteWriteToolExecuted, retryingModels } from "../chat-retry.ts";
import { reportDelegationResult, sayInChat, sayInConversation, switchThinkingOnTool } from "./lifecycle-thinking.ts";

registerApprovalLevelSource(() => policy.approvalLevel);

/**
 * 路径类工具报错的兜底提示（2026-11-17）。
 *
 * 现场：`read(path: "workspace")` 按会话 cwd（当时是某个项目目录）解析，ENOENT 之后
 * 模型拿不到"主工作区在哪"的线索，直接放弃并回了 `[[no-update]]`——主人既没收到
 * 招呼，也看不到它读错了地方。这里把事实补回给模型：相对路径解析到了哪、主工作区
 * 的绝对路径是什么。**不替模型改路径**，也不把失败改成成功。
 *
 * 回滚：`PARTNER_PATH_HINT=false`。
 */
function pathFailureHint(
	call: ToolHookCall,
	result: ToolExecutionResult,
	conversationId: number,
): ToolExecutionResult | undefined {
	const raw = (process.env.PARTNER_PATH_HINT ?? "").trim().toLowerCase();
	if (raw === "false" || raw === "0" || raw === "off") return undefined;
	if (call.name !== "read" && call.name !== "write" && call.name !== "edit") return undefined;
	if (result.isError !== true) return undefined;
	const blocks = Array.isArray(result.output) ? result.output : [];
	const text = contentText(blocks as Parameters<typeof contentText>[0]);
	if (!/ENOENT|no such file or directory/i.test(text)) return undefined;
	const target = (call.arguments as { path?: unknown }).path;
	if (typeof target !== "string") return undefined;
	const trimmed = target.trim();
	if (!trimmed || isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) {
		return undefined;
	}
	let workspace: string | null = null;
	try {
		workspace = projectsStore().getWorkspace()?.rootPath?.trim() || null;
	} catch {
		workspace = null;
	}
	const cwd = sessionCwd(conversationId);
	const lines = [
		`[路径提示] 相对路径 "${trimmed}" 按本会话工作目录解析成：${join(cwd, trimmed)}`,
		`本会话工作目录：${cwd}`,
	];
	if (workspace) {
		lines.push(
			`主工作区是 ${workspace}：要读主工作区本身，直接写这个绝对路径，不要写 "${trimmed}"。`,
		);
	}
	return {
		...result,
		output: [{ type: "text", text: `${text}\n\n${lines.join("\n")}` }],
	};
}

async function abortRun(conversationId: number): Promise<void> {
	try {
		const harness = await getHarness();
		const conversation = await harness.conversation(conversationId as never, CTX);
		await conversation?.abort(CTX);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`[agent] 硬停会话 ${conversationId} 失败: ${detail}`);
	}
}

let opening: Promise<Harness> | null = null;

let opened: Harness | null = null;

let closing: Promise<void> | null = null;

/**
 * 主 Harness 的工人扩展（2026-12-12 切片 B 第一步）。
 *
 * 不在 `openHarness` 里无条件安装：只有 host-worker 第一次真要跑主 Harness 票时才
 * `ensureMainWorkerExtension()` 装进来。装完 `settings` 访问器立刻用
 * `defaultSettings()` 把它从**默认选择**里排除——普通会话的工具面与安装前一致；
 * 只有显式 `extensionSelection("task-…")` 的执行会话才拿得到三件协议工具。
 */
let mainWorkerHandle: InstalledWorkerExtension | null = null;

/** 每个由本模块打开的 Harness 对应的 registry：主工人扩展按它安装 / 反查。 */
const harnessRegistries = new WeakMap<Harness, Registry>();

/** 每个 Harness 只装一次工人扩展；并发首票共用同一个 Promise。 */
const mainWorkerByHarness = new WeakMap<Harness, Promise<InstalledWorkerExtension>>();

export let lifediaryExt: Extension | null = null;

/* ────────────────────────────────────────────────────────────────────────────
 * 压缩摘要归档（2026-12-04 P0）
 *
 * 内核没有 afterCompact，`beforeCompact` 的 HookApi 也不能写库；唯一可靠的事实是落盘的
 * `pi.compaction` entry。`subscribeCommits` 的监听器**同步、不能阻塞、不能调 Session API**，
 * 所以这里只做「挑出压缩 entry → 进内存队列 → setTimeout(0) 异步落库」。
 *
 * - Harness 会被维护 / 自愈重开，每次 `Harness.open` 成功后都要重新订阅；
 * - 实时丢了的条目由回填的 watermark 兜（`backfillConversation`）；
 * - store 由外部注入（index.ts 建、测试 / 探针可以不注入），拿不到就整块不启用；
 * - 写失败只丢这一批，日志只记条数，不记正文。
 * ──────────────────────────────────────────────────────────────────────────── */

const compactionQueue: EntryRecord[] = [];

let compactionFlushHandle: ReturnType<typeof setTimeout> | null = null;

/**
 * 编辑失效队列（2026-12-05 P1）：`edits.omit` / `edits.replace` 会让旧内容从模型上下文消失，
 * 归档摘要不能把它"复活"。这里和压缩 entry 分两个队列 / 两个 flush：类型不同，
 * 失效只做 UPDATE 置位，失败也不影响压缩归档。
 */
interface EditInvalidation {
	conversationId: number;
	targets: number[];
}

const editInvalidationQueue: EditInvalidation[] = [];

let editInvalidationFlushHandle: ReturnType<typeof setTimeout> | null = null;

/**
 * 写工具调用起点（2026-12-06 P3）：afterTool 只有结果没有开始时间，耗时要靠
 * beforeTool 在真正执行前记一笔。只登记 `WRITE_TOOLS`；有上限，防无界增长。
 */
const writeToolStartedAt = new Map<string, number>();
const WRITE_TOOL_STARTS_MAX = 512;

/**
 * 注入归档库；传 null = 本次运行不归档（测试 / 探针 / 坏库路径都走这条）。
 * 引用存进 `compaction-archive-registry.ts`：注入 provider 从那里读，避免本文件与
 * `lifecycle-injections.ts` 反向 import 成环。关闭 / 卸载仍由本模块负责。
 */
export function setCompactionArchiveStore(store: CompactionArchiveStore | null): void {
	setRegistryCompactionArchiveStore(store);
}

function scheduleCompactionFlush(): void {
	if (compactionFlushHandle !== null) return;
	compactionFlushHandle = setTimeout(() => {
		compactionFlushHandle = null;
		flushCompactionQueue();
	}, 0);
	// 不拖住进程退出：服务里常驻循环还活着，退出钩子会同步再 flush 一次。
	compactionFlushHandle.unref?.();
}

/**
 * 把队列里的压缩 entry 逐条落库。同步、幂等、绝不抛——订阅回调的异步尾巴，不能反过来
 * 影响 durable 提交。开关关着时清空队列（只停止写入，已有归档保留）。
 */
export function flushCompactionQueue(): void {
	if (compactionQueue.length === 0) return;
	const store = getCompactionArchiveStore();
	if (!store) {
		compactionQueue.length = 0;
		return;
	}
	if (!flagEnabled("COMPACTION_ARCHIVE_ENABLED")) {
		compactionQueue.length = 0;
		return;
	}
	const batch = compactionQueue.splice(0, compactionQueue.length);
	const startedAt = Date.now();
	let archived = 0;
	let failed = 0;
	for (const entry of batch) {
		try {
			if (store.archiveEntry(entry, { ledger: flagEnabled("CONSTRAINT_LEDGER_ENABLED") }).inserted) {
				archived += 1;
			}
		} catch {
			failed += 1;
		}
	}
	if (failed > 0) {
		// 只记条数：正文不进日志；丢的这条等下一次回填补上。
		console.warn(`[archive] 压缩摘要归档失败 ${failed} 条（已丢弃，等回填补）`);
	} else if (archived > 0) {
		console.log(`[archive] 压缩摘要归档 ${archived} 条（${Date.now() - startedAt}ms）`);
	}
}

function scheduleEditInvalidationFlush(): void {
	if (editInvalidationFlushHandle !== null) return;
	editInvalidationFlushHandle = setTimeout(() => {
		editInvalidationFlushHandle = null;
		flushEditInvalidationQueue();
	}, 0);
	editInvalidationFlushHandle.unref?.();
}

/**
 * 把编辑失效队列落库（同步、幂等、绝不抛）。只置 `invalidated_at`，不删行；
 * 编辑失效不需要 `COMPACTION_RECALL_ENABLED`，只要归档父闸开着。
 * 失败只记条数，不记 target / 正文——检索侧最多多留几条旧摘要，不影响对话。
 */
export function flushEditInvalidationQueue(): void {
	if (editInvalidationQueue.length === 0) return;
	const store = getCompactionArchiveStore();
	if (!store || !flagEnabled("COMPACTION_ARCHIVE_ENABLED")) {
		editInvalidationQueue.length = 0;
		return;
	}
	const batch = editInvalidationQueue.splice(0, editInvalidationQueue.length);
	let invalidated = 0;
	let failed = 0;
	for (const item of batch) {
		try {
			invalidated += store.invalidateByTargets(item.conversationId, item.targets);
		} catch {
			failed += 1;
		}
	}
	if (failed > 0) {
		console.warn(`[archive] 编辑失效失败 ${failed} 批（已丢弃，检索可能多留旧摘要）`);
	} else if (invalidated > 0) {
		console.log(`[archive] 编辑失效 ${invalidated} 条归档摘要`);
	}
}

/** 每次 Harness.open 后重新订阅（维护 / 失败自愈会重开，订阅不能只装一次）。 */
function attachCompactionArchive(harness: Harness, store: CompactionArchiveStore): void {
	try {
		// pi 1.8（1.5 起）：`subscribeCommits(listener)` 改名 `observeCommits(observer)`，
		// observer 是 `{ advance(publication, ctx), end(end) }`；`CommitPublication` 仍是 `{ seq, changes }`。
		harness.observeCommits({
			advance: (publication) => {
				let compactionMatched = false;
				let editMatched = false;
				for (const change of publication.changes) {
					if (change.type !== "entry") continue;
					const entry = change.value as EntryRecord;
					if (entry.kind === "pi.compaction") {
						compactionQueue.push(entry);
						compactionMatched = true;
						continue;
					}
					const edits = entry.edits;
					if (!edits || edits.length === 0) continue;
					const conversationId = Number(entry.conversationId);
					if (!Number.isFinite(conversationId)) continue;
					const targets = edits
						.map((edit) => Number(edit.target))
						.filter((value): value is number => Number.isFinite(value));
					if (targets.length === 0) continue;
					editInvalidationQueue.push({ conversationId, targets });
					editMatched = true;
				}
				if (compactionMatched) scheduleCompactionFlush();
				if (editMatched) scheduleEditInvalidationFlush();
			},
			end: () => {},
		});
	} catch {
		// 订阅失败只是这一份 Harness 不实时归档；回填仍能补，不影响对话。
		console.warn("[archive] 提交订阅没装上（本次不实时归档，等回填）");
	}
}

/**
 * 删会话时清归档（best-effort）。独立库不能和 durable 删除同事务：
 * 这里失败只留孤儿，不会让已经删掉的会话再出现。
 */
export function deleteCompactionArchives(conversationIds: readonly number[]): void {
	const store = getCompactionArchiveStore();
	if (!store || conversationIds.length === 0) return;
	try {
		const deleted = store.deleteByConversationIds(conversationIds);
		if (deleted > 0) console.log(`[archive] 已清会话归档 ${deleted} 条`);
	} catch {
		console.warn("[archive] 清会话归档失败（已忽略，允许留孤儿）");
	}
}

/** 进程退出前：flush 队列 + 关库。 */
export function closeCompactionArchiveStore(): void {
	flushCompactionQueue();
	flushEditInvalidationQueue();
	const store = getCompactionArchiveStore();
	setRegistryCompactionArchiveStore(null);
	if (store) store.close();
}

function discardHarness(dead: Harness, reason: string): void {
	// 关闭前先把已提交、还没落库的压缩摘要 flush 掉，别跟着旧 Harness 一起丢。
	flushCompactionQueue();
	flushEditInvalidationQueue();
	if (opened !== dead) return; // 别人已经换过了
	// 记忆库槽位的私有 MCP 连接跟着 harness 一起收（进程退出还有 McpManager 的同步兜底）。
	closeMemoryBankMcp();
	opened = null;
	opening = null;
	console.warn(`[agent] Harness 失效（${reason}），已弃用，下次取用时重新打开`);
	// 记下"正在关"，`getHarness()` 会等它把库交出来再开新实例——
	// 否则新旧两份会同时挂在一个 SQLite 文件上（WAL 下互相阻塞，还可能读到半截状态）。
	closing = dead
		.close(BACKGROUND_CONTEXT)
		.catch((error: unknown) => {
			console.warn(
				`[agent] 关闭失效 Harness 时报错（忽略）: ${error instanceof Error ? error.message : error}`,
			);
		})
		.finally(() => {
			closing = null;
		});
}

export function getHarness(): Promise<Harness> {
	// 维护互斥（2026-11-13 永久删除批A）：删除会话期间新请求在这里排队等，
	// 而不是重开 Harness 去和临时 SQLite 连接抢同一个库文件（见 beginHarnessMaintenance）。
	if (maintenanceDrained) return maintenanceDrained.then(() => getHarness());
	return openOrReuseHarness();
}

function openOrReuseHarness(): Promise<Harness> {
	if (opening) return opening;
	// 上一次的收尸还没结束：等它。`closing` 兑现后库里没有旧句柄了，新实例才安全。
	if (!closing) {
		opening = openHarness().then(
			(harness) => {
				opened = harness;
				// 失败是"静默"的：不挂这个监听，就只能等某个请求撞上 SessionFailed 才知道。
				// 挂上之后，库里一出事就地丢掉，下一个请求自然重开——不用等用户刷新页面。
				// 只在开出来这一处挂一次（`closed` 只兑现一次），不要放进每次调用里。
				void harness.closed.then(() => discardHarness(harness, "Session 已关闭或存储失败"));
				return harness;
			},
			(error: unknown) => {
				// 首次打开就失败：不能把这份 reject 永久缓存。
				// 否则一次瞬时失败（库被锁 / .data 还没就绪）会让之后每个请求都拿到同一个
				// 已 reject 的 Promise，全站 500 且不再重试，只有重启能救。
				opening = null;
				throw error;
			},
		);
		return opening;
	}
	return closing.then(() => openOrReuseHarness());
}

let maintenanceCount = 0;

let maintenanceDrained: Promise<void> | null = null;

let maintenanceDrain: (() => void) | null = null;

let maintenanceChain: Promise<void> = Promise.resolve();

export function harnessMaintenanceActive(): boolean {
	return maintenanceCount > 0;
}

export function beginHarnessMaintenance(): void {
	maintenanceCount += 1;
	if (maintenanceDrained === null) {
		maintenanceDrained = new Promise<void>((resolve) => {
			maintenanceDrain = resolve;
		});
	}
}

export function endHarnessMaintenance(): void {
	if (maintenanceCount === 0) return;
	maintenanceCount -= 1;
	if (maintenanceCount === 0 && maintenanceDrain) {
		const drain = maintenanceDrain;
		maintenanceDrain = null;
		maintenanceDrained = null;
		drain();
	}
}

export function runExclusiveMaintenance<T>(fn: () => Promise<T>): Promise<T> {
	const run = maintenanceChain.then(async () => {
		beginHarnessMaintenance();
		try {
			return await fn();
		} finally {
			endHarnessMaintenance();
		}
	});
	maintenanceChain = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

export function getHarnessForMaintenance(): Promise<Harness> {
	return openOrReuseHarness();
}

export async function closeHarnessForMaintenance(): Promise<void> {
	// 维护窗口关门前 flush：删除手术期间队列不会再有新的（订阅在关库前就停了）。
	flushCompactionQueue();
	flushEditInvalidationQueue();
	const dead = opened;
	if (dead && !closing) {
		opened = null;
		opening = null;
		console.warn("[agent] 维护窗口：主动关闭 Harness，SQLite 句柄交出后做删除手术");
		closing = dead
			.close(BACKGROUND_CONTEXT)
			.catch((error: unknown) => {
				console.warn(
					`[agent] 维护关闭 Harness 时报错（忽略）: ${error instanceof Error ? error.message : error}`,
				);
			})
			.finally(() => {
				closing = null;
			});
	}
	if (closing) await closing;
}

async function deliverPartnerRelay(
	targetPartnerId: string,
	body: string,
	sender: RelaySenderContext,
): Promise<RelayDeliverResult> {
	// 批 21 §二：递话正文是"别人说的话"，送达前包 untrusted_objective（数据非指令）；
	// 开关沿用 AGENT_INJECTION_GUARD，关时逐字节不变。
	const guardedBody = guardRelayDelivery(body);
	const target = partnersStore().get(targetPartnerId);
	if (!target) return { ok: false, error: "这位执事已经不在了" };
	let sessionId = partnersStore().sessionIdOfPartner(targetPartnerId);
	if (sessionId === null) {
		// 批3 补空缺会话（2026-11-19 唤醒管道批 §4）：送达本身已能开轮（durable submit
		// 空闲即 startRun / 忙时 inbox followUp，核实结论见 delegation-wake.wakeOnAgentMessage
		// 的注释），到达路径的空缺只剩"对端还没有会话"。不再要求主人先点开一次：
		// ensurePartnerSession 补建 canonical 主会话（对齐身份 + 钉工作区，不发问候），
		// 建不起来（执事未启用 / 模型未配置）才回错。
		const ensured = await ensurePartnerSession(targetPartnerId);
		sessionId = ensured ? partnersStore().sessionIdOfPartner(targetPartnerId) : null;
		if (sessionId === null) {
			return {
				ok: false,
				error: `「${target.name}」的会话建不起来（执事未启用或模型未配置）`,
			};
		}
	}
	try {
		const harness = await getHarness();
		const live = await harness.snapshot(LiveDoc, sessionId as never, CTX);
		const busy = Boolean(live?.run);
		const conversation = await harness.conversation(sessionId as never, CTX);
		if (!conversation) return { ok: false, error: "对方会话已经不在了（可能被删）" };
		// **先标记再提交**：目标那一轮的第一个 beforeRequest 要认领它，
		// 否则"递话触发的轮次摘掉工具"会漏（提交后才标记已经晚了一步）。
		markRelayTarget(sessionId);
		let submission;
		try {
			// 2026-11-15 作者标记：落成 `relay.message` 应用条目（作者进 data），
			// 落进 `pi.user` 就会被当成主人说的话（方案 §3.2）。开关关时 entry 为 null，
			// `submit` 逐字节回到 8d 形态。
			// 2026-12-08 P2-B：`AGENT_MESSAGE_ENABLED` 开着时改落 `agent.message`
			// （from/to/threadId/纯原话），模型侧正文仍由 content 给（含 hop 标记）。
			const entry = relayDeliveryEntryOf({
				from: {
					id: sender.partnerId,
					name: sender.name,
					domain: sender.domain,
				},
				to: target,
				body: guardedBody,
			});
			submission = await conversation.submit(
				{
					type: "input",
					content: guardedBody,
					// 批5（2026-11-19）：递话一律 steer（默认），忙时插进目标当前轮的下一边界；
					// `PARTNER_RELAY_STEER=false` 回改动前的 followUp 排队。
					// 防乒乓不受影响：markRelayTarget 先于 submit，steer 落盘后的下一次
					// beforeRequest 认领标记，工具在模型看到递话正文之前就被摘掉。
					whenBusy: partnerRelayWhenBusy(),
					// 条目 data 只允许 JSON 值；来源是已校验的 AgentMessage / relay 作者数据，
					// 形状确定可序列化（与 agent-message-write 同一处 cast）。
					...(entry ? { entry: entry as never } : {}),
				},
				CTX,
			);
		} catch (error) {
			clearRelayTarget(sessionId);
			throw error;
		}
		// 两态回执（批 15 §五）：提交成功 = queued；对方那一轮真的结算 = settled。
		// **不 await**：回执要等对方跑完，不能把发送方的工具调用挂住。
		if (partnerRelayReceiptEnabled()) {
			void (async () => {
				try {
					const record = await submission.wait(CTX);
					let line = "";
					if (record.status === "done") {
						const view = await conversation.context(CTX);
						const answer = view.entries.find((entry) => entry.id === record.answer);
						line = answer?.model?.[0]
							? contentText(answer.model[0].content as Parameters<typeof contentText>[0])
							: "";
					}
					const text = relaySettledText(target.name, line);
					// ① 回流到发送方**正在流式**的那条会话（没开流就收不到，不伪造时间线）
					emitRelayReceipt(sender.conversationId, text);
					// ② 发送方 transcript 记一条留言（与 8g 的留言镜像同款 assistant 条目）
					const senderConversation = await harness.conversation(
						sender.conversationId as never,
						CTX,
					);
					if (senderConversation) {
						await senderConversation.submit(
							{ type: "write", entry: relayOutcomeEntry(`【留言】${text}`) },
							CTX,
						);
					}
				} catch (error) {
					// 回执是旁路：失败只记枚举式原因，不影响已经送出去的这条话。
					console.warn(
						`[relay] 两态回执回流失败（不挡递话）：${
							error instanceof Error ? error.message.slice(0, 120) : "unknown"
						}`,
					);
				}
			})();
		}
		return { ok: true, busy };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `提交失败：${detail.slice(0, 200)}` };
	}
}

/**
 * 执事自开新线（2026-11-30）：建 side + 可选标题 + 可选交接话。
 *
 * tools 的 `partner_self_session` 与单测共用这一份实现（不在测试里另写替身，
 * 否则"真投递进新线"这条路径永远没人验证过）。三件事按顺序：
 *   1. 建线（复用 `createPartnerSideSession`，链接行 / 身份对齐 / 工作目录都在里面）；
 *   2. 标题走 `renameChat`（80 字口径），没给就用工具层算的首行；
 *   3. 交接话**立刻**投递进新线（一条 user 输入，带来源标记；`whenBusy:followUp` 保证
 *      目标不在跑也能排队，durable 落盘）。投递失败只回 `messageError`——线已经开好了，
 *      两件事分开报，别把"开好"说成"失败"。
 */
export async function openPartnerSelfSessionLine(input: {
	partnerId: string;
	title?: string;
	message?: string;
}): Promise<{ conversationId: string; messageError?: { code: string; message: string } } | null> {
	const chat = await createPartnerSideSession(input.partnerId);
	if (!chat) return null;
	if (input.title) {
		const { renameChat } = await import("./session-meta.ts");
		renameChat(chat.externalId, input.title);
	}
	if (!input.message) return { conversationId: chat.externalId };
	try {
		const harness = await getHarness();
		const conversation = await harness.conversation(chat.internalId as never, CTX);
		if (!conversation) {
			return {
				conversationId: chat.externalId,
				messageError: { code: "message_failed", message: "新线的会话记录没读到（可能刚建好就被删了）。" },
			};
		}
		await conversation.submit(
			{ type: "input", content: input.message, whenBusy: "followUp" },
			CTX,
		);
		return { conversationId: chat.externalId };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		// 原始错误只进服务端日志（可能带上游地址），回给模型的是一句摘要。
		console.warn(`[partner-self-session] 交接话投递失败（新线已开好）: ${detail.slice(0, 120)}`);
		return {
			conversationId: chat.externalId,
			messageError: { code: "message_failed", message: `投递失败：${detail.slice(0, 120)}` },
		};
	}
}

function relayToolBlockReason(conversationId: number): string | undefined {
	if (!COMPANIONS_ENABLED) return RELAY_CALLER_BLOCK_MESSAGE;
	if (isAutonomyTurn(conversationId)) return RELAY_AUTONOMY_BLOCK_MESSAGE;
	let store: ReturnType<typeof partnersStore>;
	try {
		store = partnersStore();
	} catch {
		return "执事档案读不到，暂时不能递话。";
	}
	if (store.isGroupSession(conversationId)) return RELAY_GROUP_BLOCK_MESSAGE;
	const partnerId = store.partnerIdOfSession(conversationId);
	if (!partnerId) return RELAY_CALLER_BLOCK_MESSAGE;
	if (partnerId === CHIEF_PARTNER_ID) return RELAY_CHIEF_BLOCK_MESSAGE;
	const runKey = currentRelayRunKey(conversationId);
	// run 键由 beforeRequest 写；缺失说明这一轮没走过正常装配（理论上不可能），
	// fail-closed：宁可拒一次递话，也不让"防乒乓"在未知形态下失守。
	if (!runKey) return "这一轮的状态读不出来，暂时不能递话。";
	if (isRelayRun(conversationId, runKey)) return RELAY_HOP_BLOCK_MESSAGE;
	return undefined;
}

function partnerOfSession(conversationId: number): string | null {
	if (!COMPANIONS_ENABLED) return null;
	try {
		return partnersStore().partnerIdOfSession(conversationId);
	} catch {
		return null;
	}
}

type SectionInput = Parameters<NonNullable<PromptSection["render"]>>[0];

async function chatKindOfSection(input: SectionInput): Promise<"chief" | "worker" | "task"> {
	const kinds = await input.read.snapshot(ChatKinds, CTX);
	const stored = kinds?.byInternal?.[String(input.conversationId)];
	return stored === "worker" || stored === "task" ? stored : "chief";
}

function groupOfSession(conversationId: number): boolean {
	if (!COMPANIONS_ENABLED) return false;
	try {
		return partnersStore().isGroupSession(conversationId);
	} catch {
		return false;
	}
}

/** 执事固定段（2026-12-18 固定段进系统提示词）：顺序 = 契约四节 → 当前目标 → 纪律各块。 */
const PARTNER_FIXED_SECTION_KEYS = [
	"partner_contract_scope",
	"partner_contract_decision",
	"partner_contract_acceptance",
	"partner_contract_report",
	"partner_goal",
	"partner_verification",
	"partner_ruling",
	"partner_work_silence",
	"partner_grounding",
	"partner_artifact_handoff",
	"partner_owner_data",
	"partner_brief_card",
	"partner_attention",
] as const;

/**
 * 同一轮 prepare 的 13 次 render 共享同一个 input 对象：按 input 缓存该会话的固定段
 * （避免同请求重复读家目录 / DB）。WeakMap 随 input 释放，不跨请求长期缓存——
 * 改设置 / 改契约后下一轮重新现读。
 */
const partnerFixedBlocksByInput = new WeakMap<object, Map<string, string>>();

function partnerFixedBlocksOf(input: SectionInput): Map<string, string> {
	const cached = partnerFixedBlocksByInput.get(input);
	if (cached) return cached;
	let blocks = new Map<string, string>();
	try {
		const partnerId = partnerOfSession(Number(input.conversationId));
		if (partnerId) blocks = partnerFixedSystemBlocks(partnerId);
	} catch {
		// 执事库 / 家目录读失败：本轮这些段省略，对话不能哑
	}
	partnerFixedBlocksByInput.set(input, blocks);
	return blocks;
}

function partnerFixedSection(key: (typeof PARTNER_FIXED_SECTION_KEYS)[number]): PromptSection {
	return {
		key,
		render: (input) => {
			if (!partnerFixedSectionsSystemEnabled()) return undefined;
			return partnerFixedBlocksOf(input).get(key);
		},
	};
}

export const LIFECYCLE_SECTIONS: readonly PromptSection[] = [
	// 人格（2026-11-06 B2 分流）：非 chief 执事不注总管 persona；worker 用独立提示；
	// chief / 无记录旧会话用 SOUL 快照，读不到回落 PERSONA。
	{
		key: "persona",
		render: async (input) => {
			const conversationId = Number(input.conversationId);
			const chatKind = await chatKindOfSection(input);
			return collectInjections([personaProvider], {
				conversationId,
				partnerId: partnerOfSession(conversationId),
				chatKind,
			}).system[0]?.text;
		},
	},
	// 关于我（2026-11-19）：全局固定背景，紧跟 persona；worker / 群会话由 provider 自己跳过。
	// 正文每轮现读（文件），改完下一轮生效；每 Agent 开关在 partners.user_profile_read。
	{
		key: "user_profile",
		render: async (input) => {
			const conversationId = Number(input.conversationId);
			const chatKind = await chatKindOfSection(input);
			return collectInjections([userProfileProvider], {
				conversationId,
				partnerId: partnerOfSession(conversationId),
				chatKind,
				group: groupOfSession(conversationId),
			}).system[0]?.text;
		},
	},
	// 验证铁律（2026-11-10 批 12 §一.1）：紧跟 persona，固定字节。
	{
		key: "verification_iron_law",
		render: (input) => {
			const conversationId = Number(input.conversationId);
			return collectInjections([verificationIronLawProvider], {
				conversationId,
				partnerId: partnerOfSession(conversationId),
			}).system[0]?.text;
		},
	},
	// 开工前先问清（2026-11-10 批 19 §一）：只给总管 / 主对话。
	{
		key: "clarify_contract",
		render: async (input) => {
			const conversationId = Number(input.conversationId);
			const chatKind = await chatKindOfSection(input);
			return collectInjections([clarifyContractProvider], {
				conversationId,
				partnerId: partnerOfSession(conversationId),
				chatKind,
			}).system[0]?.text;
		},
	},
	// 执事固定段（2026-12-18）：岗位契约四节 / 当前目标 / 纪律各块进系统提示词；
	// 无内容（模块关 / 空节 / 非执事会话）整段省略；回滚开关关 → 全 undefined。
	...PARTNER_FIXED_SECTION_KEYS.map(partnerFixedSection),
	// 注入防线（2026-11-09 T2）：固定字节；关掉时整段省略。
	{
		key: "injection_guard",
		render: (input) =>
			collectInjections([guardProvider], { conversationId: input.conversationId })
				.system[0]?.text,
	},
	// 当前项目（2026-11-04 方案 §2.3）：每轮现渲染，不写进对话历史。
	{
		key: "current_project",
		render: (input) =>
			collectInjections([currentProjectProvider], { conversationId: input.conversationId })
				.system[0]?.text,
	},
	// 一生记忆库的库目录常驻段（2026-11-22 记忆外挂源批）：渲染走外接库的目录 provider
	//（同步读 memory-bank 的预取缓存；异步刷新由 startBankCatalogRefresh 每 10 分钟拉）。
	// 位置由本数组下标决定——排在 current_project 之后、delegate_executor 之前，
	// 与 INJECTION_ORDER.persona_catalog=46 的框架内顺序一致（46 > 40，< skills 50）。
	{
		key: "persona_catalog",
		render: (input) => {
			const conversationId = Number(input.conversationId);
			// 2026-11-24 旧形态退役：目录只有外接库一个来源；内置槽位整段不注（契约 §1.3）。
			if (!isExternalBankActive()) return undefined;
			return collectInjections([externalBankCatalogProvider], {
				conversationId,
				partnerId: partnerOfSession(conversationId),
				group: groupOfSession(conversationId),
			}).system[0]?.text;
		},
	},
	// 当前派活执行器（2026-11-16）：让总管/执事能回答“会派给谁、什么模型、什么权限”。
	// 读 .data/executor.json；设置变了这一行跟着变，前缀缓存失效一次是用户主动改的预期。
	{
		key: "delegate_executor",
		render: () => (chancellorEnabled() ? getAgentDelegationPort().executorLine() : undefined),
	},
	// L1 技能索引（2026-10-31 方案 D5）：按会话冻结（provider 内部走 indexFor）。
	{
		key: "skills",
		render: (input) =>
			collectInjections([skillsProvider], { conversationId: input.conversationId })
				.system[0]?.text,
	},
	// 低频工具索引（2026-11-16 C 段）2026-11-25 起不再进 system：它随工具加载变短，
	// 留在固定前缀里等于每次加载都改前缀。改由 beforeRequest 走尾部消息注入（见下方消息注入）。
];

/**
 * AgentState.tools 的启用过滤（2026-11-25）：未设置 = 全启用；数组 = 白名单；`{ remove }` = 黑名单。
 * 与内核 `resolveAgent` 的 `filterTools` 同口径，只为在 hook 里还原 `agent.deferred`。
 */
function enabledByAgentTools(state: Readonly<AgentState> | undefined): (name: string) => boolean {
	const tools = state?.tools;
	if (Array.isArray(tools)) {
		const allowed = new Set(tools.map(String));
		return (name) => allowed.has(name);
	}
	const removed = new Set((tools?.remove ?? []).map(String));
	return (name) => !removed.has(name);
}

/**
 * 已经 offer 给模型的工具名（2026-11-25）：`modelTools` 为数组 = 恰好这些；对象 = `add − remove`；
 * 未设置 = 空。延迟候选全是 deferred，非 deferred 的工具不在候选里，这里只需覆盖加载 / 提升的名单。
 */
function offeredByAgentModelTools(state: Readonly<AgentState> | undefined): Set<string> {
	const modelTools = state?.modelTools;
	if (Array.isArray(modelTools)) return new Set(modelTools.map(String));
	const removed = new Set((modelTools?.remove ?? []).map(String));
	const offered = new Set<string>();
	for (const name of modelTools?.add ?? []) {
		if (!removed.has(String(name))) offered.add(String(name));
	}
	return offered;
}

async function openHarness(): Promise<Harness> {
	// 测试闸门（2026-12-07 方案《会话库编号冲突》D1）：必须是第一行。测试进程（NODE_TEST_CONTEXT）
	// 用默认相对路径打开 = 打开仓库真实的 .data/agent.sqlite——另一个进程也会打开它，pi-durable
	// 的记录编号就撞车。在这里拦下时库、MCP 子进程什么都还没拉起。豁免：LIFEDIARY_ALLOW_LIVE_DATA=1。
	assertLiveDataAllowed({ env: process.env, dbPath: DB_PATH, cwd: process.cwd() });
	const config = readLlmConfig();
	if (!config) throw new Error("LLM 未配置：设 LLM_API_KEY 之后再启动");

	// 会话库单写入者锁（同方案 D3）：打开库之前确认没有别的活进程持有 `<库>.lock`；别的进程占着
	// 就抛 storage_locked:（聊天入口按它归类到 storage_conflict）。同进程重开（弃用 / 维护窗口）
	// 是自己持锁，放行；只在进程退出时释放。回滚：AGENT_DB_SINGLE_WRITER=false。
	acquireSessionDbLock(DB_PATH);
	mkdirSync(dirname(DB_PATH), { recursive: true });
	const storage = await openNodeSqliteStorage(DB_PATH);

	const registry = createRegistry();
	// pi 自带的那套读写改跑命令：走执行环境，比我们自己写的完整
	registry.install(CodingTools);
	const raw = createTools({
		memory: memoryEngine,
		scopeOf,
		// 记忆归属（2026-12-23 总管记忆拆分）：总管 / 主对话 → `partner:chief`，真执事 → `partner:<id>`；
		// 执事库读失败或 `CHIEF_MEMORY_PRIVATE=false` → null（回到旧口径 global + session）。
		ownerScopeOf: memoryOwnerScopeOf,
		skills: skillStore,
		// 技能可见性归属（2026-11-21）：worker 会话走保留键 `worker`，不再回落 chief；
		// 执事用真实 uuid，主对话 / 未链接旧会话仍是 chief。单测 / 探针不传 = 旧行为。
		skillOwnerOf: async (conversationId: number) => {
			if (!COMPANIONS_ENABLED) return null;
			const linked = partnerOfSession(conversationId);
			if (linked) return linked;
			try {
				const harness = await getHarness();
				const kinds = await harness.snapshot(ChatKinds, CTX);
				return kinds?.byInternal?.[String(conversationId)] === "worker" && workerSkillScopeEnabled()
					? WORKER_SKILL_OWNER
					: CHIEF_PARTNER_ID;
			} catch {
				return CHIEF_PARTNER_ID;
			}
		},
		delegate: chancellorEnabled(),
		// 项目前置（2026-11-03 方案 §5.5）：派新活前先过登记表。
		projects: projectsStore(),
		// 任务单跑完回灌会话：空闲就自动出现一轮汇报，正忙则由 durable
		// 排到本轮结束（见 sayInChat 的取舍说明）。
		reportDelegation: (conversationId: number, report: any) => {
			void reportDelegationResult(conversationId, report);
			// 进度消息只落会话，不唤醒（2026-12-08 双向消息方案 §7）。
			if (report?.messageKind === "progress") return;
			// 汇报写了就唤醒（批 29）：两条结算路径都汇到这个回调，结构保证不漏。
			void getAgentDelegationPort().wakeOnDelegationReport(conversationId, report);
		},
		// 2026-12-10 收敛：提问结束本轮的单，settle 不再重复汇报 / 唤醒。
		hasActiveEscalation: (ticketId: string) =>
			getAgentDelegationPort().hasActiveEscalation(ticketId),
		// web_search 的整次调用预算（2026-11-24 M1）：每次调用现读策略。
		// 总开关关 → 不传第三参 = 与今天逐字节相同（每源 20s，没有整次预算）。
		search: {
			...searchModule,
			webSearch: (query: string, count?: number) => {
				const resolved = resolveToolPolicy(process.env);
				const timeoutMs = resolved.enabled
					? (resolved.tools.web_search?.effective.timeoutMs ?? undefined)
					: undefined;
				return searchModule.webSearch(
					query,
					count,
					timeoutMs === null || timeoutMs === undefined ? undefined : { timeoutMs },
				);
			},
		},
		// 执事间递话（2026-11-08 扫尾批 8d）：执事能力 + 通道开关**双闸**，
		// 关任一个 → `send_to_agent` 不上架（模型侧 tool_unavailable = 本批的回滚形态）。
		// worker 插话通道（2026-11-19 插话统一 批1）：WORKER_STEER_ENABLED=false 时
		// 不注入 workerSteer → send_to_agent 保持改动前的形态（无 mode 参数、不认单号）。
		// 转发实现懒加载 delegation-actions：避免装配期静态拉起整条派单模块图。
		relay:
			COMPANIONS_ENABLED && partnerRelayEnabled()
				? {
						deliver: deliverPartnerRelay,
						...(getAgentDelegationPort().workerSteerEnabled()
							? {
									workerSteer: {
										forward: (ticketId: string, mode: "steer" | "followUp", text: string, senderConversationId?: number | null) =>
											Promise.resolve()
												.then(() => {
													const delegationPort = getAgentDelegationPort();
													return delegationPort.forwardWorkerMessageAction(
														delegationPort.chancellorWorkRoot(),
														ticketId,
														{ mode, text },
														senderConversationId,
													);
												})
												.then((result) => {
													const body = result.body as {
														ok?: boolean;
														error?: string;
														message?: string;
													};
													return { ok: body.ok === true, error: body.error, message: body.message };
												}),
									},
								}
							: {}),
					}
				: null,
		// 自建巡逻（2026-11-08 刀二 E4）：ROUTINE_SELF_SERVICE=false → 工具不上架；
		// 上架时把排链函数注入工具，避免 tools.ts 反向 import routines.ts 绕成环。
		routineSelfService: routineSelfServiceEnabled(),
		scheduleRoutine: (routineId: string) => routineEngine().ensureScheduled(routineId),
		// 自建规则的首轮来源标记（2026-11-10 批 15 §三）：routine_manage 建规则时落一笔。
		markSelfRoutine: (routineId: string) => routineEngine().markSelfCreated(routineId),
		// 执事自开新线（2026-11-30）：开关开才传（关 → partner_self_session 不上架）。
		// 建线 / 标题 / 交接话都在 openPartnerSelfSessionLine 里（与单测同一份实现）。
		partnerSelfSession: partnerSelfSessionEnabled() ? openPartnerSelfSessionLine : null,
		// agent 中途播报（2026-11-10 批 13 §三）：默认开；AGENT_PROGRESS_REPORT=false → 不上架。
		progressReport: progressReportEnabled(),
		// 技能分类建议落盘（2026-11-10 批 30 修订）：SKILL_ADVICE=false → save_skill_advice
		// 不上架。评估在总管对话里做（设置页预填提示词 → 总管逐条评估 → 本工具写快照），
		// 快照路径与 skills-api 的 advice 端点同一个文件（skillAdvicePath）。
		skillAdviceSave: skillAdviceEnabled() ? makeSkillAdviceSaver(skillAdvicePath()) : null,
		// 提醒沉淀建议落盘（2026-11-19 批4）：REMINDER_DISTILL_ENABLED=false → save_reminder_advice
		// 不上架。流程照批 30：记忆页/人设页入口预填提示词 → 总管蒸馏 → 本工具写快照，
		// 人在记忆页逐条采纳才写偏好（D18）。快照路径与 reminder-advice 端点同一个文件。
		reminderAdviceSave: reminderAdviceEnabled() ? makeReminderAdviceSaver(reminderAdvicePath()) : null,
		// 压缩摘要检索（2026-12-05 P1）：`COMPACTION_RECALL_ENABLED`（注册期，requires 归档父闸）
		// 且 store 已注入才把 `history_recall` 上架；关 / 没库 = 不注册（重启生效，一行回滚）。
		compactionArchive: flagEnabled("COMPACTION_RECALL_ENABLED") ? getCompactionArchiveStore() : null,
		// 会话考古（2026-11-09 T4 §4）：默认开；AGENT_RECALL_SESSIONS=false → 不传，
		// `recall_sessions` 整块不注册（模型侧 tool_unavailable，一行回滚）。
		// 用 getHarness() 惰性取：createTools 执行时 harness 还没 open，真正调用时已就绪。
		recallSessions: recallSessionsEnabled()
			? (query: string, options: any) =>
					getHarness().then((harness) => searchSessions(harness, query, options))
			: null,
		// 记忆库槽位（2026-11-23 外部记忆库接入；2026-11-24 旧形态退役）：恒注入，
		// recall / remember 按槽位分发（工具名不变）。外部库起进程/不回落的口径由
		// beforeTool 的外部 remember 闸门与 memory-bank 的 bank* 承担。
		memoryBank: {
			active: () => activeBank(),
			ask: (question: string, options: any) => bankAsk(question, options),
			write: (input: any) => bankWrite(input),
			writable: () => bankWritable(),
		},
	});
	// 本地 MCP（2026-11-30 方案 §5.5）：连接 + 注册工具**追加在现有工具之后**
	//（tool_search 之后），不插入、不重排既有工具；空配置时 mcpTools = []，
	// 下面 markDeferred 的输入与改动前逐字节相同。
	const mcpTools = await loadMcpTools();
	// 低频工具索引（C 段）：只在清单内工具上补 deferred，浅拷贝、不改原对象、不动注册顺序。
	// tool_search 是 createTools 末尾追加的，名字不在清单里，原样通过。
	const lifediaryTools = markDeferred([...raw, ...mcpTools]);
	// 低频工具索引（2026-11-25 移出 system）：beforeRequest 用的延迟候选。
	// hook API 拿不到 resolved `agent.deferred`，这里用注册期属性（markDeferred 打上的 deferred）
	// 与 AgentDoc 的 tools / modelTools 现算同一份口径；名单为空时就是空数组、索引段不出现。
	const deferredCandidates = [...(CodingTools.tools ?? []), ...lifediaryTools].filter(
		(tool) => tool.deferred === true && (tool.callers === undefined || tool.callers.includes("model")),
	);
	// 会话归属项目（2026-11-15 项目记忆方案）：给 project-scope 注入快照源（零依赖小模块，
	// assist/lifecycle-harness 都不反向 carry 它——环与测试加载面的坑见该文件头注释）。
	// getHarness() 惰性取：接线时 harness 还没 open，真正调用时已就绪。
	setProjectBindingsSource(async () => {
		const harness = await getHarness();
		const [chats, bindings] = await Promise.all([
			harness.snapshot(Chats, CTX),
			harness.snapshot(ChatProjects, CTX),
		]);
		const pairs: Array<readonly [number, string]> = [];
		for (const [conversationId, internalId] of Object.entries(chats?.byExternal ?? {})) {
			const projectId = bindings?.byInternal?.[String(internalId)];
			if (projectId) pairs.push([Number(conversationId), projectId] as const);
		}
		return pairs;
	});
	// 人格挂载（2026-11-15 项目记忆挂载跟人走方案）：kind 判定快照源。链接执事的会话
	// 由 partnersStore 现查（sync）；这里只补 chief / worker 的 durable 一半。
	setChatKindsSource(async () => {
		const harness = await getHarness();
		const kinds = await harness.snapshot(ChatKinds, CTX);
		return { ...(kinds?.byInternal ?? {}) };
	});
	// 项目名解析（2026-11-15 项目记忆多挂载）：uuid → 名字，供注入行归属标注与
	// 负责项目索引。含归档项目（挂载校验口径含归档——记忆还在，名字也该在）。
	setProjectLabelResolver((projectId) => {
		const project = projectsStore()
			.listProjects(true)
			.find((entry) => entry.id === projectId);
		return project?.name ?? null;
	});
	// 项目存活判定（2026-11-16 归档 / 删除项目退出召回库）：三条召回入口装配候选池前
	// 都先问这里。findProject 按 id 查（含归档行）——归档 → archived，登记没了 → missing。
	setProjectStateResolver((projectId) => {
		const project = projectsStore().findProject(projectId);
		if (!project) return "missing";
		return project.archived ? "archived" : "active";
	});
	// 工具结果投影挂载判定依赖（2026-11-13 工具层结果契约化 §5）：store 与 ChatKinds 现查，
	// tool-projection 只收纯函数。getPartner 读不到（无 partners 行）时按 null 走默认判定。
	setProjectionDeps({
		partnerIdOfSession: (sessionId) => {
			if (!COMPANIONS_ENABLED) return null;
			try {
				return partnersStore().partnerIdOfSession(sessionId);
			} catch {
				return null;
			}
		},
		getPartner: (id) => partnersStore().get(id),
		chatKindOf: async (sessionId) => {
			try {
				const harness = await getHarness();
				const kinds = await harness.snapshot(ChatKinds, CTX);
				return kinds?.byInternal?.[String(sessionId)] ?? null;
			} catch {
				return null;
			}
		},
	});
	registry.install(
		(lifediaryExt = defineExtension({
			name: "lifediary",
			tools: lifediaryTools,
			sections: LIFECYCLE_SECTIONS,
			hooks: [
				// 权限闸门：pi 本身不带，这是唯一能拦下工具调用的地方
				hook(ToolTask, {
					beforeTool: async (call: ToolHookCall, api, context) => {
						// 闸门留痕（2026-11-09 保证实现纵深 §5）：所有拦下都经这里收口，
						// 保证"模型看得到、账上也有一行"。只记工具名 + 类别，**不记参数**。
						const blocked = (
							reason: string,
							category: GateBlockCategory,
							source: string,
						) => {
							auditGateBlock({
								conversationId: api.conversationId,
								tool: call.name,
								category,
								source,
							});
							// 时间线：按内部会话 id 反查本轮单号，只记工具名 + 闸门类别 + 拦下标记。
							recordTimelineEvent({
								conversationId: api.conversationId,
								kind: "gate",
								name: category,
								ok: false,
							});
							return { block: reason };
						};
						if (toolsBlocked.has(api.conversationId)) {
							return blocked(
								"本轮工具调用已达上限，请直接用已有信息回答",
								"turn-limit",
								"turn-limit",
							);
						}
						// 外部记忆库槽位（2026-11-23）：remember 从「只写可清理的小库」变成
						// 「起进程写外部库」，整条闸门按写工具对待。计算提前到无人值守判定之前，
						// 这样 unattended 的 allow/skip 也按外部 remember 的写工具能力面判。
						// 内置模式 externalRemember=false，判定与改动前逐字节一致。
						const externalRemember = call.name === "remember" && activeBank() === "external";
						// 无人值守（2026-11-10 批 13 §一/§二）：**先于一切审批判定**。
						// 三态收口——allow / skip / deny；绝不落 pending 等人（人在睡觉）。
						// 开关默认 false：关着时这一整块不执行，行为与改动前逐字节一致。
						let unattendedAllow = false;
						if (unattendedPolicyEnabled() && isUnattended(api.conversationId)) {
							const verdict = resolveUnattendedVerdict(
								call.name,
								externalRemember ? EXTERNAL_REMEMBER_CAPABILITY : capabilityOf(call.name),
							);
							if (verdict === "deny") {
								return blocked(unattendedDenyReason(call.name), "policy", "unattended");
							}
							if (verdict === "skip") {
								noteUnattendedSkip(api.conversationId, call.name);
								// 跳过不是失败：模型拿到固定话术，继续做不需要花钱的部分。
								return blocked(UNATTENDED_SKIP_MESSAGE, "policy", "unattended-skip");
							}
							// allow = 照常执行，**而且不再走下面的审批**：否则自定义的
							// `AGENT_APPROVAL_CRITICAL_TOOLS` 仍可能把 allow 的工具问成 pending。
							unattendedAllow = true;
						}
						// 中途播报的上架范围（2026-11-10 批 13 §三.4）：只在执事轮 / 任务专线；
						// 主人对话里不需要（人就在看着），结构性拦下而不是靠模型自觉。
						if (call.name === PROGRESS_TOOL_NAME && !progressReportAllowed(api.conversationId)) {
							return blocked(
								"这个会话不需要中途播报（主人就在对话里看着）；把结果直接写进回复即可。",
								"policy",
								"progress-scope",
							);
						}
						// 结构化提问（2026-11-09 §3）：借审批 pending 管线挂一张问题卡，
						// 本轮到此收尾；人答复后由答复端点 followUp 续跑。
						// 校验失败只回给模型（不建 pending、不算闸门拦下）。
						if (call.name === ASK_USER_TOOL_NAME && askUserEnabled()) {
							const created = createAskUserPending({
								conversationId: api.conversationId,
								callId: call.id,
								args: call.arguments,
							});
							return { block: created.ok ? ASK_USER_WAITING_MESSAGE : created.message };
						}
						// 2026-11-30 取消自主轮第二套规则：结构性拒绝（扩权表 / 遥控设备 /
						// 缺 project）整套删除，审批统一交给下面的 needsApproval。
						// `origin=autonomous` 只保留审计标记。
						const autonomous = isAutonomyTurn(api.conversationId);
						// 执事间递话的通道闸（2026-11-08 扫尾批 8d）：先于通用闸门。
						// 防乒乓是结构保证 —— 递话触发的轮次里工具在这里被摘掉（方案 §一.5），
						// 与模型说了什么无关。主人对话 / 群会话 / 自主轮同样在这条拦下。
						if (call.name === RELAY_TOOL_NAME && partnerRelayEnabled()) {
							const relayBlock = relayToolBlockReason(api.conversationId);
							if (relayBlock) return blocked(relayBlock, "relay", "relay");
						}
						// 外部 remember 在只读档必须拦（文案说明换档 / 切回原生）；
						// externalRemember 已在无人值守判定前算好。
						// 只读 / 在工作区内修改两档要判命令文本（2026-11-14）：查看类命令放行，
						// 其余照旧拦。上下文缺一不可——拿不到命令就退回"一律拦"。
						let readOnly = readOnlyBlockReason(call.name, {
							args: call.arguments,
							workspaceRoots: workspaceRootsReal(),
							cwd: sessionCwd(api.conversationId),
						});
						if (!readOnly && externalRemember) {
							readOnly = externalRememberBlockReason(policy.access);
						}
						// 2026-11-30 取消自主轮第二套规则：不再有 risk.forceAsk / strict 档，
						// 自主轮与普通轮一样只走 needsApproval（origin 仅作审计）。
						let verdict: ApprovalVerdict;
						if (externalRemember) {
							// 按 critical 档（契约 §1.4）：ask-all / ask-critical 都弹审批；
							// approval=none 是用户显式选择，不弹。只读档的 block 仍最优先。
							verdict = readOnly
								? ({ kind: "block", reason: readOnly } as const)
								: externalRememberApproval(policy.approvalLevel) === "ask"
									? ({ kind: "ask" } as const)
									: ({ kind: "allow" } as const);
						} else {
							verdict = needsApproval(policy, call.name, readOnly);
						}
						// 无人值守 allow：执行但不再问。显式 block（黑名单 / 只读档）仍然优先——
						// 那是用户写死的边界，不是"要不要人点头"。
						if (unattendedAllow && verdict.kind !== "block") verdict = { kind: "allow" };
						if (verdict.kind === "block") {
							return blocked(verdict.reason, "policy", "policy");
						}
						// 最大工作区物理边界（2026-11-04 方案 §2.4）：write/edit 的目标路径
						// 解析后必须落在工作区根内。未设工作区时旁路（不把没配的人锁死）。
						// 放在审批之前：越界是硬拒绝，没有"确认后就能写"的说法。
						const pathBlock = pathGuardBlockReason({
							tool: call.name,
							args: call.arguments,
							workspaceRoots: workspaceRootsReal(),
							cwd: sessionCwd(api.conversationId),
							access: policy.access,
							allowedFiles: sessionFilesOf(api.conversationId),
						});
						if (pathBlock) return blocked(pathBlock, "path", "path-guard");
						// 防打转守卫（2026-11-05 批次A A1）：放在闸门之后——被拦的调用没执行，
						// 不喂守卫；铁证在执行前拦下，省掉一次注定无意义的执行。
						// 只统计顶层调用（嵌套不喂，防放大误判）；≥30s 节奏轮询在守卫内豁免。
						if (loopGuardEnabled() && call.parent === undefined) {
							const guardHit = loopGuardFor(api.conversationId).before(call.name, call.arguments);
							if (guardHit !== "ok") {
								console.warn(
									`[loop-guard] 会话 ${api.conversationId} 铁证中断 pattern=${guardHit.pattern} count=${guardHit.count} tool=${call.name}`,
								);
								return blocked(LOOP_GUARD_BLOCK_MESSAGE, "loop-guard", "loop-guard");
							}
						}
						// bash / powershell 默认超时（2026-11-04 批次一 A4；2026-11-24 M2 接策略）：
						// 只补模型没传的 timeout（policy 的 timeoutMs 是默认注入值，不是硬上限）。
						// - 总开关关：逐字节保持今天的行为——只判 bash，值取模块常量 BASH_TIMEOUT_S。
						// - 总开关开：tools > groups > legacy(AGENT_BASH_TIMEOUT_S) > default；
						//   powershell 也注入（今天它没有默认值，长命令永远走不到超时分支）。
						// 内核会拿返回的 arguments 重新校验（types.d.ts 的 ToolHooks.beforeTool）；
						// `timeout=0` 绝不能注入 —— 内核 validateTimeout 对 <=0 直接抛错。
						let injected: { timeout?: number } | undefined;
						if (call.name === "bash" || call.name === "powershell") {
							const a = call.arguments as { timeout?: number };
							if (a.timeout === undefined) {
								// legacy 传模块常量：总开关开时 `AGENT_BASH_TIMEOUT_S` 兜底仍是启动时的值（§3.4）。
								const timeoutSeconds = shellTimeoutInjectionSeconds(call.name, process.env, {
									bash: BASH_TIMEOUT_S > 0 ? BASH_TIMEOUT_S * 1000 : null,
								});
								if (timeoutSeconds > 0) injected = { ...a, timeout: timeoutSeconds };
							}
						}
						// 只读白名单（2026-11-09 任务书 T3 §2，默认关）：只降噪，不放宽封锁。
						// 位置刻意在 block / pathBlock / loop-guard 之后：那些判定已经把该拦的拦了，
						// 这里只把剩下的 `ask` 降成 `allow`。2026-11-30 起自主轮不再有强制问。
						if (
							verdict.kind === "ask" &&
							readAllowlistEnabled() &&
							isReadOnlyShellCommand(call.name, call.arguments, workspaceRootsReal(), sessionCwd(api.conversationId))
						) {
							verdict = { kind: "allow" };
						}
						// 审批（2026-11-04 批次二；2026-11-08 扫尾批 8c 默认为「等待态落库」形态）：
						//   - 先查一次性放行清单：人批准过的「同工具 + 同参数」重发 → 核销并放行；
						//     换参数就不命中，重新走审批（批了 A 不能执行 B）。
						//   - 没命中 → 落 pending：blocking 形态挂起等答复（旧行为），
						//     async 形态回拒绝性答复、本轮照常收尾，答复后由服务端 followUp 续跑。
						// 本会话记住过的工具直接放行（进程内，重启失效）。
						// 2026-11-30 取消自主轮第二套规则：自主轮不再禁"记住"绕过，
						// 与普通轮同一条审批口径；origin=autonomous 只做审计。
						// 外部记忆库的 remember 是「每写必弹」：不复用内置 remember 的「本会话记住该工具」
						// 一次性放行——同一个名字在内置模式下不弹审批，不能让它顺手把外部写也放掉。
						if (verdict.kind === "ask" && (externalRemember || !approvalStore().isRemembered(api.conversationId, call.name))) {
							const mode = approvalMode();
							const timeoutS = approvalTimeoutSeconds(process.env);
							// 指纹拿**原始 arguments** 算（不能拿截断后的 args 摘要，否则长参数永远对不上）
							const argsHash = approvalArgsHash(call.arguments);
							const openPending = () => {
								const pending = approvalStore().create({
									callId: call.id,
									conversationId: api.conversationId,
									tool: call.name,
									// 与 tool 事件同一口径截断；这份摘要会落盘（有意），永不进日志
									args: toolArgs(call.arguments).args ?? "",
									argsHash,
									// async 形态下 deadlineAt 只作展示（旧客户端倒计时），不据此结算
									timeoutMs: timeoutS * 1000,
									...(autonomous ? { origin: "autonomous" as const } : {}),
									// 世界状态快照（批 19 §七）：只对 write / edit，且开关打开时才拍；
									// 缺省不写 = 与改动前逐字节一致。
									...(() => {
										if (!confirmWorldStateEnabled()) return {};
										const world = worldStateTarget(call.name, call.arguments, sessionCwd(api.conversationId));
										return world ? { worldState: world } : {};
									})(),
								});
								// 借派活通道发给对话流（见 delegation.ts 模块头注释）
								getAgentDelegationPort().emitDelegation(api.conversationId, {
									type: "approval",
									callId: pending.record.callId,
									tool: pending.record.tool,
									args: pending.record.args,
									deadlineAt: pending.record.deadlineAt,
									...(autonomous ? { origin: "autonomous" as const } : {}),
								});
								return pending;
							};
							const grant = mode === "async"
								? approvalStore().consumeGrantEntry(api.conversationId, call.name, argsHash)
								: null;
							if (mode === "async" && grant) {
								// 命中：批准的调用，复判等待期里可能变了的策略与边界（与旧路径同一口径）
								const recheck = readOnlyBlockReason(call.name, {
									args: call.arguments,
									workspaceRoots: workspaceRootsReal(),
									cwd: sessionCwd(api.conversationId),
								});
								if (recheck) return blocked(recheck, "policy", "policy-recheck");
								const recheckPath = pathGuardBlockReason({
									tool: call.name,
									args: call.arguments,
									workspaceRoots: workspaceRootsReal(),
									cwd: sessionCwd(api.conversationId),
									access: policy.access,
									allowedFiles: sessionFilesOf(api.conversationId),
								});
								if (recheckPath) return blocked(recheckPath, "path", "path-guard-recheck");
								// 世界状态重验（批 19 §七）：批准后目标文件被改过 → 拒绝执行，让模型重新确认。
								// 只对 write / edit；开关默认关。
								if (confirmWorldStateEnabled() && WORLD_STATE_TOOLS.has(call.name)) {
									const verdict = verifyWorldState(
										grant.worldState,
										worldStateTarget(call.name, call.arguments, sessionCwd(api.conversationId)),
									);
									if (!verdict.ok) {
										return blocked(verdict.reason, "approval", "world-state");
									}
								}
							} else if (mode === "blocking") {
								const status = await waitForApproval(openPending(), timeoutS, context.abortSignal);
								if (status !== "approved") {
									// 拒绝带指导语（2026-11-09 §4.1）：blocking 形态的答复在记录里，
									// 不带 feedback 时 denialReason 逐字节等于旧文案。
									// ask_user 走 /answer，不会进 blocking；万一出现按中止处理。
									const denial =
										status === "answered" ? ("aborted" as const) : status;
									// 同类失败连击（批 12 遗留补全）：被拒 / 超时各算一类。
									// 同一个工具连着三次被拒，说明该换做法而不是继续要授权。
									failureStreak().recordFailure(
										`tool:${call.name}`,
										status === "rejected" ? "rejected" : "timeout",
									);
									return blocked(
										denialReason(
											denial,
											call.name,
											timeoutS,
											approvalStore().recordOf(call.id)?.feedback,
										),
										"approval",
										"approval",
									);
								}
								// 批准后复判：等待期间可能被切到只读 / 拉黑 / 换工作区
								const recheck = readOnlyBlockReason(call.name, {
									args: call.arguments,
									workspaceRoots: workspaceRootsReal(),
									cwd: sessionCwd(api.conversationId),
								});
								if (recheck) return blocked(recheck, "policy", "policy-recheck");
								const recheckPath = pathGuardBlockReason({
									tool: call.name,
									args: call.arguments,
									workspaceRoots: workspaceRootsReal(),
									cwd: sessionCwd(api.conversationId),
									access: policy.access,
									allowedFiles: sessionFilesOf(api.conversationId),
								});
								if (recheckPath) return blocked(recheckPath, "path", "path-guard-recheck");
							} else {
								// async：同一件事只挂一张卡（模型重试同参数时不再重复弹），
								// 然后回拒绝性答复让本轮收尾——零挂起、零等待。
								if (!approvalStore().findPending(api.conversationId, call.name, argsHash)) {
									openPending();
								}
								return { block: APPROVAL_WAITING_MESSAGE };
							}
						}
						// 告诉客户端"现在开始动手了"（工具可能跑几十秒，界面上不能一直空白）
						emitPhase(api.conversationId, "working");
						emitTool(api.conversationId, {
							name: call.name,
							status: "start",
							label: toolLabel(call.arguments),
							...toolArgs(call.arguments),
						});
						// 首次动工具时按 D3 切一次思考档（短会话才切，切了就保持）
						await switchThinkingOnTool(api, context);
						// 事件表（P3）：记写工具起点；afterTool 用它算耗时（不记参数）。
						if (WRITE_TOOLS.has(call.name)) {
							writeToolStartedAt.set(call.id, Date.now());
							if (writeToolStartedAt.size > WRITE_TOOL_STARTS_MAX) {
								const oldest = writeToolStartedAt.keys().next().value;
								if (oldest !== undefined) writeToolStartedAt.delete(oldest);
							}
							// 错误自愈幂等边界（2026-12-06 路径 1.2）：这一轮从此不许自动重试。
							// 记在"真正执行前"而不是 afterTool：执行到一半失败也可能留下副作用，宁可保守。
							noteWriteToolExecuted(api.conversationId);
						}
						// 唯一出口：批准后也走这里，保住上面算好的 bash 超时注入
						return injected ? { arguments: injected } : undefined;
					},
					// 工具跑完、把结果交回模型 → 又回到"在思考"
					afterTool: async (call: ToolHookCall, result, api) => {
						// 恢复注记（2026-11-09 任务书 T3 §5）：`delegate resume:true` = 一次续跑，
						// 记一笔；下一次模型请求前由 beforeRequest 注入一次「先查再动」。
						// 放在这里而不是 tools.ts：工具侧不必知道 agent/ 的存在。
						if (call.name === "delegate" && (call.arguments as { resume?: boolean }).resume === true) {
							markRecoverResume(api.conversationId);
						}
						// 同类失败连击（批 12 遗留补全）：工具报错 / 超时各算一类，连到 3 次建议人接管。
						// 来源用工具名——同一个工具反复栽才是可行动的信号；只记账，文案由调用方决定。
						if (call.parent === undefined) {
							const streakSource = `tool:${call.name}`;
							if (result.isError) {
								// 例行轮安静契约的"读失败不当无新"（批 21 §三）：本轮工具报过错，
								// 产出就不能当安静吞掉——partner-runtime 收轮时取走。
								noteTurnToolError(api.conversationId, call.name);
								const text = typeof result.output === "string" ? result.output : "";
								const isTimeout = /timed out|timeout/i.test(text);
								failureStreak().recordFailure(streakSource, isTimeout ? "timeout" : "tool-error");
							} else {
								failureStreak().recordSuccess(streakSource);
							}
						}
						// 防打转守卫记账（批次A A1）：铁证已由 beforeTool 拦下，这里只出疑似告警。
						// 被闸门拦下的调用走不到这里（beforeTool 提前 return），天然不喂守卫。
						if (loopGuardEnabled() && call.parent === undefined) {
							const warned = loopGuardFor(api.conversationId).after(call.name, call.arguments, {
								isError: result.isError,
								output: result.output,
							});
							if (warned !== "ok") {
								console.warn(
									`[loop-guard] 会话 ${api.conversationId} 疑似打转 pattern=${warned.pattern} count=${warned.count} tool=${call.name}`,
								);
							}
						}
						// shell 超时结算（2026-11-09 任务书 T3 §3；2026-11-24 M2 由策略驱动）：
						// 只认内核固定文案（`Command timed out after N seconds`），然后按 onTimeout 结算：
						//   - background：服务端自己 spawn 同一条命令继续跑；工具结果换成「已转到后台」；
						//   - cancel：换成「已按策略取消」错误 + canceled 诊断（明确不要重试）；
						//   - fail：原样透出内核超时错误（今天的行为）。
						// 总开关关：`shellTimeoutDecision` 逐字节保持旧路径——只认 `AGENT_BASH_BG_TIMEOUT`。
						// 先决定再发工具帧——否则 UI 先看到一个失败帧、模型却收到「已转到后台」。
						const shellTool = call.name === "bash" || call.name === "powershell";
						const decision = shellTool
							? shellTimeoutDecision(call.name as "bash" | "powershell", process.env)
							: null;
						const timeoutS = shellTool ? timeoutSecondsFromResult(result) : null;
						const command = (call.arguments as { command?: unknown }).command;
						const timeoutCommand =
							timeoutS !== null && typeof command === "string" && command.trim() ? command : null;
						let backgrounded: ReturnType<typeof replacedResult> | undefined;
						let canceled: ReturnType<typeof canceledResult> | undefined;
						if (decision !== null && timeoutCommand !== null && timeoutS !== null) {
							if (decision.action === "background") {
								const moved = moveToBackground({
									command: timeoutCommand,
									cwd: sessionCwd(api.conversationId),
									timeoutSeconds: timeoutS,
									// 2026-11-24：记录带发起工具与会话，列表可按会话过滤。
									tool: call.name,
									kind: "shell",
									conversationId: api.conversationId,
									// notify:false = 只留 index / log，不写会话、不唤醒（方案 §5.1）。
									// 旧路径 `shellTimeoutDecision` 恒给 true，行为与改动前一致。
									...(decision.notify
										? {
												onFinished: (record: any, logTail: string) => {
													const tail = logTail.trim();
													// 既有行为（批3 前）：只写记录不开轮。
													void sayInConversation(
														api.conversationId,
														`后台任务 ${record.id} 已结束（退出码 ${record.exitCode ?? "未知"}）。` +
															(tail ? `\n最后一段输出：\n${tail}` : ""),
													).catch(() => undefined);
													// 批3（唤醒管道）：完成即唤醒——在写记录之外投一条 bgjob 信封，
													// 唤醒轮落在发起会话所属执事的 canonical 主会话。信封只递原料
													//（命令摘要 / 退出码 / 尾部 ≤400 字），说不说由执事自己定。
													getAgentDelegationPort().wakeOnBgJobFinish(
														api.conversationId,
														bgJobWakePayload(record, tail, record.status === "done" ? "done" : "failed"),
													);
												},
												// 批3：运行中输出变化检测（ZCode 式）。间隔 BG_JOB_WATCH_INTERVAL_S
												// （默认 0=关，仅完成唤醒）；检测在 bash-background，投递走同一入口。
												onOutputChange: (record: any, logTail: string) => {
													getAgentDelegationPort().wakeOnBgJobFinish(
														api.conversationId,
														bgJobWakePayload(record, logTail, "running"),
													);
												},
											}
										: {}),
								});
								backgrounded = replacedResult(moved.message);
							} else if (decision.action === "cancel") {
								canceled = canceledResult(
									`命令超过 ${timeoutS} 秒，已按工具策略取消。不要重试同一条命令；需要继续就换个方式（更短、拆步）。`,
								);
							}
						}
						// 路径类报错补事实（2026-11-17）：只给 cwd / 主工作区，不改路径、不改成败
						const hinted =
							backgrounded === undefined && canceled === undefined
								? pathFailureHint(call, result, api.conversationId)
								: undefined;
						const finalResult = backgrounded ?? canceled ?? hinted ?? result;
						// 阶段 1.1（2026-12-06 / 2026-12-20）：先判「读文件未变」（同会话同 hash 换短桩），
						// 再对剩下的结果判字符大小落盘，最后按 token 估算判预算（CJK 等高 token 密度）。
						// 只替换模型可见的 output，结构化字段原样保留。
						// 嵌套调用（工具内部 executeTool）不处理：它的 output 是给程序读的，
						// 换成短桩等于改程序语义；顶层调用才是模型上下文。
						let settledResult = finalResult;
						if (call.parent === undefined) {
							const stateOutcome = await applyReadFileState(finalResult, {
								conversationId: api.conversationId,
								toolName: call.name,
								arguments: call.arguments,
								cwd: sessionCwd(api.conversationId),
							});
							const spillOutcome = await spillToolResult(stateOutcome.result, { toolName: call.name });
							const budgetOutcome = await applyToolResultTokenBudget(spillOutcome.result, {
								toolName: call.name,
							});
							settledResult = budgetOutcome.result;
						}
						emitPhase(api.conversationId, "thinking");
						emitTool(api.conversationId, {
							name: call.name,
							status: "end",
							ok: settledResult.isError !== true,
							...toolOutput(settledResult),
							// 编辑类工具带 diff（批 33）：现场工具行与文件汇总和历史 steps 同一份事实
							...toolDiff(settledResult),
						});
						// 工具用量账（2026-11-17）：只计模型真实发起并执行完的调用
						//（被闸门拦下 / 校验失败不经 afterTool，见内核 tool.js call phase 提前 settle）；
						// 成败分桶给"按频率动态调整上下文"当数据底座，写失败只 warn 不挡主流程。
						if (call.parent === undefined) {
							recordToolUse(call.name, settledResult.isError !== true);
							// 时间线：只记工具名 + 成败，不记 output / diff / 参数。
							recordTimelineEvent({
								conversationId: api.conversationId,
								kind: "tool",
								name: call.name,
								ok: settledResult.isError !== true,
							});
							// 事件表（P3）：只记写工具；名 / 耗时 / 成败 / 结果字节数，不记参数与输出。
							if (WRITE_TOOLS.has(call.name)) {
								const startedAt = writeToolStartedAt.get(call.id);
								writeToolStartedAt.delete(call.id);
								const output = settledResult.output;
								let bytes = 0;
								try {
									bytes =
										typeof output === "string"
											? Buffer.byteLength(output, "utf8")
											: Buffer.byteLength(JSON.stringify(output ?? ""), "utf8");
								} catch {
									bytes = 0;
								}
								emitEvent({
									scope: "tool",
									scopeId: call.name,
									kind: "tool_call",
									actor: "agent",
									data: {
										tool: call.name,
										ok: settledResult.isError !== true,
										bytes,
										...(startedAt !== undefined ? { ms: Math.max(0, Date.now() - startedAt) } : {}),
										// 审计（阶段 4.5）：自主轮里的写工具带 auto 标记；普通轮 / 开关关时不带这个键。
										...writeToolAuditAuto(api.conversationId),
									},
								});
							}
						}
						// 原样返回 undefined = 内核保留原结果；只有真替换过才回传新结果。
						return settledResult === result ? (backgrounded ?? canceled ?? hinted) : settledResult;
					},
				}),
				// 每次请求前：注入记忆 + 数这是本轮的第几个工具回合
				hook(GenerationTask, {
					beforeRequest: async (request, api, ctx) => {
						// 历史 assistant 的 thinking 默认不回放（2026-11-25 上下文瘦身）：
						// 适配层会把 thinking block 原样发成上游 `reasoning_content`，实测最后
						// 约 29k token 全是重复思考。只改这一次请求的视图，durable entry 不动。
						// `CHAT_REPLAY_THINKING=true` 回到旧形态。
						const outgoing = replayThinkingEnabled()
							? { messages: [...request.messages], changed: false }
							: stripReplayedThinking(request.messages);
						const lastUser = [...outgoing.messages].reverse().find((m) => m.role === "user");
						const userText = lastUser ? contentText(lastUser.content) : "";

						// 一次模型请求 = 一个工具回合。run 一换，预算就重新算。
						// run 身份口径（inputs[0] 优先；taskId 每轮都变的坑）统一在 run-key.ts。
						const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
						const key = runIdentityKey(api.conversationId, live);
						// 错误自愈（2026-12-06 路径 1.2）：把 provider sessionId ↔ 本 run 记下来。
						// chat-retry 在模型调用层拿不到 conversationId，只能靠 sessionId 回查
						// "这轮有没有执行过写工具"（幂等边界的事实源）。
						const provider = await api
							.snapshot(ProviderDoc, api.conversationId, ctx)
							.catch(() => undefined);
						noteModelRequestTurn(api.conversationId, key, provider?.sessionId);
						const used = (runTurns.get(key) ?? 0) + 1;
						runTurns.set(key, used);
						// 时间线：一个模型请求 = 一个工具回合，只记回合序号（不记 userText）。
						recordTimelineEvent({
							conversationId: api.conversationId,
							kind: "round",
							count: used,
						});

						// 执事间递话（2026-11-08 扫尾批 8d）：把 run 身份记给通道，并认领
						// "这一轮由递话触发"的一次性标记。认领放在这里而不是 beforeTool，
						// 是因为一次模型请求对应一轮里**第一个**必到的点；mid-run 被 followUp
						// 插进来的递话也在这里认领（那时 used>1，标记落到同一个 run 键上）。
						beginRelayRun(api.conversationId, key);
						if (claimRelayTarget(api.conversationId)) {
							markRelayRun(api.conversationId, key);
						}

						if (MAX_TURNS > 0 && used > MAX_TURNS) {
							toolsBlocked.add(api.conversationId);
							limitHits.set(api.conversationId, (limitHits.get(api.conversationId) ?? 0) + 1);
							console.warn(
								`[agent] 会话 ${api.conversationId}（run ${String(live?.run?.taskId)}）工具回合达上限 ${MAX_TURNS}`,
							);
							if (used > MAX_TURNS + HARD_STOP_GRACE && !aborting.has(key)) {
								aborting.add(key);
								console.warn(`[agent] 会话 ${api.conversationId} 无视上限，硬停这一轮`);
								void abortRun(api.conversationId);
							}
						} else if (used === 1) {
							// 新的一轮，把上一轮封掉的工具放开
							toolsBlocked.delete(api.conversationId);
							// 防打转守卫同步清零（批次A A1）：判据按轮计，不跨轮累计
							resetLoopGuard(api.conversationId);
						}

						// 消息注入（2026-11-10 批 27 §三；2026-11-19 前缀锁定改造）：
						// 记忆召回 / 技能斜杠 / 恢复注记 / 回合上限 / 执事上下文 / 当前项目的动态一半。
						// 框架负责排序与去重；实际发送改成**一条 user 消息追加在请求尾部**——
						// system 角色会被 OpenAI 兼容层折叠进第一条 system，等于改固定前缀、整段缓存作废。
						// 尾部追加还能保住本轮已产生的 assistant / tool 历史缓存。
						const kinds = await api.snapshot(ChatKinds, ctx).catch(() => null);
						const storedKind = kinds?.byInternal?.[String(api.conversationId)];
						const chatKind: "chief" | "worker" | "task" =
							storedKind === "worker" || storedKind === "task" ? storedKind : "chief";
						// 低频工具索引（2026-11-25 移出 system）：只列"这一轮还能加载"的 deferred，
						// 再剔掉人设页取消勾选的（内核 deferred 是「延迟 − 已 offer」，取消勾选仍留在里面）。
						// hook 拿不到 resolved agent：从 AgentDoc 的 tools / modelTools 还原"已启用、未 offer"，
						// 口径与内核 resolveAgent 的 deferred 一致。读失败按空数组：少一段索引，不影响对话。
						let deferred: Array<{ name: string; description: string }> = [];
						try {
							const state = await api.snapshot(AgentDoc, api.conversationId, ctx);
							const enabled = enabledByAgentTools(state);
							const offered = offeredByAgentModelTools(state);
							const disabled = disabledToolsOfConversation(Number(api.conversationId), chatKind);
							deferred = deferredCandidates
								.filter(
									(tool) =>
										enabled(tool.name) && !offered.has(tool.name) && !disabled.has(tool.name),
								)
								.map((tool) => ({ name: tool.name, description: tool.description }));
						} catch {
							deferred = [];
						}
						const injectionCtx = {
							conversationId: api.conversationId,
							turn: used,
							userText,
							partnerId: partnerOfSession(api.conversationId),
							chatKind,
							group: groupOfSession(api.conversationId),
							deferred,
						} as const;
						const bankExternal = isExternalBankActive();
						// 语义召回预热（2026-12-24）：注入 provider 是同步契约，向量要先算好。
						// 内置槽位才需要（外部槽位的个人记忆由 bank 轻召回承担）；失败 / 超时都 failopen。
						if (!bankExternal) {
							await warmMemoryRecallQuery(injectionCtx.userText ?? "");
						}
						const collected = collectInjections(
							// 外部槽位跳过内置 memoryRecallProvider（个人记忆由 bank 的轻召回承担）。
							lifecycleMessageProviders({ skipInternalMemory: bankExternal }),
							injectionCtx,
						);
						// 一生记忆库轻召回（2026-11-22 记忆外挂源批）：provider 契约是同步的，
						// 而轻召回要 await ask.py（60s 节流 + 单飞都在中间件里），在框架收集后
						// 以同一 ctx 拼条目再按 order 插回——排序口径与框架内一致（order 105）。
						// 2026-11-24 旧形态退役：只在外部槽位跑（内置槽位不接大库，契约 §1.3）。
						let personaLight: string | undefined;
						if (bankExternal) {
							personaLight = await personaRecallLightTextFor(injectionCtx, {
								// 2026-12-05：轻召回改走槽位的 MCP `recall`（keyword、limit=2、lightMs）。
								retrieve: (text) => bankAskLight(text),
							}).catch(() => undefined);
						}
						if (personaLight) {
							collected.message.push({
								id: "persona_recall_light",
								text: personaLight,
								order: INJECTION_ORDER.persona_recall_light,
								scope: "turn",
								channel: "message",
							});
							collected.message.sort((a, b) => a.order - b.order);
						}
						// 设置 → 上下文只读这份"首轮实文"：记忆召回会回写使用计数，
						// 读端点不能为了预览重跑，只能记真正发出去的那一轮。
						if (used === 1) {
							noteRequestInjections(
								api.conversationId,
								collected.message.map((item) => ({ id: item.id, text: item.text })),
							);
						}
						if (collected.message.length === 0) {
							return outgoing.changed ? { messages: outgoing.messages } : undefined;
						}
						// 动态注入恒走尾部 user（PROMPT_TAIL_INJECTION 回滚开关 2026-11-21 退役；
						// 旧 system 前缀形态会整段作废缓存，已删）。
						const injected = [
							INJECTION_CONTEXT_HEADER,
							collected.message.map((item) => item.text).join("\n\n"),
						].join("\n");
						return {
							messages: [
								...outgoing.messages,
								{
									role: "user" as const,
									content: injected,
									timestamp: Date.now(),
								},
							],
						};
					},
				}),
			],
			// 目标模式（2026-11-25）：续跑任务必须进这张表——不在表里的任务建得出来但"缺定义"，
			// 排上了也不会醒（goal-mode-probe 实证）。
			tasks: [reminderTask(), routineTask(), GoalContinueTask],
		})),
	);

	// 可靠性旋钮（2026-11-04 批次一 A4）：stream / afterFailedRun 不设就不传。
	// 2026-11-14：settings 从**快照**改成**访问器**——压缩设置改完要下一轮就生效，
	// 而内核每次使用都重读（`harness.js:123` 实读）。窗口表也每轮现取：换模型 / 加模型后
	// 百分比才能落到新模型上（`contextWindowsByRef`）。压缩默认就按 70%，所以每次都带。
	const reliability = reliabilitySummary(process.env);
	const compaction = compactionSummary(readCompactionConfig(process.env), contextWindowsByRef());
	console.log(
		`[可靠性] bash默认超时=${reliability.bashTimeoutS > 0 ? `${reliability.bashTimeoutS}s` : "禁用"} ` +
			`stream.timeoutMs=${reliability.streamTimeoutMs ?? "未设(SDK默认10min)"} ` +
			`afterFailedRun=${reliability.afterFailedRun ?? "未设"}`,
	);
	console.log(
		`[压缩] 自动=${compaction.enabled ? "开" : "关"} 触发=${compaction.trigger} ` +
			`按模型覆盖=${compaction.overridden}`,
	);

	const harness = await Harness.open(
		storage,
		{
			// 传访问器而不是快照：配置换了（CRUD / 外部改文件）下一个使用点就拿到新目录，
			// 不用重开 Harness，也不会每请求重建（审查 S2）
			// 2026-12-06 路径 1.2：外面再包一层 chat-retry 的模型调用重试（抖动 / 开关 / 留痕）。
			// Proxy 每次现包，底层仍是 currentModels() 的单例，provider 整体换装照样生效。
			models: () => retryingModels(currentModels()),
			registry,
			// 每个会话的执行环境：cwd 跟着会话走；当前项目非空时用项目根（每轮现读）。
			// 会话显式配了 cwd 仍以它优先，保持"会话自己的设置不被全局状态覆盖"。
			env: ({ conversationId, cwd }) => {
				// 2026-11-13 会话绑定即快照：内核带着该会话 `pi.agent.cwd` 来（新建会话时钉死），
				// 顺手记进同步缓存，beforeTool 的 path-guard / 后台搬运才拿得到"这个会话的路"。
				// 没有绑定（杂事态 / 旧会话）时 cwd 为空，退回全局当前项目。
				if (cwd) noteSessionCwd(conversationId, cwd);
				return new NodeExecutionEnv({ cwd: cwd ?? sessionCwd(conversationId) });
			},
			// 每次使用现算（不是启动时快照）：压缩旋钮走 flags → env，改完下一轮即生效。
			// 全默认时返回 undefined，等价于"不传 settings"（构造上不改变行为）。
			// 装了主工人扩展后，默认选择要把它排除：否则升级前就存在、从没写过
			// `agent.extensions` 的普通会话会看见三件协议工具（切片 B 第一步）。
			settings: () => {
				const base = buildHarnessSettings(process.env, contextWindowsByRef());
				return mainWorkerHandle ? mainWorkerHandle.defaultSettings(base) : base;
			},
			// pi 1.8（1.7 起）：onReport 从 `(error, info)` 变成 `(report)`；report = ReportInfo & { error }，
			// kind 语义同旧 info.type（session_failed 更名 storage_failed 等）。
			// 2026-12-08：调用方可能传空 info（补丁前 safeReport 会在这里崩），适配层不再假设 report 一定有值；
			// 栈第一帧只进服务端日志，用于下次直接定位。
			onReport: (report) => {
				const kind = report?.kind ?? "unknown";
				const error = report?.error;
				const detail = error instanceof Error ? error.message : String(error);
				const frame = firstStackFrame(error);
				console.warn(`[agent] ${kind}: ${detail}${frame ? ` @ ${frame}` : ""}`);
			},
		},
		CTX,
	);
	harnessRegistries.set(harness, registry);

	// 压缩摘要归档（2026-12-04 P0）：每次 open 成功后重新订阅；store 没注入 = 整块不启用。
	const compactionStore = getCompactionArchiveStore();
	if (compactionStore) attachCompactionArchive(harness, compactionStore);

	// 审批状态先加载。2026-11-08 扫尾批 8c 起缺省**保留**遗留 pending（等待态落库，
	// 人随时回来批）；只有 blocking 回滚形态才把遗留 pending 置 timeout（fail-closed）。
	// 必须早于 resume()——恢复重走 beforeTool 时会复用 callId 生成/覆盖审批记录。
	approvalStore().load({ expireLeftover: approvalMode() === "blocking" });
	// 一生记忆库的库目录（2026-11-22 记忆外挂源批）：启动拉一次 + 每 10 分钟刷新进缓存，
	// persona_catalog section 的 render 只同步读缓存。槽位不是 external / 总闸关 = 不 spawn、零字节。
	// 2026-11-24 旧形态退役：env 路径的目录刷新已删，恒走当前槽位。
	startBankCatalogRefresh();

	// 2026-12-12 切片 B 安全前提：主库里的 `task-` 执行会话不参与重启自动恢复——
	// 那张单的续跑由 chancellor 按票据 inflight 恢复，两边都恢复就是双重执行。
	// 必须在 resume() 之前：open 之后调度仍是暂停的，abort 标记先落库，resume 后
	// 内核先跑 abort 处理器、不会再发模型请求。`TASK_SESSION_RESUME_GUARD=false` 回滚。
	if (taskSessionResumeGuardEnabled()) {
		const guarded = await guardTaskSessionResume(harness, CTX);
		if (guarded.aborted > 0 || guarded.failed > 0) {
			console.warn(
				`[agent] 重启恢复排除 task- 会话：会话=${guarded.taskConversations} ` +
					`live_run=${guarded.liveRuns} 已中止=${guarded.aborted} 失败=${guarded.failed}`,
			);
		}
	}

	// 上次进程没跑完的活（包括睡着的提醒）接着跑
	harness.resume();
	return harness;
}

/** 某个 Harness 的 registry；不是本模块打开的（测试夹具 / 探针）返回 undefined。 */
export function registryOfHarness(harness: Harness): Registry | undefined {
	return harnessRegistries.get(harness);
}

/**
 * 把工人扩展装进主 Harness 的 registry（2026-12-12 切片 B 第一步）。
 *
 * 由 host-worker 在第一次决定用主 Harness 跑票时调用；每个 Harness 只装一次。
 * 安装后 `settings` 访问器自动把扩展从默认选择里排除，普通会话工具面不变。
 * 拿不到 registry（不是 `getHarness()` 打开的）时抛错——调用方按票失败处理，
 * 不静默退回旧库（那会变成两张单各跑一份）。
 */
export function ensureMainWorkerExtension(
	harness: Harness,
	deps: WorkerToolDeps,
): Promise<InstalledWorkerExtension> {
	const existing = mainWorkerByHarness.get(harness);
	if (existing) return existing;
	const registry = harnessRegistries.get(harness);
	if (!registry) {
		return Promise.reject(new Error("主 Harness registry 未就绪（不是 lifecycle 打开的实例）"));
	}
	const worker = installWorkerExtension(registry, deps);
	mainWorkerHandle = worker;
	const ready = Promise.resolve(worker);
	mainWorkerByHarness.set(harness, ready);
	return ready;
}

export { abortRun, chatKindOfSection, closing, deliverPartnerRelay, discardHarness, groupOfSession, maintenanceChain, maintenanceCount, maintenanceDrain, maintenanceDrained, openHarness, openOrReuseHarness, opened, opening, partnerOfSession, relayToolBlockReason };
export type { SectionInput };
