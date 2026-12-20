/**
 * 阶段 4.1 目标与里程碑端点（2026-12-20，共 10 个，含 DELETE 软归档）。
 *
 * 挂在 `/api/v1/*` 鉴权之内（鉴权失败由既有中间件回 403 空体）：
 *   GET    /api/v1/partners/:id/milestones[?includeArchived=1]
 *   POST   /api/v1/partners/:id/milestones
 *   GET    /api/v1/milestones/:id
 *   PATCH  /api/v1/milestones/:id
 *   DELETE /api/v1/milestones/:id（软归档，不物理删）
 *   POST   /api/v1/milestones/:id/status
 *   POST   /api/v1/milestones/:id/reanchor
 *   POST   /api/v1/milestones/:id/tickets
 *   DELETE /api/v1/milestones/:id/tickets/:linkId
 *   GET    /api/v1/milestones/:id/changes?limit=
 *
 * 开关 `MILESTONES_ENABLED` 有效关（纯 env 合取 GOAL_MODE / COMPANIONS_ENABLED）→ 全部
 * 新端点 404 `milestones_disabled`，不读写三张新表。
 * 日志纪律：只记 `[milestone]` 操作枚举 / id 前缀 / 条数 / 错误摘要（≤120 字），
 * 不记标题 / 说明 / 原因 / 检查输出。
 */

import type { Hono } from "hono";
import {
	CreateMilestoneRequestSchema,
	MilestoneStatusActionRequestSchema,
	MilestoneTicketLinkRequestSchema,
	ReanchorMilestoneRequestSchema,
	UpdateMilestoneRequestSchema,
} from "@lifediary/shared";
import { milestonesEnabled } from "@lifediary/core/flags";
import { isMilestoneUuidV4 } from "./milestones.ts";
import {
	applyMilestoneStatusAction,
	createMilestone,
	getGoalSummary,
	getMilestone,
	linkMilestoneTicket,
	listMilestoneChanges,
	listMilestones,
	MilestoneError,
	reanchorMilestone,
	unlinkMilestoneTicket,
	updateMilestone,
	type MilestoneServiceDeps,
} from "./milestones-service.ts";

type ErrorStatus = 400 | 404 | 409 | 503;

export interface MilestoneApiDeps {
	service?: MilestoneServiceDeps;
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

function mapError(
	c: { json: (body: unknown, status: ErrorStatus) => Response },
	error: unknown,
	where: string,
): Response {
	if (error instanceof MilestoneError) {
		return fail(c, error.status, error.error, error.message);
	}
	console.warn(`[milestone] 存储读写失败（${where}）: ${errorSummary(error)}`);
	return fail(c, 503, "storage_unavailable", "本地存储不可用，请稍后再试");
}

function parseLimit(raw: string | undefined): number | null {
	const text = (raw ?? "").trim();
	if (!text) return 50;
	const value = Number(text);
	if (!Number.isInteger(value) || value < 1 || value > 200) return null;
	return value;
}

export function mountMilestonesApi(app: Hono, deps: MilestoneApiDeps = {}): void {
	const serviceDeps = deps.service ?? {};

	app.get("/api/v1/partners/:id/milestones", (c) => {
		if (!milestonesEnabled()) {
			return fail(c, 404, "milestones_disabled", "里程碑未开启");
		}
		const partnerId = c.req.param("id").trim();
		const includeArchived =
			c.req.query("includeArchived") === "1" || c.req.query("includeArchived") === "true";
		try {
			const milestones = listMilestones(partnerId, { includeArchived });
			const goal = getGoalSummary(partnerId);
			return c.json({
				ok: true,
				milestones,
				goal,
				goalStatus: goal?.status ?? null,
				goalReason: goal?.reason ?? null,
			});
		} catch (error) {
			return mapError(c, error, "list");
		}
	});

	app.post("/api/v1/partners/:id/milestones", async (c) => {
		if (!milestonesEnabled()) {
			return fail(c, 404, "milestones_disabled", "里程碑未开启");
		}
		const partnerId = c.req.param("id").trim();
		const parsed = CreateMilestoneRequestSchema.safeParse(
			await c.req.json().catch(() => null),
		);
		if (!parsed.success) return fail(c, 400, "bad_request", "请求字段不合法");
		try {
			const milestone = createMilestone(partnerId, parsed.data, serviceDeps);
			return c.json({ ok: true, milestone }, 201);
		} catch (error) {
			return mapError(c, error, "create");
		}
	});

	app.get("/api/v1/milestones/:id", (c) => {
		if (!milestonesEnabled()) {
			return fail(c, 404, "milestones_disabled", "里程碑未开启");
		}
		const id = c.req.param("id").trim();
		if (!isMilestoneUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		try {
			const milestone = getMilestone(id);
			const goal = getGoalSummary(milestone.partnerId);
			return c.json({
				ok: true,
				milestone,
				goal,
				goalStatus: goal?.status ?? null,
				goalReason: goal?.reason ?? null,
			});
		} catch (error) {
			return mapError(c, error, "get");
		}
	});

	app.patch("/api/v1/milestones/:id", async (c) => {
		if (!milestonesEnabled()) {
			return fail(c, 404, "milestones_disabled", "里程碑未开启");
		}
		const id = c.req.param("id").trim();
		if (!isMilestoneUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		const parsed = UpdateMilestoneRequestSchema.safeParse(
			await c.req.json().catch(() => null),
		);
		if (!parsed.success) return fail(c, 400, "bad_request", "请求字段不合法");
		try {
			const milestone = updateMilestone(id, parsed.data, serviceDeps);
			return c.json({
				ok: true,
				milestone,
				goal: getGoalSummary(milestone.partnerId),
			});
		} catch (error) {
			return mapError(c, error, "update");
		}
	});

	app.delete("/api/v1/milestones/:id", (c) => {
		if (!milestonesEnabled()) {
			return fail(c, 404, "milestones_disabled", "里程碑未开启");
		}
		const id = c.req.param("id").trim();
		if (!isMilestoneUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		try {
			const milestone = applyMilestoneStatusAction(id, { action: "archive" }, serviceDeps);
			return c.json({ ok: true, milestone });
		} catch (error) {
			return mapError(c, error, "archive");
		}
	});

	app.post("/api/v1/milestones/:id/status", async (c) => {
		if (!milestonesEnabled()) {
			return fail(c, 404, "milestones_disabled", "里程碑未开启");
		}
		const id = c.req.param("id").trim();
		if (!isMilestoneUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		const parsed = MilestoneStatusActionRequestSchema.safeParse(
			await c.req.json().catch(() => null),
		);
		if (!parsed.success) return fail(c, 400, "bad_request", "请求字段不合法");
		try {
			const milestone = applyMilestoneStatusAction(id, parsed.data, serviceDeps);
			return c.json({
				ok: true,
				milestone,
				goal: getGoalSummary(milestone.partnerId),
			});
		} catch (error) {
			return mapError(c, error, "status");
		}
	});

	app.post("/api/v1/milestones/:id/reanchor", async (c) => {
		if (!milestonesEnabled()) {
			return fail(c, 404, "milestones_disabled", "里程碑未开启");
		}
		const id = c.req.param("id").trim();
		if (!isMilestoneUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		const raw = await c.req.json().catch(() => null);
		const parsed = ReanchorMilestoneRequestSchema.safeParse(raw ?? {});
		if (!parsed.success) return fail(c, 400, "bad_request", "请求字段不合法");
		try {
			const milestone = reanchorMilestone(id, parsed.data, serviceDeps);
			return c.json({
				ok: true,
				milestone,
				goal: getGoalSummary(milestone.partnerId),
			});
		} catch (error) {
			return mapError(c, error, "reanchor");
		}
	});

	app.post("/api/v1/milestones/:id/tickets", async (c) => {
		if (!milestonesEnabled()) {
			return fail(c, 404, "milestones_disabled", "里程碑未开启");
		}
		const id = c.req.param("id").trim();
		if (!isMilestoneUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		const parsed = MilestoneTicketLinkRequestSchema.safeParse(
			await c.req.json().catch(() => null),
		);
		if (!parsed.success) return fail(c, 400, "bad_request", "请求字段不合法");
		try {
			const result = linkMilestoneTicket(id, parsed.data, serviceDeps);
			return c.json({ ok: true, link: result.link }, result.created ? 201 : 200);
		} catch (error) {
			return mapError(c, error, "link");
		}
	});

	app.delete("/api/v1/milestones/:id/tickets/:linkId", (c) => {
		if (!milestonesEnabled()) {
			return fail(c, 404, "milestones_disabled", "里程碑未开启");
		}
		const id = c.req.param("id").trim();
		const linkId = c.req.param("linkId").trim();
		if (!isMilestoneUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		if (!isMilestoneUuidV4(linkId)) {
			return fail(c, 400, "bad_request", "linkId 必须是合法 uuid v4");
		}
		try {
			unlinkMilestoneTicket(id, linkId, serviceDeps);
			return c.json({ ok: true });
		} catch (error) {
			return mapError(c, error, "unlink");
		}
	});

	app.get("/api/v1/milestones/:id/changes", (c) => {
		if (!milestonesEnabled()) {
			return fail(c, 404, "milestones_disabled", "里程碑未开启");
		}
		const id = c.req.param("id").trim();
		if (!isMilestoneUuidV4(id)) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		const limit = parseLimit(c.req.query("limit"));
		if (limit === null) return fail(c, 400, "bad_request", "limit 必须是 1–200 的整数");
		try {
			const changes = listMilestoneChanges(id, limit);
			return c.json({ ok: true, changes });
		} catch (error) {
			return mapError(c, error, "changes");
		}
	});
}
