/**
 * 阶段 4.2 可执行验收与返工全链路探针（2026-12-20）。
 *
 * 真起服务 + 真 HTTP + 临时项目目录 + `LLM_PROVIDER=faux`：
 *   1. 票检查通过：模板步骤带 assert(path_exists package.json) → 票 done、证据 passed、
 *      票终态保持 done；
 *   2. 失败→返工→停：assert(path_exists missing.txt) → attempt1 failed 自动 continueDone
 *      返工 → attempt2 failed 后 stop=max_attempts，验证共 2 次，系统 notice 出现，
 *      票终态仍 done；
 *   3. 目标检查：GOAL_MODE=true + LLM_FAUX_REPLY=干完了[[goal-done]] →
 *      通过 done/self_report；失败先 active/check_failed 再耗尽 paused/check_failed；
 *   4. 回滚：EXECUTION_CHECKS=false 时同一请求 checks 被忽略、三张新表 0 行、端点 404；
 *      TASK_CONTINUE_ENABLED=false 时只落失败证据不返工（stop=continue_disabled）；
 *   5. 重启：验证 running 时杀进程重启 → 行变 abandoned(stop=restart)、不自动重跑、
 *      父票汇总在清扫后照常推进。
 *
 * 用法：`pnpm --filter @lifediary/server execution-checks`
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SERVER_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TOKEN = "execution-checks-probe-token";

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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

async function startServer(
	extraEnv: Record<string, string>,
	reuse?: { root: string; workRoot: string; workspace: string },
): Promise<Phase> {
	const root = reuse?.root ?? mkdtempSync(join(tmpdir(), "lifediary-exec-probe-"));
	const workRoot = reuse?.workRoot ?? join(root, "runs");
	const workspace = reuse?.workspace ?? join(root, "workspace");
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
			MEMORY_DB_PATH: join(root, "memory.db"),
			AGENT_DB_PATH: join(root, "agent.sqlite"),
			LIFEDIARY_DB_PATH: join(root, "lifediary.sqlite"),
			PROJECTS_DB_PATH: join(root, "projects.sqlite"),
			PROVIDERS_PATH: join(root, "providers.json"),
			PROVIDERS_CONFIG: "false",
			DELEGATIONS_DB_PATH: join(root, "delegations.sqlite"),
			AGENT_SSE_SEQ_DB_PATH: join(root, "chat-events.sqlite"),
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
			EXECUTION_CHECKS: "true",
			WORKER_RUNTIME: "host",
			DIRECT_TASK_POOL: "true",
			LIFEDIARY_DEFAULT_WORKSPACE: workspace,
			COMPANIONS_ENABLED: "false",
			GOAL_MODE: "false",
			RELAY_ENABLED: "false",
			DEVICE_MATRIX_ENABLED: "false",
			COMPANION_HOME_ENABLED: "false",
			MODEL_PROBE_LEVELS: "false",
			DELEGATION_RECOVER_REPORT: "false",
			...extraEnv,
		},
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	child.stdout?.on("data", (chunk: Buffer) => {
		logs.push(chunk.toString());
	});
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

async function stopServer(phase: Phase, keepRoot = false): Promise<void> {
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
	if (!keepRoot) {
		try {
			rmSync(phase.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {
			/* Windows 句柄延迟 */
		}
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

async function seedProject(phase: Phase, tag: string): Promise<{ id: string; name: string; dir: string }> {
	const ws = await api(phase, "POST", "/api/v1/workspaces", { rootPath: phase.workspace });
	check(ws.status === 200, `建立临时工作区(${tag})`, `HTTP ${ws.status}`);
	const proposal = await api(phase, "POST", "/api/v1/projects", { name: tag, path: tag });
	check(proposal.status === 202, `提交项目 proposal(${tag})`, `HTTP ${proposal.status}`);
	const proposalId = proposal.body?.proposal?.id;
	const confirmed = await api(
		phase,
		"POST",
		`/api/v1/projects/${encodeURIComponent(proposalId)}/confirm`,
	);
	check(confirmed.status === 200, `确认项目(${tag})`, `HTTP ${confirmed.status}`);
	const project = confirmed.body?.project;
	return {
		id: project?.id,
		name: project?.name,
		dir: join(phase.workspace, tag),
	};
}

async function createTemplate(
	phase: Phase,
	projectId: string,
	steps: Array<{ title: string; checks: unknown[] }>,
): Promise<string> {
	const created = await api(phase, "POST", "/api/v1/agent/task-templates", {
		name: `tpl-${randomUUID().slice(0, 6)}`,
		project: projectId,
		steps: steps.map((step, index) => ({
			ref: String.fromCharCode(97 + index),
			title: step.title,
			instruction: `执行 ${step.title}`,
			doneWhen: "检查通过",
			writes: [],
			dependsOn: [],
			checks: step.checks,
		})),
		source: "manual",
	});
	check(created.status === 201, "创建模板（带 checks）", `HTTP ${created.status} ${created.text.slice(0, 120)}`);
	return created.body?.template?.templateId as string;
}

async function applyTemplate(
	phase: Phase,
	templateId: string,
	projectId: string,
): Promise<any> {
	const applied = await api(phase, "POST", `/api/v1/agent/task-templates/${templateId}/apply`, {
		applicationId: randomUUID(),
		project: projectId,
	});
	check(applied.status === 200, "套用模板建票", `HTTP ${applied.status} ${applied.text.slice(0, 160)}`);
	return applied.body;
}

async function waitUntil<T>(
	label: string,
	fn: () => Promise<T | null | undefined | false>,
	timeoutMs = 30_000,
	intervalMs = 300,
): Promise<T | null> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await fn();
		if (value) return value as T;
		if (Date.now() > deadline) {
			check(false, `等待超时：${label}`);
			return null;
		}
		await sleep(intervalMs);
	}
}

async function evidenceOf(phase: Phase, subject: "ticket" | "goal", id: string): Promise<any> {
	const res = await api(
		phase,
		"GET",
		`/api/v1/agent/execution-checks?subject=${subject}&id=${encodeURIComponent(id)}`,
	);
	return res.body;
}

function ticketStatus(phase: Phase, ticketId: string): string {
	try {
		const raw = readFileSync(join(phase.workRoot, ticketId, "ticket.json"), "utf8");
		return String(JSON.parse(raw).status ?? "");
	} catch {
		return "";
	}
}

async function waitTicketTerminal(phase: Phase, ticketId: string): Promise<boolean> {
	const ok = await waitUntil(
		`票终态 ${ticketId.slice(0, 12)}`,
		async () => {
			const status = ticketStatus(phase, ticketId);
			return ["done", "failed", "needs_you", "aborted"].includes(status) ? status : null;
		},
		45_000,
	);
	return Boolean(ok);
}

async function main(): Promise<void> {
	// ── 1 & 2：票检查通过 / 失败返工停 ──
	const ticketPhase = await startServer({});
	try {
		const project = await seedProject(ticketPhase, "demo");
		writeFileSync(join(project.dir, "package.json"), "{}", "utf8");

		// 1) 通过
		const passTemplate = await createTemplate(ticketPhase, project.id, [
			{
				title: "通过检查",
				checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
			},
		]);
		const passApplied = await applyTemplate(ticketPhase, passTemplate, project.id);
		const passTicketId = passApplied?.tickets?.[0]?.ticketId;
		check(typeof passTicketId === "string", "通过检查票号返回", String(passTicketId));
		check(await waitTicketTerminal(ticketPhase, passTicketId), "票先到终态（不阻塞）", ticketStatus(ticketPhase, passTicketId));
		const passEvidence = await waitUntil(
			"通过检查证据",
			async () => {
				const body = await evidenceOf(ticketPhase, "ticket", passTicketId);
				return body?.verifications?.[0]?.status === "passed" ? body : null;
			},
		);
		check(passEvidence?.verifications?.[0]?.status === "passed", "验证 passed");
		const passResult = passEvidence?.verifications?.[0]?.results?.[0];
		check(passResult?.status === "passed" && passResult?.exitCode === null, "assert 证据 passed / exitCode=null");
		check(
			typeof passResult?.summary === "string" && passResult.summary.includes("status=passed"),
			"summary 固定模板",
			passResult?.summary,
		);
		check(ticketStatus(ticketPhase, passTicketId) === "done", "票终态保持 done（检查不改写）");

		// 2) 失败 → 返工 → 停
		const failTemplate = await createTemplate(ticketPhase, project.id, [
			{
				title: "失败检查",
				checks: [{ kind: "assert", key: "missing", op: "path_exists", path: "missing.txt" }],
			},
		]);
		const failApplied = await applyTemplate(ticketPhase, failTemplate, project.id);
		const failTicketId = failApplied?.tickets?.[0]?.ticketId;
		check(await waitTicketTerminal(ticketPhase, failTicketId), "失败票先到终态（立即可见）", ticketStatus(ticketPhase, failTicketId));
		const failedEvidence = await waitUntil(
			"失败返工耗尽",
			async () => {
				const body = await evidenceOf(ticketPhase, "ticket", failTicketId);
				const list = body?.verifications ?? [];
				return list.length >= 2 && list[list.length - 1]?.stopReason === "max_attempts"
					? body
					: null;
			},
			45_000,
		);
		const verifications = failedEvidence?.verifications ?? [];
		check(verifications.length === 2, "验证共 2 次（1 次返工）", `count=${verifications.length}`);
		check(
			verifications[0]?.attempt === 1 &&
				verifications[0]?.status === "failed" &&
				verifications[0]?.reworkScheduled === true,
			"attempt1 failed 且已排返工",
		);
		check(
			verifications[1]?.attempt === 2 &&
				verifications[1]?.trigger === "rework" &&
				verifications[1]?.status === "failed" &&
				verifications[1]?.stopReason === "max_attempts",
			"attempt2 rework failed 后 stop=max_attempts",
		);
		check(ticketStatus(ticketPhase, failTicketId) === "done", "失败检查后票终态仍 done");
		// 系统 notice（任务专线里出现「检查未通过」）
		const noticeOk = await waitUntil(
			"失败系统 notice",
			async () => {
				const detail = await api(ticketPhase, "GET", `/api/v1/tickets/${failTicketId}`);
				const messages = detail.body?.messages ?? [];
				return messages.some((m: any) => String(m.body ?? "").includes("检查未通过"))
					? true
					: null;
			},
			8_000,
			400,
		);
		check(Boolean(noticeOk), "派活方会话出现系统 notice（检查未通过）");
		check(!JSON.stringify(verifications).includes("SECRET"), "证据不含输出正文");
	} finally {
		await stopServer(ticketPhase);
	}

	// ── 3：目标检查（通过 / 失败耗尽）──
	const goalPhase = await startServer({
		GOAL_MODE: "true",
		COMPANIONS_ENABLED: "true",
		LLM_FAUX_REPLY: "干完了\n[[goal-done]]",
	});
	try {
		const project = await seedProject(goalPhase, "goal-demo");
		writeFileSync(join(project.dir, "package.json"), "{}", "utf8");
		const created = await api(goalPhase, "POST", "/api/v1/partners", { name: "目标检查执事" });
		const partnerId = created.body?.partner?.id as string;
		check(created.status === 201 && Boolean(partnerId), "建执事 201");
		await api(goalPhase, "PATCH", `/api/v1/partners/${partnerId}`, {
			currentGoal: "把可执行验收跑通",
		});
		const started = await api(goalPhase, "POST", `/api/v1/partners/${partnerId}/goal`, {
			action: "start",
			maxRounds: 5,
			project: project.id,
			checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
		});
		check(started.status === 200 && started.body?.goal?.checks?.length === 1, "目标 start 带 checks 并回显", `HTTP ${started.status}`);
		const doneGoal = await waitUntil(
			"目标检查通过 done",
			async () => {
				const detail = await api(goalPhase, "GET", `/api/v1/partners/${partnerId}`);
				const goal = detail.body?.goal;
				return goal?.status === "done" ? goal : null;
			},
			30_000,
		);
		check(doneGoal?.reason === "self_report", "检查通过仍 done/self_report");
		const goalEvidence = await evidenceOf(goalPhase, "goal", partnerId);
		check(goalEvidence?.verifications?.[0]?.status === "passed", "目标证据 passed");

		// 失败耗尽
		const created2 = await api(goalPhase, "POST", "/api/v1/partners", { name: "失败检查执事" });
		const partner2 = created2.body?.partner?.id as string;
		await api(goalPhase, "PATCH", `/api/v1/partners/${partner2}`, {
			currentGoal: "验证失败停点",
		});
		const started2 = await api(goalPhase, "POST", `/api/v1/partners/${partner2}/goal`, {
			action: "start",
			maxRounds: 5,
			project: project.id,
			checks: [{ kind: "assert", key: "missing", op: "path_exists", path: "missing.txt" }],
		});
		check(started2.status === 200, "失败目标 start 200");
		const failedGoal = await waitUntil(
			"目标检查耗尽 paused",
			async () => {
				const detail = await api(goalPhase, "GET", `/api/v1/partners/${partner2}`);
				const goal = detail.body?.goal;
				return goal?.status === "paused" && goal?.reason === "check_failed" ? goal : null;
			},
			35_000,
		);
		check(failedGoal?.status === "paused" && failedGoal?.reason === "check_failed", "耗尽后 paused/check_failed");
		const failedGoalEvidence = await evidenceOf(goalPhase, "goal", partner2);
		check(
			failedGoalEvidence?.verifications?.length === 2 &&
				failedGoalEvidence.verifications[1]?.stopReason === "max_attempts",
			"目标验证 2 次、stop=max_attempts",
			`count=${failedGoalEvidence?.verifications?.length}`,
		);
	} finally {
		await stopServer(goalPhase);
	}

	// ── 4：回滚（EXECUTION_CHECKS=false）+ TASK_CONTINUE_ENABLED=false ──
	const rollbackPhase = await startServer({ EXECUTION_CHECKS: "false" });
	let rollbackRoot = rollbackPhase.root;
	try {
		const project = await seedProject(rollbackPhase, "off-demo");
		writeFileSync(join(project.dir, "package.json"), "{}", "utf8");
		const template = await createTemplate(rollbackPhase, project.id, [
			{
				title: "被忽略的检查",
				checks: [{ kind: "assert", key: "missing", op: "path_exists", path: "missing.txt" }],
			},
		]);
		const applied = await applyTemplate(rollbackPhase, template, project.id);
		const ticketId = applied?.tickets?.[0]?.ticketId;
		check(await waitTicketTerminal(rollbackPhase, ticketId), "开关关：老流程照常完成", ticketStatus(rollbackPhase, ticketId));
		const endpoint = await api(
			rollbackPhase,
			"GET",
			`/api/v1/agent/execution-checks?subject=ticket&id=${encodeURIComponent(ticketId)}`,
		);
		check(
			endpoint.status === 404 && endpoint.body?.error === "execution_checks_disabled",
			"开关关：证据端点 404 execution_checks_disabled",
			`HTTP ${endpoint.status}`,
		);
	} finally {
		await stopServer(rollbackPhase, true);
	}
	try {
		const db = new DatabaseSync(join(rollbackRoot, "lifediary.sqlite"));
		const counts = ["execution_checks", "execution_verifications", "execution_check_results"].map(
			(table) => {
				try {
					const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number };
					return Number(row?.n ?? 0);
				} catch {
					return 0;
				}
			},
		);
		db.close();
		check(counts.every((n) => n === 0), "开关关：三张新表 0 行写入", counts.join("/"));
	} catch (error) {
		check(false, "开关关：读库核对失败", String(error).slice(0, 120));
	} finally {
		try {
			rmSync(rollbackRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {
			/* Windows 句柄延迟 */
		}
	}

	const noContinuePhase = await startServer({ TASK_CONTINUE_ENABLED: "false" });
	try {
		const project = await seedProject(noContinuePhase, "nocont-demo");
		const template = await createTemplate(noContinuePhase, project.id, [
			{
				title: "只落证据",
				checks: [{ kind: "assert", key: "missing", op: "path_exists", path: "missing.txt" }],
			},
		]);
		const applied = await applyTemplate(noContinuePhase, template, project.id);
		const ticketId = applied?.tickets?.[0]?.ticketId;
		const body = await waitUntil(
			"TASK_CONTINUE_ENABLED=false 只落失败证据",
			async () => {
				const ev = await evidenceOf(noContinuePhase, "ticket", ticketId);
				return ev?.verifications?.[0]?.stopReason === "continue_disabled" ? ev : null;
			},
			30_000,
		);
		check(body?.verifications?.length === 1, "只跑 1 次不返工", `count=${body?.verifications?.length}`);
		check(body?.verifications?.[0]?.stopReason === "continue_disabled", "stop_reason=continue_disabled");
		await sleep(1500);
		const again = await evidenceOf(noContinuePhase, "ticket", ticketId);
		check(again?.verifications?.length === 1, "等待后仍无返工");
	} finally {
		await stopServer(noContinuePhase);
	}

	// ── 5：重启（running → abandoned，不重放；父票汇总照常推进）──
	let restartReuse: { root: string; workRoot: string; workspace: string } | null = null;
	let restartParentId = "";
	let restartSlowTicketId = "";
	const first = await startServer({});
	try {
		restartReuse = { root: first.root, workRoot: first.workRoot, workspace: first.workspace };
		const project = await seedProject(first, "restart-demo");
		writeFileSync(join(project.dir, "package.json"), "{}", "utf8");
		writeFileSync(
			join(project.dir, "long.test.mjs"),
			'import { test } from "node:test";\ntest("long", async () => { await new Promise((r) => setTimeout(r, 8000)); });\n',
			"utf8",
		);
		const template = await createTemplate(first, project.id, [
			{
				title: "慢检查",
				checks: [{ kind: "cmd", key: "slow", argv: ["node", "--test"], timeoutMs: 15000 }],
			},
			{
				title: "快检查",
				checks: [{ kind: "assert", key: "pkg", op: "path_exists", path: "package.json" }],
			},
		]);
		const applied = await applyTemplate(first, template, project.id);
		const parentId = applied?.parentTicketId as string;
		const slowTicketId = applied?.tickets?.[0]?.ticketId as string;
		const fastTicketId = applied?.tickets?.[1]?.ticketId as string;
		restartParentId = parentId;
		restartSlowTicketId = slowTicketId;
		check(typeof parentId === "string" && typeof slowTicketId === "string", "父票 + 子票已建");
		const running = await waitUntil(
			"慢检查进入 running",
			async () => {
				const ev = await evidenceOf(first, "ticket", slowTicketId);
				return ev?.verifications?.[0]?.status === "running" ? ev : null;
			},
			30_000,
		);
		check(running?.verifications?.[0]?.status === "running", "验证 running 中");
		const fastEv = await waitUntil(
			"快检查通过",
			async () => {
				const ev = await evidenceOf(first, "ticket", fastTicketId);
				return ev?.verifications?.[0]?.status === "passed" ? ev : null;
			},
			30_000,
		);
		check(fastEv?.verifications?.[0]?.status === "passed", "兄弟子票检查已通过");
		const beforeEvents = await api(
			first,
			"GET",
			`/api/v1/agent/events?scope=ticket&id=${encodeURIComponent(parentId)}`,
		);
		check(
			!(beforeEvents.body?.events ?? []).some(
				(e: any) => e.kind === "state" && e.data?.phase === "summarized",
			),
			"重启前：子票未收口 → 父票未汇总",
		);
	} finally {
		// 故意保留 root：验证 running 时杀进程重启
		await stopServer(first, true);
	}
	try {
		const second = await startServer({}, restartReuse!);
		try {
			const slowTicket = await waitUntil(
				"清扫后 abandoned",
				async () => {
					const ev = await evidenceOf(second, "ticket", restartSlowTicketId);
					const v = ev?.verifications?.[0];
					return v?.status === "abandoned" && v?.stopReason === "restart"
						? { id: restartSlowTicketId, ev }
						: null;
				},
				20_000,
			);
			check(Boolean(slowTicket), "重启清扫：running → abandoned(stop=restart)");
			if (slowTicket) {
				const firstAttempt = (slowTicket as any).ev.verifications[0];
				check(firstAttempt?.results?.[0]?.status === "abandoned", "abandoned 证据可见（不静默当通过）");
				await sleep(1500);
				const again = await evidenceOf(second, "ticket", restartSlowTicketId);
				check(again?.verifications?.length === 1, "重启不自动重跑（仍 1 次验证）");
			}
			const summarized = await waitUntil(
				"清扫后父票汇总推进",
				async () => {
					const events = await api(
						second,
						"GET",
						`/api/v1/agent/events?scope=ticket&id=${encodeURIComponent(restartParentId)}`,
					);
					return (events.body?.events ?? []).some(
						(e: any) => e.kind === "state" && e.data?.phase === "summarized",
					)
						? true
						: null;
				},
				15_000,
			);
			check(Boolean(summarized), "清扫后父票汇总照常推进");
		} finally {
			await stopServer(second);
		}
	} finally {
		if (restartReuse) {
			try {
				rmSync(restartReuse.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
			} catch {
				/* Windows 句柄延迟 */
			}
		}
	}

	if (failures > 0) {
		console.log(`\n✗ execution-checks 探针失败 ${failures} 项`);
		process.exitCode = 1;
	} else {
		console.log("\n✓ execution-checks 全链路探针通过");
	}
}

await main();
