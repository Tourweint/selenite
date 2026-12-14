/**
 * host 真实执行 transcript 的只读投影（2026-12-12 切片 A）。
 *
 * 目标：任务会话页（`task-<票号>`）不再只看到展示镜像，而是把 host 运行时写在
 * `.data/worker-host/host.sqlite` 里的真实执行过程**只读**投影出来，与主库
 * `task-<票号>` 的 `agent.message` 镜像合并。
 *
 * 刻意不做（切片 A 边界）：
 * - 不改 host 执行路径（仍是自己的 Harness + 自己的库）；
 * - 不改任务会话写镜像（`task-conversation.ts` 的写路径原样）；
 * - 不迁移旧数据、不写 host 库。
 *
 * 2026-12-12 切片 B 第一步：`TASK_SESSION_UNIFY=host-main` 时单 task 新票在主 Harness
 * 执行（`session.json store:"main"`），展示会话就是执行会话，不需要 host 投影。
 * 2026-12-12 B3b：`store:"main"` 只作为「本投影不适用」的信号（`main_store`），
 * 调用方直接读主库执行会话；投影只服务旧 host 票。
 *
 * 2026-12-12 Batch 2（pool 读穿接展示）：`projectTaskTranscript` 按票的 store 分发到
 * host / pool（`task-transcript-route.ts`）；pool 票在 `TASK_SESSION_POOL_READ=on`
 * 时读 `pool-<n>.sqlite`，并与主库 `agent.message` 镜像合并、全局按 messageId 去重。
 * 混合 / 外部 / 未知来源整单回退旧镜像。2026-12-12 用户拍板默认 on（显式 off 回滚）。
 *
 * 只读口径：`openNodeSqliteDatabase(..., { mode: "read-only" })` 在 SQLite 层只读；
 * `Harness.open(..., { readOnly: true })` 在会话层拒绝写提交。`SqliteStorage.open`
 * 打开时会无条件跑一次 "建 schema 元数据表 + INSERT OR IGNORE" 的迁移，只读连接会
 * 因此报 `attempt to write a readonly database`——通用层 `transcript-readonly.ts` 用
 * 一层 SQL facade 把这两条迁移语句视为 no-op，其它任何写语句立刻抛错。于是打开成功，
 * 且仍然一个字节都不写。
 *
 * 失败降级：任何一步（票定位 / session.json / 库打开 / 读取 / 展示会话）失败都返回
 * `ok:false`，调用方回退旧的 `readTaskMessages` 结果；不抛、不阻塞页面。日志只记
 * 枚举原因与任务数，不含对话内容。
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
import { foldTranscriptEntries } from "@lifediary/agent/agent/session.ts";
import type { TranscriptMessage } from "@lifediary/agent/agent/session.ts";
import type { TranscriptAuthor } from "@lifediary/shared";
import { sessionStoreHint } from "@lifediary/chancellor/employee/session-store";
import { hostDbDir } from "./host-worker/host-worker.ts";
import { taskConversationExternalId, type TaskSessionMessage } from "./task-conversation.ts";
import { findTicket } from "./ticket-locate.ts";
import {
	hostTaskTranscriptEnabled,
	poolSessionReadEnabled,
	taskSessionUnifyMode,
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
 * 旧名字保留（2026-12-12 通用层提取）：host 与 pool 共用 `transcript-readonly.ts`
 * 的 `openReadOnlyStorage`，行为不变；现有调用方 / 测试不用改 import。
 */
export { openReadOnlyStorage as openReadOnlyHostStorage };

export type { TaskSessionUnifyMode } from "./task-session-unify.ts";
export { hostTaskTranscriptEnabled, taskSessionUnifyMode };

const CTX = BACKGROUND_CONTEXT;

// ── 定位 host 会话 ─────────────────────────────────────────────────────────

export interface HostSessionRef {
	/** host 库里的内部会话 id（`session.json` 的 `conversationId`）。 */
	conversationId: number;
	/** 任务目录名（`01-task`）；只用于排序 / 日志，不含正文。 */
	dir: string;
}

export type HostLocateReason =
	| "no_ticket"
	| "no_task_session"
	| "partial_session"
	| "bad_session"
	/** 单 task 新票已在主 Harness 执行（`session.json store:"main"`）：本投影不适用。 */
	| "main_store";

export type HostLocateResult =
	| { ok: true; sessions: HostSessionRef[] }
	| { ok: false; reason: HostLocateReason };

/**
 * 按票号定位 host 执行会话：`runs/<ticketId>/<任务目录>/session.json`。
 *
 * 只读 `ticket.json` 与 `session.json`，不读 chancellor 索引库。一个任务目录
 * （有 `TASK.md`）已经有目录但还没有 `session.json` = 执行端还没落会话，按
 * 「部分缺失」整单回退，避免半份执行过程冒充全量。
 */
export function locateHostSessions(workRoot: string, ticketId: string): HostLocateResult {
	const found = findTicket(workRoot, ticketId);
	if (!found) return { ok: false, reason: "no_ticket" };
	try {
		const ticketDir = found.store.ticketDir(ticketId);
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(ticketDir, { withFileTypes: true });
		} catch {
			return { ok: false, reason: "no_ticket" };
		}
		const dirs = entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
			const sessions: HostSessionRef[] = [];
			let sawSession = false;
			let sawMain = false;
			for (const dir of dirs) {
			const taskDir = path.join(ticketDir, dir);
			const sessionFile = path.join(taskDir, "session.json");
			const hasSession = fs.existsSync(sessionFile);
			if (!hasSession) {
				// 任务目录已经建了（dispatch 先写 TASK.md），会话还没落 = 部分缺失。
				if (fs.existsSync(path.join(taskDir, "TASK.md"))) {
					return { ok: false, reason: "partial_session" };
				}
				continue;
			}
			sawSession = true;
			let record: { conversationId?: unknown; runtime?: unknown; store?: unknown };
			try {
				record = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as {
					conversationId?: unknown;
					runtime?: unknown;
					store?: unknown;
				};
			} catch {
				return { ok: false, reason: "bad_session" };
			}
			// 只投影 host；显式 store 优先，旧票按 runtime 推断（2026-12-12 切片 B 铺路）。
			// 池 / 主库执行会话 / 未知 store / 两者都没有的旧票一律跳过，不猜。
			const hint = sessionStoreHint(record);
			if (hint.kind === "store" && hint.store === "main") {
				sawMain = true;
				continue;
			}
			if (hint.kind !== "store" || hint.store !== "host") continue;
			const conversationId = Number(record.conversationId);
			if (!Number.isInteger(conversationId) || conversationId <= 0) {
				return { ok: false, reason: "bad_session" };
			}
			sessions.push({ conversationId, dir });
		}
			if (sessions.length === 0 && sawMain) {
				// 单 task 新票在主 Harness 执行：展示会话就是执行会话。这里不是
				// 「回退旧镜像」，而是告诉调用方本投影不适用，直接读主库即可。
				return { ok: false, reason: "main_store" };
			}
			if (!sawSession || sessions.length === 0) {
				return { ok: false, reason: "no_task_session" };
			}
		return { ok: true, sessions };
	} finally {
		found.store.close();
	}
}

// ── 读 host 会话 ───────────────────────────────────────────────────────────

/** 只读投影需要的最小 Harness 形状（真 Harness 结构上满足）。 */
export interface HostConversationReader {
	context(context: Context): Promise<{ entries: readonly EntryRecord[] }>;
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
	/** 测试注入：替换主库展示会话的读取。 */
	readDisplayTranscript?: (ticketId: string) => Promise<TranscriptMessage[] | null>;
}

export type HostReadReason =
	| "no_task_session"
	| "db_missing"
	| "open_failed"
	| "conversation_missing"
	| "read_failed";

export type HostReadResult =
	| { ok: true; messages: TranscriptMessage[]; tasks: number }
	| { ok: false; reason: HostReadReason; tasks: number };

/**
 * 打开 host 库（只读），逐条读取 `session.json` 指向的会话。
 *
 * 返回**未排序**的拼接结果；跨 task 的顺序由 `mergeTaskTranscript` 按 `at` 合并。
 * 任何失败都返回 `ok:false`——调用方整单回退，不返回半份。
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
		}
		return { ok: true, messages, tasks };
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

// ── 合并 / 投影 ────────────────────────────────────────────────────────────

function atOf(message: TranscriptMessage): number {
	const at = Number(message.at);
	return Number.isFinite(at) ? at : 0;
}

/**
 * 执行侧 user 文本的内部前缀归一化（2026-12-12 pool 读穿 Batch 2）。
 *
 * 执行端把「谁说的」编码在正文第一行，回读时如果不剥，任务页会把总管的派单 /
 * 回话画成主人自己的发言。规则只认下面四种已知前缀，其它文本原样返回：
 *
 * - `[来源] 这条来自「总管」，不是主人本人输入。\n\n正文` → 总管来信（chief），正文；
 * - `[来源] 总管回话：\n\n正文`                        → 总管回话（chief），正文；
 * - `[插话]\n正文`                                     → 内部注入，隐藏（会话页不冒充主人）；
 * - `[续行]\n…`                                        → 预算内自动接轮，隐藏（没有人的话）。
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
		const kind = transcriptAuthorKind(name, source[2]?.trim());
		const body = text.slice(source[0].length).trim();
		if (!body) return { kind: "hidden", text: "" };
		return {
			kind: "agent",
			from: { kind, id: kind === "chief" ? "chief" : "", name },
			text: body,
		};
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
	const steer = STEER_PREFIX.exec(text);
	if (steer) return { kind: "hidden", text: text.slice(steer[0].length) };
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
 * 展示镜像的入站请求 / 答复副本（2026-12-12 Batch 2）。
 *
 * `agent.message` 的 `direction` 在折叠时落成 role：入站 = user、出站 = assistant。
 * 入站 `request` / `answer` 的正文已经由执行侧 `pi.user`（带 `[来源]` 前缀）承载，
 * 再并一次就是同一句话出现两遍；这里只过滤展示镜像的那一份，执行侧仍按归一化
 * 显示为总管来信 / 回话。
 */
function isMirroredInboundCopy(message: TranscriptMessage): boolean {
	const agent = message.agent;
	if (!agent || message.role !== "user") return false;
	return agent.messageKind === "request" || agent.messageKind === "answer";
}

/**
 * 合并执行 transcript 与主库展示镜像（只合并 `agent.message` 条目）。
 *
 * 规则：
 * - 执行侧先做内部前缀归一化（`[来源]` → 总管来信、`[续行]` / `[插话]` → 隐藏）；
 * - **跨 task / 跨库共用一张 messageId 表**：同 id 只留第一条（执行侧优先）；
 * - 展示镜像里同 `messageId` 的条目**取代**执行侧那一条：正文用镜像（人可读投影），
 *   位置留在执行 transcript 的原位（`at` 用执行侧的）；
 * - 展示镜像里执行侧没有的 `agent.message` 按自己的 `at` 插入；入站 request / answer
 *   副本（正文已由执行侧承载）跳过；非 `agent.message` 条目不并入；
 * - `reply(report)` 与最终 assistant 正文的语义重复 v1 不做文本相似度删除，
 *   只保证同 messageId 不重复（列为后续 UX 决策）。
 */
export function mergeTaskTranscript(
	hostMessages: readonly TranscriptMessage[],
	displayMessages: readonly TranscriptMessage[],
): TranscriptMessage[] {
	const host: TranscriptMessage[] = [];
	const hostIndex = new Map<string, number>();
	const seenMessageIds = new Set<string>();
	for (const raw of hostMessages) {
		const message = projectExecutionMessage(raw);
		if (!message) continue;
		const id = message.agent?.messageId;
		if (id) {
			if (seenMessageIds.has(id)) continue;
			seenMessageIds.add(id);
			hostIndex.set(id, host.length);
		}
		host.push(message);
	}

	const replacements = new Map<number, TranscriptMessage>();
	const extras: TranscriptMessage[] = [];
	const seenDisplay = new Set<string>();
	for (const message of displayMessages) {
		const id = message.agent?.messageId;
		if (!id || seenDisplay.has(id) || isMirroredInboundCopy(message)) continue;
		seenDisplay.add(id);
		const index = hostIndex.get(id);
		if (index !== undefined) {
			replacements.set(index, { ...message, at: host[index]!.at });
			continue;
		}
		if (seenMessageIds.has(id)) continue;
		seenMessageIds.add(id);
		extras.push(message);
	}

	const merged = host.map((message, index) => {
		const projected = replacements.get(index) ?? message;
		return { message: projected, order: index, source: 0, at: atOf(projected) };
	});
	for (const message of extras) {
		merged.push({ message, order: merged.length, source: 1, at: atOf(message) });
	}
	// 跨 task 按 at 合并；同一时刻先执行 transcript、再展示镜像，各自保持原顺序。
	merged.sort((left, right) => left.at - right.at || left.source - right.source || left.order - right.order);
	return merged.map((entry) => entry.message);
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

async function readDisplayTranscript(
	ticketId: string,
	deps: HostTranscriptDeps | undefined,
): Promise<TranscriptMessage[] | null> {
	if (deps?.readDisplayTranscript) return deps.readDisplayTranscript(ticketId);
	try {
		const session = await import("@lifediary/agent/agent/session.ts");
		const chat = await session.openChat(taskConversationExternalId(ticketId));
		if (!chat) return [];
		return await session.readTranscript(chat, 0);
	} catch {
		return null;
	}
}

export type HostProjectReason =
	| HostLocateReason
	| HostReadReason
	| TaskStoreRouteReason
	| PoolReadReason
	| "display_read_failed"
	| "switch_off"
	/** pool 票但 `TASK_SESSION_POOL_READ` 关着：按配置回退旧镜像，不告警。 */
	| "pool_read_disabled"
	/** 整体超时（`TASK_SESSION_POOL_READ_TIMEOUT_MS`，host / pool 同口径）。 */
	| "timeout";

export type HostProjectResult =
	| { ok: true; messages: TranscriptMessage[]; tasks: number }
	| { ok: false; reason: HostProjectReason; tasks: number };

/** 同一张单的同一类失败只告警一次，避免任务页轮询刷屏；不记对话内容。 */
const warnedFallbacks = new Set<string>();

function warnFallback(ticketId: string, reason: HostProjectReason, tasks: number): void {
	// main_store 是正常形态（执行会话即展示会话）；pool_read_disabled 是开关选择，
	// 都不是需要告警的回退。
	if (reason === "main_store" || reason === "pool_read_disabled" || reason === "switch_off") return;
	const key = `${ticketId}:${reason}`;
	if (warnedFallbacks.has(key)) return;
	warnedFallbacks.add(key);
	// Batch 3 口径：日志只记枚举 + 任务数，不记票号 / 正文；去重键仍用票号 + 原因。
	console.warn(`[task-unify] task 投影回退 reason=${reason} tasks=${tasks}`);
}

/** 整体超时：超时先返回回退结果，后台读取自然收尾（各自 finally 关库）。 */
function withTranscriptTimeout(
	work: Promise<HostProjectResult>,
	timeoutMs: number,
	fallback: HostProjectResult,
): Promise<HostProjectResult> {
	if (!(timeoutMs > 0)) return work;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<HostProjectResult>((resolve) => {
		timer = setTimeout(() => resolve(fallback), timeoutMs);
	});
	// 超时后 work 仍可能失败；挂一个吞掉的链，避免 unhandled rejection。
	void work.catch(() => undefined);
	return Promise.race([work, timeout]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

export interface ProjectTaskTranscriptInput {
	workRoot: string;
	ticketId: string;
	/** 0 / 不传 = 全量；>0 取最后 N 条，与 `readTranscript(chat, limit)` 同口径。 */
	limit?: number;
	hostDbDir?: string;
	/** 测试注入 / 与 `WORKER_POOL_DB_DIR` 不同口径时传；缺省同 supervisor。 */
	poolDbDir?: string;
	/** `/messages` 已经把展示会话读出来了就传进来，省一次打开。 */
	displayMessages?: readonly TranscriptMessage[];
	deps?: HostTranscriptDeps;
}

/**
 * 任务会话的只读投影总入口（2026-12-12 Batch 2：按票的 store 分发）。
 *
 * 分发规则（`locateTaskSessions`）：
 * - `store:"main"` → `main_store`：投影不适用，调用方直接读主库执行会话；
 * - host 票 → 读 `host.sqlite`；
 * - pool 票（含旧票 `{conversationId,poolIndex}`）→ 读 `pool-<n>.sqlite`，但
 *   `TASK_SESSION_POOL_READ` 关着时返回 `pool_read_disabled`；
 * - 混合 / 外部 CLI / 未知 store → 整单回退。
 *
 * 开关关 / 定位失败 / 执行端库读失败 / 展示会话读失败 / 超时 → `ok:false`，调用方
 * 回退旧 `readTaskMessages` 结果。成功时返回按 `at` 合并、按 `messageId` 去重后的
 * transcript（含工具步骤），只取最后 `limit` 条。
 */
export async function projectTaskTranscript(
	input: ProjectTaskTranscriptInput,
): Promise<HostProjectResult> {
	if (taskSessionUnifyMode() === "off") {
		return { ok: false, reason: "switch_off", tasks: 0 };
	}
	const route = locateTaskSessions(input.workRoot, input.ticketId);
	if (!route.ok) {
		warnFallback(input.ticketId, route.reason, 0);
		return { ok: false, reason: route.reason, tasks: 0 };
	}
	const tasks = route.sessions.length;
	if (route.store === "pool" && !poolSessionReadEnabled()) {
		return { ok: false, reason: "pool_read_disabled", tasks };
	}

	const read = async (): Promise<HostProjectResult> => {
		const display =
			input.displayMessages ?? (await readDisplayTranscript(input.ticketId, input.deps));
		if (display === null) return { ok: false, reason: "display_read_failed", tasks };

		if (route.store === "host") {
			const host = await readHostTranscripts(
				route.sessions.map((session) => ({
					conversationId: session.conversationId,
					dir: session.dir,
				})),
				{ hostDbDir: input.hostDbDir, deps: input.deps },
			);
			if (!host.ok) return { ok: false, reason: host.reason, tasks: host.tasks };
			const merged = mergeTaskTranscript(host.messages, display);
			const limit = input.limit ?? 0;
			return {
				ok: true,
				messages: limit > 0 ? merged.slice(-limit) : merged,
				tasks: host.tasks,
			};
		}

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
		const merged = mergeTaskTranscript(pool.messages, display);
		const limit = input.limit ?? 0;
		return {
			ok: true,
			messages: limit > 0 ? merged.slice(-limit) : merged,
			tasks: pool.tasks,
		};
	};

	const result = await withTranscriptTimeout(
		read().catch((): HostProjectResult => ({ ok: false, reason: "read_failed", tasks })),
		taskTranscriptTimeoutMs(),
		{
			ok: false,
			reason: "timeout",
			tasks,
		},
	);
	if (!result.ok) warnFallback(input.ticketId, result.reason, result.tasks);
	return result;
}

/** 测试用：清掉回退告警去重表。 */
export function resetHostTranscriptWarningsForTest(): void {
	warnedFallbacks.clear();
}
