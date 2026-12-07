/**
 * 多智能体编排观察面板 API（E 批 O4）。
 *
 * GET /api/v1/agent/orchestration?group=<id> → 票树（父/子/依赖边）+ 每票状态/预算/最后动作。
 * 形状仿 events-api.ts 的 mountXxxApi(app)：挂在 /api/v1/* 同一道鉴权之内，只读、无副作用。
 *
 * 事件回放入口复用 P3 的 GET /api/v1/agent/events：本接口返回的 replay.ids 让前端按
 * scope=ticket + id 逐个回放；面板返回的每个节点也带 groupId 便于前端按组过滤。
 *
 * 回滚：ORCHESTRATION_ENABLED=false 时返回 200 + enabled:false + 空列表（能力未启用，
 * 不读新列），前端据此显示空态。
 */

import type { Hono } from "hono";
import { flagEnabled } from "@lifediary/core";
import { Store } from "@lifediary/chancellor/store";
import { buildOrchestrationView } from "./orchestrate.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";

export function mountOrchestrationApi(app: Hono): void {
	app.get("/api/v1/agent/orchestration", (c) => {
		const groupId = (c.req.query("group") ?? "").trim();
		if (!groupId) {
			return c.json({ error: "bad_request", message: "缺少 group" }, 400);
		}
		const enabled = flagEnabled("ORCHESTRATION_ENABLED");
		if (!enabled) {
			return c.json({
				enabled: false,
				groupId,
				nodes: [],
				stats: { running: 0, queued: 0, failureRate: 0 },
				replay: { scope: "ticket", ids: [] },
			});
		}
		try {
			const store = new Store(chancellorWorkRoot());
			try {
				return c.json(buildOrchestrationView(store, groupId, true));
			} finally {
				store.close();
			}
		} catch (error) {
			// 观察接口不能把服务打成 500：读不到就回空态 + 计数为 0。
			const detail = error instanceof Error ? error.message : String(error);
			console.warn(`[orch] 观察面板读取失败（返回空态）: ${detail.slice(0, 160)}`);
			return c.json({
				enabled: true,
				groupId,
				nodes: [],
				stats: { running: 0, queued: 0, failureRate: 0 },
				replay: { scope: "ticket", ids: [] },
			});
		}
	});
}
