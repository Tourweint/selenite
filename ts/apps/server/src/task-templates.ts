/**
 * 阶段 2.6 任务模板：机械校验 / 步骤规范化 / 模板↔编排映射纯逻辑 / 套用建票树（2026-12-20）。
 *
 * 口径（方案 §三 / §六 / §九）：
 * - 步骤 1–5 条；ref 非空唯一（≤16 字）；title ≤80 / instruction ≤4000 / doneWhen ≤500；
 *   writes 字符串数组 ≤20（trim、丢空串）；依赖只能引用排在它前面的 ref
 *   （自依赖 / 后向 / 未知 → `invalid_dependency_order`，整份拒绝、不静默断环）；
 * - 规范化后服务端给每步分配 `stepId`（uuid v4），并把 dependsOn 的 ref 映射成前面步骤的 stepId；
 * - 套用建票 N=1 普通票 / N≥2 只读父票（employeePermission:"read"）+ N 子票，
 *   复用既有 `createDirectTask` / `startDelegation` / `runParentSummary`，不另写调度；
 * - `requestId = tmpl:<templateId>:<applicationId>:(parent|<stepId>)` 走既有回执簿幂等；
 *   中途失败 best-effort 取消已建父票（既有取消路径级联子票）；
 * - 本模块不打印模板正文；失败日志只记 id 前缀 / 错误摘要。
 */

import { randomUUID } from "node:crypto";
import type {
	TaskTemplate,
	TaskTemplateApplyTicket,
	TaskTemplateSource,
	TaskTemplateStep,
} from "@lifediary/shared";
import type { EmployeePermission } from "@lifediary/chancellor/types";
import { executionChecksEnabled, taskExecutorPickerEnabled } from "@lifediary/core/flags";
import { validateExecutionChecks } from "./execution-checks.ts";
import { createDirectTask, type DirectTaskInput, type DirectTaskResponse } from "./direct-task.ts";
import { cancelTicketAction } from "./delegation-actions.ts";
import { deadLetterStore } from "./delegation-jobs.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";

export const TASK_TEMPLATE_MIN_STEPS = 1;
export const TASK_TEMPLATE_MAX_STEPS = 5;
export const TASK_TEMPLATE_MAX_NAME_CHARS = 80;
export const TASK_TEMPLATE_MAX_DESCRIPTION_CHARS = 500;
export const TASK_TEMPLATE_MAX_REF_CHARS = 16;
export const TASK_TEMPLATE_MAX_TITLE_CHARS = 80;
export const TASK_TEMPLATE_MAX_INSTRUCTION_CHARS = 4_000;
export const TASK_TEMPLATE_MAX_DONEWHEN_CHARS = 500;
export const TASK_TEMPLATE_MAX_WRITES = 20;

const TASK_TEMPLATE_SOURCES: readonly TaskTemplateSource[] = [
	"manual",
	"draft",
	"orchestration",
	"suggestion",
	"retrospective",
];

function charLength(value: string): number {
	return [...value].length;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

export interface TaskTemplateInputLike {
	name?: unknown;
	description?: unknown;
	project?: unknown;
	executor?: unknown;
	model?: unknown;
	providerId?: unknown;
	steps?: unknown;
	source?: unknown;
}

export interface NormalizedTaskTemplateInput {
	name: string;
	description: string;
	projectId: string | null;
	executor?: string;
	model?: string;
	providerId?: string;
	steps: TaskTemplateStep[];
	source: TaskTemplateSource;
}

export type TaskTemplateValidationError = {
	ok: false;
	error: "bad_request" | "invalid_dependency_order";
	message: string;
};

export type NormalizeTaskTemplateResult =
	| { ok: true; value: NormalizedTaskTemplateInput }
	| TaskTemplateValidationError;

export interface NormalizeTaskTemplateOptions {
	/** 有值时校验非空 project 必须是登记表里存在的项目 id。 */
	projectExists?: (projectId: string) => boolean;
}

/**
 * 机械校验 + 规范化（创建 / 更新 / 从草稿/编排保存共用，服务端不信任输入）。
 * 任一步失败整份拒绝，不落半截。
 */
export function normalizeTaskTemplateInput(
	input: unknown,
	options: NormalizeTaskTemplateOptions = {},
): NormalizeTaskTemplateResult {
	if (!isPlainObject(input)) {
		return { ok: false, error: "bad_request", message: "请求字段不合法" };
	}
	const raw = input as TaskTemplateInputLike;

	if (typeof raw.name !== "string") {
		return { ok: false, error: "bad_request", message: "name 必须是字符串" };
	}
	const name = raw.name.trim();
	if (!name || charLength(name) > TASK_TEMPLATE_MAX_NAME_CHARS) {
		return {
			ok: false,
			error: "bad_request",
			message: `name 不能为空且不超过 ${TASK_TEMPLATE_MAX_NAME_CHARS} 字`,
		};
	}

	if (raw.description !== undefined && raw.description !== null && typeof raw.description !== "string") {
		return { ok: false, error: "bad_request", message: "description 必须是字符串" };
	}
	const description = typeof raw.description === "string" ? raw.description.trim() : "";
	if (charLength(description) > TASK_TEMPLATE_MAX_DESCRIPTION_CHARS) {
		return {
			ok: false,
			error: "bad_request",
			message: `description 不超过 ${TASK_TEMPLATE_MAX_DESCRIPTION_CHARS} 字`,
		};
	}

	if (raw.project !== undefined && raw.project !== null && typeof raw.project !== "string") {
		return { ok: false, error: "bad_request", message: "project 必须是字符串" };
	}
	const projectId = typeof raw.project === "string" ? raw.project.trim() : "";
	if (projectId && options.projectExists && !options.projectExists(projectId)) {
		return { ok: false, error: "bad_request", message: "项目不存在" };
	}

	const optionalField = (
		value: unknown,
		label: string,
	): { ok: true; value?: string } | TaskTemplateValidationError => {
		if (value === undefined || value === null) return { ok: true };
		if (typeof value !== "string") {
			return { ok: false, error: "bad_request", message: `${label} 必须是字符串` };
		}
		const text = value.trim();
		return text ? { ok: true, value: text } : { ok: true };
	};
	const executor = optionalField(raw.executor, "executor");
	if (!executor.ok) return executor;
	const model = optionalField(raw.model, "model");
	if (!model.ok) return model;
	const providerId = optionalField(raw.providerId, "providerId");
	if (!providerId.ok) return providerId;

	let source: TaskTemplateSource = "manual";
	if (raw.source !== undefined) {
		if (
			typeof raw.source !== "string" ||
			!TASK_TEMPLATE_SOURCES.includes(raw.source as TaskTemplateSource)
		) {
			return { ok: false, error: "bad_request", message: "source 不合法" };
		}
		source = raw.source as TaskTemplateSource;
	}

	if (
		!Array.isArray(raw.steps) ||
		raw.steps.length < TASK_TEMPLATE_MIN_STEPS ||
		raw.steps.length > TASK_TEMPLATE_MAX_STEPS
	) {
		return {
			ok: false,
			error: "bad_request",
			message: `steps 需要 ${TASK_TEMPLATE_MIN_STEPS}–${TASK_TEMPLATE_MAX_STEPS} 步`,
		};
	}

	const seenRefs = new Set<string>();
	const refToStepId = new Map<string, string>();
	const steps: TaskTemplateStep[] = [];

	for (const rawStep of raw.steps) {
		if (!isPlainObject(rawStep)) {
			return { ok: false, error: "bad_request", message: "steps 每步必须是对象" };
		}
		if (typeof rawStep.ref !== "string") {
			return { ok: false, error: "bad_request", message: "step.ref 必须是字符串" };
		}
		const ref = rawStep.ref.trim();
		if (!ref || charLength(ref) > TASK_TEMPLATE_MAX_REF_CHARS) {
			return {
				ok: false,
				error: "bad_request",
				message: `ref 不能为空且不超过 ${TASK_TEMPLATE_MAX_REF_CHARS} 字`,
			};
		}
		if (seenRefs.has(ref)) {
			return { ok: false, error: "bad_request", message: "ref 不能重复" };
		}

		if (typeof rawStep.title !== "string") {
			return { ok: false, error: "bad_request", message: "step.title 必须是字符串" };
		}
		const title = rawStep.title.trim();
		if (!title || charLength(title) > TASK_TEMPLATE_MAX_TITLE_CHARS) {
			return {
				ok: false,
				error: "bad_request",
				message: `title 不能为空且不超过 ${TASK_TEMPLATE_MAX_TITLE_CHARS} 字`,
			};
		}

		if (typeof rawStep.instruction !== "string") {
			return { ok: false, error: "bad_request", message: "step.instruction 必须是字符串" };
		}
		const instruction = rawStep.instruction.trim();
		if (!instruction || charLength(instruction) > TASK_TEMPLATE_MAX_INSTRUCTION_CHARS) {
			return {
				ok: false,
				error: "bad_request",
				message: `instruction 不能为空且不超过 ${TASK_TEMPLATE_MAX_INSTRUCTION_CHARS} 字`,
			};
		}

		if (
			rawStep.doneWhen !== undefined &&
			rawStep.doneWhen !== null &&
			typeof rawStep.doneWhen !== "string"
		) {
			return { ok: false, error: "bad_request", message: "doneWhen 必须是字符串" };
		}
		const doneWhen = typeof rawStep.doneWhen === "string" ? rawStep.doneWhen.trim() : "";
		if (charLength(doneWhen) > TASK_TEMPLATE_MAX_DONEWHEN_CHARS) {
			return {
				ok: false,
				error: "bad_request",
				message: `doneWhen 不超过 ${TASK_TEMPLATE_MAX_DONEWHEN_CHARS} 字`,
			};
		}

		let writes: string[] = [];
		if (rawStep.writes !== undefined && rawStep.writes !== null) {
			if (!Array.isArray(rawStep.writes)) {
				return { ok: false, error: "bad_request", message: "writes 必须是字符串数组" };
			}
			for (const entry of rawStep.writes) {
				if (typeof entry !== "string") {
					return { ok: false, error: "bad_request", message: "writes 必须是字符串数组" };
				}
				const text = entry.trim();
				if (text) writes.push(text);
			}
			if (writes.length > TASK_TEMPLATE_MAX_WRITES) {
				return {
					ok: false,
					error: "bad_request",
					message: `writes 最多 ${TASK_TEMPLATE_MAX_WRITES} 条`,
				};
			}
		}

		const dependsOnStepIds: string[] = [];
		if (rawStep.dependsOn !== undefined && rawStep.dependsOn !== null) {
			if (!Array.isArray(rawStep.dependsOn)) {
				return {
					ok: false,
					error: "bad_request",
					message: "dependsOn 必须是字符串数组",
				};
			}
			const seenDeps = new Set<string>();
			for (const entry of rawStep.dependsOn) {
				if (typeof entry !== "string") {
					return {
						ok: false,
						error: "bad_request",
						message: "dependsOn 必须是字符串数组",
					};
				}
				const depRef = entry.trim();
				// 只能引用排在它前面的 ref：自依赖 / 后向依赖 / 未知 ref / 空串都判无效。
				const depStepId = depRef ? refToStepId.get(depRef) : undefined;
				if (!depStepId) {
					return {
						ok: false,
						error: "invalid_dependency_order",
						message: "依赖只能引用排在它前面的步骤",
					};
				}
				if (!seenDeps.has(depRef)) {
					seenDeps.add(depRef);
					dependsOnStepIds.push(depStepId);
				}
			}
		}

		let checks: TaskTemplateStep["checks"];
		if (executionChecksEnabled() && rawStep.checks !== undefined && rawStep.checks !== null) {
			const validated = validateExecutionChecks(rawStep.checks);
			if (!validated.ok) {
				return { ok: false, error: "bad_request", message: validated.message };
			}
			if (validated.checks.length > 0) checks = validated.checks;
		}
		const stepId = randomUUID();
		seenRefs.add(ref);
		refToStepId.set(ref, stepId);
		steps.push({
			stepId,
			title,
			instruction,
			doneWhen,
			writes,
			dependsOn: dependsOnStepIds,
			...(checks ? { checks } : {}),
		});
	}

	return {
		ok: true,
		value: {
			name,
			description,
			projectId: projectId || null,
			...(executor.ok && executor.value ? { executor: executor.value } : {}),
			...(model.ok && model.value ? { model: model.value } : {}),
			...(providerId.ok && providerId.value ? { providerId: providerId.value } : {}),
			steps,
			source,
		},
	};
}

/** 单步要求正文：instruction + 完成标准（非空）+ 预计写入范围（非空）。前后端同一口径。 */
export function buildStepRequirement(
	step: Pick<TaskTemplateStep, "instruction" | "doneWhen" | "writes">,
): string {
	const lines = [String(step.instruction ?? "").trim()];
	const doneWhen = String(step.doneWhen ?? "").trim();
	if (doneWhen) lines.push("", `完成标准：${doneWhen}`);
	const writes = Array.isArray(step.writes)
		? step.writes.map((item) => String(item ?? "").trim()).filter(Boolean)
		: [];
	if (writes.length > 0) lines.push("", `预计写入范围：${writes.join("、")}`);
	return lines.join("\n");
}

/** 父票只读汇总锚点要求：模板名 + 说明 + 子步骤清单索引 + 汇总职责。 */
export function buildTemplateParentRequirement(
	template: Pick<TaskTemplate, "name" | "description" | "steps">,
): string {
	const lines = [
		"【编排汇总锚点】本票是本次编排的只读汇总锚点，不直接执行子任务、不写文件。",
		`模板：${template.name}`,
	];
	const description = String(template.description ?? "").replace(/\s+/g, " ").trim();
	if (description) lines.push(`模板说明：${description.slice(0, 500)}`);
	lines.push("子任务清单：");
	template.steps.forEach((step, index) => {
		const hint = String(step.instruction ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
		lines.push(`${index + 1}. ${step.title} — ${hint}`);
	});
	lines.push(
		"你是本次编排的汇总锚点，不直接执行子任务，等子任务全部终态后在汇总轮输出带证据的汇总（无证据的结论不得当作已证实事实）。",
	);
	return lines.join("\n");
}

export interface ApplyTaskTemplateInput {
	template: TaskTemplate;
	applicationId: string;
	project?: string;
	executor?: string;
	model?: string;
	providerId?: string;
}

export interface ApplyTaskTemplateDeps {
	createTask?: (input: DirectTaskInput) => Promise<DirectTaskResponse>;
	cancelTicket?: (ticketId: string) => void | Promise<void>;
	/** 测试注入：默认读 taskExecutorPickerEnabled()（纯 env 活读）。 */
	pickerEnabled?: boolean;
}

export type ApplyTaskTemplateResult =
	| {
			ok: true;
			parentTicketId: string | null;
			tickets: TaskTemplateApplyTicket[];
			conversationId: string | null;
	  }
	| {
			ok: false;
			error: "project_mismatch" | "ticket_creation_failed" | "dispatch_disabled";
			message: string;
	  };

function defaultCancelTicket(ticketId: string): void {
	cancelTicketAction(deadLetterStore(), chancellorWorkRoot(), ticketId);
}

function errorSummary(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 120);
}

/**
 * 套用模板建票树（N=1 普通票；N≥2 只读父票 + N 子票）。
 * 失败不抛：尽力取消已建父票并返回 `{ok:false,error:"ticket_creation_failed"}`。
 */
export async function applyTaskTemplate(
	input: ApplyTaskTemplateInput,
	deps: ApplyTaskTemplateDeps = {},
): Promise<ApplyTaskTemplateResult> {
	const template = input.template;
	const applicationId = input.applicationId.trim();
	const requestedProject = trimmedString(input.project);
	if (
		template.projectId !== null &&
		requestedProject &&
		requestedProject !== template.projectId
	) {
		return {
			ok: false,
			error: "project_mismatch",
			message: "模板绑定的是另一个项目，不能在当前项目套用",
		};
	}
	const effectiveProject =
		template.projectId !== null ? template.projectId : requestedProject || undefined;

	const pickerOn = deps.pickerEnabled ?? taskExecutorPickerEnabled();
	const reqExecutor = trimmedString(input.executor);
	const reqModel = trimmedString(input.model);
	const reqProviderId = trimmedString(input.providerId);
	const executor = pickerOn ? reqExecutor || template.executor || "" : "";
	const model = pickerOn ? reqModel || template.model || "" : "";
	const providerId = pickerOn ? reqProviderId || template.providerId || "" : "";

	const common = {
		...(effectiveProject ? { projectRef: effectiveProject } : {}),
		...(executor ? { executor } : {}),
		...(model ? { model } : {}),
		...(providerId ? { providerId } : {}),
	};
	const prefix = `tmpl:${template.templateId}:${applicationId}`;

	const createTask = deps.createTask ?? createDirectTask;
	const cancelTicket = deps.cancelTicket ?? defaultCancelTicket;

	let parentTicketId: string | null = null;
	const tickets: TaskTemplateApplyTicket[] = [];

	const cancelCreatedParent = async (): Promise<void> => {
		if (!parentTicketId) return;
		try {
			await cancelTicket(parentTicketId);
		} catch (error) {
			console.warn(
				`[task-template] 建票失败后取消父票异常 ticket=${parentTicketId.slice(0, 12)}: ${errorSummary(error)}`,
			);
		}
	};

	try {
		if (template.steps.length === 1) {
			const step = template.steps[0]!;
			const single = await createTask({
				requirement: buildStepRequirement(step),
				...common,
				requestId: `${prefix}:${step.stepId}`,
				...(step.checks && step.checks.length > 0 ? { checks: step.checks } : {}),
			});
			if (!single.ok) {
				throw new Error(
					`ticket_creation_failed:${String(single.body?.error ?? single.status)}`,
				);
			}
			const ticket: TaskTemplateApplyTicket = {
				stepId: step.stepId,
				ticketId: single.ticketId,
				parentTicketId: null,
				dependsOn: [],
			};
			return {
				ok: true,
				parentTicketId: null,
				tickets: [ticket],
				conversationId: single.conversationReady ? single.conversationId : null,
			};
		}

		const parent = await createTask({
			requirement: buildTemplateParentRequirement(template),
			...common,
			requestId: `${prefix}:parent`,
			employeePermission: "read" satisfies EmployeePermission,
		});
		if (!parent.ok) {
			throw new Error(
				`ticket_creation_failed:${String(parent.body?.error ?? parent.status)}`,
			);
		}
		parentTicketId = parent.ticketId;
		const parentConversationId = parent.conversationReady ? parent.conversationId : null;
		const ticketByStepId = new Map<string, string>();

		for (const step of template.steps) {
			const dependsOn = step.dependsOn.map((dependencyStepId) => {
				const ticketId = ticketByStepId.get(dependencyStepId);
				if (!ticketId) throw new Error("ticket_creation_failed:invalid_dependency_order");
				return ticketId;
			});
			const child = await createTask({
				requirement: buildStepRequirement(step),
				...common,
				requestId: `${prefix}:${step.stepId}`,
				parentTicketId,
				groupId: parentTicketId,
				...(dependsOn.length > 0 ? { dependsOn } : {}),
				...(step.checks && step.checks.length > 0 ? { checks: step.checks } : {}),
			});
			if (!child.ok) {
				throw new Error(
					`ticket_creation_failed:${String(child.body?.error ?? child.status)}`,
				);
			}
			ticketByStepId.set(step.stepId, child.ticketId);
			tickets.push({
				stepId: step.stepId,
				ticketId: child.ticketId,
				parentTicketId,
				dependsOn,
			});
		}

		return {
			ok: true,
			parentTicketId,
			tickets,
			conversationId: parentConversationId,
		};
	} catch (error) {
		const detail = errorSummary(error);
		console.warn(
			`[task-template] 建票失败（已建父票 best-effort 取消） template=${template.templateId.slice(0, 12)} application=${applicationId.slice(0, 12)}: ${detail}`,
		);
		await cancelCreatedParent();
		if (detail.includes("dispatch_disabled")) {
			return { ok: false, error: "dispatch_disabled", message: "派活未开启" };
		}
		return { ok: false, error: "ticket_creation_failed", message: "建票失败" };
	}
}
