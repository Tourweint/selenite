/**
 * 阶段 4.1 目标与里程碑存储（`milestones` / `milestone_ticket_links` / `milestone_changes`，
 * 迁移 0011，2026-12-20）。
 *
 * 读写口径：
 * - 落主库 `.data/lifediary.sqlite`，经 `getStorageDb()`（同一套版本迁移）；
 * - 写操作使用显式事务（BEGIN IMMEDIATE / COMMIT / ROLLBACK）：实体变更与
 *   `milestone_changes` 记录同一事务；变更记录写入失败 → 实体变更回滚（不静默改计划）；
 * - 软归档不物理删除；功能表长期保留，不进 30 天 event_log 清理；
 * - 不打印标题 / 说明 / 原因 / 检查正文（日志纪律由调用方守）。
 */

import { randomUUID } from "node:crypto";
import type {
	MilestoneChangeActor,
	MilestoneChangeKind,
	MilestoneStatus,
	MilestoneTicketRole,
} from "@lifediary/shared";
import { getStorageDb } from "./storage-tables.ts";

export interface MilestoneRow {
	id: string;
	partnerId: string;
	goalHash: string;
	title: string;
	description: string;
	status: MilestoneStatus;
	sortOrder: number;
	projectId: string | null;
	createdBy: string;
	createdAt: number;
	updatedAt: number;
	completedAt: number | null;
}

export interface MilestoneLinkRow {
	id: string;
	milestoneId: string;
	ticketId: string | null;
	groupId: string | null;
	role: MilestoneTicketRole;
	linkSource: "manual" | "suggested_confirmed";
	createdBy: string;
	createdAt: number;
}

export interface MilestoneChangeInput {
	milestoneId: string;
	partnerId: string;
	changeKind: MilestoneChangeKind;
	actorKind: MilestoneChangeActor;
	actorId?: string | null;
	source: "api" | "goal_mode" | "suggestion";
	before: object | null;
	after: object | null;
	reason?: string | null;
	createdAt: number;
}

export interface MilestoneChangeRow {
	id: string;
	milestoneId: string;
	partnerId: string;
	changeKind: MilestoneChangeKind;
	actorKind: MilestoneChangeActor;
	actorId: string | null;
	source: "api" | "goal_mode" | "suggestion";
	before: Record<string, unknown> | null;
	after: Record<string, unknown> | null;
	reason: string | null;
	createdAt: number;
}

export type MilestoneUpdateGuard =
	| { kind: "notArchived" }
	| { kind: "status"; expected: MilestoneStatus };

export type MilestoneUpdateResult =
	| { ok: true }
	| { ok: false; reason: "not_found" | "archived" | "status_mismatch" };

const SELECT_MILESTONE =
	"id, partner_id, goal_hash, title, description, status, sort_order, project_id, created_by, created_at, updated_at, completed_at";
const SELECT_LINK =
	"id, milestone_id, ticket_id, group_id, role, link_source, created_by, created_at";
const SELECT_CHANGE =
	"id, milestone_id, partner_id, change_kind, actor_kind, actor_id, source, before_json, after_json, reason, created_at";

function parseObject(raw: unknown): Record<string, unknown> | null {
	if (typeof raw !== "string" || !raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function toMilestoneRow(row: Record<string, unknown>): MilestoneRow {
	return {
		id: String(row.id),
		partnerId: String(row.partner_id),
		goalHash: String(row.goal_hash),
		title: String(row.title),
		description: String(row.description ?? ""),
		status: String(row.status) as MilestoneStatus,
		sortOrder: Number(row.sort_order) || 0,
		projectId:
			row.project_id === null || row.project_id === undefined ? null : String(row.project_id),
		createdBy: String(row.created_by ?? "user"),
		createdAt: Number(row.created_at) || 0,
		updatedAt: Number(row.updated_at) || 0,
		completedAt:
			row.completed_at === null || row.completed_at === undefined
				? null
				: Number(row.completed_at) || 0,
	};
}

function toLinkRow(row: Record<string, unknown>): MilestoneLinkRow {
	return {
		id: String(row.id),
		milestoneId: String(row.milestone_id),
		ticketId:
			row.ticket_id === null || row.ticket_id === undefined ? null : String(row.ticket_id),
		groupId:
			row.group_id === null || row.group_id === undefined ? null : String(row.group_id),
		role: String(row.role) as MilestoneTicketRole,
		linkSource:
			String(row.link_source) === "suggested_confirmed" ? "suggested_confirmed" : "manual",
		createdBy: String(row.created_by ?? "user"),
		createdAt: Number(row.created_at) || 0,
	};
}

function toChangeRow(row: Record<string, unknown>): MilestoneChangeRow {
	return {
		id: String(row.id),
		milestoneId: String(row.milestone_id),
		partnerId: String(row.partner_id),
		changeKind: String(row.change_kind) as MilestoneChangeKind,
		actorKind: String(row.actor_kind) as MilestoneChangeActor,
		actorId:
			row.actor_id === null || row.actor_id === undefined ? null : String(row.actor_id),
		source: String(row.source) as MilestoneChangeRow["source"],
		before: parseObject(row.before_json),
		after: parseObject(row.after_json),
		reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
		createdAt: Number(row.created_at) || 0,
	};
}

function withTransaction<T>(work: () => T): T {
	const db = getStorageDb();
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = work();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* 事务可能没开起来 */
		}
		throw error;
	}
}

function insertChangeRow(change: MilestoneChangeInput): string {
	const id = randomUUID();
	getStorageDb()
		.prepare(
			`INSERT INTO milestone_changes
			 (id, milestone_id, partner_id, change_kind, actor_kind, actor_id, source, before_json, after_json, reason, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			id,
			change.milestoneId,
			change.partnerId,
			change.changeKind,
			change.actorKind,
			change.actorId ?? null,
			change.source,
			change.before === null ? null : JSON.stringify(change.before),
			change.after === null ? null : JSON.stringify(change.after),
			change.reason ?? null,
			change.createdAt,
		);
	return id;
}

function insertMilestoneRow(row: MilestoneRow): void {
	getStorageDb()
		.prepare(
			`INSERT INTO milestones
			 (id, partner_id, goal_hash, title, description, status, sort_order, project_id, created_by, created_at, updated_at, completed_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			row.id,
			row.partnerId,
			row.goalHash,
			row.title,
			row.description,
			row.status,
			row.sortOrder,
			row.projectId,
			row.createdBy,
			row.createdAt,
			row.updatedAt,
			row.completedAt,
		);
}

export function getMilestoneRow(id: string): MilestoneRow | null {
	const row = getStorageDb()
		.prepare(`SELECT ${SELECT_MILESTONE} FROM milestones WHERE id = ?`)
		.get(id) as Record<string, unknown> | undefined;
	return row ? toMilestoneRow(row) : null;
}

export function listMilestoneRows(partnerId: string, includeArchived = false): MilestoneRow[] {
	const rows = (
		includeArchived
			? getStorageDb()
					.prepare(
						`SELECT ${SELECT_MILESTONE} FROM milestones WHERE partner_id = ?
						 ORDER BY sort_order ASC, created_at ASC, id ASC`,
					)
					.all(partnerId)
			: getStorageDb()
					.prepare(
						`SELECT ${SELECT_MILESTONE} FROM milestones WHERE partner_id = ? AND status <> 'archived'
						 ORDER BY sort_order ASC, created_at ASC, id ASC`,
					)
					.all(partnerId)
	) as unknown as Array<Record<string, unknown>>;
	return rows.map(toMilestoneRow);
}

export function countMilestoneRows(partnerId: string): number {
	const row = getStorageDb()
		.prepare("SELECT COUNT(*) AS n FROM milestones WHERE partner_id = ?")
		.get(partnerId) as { n?: number } | undefined;
	return Number(row?.n ?? 0);
}

export function maxMilestoneSortOrder(partnerId: string): number {
	const row = getStorageDb()
		.prepare("SELECT MAX(sort_order) AS m FROM milestones WHERE partner_id = ?")
		.get(partnerId) as { m?: number | null } | undefined;
	const max = Number(row?.m ?? 0);
	return Number.isFinite(max) && max > 0 ? Math.floor(max) : 0;
}

/** 创建里程碑 + 变更记录（同一事务；extra 为同事务内的附带写入，如 4.2 checks）。 */
export function insertMilestoneWithChange(
	row: MilestoneRow,
	change: MilestoneChangeInput,
	extra?: () => void,
): void {
	withTransaction(() => {
		insertMilestoneRow(row);
		extra?.();
		insertChangeRow(change);
	});
}

/**
 * 更新里程碑 + 变更记录（同一事务，条件更新做 CAS / 非归档守卫）。
 * 未命中时返回原因；命中后 extra 或变更记录写入失败 → 整体回滚并抛错。
 */
export function updateMilestoneWithChange(
	next: MilestoneRow,
	guard: MilestoneUpdateGuard,
	change: MilestoneChangeInput,
	extra?: () => void,
): MilestoneUpdateResult {
	return withTransaction(() => {
		const db = getStorageDb();
		const baseSql = `UPDATE milestones SET
			goal_hash = ?, title = ?, description = ?, status = ?, sort_order = ?,
			project_id = ?, updated_at = ?, completed_at = ?
			WHERE id = ?`;
		const args = [
			next.goalHash,
			next.title,
			next.description,
			next.status,
			next.sortOrder,
			next.projectId,
			next.updatedAt,
			next.completedAt,
		];
		const result =
			guard.kind === "status"
				? db
						.prepare(`${baseSql} AND status = ?`)
						.run(...args, next.id, guard.expected)
				: db
						.prepare(`${baseSql} AND status <> 'archived'`)
						.run(...args, next.id);
		if (Number(result.changes ?? 0) === 0) {
			const current = db
				.prepare("SELECT status FROM milestones WHERE id = ?")
				.get(next.id) as { status?: unknown } | undefined;
			if (!current) return { ok: false, reason: "not_found" };
			if (String(current.status) === "archived") return { ok: false, reason: "archived" };
			return { ok: false, reason: "status_mismatch" };
		}
		extra?.();
		insertChangeRow(change);
		return { ok: true };
	});
}

export function listMilestoneLinkRows(milestoneId: string): MilestoneLinkRow[] {
	const rows = getStorageDb()
		.prepare(
			`SELECT ${SELECT_LINK} FROM milestone_ticket_links
			 WHERE milestone_id = ? ORDER BY created_at ASC, rowid ASC`,
		)
		.all(milestoneId) as unknown as Array<Record<string, unknown>>;
	return rows.map(toLinkRow);
}

export function getMilestoneLinkRow(linkId: string): MilestoneLinkRow | null {
	const row = getStorageDb()
		.prepare(`SELECT ${SELECT_LINK} FROM milestone_ticket_links WHERE id = ?`)
		.get(linkId) as Record<string, unknown> | undefined;
	return row ? toLinkRow(row) : null;
}

export function findMilestoneLinkByTicket(
	milestoneId: string,
	ticketId: string,
): MilestoneLinkRow | null {
	const row = getStorageDb()
		.prepare(
			`SELECT ${SELECT_LINK} FROM milestone_ticket_links
			 WHERE milestone_id = ? AND ticket_id = ? LIMIT 1`,
		)
		.get(milestoneId, ticketId) as Record<string, unknown> | undefined;
	return row ? toLinkRow(row) : null;
}

export function findMilestoneLinkByGroup(
	milestoneId: string,
	groupId: string,
	role: MilestoneTicketRole,
): MilestoneLinkRow | null {
	const row = getStorageDb()
		.prepare(
			`SELECT ${SELECT_LINK} FROM milestone_ticket_links
			 WHERE milestone_id = ? AND group_id = ? AND role = ? LIMIT 1`,
		)
		.get(milestoneId, groupId, role) as Record<string, unknown> | undefined;
	return row ? toLinkRow(row) : null;
}

/** 创建关联 + 变更记录（同一事务）。 */
export function insertMilestoneLinkWithChange(
	link: MilestoneLinkRow,
	change: MilestoneChangeInput,
): void {
	withTransaction(() => {
		getStorageDb()
			.prepare(
				`INSERT INTO milestone_ticket_links
				 (id, milestone_id, ticket_id, group_id, role, link_source, created_by, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				link.id,
				link.milestoneId,
				link.ticketId,
				link.groupId,
				link.role,
				link.linkSource,
				link.createdBy,
				link.createdAt,
			);
		insertChangeRow(change);
	});
}

/** 删除关联 + 变更记录（同一事务）；不存在返回 not_found（不写记录）。 */
export function deleteMilestoneLinkWithChange(
	linkId: string,
	milestoneId: string,
	change: MilestoneChangeInput,
): { ok: true } | { ok: false; reason: "not_found" } {
	return withTransaction(() => {
		const result = getStorageDb()
			.prepare("DELETE FROM milestone_ticket_links WHERE id = ? AND milestone_id = ?")
			.run(linkId, milestoneId);
		if (Number(result.changes ?? 0) === 0) return { ok: false, reason: "not_found" };
		insertChangeRow(change);
		return { ok: true };
	});
}

/** 变更历史：最近 limit 条按 created_at 升序（同毫秒按写入顺序）。 */
export function listMilestoneChangeRows(milestoneId: string, limit = 50): MilestoneChangeRow[] {
	const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
	const rows = getStorageDb()
		.prepare(
			`SELECT ${SELECT_CHANGE} FROM (
				SELECT rowid AS rid, ${SELECT_CHANGE} FROM milestone_changes
				WHERE milestone_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
			 ) ORDER BY created_at ASC, rid ASC`,
		)
		.all(milestoneId, safeLimit) as unknown as Array<Record<string, unknown>>;
	return rows.map(toChangeRow);
}
