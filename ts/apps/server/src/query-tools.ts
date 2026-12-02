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
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { scopeKey, type MemoryEngine, type MemoryKind, type MemoryScope } from "@lifediary/memory";
import { listManagers } from "../../../packages/chancellor/src/manager/registry.ts";
import { Store } from "../../../packages/chancellor/src/store.ts";
import { listBgJobs, readBgJobLog } from "./bash-background.ts";
import { chancellorWorkRoot } from "./delegation.ts";
import { findTicket } from "./delegation-mount.ts";
import { TERMINAL_TICKET_STATUS } from "./delegation-receipts.ts";
import { readTicketJson } from "./delegation-summary.ts";
import { projectsStore } from "./projects.ts";
import { encodeToolResult, err, ok, type ToolResult } from "./tool-result.ts";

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

export interface QueryToolDeps {
	memory: MemoryEngine | null;
	scopeOf: (conversationId: number) => MemoryScope;
}

export function createQueryTools(deps: QueryToolDeps): ToolRegistration[] {
	const { memory, scopeOf } = deps;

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
			const { listChats } = await import("./agent/session-index.ts");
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
				import("./agent/session-open.ts"),
				import("./agent/session-transcript.ts"),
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
			const { listReminders } = await import("./agent/session-transcript.ts");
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
			"列出当前会话记忆范围（全局 + 当前执事/会话）里的记忆条目，可按关键词或类型筛。" +
			"要盘点已经记住什么时用；按语义找相关记忆用 recall。",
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
			const scope = scopeKey(scopeOf(Number(api.conversationId)));
			const kinds = args.kind && MEMORY_KINDS.includes(args.kind) ? [args.kind] : undefined;
			const browse = memory.browse({
				scopes: ["global", scope],
				...(kinds ? { kinds } : {}),
				...(args.query?.trim() ? { q: args.query.trim().slice(0, 200) } : {}),
				limit,
				offset: 0,
			});
			return textToolResult(
				ok({
					scope: ["global", scope],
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
			"按 id 读一条记忆的完整正文（memory_list 只给摘要）。需要核对原文、引用原话时用；" +
			"只能读当前会话可见的范围（全局 + 当前执事/会话）。",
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
			const allowed = new Set(["global", scopeKey(scopeOf(Number(api.conversationId)))]);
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
				import("./agent/lifecycle.ts"),
				import("./agent/shared.ts"),
				import("./agent/session-transcript.ts"),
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
				import("./agent/lifecycle.ts"),
				import("./agent/shared.ts"),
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

	return [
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
}
