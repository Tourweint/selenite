import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import type { Ticket } from "@lifediary/chancellor/types";

/**
 * 阶段 4.3 复盘与改进单测（2026-12-20）：
 * 开关 / 叙事与建议机械校验 / faux 确定性输出 / 证据包无正文 / 触发去重 / 周期游标 /
 * 失败与重试 / 三类人工确认写入与幂等 / 契约门槛不绕过。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-retrospective-"));
let seq = 0;

process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.LIFEDIARY_DB_PATH = join(root, "main.sqlite");
process.env.MEMORY_PROPOSALS_PATH = join(root, "memory-proposals.json");
process.env.MEMORY_CONSOLIDATE_DIFF_PATH = join(root, "memory-consolidate-diff.json");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.PROVIDERS_CONFIG = "false";
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.ROUTINES_STATE_PATH = join(root, "routines.json");
process.env.MEMORY_BANK_PATH = join(root, "memory-bank.json");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.AGENT_SKILLS_DIR = join(root, "skills");
process.env.AGENT_SKILLS_STATE_PATH = join(root, "skills-state.json");
process.env.CHANCELLOR_WORK_ROOT = join(root, "runs");
process.env.MEMORY_ENABLED = "true";
process.env.MEMORY_EXTRACT = "rule";
process.env.MEMORY_PROMOTION_ENABLED = "true";
process.env.CHANCELLOR_ENABLED = "true";
process.env.ORCHESTRATION_ENABLED = "true";
process.env.TASK_TEMPLATES = "true";
process.env.WORKER_RUNTIME = "host";
process.env.LLM_PROVIDER = "faux";
process.env.LLM_API_KEY = "";
process.env.COMPANIONS_ENABLED = "false";
process.env.PERSONA_MEMORY_ASK = "";

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
const { Store } = await import("@lifediary/chancellor/store");
const {
	retrospectiveEnabled,
	retrospectivePeriodicDays,
	retrospectivePeriodicAt,
} = await import("@lifediary/core/flags");
const { memoryEngine } = await import("@lifediary/agent/agent/assist.ts");
const { listTaskTemplates } = await import("./task-templates-store.ts");
const { getSkillState } = await import("@lifediary/skills");
const {
	buildEvidencePack,
	buildRetrospectiveUserPrompt,
	fauxRetrospectiveRaw,
	normalizeRetrospectiveOutput,
	parseRetrospectiveJson,
	requestRetrospective,
	retryRetrospective,
	templateDraftFromTicketGroup,
	RETROSPECTIVE_SYSTEM_PROMPT,
} = await import("./retrospectives.ts");
const {
	getRetrospective,
	getRetrospectiveByDedupe,
	insertRetrospectivePlaceholder,
	listRetrospectives,
	markRetrospectiveReady,
} = await import("./retrospectives-store.ts");
const { confirmRetrospectiveSuggestion, rejectRetrospectiveSuggestion } = await import(
	"./retrospectives-actions.ts"
);
const { runRetrospectivePeriodic } = await import("./retrospectives-periodic.ts");
const { resetStorageDbForTest, getStorageDb } = await import("./storage-tables.ts");
const { emitEvent } = await import("./event-log.ts");

after(() => {
	resetStorageDbForTest();
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		/* Windows 偶发占用 */
	}
});

function freshDb(): string {
	resetStorageDbForTest();
	const path = join(root, `db-${++seq}.sqlite`);
	process.env.LIFEDIARY_DB_PATH = path;
	process.env.LIFEDIARY_DB_MIGRATE = "1";
	return path;
}

function tempWorkRoot(tag: string): string {
	return join(root, `runs-${tag}-${++seq}`);
}

function makeTicket(
	store: InstanceType<typeof Store>,
	id: string,
	extra: Partial<Ticket> = {},
): Ticket {
	const now = new Date().toISOString();
	const ticket: Ticket = {
		id,
		prompt: `任务 ${id}`,
		status: "done",
		created_at: now,
		updated_at: now,
		options: { dry: false, maxTasks: 1, workRoot: store.workRoot },
		employee: "pool",
		...extra,
	};
	store.saveTicket(ticket);
	return ticket;
}

function seedGroup(workRoot: string, parentId: string, childCount = 2, projectId?: string): void {
	const store = new Store(workRoot);
	try {
		makeTicket(store, parentId, {
			status: "done",
			prompt: "父票汇总",
			...(projectId
				? {
						options: {
							dry: false,
							maxTasks: 1,
							workRoot,
							project: { id: projectId, name: projectId, rootPath: workRoot, vcs: "none" },
						},
					}
				: {}),
		});
		for (let i = 1; i <= childCount; i += 1) {
			const childId = `${parentId}-C${i}`;
			const child = makeTicket(store, childId, {
				status: "done",
				parentTicketId: parentId,
				groupId: parentId,
				prompt: `子任务 ${i}\n第二行敏感内容 SECRET_PROMPT_${i}`,
			});
			makeTicket(store, childId, child);
		}
	} finally {
		store.close();
	}
}

function rawRetroJson(skillName = "retro-gen-skill"): string {
	return JSON.stringify({
		narrative: {
			did: "完成了接口与文档整理",
			worked: ["两张子票终态"],
			failed: [],
			lessons: ["先列证据再动手"],
		},
		suggestions: [
			{ kind: "memory_preference", content: "复盘偏好：收尾前核对证据", reason: "证据提示" },
			{
				kind: "skill",
				name: skillName,
				summary: "复盘技能摘要",
				content: "复盘技能摘要\n\n按证据推进同类任务。",
			},
			{
				kind: "task_template",
				template: {
					name: "复盘模板",
					description: "两步",
					steps: [
						{ ref: "a", title: "调研", instruction: "先梳理", doneWhen: "", writes: [], dependsOn: [] },
						{ ref: "b", title: "实现", instruction: "再实现", doneWhen: "", writes: [], dependsOn: ["a"] },
					],
				},
			},
		],
	});
}

function fakeEvidence(overrides: Record<string, unknown> = {}) {
	return {
		triggerKind: "manual",
		subjectType: "ticket_group",
		subjectId: "P-1",
		projectId: null,
		windowStart: null,
		windowEnd: null,
		tickets: {
			total: 2,
			terminal: 2,
			failed: 0,
			canceled: 0,
			noEvidence: 1,
			childTitles: ["调研", "实现"],
			durationsMs: { p50: 100, total: 200 },
		},
		bill: { tokens: null, toolCalls: null, minutes: null },
		checks: { available: false, passed: 0, failed: 0, timeout: 0, skipped: 0 },
		failures: [],
		artifacts: [],
		eventCounts: [],
		contractCandidates: [],
		...overrides,
	} as unknown as Parameters<typeof normalizeRetrospectiveOutput>[1];
}

function seedReadyRetro(
	suggestions: Parameters<typeof markRetrospectiveReady>[1]["suggestions"],
	prefix = "manual",
) {
	const inserted = insertRetrospectivePlaceholder({
		dedupeKey: `${prefix}:${Math.random()}`,
		triggerKind: "manual",
		subjectType: "ticket_group",
		subjectId: "P-1",
		evidence: fakeEvidence() as unknown as object,
	});
	markRetrospectiveReady(inserted.record.id, {
		evidence: fakeEvidence() as unknown as object,
		narrative: { did: "完成", worked: ["a"], failed: [], lessons: ["x"] },
		model: "faux/faux",
		suggestions,
		now: Date.now(),
	});
	return getRetrospective(inserted.record.id)!;
}

test("开关与周期配置：RETROSPECTIVE_ENABLED 默认开；false/0/off 关；DAYS / AT 边界", () => {
	assert.equal(retrospectiveEnabled({}), true);
	assert.equal(retrospectiveEnabled({ RETROSPECTIVE_ENABLED: "" }), true);
	for (const value of ["false", "0", "off", "OFF", "False"]) {
		assert.equal(retrospectiveEnabled({ RETROSPECTIVE_ENABLED: value }), false, value);
	}
	assert.equal(retrospectivePeriodicDays({}), 7);
	assert.equal(retrospectivePeriodicDays({ RETROSPECTIVE_PERIODIC_DAYS: "0" }), 0);
	assert.equal(retrospectivePeriodicDays({ RETROSPECTIVE_PERIODIC_DAYS: "3" }), 3);
	assert.equal(retrospectivePeriodicDays({ RETROSPECTIVE_PERIODIC_DAYS: "91" }), 90);
	assert.equal(retrospectivePeriodicDays({ RETROSPECTIVE_PERIODIC_DAYS: "-2" }), 7);
	assert.equal(retrospectivePeriodicDays({ RETROSPECTIVE_PERIODIC_DAYS: "abc" }), 7);
	assert.equal(retrospectivePeriodicAt({}), "04:10");
	assert.equal(retrospectivePeriodicAt({ RETROSPECTIVE_PERIODIC_AT: "5:07" }), "05:07");
	for (const bad of ["25:00", "11:61", "abc", "0410"]) {
		assert.equal(retrospectivePeriodicAt({ RETROSPECTIVE_PERIODIC_AT: bad }), "04:10", bad);
	}
	assert.match(RETROSPECTIVE_SYSTEM_PROMPT, /只输出严格 JSON/);
	assert.match(buildRetrospectiveUserPrompt(fakeEvidence()), /证据包（JSON）/);
});

test("机械校验：叙事超限丢弃、四类建议逐类校验、单条坏不拖垮整份、坏输出整份拒绝", () => {
	const evidence = fakeEvidence({
		contractCandidates: [
			{
				memoryId: "11111111-1111-4111-8111-111111111111",
				content: "偏好正文",
				triggers: ["taught"],
			},
		],
	});
	const raw = {
		narrative: {
			did: "做".repeat(500),
			worked: ["ok", "x".repeat(161), "", "a", "b", "c", "d", "e"],
			failed: ["失败一"],
			lessons: 123 as unknown,
		},
		suggestions: [
			{ kind: "unknown", content: "x" },
			{ kind: "memory_preference", content: "", reason: "空" },
			{ kind: "memory_preference", content: "偏好一", reason: "好的" },
			{ kind: "memory_preference", content: "偏好一", reason: "重复" },
			{ kind: "memory_preference", content: "超".repeat(1001) },
			{
				kind: "memory_contract",
				sourceMemoryId: "22222222-2222-4222-8222-222222222222",
				reason: "不在候选",
			},
			{
				kind: "memory_contract",
				sourceMemoryId: "11111111-1111-4111-8111-111111111111",
				reason: "合格",
			},
			{ kind: "skill", name: "Bad Name", summary: "s", content: "a\n\nb" },
			{ kind: "skill", name: "one-line", summary: "s", content: "只有一行" },
			{ kind: "skill", name: "ok-skill", summary: "s", content: "摘要\n\n正文" },
			{
				kind: "task_template",
				template: {
					name: "坏依赖",
					steps: [
						{ ref: "a", title: "A", instruction: "做 A", dependsOn: ["b"] },
						{ ref: "b", title: "B", instruction: "做 B", dependsOn: [] },
					],
				},
			},
			{
				kind: "task_template",
				template: {
					name: "好模板",
					steps: [
						{ ref: "a", title: "A", instruction: "做 A", dependsOn: [] },
						{ ref: "b", title: "B", instruction: "做 B", dependsOn: ["a"] },
					],
				},
			},
		],
	};
	const normalized = normalizeRetrospectiveOutput(raw, evidence);
	assert.ok(normalized);
	assert.equal([...normalized!.narrative.did].length, 400, "did 截断到 400");
	assert.deepEqual(normalized!.narrative.worked, ["ok", "a", "b", "c", "d"], "超长空串丢弃，最多 5 条");
	assert.deepEqual(normalized!.narrative.failed, ["失败一"]);
	assert.deepEqual(normalized!.narrative.lessons, []);
	const kinds = normalized!.suggestions.map((item) => item.kind);
	assert.deepEqual(kinds, ["memory_preference", "memory_contract", "skill", "task_template"]);
	const templateSuggestion = normalized!.suggestions[3]!;
	assert.equal(templateSuggestion.payload.kind, "task_template");
	if (templateSuggestion.payload.kind === "task_template") {
		assert.equal(templateSuggestion.payload.template.name, "好模板");
		assert.equal(templateSuggestion.payload.template.steps.length, 2);
		assert.deepEqual(templateSuggestion.payload.template.steps[1]!.dependsOn, ["a"]);
	}

	// 一条合法建议都没有 / 整份 JSON 坏 → 失败
	assert.equal(
		normalizeRetrospectiveOutput(
			{ narrative: { did: "x", worked: [], failed: [], lessons: [] }, suggestions: [] },
			evidence,
		),
		null,
	);
	assert.equal(
		normalizeRetrospectiveOutput(
			{ narrative: { did: "", worked: [], failed: [], lessons: [] }, suggestions: [{ kind: "memory_preference", content: "x" }] },
			evidence,
		),
		null,
	);
	assert.equal(parseRetrospectiveJson("不是 JSON"), null);
	const fenced = parseRetrospectiveJson(`\`\`\`json\n${rawRetroJson()}\n\`\`\``);
	assert.ok(fenced && typeof fenced === "object");
});

test("faux：确定性输出、走同一套校验、固定 3 类建议且不造 contract", () => {
	const evidence = fakeEvidence({
		contractCandidates: [
			{ memoryId: "11111111-1111-4111-8111-111111111111", content: "已有偏好", triggers: ["taught"] },
		],
	});
	const first = fauxRetrospectiveRaw(evidence);
	const second = fauxRetrospectiveRaw(evidence);
	assert.equal(first, second, "faux 必须确定性");
	const parsed = parseRetrospectiveJson(first);
	const normalized = normalizeRetrospectiveOutput(parsed, evidence);
	assert.ok(normalized);
	assert.deepEqual(
		normalized!.suggestions.map((item) => item.kind),
		["memory_preference", "skill", "task_template"],
		"faux 不造 contract",
	);
	assert.ok(normalized!.narrative.did.includes("faux"));
	assert.ok(normalized!.narrative.failed.some((line) => line.includes("1")), "无证据计数来自证据包");
});

test("证据包：只含枚举/计数/uuid/路径；不含对话/工具输出/原始错误/密钥；bill 未采集为 null；4.2 开关关 available=false", () => {
	const dbPath = freshDb();
	const workRoot = tempWorkRoot("evidence");
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-E", {
			status: "done",
			prompt: "父票 SECRET_PARENT_PROMPT",
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				project: { id: "proj-e", name: "项目", rootPath: workRoot, vcs: "none" },
			},
		});
		makeTicket(store, "C-E1", {
			status: "done",
			parentTicketId: "P-E",
			groupId: "P-E",
			prompt: "整理文档\n第二行 SECRET_PROMPT_BODY",
		});
		makeTicket(store, "C-E2", {
			status: "failed",
			parentTicketId: "P-E",
			groupId: "P-E",
			prompt: "实现接口",
		});
		const dir1 = join(workRoot, "C-E1");
		writeFileSync(
			join(dir1, "REPORT.md"),
			"结果：SECRET_REPORT_SUMMARY\n证据：src/a.ts, docs/b.md\n工具输出 SECRET_STDOUT",
			"utf8",
		);
		writeFileSync(join(dir1, "transcript.jsonl"), '{"text":"SECRET_TRANSCRIPT"}', "utf8");
	} finally {
		store.close();
	}
	emitEvent({
		scope: "ticket",
		scopeId: "C-E2",
		kind: "error",
		actor: "system",
		data: { phase: "settle_failed", secret: "SECRET_EVENT_DATA", count: 1 },
	});
	const previousChecks = process.env.EXECUTION_CHECKS;
	process.env.EXECUTION_CHECKS = "false";
	let evidence;
	try {
		evidence = buildEvidencePack(
			{
				triggerKind: "parent_summary_end",
				subjectType: "ticket_group",
				subjectId: "P-E",
			},
			{ workRoot },
		);
	} finally {
		if (previousChecks === undefined) delete process.env.EXECUTION_CHECKS;
		else process.env.EXECUTION_CHECKS = previousChecks;
	}
	const serialized = JSON.stringify(evidence);
	for (const secret of [
		"SECRET_PROMPT_BODY",
		"SECRET_REPORT_SUMMARY",
		"SECRET_STDOUT",
		"SECRET_TRANSCRIPT",
		"SECRET_EVENT_DATA",
	]) {
		assert.ok(!serialized.includes(secret), `证据包不能含 ${secret}`);
	}
	assert.equal(evidence.projectId, "proj-e");
	assert.equal(evidence.tickets.total, 2);
	assert.equal(evidence.tickets.terminal, 2);
	assert.equal(evidence.tickets.failed, 1);
	assert.equal(evidence.tickets.noEvidence, 1);
	assert.deepEqual(evidence.tickets.childTitles, ["整理文档", "实现接口"]);
	assert.deepEqual(evidence.bill, { tokens: null, toolCalls: null, minutes: null }, "未采集不填 0");
	assert.equal(evidence.checks.available, false);
	assert.ok(evidence.artifacts.includes("src/a.ts"));
	assert.ok(evidence.artifacts.includes("docs/b.md"));
	assert.ok(evidence.failures.some((item) => item.phase === "settle_failed" && item.count === 1));
	assert.ok(existsSync(dbPath));
});

test("模板草稿：父票子票按创建时间升序、最多 5 步、依赖映射到前面 ref", () => {
	const draft = templateDraftFromTicketGroup({
		parentPrompt: "调研到上线",
		projectId: "proj-1",
		children: [
			{ ticketId: "C2", prompt: "第二步 实现\n细节", dependsOn: ["C1"], createdAt: "2026-12-20T00:00:02Z" },
			{ ticketId: "C1", prompt: "第一步 调研", createdAt: "2026-12-20T00:00:01Z" },
		],
	});
	assert.ok(draft);
	assert.equal(draft!.name, "调研到上线");
	assert.equal(draft!.project, "proj-1");
	assert.equal(draft!.steps.length, 2);
	assert.equal(draft!.steps[0]!.title, "第一步 调研");
	assert.equal(draft!.steps[1]!.ref, "b");
	assert.deepEqual(draft!.steps[1]!.dependsOn, ["a"]);
	assert.equal(templateDraftFromTicketGroup({ parentPrompt: "x", children: [] }), null);
});

test("触发：父票汇总同 dedupe_key 只生成一次；手动同 requestId 幂等；禁用 no-op 不碰库；milestone 内部入口可调", async () => {
	freshDb();
	const workRoot = tempWorkRoot("trigger");
	seedGroup(workRoot, "P-T", 2);
	let calls = 0;
	const complete = async () => {
		calls += 1;
		return rawRetroJson("retro-trigger-skill");
	};
	const first = await requestRetrospective(
		{ triggerKind: "parent_summary_end", subjectType: "ticket_group", subjectId: "P-T" },
		{ workRoot, faux: false, complete, now: 1000 },
	);
	assert.ok(first.ok && !first.skipped && first.created);
	assert.equal(first.retrospective.status, "ready");
	assert.equal(first.retrospective.triggerKind, "parent_summary_end");
	const second = await requestRetrospective(
		{ triggerKind: "parent_summary_end", subjectType: "ticket_group", subjectId: "P-T" },
		{ workRoot, faux: false, complete, now: 1001 },
	);
	assert.ok(second.ok && !second.skipped && !second.created);
	assert.equal(second.retrospective.retrospectiveId, first.retrospective.retrospectiveId);
	assert.equal(calls, 1, "dedupe_key 挡住重复调模型");

	const requestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const manual1 = await requestRetrospective(
		{ triggerKind: "manual", subjectType: "ticket_group", subjectId: "P-T", requestId },
		{ workRoot, faux: false, complete, now: 2000 },
	);
	const manual2 = await requestRetrospective(
		{ triggerKind: "manual", subjectType: "ticket_group", subjectId: "P-T", requestId },
		{ workRoot, faux: false, complete, now: 2001 },
	);
	assert.ok(manual1.ok && !manual1.skipped && manual1.created);
	assert.ok(manual2.ok && !manual2.skipped && !manual2.created);
	assert.equal(manual2.retrospective.retrospectiveId, manual1.retrospective.retrospectiveId);
	assert.equal(calls, 2);
	assert.ok(getRetrospectiveByDedupe(`manual:${requestId}`));

	// 里程碑内部入口：无里程碑实体也能调用（预留）。
	const milestone = await requestRetrospective(
		{ triggerKind: "milestone_end", subjectType: "milestone", subjectId: "milestone-1" },
		{ workRoot, faux: true, now: 3000 },
	);
	assert.ok(milestone.ok && !milestone.skipped && milestone.created);
	assert.equal(milestone.retrospective.triggerKind, "milestone_end");

	// 开关关：no-op 且不打开本地库。
	const dbPath = join(root, "disabled-should-not-exist.sqlite");
	resetStorageDbForTest();
	process.env.LIFEDIARY_DB_PATH = dbPath;
	process.env.RETROSPECTIVE_ENABLED = "false";
	try {
		const skipped = await requestRetrospective(
			{ triggerKind: "parent_summary_end", subjectType: "ticket_group", subjectId: "P-T" },
			{ workRoot, faux: true, now: 4000 },
		);
		assert.equal(skipped.ok, true);
		if (skipped.ok) assert.equal(skipped.skipped, true);
		assert.equal(existsSync(dbPath), false, "禁用时不读写新表");
	} finally {
		process.env.RETROSPECTIVE_ENABLED = "true";
	}
});

test("失败与重试：模型空输出落 failed(不落半截建议)；failed→generating 重试成功；ready 拒绝重试；模型不可用 503", async () => {
	freshDb();
	const workRoot = tempWorkRoot("retry");
	seedGroup(workRoot, "P-R", 2);
	const failed = await requestRetrospective(
		{ triggerKind: "manual", subjectType: "ticket_group", subjectId: "P-R" },
		{ workRoot, faux: false, complete: async () => null, now: 1000 },
	);
	assert.equal(failed.ok, false);
	if (!failed.ok) {
		assert.equal(failed.status, 502);
		assert.equal(failed.error, "retrospective_generation_failed");
	}
	const row = listRetrospectives().find((item) => item.subjectId === "P-R")!;
	assert.equal(row.status, "failed");
	assert.equal(row.errorCode, "retrospective_generation_failed");
	assert.equal(row.narrative, null);
	assert.equal(row.suggestions.length, 0, "失败不落半截建议");

	const retried = await retryRetrospective(row.id, {
		workRoot,
		faux: false,
		complete: async () => rawRetroJson("retro-retry-skill"),
		now: 2000,
	});
	assert.equal(retried.ok, true);
	if (retried.ok) {
		assert.equal(retried.retrospective.status, "ready");
		assert.equal(retried.retrospective.suggestions.length, 3);
	}
	const again = await retryRetrospective(row.id, { workRoot, faux: true, now: 2100 });
	assert.equal(again.ok, false);
	if (!again.ok) {
		assert.equal(again.status, 409);
		assert.equal(again.error, "not_retryable");
	}

	// 没有可用模型：走 model_unavailable（503）。
	const workRoot2 = tempWorkRoot("no-model");
	seedGroup(workRoot2, "P-R2", 1);
	const prevProvider = process.env.LLM_PROVIDER;
	process.env.LLM_PROVIDER = "openai";
	try {
		const unavailable = await requestRetrospective(
			{ triggerKind: "manual", subjectType: "ticket_group", subjectId: "P-R2" },
			{ workRoot: workRoot2, faux: false, now: 3000 },
		);
		assert.equal(unavailable.ok, false);
		if (!unavailable.ok) {
			assert.equal(unavailable.status, 503);
			assert.equal(unavailable.error, "model_unavailable");
		}
		const row2 = listRetrospectives().find((item) => item.subjectId === "P-R2")!;
		assert.equal(row2.status, "failed");
		assert.equal(row2.errorCode, "model_unavailable");
	} finally {
		process.env.LLM_PROVIDER = prevProvider;
	}
});

test("周期复盘：无完成工作只推进游标不调模型；窗口内有完成组按项目生成一次；同天重跑跳过", async () => {
	freshDb();
	const workRoot = tempWorkRoot("periodic");
	const statePath = join(root, "retrospective-periodic.json");
	try {
		rmSync(statePath, { force: true });
	} catch {
		/* ignore */
	}
	const base = Date.UTC(2026, 11, 20, 4, 10, 0);
	const first = await runRetrospectivePeriodic(new Date(base), {
		workRoot,
		requestDeps: { faux: true },
	});
	assert.equal(first.ran, true);
	assert.equal(first.generated, 0);
	assert.equal(first.projects, 0);
	assert.equal(listRetrospectives({ includeDismissed: true }).length, 0, "无工作不落复盘行");
	const state1 = JSON.parse(readFileSync(statePath, "utf8")) as { lastRunDay: string; lastWindowEnd: number };
	assert.equal(state1.lastWindowEnd, base);

	// 8 天后窗口内放入一个已完成组（项目 proj-period）。
	const next = base + 8 * 24 * 60 * 60 * 1000;
	const store = new Store(workRoot);
	const insideIso = new Date(base + 7 * 24 * 60 * 60 * 1000).toISOString();
	try {
		makeTicket(store, "P-PER", {
			status: "done",
			created_at: insideIso,
			updated_at: insideIso,
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				project: { id: "proj-period", name: "项目", rootPath: workRoot, vcs: "none" },
			},
		});
		makeTicket(store, "P-PER-C1", {
			status: "done",
			parentTicketId: "P-PER",
			groupId: "P-PER",
			created_at: insideIso,
			updated_at: insideIso,
			prompt: "周期子任务",
		});
	} finally {
		store.close();
	}
	const second = await runRetrospectivePeriodic(new Date(next), {
		workRoot,
		requestDeps: { faux: true },
	});
	assert.equal(second.ran, true);
	assert.equal(second.projects, 1);
	assert.equal(second.generated, 1);
	const rows = listRetrospectives({ includeDismissed: true });
	assert.equal(rows.length, 1);
	assert.equal(rows[0]!.triggerKind, "periodic");
	assert.equal(rows[0]!.subjectType, "period");
	assert.equal(rows[0]!.subjectId, "proj-period");
	assert.equal(rows[0]!.projectId, "proj-period");
	assert.equal(rows[0]!.windowStart, base);
	assert.equal(rows[0]!.windowEnd, next);
	assert.equal(rows[0]!.status, "ready");

	const third = await runRetrospectivePeriodic(new Date(next + 1000), {
		workRoot,
		requestDeps: { faux: true },
	});
	assert.equal(third.ran, false);
	assert.equal(third.reason, "already_ran_today");
});

test("人工确认：未确认不改目标库；三类写入生效；重复确认幂等；暂不/失效/重名不覆盖", async () => {
	freshDb();
	const engine = memoryEngine!;
	const contractBefore = engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 200 }).total;
	const prefContent = "复盘确认偏好：先核对证据再收尾";
	const retro = seedReadyRetro([
		{
			kind: "memory_preference",
			payload: { kind: "memory_preference", content: prefContent, reason: "r" },
		},
		{
			kind: "skill",
			payload: { kind: "skill", name: "retro-skill-1", summary: "摘要", content: "摘要\n\n正文" },
		},
		{
			kind: "task_template",
			payload: {
				kind: "task_template",
				template: {
					name: "复盘模板一",
					steps: [{ ref: "a", title: "调研", instruction: "先梳理", doneWhen: "", writes: [], dependsOn: [] }],
				},
			},
		},
	]);
	assert.equal(listTaskTemplates().length, 0, "未确认不落模板");
	assert.equal(
		engine.browse({ scopes: ["global"], kinds: ["preference"], q: prefContent, limit: 10 }).total,
		0,
		"未确认不写记忆",
	);
	assert.equal(existsSync(join(root, "skills", "retro-skill-1.md")), false, "未确认不写技能文件");

	const prefSug = retro.suggestions.find((s) => s.kind === "memory_preference")!;
	const skillSug = retro.suggestions.find((s) => s.kind === "skill")!;
	const templateSug = retro.suggestions.find((s) => s.kind === "task_template")!;

	const prefResult = await confirmRetrospectiveSuggestion({
		retrospectiveId: retro.id,
		suggestionId: prefSug.id,
	});
	assert.equal(prefResult.ok, true);
	if (prefResult.ok) {
		assert.equal(prefResult.result.type, "memory");
		const record = engine.getRecord(prefResult.result.recordId)!;
		assert.equal(record.kind, "preference");
		assert.equal(record.source, "retrospective");
		assert.equal(record.veracity, "stated");
		assert.equal(record.content, prefContent);
	}
	assert.equal(
		engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 200 }).total,
		contractBefore,
		"偏好确认不自动写契约",
	);
	const prefAgain = await confirmRetrospectiveSuggestion({
		retrospectiveId: retro.id,
		suggestionId: prefSug.id,
	});
	assert.equal(prefAgain.ok, true);
	if (prefAgain.ok && prefResult.ok) {
		assert.equal(prefAgain.idempotent, true);
		assert.deepEqual(prefAgain.result, prefResult.result);
	}

	// 技能：默认不启用；enable:true 才启用；重名 409 不覆盖。
	const skillResult = await confirmRetrospectiveSuggestion({
		retrospectiveId: retro.id,
		suggestionId: skillSug.id,
	});
	assert.equal(skillResult.ok, true);
	assert.equal(readFileSync(join(root, "skills", "retro-skill-1.md"), "utf8"), "摘要\n\n正文");
	assert.equal(getSkillState().isEnabled("retro-skill-1"), false);
	const retroSkill2 = seedReadyRetro([
		{
			kind: "skill",
			payload: { kind: "skill", name: "retro-skill-2", summary: "摘要", content: "摘要2\n\n正文2" },
		},
	]);
	const skill2 = await confirmRetrospectiveSuggestion({
		retrospectiveId: retroSkill2.id,
		suggestionId: retroSkill2.suggestions[0]!.id,
		enable: true,
	});
	assert.equal(skill2.ok, true);
	assert.equal(getSkillState().isEnabled("retro-skill-2"), true);

	const retroDupSkill = seedReadyRetro([
		{
			kind: "skill",
			payload: { kind: "skill", name: "retro-skill-1", summary: "新摘要", content: "新摘要\n\n不该覆盖" },
		},
	]);
	const dupSkill = await confirmRetrospectiveSuggestion({
		retrospectiveId: retroDupSkill.id,
		suggestionId: retroDupSkill.suggestions[0]!.id,
	});
	assert.equal(dupSkill.ok, false);
	if (!dupSkill.ok) assert.equal(dupSkill.error, "name_conflict");
	assert.equal(readFileSync(join(root, "skills", "retro-skill-1.md"), "utf8"), "摘要\n\n正文", "重名不覆盖");
	assert.equal(
		getRetrospective(retroDupSkill.id)!.suggestions[0]!.status,
		"pending",
		"重名失败保持 pending",
	);

	// 模板：source=retrospective；重复确认幂等不新建第二条。
	const templateResult = await confirmRetrospectiveSuggestion({
		retrospectiveId: retro.id,
		suggestionId: templateSug.id,
	});
	assert.equal(templateResult.ok, true);
	const templates = listTaskTemplates();
	assert.equal(templates.length, 1);
	assert.equal(templates[0]!.source, "retrospective");
	assert.equal(templates[0]!.name, "复盘模板一");
	const templateAgain = await confirmRetrospectiveSuggestion({
		retrospectiveId: retro.id,
		suggestionId: templateSug.id,
	});
	assert.equal(templateAgain.ok, true);
	if (templateAgain.ok && templateResult.ok) {
		assert.equal(templateAgain.idempotent, true);
		assert.deepEqual(templateAgain.result, templateResult.result);
	}
	assert.equal(listTaskTemplates().length, 1);

	// 暂不 / 重复暂不 / 暂不后确认 409。
	const retroReject = seedReadyRetro([
		{ kind: "memory_preference", payload: { kind: "memory_preference", content: "将被暂不的偏好" } },
	]);
	const rejectSug = retroReject.suggestions[0]!;
	const rejected = rejectRetrospectiveSuggestion({
		retrospectiveId: retroReject.id,
		suggestionId: rejectSug.id,
	});
	assert.equal(rejected.ok, true);
	const rejectedAgain = rejectRetrospectiveSuggestion({
		retrospectiveId: retroReject.id,
		suggestionId: rejectSug.id,
	});
	assert.equal(rejectedAgain.ok, true);
	const confirmRejected = await confirmRetrospectiveSuggestion({
		retrospectiveId: retroReject.id,
		suggestionId: rejectSug.id,
	});
	assert.equal(confirmRejected.ok, false);
	if (!confirmRejected.ok) {
		assert.equal(confirmRejected.status, 409);
		assert.equal(confirmRejected.error, "already_rejected");
	}
});

test("记忆契约：合格源走既有 promote 留 promotedFrom/promotionEvidence 并 supersede；源失效/不满足门槛 → stale 不晋升", async () => {
	freshDb();
	const engine = memoryEngine!;
	const eligibleSource = engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "复盘契约测试：汇报先给结论",
		source: "taught",
	});
	const contractBefore = engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 200 }).total;
	const retro = seedReadyRetro([
		{
			kind: "memory_contract",
			payload: { kind: "memory_contract", sourceMemoryId: eligibleSource.id, reason: "达到门槛" },
			sourceMemoryId: eligibleSource.id,
		},
	]);
	const sug = retro.suggestions[0]!;
	const confirmed = await confirmRetrospectiveSuggestion({
		retrospectiveId: retro.id,
		suggestionId: sug.id,
	});
	assert.equal(confirmed.ok, true);
	if (confirmed.ok) {
		assert.equal(confirmed.result.type, "memory");
		const target = engine.getRecord(confirmed.result.recordId)!;
		assert.equal(target.kind, "contract");
		assert.equal(target.source, "promoted");
		assert.equal(target.promotedFrom, eligibleSource.id);
		const evidence = JSON.parse(target.promotionEvidence ?? "{}") as Record<string, unknown>;
		assert.equal(evidence.note, `retrospective:${retro.id}`);
		assert.deepEqual(evidence.sourceIds, [eligibleSource.id]);
		const source = engine.getRecord(eligibleSource.id)!;
		assert.equal(source.supersededBy, target.id);
	}
	assert.equal(
		engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 200 }).total,
		contractBefore + 1,
	);
	const again = await confirmRetrospectiveSuggestion({
		retrospectiveId: retro.id,
		suggestionId: sug.id,
	});
	assert.equal(again.ok, true);
	if (again.ok) assert.equal(again.idempotent, true);
	assert.equal(
		engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 200 }).total,
		contractBefore + 1,
	);

	// 不满足 3.1 门槛（无 evidence 的普通偏好） → stale，不晋升。
	const weakSource = engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "复盘契约测试：证据不足的偏好",
	});
	const retroStale = seedReadyRetro([
		{
			kind: "memory_contract",
			payload: { kind: "memory_contract", sourceMemoryId: weakSource.id },
			sourceMemoryId: weakSource.id,
		},
	]);
	const staleConfirmed = await confirmRetrospectiveSuggestion({
		retrospectiveId: retroStale.id,
		suggestionId: retroStale.suggestions[0]!.id,
	});
	assert.equal(staleConfirmed.ok, false);
	if (!staleConfirmed.ok) assert.equal(staleConfirmed.error, "stale");
	assert.equal(
		getRetrospective(retroStale.id)!.suggestions[0]!.status,
		"stale",
		"不合格源标 stale",
	);
	assert.equal(engine.getRecord(weakSource.id)!.supersededBy, null, "源未被 supersede");
	assert.equal(
		engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 200 }).total,
		contractBefore + 1,
	);
});

test("能力关闭：确认记忆/契约/模板按既有 404 口径拒绝，建议保持 pending", async () => {
	freshDb();
	const retro = seedReadyRetro([
		{ kind: "memory_preference", payload: { kind: "memory_preference", content: "能力关测试" } },
		{
			kind: "memory_contract",
			payload: { kind: "memory_contract", sourceMemoryId: "11111111-1111-4111-8111-111111111111" },
		},
		{
			kind: "task_template",
			payload: {
				kind: "task_template",
				template: {
					name: "能力关模板",
					steps: [{ ref: "a", title: "A", instruction: "做 A" }],
				},
			},
		},
	]);
	const [pref, contract, template] = retro.suggestions;
	const prevPromo = process.env.MEMORY_PROMOTION_ENABLED;
	const prevTemplates = process.env.TASK_TEMPLATES;
	try {
		process.env.MEMORY_PROMOTION_ENABLED = "false";
		const deniedContract = await confirmRetrospectiveSuggestion({
			retrospectiveId: retro.id,
			suggestionId: contract!.id,
		});
		assert.equal(deniedContract.ok, false);
		if (!deniedContract.ok) {
			assert.equal(deniedContract.status, 404);
			assert.equal(deniedContract.error, "promotion_disabled");
		}
		assert.equal(getRetrospective(retro.id)!.suggestions[1]!.status, "pending");

		process.env.TASK_TEMPLATES = "false";
		const deniedTemplate = await confirmRetrospectiveSuggestion({
			retrospectiveId: retro.id,
			suggestionId: template!.id,
		});
		assert.equal(deniedTemplate.ok, false);
		if (!deniedTemplate.ok) {
			assert.equal(deniedTemplate.status, 404);
			assert.equal(deniedTemplate.error, "task_templates_disabled");
		}
		assert.equal(getRetrospective(retro.id)!.suggestions[2]!.status, "pending");
	} finally {
		if (prevPromo === undefined) delete process.env.MEMORY_PROMOTION_ENABLED;
		else process.env.MEMORY_PROMOTION_ENABLED = prevPromo;
		if (prevTemplates === undefined) delete process.env.TASK_TEMPLATES;
		else process.env.TASK_TEMPLATES = prevTemplates;
	}
	// 其余仍 pending，未被误改。
	assert.equal(getRetrospective(retro.id)!.suggestions[0]!.status, "pending");
	assert.ok(pref);
	assert.ok(getStorageDb());
});
