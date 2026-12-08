/**
 * 会话最后一次错误的持久化（2026-12-08 方案《会话错误持久化》）。
 *
 * 用户口径：刷新页面后错误卡不能凭空消失，要一直挂在这个会话上，直到
 * 下一次正常回合成功（done）或用户主动关掉。
 *
 * 落点是 durable 会话文档 `ChatErrors`（键 = 内部自增会话 id，与 ChatKinds 同口径），
 * 不新建 SQLite 表、不加迁移号；会话硬删除时由 `purgeChatMappings` 同事务清。
 *
 * 纪律：
 * - 只接受 `describeStreamError()` 的脱敏产物（中文短句 / 稳定类别 / 打码摘要），
 *   上游原文、完整地址、密钥永远不进来；写入侧再截断一次兜底。
 * - fail-open：写 / 清失败只 warn，绝不挡回合收尾（这一轮的结果已经落盘了）。
 * - 回滚开关 `CHAT_LAST_ERROR=off|0|false`（默认开）：不写、不读、端点 404。
 */

import type { Harness } from "@earendil-works/pi-durable";
import { describeStreamError } from "@lifediary/llm";
import { StreamErrorCodeSchema, type ChatLastError } from "@lifediary/shared";
import { getHarness } from "./lifecycle.ts";
import { CTX, ChatErrors } from "./shared.ts";

const MAX_MESSAGE = 200;
const MAX_DETAIL = 400;

/** `CHAT_LAST_ERROR`：默认开；`0` / `false` / `off`（大小写不敏感）才关。 */
export function chatLastErrorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.CHAT_LAST_ERROR ?? "").trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off";
}

function cut(text: unknown, limit: number): string {
	if (typeof text !== "string") return "";
	return text.length > limit ? text.slice(0, limit) : text;
}

/**
 * 把 `describeStreamError()` 的产物消毒成可落库的形状。
 * `reason` 是内核的 SettledSubmissionRecord.reason（model_error / no_model / …）。
 * 返回 null = 这条不需要持久化（aborted / reset：人自己停的，前端已有痕迹）。
 */
export function sanitizeLastError(
	reason: string,
	detail?: unknown,
	now: number = Date.now(),
): ChatLastError | null {
	const described = describeStreamError(reason, detail);
	if (!described) return null;
	const parsedCode = StreamErrorCodeSchema.safeParse(described.code);
	const message = cut(described.message, MAX_MESSAGE);
	if (!message) return null;
	const safeDetail = cut(described.detail, MAX_DETAIL);
	const out: ChatLastError = { message, at: now };
	if (parsedCode.success) out.code = parsedCode.data;
	if (safeDetail) out.detail = safeDetail;
	return out;
}

/** 把文档里的宽松记录收窄成契约形状（认不出的 code 丢掉，字符串截断）。 */
function narrow(stored: { message?: unknown; code?: unknown; detail?: unknown; at?: unknown }): ChatLastError | null {
	const message = cut(stored.message, MAX_MESSAGE);
	if (!message) return null;
	const at = typeof stored.at === "number" && Number.isFinite(stored.at) ? stored.at : 0;
	const out: ChatLastError = { message, at };
	const parsedCode = StreamErrorCodeSchema.safeParse(stored.code);
	if (parsedCode.success) out.code = parsedCode.data;
	const detail = cut(stored.detail, MAX_DETAIL);
	if (detail) out.detail = detail;
	return out;
}

/** 读（指定 Harness；测试用）。开关关闭 / 没有记录 → undefined。 */
export async function readChatLastErrorWith(
	harness: Harness,
	internalId: number,
): Promise<ChatLastError | undefined> {
	if (!chatLastErrorEnabled()) return undefined;
	const doc = await harness.snapshot(ChatErrors, CTX);
	const stored = doc?.byInternal?.[String(internalId)];
	if (!stored) return undefined;
	return narrow(stored) ?? undefined;
}

/** 写 / 覆盖（指定 Harness；测试用）。 */
export async function saveChatLastErrorWith(
	harness: Harness,
	internalId: number,
	error: ChatLastError,
): Promise<void> {
	if (!chatLastErrorEnabled()) return;
	await harness.commit(async (tx) => {
		const doc = await tx.doc(ChatErrors);
		doc.byInternal[String(internalId)] = error;
	}, CTX);
}

/** 清（指定 Harness；测试用）。 */
export async function clearChatLastErrorWith(harness: Harness, internalId: number): Promise<void> {
	if (!chatLastErrorEnabled()) return;
	await harness.commit(async (tx) => {
		const doc = await tx.doc(ChatErrors);
		delete doc.byInternal[String(internalId)];
	}, CTX);
}

/** 读一个会话的最后一条错误；开关关闭 / 没有记录时返回 undefined。 */
export async function readChatLastError(internalId: number): Promise<ChatLastError | undefined> {
	if (!chatLastErrorEnabled()) return undefined;
	try {
		return await readChatLastErrorWith(await getHarness(), internalId);
	} catch (error) {
		console.warn(
			`[chat-last-error] 读取失败（按没有错误处理）: ${error instanceof Error ? error.message : String(error)}`,
		);
		return undefined;
	}
}

/** 写 / 覆盖一条错误。fail-open：失败只 warn，不抛。 */
export async function saveChatLastError(internalId: number, error: ChatLastError): Promise<void> {
	if (!chatLastErrorEnabled()) return;
	try {
		await saveChatLastErrorWith(await getHarness(), internalId, error);
	} catch (cause) {
		console.warn(
			`[chat-last-error] 写入失败（回合照常收尾）: ${cause instanceof Error ? cause.message : String(cause)}`,
		);
	}
}

/** 清掉一个会话的错误（正常回合成功 / 用户关掉错误卡）。fail-open。 */
export async function clearChatLastError(internalId: number): Promise<void> {
	if (!chatLastErrorEnabled()) return;
	try {
		await clearChatLastErrorWith(await getHarness(), internalId);
	} catch (cause) {
		console.warn(
			`[chat-last-error] 清除失败: ${cause instanceof Error ? cause.message : String(cause)}`,
		);
	}
}
