/**
 * 阶段 2.6 任务模板端点（2026-12-20）。
 *
 * 挂在 `/api/v1/*` 鉴权之内（鉴权失败由既有中间件回 403 空体）：
 *   GET    /api/v1/agent/task-templates[?project=<id>]
 *   POST   /api/v1/agent/task-templates
 *   GET    /api/v1/agent/task-templates/:id
 *   PUT    /api/v1/agent/task-templates/:id
 *   DELETE /api/v1/agent/task-templates/:id
 *   POST   /api/v1/agent/task-templates/:id/apply
 *
 * 开关 `TASK_TEMPLATES`（requires ORCHESTRATION_ENABLED）：关时 6 端点一律
 * 404 `task_templates_disabled`，不读不写 `task_templates`。
 * apply 另有 `WORKER_RUNTIME=off` → 503 `dispatch_disabled`（沿用既有建票口径）。
 * 日志纪律：只记 id 前缀 / 条数 / 错误摘要，不记模板正文。
 */

import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import {
	ApplyTaskTemplateRequestSchema,
	CreateTaskTemplateRequestSchema,
	UpdateTaskTemplateRequestSchema,
	type TaskTemplate,
} from "@lifediary/shared";
import { taskTemplatesEnabled, workerRuntime } from "@lifediary/core/flags";
import { projectsStore } from "@lifediary/agent/projects.ts";
import type { DirectTaskInput, DirectTaskResponse } from "./direct-task.ts";
import {
	deleteTaskTemplate,
	getTaskTemplate,
	insertTaskTemplate,
	listTaskTemplates,
	updateTaskTemplate,
} from "./task-templates-store.ts";
import {
	applyTaskTemplate,
	normalizeTaskTemplateInput,
} from "./task-templates.ts";

type ErrorStatus = 400 | 404 | 502 | 503;

export interface TaskTemplateApiDeps {
	/** 测试注入：替换建票（生产默认 createDirectTask）。 */
	createTask?: (input: DirectTaskInput) => Promise<DirectTaskResponse>;
	/** 测试注入：替换失败后的父票取消（生产默认 cancelTicketAction）。 */
	cancelTicket?: (ticketId: string) => void | Promise<void>;
	/** 测试注入时钟（缺省 Date.now）。 */
	now?: () => number;
}

const UUID_V4_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

function storageUnavailable(
	c: { json: (body: unknown, status: ErrorStatus) => Response },
	error: unknown,
	where: string,
): Response {
	const detail = (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 120);
	console.warn(`[task-template] 存储读写失败（${where}）: ${detail}`);
	return fail(c, 503, "storage_unavailable", "本地存储不可用，请稍后再试");
}

function rawFlagOff(value: string | undefined): boolean {
	const raw = (value ?? "").trim().toLowerCase();
	return raw === "false" || raw === "0" || raw === "off";
}

/** 开关族里有没有哪一层被显式关掉（只用于把 WORKER_RUNTIME=off 与开关关区分开）。 */
function templatesSwitchNotExplicitlyOff(env: NodeJS.ProcessEnv = process.env): boolean {
	return (
		!rawFlagOff(env.TASK_TEMPLATES) &&
		!rawFlagOff(env.ORCHESTRATION_ENABLED) &&
		!rawFlagOff(env.CHANCELLOR_ENABLED)
	);
}

function projectExists(projectId: string): boolean {
	try {
		return projectsStore().listProjects(true).some((project) => project.id === projectId);
	} catch {
		return false;
	}
}

function parseUuidParam(c: { req: { param: (name: string) => string } }): string | null {
	const id = c.req.param("id").trim();
	return isUuidV4(id) ? id : null;
}

export function mountTaskTemplateApi(app: Hono, deps: TaskTemplateApiDeps = {}): void {
	const now = deps.now ?? (() => Date.now());

	app.get("/api/v1/agent/task-templates", (c) => {
		if (!taskTemplatesEnabled()) {
			return fail(c, 404, "task_templates_disabled", "任务模板未开启");
		}
		const project = (c.req.query("project") ?? "").trim();
		let templates: TaskTemplate[];
		try {
			templates = listTaskTemplates(project || null);
		} catch (error) {
			return storageUnavailable(c, error, "list");
		}
		return c.json({ ok: true, templates });
	});

	app.post("/api/v1/agent/task-templates", async (c) => {
		if (!taskTemplatesEnabled()) {
			return fail(c, 404, "task_templates_disabled", "任务模板未开启");
		}
		const parsed = CreateTaskTemplateRequestSchema.safeParse(
			await c.req.json().catch(() => null),
		);
		if (!parsed.success) return fail(c, 400, "bad_request", "请求字段不合法");
		const normalized = normalizeTaskTemplateInput(parsed.data, { projectExists });
		if (!normalized.ok) return fail(c, 400, normalized.error, normalized.message);
		const at = now();
		const template: TaskTemplate = {
			templateId: randomUUID(),
			...normalized.value,
			createdAt: at,
			updatedAt: at,
		};
		try {
			const saved = insertTaskTemplate(template);
			return c.json({ ok: true, template: saved }, 201);
		} catch (error) {
			return storageUnavailable(c, error, "create");
		}
	});

	app.get("/api/v1/agent/task-templates/:id", (c) => {
		if (!taskTemplatesEnabled()) {
			return fail(c, 404, "task_templates_disabled", "任务模板未开启");
		}
		const id = parseUuidParam(c);
		if (!id) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		let template: TaskTemplate | null;
		try {
			template = getTaskTemplate(id);
		} catch (error) {
			return storageUnavailable(c, error, "get");
		}
		if (!template) return fail(c, 404, "template_not_found", "模板不存在");
		return c.json({ ok: true, template });
	});

	app.put("/api/v1/agent/task-templates/:id", async (c) => {
		if (!taskTemplatesEnabled()) {
			return fail(c, 404, "task_templates_disabled", "任务模板未开启");
		}
		const id = parseUuidParam(c);
		if (!id) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		let existing: TaskTemplate | null;
		try {
			existing = getTaskTemplate(id);
		} catch (error) {
			return storageUnavailable(c, error, "get-before-update");
		}
		if (!existing) return fail(c, 404, "template_not_found", "模板不存在");
		const parsed = UpdateTaskTemplateRequestSchema.safeParse(
			await c.req.json().catch(() => null),
		);
		if (!parsed.success) return fail(c, 400, "bad_request", "请求字段不合法");
		const normalized = normalizeTaskTemplateInput(parsed.data, { projectExists });
		if (!normalized.ok) return fail(c, 400, normalized.error, normalized.message);
		const next: TaskTemplate = {
			templateId: existing.templateId,
			...normalized.value,
			createdAt: existing.createdAt,
			updatedAt: now(),
		};
		try {
			const saved = updateTaskTemplate(next);
			if (!saved) return fail(c, 404, "template_not_found", "模板不存在");
			return c.json({ ok: true, template: saved });
		} catch (error) {
			return storageUnavailable(c, error, "update");
		}
	});

	app.delete("/api/v1/agent/task-templates/:id", (c) => {
		if (!taskTemplatesEnabled()) {
			return fail(c, 404, "task_templates_disabled", "任务模板未开启");
		}
		const id = parseUuidParam(c);
		if (!id) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		let deleted: boolean;
		try {
			deleted = deleteTaskTemplate(id);
		} catch (error) {
			return storageUnavailable(c, error, "delete");
		}
		if (!deleted) return fail(c, 404, "template_not_found", "模板不存在");
		return c.json({ ok: true, deleted: true });
	});

	app.post("/api/v1/agent/task-templates/:id/apply", async (c) => {
		const dispatchOff = workerRuntime() === "off";
		if (!taskTemplatesEnabled()) {
			// 与 2.7 同口径：WORKER_RUNTIME=off 会让父门链把 ORCHESTRATION_ENABLED 生效值压成关；
			// 开关本身没被显式关掉时，按「派活关闭」回 503 dispatch_disabled。
			if (dispatchOff && templatesSwitchNotExplicitlyOff()) {
				return fail(c, 503, "dispatch_disabled", "派活未开启");
			}
			return fail(c, 404, "task_templates_disabled", "任务模板未开启");
		}
		if (dispatchOff) {
			return fail(c, 503, "dispatch_disabled", "派活未开启");
		}
		const id = parseUuidParam(c);
		if (!id) return fail(c, 400, "bad_request", "id 必须是合法 uuid v4");
		const parsed = ApplyTaskTemplateRequestSchema.safeParse(
			await c.req.json().catch(() => null),
		);
		if (!parsed.success) return fail(c, 400, "bad_request", "请求字段不合法");
		const applicationId = parsed.data.applicationId.trim();
		if (!isUuidV4(applicationId)) {
			return fail(c, 400, "bad_request", "applicationId 必须是合法 uuid v4");
		}
		let template: TaskTemplate | null;
		try {
			template = getTaskTemplate(id);
		} catch (error) {
			return storageUnavailable(c, error, "get-before-apply");
		}
		if (!template) return fail(c, 404, "template_not_found", "模板不存在");

		const project = (parsed.data.project ?? "").trim();
		if (template.projectId !== null && project && project !== template.projectId) {
			return fail(c, 400, "project_mismatch", "模板绑定的是另一个项目，不能在当前项目套用");
		}
		if (project && !projectExists(project)) {
			return fail(c, 400, "bad_request", "项目不存在");
		}

		const result = await applyTaskTemplate(
			{
				template,
				applicationId,
				...(project ? { project } : {}),
				...(parsed.data.executor !== undefined ? { executor: parsed.data.executor } : {}),
				...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
				...(parsed.data.providerId !== undefined ? { providerId: parsed.data.providerId } : {}),
			},
			{ createTask: deps.createTask, cancelTicket: deps.cancelTicket },
		);
		if (!result.ok) {
			if (result.error === "project_mismatch") {
				return fail(c, 400, result.error, result.message);
			}
			if (result.error === "dispatch_disabled") {
				return fail(c, 503, result.error, result.message);
			}
			return fail(c, 502, result.error, result.message);
		}
		return c.json({
			ok: true,
			templateId: template.templateId,
			applicationId,
			parentTicketId: result.parentTicketId,
			tickets: result.tickets,
			conversationId: result.conversationId,
		});
	});
}

export { isUuidV4 };
