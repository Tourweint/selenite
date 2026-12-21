/**
 * 多智能体编排观察面板 API（E 批 O4）+ 父子会话控制面（2026-12-12 二期 E；2026-12-20 收口 group 可选）。
 *
 * GET /api/v1/agent/orchestration[?group=<id>] → 票树（父/子/依赖边）+ 每票状态/预算/最后动作。
 * 带 group：该组并集（group 列 ∪ 后代 ∪ 票号=group 的父票）；不带 group：最近 50 张带编排痕迹的票。
 * POST /api/v1/agent/orchestration/groups/:groupId/cancel → 整组取消（逐张走既有取消通道）。
 * 形状仿 events-api.ts 的 mountXxxApi(app)：挂在 /api/v1/* 同一道鉴权之内。
 *
 * 事件回放入口复用 P3 的 GET /api/v1/agent/events：本接口返回的 replay.ids 让前端按
 * scope=ticket + id 逐个回放；面板返回的每个节点也带 groupId 便于前端按组分段。
 *
 * 回滚：
 * - ORCHESTRATION_ENABLED=false → GET 返回 200 + enabled:false + 空列表（能力未启用，不读新列）；
 * - ORCH_CONTROL_PLANE=false → 组取消端点 404、GET 的 controlPlane=false（前端隐藏组区块）；
 *   单票取消 / 重试与既有编排不变。
 */

import type { Hono } from "hono";
import { flagEnabled } from "@lifediary/core/flags";
import { Store } from "@lifediary/chancellor/store";
import { buildOrchestrationView } from "./orchestrate.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { cancelGroupAction } from "./delegation-actions.ts";
import { deadLetterStore } from "./delegation-jobs.ts";
import { orchControlPlaneEnabled } from "./delegation-gates.ts";

export function mountOrchestrationApi(app: Hono): void {
	app.get("/api/v1/agent/orchestration", (c) => {
		const groupId = (c.req.query("group") ?? "").trim();
		const controlPlane = orchControlPlaneEnabled();
		const enabled = flagEnabled("ORCHESTRATION_ENABLED");
		if (!enabled) {
			return c.json({
				enabled: false,
				controlPlane,
				groupId,
				nodes: [],
				stats: { running: 0, queued: 0, failureRate: 0 },
				replay: { scope: "ticket", ids: [] },
			});
		}
		try {
			const store = new Store(chancellorWorkRoot());
			try {
				// 作废位是服务端簿记事实（任务中心同一本账），只读投影给组视图。
				let canceledIds: Set<string> = new Set();
				try {
					canceledIds = deadLetterStore().canceledTicketIds();
				} catch {
					/* 簿记库挂了不挡观察：按"没有作废位"投影，组取消本身仍会写 */
				}
				return c.json({
					...buildOrchestrationView(store, groupId, true, canceledIds),
					controlPlane,
				});
			} finally {
				store.close();
			}
		} catch (error) {
			// 观察接口不能把服务打成 500：读不到就回空态 + 计数为 0。
			const detail = error instanceof Error ? error.message : String(error);
			console.warn(`[orch] 观察面板读取失败（返回空态）: ${detail.slice(0, 160)}`);
			return c.json({
				enabled: true,
				controlPlane,
				groupId,
				nodes: [],
				stats: { running: 0, queued: 0, failureRate: 0 },
				replay: { scope: "ticket", ids: [] },
			});
		}
	});

	/**
	 * 整组取消（2026-12-12 二期 E）。
	 *
	 * 不复用 `/api/v1/tickets/groups/:groupId`：那条路是另一套按 idempotencyKey 的
	 * fan-out 分组，语义不同。业务拒绝（组不存在 / 编排未开）→ 400/404 带说明；
	 * 鉴权失败仍由外层 `/api/v1/*` 中间件给 403 空体。
	 */
	app.post("/api/v1/agent/orchestration/groups/:groupId/cancel", (c) => {
		if (!orchControlPlaneEnabled()) {
			return c.json({ ok: false, error: "not_found" }, 404);
		}
		if (!flagEnabled("ORCHESTRATION_ENABLED")) {
			return c.json(
				{
					ok: false,
					error: "orchestration_disabled",
					message: "多智能体编排未开启（ORCHESTRATION_ENABLED=false），不能按组取消",
				},
				400,
			);
		}
		const groupId = c.req.param("groupId").trim();
		if (!groupId) return c.json({ ok: false, error: "not_found" }, 404);
		let store: ReturnType<typeof deadLetterStore>;
		try {
			store = deadLetterStore();
		} catch {
			return c.json(
				{
					ok: false,
					error: "bookkeeping_unavailable",
					message: "作废簿记库暂时不可用，稍后再试",
				},
				400,
			);
		}
		const result = cancelGroupAction(store, chancellorWorkRoot(), groupId);
		return c.json(result.body, result.status);
	});
}
