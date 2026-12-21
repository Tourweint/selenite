/**
 * 阶段 4.3 复盘与改进：人工确认后的三类沉淀写入（2026-12-20）。
 *
 * 所有写入只在人点「确认」后发生：
 * - memory_preference：写一条 global preference（source=retrospective），不自动升契约；
 * - memory_contract：只允许证据包候选里的 preference，实时复核 3.1 证据门槛后走既有 promote；
 * - skill：复用技能写入规则写入可写主目录（不覆盖同名），默认不启用；
 * - task_template：复用 2.6 normalizeTaskTemplateInput / insertTaskTemplate，source=retrospective。
 * CAS + 幂等 + 失败回滚；日志只记 id 前缀 / 枚举 / 错误摘要（≤120 字）。
 */

import { randomUUID } from "node:crypto";
import type {
	RetrospectiveSuggestion,
	RetrospectiveSuggestionResult,
} from "@lifediary/shared";
import { evaluatePromotionEvidence, PROMOTION_SCOPE } from "@lifediary/memory";
import { memoryEngine, refreshSkillStore } from "@lifediary/agent/agent/assist.ts";
import { projectsStore } from "@lifediary/agent/projects.ts";
import { flagEnabled, taskTemplatesEnabled } from "@lifediary/core/flags";
import {
	SKILL_NAME,
	contentProblem,
	getSkillState,
	writeNewSkillFile,
} from "@lifediary/skills";
import { activeBank } from "./memory-bank.ts";
import { normalizeTaskTemplateInput } from "./task-templates.ts";
import { insertTaskTemplate } from "./task-templates-store.ts";
import {
	claimSuggestionConfirm,
	finishSuggestionConfirm,
	getRetrospective,
	getSuggestionForRetrospective,
	markSuggestionStale,
	projectionOfSuggestion,
	rejectSuggestionCas,
	revertSuggestionConfirm,
	type StoredRetrospectiveSuggestion,
} from "./retrospectives-store.ts";

export type SuggestionActionResult =
	| {
			ok: true;
			suggestion: RetrospectiveSuggestion;
			result: RetrospectiveSuggestionResult;
			idempotent: boolean;
	  }
	| {
			ok: false;
			status: 400 | 404 | 409 | 502 | 503;
			error: string;
			message: string;
			suggestion?: RetrospectiveSuggestion;
	  };

function errorSummary(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 120);
}

function projectExists(projectId: string): boolean {
	try {
		return projectsStore().listProjects(true).some((project) => project.id === projectId);
	} catch {
		return false;
	}
}

function memoryReady(): boolean {
	return flagEnabled("MEMORY_ENABLED") && Boolean(memoryEngine);
}

function fail(
	status: 400 | 404 | 409 | 502 | 503,
	error: string,
	message: string,
	suggestion?: StoredRetrospectiveSuggestion,
): SuggestionActionResult {
	return {
		ok: false,
		status,
		error,
		message,
		...(suggestion ? { suggestion: projectionOfSuggestion(suggestion) } : {}),
	};
}

function okResult(
	suggestion: StoredRetrospectiveSuggestion | RetrospectiveSuggestion,
	result: RetrospectiveSuggestionResult,
	idempotent: boolean,
): SuggestionActionResult {
	const projection =
		"suggestionId" in suggestion ? suggestion : projectionOfSuggestion(suggestion);
	return {
		ok: true,
		suggestion: { ...projection, status: "confirmed", result },
		result,
		idempotent,
	};
}

function sourceStillEligible(sourceMemoryId: string): boolean {
	const engine = memoryEngine;
	if (!engine) return false;
	const source = engine.getRecord(sourceMemoryId);
	if (!source) return false;
	if (source.kind !== "preference") return false;
	if (source.scope !== PROMOTION_SCOPE) return false;
	if (source.veracity !== "stated") return false;
	if (source.supersededBy !== null && source.supersededBy !== undefined) return false;
	if (source.archivedAt) return false;
	return evaluatePromotionEvidence(source, {
		targetKind: "contract",
		scope: PROMOTION_SCOPE,
	}).eligible;
}

export async function confirmRetrospectiveSuggestion(input: {
	retrospectiveId: string;
	suggestionId: string;
	enable?: boolean;
	now?: number;
}): Promise<SuggestionActionResult> {
	const now = Number.isFinite(input.now) ? Math.floor(input.now as number) : Date.now();
	const retro = getRetrospective(input.retrospectiveId);
	if (!retro) return fail(404, "retrospective_not_found", "复盘不存在");
	const current = getSuggestionForRetrospective(input.retrospectiveId, input.suggestionId);
	if (!current) return fail(404, "suggestion_not_found", "建议不存在");
	if (current.status === "confirmed" && current.result) {
		return okResult(current, current.result, true);
	}
	if (current.status === "rejected") {
		return fail(409, "already_rejected", "这条建议已经暂不处理", current);
	}
	if (current.status === "stale") {
		return fail(409, "stale", "这条建议已失效", current);
	}
	const kind = current.kind;
	// 能力开关先判：关着时建议保持 pending（不落目标、不改状态）。
	if (kind === "memory_preference") {
		if (!memoryReady()) return fail(404, "memory_disabled", "记忆未启用（MEMORY_ENABLED=false）", current);
		if (activeBank() === "external") return fail(409, "external_bank", "当前使用外部记忆库，不写复盘沉淀", current);
	} else if (kind === "memory_contract") {
		if (!memoryReady()) return fail(404, "memory_disabled", "记忆未启用（MEMORY_ENABLED=false）", current);
		if (!flagEnabled("MEMORY_PROMOTION_ENABLED")) {
			return fail(404, "promotion_disabled", "记忆晋升未启用（MEMORY_PROMOTION_ENABLED=false）", current);
		}
		if (activeBank() === "external") return fail(409, "external_bank", "当前使用外部记忆库，不写复盘沉淀", current);
		if (current.payload.kind !== "memory_contract") return fail(400, "bad_request", "建议内容不合法", current);
		if (!sourceStillEligible(current.payload.sourceMemoryId)) {
			markSuggestionStale(input.retrospectiveId, input.suggestionId, now);
			return fail(409, "stale", "源记忆已失效或不再满足晋升门槛", current);
		}
	} else if (kind === "task_template") {
		if (!taskTemplatesEnabled()) {
			return fail(404, "task_templates_disabled", "任务模板未开启", current);
		}
		if (current.payload.kind !== "task_template") return fail(400, "bad_request", "建议内容不合法", current);
		const normalized = normalizeTaskTemplateInput(current.payload.template, { projectExists });
		if (!normalized.ok) return fail(400, "bad_request", normalized.message, current);
	} else if (kind === "skill") {
		if (current.payload.kind !== "skill") return fail(400, "bad_request", "建议内容不合法", current);
		if (!SKILL_NAME.test(current.payload.name)) return fail(400, "bad_request", "技能名不合法", current);
		const problem = contentProblem(current.payload.content);
		if (problem) return fail(400, "bad_request", problem, current);
	}

	const claim = claimSuggestionConfirm(input.retrospectiveId, input.suggestionId, now);
	if (claim.kind !== "won") {
		if (claim.kind === "not_found") return fail(404, "suggestion_not_found", "建议不存在");
		if (claim.kind === "already_confirmed") {
			return okResult(claim.suggestion, claim.suggestion.result!, true);
		}
		if (claim.kind === "rejected") return fail(409, "already_rejected", "这条建议已经暂不处理", claim.suggestion);
		if (claim.kind === "stale") return fail(409, "stale", "这条建议已失效", claim.suggestion);
		// 并发确认占位中：短暂等待首次结果，拿不到返回 409。
		for (let attempt = 0; attempt < 20; attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			const latest = getSuggestionForRetrospective(input.retrospectiveId, input.suggestionId);
			if (latest?.status === "confirmed" && latest.result) {
				return okResult(latest, latest.result, true);
			}
		}
		return fail(409, "confirm_in_progress", "这条建议正在确认中，请稍后再试", current);
	}

	const rollback = (): void => {
		try {
			revertSuggestionConfirm(input.retrospectiveId, input.suggestionId, Date.now());
		} catch (error) {
			console.warn(
				`[retrospective] 回滚确认占位失败 id=${input.suggestionId.slice(0, 12)}: ${errorSummary(error)}`,
			);
		}
	};

	let result: RetrospectiveSuggestionResult;
	if (kind === "memory_preference") {
		if (current.payload.kind !== "memory_preference") {
			rollback();
			return fail(400, "bad_request", "建议内容不合法", current);
		}
		const engine = memoryEngine;
		if (!engine) {
			rollback();
			return fail(404, "memory_disabled", "记忆未启用（MEMORY_ENABLED=false）", current);
		}
		try {
			const record = engine.remember({
				kind: "preference",
				scope: { type: "global" },
				content: current.payload.content,
				veracity: "stated",
				source: "retrospective",
			});
			result = { type: "memory", recordId: record.id };
		} catch (error) {
			rollback();
			console.warn(
				`[retrospective] 记忆偏好写入失败 id=${input.suggestionId.slice(0, 12)}: ${errorSummary(error)}`,
			);
			return fail(502, "memory_write_failed", "记忆写入失败，请稍后重试", current);
		}
	} else if (kind === "memory_contract") {
		if (current.payload.kind !== "memory_contract") {
			rollback();
			return fail(400, "bad_request", "建议内容不合法", current);
		}
		const engine = memoryEngine;
		if (!engine) {
			rollback();
			return fail(404, "memory_disabled", "记忆未启用（MEMORY_ENABLED=false）", current);
		}
		if (!sourceStillEligible(current.payload.sourceMemoryId)) {
			rollback();
			markSuggestionStale(input.retrospectiveId, input.suggestionId, Date.now());
			return fail(409, "stale", "源记忆已失效或不再满足晋升门槛", current);
		}
		const promoted = engine.promote(current.payload.sourceMemoryId, "contract", {
			confirmedBy: "user",
			sourceIds: [current.payload.sourceMemoryId],
			note: `retrospective:${input.retrospectiveId}`,
		});
		if (!promoted.ok) {
			rollback();
			if (promoted.error === "not_found" || promoted.error === "not_eligible") {
				markSuggestionStale(input.retrospectiveId, input.suggestionId, Date.now());
				return fail(409, "stale", "源记忆已失效或不再满足晋升门槛", current);
			}
			return fail(502, "promotion_failed", "晋升写入失败，请稍后重试", current);
		}
		result = { type: "memory", recordId: promoted.record.id };
		const finished = finishSuggestionConfirm(
			input.retrospectiveId,
			input.suggestionId,
			result,
			Date.now(),
		);
		if (!finished) {
			try {
				engine.archive(promoted.record.id, null);
				engine.restore(promoted.supersededSourceId ?? current.payload.sourceMemoryId);
			} catch (error) {
				console.warn(`[retrospective] 晋升并发补偿失败: ${errorSummary(error)}`);
			}
			const latest = getSuggestionForRetrospective(input.retrospectiveId, input.suggestionId);
			if (latest?.status === "confirmed" && latest.result) {
				return okResult(latest, latest.result, true);
			}
			rollback();
			return fail(502, "promotion_failed", "晋升写入失败，请稍后重试", current);
		}
		console.log(
			`[retrospective] 记忆契约已确认 retro=${input.retrospectiveId.slice(0, 12)} suggestion=${input.suggestionId.slice(0, 12)}`,
		);
		return okResult(
			{ ...current, status: "confirmed", result, decidedAt: now },
			result,
			false,
		);
	} else if (kind === "skill") {
		if (current.payload.kind !== "skill") {
			rollback();
			return fail(400, "bad_request", "建议内容不合法", current);
		}
		const written = writeNewSkillFile({
			name: current.payload.name,
			content: current.payload.content,
		});
		if (!written.ok) {
			rollback();
			if (written.code === "name_conflict") {
				return fail(409, "name_conflict", written.message, current);
			}
			if (written.code === "bad_request") return fail(400, "bad_request", written.message, current);
			return fail(502, "skill_write_failed", written.message, current);
		}
		if (input.enable === true) {
			try {
				getSkillState().setEnabled(written.name, true);
			} catch (error) {
				console.warn(
					`[retrospective] 技能启用位写入失败 name=${written.name}: ${errorSummary(error)}`,
				);
			}
		}
		try {
			refreshSkillStore();
		} catch {
			/* 刷新失败不影响文件落盘；下一个会话会重扫 */
		}
		result = { type: "skill", name: written.name };
	} else {
		if (current.payload.kind !== "task_template") {
			rollback();
			return fail(400, "bad_request", "建议内容不合法", current);
		}
		const normalized = normalizeTaskTemplateInput(current.payload.template, { projectExists });
		if (!normalized.ok) {
			rollback();
			return fail(400, "bad_request", normalized.message, current);
		}
		try {
			const saved = insertTaskTemplate({
				templateId: randomUUID(),
				...normalized.value,
				source: "retrospective",
				createdAt: now,
				updatedAt: now,
			});
			result = { type: "task_template", templateId: saved.templateId };
		} catch (error) {
			rollback();
			console.warn(
				`[retrospective] 模板写入失败 id=${input.suggestionId.slice(0, 12)}: ${errorSummary(error)}`,
			);
			return fail(502, "template_write_failed", "模板写入失败，请稍后重试", current);
		}
	}

	const finished = finishSuggestionConfirm(
		input.retrospectiveId,
		input.suggestionId,
		result,
		Date.now(),
	);
	if (!finished) {
		const latest = getSuggestionForRetrospective(input.retrospectiveId, input.suggestionId);
		if (latest?.status === "confirmed" && latest.result) {
			return okResult(latest, latest.result, true);
		}
		rollback();
		return fail(502, "confirm_finish_failed", "确认状态写入失败，请稍后重试", current);
	}
	console.log(
		`[retrospective] 建议已确认 retro=${input.retrospectiveId.slice(0, 12)} suggestion=${input.suggestionId.slice(0, 12)} kind=${kind}`,
	);
	return okResult({ ...current, status: "confirmed", result, decidedAt: now }, result, false);
}

export function rejectRetrospectiveSuggestion(input: {
	retrospectiveId: string;
	suggestionId: string;
	now?: number;
}):
	| { ok: true; suggestionId: string; status: "rejected" }
	| { ok: false; status: 404 | 409; error: string; message: string } {
	const now = Number.isFinite(input.now) ? Math.floor(input.now as number) : Date.now();
	const retro = getRetrospective(input.retrospectiveId);
	if (!retro) return { ok: false, status: 404, error: "retrospective_not_found", message: "复盘不存在" };
	const current = getSuggestionForRetrospective(input.retrospectiveId, input.suggestionId);
	if (!current) return { ok: false, status: 404, error: "suggestion_not_found", message: "建议不存在" };
	if (current.status === "confirmed") {
		return { ok: false, status: 409, error: "already_confirmed", message: "这条建议已经确认" };
	}
	if (current.status === "stale") {
		return { ok: false, status: 409, error: "stale", message: "这条建议已失效" };
	}
	if (current.status === "rejected") {
		return { ok: true, suggestionId: input.suggestionId, status: "rejected" };
	}
	const rejected = rejectSuggestionCas(input.retrospectiveId, input.suggestionId, now);
	if (rejected === "won" || rejected === "already_rejected") {
		console.log(
			`[retrospective] 建议暂不 retro=${input.retrospectiveId.slice(0, 12)} suggestion=${input.suggestionId.slice(0, 12)}`,
		);
		return { ok: true, suggestionId: input.suggestionId, status: "rejected" };
	}
	if (rejected === "already_confirmed") {
		return { ok: false, status: 409, error: "already_confirmed", message: "这条建议已经确认" };
	}
	if (rejected === "not_found") {
		return { ok: false, status: 404, error: "suggestion_not_found", message: "建议不存在" };
	}
	return { ok: false, status: 409, error: "stale", message: "这条建议已失效" };
}
