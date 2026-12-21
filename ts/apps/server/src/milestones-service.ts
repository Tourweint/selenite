/**
 * 阶段 4.1 目标与里程碑业务服务（2026-12-20）。
 *
 * 每个写方法：校验 → 主库事务（实体 + milestone_changes，必要时同事务写 4.2 checks）
 * → 提交后审计镜像（只枚举 / id / 计数；AUDIT_TIMELINE 关只停镜像）→ 首次 complete
 * 提交后旁路触发 4.3 复盘（不 await，失败只 warn）。
 *
 * 不静默改计划：状态只由显式动作改；目标正文变更只投影 goalStale，不自动改里程碑。
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
	CreateMilestoneRequest,
	ExecutionCheck,
	Milestone,
	MilestoneChange,
	MilestoneChangeKind,
	MilestoneStatus,
	MilestoneStatusAction,
	MilestoneTicketLink,
	MilestoneTicketLinkRequest,
	MilestoneTicketRole,
} from "@lifediary/shared";
import { executionChecksRawEnabled, milestonesEnabled, auditTimelineEnabled } from "@lifediary/core/flags";
import { partnersStore } from "@lifediary/agent/partner-rows.ts";
import { projectsStore } from "@lifediary/agent/projects.ts";
import { readJson, Store } from "@lifediary/chancellor/store";
import type { Ticket } from "@lifediary/chancellor/types";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import {
	deleteSubjectChecks,
	listSubjectChecks,
	saveSubjectChecks,
	type StoredCheckSpec,
} from "./execution-checks-store.ts";
import { validateExecutionChecks } from "./execution-checks.ts";
import { emitEvent, type EmitEventInput } from "./event-log.ts";
import {
	checksEqual,
	hashGoalText,
	MILESTONES_MAX_PER_PARTNER,
	MILESTONE_SORT_ORDER_STEP,
	milestoneFieldSummary,
	normalizeGoalText,
	planMilestoneStatusAction,
	resolveMilestoneLinkShape,
	validateMilestoneDescription,
	validateMilestoneReason,
	validateMilestoneSortOrder,
	validateMilestoneTitle,
} from "./milestones.ts";
import {
	countMilestoneRows,
	deleteMilestoneLinkWithChange,
	findMilestoneLinkByGroup,
	findMilestoneLinkByTicket,
	getMilestoneLinkRow,
	getMilestoneRow,
	insertMilestoneLinkWithChange,
	insertMilestoneWithChange,
	listMilestoneChangeRows,
	listMilestoneLinkRows,
	listMilestoneRows,
	maxMilestoneSortOrder,
	updateMilestoneWithChange,
	type MilestoneLinkRow,
	type MilestoneRow,
} from "./milestones-store.ts";
import { requestRetrospective, type RetrospectiveRequestInput } from "./retrospectives.ts";

export class MilestoneError extends Error {
	readonly status: 400 | 404 | 409;
	readonly error: string;

	constructor(status: 400 | 404 | 409, error: string, message: string) {
		super(message);
		this.name = "MilestoneError";
		this.status = status;
		this.error = error;
	}
}

export interface MilestoneServiceDeps {
	now?: () => number;
	/** 测试注入：替换 4.3 旁路触发（生产默认 requestRetrospective）。 */
	requestRetrospective?: (input: RetrospectiveRequestInput) => Promise<unknown>;
	/** 测试注入：替换事件镜像写入（生产默认 emitEvent）。 */
	emitAudit?: (input: EmitEventInput) => void;
}

function bad(message: string): MilestoneError {
	return new MilestoneError(400, "bad_request", message);
}

function errorSummary(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 120);
}

function requireEnabled(): void {
	if (!milestonesEnabled()) {
		throw new MilestoneError(404, "milestones_disabled", "里程碑未开启");
	}
}

function requirePartner(partnerId: string) {
	const partner = partnersStore().get(partnerId);
	if (!partner) throw new MilestoneError(404, "partner_not_found", "执事不存在");
	return partner;
}

function requireMilestone(id: string): MilestoneRow {
	const row = getMilestoneRow(id);
	if (!row) throw new MilestoneError(404, "milestone_not_found", "里程碑不存在");
	return row;
}

function projectExists(projectId: string): boolean {
	try {
		return projectsStore()
			.listProjects(true)
			.some((project) => project.id === projectId);
	} catch {
		return false;
	}
}

function resolveProjectForChecks(
	ref: string | null | undefined,
): { ok: true; projectId: string; projectRoot: string } | { ok: false; message: string } {
	const value = (ref ?? "").trim();
	if (!value) return { ok: false, message: "配置 checks 时必须同时指定已登记项目 project" };
	const resolved = projectsStore().resolveForUse(value);
	if (!resolved.ok) return { ok: false, message: resolved.message };
	return {
		ok: true,
		projectId: resolved.project.id,
		projectRoot: resolved.project.rootPath,
	};
}

function publicCheck(spec: StoredCheckSpec): ExecutionCheck {
	if (spec.kind === "cmd") {
		return {
			kind: "cmd",
			key: spec.key,
			argv: [...spec.argv],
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

function currentChecksOf(milestoneId: string): ExecutionCheck[] {
	if (!executionChecksRawEnabled()) return [];
	return listSubjectChecks("milestone", milestoneId).map((row) => publicCheck(row.spec));
}

function checksCountOf(milestoneId: string): number {
	if (!executionChecksRawEnabled()) return 0;
	try {
		return listSubjectChecks("milestone", milestoneId).length;
	} catch {
		return 0;
	}
}

function currentGoalText(partnerId: string): string | null {
	return partnersStore().get(partnerId)?.currentGoal ?? null;
}

function goalStaleOf(row: MilestoneRow, goalText: string | null): boolean {
	const normalized = normalizeGoalText(goalText);
	if (!normalized) return true;
	return row.goalHash !== hashGoalText(goalText);
}

function linkAvailability(links: readonly MilestoneLinkRow[]): Map<string, boolean> {
	const out = new Map<string, boolean>();
	if (links.length === 0) return out;
	let store: Store | null = null;
	try {
		store = new Store(chancellorWorkRoot());
	} catch {
		for (const link of links) out.set(link.id, false);
		return out;
	}
	try {
		for (const link of links) {
			let available = true;
			if (link.ticketId) {
				const ticket = readJson<Ticket>(path.join(store.ticketDir(link.ticketId), "ticket.json"));
				if (!ticket) available = false;
			}
			if (available && link.groupId) {
				try {
					if (store.ticketsInGroup(link.groupId).length === 0) available = false;
				} catch {
					available = false;
				}
			}
			if (!link.ticketId && !link.groupId) available = false;
			out.set(link.id, available);
		}
	} catch {
		for (const link of links) out.set(link.id, false);
	} finally {
		try {
			store?.close();
		} catch {
			/* ignore */
		}
	}
	return out;
}

function projectLink(row: MilestoneLinkRow, available: boolean): MilestoneTicketLink {
	return {
		linkId: row.id,
		ticketId: row.ticketId,
		groupId: row.groupId,
		role: row.role,
		linkSource: row.linkSource,
		available,
		createdAt: row.createdAt,
	};
}

function projectMilestone(row: MilestoneRow, goalText: string | null): Milestone {
	const links = listMilestoneLinkRows(row.id);
	const available = linkAvailability(links);
	const checks = currentChecksOf(row.id);
	return {
		milestoneId: row.id,
		partnerId: row.partnerId,
		title: row.title,
		description: row.description,
		status: row.status,
		sortOrder: row.sortOrder,
		projectId: row.projectId,
		goalStale: goalStaleOf(row, goalText),
		...(checks.length > 0 ? { checks } : {}),
		linkedTickets: links.map((link) => projectLink(link, available.get(link.id) === true)),
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		completedAt: row.completedAt,
	};
}

function mirrorAudit(
	partnerId: string,
	milestoneId: string,
	changeKind: MilestoneChangeKind,
	actorKind: "user" | "system" | "confirmed_suggestion",
	extras: {
		status?: MilestoneStatus;
		sortOrder?: number;
		linkRole?: MilestoneTicketRole;
		checkCount?: number;
	},
	deps: MilestoneServiceDeps,
): void {
	if (!auditTimelineEnabled()) return;
	const emit = deps.emitAudit ?? emitEvent;
	try {
		emit({
			scope: "autonomy",
			scopeId: partnerId,
			kind: "state",
			actor: actorKind === "system" ? "system" : "user",
			data: {
				source: "milestone",
				subjectId: milestoneId,
				action: changeKind,
				...(extras.status ? { status: extras.status } : {}),
				...(typeof extras.sortOrder === "number" ? { sortOrder: extras.sortOrder } : {}),
				...(extras.linkRole ? { linkRole: extras.linkRole } : {}),
				...(typeof extras.checkCount === "number" ? { checkCount: extras.checkCount } : {}),
			},
		});
	} catch (error) {
		console.warn(
			`[milestone] 审计镜像写入失败（不影响流程；id=${milestoneId.slice(0, 8)}）: ${errorSummary(error)}`,
		);
	}
}

function validateLinkReferences(shape: {
	ticketId: string | null;
	groupId: string | null;
}): void {
	const store = new Store(chancellorWorkRoot());
	try {
		if (shape.ticketId) {
			const ticket = readJson<Ticket>(
				path.join(store.ticketDir(shape.ticketId), "ticket.json"),
			);
			if (!ticket) throw bad("票不存在");
		}
		if (shape.groupId) {
			const tickets = store.ticketsInGroup(shape.groupId);
			if (tickets.length === 0) throw bad("组不存在或没有票");
		}
	} finally {
		store.close();
	}
}

function computeChecksInput(
	rawChecks: readonly ExecutionCheck[] | undefined,
): { checks: ExecutionCheck[] } | null {
	if (rawChecks === undefined) return null;
	if (!executionChecksRawEnabled()) {
		throw new MilestoneError(404, "execution_checks_disabled", "可执行验收未开启");
	}
	const validated = validateExecutionChecks(rawChecks);
	if (!validated.ok) throw bad(validated.message);
	return { checks: validated.checks };
}

function saveChecksInTransaction(
	milestoneId: string,
	checks: readonly ExecutionCheck[],
	projectRoot: string,
): void {
	const ok = saveSubjectChecks(
		"milestone",
		milestoneId,
		checks.map((check) => ({ check })),
		{ ...(projectRoot ? { projectRoot } : {}) },
	);
	if (!ok) throw new Error("milestone_checks_save_failed");
}

function clearChecksInTransaction(milestoneId: string): void {
	const ok = deleteSubjectChecks("milestone", milestoneId);
	if (!ok) throw new Error("milestone_checks_clear_failed");
}

/* ── 查询 ─────────────────────────────────────────────────── */

export function getGoalSummary(partnerId: string): { status: string; reason: string } | null {
	const goal = partnersStore().goals.get(partnerId);
	return goal ? { status: goal.status, reason: goal.reason } : null;
}

export function listMilestones(
	partnerId: string,
	options: { includeArchived?: boolean } = {},
): Milestone[] {
	requireEnabled();
	const partner = requirePartner(partnerId);
	const rows = listMilestoneRows(partnerId, options.includeArchived === true);
	const goalText = partner.currentGoal ?? null;
	return rows.map((row) => projectMilestone(row, goalText));
}

export function getMilestone(id: string): Milestone {
	requireEnabled();
	const row = requireMilestone(id);
	return projectMilestone(row, currentGoalText(row.partnerId));
}

export function listMilestoneChanges(id: string, limit = 50): MilestoneChange[] {
	requireEnabled();
	requireMilestone(id);
	if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
		throw bad("limit 必须是 1–200 的整数");
	}
	const rows = listMilestoneChangeRows(id, limit);
	return rows.map((row) => ({
		changeId: row.id,
		milestoneId: row.milestoneId,
		changeKind: row.changeKind,
		actorKind: row.actorKind,
		source: row.source,
		before: row.before,
		after: row.after,
		reason: row.reason,
		createdAt: row.createdAt,
	}));
}

/* ── 创建 ─────────────────────────────────────────────────── */

export function createMilestone(
	partnerId: string,
	input: CreateMilestoneRequest,
	deps: MilestoneServiceDeps = {},
): Milestone {
	requireEnabled();
	const partner = requirePartner(partnerId);
	const title = validateMilestoneTitle(input.title);
	if (!title.ok) throw bad(title.message);
	const description =
		input.description === undefined
			? { ok: true as const, value: "" }
			: validateMilestoneDescription(input.description);
	if (!description.ok) throw bad(description.message);
	const goalText = partner.currentGoal ?? null;
	if (!normalizeGoalText(goalText)) {
		throw bad("当前目标为空，请先设置目标");
	}
	const checksInput = computeChecksInput(input.checks);
	if (countMilestoneRows(partnerId) >= MILESTONES_MAX_PER_PARTNER) {
		throw bad(`每个执事最多 ${MILESTONES_MAX_PER_PARTNER} 条里程碑`);
	}

	let projectId: string | null = null;
	const rawProject = typeof input.project === "string" ? input.project.trim() : "";
	if (rawProject) {
		if (!projectExists(rawProject)) throw bad("项目不存在");
		projectId = rawProject;
	}

	let sortOrder: number;
	if (input.sortOrder === undefined) {
		sortOrder = maxMilestoneSortOrder(partnerId) + MILESTONE_SORT_ORDER_STEP;
	} else {
		const validated = validateMilestoneSortOrder(input.sortOrder);
		if (!validated.ok) throw bad(validated.message);
		sortOrder = validated.value;
	}

	let checks: ExecutionCheck[] = [];
	let projectRoot = "";
	if (checksInput) {
		checks = checksInput.checks;
		if (checks.length > 0) {
			const resolved = resolveProjectForChecks(projectId);
			if (!resolved.ok) throw bad(resolved.message);
			projectId = resolved.projectId;
			projectRoot = resolved.projectRoot;
		}
	}

	const now = deps.now ? deps.now() : Date.now();
	const row: MilestoneRow = {
		id: randomUUID(),
		partnerId,
		goalHash: hashGoalText(goalText),
		title: title.value,
		description: description.value,
		status: "planned",
		sortOrder,
		projectId,
		createdBy: "user",
		createdAt: now,
		updatedAt: now,
		completedAt: null,
	};
	const change = {
		milestoneId: row.id,
		partnerId,
		changeKind: "created" as const,
		actorKind: "user" as const,
		actorId: partnerId,
		source: "api" as const,
		before: null,
		after: milestoneFieldSummary({
			...row,
			checkCount: checks.length,
		}),
		reason: null,
		createdAt: now,
	};
	insertMilestoneWithChange(
		row,
		change,
		checks.length > 0
			? () => saveChecksInTransaction(row.id, checks, projectRoot)
			: undefined,
	);
	mirrorAudit(
		partnerId,
		row.id,
		"created",
		"user",
		{ status: row.status, sortOrder: row.sortOrder, checkCount: checks.length },
		deps,
	);
	return projectMilestone(row, goalText);
}

/* ── 修改 ─────────────────────────────────────────────────── */

export function updateMilestone(
	id: string,
	input: {
		title?: string;
		description?: string;
		project?: string | null;
		sortOrder?: number;
		checks?: ExecutionCheck[];
		reason?: string;
	},
	deps: MilestoneServiceDeps = {},
): Milestone {
	requireEnabled();
	const row = requireMilestone(id);
	if (row.status === "archived") {
		throw new MilestoneError(409, "milestone_archived", "里程碑已归档，不能再改");
	}
	const reason = validateMilestoneReason(input.reason);
	if (!reason.ok) throw bad(reason.message);

	let title = row.title;
	if (input.title !== undefined) {
		const validated = validateMilestoneTitle(input.title);
		if (!validated.ok) throw bad(validated.message);
		title = validated.value;
	}
	let description = row.description;
	if (input.description !== undefined) {
		const validated = validateMilestoneDescription(input.description);
		if (!validated.ok) throw bad(validated.message);
		description = validated.value;
	}
	let sortOrder = row.sortOrder;
	if (input.sortOrder !== undefined) {
		const validated = validateMilestoneSortOrder(input.sortOrder);
		if (!validated.ok) throw bad(validated.message);
		sortOrder = validated.value;
	}
	let projectId = row.projectId;
	if (input.project !== undefined) {
		if (input.project === null) {
			projectId = null;
		} else {
			const trimmed = input.project.trim();
			if (!trimmed) projectId = null;
			else {
				if (!projectExists(trimmed)) throw bad("项目不存在");
				projectId = trimmed;
			}
		}
	}

	const existingChecks = currentChecksOf(id);
	const existingCount = checksCountOf(id);
	const checksInput = computeChecksInput(input.checks);
	let checksChanged = false;
	let checksAfter: ExecutionCheck[] = [];
	let checksCountAfter = existingCount;
	let checksProjectRoot = "";
	if (checksInput) {
		checksAfter = checksInput.checks;
		checksChanged = !checksEqual(existingChecks, checksAfter);
		if (checksChanged && checksAfter.length > 0) {
			const resolved = resolveProjectForChecks(projectId);
			if (!resolved.ok) throw bad(resolved.message);
			projectId = resolved.projectId;
			checksProjectRoot = resolved.projectRoot;
			const keys = new Set([
				...existingChecks.map((check) => check.key),
				...checksAfter.map((check) => check.key),
			]);
			checksCountAfter = keys.size;
		} else if (checksChanged && checksAfter.length === 0) {
			checksCountAfter = 0;
		}
	}

	const changed =
		title !== row.title ||
		description !== row.description ||
		sortOrder !== row.sortOrder ||
		projectId !== row.projectId ||
		checksChanged;
	const goalText = currentGoalText(row.partnerId);
	if (!changed) return projectMilestone(row, goalText);

	const now = deps.now ? deps.now() : Date.now();
	const next: MilestoneRow = {
		...row,
		title,
		description,
		sortOrder,
		projectId,
		updatedAt: now,
	};
	const changeKind: MilestoneChangeKind = sortOrder !== row.sortOrder &&
		title === row.title &&
		description === row.description &&
		projectId === row.projectId &&
		!checksChanged
		? "reordered"
		: "updated";
	const change = {
		milestoneId: id,
		partnerId: row.partnerId,
		changeKind,
		actorKind: "user" as const,
		actorId: row.partnerId,
		source: "api" as const,
		before: milestoneFieldSummary({ ...row, checkCount: existingCount }),
		after: milestoneFieldSummary({ ...next, checkCount: checksCountAfter }),
		reason: reason.value,
		createdAt: now,
	};
	let extra: (() => void) | undefined;
	if (checksChanged) {
		extra =
			checksAfter.length === 0
				? () => clearChecksInTransaction(id)
				: () => saveChecksInTransaction(id, checksAfter, checksProjectRoot);
	}
	const result = updateMilestoneWithChange(next, { kind: "notArchived" }, change, extra);
	if (!result.ok) {
		if (result.reason === "archived") {
			throw new MilestoneError(409, "milestone_archived", "里程碑已归档，不能再改");
		}
		throw new MilestoneError(404, "milestone_not_found", "里程碑不存在");
	}
	mirrorAudit(
		row.partnerId,
		id,
		changeKind,
		"user",
		{ status: next.status, sortOrder: next.sortOrder, checkCount: checksCountAfter },
		deps,
	);
	return projectMilestone(next, goalText);
}

/* ── 状态动作 ─────────────────────────────────────────────── */

export function applyMilestoneStatusAction(
	id: string,
	input: { action: MilestoneStatusAction; reason?: string },
	deps: MilestoneServiceDeps = {},
): Milestone {
	requireEnabled();
	const row = requireMilestone(id);
	const reason = validateMilestoneReason(input.reason);
	if (!reason.ok) throw bad(reason.message);
	const plan = planMilestoneStatusAction(row.status, input.action);
	if (!plan.ok) {
		if (plan.reason === "archived") {
			throw new MilestoneError(409, "milestone_archived", "里程碑已归档，不能再改");
		}
		throw bad("当前状态不支持该动作");
	}
	const goalText = currentGoalText(row.partnerId);
	if (plan.noop) return projectMilestone(row, goalText);

	const now = deps.now ? deps.now() : Date.now();
	const next: MilestoneRow = {
		...row,
		status: plan.nextStatus,
		updatedAt: now,
		completedAt:
			plan.nextStatus === "done"
				? now
				: input.action === "reopen"
					? null
					: row.completedAt,
	};
	const checkCount = checksCountOf(id);
	const change = {
		milestoneId: id,
		partnerId: row.partnerId,
		changeKind: plan.changeKind,
		actorKind: "user" as const,
		actorId: row.partnerId,
		source: "api" as const,
		before: milestoneFieldSummary({ ...row, checkCount }),
		after: milestoneFieldSummary({ ...next, checkCount }),
		reason: reason.value,
		createdAt: now,
	};
	const result = updateMilestoneWithChange(
		next,
		{ kind: "status", expected: row.status },
		change,
	);
	if (!result.ok) {
		if (result.reason === "archived") {
			throw new MilestoneError(409, "milestone_archived", "里程碑已归档，不能再改");
		}
		if (result.reason === "not_found") {
			throw new MilestoneError(404, "milestone_not_found", "里程碑不存在");
		}
		throw bad("状态已变化，请刷新后重试");
	}
	mirrorAudit(
		row.partnerId,
		id,
		plan.changeKind,
		"user",
		{ status: next.status, sortOrder: next.sortOrder, checkCount },
		deps,
	);

	if (next.status === "done" && row.status !== "done") {
		const trigger = deps.requestRetrospective ?? requestRetrospective;
		const warn = (error: unknown): void => {
			console.warn(
				`[milestone] 触发复盘失败（不影响状态；id=${id.slice(0, 8)}）: ${errorSummary(error)}`,
			);
		};
		try {
			void Promise.resolve(
				trigger({
					triggerKind: "milestone_end",
					subjectType: "milestone",
					subjectId: id,
					...(row.projectId ? { projectId: row.projectId } : {}),
				}),
			).catch(warn);
		} catch (error) {
			warn(error);
		}
	}
	return projectMilestone(next, goalText);
}

/* ── 目标重新对齐 ─────────────────────────────────────────── */

export function reanchorMilestone(
	id: string,
	input: { reason?: string } = {},
	deps: MilestoneServiceDeps = {},
): Milestone {
	requireEnabled();
	const row = requireMilestone(id);
	if (row.status === "archived") {
		throw new MilestoneError(409, "milestone_archived", "里程碑已归档，不能再改");
	}
	const reason = validateMilestoneReason(input.reason);
	if (!reason.ok) throw bad(reason.message);
	const goalText = currentGoalText(row.partnerId);
	if (!normalizeGoalText(goalText)) throw bad("当前目标为空，无法重新对齐");
	const newHash = hashGoalText(goalText);
	if (newHash === row.goalHash) return projectMilestone(row, goalText);
	const now = deps.now ? deps.now() : Date.now();
	const next: MilestoneRow = { ...row, goalHash: newHash, updatedAt: now };
	const checkCount = checksCountOf(id);
	const change = {
		milestoneId: id,
		partnerId: row.partnerId,
		changeKind: "goal_reanchored" as const,
		actorKind: "user" as const,
		actorId: row.partnerId,
		source: "api" as const,
		before: { goalHash: row.goalHash },
		after: { goalHash: newHash },
		reason: reason.value,
		createdAt: now,
	};
	const result = updateMilestoneWithChange(next, { kind: "notArchived" }, change);
	if (!result.ok) {
		if (result.reason === "archived") {
			throw new MilestoneError(409, "milestone_archived", "里程碑已归档，不能再改");
		}
		throw new MilestoneError(404, "milestone_not_found", "里程碑不存在");
	}
	mirrorAudit(row.partnerId, id, "goal_reanchored", "user", { checkCount }, deps);
	return projectMilestone(next, goalText);
}

/* ── 票树关联 ─────────────────────────────────────────────── */

export function linkMilestoneTicket(
	id: string,
	input: MilestoneTicketLinkRequest,
	deps: MilestoneServiceDeps = {},
): { link: MilestoneTicketLink; created: boolean } {
	requireEnabled();
	const row = requireMilestone(id);
	if (row.status === "archived") {
		throw new MilestoneError(409, "milestone_archived", "里程碑已归档，不能再改");
	}
	const shape = resolveMilestoneLinkShape(input);
	if (!shape.ok) throw bad(shape.message);
	const value = shape.value;
	if (!input.role && !value.groupId && value.ticketId) {
		// 缺省角色：有子票的票当根票（root），否则按单票（member）。
		const rootStore = new Store(chancellorWorkRoot());
		try {
			if (rootStore.childrenOf(value.ticketId).length > 0) value.role = "root";
		} catch {
			/* 读不到子票按 member */
		} finally {
			rootStore.close();
		}
	}
	validateLinkReferences(value);

	const existingTicket = value.ticketId
		? findMilestoneLinkByTicket(id, value.ticketId)
		: null;
	const existing = existingTicket
		?? (value.groupId ? findMilestoneLinkByGroup(id, value.groupId, value.role) : null);
	if (existing) {
		return { link: projectLink(existing, true), created: false };
	}

	const now = deps.now ? deps.now() : Date.now();
	const link: MilestoneLinkRow = {
		id: randomUUID(),
		milestoneId: id,
		ticketId: value.ticketId,
		groupId: value.groupId,
		role: value.role,
		linkSource: "manual",
		createdBy: "user",
		createdAt: now,
	};
	const change = {
		milestoneId: id,
		partnerId: row.partnerId,
		changeKind: "ticket_linked" as const,
		actorKind: "user" as const,
		actorId: row.partnerId,
		source: "api" as const,
		before: null,
		after: {
			ticketId: link.ticketId,
			groupId: link.groupId,
			role: link.role,
			linkSource: link.linkSource,
		},
		reason: null,
		createdAt: now,
	};
	insertMilestoneLinkWithChange(link, change);
	mirrorAudit(row.partnerId, id, "ticket_linked", "user", { linkRole: link.role }, deps);
	return { link: projectLink(link, true), created: true };
}

export function unlinkMilestoneTicket(
	id: string,
	linkId: string,
	deps: MilestoneServiceDeps = {},
): void {
	requireEnabled();
	const row = requireMilestone(id);
	if (row.status === "archived") {
		throw new MilestoneError(409, "milestone_archived", "里程碑已归档，不能再改");
	}
	const link = getMilestoneLinkRow(linkId);
	if (!link || link.milestoneId !== id) {
		throw new MilestoneError(404, "link_not_found", "关联不存在");
	}
	const now = deps.now ? deps.now() : Date.now();
	const change = {
		milestoneId: id,
		partnerId: row.partnerId,
		changeKind: "ticket_unlinked" as const,
		actorKind: "user" as const,
		actorId: row.partnerId,
		source: "api" as const,
		before: {
			ticketId: link.ticketId,
			groupId: link.groupId,
			role: link.role,
			linkSource: link.linkSource,
		},
		after: null,
		reason: null,
		createdAt: now,
	};
	const result = deleteMilestoneLinkWithChange(linkId, id, change);
	if (!result.ok) throw new MilestoneError(404, "link_not_found", "关联不存在");
	mirrorAudit(row.partnerId, id, "ticket_unlinked", "user", { linkRole: link.role }, deps);
}
