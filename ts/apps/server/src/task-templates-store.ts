/**
 * 阶段 2.6 任务模板存储（`task_templates`，迁移 0007 / 2026-12-20）。
 *
 * 读写口径：
 * - 落 `.data/lifediary.sqlite`，经 `getStorageDb()`（同一套版本迁移）；
 * - 模板是用户资产：常驻、无 TTL / 无状态机、DELETE 硬删、不进 30 天清理；
 * - 本模块只读写结构化字段，不打印模板正文（日志纪律由调用方守）；
 * - 读写出错直接抛给调用方（调用方映射 503 `storage_unavailable`，只记错误摘要）。
 */

import type {
	ExecutionCheck,
	TaskTemplate,
	TaskTemplateSource,
	TaskTemplateStep,
} from "@lifediary/shared";
import { getStorageDb } from "./storage-tables.ts";

interface TaskTemplateRow {
	template_id: string;
	name: string;
	description: string;
	project_id: string | null;
	executor: string | null;
	model: string | null;
	provider_id: string | null;
	steps_json: string;
	source: string;
	created_at: number;
	updated_at: number;
}

const SOURCES = new Set<TaskTemplateSource>([
	"manual",
	"draft",
	"orchestration",
	"suggestion",
	"retrospective",
]);

function parseSource(raw: string): TaskTemplateSource {
	return SOURCES.has(raw as TaskTemplateSource) ? (raw as TaskTemplateSource) : "manual";
}

function parseSteps(raw: string): TaskTemplateStep[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const out: TaskTemplateStep[] = [];
	for (const entry of parsed) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const record = entry as Record<string, unknown>;
		if (
			typeof record.stepId !== "string" ||
			typeof record.title !== "string" ||
			typeof record.instruction !== "string"
		) {
			continue;
		}
		const checks =
			Array.isArray(record.checks) && record.checks.length > 0
				? (record.checks as ExecutionCheck[])
				: undefined;
		out.push({
			stepId: record.stepId,
			title: record.title,
			instruction: record.instruction,
			doneWhen: typeof record.doneWhen === "string" ? record.doneWhen : "",
			writes: Array.isArray(record.writes)
				? record.writes.filter((item): item is string => typeof item === "string")
				: [],
			dependsOn: Array.isArray(record.dependsOn)
				? record.dependsOn.filter((item): item is string => typeof item === "string")
				: [],
			...(checks ? { checks } : {}),
		});
	}
	return out;
}

function rowToTemplate(row: TaskTemplateRow): TaskTemplate {
	const executor = row.executor?.trim();
	const model = row.model?.trim();
	const providerId = row.provider_id?.trim();
	return {
		templateId: row.template_id,
		name: row.name,
		description: row.description ?? "",
		projectId: row.project_id,
		...(executor ? { executor } : {}),
		...(model ? { model } : {}),
		...(providerId ? { providerId } : {}),
		steps: parseSteps(row.steps_json),
		source: parseSource(row.source),
		createdAt: Number(row.created_at) || 0,
		updatedAt: Number(row.updated_at) || 0,
	};
}

const SELECT_COLUMNS =
	"template_id, name, description, project_id, executor, model, provider_id, steps_json, source, created_at, updated_at";

/** 带 projectId：通用（project_id IS NULL）∪ 该项目；不带：全部。均按 updated_at 降序。 */
export function listTaskTemplates(projectId?: string | null): TaskTemplate[] {
	const db = getStorageDb();
	const pid = typeof projectId === "string" ? projectId.trim() : "";
	const rows = (
		pid
			? db
					.prepare(
						`SELECT ${SELECT_COLUMNS} FROM task_templates WHERE project_id IS NULL OR project_id = ? ORDER BY updated_at DESC, rowid DESC`,
					)
					.all(pid)
			: db
					.prepare(
						`SELECT ${SELECT_COLUMNS} FROM task_templates ORDER BY updated_at DESC, rowid DESC`,
					)
					.all()
	) as unknown as TaskTemplateRow[];
	return rows.map(rowToTemplate);
}

export function getTaskTemplate(templateId: string): TaskTemplate | null {
	const row = getStorageDb()
		.prepare(`SELECT ${SELECT_COLUMNS} FROM task_templates WHERE template_id = ?`)
		.get(templateId) as unknown as TaskTemplateRow | undefined;
	return row ? rowToTemplate(row) : null;
}

export function insertTaskTemplate(template: TaskTemplate): TaskTemplate {
	getStorageDb()
		.prepare(
			`INSERT INTO task_templates
			 (template_id, name, description, project_id, executor, model, provider_id, steps_json, source, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			template.templateId,
			template.name,
			template.description,
			template.projectId,
			template.executor ?? null,
			template.model ?? null,
			template.providerId ?? null,
			JSON.stringify(template.steps),
			template.source,
			template.createdAt,
			template.updatedAt,
		);
	const saved = getTaskTemplate(template.templateId);
	if (!saved) throw new Error("task_template insert failed");
	return saved;
}

export function updateTaskTemplate(template: TaskTemplate): TaskTemplate | null {
	const result = getStorageDb()
		.prepare(
			`UPDATE task_templates
			 SET name = ?, description = ?, project_id = ?, executor = ?, model = ?, provider_id = ?,
			     steps_json = ?, source = ?, updated_at = ?
			 WHERE template_id = ?`,
		)
		.run(
			template.name,
			template.description,
			template.projectId,
			template.executor ?? null,
			template.model ?? null,
			template.providerId ?? null,
			JSON.stringify(template.steps),
			template.source,
			template.updatedAt,
			template.templateId,
		);
	if (Number(result.changes ?? 0) === 0) return null;
	return getTaskTemplate(template.templateId);
}

/** 硬删：返回是否删到了行。 */
export function deleteTaskTemplate(templateId: string): boolean {
	const result = getStorageDb()
		.prepare("DELETE FROM task_templates WHERE template_id = ?")
		.run(templateId);
	return Number(result.changes ?? 0) > 0;
}
