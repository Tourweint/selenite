/**
 * 事件回放接口（2026-12-06 P3）。
 *
 * `GET /api/v1/agent/events?scope=&id=&since=&limit=`：只读，挂在 `/api/v1/*`
 * 同一道鉴权中间件之内。返回按时间升序的事件投影：
 *   `{ events: [{ at, scope, kind, actor, data, turnId? }], stats: { writeFailures } }`
 *
 * 边界：
 * - 不下发 `id` / `scope_id` 等内部字段（`turnId` 是回放关联键，保留）；
 * - `EVENT_LOG=off` → 200 + 空列表（不是 404，前端统一走空态）；
 * - 查询本身失败也只回空列表（`queryEvents` 内已兜），回放接口不能把服务打成 500。
 */

import type { Hono } from "hono";
import { queryEvents, type EventScope } from "./event-log.ts";

const SCOPES: ReadonlySet<string> = new Set<EventScope>([
	"ticket",
	"turn",
	"delegation",
	"approval",
	"memory",
	"tool",
	"autonomy",
]);

export function mountEventsApi(app: Hono): void {
	app.get("/api/v1/agent/events", (c) => {
		const scope = (c.req.query("scope") ?? "").trim();
		if (!scope) {
			return c.json({ error: "bad_request", message: "缺少 scope" }, 400);
		}
		if (!SCOPES.has(scope)) {
			return c.json({ error: "bad_request", message: "未知 scope" }, 400);
		}

		const id = (c.req.query("id") ?? "").trim();
		const rawSince = Number(c.req.query("since") ?? "");
		const since = Number.isFinite(rawSince) && rawSince > 0 ? Math.floor(rawSince) : undefined;
		const rawLimit = Number(c.req.query("limit") ?? "");
		const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;

		const result = queryEvents({
			scope: scope as EventScope,
			...(id ? { scopeId: id } : {}),
			...(since !== undefined ? { since } : {}),
			...(limit !== undefined ? { limit } : {}),
		});
		return c.json({
			events: result.events.map((event) => ({
				at: new Date(event.at).toISOString(),
				scope: event.scope,
				kind: event.kind,
				actor: event.actor,
				data: event.data,
				...(event.turnId ? { turnId: event.turnId } : {}),
			})),
			stats: result.stats,
		});
	});
}
