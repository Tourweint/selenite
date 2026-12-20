import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Ticket } from "@lifediary/chancellor/types";
import type { RetrospectiveRequestInput } from "./retrospectives.ts";

/**
 * 阶段 4.1 目标与里程碑单测（2026-12-20）：
 * 纯逻辑 / CRUD / 状态机 / 留痕 / reanchor / 4.2 checks 复用 / 票树关联 /
 * 4.3 证据包与 milestone_end 触发 / 审计镜像 / 开关关不碰库。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-milestones-"));
let seq = 0;
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.LIFEDIARY_DB_PATH = join(root, "main-initial.sqlite");
process.env.MEMORY_PROPOSALS_PATH = join(root, "memory-proposals.json");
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
process.env.MEMORY_ENABLED = "false";
process.env.CHANCELLOR_ENABLED = "true";
process.env.ORCHESTRATION_ENABLED = "true";
process.env.WORKER_RUNTIME = "host";
process.env.LLM_PROVIDER = "faux";
process.env.LLM_API_KEY = "";
process.env.COMPANIONS_ENABLED = "true";
process.env.GOAL_MODE = "true";
process.env.MILESTONES_ENABLED = "true";
process.env.EXECUTION_CHECKS = "true";
process.env.RETROSPECTIVE_ENABLED = "true";
process.env.RETROSPECTIVE_PERIODIC_DAYS = "0";
process.env.EVENT_LOG = "1";
process.env.AUDIT_TIMELINE = "true";
process.env.LIFEDIARY_DB_MIGRATE = "1";

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
const { resetStorageDbForTest } = await import("./storage-tables.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
const { projectsStore, resetProjectsStoreForTest } = await import("@lifediary/agent/projects.ts");
const { Store } = await import("@lifediary/chancellor/store");
const { queryEvents } = await import("./event-log.ts");
const {
	hashGoalText,
	normalizeGoalText,
	planMilestoneStatusAction,
	resolveMilestoneLinkShape,
	validateMilestoneTitle,
} = await import("./milestones.ts");
const {
	applyMilestoneStatusAction,
	createMilestone,
	getGoalSummary,
	getMilestone,
	linkMilestoneTicket,
	listMilestoneChanges,
	listMilestones,
	reanchorMilestone,
	unlinkMilestoneTicket,
	updateMilestone,
	MilestoneError,
} = await import("./milestones-service.ts");
const {
	getMilestoneRow,
	listMilestoneLinkRows,
	insertMilestoneWithChange,
} = await import("./milestones-store.ts");
const {
	listSubjectChecks,
	saveSubjectChecks,
	startVerification,
	recordCheckResult,
	updateVerification,
} = await import("./execution-checks-store.ts");
const { buildEvidencePack, requestRetrospective } = await import("./retrospectives.ts");
const { listRetrospectives } = await import("./retrospectives-store.ts");

after(() => {
	try {
		partnersStore().close();
	} catch {
		/* ignore */
	}
	resetProjectsStoreForTest();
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
	return path;
}

function newPartnerWithGoal(goal = "把阶段 4.1 里程碑落地"): string {
	const store = partnersStore();
	const partner = store.create(`里程碑测试-${++seq}`);
	store.setCurrentGoal(partner.id, goal);
	return partner.id;
}

function seedProjects(
	tag: string,
	projects: Record<string, Record<string, string>>,
): Record<string, string> {
	const ws = join(root, `ws-${tag}-${++seq}`);
	mkdirSync(ws, { recursive: true });
	resetProjectsStoreForTest();
	process.env.PROJECTS_DB_PATH = join(root, `projects-${tag}-${seq}.sqlite`);
	const store = projectsStore();
	store.setWorkspace(ws);
	const out: Record<string, string> = {};
	for (const [name, files] of Object.entries(projects)) {
		const dir = join(ws, name);
		mkdirSync(dir, { recursive: true });
		for (const [file, content] of Object.entries(files)) {
			writeFileSync(join(dir, file), content, "utf8");
		}
		const proposal = store.proposeProject(`${tag}-${name}`, name, []);
		out[name] = store.confirmProposal(proposal.id).id;
	}
	return out;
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

function seedTree(workRoot: string): void {
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-100", { prompt: "父票" });
		makeTicket(store, "C-101", {
			parentTicketId: "P-100",
			groupId: "G-100",
			prompt: "子票一",
		});
		makeTicket(store, "C-102", {
			parentTicketId: "P-100",
			groupId: "G-100",
			prompt: "子票二",
		});
		makeTicket(store, "S-200", { prompt: "单票" });
	} finally {
		store.close();
	}
}

test("纯逻辑：目标归一化哈希 / 状态迁移表 / 关联角色推导 / 校验", () => {
	assert.equal(normalizeGoalText("  第一版\t\n 目标  "), "第一版 目标");
	assert.equal(hashGoalText("  a   b "), hashGoalText("a b"));
	assert.notEqual(hashGoalText("a b"), hashGoalText("a c"));

	assert.deepEqual(planMilestoneStatusAction("planned", "activate"), {
		ok: true,
		noop: false,
		nextStatus: "active",
		changeKind: "status_changed",
	});
	assert.deepEqual(planMilestoneStatusAction("active", "activate"), { ok: true, noop: true });
	assert.deepEqual(planMilestoneStatusAction("done", "reopen"), {
		ok: true,
		noop: false,
		nextStatus: "active",
		changeKind: "reopened",
	});
	assert.deepEqual(planMilestoneStatusAction("done", "archive"), {
		ok: true,
		noop: false,
		nextStatus: "archived",
		changeKind: "archived",
	});
	assert.equal(planMilestoneStatusAction("planned", "resume").ok, false);
	assert.deepEqual(planMilestoneStatusAction("archived", "archive"), {
		ok: false,
		reason: "archived",
	});

	assert.deepEqual(resolveMilestoneLinkShape({ ticketId: "P-1" }), {
		ok: true,
		value: { ticketId: "P-1", groupId: null, role: "member" },
	});
	assert.deepEqual(resolveMilestoneLinkShape({ ticketId: "P-1", groupId: "G-1" }), {
		ok: true,
		value: { ticketId: "P-1", groupId: "G-1", role: "root" },
	});
	assert.deepEqual(resolveMilestoneLinkShape({ groupId: "G-1" }), {
		ok: true,
		value: { ticketId: null, groupId: "G-1", role: "group" },
	});
	assert.equal(resolveMilestoneLinkShape({}).ok, false);
	assert.equal(resolveMilestoneLinkShape({ role: "root" }).ok, false);
	assert.equal(resolveMilestoneLinkShape({ role: "group", ticketId: "P-1" }).ok, false);
	assert.equal(resolveMilestoneLinkShape({ role: "member", ticketId: "C-1", groupId: "G-1" }).ok, false);
	assert.equal(validateMilestoneTitle("   ").ok, false);
	assert.equal(validateMilestoneTitle("字".repeat(121)).ok, false);
	assert.equal(validateMilestoneTitle("好").ok, true);
});

test("CRUD / 留痕 / 排序 / goalStale / reanchor / 校验 400", () => {
	freshDb();
	process.env.CHANCELLOR_WORK_ROOT = join(root, `runs-crud-${++seq}`);
	const partnerId = newPartnerWithGoal("  第一版    目标 ");
	let clock = 1000;
	const deps = { now: () => (clock += 10) };
	const created = createMilestone(
		partnerId,
		{ title: "  M1  ", description: "说明" },
		deps,
	);
	assert.match(created.milestoneId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
	assert.equal(created.title, "M1");
	assert.equal(created.status, "planned");
	assert.equal(created.sortOrder, 10);
	assert.equal(created.goalStale, false);
	assert.equal(created.completedAt, null);
	assert.deepEqual(created.linkedTickets, []);
	assert.equal("checks" in created, false);

	const created2 = createMilestone(partnerId, { title: "M2" }, deps);
	assert.equal(created2.sortOrder, 20);
	assert.deepEqual(
		listMilestones(partnerId).map((m) => m.milestoneId),
		[created.milestoneId, created2.milestoneId],
	);

	let changes = listMilestoneChanges(created.milestoneId);
	assert.equal(changes.length, 1);
	assert.equal(changes[0]!.changeKind, "created");
	assert.equal(changes[0]!.before, null);
	assert.equal(changes[0]!.after?.title, "M1");
	assert.equal(changes[0]!.after?.checkCount, 0);
	assert.equal(JSON.stringify(changes).includes("第一版"), false, "不留目标正文");

	// 无实际变化不写记录。
	const same = updateMilestone(created.milestoneId, { title: "M1", description: "说明" }, deps);
	assert.equal(same.updatedAt, created.updatedAt);
	assert.equal(listMilestoneChanges(created.milestoneId).length, 1);

	const updated = updateMilestone(
		created.milestoneId,
		{ title: "M1 改", description: "新说明", reason: "改计划" },
		deps,
	);
	assert.equal(updated.title, "M1 改");
	changes = listMilestoneChanges(created.milestoneId);
	assert.equal(changes.length, 2);
	assert.equal(changes[1]!.changeKind, "updated");
	assert.equal(changes[1]!.before?.title, "M1");
	assert.equal(changes[1]!.after?.title, "M1 改");
	assert.equal(changes[1]!.reason, "改计划");

	const reordered = updateMilestone(created.milestoneId, { sortOrder: 5 }, deps);
	assert.equal(reordered.sortOrder, 5);
	changes = listMilestoneChanges(created.milestoneId);
	assert.equal(changes.at(-1)!.changeKind, "reordered");
	assert.deepEqual(
		listMilestones(partnerId).map((m) => m.milestoneId),
		[created.milestoneId, created2.milestoneId],
	);

	// 校验边界。
	assert.throws(() => createMilestone(partnerId, { title: "" }), (e: unknown) => e instanceof MilestoneError && e.status === 400);
	assert.throws(() => createMilestone(partnerId, { title: "x".repeat(121) }), MilestoneError);
	assert.throws(() => createMilestone(partnerId, { title: "x", description: "y".repeat(1001) }), MilestoneError);
	assert.throws(() => createMilestone(partnerId, { title: "x", sortOrder: -1 }), MilestoneError);
	assert.throws(() => createMilestone(partnerId, { title: "x", project: "missing" }), MilestoneError);
	assert.throws(() => updateMilestone(created.milestoneId, { reason: "r".repeat(201) }), MilestoneError);

	// 目标变更 → goalStale；显式 reanchor 留痕；目标空 reanchor 400。
	partnersStore().setCurrentGoal(partnerId, "第二版目标");
	assert.equal(getMilestone(created.milestoneId).goalStale, true);
	const reanchored = reanchorMilestone(created.milestoneId, { reason: "沿用" }, deps);
	assert.equal(reanchored.goalStale, false);
	assert.equal(listMilestoneChanges(created.milestoneId).at(-1)!.changeKind, "goal_reanchored");
	const changeCountBefore = listMilestoneChanges(created.milestoneId).length;
	reanchorMilestone(created.milestoneId, {}, deps);
	assert.equal(listMilestoneChanges(created.milestoneId).length, changeCountBefore, "同哈希 no-op");
	partnersStore().setCurrentGoal(partnerId, null);
	assert.equal(getMilestone(created.milestoneId).goalStale, true);
	assert.throws(() => reanchorMilestone(created.milestoneId), MilestoneError);
	assert.throws(() => createMilestone(partnerId, { title: "无目标" }), MilestoneError);

	const goal = getGoalSummary(partnerId);
	assert.equal(goal, null, "没开跑过目标状态行 = null");
});

test("状态机：显式动作 / 幂等不重复留痕 / archived 409 / 软归档 / 审计镜像只含枚举", () => {
	freshDb();
	process.env.CHANCELLOR_WORK_ROOT = join(root, `runs-status-${++seq}`);
	const partnerId = newPartnerWithGoal();
	const audit: Array<Record<string, unknown>> = [];
	const retros: RetrospectiveRequestInput[] = [];
	const deps = {
		now: () => Date.now(),
		emitAudit: (event: { data?: Record<string, unknown> }) => audit.push(event.data ?? {}),
		requestRetrospective: (input: RetrospectiveRequestInput) => {
			retros.push(input);
			return Promise.resolve({ ok: true });
		},
	};
	const m = createMilestone(partnerId, { title: "状态机" }, deps);
	assert.equal(listMilestoneChanges(m.milestoneId).length, 1);
	assert.equal(audit.length, 1);
	assert.equal(audit[0]!.source, "milestone");
	assert.equal(audit[0]!.action, "created");

	assert.throws(
		() => applyMilestoneStatusAction(m.milestoneId, { action: "resume" }, deps),
		(e: unknown) => e instanceof MilestoneError && e.status === 400,
	);
	const active = applyMilestoneStatusAction(m.milestoneId, { action: "activate" }, deps);
	assert.equal(active.status, "active");
	const activeAgain = applyMilestoneStatusAction(m.milestoneId, { action: "activate" }, deps);
	assert.equal(activeAgain.status, "active");
	assert.equal(listMilestoneChanges(m.milestoneId).length, 2, "幂等不重复写记录");

	assert.equal(applyMilestoneStatusAction(m.milestoneId, { action: "pause" }, deps).status, "paused");
	assert.equal(applyMilestoneStatusAction(m.milestoneId, { action: "resume" }, deps).status, "active");
	const done = applyMilestoneStatusAction(m.milestoneId, { action: "complete", reason: "验收通过" }, deps);
	assert.equal(done.status, "done");
	assert.equal(typeof done.completedAt, "number");
	assert.equal(retros.length, 1);
	assert.equal(retros[0]!.triggerKind, "milestone_end");
	assert.equal(retros[0]!.subjectType, "milestone");
	assert.equal(retros[0]!.subjectId, m.milestoneId);

	applyMilestoneStatusAction(m.milestoneId, { action: "complete" }, deps);
	assert.equal(retros.length, 1, "重复 complete 不再触发 4.3");
	const reopened = applyMilestoneStatusAction(m.milestoneId, { action: "reopen" }, deps);
	assert.equal(reopened.status, "active");
	assert.equal(reopened.completedAt, null);
	assert.equal(listMilestoneChanges(m.milestoneId).at(-1)!.changeKind, "reopened");
	applyMilestoneStatusAction(m.milestoneId, { action: "complete" }, deps);
	assert.equal(retros.length, 2, "reopen 后再 complete 会再调入口（4.3 dedupe_key 兜底）");

	const archived = applyMilestoneStatusAction(m.milestoneId, { action: "archive" }, deps);
	assert.equal(archived.status, "archived");
	assert.equal(listMilestoneChanges(m.milestoneId).at(-1)!.changeKind, "archived");
	assert.deepEqual(listMilestones(partnerId), [], "默认隐藏 archived");
	assert.equal(listMilestones(partnerId, { includeArchived: true }).length, 1);
	assert.ok(getMilestoneRow(m.milestoneId), "软归档不物理删");
	assert.throws(
		() => applyMilestoneStatusAction(m.milestoneId, { action: "archive" }, deps),
		(e: unknown) => e instanceof MilestoneError && e.status === 409 && e.error === "milestone_archived",
	);
	assert.throws(
		() => reanchorMilestone(m.milestoneId, {}, deps),
		(e: unknown) => e instanceof MilestoneError && e.status === 409,
	);
	assert.throws(
		() => updateMilestone(m.milestoneId, { title: "改归档" }, deps),
		(e: unknown) => e instanceof MilestoneError && e.status === 409,
	);

	const serializedAudit = JSON.stringify(audit);
	assert.equal(serializedAudit.includes("状态机"), false, "审计镜像不含标题");
	assert.equal(serializedAudit.includes("验收通过"), false, "审计镜像不含原因");
	for (const entry of audit) {
		for (const key of Object.keys(entry)) {
			assert.ok(
				["source", "subjectId", "action", "status", "sortOrder", "linkRole", "checkCount"].includes(key),
				`镜像字段白名单：${key}`,
			);
		}
	}

	// AUDIT_TIMELINE=false 只停镜像，milestone_changes 照写。
	process.env.AUDIT_TIMELINE = "false";
	const auditBefore = audit.length;
	try {
		const m2 = createMilestone(partnerId, { title: "镜像关" }, deps);
		assert.equal(audit.length, auditBefore, "AUDIT_TIMELINE=false 不写镜像");
		assert.equal(listMilestoneChanges(m2.milestoneId).length, 1, "功能留痕仍写");
		assert.equal(listMilestoneChanges(m2.milestoneId)[0]!.changeKind, "created");
	} finally {
		process.env.AUDIT_TIMELINE = "true";
	}

	// 真实 event_log 镜像：scope=autonomy，不含标题 / 说明 / 原因。
	freshDb();
	const realPartner = newPartnerWithGoal();
	const real = createMilestone(realPartner, { title: "SECRET_TITLE", description: "SECRET_DESC" });
	assert.ok(real.milestoneId);
	const events = queryEvents({ scope: "autonomy", scopeId: realPartner, limit: 50 }).events;
	assert.equal(events.length, 1);
	assert.equal(events[0]!.data?.source, "milestone");
	assert.equal(events[0]!.data?.subjectId, real.milestoneId);
	assert.equal(JSON.stringify(events[0]!.data).includes("SECRET"), false);
});

test("4.2 checks 复用：创建 / 校验 / 清空 / 开关关 404 且不落库", () => {
	freshDb();
	process.env.CHANCELLOR_WORK_ROOT = join(root, `runs-checks-${++seq}`);
	const partnerId = newPartnerWithGoal();
	const { a: projectA, b: projectB } = seedProjects("checks", {
		a: { "package.json": "{}" },
		b: {},
	});
	const m = createMilestone(partnerId, {
		title: "带检查",
		project: projectA,
		checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
	});
	assert.equal(m.checks?.length, 1);
	assert.equal(m.projectId, projectA);
	assert.equal(listSubjectChecks("milestone", m.milestoneId).length, 1);

	const updated = updateMilestone(m.milestoneId, {
		project: projectB,
		checks: [
			{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" },
			{ kind: "cmd", key: "tests", argv: ["pnpm", "test"] },
		],
	});
	assert.equal(updated.checks?.length, 2);
	assert.equal(listSubjectChecks("milestone", m.milestoneId).length, 2);

	const cleared = updateMilestone(m.milestoneId, { checks: [] });
	assert.equal("checks" in cleared, false);
	assert.equal(listSubjectChecks("milestone", m.milestoneId).length, 0);

	assert.throws(
		() => createMilestone(partnerId, { title: "缺项目", checks: [{ kind: "assert", key: "a", op: "path_exists", path: "x" }] }),
		(e: unknown) => e instanceof MilestoneError && e.status === 400,
	);
	assert.throws(
		() => createMilestone(partnerId, { title: "坏检查", checks: [{ kind: "assert", key: "BAD KEY", op: "path_exists", path: "x" }] }),
		(e: unknown) => e instanceof MilestoneError && e.status === 400,
	);

	process.env.EXECUTION_CHECKS = "false";
	try {
		const dbPath = freshDb();
		assert.throws(
			() => createMilestone(partnerId, {
				title: "检查关",
				checks: [{ kind: "assert", key: "a", op: "path_exists", path: "x" }],
			}),
			(e: unknown) => e instanceof MilestoneError && e.status === 404 && e.error === "execution_checks_disabled",
		);
		assert.equal(existsSync(dbPath), false, "404 不落库");
		const plain = createMilestone(partnerId, { title: "没带检查也 201" });
		assert.equal(plain.status, "planned");
		assert.throws(
			() => updateMilestone(plain.milestoneId, { checks: [{ kind: "assert", key: "a", op: "path_exists", path: "x" }] }),
			(e: unknown) => e instanceof MilestoneError && e.error === "execution_checks_disabled",
		);
	} finally {
		process.env.EXECUTION_CHECKS = "true";
	}
});

test("票树关联：root/member/group、幂等、校验、取消只删 link、票没了 available=false", () => {
	freshDb();
	const workRoot = join(root, `runs-links-${++seq}`);
	process.env.CHANCELLOR_WORK_ROOT = workRoot;
	seedTree(workRoot);
	const partnerId = newPartnerWithGoal();
	const m = createMilestone(partnerId, { title: "关联" });

	const rootLink = linkMilestoneTicket(m.milestoneId, { ticketId: "P-100" });
	assert.equal(rootLink.created, true);
	assert.equal(rootLink.link.role, "root");
	assert.equal(rootLink.link.available, true);
	const changesBeforeDup = listMilestoneChanges(m.milestoneId).length;
	const rootDup = linkMilestoneTicket(m.milestoneId, { ticketId: "P-100", role: "root" });
	assert.equal(rootDup.created, false);
	assert.equal(rootDup.link.linkId, rootLink.link.linkId);
	assert.equal(listMilestoneChanges(m.milestoneId).length, changesBeforeDup, "幂等不重复留痕");

	const member = linkMilestoneTicket(m.milestoneId, { ticketId: "S-200", role: "member" });
	assert.equal(member.created, true);
	assert.equal(member.link.role, "member");
	const group = linkMilestoneTicket(m.milestoneId, { groupId: "G-100" });
	assert.equal(group.created, true);
	assert.equal(group.link.role, "group");
	const groupDup = linkMilestoneTicket(m.milestoneId, { groupId: "G-100" });
	assert.equal(groupDup.created, false);
	assert.equal(groupDup.link.linkId, group.link.linkId);

	assert.throws(
		() => linkMilestoneTicket(m.milestoneId, { ticketId: "NO-SUCH-TICKET" }),
		(e: unknown) => e instanceof MilestoneError && e.status === 400,
	);
	assert.throws(
		() => linkMilestoneTicket(m.milestoneId, { groupId: "NO-SUCH-GROUP" }),
		(e: unknown) => e instanceof MilestoneError && e.status === 400,
	);
	assert.throws(
		() => linkMilestoneTicket(m.milestoneId, { role: "root" }),
		(e: unknown) => e instanceof MilestoneError && e.status === 400,
	);

	let detail = getMilestone(m.milestoneId);
	assert.equal(detail.linkedTickets.length, 3);
	assert.ok(detail.linkedTickets.every((link) => link.available));

	// 票被清理后读投影 available=false，不 500、不自动删关联。
	const memberFile = join(workRoot, "S-200", "ticket.json");
	rmSync(memberFile, { force: true });
	detail = getMilestone(m.milestoneId);
	const missing = detail.linkedTickets.find((link) => link.linkId === member.link.linkId)!;
	assert.equal(missing.available, false);
	assert.equal(missing.ticketId, "S-200");

	unlinkMilestoneTicket(m.milestoneId, member.link.linkId);
	assert.equal(listMilestoneChanges(m.milestoneId).at(-1)!.changeKind, "ticket_unlinked");
	assert.equal(listMilestoneLinkRows(m.milestoneId).some((l) => l.id === member.link.linkId), false);
	assert.ok(existsSync(join(workRoot, "P-100", "ticket.json")), "取消关联不碰票本体");
	assert.throws(
		() => unlinkMilestoneTicket(m.milestoneId, member.link.linkId),
		(e: unknown) => e instanceof MilestoneError && e.status === 404 && e.error === "link_not_found",
	);
});

test("开关关：MILESTONES_ENABLED / GOAL_MODE / COMPANIONS_ENABLED 时不读写新表；重开旧数据保留", () => {
	process.env.CHANCELLOR_WORK_ROOT = join(root, `runs-switch-${++seq}`);
	const partnerId = newPartnerWithGoal();
	const dbPath = freshDb();
	try {
		process.env.MILESTONES_ENABLED = "false";
		assert.throws(
			() => listMilestones(partnerId),
			(e: unknown) => e instanceof MilestoneError && e.status === 404 && e.error === "milestones_disabled",
		);
		assert.throws(
			() => createMilestone(partnerId, { title: "不该建" }),
			(e: unknown) => e instanceof MilestoneError && e.error === "milestones_disabled",
		);
		assert.equal(existsSync(dbPath), false, "开关关不打开本地库");
		process.env.MILESTONES_ENABLED = "true";
		process.env.GOAL_MODE = "false";
		assert.throws(
			() => listMilestones(partnerId),
			(e: unknown) => e instanceof MilestoneError && e.error === "milestones_disabled",
		);
		process.env.GOAL_MODE = "true";
		const m = createMilestone(partnerId, { title: "保留" });
		process.env.COMPANIONS_ENABLED = "false";
		assert.throws(
			() => listMilestones(partnerId),
			(e: unknown) => e instanceof MilestoneError && e.error === "milestones_disabled",
		);
		process.env.COMPANIONS_ENABLED = "true";
		assert.equal(listMilestones(partnerId).length, 1);
		assert.equal(listMilestones(partnerId)[0]!.milestoneId, m.milestoneId);
	} finally {
		process.env.MILESTONES_ENABLED = "true";
		process.env.GOAL_MODE = "true";
		process.env.COMPANIONS_ENABLED = "true";
	}
});

test("50 条上限（含 archived）", () => {
	freshDb();
	process.env.CHANCELLOR_WORK_ROOT = join(root, `runs-limit-${++seq}`);
	const partnerId = newPartnerWithGoal();
	const now = Date.now();
	for (let i = 0; i < 50; i += 1) {
		insertMilestoneWithChange(
			{
				id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
				partnerId,
				goalHash: hashGoalText(partnersStore().get(partnerId)!.currentGoal),
				title: `批量 ${i}`,
				description: "",
				status: i === 0 ? "archived" : "planned",
				sortOrder: i * 10,
				projectId: null,
				createdBy: "user",
				createdAt: now + i,
				updatedAt: now + i,
				completedAt: null,
			},
			{
				milestoneId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
				partnerId,
				changeKind: "created",
				actorKind: "user",
				source: "api",
				before: null,
				after: { title: `批量 ${i}` },
				createdAt: now + i,
			},
		);
	}
	assert.throws(
		() => createMilestone(partnerId, { title: "第 51 条" }),
		(e: unknown) => e instanceof MilestoneError && e.status === 400,
	);
});

test("4.3 证据包里程碑分支：关联票 / 组去重、project 推断、检查计数、无关联仍生成", async () => {
	freshDb();
	const workRoot = join(root, `runs-retro-${++seq}`);
	process.env.CHANCELLOR_WORK_ROOT = workRoot;
	const store = new Store(workRoot);
	try {
		makeTicket(store, "P-R", {
			options: {
				dry: false,
				maxTasks: 1,
				workRoot,
				project: { id: "proj-r", name: "项目 R", rootPath: workRoot, vcs: "none" },
			},
		});
		makeTicket(store, "C-R1", { parentTicketId: "P-R", groupId: "G-R", prompt: "子一" });
		makeTicket(store, "C-R2", { parentTicketId: "P-R", groupId: "G-R", prompt: "子二" });
		makeTicket(store, "S-R", { prompt: "单票 R" });
		makeTicket(store, "O-R1", { groupId: "G-OTHER", prompt: "另一组 1" });
	} finally {
		store.close();
	}
	const partnerId = newPartnerWithGoal();
	const m = createMilestone(partnerId, { title: "复盘里程碑" });
	linkMilestoneTicket(m.milestoneId, { ticketId: "P-R", role: "root" });
	linkMilestoneTicket(m.milestoneId, { ticketId: "S-R", role: "member" });
	linkMilestoneTicket(m.milestoneId, { groupId: "G-R", role: "group" });

	// 检查证据计入：里程碑 subject + 关联票 subject。
	saveSubjectChecks("milestone", m.milestoneId, [
		{ check: { kind: "assert", key: "mcheck", op: "path_exists", path: "x" } },
	]);
	const vid = startVerification("milestone", m.milestoneId, 1, "settle", 1000)!;
	recordCheckResult({
		verificationId: vid,
		checkKey: "mcheck",
		kind: "assert",
		command: "assert:path_exists:x",
		status: "passed",
		exitCode: null,
		timeoutMs: 0,
		durationMs: 1,
		stdoutBytes: 0,
		stderrBytes: 0,
		summary: "status=passed",
		at: 1100,
	});
	updateVerification(vid, { status: "passed", finishedAt: 1200 });
	const ticketVid = startVerification("ticket", "C-R1", 1, "settle", 1000)!;
	recordCheckResult({
		verificationId: ticketVid,
		checkKey: "tcheck",
		kind: "assert",
		command: "assert:path_exists:y",
		status: "failed",
		exitCode: null,
		timeoutMs: 0,
		durationMs: 1,
		stdoutBytes: 0,
		stderrBytes: 0,
		summary: "status=failed",
		at: 1100,
	});
	updateVerification(ticketVid, { status: "failed", finishedAt: 1200 });

	const evidence = buildEvidencePack(
		{ triggerKind: "milestone_end", subjectType: "milestone", subjectId: m.milestoneId },
		{ workRoot, now: 2000 },
	);
	assert.equal(evidence.projectId, "proj-r", "从关联票 options.project 推断");
	assert.equal(evidence.tickets.total, 3, "root 取子票（不含父）+ 单票；group 成员去重");
	assert.equal(evidence.checks.available, true);
	assert.equal(evidence.checks.passed, 1);
	assert.equal(evidence.checks.failed, 1);
	const serialized = JSON.stringify(evidence);
	assert.equal(serialized.includes("父票"), false);

	// 无关联里程碑：tickets.total=0，仍可生成 ready 复盘。
	const empty = createMilestone(partnerId, { title: "无关联" });
	const retro = await requestRetrospective(
		{ triggerKind: "milestone_end", subjectType: "milestone", subjectId: empty.milestoneId },
		{ workRoot, faux: true, now: 3000 },
	);
	assert.ok(retro.ok && !retro.skipped && retro.created);
	assert.equal(retro.retrospective.status, "ready");
	assert.equal(retro.retrospective.triggerKind, "milestone_end");

	// 同一里程碑二次触发被 dedupe_key 挡住；complete 后 reopen 再 complete 不重复生成。
	const again = await requestRetrospective(
		{ triggerKind: "milestone_end", subjectType: "milestone", subjectId: empty.milestoneId },
		{ workRoot, faux: true, now: 3001 },
	);
	assert.ok(again.ok && !again.skipped && !again.created);
	const beforeCount = listRetrospectives({ limit: 100 }).length;
	applyMilestoneStatusAction(empty.milestoneId, { action: "complete" });
	await new Promise((r) => setTimeout(r, 30));
	applyMilestoneStatusAction(empty.milestoneId, { action: "reopen" });
	applyMilestoneStatusAction(empty.milestoneId, { action: "complete" });
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(
		listRetrospectives({ limit: 100 }).length,
		beforeCount,
		"milestone_end:<id> 去重",
	);
});

test("complete 触发 4.3 失败不影响状态落库", () => {
	freshDb();
	process.env.CHANCELLOR_WORK_ROOT = join(root, `runs-retrofail-${++seq}`);
	const partnerId = newPartnerWithGoal();
	const m = createMilestone(partnerId, { title: "复盘失败" });
	const result = applyMilestoneStatusAction(
		m.milestoneId,
		{ action: "complete" },
		{
			requestRetrospective: () => Promise.reject(new Error("boom")),
		},
	);
	assert.equal(result.status, "done");
	assert.equal(getMilestone(m.milestoneId).status, "done");
});

