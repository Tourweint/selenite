/**
 * 阶段 2.3 可选验收人全链路探针（2026-12-20）。
 *
 * 真起服务 + 真 HTTP + `LLM_PROVIDER=faux`（真实 durable / 建票 / 编排汇总链路 + 假模型）：
 *   阶段一（ACCEPTANCE_INSPECTOR_ENABLED=true）：
 *     · GET /api/v1/agent/policy → acceptanceInspector:true；
 *     · 套用 2 步任务模板建 1 父 + 2 子，faux 工人跑完子票、父汇总轮完成；
 *     · 自动检查随后落盘：轮询详情直到出现 acceptanceCheck（report 含 faux 文本）；
 *       父票目录存在 acceptance-check.json；事件有 acceptance_checked 且 data 无正文；
 *       父票 / 子票状态未变；
 *     · 手动 POST /api/v1/tickets/:id/acceptance-check → 200 existing:true（不再调模型 / 不新增事件）；
 *     · 父票专线消息（GET /api/v1/agent/chat/task-<id>/messages）可见结果通知。
 *   阶段二（同目录重启，ACCEPTANCE_INSPECTOR_ENABLED=false）：
 *     · policy acceptanceInspector:false；旧父票详情无 acceptanceCheck；旧报告仍在磁盘；
 *       POST 404 acceptance_inspector_disabled；
 *     · 新建一组父子票跑到父汇总完成 → 不生成新 acceptance-check.json、无 acceptance_checked 事件。
 *
 * 用法：`pnpm --filter @lifediary/server acceptance-check`
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TOKEN = "acceptance-check-probe-token";
const TERMINAL = new Set(["done", "needs_you", "idle", "failed", "aborted", "canceled"]);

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

async function startServerOn(root: string, extraEnv: Record<string, string>): Promise<Phase> {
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
			// 默认落仓库 `.data/` 的存储 / 旁路目录全部钉到临时目录（对照 tests/test-env.ts
			// 与 question-vs-message.probe.ts）；否则会写工作树 `.data/` 且并行互相踩库。
			COMPACTION_ARCHIVE_DB_PATH: join(root, "compaction-archive.sqlite"),
			AGENT_SKILL_USAGE_PATH: join(root, "skill-usage.json"),
			AGENT_SKILLS_ADVICE_PATH: join(root, "skills-advice.json"),
			AGENT_SKILLS_STATE_PATH: join(root, "skills-state.json"),
			AGENT_SKILLS_DIRS_PATH: join(root, "skills-dirs.json"),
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

async function stopServer(phase: Phase, removeRoot = true): Promise<void> {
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
	if (!removeRoot) return;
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
	check(proposal.status === 202 && Boolean(proposal.body?.proposal?.id), "提交项目 proposal", `HTTP ${proposal.status}`);
	const confirmed = await api(
		phase,
		"POST",
		`/api/v1/projects/${encodeURIComponent(String(proposal.body?.proposal?.id || ""))}/confirm`,
	);
	check(confirmed.status === 200 && Boolean(confirmed.body?.project?.id), "确认项目", `HTTP ${confirmed.status}`);
	return String(confirmed.body?.project?.id || "");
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

async function applyTemplate(
	phase: Phase,
	projectId: string,
	applicationId: string,
	name: string,
): Promise<{ parentTicketId: string; tickets: any[] }> {
	const created = await api(phase, "POST", "/api/v1/agent/task-templates", {
		name,
		description: "验收检查探针模板",
		project: projectId,
		steps: [
			{ ref: "a", title: "第一步", instruction: "梳理需求", doneWhen: "列出要点" },
			{ ref: "b", title: "第二步", instruction: "完成修改", doneWhen: "改动完成", dependsOn: ["a"] },
		],
	});
	check(created.status === 201 && created.body?.ok === true, `创建模板（${name}）201`, `HTTP ${created.status}`);
	const apply = await api(
		phase,
		"POST",
		`/api/v1/agent/task-templates/${String(created.body?.template?.templateId || "")}/apply`,
		{ applicationId, project: projectId },
	);
	check(apply.status === 200 && apply.body?.ok === true, `套用模板建父子票（${name}）200`, `HTTP ${apply.status}`);
	return {
		parentTicketId: String(apply.body?.parentTicketId || ""),
		tickets: Array.isArray(apply.body?.tickets) ? apply.body.tickets : [],
	};
}

async function pollDetailAcceptance(
	phase: Phase,
	parentTicketId: string,
	timeoutMs = 60_000,
): Promise<{ detail: any; acceptanceCheck: any }> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const detail = await api(phase, "GET", `/api/v1/tickets/${encodeURIComponent(parentTicketId)}`);
		if (detail.status === 200 && detail.body?.acceptanceCheck) {
			return { detail: detail.body, acceptanceCheck: detail.body.acceptanceCheck };
		}
		if (Date.now() > deadline) return { detail: detail.body, acceptanceCheck: null };
		await new Promise((done) => setTimeout(done, 500));
	}
}

async function pollEvents(
	phase: Phase,
	parentTicketId: string,
): Promise<any[]> {
	const response = await api(
		phase,
		"GET",
		`/api/v1/agent/events?scope=ticket&id=${encodeURIComponent(parentTicketId)}&limit=1000`,
	);
	return Array.isArray(response.body?.events) ? response.body.events : [];
}

async function waitForEvent(
	phase: Phase,
	parentTicketId: string,
	phaseName: string,
	timeoutMs = 60_000,
): Promise<any | null> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const events = await pollEvents(phase, parentTicketId);
		const matched = events.find((event) => event?.data?.phase === phaseName);
		if (matched) return matched;
		if (Date.now() > deadline) return null;
		await new Promise((done) => setTimeout(done, 500));
	}
}

async function waitForChatNotice(
	phase: Phase,
	parentTicketId: string,
	needle: string,
	timeoutMs = 10_000,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const response = await api(
			phase,
			"GET",
			`/api/v1/agent/chat/${encodeURIComponent(`task-${parentTicketId}`)}/messages?limit=200`,
		);
		const text = JSON.stringify(response.body?.messages ?? []);
		if (response.status === 200 && text.includes(needle)) return true;
		if (Date.now() > deadline) return false;
		await new Promise((done) => setTimeout(done, 500));
	}
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "lifediary-acceptance-probe-"));
	const workRoot = join(root, "runs");
	let projectId = "";
	const on = await startServerOn(root, { ACCEPTANCE_INSPECTOR_ENABLED: "true" });
	try {
		const policy = await api(on, "GET", "/api/v1/agent/policy");
		check(
			policy.status === 200 && policy.body?.acceptanceInspector === true,
			"policy 投影 acceptanceInspector:true",
			`status=${policy.status}`,
		);

		projectId = await seedProject(on);
		const applied = await applyTemplate(
			on,
			projectId,
			"aaaaaaaa-0000-4000-8000-000000000001",
			"验收检查探针一",
		);
		const parentTicketId = applied.parentTicketId;
		const childIds = applied.tickets.map((item: any) => String(item.ticketId));
		check(Boolean(parentTicketId) && childIds.length === 2, "建出 1 父 + 2 子", `parent=${parentTicketId} children=${childIds.length}`);

		const settled = await waitForTickets(workRoot, childIds, 60_000);
		check(
			childIds.every((id) => String(settled[id]?.status) === "done"),
			"faux 工人真实跑完 2 张子票（status=done）",
			childIds.map((id) => String(settled[id]?.status ?? "missing")).join(","),
		);

		const { acceptanceCheck } = await pollDetailAcceptance(on, parentTicketId, 60_000);
		check(Boolean(acceptanceCheck), "自动检查落盘后详情出现 acceptanceCheck");
		if (acceptanceCheck) {
			check(
				String(acceptanceCheck.report || "").includes("链路已通"),
				"报告为 faux 纯文本参考报告（不含正文日志）",
				`chars=${String(acceptanceCheck.report || "").length}`,
			);
			check(acceptanceCheck.trigger === "auto", "自动触发 trigger=auto");
			check(
				typeof acceptanceCheck.toolsUsed === "number" &&
					typeof acceptanceCheck.durationMs === "number" &&
					typeof acceptanceCheck.truncated === "boolean",
				"acceptanceCheck 字段形状正确",
			);
		}
		const reportFile = join(workRoot, parentTicketId, "acceptance-check.json");
		check(existsSync(reportFile), "父票目录存在 acceptance-check.json");
		if (existsSync(reportFile)) {
			const saved = JSON.parse(readFileSync(reportFile, "utf8"));
			check(
				saved.version === 1 && saved.parentTicketId === parentTicketId && String(saved.report || "").includes("链路已通"),
				"报告文件 version/parentTicketId/report 正确",
			);
		}

		const eventsBeforeManual = await pollEvents(on, parentTicketId);
		const checkedEvent = eventsBeforeManual.find((event) => event?.data?.phase === "acceptance_checked");
		check(Boolean(checkedEvent), "事件回放有 phase=acceptance_checked");
		if (checkedEvent) {
			const serialized = JSON.stringify(checkedEvent.data);
			check(
				!serialized.includes("链路已通") && !serialized.includes("结论（参考）"),
				"事件 data 无报告正文",
			);
			const keys = Object.keys(checkedEvent.data ?? {}).sort();
			check(
				keys.every((key) => ["phase", "trigger", "toolsUsed", "durationMs", "chars", "truncated"].includes(key)),
				"事件 data 只有枚举/数字/布尔",
				keys.join(","),
			);
		}

		const statusBeforeManual = {
			parent: String(readTicket(workRoot, parentTicketId)?.status ?? ""),
			children: childIds.map((id) => String(readTicket(workRoot, id)?.status ?? "")),
		};
		check(
			statusBeforeManual.parent === "done" && statusBeforeManual.children.every((s) => s === "done"),
			"检查后父/子票终态不变（done）",
			`parent=${statusBeforeManual.parent} children=${statusBeforeManual.children.join(",")}`,
		);

		const manual = await api(
			on,
			"POST",
			`/api/v1/tickets/${encodeURIComponent(parentTicketId)}/acceptance-check`,
		);
		check(
			manual.status === 200 && manual.body?.ok === true && manual.body?.existing === true,
			"手动 POST 返回 200 existing:true（不再调模型）",
			`HTTP ${manual.status}`,
		);
		check(
			manual.body?.acceptanceCheck?.report === acceptanceCheck?.report,
			"手动返回的报告与已落盘一致",
		);
		const eventsAfterManual = await pollEvents(on, parentTicketId);
		const checkedAfter = eventsAfterManual.filter((event) => event?.data?.phase === "acceptance_checked");
		check(
			checkedAfter.length === eventsBeforeManual.filter((event) => event?.data?.phase === "acceptance_checked").length,
			"已有报告再手动调用不新增 acceptance_checked 事件",
		);
		const statusAfterManual = {
			parent: String(readTicket(workRoot, parentTicketId)?.status ?? ""),
			children: childIds.map((id) => String(readTicket(workRoot, id)?.status ?? "")),
		};
		check(
			JSON.stringify(statusAfterManual) === JSON.stringify(statusBeforeManual),
			"手动调用不改父/子票状态",
		);

		const noticeVisible = await waitForChatNotice(on, parentTicketId, "不改变任务结果");
		check(noticeVisible, "父票专线消息可见结果通知");
	} finally {
		await stopServer(on, false);
	}

	// ── 阶段二：同一目录重启，开关关 ──
	const off = await startServerOn(root, { ACCEPTANCE_INSPECTOR_ENABLED: "false" });
	try {
		const policy = await api(off, "GET", "/api/v1/agent/policy");
		check(
			policy.status === 200 && policy.body?.acceptanceInspector === false,
			"开关关：policy acceptanceInspector:false",
		);

		// 旧报告仍在磁盘但接口不可见：找出阶段一带 acceptance-check.json 的父票目录
		const savedReportDir = readdirSyncSafe(workRoot).find((name) =>
			existsSync(join(workRoot, name, "acceptance-check.json")),
		);
		check(Boolean(savedReportDir), "开关关：旧 acceptance-check.json 仍在磁盘", String(savedReportDir || ""));
		if (savedReportDir) {
			const oldDetail = await api(off, "GET", `/api/v1/tickets/${encodeURIComponent(savedReportDir)}`);
			check(
				oldDetail.status === 200 && !("acceptanceCheck" in (oldDetail.body || {})),
				"开关关：旧票详情不返回 acceptanceCheck",
				`HTTP ${oldDetail.status}`,
			);
			const oldPost = await api(
				off,
				"POST",
				`/api/v1/tickets/${encodeURIComponent(savedReportDir)}/acceptance-check`,
			);
			check(
				oldPost.status === 404 && oldPost.body?.error === "acceptance_inspector_disabled",
				"开关关：POST 返回 404 acceptance_inspector_disabled",
				`HTTP ${oldPost.status}`,
			);
		}

		// 新一组父子票跑到汇总完成：不生成报告 / 无 acceptance_checked 事件
		const appliedOff = await applyTemplate(
			off,
			projectId,
			"aaaaaaaa-0000-4000-8000-000000000002",
			"验收检查探针二",
		);
		const parentOff = appliedOff.parentTicketId;
		const childOff = appliedOff.tickets.map((item: any) => String(item.ticketId));
		check(Boolean(parentOff) && childOff.length === 2, "开关关：新建 1 父 + 2 子");
		await waitForTickets(workRoot, childOff, 60_000);
		const summarized = await waitForEvent(off, parentOff, "summarized", 60_000);
		check(Boolean(summarized), "开关关：父票仍正常汇总（summarized 事件）");
		// 多等一会，确认自动检查确实没被触发
		await new Promise((done) => setTimeout(done, 1500));
		check(
			!existsSync(join(workRoot, parentOff, "acceptance-check.json")),
			"开关关：不生成 acceptance-check.json",
		);
		const offEvents = await pollEvents(off, parentOff);
		check(
			!offEvents.some((event) => event?.data?.phase === "acceptance_checked"),
			"开关关：无 acceptance_checked 事件",
		);
	} finally {
		await stopServer(off, true);
	}

	if (failures > 0) {
		console.log(`\n✗ acceptance-check 探针失败 ${failures} 项`);
		process.exitCode = 1;
	} else {
		console.log("\n✓ acceptance-check 全链路探针通过");
	}
}

function readdirSyncSafe(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

await main();
