/**
 * 任务会话统一只读投影（2026-12-12 切片 A / Batch 2；2026-12-15 档 1 单一事实源，档 4 收敛）。
 *
 * 一张票的 `task-<票号>` 就是工人这个 Agent 的唯一会话地址；展示只读执行会话本身，
 * 不再另写展示镜像、不再合并主库旧镜像。按票的 `session.json` 分三档（+ 兼容）：
 * - main：主 Harness 执行会话 `task-<票号>`（原始 entries 直接折叠，含 `steps` / `id`）；
 * - host：只读 `.data/worker-host/host.sqlite` 的会话（不写、不合并镜像）；
 * - pool：只读 `.data/pool-<n>.sqlite`（受 `TASK_SESSION_POOL_READ` 控制）；
 * - external：没有真实执行 transcript，读主库 `task-<票号>` 合成记录，并按任务目录
 *   `steps.jsonl` 只读投影步骤（运行中无 `session.json` / 合成记录未建时也返回 200）；
 * - legacy_display：无 `session.json` 的极老票，读主库旧展示会话（只读兼容）。
 *
 * 只读口径：`openNodeSqliteDatabase(..., { mode: "read-only" })` 在 SQLite 层只读；
 * `Harness.open(..., { readOnly: true })` 在会话层拒绝写提交。通用层
 * `transcript-readonly.ts` 用一层 SQL facade 把打开时跑的两条 schema 迁移语句视为
 * no-op，其它任何写语句立刻抛错——打开成功且仍然一个字节都不写。
 *
 * 失败不返回半份：任何一步失败返回 `ok:false` 与枚举原因码，调用方按原因码返回
 * 404 / 空消息；不抛、不阻塞页面。日志只记枚举原因与任务数，不含对话内容。
 */

import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
	Harness,
	createRegistry,
	type ConversationId,
	type EntryRecord,
	type Storage,
} from "@earendil-works/pi-durable";
import { foldTranscriptEntries, latestWritePlanOf, findLatestWritePlan } from "@lifediary/agent/agent/session.ts";
import type { TranscriptMessage } from "@lifediary/agent/agent/session.ts";
import { readSteps, STEPS_FILE, type CliStepEvent } from "@lifediary/chancellor/employee/steps";
import type { TaskPlan, TranscriptAuthor, TranscriptStep } from "@lifediary/shared";
import { hostDbDir } from "./host-worker/host-worker.ts";
import { ticketIsExternal } from "./external-task-record.ts";
import { findTicket } from "./ticket-locate.ts";
import { taskConversationExternalId, type TaskSessionMessage } from "./task-conversation.ts";
import {
	poolSessionReadEnabled,
	taskTranscriptTimeoutMs,
} from "./task-session-unify.ts";
import { locateTaskSessions, type TaskStoreRouteReason } from "./task-transcript-route.ts";
import {
	readPoolTranscripts,
	type PoolReadReason,
	type PoolSessionRef,
} from "./pool/pool-transcript.ts";
import { openReadOnlyStorage } from "./transcript-readonly.ts";

/**
 * 通用层提取前的旧名字保留：host 与 pool 共用 `transcript-readonly.ts`
 * 的 `openReadOnlyStorage`，行为不变；现有调用方 / 测试不用改 import。
 */
export { openReadOnlyStorage as openReadOnlyHostStorage };

const CTX = BACKGROUND_CONTEXT;

// ── 定位 / 读 host 会话 ────────────────────────────────────────────────────

export interface HostSessionRef {
	/** host 库里的内部会话 id（`session.json` 的 `conversationId`）。 */
	conversationId: number;
	/** 任务目录名（`01-task`）；只用于排序 / 日志，不含正文。 */
	dir: string;
}

/** 只读投影需要的最小 Harness 形状（真 Harness 结构上满足）。 */
export interface HostConversationReader {
	context(context: Context): Promise<{ entries: readonly EntryRecord[] }>;
	/** 分支副本继承模型 / cwd 用；读不到不影响源 entries。 */
	agent?(context: Context): Promise<{ model?: unknown; cwd?: string }>;
}

export interface HostHarnessReader {
	conversation(
		id: ConversationId,
		context: Context,
	): Promise<HostConversationReader | undefined>;
	close(context: Context): Promise<void>;
}

export interface HostTranscriptDeps {
	/** 测试注入：替换只读 storage 的打开方式（断言无写调用）。 */
	openStorage?: (dbPath: string) => Promise<Storage>;
	/** 测试注入：替换 Harness 打开方式（假 harness，不碰真库）。 */
	openHarness?: (storage: Storage) => Promise<HostHarnessReader>;
	/** 测试注入：替换主库执行会话原始 entries 的读取。 */
	readMainEntries?: (externalId: string) => Promise<readonly EntryRecord[] | null>;
}

export type HostReadReason =
	| "no_task_session"
	| "db_missing"
	| "open_failed"
	| "conversation_missing"
	| "read_failed";

export type HostReadResult =
	| { ok: true; messages: TranscriptMessage[]; tasks: number; taskPlan?: TaskPlan }
	| { ok: false; reason: HostReadReason; tasks: number };

/**
 * 打开 host 库（只读），逐条读取 `session.json` 指向的会话。
 *
 * 返回**未排序**的拼接结果；跨 task 的顺序由 `mergeExecutionTranscripts` 按 `at` 合并。
 * 任何失败都返回 `ok:false`——调用方整单失败，不返回半份。
 */
export async function readHostTranscripts(
	sessions: readonly HostSessionRef[],
	options: { hostDbDir?: string; deps?: HostTranscriptDeps } = {},
): Promise<HostReadResult> {
	const tasks = sessions.length;
	if (tasks === 0) return { ok: false, reason: "no_task_session", tasks };
	const dbPath = path.join(options.hostDbDir ?? hostDbDir(), "host.sqlite");
	if (!fs.existsSync(dbPath)) return { ok: false, reason: "db_missing", tasks };

	let storage: Storage | null = null;
	let harness: HostHarnessReader | null = null;
	let phase: "open" | "read" = "open";
	try {
		const openStorage = options.deps?.openStorage ?? openReadOnlyStorage;
		storage = await openStorage(dbPath);
		const openHarness =
			options.deps?.openHarness ??
			((opened: Storage) =>
				Harness.open(
					opened,
					{ models: createModels(), registry: createRegistry(), readOnly: true },
					CTX,
				));
		harness = await openHarness(storage);
		phase = "read";
		const messages: TranscriptMessage[] = [];
		let bestPlan: { plan: TaskPlan; at: number } | undefined;
		for (const session of sessions) {
			const conversation = await harness.conversation(
				session.conversationId as ConversationId,
				CTX,
			);
			if (!conversation) {
				return { ok: false, reason: "conversation_missing", tasks };
			}
			const view = await conversation.context(CTX);
			messages.push(
				...foldTranscriptEntries(`host-${session.conversationId}`, view.entries),
			);
			const plan = findLatestWritePlan(view.entries);
			if (plan && (!bestPlan || plan.at >= bestPlan.at)) bestPlan = plan;
		}
		return {
			ok: true,
			messages,
			tasks,
			...(bestPlan ? { taskPlan: bestPlan.plan } : {}),
		};
	} catch {
		return { ok: false, reason: phase === "open" ? "open_failed" : "read_failed", tasks };
	} finally {
		if (harness) {
			// 已读到的结果不受关闭失败影响。
			await harness.close(CTX).catch(() => undefined);
		} else if (storage) {
			await storage.close(CTX).catch(() => undefined);
		}
	}
}

export interface HostBranchSource {
	/** 与投影同一种子（`host-<conversationId>`），用于定位分支点 messageId。 */
	seed: string;
	entries: readonly EntryRecord[];
	agent?: { model?: unknown; cwd?: string };
}

export type HostBranchReadResult =
	| { ok: true; sources: HostBranchSource[]; tasks: number }
	| { ok: false; reason: HostReadReason; tasks: number };

/**
 * 分支跨库只读读源 entries（2026-12-15 档 3 / 方案 §2.8）：
 * 复用 `readHostTranscripts` 的只读打开口径（`openReadOnlyStorage` + `Harness.open`),
 * 按会话返回原始 entries（含 id）与可选 model / cwd。
 */
export async function readHostBranchSources(
	sessions: readonly HostSessionRef[],
	options: { hostDbDir?: string; deps?: HostTranscriptDeps } = {},
): Promise<HostBranchReadResult> {
	const tasks = sessions.length;
	if (tasks === 0) return { ok: false, reason: "no_task_session", tasks };
	const dbPath = path.join(options.hostDbDir ?? hostDbDir(), "host.sqlite");
	if (!fs.existsSync(dbPath)) return { ok: false, reason: "db_missing", tasks };
	let storage: Storage | null = null;
	let harness: HostHarnessReader | null = null;
	let phase: "open" | "read" = "open";
	try {
		const openStorage = options.deps?.openStorage ?? openReadOnlyStorage;
		storage = await openStorage(dbPath);
		const openHarness =
			options.deps?.openHarness ??
			((opened: Storage) =>
				Harness.open(
					opened,
					{ models: createModels(), registry: createRegistry(), readOnly: true },
					CTX,
				));
		harness = await openHarness(storage);
		phase = "read";
		const sources: HostBranchSource[] = [];
		for (const session of sessions) {
			const conversation = await harness.conversation(
				session.conversationId as ConversationId,
				CTX,
			);
			if (!conversation) return { ok: false, reason: "conversation_missing", tasks };
			const view = await conversation.context(CTX);
			let agent: { model?: unknown; cwd?: string } | undefined;
			if (conversation.agent) {
				try {
					const info = await conversation.agent(CTX);
					agent = {
						...(info?.model !== undefined ? { model: info.model } : {}),
						...(info?.cwd !== undefined ? { cwd: info.cwd } : {}),
					};
				} catch {
					agent = undefined;
				}
			}
			sources.push({
				seed: `host-${session.conversationId}`,
				entries: view.entries,
				...(agent ? { agent } : {}),
			});
		}
		return { ok: true, sources, tasks };
	} catch {
		return { ok: false, reason: phase === "open" ? "open_failed" : "read_failed", tasks };
	} finally {
		if (harness) await harness.close(CTX).catch(() => undefined);
		else if (storage) await storage.close(CTX).catch(() => undefined);
	}
}

// ── 合并 / 投影 ────────────────────────────────────────────────────────────

function atOf(message: TranscriptMessage): number {
	const at = Number(message.at);
	return Number.isFinite(at) ? at : 0;
}

/**
 * 执行侧 user 文本的内部前缀归一化（2026-12-12 pool 读穿 Batch 2；2026-12-15 统一链）。
 *
 * 执行端把「谁说的」编码在正文第一行，回读时如果不剥，任务页会把总管的派单 /
 * 回话画成主人自己的发言。规则只认下面几种已知前缀，其它文本原样返回：
 *
 * - `[来源] 这条来自「总管」（chief），不是主人本人输入。\n\n正文` → 总管来信（chief），正文；
 * - `[来源] 这条来自「主人」（human）…` / `[来源] 主人回话：` → 主人气泡（plain），正文；
 * - `[来源] 总管回话：\n\n正文`                          → 总管回话（chief），正文；
 * - `[来源] <名字>回话：`                               → 结构化作者（主人 / 总管 / 其它代理）；
 * - `[上报答复·总管/主人] …`                              → 旧 wait 形态答复，归一为作者 + 正文；
 * - `[插话]\n正文`                                       → 保留前缀（前端通用链画「插话」徽标）；
 * - `[续行]\n…`                                          → 预算内自动接轮，隐藏（没有人的话）。
 *
 * 返回 `plain` / `agent`（带结构性作者）/ `hidden`，由调用方决定落成哪一端。正文为
 * 空前缀（例如只有标记行）按 hidden 处理，不产生空消息行。
 */
export type NormalizedExecutionUserText =
	| { kind: "plain"; text: string }
	| { kind: "agent"; from: TranscriptAuthor; text: string }
	| { kind: "hidden"; text: string };

const SOURCE_AGENT_PREFIX = /^\[来源\]\s*这条来自「([^」]+)」(?:（([^）]+)）)?[^\n]*\r?\n+/u;
const SOURCE_CHIEF_REPLY_PREFIX = /^\[来源\]\s*总管回话[：:]\s*\r?\n*/u;
const SOURCE_HUMAN_REPLY_PREFIX = /^\[来源\]\s*主人回话[：:]\s*\r?\n*/u;
const SOURCE_NAMED_REPLY_PREFIX = /^\[来源\]\s*([^回\n]{1,40})回话[：:]\s*\r?\n*/u;
const REPORT_ANSWER_PREFIX = /^\[上报答复·([^\]\n]+)\]\s*/u;
const STEER_PREFIX = /^\[插话\]\s*\r?\n?/u;
const CONTINUE_PREFIX = /^\[续行\]\s*\r?\n?/u;

function transcriptAuthorKind(
	name: string,
	hint: string | undefined,
): TranscriptAuthor["kind"] {
	if (hint === "chief" || hint === "partner" || hint === "worker") return hint;
	if (name === "总管") return "chief";
	if (name === "工人") return "worker";
	return "partner";
}

export function normalizeExecutionUserText(text: string): NormalizedExecutionUserText {
	const source = SOURCE_AGENT_PREFIX.exec(text);
	if (source) {
		const name = (source[1] ?? "").trim() || "总管";
		const hint = source[2]?.trim();
		const body = text.slice(source[0].length).trim();
		if (!body) return { kind: "hidden", text: "" };
		if (hint === "human" || name === "主人") return { kind: "plain", text: body };
		const kind = transcriptAuthorKind(name, hint);
		return {
			kind: "agent",
			from: { kind, id: kind === "chief" ? "chief" : "", name },
			text: body,
		};
	}
	if (SOURCE_HUMAN_REPLY_PREFIX.test(text)) {
		const body = text.slice(text.match(SOURCE_HUMAN_REPLY_PREFIX)![0].length).trim();
		if (!body) return { kind: "hidden", text: "" };
		return { kind: "plain", text: body };
	}
	const reply = SOURCE_CHIEF_REPLY_PREFIX.exec(text);
	if (reply) {
		const body = text.slice(reply[0].length).trim();
		if (!body) return { kind: "hidden", text: "" };
		return {
			kind: "agent",
			from: { kind: "chief", id: "chief", name: "总管" },
			text: body,
		};
	}
	const namedReply = SOURCE_NAMED_REPLY_PREFIX.exec(text);
	if (namedReply) {
		const name = (namedReply[1] ?? "").trim() || "总管";
		const body = text.slice(namedReply[0].length).trim();
		if (!body) return { kind: "hidden", text: "" };
		if (name === "主人") return { kind: "plain", text: body };
		const kind = transcriptAuthorKind(name, undefined);
		return {
			kind: "agent",
			from: { kind, id: kind === "chief" ? "chief" : "", name },
			text: body,
		};
	}
	// 旧 wait 形态的上报答复（`[上报答复·总管/主人] …`）：归一为作者 + 正文。
	const reportAnswer = REPORT_ANSWER_PREFIX.exec(text);
	if (reportAnswer) {
		const name = (reportAnswer[1] ?? "").trim() || "总管";
		const body = text.slice(reportAnswer[0].length).trim();
		if (!body) return { kind: "hidden", text: "" };
		if (name === "主人") return { kind: "plain", text: body };
		const kind = transcriptAuthorKind(name, undefined);
		return {
			kind: "agent",
			from: { kind, id: kind === "chief" ? "chief" : "", name },
			text: body,
		};
	}
	// 2026-12-15 档 1：`[插话]` 不再隐藏——保留前缀，前端通用链据此画「插话」徽标。
	if (STEER_PREFIX.test(text)) {
		return { kind: "plain", text };
	}
	const continuation = CONTINUE_PREFIX.exec(text);
	if (continuation) return { kind: "hidden", text: text.slice(continuation[0].length) };
	return { kind: "plain", text };
}

/**
 * 执行侧单条消息 → 展示消息；内部前缀在这里归一化，隐藏的返回 null。
 *
 * 只处理没有 `agent` / `author` 的 user 条目：带结构信封的消息（双向消息、执事来信）
 * 的作者已经是事实，不再按正文猜。
 */
function projectExecutionMessage(message: TranscriptMessage): TranscriptMessage | null {
	if (message.role !== "user" || message.agent || message.author) return message;
	const normalized = normalizeExecutionUserText(message.text);
	if (normalized.kind === "hidden") return null;
	if (normalized.kind === "agent") {
		return { ...message, text: normalized.text, author: normalized.from };
	}
	return normalized.text === message.text ? message : { ...message, text: normalized.text };
}

/**
 * 单一事实源的 transcript 合并（2026-12-15 档 1）：
 * 只做「内部前缀规范化 → 同一 `agent.message` messageId 去重 → 跨会话按 `at` 稳定合并」。
 * 不做镜像替换 / 入站副本过滤（展示镜像已删）。
 *
 * 单会话（main / external / legacy_display / 单 task host·pool）保留折叠顺序：
 * `foldTranscriptEntries` 特意把本轮发出的出站 `agent.message` 压到正文之后
 * （工作步骤 → 正文 → 发出的消息），不能再按 `at` 排回去把汇报顶到正文前面。
 * 多 task 票才需要按 `at` 做跨会话合并。
 */
export function mergeExecutionTranscripts(
	messages: readonly TranscriptMessage[],
	options: { sortByAt?: boolean } = {},
): TranscriptMessage[] {
	const kept: TranscriptMessage[] = [];
	const seenMessageIds = new Set<string>();
	for (const raw of messages) {
		const message = projectExecutionMessage(raw);
		if (!message) continue;
		const id = message.agent?.messageId;
		if (id) {
			if (seenMessageIds.has(id)) continue;
			seenMessageIds.add(id);
		}
		kept.push(message);
	}
	if (options.sortByAt === false) return kept;
	const ordered = kept.map((message, index) => ({ message, index, at: atOf(message) }));
	ordered.sort((left, right) => left.at - right.at || left.index - right.index);
	return ordered.map((entry) => entry.message);
}

/**
 * 合并后的 transcript → 任务详情 `messages` 的旧形状（`TaskSessionMessage`）。
 *
 * assistant 消息按「工人说的」投影成 `in / worker / 工人`；user 是主人回话
 * `out / human / 主人`；带 `agent` 的条目仍按发送者身份。空正文的纯工具轮不占
 * 消息行（步骤仍在 `/messages` 的 transcript 里）。
 */
export function toTaskSessionMessages(
	messages: readonly TranscriptMessage[],
	limit = 200,
): TaskSessionMessage[] {
	const out: TaskSessionMessage[] = [];
	const seen = new Set<string>();
	for (const message of messages) {
		const agent = message.agent;
		if (agent) {
			if (seen.has(agent.messageId)) continue;
			seen.add(agent.messageId);
			out.push({
				direction: agent.from.kind === "worker" ? "in" : "out",
				fromKind: agent.from.kind,
				fromName: agent.from.name,
				body: agent.body,
				createdAt: agent.createdAt,
				...(message.synthesized === true ? { synthesized: true as const } : {}),
			});
			continue;
		}
		const text = message.text.trim();
		if (!text) continue;
		const at = new Date(message.at || Date.now()).toISOString();
		const key = message.id ? `id:${message.id}` : `${message.role}:${at}:${text}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (message.role === "user" && message.author) {
			// 内部前缀归一化出来的总管来信 / 回话：带结构性作者，不冒充主人。
			out.push({
				direction: "in",
				fromKind: message.author.kind,
				fromName: message.author.name,
				body: text,
				createdAt: at,
			});
			continue;
		}
		out.push({
			direction: message.role === "user" ? "out" : "in",
			fromKind: message.role === "user" ? "human" : "worker",
			fromName: message.role === "user" ? "主人" : "工人",
			body: text,
			createdAt: at,
		});
	}
	return out.length > limit ? out.slice(out.length - limit) : out;
}

// ── 总入口 ─────────────────────────────────────────────────────────────────

export type HostProjectReason =
	| HostReadReason
	| TaskStoreRouteReason
	| PoolReadReason
	/** pool 票但 `TASK_SESSION_POOL_READ` 关着：按配置不读池库，返回原因码不白屏。 */
	| "pool_read_disabled"
	/** 整体超时（`TASK_SESSION_POOL_READ_TIMEOUT_MS`，host / pool 同口径）。 */
	| "timeout";

export type HostProjectResult =
	| { ok: true; messages: TranscriptMessage[]; tasks: number }
	| { ok: false; reason: HostProjectReason; tasks: number };

/** 同一张单的同一类失败只告警一次，避免任务页轮询刷屏；不记对话内容。 */
const warnedFallbacks = new Set<string>();

function warnFallback(ticketId: string, reason: HostProjectReason, tasks: number): void {
	// pool_read_disabled 是开关选择，不是故障回退。
	if (reason === "pool_read_disabled") return;
	const key = `${ticketId}:${reason}`;
	if (warnedFallbacks.has(key)) return;
	warnedFallbacks.add(key);
	// 日志只记枚举 + 任务数，不记票号 / 正文；去重键仍用票号 + 原因。
	console.warn(`[task-unify] task 投影失败 reason=${reason} tasks=${tasks}`);
}

/** 整体超时：超时先返回结果，后台读取自然收尾（各自 finally 关库）。 */
export function withTranscriptTimeout<T>(
	work: Promise<T>,
	timeoutMs: number,
	fallback: T,
): Promise<T> {
	if (!(timeoutMs > 0)) return work;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<T>((resolve) => {
		timer = setTimeout(() => resolve(fallback), timeoutMs);
	});
	// 超时后 work 仍可能失败；挂一个吞掉的链，避免 unhandled rejection。
	void work.catch(() => undefined);
	return Promise.race([work, timeout]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

async function readMainEntriesOf(
	externalId: string,
	deps: HostTranscriptDeps | undefined,
): Promise<readonly EntryRecord[] | null> {
	if (deps?.readMainEntries) return deps.readMainEntries(externalId);
	try {
		const session = await import("@lifediary/agent/agent/session.ts");
		const chat = await session.openChat(externalId);
		if (!chat) return null;
		const view = await chat.conversation.context(CTX);
		return view.entries;
	} catch {
		return null;
	}
}

// ── 外部票：steps.jsonl 只读投影 ──────────────────────────────────────────

interface ExternalTicketInfo {
	/** 票面是否外部运行时（claude-code / codex / ACP / 自定义一次性 CLI）。 */
	external: boolean;
	steps: TranscriptStep[];
	/** 最后一条步骤的时间（epoch 毫秒）；没有合法时间戳为 0。 */
	stepsAt: number;
	/** 票的 updated_at / created_at 兜底时间；都没有为 0。 */
	ticketAt: number;
}

/**
 * 外部 CLI 的步骤事件 → transcript `steps`（只读投影，不改 `steps.jsonl` / 主库）。
 *
 * - 只收 `type:"tool"`（status / text 不冒充工具步）；
 * - 同 `id` 的 `state:"run"` 与后续 `done/failed` 合并成一枚，顺序按首次出现；
 *   `run` 阶段照样展示且 `ok:true`，终态 failed / `failed:true` → `ok:false`；
 * - 无 `id` 的旧事件一条事件一枚步骤；
 * - `detail` → `label`；不补造 output / args / diff / ms。
 */
function projectCliSteps(events: readonly CliStepEvent[]): TranscriptStep[] {
	const steps: TranscriptStep[] = [];
	const byId = new Map<string, TranscriptStep>();
	for (const event of events) {
		if (event.type !== "tool") continue;
		const rawName = typeof event.name === "string" ? event.name.trim() : "";
		const label = typeof event.detail === "string" ? event.detail.trim() : "";
		const ok = event.failed !== true && event.state !== "failed";
		const id = typeof event.id === "string" ? event.id.trim() : "";
		const existing = id ? byId.get(id) : undefined;
		if (existing) {
			if (rawName) existing.name = rawName;
			if (label) existing.label = label;
			existing.ok = ok;
			continue;
		}
		const step: TranscriptStep = { name: rawName || "tool", ok };
		if (label) step.label = label;
		steps.push(step);
		if (id) byId.set(id, step);
	}
	return steps;
}

/** 读票面是否为外部运行时、票时间，以及任务目录里全部 `steps.jsonl`（按 dir 排序合并、坏行跳过）。 */
function readExternalTicketInfo(workRoot: string, ticketId: string): ExternalTicketInfo {
	const none: ExternalTicketInfo = { external: false, steps: [], stepsAt: 0, ticketAt: 0 };
	const found = findTicket(workRoot, ticketId);
	if (!found) return none;
	try {
		const external = ticketIsExternal(found.ticket);
		const created = Date.parse(String(found.ticket.created_at ?? ""));
		const updated = Date.parse(String(found.ticket.updated_at ?? ""));
		const ticketAt =
			Number.isFinite(updated) && updated > 0
				? updated
				: Number.isFinite(created) && created > 0
					? created
					: 0;
		const steps: TranscriptStep[] = [];
		let stepsAt = 0;
		try {
			const ticketDir = found.store.ticketDir(ticketId);
			const dirs = fs
				.readdirSync(ticketDir, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name)
				.sort();
			for (const dir of dirs) {
				const events = readSteps(path.join(ticketDir, dir, STEPS_FILE));
				for (const event of events) {
					const at = Date.parse(event.at);
					if (Number.isFinite(at) && at > stepsAt) stepsAt = at;
				}
				steps.push(...projectCliSteps(events));
			}
		} catch {
			// 目录不可读 / 没有 steps.jsonl：按没有步骤处理，不产生空消息。
		}
		return { external, steps, stepsAt, ticketAt };
	} finally {
		found.store.close();
	}
}

/**
 * 把步骤消息插进外部票合成记录：user 输入之后、最终报告 / agent 消息之前。
 * 步骤消息不带 `id`（不可编辑 / 分支），无步骤时不产生空消息。
 */
function withExternalSteps(
	messages: readonly TranscriptMessage[],
	info: ExternalTicketInfo,
): TranscriptMessage[] {
	if (info.steps.length === 0) return [...messages];
	const at = info.stepsAt > 0 ? info.stepsAt : info.ticketAt > 0 ? info.ticketAt : Date.now();
	const stepsMessage: TranscriptMessage = {
		role: "assistant",
		text: "",
		at,
		steps: info.steps,
	};
	let insertAt = messages.findIndex((message) => Boolean(message.agent));
	if (insertAt < 0) insertAt = messages.length;
	const out = messages.slice();
	out.splice(insertAt, 0, stepsMessage);
	return out;
}

async function readExternalTranscript(
	input: ReadTaskTranscriptInput,
	limit: number,
	info: ExternalTicketInfo,
): Promise<TaskTranscriptReadResult> {
	const externalId = taskConversationExternalId(input.ticketId);
	const entries = await readMainEntriesOf(externalId, input.deps);
	// 外部票运行中主库合成会话可能还没建（输入行 / 报告尚未落）：按空记录处理；
	// 非外部票仍保留原来的 conversation_missing。
	if (entries === null && !info.external) {
		return { ok: false, reason: "conversation_missing", tasks: 0 };
	}
	const source = entries ?? [];
	const merged = mergeExecutionTranscripts(
		foldTranscriptEntries(externalId, source),
		{ sortByAt: false },
	);
	const projected = withExternalSteps(merged, info);
	const taskPlan = latestWritePlanOf(source);
	return {
		ok: true,
		store: "external",
		messages: limit > 0 ? projected.slice(-limit) : projected,
		tasks: 0,
		...(taskPlan ? { taskPlan } : {}),
	};
}

export type TaskTranscriptStore =
	| "main"
	| "host"
	| "pool"
	| "external"
	| "legacy_display";

export type TaskTranscriptReadResult =
	| {
			ok: true;
			store: TaskTranscriptStore;
			messages: TranscriptMessage[];
			tasks: number;
			taskPlan?: TaskPlan;
	  }
	| { ok: false; reason: HostProjectReason; tasks: number };

export interface ReadTaskTranscriptInput {
	workRoot: string;
	ticketId: string;
	/** 0 / 不传 = 全量；>0 取最后 N 条，与 `readTranscript(chat, limit)` 同口径。 */
	limit?: number;
	hostDbDir?: string;
	/** 测试注入 / 与 `WORKER_POOL_DB_DIR` 不同口径时传；缺省同 supervisor。 */
	poolDbDir?: string;
	deps?: HostTranscriptDeps;
}

/**
 * 任务会话统一只读投影（2026-12-15 档 1，单一事实源）。
 *
 * 按票的 store 分发：
 * - main：读主库执行会话 `task-<票号>` 的原始 entries（含 main 自己的 `steps` / `id`）；
 * - host：只读 `host.sqlite` 的各会话，按 at 稳定合并；
 * - pool：只读 `pool-<n>.sqlite`（`TASK_SESSION_POOL_READ=off` 返回 `pool_read_disabled`）；
 * - external：读主库 `task-<票号>` 合成记录 + 任务目录 `steps.jsonl` 只读投影；
 * - legacy_display：无 `session.json` 的极老票，读主库旧展示会话（只读兼容）。
 *
 * 不再合并主库展示镜像；`taskPlan` 从原始 entries 的最新一份合法 `write_plan` 提取。
 */
export async function readTaskTranscript(
	input: ReadTaskTranscriptInput,
): Promise<TaskTranscriptReadResult> {
	const route = locateTaskSessions(input.workRoot, input.ticketId);
	let externalInfo: ExternalTicketInfo | null = null;
	const externalInfoOf = (): ExternalTicketInfo =>
		(externalInfo ??= readExternalTicketInfo(input.workRoot, input.ticketId));
	if (!route.ok) {
		// 外部票运行中：任务目录可能只有 TASK.md + steps.jsonl（session.json 结束时才落），
		// 或刚建票还没有任务目录。此时不该 404，按主库合成记录（可能为空）+ 步骤投影读。
		const pendingExternal =
			(route.reason === "partial_session" || route.reason === "no_task_session") &&
			externalInfoOf().external;
		if (!pendingExternal) {
			warnFallback(input.ticketId, route.reason, 0);
			return { ok: false, reason: route.reason, tasks: 0 };
		}
	}
	const tasks = route.ok ? route.sessions.length : 0;
	if (route.ok && route.store === "pool" && !poolSessionReadEnabled()) {
		return { ok: false, reason: "pool_read_disabled", tasks };
	}
	const limit = input.limit ?? 0;

	const read = async (): Promise<TaskTranscriptReadResult> => {
		if (!route.ok) return readExternalTranscript(input, limit, externalInfoOf());
		// 单 task / 单会话保持折叠顺序；只有多 task 才按 at 跨会话合并。
		const mergeOptions = {
			sortByAt:
				route.store === "main" ||
				route.store === "external" ||
				route.store === "legacy_display"
					? false
					: route.sessions.length > 1,
		};
		if (route.store === "main") {
			const externalId = taskConversationExternalId(input.ticketId);
			const entries = await readMainEntriesOf(externalId, input.deps);
			if (entries === null) return { ok: false, reason: "conversation_missing", tasks };
			const merged = mergeExecutionTranscripts(
				foldTranscriptEntries(externalId, entries),
				mergeOptions,
			);
			const taskPlan = latestWritePlanOf(entries);
			return {
				ok: true,
				store: "main",
				messages: limit > 0 ? merged.slice(-limit) : merged,
				tasks,
				...(taskPlan ? { taskPlan } : {}),
			};
		}
		if (route.store === "external") {
			return readExternalTranscript(input, limit, externalInfoOf());
		}
		if (route.store === "legacy_display") {
			const externalId = taskConversationExternalId(input.ticketId);
			const entries = await readMainEntriesOf(externalId, input.deps);
			if (entries === null) {
				return { ok: false, reason: "no_task_session", tasks: 0 };
			}
			const merged = mergeExecutionTranscripts(
				foldTranscriptEntries(externalId, entries),
				mergeOptions,
			);
			const taskPlan = latestWritePlanOf(entries);
			return {
				ok: true,
				store: "legacy_display",
				messages: limit > 0 ? merged.slice(-limit) : merged,
				tasks: 0,
				...(taskPlan ? { taskPlan } : {}),
			};
		}
		if (route.store === "host") {
			const host = await readHostTranscripts(
				route.sessions.map((session) => ({
					conversationId: session.conversationId,
					dir: session.dir,
				})),
				{ hostDbDir: input.hostDbDir, deps: input.deps },
			);
			if (!host.ok) return { ok: false, reason: host.reason, tasks: host.tasks };
			const merged = mergeExecutionTranscripts(host.messages, mergeOptions);
			return {
				ok: true,
				store: "host",
				messages: limit > 0 ? merged.slice(-limit) : merged,
				tasks: host.tasks,
				...(host.taskPlan ? { taskPlan: host.taskPlan } : {}),
			};
		}
		// pool
		const poolSessions: PoolSessionRef[] = route.sessions.map((session) => ({
			conversationId: session.conversationId,
			poolIndex: session.poolIndex!,
			dir: session.dir,
		}));
		const pool = await readPoolTranscripts(poolSessions, {
			poolDbDir: input.poolDbDir,
			deps: input.deps,
		});
		if (!pool.ok) return { ok: false, reason: pool.reason, tasks: pool.tasks };
		const merged = mergeExecutionTranscripts(pool.messages, mergeOptions);
		return {
			ok: true,
			store: "pool",
			messages: limit > 0 ? merged.slice(-limit) : merged,
			tasks: pool.tasks,
			...(pool.taskPlan ? { taskPlan: pool.taskPlan } : {}),
		};
	};

	const result = await withTranscriptTimeout(
		read().catch((): TaskTranscriptReadResult => ({ ok: false, reason: "read_failed", tasks })),
		taskTranscriptTimeoutMs(),
		{ ok: false, reason: "timeout", tasks },
	);
	if (!result.ok) warnFallback(input.ticketId, result.reason, result.tasks);
	return result;
}

/** 测试用：清掉回退告警去重表。 */
export function resetHostTranscriptWarningsForTest(): void {
	warnedFallbacks.clear();
}
