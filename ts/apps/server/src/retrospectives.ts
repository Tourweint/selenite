/**
 * 阶段 4.3 复盘与改进：证据包 / 严格校验 / faux 确定性输出 / 触发与落库编排（2026-12-20）。
 *
 * 不变量：
 * - 证据包只含枚举 / 计数 / uuid / 耗时 / 相对路径；不读对话 transcript / 工具输出 /
 *   stdout / REPORT 原文 / 原始错误 / 密钥；
 * - 模型独立一次性调用（见 retrospectives-generate.ts），faux 也走同一套解析 / 校验 / 落库；
 * - 复盘只产出 pending 建议，没有任何自动沉淀 / 自动改目标库；
 * - 日志只记 id 前缀 / 条数 / 耗时 / 模型名 / 枚举 / 错误摘要（≤120 字）。
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import type { Ticket } from "@lifediary/chancellor/types";
import { readJson, Store } from "@lifediary/chancellor/store";
import {
	collectPromotionCandidates,
	PROMOTION_SCOPE,
	type MemoryRecord,
} from "@lifediary/memory";
import { memoryEngine } from "@lifediary/agent/agent/assist.ts";
import { executionChecksRawEnabled, retrospectiveEnabled } from "@lifediary/core/flags";
import { isFaux } from "@lifediary/llm";
import { SKILL_NAME, contentProblem } from "@lifediary/skills";
import {
	type CreateTaskTemplateRequest,
	type Retrospective,
	type RetrospectiveNarrative,
	type RetrospectiveSuggestionPayload,
	type RetrospectiveSubjectType,
	type RetrospectiveTriggerKind,
} from "@lifediary/shared";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { emitEvent, queryEvents } from "./event-log.ts";
import { getStorageDb } from "./storage-tables.ts";
import { buildTicketBill } from "./task-bill.ts";
import { latestVerification, listVerificationResults } from "./execution-checks-store.ts";
import { getMilestoneRow, listMilestoneLinkRows } from "./milestones-store.ts";
import { normalizeTaskTemplateInput } from "./task-templates.ts";
import {
	getRetrospective,
	getRetrospectiveByDedupe,
	insertRetrospectivePlaceholder,
	listRetrospectives,
	markRetrospectiveFailed,
	markRetrospectiveReady,
	markRetrospectiveRetrying,
	projectionOfRetrospective,
	updateRetrospectiveEvidence,
	type RetrospectiveEvidenceLike,
	type RetrospectiveRecord,
	type SuggestionDraft,
} from "./retrospectives-store.ts";
import { completeRetrospectiveModel } from "./retrospectives-generate.ts";

export const RETRO_NARRATIVE_DID_MAX = 400;
export const RETRO_NARRATIVE_ITEM_MAX = 160;
export const RETRO_NARRATIVE_LIST_MAX = 5;
export const RETRO_SUGGESTIONS_MAX = 8;
export const RETRO_PREFERENCE_MAX = 1_000;
export const RETRO_CHILD_TITLES_MAX = 10;
export const RETRO_ARTIFACTS_MAX = 20;
export const RETRO_CONTRACT_CANDIDATES_MAX = 20;
export const RETRO_REASON_MAX = 400;

const NO_EVIDENCE_MARK = "无证据（不得当作已证实结论）";
const CHECK_FAILED_MARK = "检查未通过（不得当作已完成）";
const CHILD_PROMPT_TITLE_MAX = 80;
const CHILD_PROMPT_INSTRUCTION_MAX = 4_000;

export interface RetrospectiveEvidence {
	triggerKind: RetrospectiveTriggerKind;
	subjectType: RetrospectiveSubjectType;
	subjectId: string;
	projectId: string | null;
	windowStart: number | null;
	windowEnd: number | null;
	tickets: {
		total: number;
		terminal: number;
		failed: number;
		canceled: number;
		noEvidence: number;
		childTitles: string[];
		durationsMs: { p50: number | null; total: number | null };
	};
	bill: {
		tokens: number | null;
		toolCalls: number | null;
		minutes: number | null;
	};
	checks: {
		available: boolean;
		passed: number;
		failed: number;
		timeout: number;
		skipped: number;
	};
	failures: Array<{ phase: string; count: number }>;
	artifacts: string[];
	eventCounts: Array<{ scope: string; phase: string; count: number }>;
	contractCandidates: Array<{
		memoryId: string;
		content: string;
		triggers: string[];
	}>;
}

export interface RetrospectiveRequestInput {
	triggerKind: RetrospectiveTriggerKind;
	subjectType: RetrospectiveSubjectType;
	subjectId: string;
	projectId?: string | null;
	windowStart?: number | null;
	windowEnd?: number | null;
	/** 可选手动幂等键（uuid）；仅 manual 生效。 */
	requestId?: string | null;
	/** 仅内部测试/4.1 接入用；其它触发由统一规则生成。 */
	dedupeKey?: string;
}

export interface RetrospectiveRequestDeps {
	complete?: (input: { systemPrompt: string; userPrompt: string }) => Promise<string | null>;
	/** 测试注入：强制走 / 不走 faux（默认读 LLM_PROVIDER）。 */
	faux?: boolean;
	now?: number;
	/** 测试覆盖工作根（默认 chancellorWorkRoot()）。 */
	workRoot?: string;
}

export type RequestRetrospectiveResult =
	| { ok: true; skipped: true; reason?: string }
	| { ok: true; skipped: false; created: boolean; retrospective: Retrospective }
	| {
			ok: false;
			status: 502 | 503;
			error: "model_unavailable" | "retrospective_generation_failed";
			message: string;
			retrospective: Retrospective | null;
	  };

function charLength(value: string): number {
	return [...value].length;
}

function clipChars(value: string, max: number): string {
	const chars = [...value];
	return chars.length <= max ? value : chars.slice(0, max).join("");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function firstLineOf(text: string, max: number): string {
	const line = text
		.replace(/\r/g, "")
		.split("\n")
		.map((item) => item.trim())
		.find(Boolean);
	return line ? clipChars(line, max) : "";
}

function parseIsoMs(value: unknown): number | null {
	if (typeof value !== "string" || !value.trim()) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

function errorSummary(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 120);
}

function localDayKey(ms: number): string {
	const date = new Date(ms);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const TERMINAL_TICKET_STATUSES = new Set(["done", "needs_you", "idle", "failed", "aborted", "canceled"]);
function ticketStatusOf(ticket: Ticket): string {
	return String(ticket.status ?? "");
}
function ticketCanceled(ticket: Ticket): boolean {
	return ticketStatusOf(ticket) === "canceled";
}

function projectIdOfTicket(ticket: Ticket | null | undefined): string | null {
	const raw = ticket?.options?.project?.id;
	const text = typeof raw === "string" ? raw.trim() : "";
	return text || null;
}

/* ── 提示词 / 解析 / 机械校验 ───────────────────────────────── */

/** 固定系统提示词（不含用户数据；不进任何会话 prompt 前缀）。 */
export const RETROSPECTIVE_SYSTEM_PROMPT = [
	"你是复盘助手。用户会给一份结构化证据包（只有枚举 / 计数 / uuid / 耗时 / 路径），你据此写一段复盘叙事，并给出最多 8 条可选的沉淀建议。",
	"",
	"规则：",
	"1. 只依据证据包里的数字、票号、阶段与路径；禁止编造不存在的事实、路径、命令或结果。",
	"2. narrative.did：这段工作做了什么，非空、不超过 400 字；worked / failed / lessons 各最多 5 条，每条不超过 160 字。",
	"3. suggestions 最多 8 条，kind 只能是 memory_preference / memory_contract / skill / task_template。",
	"4. memory_preference：给 content（不超过 1000 字）与可选 reason；提炼可复用的偏好。",
	"5. memory_contract：只能从证据包 contractCandidates 里挑一条，sourceMemoryId 必须是其中已有的 memoryId，并给 reason；不得编造新的偏好或绕过证据门槛。",
	"6. skill：给 name（小写字母/数字/短横线/下划线，1-64 字符）、summary、content（第 1 行摘要，第 2 行起正文；两行以上且 ≤64KB）。",
	"7. task_template：template 形状为 {name, description?, project?, executor?, model?, providerId?, steps:[{ref,title,instruction,doneWhen?,writes?,dependsOn?}]}；步骤 1-5 条，依赖只能引用排在它前面的 ref，不要编造 doneWhen/writes。",
	"8. 只输出严格 JSON，不要解释，不要 markdown 围栏。",
	"",
	"输出 JSON 形状：",
	'{"narrative":{"did":"…","worked":["…"],"failed":["…"],"lessons":["…"]},"suggestions":[{"kind":"memory_preference","content":"…","reason":"…"}]}',
].join("\n");

export function buildRetrospectiveUserPrompt(evidence: RetrospectiveEvidence): string {
	return [
		"证据包（JSON）：",
		JSON.stringify(evidence),
		"",
		"请按系统提示词规则输出严格 JSON。",
	].join("\n");
}

export function parseRetrospectiveJson(raw: string): unknown | null {
	const text = String(raw ?? "").trim();
	if (!text) return null;
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
	const unfenced = (fenced?.[1] ?? text).trim();
	const start = unfenced.indexOf("{");
	const end = unfenced.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		return JSON.parse(unfenced.slice(start, end + 1)) as unknown;
	} catch {
		return null;
	}
}

export interface NormalizedRetrospectiveOutput {
	narrative: RetrospectiveNarrative;
	suggestions: SuggestionDraft[];
}

export interface NormalizeRetrospectiveOptions {
	projectExists?: (projectId: string) => boolean;
}

function normalizeNarrativeList(raw: unknown, maxItems: number, maxChars: number): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string") continue;
		const text = entry.trim();
		if (!text) continue;
		if (charLength(text) > maxChars) continue;
		out.push(text);
		if (out.length >= maxItems) break;
	}
	return out;
}

function normalizeNarrative(raw: unknown): RetrospectiveNarrative | null {
	if (!isPlainObject(raw)) return null;
	if (typeof raw.did !== "string") return null;
	const didRaw = raw.did.trim();
	if (!didRaw) return null;
	const did = clipChars(didRaw, RETRO_NARRATIVE_DID_MAX);
	return {
		did,
		worked: normalizeNarrativeList(raw.worked, RETRO_NARRATIVE_LIST_MAX, RETRO_NARRATIVE_ITEM_MAX),
		failed: normalizeNarrativeList(raw.failed, RETRO_NARRATIVE_LIST_MAX, RETRO_NARRATIVE_ITEM_MAX),
		lessons: normalizeNarrativeList(raw.lessons, RETRO_NARRATIVE_LIST_MAX, RETRO_NARRATIVE_ITEM_MAX),
	};
}

function normalizeReason(raw: unknown): string | undefined {
	const text = trimmedString(raw);
	return text ? clipChars(text, RETRO_REASON_MAX) : undefined;
}

function canonicalTemplateRequest(
	rawTemplate: Record<string, unknown>,
	normalized: Extract<ReturnType<typeof normalizeTaskTemplateInput>, { ok: true }>["value"],
): CreateTaskTemplateRequest | null {
	const rawSteps = Array.isArray(rawTemplate.steps) ? rawTemplate.steps : [];
	if (rawSteps.length !== normalized.steps.length) return null;
	const steps: CreateTaskTemplateRequest["steps"] = [];
	for (let index = 0; index < normalized.steps.length; index += 1) {
		const step = normalized.steps[index]!;
		const rawStep = rawSteps[index];
		if (!isPlainObject(rawStep)) return null;
		const ref = trimmedString(rawStep.ref);
		if (!ref) return null;
		const depsRaw = Array.isArray(rawStep.dependsOn) ? rawStep.dependsOn : [];
		const dependsOn: string[] = [];
		for (const dep of depsRaw) {
			const text = trimmedString(dep);
			if (text && !dependsOn.includes(text)) dependsOn.push(text);
		}
		steps.push({
			ref,
			title: step.title,
			instruction: step.instruction,
			doneWhen: step.doneWhen,
			writes: [...step.writes],
			dependsOn,
			...(step.checks && step.checks.length > 0 ? { checks: step.checks } : {}),
		});
	}
	const template: CreateTaskTemplateRequest = {
		name: normalized.name,
		description: normalized.description,
		...(normalized.projectId ? { project: normalized.projectId } : {}),
		...(normalized.executor ? { executor: normalized.executor } : {}),
		...(normalized.model ? { model: normalized.model } : {}),
		...(normalized.providerId ? { providerId: normalized.providerId } : {}),
		steps,
	};
	return template;
}

export function normalizeRetrospectiveOutput(
	raw: unknown,
	evidence: RetrospectiveEvidence,
	options: NormalizeRetrospectiveOptions = {},
): NormalizedRetrospectiveOutput | null {
	if (!isPlainObject(raw)) return null;
	const narrative = normalizeNarrative(raw.narrative);
	if (!narrative) return null;
	if (!Array.isArray(raw.suggestions)) return null;
	const candidateIds = new Set(evidence.contractCandidates.map((item) => item.memoryId));
	const seen = new Set<string>();
	const suggestions: SuggestionDraft[] = [];
	for (const entry of raw.suggestions) {
		if (suggestions.length >= RETRO_SUGGESTIONS_MAX) break;
		if (!isPlainObject(entry)) continue;
		const kind = trimmedString(entry.kind);
		if (kind === "memory_preference") {
			const content = trimmedString(entry.content);
			if (!content || charLength(content) > RETRO_PREFERENCE_MAX) continue;
			const key = `pref:${content}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const reason = normalizeReason(entry.reason);
			const payload: RetrospectiveSuggestionPayload = {
				kind: "memory_preference",
				content,
				...(reason ? { reason } : {}),
			};
			suggestions.push({ kind: "memory_preference", payload });
			continue;
		}
		if (kind === "memory_contract") {
			const sourceMemoryId = trimmedString(entry.sourceMemoryId);
			if (!sourceMemoryId || !candidateIds.has(sourceMemoryId)) continue;
			const key = `contract:${sourceMemoryId}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const reason = normalizeReason(entry.reason);
			const payload: RetrospectiveSuggestionPayload = {
				kind: "memory_contract",
				sourceMemoryId,
				...(reason ? { reason } : {}),
			};
			suggestions.push({ kind: "memory_contract", payload, sourceMemoryId });
			continue;
		}
		if (kind === "skill") {
			const name = trimmedString(entry.name);
			if (!name || !SKILL_NAME.test(name)) continue;
			const content = typeof entry.content === "string" ? entry.content : "";
			if (!content || contentProblem(content)) continue;
			const derivedSummary = firstLineOf(content, 200) || name;
			const summary = clipChars(trimmedString(entry.summary) || derivedSummary, 500);
			const key = `skill:${name}`;
			if (seen.has(key)) continue;
			seen.add(key);
			suggestions.push({
				kind: "skill",
				payload: { kind: "skill", name, summary, content },
			});
			continue;
		}
		if (kind === "task_template") {
			if (!isPlainObject(entry.template)) continue;
			const normalized = normalizeTaskTemplateInput(entry.template, options);
			if (!normalized.ok) continue;
			const template = canonicalTemplateRequest(entry.template, normalized.value);
			if (!template) continue;
			const key = `template:${template.name}:${JSON.stringify(template.steps.map((s) => [s.ref, s.title, s.instruction, s.dependsOn]))}`;
			if (seen.has(key)) continue;
			seen.add(key);
			suggestions.push({
				kind: "task_template",
				payload: { kind: "task_template", template },
			});
			continue;
		}
	}
	if (suggestions.length === 0) return null;
	return { narrative, suggestions };
}

/** faux 的确定性复盘输出（基于证据包；不造 contract 候选）。 */
export function fauxRetrospectiveRaw(evidence: RetrospectiveEvidence): string {
	const total = evidence.tickets.total;
	const terminal = evidence.tickets.terminal;
	const noEvidence = evidence.tickets.noEvidence;
	const safeId =
		evidence.subjectId
			.replace(/[^a-z0-9]/gi, "")
			.slice(0, 12)
			.toLowerCase() || "review";
	const subjectHash = createHash("sha256").update(evidence.subjectId).digest("hex").slice(0, 8);
	const skillName = `faux-retro-${safeId}-${subjectHash}`;
	const childTitles = evidence.tickets.childTitles.slice(0, 5);
	const steps =
		childTitles.length > 0
			? childTitles.map((title, index) => ({
					ref: String.fromCharCode(97 + index),
					title: clipChars(title, 80) || `步骤 ${index + 1}`,
					instruction: clipChars(title, 160) || `按证据推进步骤 ${index + 1}`,
					doneWhen: "",
					writes: [],
					dependsOn: index > 0 ? [String.fromCharCode(96 + index)] : [],
				}))
			: [
					{
						ref: "a",
						title: "复盘占位步骤",
						instruction: "按证据推进同类任务",
						doneWhen: "",
						writes: [],
						dependsOn: [],
					},
				];
	const template: CreateTaskTemplateRequest = {
		name: "faux 复盘模板：同类任务",
		description: "faux 占位复盘生成的模板",
		...(evidence.projectId ? { project: evidence.projectId } : {}),
		steps,
	};
	return JSON.stringify({
		narrative: {
			did: `faux 占位复盘：按证据包生成（子票 ${total} 张，终态 ${terminal} 张）`,
			worked: total > 0 ? [`子票 ${total} 张，终态 ${terminal} 张`] : ["按证据包完成占位复盘"],
			failed: noEvidence > 0 ? [`无证据子票 ${noEvidence} 张`] : [],
			lessons: ["faux 占位复盘：同类任务先列证据再动手"],
		},
		suggestions: [
			{
				kind: "memory_preference",
				content: `复盘占位偏好：同类任务先核对证据再收尾（子票 ${total} 张）`,
				reason: "faux 占位建议",
			},
			{
				kind: "skill",
				name: skillName,
				summary: `faux 复盘技能：${safeId}`,
				content: `faux 复盘技能：同类任务先列证据再动手\n\n这是 faux 占位技能（按证据包 ${safeId} 生成）。`,
			},
			{
				kind: "task_template",
				template,
			},
		],
	});
}

/* ── 证据包（确定性收集，不含正文原文） ─────────────────── */

function extractReportArtifacts(raw: string): string[] {
	if (!raw) return [];
	const jsonMatch = /```json\s*([\s\S]*?)```/i.exec(raw);
	if (jsonMatch?.[1]) {
		try {
			const parsed = JSON.parse(jsonMatch[1]) as unknown;
			if (isPlainObject(parsed) && Array.isArray(parsed.artifacts)) {
				return parsed.artifacts
					.filter((item): item is string => typeof item === "string")
					.map((item) => item.trim())
					.filter(Boolean)
					.slice(0, 12);
			}
		} catch {
			/* 坏 json 走旧正则 */
		}
	}
	const match = raw.match(/证据[：:]\s*(.+)/);
	if (!match?.[1]) return [];
	return match[1]
		.split(/[,，、;；]/)
		.map((item) => item.trim())
		.filter(Boolean)
		.slice(0, 12);
}

function readReportArtifacts(store: Store, ticketId: string): string[] {
	try {
		const raw = fs.readFileSync(path.join(store.ticketDir(ticketId), "REPORT.md"), "utf8");
		return extractReportArtifacts(raw);
	} catch {
		return [];
	}
}

function collectChecks(
	tickets: readonly Ticket[],
	milestoneId?: string,
): RetrospectiveEvidence["checks"] {
	const empty = { available: false, passed: 0, failed: 0, timeout: 0, skipped: 0 };
	if (!executionChecksRawEnabled()) return empty;
	try {
		const db = getStorageDb();
		const table = db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'execution_verifications'",
			)
			.get() as { name?: string } | undefined;
		if (!table?.name) return empty;
		const out = { ...empty, available: true };
		const subjects: Array<{
			subjectType: "ticket" | "milestone";
			subjectId: string;
		}> = tickets.map((ticket) => ({ subjectType: "ticket" as const, subjectId: ticket.id }));
		if (milestoneId) {
			subjects.push({ subjectType: "milestone", subjectId: milestoneId });
		}
		for (const subject of subjects) {
			const latest = latestVerification(subject.subjectType, subject.subjectId);
			if (!latest) continue;
			for (const row of listVerificationResults(latest.id)) {
				if (row.status === "passed") out.passed += 1;
				else if (row.status === "failed" || row.status === "error") out.failed += 1;
				else if (row.status === "timeout") out.timeout += 1;
				else if (row.status === "skipped") out.skipped += 1;
			}
		}
		return out;
	} catch {
		return empty;
	}
}

function collectBill(
	store: Store,
	tickets: readonly Ticket[],
): RetrospectiveEvidence["bill"] {
	let tokenSum: number | null = null;
	let toolSum: number | null = null;
	let elapsedSum: number | null = null;
	for (const ticket of tickets) {
		try {
			const bill = buildTicketBill({
				ticket: {
					id: ticket.id,
					status: ticket.status,
					created_at: ticket.created_at,
					updated_at: ticket.updated_at,
					waitingOn: ticket.waitingOn,
					blockedReason: ticket.blockedReason,
					error: ticket.error,
					lastAction: ticket.lastAction,
					lastHeartbeat: ticket.lastHeartbeat,
				},
				ticketDir: store.ticketDir(ticket.id),
				tasks: store.tasksOf(ticket.id),
				canceled: ticketCanceled(ticket),
			});
			if (bill.tokens) tokenSum = (tokenSum ?? 0) + (bill.tokens.total ?? 0);
			if (bill.tools.calls !== null) toolSum = (toolSum ?? 0) + bill.tools.calls;
			if (bill.sources.elapsed === "recorded" && bill.elapsed.elapsedMs !== null) {
				elapsedSum = (elapsedSum ?? 0) + bill.elapsed.elapsedMs;
			}
		} catch {
			/* 单票账单读失败按未采集，不拖垮证据包 */
		}
	}
	return {
		tokens: tokenSum,
		toolCalls: toolSum,
		minutes: elapsedSum === null ? null : Math.round((elapsedSum / 60_000) * 10) / 10,
	};
}

function collectContractCandidates(): RetrospectiveEvidence["contractCandidates"] {
	if (!memoryEngine) return [];
	try {
		const records = memoryEngine.browse({
			scopes: [PROMOTION_SCOPE],
			kinds: ["preference"],
			limit: 2000,
		}).items as MemoryRecord[];
		const candidates = collectPromotionCandidates(records, {
			targetKind: "contract",
			scope: PROMOTION_SCOPE,
		});
		return candidates.slice(0, RETRO_CONTRACT_CANDIDATES_MAX).map((candidate) => ({
			memoryId: candidate.source.id,
			content: clipChars(candidate.source.content, 500),
			triggers: [...candidate.triggers],
		}));
	} catch {
		return [];
	}
}

interface PeriodGroup {
	parentId: string;
	projectId: string;
	parent: Ticket | null;
	children: Ticket[];
}

function hasSummarizedInWindow(parentId: string, windowStart: number | null, windowEnd: number | null): boolean {
	try {
		const result = queryEvents({ scope: "ticket", scopeId: parentId, limit: 1000 });
		return result.events.some((event) => {
			const data = event.data ?? {};
			if (data.phase !== "summarized") return false;
			if (windowStart !== null && event.at <= windowStart) return false;
			if (windowEnd !== null && event.at > windowEnd) return false;
			return true;
		});
	} catch {
		return false;
	}
}

function inWindow(ticket: Ticket, windowStart: number | null, windowEnd: number | null): boolean {
	const stamps = [parseIsoMs(ticket.updated_at), parseIsoMs(ticket.created_at)].filter(
		(ms): ms is number => ms !== null,
	);
	if (stamps.length === 0) return windowStart === null && windowEnd === null;
	return stamps.some((ms) => {
		if (windowStart !== null && ms <= windowStart) return false;
		if (windowEnd !== null && ms > windowEnd) return false;
		return true;
	});
}

function collectPeriodGroups(
	store: Store,
	windowStart: number | null,
	windowEnd: number | null,
	desiredProjectId: string | null | undefined,
): PeriodGroup[] {
	let ids: string[] = [];
	try {
		ids = store.recentOrchestrationTicketIds(500);
	} catch {
		ids = [];
	}
	const groups: PeriodGroup[] = [];
	const seen = new Set<string>();
	for (const id of ids) {
		if (seen.has(id)) continue;
		seen.add(id);
		const ticket = readJson<Ticket>(path.join(store.ticketDir(id), "ticket.json"));
		if (!ticket) continue;
		const children = store.childrenOf(id);
		if (children.length === 0) continue;
		const projectId = projectIdOfTicket(ticket) ?? "global";
		if (desiredProjectId !== undefined) {
			const desired = desiredProjectId?.trim() || "global";
			if (projectId !== desired) continue;
		}
		const windowTouched =
			inWindow(ticket, windowStart, windowEnd) ||
			children.some((child) => inWindow(child, windowStart, windowEnd));
		if (!windowTouched) continue;
		const completed =
			children.every((child) => TERMINAL_TICKET_STATUSES.has(ticketStatusOf(child))) ||
			hasSummarizedInWindow(id, windowStart, windowEnd);
		if (!completed) continue;
		groups.push({ parentId: id, projectId, parent: ticket, children });
	}
	return groups;
}

/** 周期调度用：窗口内有哪些项目有已完成组（global 用 "global"）。 */
export function findPeriodicWorkProjects(options: {
	windowStart: number;
	windowEnd: number;
	workRoot?: string;
}): string[] {
	const workRoot = options.workRoot ?? chancellorWorkRoot();
	const store = new Store(workRoot);
	try {
		const groups = collectPeriodGroups(store, options.windowStart, options.windowEnd, undefined);
		return [...new Set(groups.map((group) => group.projectId))];
	} finally {
		store.close();
	}
}

export function buildEvidencePack(
	input: RetrospectiveRequestInput,
	deps: { workRoot?: string; now?: number } = {},
): RetrospectiveEvidence {
	const workRoot = deps.workRoot ?? chancellorWorkRoot();
	const store = new Store(workRoot);
	try {
		let tickets: Ticket[] = [];
		let parent: Ticket | null = null;
		let projectId = input.projectId?.trim() || null;
		if (input.subjectType === "ticket_group") {
			parent = readJson<Ticket>(path.join(store.ticketDir(input.subjectId), "ticket.json"));
			tickets = store.childrenOf(input.subjectId);
			if (!projectId) projectId = projectIdOfTicket(parent) ?? projectIdOfTicket(tickets[0]);
		} else if (input.subjectType === "period") {
			const desired = input.projectId?.trim() || input.subjectId?.trim() || "global";
			const groups = collectPeriodGroups(
				store,
				input.windowStart ?? null,
				input.windowEnd ?? null,
				desired,
			);
			tickets = groups.flatMap((group) => group.children);
			projectId = desired === "global" ? null : desired;
		} else if (input.subjectType === "milestone") {
			let milestoneProjectId: string | null = null;
			try {
				milestoneProjectId = getMilestoneRow(input.subjectId)?.projectId ?? null;
			} catch {
				milestoneProjectId = null;
			}
			if (!projectId) projectId = milestoneProjectId;
			let links: ReturnType<typeof listMilestoneLinkRows> = [];
			try {
				links = listMilestoneLinkRows(input.subjectId);
			} catch {
				links = [];
			}
			const seen = new Set<string>();
			let inferredProjectId: string | null = null;
			const noteProject = (ticket: Ticket | null): void => {
				if (inferredProjectId || !ticket) return;
				const found = projectIdOfTicket(ticket);
				if (found) inferredProjectId = found;
			};
			const addTicket = (ticket: Ticket | null): void => {
				if (!ticket) return;
				noteProject(ticket);
				if (seen.has(ticket.id)) return;
				seen.add(ticket.id);
				tickets.push(ticket);
			};
			const readTicket = (ticketId: string): Ticket | null =>
				readJson<Ticket>(path.join(store.ticketDir(ticketId), "ticket.json"));
			for (const link of links) {
				if (link.role === "root") {
					if (link.ticketId) {
						let children: Ticket[] = [];
						try {
							children = store.childrenOf(link.ticketId);
						} catch {
							children = [];
						}
						if (children.length > 0) {
							noteProject(readTicket(link.ticketId));
							for (const child of children) addTicket(child);
						} else {
							addTicket(readTicket(link.ticketId));
						}
					}
					if (link.groupId) {
						try {
							for (const member of store.ticketsInGroup(link.groupId)) addTicket(member);
						} catch {
							/* 读不到组按无成员 */
						}
					}
				} else if (link.role === "member") {
					if (link.ticketId) addTicket(readTicket(link.ticketId));
				} else if (link.role === "group") {
					if (link.groupId) {
						try {
							for (const member of store.ticketsInGroup(link.groupId)) addTicket(member);
						} catch {
							/* 读不到组按无成员 */
						}
					}
					if (link.ticketId) addTicket(readTicket(link.ticketId));
				}
			}
			if (!projectId) projectId = inferredProjectId ?? projectIdOfTicket(tickets[0]);
		}

		const noEvidenceCount = tickets.filter((child) => {
			const artifacts = readReportArtifacts(store, child.id);
			if (artifacts.length > 0) return false;
			try {
				const latest = latestVerification("ticket", child.id);
				if (latest && latest.status !== "passed") return false;
			} catch {
				/* 没检查表按旧口径 */
			}
			return true;
		}).length;

		const durations: number[] = [];
		for (const child of tickets) {
			const start = parseIsoMs(child.created_at);
			const end = parseIsoMs(child.updated_at);
			if (start !== null && end !== null && end >= start) durations.push(end - start);
		}
		const sortedDurations = [...durations].sort((a, b) => a - b);
		const p50 =
			sortedDurations.length === 0
				? null
				: sortedDurations[Math.floor((sortedDurations.length - 1) / 2)] ?? null;
		const totalDuration = durations.length > 0 ? durations.reduce((sum, ms) => sum + ms, 0) : null;

		const failuresMap = new Map<string, number>();
		const eventMap = new Map<string, number>();
		for (const ticket of tickets) {
			let events: ReturnType<typeof queryEvents>["events"] = [];
			try {
				events = queryEvents({ scope: "ticket", scopeId: ticket.id, limit: 1000 }).events;
			} catch {
				events = [];
			}
			for (const event of events) {
				const data = event.data ?? {};
				const phaseRaw = typeof data.phase === "string" ? data.phase : typeof data.status === "string" ? data.status : event.kind;
				const phase = clipChars(phaseRaw || event.kind, 60);
				const key = `ticket\u0000${phase}`;
				eventMap.set(key, (eventMap.get(key) ?? 0) + 1);
				if (event.kind === "error") failuresMap.set(phase, (failuresMap.get(phase) ?? 0) + 1);
			}
		}
		const failures = [...failuresMap.entries()]
			.map(([phase, count]) => ({ phase, count }))
			.sort((a, b) => a.phase.localeCompare(b.phase));
		const eventCounts = [...eventMap.entries()]
			.map(([key, count]) => {
				const [scope, phase] = key.split("\u0000");
				return { scope: scope ?? "ticket", phase: phase ?? "", count };
			})
			.sort((a, b) => a.scope.localeCompare(b.scope) || a.phase.localeCompare(b.phase));

		const artifacts: string[] = [];
		for (const child of tickets) {
			for (const item of readReportArtifacts(store, child.id)) {
				const text = clipChars(item, 200);
				if (text && !artifacts.includes(text)) artifacts.push(text);
				if (artifacts.length >= RETRO_ARTIFACTS_MAX) break;
			}
			if (artifacts.length >= RETRO_ARTIFACTS_MAX) break;
		}

		const evidence: RetrospectiveEvidence = {
			triggerKind: input.triggerKind,
			subjectType: input.subjectType,
			subjectId: input.subjectId,
			projectId,
			windowStart: input.windowStart ?? null,
			windowEnd: input.windowEnd ?? null,
			tickets: {
				total: tickets.length,
				terminal: tickets.filter((ticket) => TERMINAL_TICKET_STATUSES.has(ticketStatusOf(ticket))).length,
				failed: tickets.filter((ticket) => ticket.status === "failed" || ticket.status === "aborted").length,
				canceled: tickets.filter((ticket) => ticketCanceled(ticket)).length,
				noEvidence: noEvidenceCount,
				childTitles: tickets
					.slice(0, RETRO_CHILD_TITLES_MAX)
					.map((child) => firstLineOf(child.prompt, CHILD_PROMPT_TITLE_MAX))
					.filter(Boolean),
				durationsMs: { p50, total: totalDuration },
			},
			bill: collectBill(store, tickets),
			checks: collectChecks(tickets, input.subjectType === "milestone" ? input.subjectId : undefined),
			failures,
			artifacts,
			eventCounts,
			contractCandidates: collectContractCandidates(),
		};
		return evidence;
	} finally {
		store.close();
	}
}

/** 从父票 / 子票生成模板草稿（与前端 templateDraftFromOrchestration 同规则；最多 5 步）。 */
export function templateDraftFromTicketGroup(input: {
	parentPrompt?: string | null;
	children: Array<{
		ticketId: string;
		prompt: string;
		dependsOn?: string[];
		createdAt?: string | number | null;
	}>;
	projectId?: string | null;
}): CreateTaskTemplateRequest | null {
	const children = Array.isArray(input.children) ? input.children : [];
	if (children.length === 0) return null;
	const timeOf = (entry: (typeof children)[number]): number | null => {
		if (typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt)) return entry.createdAt;
		if (typeof entry.createdAt === "string") return parseIsoMs(entry.createdAt);
		return null;
	};
	const sorted = children
		.map((entry, index) => ({ entry, index }))
		.sort((a, b) => {
			const ta = timeOf(a.entry);
			const tb = timeOf(b.entry);
			if (ta !== null && tb !== null && ta !== tb) return ta - tb;
			return a.index - b.index;
		})
		.map((item) => item.entry)
		.slice(0, 5);
	const map = new Map<string, string>();
	const steps: CreateTaskTemplateRequest["steps"] = [];
	sorted.forEach((child, index) => {
		const ticketId = trimmedString(child.ticketId);
		const ref = String.fromCharCode(97 + index);
		const instructionRaw = trimmedString(child.prompt);
		const instruction = clipChars(instructionRaw, CHILD_PROMPT_INSTRUCTION_MAX) || `步骤 ${index + 1}`;
		const title = firstLineOf(instructionRaw, 40) || `步骤 ${index + 1}`;
		const dependsOn: string[] = [];
		for (const dep of child.dependsOn ?? []) {
			const depRef = map.get(trimmedString(dep));
			if (depRef && !dependsOn.includes(depRef)) dependsOn.push(depRef);
		}
		map.set(ticketId, ref);
		steps.push({ ref, title, instruction, doneWhen: "", writes: [], dependsOn });
	});
	return {
		name: firstLineOf(input.parentPrompt ?? "", 40) || "任务模板",
		description: "",
		...(input.projectId ? { project: input.projectId } : {}),
		steps,
	};
}

/** 手动触发前的校验：父票存在且组内至少有一张子票。 */
export function validateManualRetrospectiveSubject(
	subjectId: string,
	options: { workRoot?: string } = {},
): { ok: true; projectId: string | null } | { ok: false; message: string } {
	const id = trimmedString(subjectId);
	if (!id) return { ok: false, message: "subjectId 不能为空" };
	const workRoot = options.workRoot ?? chancellorWorkRoot();
	const store = new Store(workRoot);
	try {
		const parent = readJson<Ticket>(path.join(store.ticketDir(id), "ticket.json"));
		if (!parent) return { ok: false, message: "父票不存在" };
		const children = store.childrenOf(id);
		if (children.length === 0) return { ok: false, message: "这棵树里没有子票" };
		return { ok: true, projectId: projectIdOfTicket(parent) ?? projectIdOfTicket(children[0]) };
	} finally {
		store.close();
	}
}

/* ── 触发与生成编排 ─────────────────────────────────────────── */

function dedupeKeyOf(input: RetrospectiveRequestInput, now: number): string {
	if (input.dedupeKey?.trim()) return input.dedupeKey.trim();
	const subjectId = input.subjectId.trim();
	if (input.triggerKind === "parent_summary_end") return `parent_summary_end:${subjectId}`;
	if (input.triggerKind === "milestone_end") return `milestone_end:${subjectId}`;
	if (input.triggerKind === "periodic") {
		const project = input.projectId?.trim() || (subjectId && subjectId !== "global" ? subjectId : "global");
		const ymd = localDayKey(input.windowStart ?? now);
		return `periodic:${project}:${ymd}`;
	}
	const requestId = input.requestId?.trim();
	return `manual:${requestId || randomUUID()}`;
}

function requestKeyOf(input: RetrospectiveRequestInput, now: number): string {
	return dedupeKeyOf(input, now);
}

function logPrefix(id: string): string {
	return id.slice(0, 12);
}

async function runGenerationForRecord(
	record: RetrospectiveRecord,
	evidence: RetrospectiveEvidence,
	deps: RetrospectiveRequestDeps,
	now: number,
): Promise<RequestRetrospectiveResult> {
	const startedAt = Date.now();
	const useFaux = deps.faux === undefined ? isFaux() : deps.faux;
	let raw: string | null = null;
	let modelName = "faux/faux";
	if (useFaux) {
		raw = fauxRetrospectiveRaw(evidence);
	} else {
		const result = await completeRetrospectiveModel(
			{
				systemPrompt: RETROSPECTIVE_SYSTEM_PROMPT,
				userPrompt: buildRetrospectiveUserPrompt(evidence),
			},
			{ ...(deps.complete ? { complete: deps.complete } : {}) },
		);
		if (!result.ok) {
			try {
				markRetrospectiveFailed(record.id, { errorCode: result.error, evidence, now });
			} catch (error) {
				console.warn(
					`[retrospective] 标记失败状态异常 id=${logPrefix(record.id)}: ${errorSummary(error)}`,
				);
			}
			emitEvent({
				scope: "autonomy",
				scopeId: record.id,
				kind: "error",
				actor: "system",
				data: { phase: "retrospective_failed", trigger: record.triggerKind, error_code: result.error },
			});
			const latest = getRetrospective(record.id);
			return {
				ok: false,
				status: result.status,
				error: result.error,
				message: result.message,
				retrospective: latest ? projectionOfRetrospective(latest) : null,
			};
		}
		raw = result.raw;
		modelName = result.model;
	}
	const parsed = parseRetrospectiveJson(raw ?? "");
	const normalized =
		parsed === null ? null : normalizeRetrospectiveOutput(parsed, evidence);
	if (!normalized) {
		try {
			markRetrospectiveFailed(record.id, {
				errorCode: "retrospective_generation_failed",
				evidence,
				now,
			});
		} catch (error) {
			console.warn(`[retrospective] 标记失败状态异常 id=${logPrefix(record.id)}: ${errorSummary(error)}`);
		}
		console.warn(
			`[retrospective] 生成失败（invalid_output） id=${logPrefix(record.id)} ${Date.now() - startedAt}ms model=${modelName}`,
		);
		emitEvent({
			scope: "autonomy",
			scopeId: record.id,
			kind: "error",
			actor: "system",
			data: {
				phase: "retrospective_failed",
				trigger: record.triggerKind,
				error_code: "retrospective_generation_failed",
			},
		});
		const latest = getRetrospective(record.id);
		return {
			ok: false,
			status: 502,
			error: "retrospective_generation_failed",
			message: "复盘没生成出来，请稍后再试",
			retrospective: latest ? projectionOfRetrospective(latest) : null,
		};
	}
	try {
		updateRetrospectiveEvidence(record.id, evidence as unknown as RetrospectiveEvidenceLike, now);
		const ready = markRetrospectiveReady(record.id, {
			evidence: evidence as unknown as RetrospectiveEvidenceLike,
			narrative: normalized.narrative,
			model: modelName,
			suggestions: normalized.suggestions,
			now,
		});
		if (!ready) throw new Error("status_not_generating");
		const latest = getRetrospective(record.id);
		if (!latest) throw new Error("retrospective_missing_after_ready");
		console.log(
			`[retrospective] 复盘就绪 id=${logPrefix(record.id)} trigger=${record.triggerKind} suggestions=${normalized.suggestions.length} ${Date.now() - startedAt}ms model=${modelName}`,
		);
		emitEvent({
			scope: "autonomy",
			scopeId: record.id,
			kind: "state",
			actor: "system",
			data: {
				phase: "retrospective_ready",
				trigger: record.triggerKind,
				suggestions: normalized.suggestions.length,
			},
		});
		return {
			ok: true,
			skipped: false,
			created: true,
			retrospective: projectionOfRetrospective(latest),
		};
	} catch (error) {
		console.warn(
			`[retrospective] 落库失败 id=${logPrefix(record.id)}: ${errorSummary(error)}`,
		);
		try {
			markRetrospectiveFailed(record.id, {
				errorCode: "retrospective_generation_failed",
				evidence,
				now,
			});
		} catch {
			/* ignore */
		}
		const latest = getRetrospective(record.id);
		return {
			ok: false,
			status: 502,
			error: "retrospective_generation_failed",
			message: "复盘落库失败，请稍后再试",
			retrospective: latest ? projectionOfRetrospective(latest) : null,
		};
	}
}

/**
 * 统一内部入口：去重占位 → 收集证据 → 生成 / 落库 → 失败收口。
 * - `RETROSPECTIVE_ENABLED=false` 时直接 no-op，不读不写新表、不调模型；
 * - 重复 dedupe_key 直接返回已有卡（不重复调模型）。
 */
export async function requestRetrospective(
	input: RetrospectiveRequestInput,
	deps: RetrospectiveRequestDeps = {},
): Promise<RequestRetrospectiveResult> {
	if (!retrospectiveEnabled()) return { ok: true, skipped: true, reason: "disabled" };
	const now = Number.isFinite(deps.now) ? Math.floor(deps.now as number) : Date.now();
	const subjectId = trimmedString(input.subjectId);
	if (!subjectId) return { ok: true, skipped: true, reason: "no_subject" };
	const dedupeKey = dedupeKeyOf(input, now);
	const existing = getRetrospectiveByDedupe(dedupeKey);
	if (existing) {
		return {
			ok: true,
			skipped: false,
			created: false,
			retrospective: projectionOfRetrospective(existing),
		};
	}
	const evidence = buildEvidencePack(
		{ ...input, subjectId },
		{ ...(deps.workRoot ? { workRoot: deps.workRoot } : {}), now },
	);
	if (
		(input.subjectType === "period" || input.subjectType === "ticket_group") &&
		evidence.tickets.total === 0
	) {
		return { ok: true, skipped: true, reason: "no_work" };
	}
	const inserted = insertRetrospectivePlaceholder({
		dedupeKey,
		triggerKind: input.triggerKind,
		subjectType: input.subjectType,
		subjectId,
		projectId: evidence.projectId,
		windowStart: input.windowStart ?? null,
		windowEnd: input.windowEnd ?? null,
		evidence: evidence as unknown as RetrospectiveEvidenceLike,
		now,
	});
	if (!inserted.created) {
		return {
			ok: true,
			skipped: false,
			created: false,
			retrospective: projectionOfRetrospective(inserted.record),
		};
	}
	const result = await runGenerationForRecord(inserted.record, evidence, deps, now);
	return result;
}

/** 仅 failed 行可重试：CAS failed → generating，重新收集证据 + 重跑模型。 */
export async function retryRetrospective(
	id: string,
	deps: RetrospectiveRequestDeps = {},
): Promise<
	| { ok: true; retrospective: Retrospective }
	| {
			ok: false;
			status: 404 | 409 | 502 | 503;
			error: string;
			message: string;
			retrospective: Retrospective | null;
	  }
> {
	if (!retrospectiveEnabled()) {
		return { ok: false, status: 404, error: "retrospective_disabled", message: "复盘未开启", retrospective: null };
	}
	const now = Number.isFinite(deps.now) ? Math.floor(deps.now as number) : Date.now();
	const existing = getRetrospective(id);
	if (!existing) {
		return { ok: false, status: 404, error: "retrospective_not_found", message: "复盘不存在", retrospective: null };
	}
	if (existing.status !== "failed") {
		return {
			ok: false,
			status: 409,
			error: "not_retryable",
			message: "只有失败的复盘可以重试",
			retrospective: projectionOfRetrospective(existing),
		};
	}
	if (!markRetrospectiveRetrying(id, now)) {
		const latest = getRetrospective(id);
		return {
			ok: false,
			status: 409,
			error: "not_retryable",
			message: "只有失败的复盘可以重试",
			retrospective: latest ? projectionOfRetrospective(latest) : null,
		};
	}
	const retrying = getRetrospective(id);
	if (!retrying) {
		return { ok: false, status: 404, error: "retrospective_not_found", message: "复盘不存在", retrospective: null };
	}
	const evidence = buildEvidencePack(
		{
			triggerKind: retrying.triggerKind,
			subjectType: retrying.subjectType,
			subjectId: retrying.subjectId,
			projectId: retrying.projectId,
			windowStart: retrying.windowStart,
			windowEnd: retrying.windowEnd,
			dedupeKey: retrying.dedupeKey,
		},
		{ ...(deps.workRoot ? { workRoot: deps.workRoot } : {}), now },
	);
	const result = await runGenerationForRecord(retrying, evidence, deps, now);
	if (result.ok) {
		if (result.skipped) {
			return {
				ok: false,
				status: 502,
				error: "retrospective_generation_failed",
				message: "复盘没生成出来，请稍后再试",
				retrospective: null,
			};
		}
		return { ok: true, retrospective: result.retrospective };
	}
	return {
		ok: false,
		status: result.status,
		error: result.error,
		message: result.message,
		retrospective: result.retrospective,
	};
}

export { localDayKey, requestKeyOf };
