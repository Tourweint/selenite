/**
 * 查询类工具（2026-12-01，直注册批次 1）
 *
 * 「工具太少」的真实缺口：很多能力已经有 HTTP 端点、存储和权限，但模型没有工具可调。
 * 这一批只做**只读查询**——会话、项目、任务单、提醒、记忆条目——全部直注册，不走 MCP：
 * 自有能力、进程内、零启动延迟，能直接复用现有存储与闸门。
 *
 * 依赖方向：本模块不 import agent/（会绕成 tools → agent → lifecycle → tools 的环）。
 * 需要 agent 侧实现的三处（会话列表 / 会话正文 / 提醒清单）在 execute 里**动态 import**，
 * 调用时模块早已加载，不存在顶层循环；项目 / 任务单直接用各自的核心模块。
 */
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { redactSecrets, type MemoryEngine, type MemoryKind, type MemoryScope } from "@lifediary/memory";
// 纯函数模块（只依赖 memory + partner-contract 的常量），静态 import 不会绕出
// tools → 查询工具 → agent → lifecycle → tools 的环。
import { readScopeKeysOf } from "@lifediary/agent/memory-ownership.ts";
import { listManagers } from "@lifediary/chancellor/manager/registry";
import { Store } from "@lifediary/chancellor/store";
import { listBgJobs, readBgJobLog } from "./bash-background.ts";
import type { ArchiveSearchHit, CompactionArchiveStore } from "@lifediary/agent/compaction-archive.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { findTicket } from "./delegation-mount.ts";
import { TERMINAL_TICKET_STATUS } from "./delegation-receipts.ts";
import { readTicketJson } from "./delegation-summary.ts";
import { flagEnabled } from "@lifediary/core/flags";
import { projectsStore } from "@lifediary/agent/projects.ts";
import { encodeToolResult, err, ok, type ToolResult } from "@lifediary/tools";

/** 工具输出统一一行 JSON；与 tools.ts 的同名局部 helper 同形（3 行，不值得反向 import 造环）。 */
function textToolResult<T>(value: ToolResult<T>) {
	return { output: [{ type: "text" as const, text: encodeToolResult(value) }] };
}

const MEMORY_KINDS: MemoryKind[] = ["fact", "episode", "preference", "entity", "intention"];

function clip(text: string, max: number): string {
	const value = String(text ?? "");
	return value.length > max ? `${value.slice(0, max)}…` : value;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
	const num = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
	return Math.max(min, Math.min(max, num));
}

/* ────────────────────────────────────────────────────────────────────────────
 * 压缩摘要检索输出（2026-12-05 P1 `history_recall`）
 *
 * 上限照方案「检索工具」：单条 excerpt ≤1200 字、总输出 ≤4000 字；
 * 摘要正文先过 `redactSecrets`（与 recall_sessions / reminder-distill 同一把尺子）再截断。
 * 纯函数，单测直接打这里，不必起 Harness。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 单条摘录上限（字）。 */
export const HISTORY_RECALL_ITEM_MAX_CHARS = 1200;
/** 所有摘录合计上限（字）。 */
export const HISTORY_RECALL_TOTAL_MAX_CHARS = 4000;

export interface HistoryRecallItem {
	/** 本会话第几次压缩（从 1 起）。 */
	seq: number;
	/** 压缩时点（ISO）。 */
	at: string;
	reason: string | null;
	/** 已打码、已截断的摘要摘录。 */
	excerpt: string;
}

export interface HistoryRecallData {
	count: number;
	matched: boolean;
	items: HistoryRecallItem[];
	message?: string;
}

/** 截断到 `max` 个 UTF-16 单元；真截了才补一个省略号，总长仍 ≤max。 */
function clipExcerpt(text: string, max: number): string {
	const value = String(text ?? "");
	if (value.length <= max) return value;
	return `${value.slice(0, Math.max(0, max - 1))}…`;
}

function archiveAtOf(timestamp: number): string {
	const date = new Date(Number(timestamp));
	return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

/**
 * 归档命中 → 工具输出。逐条打码 + 截断，总预算用完就停（后面的条目不再出现）；
 * `matched=false` 时带一句「下面是最近的压缩摘要」，让模型知道这是兜底而不是命中。
 */
export function formatArchiveHits(
	hits: readonly ArchiveSearchHit[],
	options: { itemMaxChars?: number; totalMaxChars?: number } = {},
): HistoryRecallData {
	const itemMaxChars = Math.max(1, Math.floor(options.itemMaxChars ?? HISTORY_RECALL_ITEM_MAX_CHARS));
	const totalMaxChars = Math.max(1, Math.floor(options.totalMaxChars ?? HISTORY_RECALL_TOTAL_MAX_CHARS));
	const items: HistoryRecallItem[] = [];
	let used = 0;
	for (const hit of hits) {
		const budget = Math.min(itemMaxChars, totalMaxChars - used);
		if (budget <= 0) break;
		const excerpt = clipExcerpt(redactSecrets(String(hit.summary ?? "")), budget);
		items.push({
			seq: hit.seq,
			at: archiveAtOf(hit.createdAt),
			reason:
				hit.reason === null || hit.reason === undefined
					? null
					: clipExcerpt(redactSecrets(String(hit.reason)), 40),
			excerpt,
		});
		used += excerpt.length;
	}
	const matched = hits.length > 0 && hits[0]?.matched === true;
	if (!matched) {
		return {
			count: items.length,
			matched: false,
			items,
			message:
				items.length === 0
					? "当前会话还没有已归档的压缩摘要。"
					: "没有关键词命中，下面是最近的压缩摘要。",
		};
	}
	return { count: items.length, matched: true, items };
}

export interface QueryToolDeps {
	memory: MemoryEngine | null;
	scopeOf: (conversationId: number) => MemoryScope;
	/**
	 * 记忆归属（2026-12-23 总管记忆拆分）：总管 / 主对话 → `partner:chief`，真执事 → `partner:<id>`。
	 * 不传或返回 null = 旧口径（global + 本会话）。
	 */
	ownerScopeOf?: (conversationId: number) => MemoryScope | null;
	/**
	 * 压缩摘要归档库（2026-12-05 P1）。装配层按 `COMPACTION_RECALL_ENABLED && store 已注入`
	 * 传入；不传 = `history_recall` 不上架（一行回滚）。工具只读本会话，不跨会话。
	 */
	compactionArchive?: CompactionArchiveStore | null;
}

export function createQueryTools(deps: QueryToolDeps): ToolRegistration[] {
	const { memory, compactionArchive } = deps;

	const sessionList = defineTool({
		name: "session_list",
		description:
			"列出最近的对话（不含已归档与任务专线）。需要知道自己有哪些会话、找某个会话的 id 时用；" +
			"要读某条会话的正文用 session_read。",
		parameters: Type.Object({
			limit: Type.Optional(
				Type.Number({ description: "最多几条，默认 20，上限 50" }),
			),
		}),
		execute: async (args) => {
			const limit = clampInt(args.limit, 1, 50, 20);
			const { listChats } = await import("@lifediary/agent/agent/session-index.ts");
			const chats = await listChats(limit);
			return textToolResult(
				ok({
					count: chats.length,
					sessions: chats.map((chat) => ({
						conversationId: chat.conversationId,
						title: chat.title || chat.firstText || "(无标题)",
						chatKind: chat.chatKind,
						turns: chat.turns,
						lastAt: chat.lastAt,
						...(chat.projectId ? { projectId: chat.projectId } : {}),
						...(chat.projectName ? { projectName: chat.projectName } : {}),
						...(chat.partnerId ? { partnerId: chat.partnerId } : {}),
						...(chat.sessionRole ? { sessionRole: chat.sessionRole } : {}),
					})),
				}),
			);
		},
	});

	const sessionRead = defineTool({
		name: "session_read",
		description:
			"按 conversationId 读一条对话的最近若干条正文（user / assistant）。回看之前聊过什么时用；" +
			"不知道 id 先用 session_list。",
		parameters: Type.Object({
			conversationId: Type.String({ description: "session_list 返回的 conversationId" }),
			limit: Type.Optional(
				Type.Number({ description: "最多读最近多少条，默认 20，上限 100" }),
			),
		}),
		execute: async (args) => {
			const id = String(args.conversationId ?? "").trim();
			if (!id) {
				return textToolResult(err("bad_request", "conversationId 不能为空。"));
			}
			const limit = clampInt(args.limit, 1, 100, 20);
			const [{ openChat }, { readTranscript }] = await Promise.all([
				import("@lifediary/agent/agent/session-open.ts"),
				import("@lifediary/agent/agent/session-transcript.ts"),
			]);
			const chat = await openChat(id);
			if (!chat) {
				return textToolResult(
					err(
						"session_not_found",
						`没有找到会话「${id}」。`,
						"先用 session_list 确认 id；任务专线 / 已归档会话不在列表里。",
					),
				);
			}
			const messages = await readTranscript(chat, limit);
			return textToolResult(
				ok({
					conversationId: id,
					count: messages.length,
					messages: messages.map((message) => ({
						role: message.role,
						at: message.at,
						text: clip(message.text, 2_000),
					})),
				}),
			);
		},
	});

	const projectList = defineTool({
		name: "project_list",
		description:
			"列出已登记的项目和每个项目的全部文件夹（主文件夹 / 附加文件夹、路径、git 分支）。" +
			"需要项目 id、根目录或交接路径时用。",
		parameters: Type.Object({
			includeArchived: Type.Optional(
				Type.Boolean({ description: "true = 连已归档项目一起列，默认 false" }),
			),
		}),
		execute: async (args) => {
			const projects = projectsStore().listProjects(args.includeArchived === true);
			return textToolResult(
				ok({
					count: projects.length,
					projects: projects.map((project) => ({
						id: project.id,
						name: project.name,
						rootPath: project.rootPath,
						archived: project.archived,
						vcs: project.vcs,
						head: project.head,
						roots: project.roots.map((root) => ({
							label: root.label,
							path: root.path,
							role: root.role,
							vcs: root.vcs,
							head: root.head,
						})),
					})),
				}),
			);
		},
	});

	const taskList = defineTool({
		name: "task_list",
		description:
			"列出派活任务单（任务中心）：状态、需求摘要、派给谁、最近动作。要知道有哪些单在跑 / 卡住 / 完成了用；" +
			"看某一单的完整详情用 task_get。",
		parameters: Type.Object({
			limit: Type.Optional(Type.Number({ description: "最多几条，默认 20，上限 50" })),
			activeOnly: Type.Optional(
				Type.Boolean({ description: "true = 只列未到终态的单，默认 false" }),
			),
		}),
		execute: async (args) => {
			const limit = clampInt(args.limit, 1, 50, 20);
			const activeOnly = args.activeOnly === true;
			const workRoot = chancellorWorkRoot();
			const sources: Array<{ domain: string | null; runsDir: string }> = [
				{ domain: null, runsDir: workRoot },
				...listManagers(workRoot).flatMap((entry) =>
					entry.meta?.runs_dir ? [{ domain: entry.domain, runsDir: entry.meta.runs_dir }] : [],
				),
			];
			const rows: Array<Record<string, unknown>> = [];
			const seen = new Set<string>();
			for (const source of sources) {
				let store: Store | null = null;
				try {
					store = new Store(source.runsDir);
					for (const row of store.listTickets(limit * 2)) {
						if (seen.has(row.id)) continue;
						if (activeOnly && TERMINAL_TICKET_STATUS.has(row.status)) continue;
						seen.add(row.id);
						const ticket = readTicketJson(source.runsDir, row.id);
							rows.push({
								id: row.id,
								status: row.status,
								prompt: clip(row.prompt, 200),
								employee: row.employee,
								// 任务专线 id：总管要回话 / 返工时按它精确落到那条线程。
								taskConversationId: `task-${row.id}`,
								...(ticket?.options?.worker ? { worker: ticket.options.worker } : {}),
								...(source.domain ? { domain: source.domain } : {}),
							...(ticket?.options?.project?.name
								? { project: ticket.options.project.name }
								: {}),
							updatedAt: ticket?.updated_at ?? ticket?.created_at ?? row.created_at,
							...(ticket?.lastAction ? { lastAction: clip(ticket.lastAction, 200) } : {}),
							...(ticket?.waitingOn ? { waitingOn: clip(ticket.waitingOn, 120) } : {}),
							...(ticket?.error ? { error: clip(ticket.error, 200) } : {}),
						});
					}
				} catch {
					// 某个领域目录坏了不该拖垮整张清单；跳过继续。
				} finally {
					try {
						store?.close();
					} catch {
						/* 关不掉也不影响已读到的行 */
					}
				}
			}
			rows.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
			return textToolResult(ok({ count: Math.min(rows.length, limit), tasks: rows.slice(0, limit) }));
		},
	});

	const taskGet = defineTool({
		name: "task_get",
		description:
			"按任务单号看一单的完整详情：需求、状态、步骤、近况、等待对象、错误。需要排障或接手时用；" +
			"只知道大概先 task_list。",
		parameters: Type.Object({
			ticketId: Type.String({ description: "task_list 返回的任务单号" }),
		}),
		execute: async (args) => {
			const id = String(args.ticketId ?? "").trim();
			if (!id) return textToolResult(err("bad_request", "ticketId 不能为空。"));
			const found = findTicket(chancellorWorkRoot(), id);
			if (!found) {
				return textToolResult(
					err(
						"task_not_found",
						`没有找到任务单「${id}」。`,
						"先用 task_list 确认单号；任务单可能已被清理。",
					),
				);
			}
			const ticket = found.ticket;
			try {
				return textToolResult(
					ok({
						id: ticket.id,
						status: ticket.status,
						prompt: clip(ticket.prompt, 4_000),
						employee: ticket.employee ?? null,
						// 回话 / 返工要落到哪条任务专线：直接给统一下游 id，省得再拼。
						taskConversationId: `task-${ticket.id}`,
						...(ticket.options?.worker ? { worker: ticket.options.worker } : {}),
						...(found.domain ? { domain: found.domain } : {}),
						createdAt: ticket.created_at,
						updatedAt: ticket.updated_at,
						...(ticket.options?.project?.name
							? { project: ticket.options.project.name }
							: {}),
						...(ticket.steps?.length ? { steps: ticket.steps.map((step) => clip(step, 300)) } : {}),
						...(ticket.lastAction ? { lastAction: clip(ticket.lastAction, 1_000) } : {}),
						...(ticket.lastHeartbeat ? { lastHeartbeat: ticket.lastHeartbeat } : {}),
						...(ticket.waitingOn ? { waitingOn: clip(ticket.waitingOn, 500) } : {}),
						...(ticket.error ? { error: clip(ticket.error, 2_000) } : {}),
						...(ticket.parentTicketId ? { parentTicketId: ticket.parentTicketId } : {}),
					}),
				);
			} finally {
				try {
					found.store.close();
				} catch {
					/* 只读详情，关不掉不盖住结果 */
				}
			}
		},
	});

	const reminderList = defineTool({
		name: "reminder_list",
		description:
			"列出已排的定时任务 / 提醒：内容、下次触发、重复规则、可见性、归属人。需要知道排了什么、什么时候响时用。",
		parameters: Type.Object({
			includePaused: Type.Optional(
				Type.Boolean({ description: "true = 连已暂停的一起列，默认 false" }),
			),
		}),
		execute: async (args) => {
			const { listReminders } = await import("@lifediary/agent/agent/session-transcript.ts");
			const reminders = await listReminders();
			const visible =
				args.includePaused === true ? reminders : reminders.filter((item) => item.enabled);
			return textToolResult(
				ok({
					count: visible.length,
					reminders: visible.map((item) => ({
						reminderId: item.reminderId,
						text: clip(item.text, 500),
						at: item.at,
						repeat: item.repeat,
						...(item.weekdays ? { weekdays: item.weekdays } : {}),
						...(item.dayOfMonth ? { dayOfMonth: item.dayOfMonth } : {}),
						...(item.until !== undefined ? { until: item.until } : {}),
						enabled: item.enabled,
						visibility: item.visibility,
						partnerId: item.partnerId,
						conversationId: item.conversationId,
					})),
				}),
			);
		},
	});

	const memoryList = defineTool({
		name: "memory_list",
		description:
			"列出本机内置记忆库里的条目，范围是当前会话（全局 + 当前执事/会话），可按关键词或类型筛。" +
			"要盘点已经记住什么时用；按语义找相关记忆用 recall。" +
			"外部接入库用 memory_lab 的 recall / entities 查看。",
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "关键词，空 = 不筛" })),
			kind: Type.Optional(
				Type.Union(
					MEMORY_KINDS.map((kind) => Type.Literal(kind)),
					{ description: "只看某一类记忆" },
				),
			),
			limit: Type.Optional(Type.Number({ description: "最多几条，默认 20，上限 50" })),
		}),
		execute: async (args, api) => {
			if (!memory) {
				return textToolResult(
					err("memory_disabled", "记忆库未启用（MEMORY_ENABLED=false 或初始化失败）。"),
				);
			}
			const limit = clampInt(args.limit, 1, 50, 20);
			// 归属（2026-12-23 总管记忆拆分）：真执事 = global + partner:<id>（不变）；
			// 总管 = global + partner:chief + 本会话；未注入归属 = 旧口径。
			const scopes = readScopeKeysOf(
				deps.ownerScopeOf?.(Number(api.conversationId)) ?? null,
				Number(api.conversationId),
			);
			const kinds = args.kind && MEMORY_KINDS.includes(args.kind) ? [args.kind] : undefined;
			const browse = memory.browse({
				scopes,
				...(kinds ? { kinds } : {}),
				...(args.query?.trim() ? { q: args.query.trim().slice(0, 200) } : {}),
				limit,
				offset: 0,
			});
			return textToolResult(
				ok({
					scope: scopes,
					total: browse.total,
					count: browse.items.length,
					items: browse.items.map((item) => ({
						id: item.id,
						kind: item.kind,
						text: clip(item.content, 500),
						createdAt: item.createdAt,
						importance: item.importance,
						supersededBy: item.supersededBy,
					})),
				}),
			);
		},
	});

	const memoryGet = defineTool({
		name: "memory_get",
		description:
			"按 id 读本机内置记忆库一条记忆的完整正文（memory_list 只给摘要）。需要核对原文、引用原话时用；" +
			"只能读当前会话可见的范围（全局 + 当前执事/会话）。" +
			"id 只认 memory_list 返回的内置 id，外部接入库的证据 id 不能用它读。",
		parameters: Type.Object({
			id: Type.String({ description: "memory_list 返回的 id" }),
		}),
		execute: async (args, api) => {
			if (!memory) {
				return textToolResult(
					err("memory_disabled", "记忆库未启用（MEMORY_ENABLED=false 或初始化失败）。"),
				);
			}
			const id = String(args.id ?? "").trim();
			if (!id) return textToolResult(err("bad_request", "id 不能为空。"));
			const record = memory.getRecord(id);
			const allowed = new Set(
				readScopeKeysOf(
					deps.ownerScopeOf?.(Number(api.conversationId)) ?? null,
					Number(api.conversationId),
				),
			);
			if (!record || !allowed.has(record.scope)) {
				return textToolResult(
					err(
						"memory_not_found",
						`没有找到记忆「${id}」（或不在当前会话可见范围）。`,
						"先用 memory_list 确认 id 和范围。",
					),
				);
			}
			return textToolResult(
				ok({
					id: record.id,
					kind: record.kind,
					scope: record.scope,
					content: record.content,
					createdAt: record.createdAt,
					importance: record.importance,
					source: record.source,
					supersededBy: record.supersededBy,
					// 出处链（2026-12-23）：原话引文 + 来源轮次 + 作废时间，供核对原话。
					quote: record.quote ?? null,
					sourceRef: record.sourceRef ?? null,
					supersededAt: record.supersededAt ?? null,
					recallCount: record.recallCount,
					usageCount: record.usageCount ?? 0,
				}),
			);
		},
	});

	const contextUsage = defineTool({
		name: "context_usage",
		description:
			"看当前会话的上下文占用：已用 token / 窗口 / 各来源占比。觉得快满了、要决定是否压缩时用。",
		parameters: Type.Object({}),
		execute: async (_args, api) => {
			const [{ getHarness }, { CTX }, { contextUsageOf }] = await Promise.all([
				import("@lifediary/agent/agent/lifecycle.ts"),
				import("@lifediary/agent/agent/shared.ts"),
				import("@lifediary/agent/agent/session-transcript.ts"),
			]);
			const harness = await getHarness();
			const conversation = await harness.conversation(Number(api.conversationId) as never, CTX);
			if (!conversation) {
				return textToolResult(err("context_unavailable", "当前会话还读不到上下文。"));
			}
			return textToolResult(ok(await contextUsageOf(conversation)));
		},
	});

	const usageSummary = defineTool({
		name: "usage_summary",
		description: "看所有会话累计的 token 用量（按模型分列：输入 / 输出 / 缓存读 / 缓存写 / 总量）。",
		parameters: Type.Object({}),
		execute: async () => {
			const [{ getHarness }, { CTX }] = await Promise.all([
				import("@lifediary/agent/agent/lifecycle.ts"),
				import("@lifediary/agent/agent/shared.ts"),
			]);
			const state = await (await getHarness()).usage(CTX);
			return textToolResult(
				ok({
					models: Object.entries(state.models).map(([model, usage]) => ({
						model,
						inputTokens: usage.input ?? 0,
						outputTokens: usage.output ?? 0,
						cacheReadTokens: usage.cacheRead ?? 0,
						cacheWriteTokens: usage.cacheWrite ?? 0,
						totalTokens: usage.totalTokens ?? 0,
					})),
				}),
			);
		},
	});

	const bgjobList = defineTool({
		name: "bgjob_list",
		description:
			"列出当前会话的后台任务（bash 转到后台的命令）：状态、退出码、命令摘要。需要知道后台还在跑什么时用。",
		parameters: Type.Object({}),
		execute: async (_args, api) => {
			const jobs = listBgJobs(undefined, Number(api.conversationId));
			return textToolResult(
				ok({
					count: jobs.length,
					jobs: jobs.map((job) => ({
						id: job.id,
						command: clip(job.commandSummary, 300),
						status: job.status,
						exitCode: job.exitCode,
						startedAt: job.startedAt,
						endedAt: job.endedAt,
						kind: job.kind,
						tool: job.tool,
					})),
				}),
			);
		},
	});

	const bgjobLog = defineTool({
		name: "bgjob_log",
		description:
			"读一个后台任务的日志尾部（默认最后 100 行）。后台任务失败或要看进度时用；先 bgjob_list 拿 id。",
		parameters: Type.Object({
			id: Type.String({ description: "bgjob_list 返回的 id" }),
			limit: Type.Optional(Type.Number({ description: "最多多少行，默认 100，上限 500" })),
		}),
		execute: async (args) => {
			const id = String(args.id ?? "").trim();
			if (!id) return textToolResult(err("bad_request", "id 不能为空。"));
			const result = readBgJobLog(id, undefined, clampInt(args.limit, 1, 500, 100));
			if (!result.found) {
				return textToolResult(err("bgjob_not_found", `没有找到后台任务「${id}」。`));
			}
			return textToolResult(
				ok({
					id,
					totalLines: result.totalLines,
					log: clip(result.log, 32_000),
				}),
			);
		},
	});

	const tools: ToolRegistration[] = [
		sessionList,
		sessionRead,
		projectList,
		taskList,
		taskGet,
		reminderList,
		memoryList,
		memoryGet,
		contextUsage,
		usageSummary,
		bgjobList,
		bgjobLog,
	];

	// 压缩摘要检索（2026-12-05 P1）：只读、当前会话、查"已被压缩掉的历史摘要"。
	// 装配层按 `COMPACTION_RECALL_ENABLED && store 已注入` 传参；不传 = 本工具不上架。
	// 位置在既有查询工具之后，仍早于文件 / 控制 / 维护工具与末位的 tool_search。
	if (compactionArchive) {
		const archiveStore = compactionArchive;
		tools.push(
			defineTool({
				name: "history_recall",
				description:
					"在**当前会话已被压缩掉的历史摘要**里按关键词找细节（文件路径、报错原文、之前的结论）。" +
					"上下文里只剩压缩摘要、细节记不清，或要确认「之前是不是定过这件事」时用；只读，不改任何东西。" +
					"只查本会话的归档，不跨会话（要找别的会话用 recall_sessions）；" +
					"关键词查不到时会返回最近的压缩摘要，由你自己判断是否相关。",
				parameters: Type.Object({
					query: Type.String({
						description: "要找的关键词或一句话，2–200 字",
						minLength: 2,
						maxLength: 200,
					}),
					limit: Type.Optional(
						Type.Number({ description: "最多返回几条，默认 3，上限 5", minimum: 1, maximum: 5 }),
					),
				}),
				execute: async (args, api, context) => {
					const query = String(args.query ?? "").trim();
					if (query.length < 2) {
						return textToolResult(err("bad_request", "query 至少 2 个字。"));
					}
					const term = query.slice(0, 200);
					const limit = clampInt(args.limit, 1, 5, 3);
					const conversationId = Number(api.conversationId);
					if (!Number.isFinite(conversationId)) {
						return textToolResult(err("recall_failed", "读不到当前会话，压缩摘要没法查。"));
					}
					try {
						// 检索前先 best-effort 回填：补上进程停机 / 实时订阅漏掉的压缩条目。
						// 回填失败只影响召回完整度，不挡已有归档的检索。
						try {
							const { getHarness } = await import("@lifediary/agent/agent/lifecycle.ts");
							const harness = await getHarness();
							const conversation = await harness.conversation(conversationId as never, context);
							if (conversation) {
								await archiveStore.backfillConversation(conversation, context, {
									maxEntries: 2000,
									ledger: flagEnabled("CONSTRAINT_LEDGER_ENABLED"),
								});
							}
						} catch {
							// 旁路失败：照常查仓库里已有的归档。
						}
						// 旧归档 / 账本开关曾关过的会话（P2b）：第一次检索时按会话补建账本，
						// 不启动全库扫描。开关关着 = 不抽（与 CONSTRAINT_LEDGER_ENABLED 契约一致）；
						// 补建失败只影响尾部注入，不挡下面的检索。
						try {
							if (
								flagEnabled("CONSTRAINT_LEDGER_ENABLED") &&
								archiveStore.countConstraints(conversationId) === 0
							) {
								archiveStore.rebuildConstraints(conversationId);
							}
						} catch {
							// fail-open：账本是旁路。
						}
						const hits = archiveStore.search(conversationId, term, limit);
						// 日志纪律：只记字数与条数，不记 query 原文与摘要正文。
						console.log(`[history_recall] q=${term.length}字 hits=${hits.length}`);
						return textToolResult(ok(formatArchiveHits(hits)));
					} catch (error) {
						const detail = error instanceof Error ? error.message : String(error);
						console.warn(`[history_recall] 检索失败: ${detail.slice(0, 200)}`);
						return textToolResult(
							err(
								"recall_failed",
								"压缩摘要检索这次没跑成。",
								"换个关键词再试；还不行就明说查不了，不要编。",
							),
						);
					}
				},
			}),
		);
	}

	return tools;
}
