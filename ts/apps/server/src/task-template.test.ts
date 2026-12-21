import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TaskTemplate } from "@lifediary/shared";
import { taskTemplatesEnabled } from "@lifediary/core/flags";
import type { DirectTaskInput, DirectTaskResponse } from "./direct-task.ts";
import {
	applyTaskTemplate,
	buildStepRequirement,
	buildTemplateParentRequirement,
	normalizeTaskTemplateInput,
	TASK_TEMPLATE_MAX_DESCRIPTION_CHARS,
} from "./task-templates.ts";
import {
	deleteTaskTemplate,
	getTaskTemplate,
	insertTaskTemplate,
	listTaskTemplates,
	updateTaskTemplate,
} from "./task-templates-store.ts";
import { getStorageDb, resetStorageDbForTest } from "./storage-tables.ts";

/**
 * 阶段 2.6 任务模板单测（2026-12-20）：
 * 开关 / 机械校验与依赖顺序 / stepId 分配与映射 / 模板↔编排要求拼装 /
 * 套用建票树（N=1、N≥2、执行器缺省覆盖、幂等 requestId、失败级联取消）/
 * 本地 SQLite 迁移 0007 + CRUD + 项目过滤 + updated_at 排序。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-task-template-"));
let seq = 0;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function freshDb(): string {
	resetStorageDbForTest();
	const path = join(root, `db-${++seq}.sqlite`);
	process.env.LIFEDIARY_DB_PATH = path;
	return path;
}

after(() => {
	resetStorageDbForTest();
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		/* Windows 偶发占用 */
	}
});

function validInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		name: "调研到验证",
		description: "常用四步流程",
		project: "",
		executor: "pool",
		model: "model-a",
		providerId: "provider-a",
		steps: [
			{
				ref: "a",
				title: "调研",
				instruction: "梳理需求与相关文件",
				doneWhen: "列出要点",
				writes: [],
				dependsOn: [],
			},
			{
				ref: "b",
				title: "方案",
				instruction: "产出实现方案",
				doneWhen: "方案明确",
				writes: ["docs/plan.md"],
				dependsOn: ["a"],
			},
		],
		source: "manual",
		...overrides,
	};
}

function sampleTemplate(overrides: Partial<TaskTemplate> = {}): TaskTemplate {
	const a = "11111111-1111-4111-8111-111111111111";
	const b = "22222222-2222-4222-8222-222222222222";
	return {
		templateId: "33333333-3333-4333-8333-333333333333",
		name: "两步模板",
		description: "先调研再实现",
		projectId: null,
		executor: "pool",
		model: "model-a",
		providerId: "provider-a",
		steps: [
			{
				stepId: a,
				title: "调研",
				instruction: "梳理需求",
				doneWhen: "列出要点",
				writes: [],
				dependsOn: [],
			},
			{
				stepId: b,
				title: "实现",
				instruction: "按方案修改",
				doneWhen: "测试通过",
				writes: ["src/a.ts"],
				dependsOn: [a],
			},
		],
		source: "manual",
		createdAt: 100,
		updatedAt: 100,
		...overrides,
	};
}

test("开关 TASK_TEMPLATES：默认开；false/0/off 关；requires ORCHESTRATION_ENABLED 与 CHANCELLOR_ENABLED", () => {
	assert.equal(taskTemplatesEnabled({}), true);
	assert.equal(taskTemplatesEnabled({ TASK_TEMPLATES: "true" }), true);
	for (const value of ["false", "0", "off", "OFF", "False"]) {
		assert.equal(taskTemplatesEnabled({ TASK_TEMPLATES: value }), false, value);
	}
	assert.equal(taskTemplatesEnabled({ ORCHESTRATION_ENABLED: "false" }), false);
	assert.equal(taskTemplatesEnabled({ CHANCELLOR_ENABLED: "false" }), false);
});

test("规范化：合法 1–5 步；分配 uuid v4 stepId；依赖 ref 映射为前面步骤 stepId；默认值", () => {
	const single = normalizeTaskTemplateInput({
		name: " 单步 ",
		steps: [{ ref: "a", title: " 做一件事 ", instruction: " 把 README 改好 ", doneWhen: "  " }],
	});
	assert.equal(single.ok, true);
	if (single.ok) {
		const value = single.value;
		assert.equal(value.name, "单步");
		assert.equal(value.description, "");
		assert.equal(value.projectId, null);
		assert.equal(value.source, "manual");
		assert.equal(value.steps.length, 1);
		assert.match(value.steps[0]!.stepId, UUID_RE);
		assert.equal(value.steps[0]!.title, "做一件事");
		assert.equal(value.steps[0]!.instruction, "把 README 改好");
		assert.equal(value.steps[0]!.doneWhen, "");
		assert.deepEqual(value.steps[0]!.writes, []);
		assert.deepEqual(value.steps[0]!.dependsOn, []);
	}

	const two = normalizeTaskTemplateInput(validInput());
	assert.equal(two.ok, true);
	if (two.ok) {
		const [a, b] = two.value.steps;
		assert.match(a!.stepId, UUID_RE);
		assert.match(b!.stepId, UUID_RE);
		assert.notEqual(a!.stepId, b!.stepId);
		assert.deepEqual(b!.dependsOn, [a!.stepId], "依赖 ref 映射成前面步骤 stepId");
		assert.deepEqual(b!.writes, ["docs/plan.md"]);
		assert.equal(two.value.executor, "pool");
		assert.equal(two.value.model, "model-a");
		assert.equal(two.value.providerId, "provider-a");
	}

	const five = normalizeTaskTemplateInput(
		validInput({
			steps: Array.from({ length: 5 }, (_, i) => ({
				ref: `s${i}`,
				title: `步骤 ${i}`,
				instruction: `做第 ${i} 步`,
				dependsOn: i === 0 ? [] : [`s${i - 1}`],
			})),
		}),
	);
	assert.equal(five.ok, true);
	if (five.ok) {
		assert.equal(five.value.steps.length, 5);
		assert.deepEqual(five.value.steps[4]!.dependsOn, [five.value.steps[3]!.stepId]);
	}
});

test("规范化：条数越界 / 缺字段 / 超长 / ref 重复 / writes 越界 / source 非法 → bad_request", () => {
	const badCases: Array<Record<string, unknown>> = [
		validInput({ name: "   " }),
		validInput({ name: "长".repeat(81) }),
		validInput({ description: "长".repeat(TASK_TEMPLATE_MAX_DESCRIPTION_CHARS + 1) }),
		validInput({ steps: [] }),
		validInput({
			steps: Array.from({ length: 6 }, (_, i) => ({
				ref: `r${i}`,
				title: "标题",
				instruction: "要求",
			})),
		}),
		validInput({ steps: [{ ref: "", title: "t", instruction: "i" }] }),
		validInput({ steps: [{ ref: "a".repeat(17), title: "t", instruction: "i" }] }),
		validInput({ steps: [{ ref: "a", title: " ", instruction: "i" }] }),
		validInput({ steps: [{ ref: "a", title: "长".repeat(81), instruction: "i" }] }),
		validInput({ steps: [{ ref: "a", title: "t", instruction: " " }] }),
		validInput({ steps: [{ ref: "a", title: "t", instruction: "长".repeat(4001) }] }),
		validInput({ steps: [{ ref: "a", title: "t", instruction: "i", doneWhen: "长".repeat(501) }] }),
		validInput({ steps: [{ ref: "a", title: "t", instruction: "i", writes: Array.from({ length: 21 }, (_, i) => `f${i}`) }] }),
		validInput({
			steps: [
				{ ref: "a", title: "t", instruction: "i" },
				{ ref: "a", title: "t2", instruction: "i2" },
			],
		}),
		validInput({ source: "magic" }),
		validInput({ steps: "不是数组" }),
	];
	for (const [index, input] of badCases.entries()) {
		const result = normalizeTaskTemplateInput(input);
		assert.equal(result.ok, false, `case ${index}`);
		if (!result.ok) assert.equal(result.error, "bad_request", `case ${index}`);
	}
});

test("规范化：依赖指向自身 / 后面项 / 未知 ref / 空串 → invalid_dependency_order", () => {
	const cases: Array<Record<string, unknown>> = [
		validInput({
			steps: [
				{ ref: "a", title: "t", instruction: "i", dependsOn: ["a"] },
				{ ref: "b", title: "t2", instruction: "i2", dependsOn: ["a"] },
			],
		}),
		validInput({
			steps: [
				{ ref: "a", title: "t", instruction: "i", dependsOn: ["b"] },
				{ ref: "b", title: "t2", instruction: "i2" },
			],
		}),
		validInput({
			steps: [
				{ ref: "a", title: "t", instruction: "i" },
				{ ref: "b", title: "t2", instruction: "i2", dependsOn: ["zzz"] },
			],
		}),
		validInput({
			steps: [{ ref: "a", title: "t", instruction: "i", dependsOn: [""] }],
		}),
	];
	for (const [index, input] of cases.entries()) {
		const result = normalizeTaskTemplateInput(input);
		assert.equal(result.ok, false, `case ${index}`);
		if (!result.ok) assert.equal(result.error, "invalid_dependency_order", `case ${index}`);
	}
});

test("规范化：writes trim 去空、依赖去重；project 有值时校验登记表存在", () => {
	const result = normalizeTaskTemplateInput(
		validInput({
			project: "proj-1",
			steps: [
				{ ref: "a", title: "t", instruction: "i", writes: ["  a.ts  ", "", "  "] },
				{ ref: "b", title: "t2", instruction: "i2", dependsOn: ["a", " a "] },
			],
		}),
		{ projectExists: (id) => id === "proj-1" },
	);
	assert.equal(result.ok, true);
	if (result.ok) {
		assert.equal(result.value.projectId, "proj-1");
		assert.deepEqual(result.value.steps[0]!.writes, ["a.ts"]);
		assert.deepEqual(result.value.steps[1]!.dependsOn, [result.value.steps[0]!.stepId]);
	}

	const missingProject = normalizeTaskTemplateInput(validInput({ project: "nope" }), {
		projectExists: () => false,
	});
	assert.equal(missingProject.ok, false);
	if (!missingProject.ok) assert.equal(missingProject.error, "bad_request");
});

test("要求拼装：单步 instruction + 完成标准 + 写入范围；父票模板名 + 说明 + 子步骤索引 + 汇总职责", () => {
	const requirement = buildStepRequirement({
		instruction: "按方案修改",
		doneWhen: "测试通过",
		writes: ["src/a.ts", "src/b.ts"],
	});
	assert.equal(
		requirement,
		"按方案修改\n\n完成标准：测试通过\n\n预计写入范围：src/a.ts、src/b.ts",
	);
	assert.equal(buildStepRequirement({ instruction: "只做一步", doneWhen: "", writes: [] }), "只做一步");

	const parent = buildTemplateParentRequirement(sampleTemplate());
	assert.match(parent, /汇总锚点/);
	assert.match(parent, /模板：两步模板/);
	assert.match(parent, /模板说明：先调研再实现/);
	assert.match(parent, /1\. 调研 — 梳理需求/);
	assert.match(parent, /2\. 实现 — 按方案修改/);
	assert.match(parent, /等子任务全部终态后在汇总轮输出带证据的汇总/);
});

function collector(prefix = "T"): {
	calls: DirectTaskInput[];
	createTask: (input: DirectTaskInput) => Promise<DirectTaskResponse>;
} {
	const calls: DirectTaskInput[] = [];
	return {
		calls,
		createTask: async (input) => {
			calls.push(input);
			const ticketId = `${prefix}-${calls.length}`;
			return {
				ok: true,
				ticketId,
				conversationId: `task-${ticketId}`,
				conversationReady: true,
			};
		},
	};
}

test("套用 N=1：只建 1 张普通票，requestId 幂等键，模板执行器缺省生效且被显式 override 覆盖", async () => {
	const template = sampleTemplate({
		steps: [
			{
				stepId: "44444444-4444-4444-8444-444444444444",
				title: "单步",
				instruction: "改 README",
				doneWhen: "改完",
				writes: ["README.md"],
				dependsOn: [],
			},
		],
	});
	const applicationId = "55555555-5555-4555-8555-555555555555";
	const { calls, createTask } = collector();
	const result = await applyTaskTemplate(
		{ template, applicationId, executor: "host", model: "model-b" },
		{ createTask, pickerEnabled: true },
	);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.parentTicketId, null);
	assert.deepEqual(result.tickets, [
		{
			stepId: template.steps[0]!.stepId,
			ticketId: "T-1",
			parentTicketId: null,
			dependsOn: [],
		},
	]);
	assert.equal(result.conversationId, "task-T-1");
	const sent = calls[0]!;
	assert.equal(sent.requestId, `tmpl:${template.templateId}:${applicationId}:${template.steps[0]!.stepId}`);
	assert.equal(sent.executor, "host", "显式 override 优先");
	assert.equal(sent.model, "model-b", "显式 override 优先");
	assert.equal(sent.providerId, "provider-a", "未给则回落到模板缺省");
	assert.equal(sent.parentTicketId, undefined);
	assert.equal(sent.groupId, undefined);
	assert.equal(sent.dependsOn, undefined);
	assert.equal(sent.employeePermission, undefined);
	assert.match(sent.requirement, /改 README/);
	assert.match(sent.requirement, /完成标准：改完/);
	assert.match(sent.requirement, /预计写入范围：README.md/);

	// 无 override：模板三字段生效
	const defaults = collector();
	const noOverride = await applyTaskTemplate(
		{ template, applicationId },
		{ createTask: defaults.createTask, pickerEnabled: true },
	);
	assert.equal(noOverride.ok, true);
	assert.equal(defaults.calls[0]!.executor, "pool");
	assert.equal(defaults.calls[0]!.model, "model-a");
	assert.equal(defaults.calls[0]!.providerId, "provider-a");

	// TASK_EXECUTOR_PICKER=false：模板缺省与显式 override 都忽略
	const pickerOff = collector();
	const offResult = await applyTaskTemplate(
		{ template, applicationId, executor: "host", model: "model-b" },
		{ createTask: pickerOff.createTask, pickerEnabled: false },
	);
	assert.equal(offResult.ok, true);
	assert.equal(pickerOff.calls[0]!.executor, undefined);
	assert.equal(pickerOff.calls[0]!.model, undefined);
	assert.equal(pickerOff.calls[0]!.providerId, undefined);
});

test("套用 N≥2：1 张只读父票（read）+ N 子票 parent/groupId/dependsOn 正确；requestId 规则一致", async () => {
	const template = sampleTemplate();
	const applicationId = "66666666-6666-4666-8666-666666666666";
	const { calls, createTask } = collector();
	const result = await applyTaskTemplate({ template, applicationId }, { createTask, pickerEnabled: true });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.parentTicketId, "T-1");
	assert.equal(result.conversationId, "task-T-1");
	assert.deepEqual(result.tickets, [
		{
			stepId: template.steps[0]!.stepId,
			ticketId: "T-2",
			parentTicketId: "T-1",
			dependsOn: [],
		},
		{
			stepId: template.steps[1]!.stepId,
			ticketId: "T-3",
			parentTicketId: "T-1",
			dependsOn: ["T-2"],
		},
	]);
	assert.equal(calls.length, 3);
	const [parent, childA, childB] = calls;
	assert.equal(parent!.employeePermission, "read");
	assert.equal(parent!.requestId, `tmpl:${template.templateId}:${applicationId}:parent`);
	assert.equal(parent!.parentTicketId, undefined);
	assert.equal(parent!.groupId, undefined);
	assert.equal(parent!.dependsOn, undefined);
	assert.match(parent!.requirement, /汇总锚点/);
	assert.match(parent!.requirement, /模板：两步模板/);

	assert.equal(childA!.parentTicketId, "T-1");
	assert.equal(childA!.groupId, "T-1");
	assert.equal(childA!.dependsOn, undefined);
	assert.equal(childA!.requestId, `tmpl:${template.templateId}:${applicationId}:${template.steps[0]!.stepId}`);
	assert.equal(childA!.employeePermission, undefined);

	assert.equal(childB!.parentTicketId, "T-1");
	assert.equal(childB!.groupId, "T-1");
	assert.deepEqual(childB!.dependsOn, ["T-2"]);
	assert.equal(childB!.requestId, `tmpl:${template.templateId}:${applicationId}:${template.steps[1]!.stepId}`);
});

test("套用：模板绑定项目与请求项目不一致 → project_mismatch；绑定项目时用模板项目建票", async () => {
	const { calls, createTask } = collector();
	const template = sampleTemplate({ projectId: "proj-a" });
	const mismatch = await applyTaskTemplate(
		{ template, applicationId: "77777777-7777-4777-8777-777777777777", project: "proj-b" },
		{ createTask, pickerEnabled: true },
	);
	assert.equal(mismatch.ok, false);
	if (!mismatch.ok) assert.equal(mismatch.error, "project_mismatch");
	assert.equal(calls.length, 0);

	const ok = await applyTaskTemplate(
		{ template, applicationId: "78888888-7777-4777-8777-777777777777" },
		{ createTask, pickerEnabled: true },
	);
	assert.equal(ok.ok, true);
	assert.equal(calls[0]!.projectRef, "proj-a");
});

test("套用中途失败：返回 ticket_creation_failed，best-effort 取消已建父票", async () => {
	const template = sampleTemplate();
	const calls: DirectTaskInput[] = [];
	const canceled: string[] = [];
	const result = await applyTaskTemplate(
		{
			template,
			applicationId: "88888888-8888-4888-8888-888888888888",
		},
		{
			pickerEnabled: true,
			createTask: async (input) => {
				calls.push(input);
				if (calls.length === 1) {
					return {
						ok: true,
						ticketId: "T-parent",
						conversationId: "task-T-parent",
						conversationReady: true,
					};
				}
				return {
					ok: false,
					status: 400,
					body: { ok: false, error: "executor_unavailable", message: "不可用" },
				};
			},
			cancelTicket: (ticketId) => {
				canceled.push(ticketId);
			},
		},
	);
	assert.equal(result.ok, false);
	if (!result.ok) assert.equal(result.error, "ticket_creation_failed");
	assert.deepEqual(canceled, ["T-parent"]);
	assert.equal(calls.length, 2);
});

test("存储：迁移 0007 建表且可重入；CRUD、项目过滤（通用 ∪ 项目）、updated_at 排序、硬删", () => {
	const path = freshDb();
	const db = getStorageDb();
	const table = db
		.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_templates'")
		.get() as { name: string } | undefined;
	assert.equal(table?.name, "task_templates");
	const version = db
		.prepare("SELECT name FROM schema_migrations WHERE version = 7")
		.get() as { name: string } | undefined;
	assert.match(version?.name ?? "", /task-templates/);

	// 可重入：同一库重开再迁移不报错
	resetStorageDbForTest();
	const reopened = getStorageDb();
	assert.ok(
		reopened
			.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 7")
			.get() as { n: number },
	);
	assert.ok(path.endsWith(".sqlite"));

	const base = sampleTemplate({ templateId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", createdAt: 100, updatedAt: 100 });
	const generic = insertTaskTemplate(base);
	assert.equal(generic.name, "两步模板");
	assert.equal(generic.steps.length, 2);
	assert.equal(generic.executor, "pool");
	assert.equal(getTaskTemplate(base.templateId)?.templateId, base.templateId);

	const projectA = insertTaskTemplate(
		sampleTemplate({
			templateId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
			name: "项目 A 模板",
			projectId: "proj-a",
			createdAt: 200,
			updatedAt: 200,
		}),
	);
	const projectB = insertTaskTemplate(
		sampleTemplate({
			templateId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
			name: "项目 B 模板",
			projectId: "proj-b",
			createdAt: 300,
			updatedAt: 300,
		}),
	);
	assert.ok(projectA && projectB);

	const all = listTaskTemplates();
	assert.deepEqual(
		all.map((item) => item.templateId),
		[projectB.templateId, projectA.templateId, generic.templateId],
		"全部按 updated_at 降序",
	);
	const forA = listTaskTemplates("proj-a");
	assert.deepEqual(
		forA.map((item) => item.templateId),
		[projectA.templateId, generic.templateId],
		"带 project = 通用 ∪ 该项目",
	);

	const updated = updateTaskTemplate({
		...generic,
		name: "改名后的通用模板",
		description: "",
		projectId: null,
		executor: undefined,
		model: undefined,
		providerId: undefined,
		source: "draft",
		updatedAt: 500,
	});
	assert.equal(updated?.name, "改名后的通用模板");
	assert.equal(updated?.source, "draft");
	assert.equal(updated?.executor, undefined);
	assert.equal(updated?.createdAt, 100, "createdAt 保留");
	assert.equal(updated?.updatedAt, 500);
	const afterUpdate = listTaskTemplates();
	assert.equal(afterUpdate[0]!.templateId, generic.templateId, "更新后排最前");

	assert.equal(deleteTaskTemplate(generic.templateId), true);
	assert.equal(deleteTaskTemplate(generic.templateId), false, "重复删返回 false");
	assert.equal(getTaskTemplate(generic.templateId), null);
	assert.equal(listTaskTemplates("proj-a").length, 1, "删掉通用模板后项目 A 只剩自己的");
});

test("阶段 4.2 checks：模板步骤透传 / 非法 400 / 缺省不变 / 套用随建票传入", async () => {
	const prev = process.env.EXECUTION_CHECKS;
	try {
		process.env.EXECUTION_CHECKS = "true";
		const normalized = normalizeTaskTemplateInput(
			validInput({
				steps: [
					{
						ref: "a",
						title: "实现",
						instruction: "写文件",
						doneWhen: "文件存在",
						writes: ["a.ts"],
						dependsOn: [],
						checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
					},
				],
			}),
		);
		assert.equal(normalized.ok, true);
		assert.equal(normalized.ok && normalized.value.steps[0]?.checks?.length, 1);
		const bare = normalizeTaskTemplateInput(validInput());
		assert.equal(bare.ok, true);
		assert.equal("checks" in (bare.ok ? bare.value.steps[0]! : {}), false, "缺省不落键");

		const bad = normalizeTaskTemplateInput(
			validInput({
				steps: [
					{
						ref: "a",
						title: "实现",
						instruction: "写文件",
						doneWhen: "文件存在",
						writes: [],
						dependsOn: [],
						checks: [{ kind: "cmd", key: "x", argv: ["bash", "-c", "ls"] }],
					},
				],
			}),
		);
		assert.equal(bad.ok, false);
		assert.equal(bad.ok === false && bad.error, "bad_request");

		const seen: DirectTaskInput[] = [];
		const template = sampleTemplate({
			steps: [
				{
					stepId: "11111111-1111-4111-8111-111111111111",
					title: "单步",
					instruction: "做",
					doneWhen: "好",
					writes: [],
					dependsOn: [],
					checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
				},
			],
		});
		const applied = await applyTaskTemplate(
			{ template, applicationId: "00000000-0000-4000-8000-000000000123" },
			{
				createTask: async (input) => {
					seen.push(input);
					return {
						ok: true,
						ticketId: "t-20261220-120000-abcd",
						conversationId: "t-20261220-120000-abcd",
						conversationReady: false,
					};
				},
			},
		);
		assert.equal(applied.ok, true);
		assert.deepEqual(seen[0]?.checks, [
			{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" },
		]);

		process.env.EXECUTION_CHECKS = "false";
		const off = normalizeTaskTemplateInput(
			validInput({
				steps: [
					{
						ref: "a",
						title: "实现",
						instruction: "写文件",
						doneWhen: "文件存在",
						writes: [],
						dependsOn: [],
						checks: [{ kind: "cmd", key: "anything", argv: ["x;y"] }],
					},
				],
			}),
		);
		assert.equal(off.ok, true, "开关关时 checks 被忽略、保持旧请求形状");
		assert.equal("checks" in (off.ok ? off.value.steps[0]! : {}), false);
	} finally {
		if (prev === undefined) delete process.env.EXECUTION_CHECKS;
		else process.env.EXECUTION_CHECKS = prev;
	}
});
