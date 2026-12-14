/**
 * 命名工人模板（AgentProfile）管理端点（2026-12-12 一期第三批 UI）。
 *
 * GET    /api/v1/agent/worker-profiles              列表 + 工具目录 + 读不出的文件
 * GET    /api/v1/agent/worker-profiles/:name        单个模板（编辑回填）
 * PUT    /api/v1/agent/worker-profiles/:name        新建 / 保存（临时文件 + rename）
 * DELETE /api/v1/agent/worker-profiles/:name        删除
 *
 * 鉴权沿用 `/api/v1/*`；`AGENT_PROFILE=false/0/off` 时整组 404（与 delegate 同一开关）。
 * 校验 / 解析 / 落盘全部复用 `worker-profiles.ts`，这里只做 HTTP 形状。
 * 刻意不新增数据库表：模板就是 `.data/worker-profiles/<name>.md`。
 */

import { Hono } from "hono";

import { POOL_TOOL_NAMES, PROTOCOL_TOOL_NAMES } from "@lifediary/chancellor/work-task-profile";
import { providerCatalog } from "@lifediary/llm";
import {
	agentProfileEnabled,
	deleteWorkerProfile,
	listWorkerProfileNames,
	readWorkerProfile,
	saveWorkerProfile,
	type WorkerProfile,
} from "./worker-profiles.ts";

export interface WorkerProfilesApiOptions {
	env?: NodeJS.ProcessEnv;
	/** 单测注入模型清单；缺省读 providers.json（只读）。 */
	models?: () => Record<string, unknown>[];
}

/** 给界面的编辑视图：system 是覆盖 frontmatter `system:` 与正文后的合并人设。 */
function profileView(profile: WorkerProfile): Record<string, unknown> {
	return {
		name: profile.name,
		description: profile.description,
		system: profile.persona,
		tools: [...profile.tools],
		...(profile.permission ? { permission: profile.permission } : {}),
		...(profile.model ? { model: profile.model } : {}),
		...(profile.providerId ? { providerId: profile.providerId } : {}),
		...(profile.reasoning ? { reasoning: profile.reasoning } : {}),
	};
}

/** 列表行：不含人设正文（列表页用不到，避免把 8KB 人设塞进列表响应）。 */
function profileRow(profile: WorkerProfile): Record<string, unknown> {
	return {
		name: profile.name,
		description: profile.description,
		tools: [...profile.tools],
		...(profile.permission ? { permission: profile.permission } : {}),
		...(profile.model ? { model: profile.model } : {}),
		...(profile.providerId ? { providerId: profile.providerId } : {}),
		...(profile.reasoning ? { reasoning: profile.reasoning } : {}),
	};
}

/**
 * 模型选择器的数据（2026-12-12 一期 C）：与本机已配置模型清单同源（providers.json）。
 * 读不到 = 空数组；页面据此只说「读不到清单」，不在前端另编一份模型表。
 */
function modelCatalogView(): Record<string, unknown>[] {
	try {
		const catalog = providerCatalog();
		return catalog.providers.flatMap((provider) =>
			provider.models.map((id) => ({
				id,
				providerId: provider.id,
				providerName: provider.name,
				thinkingLevels: provider.modelThinkingLevels[id] ?? [],
			})),
		);
	} catch {
		return [];
	}
}

function failureStatus(code: string): 400 | 404 | 500 {
	if (code === "unknown_profile") return 404;
	if (code === "profile_write_failed" || code === "catalog_unavailable") return 500;
	return 400;
}

function failureBody(code: string, message: string, candidates?: string[]): Record<string, unknown> {
	return {
		ok: false,
		error: code,
		message,
		...(candidates && candidates.length > 0 ? { candidates } : {}),
	};
}

export function mountWorkerProfilesApi(app: Hono, opts: WorkerProfilesApiOptions = {}): void {
	const env = opts.env ?? process.env;

	app.get("/api/v1/agent/worker-profiles", (c) => {
		if (!agentProfileEnabled(env)) return c.notFound();
		const profiles: Record<string, unknown>[] = [];
		const invalid: Record<string, unknown>[] = [];
		for (const name of listWorkerProfileNames(env)) {
			const found = readWorkerProfile(name, env);
			if (found.ok) {
				profiles.push(profileRow(found.profile));
			} else {
				invalid.push({ name, code: found.code, message: found.message });
			}
		}
		return c.json({
			ok: true,
			tools: [...POOL_TOOL_NAMES],
			protocolTools: [...PROTOCOL_TOOL_NAMES],
			thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
			models: (opts.models ?? modelCatalogView)(),
			profiles,
			invalid,
		});
	});

	app.get("/api/v1/agent/worker-profiles/:name", (c) => {
		if (!agentProfileEnabled(env)) return c.notFound();
		const found = readWorkerProfile(c.req.param("name"), env);
		if (!found.ok) {
			return c.json(failureBody(found.code, found.message, found.candidates), failureStatus(found.code));
		}
		return c.json({ ok: true, profile: profileView(found.profile) });
	});

	app.put("/api/v1/agent/worker-profiles/:name", async (c) => {
		if (!agentProfileEnabled(env)) return c.notFound();
		const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			return c.json(failureBody("invalid_profile", "请求体必须是 JSON 对象"), 400);
		}
		// 类型错一律 400：不把 `tools: "read"` 静默当成“没给 = 全开”。
		for (const key of ["description", "system", "permission", "model", "providerId", "reasoning"] as const) {
			if (body[key] !== undefined && typeof body[key] !== "string") {
				return c.json(failureBody("invalid_profile", `${key} 必须是字符串`), 400);
			}
		}
		let tools: string[] | undefined;
		if (body.tools !== undefined) {
			if (
				!Array.isArray(body.tools) ||
				body.tools.some((item) => typeof item !== "string")
			) {
				return c.json(
					failureBody("invalid_profile", "tools 必须是字符串数组"),
					400,
				);
			}
			tools = body.tools as string[];
		}
		const saved = saveWorkerProfile(
			{
				name: c.req.param("name"),
				description: typeof body.description === "string" ? body.description : "",
				system: typeof body.system === "string" ? body.system : "",
				...(tools ? { tools } : {}),
				permission: typeof body.permission === "string" ? body.permission : "",
				...(typeof body.model === "string" ? { model: body.model } : {}),
				...(typeof body.providerId === "string" ? { providerId: body.providerId } : {}),
				...(typeof body.reasoning === "string" ? { reasoning: body.reasoning } : {}),
			},
			env,
		);
		if (!saved.ok) {
			return c.json(
				failureBody(saved.code, saved.message, saved.candidates),
				failureStatus(saved.code),
			);
		}
		return c.json({ ok: true, profile: profileView(saved.profile) });
	});

	app.delete("/api/v1/agent/worker-profiles/:name", (c) => {
		if (!agentProfileEnabled(env)) return c.notFound();
		const deleted = deleteWorkerProfile(c.req.param("name"), env);
		if (!deleted.ok) {
			return c.json(failureBody(deleted.code, deleted.message), failureStatus(deleted.code));
		}
		return c.json({ ok: true, name: deleted.name });
	});
}
