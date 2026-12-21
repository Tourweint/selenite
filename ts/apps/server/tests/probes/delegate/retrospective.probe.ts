/**
 * 阶段 4.3 复盘与改进全链路探针（2026-12-20）。
 *
 * 真起服务 + 真 HTTP + 临时目录 + `LLM_PROVIDER=faux`：
 *   阶段一（RETROSPECTIVE_ENABLED 默认开）：
 *     · policy → retrospective:true；
 *     · 建 2 步模板并 apply → faux 工人跑完 → 父票汇总成功 → 自动出现复盘卡
 *       （triggerKind=parent_summary_end, status=ready）；
 *     · 未确认前记忆 / 技能目录 / 模板均无新增；
 *     · 确认 task_template → source=retrospective；再用返回的 templateId 调 2.6 apply
 *       建出票树（证明「下次直接套」链路）；
 *     · 确认 skill → 写入可写目录、默认未启用；重复确认幂等；
 *     · 确认 memory_preference → 记忆库出现 source=retrospective 的 preference；
 *     · 手动触发第二张卡 → 确认 skill enable:true → 技能启用位打开。
 *   阶段二（RETROSPECTIVE_ENABLED=false）：
 *     · policy retrospective:false；7 端点 404 retrospective_disabled；
 *     · 父票汇总照常成功；新表无复盘行。
 *
 * 用法：在 ts/apps/server 下 `tsx tests/probes/delegate/retrospective.probe.ts`
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SERVER_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TOKEN = "retrospective-probe-token";
const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const UUID_3 = "33333333-3333-4333-8333-333333333333";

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
	const root = mkdtempSync(join(tmpdir(), "lifediary-retro-probe-"));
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
			MEMORY_ENABLED: "true",
			MEMORY_EXTRACT: "rule",
			MEMORY_PROMOTION_ENABLED: "true",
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
			WORKER_RUNTIME: "host",
			DIRECT_TASK_POOL: "true",
			LIFEDIARY_DEFAULT_WORKSPACE: workspace,
			AGENT_SKILLS_DIR: join(root, "skills"),
			AGENT_SKILLS_STATE_PATH: join(root, "skills-state.json"),
			AGENT_SKILLS_DIRS_PATH: join(root, "skills-dirs.json"),
			COMPANIONS_ENABLED: "false",
			RELAY_ENABLED: "false",
			DEVICE_MATRIX_ENABLED: "false",
			COMPANION_HOME_ENABLED: "false",
			MODEL_PROBE_LEVELS: "false",
			DELEGATION_RECOVER_REPORT: "false",
			EVENT_LOG: "1",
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
	const confirmed = await api(phase, "POST", `/api/v1/projects/${encodeURIComponent(proposal.body.proposal.id)}/confirm`);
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

const TERMINAL = new Set(["done", "needs_you", "idle", "failed", "aborted", "canceled"]);

async function waitForTickets(
	workRoot: string,
	ticketIds: string[],
	timeoutMs = 90_000,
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

async function waitForLog(phase: Phase, text: string, timeoutMs = 90_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (phase.logs.join("").includes(text)) return true;
		if (Date.now() > deadline) return false;
		await new Promise((done) => setTimeout(done, 250));
	}
}

async function waitForRetrospective(
	phase: Phase,
	predicate: (item: any) => boolean,
	timeoutMs = 90_000,
): Promise<any | null> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const listed = await api(phase, "GET", "/api/v1/agent/retrospectives?includeDismissed=1");
		if (listed.status === 200 && Array.isArray(listed.body?.retrospectives)) {
			const hit = listed.body.retrospectives.find((item: any) => predicate(item));
			if (hit && hit.status === "ready") return hit;
		}
		if (Date.now() > deadline) return null;
		await new Promise((done) => setTimeout(done, 750));
	}
}

function countRetroRows(dbPath: string): number {
	if (!existsSync(dbPath)) return 0;
	const db = new DatabaseSync(dbPath);
	try {
		const table = db
			.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='retrospectives'")
			.get() as { name?: string } | undefined;
		if (!table?.name) return 0;
		const row = db.prepare("SELECT COUNT(*) AS n FROM retrospectives").get() as { n?: number } | undefined;
		return Number(row?.n ?? 0);
	} finally {
		db.close();
	}
}

async function main(): Promise<void> {
	// ── 阶段一：开关开（默认）──
	const on = await startServer({});
	try {
		const policy = await api(on, "GET", "/api/v1/agent/policy");
		check(
			policy.status === 200 && policy.body?.retrospective === true,
			"policy 投影 retrospective:true",
			`status=${policy.status}`,
		);
		const projectId = await seedProject(on);
		const templateCreate = await api(on, "POST", "/api/v1/agent/task-templates", {
			name: "复盘探针两步",
			project: projectId,
			steps: [
				{ ref: "a", title: "调研", instruction: "梳理需求与相关文件", doneWhen: "列出要点" },
				{ ref: "b", title: "实现", instruction: "按方案完成修改", doneWhen: "改动完成", dependsOn: ["a"] },
			],
		});
		check(templateCreate.status === 201 && templateCreate.body?.template?.templateId, "创建 2 步模板 201");
		const template = templateCreate.body.template;
		const applied = await api(
			on,
			"POST",
			`/api/v1/agent/task-templates/${template.templateId}/apply`,
			{ applicationId: UUID_1, project: projectId },
		);
		check(applied.status === 200 && applied.body?.ok === true, "apply 模板 200", `HTTP ${applied.status}`);
		const parentId = String(applied.body?.parentTicketId ?? "");
		const tickets = Array.isArray(applied.body?.tickets) ? applied.body.tickets : [];
		check(parentId.length > 0 && tickets.length === 2, "生成父票 + 2 子票", `${parentId} / ${tickets.length}`);
		const workRoot = join(on.root, "runs");
		const settled = await waitForTickets(workRoot, tickets.map((item: any) => item.ticketId));
		check(
			tickets.every((item: any) => String(settled[item.ticketId]?.status) === "done"),
			"faux 工人跑完 2 张子票",
			tickets.map((item: any) => settled[item.ticketId]?.status).join(","),
		);
		const summaryDone = await waitForLog(on, `父票汇总轮完成 ticket=${parentId.slice(0, 12)}`);
		check(summaryDone, "父票汇总轮成功完成（旁路触发复盘）");

		const retro = await waitForRetrospective(
			on,
			(item) => item.subjectId === parentId && item.triggerKind === "parent_summary_end",
		);
		check(Boolean(retro), "父票汇总成功后出现复盘卡（parent_summary_end / ready）");
		if (!retro) throw new Error("没有等到复盘卡");
		const suggestions: any[] = Array.isArray(retro.suggestions) ? retro.suggestions : [];
		check(
			suggestions.some((s) => s.kind === "memory_preference") &&
				suggestions.some((s) => s.kind === "skill") &&
				suggestions.some((s) => s.kind === "task_template"),
			"faux 复盘含 3 类建议（偏好/技能/模板，不造 contract）",
			suggestions.map((s) => s.kind).join(","),
		);

		// 未确认前：记忆 / 技能目录 / 模板均无新增。
		const memoryBefore = await api(on, "GET", "/api/v1/agent/memory?scope=global&limit=100");
		check(
			memoryBefore.status === 200 &&
				!(memoryBefore.body?.items || []).some((item: any) => item.source === "retrospective"),
			"未确认前记忆库无 retrospective 偏好",
		);
		const templatesBefore = await api(
			on,
			"GET",
			`/api/v1/agent/task-templates?project=${encodeURIComponent(projectId)}`,
		);
		check(
			!(templatesBefore.body?.templates || []).some((item: any) => item.source === "retrospective"),
			"未确认前模板库无 retrospective 模板",
		);
		const skillsBefore = await api(on, "GET", "/api/v1/agent/skills");
		check(
			!(skillsBefore.body?.items || []).some((item: any) => String(item.name).startsWith("faux-retro-")),
			"未确认前技能列表无 faux-retro 技能",
		);

		const templateSug = suggestions.find((s) => s.kind === "task_template");
		const skillSug = suggestions.find((s) => s.kind === "skill");
		const prefSug = suggestions.find((s) => s.kind === "memory_preference");

		// 确认模板 → 可读 + 2.6 apply 建票树。
		const confirmTemplate = await api(
			on,
			"POST",
			`/api/v1/agent/retrospectives/${retro.retrospectiveId}/suggestions/${templateSug.suggestionId}/confirm`,
			{},
		);
		check(
			confirmTemplate.status === 200 &&
				confirmTemplate.body?.result?.type === "task_template" &&
				Boolean(confirmTemplate.body.result.templateId),
			"确认任务模板建议 200",
			`HTTP ${confirmTemplate.status} ${confirmTemplate.text.slice(0, 120)}`,
		);
		const templateId = String(confirmTemplate.body?.result?.templateId ?? "");
		const templatesAfter = await api(
			on,
			"GET",
			`/api/v1/agent/task-templates?project=${encodeURIComponent(projectId)}`,
		);
		const newTemplate = (templatesAfter.body?.templates || []).find(
			(item: any) => item.templateId === templateId,
		);
		check(
			Boolean(newTemplate) && newTemplate.source === "retrospective",
			"确认后模板出现在列表且 source=retrospective",
		);
		const confirmTemplateAgain = await api(
			on,
			"POST",
			`/api/v1/agent/retrospectives/${retro.retrospectiveId}/suggestions/${templateSug.suggestionId}/confirm`,
			{},
		);
		check(
			confirmTemplateAgain.status === 200 &&
				confirmTemplateAgain.body?.result?.templateId === templateId,
			"重复确认模板建议幂等返回同一 templateId",
		);
		const applyFromRetro = await api(
			on,
			"POST",
			`/api/v1/agent/task-templates/${templateId}/apply`,
			{ applicationId: UUID_2, project: projectId },
		);
		check(
			applyFromRetro.status === 200 &&
				Boolean(applyFromRetro.body?.parentTicketId) &&
				Array.isArray(applyFromRetro.body?.tickets) &&
				applyFromRetro.body.tickets.length >= 1,
			"复盘确认的模板可直接 2.6 apply 建票树",
			`HTTP ${applyFromRetro.status} tickets=${applyFromRetro.body?.tickets?.length}`,
		);

		// 确认技能（默认不启用）+ 重复确认幂等。
		const confirmSkill = await api(
			on,
			"POST",
			`/api/v1/agent/retrospectives/${retro.retrospectiveId}/suggestions/${skillSug.suggestionId}/confirm`,
			{},
		);
		check(
			confirmSkill.status === 200 && confirmSkill.body?.result?.type === "skill",
			"确认技能建议 200",
			`HTTP ${confirmSkill.status} ${confirmSkill.text.slice(0, 120)}`,
		);
		const skillName = String(confirmSkill.body?.result?.name ?? "");
		const skillFile = join(on.root, "skills", `${skillName}.md`);
		check(existsSync(skillFile), "技能文件写入可写目录", skillName);
		const skillsAfter = await api(on, "GET", "/api/v1/agent/skills");
		const skillRow = (skillsAfter.body?.items || []).find((item: any) => item.name === skillName);
		check(Boolean(skillRow) && skillRow.enabled === false, "新技能默认未启用", `enabled=${skillRow?.enabled}`);
		const confirmSkillAgain = await api(
			on,
			"POST",
			`/api/v1/agent/retrospectives/${retro.retrospectiveId}/suggestions/${skillSug.suggestionId}/confirm`,
			{},
		);
		check(
			confirmSkillAgain.status === 200 && confirmSkillAgain.body?.result?.name === skillName,
			"重复确认技能建议幂等",
		);

		// 确认偏好 → source=retrospective 的 preference。
		const confirmPref = await api(
			on,
			"POST",
			`/api/v1/agent/retrospectives/${retro.retrospectiveId}/suggestions/${prefSug.suggestionId}/confirm`,
			{},
		);
		check(
			confirmPref.status === 200 && confirmPref.body?.result?.type === "memory",
			"确认偏好建议 200",
			`HTTP ${confirmPref.status} ${confirmPref.text.slice(0, 120)}`,
		);
		const prefId = String(confirmPref.body?.result?.recordId ?? "");
		const memoryAfter = await api(on, "GET", "/api/v1/agent/memory?scope=global&kind=preference&limit=100");
		const prefRow = (memoryAfter.body?.items || []).find((item: any) => item.id === prefId);
		check(
			Boolean(prefRow) && prefRow.kind === "preference" && prefRow.source === "retrospective",
			"记忆库出现 source=retrospective 的 preference",
			`kind=${prefRow?.kind} source=${prefRow?.source}`,
		);
		const confirmPrefAgain = await api(
			on,
			"POST",
			`/api/v1/agent/retrospectives/${retro.retrospectiveId}/suggestions/${prefSug.suggestionId}/confirm`,
			{},
		);
		check(
			confirmPrefAgain.status === 200 &&
				confirmPrefAgain.body?.result?.recordId === prefId,
			"重复确认偏好建议幂等",
		);

		// 手动触发第二张卡（不同父票）→ 确认 skill enable:true 才启用。
		const parent2 = String(applyFromRetro.body?.parentTicketId ?? "");
		const manual = await api(on, "POST", "/api/v1/agent/retrospectives", {
			subjectType: "ticket_group",
			subjectId: parent2,
			project: projectId,
			requestId: UUID_3,
		});
		check(
			manual.status === 201 && manual.body?.retrospective?.triggerKind === "manual",
			"手动触发第二张复盘卡 201",
			`HTTP ${manual.status}`,
		);
		const manualSkillSug = (manual.body?.retrospective?.suggestions || []).find(
			(s: any) => s.kind === "skill",
		);
		const enableConfirm = await api(
			on,
			"POST",
			`/api/v1/agent/retrospectives/${manual.body.retrospective.retrospectiveId}/suggestions/${manualSkillSug.suggestionId}/confirm`,
			{ enable: true },
		);
		const enabledName = String(enableConfirm.body?.result?.name ?? "");
		const skillsEnabled = await api(on, "GET", "/api/v1/agent/skills");
		const enabledRow = (skillsEnabled.body?.items || []).find((item: any) => item.name === enabledName);
		check(
			enableConfirm.status === 200 && enabledRow?.enabled === true,
			"显式 enable:true 才写入技能启停位",
			`name=${enabledName} enabled=${enabledRow?.enabled}`,
		);
		check(enabledName !== skillName, "不同来源建议生成不同技能名（不覆盖）");
	} finally {
		await stopServer(on);
	}

	// ── 阶段二：关开关 ──
	const off = await startServer({ RETROSPECTIVE_ENABLED: "false" });
	try {
		const policy = await api(off, "GET", "/api/v1/agent/policy");
		check(policy.status === 200 && policy.body?.retrospective === false, "开关关：policy retrospective:false");
		const cases: Array<{ method: string; path: string; body?: unknown }> = [
			{ method: "GET", path: "/api/v1/agent/retrospectives" },
			{ method: "GET", path: `/api/v1/agent/retrospectives/${UUID_1}` },
			{ method: "POST", path: "/api/v1/agent/retrospectives", body: { subjectType: "ticket_group", subjectId: "x" } },
			{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_1}/suggestions/${UUID_2}/confirm`, body: {} },
			{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_1}/suggestions/${UUID_2}/reject` },
			{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_1}/dismiss` },
			{ method: "POST", path: `/api/v1/agent/retrospectives/${UUID_1}/retry` },
		];
		for (const entry of cases) {
			const response = await api(off, entry.method, entry.path, entry.body);
			check(
				response.status === 404 && response.body?.error === "retrospective_disabled",
				`开关关：${entry.method} ${entry.path} 404`,
				`HTTP ${response.status}`,
			);
		}

		const projectId = await seedProject(off);
		const templateCreate = await api(off, "POST", "/api/v1/agent/task-templates", {
			name: "关开关两步",
			project: projectId,
			steps: [
				{ ref: "a", title: "调研", instruction: "梳理需求", doneWhen: "列出要点" },
				{ ref: "b", title: "实现", instruction: "完成修改", doneWhen: "改动完成", dependsOn: ["a"] },
			],
		});
		const applied = await api(
			off,
			"POST",
			`/api/v1/agent/task-templates/${templateCreate.body.template.templateId}/apply`,
			{ applicationId: UUID_1, project: projectId },
		);
		const parentId = String(applied.body?.parentTicketId ?? "");
		const tickets = Array.isArray(applied.body?.tickets) ? applied.body.tickets : [];
		const settled = await waitForTickets(join(off.root, "runs"), tickets.map((item: any) => item.ticketId));
		check(
			tickets.every((item: any) => String(settled[item.ticketId]?.status) === "done"),
			"开关关：子票照常跑完",
		);
		const summaryDone = await waitForLog(off, `父票汇总轮完成 ticket=${parentId.slice(0, 12)}`);
		check(summaryDone, "开关关：父票汇总照常成功（触发 no-op）");
		await new Promise((done) => setTimeout(done, 800));
		check(
			countRetroRows(join(off.root, "lifediary.sqlite")) === 0,
			"开关关：新表无复盘行（触发 no-op）",
		);
	} finally {
		await stopServer(off);
	}

	if (failures > 0) {
		console.log(`\n✗ retrospective 探针失败 ${failures} 项`);
		process.exitCode = 1;
	} else {
		console.log("\n✓ retrospective 全链路探针通过");
	}
}

await main();
