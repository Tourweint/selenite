/**
 * 续写与转写（continueConversation / 折叠 / 用量 / 提醒）
 *
 * 2026-11-13 从 session.ts 的 L1112–L1622 整段切出；正文原文搬运，未改一行实现。
 */

import { currentModels, readLlmConfig } from "@lifediary/llm";
import { REMINDER_TASK_NAME, reminderEnabledOf, reminderVisibilityOf, type ReminderRepeat, type ReminderVisibility } from "@lifediary/core/reminder-types";
import { reminderTask } from "../agent-scheduler-port.ts";
import { partnersStore } from "../partner-rows.ts";
import { getHarness } from "./lifecycle.ts";
import { turnSettledHandler } from "./settled.ts";
import { CTX, Chats, ResolvedChat, TOOL_OUTPUT_LIMIT, toolArgs, toolLabel } from "./shared.ts";
import { usageInWindow } from "./usage-range.ts";
import { contentText } from "@earendil-works/pi-ai";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import type { ContextView, Conversation, EntryRecord } from "@earendil-works/pi-durable";
import { configure } from "@earendil-works/pi-durable";
import { PROACTIVE_HIDDEN_MARKER, TranscriptStep, TurnUsage, parseFileManifest, type AgentMessage, type AgentParty, type TaskPlan, type TaskPlanStep, type TranscriptAuthor } from "@lifediary/shared";
import { stripScheduledRunHeader } from "@lifediary/core/scheduled-run-context";
import { createHash, randomUUID } from "node:crypto";
import {
	agentMessageOfEntry,
	isAgentMessageEntryKind,
	legacyAgentMessageOfText,
} from "../agent-message.ts";
import { isRelayEntryKind, relayDisplayText, relayFromOf } from "../partner-relay.ts";
import { externalChatIds, openChat } from "./session-open.ts";
import { chatStream } from "./session-stream.ts";
import {
	ASK_ANSWER_PREFIX,
	askUserTimeoutSecondsOfInstruction,
	stripAskUserAnswerInstruction,
	stripAskUserTimeoutInstruction,
} from "./turn-gate.ts";

/**
 * 会话是否还在（2026-11-19 批5：后台任务唤醒的目标存在性检查）。
 * 取得到 `conversation` 即算在；取不到（已删）→ false。**读失败不吞**：
 * 调用方（唤醒 flush）把异常当"未知"重排，绝不把一次性读失败误判成 target_gone。
 * 与 continueConversation 同一取会话口径，单独导出是因为恢复队列是**同步**读盘、
 * 只能在 flush 时异步复查。
 */
export async function conversationExists(conversationId: number): Promise<boolean> {
	const harness = await getHarness();
	return (await harness.conversation(conversationId as never, CTX)) !== null;
}

export async function continueConversation(conversationId: number, text: string): Promise<void> {
	try {
		const harness = await getHarness();
		const conversation = await harness.conversation(conversationId as never, CTX);
		if (!conversation) {
			console.warn(`[agent] 会话 ${conversationId} 已不存在，跳过审批后的续跑`);
			return;
		}
		// 续跑这轮的用户侧只有这一句指令；对外 id 只用于任务专线过滤（读不到就当普通会话，
		// 绝不让一次映射读取失败把续跑本身拦掉）
		const externalId =
			(await externalChatIds().catch(() => new Map<number, string>())).get(conversationId) ?? "";
		for await (const _event of chatStream({
			conversation,
			text,
			onSettled: turnSettledHandler(
				{ internalId: conversationId, externalId },
				[{ role: "user", content: text }],
			),
		})) {
			// 没有客户端读这条流：事件只为驱动主链路，丢弃即可
		}
	} catch (error) {
		console.warn(
			`[agent] 会话 ${conversationId} 审批后续跑失败: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export interface TranscriptMessage {
	role: "user" | "assistant";
	text: string;
	/** 消息时间，epoch 毫秒 */
	at: number;
	/**
	 * 可寻址 id（2026-11-08 扫尾批 4a；2026-11-17 批3a 扩到 assistant）：
	 * user 与 assistant 都给——编辑重发拿 user 的 id 指位置，`POST .../branches` 拿 assistant 的
	 * id 指定从哪条回答分叉。带 `author` 的来信仍不给（主人能看不能改）。
	 * uuid 形状、不含 durable 内部自增 id（见 {@link messageIdOf}）。
	 */
	id?: string;
	/** 用户消息带的图片（2026-11-08 扫尾批 4a）；文字仍走 `text` */
	images?: { mimeType: string; data: string }[];
	/** 用户消息带的文件（2026-11-13 附件走路径）：只有路径，没有内容 */
	files?: { path: string; name: string; mimeType?: string; bytes?: number }[];
	/** 这一轮的工作步骤（2026-11-07）；有工具调用或思考就带（2026-11-21 起裸回答轮也带一条 think） */
	steps?: TranscriptStep[];
	/** 那一轮从提问到收尾的墙钟时长（毫秒） */
	workMs?: number;
	/**
	 * 这条 assistant 消息的收尾时刻（epoch 毫秒，2026-11-17，纯增量）。
	 * `at` 是这次请求的开始；回答下方显示的是"几点答完"，按 `at + durationMs` 算。
	 */
	endedAt?: number;
	/**
	 * 非主人来源的作者（2026-11-15 作者标记方案）。
	 *
	 * 带头 = 这条不是主人说的（目前只有执事间递话）。**与 `id` 互斥**：
	 * 带 author 的消息不给可寻址 id，于是编辑重发拿不到它（主人能看不能改）。
	 */
	author?: TranscriptAuthor;
	/** Agent 间消息信封（2026-12-08 双向消息方案，纯增量）：入站 / 出站都带 */
	agent?: AgentMessage;
	/**
	 * 外部运行时终态合成标记（2026-12-12 F 第 3 档，纯增量）：条目 data 里的
	 * `synthesized:true` 原样带到消息上，界面据此注明「外部运行时 · 无真实执行会话」。
	 * 普通 pool / host 消息不带；不进 `AgentMessage` 契约。
	 */
	synthesized?: true;
}

export function messageIdOf(externalId: string, entryId: number): string {
	const hex = createHash("sha256").update(`${externalId}:${entryId}`).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const STEP_OUTPUT_LIMIT = TOOL_OUTPUT_LIMIT;

const STEP_DIFF_LIMIT = 2000;

function clampText(text: string, limit: number): string | undefined {
	const one = text.trim();
	if (!one) return undefined;
	return one.length > limit
		? `${one.slice(0, limit)}\n…（还有 ${one.length - limit} 字符）`
		: one;
}

function stepDiff(details: unknown): string | undefined {
	if (!details || typeof details !== "object") return undefined;
	const diff = (details as { diff?: unknown }).diff;
	return typeof diff === "string" ? clampText(diff, STEP_DIFF_LIMIT) : undefined;
}

/**
 * 从 `relay.message` 条目里还原作者（2026-11-15 作者标记方案 §3.2）。
 *
 * 先读结构（`entry.data`，宿主盖章那一份）；结构缺了退回正文前缀——正文前缀是
 * 给模型看的那一句，随消息本体永远在。两条口径都说不出来时才返回 undefined，
 * 此时这条来信会掉成"没有作者、也没有 id"的一句话（仍进不了编辑入口）。
 */
export function relayAuthorOf(entry: EntryRecord): TranscriptAuthor | undefined {
	const data = entry.data;
	if (data && typeof data === "object" && !Array.isArray(data)) {
		const record = data as Record<string, unknown>;
		if (record.kind === "partner" && typeof record.name === "string" && record.name) {
			return {
				kind: "partner",
				id: typeof record.id === "string" ? record.id : "",
				name: record.name,
				...(typeof record.domain === "string" && record.domain ? { domain: record.domain } : {}),
				...(typeof record.hop === "number" ? { hop: record.hop } : {}),
			};
		}
	}
	const message = entry.model?.[0];
	if (!message) return undefined;
	const from = relayFromOf(contentText(message.content as Parameters<typeof contentText>[0]));
	if (!from) return undefined;
	return {
		kind: "partner",
		// 正文里没有 id（前缀只写名字与领域）：结构缺了时作者仍是"那个人"，但不可寻址
		id: "",
		name: from.name,
		...(from.domain ? { domain: from.domain } : {}),
		hop: from.hop,
	};
}

/**
 * `AgentParty` → 老客户端认识的 `TranscriptAuthor`（2026-12-08 双向消息方案 §4）。
 *
 * 只映射 partner / chief / worker；human / system 没有对应的 author 槽位，返回 undefined。
 * 不带 `hop`：新消息的跳数语义由 `threadId` / 消息本体表达，不借用递话的旧字段。
 */
function transcriptAuthorOfAgentParty(party: AgentParty): TranscriptAuthor | undefined {
	if (party.kind !== "partner" && party.kind !== "chief" && party.kind !== "worker") {
		return undefined;
	}
	return {
		kind: party.kind,
		id: party.id,
		name: party.name,
		...(party.domain ? { domain: party.domain } : {}),
	};
}

function timestampOfIso(value: string): number {
	const at = Date.parse(value);
	return Number.isFinite(at) ? at : 0;
}

/**
 * 回合投影（对话正文与画板共用）。
 *
 * `includeHidden`（2026-11-17 画板批，**只给画板用**）：定时主动轮的触发指令默认整条
 * 不 push（会话里看不到）；画板要按回合画卡，必须知道"这一轮从哪开始"，否则隐藏轮的
 * 回答会被并进上一轮。打开后隐藏轮以 `hidden: true` + 空正文下发，`/messages` 端点
 * 永远不传，线上形状不变。
 */
/**
 * 一趟 assistant 里的思考正文（pi-ai 的块形状是 `{ type: "thinking", thinking }`）。
 *
 * 2026-11-19：历史回读一直只投影工具调用与正文，思考块在翻旧会话时整块消失——
 * 现场有、回来没有，用户会以为思考被执行过程吞了。这里补成一步 `think`，
 * 由前端渲染成和现场同一枚灰块。
 */
function thinkingText(blocks: unknown[]): string {
	const parts: string[] = [];
	for (const block of blocks) {
		const piece = block as { type?: string; thinking?: string } | undefined;
		if (!piece || piece.type !== "thinking" || typeof piece.thinking !== "string") continue;
		const text = piece.thinking.trim();
		if (text) parts.push(text);
	}
	return parts.join("\n");
}

export type FoldedTranscriptMessage = TranscriptMessage & { hidden?: boolean };

/**
 * 一份合法 `write_plan` 工具调用解析出的目标卡（2026-12-15）。
 *
 * 只从**原始 entries** 的 `pi.assistant` toolCall 读取（`steps[].args` 被截断到 1200
 * 字符，30 步计划会被截成坏 JSON）。校验与 `buildWritePlanTool` 同口径：1..30 步、
 * text 非空（超 200 截断加省略号）、status 缺省 todo；坏调用忽略并保留上一份有效。
 */
function planStepOf(raw: unknown): TaskPlanStep | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const record = raw as { text?: unknown; status?: unknown };
	const text = typeof record.text === "string" ? record.text.trim() : "";
	if (!text) return null;
	const rawStatus = record.status;
	const status: TaskPlanStep["status"] =
		rawStatus === "doing" || rawStatus === "done" ? rawStatus : "todo";
	return {
		text: text.length <= 200 ? text : `${text.slice(0, 200)}…`,
		status,
	};
}

function parseWritePlanArguments(args: unknown): TaskPlan | null {
	let value: unknown = args;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return null;
		}
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const rawSteps = (value as { steps?: unknown }).steps;
	if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 30) return null;
	const steps: TaskPlanStep[] = [];
	for (const item of rawSteps) {
		const step = planStepOf(item);
		if (!step) return null;
		steps.push(step);
	}
	return { steps };
}

/** 最新一份合法 `write_plan` 及它所在 assistant 条目的时间（epoch 毫秒）。 */
export function findLatestWritePlan(
	entries: readonly EntryRecord[],
): { plan: TaskPlan; at: number } | undefined {
	let latest: { plan: TaskPlan; at: number } | undefined;
	for (const entry of entries) {
		if (entry.kind !== "pi.assistant") continue;
		const message = entry.model?.[0];
		if (!message || message.role !== "assistant") continue;
		const at = typeof message.timestamp === "number" ? message.timestamp : 0;
		const parts = Array.isArray(message.content) ? message.content : [];
		for (const part of parts) {
			const call = part as { type?: unknown; name?: unknown; arguments?: unknown };
			if (call.type !== "toolCall" || call.name !== "write_plan") continue;
			const plan = parseWritePlanArguments(call.arguments);
			if (!plan) continue;
			if (!latest || at >= latest.at) latest = { plan, at };
		}
	}
	return latest;
}

/** 最新一份合法 `write_plan`（无 / 全坏返回 undefined）。 */
export function latestWritePlanOf(entries: readonly EntryRecord[]): TaskPlan | undefined {
	return findLatestWritePlan(entries)?.plan;
}

/**
 * ask_user 步骤里存的是校验后的问题 JSON；回读只取问题本身。
 *
 * 提问回合**不一定有 assistant 正文**（工具被 block 后本轮就收尾），所以问题平时只活在
 * 灰块的参数里；答案一落盘，那一轮的步骤又要被丢掉。这里在**读到答案时**把问题补回
 * 答案之前——只在已答复时补，悬着的提问仍由卡片显示，避免刷新后问题出现两次（2026-11-25）。
 */
function askedQuestionText(args?: string): string {
	if (!args) return "";
	try {
		const value = JSON.parse(args) as { question?: unknown };
		return typeof value.question === "string" ? value.question.trim() : "";
	} catch {
		return "";
	}
}

export function foldTranscriptEntries(
	externalId: string,
	entries: readonly EntryRecord[],
	options: { includeHidden?: boolean } = {},
): FoldedTranscriptMessage[] {
	const includeHidden = options.includeHidden === true;
	const messages: FoldedTranscriptMessage[] = [];

	/** 本轮的步骤，按 toolCallId 索引；回答落盘时整段挂上去 */
	let pending: TranscriptStep[] = [];
	const byCallId = new Map<string, { step: TranscriptStep; settled: boolean }>();
	/** 助手条目里模型侧看到的正文；entries 的类型是 Message 联合，取用前要收窄 */
	/** 本轮提问的时间（算 workMs 用）；没有 user 开头就留 undefined */
	let turnStartAt: number | undefined;
	/** 已发出、还没补成正文的提问（读到答案时插回它该在的位置） */
	let pendingQuestion: { text: string; at: number; index: number } | null = null;
	/**
	 * 本轮发出的 Agent 消息（2026-12-10）。
	 *
	 * 出站 `agent.message` 是在工具调用里写进账本的：它落在「模型这一轮的 assistant 条目」
	 * 之前，回读按条目顺序排就会把「发出去的那条消息」排到工作步骤和正文上面
	 * （用户实测顺序反了）。这些消息属于本轮的工具结果，等本轮结束（下一条 user /
	 * 入站消息 / 账本结尾）再吐出来，顺序才是：工作步骤 → 思考 → 正文 → 发出的消息。
	 */
	const deferredOutbound: TranscriptMessage[] = [];
	const flushDeferredOutbound = (): void => {
		if (deferredOutbound.length === 0) return;
		messages.push(...deferredOutbound);
		deferredOutbound.length = 0;
	};

	// 2026-12-02 编辑重发：截断标记用 `edits.omit` 把被编辑消息及其后内容切掉。
	// 模型上下文由内核按同一份 edits 过滤，回读/搜索也必须同判据，否则旧分支会"复活"。
	const omitted = new Set<number>();
	for (const entry of entries) {
		for (const edit of entry.edits ?? []) {
			if (edit.action === "omit") omitted.add(edit.target);
		}
	}
	const visible = omitted.size > 0 ? entries.filter((entry) => !omitted.has(entry.id)) : entries;

	for (const entry of visible) {
		// 2026-12-08 双向消息：`agent.message` 是主实体。入站算一轮开头（它触发一轮 run），
		// 出站只是本会话发出的一条话，不切轮。放在所有 `continue` 之前，避免被未知 kind 吞掉。
		if (isAgentMessageEntryKind(entry.kind)) {
			const parsed = agentMessageOfEntry(entry);
			if (parsed) {
				const message = entry.model?.[0];
				const at =
					typeof message?.timestamp === "number"
						? message.timestamp
						: timestampOfIso(parsed.agent.createdAt);
				// 界面永远取消息本体；模型侧正文（带「[来源] 这条来自…」信封）只给模型看，
				// 不能漏到界面上，否则展开后先看到一句系统说明。
				const text = parsed.agent.body;
				if (parsed.direction === "in") {
					// 新的一轮（来信 / 唤醒）开始：上一轮还没吐出的出站消息先归位。
					flushDeferredOutbound();
					pending = [];
					byCallId.clear();
					pendingQuestion = null;
					turnStartAt = at || undefined;
					const outgoing: TranscriptMessage = {
						role: "user",
						text,
						at,
						// 可寻址锚点（纯增量）：与发送方共享同一个 messageId，任务页脚注 / 画板可用。
						id: parsed.agent.messageId,
						agent: parsed.agent,
						...(parsed.synthesized === true ? { synthesized: true as const } : {}),
					};
					// 老客户端兼容：入站同时带 author = agent.from（新区段不认 agent 也不会崩）
					const author = transcriptAuthorOfAgentParty(parsed.agent.from);
					if (author) outgoing.author = author;
					messages.push(outgoing);
				} else {
					// 出站：本会话发出的消息，role = assistant，不带 author（不是外来人说的）。
					// 先压住，等本轮收尾再吐——见 deferredOutbound 的说明。
					deferredOutbound.push({
						role: "assistant",
						text,
						at,
						id: parsed.agent.messageId,
						agent: parsed.agent,
						...(parsed.synthesized === true ? { synthesized: true as const } : {}),
					});
				}
				continue;
			}
			// 形状不对（老库 / 手改坏）：兜底成普通条目，绝不让整条从历史消失。
			const fallback = entry.model?.[0];
			if (fallback && (fallback.role === "user" || fallback.role === "assistant")) {
				const text = contentText(fallback.content).trim();
				if (text) {
					const at = typeof fallback.timestamp === "number" ? fallback.timestamp : 0;
					messages.push({ role: fallback.role, text, at });
				}
			}
			continue;
		}

		// 2026-11-15：递话条目同样是一轮的开头（它触发一轮 run），只是作者不是主人。
		// 不认它的话，`relay.message` 会落进下面所有分支的 continue 里——整条从历史消失。
		const isRelay = isRelayEntryKind(entry.kind);
		if (entry.kind === "pi.user" || isRelay) {
			// 新一轮：上一轮还没吐出的出站消息先归位（它在正文/步骤之后）。
			flushDeferredOutbound();
			// 新一轮：上一轮没等到回答的步骤没有挂靠点，直接丢掉（见函数头注释）
			pending = [];
			byCallId.clear();
			const message = entry.model?.[0];
			if (!message) continue;
			// 2026-11-13 附件走路径：文件清单写在正文第一行，回读时折成 files 并从 text 剥掉
			const raw = contentText(message.content);
			// 2026-11-17 定时主动轮：带专用标记的触发指令对用户隐藏。只藏这条"用户消息"，
			// 模型回复照常显示；刻意不在上面 continue（那会连带丢掉回答的步骤与 workMs）。
			// 标记独立成行即可（runPartnerTurn 会在它前面拼 autonomous 头，故不能只认行首）。
			const hidden = raw.split("\n").some((line) => line.trim() === PROACTIVE_HIDDEN_MARKER);
			const manifest = parseFileManifest(raw);
			// 2026-11-15：来信展示时剥掉模型侧那三段说明（抬头已写清谁发来的）；存储与模型上下文不动
			// 2026-11-17：定时轮（例行/可见主动轮）的技术头也是给模型看的，回读时剥掉，
			// 只留用户写的那段指令；隐藏触发整条不 push（见下）。
			// 2026-12-02：提问超时的续跑指令折成一行说明（不是用户发言，按 assistant 落），
			// 与答复续跑外壳在同一位置处理。
			const stripped = isRelay
				? ""
				: stripAskUserAnswerInstruction(stripScheduledRunHeader(manifest.text.trim()));
			const timeoutSeconds = isRelay ? null : askUserTimeoutSecondsOfInstruction(stripped);
			const text = isRelay
				? relayDisplayText(manifest.text)
				: stripAskUserTimeoutInstruction(stripped);
			const at = typeof message.timestamp === "number" ? message.timestamp : 0;
			// 读到答复 / 超时续跑时才把问题补回它之前（按发出时机插回原位）；悬着的提问不补，卡片会显示。
			if (pendingQuestion) {
				if (!isRelay && (raw.startsWith(ASK_ANSWER_PREFIX) || timeoutSeconds !== null)) {
					messages.splice(Math.min(pendingQuestion.index, messages.length), 0, {
						role: "assistant",
						text: pendingQuestion.text,
						at: pendingQuestion.at,
					});
				}
				pendingQuestion = null;
			}
			// 2026-11-08 4a：纯图消息没有文本，也要下发（老逻辑会把它整条丢掉）
			const parts = Array.isArray(message.content) ? message.content : [];
			const images = parts
				.filter(
					(part): part is { type: "image"; mimeType: string; data: string } =>
						part.type === "image",
				)
				.map((part) => ({ mimeType: part.mimeType, data: part.data }));
			if (!text && images.length === 0 && manifest.files.length === 0) continue;
			turnStartAt = at || undefined;
			const outgoing: TranscriptMessage = {
				// 超时续跑是我们自己提交的系统说明，不伪装成主人发言。
				role: timeoutSeconds !== null ? "assistant" : "user",
				text,
				at,
			};
			if (isRelay) {
				// 作者进结构；**不给 id** → 前端拿不到可编辑的锚点（服务端 `truncateForEdit` 也只认 pi.user）
				const author = relayAuthorOf(entry);
				if (author) outgoing.author = author;
			} else if (timeoutSeconds === null) {
				outgoing.id = messageIdOf(externalId, Number(entry.id));
			}
			if (images.length > 0) outgoing.images = images;
			if (manifest.files.length > 0) outgoing.files = manifest.files;
			// 隐藏的触发指令不进消息列表；turnStartAt 已记，回答仍挂步骤/workMs。
			// 画板（includeHidden）要把这一轮保留成"无正文的起点"，否则回答会并进上一轮。
			if (!hidden) messages.push(outgoing);
			else if (includeHidden) messages.push({ ...outgoing, text: "", hidden: true });
			continue;
		}

		if (entry.kind === "pi.tool-result") {
			const message = entry.model?.[0];
			if (!message || message.role !== "toolResult") continue;
			const slot = byCallId.get(message.toolCallId);
			if (!slot) continue;
			const { step } = slot;
			step.ok = !message.isError;
			const output = clampText(contentText(message.content), STEP_OUTPUT_LIMIT);
			if (output) step.output = output;
			const diff = stepDiff((message as { details?: unknown }).details);
			if (diff) step.diff = diff;
			if (typeof message.durationMs === "number") step.ms = Math.round(message.durationMs);
			slot.settled = true;
			continue;
		}

		if (entry.kind !== "pi.assistant") continue;
		const message = entry.model?.[0];
		if (!message || message.role !== "assistant") continue;
		const at = typeof message.timestamp === "number" ? message.timestamp : 0;
		// assistant 的 timestamp 是"请求开始"，收尾时刻要再加 durationMs（pi-ai 的口径）；
		// 没有 durationMs 的旧记录退回 timestamp，宁可少算也不编一个数出来。
		const endedAt =
			at + (typeof message.durationMs === "number" ? Math.max(0, Math.round(message.durationMs)) : 0);

		// 带工具调用的中间回合：收步骤；正文不为空就作为一步「说」下发（批 32）。
		// 模型动手前常先说话（"我先看看这个文件…"），以前直接丢掉，历史回读
		// 就看不到这段——现场有、翻历史没有，会让人怀疑记录被裁过。
		const parts = Array.isArray(message.content) ? message.content : [];
		const calls = parts.filter((item) => item.type === "toolCall");
		// 思考在动手之前：先落成一步「think」，回读时它排在工具块最前面。
		const thinkText = thinkingText(parts);
		if (thinkText) {
			const think: TranscriptStep = { name: "think", ok: true };
			const clipped = clampText(thinkText, STEP_OUTPUT_LIMIT);
			if (clipped) think.output = clipped;
			pending.push(think);
		} else if (!pending.some((step) => step.name === "think")) {
			// 没吐思考正文的轮也留一步「思考」（2026-11-21 用户口径「思考过程也要显示出来」）：
			// 现场的转圈占位不再撤掉（composer-send 同批翻掉 2026-11-20 的空块清理），
			// 历史必须留给同一枚，否则重读一次现场就被擦掉。不写 output、不编 ms——
			// 没留下的正文在详情里如实说「这段没留下正文」。整轮只补一条（后面再有没有
			// 思考的轮不再重复），别把多轮工具的步数吹起来。
			pending.push({ name: "think", ok: true });
		}
		if (calls.length > 0) {
			const spoken = contentText(
				parts.filter((item) => item.type !== "toolCall"),
			).trim();
			if (spoken) {
				const say: TranscriptStep = { name: "say", ok: true, format: "md" };
				const text = clampText(spoken, STEP_OUTPUT_LIMIT);
				if (text) say.output = text;
				pending.push(say);
			}
			for (const call of calls) {
				const step: TranscriptStep = { name: call.name, ok: true };
				const label = toolLabel(call.arguments);
				if (label) step.label = label;
				const args = toolArgs(call.arguments).args;
				if (args) step.args = args;
				pending.push(step);
				byCallId.set(call.id, { step, settled: false });
				// ask_user 的问题会随本轮步骤一起被后一条 user 消息清掉：先记下来，
				// 读到答复时再插回原位（悬着的提问不补——卡片已经在显示它）。
				if (call.name === "ask_user" && args) {
					const question = askedQuestionText(args);
					if (question) pendingQuestion = { text: question, at, index: messages.length };
				}
			}
			continue;
		}

		const text = contentText(message.content).trim();
		if (!text) continue;
		const outgoing: TranscriptMessage = { role: "assistant", text, at };
		// 2026-12-08 旧前缀只读适配（方案 §5 / §11）：不写库、不改 role / author，
		// 只在命中已知前缀时补一个 `legacy: true` 的 agent 信封，让新界面按消息画。
		const legacy = legacyAgentMessageOfText(text, at);
		if (legacy) outgoing.agent = legacy;
		// 批3a：assistant 也带可寻址 id（分支端点靠它定位分叉点）；relay 来信才互斥不给。
		outgoing.id = messageIdOf(externalId, Number(entry.id));
		// 收尾时刻（2026-11-17，纯增量）：`at` 是这次请求的开始，回答下方要显示的是
		// "几点答完"。与 workMs 同源（at + durationMs），读不到 durationMs 的旧记录退回 at。
		if (endedAt > 0) outgoing.endedAt = endedAt;
		if (pending.length > 0) {
			// 没配到结果的（中断 / 崩在工具里）在这里定案：ok=false，避免历史把它画成成功。
			// 判据是 settled 而不是"有没有输出"——成功的 `read` 也可能一字不吐。
			for (const slot of byCallId.values()) {
				if (!slot.settled) slot.step.ok = false;
			}
			outgoing.steps = pending;
			if (turnStartAt !== undefined && endedAt > turnStartAt) outgoing.workMs = endedAt - turnStartAt;
		}
		messages.push(outgoing);
		pending = [];
		byCallId.clear();
	}

	// 收尾兜底：一轮因为撞工具回合上限 / 被停 / 崩在工具里而没能产出正文时，
	// 上面那条"挂在回答上"的路就没有挂靠点，整轮步骤会凭空消失——
	// 而这恰恰是最需要看过程的一轮。这里给它们一条只有步骤、正文为空的 assistant，
	// 客户端照常渲染工作过程块（正文是空的，自然不显示字）。
	if (pending.length > 0) {
		for (const slot of byCallId.values()) {
			if (!slot.settled) slot.step.ok = false;
		}
		const lastAt =
			typeof entries.at(-1)?.model?.[0]?.timestamp === "number"
				? (entries.at(-1)?.model?.[0]?.timestamp as number)
				: 0;
		const outgoing: TranscriptMessage = { role: "assistant", text: "", at: lastAt, steps: pending };
		// 同样给可寻址 id（客户端不用，但分支端点要能指到它；正文为空时会被拒绝分叉）。
		const lastEntryId = entries.at(-1)?.id;
		if (lastEntryId !== undefined) outgoing.id = messageIdOf(externalId, Number(lastEntryId));
		// 只有步骤、没有正文的收尾轮：没有 durationMs 可加，收尾时刻就是最后一条的时间。
		if (lastAt > 0) outgoing.endedAt = lastAt;
		if (turnStartAt !== undefined && lastAt > turnStartAt) outgoing.workMs = lastAt - turnStartAt;
		messages.push(outgoing);
	}

	// 账本最后一条是出站消息（没等到下一轮 / 没有正文收尾）：也要吐出来，不能丢。
	flushDeferredOutbound();

	return collapseSettlementReports(messages);
}

/**
 * 旧数据兼容（2026-12-11）：2026-12-11 之前，工人 `reply(report)` 之后 settle 还会
 * 再写一条「✓ n/m 过…」的系统汇报，会话里同一事实显示成两条。新路径已经改成
 * 复用工人那条、不再写第二条；这里只折叠历史投影：
 * 相邻两条同线程的工人 report，后一条是验收行且相隔不超过 2 分钟 → 只留前一条
 * （工人原话）。**不改存储、不改模型上下文**，只影响回读 / 分页的展示。
 */
export function collapseSettlementReports(messages: FoldedTranscriptMessage[]): FoldedTranscriptMessage[] {
	if (messages.length < 2) return messages;
	const out: FoldedTranscriptMessage[] = [];
	for (const message of messages) {
		const prev = out.at(-1);
		if (prev && isSettlementFollowUp(prev, message)) continue;
		out.push(message);
	}
	return out;
}

/** 后一条是不是 settle 自动补的验收汇报（历史数据没有标记，只能按形状 + 时间认）。 */
function isSettlementFollowUp(prev: FoldedTranscriptMessage, next: FoldedTranscriptMessage): boolean {
	const a = prev.agent;
	const b = next.agent;
	if (!a || !b) return false;
	if (a.from?.kind !== "worker" || b.from?.kind !== "worker") return false;
	if (a.messageKind !== "report" || b.messageKind !== "report") return false;
	if (!a.threadId || a.threadId !== b.threadId) return false;
	const gap = Math.abs((next.at || 0) - (prev.at || 0));
	if (!(gap >= 0 && gap <= 120_000)) return false;
	const text = String(next.text || "").trimStart();
	// report.ts 的验收行：`✓ n/m 过。…` / `✗ n/m 过。卡在 …` / `✗ 卡在 …`。
	return /^[✓✗]\s*\d+\/\d+\s*过[。.]/u.test(text) || /^✗\s*卡在/u.test(text);
}

export async function readTranscript(
	chat: ResolvedChat,
	limit = 50,
): Promise<TranscriptMessage[]> {
	const view = await chat.conversation.context(CTX);
	const messages = foldTranscriptEntries(chat.externalId, view.entries);
	return limit > 0 ? messages.slice(-limit) : messages;
}

async function answerText(conversation: Conversation): Promise<string> {
	const view = await conversation.context(CTX);
	for (let index = view.entries.length - 1; index >= 0; index -= 1) {
		const entry = view.entries[index];
		if (!entry || entry.kind !== "pi.assistant") continue;
		const message = entry.model?.[0];
		if (message) return contentText(message.content);
	}
	return "";
}

/** 上下文构成标签（2026-11-14，对齐 ZCode「上下文来源」）：前端按 chars 占比画条。 */
export type ContextSource =
	| "messages"
	| "system_prompt"
	| "skills"
	| "tool_prompt"
	| "tool_calls"
	| "tool_results";

export interface ContextBreakdownItem {
	readonly source: ContextSource;
	readonly chars: number;
}

function textCharsOf(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const typed = part as { type?: string; text?: unknown };
		// thinking 不进上下文、image 不计字符：和 ZCode 一样只按「发送出去的字符」分摊
		if (typed.type === "text" && typeof typed.text === "string") total += typed.text.length;
	}
	return total;
}

/**
 * 按上下文实文估算构成比例。
 *
 * 口径与 ZCode 一致：**按字符数**分摊，不拿 token 数硬凑——used 只用于顶部
 * 「已用 / 总量」，构成条回答的是「这一窗里什么东西在占地方」。
 * 技能段由 harness 以 section 名 `skills` 注入，单独拎出来；工具定义取 toolsAdded，
 * 工具调用取 assistant 的 toolCall 参数，工具结果取 toolResult 正文。
 */
export function contextBreakdownOf(view: ContextView): ContextBreakdownItem[] {
	const totals = new Map<ContextSource, number>();
	const add = (source: ContextSource, chars: number) => {
		if (!Number.isFinite(chars) || chars <= 0) return;
		totals.set(source, (totals.get(source) ?? 0) + chars);
	};
	for (const message of view.messages) {
		if (message.role === "system") {
			const system = message as SystemMessage;
			add("system_prompt", textCharsOf(system.content));
			for (const [name, body] of Object.entries(system.sections ?? {})) {
				if (!body) continue;
				add(/skill/i.test(name) ? "skills" : "system_prompt", body.length);
			}
			for (const tool of system.toolsAdded ?? []) {
				// 工具定义在请求里是 JSON schema，大小按序列化后的字符算，贴近实际占用
				try {
					add("tool_prompt", JSON.stringify(tool).length);
				} catch {
					// 序列化不了就不计，不让一块坏定义把整张卡算成空
				}
			}
			continue;
		}
		if (message.role === "user") {
			add("messages", textCharsOf(message.content));
			continue;
		}
		if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type === "text") {
					add("messages", textCharsOf([part]));
				} else if (part.type === "toolCall") {
					let args = 0;
					try {
						args = JSON.stringify(part.arguments ?? {}).length;
					} catch {
						args = 0;
					}
					add("tool_calls", part.name.length + args);
				}
			}
			continue;
		}
		if (message.role === "toolResult") {
			add("tool_results", textCharsOf(message.content));
		}
	}
	return [...totals.entries()]
		.map(([source, chars]) => ({ source, chars }))
		.sort((a, b) => b.chars - a.chars);
}

/** 本地读数多带一个缓存写入：上下文用量要把它算进完整 prompt，但 SSE 契约里的 TurnUsage 不变。 */
type LocalTurnUsage = TurnUsage & { cacheWrite: number };

function lastTurnUsageOf(view: ContextView): LocalTurnUsage | null {
	for (let index = view.entries.length - 1; index >= 0; index -= 1) {
		const entry = view.entries[index];
		if (!entry || entry.kind !== "pi.assistant") continue;
		const message = entry.model?.[0] as
			| { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } }
			| undefined;
		const usage = message?.usage;
		if (!usage) continue;
		// 播报条目（`lifediary.say`：派活上报 / 执事问候 / 任务专线回写）也写成
		// `pi.assistant`，usage 全 0，但它不是一次模型请求。当成"最后一次用量"
		// 会让上下文环在每条上报落地后退回 0 并整块消失（2026-11-24 用户报的
		// "时有时无"）；继续往前找最近一次真实测量。
		if ((usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) <= 0) continue;
		return {
			input: usage.input ?? 0,
			output: usage.output ?? 0,
			cacheRead: usage.cacheRead ?? 0,
			cacheWrite: usage.cacheWrite ?? 0,
		};
	}
	return null;
}

async function readLastTurnUsage(conversation: Conversation): Promise<TurnUsage | null> {
	try {
		return lastTurnUsageOf(await conversation.context(CTX));
	} catch {
		// 读不到就算了：用量是锦上添花，不该让它影响对话
	}
	return null;
}

async function logTurnUsage(conversation: Conversation, internalId: number): Promise<void> {
	const usage = await readLastTurnUsage(conversation);
	if (usage) {
		console.log(
			`[usage] 会话 ${internalId} input=${usage.input} cacheRead=${usage.cacheRead} output=${usage.output}`,
		);
	}
}

export async function contextUsageOf(
	conversation: Conversation,
	// 设置 → 上下文会先读同一份 view（要取 system/tools 原文），传进来复用，
	// 避免头和身子两次读之间刚好落一条新消息。其它调用方不传，行为不变。
	view?: ContextView | null,
): Promise<{ used: number | null; window: number | null; breakdown: ContextBreakdownItem[] }> {
	// 一次读上下文视图：用量取最后一条 assistant 的 usage，构成按同一份实文分摊，
	// 避免两次读之间刚好落一条新消息、头和身子对不上。
	const currentView = view ?? (await conversation.context(CTX).catch(() => null));
	const usage = currentView ? lastTurnUsageOf(currentView) : null;
	// 上下文已用 = 完整 prompt token。pi-ai 的 input 是「未命中缓存」的部分：
	// OpenAI 系 = prompt_tokens - cached - write；Anthropic 的 input_tokens 也不含 cache。
	// 只取 input 会在命中缓存时严重低报，全命中时甚至变成 0（ring 直接消失）。
	const used = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
	const windowOf = (provider: string | undefined, modelId: string | undefined): number | null => {
		if (!provider || !modelId) return null;
		try {
			// 会话里存的是派生模型引用（`#think-*` / `#t…`），窗口按基座模型查
			const model = currentModels().getModel(provider, modelId.split("#")[0]);
			const value = (model as { contextWindow?: number } | undefined)?.contextWindow;
			return typeof value === "number" && value > 0 ? value : null;
		} catch {
			return null;
		}
	};
	const config = readLlmConfig();
	const agent = await conversation.agent(CTX).catch(() => null);
	// 先按会话自己的模型取；会话模型被删 / 还没 configure（例如旧会话停在已移除的
	// 供应商上）才回退全局默认——绝不因为查不到会话模型就把整块徽标藏掉。
	const window =
		windowOf(agent?.model?.provider, agent?.model?.modelId) ??
		windowOf(config?.model.provider, config?.model.modelId);
	const breakdown = currentView ? contextBreakdownOf(currentView) : [];
	// 还没有真实测量（新会话 / 上游没回 usage）也把窗口带上：前端据此画一个空环，
	// 而不是整块消失（2026-11-24 用户口径：上下文环每次固定显示）。
	if (!usage || used <= 0) return { used: null, window, breakdown };
	return { used, window, breakdown };
}

export interface UsageSummary {
	models: {
		model: string;
		inputTokens: number;
		outputTokens: number;
		/** 缓存命中 token（2026-10-31 方案 §7 验收指标用） */
		cacheReadTokens: number;
		/** 缓存写入 token */
		cacheWriteTokens: number;
		totalTokens: number;
	}[];
	/** 统计区间：`all` = 全部累计；`7d` / `30d` = 近 N 个自然日（2026-11-15 新增） */
	range: "all" | "7d" | "30d";
	/** 区间起点（本地 00:00，epoch ms）；`all` 不带 */
	since?: number;
	/** 区间内有消耗的自然日数；`all` 不带 */
	activeDays?: number;
}

/**
 * 用量汇总（2026-11-15 扩区间）。
 *
 * - 不带参数 = 原行为：durable 的 `pi.usage` 按会话相加，全部累计。
 * - `days: 7 | 30` = 近 N 个自然日：`pi.usage` 没有逐日流水，改从每条 assistant entry
 *   自带的 `timestamp` + `usage` 还原（见 `usage-range.ts` 的口径说明）。
 */
export async function usageSummary(options: { days?: number } = {}): Promise<UsageSummary> {
	const days = options.days;
	if (typeof days === "number" && Number.isFinite(days) && days > 0) {
		const window = await usageInWindow(days);
		return {
			range: days === 7 ? "7d" : "30d",
			since: window.since,
			activeDays: window.activeDays,
			models: window.models.map((row) => ({
				model: row.model,
				inputTokens: row.input,
				outputTokens: row.output,
				cacheReadTokens: row.cacheRead,
				cacheWriteTokens: row.cacheWrite,
				totalTokens: row.total,
			})),
		};
	}
	const harness = await getHarness();
	const state = await harness.usage(CTX);
	return {
		range: "all",
		models: Object.entries(state.models).map(([model, usage]) => ({
			model,
			inputTokens: usage.input ?? 0,
			outputTokens: usage.output ?? 0,
			cacheReadTokens: usage.cacheRead ?? 0,
			cacheWriteTokens: usage.cacheWrite ?? 0,
			totalTokens: usage.totalTokens ?? 0,
		})),
	};
}

export interface ReminderSummary {
	id: number;
	/** 稳定提醒 id（每日续排沿用；列表按它归组） */
	reminderId: string;
	status: "pending" | "running" | "waiting" | "sleeping" | "completing" | "terminal";
	text: string;
	at: number;
	/** 频率（2026-11-14）：none = 一次性；daily = 每天；weekly = 每周几；monthly = 每月几号 */
	repeat: ReminderRepeat;
	/** 每周重复的日子（0 = 周日 … 6 = 周六） */
	weekdays?: number[];
	/** 每月重复的日子（1–31） */
	dayOfMonth?: number;
	/** 区间结束（含当天）；仅 daily 区间用 */
	until?: number;
	/** 目标执事（2026-11-12）；null = 建在普通会话里 */
	partnerId: string | null;
	/** 对外会话 id（客户端存的是这个） */
	conversationId: string;
	/** 2026-11-17 定时任务重做：暂停标记；缺省 true（旧任务没有这个字段）。 */
	enabled: boolean;
	/** 2026-11-17：触发指令可见性；缺省 hidden（旧行为）。 */
	visibility: ReminderVisibility;
}

/**
 * 提醒的签名 / 目标执事（2026-12-07 A+C）。
 * 新任务创建时已写入 partnerId；旧任务没有该字段——读时按建任务会话兜底解析，
 * 解析不到返回 null（前端显示总管，与执行侧 resolvePartnerId 的兜底一致）。
 */
export function reminderPartnerIdOf(
	partnerId: string | null | undefined,
	conversationId: number,
): string | null {
	if (partnerId) return partnerId;
	try {
		return partnersStore().partnerIdOfSession(conversationId) ?? null;
	} catch {
		return null;
	}
}

export async function listReminders(): Promise<ReminderSummary[]> {
	const harness = await getHarness();
	const [inspection, chats] = await Promise.all([harness.inspect(CTX), harness.snapshot(Chats, CTX)]);
	const externalByInternal = new Map<number, string>();
	for (const [externalId, internalId] of Object.entries(chats?.byExternal ?? {})) {
		externalByInternal.set(Number(internalId), externalId);
	}
	type Row = {
		id: number;
		input: {
			text: string;
			at: number;
			repeat?: ReminderRepeat;
			weekdays?: number[];
			dayOfMonth?: number;
			until?: number;
			reminderId?: string;
			partnerId?: string | null;
			enabled?: boolean;
			visibility?: ReminderVisibility;
		};
		conversationId: number;
		live: boolean;
		until?: number;
	};
	const groups = new Map<string, Row[]>();
	for (const task of inspection.tasks) {
		if (task.record.kind !== REMINDER_TASK_NAME) continue;
		const record = task.record as unknown as {
			id: number;
			input: {
				text: string;
				at: number;
				repeat?: ReminderRepeat;
				weekdays?: number[];
				dayOfMonth?: number;
				until?: number;
				reminderId?: string;
				partnerId?: string | null;
				enabled?: boolean;
				visibility?: ReminderVisibility;
			};
			conversationId: number;
		};
		const live = task.state.kind !== "blocked";
		const row: Row = {
			id: record.id,
			input: record.input,
			conversationId: record.conversationId,
			live,
			...(task.state.kind === "sleeping" ? { until: task.state.until } : {}),
		};
		const key = record.input.reminderId ?? `legacy-${record.id}`;
		const bucket = groups.get(key);
		if (bucket) bucket.push(row);
		else groups.set(key, [row]);
	}

	const result: ReminderSummary[] = [];
	for (const [reminderId, rows] of groups) {
		const live = rows
			.filter((row) => row.live)
			.sort((a, b) => a.input.at - b.input.at)[0];
		const chosen = live ?? rows.sort((a, b) => b.input.at - a.input.at)[0];
		if (!chosen) continue;
		const repeat = chosen.input.repeat ?? "none";
		result.push({
			id: chosen.id,
			reminderId,
			status: chosen.live ? (chosen.until === undefined ? "pending" : "sleeping") : "terminal",
			text: chosen.input.text,
			at: chosen.input.at,
			repeat,
			...(repeat === "weekly" ? { weekdays: chosen.input.weekdays ?? [] } : {}),
			...(repeat === "monthly"
				? { dayOfMonth: chosen.input.dayOfMonth ?? new Date(chosen.input.at).getDate() }
				: {}),
			...(chosen.input.until !== undefined ? { until: chosen.input.until } : {}),
			partnerId: reminderPartnerIdOf(chosen.input.partnerId, chosen.conversationId),
			conversationId:
				externalByInternal.get(chosen.conversationId) ?? `#${chosen.conversationId}`,
			enabled: reminderEnabledOf(chosen.input.enabled),
			visibility: reminderVisibilityOf(chosen.input.visibility),
		});
	}
	return result.sort((a, b) => a.at - b.at);
}

/** 内部用：按 durable 任务 id 取一条提醒的完整输入（内部自增 id 不对外）。 */
export interface ReminderTaskDetail {
	id: number;
	reminderId: string;
	/** 内部会话 id；仅供服务端解析目标执事，不经 HTTP 下发 */
	conversationId: number;
	text: string;
	at: number;
	repeat: ReminderRepeat;
	weekdays?: number[];
	dayOfMonth?: number;
	until?: number;
	partnerId: string | null;
	enabled: boolean;
	visibility: ReminderVisibility;
	live: boolean;
}

export async function reminderTaskById(taskId: number): Promise<ReminderTaskDetail | null> {
	const harness = await getHarness();
	const inspection = await harness.inspect(CTX);
	for (const task of inspection.tasks) {
		if (task.record.kind !== REMINDER_TASK_NAME) continue;
		const record = task.record as unknown as {
			id: number;
			input: {
				text: string;
				at: number;
				repeat?: ReminderRepeat;
				weekdays?: number[];
				dayOfMonth?: number;
				until?: number;
				reminderId?: string;
				partnerId?: string | null;
				enabled?: boolean;
				visibility?: ReminderVisibility;
			};
			conversationId: number;
		};
		if (Number(record.id) !== taskId) continue;
		const repeat = record.input.repeat ?? "none";
		return {
			id: Number(record.id),
			reminderId: record.input.reminderId ?? `legacy-${record.id}`,
			conversationId: record.conversationId,
			text: record.input.text,
			at: record.input.at,
			repeat,
			...(repeat === "weekly" ? { weekdays: record.input.weekdays ?? [] } : {}),
			...(repeat === "monthly"
				? { dayOfMonth: record.input.dayOfMonth ?? new Date(record.input.at).getDate() }
				: {}),
			...(record.input.until !== undefined ? { until: record.input.until } : {}),
			partnerId: record.input.partnerId ?? null,
			enabled: reminderEnabledOf(record.input.enabled),
			visibility: reminderVisibilityOf(record.input.visibility),
			live: task.state.kind !== "blocked",
		};
	}
	return null;
}

export async function addReminder(
	chat: ResolvedChat,
	input: {
		text: string;
		at: number;
		repeat?: ReminderRepeat;
		weekdays?: number[];
		dayOfMonth?: number;
		until?: number;
		partnerId?: string | null;
		reminderId?: string;
		enabled?: boolean;
		visibility?: ReminderVisibility;
	},
): Promise<number> {
	const reminderId = input.reminderId ?? randomUUID();
	const id = await chat.conversation.commit(
		(tx) =>
			tx.createTask(
				reminderTask(),
				{ ...input, reminderId },
				{ ownership: { kind: "conversation" } },
			),
		CTX,
	);
	return Number(id);
}

export async function cancelReminder(taskId: number): Promise<boolean> {
	const reminders = await listReminders();
	if (!reminders.some((reminder) => reminder.id === taskId && reminder.status !== "terminal")) {
		return false;
	}
	const harness = await getHarness();
	await harness.abortTask(taskId as never, CTX);
	return true;
}

/**
 * 改时间 / 改内容（2026-11-14，2026-11-17 扩 text/enabled/visibility）：
 * 取消原任务，用同一个 `reminderId` 重排一条。
 *
 * 为什么不原地改任务：durable 的睡眠状态是提交过的，直接改输入需要内核级支持；
 * 重排一条同 id 的任务更稳，而且列表按 `reminderId` 归组，不会多出一行"已结束"。
 * 没传的字段沿用原任务（执事固定；内容/暂停/可见性可改）。
 */
export async function rescheduleReminder(
	taskId: number,
	input: {
		at: number;
		repeat?: ReminderRepeat;
		weekdays?: number[];
		dayOfMonth?: number;
		until?: number;
		text?: string;
		enabled?: boolean;
		visibility?: ReminderVisibility;
	},
): Promise<number | null> {
	const reminders = await listReminders();
	const origin = reminders.find((reminder) => reminder.id === taskId && reminder.status !== "terminal");
	if (!origin) return null;
	const chat = await openChat(origin.conversationId);
	if (!chat) return null;
	const harness = await getHarness();
	await harness.abortTask(taskId as never, CTX);
	return addReminder(chat, {
		text: input.text?.trim() || origin.text,
		at: input.at,
		repeat: input.repeat ?? "none",
		weekdays: input.weekdays,
		dayOfMonth: input.dayOfMonth,
		until: input.until,
		partnerId: origin.partnerId,
		reminderId: origin.reminderId,
		enabled: input.enabled ?? origin.enabled,
		visibility: input.visibility ?? origin.visibility,
	});
}

export { STEP_DIFF_LIMIT, STEP_OUTPUT_LIMIT, answerText, clampText, logTurnUsage, readLastTurnUsage, stepDiff };
