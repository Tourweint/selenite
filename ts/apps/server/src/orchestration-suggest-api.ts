/**
 * 阶段 2.7 自动拆解（半自动）建议端点（2026-12-20）。
 *
 * 挂在 `/api/v1/*` 鉴权之内（鉴权失败由既有中间件回 403 空体）：
 *   POST /api/v1/agent/orchestration/suggestions
 *   GET  /api/v1/agent/orchestration/suggestions/:id
 *   POST /api/v1/agent/orchestration/suggestions/:id/commit
 *   POST /api/v1/agent/orchestration/suggestions/:id/cancel
 *
 * 开关 `SPLIT_SUGGEST_ENABLED`（requires ORCHESTRATION_ENABLED）：关时 4 端点一律
 * 404 `split_suggest_disabled`，不读不写 `split_suggestions`。
 * 日志纪律：只记 id 前缀 / 条数 / 耗时 / 枚举 / 错误摘要（≤120 字），不记需求与建议正文。
 */

import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { z } from "zod";
import {
	CommitSplitSuggestionRequestSchema,
	CreateSplitSuggestionRequestSchema,
	type SplitSuggestion,
} from "@lifediary/shared";
import {
	splitSuggestEnabled,
	taskExecutorPickerEnabled,
	workerRuntime,
} from "@lifediary/core/flags";
import {
	beginSplitCancel,
	beginSplitCommit,
	failSplitCommit,
	finishSplitCommit,
	insertSplitSuggestion,
	readSplitSuggestion,
	type SplitSuggestionContext,
} from "./split-suggest-store.ts";
import {
	generateSplitSuggestion,
	SPLIT_SUGGEST_MAX_REQUIREMENT_CHARS,
	type SplitGenerationResult,
} from "./split-suggest.ts";
import {
	commitSplitTickets,
	validateSplitCommitItems,
	type CommitSplitTicketsDeps,
} from "./split-suggest-commit.ts";

type ErrorStatus = 400 | 404 | 409 | 410 | 502 | 503;

const UuidSchema = z.string().uuid();

export interface OrchestrationSuggestApiDeps {
	/** 测试注入：替换建议生成（生产默认走真实生成 / faux）。 */
	generate?: (
		input: { requirement: string; projectName?: string },
	) => Promise<SplitGenerationResult>;
	/** 测试注入：替换建票（生产默认走 createDirectTask）。 */
	createTask?: CommitSplitTicketsDeps["createTask"];
	/** 测试注入：替换建票失败后的父票取消（生产默认走 cancelTicketAction）。 */
	cancelTicket?: CommitSplitTicketsDeps["cancelTicket"];
}

function fail(
	c: { json: (body: unknown, status: ErrorStatus) => Response },
	status: ErrorStatus,
	error: string,
	message?: string,
): Response {
	return c.json({ ok: false, error, ...(message ? { message } : {}) }, status);
}

function errorSummary(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 120);
}

function storageUnavailable(c: { json: (body: unknown, status: ErrorStatus) => Response }, error: unknown): Response {
	console.warn(`[split-suggest] 存储读写失败: ${errorSummary(error)}`);
	return fail(c, 503, "storage_unavailable", "本地存储不可用，请稍后再试");
}

function isUuid(value: string): boolean {
	return UuidSchema.safeParse(value).success;
}

function rawFlagOff(value: string | undefined): boolean {
	const raw = (value ?? "").trim().toLowerCase();
	return raw === "false" || raw === "0" || raw === "off";
}

/** 拆解开关本身（SPLIT / ORCHESTRATION / CHANCELLOR）没有被显式关掉；只用于区分 WORKER_RUNTIME=off。 */
function splitSwitchNotExplicitlyOff(env: NodeJS.ProcessEnv = process.env): boolean {
	return (
		!rawFlagOff(env.SPLIT_SUGGEST_ENABLED) &&
		!rawFlagOff(env.ORCHESTRATION_ENABLED) &&
		!rawFlagOff(env.CHANCELLOR_ENABLED)
	);
}

export function mountOrchestrationSuggestApi(
	app: Hono,
	deps: OrchestrationSuggestApiDeps = {},
): void {
	const generate = deps.generate ?? generateSplitSuggestion;

	app.post("/api/v1/agent/orchestration/suggestions", async (c) => {
		if (!splitSuggestEnabled()) {
			return fail(c, 404, "split_suggest_disabled", "自动拆解未开启");
		}
		const parsed = CreateSplitSuggestionRequestSchema.safeParse(
			await c.req.json().catch(() => null),
		);
		if (!parsed.success) {
			return fail(c, 400, "bad_request", "请求字段不合法");
		}
		const requirement = parsed.data.requirement.trim();
		if (!requirement) {
			return fail(c, 400, "bad_request", "requirement 不能为空");
		}
		if ([...requirement].length > SPLIT_SUGGEST_MAX_REQUIREMENT_CHARS) {
			return fail(
				c,
				400,
				"bad_request",
				`requirement 不能超过 ${SPLIT_SUGGEST_MAX_REQUIREMENT_CHARS} 字`,
			);
		}
		const project = (parsed.data.project ?? "").trim();
		const pickerOn = taskExecutorPickerEnabled();
		const context: SplitSuggestionContext = {};
		if (pickerOn) {
			const executor = (parsed.data.executor ?? "").trim();
			const model = (parsed.data.model ?? "").trim();
			const providerId = (parsed.data.providerId ?? "").trim();
			if (executor) context.executor = executor;
			if (model) context.model = model;
			if (providerId) context.providerId = providerId;
		}
		if (project) context.projectName = project;

		let generated: SplitGenerationResult;
		try {
			generated = await generate({
				requirement,
				...(project ? { projectName: project } : {}),
			});
		} catch (error) {
			console.warn(`[split-suggest] 生成异常: ${errorSummary(error)}`);
			return fail(c, 502, "suggestion_generation_failed", "拆解建议没生成出来，请稍后再试");
		}
		if (!generated.ok) {
			return fail(c, generated.status, generated.error, generated.message);
		}

		let suggestion: SplitSuggestion;
		try {
			suggestion = insertSplitSuggestion({
				suggestionId: generated.suggestion.suggestionId,
				draftId: parsed.data.draftId ?? null,
				projectId: project || null,
				requirement,
				context,
				items: generated.suggestion.items,
				risks: generated.suggestion.risks,
				estimatedConcurrency: generated.suggestion.estimatedConcurrency,
			});
		} catch (error) {
			return storageUnavailable(c, error);
		}
		return c.json({ ok: true, suggestion }, 201);
	});

	app.get("/api/v1/agent/orchestration/suggestions/:id", (c) => {
		if (!splitSuggestEnabled()) {
			return fail(c, 404, "split_suggest_disabled", "自动拆解未开启");
		}
		const id = c.req.param("id").trim();
		if (!isUuid(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid");
		let record;
		try {
			record = readSplitSuggestion(id);
		} catch (error) {
			return storageUnavailable(c, error);
		}
		if (!record) return fail(c, 404, "suggestion_not_found", "建议不存在");
		if (record.suggestion.status === "expired") {
			return fail(c, 410, "suggestion_expired", "拆解建议已过期，请重新生成");
		}
		return c.json({ ok: true, suggestion: record.suggestion });
	});

	app.post("/api/v1/agent/orchestration/suggestions/:id/commit", async (c) => {
		const dispatchOff = workerRuntime() === "off";
		if (!splitSuggestEnabled()) {
			// 仓内机制：WORKER_RUNTIME=off 会让父子门链上的 CHANCELLOR/ORCHESTRATION 生效值变关。
			// 但方案 §六要求建票时 WORKER_RUNTIME=off 走 503 dispatch_disabled（沿用建票端点口径）：
			// 只要拆解开关本身未被显式关掉，就按「派活关闭」拒绝而不是伪装成「拆解未开启」。
			if (dispatchOff && splitSwitchNotExplicitlyOff()) {
				return fail(c, 503, "dispatch_disabled", "派活未开启");
			}
			return fail(c, 404, "split_suggest_disabled", "自动拆解未开启");
		}
		const id = c.req.param("id").trim();
		if (!isUuid(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid");
		const parsed = CommitSplitSuggestionRequestSchema.safeParse(
			await c.req.json().catch(() => null),
		);
		if (!parsed.success) {
			return fail(c, 400, "bad_request", "请求字段不合法");
		}
		if (dispatchOff) {
			return fail(c, 503, "dispatch_disabled", "派活未开启");
		}

		let record;
		try {
			record = readSplitSuggestion(id);
		} catch (error) {
			return storageUnavailable(c, error);
		}
		if (!record) return fail(c, 404, "suggestion_not_found", "建议不存在");
		if (record.suggestion.status === "expired") {
			return fail(c, 410, "suggestion_expired", "拆解建议已过期，请重新生成");
		}
		if (record.suggestion.status === "committed") {
			return fail(c, 409, "suggestion_already_committed", "这条建议已经确认建票");
		}
		if (record.suggestion.status !== "pending") {
			return fail(c, 409, "suggestion_not_pending", "这条建议已取消或已失败，不能再确认");
		}

		const validated = validateSplitCommitItems(parsed.data.items, record.suggestion.items);
		if (!validated.ok) {
			return fail(c, 400, validated.error, validated.message);
		}

		const now = Date.now();
		const commitToken = randomUUID();
		let cas;
		try {
			cas = beginSplitCommit(id, now, commitToken);
		} catch (error) {
			return storageUnavailable(c, error);
		}
		if (cas.kind !== "won") {
			switch (cas.kind) {
				case "not_found":
					return fail(c, 404, "suggestion_not_found", "建议不存在");
				case "expired":
					return fail(c, 410, "suggestion_expired", "拆解建议已过期，请重新生成");
				case "already_committed":
					return fail(c, 409, "suggestion_already_committed", "这条建议已经确认建票");
				default:
					return fail(c, 409, "suggestion_not_pending", "这条建议已取消或已失败，不能再确认");
			}
		}

		const built = await commitSplitTickets(
			{
				suggestionId: id,
				requirement: record.suggestion.requirement,
				projectId: record.projectId,
				context: record.context,
				items: validated.items,
			},
			{ createTask: deps.createTask, cancelTicket: deps.cancelTicket },
		);
		if (!built.ok) {
			try {
				failSplitCommit(id, commitToken, "ticket_creation_failed", Date.now());
			} catch (error) {
				console.warn(`[split-suggest] 回写建票失败状态异常: ${errorSummary(error)}`);
			}
			return fail(c, 502, "ticket_creation_failed", built.message);
		}
		try {
			const written = finishSplitCommit(id, commitToken, built.result, Date.now());
			if (!written) throw new Error("commit_result_not_written");
		} catch (error) {
			return storageUnavailable(c, error);
		}
		return c.json({
			ok: true,
			status: "committed",
			parentTicketId: built.parentTicketId,
			tickets: built.tickets,
			conversationId: built.conversationId,
		});
	});

	app.post("/api/v1/agent/orchestration/suggestions/:id/cancel", (c) => {
		if (!splitSuggestEnabled()) {
			return fail(c, 404, "split_suggest_disabled", "自动拆解未开启");
		}
		const id = c.req.param("id").trim();
		if (!isUuid(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid");
		let result;
		try {
			result = beginSplitCancel(id, Date.now());
		} catch (error) {
			return storageUnavailable(c, error);
		}
		if (result.kind === "won" || result.kind === "already_canceled") {
			return c.json({ ok: true, status: "canceled" });
		}
		switch (result.kind) {
			case "not_found":
				return fail(c, 404, "suggestion_not_found", "建议不存在");
			case "expired":
				return fail(c, 410, "suggestion_expired", "拆解建议已过期，请重新生成");
			case "already_committed":
				return fail(c, 409, "suggestion_already_committed", "这条建议已经确认建票");
			default:
				return fail(c, 409, "suggestion_not_pending", "这条建议已取消或已失败");
		}
	});
}
