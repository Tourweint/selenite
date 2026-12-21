/**
 * 阶段 2.3 验收检查手动触发端点（2026-12-20）。
 *
 * POST /api/v1/tickets/:id/acceptance-check
 * 挂在 `/api/v1/*` 同一道鉴权之内（失败 403 空体）。
 * 校验顺序：开关关 → 404 acceptance_inspector_disabled；票不存在 → 404 not_found；
 * 无子票 → 400 not_parent_ticket；有非终态子票 → 400 children_not_terminal；
 * 已有报告 → 200 {ok:true, existing:true, acceptanceCheck}；同父票正在检查 → 409 check_in_progress；
 * 成功 → 200 {ok:true, acceptanceCheck}；失败 → 502 acceptance_check_failed + reason 枚举。
 */

import type { Hono } from "hono";
import type { Ticket } from "@lifediary/chancellor/types";
import { acceptanceInspectorEnabled } from "@lifediary/core/flags";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { findTicket } from "./delegation-mount.ts";
import {
	ACCEPTANCE_TERMINAL_STATUSES,
	acceptanceViewOf,
	isAcceptanceCheckRunning,
	readAcceptanceReport,
	runAcceptanceCheck,
	type AcceptanceRunDeps,
	type AcceptanceRunOptions,
	type AcceptanceRunResult,
} from "./acceptance-inspect.ts";

export interface AcceptanceCheckApiDeps {
	/** 测试注入：替换工作根（生产默认 chancellorWorkRoot()）。 */
	workRoot?: string;
	/** 测试注入：替换 runAcceptanceCheck。 */
	run?: (options: AcceptanceRunOptions) => Promise<AcceptanceRunResult>;
	/** 测试注入：透传给 runAcceptanceCheck 的依赖。 */
	runDeps?: AcceptanceRunDeps;
}

function isTerminalTicket(ticket: Ticket): boolean {
	return ACCEPTANCE_TERMINAL_STATUSES.has(ticket.status);
}

export function mountAcceptanceCheckApi(
	app: Hono,
	deps: AcceptanceCheckApiDeps = {},
): void {
	app.post("/api/v1/tickets/:id/acceptance-check", async (c) => {
		if (!acceptanceInspectorEnabled()) {
			return c.json({ ok: false, error: "acceptance_inspector_disabled" }, 404);
		}
		const workRoot = deps.workRoot ?? chancellorWorkRoot();
		const found = findTicket(workRoot, c.req.param("id"));
		if (!found) return c.json({ ok: false, error: "not_found" }, 404);
		const ticketId = found.ticket.id;
		let existing = null as ReturnType<typeof readAcceptanceReport>;
		let children: Ticket[] = [];
		try {
			children = found.store.childrenOf(ticketId);
			if (children.length === 0) {
				return c.json({ ok: false, error: "not_parent_ticket" }, 400);
			}
			if (!children.every(isTerminalTicket)) {
				return c.json({ ok: false, error: "children_not_terminal" }, 400);
			}
			existing = readAcceptanceReport(found.store, ticketId);
		} finally {
			found.store.close();
		}
		if (existing) {
			return c.json({
				ok: true,
				existing: true,
				acceptanceCheck: acceptanceViewOf(existing),
			});
		}
		if (isAcceptanceCheckRunning(ticketId)) {
			return c.json({ ok: false, error: "check_in_progress" }, 409);
		}
		const runner = deps.run ?? runAcceptanceCheck;
		const result = await runner({
			parentId: ticketId,
			trigger: "manual",
			workRoot,
			deps: deps.runDeps,
		});
		if (result.ok) {
			return c.json({
				ok: true,
				...(result.existing ? { existing: true } : {}),
				acceptanceCheck: result.acceptanceCheck,
			});
		}
		if (result.reason === "in_progress") {
			return c.json({ ok: false, error: "check_in_progress" }, 409);
		}
		return c.json(
			{ ok: false, error: "acceptance_check_failed", reason: result.reason },
			502,
		);
	});
}
