/**
 * 阶段 4.3 复盘与改进端点（2026-12-20）。
 *
 * 挂在 `/api/v1/*` 鉴权之内（鉴权失败 403 空体）：
 *   GET  /api/v1/agent/retrospectives[?project=&status=&limit=&includeDismissed=1]
 *   GET  /api/v1/agent/retrospectives/:id
 *   POST /api/v1/agent/retrospectives
 *   POST /api/v1/agent/retrospectives/:id/suggestions/:sid/confirm
 *   POST /api/v1/agent/retrospectives/:id/suggestions/:sid/reject
 *   POST /api/v1/agent/retrospectives/:id/dismiss
 *   POST /api/v1/agent/retrospectives/:id/retry
 *
 * 开关 `RETROSPECTIVE_ENABLED` 关 → 7 端点一律 404 `retrospective_disabled`，不读不写新表。
 * 日志纪律：只记 id 前缀 / 条数 / 枚举 / 错误摘要（≤120 字），不记叙事与建议正文。
 */

import type { Hono } from "hono";
import {
	ConfirmRetrospectiveSuggestionRequestSchema,
	CreateRetrospectiveRequestSchema,
	type RetrospectiveStatus,
} from "@lifediary/shared";
import { retrospectiveEnabled } from "@lifediary/core/flags";
import {
	dismissRetrospective,
	getRetrospective,
	listRetrospectives,
	projectionOfRetrospective,
} from "./retrospectives-store.ts";
import {
	requestRetrospective,
	retryRetrospective,
	validateManualRetrospectiveSubject,
	type RetrospectiveRequestDeps,
} from "./retrospectives.ts";
import {
	confirmRetrospectiveSuggestion,
	rejectRetrospectiveSuggestion,
} from "./retrospectives-actions.ts";

type ErrorStatus = 400 | 404 | 409 | 502 | 503;

export interface RetrospectiveApiDeps {
	requestDeps?: RetrospectiveRequestDeps;
	now?: () => number;
}

const UUID_V4_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES = new Set<RetrospectiveStatus>(["generating", "ready", "dismissed", "failed"]);

function isUuidV4(value: string): boolean {
	return UUID_V4_RE.test(value);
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

function storageUnavailable(
	c: { json: (body: unknown, status: ErrorStatus) => Response },
	error: unknown,
	where: string,
): Response {
	console.warn(`[retrospective] 存储读写失败（${where}）: ${errorSummary(error)}`);
	return fail(c, 503, "storage_unavailable", "本地存储不可用，请稍后再试");
}

export function mountRetrospectiveApi(app: Hono, deps: RetrospectiveApiDeps = {}): void {
	const now = deps.now ?? (() => Date.now());

	app.get("/api/v1/agent/retrospectives", (c) => {
		if (!retrospectiveEnabled()) return fail(c, 404, "retrospective_disabled", "复盘未开启");
		const project = (c.req.query("project") ?? "").trim();
		const statusRaw = (c.req.query("status") ?? "").trim();
		if (statusRaw && !STATUSES.has(statusRaw as RetrospectiveStatus)) {
			return fail(c, 400, "bad_request", "status 不合法");
		}
		const limitRaw = (c.req.query("limit") ?? "").trim();
		let limit = 50;
		if (limitRaw) {
			const parsed = Number(limitRaw);
			if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
				return fail(c, 400, "bad_request", "limit 必须是 1–100 的整数");
			}
			limit = parsed;
		}
		const includeDismissed =
			c.req.query("includeDismissed") === "1" || c.req.query("includeDismissed") === "true";
		try {
			const rows = listRetrospectives({
				...(project ? { projectId: project } : {}),
				...(statusRaw ? { status: statusRaw as RetrospectiveStatus } : {}),
				includeDismissed,
				limit,
			});
			return c.json({ ok: true, retrospectives: rows.map(projectionOfRetrospective) });
		} catch (error) {
			return storageUnavailable(c, error, "list");
		}
	});

	app.get("/api/v1/agent/retrospectives/:id", (c) => {
		if (!retrospectiveEnabled()) return fail(c, 404, "retrospective_disabled", "复盘未开启");
		const id = c.req.param("id").trim();
		if (!isUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		try {
			const row = getRetrospective(id);
			if (!row) return fail(c, 404, "retrospective_not_found", "复盘不存在");
			return c.json({ ok: true, retrospective: projectionOfRetrospective(row) });
		} catch (error) {
			return storageUnavailable(c, error, "get");
		}
	});

	app.post("/api/v1/agent/retrospectives", async (c) => {
		if (!retrospectiveEnabled()) return fail(c, 404, "retrospective_disabled", "复盘未开启");
		const raw = await c.req.json().catch(() => null);
		if (
			raw &&
			typeof raw === "object" &&
			!Array.isArray(raw) &&
			"triggerKind" in raw &&
			(raw as { triggerKind?: unknown }).triggerKind !== "manual"
		) {
			// 4.1 里程碑实体尚未落地：公开端点不接受 milestone_end（避免假功能）。
			return fail(c, 400, "bad_request", "公开端点只支持手动触发");
		}
		const parsed = CreateRetrospectiveRequestSchema.safeParse(raw);
		if (!parsed.success) return fail(c, 400, "bad_request", "请求字段不合法");
		const subjectId = parsed.data.subjectId.trim();
		if (!subjectId) return fail(c, 400, "bad_request", "subjectId 不能为空");
		const workRoot = deps.requestDeps?.workRoot;
		const checked = validateManualRetrospectiveSubject(subjectId, {
			...(workRoot ? { workRoot } : {}),
		});
		if (!checked.ok) return fail(c, 400, "bad_request", checked.message);
		const requestProject = (parsed.data.project ?? "").trim();
		const projectId = requestProject || checked.projectId;
		const at = now();
		try {
			const result = await requestRetrospective(
				{
					triggerKind: "manual",
					subjectType: "ticket_group",
					subjectId,
					...(projectId ? { projectId } : {}),
					...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
				},
				{ ...(deps.requestDeps ?? {}), now: at },
			);
			if (result.ok) {
				if (result.skipped) return fail(c, 400, "bad_request", "没有可复盘的工作");
				return c.json({ ok: true, retrospective: result.retrospective }, 201);
			}
			return fail(c, result.status, result.error, result.message);
		} catch (error) {
			return storageUnavailable(c, error, "manual-create");
		}
	});

	app.post("/api/v1/agent/retrospectives/:id/suggestions/:sid/confirm", async (c) => {
		if (!retrospectiveEnabled()) return fail(c, 404, "retrospective_disabled", "复盘未开启");
		const id = c.req.param("id").trim();
		const sid = c.req.param("sid").trim();
		if (!isUuidV4(id) || !isUuidV4(sid)) {
			return fail(c, 400, "bad_request", "id / sid 必须是合法 uuid v4");
		}
		const rawBody = await c.req.json().catch(() => null);
		if (rawBody !== null && (typeof rawBody !== "object" || Array.isArray(rawBody))) {
			return fail(c, 400, "bad_request", "请求字段不合法");
		}
		const parsed = ConfirmRetrospectiveSuggestionRequestSchema.safeParse(rawBody ?? {});
		if (!parsed.success) return fail(c, 400, "bad_request", "请求字段不合法");
		try {
			const result = await confirmRetrospectiveSuggestion({
				retrospectiveId: id,
				suggestionId: sid,
				...(parsed.data.enable === true ? { enable: true } : {}),
				now: now(),
			});
			if (!result.ok) return fail(c, result.status, result.error, result.message);
			return c.json({ ok: true, suggestion: result.suggestion, result: result.result });
		} catch (error) {
			return storageUnavailable(c, error, "confirm");
		}
	});

	app.post("/api/v1/agent/retrospectives/:id/suggestions/:sid/reject", (c) => {
		if (!retrospectiveEnabled()) return fail(c, 404, "retrospective_disabled", "复盘未开启");
		const id = c.req.param("id").trim();
		const sid = c.req.param("sid").trim();
		if (!isUuidV4(id) || !isUuidV4(sid)) {
			return fail(c, 400, "bad_request", "id / sid 必须是合法 uuid v4");
		}
		try {
			const result = rejectRetrospectiveSuggestion({
				retrospectiveId: id,
				suggestionId: sid,
				now: now(),
			});
			if (!result.ok) return fail(c, result.status, result.error, result.message);
			return c.json({ ok: true, suggestionId: result.suggestionId, status: "rejected" });
		} catch (error) {
			return storageUnavailable(c, error, "reject");
		}
	});

	app.post("/api/v1/agent/retrospectives/:id/dismiss", (c) => {
		if (!retrospectiveEnabled()) return fail(c, 404, "retrospective_disabled", "复盘未开启");
		const id = c.req.param("id").trim();
		if (!isUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		try {
			const result = dismissRetrospective(id, now());
			if (result === "not_found") return fail(c, 404, "retrospective_not_found", "复盘不存在");
			return c.json({ ok: true, retrospectiveId: id, status: "dismissed" });
		} catch (error) {
			return storageUnavailable(c, error, "dismiss");
		}
	});

	app.post("/api/v1/agent/retrospectives/:id/retry", async (c) => {
		if (!retrospectiveEnabled()) return fail(c, 404, "retrospective_disabled", "复盘未开启");
		const id = c.req.param("id").trim();
		if (!isUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		try {
			const result = await retryRetrospective(id, {
				...(deps.requestDeps ?? {}),
				now: now(),
			});
			if (!result.ok) return fail(c, result.status, result.error, result.message);
			return c.json({ ok: true, retrospective: result.retrospective });
		} catch (error) {
			return storageUnavailable(c, error, "retry");
		}
	});
}
