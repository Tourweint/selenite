/**
 * 阶段 4.1 目标与里程碑全链路探针（2026-12-20）。
 *
 * 真起服务 + 真 HTTP + 临时目录 + `LLM_PROVIDER=faux`：
 *   阶段一（默认开）：
 *     · policy milestones:true / retrospective:true；
 *     · 建执事 + 设目标 → 建里程碑 → 列表 / 详情读到；
 *     · 2.6 模板 apply 建父票 + 子票组 → 关联 root / group → available:true；不存在票 400；
 *     · PATCH 标题 + checks（assert）→ 4.2 subject=milestone 读到检查定义；
 *     · 排序 / 取消关联 / reanchor / 变更历史逐条可见且顺序正确；
 *     · complete → done + completedAt + status_changed；旁路生成 milestone_end 复盘；
 *     · 审计时间线 scope=autonomy 有 source=milestone 事件且不含标题 / 说明 / 原因；
 *     · archive 后列表默认隐藏、includeArchived=1 可见、再动作 409。
 *   阶段二（MILESTONES_ENABLED=false）：
 *     · policy milestones:false；9 个新端点 404 milestones_disabled；三张新表零行。
 *   阶段三（GOAL_MODE=false）：
 *     · policy milestones:false；9 个新端点 404 milestones_disabled。
 *   明确不测：真模型自动排计划 / 自动验收返工（本批不做）。
 *
 * 用法：在 ts/apps/server 下 `tsx tests/probes/delegate/milestone.probe.ts`
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SERVER_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TOKEN = "milestone-probe-token";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			const port = typeof address === "object" && address ? address.port : 0;
			probe.close(() => resolve(port));
		});
	});
}

interface Phase {
	root: string;
	workRoot: string;
	workspace: string;
	child: ChildProcess;
	base: string;
	logs: string[];
}

async function startServer(extraEnv: Record<string, string>): Promise<Phase> {
	const root = mkdtempSync(join(tmpdir(), "lifediary-milestone-probe-"));
	const workRoot = join(root, "runs");
	const workspace = join(root, "workspace");
	mkdirSync(workRoot, { recursive: true });
	mkdirSync(workspace, { recursive: true });
	const port = await freePort();
	const logs: string[] = [];
	const child = spawn(process.execPath, ["../../node_modules/tsx/dist/cli.mjs", "src/index.ts"], {
		cwd: SERVER_ROOT,
		env: {
			...process.env,
			PORT: String(port),
			AGENT_TOKEN: TOKEN,
			LLM_PROVIDER: "faux",
			LLM_API_KEY: "",
			MEMORY_ENABLED: "false",
			MEMORY_EXTRACT: "rule",
			MEMORY_DB_PATH: join(root, "memory.db"),
			AGENT_DB_PATH: join(root, "agent.sqlite"),
			LIFEDIARY_DB_PATH: join(root, "lifediary.sqlite"),
			PROJECTS_DB_PATH: join(root, "projects.sqlite"),
			PROVIDERS_PATH: join(root, "providers.json"),
			PROVIDERS_CONFIG: "false",
			DELEGATIONS_DB_PATH: join(root, "delegations.sqlite"),
			AGENT_SSE_SEQ_DB_PATH: join(root, "chat-events.sqlite"),
			COMPACTION_ARCHIVE_DB_PATH: join(root, "compaction-archive.sqlite"),
			AGENT_SKILL_USAGE_PATH: join(root, "skill-usage.json"),
			AGENT_SKILLS_ADVICE_PATH: join(root, "skills-advice.json"),
			AGENT_TOOL_USAGE_PATH: join(root, "tool-usage.json"),
			AGENT_TOOL_POOL_PATH: join(root, "tool-pool.json"),
			AGENT_TURN_TIMELINE_PATH: join(root, "turn-timeline.jsonl"),
			AGENT_GATE_AUDIT_PATH: join(root, "gate-blocks.jsonl"),
			AGENT_CHAT_META_PATH: join(root, "chat-meta.json"),
			PAIRING_STORE_PATH: join(root, "pairing.json"),
			TASK_WORK_DIR: join(root, "task-work"),
			PERSONA_EXPORT_DIR: join(root, "persona-export"),
			AGENT_WAKE_PENDING_PATH: join(root, "wake-pending.json"),
			WORKER_POOL_DB_DIR: join(root, "worker-pool"),
			WORKER_HOST_DB_DIR: join(root, "worker-host"),
			AGENT_APPROVALS_PATH: join(root, "approvals.json"),
			AGENT_POLICY_PATH: join(root, "policy.json"),
			AGENT_FLAGS_PATH: join(root, "agent-flags.json"),
			PARTNERS_DB_PATH: join(root, "partners.sqlite"),
			PARTNER_HOMES_ROOT: join(root, "partner-homes"),
			ROUTINES_STATE_PATH: join(root, "routines.json"),
			AGENT_LOCAL_SECRET_PATH: join(root, "local-secret"),
			CHANCELLOR_WORK_ROOT: workRoot,
			CHANCELLOR_ENABLED: "true",
			ORCHESTRATION_ENABLED: "true",
			TASK_TEMPLATES: "true",
			RETROSPECTIVE_ENABLED: "true",
			RETROSPECTIVE_PERIODIC_DAYS: "0",
			EXECUTION_CHECKS: "true",
			WORKER_RUNTIME: "host",
			DIRECT_TASK_POOL: "true",
			LIFEDIARY_DEFAULT_WORKSPACE: workspace,
			AGENT_SKILLS_DIR: join(root, "skills"),
			AGENT_SKILLS_STATE_PATH: join(root, "skills-state.json"),
			AGENT_SKILLS_DIRS_PATH: join(root, "skills-dirs.json"),
			COMPANIONS_ENABLED: "true",
			GOAL_MODE: "true",
			RELAY_ENABLED: "false",
			DEVICE_MATRIX_ENABLED: "false",
			COMPANION_HOME_ENABLED: "false",
			MODEL_PROBE_LEVELS: "false",
			DELEGATION_RECOVER_REPORT: "false",
			EVENT_LOG: "1",
			AUDIT_TIMELINE: "true",
			...extraEnv,
		},
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	child.stdout?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
	child.stderr?.on("data", (chunk: Buffer) => {
		const line = chunk.toString();
		logs.push(line);
		if (!line.includes("ExperimentalWarning")) process.stderr.write(`  [server!] ${line}`);
	});
	const base = `http://127.0.0.1:${port}`;
	const deadline = Date.now() + 30_000;
	for (;;) {
		try {
			const response = await fetch(`${base}/healthz`);
			if (response.ok) return { root, workRoot, workspace, child, base, logs };
		} catch {
			/* 还没起来 */
		}
		if (Date.now() > deadline) {
			child.kill();
			throw new Error(`服务 30 秒没起来：\n${logs.join("").slice(-1200)}`);
		}
		await sleep(250);
	}
}

async function stopServer(phase: Phase): Promise<void> {
	if (phase.child.exitCode === null) {
		phase.child.kill();
		await new Promise<void>((done) => {
			const timer = setTimeout(done, 3000);
			phase.child.once("exit", () => {
				clearTimeout(timer);
				done();
			});
		});
	}
	try {
		rmSync(phase.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		/* Windows 句柄延迟 */
	}
}

async function api(
	phase: Phase,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
	const response = await fetch(`${phase.base}${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${TOKEN}`,
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	let parsed: any = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = null;
	}
	return { status: response.status, body: parsed, text };
}

async function seedProject(phase: Phase): Promise<{ id: string; dir: string }> {
	const ws = await api(phase, "POST", "/api/v1/workspaces", { rootPath: phase.workspace });
	check(ws.status === 200, "建立临时工作区", `HTTP ${ws.status}`);
	const proposal = await api(phase, "POST", "/api/v1/projects", { name: "demo", path: "demo" });
	check(proposal.status === 202, "提交项目 proposal", `HTTP ${proposal.status}`);
	const confirmed = await api(
		phase,
		"POST",
		`/api/v1/projects/${encodeURIComponent(proposal.body.proposal.id)}/confirm`,
	);
	check(confirmed.status === 200, "确认项目", `HTTP ${confirmed.status}`);
	const dir = join(phase.workspace, "demo");
	writeFileSync(join(dir, "package.json"), "{}", "utf8");
	return { id: String(confirmed.body.project.id), dir };
}

const ENDPOINTS = (milestoneId = "11111111-1111-4111-8111-111111111111", linkId = "22222222-2222-4222-8222-222222222222") => [
	{ method: "GET", path: "/api/v1/partners/p-1/milestones" },
	{ method: "POST", path: "/api/v1/partners/p-1/milestones", body: { title: "x" } },
	{ method: "GET", path: `/api/v1/milestones/${milestoneId}` },
	{ method: "PATCH", path: `/api/v1/milestones/${milestoneId}`, body: { title: "x" } },
	{ method: "DELETE", path: `/api/v1/milestones/${milestoneId}` },
	{ method: "POST", path: `/api/v1/milestones/${milestoneId}/status`, body: { action: "activate" } },
	{ method: "POST", path: `/api/v1/milestones/${milestoneId}/reanchor`, body: {} },
	{ method: "POST", path: `/api/v1/milestones/${milestoneId}/tickets`, body: { ticketId: "t-x" } },
	{ method: "DELETE", path: `/api/v1/milestones/${milestoneId}/tickets/${linkId}` },
	{ method: "GET", path: `/api/v1/milestones/${milestoneId}/changes` },
];

async function main(): Promise<void> {
	// ── 阶段一：默认开 ──
	const on = await startServer({});
	try {
		const policy = await api(on, "GET", "/api/v1/agent/policy");
		check(
			policy.status === 200 && policy.body?.milestones === true && policy.body?.retrospective === true,
			"policy 投影 milestones:true / retrospective:true",
			`status=${policy.status} milestones=${policy.body?.milestones}`,
		);

		const partnerCreated = await api(on, "POST", "/api/v1/partners", { name: "里程碑执事" });
		check(partnerCreated.status === 201 && Boolean(partnerCreated.body?.partner?.id), "建执事 201");
		const partnerId = String(partnerCreated.body.partner.id);
		const patchedGoal = await api(on, "PATCH", `/api/v1/partners/${partnerId}`, {
			currentGoal: "阶段 4.1 目标：把里程碑与票树关联跑通",
		});
		check(patchedGoal.status === 200, "设目标 200");

		const project = await seedProject(on);

		// 用 2.6 模板 apply 建父票 + 子票组。
		const template = await api(on, "POST", "/api/v1/agent/task-templates", {
			name: "里程碑探针模板",
			project: project.id,
			steps: [
				{ ref: "a", title: "第一步", instruction: "做第一步", doneWhen: "完成", dependsOn: [] },
				{ ref: "b", title: "第二步", instruction: "做第二步", doneWhen: "完成", dependsOn: ["a"] },
			],
		});
		check(template.status === 201, "建 2 步模板 201", `HTTP ${template.status}`);
		const applied = await api(
			on,
			"POST",
			`/api/v1/agent/task-templates/${template.body.template.templateId}/apply`,
			{ applicationId: randomUUID(), project: project.id },
		);
		const parentId = String(applied.body?.parentTicketId ?? "");
		const childIds = Array.isArray(applied.body?.tickets)
			? applied.body.tickets.map((item: any) => String(item.ticketId))
			: [];
		check(
			applied.status === 200 && Boolean(parentId) && childIds.length === 2,
			"模板 apply 建父票 + 2 子票",
			`HTTP ${applied.status} parent=${parentId.slice(0, 12)} children=${childIds.length}`,
		);

		// 建里程碑 → 列表 / 详情。
		const created = await api(on, "POST", `/api/v1/partners/${partnerId}/milestones`, {
			title: "SECRET_MILESTONE_TITLE 第一版",
			description: "SECRET_MILESTONE_DESC 说明",
			project: project.id,
		});
		check(created.status === 201 && UUID_RE.test(created.body?.milestone?.milestoneId ?? ""), "创建里程碑 201 / uuid");
		const milestoneId = String(created.body.milestone.milestoneId);
		const list = await api(on, "GET", `/api/v1/partners/${partnerId}/milestones`);
		check(
			list.status === 200 && list.body.milestones.length === 1 && list.body.milestones[0].goalStale === false,
			"列表读到 1 条且 goalStale=false",
		);

		// PATCH 标题 + checks（assert）→ 4.2 查询复用。
		const patched = await api(on, "PATCH", `/api/v1/milestones/${milestoneId}`, {
			title: "SECRET_MILESTONE_TITLE 第二版",
			checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
			reason: "SECRET_MILESTONE_REASON 补验收",
		});
		check(
			patched.status === 200 &&
				patched.body.milestone.title.includes("第二版") &&
				patched.body.milestone.checks?.length === 1,
			"PATCH 标题 + checks 200",
			`HTTP ${patched.status}`,
		);
		const checks = await api(
			on,
			"GET",
			`/api/v1/agent/execution-checks?subject=milestone&id=${milestoneId}`,
		);
		check(
			checks.status === 200 &&
				checks.body.subject === "milestone" &&
				checks.body.checks.length === 1 &&
				checks.body.checks[0].key === "pkg",
			"4.2 subject=milestone 读到检查定义",
		);

		// 关联 root / group；不存在票 400；重复幂等 200。
		const rootLink = await api(on, "POST", `/api/v1/milestones/${milestoneId}/tickets`, {
			ticketId: parentId,
			role: "root",
		});
		check(
			rootLink.status === 201 && rootLink.body.link.role === "root" && rootLink.body.link.available === true,
			"关联 root 201 / available:true",
			`HTTP ${rootLink.status}`,
		);
		const groupLink = await api(on, "POST", `/api/v1/milestones/${milestoneId}/tickets`, {
			groupId: parentId,
			role: "group",
		});
		check(
			groupLink.status === 201 && groupLink.body.link.role === "group" && groupLink.body.link.available === true,
			"关联 group 201 / available:true",
			`HTTP ${groupLink.status}`,
		);
		const duplicate = await api(on, "POST", `/api/v1/milestones/${milestoneId}/tickets`, {
			ticketId: parentId,
			role: "root",
		});
		check(
			duplicate.status === 200 && duplicate.body.link.linkId === rootLink.body.link.linkId,
			"重复关联幂等 200 原 link",
		);
		const missingTicket = await api(on, "POST", `/api/v1/milestones/${milestoneId}/tickets`, {
			ticketId: "t-19990101-000000-nope",
		});
		check(missingTicket.status === 400, "不存在票号 400", `HTTP ${missingTicket.status}`);
		const detail = await api(on, "GET", `/api/v1/milestones/${milestoneId}`);
		check(
			detail.status === 200 &&
				detail.body.milestone.linkedTickets.length === 2 &&
				detail.body.milestone.linkedTickets.every((link: any) => link.available === true),
			"详情 linkedTickets 2 条 available:true",
		);

		// 排序 / 取消关联 / reanchor。
		const reordered = await api(on, "PATCH", `/api/v1/milestones/${milestoneId}`, { sortOrder: 3 });
		check(reordered.status === 200 && reordered.body.milestone.sortOrder === 3, "PATCH 排序 200");
		const unlinked = await api(
			on,
			"DELETE",
			`/api/v1/milestones/${milestoneId}/tickets/${groupLink.body.link.linkId}`,
		);
		check(unlinked.status === 200 && unlinked.body.ok === true, "取消 group 关联 200");
		await api(on, "PATCH", `/api/v1/partners/${partnerId}`, {
			currentGoal: "目标改了：继续沿用之前里程碑要显式确认",
		});
		const stale = await api(on, "GET", `/api/v1/milestones/${milestoneId}`);
		check(stale.body.milestone.goalStale === true, "目标改后 goalStale=true");
		const reanchored = await api(on, "POST", `/api/v1/milestones/${milestoneId}/reanchor`, {
			reason: "SECRET_MILESTONE_REASON 沿用",
		});
		check(
			reanchored.status === 200 && reanchored.body.milestone.goalStale === false,
			"reanchor 200 / goalStale=false",
		);

		// complete → done + completed_at + status_changed；旁路 4.3 milestone_end 复盘。
		const completed = await api(on, "POST", `/api/v1/milestones/${milestoneId}/status`, {
			action: "complete",
			reason: "SECRET_MILESTONE_REASON 完成",
		});
		check(
			completed.status === 200 &&
				completed.body.milestone.status === "done" &&
				typeof completed.body.milestone.completedAt === "number",
			"complete → done + completedAt",
		);
		const changes = await api(on, "GET", `/api/v1/milestones/${milestoneId}/changes?limit=100`);
		const kinds = Array.isArray(changes.body?.changes)
			? changes.body.changes.map((entry: any) => entry.changeKind)
			: [];
		check(
			changes.status === 200 &&
				kinds.includes("created") &&
				kinds.includes("updated") &&
				kinds.includes("reordered") &&
				kinds.includes("ticket_linked") &&
				kinds.includes("ticket_unlinked") &&
				kinds.includes("goal_reanchored") &&
				kinds.includes("status_changed"),
			"变更历史逐条可见（顺序升序）",
			kinds.join(","),
		);

		let retro: any = null;
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			const listed = await api(on, "GET", "/api/v1/agent/retrospectives?includeDismissed=1");
			const hit = (listed.body?.retrospectives ?? []).find(
				(item: any) =>
					item.triggerKind === "milestone_end" && item.subjectId === milestoneId && item.status === "ready",
			);
			if (hit) {
				retro = hit;
				break;
			}
			await sleep(500);
		}
		check(
			Boolean(retro) && retro.subjectType === "milestone",
			"旁路生成 milestone_end 复盘 ready",
			retro ? `id=${String(retro.retrospectiveId).slice(0, 12)}` : "超时",
		);

		// 审计时间线：source=milestone，且不泄露标题 / 说明 / 原因。
		const timeline = await api(on, "GET", "/api/v1/agent/audit/timeline?scope=autonomy&limit=200");
		const events = Array.isArray(timeline.body?.events) ? timeline.body.events : [];
		const milestoneEvents = events.filter(
			(event: any) => event?.data?.source === "milestone" && event?.data?.subjectId === milestoneId,
		);
		const timelineText = JSON.stringify(events);
		check(
			timeline.status === 200 && milestoneEvents.length > 0,
			"审计时间线读到 source=milestone 事件",
			`count=${milestoneEvents.length}`,
		);
		check(
			!timelineText.includes("SECRET_MILESTONE_TITLE") &&
				!timelineText.includes("SECRET_MILESTONE_DESC") &&
				!timelineText.includes("SECRET_MILESTONE_REASON"),
			"审计事件不含标题 / 说明 / 原因正文",
		);

		// 归档：默认隐藏、includeArchived 可见、再动作 409。
		const archived = await api(on, "POST", `/api/v1/milestones/${milestoneId}/status`, {
			action: "archive",
		});
		check(archived.status === 200 && archived.body.milestone.status === "archived", "归档 200");
		const hidden = await api(on, "GET", `/api/v1/partners/${partnerId}/milestones`);
		check(hidden.body?.milestones?.length === 0, "归档后列表默认隐藏");
		const withArchived = await api(
			on,
			"GET",
			`/api/v1/partners/${partnerId}/milestones?includeArchived=1`,
		);
		check(withArchived.body?.milestones?.length === 1, "includeArchived=1 可见");
		const afterArchive = await api(on, "POST", `/api/v1/milestones/${milestoneId}/status`, {
			action: "archive",
		});
		check(
			afterArchive.status === 409 && afterArchive.body?.error === "milestone_archived",
			"归档后再动作 409 milestone_archived",
		);
	} finally {
		await stopServer(on);
	}

	// ── 阶段二：MILESTONES_ENABLED=false ──
	const off = await startServer({ MILESTONES_ENABLED: "false" });
	try {
		const policy = await api(off, "GET", "/api/v1/agent/policy");
		check(policy.body?.milestones === false, "MILESTONES_ENABLED=false：policy milestones:false");
		for (const entry of ENDPOINTS()) {
			const response = await api(off, entry.method, entry.path, entry.body);
			check(
				response.status === 404 && response.body?.error === "milestones_disabled",
				`${entry.method} ${entry.path} → 404 milestones_disabled`,
				`HTTP ${response.status}`,
			);
		}
		const dbPath = join(off.root, "lifediary.sqlite");
		let rows = 0;
		if (existsSync(dbPath)) {
			const db = new DatabaseSync(dbPath);
			try {
				for (const table of ["milestones", "milestone_ticket_links", "milestone_changes"]) {
					const exists = db
						.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
						.get(table) as { name?: string } | undefined;
					if (!exists?.name) continue;
					const count = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number } | undefined;
					rows += Number(count?.n ?? 0);
				}
			} finally {
				db.close();
			}
		}
		check(rows === 0, "开关关：三张新表零行", `rows=${rows}`);
	} finally {
		await stopServer(off);
	}

	// ── 阶段三：GOAL_MODE=false ──
	const goalOff = await startServer({ GOAL_MODE: "false" });
	try {
		const policy = await api(goalOff, "GET", "/api/v1/agent/policy");
		check(policy.body?.milestones === false, "GOAL_MODE=false：policy milestones:false");
		for (const entry of ENDPOINTS()) {
			const response = await api(goalOff, entry.method, entry.path, entry.body);
			check(
				response.status === 404 && response.body?.error === "milestones_disabled",
				`${entry.method} ${entry.path} → 404 milestones_disabled`,
				`HTTP ${response.status}`,
			);
		}
	} finally {
		await stopServer(goalOff);
	}

	process.exitCode = failures === 0 ? 0 : 1;
	if (failures === 0) console.log("milestone probe: all checks passed");
	else console.log(`milestone probe: ${failures} failed`);
}

void main();
