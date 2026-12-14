/**
 * Agent 间消息（2026-12-08 双向消息方案）P0 纯函数层。
 *
 * 三件事：
 * 1. `agent.message` 应用条目的生成 / 回读（形状不对返回 null，老库老数据的安全网）；
 * 2. 旧文本前缀的一次性只读适配（`【任务 …】` / `【汇报】` / `【留言】`）；
 * 3. 对外导出的条目 kind 常量与判型。
 *
 * 本文件不碰 durable、不写库、不起进程：只做「消息 ↔ 条目 data」的形状转换。
 */

import { createHash } from "node:crypto";
import { AgentMessageSchema, type AgentMessage } from "@lifediary/shared";

/**
 * 消息条目的 kind。不以 `pi.` 开头——与 `relay.message` 同机制（durable 应用条目），
 * 模型侧正文另存在 `entry.model`，作者/方向进 `entry.data`。
 */
export const AGENT_MESSAGE_ENTRY_KIND = "agent.message";

export function isAgentMessageEntryKind(kind: string): boolean {
	return kind === AGENT_MESSAGE_ENTRY_KIND;
}

/**
 * 条目 data 的形状：消息本体 + 相对本 transcript 的方向投影。
 *
 * `synthesized`（2026-12-12 F 第 3 档）是纯增量标记：外部 CLI / ACP 没有真实
 * 执行 transcript 时，终态 report 由入口层合成。它只存在于条目 data，不进
 * `AgentMessageSchema`（消息契约不新增必填字段）。
 */
export type AgentMessageEntryData = AgentMessage & {
	direction: "in" | "out";
	synthesized?: true;
};

/**
 * 生成 `agent.message` 条目的 `{kind,data}` 草稿。
 *
 * 只生成形状，不提交 durable——写入落点（发送方 / 接收方 / 任务专线）由 P1 决定。
 * `direction` 相对所在 transcript：发送方是 `out`，接收方是 `in`。
 * `options.synthesized` 只给外部运行时终态合成用。
 */
export function agentMessageEntryOf(
	message: AgentMessage,
	direction: "in" | "out",
	options: { synthesized?: boolean } = {},
): { kind: string; data: Record<string, unknown> } {
	const data: AgentMessageEntryData = {
		...message,
		direction,
		...(options.synthesized === true ? { synthesized: true as const } : {}),
	};
	return { kind: AGENT_MESSAGE_ENTRY_KIND, data: { ...data } };
}

/**
 * 从条目里还原消息。
 *
 * **形状不对返回 null，不抛**：老库可能没有这条 kind，或 data 被裁 / 手改坏；
 * 回读层拿到 null 就走普通条目路径，不让一条坏数据把整段历史打断。
 */
export function agentMessageOfEntry(entry: {
	kind?: string;
	data?: unknown;
}): { agent: AgentMessage; direction: "in" | "out"; synthesized?: true } | null {
	if (!entry.kind || !isAgentMessageEntryKind(entry.kind)) return null;
	const data = entry.data;
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	const record = data as Record<string, unknown>;
	const direction = record.direction;
	if (direction !== "in" && direction !== "out") return null;
	const parsed = AgentMessageSchema.safeParse(record);
	if (!parsed.success) return null;
	return {
		agent: parsed.data,
		direction,
		...(record.synthesized === true ? { synthesized: true as const } : {}),
	};
}

/** 确定性哈希截成 uuid 形状（8-4-4-4-12）；同一段旧文本每次回读同一个 id。 */
function uuidShapeOfHash(hex: string): string {
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** 没有工单号的旧前缀（`【汇报】` / `【留言】`）用一个确定性的伪线程号挂靠。 */
function legacyThreadIdOf(text: string, at: number): string {
	const hex = createHash("sha1").update(`${at}:${text}`).digest("hex");
	return `legacy-${hex.slice(0, 12)}`;
}

function legacyMessageIdOf(threadId: string, at: number, text: string): string {
	const hex = createHash("sha1").update(`${threadId}${at}${text}`).digest("hex");
	return uuidShapeOfHash(hex);
}

function legacyBase(
	text: string,
	at: number,
	threadId: string,
): Pick<AgentMessage, "messageId" | "threadId" | "status" | "createdAt" | "legacy"> {
	const createdAt = new Date(at).toISOString();
	return {
		messageId: legacyMessageIdOf(threadId, at, text),
		threadId,
		status: "delivered",
		createdAt,
		legacy: true,
	};
}

const CHIEF_NAME = "总管";
const CHIEF_ID = "chief";
const WORKER_NAME = "工人";

/** `【任务 <ticketId>】`：12-08 可见总管镜像的工人汇报（`· 领域` 是可选展示后缀）。 */
const TASK_PREFIX_PATTERN = /^【任务\s+([^】\s·]+)(?:\s*·\s*[^】]*)?】/u;

/** `【留言】<name>：`：任务专线里的总管 / 执事留言。 */
const NOTE_PREFIX_PATTERN = /^【留言】\s*([^：:\n]{0,40})[：:]\s*([\s\S]*)$/u;

/**
 * 旧文本前缀 → 只读的 `AgentMessage`（方案 §5 / §11）。
 *
 * **只认三种已知前缀**，解析不到返回 null；不许用正则猜别的前缀——
 * 猜错作者比不认更糟（界面会伪造一个不存在的人）。
 *
 * - `【任务 <ticketId>】` → 工人(ticketId) → 总管，report
 * - `【汇报】`             → 工人 → 总管，report
 * - `【留言】<name>：`     → 总管(name) → 工人，request
 */
export function legacyAgentMessageOfText(text: string, at: number): AgentMessage | null {
	if (typeof text !== "string" || !text) return null;
	const body = text.trim();
	if (!body) return null;

	const task = TASK_PREFIX_PATTERN.exec(body);
	if (task) {
		const ticketId = task[1]!.trim();
		if (ticketId) {
			// 前缀里的单号已经进 threadId，正文不重复带方括号。
			const taskBody = body.slice(task[0].length).trim() || body;
			return {
				...legacyBase(body, at, ticketId),
				from: { kind: "worker", id: ticketId, name: WORKER_NAME },
				to: { kind: "chief", id: CHIEF_ID, name: CHIEF_NAME },
				messageKind: "report",
				body: taskBody,
			};
		}
	}

	if (body.startsWith("【汇报】")) {
		const threadId = legacyThreadIdOf(body, at);
		return {
			...legacyBase(body, at, threadId),
			from: { kind: "worker", id: threadId, name: WORKER_NAME },
			to: { kind: "chief", id: CHIEF_ID, name: CHIEF_NAME },
			messageKind: "report",
			body: body.slice("【汇报】".length).trim() || body,
		};
	}

	const note = NOTE_PREFIX_PATTERN.exec(body);
	if (note) {
		const sender = (note[1] ?? "").trim() || CHIEF_NAME;
		const noteBody = (note[2] ?? "").trim();
		const threadId = legacyThreadIdOf(body, at);
		// 旧文本只有名字，没有 kind：总管/主人按总管，其余按执事；id 用名字兜底，不为空。
		const fromKind = sender === CHIEF_NAME || sender === "主人" ? "chief" : "partner";
		return {
			...legacyBase(body, at, threadId),
			from: { kind: fromKind, id: fromKind === "chief" ? CHIEF_ID : sender, name: sender },
			to: { kind: "worker", id: threadId, name: WORKER_NAME },
			messageKind: "request",
			body: noteBody,
		};
	}

	return null;
}
