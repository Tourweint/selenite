/**
 * 自主动作审计端点（2026-12-20 阶段 4.5）：
 *   GET /api/v1/agent/audit/timeline  — 跨 scope 按时间范围回放（只读投影）
 *   GET /api/v1/agent/audit/export    — NDJSON 导出（库内 + 归档，逐行按 at 过滤）
 *
 * 挂在既有 `/api/v1/*` 鉴权中间件之内（鉴权失败 403 空体）；开关 `AUDIT_TIMELINE`
 * 关时两个端点 404 `audit_timeline_disabled`。不暴露 event_log.id / scope_id。
 */

import type { Hono } from "hono";
import { auditTimelineEnabled } from "@lifediary/core/flags";
import {
	eventLogEnabled,
	projectAuditEvent,
	queryAuditRange,
	queryAuditRows,
	type EventScope,
} from "./event-log.ts";
import {
	AUDIT_EXPORT_MAX_RANGE_MS,
	AUDIT_EXPORT_MAX_ROWS,
	AUDIT_TIMELINE_DEFAULT_RANGE_MS,
	AUDIT_TIMELINE_MAX_RANGE_MS,
	mergeAuditLines,
	parseAuditTime,
	readArchiveAuditLines,
} from "./audit-timeline.ts";
import { storageArchiveDir } from "./storage-retention.ts";

const SCOPES: ReadonlySet<string> = new Set<EventScope>([
	"ticket",
	"turn",
	"delegation",
	"approval",
	"memory",
	"tool",
	"autonomy",
]);

function dayStamp(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
}

function errorLine(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);
}

export function mountAuditApi(app: Hono): void {
	app.get("/api/v1/agent/audit/timeline", (c) => {
		if (!auditTimelineEnabled()) return c.json({ error: "audit_timeline_disabled" }, 404);

		const rawTo = c.req.query("to");
		let to = Date.now();
		if (rawTo !== undefined && rawTo.trim() !== "") {
			const parsed = parseAuditTime(rawTo);
			if (parsed === null) {
				return c.json({ error: "bad_request", message: "to 时间非法（epoch ms 或 ISO 8601）" }, 400);
			}
			to = parsed;
		}

		const rawFrom = c.req.query("from");
		let from = to - AUDIT_TIMELINE_DEFAULT_RANGE_MS;
		if (rawFrom !== undefined && rawFrom.trim() !== "") {
			const parsed = parseAuditTime(rawFrom);
			if (parsed === null) {
				return c.json({ error: "bad_request", message: "from 时间非法（epoch ms 或 ISO 8601）" }, 400);
			}
			from = parsed;
		}
		if (from > to) return c.json({ error: "bad_request", message: "from 不能晚于 to" }, 400);
		if (to - from > AUDIT_TIMELINE_MAX_RANGE_MS) {
			return c.json(
				{ error: "range_too_large", message: "时间线单次最长 31 天，请缩小窗口或改用导出" },
				400,
			);
		}

		const scope = (c.req.query("scope") ?? "").trim();
		if (scope && !SCOPES.has(scope)) {
			return c.json({ error: "bad_request", message: "未知 scope" }, 400);
		}

		const rawLimit = Number(c.req.query("limit") ?? "");
		const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;
		const result = queryAuditRange({
			from,
			to,
			...(scope ? { scope: scope as EventScope } : {}),
			...(limit !== undefined ? { limit } : {}),
		});
		return c.json({
			events: result.events.map(projectAuditEvent),
			from,
			to,
			truncated: result.truncated,
			stats: result.stats,
		});
	});

	app.get("/api/v1/agent/audit/export", (c) => {
		if (!auditTimelineEnabled()) return c.json({ error: "audit_timeline_disabled" }, 404);

		const rawFrom = (c.req.query("from") ?? "").trim();
		const rawTo = (c.req.query("to") ?? "").trim();
		if (!rawFrom || !rawTo) {
			return c.json({ error: "bad_request", message: "缺少 from 或 to" }, 400);
		}
		const from = parseAuditTime(rawFrom);
		const to = parseAuditTime(rawTo);
		if (from === null || to === null) {
			return c.json({ error: "bad_request", message: "from / to 时间非法（epoch ms 或 ISO 8601）" }, 400);
		}
		if (from > to) return c.json({ error: "bad_request", message: "from 不能晚于 to" }, 400);
		if (to - from > AUDIT_EXPORT_MAX_RANGE_MS) {
			return c.json(
				{ error: "range_too_large", message: "导出单次最长 366 天，请缩小范围" },
				400,
			);
		}

		try {
			const liveRows = eventLogEnabled()
				? queryAuditRows({ from, to, limit: AUDIT_EXPORT_MAX_ROWS + 1 })
				: [];
			if (liveRows.length > AUDIT_EXPORT_MAX_ROWS) {
				return c.json(
					{ error: "audit_export_too_large", message: "导出条数超过上限（200000），请缩小时间范围" },
					413,
				);
			}
			const archiveLines = readArchiveAuditLines(storageArchiveDir(), from, to);
			if (liveRows.length + archiveLines.length > AUDIT_EXPORT_MAX_ROWS) {
				return c.json(
					{ error: "audit_export_too_large", message: "导出条数超过上限（200000），请缩小时间范围" },
					413,
				);
			}
			const merged = mergeAuditLines(liveRows.map(projectAuditEvent), archiveLines);
			const body = merged.length ? `${merged.map((line) => JSON.stringify(line)).join("\n")}\n` : "";
			c.header("Content-Type", "application/x-ndjson; charset=utf-8");
			c.header(
				"Content-Disposition",
				`attachment; filename="lifediary-audit-${dayStamp(from)}-${dayStamp(to)}.ndjson"`,
			);
			c.header("Cache-Control", "no-store");
			return c.body(body, 200);
		} catch (error) {
			console.warn(`[audit] 导出失败: ${errorLine(error)}`);
			return c.json({ error: "audit_export_failed", message: "审计数据读取失败" }, 503);
		}
	});
}
