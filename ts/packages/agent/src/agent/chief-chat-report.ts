/**
 * 工人汇报到可见总管聊天（2026-12-08）
 *
 * 方案：`docs/设计方案/2026-12-08-工人汇报到可见总管.md`。
 *
 * 背景：派活汇报原本只写回 `kick.conversationId`。定时任务 / 自主轮的来源是
 * `partner-chief`（内部 4328）——它不在用户可见的总管会话列表里，汇报等于没送到。
 * 这里在原有写回之外，把同一段汇报文本再写进一条**既有**的可见总管会话。
 *
 * 2026-12-09 用户拍板「各回各会话」：本旁路**缺省关**，不再自动补投
 * （副本会丢失原始时间与派活人）；只有显式 `DELEGATION_REPORT_TO_CHIEF_CHAT=true`
 * （`1` / `on`）才开，供手动维修 / 临时回滚。
 *
 * 落点规则（确定性，不按"最近活跃"）：
 *   1. 外部 id 不以 `task-` / `partner-` 开头；
 *   2. chatKind === "chief"（与侧栏同一套种类推导）；
 *   3. 未归档、有内容（turns > 0 或 title 非空）；
 *   4. 优先 ChatOrigins 里没有来源的（主对话），否则退回全部可见候选；
 *   5. 同一池内取内部 id 最小（最早创建）。
 *
 * 去重按"一次结算"：ticketId + phase + text 的哈希。一张单可以合法结算多次
 * （needs_you → 回话续跑 → done），不能按 ticketId 一刀切。
 *
 * 本模块刻意不做 IO 以外的业务决定：投递失败只返回状态，由调用方记日志；
 * 不抛异常、不重试、不改任务结算。
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AgentMessage } from "@lifediary/shared";
import { CTX, Chats, ChatOrigins } from "./shared.ts";

/** receipts 文件上限：只防无限增长，2000 条足够覆盖"重启后补发也不会重复"的窗口。 */
export const CHIEF_REPORT_RECEIPTS_LIMIT = 2_000;

export type ChiefReportStatus =
	| "delivered"
	| "disabled"
	| "duplicate"
	| "same_chat"
	| "no_target"
	| "missing"
	| "empty"
	| "error";

export interface VisibleChiefChat {
	externalId: string;
	internalId: number;
}

/** 落点选择的最小输入（纯函数，测试不用起库）。 */
export interface ChiefChatCandidate {
	conversationId: string;
	internalId: number;
	chatKind: string;
	turns: number;
	title?: string;
}

export interface ChiefReportReceipt {
	/** sha256(ticketId + "\n" + phase + "\n" + text) 前 32 位十六进制。 */
	key: string;
	ticketId: string;
	phase: string;
	/** 实际写进哪条会话（内部 id，不对外）。 */
	conversationId: number;
	at: number;
}

export interface ChiefReportInput {
	/** 原本的写回会话（kick.conversationId）。 */
	originConversationId: number;
	ticketId: string;
	phase: string;
	/** 已按现有汇报口径截断（80 字）的正文。 */
	text: string;
	/**
	 * 新消息路径（2026-12-08 双向消息 P1）：要补投的同一封消息。
	 * 带它时投递用 `writeMessage` 而不是 `say`，两端共享同一个 messageId。
	 */
	agent?: AgentMessage;
}

export interface ChiefReportDeliveryDeps {
	enabled?: () => boolean;
	resolve?: () => Promise<VisibleChiefChat | null>;
	say?: (conversationId: number, text: string) => Promise<boolean>;
	/** 新消息路径的投递替身（生产由 lifecycle-thinking 注入写入缝）。 */
	writeMessage?: (conversationId: number, agent: AgentMessage) => Promise<boolean>;
	receiptsPath?: () => string;
}

/**
 * 维修开关：**缺省关**（2026-12-09 用户拍板「各回各会话」，不再自动补投）。
 * 只有显式 `true` / `1` / `on`（大小写不敏感）才补投；其余（含未设置）一律不投。
 * 每次调用懒读 env，改完即生效。
 */
export function chiefChatReportEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.DELEGATION_REPORT_TO_CHIEF_CHAT ?? "").trim().toLowerCase();
	return raw === "true" || raw === "1" || raw === "on";
}

export function chiefReportReceiptsPath(env: NodeJS.ProcessEnv = process.env): string {
	return resolve(env.CHIEF_REPORT_RECEIPTS_PATH?.trim() || ".data/chief-report-receipts.json");
}

/**
 * 去重键：一次结算一行，正文不同即不同键（needs_you / done 各投一次）。
 * 新消息路径按 `messageId` 去重：同一封消息重试不会重复投。
 */
export function chiefReportKey(input: Pick<ChiefReportInput, "ticketId" | "phase" | "text"> & { messageId?: string }): string {
	const material = input.messageId
		? `msg:${input.messageId}`
		: `${input.ticketId}\n${input.phase}\n${input.text}`;
	return createHash("sha256")
		.update(material)
		.digest("hex")
		.slice(0, 32);
}

function isReceipt(value: unknown): value is ChiefReportReceipt {
	if (typeof value !== "object" || value === null) return false;
	const row = value as Record<string, unknown>;
	return (
		typeof row.key === "string" &&
		row.key.length > 0 &&
		typeof row.ticketId === "string" &&
		typeof row.phase === "string" &&
		typeof row.conversationId === "number" &&
		Number.isFinite(row.conversationId) &&
		typeof row.at === "number" &&
		Number.isFinite(row.at)
	);
}

/** 读 receipts；文件不存在 / 坏了都当空（最多重复投一次，不阻断主链路）。 */
export function readChiefReportReceipts(path = chiefReportReceiptsPath()): ChiefReportReceipt[] {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { receipts?: unknown };
		if (!Array.isArray(parsed.receipts)) return [];
		return parsed.receipts.filter(isReceipt);
	} catch {
		return [];
	}
}

function writeChiefReportReceipts(path: string, receipts: ChiefReportReceipt[]): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
	try {
		writeFileSync(
			temp,
			JSON.stringify({ version: 1, receipts: receipts.slice(-CHIEF_REPORT_RECEIPTS_LIMIT) }, null, 2),
			"utf8",
		);
		renameSync(temp, path);
	} catch (error) {
		try {
			rmSync(temp, { force: true });
		} catch {
			/* 清理失败就算了，别盖住原始错误 */
		}
		throw error;
	}
}

export function hasChiefReportReceipt(key: string, path = chiefReportReceiptsPath()): boolean {
	return readChiefReportReceipts(path).some((receipt) => receipt.key === key);
}

/** 追加一条投递记录（同键已存在则不动；超上限丢最旧）。写失败抛给调用方决定。 */
export function recordChiefReportReceipt(
	receipt: ChiefReportReceipt,
	path = chiefReportReceiptsPath(),
): void {
	const receipts = readChiefReportReceipts(path).filter((row) => row.key !== receipt.key);
	receipts.push(receipt);
	writeChiefReportReceipts(path, receipts);
}

/**
 * 纯选择器：从候选里挑主对话。
 *
 * `origins` 是 ChatOrigins.byExternal；有来源 = 分支副本，不参与"主对话"优先池。
 * 归档 / 空壳由调用方（chatIndexEntriesOf）先过滤；这里再兜一道前缀与内容。
 */
export function pickVisibleChiefChat(
	candidates: readonly ChiefChatCandidate[],
	origins: Record<string, unknown>,
): VisibleChiefChat | null {
	const visible = candidates.filter((candidate) => {
		const external = candidate.conversationId;
		if (!external || external.startsWith("task-") || external.startsWith("partner-")) return false;
		if (candidate.chatKind !== "chief") return false;
		return candidate.turns > 0 || Boolean(candidate.title);
	});
	if (visible.length === 0) return null;
	const main = visible.filter((candidate) => !origins[candidate.conversationId]);
	const pool = main.length > 0 ? main : visible;
	// 最早创建 = 内部自增 id 最小；这是唯一不随"最近打开 / 新建会话"漂移的稳定锚点。
	const first = [...pool].sort((a, b) => a.internalId - b.internalId)[0];
	return first ? { externalId: first.conversationId, internalId: first.internalId } : null;
}

/**
 * 从真实会话库解析可见总管聊天。
 *
 * 动态 import 两个会反向依赖 lifecycle 的模块（session-index → lifecycle → 本模块的
 * 调用方），避免静态环；解析只在结算时发生（每单一次），不做缓存。
 */
export async function resolveVisibleChiefChat(): Promise<VisibleChiefChat | null> {
	const [{ chatIndexEntriesOf }, { getHarness }] = await Promise.all([
		import("./session-index.ts"),
		import("./lifecycle-harness.ts"),
	]);
	const harness = await getHarness();
	const chats = await harness.snapshot(Chats, CTX);
	const byExternal = chats?.byExternal ?? {};
	const ids = Object.keys(byExternal).filter(
		(id) => !id.startsWith("task-") && !id.startsWith("partner-"),
	);
	if (ids.length === 0) return null;
	const entries = await chatIndexEntriesOf(ids);
	const origins = (await harness.snapshot(ChatOrigins, CTX))?.byExternal ?? {};
	return pickVisibleChiefChat(
		entries.map((entry) => ({
			conversationId: entry.conversationId,
			internalId: Number(byExternal[entry.conversationId] ?? 0),
			chatKind: entry.chatKind,
			turns: entry.turns,
			...(entry.title ? { title: entry.title } : {}),
		})),
		origins,
	);
}

function recordReceiptSafely(receipt: ChiefReportReceipt, path: string): void {
	try {
		recordChiefReportReceipt(receipt, path);
	} catch (error) {
		// 投递已经发生；记账失败只意味着"下次同键可能重复一条"，不重试、不抛。
		console.warn(
			`[chief-report] 投递记账失败（不影响任务结算）ticket=${receipt.ticketId.slice(0, 40)}: ${
				error instanceof Error ? error.message.slice(0, 160) : String(error)
			}`,
		);
	}
}

async function sayInConversationDefault(conversationId: number, text: string): Promise<boolean> {
	const { sayInConversation } = await import("./lifecycle-thinking.ts");
	return sayInConversation(conversationId, text);
}

async function writeMessageDefault(conversationId: number, agent: AgentMessage): Promise<boolean> {
	// 动态 import：写入缝静态依赖 lifecycle-harness，本模块由 lifecycle-thinking 调用，
	// 静态引进来会把这条旁路变成环的一环。
	const { writeAgentMessageInConversation } = await import("../agent-message-write.ts");
	return writeAgentMessageInConversation(conversationId, { agent, direction: "in" });
}

/**
 * 把一条已结算的汇报补投到可见总管聊天。
 *
 * 调用方（`reportDelegationResult`）只把它当旁路：返回任何状态都不改变原写回结果。
 * `deps` 只给测试 / 补发端点注入用；生产走默认实现。
 */
export async function deliverReportToVisibleChiefChat(
	input: ChiefReportInput,
	deps: ChiefReportDeliveryDeps = {},
): Promise<ChiefReportStatus> {
	const enabled = deps.enabled ?? chiefChatReportEnabled;
	if (!enabled()) return "disabled";

	const text = typeof input.text === "string" ? input.text : "";
	if (!input.ticketId) return "empty";
	if (!input.agent && !text.trim()) return "empty";

	const key = chiefReportKey({
		ticketId: input.ticketId,
		phase: input.phase,
		text,
		...(input.agent ? { messageId: input.agent.messageId } : {}),
	});
	const path = (deps.receiptsPath ?? chiefReportReceiptsPath)();
	if (hasChiefReportReceipt(key, path)) return "duplicate";

	let target: VisibleChiefChat | null;
	try {
		target = await (deps.resolve ?? resolveVisibleChiefChat)();
	} catch {
		return "error";
	}
	if (!target) return "no_target";

	// 原会话就是主对话：runtime.report 已经写进这条会话，不再写第二条。
	if (target.internalId === input.originConversationId) {
		recordReceiptSafely(
			{
				key,
				ticketId: input.ticketId,
				phase: input.phase,
				conversationId: target.internalId,
				at: Date.now(),
			},
			path,
		);
		return "same_chat";
	}

	let delivered: boolean;
	try {
		// 新消息路径：写同一封 agent.message（共享 messageId）；旧路径仍写文本。
		delivered = input.agent
			? await (deps.writeMessage ?? writeMessageDefault)(target.internalId, input.agent)
			: await (deps.say ?? sayInConversationDefault)(target.internalId, text);
	} catch {
		return "error";
	}
	if (!delivered) return "missing";

	recordReceiptSafely(
		{
			key,
			ticketId: input.ticketId,
			phase: input.phase,
			conversationId: target.internalId,
			at: Date.now(),
		},
		path,
	);
	return "delivered";
}
