/**
 * 阶段 4.4 止损与上报全链路探针（2026-12-20）。
 *
 * 真起服务 + 真 HTTP + faux 模型（临时数据目录，不碰仓库 .data）：
 *   1. 零工具连击停：GOAL_MODE=true → 3 轮 later paused/no_progress →
 *      执事主会话恰有一条 stop-loss 系统 notice（含「零工具」/次数），等 5 秒不新增；
 *      autonomy 事件有 goal_settle outcome=no_progress，data 不含正文。
 *   2. 预算停：maxRounds=1 → budget_limited + 一条 notice（rounds=1/1）；
 *      resume 不抬上限仍 400；不自动跑第二轮。
 *   3. [[goal-blocked]] 说明上浮：notice 含说明，审计事件 data 不含说明；
 *      GET /partners/:id 的 goal 仍是六字段。
 *   4. 回滚：STOP_LOSS=false 同样 paused/no_progress，但不出现 stop-loss notice。
 *
 * 用法：`pnpm --filter @lifediary/server stop-loss`
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const TOKEN = "stop-loss-probe-token";
const GOAL_KEYS = ["status", "reason", "roundsUsed", "maxRounds", "tokensUsed", "tokenBudget"].sort();

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
	const root = mkdtempSync(join(tmpdir(), "lifediary-stop-loss-probe-"));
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
			LLM_FAUX_REPLY: "",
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
			WORKER_RUNTIME: "host",
			DIRECT_TASK_POOL: "true",
			LIFEDIARY_DEFAULT_WORKSPACE: workspace,
			COMPANIONS_ENABLED: "true",
			GOAL_MODE: "true",
			STOP_LOSS: "true",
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
	child.stdout?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
	child.stderr?.on("data", (chunk: Buffer) => {
		const line = chunk.toString();
		logs.push(line);
	});
	const base = `http://127.0.0.1:${port}`;
	const deadline = Date.now() + 30_000;
	for (;;) {
		try {
			const response = await fetch(`${base}/healthz`);
			if (response.ok) return { root, child, base, logs };
		} catch {
			/* not ready */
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

async function waitForGoal(
	phase: Phase,
	partnerId: string,
	predicate: (goal: any) => boolean,
	timeoutMs = 25_000,
): Promise<any | null> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const detail = await api(phase, "GET", `/api/v1/partners/${partnerId}`);
		if (detail.status === 200 && detail.body?.goal && predicate(detail.body.goal)) {
			return detail.body.goal;
		}
		if (Date.now() > deadline) return detail.body?.goal ?? null;
		await sleep(400);
	}
}

function noticesOf(messages: any[]): any[] {
	return messages
		.map((message) => message?.agent ?? message)
		.filter((agent) => agent?.from?.id === "stop-loss" && agent?.messageKind === "notice");
}

async function fetchMessages(phase: Phase, externalId: string): Promise<any[]> {
	const response = await api(
		phase,
		"GET",
		`/api/v1/agent/chat/${encodeURIComponent(externalId)}/messages?limit=200`,
	);
	return Array.isArray(response.body?.messages) ? response.body.messages : [];
}

async function createGoalPartner(
	phase: Phase,
	name: string,
	goalText: string,
): Promise<string> {
	const created = await api(phase, "POST", "/api/v1/partners", { name });
	const partnerId = String(created.body?.partner?.id ?? "");
	check(created.status === 201 && Boolean(partnerId), `建执事（${name}）201`);
	const patched = await api(phase, "PATCH", `/api/v1/partners/${partnerId}`, {
		currentGoal: goalText,
	});
	check(patched.status === 200, "设目标文本");
	return partnerId;
}

async function main(): Promise<void> {
	// ── 阶段一：STOP_LOSS 默认开（零工具连击 + 预算停）──
	const on = await startServer({});
	try {
		const p1 = await createGoalPartner(on, "零工具停点执事", "把零工具停点验明白");
		const started1 = await api(on, "POST", `/api/v1/partners/${p1}/goal`, {
			action: "start",
			maxRounds: 6,
		});
		check(started1.status === 200 && started1.body?.goal?.status === "active", "start maxRounds=6");
		const stalled = await waitForGoal(on, p1, (goal) => goal.status === "paused" && goal.reason === "no_progress");
		check(
			!!stalled && stalled.roundsUsed === 3 && stalled.maxRounds === 6,
			"零工具连击 3 次 → paused/no_progress",
			`goal=${JSON.stringify(stalled)}`,
		);
		const ext1 = `partner-${p1}`;
		const messages1 = await fetchMessages(on, ext1);
		const notices1 = noticesOf(messages1);
		check(
			notices1.length === 1 && String(notices1[0]?.body ?? "").includes("零工具"),
			"执事主会话恰有一条 stop-loss notice（含零工具/次数）",
			`count=${notices1.length} body=${String(notices1[0]?.body ?? "").slice(0, 80)}`,
		);
		await sleep(5_000);
		const messagesAgain = await fetchMessages(on, ext1);
		check(noticesOf(messagesAgain).length === 1, "等 5 秒不新增第二条 notice");
		const afterWait = await api(on, "GET", `/api/v1/partners/${p1}`);
		check(afterWait.body?.goal?.roundsUsed === 3, "停后不再排续跑（roundsUsed 仍 3）");
		const events1 = await api(
			on,
			"GET",
			`/api/v1/agent/events?scope=autonomy&id=${encodeURIComponent(p1)}&limit=200`,
		);
		const events1List = Array.isArray(events1.body?.events) ? events1.body.events : [];
		const settle1 = events1List.find(
			(event: any) => event?.data?.action === "goal_settle" && event?.data?.outcome === "no_progress",
		);
		check(Boolean(settle1), "autonomy 事件有 goal_settle outcome=no_progress");
		check(
			!JSON.stringify(settle1?.data ?? {}).includes("faux"),
			"审计事件 data 不含回复正文",
		);

		// 预算停
		const p2 = await createGoalPartner(on, "预算停点执事", "把预算停点验明白");
		const started2 = await api(on, "POST", `/api/v1/partners/${p2}/goal`, {
			action: "start",
			maxRounds: 1,
		});
		check(started2.status === 200, "start maxRounds=1");
		const limited = await waitForGoal(on, p2, (goal) => goal.status === "budget_limited");
		check(
			!!limited && limited.reason === "rounds" && limited.roundsUsed === 1,
			"预算停：budget_limited(reason=rounds)",
			`goal=${JSON.stringify(limited)}`,
		);
		const budgetNotices = noticesOf(await fetchMessages(on, `partner-${p2}`));
		check(
			budgetNotices.length === 1 &&
				String(budgetNotices[0]?.body ?? "").includes("预算耗尽") &&
				String(budgetNotices[0]?.body ?? "").includes("rounds=1/1"),
			"预算停只发一条 notice（含 rounds=已用/上限）",
			`count=${budgetNotices.length}`,
		);
		await sleep(4_000);
		const budgetAfter = await api(on, "GET", `/api/v1/partners/${p2}`);
		check(
			budgetAfter.body?.goal?.roundsUsed === 1 &&
				noticesOf(await fetchMessages(on, `partner-${p2}`)).length === 1,
			"预算停后不自动跑第二轮 / 不重复 notice",
		);
		const resumeRejected = await api(on, "POST", `/api/v1/partners/${p2}/goal`, {
			action: "resume",
		});
		check(
			resumeRejected.status === 400 && String(resumeRejected.body?.message ?? "").includes("maxRounds"),
			"resume 未抬上限仍 400",
		);
	} finally {
		await stopServer(on);
	}

	// ── 阶段二：[[goal-blocked]] 说明上浮 ──
	const blocked = await startServer({
		LLM_FAUX_REPLY: "缺仓库写权限，需要你开授权\n[[goal-blocked: 需要你给仓库写权限]]",
	});
	try {
		const p = await createGoalPartner(blocked, "边界不明执事", "把边界说明验明白");
		const started = await api(blocked, "POST", `/api/v1/partners/${p}/goal`, {
			action: "start",
			maxRounds: 5,
		});
		check(started.status === 200, "start maxRounds=5");
		const paused = await waitForGoal(
			blocked,
			p,
			(goal) => goal.status === "paused" && goal.reason === "blocked",
		);
		check(!!paused, "末行 [[goal-blocked]] → paused/blocked");
		const notices = noticesOf(await fetchMessages(blocked, `partner-${p}`));
		check(
			notices.length === 1 &&
				String(notices[0]?.body ?? "").includes("需要你给仓库写权限") &&
				String(notices[0]?.body ?? "").includes("恢复提示"),
			"notice 含 blocked 说明与恢复提示",
			`count=${notices.length}`,
		);
		const events = await api(
			blocked,
			"GET",
			`/api/v1/agent/events?scope=autonomy&id=${encodeURIComponent(p)}&limit=200`,
		);
		const list = Array.isArray(events.body?.events) ? events.body.events : [];
		const settle = list.find(
			(event: any) => event?.data?.action === "goal_settle" && event?.data?.outcome === "blocked",
		);
		check(Boolean(settle), "audit 有 goal_settle outcome=blocked");
		check(
			!JSON.stringify(list).includes("需要你给仓库写权限"),
			"审计事件不含 blocked 说明文字",
		);
		const detail = await api(blocked, "GET", `/api/v1/partners/${p}`);
		const goal = detail.body?.goal;
		check(
			!!goal && JSON.stringify(Object.keys(goal).sort()) === JSON.stringify(GOAL_KEYS),
			"GET /partners/:id 的 goal 仍是六字段",
			`keys=${goal ? Object.keys(goal).join(",") : "none"}`,
		);
	} finally {
		await stopServer(blocked);
	}

	// ── 阶段三：回滚 STOP_LOSS=false ──
	const off = await startServer({ STOP_LOSS: "false" });
	try {
		const p = await createGoalPartner(off, "回滚止损执事", "把回滚验明白");
		await api(off, "POST", `/api/v1/partners/${p}/goal`, { action: "start", maxRounds: 6 });
		const stalled = await waitForGoal(off, p, (goal) => goal.status === "paused" && goal.reason === "no_progress");
		check(!!stalled && stalled.roundsUsed === 3, "STOP_LOSS=false：同样 paused/no_progress（旧状态）");
		const notices = noticesOf(await fetchMessages(off, `partner-${p}`));
		check(notices.length === 0, "STOP_LOSS=false：不出现 stop-loss notice", `count=${notices.length}`);
	} finally {
		await stopServer(off);
	}

	if (failures > 0) {
		console.log(`\n✗ stop-loss 探针失败 ${failures} 项`);
		process.exitCode = 1;
	} else {
		console.log("\n✓ stop-loss 全链路探针通过");
	}
}

main().catch((error) => {
	console.error(`✗ 探针异常: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
});
