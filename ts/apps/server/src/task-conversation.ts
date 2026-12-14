/**
 * 任务专线会话（2026-11-08 扫尾批 8g「任务即对话」）。
 *
 * 一张任务单 = 一条 `task-<ticketId>` 专线会话：
 *   - 建会话沿用 `task-` 前缀专线的先例：外部 id 以 `task-` 开头，
 *     侧栏 `listChats` 的既有前缀过滤会把它藏起来；
 *   - 会话配置走 `configureTaskChat`（摘掉 `lifediaryExt`）：没有人格、没有工具、
 *     不注入记忆——"任务卡 / 记忆"这两处的跳过不是新判定，而是复用任务会话的既有形态；
 *   - 进度 / 汇报 / 留言以 `pi.assistant` 条目写进去（形状同 `sayInChat`），
 *     主人的回话走 `submit({ type:"input", whenBusy:"followUp" })`。
 *
 * 顺序保证：同一张单的所有写入都排在同一条进程内 Promise 队列上——
 * 事件回调是同步的，入队也同步，所以会话里的条目顺序 = delegation 事件发生的顺序。
 * 进程重启后队列丢失，但下一次写入会重新 ensure（幂等），不会写丢。
 *
 * 回滚：`TASK_AS_CONVERSATION=false` 时 ensure/get/append 全部旁路，
 * delegation 仍只写留言表、`POST /tickets/:id/say` 不挂（404）。
 *
 * 2026-12-10 任务即会话：`task-<id>` 是 worker 的可视会话；新消息写 `agent.message`，
 * `readTaskMessages` 从它投影（`pi.user` 作为主人插话一起带上）。旧 `pi.assistant`
 * 镜像保留兼容，不再作为新票的展示事实源。
 *
 * 键控基线（2026-11-10 批 21 §四）：验收标准（ticket.steps + 计划任务的 writes）以
 * `[[keyed:task:acceptance]]` 块随专线双写，压缩吃掉后在下次写消息前整块补回。
 * 回滚 `TASK_KEYED_BASELINE=false`（默认开）。
 *
 * 2026-12-12 切片 B3b：`TASK_SESSION_UNIFY=host-main` 的单 task 新票，展示会话就是
 * 主 Harness 执行会话。本模块按 `task-execution-route.ts` 判定：
 *   - 不对执行会话 `configureTaskChat`（防覆盖）；
 *   - 不写进度 / 汇报文本镜像；`agent.message` 保留但不带 `model`；
 *   - 不预写 `pi.user`（续跑 `resumeText` 是唯一用户输入）。
 */

import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import type { EntryDraft } from "@earendil-works/pi-durable";
import type { ResolvedChat } from "@lifediary/agent/agent/shared.ts";
import type { DelegationMirrorEntry } from "./delegation-delegation-kickoff.ts";
import { TASK_CONVERSATION_PREFIX } from "@lifediary/agent/agent/shared.ts";
import {
	isMainExecutionSession,
	unmarkMainExecutionSession,
} from "./task-session-unify.ts";
import {
	forgetTaskExecutionRoute,
	planTaskMirrorWrite,
	taskConversationShouldSkipConfigure,
	ticketRunsOnMainHarness,
} from "./task-execution-route.ts";

const CTX = BACKGROUND_CONTEXT;

/** 对外会话 id：`task-` + 任务单号。确定性，重启后照样算得出来（回读靠 GET messages）。 */
export function taskConversationExternalId(ticketId: string): string {
	return `${TASK_CONVERSATION_PREFIX}${ticketId}`;
}

/**
 * 专线会话的提示词：它是这张单的"回声"，不是第二个执行者。
 * 会话里的进度/汇报由系统写入，所以模型只需要围着已有内容说话；
 * 工具面被 `configureTaskChat` 清空，不需要在提示词里重复恐吓。
 */
export function renderTaskConversationPrompt(ticketId: string): string {
	return [
		`你是任务单 ${ticketId} 的专线会话，只陪主人看这张单的进展。`,
		"",
		"# 规则",
		"- 进度和汇报由系统写进本会话；你只根据会话里已有的内容回应，不编造、不假装自己执行。",
		"- 你没有任何工具：不改文件、不派活、不碰任务中心。",
		"- 主人的每句话都会由系统转给执行端；你只需简短确认或解释，不要承诺完成时间。",
	].join("\n");
}

/** 进程内缓存：同一张单只 open 一次；重启后由 ensure 重新打开（幂等）。 */
const chats = new Map<string, ResolvedChat>();

// ── 键控基线：验收标准压缩后整块还原（2026-11-10 批 21 §四）──
//
// 任务专线会被压缩，压缩可能把"这张单要交什么"吃掉。把它们做成一个**按 key 定位的块**：
//   - 写入点：专线第一次被写（创建）时；
//   - 还原点：每次往专线写系统事件 / 主人回话前，检查块还在不在，不在就整块补回。
// 只按起点标记判在不在（不解析正文）：模型或压缩改写了正文也算"在"，避免每轮重写刷屏。

/** 键控块的 key（对外可见于会话正文；不含单号，同一条专线只有一张单）。 */
export const TASK_BASELINE_KEY = "task:acceptance";
export const TASK_BASELINE_START = `[[keyed:${TASK_BASELINE_KEY}]]`;
export const TASK_BASELINE_END = `[[/keyed:${TASK_BASELINE_KEY}]]`;

/** 写基线需要的票面信息（`writes` 来自已拆好的计划任务，没有计划时为空）。 */
export interface KeyedBaselineTicket {
	id: string;
	steps?: readonly string[];
	writes?: readonly string[];
}

/**
 * 纯渲染：没有 steps 也没有 writes 时返回 null（不写空块——空块被压缩吃掉也无所谓，
 * 补回去只是噪声）。
 */
export function renderTaskBaseline(ticket: KeyedBaselineTicket): string | null {
	const steps = (ticket.steps ?? []).map((step) => step.trim()).filter(Boolean);
	const writes = (ticket.writes ?? []).map((write) => write.trim()).filter(Boolean);
	if (steps.length === 0 && writes.length === 0) return null;
	const lines = [
		TASK_BASELINE_START,
		"【验收标准·键控基线】这张单完成时必须满足；若本段被压缩吃掉，系统会整块补回。",
	];
	if (steps.length > 0) {
		lines.push("步骤：");
		steps.forEach((step, index) => lines.push(`${index + 1}. ${step}`));
	}
	if (writes.length > 0) lines.push(`声明要写的路径：${writes.join("、")}`);
	lines.push(TASK_BASELINE_END);
	return lines.join("\n");
}

/** 这段文本里是否已有键控块（只看起点标记，幂等）。 */
export function hasTaskBaseline(texts: readonly string[]): boolean {
	return texts.some((text) => text.includes(TASK_BASELINE_START));
}

/** 票面信息提供者：由装配层（delegation-api）注入，本模块不 import 任务中心。 */
export type TaskBaselineProvider = (ticketId: string) => KeyedBaselineTicket | null;
let baselineProvider: TaskBaselineProvider | null = null;

export function setTaskBaselineProvider(provider: TaskBaselineProvider | null): void {
	baselineProvider = provider;
}

/** 从会话上下文里抽纯文本（只读模型消息；工具结果不参与判定）。 */
function entryTexts(entries: readonly { model?: unknown }[]): string[] {
	const texts: string[] = [];
	for (const entry of entries) {
		const model = entry.model;
		if (!Array.isArray(model)) continue;
		for (const message of model) {
			const content = (message as { content?: unknown }).content;
			if (content === undefined) continue;
			const text = contentText(content as Parameters<typeof contentText>[0]);
			if (text) texts.push(text);
		}
	}
	return texts;
}

/**
 * 确认专线里有键控块，没有就写一条。
 *
 * `conversationId` 是**内部自增 id**（`chat.internalId`）：调用方手里本来就有它，
 * 不必再按外部 id 反查。返回 true = 这次补写了一条；false = 已有 / 开关关 / 无票面 / 失败。
 * 这是旁路：任何异常都只 warn，不影响专线主写入。
 */
export async function ensureKeyedBaseline(
	conversationId: number,
	ticket: KeyedBaselineTicket,
): Promise<boolean> {
	const block = renderTaskBaseline(ticket);
	if (!block) return false;
	const chat = [...chats.values()].find((entry) => entry.internalId === conversationId);
	if (!chat) return false;
	try {
		const view = await chat.conversation.context(CTX);
		if (hasTaskBaseline(entryTexts(view.entries))) return false;
		await chat.conversation.submit({ type: "write", entry: buildEntry(block) }, CTX);
		console.log(
			`[task-conv] 键控基线已写入 ticket=${ticket.id.slice(0, 12)} steps=${ticket.steps?.length ?? 0}`,
		);
		return true;
	} catch (error) {
		console.warn(
			`[task-conv] 键控基线写入失败 ticket=${ticket.id.slice(0, 12)} reason=${
				error instanceof Error ? error.message.slice(0, 120) : "unknown"
			}`,
		);
		return false;
	}
}

/**
 * 按单号取票面信息并确保基线在。写入点与还原点共用这一条路径：
 * 创建时（第一条系统事件）写一次，之后每次写消息前检查一次。
 */
async function ensureBaselineOf(chat: ResolvedChat, ticketId: string): Promise<void> {
	if (!baselineProvider) return;
	let ticket: KeyedBaselineTicket | null = null;
	try {
		ticket = baselineProvider(ticketId);
	} catch {
		// 票面读不到（库/文件异常）：不写基线，专线照常写。
		return;
	}
	if (!ticket) return;
	await ensureKeyedBaseline(chat.internalId, ticket);
}

/**
 * 内部会话 id → 它是不是一条任务专线；是就回票号（2026-11-22）。
 * 用于“汇报回写目标本身就是任务线程”的判定：不跑投影模型，只写镜像。
 */
export function taskTicketIdOfConversation(conversationId: number): string | null {
	for (const [ticketId, chat] of chats) {
		if (chat.internalId === conversationId) return ticketId;
	}
	return null;
}

/** 并发 ensure 的合并位：双击 / 事件同时到达时不要建出两条会话。 */
const creating = new Map<string, Promise<ResolvedChat | null>>();
/** 每张单的写入队列（保证 ordering）。 */
const queues = new Map<string, Promise<void>>();
/** 没模型时只告警一次，别每条进度都刷一行。 */
const warned = new Set<string>();

/**
 * 清掉一张单的进程内缓存（2026-12-11 任务会话删除）。
 * 会话已从 durable 删除，`chats` 里不能留失效句柄；`creating` / `queues` 也一并清，
 * 避免删除后还有排队写入把会话重新建出来。只在票据已确认结束 / 不存在时调用。
 */
export function forgetTaskConversation(ticketId: string): void {
	const chat = chats.get(ticketId);
	if (chat) unmarkMainExecutionSession(chat.internalId);
	chats.delete(ticketId);
	creating.delete(ticketId);
	queues.delete(ticketId);
	warned.delete(ticketId);
	forgetTaskExecutionRoute(ticketId);
}

function short(ticketId: string): string {
	return ticketId.slice(0, 12);
}

async function llmReady(): Promise<boolean> {
	try {
		const { readLlmConfig } = await import("@lifediary/llm");
		return Boolean(readLlmConfig());
	} catch {
		return false;
	}
}

function warnOnce(ticketId: string, reason: string): void {
	if (warned.has(ticketId)) return;
	warned.add(ticketId);
	console.warn(`[task-conv] 专线会话不可用 ticket=${short(ticketId)} reason=${reason}`);
}

/**
 * 按票号取专线会话——所有调用方的统一入口（幂等：同单复用同会话）。
 *
 * 默认是真实实现 `openTaskConversation`；单测可以用 `setTaskConversationEnsurerForTest`
 * 换成内存替身（不打开 Harness）。真实实现会经 `openHarness()` 打开会话库，
 * 单测里不隔离就会去写仓库真实的 `.data/agent.sqlite`（2026-12-07 会话库编号冲突 D2）。
 * 这里**不抛**：专线是旁路，替身与真实实现都返回 `ResolvedChat | null`。
 */
export function ensureTaskConversation(ticketId: string): Promise<ResolvedChat | null> {
	return ensureOverride ? ensureOverride(ticketId) : openTaskConversation(ticketId);
}

/** 「按票号取专线会话」这一步的替身（形状与 `ensureTaskConversation` 一致）。 */
export type TaskConversationEnsurer = (ticketId: string) => Promise<ResolvedChat | null>;

let ensureOverride: TaskConversationEnsurer | null = null;

/**
 * 测试注入口（2026-12-07）：换掉「按票号取专线会话」这一步。传 `null` = 复位回真实实现。
 * 只给单测用——生产装配不要调。
 */
export function setTaskConversationEnsurerForTest(ensurer: TaskConversationEnsurer | null): void {
	ensureOverride = ensurer;
}

/**
 * 真实实现：打开或新建这张单的专线会话。
 *
 * 没配模型 / 存储打不开时返回 null，**不抛**：专线是旁路，不能把派活主链路拖下水。
 */
async function openTaskConversation(ticketId: string): Promise<ResolvedChat | null> {
	const cached = chats.get(ticketId);
	if (cached) return cached;
	const pending = creating.get(ticketId);
	if (pending) return pending;

	const task = (async (): Promise<ResolvedChat | null> => {
		try {
			if (!(await llmReady())) {
				warnOnce(ticketId, "llm_not_configured");
				return null;
			}
			const agent = await import("@lifediary/agent/agent/session.ts");
			const chat = await agent.openOrCreateChat(
				taskConversationExternalId(ticketId),
				undefined,
				"task",
			);
			// 2026-12-12 B3b 防覆盖：展示路径不得把主 Harness 执行会话换成
			// 回声提示词 + tools:[]。判定 = 进程内执行标记（host-worker 打开后登记）
			// 或票目录 session.json store:"main" / host-main 即将执行的单 task host 票；
			// 票目录读不出来时保守不覆盖。
			const skipConfigure =
				isMainExecutionSession(chat.internalId, ticketId) ||
				taskConversationShouldSkipConfigure(ticketId);
			if (!skipConfigure) {
				// 与研究回合同一套"跳过"：摘掉 lifediaryExt = 不注入记忆 / 不挂工具 / 不带人格。
				await agent.configureTaskChat(chat, renderTaskConversationPrompt(ticketId));
			}
			chats.set(ticketId, chat);
			return chat;
		} catch (error) {
			// 原始错误只进服务端日志（可能带上游地址）；这里只记一行枚举式原因。
			warnOnce(ticketId, error instanceof Error ? error.message.slice(0, 120) : "unknown");
			return null;
		} finally {
			creating.delete(ticketId);
		}
	})();
	creating.set(ticketId, task);
	return task;
}

/**
 * 专线会话的对外 id（给前端回读用）。
 *
 * 刻意**不打开 durable**：外部 id 是确定性的 `task-<ticketId>`，未建过时
 * `GET /agent/chat/:id/messages` 自然 404。这样详情接口在无模型 / 单测环境里
 * 也不会拉起 Harness（拉起来会 resume 真实任务，代价与风险都不该由一次只读详情承担）。
 */
export function getTaskConversation(ticketId: string): { conversationId: string } | null {
	return { conversationId: taskConversationExternalId(ticketId) };
}

/** 一条会话消息的只读投影（任务详情 / 兼容端点用；不落第二份账本）。 */
export interface TaskSessionMessage {
	direction: "out" | "in" | "system";
	fromKind: string;
	fromName: string;
	body: string;
	createdAt: string;
	/**
	 * 外部运行时终态合成标记（2026-12-12，纯增量）：外部 CLI / ACP 没有真实执行
	 * transcript，终态 report 由入口层合成。界面据此显示轻量注记；普通消息不带。
	 */
	synthesized?: true;
}

/**
 * 从 `task-<ticketId>` 会话回读消息（2026-12-10 任务即会话）。
 *
 * 只读；不建会话、不拉起模型。`agent.message` 是主事实，`pi.user` 是主人插话，
 * 两者按出现顺序合成一份投影。没有会话 / 读不到 → 空数组，调用方回退旧留言表。
 */
export async function readTaskMessages(
	ticketId: string,
	limit = 200,
): Promise<TaskSessionMessage[]> {
	try {
		const session = await import("@lifediary/agent/agent/session.ts");
		const chat = await session.openChat(taskConversationExternalId(ticketId));
		if (!chat) return [];
		const messages = await session.readTranscript(chat, Math.max(1, limit));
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
			if (message.role !== "user" || !message.text.trim()) continue;
			const at = new Date(message.at || Date.now()).toISOString();
			const key = message.id ? `id:${message.id}` : `user:${at}:${message.text}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({
				direction: "out",
				fromKind: "human",
				fromName: "主人",
				body: message.text,
				createdAt: at,
			});
		}
		return out.length > limit ? out.slice(out.length - limit) : out;
	} catch {
		return [];
	}
}

/**
 * 真用户条目的形状（2026-11-22 前端直派任务）。
 *
 * 为什么不用 `submit({type:"input"})`：那会触发专线的投影模型跑一轮——
 * 对“新建任务”来说就是又复用了一次宿主进程，与“执行在池”口径冲突。
 * 这里写的是主人**真实说出口**的那句话（调用点只接受已鉴权的用户输入），
 * 不是把系统消息伪装成用户发言（与派活留言时代的纪律一致，留言表 2026-12-10 已退役）。
 */
function buildUserEntry(text: string): EntryDraft {
	const at = Date.now();
	return {
		kind: "pi.user",
		model: [{ role: "user", content: text, timestamp: at }],
	};
}

/**
 * 与 `sayInChat` 同款 assistant 条目形状：带 model 才进上下文，也能被 GET messages 回读。
 *
 * 2026-12-08 双向消息 P1：`entryKind` / `data` 有值时写成应用条目（如
 * `agent.message`），`model` 仍按 assistant 文本——专线是展示投影，不喂模型。
 * 2026-12-12 B3b：`options.model:false` 时完全不带 `model`，用于主 Harness
 * 执行会话里的展示条目（不进入工人上下文）。
 */
export function buildEntry(
	text: string,
	entryKind: string = "pi.assistant",
	data?: Record<string, unknown>,
	options: { model?: boolean } = {},
): EntryDraft {
	const at = Date.now();
	const includeModel = options.model !== false;
	return {
		kind: entryKind,
		...(data ? { data: data as never } : {}),
		...(includeModel
			? {
					model: [
						{
							role: "assistant",
							content: [{ type: "text", text }],
							api: "lifediary.say",
							provider: "lifediary",
							model: "lifediary.say",
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: at,
						},
					],
				}
			: {}),
	};
}

/** 强制留痕：系统提示写成无 model 的 `agent.message`，既有 `data` 可读、又不进模型上下文。 */
function forceNoticeEntry(ticketId: string, text: string): DelegationMirrorEntry {
	const createdAt = new Date().toISOString();
	return {
		kind: "message",
		text,
		entryKind: "agent.message",
		data: {
			messageId: randomUUID(),
			threadId: ticketId,
			from: { kind: "system", id: "system", name: "系统" },
			to: { kind: "human", id: "owner", name: "主人" },
			messageKind: "notice",
			body: text,
			status: "delivered",
			createdAt,
			direction: "out",
		},
	};
}

async function writeTaskEvent(
	ticketId: string,
	entry: DelegationMirrorEntry,
	force: boolean,
): Promise<void> {
	// 2026-12-12 B3b 镜像收敛：主 Harness 执行会话 = 展示会话，进度 / 汇报不再
	// 双写；`agent.message` 保留投影但去掉 model；首条输入 / resumeText 已提交的
	// 出站请求与答复不再镜像。判定先于 ensure——纯文本镜像连会话都不必建。
	// `force` = 投递失败等「执行会话里没有对应事实」的系统提示，必须留下。
	const main = ticketRunsOnMainHarness(ticketId);
	const plan = planTaskMirrorWrite(entry, main);
	if (!plan.write && !force) return;
	// 强制留痕的文本（投递失败等）在没有 model 的 `pi.assistant` 上读不出来，
	// 改写成一条系统 `agent.message`（同样不带 model）。
	const effective =
		!plan.write && force ? forceNoticeEntry(ticketId, entry.text) : entry;
	const chat = await ensureTaskConversation(ticketId);
	if (!chat) return;
	// 还原点（批 21 §四）：压缩可能吃掉验收标准；每次写之前确认它还在。
	// 主执行会话不写基线：它是回声会话的提示词补丁，写进去只会污染工人上下文。
	if (!main) await ensureBaselineOf(chat, ticketId);
	try {
		await chat.conversation.submit(
			{
				type: "write",
				entry: buildEntry(effective.text, effective.entryKind, effective.data, {
					model: plan.includeModel,
				}),
			},
			CTX,
		);
	} catch (error) {
		// 缓存可能挂在已失效的 Harness 上：丢掉，下一次写入按自愈路径重开。
		chats.delete(ticketId);
		console.warn(
			`[task-conv] 写入失败 ticket=${short(ticketId)} kind=${entry.kind} reason=${
				error instanceof Error ? error.message.slice(0, 120) : "unknown"
			}`,
		);
	}
}

/**
 * 追加一条单的动态（进度 / 汇报 / 留言）。
 *
 * 返回 Promise 方便调用方按需等待；delegation 侧通过 `mirror` 同步调用、不等待
 * ——派活主链路不能被旁路簿记拖住。
 */
export function appendTaskEvent(
	ticketId: string,
	entry: DelegationMirrorEntry,
	options: { force?: boolean } = {},
): Promise<void> {
	const force = options.force === true;
	const previous = queues.get(ticketId) ?? Promise.resolve();
	// 前一条失败也必须接着写：用 then 的两个分支，队列永不断链。
	const next = previous.then(
		() => writeTaskEvent(ticketId, entry, force),
		() => writeTaskEvent(ticketId, entry, force),
	);
	queues.set(ticketId, next);
	const done = (): void => {
		if (queues.get(ticketId) === next) queues.delete(ticketId);
	};
	void next.then(done, done);
	return next;
}

/** delegation 的 mirror 缝：签名与 `DelegationRuntime.mirror` 对齐。 */
export function taskConversationMirror(ticketId: string, entry: DelegationMirrorEntry): void {
	void appendTaskEvent(ticketId, entry);
}

/**
 * agent 中途播报的任务专线镜像（2026-11-10 批 13 §三.2）。
 *
 * 只有当前会话**正好是一条任务专线**时才写（没有这张单 = 什么也不做）。
 * 专线本身由系统写入，不伪造用户发言；播报仍以 `pi.assistant` 条目落，与进度同形。
 */
export function mirrorTaskNotice(conversationId: number, text: string): void {
	for (const [ticketId, chat] of chats) {
		if (chat.internalId === conversationId) {
			// 主 Harness 执行会话：播报已经发生在当事人的上下文里，不再写镜像。
			if (ticketRunsOnMainHarness(ticketId)) return;
			void appendTaskEvent(ticketId, { kind: "notice", text });
			return;
		}
	}
}

/**
 * 这个内部会话是不是这张主 Harness 票的执行会话（B3b）。
 *
 * 缓存命中（`chats`）直接答；缓存空（进程重启 / 会话刚由执行端打开）时按
 * `task-<票号>` 回读主库一次。不是主 Harness 票 → false，不额外打开 Harness。
 */
export async function isMainTaskConversation(
	conversationId: number,
	ticketId: string,
): Promise<boolean> {
	if (!ticketRunsOnMainHarness(ticketId)) return false;
	if (taskTicketIdOfConversation(conversationId) === ticketId) return true;
	try {
		const session = await import("@lifediary/agent/agent/session.ts");
		const chat = await session.openChat(taskConversationExternalId(ticketId));
		return chat?.internalId === conversationId;
	} catch {
		return false;
	}
}

/**
 * 把主人真实说的一句话写进专线，**不触发投影模型**。
 *
 * 写入的是 `pi.user` 条目（与 `submit` 落出来的形状同源），只是不提交输入、
 * 不排队一轮生成。前端直派任务与任务详情回话共用这一条：线程是显示层，
 * 执行在池；宿主侧不再为这句话跑一轮助手。
 */
export async function appendTaskUserMessage(
	ticketId: string,
	text: string,
): Promise<ResolvedChat | null> {
	// 2026-12-12 B3b 用户消息去重：host-main 票的这句话会由续跑链路的 `resumeText`
	// 作为 `pi.user` 提交进同一个执行会话；这里再写一次就是两条用户消息。
	if (ticketRunsOnMainHarness(ticketId)) {
		return ensureTaskConversation(ticketId);
	}
	const chat = await ensureTaskConversation(ticketId);
	if (!chat) return null;
	// 还原点（批 21 §四）：主人回话前先确认验收标准还在（同一句话触发的一次写）。
	await ensureBaselineOf(chat, ticketId);
	try {
		await chat.conversation.submit(
			{ type: "write", entry: buildUserEntry(text) },
			CTX,
		);
		return chat;
	} catch (error) {
		chats.delete(ticketId);
		console.warn(
			`[task-conv] 回话写入失败 ticket=${short(ticketId)} reason=${
				error instanceof Error ? error.message.slice(0, 120) : "unknown"
			}`,
		);
		return null;
	}
}

/**
 * 任务详情的“回话”入口：只负责"进会话"这一半；"送到执行端"那一半仍由调用方走
 * `startDelegation` 的续跑链路——两件事由同一次 POST 驱动，语义分开，失败也能各自说明。
 *
 * 2026-11-22 起写 `pi.user` 而不是 `input`：不再触发专线投影模型的一轮生成。
 */
export async function submitTaskReply(
	ticketId: string,
	text: string,
): Promise<ResolvedChat | null> {
	return appendTaskUserMessage(ticketId, text);
}
