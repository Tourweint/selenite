/**
 * 阶段 2.6 任务模板全链路探针（2026-12-20）。
 *
 * 真起服务 + 真 HTTP + `LLM_PROVIDER=faux`（真实 durable / 建票链路 + 假模型）：
 *   阶段一（TASK_TEMPLATES 默认开）：
 *     · GET /api/v1/agent/policy → taskTemplates:true；
 *     · POST /api/v1/agent/task-templates 建 4 步模板（调研→方案→实现→验证，链式依赖）
 *       → 201，templateId / stepId 为 uuid v4；
 *     · GET /api/v1/agent/task-templates?project=<项目 id> 含该模板；
 *     · POST .../:id/apply → 200，1 只读父票 + 4 子票（parent/group/dependsOn 正确）；
 *     · GET /api/v1/agent/orchestration?group=<父票号> 能看到整棵树；
 *     · faux 工人真实跑完（等子票到终态，不花真模型钱）；
 *     · 同 applicationId 重复 apply → 票号相同、票数不变（真实回执簿幂等）；
 *   阶段二（TASK_TEMPLATES=false）：
 *     · policy taskTemplates:false；6 端点 404 task_templates_disabled。
 *
 * 用法：在 ts/apps/server 下 `tsx tests/probes/delegate/task-template.probe.ts`
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TOKEN = "task-template-probe-token";

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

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
	child: ChildProcess;
	base: string;
	logs: string[];
}

async function startServer(extraEnv: Record<string, string>): Promise<Phase> {
	const root = mkdtempSync(join(tmpdir(), "lifediary-task-template-probe-"));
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
			WORKER_RUNTIME: "host",
			DIRECT_TASK_POOL: "true",
			LIFEDIARY_DEFAULT_WORKSPACE: workspace,
			COMPANIONS_ENABLED: "false",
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
		process.stderr.write(`  [server!] ${line}`);
	});
	const base = `http://127.0.0.1:${port}`;
	const deadline = Date.now() + 30_000;
	for (;;) {
		try {
			const response = await fetch(`${base}/healthz`);
			if (response.ok) return { root, child, base, logs };
		} catch {
			/* 还没起来 */
		}
		if (Date.now() > deadline) {
			child.kill();
			throw new Error(`服务 30 秒没起来：\n${logs.join("").slice(-1200)}`);
		}
		await new Promise((done) => setTimeout(done, 250));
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

async function seedProject(phase: Phase): Promise<string> {
	const workspace = join(phase.root, "workspace");
	const ws = await api(phase, "POST", "/api/v1/workspaces", { rootPath: workspace });
	check(ws.status === 200, "建立临时工作区", `HTTP ${ws.status}`);
	const proposal = await api(phase, "POST", "/api/v1/projects", { name: "demo", path: "demo" });
	check(proposal.status === 202 && proposal.body?.proposal?.id, "提交项目 proposal", `HTTP ${proposal.status}`);
	const proposalId = proposal.body?.proposal?.id;
	const confirmed = await api(phase, "POST", `/api/v1/projects/${encodeURIComponent(proposalId)}/confirm`);
	check(confirmed.status === 200 && Boolean(confirmed.body?.project?.id), "确认项目（建目录并登记）", `HTTP ${confirmed.status}`);
	return String(confirmed.body?.project?.id || confirmed.body?.project?.name || "demo");
}

function readTicket(workRoot: string, ticketId: string): any {
	const file = join(workRoot, ticketId, "ticket.json");
	if (!existsSync(file)) return null;
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

function countTicketDirs(workRoot: string): number {
	if (!existsSync(workRoot)) return 0;
	let count = 0;
	for (const entry of readdirSync(workRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		if (existsSync(join(workRoot, entry.name, "ticket.json"))) count += 1;
	}
	return count;
}

const TERMINAL = new Set(["done", "needs_you", "idle", "failed", "aborted", "canceled"]);

async function waitForTickets(
	workRoot: string,
	ticketIds: string[],
	timeoutMs = 60_000,
): Promise<Record<string, any>> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const tickets: Record<string, any> = {};
		let allTerminal = true;
		for (const id of ticketIds) {
			const ticket = readTicket(workRoot, id);
			if (ticket) tickets[id] = ticket;
			if (!ticket || !TERMINAL.has(String(ticket.status))) allTerminal = false;
		}
		if (allTerminal) return tickets;
		if (Date.now() > deadline) return tickets;
		await new Promise((done) => setTimeout(done, 500));
	}
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function main(): Promise<void> {
	// ── 阶段一：开关开（默认）──
	const on = await startServer({});
	try {
		const policy = await api(on, "GET", "/api/v1/agent/policy");
		check(
			policy.status === 200 && policy.body?.taskTemplates === true,
			"policy 投影 taskTemplates:true",
			`status=${policy.status}`,
		);

		const projectId = await seedProject(on);
		const created = await api(on, "POST", "/api/v1/agent/task-templates", {
			name: "调研到验证四步",
			description: "调研→方案→实现→验证",
			project: projectId,
			steps: [
				{ ref: "a", title: "调研", instruction: "梳理需求与相关文件", doneWhen: "列出要点" },
				{ ref: "b", title: "方案", instruction: "产出实现方案", doneWhen: "方案明确", dependsOn: ["a"] },
				{ ref: "c", title: "实现", instruction: "按方案完成修改", doneWhen: "改动完成", writes: ["src/a.ts"], dependsOn: ["b"] },
				{ ref: "d", title: "验证", instruction: "运行相关验证", doneWhen: "验证通过", dependsOn: ["c"] },
			],
		});
		check(created.status === 201 && created.body?.ok === true, "创建 4 步模板 201", `HTTP ${created.status} ${created.text.slice(0, 160)}`);
		const template = created.body?.template;
		check(Boolean(template) && UUID_RE.test(String(template?.templateId)), "templateId 为 uuid v4", String(template?.templateId));
		check(Array.isArray(template?.steps) && template.steps.length === 4, "模板 4 步", `steps=${template?.steps?.length}`);
		check(
			template?.steps?.every((step: any) => UUID_RE.test(String(step.stepId))),
			"stepId 全为 uuid v4",
		);
		check(
			template?.steps?.[3]?.dependsOn?.[0] === template?.steps?.[2]?.stepId,
			"依赖映射为前一步 stepId",
		);

		const listed = await api(
			on,
			"GET",
			`/api/v1/agent/task-templates?project=${encodeURIComponent(projectId)}`,
		);
		check(
			listed.status === 200 &&
				Array.isArray(listed.body?.templates) &&
				listed.body.templates.some((item: any) => item.templateId === template.templateId),
			"项目过滤列表含该模板",
			`HTTP ${listed.status}`,
		);

		const applicationId = "aaaaaaaa-0000-4000-8000-000000000001";
		const applied = await api(
			on,
			"POST",
			`/api/v1/agent/task-templates/${template.templateId}/apply`,
			{ applicationId, project: projectId },
		);
		check(applied.status === 200 && applied.body?.ok === true, "套用模板 200", `HTTP ${applied.status} ${applied.text.slice(0, 200)}`);
		const parentTicketId = String(applied.body?.parentTicketId ?? "");
		const tickets = Array.isArray(applied.body?.tickets) ? applied.body.tickets : [];
		check(parentTicketId.length > 0, "返回父票号", parentTicketId);
		check(tickets.length === 4, "返回 4 张子票", `tickets=${tickets.length}`);
		check(
			tickets.every((item: any) => item.parentTicketId === parentTicketId),
			"子票 parentTicketId = 父票号",
		);
		check(
			tickets[0]?.dependsOn?.length === 0 &&
				tickets[1]?.dependsOn?.[0] === tickets[0]?.ticketId &&
				tickets[2]?.dependsOn?.[0] === tickets[1]?.ticketId &&
				tickets[3]?.dependsOn?.[0] === tickets[2]?.ticketId,
			"子票 dependsOn 链式指向前一张票",
		);

		const workRoot = join(on.root, "runs");
		const parentTicket = readTicket(workRoot, parentTicketId);
		check(Boolean(parentTicket), "父票 ticket.json 已落盘（非空转）");
		const parentPermission =
			parentTicket?.options?.employeeProfile?.permission ??
			parentTicket?.options?.worker?.permission;
		check(parentPermission === "read", "父票只读（permission=read）", String(parentPermission));
		const childA = readTicket(workRoot, tickets[0]?.ticketId);
		const childB = readTicket(workRoot, tickets[1]?.ticketId);
		check(
			childA?.parentTicketId === parentTicketId && childA?.groupId === parentTicketId,
			"子票 a parentTicketId/groupId = 父票号",
		);
		check(
			Array.isArray(childB?.dependsOn) && childB.dependsOn[0] === tickets[0]?.ticketId,
			"子票 b dependsOn = a 的票号",
		);

		const orch = await api(
			on,
			"GET",
			`/api/v1/agent/orchestration?group=${encodeURIComponent(parentTicketId)}`,
		);
		const nodeIds = new Set((orch.body?.nodes || []).map((node: any) => node.ticketId));
		check(
			orch.status === 200 &&
				nodeIds.has(parentTicketId) &&
				tickets.every((item: any) => nodeIds.has(item.ticketId)),
			"观察接口能看到父票 + 4 子票",
			`nodes=${orch.body?.nodes?.length}`,
		);

		// faux 工人真实跑完（证明不是只落票面不跑链路）
		const allIds = [parentTicketId, ...tickets.map((item: any) => item.ticketId)];
		const settled = await waitForTickets(workRoot, allIds, 60_000);
		const childStatuses = tickets.map((item: any) => String(settled[item.ticketId]?.status ?? "missing"));
		check(
			childStatuses.every((status: string) => status === "done"),
			"faux 工人真实跑完 4 张子票（status=done）",
			childStatuses.join(","),
		);

		const ticketCountBefore = countTicketDirs(workRoot);
		const duplicate = await api(
			on,
			"POST",
			`/api/v1/agent/task-templates/${template.templateId}/apply`,
			{ applicationId, project: projectId },
		);
		check(duplicate.status === 200 && duplicate.body?.ok === true, "同 applicationId 重复 apply 200", `HTTP ${duplicate.status}`);
		check(
			duplicate.body?.parentTicketId === parentTicketId &&
				JSON.stringify(duplicate.body?.tickets) === JSON.stringify(tickets),
			"重复 apply 返回同一批票号",
		);
		check(
			countTicketDirs(workRoot) === ticketCountBefore,
			"重复 apply 不新增票",
			`${ticketCountBefore} -> ${countTicketDirs(workRoot)}`,
		);
	} finally {
		await stopServer(on);
	}

	// ── 阶段二：关开关 ──
	const off = await startServer({ TASK_TEMPLATES: "false" });
	try {
		const policy = await api(off, "GET", "/api/v1/agent/policy");
		check(policy.status === 200 && policy.body?.taskTemplates === false, "开关关：policy taskTemplates:false");
		const fakeId = "00000000-0000-4000-8000-000000000001";
		const cases: Array<{ method: string; path: string; body?: unknown }> = [
			{ method: "GET", path: "/api/v1/agent/task-templates" },
			{ method: "POST", path: "/api/v1/agent/task-templates", body: { name: "x", steps: [] } },
			{ method: "GET", path: `/api/v1/agent/task-templates/${fakeId}` },
			{ method: "PUT", path: `/api/v1/agent/task-templates/${fakeId}`, body: { name: "x", steps: [] } },
			{ method: "DELETE", path: `/api/v1/agent/task-templates/${fakeId}` },
			{ method: "POST", path: `/api/v1/agent/task-templates/${fakeId}/apply`, body: { applicationId: "00000000-0000-4000-8000-000000000002" } },
		];
		for (const entry of cases) {
			const response = await api(off, entry.method, entry.path, entry.body);
			check(
				response.status === 404 && response.body?.error === "task_templates_disabled",
				`开关关：${entry.method} ${entry.path} 404`,
				`HTTP ${response.status}`,
			);
		}
	} finally {
		await stopServer(off);
	}

	if (failures > 0) {
		console.log(`\n✗ task-template 探针失败 ${failures} 项`);
		process.exitCode = 1;
	} else {
		console.log("\n✓ task-template 全链路探针通过");
	}
}

await main();
