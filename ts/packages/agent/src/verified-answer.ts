import type { MemoryEngine, MemoryScope } from "@lifediary/memory";
import { memoryEngine, memoryWriteScopeOf } from "./agent/assist.ts";
import { partnersStore } from "./partner-rows.ts";
import { flagEnabled } from "@lifediary/core/flags";
import type { MemoryCandidate } from "./memory-ownership.ts";

/**
 * 答案沉淀（2026-11-10 批 19 §二；全景调研二 §六）。
 *
 * `ask_user` 的答复是**人亲口确认过的事实**：同一个问题下次不该再问一遍。
 * 答复成功后把 `{question, answer}` 写成一条 `kind=fact`、`source="verified_answer"`
 * 的记忆，scope 走记忆归属（2026-12-23 总管记忆拆分：总管会话落共享事实层 `global`，
 * 执事会话落自己的键空间；`CHIEF_MEMORY_PRIVATE=false` 回到旧的本会话 scope）。
 *
 * 边界：**群会话不落**（群不进个人记忆，2026-11-06 群组方案 §2.2）。
 * 失败只 warn（记条数 / 字数 / 错误摘要，不记正文），绝不挡答复主链路。
 */

/** 回滚开关：默认开；`AGENT_VERIFIED_ANSWER=false` → 一条都不写（逐字节回到改动前）。 */
export function verifiedAnswerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return flagEnabled("AGENT_VERIFIED_ANSWER", env);
}

/** 从 pending 的 args 摘要里取问题原文（坏 JSON / 缺字段 → 空串，不猜）。 */
export function questionOfArgs(args: string): string {
	try {
		const parsed = JSON.parse(args) as { question?: unknown };
		return typeof parsed.question === "string" ? parsed.question.trim() : "";
	} catch {
		return "";
	}
}

/** 记忆正文：一问一答，问题在前（召回时整段可读）。 */
export function verifiedAnswerContent(question: string, answer: string): string {
	return `问：${question}\n答：${answer}`;
}

export interface VerifiedAnswerInput {
	conversationId: number;
	question: string;
	answer: string;
	/** 注入缝（单测）：不传用进程内 memoryEngine / partnersStore。 */
	engine?: MemoryEngine | null;
	isGroup?: (conversationId: number) => boolean;
	/** 注入缝（单测）：写入归属；不传用进程内 `memoryWriteScopeOf`（2026-12-23 总管记忆拆分）。 */
	writeScopeOf?: (conversationId: number, candidate: MemoryCandidate) => MemoryScope;
}

/** 落一条答案记忆；返回是否真的写了。任何异常都吞掉，不挡答复。 */
export function recordVerifiedAnswer(input: VerifiedAnswerInput): boolean {
	if (!verifiedAnswerEnabled()) return false;
	const question = input.question.trim();
	const answer = input.answer.trim();
	if (!question || !answer) return false;

	let group = false;
	try {
		group = input.isGroup
			? input.isGroup(input.conversationId)
			: partnersStore().isGroupSession(input.conversationId);
	} catch {
		// 档案库读不到：按普通会话处理（宁可不落一条，也不要猜成群）
		group = false;
	}
	if (group) return false;

	const engine = input.engine === undefined ? memoryEngine : input.engine;
	if (!engine) return false;
	try {
		engine.remember({
			kind: "fact",
			// 归属（2026-12-23）：人亲口答的事实 = 公共语义 → 总管会话落共享事实层 global；
			// 执事会话仍落它自己的键空间；开关关时回到旧口径（本会话）。
			scope: (input.writeScopeOf ?? memoryWriteScopeOf)(input.conversationId, {
				kind: "fact",
				veracity: "stated",
				source: "verified_answer",
			}),
			content: verifiedAnswerContent(question, answer),
			// 人亲口答的：可信度高，但不必压过明确说「记住」的偏好
			importance: 0.8,
			veracity: "stated",
			source: "verified_answer",
		});
		return true;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`[verified-answer] 答案记忆落库失败（不挡答复）: ${detail.slice(0, 120)}`);
		return false;
	}
}
