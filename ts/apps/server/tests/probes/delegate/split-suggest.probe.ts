/**
 * 阶段 2.7 自动拆解全链路探针（2026-12-20）。
 *
 * 真起服务 + 真 HTTP + `LLM_PROVIDER=faux`（真实 durable / 建票链路 + 假模型）：
 *   阶段一（SPLIT_SUGGEST_ENABLED 开）：
 *     · GET /api/v1/agent/policy → splitSuggest:true；
 *     · POST /api/v1/agent/orchestration/suggestions → 201 两条确定性建议（b 依赖 a）；
 *     · POST .../:id/commit → 200，父票 + 2 子票真实落进 chancellor（createDirectTask /
 *       startDelegation 链路，不空转）：
 *         父票 employeeProfile.permission=read；子票 parentTicketId/groupId=父票号，
 *         b 的 dependsOn=[a 的票号]；重复 commit → 409；
 *     · 关掉开关（SPLIT_SUGGEST_ENABLED=false）再起服务：
 *         4 端点 404 split_suggest_disabled、policy splitSuggest:false。
 *
 * 用法：`pnpm --filter @lifediary/server split-suggest`（或在 ts/apps/server 下直接 tsx）
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TOKEN = "split-suggest-probe-token";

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
	const root = mkdtempSync(join(tmpdir(), "lifediary-split-suggest-probe-"));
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
		const line = chunk.toString();
		logs.push(line);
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
	check(confirmed.status === 200 && confirmed.body?.project?.name, "确认项目（建目录并登记）", `HTTP ${confirmed.status}`);
	return confirmed.body?.project?.name || "demo";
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

async function main(): Promise<void> {
	// ── 阶段一：开关开（默认）──
	const on = await startServer({ SPLIT_SUGGEST_ENABLED: "true" });
	try {
		const policy = await api(on, "GET", "/api/v1/agent/policy");
		check(policy.status === 200 && policy.body?.splitSuggest === true, "policy 投影 splitSuggest:true", `status=${policy.status}`);

		const projectName = await seedProject(on);
		const created = await api(on, "POST", "/api/v1/agent/orchestration/suggestions", {
			requirement: "把 README 过一遍并修掉过期命令",
			project: projectName,
		});
		check(created.status === 201 && created.body?.ok === true, "生成建议 201", `HTTP ${created.status}`);
		const suggestion = created.body?.suggestion;
		check(suggestion?.items?.length === 2, "faux 确定性两条建议", `items=${suggestion?.items?.length}`);
		check(
			suggestion?.items?.[0]?.title === "调研与方案" && suggestion?.items?.[1]?.title === "实现与验证",
			"两条标题确定",
		);
		check(
			Array.isArray(suggestion?.items?.[1]?.dependsOn) &&
				suggestion.items[1].dependsOn.length === 1 &&
				suggestion.items[1].dependsOn[0] === suggestion.items[0].draftId,
			"b 依赖 a（draftId 映射）",
		);

		const commitItems = suggestion.items.map((item: any) => ({
			draftId: item.draftId,
			title: item.title,
			instruction: item.instruction,
			doneWhen: item.doneWhen,
			writes: item.writes,
			dependsOn: item.dependsOn,
		}));
		const commit = await api(
			on,
			"POST",
			`/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/commit`,
			{ items: commitItems },
		);
		check(commit.status === 200 && commit.body?.ok === true, "确认建票 200", `HTTP ${commit.status} ${commit.text.slice(0, 160)}`);
		const parentTicketId = commit.body?.parentTicketId;
		const tickets = commit.body?.tickets || [];
		check(typeof parentTicketId === "string" && parentTicketId.length > 0, "返回父票号", String(parentTicketId));
		check(tickets.length === 2, "返回 2 张子票", `tickets=${tickets.length}`);
		check(
			tickets[0]?.parentTicketId === parentTicketId &&
				tickets[1]?.parentTicketId === parentTicketId &&
				Array.isArray(tickets[1]?.dependsOn) &&
				tickets[1].dependsOn[0] === tickets[0]?.ticketId,
			"子票 parentTicketId / dependsOn 正确",
		);

		const workRoot = join(on.root, "runs");
		const parentTicket = readTicket(workRoot, parentTicketId);
		const childA = readTicket(workRoot, tickets[0]?.ticketId);
		const childB = readTicket(workRoot, tickets[1]?.ticketId);
		check(Boolean(parentTicket), "父票 ticket.json 已落盘（非空转）");
		const parentPermission =
			parentTicket?.options?.employeeProfile?.permission ??
			parentTicket?.options?.worker?.permission;
		check(
			parentPermission === "read",
			"父票只读（permission=read）",
			String(parentPermission),
		);
		check(
			childA?.parentTicketId === parentTicketId && childA?.groupId === parentTicketId,
			"子票 a parentTicketId/groupId = 父票号",
		);
		check(
			Array.isArray(childB?.dependsOn) &&
				childB.dependsOn[0] === tickets[0]?.ticketId &&
				childB?.groupId === parentTicketId,
			"子票 b dependsOn = a 的票号",
		);

		const duplicate = await api(
			on,
			"POST",
			`/api/v1/agent/orchestration/suggestions/${suggestion.suggestionId}/commit`,
			{ items: commitItems },
		);
		check(duplicate.status === 409 && duplicate.body?.error === "suggestion_already_committed", "重复 commit 409", `HTTP ${duplicate.status}`);
	} finally {
		await stopServer(on);
	}

	// ── 阶段二：关开关 ──
	const off = await startServer({ SPLIT_SUGGEST_ENABLED: "false" });
	try {
		const policy = await api(off, "GET", "/api/v1/agent/policy");
		check(policy.status === 200 && policy.body?.splitSuggest === false, "开关关：policy splitSuggest:false");
		const fakeId = "00000000-0000-4000-8000-000000000001";
		const cases: Array<{ method: string; path: string; body?: unknown }> = [
			{ method: "POST", path: "/api/v1/agent/orchestration/suggestions", body: { requirement: "x" } },
			{ method: "GET", path: `/api/v1/agent/orchestration/suggestions/${fakeId}` },
			{ method: "POST", path: `/api/v1/agent/orchestration/suggestions/${fakeId}/commit`, body: { items: [] } },
			{ method: "POST", path: `/api/v1/agent/orchestration/suggestions/${fakeId}/cancel` },
		];
		for (const entry of cases) {
			const response = await api(off, entry.method, entry.path, entry.body);
			check(
				response.status === 404 && response.body?.error === "split_suggest_disabled",
				`开关关：${entry.method} ${entry.path} 404`,
				`HTTP ${response.status}`,
			);
		}
	} finally {
		await stopServer(off);
	}

	if (failures > 0) {
		console.log(`\n✗ split-suggest 探针失败 ${failures} 项`);
		process.exitCode = 1;
	} else {
		console.log("\n✓ split-suggest 全链路探针通过");
	}
}

await main();
