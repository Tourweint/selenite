/**
 * 阶段 4.1 目标与里程碑：纯逻辑（2026-12-20）。
 *
 * 无 I/O、不读 env、不碰数据库：
 * - 目标正文归一化 + sha256（只用于检测漂移，不保存正文）；
 * - 标题 / 说明 / 原因 / 排序校验；
 * - 状态机显式动作判定（幂等 / 非法 / 归档）；
 * - 票树关联角色推导与形状校验；
 * - 变更记录字段摘要（只含功能字段摘要，不含对话 / 检查输出 / 密钥）。
 *
 * 不变量：里程碑不是裁判（完成由人显式动作）；不静默改计划（每次真实变更同事务留痕）。
 */

import { createHash } from "node:crypto";
import type {
	ExecutionCheck,
	MilestoneChangeKind,
	MilestoneStatus,
	MilestoneStatusAction,
	MilestoneTicketLinkRequest,
	MilestoneTicketRole,
} from "@lifediary/shared";

export const MILESTONES_MAX_PER_PARTNER = 50;
export const MILESTONE_TITLE_MAX = 120;
export const MILESTONE_DESCRIPTION_MAX = 1000;
export const MILESTONE_REASON_MAX = 200;
export const MILESTONE_SORT_ORDER_MAX = 1_000_000;
export const MILESTONE_SORT_ORDER_STEP = 10;

const UUID_V4_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isMilestoneUuidV4(value: string): boolean {
	return UUID_V4_RE.test(value);
}

export function charLength(value: string): number {
	return [...value].length;
}

/** 目标正文归一化：trim + 连续空白折叠成一个空格。 */
export function normalizeGoalText(text: string | null | undefined): string {
	return String(text ?? "")
		.trim()
		.replace(/\s+/g, " ");
}

/** 归一化后的 sha256 十六进制；空目标 = 空串哈希（读时另判 stale）。 */
export function hashGoalText(text: string | null | undefined): string {
	return createHash("sha256").update(normalizeGoalText(text), "utf8").digest("hex");
}

export function validateMilestoneTitle(raw: unknown): { ok: true; value: string } | { ok: false; message: string } {
	if (typeof raw !== "string") return { ok: false, message: "title 必须是字符串" };
	const value = raw.trim();
	if (!value) return { ok: false, message: "title 不能为空" };
	if (charLength(value) > MILESTONE_TITLE_MAX) {
		return { ok: false, message: `title 不能超过 ${MILESTONE_TITLE_MAX} 字` };
	}
	return { ok: true, value };
}

export function validateMilestoneDescription(
	raw: unknown,
): { ok: true; value: string } | { ok: false; message: string } {
	if (typeof raw !== "string") return { ok: false, message: "description 必须是字符串" };
	if (charLength(raw) > MILESTONE_DESCRIPTION_MAX) {
		return { ok: false, message: `description 不能超过 ${MILESTONE_DESCRIPTION_MAX} 字` };
	}
	return { ok: true, value: raw };
}

export function validateMilestoneReason(
	raw: unknown,
): { ok: true; value: string | null } | { ok: false; message: string } {
	if (raw === undefined || raw === null) return { ok: true, value: null };
	if (typeof raw !== "string") return { ok: false, message: "reason 必须是字符串" };
	const value = raw.trim();
	if (charLength(value) > MILESTONE_REASON_MAX) {
		return { ok: false, message: `reason 不能超过 ${MILESTONE_REASON_MAX} 字` };
	}
	return { ok: true, value: value || null };
}

export function validateMilestoneSortOrder(
	raw: unknown,
): { ok: true; value: number } | { ok: false; message: string } {
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MILESTONE_SORT_ORDER_MAX) {
		return { ok: false, message: `sortOrder 必须是 0–${MILESTONE_SORT_ORDER_MAX} 的整数` };
	}
	return { ok: true, value: raw };
}

export type StatusActionPlan =
	| { ok: true; noop: true }
	| { ok: true; noop: false; nextStatus: MilestoneStatus; changeKind: MilestoneChangeKind }
	| { ok: false; reason: "archived" | "invalid" };

const ACTION_TARGET: Record<MilestoneStatusAction, MilestoneStatus> = {
	activate: "active",
	pause: "paused",
	resume: "active",
	complete: "done",
	reopen: "active",
	archive: "archived",
};

const ACTION_ALLOWED_FROM: Record<MilestoneStatusAction, readonly MilestoneStatus[]> = {
	activate: ["planned"],
	pause: ["active", "planned"],
	resume: ["paused"],
	complete: ["planned", "active", "paused"],
	reopen: ["done"],
	archive: ["planned", "active", "paused", "done"],
};

/**
 * 显式状态动作：
 * - archived 后任何动作（含再次 archive）→ archived（端点映射 409 milestone_archived）；
 * - 当前状态已等于目标状态 → noop（幂等 200，不重复留痕）；
 * - 只允许设计表列出的显式迁移；其它非法迁移 → invalid（400）。
 */
export function planMilestoneStatusAction(
	current: MilestoneStatus,
	action: MilestoneStatusAction,
): StatusActionPlan {
	if (current === "archived") return { ok: false, reason: "archived" };
	const target = ACTION_TARGET[action];
	if (current === target) return { ok: true, noop: true };
	if (!ACTION_ALLOWED_FROM[action].includes(current)) {
		return { ok: false, reason: "invalid" };
	}
	const changeKind: MilestoneChangeKind =
		action === "archive" ? "archived" : action === "reopen" ? "reopened" : "status_changed";
	return { ok: true, noop: false, nextStatus: target, changeKind };
}

export interface ResolvedLinkShape {
	ticketId: string | null;
	groupId: string | null;
	role: MilestoneTicketRole;
}

export function resolveMilestoneLinkShape(
	input: MilestoneTicketLinkRequest,
): { ok: true; value: ResolvedLinkShape } | { ok: false; message: string } {
	const ticketId = typeof input.ticketId === "string" ? input.ticketId.trim() : "";
	const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
	if (!ticketId && !groupId) {
		return { ok: false, message: "ticketId 或 groupId 至少填一个" };
	}
	let role: MilestoneTicketRole;
	if (input.role) {
		role = input.role;
	} else if (ticketId && groupId) {
		role = "root";
	} else if (ticketId) {
		role = "member";
	} else {
		role = "group";
	}
	if (role === "group" && !groupId) {
		return { ok: false, message: "role=group 时必须提供 groupId" };
	}
	if ((role === "root" || role === "member") && !ticketId) {
		return { ok: false, message: `role=${role} 时必须提供 ticketId` };
	}
	if (role === "member" && groupId) {
		return { ok: false, message: "role=member 不接受 groupId" };
	}
	return { ok: true, value: { ticketId: ticketId || null, groupId: groupId || null, role } };
}

export interface MilestoneFieldSummary {
	title: string;
	description: string;
	status: MilestoneStatus;
	sortOrder: number;
	projectId: string | null;
	completedAt: number | null;
	checkCount: number;
}

export interface MilestoneChangeSummaryInput {
	title: string;
	description: string;
	status: MilestoneStatus;
	sortOrder: number;
	projectId: string | null;
	completedAt: number | null;
	checkCount: number;
}

/** 功能数据简短摘要：不含密钥 / 对话 / 检查输出；只用于 milestone_changes.before/after_json。 */
export function milestoneFieldSummary(input: MilestoneChangeSummaryInput): MilestoneFieldSummary {
	return {
		title: input.title,
		description: input.description,
		status: input.status,
		sortOrder: input.sortOrder,
		projectId: input.projectId,
		completedAt: input.completedAt,
		checkCount: input.checkCount,
	};
}

export function checksEqual(
	left: readonly ExecutionCheck[],
	right: readonly ExecutionCheck[],
): boolean {
	if (left.length !== right.length) return false;
	const byKey = (items: readonly ExecutionCheck[]) =>
		[...items].sort((a, b) => a.key.localeCompare(b.key));
	const a = byKey(left);
	const b = byKey(right);
	return JSON.stringify(a) === JSON.stringify(b);
}
