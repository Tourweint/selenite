/**
 * 「提问」vs「直接发消息」A/B 探针（2026-12-10）。
 *
 * 同一个有歧义的任务，跑两条现有链路，量它们真正不同的地方：
 *
 * 2026-12-10 收敛后：两条链路都「发消息 + 结束本轮」，差别只在唤醒与答复入口。
 *
 *   A. 提问（`reply(messageKind:"question")` / escalate）：
 *      worker 上报 → 宿主路由唤醒总管 → 本轮立即结束（补 blocked REPORT，单进 needs_you，
 *      释放池槽位）→ 答复从同一会话续跑（新起一轮）→ 终态。
 *   B. 直接发消息（`reply(progress)` + blocked REPORT 收尾）：
 *      worker 发一条消息 → 写 blocked REPORT 结束本轮（同样释放槽位）→ settle 汇报唤醒总管
 *      → 答复经 `/tickets/:id/say` 续跑（同一会话、新一轮）→ 终态。
 *
 * 测的是执行语义与成本，不是模型偏好：
 *   - 等待期间两条链路都必须是 needs_you（槽位释放）；
 *   - A 的 settle 不再造第二条汇报、不再二次唤醒（问题已由 escalation 送达）；
 *   - 问题是否作为可回读的消息落在会话里；
 *   - 答复后是否都能到 done、耗时差多少；
 *   - 唤醒走的是哪条提示词（总管主对话是 [Escalation context]，执事信封才是
 *     [Escalation wake context]；B 走 [Delegation wake context]）。
 *
 * 两条链路都用 faux（脚本固定），排除模型随机性；真实模型的行为差异另行测试。
 * 探针只读真实 HTTP 接口，不碰 `.data/`（临时目录 + 独立端口）。
 *
 * 用法：`pnpm --filter @lifediary/server question-vs-message`
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "../../..");
const CHIEF_SESSION = "partner-chief";
const TOKEN = "question-vs-message-probe-token";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) {
		console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	} else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

interface Phase {
	mode: "escalate" | "message";
	port: number;
	base: string;
	root: string;
	child: ChildProcess;
	logs: string[];
}

async function startServer(mode: "escalate" | "message", port: number): Promise<Phase> {
	const root = mkdtempSync(join(tmpdir(), `lifediary-qvm-${mode}-`));
	mkdirSync(join(root, "runs"), { recursive: true });
	const logs: string[] = [];
	const child = spawn(
		process.execPath,
		["../../node_modules/tsx/dist/cli.mjs", "tests/probes/delegate/escalation-probe-server.ts"],
		{
			cwd: DIR,
			env: {
				...process.env,
				PORT: String(port),
				AGENT_TOKEN: TOKEN,
				LLM_PROVIDER: "faux",
				LLM_API_KEY: "",
				LLM_FAUX_TOOL: "delegate",
				LLM_FAUX_ARGS: JSON.stringify({ requirement: "question-vs-message 探针任务" }),
				AGENT_MAX_TURNS: "1",
				// AGENT_MAX_TURNS=1 是压宿主 faux 的；池要单独放开，否则一票只允许 1 次工具调用，
				// 上报 / 发消息之后的「写 REPORT」会被额度拦掉，两条链路都跑不到终态。
				WORKER_POOL_MAX_TURNS: "100",
				AGENT_DB_PATH: join(root, "agent.sqlite"),
				MEMORY_ENABLED: "false",
				MEMORY_DB_PATH: join(root, "memory.db"),
				PROJECTS_DB_PATH: join(root, "projects.sqlite"),
				PROVIDERS_PATH: join(root, "providers.json"),
				DELEGATIONS_DB_PATH: join(root, "delegations.sqlite"),
				AGENT_SSE_SEQ_DB_PATH: join(root, "chat-events.sqlite"),
				// 唤醒队列表在 .data/lifediary.sqlite（STORAGE_SQLITE_TABLES 默认开）；
				// 不钉到临时目录就会和正在跑的真实服务共用一张表，互相覆盖、互相恢复幽灵唤醒。
				LIFEDIARY_DB_PATH: join(root, "lifediary.sqlite"),
				AGENT_WAKE_PENDING_PATH: join(root, "wake-pending.json"),
				CHANCELLOR_WORK_ROOT: join(root, "runs"),
				CHANCELLOR_LLM_PROVIDER: "faux",
				CHANCELLOR_LLM_API_KEY: "",
				DELEGATION_PROJECT_REQUIRED: "false",
				WORKER_POOL_SIZE: "1",
				// 池会话库默认 .data/worker-pool：不钉临时目录会与正在跑的真实服务共用
				// pool-0.sqlite，两个池进程抢同一张库 → "Session failed after a storage error"。
				WORKER_POOL_DB_DIR: join(root, "worker-pool"),
				WORKER_HOST_DB_DIR: join(root, "worker-host"),
				// 池 worker 的 faux 脚本：两条链路各一套（见 pool-models.ts）。
				WORKER_POOL_FAUX_MODE: mode,
				NODE_OPTIONS: "",
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	child.stdout?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		logs.push(text);
		for (const line of text.split("\n")) {
			if (line.trim()) console.log(`  [${mode}] ${line}`);
		}
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		logs.push(text);
		if (!text.includes("ExperimentalWarning")) process.stderr.write(`  [${mode}!] ${text}`);
	});

	const base = `http://127.0.0.1:${port}`;
	const deadline = Date.now() + 30_000;
	for (;;) {
		try {
			const response = await fetch(`${base}/healthz`);
			if (response.ok) return { mode, port, base, root, child, logs };
		} catch {
			/* 还没起来 */
		}
		if (Date.now() > deadline) throw new Error(`${mode} 服务 30 秒没起来`);
		await sleep(250);
	}
}

async function stopServer(phase: Phase): Promise<void> {
	phase.child.kill();
	await sleep(1500);
	try {
		rmSync(phase.root, { recursive: true, force: true });
	} catch {
		/* Windows 句柄延迟：临时目录留着无害 */
	}
}

async function api(
	phase: Phase,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; json: any; raw: string }> {
	try {
		const response = await fetch(`${phase.base}${path}`, {
			method,
			headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const raw = await response.text();
		let json: any = null;
		try {
			json = raw ? JSON.parse(raw) : null;
		} catch {
			json = { raw: raw.slice(0, 300) };
		}
		return { status: response.status, json, raw };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(
			`${method} ${path} 失败（${detail}；child exit=${phase.child.exitCode ?? "alive"}）`,
		);
	}
}

interface TicketRow {
	id: string;
	status: string;
}

const TERMINAL = new Set(["done", "failed", "aborted", "canceled", "needs_you"]);

async function poll(
	timeoutMs: number,
	probe: () => Promise<string | null>,
): Promise<string | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const found = await probe();
		if (found !== null) return found;
		await sleep(400);
	}
	return null;
}

interface Metrics {
	questionAtMs: number | null;
	waitStatus: string;
	doneAtMs: number | null;
	answerToDoneMs: number | null;
	wakeKind: string;
}

async function dispatchTicket(phase: Phase): Promise<string | null> {
	const run = await api(phase, "POST", "/api/v1/partners/chief/run", {
		text: "派出去办一件事，完了汇报。",
	});
	check(run.status === 200, `[${phase.mode}] 总管会话跑完一轮（派单已发出）`);
	const ticket = await poll(30_000, async () => {
		const response = await api(phase, "GET", "/api/v1/tickets?limit=20");
		const tickets = (response.json?.tickets ?? []) as TicketRow[];
		return tickets[0]?.id ?? null;
	});
	check(Boolean(ticket), `[${phase.mode}] 派出的单已受理`, ticket ?? "");
	return ticket;
}

async function ticketStatus(phase: Phase, ticket: string): Promise<string> {
	const response = await api(phase, "GET", `/api/v1/tickets/${ticket}`);
	return String(response.json?.ticket?.status ?? "");
}

async function ticketMessages(phase: Phase, ticket: string): Promise<string> {
	const response = await api(phase, "GET", `/api/v1/tickets/${ticket}`);
	return JSON.stringify(response.json?.messages ?? []);
}

async function chiefTranscript(phase: Phase): Promise<string> {
	const response = await api(phase, "GET", `/api/v1/agent/chat/${CHIEF_SESSION}/messages?limit=200`);
	return response.raw;
}

function logMetrics(metrics: Record<string, Metrics>): void {
	console.log("\n  ── 对比（毫秒）────────────────────────────────");
	console.log("  path     waitStatus   问题可见   答复→终态   唤醒提示词");
	for (const [name, m] of Object.entries(metrics)) {
		const q = m.questionAtMs === null ? "—" : String(m.questionAtMs);
		const d = m.answerToDoneMs === null ? "—" : String(m.answerToDoneMs);
		console.log(`  ${name.padEnd(8)} ${m.waitStatus.padEnd(12)} ${q.padEnd(9)} ${d.padEnd(10)} ${m.wakeKind}`);
	}
}

async function runQuestionPhase(): Promise<Metrics> {
	const phase = await startServer("escalate", 8198);
	const metrics: Metrics = {
		questionAtMs: null,
		waitStatus: "",
		doneAtMs: null,
		answerToDoneMs: null,
		wakeKind: "",
	};
	try {
		const startedAt = Date.now();
		const ticket = await dispatchTicket(phase);
		if (!ticket) return metrics;

		// 1. 问题到达宿主（活跃上报 = 提问已送达，且总管会被立即唤醒）
		const escalation = await poll(40_000, async () => {
			const response = await api(phase, "GET", "/api/v1/agent/escalations");
			const list = (response.json?.escalations ?? []) as Array<Record<string, unknown>>;
			return list.find((item) => item.ticketId === ticket) ? "ok" : null;
		});
		check(Boolean(escalation), "[question] worker 提问已到达宿主", ticket);
		metrics.questionAtMs = Date.now() - startedAt;

		const wake = await poll(30_000, async () => {
			const raw = await chiefTranscript(phase);
			// 总管主对话（非执事）走 continueConversation + buildChiefEscalationPrompt，
			// 头是 `[Escalation context]`；执事派单方走唤醒信封才是 `[Escalation wake context]`。
			return raw.includes("[Escalation context]") || raw.includes("[Escalation wake context]")
				? "ok"
				: null;
		});
		check(Boolean(wake), "[question] 总管被上报唤醒（[Escalation context]）");
		metrics.wakeKind = "escalation";

		// 2. 提问结束本轮（2026-12-10 收敛）：单进 needs_you、槽位释放；settle 不再二次唤醒。
		const needsYou = await poll(40_000, async () => {
			const status = await ticketStatus(phase, ticket);
			return status === "needs_you" ? status : null;
		});
		check(needsYou === "needs_you", "[question] 提问结束本轮，单进 needs_you（槽位释放）");
		metrics.waitStatus = (await ticketStatus(phase, ticket)) || "needs_you";
		// 唤醒队列有 2s 防抖：等一轮再断言"没有第二次唤醒"，别把还没 flush 的当成没有。
		await sleep(2_500);
		const transcript = await chiefTranscript(phase);
		const wakeAt = transcript.indexOf("[Delegation wake context]");
		check(
			wakeAt < 0,
			"[question] settle 不再造第二条汇报 / 二次唤醒",
			wakeAt >= 0 ? transcript.slice(Math.max(0, wakeAt - 160), wakeAt + 900) : "",
		);

		// 3. 升级给用户 → 用户答复 → worker 续跑到 done
		const routed = await api(phase, "POST", `/api/v1/agent/escalations/${ticket}/route`, {
			action: "user",
		});
		const callId = String(routed.json?.callId ?? "");
		check(routed.status === 200 && Boolean(callId), "[question] 上报升级出 ask 卡", callId);
		const answered = await api(phase, "POST", `/api/v1/agent/approvals/${callId}/answer`, {
			answer: "用 A。",
		});
		check(answered.status === 200, "[question] 用户答复受理");
		const answerAt = Date.now();

		const settled = await poll(60_000, async () => {
			const status = await ticketStatus(phase, ticket);
			return TERMINAL.has(status) ? status : null;
		});
		check(settled === "done", "[question] 答复后续跑到 done", `终态=${settled ?? "(超时)"}`);
		metrics.doneAtMs = Date.now() - startedAt;
		metrics.answerToDoneMs = Date.now() - answerAt;

		// 4. 答复作为消息落在会话里（不再有旧留言表）
		const shown = await poll(10_000, async () => {
			const messages = await ticketMessages(phase, ticket);
			return messages.includes("用 A。") ? "ok" : null;
		});
		check(Boolean(shown), "[question] 答复能在 /tickets/:id/messages 回读");
		check(!phase.logs.join("").includes("Uncaught"), "[question] 服务日志没有未捕获异常");
		return metrics;
	} finally {
		await stopServer(phase);
	}
}

async function runMessagePhase(): Promise<Metrics> {
	const phase = await startServer("message", 8199);
	const metrics: Metrics = {
		questionAtMs: null,
		waitStatus: "",
		doneAtMs: null,
		answerToDoneMs: null,
		wakeKind: "",
	};
	try {
		const startedAt = Date.now();
		const ticket = await dispatchTicket(phase);
		if (!ticket) return metrics;

		// 1. 问题以普通消息进入会话（worker 发完就写 blocked REPORT 收尾）
		const shown = await poll(40_000, async () => {
			const messages = await ticketMessages(phase, ticket);
			return messages.includes("目录结构选 A 还是 B？") ? "ok" : null;
		});
		check(Boolean(shown), "[message] 问题作为消息落在 /tickets/:id/messages");
		metrics.questionAtMs = Date.now() - startedAt;

		// 2. 本轮结束、槽位释放：单进 needs_you（不是挂着的 running）
		const needsYou = await poll(40_000, async () => {
			const status = await ticketStatus(phase, ticket);
			return status === "needs_you" ? status : null;
		});
		check(needsYou === "needs_you", "[message] worker 结束本轮，单进 needs_you（槽位释放）");
		metrics.waitStatus = (await ticketStatus(phase, ticket)) || "needs_you";

		const wake = await poll(30_000, async () => {
			const raw = await chiefTranscript(phase);
			return raw.includes("[Delegation wake context]") ? "ok" : null;
		});
		check(Boolean(wake), "[message] 总管被 settle 汇报唤醒（[Delegation wake context]）");
		metrics.wakeKind = "delegation";

		// 3. 用户在任务线程回话 → 同一会话续跑 → done
		const said = await api(phase, "POST", `/api/v1/tickets/${ticket}/say`, { text: "用 A。" });
		// 202 = 已受理并异步续跑（接口在跑起来前就返回）；200 = 同步完成受理。
		check(
			said.status === 200 || said.status === 202,
			"[message] /tickets/:id/say 答复受理",
			`status=${said.status}`,
		);
		const answerAt = Date.now();

		const settled = await poll(60_000, async () => {
			const status = await ticketStatus(phase, ticket);
			return TERMINAL.has(status) ? status : null;
		});
		check(settled === "done", "[message] 答复后续跑到 done", `终态=${settled ?? "(超时)"}`);
		metrics.doneAtMs = Date.now() - startedAt;
		metrics.answerToDoneMs = Date.now() - answerAt;

		const echoed = await poll(10_000, async () => {
			const messages = await ticketMessages(phase, ticket);
			return messages.includes("用 A。") ? "ok" : null;
		});
		check(Boolean(echoed), "[message] 答复能在 /tickets/:id/messages 回读");
		check(!phase.logs.join("").includes("Uncaught"), "[message] 服务日志没有未捕获异常");
		return metrics;
	} finally {
		await stopServer(phase);
	}
}

async function run(): Promise<void> {
	console.log("A. 提问（escalation：挂起等答复）");
	const question = await runQuestionPhase();
	console.log("\nB. 直接发消息（message + 结束本轮，答复后续跑）");
	const message = await runMessagePhase();
	logMetrics({ question, message });

	// 收敛后的定性断言：等待语义相同（都结束本轮），唤醒链路仍各自独立。
	check(
		question.waitStatus === "needs_you" && message.waitStatus === "needs_you",
		"两条链路都结束本轮、进 needs_you（槽位释放）",
		`${question.waitStatus} vs ${message.waitStatus}`,
	);
	check(
		question.wakeKind === "escalation" && message.wakeKind === "delegation",
		"唤醒走的是各自链路（上报唤醒 vs settle 汇报唤醒）",
	);

	console.log(failures === 0 ? "\n✓ 提问 vs 发消息探针全部通过" : `\n✗ 有 ${failures} 项不对`);
}

try {
	await run();
} catch (error) {
	console.error(`\n✗ 探针异常：${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
} finally {
	if (failures > 0) process.exitCode = 1;
}
