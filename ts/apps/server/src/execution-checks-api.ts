/**
 * 阶段 4.2：可执行验收证据只读端点（2026-12-20）。
 *
 * GET /api/v1/agent/execution-checks?subject=ticket|goal|milestone&id=<id>
 * 挂在 /api/v1/* 同一道鉴权之内（失败 403 空体）。
 * 开关 `EXECUTION_CHECKS` 关 → 404 `execution_checks_disabled`。
 * 只回最近 20 次尝试与 `CheckEvidenceLine` 字段投影：不存/不回 stdout/stderr 正文、
 * REPORT 正文、内部自增 id。
 */

import type { Hono } from "hono";
import { executionChecksRawEnabled } from "@lifediary/core/flags";
import {
	listSubjectChecks,
	listVerificationResults,
	listVerifications,
} from "./execution-checks-store.ts";
import { buildResultSummary } from "./execution-checks.ts";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TICKET_ID_RE = /^t-\d{8}-\d{6}-[a-z0-9]{4}$/;

function validSubjectId(subject: "ticket" | "goal" | "milestone", id: string): boolean {
	if (!id || id.length > 128) return false;
	if (UUID_RE.test(id)) return true;
	return subject === "ticket" && TICKET_ID_RE.test(id);
}

function publicCheck(spec: any): Record<string, unknown> {
	if (spec.kind === "cmd") {
		return {
			kind: "cmd",
			key: spec.key,
			argv: [...(spec.argv ?? [])],
			...(spec.cwd ? { cwd: spec.cwd } : {}),
			...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
		};
	}
	return {
		kind: "assert",
		key: spec.key,
		op: spec.op,
		...(spec.path ? { path: spec.path } : {}),
	};
}

export function mountExecutionChecksApi(app: Hono): void {
	app.get("/api/v1/agent/execution-checks", (c) => {
		if (!executionChecksRawEnabled()) {
			return c.json({ ok: false, error: "execution_checks_disabled" }, 404);
		}
		const subject = (c.req.query("subject") ?? "").trim();
		if (subject !== "ticket" && subject !== "goal" && subject !== "milestone") {
			return c.json({ error: "bad_request", message: "subject 必须是 ticket / goal / milestone" }, 400);
		}
		const id = (c.req.query("id") ?? "").trim();
		if (!validSubjectId(subject, id)) {
			return c.json({ error: "bad_request", message: "id 不合法" }, 400);
		}
		const checks = listSubjectChecks(subject, id).map((row) => publicCheck(row.spec));
		const verifications = listVerifications(subject, id, 20).map((verification) => {
			const rawResults = listVerificationResults(verification.id);
			const results =
				rawResults.length > 0
					? rawResults.map((row) => ({
							verificationId: verification.id,
							attempt: verification.attempt,
							trigger: verification.trigger,
							checkKey: row.checkKey,
							kind: row.kind,
							command: row.command,
							status: row.status,
							exitCode: row.exitCode,
							timeoutMs: row.timeoutMs,
							durationMs: row.durationMs,
							stdoutBytes: row.stdoutBytes,
							stderrBytes: row.stderrBytes,
							summary: row.summary,
							at: row.at,
						}))
					: verification.status === "abandoned"
						? listSubjectChecks(subject, id).map((row) => {
								const timeoutMs =
									row.spec.kind === "cmd" && typeof row.spec.timeoutMs === "number"
										? row.spec.timeoutMs
										: 30_000;
								return {
									verificationId: verification.id,
									attempt: verification.attempt,
									trigger: verification.trigger,
									checkKey: row.checkKey,
									kind: row.kind,
									command:
										row.spec.kind === "cmd"
											? row.spec.argv.join(" ").slice(0, 512)
											: `assert:${row.spec.op}${row.spec.path ? `:${row.spec.path}` : ""}`,
									status: "abandoned" as const,
									exitCode: null,
									timeoutMs,
									durationMs: 0,
									stdoutBytes: 0,
									stderrBytes: 0,
									summary: buildResultSummary({
										status: "error",
										exitCode: null,
										timeoutMs,
										durationMs: 0,
										stdoutBytes: 0,
										stderrBytes: 0,
										reason: "abandoned",
									}),
									at: verification.finishedAt ?? verification.startedAt,
								};
							})
						: [];
			return {
				attempt: verification.attempt,
				trigger: verification.trigger,
				status: verification.status,
				reworkScheduled: verification.reworkScheduled,
				stopReason: verification.stopReason,
				results,
			};
		});
		return c.json({
			ok: true,
			subject,
			checks,
			verifications,
		});
	});
}
