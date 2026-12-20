/**
 * 阶段 2.7 自动拆解：确认后建票（2026-12-20）。
 *
 * 口径（方案 §七）：
 * - 所有建票复用既有 `createDirectTask` 路径（同一套执行器解析 / 项目闸门 / 专线 / startDelegation），
 *   不另写执行器、不改 chancellor 调度语义；
 * - N = 1：只建 1 张普通票（不带 parentTicketId / groupId / dependsOn）；
 * - N ≥ 2：先建 1 张只读父票（`employeePermission:"read"`，只读汇总锚点），再按提交顺序
 *   建 N 张子票（`parentTicketId` / `groupId` = 父票号，`dependsOn` = 前置子票号）；
 * - `requestId = split:<suggestionId>:<draftId>`（父票用 `split:<suggestionId>:parent`）
 *   走既有回执簿幂等，重试沿用原票号；
 * - 中途失败：尽力用既有取消路径取消已建父票（级联子票），返回失败；调用方把建议置 failed。
 */

import type {
	ExecutionCheck,
	SplitSuggestionItem,
	SplitSuggestionResult,
	SplitSuggestionTicketResult,
} from "@lifediary/shared";
import { executionChecksEnabled } from "@lifediary/core/flags";
import { validateExecutionChecks } from "./execution-checks.ts";
import type { EmployeePermission } from "@lifediary/chancellor/types";
import { createDirectTask, type DirectTaskInput, type DirectTaskResponse } from "./direct-task.ts";
import { cancelTicketAction } from "./delegation-actions.ts";
import { deadLetterStore } from "./delegation-jobs.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import type { SplitSuggestionContext } from "./split-suggest-store.ts";

const MAX_TITLE_CHARS = 80;
const MAX_INSTRUCTION_CHARS = 4_000;
const MAX_DONEWHEN_CHARS = 500;
const MAX_WRITES = 20;

function charLength(value: string): number {
	return [...value].length;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export interface SplitCommitItemInputLike {
	draftId: string;
	title: string;
	instruction: string;
	doneWhen: string;
	writes?: string[];
	dependsOn?: string[];
	checks?: ExecutionCheck[];
}

export type CommitValidationResult =
	| { ok: true; items: SplitSuggestionItem[] }
	| {
			ok: false;
			error: "bad_request" | "invalid_dependency_order";
			message: string;
	  };

/**
 * 确认提交的最终列表校验（服务端做，不信任客户端）：
 * - 1–5 条、字段非空且长度上限同建议生成；
 * - draftId 必须在建议原集合内且不重复；
 * - dependsOn 只能引用**本次提交里排在前面**的 draftId（被取消勾选 / 未知 / 后面的 / 自身
 *   → `invalid_dependency_order`）。
 */
export function validateSplitCommitItems(
	submitted: readonly SplitCommitItemInputLike[],
	originalItems: readonly SplitSuggestionItem[],
): CommitValidationResult {
	if (!Array.isArray(submitted) || submitted.length < 1 || submitted.length > 5) {
		return { ok: false, error: "bad_request", message: "items 需要 1–5 条" };
	}
	const originalIds = new Set(originalItems.map((item) => item.draftId));
	const seenSubmitted = new Set<string>();
	const earlierDraftIds = new Set<string>();
	const items: SplitSuggestionItem[] = [];

	for (const raw of submitted) {
		if (!isPlainObject(raw)) {
			return { ok: false, error: "bad_request", message: "items 每项必须是对象" };
		}
		const draftId = typeof raw.draftId === "string" ? raw.draftId.trim() : "";
		if (!draftId) return { ok: false, error: "bad_request", message: "draftId 不能为空" };
		if (seenSubmitted.has(draftId)) {
			return { ok: false, error: "bad_request", message: "draftId 不能重复" };
		}
		if (!originalIds.has(draftId)) {
			return { ok: false, error: "bad_request", message: "draftId 不在原建议里" };
		}
		if (typeof raw.title !== "string" || typeof raw.instruction !== "string" || typeof raw.doneWhen !== "string") {
			return { ok: false, error: "bad_request", message: "子任务字段必须是字符串" };
		}
		const title = raw.title.trim();
		const instruction = raw.instruction.trim();
		const doneWhen = raw.doneWhen.trim();
		if (!title || charLength(title) > MAX_TITLE_CHARS) {
			return {
				ok: false,
				error: "bad_request",
				message: `title 不能为空且不超过 ${MAX_TITLE_CHARS} 字`,
			};
		}
		if (!instruction || charLength(instruction) > MAX_INSTRUCTION_CHARS) {
			return {
				ok: false,
				error: "bad_request",
				message: `instruction 不能为空且不超过 ${MAX_INSTRUCTION_CHARS} 字`,
			};
		}
		if (!doneWhen || charLength(doneWhen) > MAX_DONEWHEN_CHARS) {
			return {
				ok: false,
				error: "bad_request",
				message: `doneWhen 不能为空且不超过 ${MAX_DONEWHEN_CHARS} 字`,
			};
		}

		const rawWrites = raw.writes ?? [];
		if (!Array.isArray(rawWrites)) {
			return { ok: false, error: "bad_request", message: "writes 必须是字符串数组" };
		}
		const writes: string[] = [];
		for (const entry of rawWrites) {
			if (typeof entry !== "string") {
				return { ok: false, error: "bad_request", message: "writes 必须是字符串数组" };
			}
			const text = entry.trim();
			if (text) writes.push(text);
		}
		if (writes.length > MAX_WRITES) {
			return { ok: false, error: "bad_request", message: `writes 最多 ${MAX_WRITES} 条` };
		}

		const rawDepends = raw.dependsOn ?? [];
		if (!Array.isArray(rawDepends)) {
			return { ok: false, error: "invalid_dependency_order", message: "dependsOn 必须是字符串数组" };
		}
		const dependsOn: string[] = [];
		for (const entry of rawDepends) {
			if (typeof entry !== "string") {
				return { ok: false, error: "invalid_dependency_order", message: "dependsOn 必须是字符串数组" };
			}
			const dep = entry.trim();
			if (!dep || !earlierDraftIds.has(dep)) {
				return {
					ok: false,
					error: "invalid_dependency_order",
					message: "依赖只能引用本次提交里排在它前面且已勾选的子任务",
				};
			}
			if (!dependsOn.includes(dep)) dependsOn.push(dep);
		}

		let checks: ExecutionCheck[] | undefined;
		if (executionChecksEnabled() && raw.checks !== undefined && raw.checks !== null) {
			const validated = validateExecutionChecks(raw.checks);
			if (!validated.ok) {
				return { ok: false, error: "bad_request", message: validated.message };
			}
			if (validated.checks.length > 0) checks = validated.checks;
		}
		seenSubmitted.add(draftId);
		earlierDraftIds.add(draftId);
		items.push({
			draftId,
			title,
			instruction,
			doneWhen,
			writes,
			dependsOn,
			...(checks ? { checks } : {}),
		});
	}
	return { ok: true, items };
}

/** 子票要求正文：instruction + 完成标准（+ 可选 writes 提示）。 */
export function buildSubtaskRequirement(item: SplitSuggestionItem): string {
	const lines = [item.instruction, "", `完成标准：${item.doneWhen}`];
	if (item.writes.length > 0) lines.push(`预计写入：${item.writes.join("、")}`);
	return lines.join("\n");
}

/** 父票只读汇总锚点说明：原始需求摘要 + 子任务清单索引 + 汇总职责。 */
export function buildParentAnchorRequirement(
	requirement: string,
	items: readonly SplitSuggestionItem[],
): string {
	const summary = requirement.replace(/\s+/g, " ").trim().slice(0, 500);
	const lines = [
		"【编排汇总锚点】本票是本次拆解的只读汇总锚点，不直接执行子任务、不写文件。",
		`原始需求（摘要）：${summary}`,
		"子任务清单：",
		...items.map((item, index) => {
			const hint = item.instruction.replace(/\s+/g, " ").trim().slice(0, 120);
			return `${index + 1}. ${item.title} — ${hint}`;
		}),
		"你是本次编排的汇总锚点，不直接执行子任务，等子任务全部终态后在汇总轮输出带证据的汇总（无证据的结论不得当作已证实事实）。",
	];
	return lines.join("\n");
}

export interface CommitSplitTicketsInput {
	suggestionId: string;
	requirement: string;
	projectId: string | null;
	context: SplitSuggestionContext;
	items: SplitSuggestionItem[];
}

export interface CommitSplitTicketsDeps {
	createTask?: (input: DirectTaskInput) => Promise<DirectTaskResponse>;
	cancelTicket?: (ticketId: string) => void | Promise<void>;
}

export type CommitSplitTicketsResult =
	| {
			ok: true;
			parentTicketId: string | null;
			tickets: SplitSuggestionTicketResult[];
			conversationId: string | null;
			result: SplitSuggestionResult;
	  }
	| { ok: false; message: string };

function defaultCancelTicket(ticketId: string): void {
	cancelTicketAction(deadLetterStore(), chancellorWorkRoot(), ticketId);
}

/**
 * 确认后建票（N=1 普通票；N≥2 只读父票 + N 子票）。
 * 失败不抛：尽力取消已建父票并返回 `{ok:false}`（调用方负责建议置 failed + 502）。
 */
export async function commitSplitTickets(
	input: CommitSplitTicketsInput,
	deps: CommitSplitTicketsDeps = {},
): Promise<CommitSplitTicketsResult> {
	const createTask = deps.createTask ?? createDirectTask;
	const cancelTicket = deps.cancelTicket ?? defaultCancelTicket;
	const projectRef = input.projectId ?? undefined;
	const common = {
		...(projectRef ? { projectRef } : {}),
		...(input.context.executor ? { executor: input.context.executor } : {}),
		...(input.context.model ? { model: input.context.model } : {}),
		...(input.context.providerId ? { providerId: input.context.providerId } : {}),
	};

	let parentTicketId: string | null = null;
	const tickets: SplitSuggestionTicketResult[] = [];

	const cancelCreated = async (): Promise<void> => {
		if (!parentTicketId) return;
		try {
			await cancelTicket(parentTicketId);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			console.warn(`[split-suggest] 建票失败后取消父票异常: ${detail.slice(0, 120)}`);
		}
	};

	try {
		if (input.items.length === 1) {
			const item = input.items[0]!;
			const single = await createTask({
				requirement: buildSubtaskRequirement(item),
				...common,
				requestId: `split:${input.suggestionId}:${item.draftId}`,
				...(item.checks && item.checks.length > 0 ? { checks: item.checks } : {}),
			});
			if (!single.ok) {
				throw new Error(`ticket_creation_failed:${String(single.body?.error ?? single.status)}`);
			}
			const resultTicket: SplitSuggestionTicketResult = {
				draftId: item.draftId,
				ticketId: single.ticketId,
				parentTicketId: null,
				dependsOn: [],
			};
			return {
				ok: true,
				parentTicketId: null,
				tickets: [resultTicket],
				conversationId: single.conversationReady ? single.conversationId : null,
				result: { parentTicketId: null, tickets: [resultTicket] },
			};
		}

		const parent = await createTask({
			requirement: buildParentAnchorRequirement(input.requirement, input.items),
			...common,
			requestId: `split:${input.suggestionId}:parent`,
			employeePermission: "read" satisfies EmployeePermission,
		});
		if (!parent.ok) {
			throw new Error(`ticket_creation_failed:${String(parent.body?.error ?? parent.status)}`);
		}
		parentTicketId = parent.ticketId;
		const parentConversationId = parent.conversationReady ? parent.conversationId : null;
		const ticketByDraft = new Map<string, string>();

		for (const item of input.items) {
			const dependsOn = item.dependsOn.map((draftId) => {
				const ticketId = ticketByDraft.get(draftId);
				if (!ticketId) throw new Error("ticket_creation_failed:invalid_dependency_order");
				return ticketId;
			});
			const child = await createTask({
				requirement: buildSubtaskRequirement(item),
				...common,
				requestId: `split:${input.suggestionId}:${item.draftId}`,
				parentTicketId,
				groupId: parentTicketId,
				...(dependsOn.length > 0 ? { dependsOn } : {}),
				...(item.checks && item.checks.length > 0 ? { checks: item.checks } : {}),
			});
			if (!child.ok) {
				throw new Error(`ticket_creation_failed:${String(child.body?.error ?? child.status)}`);
			}
			ticketByDraft.set(item.draftId, child.ticketId);
			tickets.push({
				draftId: item.draftId,
				ticketId: child.ticketId,
				parentTicketId,
				dependsOn,
			});
		}

		return {
			ok: true,
			parentTicketId,
			tickets,
			conversationId: parentConversationId,
			result: { parentTicketId, tickets },
		};
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(
			`[split-suggest] 建票失败（已建父票 best-effort 取消） ticket=${(parentTicketId ?? "").slice(0, 12)}: ${detail.slice(0, 120)}`,
		);
		await cancelCreated();
		return { ok: false, message: "建票失败" };
	}
}
