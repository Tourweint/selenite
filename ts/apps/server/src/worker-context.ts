/**
 * 派活工人注入十段（persona 之外的 9 段）覆盖存储与端点（2026-12-17，2026-12-22 扩 project_agents）。
 *
 * 落点：池 `.data/worker-context.json`（`WORKER_CONTEXT_PATH`），
 * host `.data/worker-context-host.json`（`WORKER_CONTEXT_HOST_PATH`）；两档互不读对方文件。
 * 文件形如 `{"sections":{"<key>":"<template>",...},"disabled":["<key>",...]}`：
 * `sections` 只存被覆盖的段；`disabled` 是段开关（缺字段 = 全开，老文件兼容），
 * 只认 9 个可编辑段 key。缺文件 / 坏 JSON 一律当无覆盖、无禁用（回代码默认，不卡派活）。
 * 写盘 = 临时文件 + rename 原子写；无覆盖且 disabled 空时删文件。
 *
 * 注入侧（`pool/task-profile.ts`）每单现读文件，改完下一单生效；persona 仍走
 * `worker-persona.ts` 的独立文件与端点，不在这里（也不设段开关）。
 *
 * 回滚开关：`WORKER_CONTEXT_EDIT=false/0/off`（缺省开）→ PUT 400、GET editable:false 且
 * enabled 全 true，注入拼装忽略已存覆盖与 disabled、回落代码默认。
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Hono } from "hono";
import { flagEnabled } from "@lifediary/core/flags";
import type { WorkerConfigRuntime } from "@lifediary/agent/delegation-vocab.ts";
import { parseWorkerRuntimeParam } from "./worker-persona.ts";
import {
	EDITABLE_TASK_PROFILE_SECTION_KEYS,
	EDITABLE_TASK_PROFILE_SECTIONS,
	editableTaskProfileSectionDef,
	isEditableTaskProfileSectionKey,
	templatePlaceholderNames,
	type EditableTaskProfileSectionKey,
} from "./pool/task-profile-templates.ts";

/** 单段模板字节上限（UTF-8 计，trim 后比较）。 */
export const WORKER_CONTEXT_LIMIT = 16384;

export type WorkerContextOverrides = Partial<
	Record<EditableTaskProfileSectionKey, string>
>;

export interface WorkerContextState {
	overrides: WorkerContextOverrides;
	disabled: EditableTaskProfileSectionKey[];
}

/** 缺省 = 开；false / 0 / off（大小写不敏感）→ 关。 */
export function workerContextEditEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return flagEnabled("WORKER_CONTEXT_EDIT", env);
}

export function workerContextPath(
	env: NodeJS.ProcessEnv = process.env,
	runtime: WorkerConfigRuntime = "pool",
): string {
	if (runtime === "host") {
		return env.WORKER_CONTEXT_HOST_PATH?.trim() || ".data/worker-context-host.json";
	}
	return env.WORKER_CONTEXT_PATH?.trim() || ".data/worker-context.json";
}

/** 只认 9 个可编辑段 key 的字符串，去重、保留原顺序；未知项 / 非字符串丢弃。 */
function normalizeDisabled(raw: unknown): EditableTaskProfileSectionKey[] {
	if (!Array.isArray(raw)) return [];
	const out: EditableTaskProfileSectionKey[] = [];
	for (const item of raw) {
		if (typeof item !== "string" || !isEditableTaskProfileSectionKey(item)) continue;
		if (!out.includes(item)) out.push(item);
	}
	return out;
}

/** 缺文件 / 坏 JSON = 无覆盖、无禁用；只认 8 个已知 key。 */
export function readWorkerContextState(
	env: NodeJS.ProcessEnv = process.env,
	runtime: WorkerConfigRuntime = "pool",
): WorkerContextState {
	try {
		const parsed = JSON.parse(readFileSync(workerContextPath(env, runtime), "utf8")) as {
			sections?: unknown;
			disabled?: unknown;
		};
		const sections = parsed?.sections;
		const overrides: WorkerContextOverrides = {};
		if (sections && typeof sections === "object" && !Array.isArray(sections)) {
			for (const key of EDITABLE_TASK_PROFILE_SECTION_KEYS) {
				const value = (sections as Record<string, unknown>)[key];
				if (typeof value !== "string" || !value.trim()) continue;
				overrides[key] = value;
			}
		}
		return { overrides, disabled: normalizeDisabled(parsed?.disabled) };
	} catch {
		return { overrides: {}, disabled: [] };
	}
}

export function readWorkerContextOverrides(
	env: NodeJS.ProcessEnv = process.env,
	runtime: WorkerConfigRuntime = "pool",
): WorkerContextOverrides {
	return readWorkerContextState(env, runtime).overrides;
}

/** 当前文件里存的禁用段（原样读，不判编辑开关）。 */
export function readWorkerContextDisabled(
	env: NodeJS.ProcessEnv = process.env,
	runtime: WorkerConfigRuntime = "pool",
): EditableTaskProfileSectionKey[] {
	return readWorkerContextState(env, runtime).disabled;
}

/** 注入 / 预览用：编辑开关关着 = 忽略 disabled（回默认全开）。 */
export function workerContextDisabled(
	env: NodeJS.ProcessEnv = process.env,
	runtime: WorkerConfigRuntime = "pool",
): EditableTaskProfileSectionKey[] {
	if (!workerContextEditEnabled(env)) return [];
	return readWorkerContextDisabled(env, runtime);
}

function writeWorkerContextFile(path: string, state: WorkerContextState): void {
	const sections: WorkerContextOverrides = {};
	for (const key of EDITABLE_TASK_PROFILE_SECTION_KEYS) {
		const value = state.overrides[key];
		if (value !== undefined) sections[key] = value;
	}
	const disabled = normalizeDisabled(state.disabled);
	if (Object.keys(sections).length === 0 && disabled.length === 0) {
		rmSync(path, { force: true });
		return;
	}
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(
		tmp,
		`${JSON.stringify({ sections, disabled }, null, "\t")}\n`,
		"utf8",
	);
	try {
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

export interface WorkerContextSectionPayload {
	key: EditableTaskProfileSectionKey;
	label: string;
	/** 当前模板：有覆盖且可编辑 = 覆盖文本；否则 = 代码默认模板（不回显占位符替换值）。 */
	text: string;
	defaultText: string;
	isDefault: boolean;
	chars: number;
	placeholders: string[];
	/** 段开关：被 disabled 关掉时为 false（编辑开关关着时全 true）。 */
	enabled: boolean;
}

export interface WorkerContextPayload {
	ok: true;
	runtime: WorkerConfigRuntime;
	editable: boolean;
	limit: number;
	sections: WorkerContextSectionPayload[];
}

export function workerContextPayload(
	env: NodeJS.ProcessEnv = process.env,
	runtime: WorkerConfigRuntime = "pool",
): WorkerContextPayload {
	const editable = workerContextEditEnabled(env);
	const state: WorkerContextState = editable
		? readWorkerContextState(env, runtime)
		: { overrides: {}, disabled: [] };
	return {
		ok: true,
		runtime,
		editable,
		limit: WORKER_CONTEXT_LIMIT,
		sections: EDITABLE_TASK_PROFILE_SECTIONS.map((def) => {
			const text = state.overrides[def.key] ?? def.defaultTemplate;
			return {
				key: def.key,
				label: def.label,
				text,
				defaultText: def.defaultTemplate,
				isDefault: text === def.defaultTemplate,
				chars: text.length,
				placeholders: [...def.placeholders],
				enabled: !state.disabled.includes(def.key),
			};
		}),
	};
}

type SectionUpdate = { key: EditableTaskProfileSectionKey; value: string | null };

interface ValidatedPut {
	sectionsUpdates: SectionUpdate[] | null;
	disabled: EditableTaskProfileSectionKey[] | null;
}

type ValidationError = { ok: false; message: string; unknown?: string[] };

/** `sections` 值的校验（形状 → 未知 key → 值类型 → 变量 → 字节）。 */
function validateSectionsValue(
	sections: unknown,
): { ok: true; updates: SectionUpdate[] } | ValidationError {
	if (!sections || typeof sections !== "object" || Array.isArray(sections)) {
		return { ok: false, message: "sections 必须是对象" };
	}
	const unknown = Object.keys(sections).filter(
		(key) => !isEditableTaskProfileSectionKey(key),
	);
	if (unknown.length > 0) {
		return {
			ok: false,
			message: `未知段：${unknown.join("、")}（可用段：${EDITABLE_TASK_PROFILE_SECTION_KEYS.join("、")}）`,
			unknown,
		};
	}
	const updates: SectionUpdate[] = [];
	for (const [key, raw] of Object.entries(sections)) {
		if (!isEditableTaskProfileSectionKey(key)) continue;
		if (raw !== null && typeof raw !== "string") {
			return { ok: false, message: `段 ${key} 的值必须是字符串或 null` };
		}
		const value = raw === null ? null : raw;
		if (value !== null && !value.trim()) {
			updates.push({ key, value: null });
			continue;
		}
		if (value === null) {
			updates.push({ key, value: null });
			continue;
		}
		const def = editableTaskProfileSectionDef(key);
		const allowed = def?.placeholders ?? [];
		const unknownVars = templatePlaceholderNames(value).filter(
			(name) => !allowed.includes(name),
		);
		if (unknownVars.length > 0) {
			const available = allowed.length ? allowed.map((name) => `{{${name}}}`).join("、") : "无";
			return {
				ok: false,
				message: `段 ${key} 有未知变量：${unknownVars.map((name) => `{{${name}}}`).join("、")}（可用变量：${available}）`,
			};
		}
		const trimmed = value.trim();
		const bytes = Buffer.byteLength(trimmed, "utf8");
		if (bytes > WORKER_CONTEXT_LIMIT) {
			return {
				ok: false,
				message: `段 ${key} 超过 ${WORKER_CONTEXT_LIMIT} 字节上限（当前 ${bytes}）`,
			};
		}
		updates.push({ key, value });
	}
	return { ok: true, updates };
}

/** PUT body 校验：`sections` / `disabled` 都可选，至少给一个。 */
function validatePutBody(
	body: unknown,
): { ok: true; parsed: ValidatedPut } | ValidationError {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return { ok: false, message: "sections 或 disabled 至少给一个" };
	}
	const obj = body as { sections?: unknown; disabled?: unknown };
	const hasSections = obj.sections !== undefined;
	const hasDisabled = obj.disabled !== undefined;
	if (!hasSections && !hasDisabled) {
		return { ok: false, message: "sections 或 disabled 至少给一个" };
	}

	let sectionsUpdates: SectionUpdate[] | null = null;
	if (hasSections) {
		const checked = validateSectionsValue(obj.sections);
		if (!checked.ok) return checked;
		sectionsUpdates = checked.updates;
	}

	let disabled: EditableTaskProfileSectionKey[] | null = null;
	if (hasDisabled) {
		if (
			!Array.isArray(obj.disabled) ||
			obj.disabled.some((item) => typeof item !== "string")
		) {
			return { ok: false, message: "disabled 必须是字符串数组" };
		}
		const unknown = [
			...new Set(
				obj.disabled.filter((item) => !isEditableTaskProfileSectionKey(item as string)),
			),
		];
		if (unknown.length > 0) {
			return {
				ok: false,
				message: `未知段：${unknown.join("、")}（可用段：${EDITABLE_TASK_PROFILE_SECTION_KEYS.join("、")}）`,
			};
		}
		disabled = normalizeDisabled(obj.disabled);
	}

	return { ok: true, parsed: { sectionsUpdates, disabled } };
}

/** GET / PUT 挂载（worker-tools 同款）：鉴权沿用主 app 的 `/api/v1/*` 中间件。 */
export function mountWorkerContextRoutes(
	app: Hono,
	env: NodeJS.ProcessEnv = process.env,
): void {
	app.get("/api/v1/agent/worker-context", (c) => {
		const runtime = parseWorkerRuntimeParam(c.req.query("runtime"));
		if (!runtime) {
			return c.json({ error: "bad_request", message: "runtime 只能是 pool / host" }, 400);
		}
		c.header("cache-control", "no-store");
		return c.json(workerContextPayload(env, runtime));
	});
	app.put("/api/v1/agent/worker-context", async (c) => {
		const runtime = parseWorkerRuntimeParam(c.req.query("runtime"));
		if (!runtime) {
			return c.json({ error: "bad_request", message: "runtime 只能是 pool / host" }, 400);
		}
		const body = await c.req.json().catch(() => null);
		const checked = validatePutBody(body);
		if (!checked.ok) {
			return c.json(
				{
					error: "bad_request",
					message: checked.message,
					...(checked.unknown ? { unknown: checked.unknown } : {}),
				},
				400,
			);
		}
		if (!workerContextEditEnabled(env)) {
			return c.json(
				{ error: "bad_request", message: "注入段编辑未启用（WORKER_CONTEXT_EDIT=false）" },
				400,
			);
		}
		const path = workerContextPath(env, runtime);
		const current = readWorkerContextState(env, runtime);
		const nextOverrides: WorkerContextOverrides = { ...current.overrides };
		for (const update of checked.parsed.sectionsUpdates ?? []) {
			if (update.value === null) delete nextOverrides[update.key];
			else nextOverrides[update.key] = update.value;
		}
		writeWorkerContextFile(path, {
			overrides: nextOverrides,
			// 不给 disabled = 保留现有；给了空数组 = 清空。
			disabled: checked.parsed.disabled ?? current.disabled,
		});
		c.header("cache-control", "no-store");
		return c.json(workerContextPayload(env, runtime));
	});
}
