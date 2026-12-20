import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applicableTemplates,
	assembleStepRequirement,
	restoreTemplateDraftAction,
	templateCardView,
	templateDraftFromDraftRequirement,
	templateDraftFromOrchestration,
} from "../web/task-template-view.js";

/**
 * 阶段 2.6 任务模板前端纯函数（2026-12-20）：
 * 适用模板过滤 / 步骤要求拼装 / 草稿一句话 → 单步模板 / 编排视图 → 多步模板 /
 * 模板卡展示（只读步骤 + 依赖标签 + 生效执行器）/ 刷新恢复分派。
 */

const TEMPLATE = {
	templateId: "11111111-1111-4111-8111-111111111111",
	name: "调研到验证",
	description: "常用流程",
	projectId: null,
	executor: "pool",
	model: "model-a",
	providerId: "provider-a",
	steps: [
		{
			stepId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			title: "调研",
			instruction: "先梳理现状",
			doneWhen: "列出要点",
			writes: [],
			dependsOn: [],
		},
		{
			stepId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
			title: "实现",
			instruction: "按要点修改",
			doneWhen: "测试通过",
			writes: ["README.md"],
			dependsOn: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
		},
	],
	source: "manual",
	createdAt: 1,
	updatedAt: 2,
};

test("适用模板：通用模板 + 当前项目模板；别的项目与空项目情况", () => {
	const templates = [
		{ templateId: "g", projectId: null },
		{ templateId: "empty", projectId: "" },
		{ templateId: "a", projectId: "proj-a" },
		{ templateId: "b", projectId: "proj-b" },
	];
	assert.deepEqual(
		applicableTemplates(templates, "proj-a").map((item) => item.templateId),
		["g", "empty", "a"],
	);
	assert.deepEqual(
		applicableTemplates(templates, "proj-b").map((item) => item.templateId),
		["g", "empty", "b"],
	);
	assert.deepEqual(
		applicableTemplates(templates, "").map((item) => item.templateId),
		["g", "empty"],
		"没有当前项目时只剩通用模板",
	);
	assert.deepEqual(applicableTemplates(null, "proj-a"), []);
});

test("步骤要求拼装：instruction + 完成标准 + 预计写入范围（与后端同口径）", () => {
	assert.equal(
		assembleStepRequirement({
			instruction: "按方案修改",
			doneWhen: "测试通过",
			writes: ["src/a.ts", " src/b.ts "],
		}),
		"按方案修改\n\n完成标准：测试通过\n\n预计写入范围：src/a.ts、src/b.ts",
	);
	assert.equal(
		assembleStepRequirement({ instruction: "只做一步", doneWhen: "", writes: [] }),
		"只做一步",
	);
});

test("草稿一句话 → 单步模板请求体（source=draft；首行截 40 字；空文本返回 null）", () => {
	const longLine = "把".repeat(50);
	const body = templateDraftFromDraftRequirement(`  ${longLine}  \n第二行说明  `, "proj-a");
	assert.ok(body);
	assert.equal(body.source, "draft");
	assert.equal(body.project, "proj-a");
	assert.equal([...body.name].length, 40);
	assert.equal([...body.steps[0].title].length, 40);
	assert.equal(body.steps[0].instruction, `${longLine}  \n第二行说明`);
	assert.equal(body.steps.length, 1);
	assert.equal(body.steps[0].ref, "a");
	assert.equal(body.steps[0].doneWhen, "");
	assert.deepEqual(body.steps[0].writes, []);
	assert.deepEqual(body.steps[0].dependsOn, []);

	const generic = templateDraftFromDraftRequirement("做一件小事");
	assert.equal(generic.project, undefined);
	assert.equal(generic.name, "做一件小事");
	assert.equal(templateDraftFromDraftRequirement("   "), null);
});

test("编排视图 → 模板草稿：子票按 createdAt 升序、依赖映射到前面 ref、doneWhen/writes 留空不编造", () => {
	const view = {
		nodes: [
			{
				ticketId: "C2",
				parentTicketId: "ROOT",
				prompt: "第二步：实现\n补充说明",
				createdAt: 200,
				dependsOn: ["C1"],
			},
			{
				ticketId: "ROOT",
				prompt: "调研→方案→实现\n父票说明",
				createdAt: 100,
				dependsOn: [],
			},
			{
				ticketId: "C1",
				parentTicketId: "ROOT",
				prompt: "第一步：调研",
				createdAt: 150,
				dependsOn: [],
			},
		],
	};
	const body = templateDraftFromOrchestration(view, "ROOT", { project: "proj-a" });
	assert.ok(body);
	assert.equal(body.source, "orchestration");
	assert.equal(body.name, "调研→方案→实现");
	assert.equal(body.project, "proj-a");
	assert.equal(body.truncated, undefined);
	assert.equal(body.steps.length, 2);
	assert.deepEqual(
		body.steps.map((step) => step.ref),
		["a", "b"],
	);
	assert.deepEqual(
		body.steps.map((step) => step.title),
		["第一步：调研", "第二步：实现"],
	);
	assert.equal(body.steps[1].instruction, "第二步：实现\n补充说明");
	assert.deepEqual(body.steps[1].dependsOn, ["a"]);
	for (const step of body.steps) {
		assert.equal(step.doneWhen, "");
		assert.deepEqual(step.writes, []);
	}
	assert.equal(templateDraftFromOrchestration(view, "NOPE"), null, "没有可映射子票返回 null");
});

test("编排视图：最多取前 5 步并给出提示（不静默截断成另一套流程）", () => {
	const children = Array.from({ length: 7 }, (_, index) => ({
		ticketId: `C${index + 1}`,
		parentTicketId: "ROOT",
		prompt: `第 ${index + 1} 步`,
		createdAt: 100 + index,
		dependsOn: index === 0 ? [] : [`C${index}`],
	}));
	const view = {
		nodes: [{ ticketId: "ROOT", prompt: "七步流程" }, ...children.reverse()],
	};
	const body = templateDraftFromOrchestration(view, "ROOT");
	assert.equal(body.steps.length, 5);
	assert.equal(body.truncated, true);
	assert.equal(body.totalSteps, 7);
	assert.match(body.warning, /7 张子票/);
	assert.equal(body.steps[4].ref, "e");
	assert.deepEqual(body.steps[4].dependsOn, ["d"]);
});

test("模板卡展示：步骤只读 + 依赖标签；生效执行器 override > 模板缺省", () => {
	const view = templateCardView(TEMPLATE, {});
	assert.equal(view.templateId, TEMPLATE.templateId);
	assert.equal(view.name, "调研到验证");
	assert.equal(view.effectiveExecutor, "pool");
	assert.equal(view.model, "model-a");
	assert.equal(view.steps.length, 2);
	assert.deepEqual(view.steps[1].dependencyLabels, [
		{ stepId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "调研" },
	]);
	assert.deepEqual(view.steps[1].writes, ["README.md"]);

	const withOverride = templateCardView(TEMPLATE, { executor: "host", model: "model-b" });
	assert.equal(withOverride.effectiveExecutor, "host");
	assert.equal(withOverride.model, "model-b");
	assert.equal(withOverride.providerId, "provider-a");
	const generic = templateCardView({ ...TEMPLATE, executor: undefined, model: undefined, providerId: undefined }, {});
	assert.equal(generic.effectiveExecutor, "");
});

test("刷新恢复分派：单步 prefill / 多步 show-card / 无或空 clear", () => {
	const single = restoreTemplateDraftAction({ ...TEMPLATE, steps: [TEMPLATE.steps[0]] });
	assert.equal(single.action, "prefill");
	assert.equal(single.requirement, "先梳理现状\n\n完成标准：列出要点");

	const multi = restoreTemplateDraftAction(TEMPLATE);
	assert.equal(multi.action, "show-card");
	assert.equal(multi.template.templateId, TEMPLATE.templateId);

	assert.deepEqual(restoreTemplateDraftAction(null), { action: "clear" });
	assert.deepEqual(restoreTemplateDraftAction({ ...TEMPLATE, steps: [] }), { action: "clear" });
});
