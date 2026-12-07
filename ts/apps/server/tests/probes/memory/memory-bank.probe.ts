/**
 * 记忆库槽位探针（2026-12-05 改走 MCP）。
 *
 * 真起服务、真 HTTP、真子进程：每个实例的数据目录都在系统临时目录里，跑完清掉。
 * 外接库 = `scripts/fixtures/memory-bank-fixture.mjs`（零依赖 stdio MCP server）。
 *
 * 验：
 *   1. 无配置空态；
 *   2. probe 不落盘；
 *   3. PUT external 保存但不自动切换；
 *   4. 切 external → capabilities / catalog / search；
 *   5. faux 模型走真 recall 工具（经 MCP recall）；
 *   6. faux 模型走真 remember 工具（经 MCP remember）；
 *   7. 切回 builtin；
 *   8. MEMORY_BANK_MCP=false 回滚（配置仍 active=external，槽位强制 builtin）。
 *
 *   pnpm --filter @lifediary/server memory-bank
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const SERVER_ROOT = join(import.meta.dirname, "../../..");
const TSX = join(SERVER_ROOT, "..", "..", "node_modules", "tsx", "dist", "cli.mjs");
const ROOT = mkdtempSync(join(tmpdir(), "lifediary-bank-probe-"));
const DATA = join(ROOT, "data");
const CONFIG = join(ROOT, "memory-bank.json");
const LOG = join(ROOT, "fixture.log");
const FIXTURE = join(SERVER_ROOT, "scripts", "fixtures", "memory-bank-fixture.mjs");

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) {
		console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	} else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

mkdirSync(DATA, { recursive: true });

function fixtureServer(extraEnv: Record<string, string> = {}): Record<string, unknown> {
	return {
		id: "memory_lab",
		name: "memory-lab",
		transport: "stdio",
		command: process.execPath,
		args: [FIXTURE],
		env: { MEMORY_BANK_FIXTURE_LOG: LOG, ...extraEnv },
		headers: {},
	};
}

function isolateEnv(port: number, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return {
		...process.env,
		PORT: String(port),
		LLM_PROVIDER: "faux",
		LLM_API_KEY: "",
		AGENT_TOKEN: "",
		AGENT_DB_PATH: join(DATA, "agent.sqlite"),
		MEMORY_DB_PATH: join(DATA, "memory.db"),
		PROJECTS_DB_PATH: join(DATA, "projects.sqlite"),
		AGENT_CHAT_META_PATH: join(DATA, "chat-meta.json"),
		CURRENT_PROJECT: "",
		CHAT_PROJECT_LABEL: "",
		PROVIDERS_PATH: join(DATA, "providers.json"),
		PARTNERS_DB_PATH: join(DATA, "partners.sqlite"),
		PARTNER_HOMES_ROOT: join(DATA, "partner-homes"),
		AGENT_POLICY_PATH: join(DATA, "policy.json"),
		TOOL_POLICY_PATH: join(DATA, "tool-policy.json"),
		AGENT_LOCAL_SECRET_PATH: join(DATA, "local-secret"),
		ATTACHMENTS_DIR: join(DATA, "attachments"),
		AGENT_FLAGS_PATH: join(DATA, "agent-flags.json"),
		AGENT_SKILLS_STATE_PATH: join(DATA, "skill-state.json"),
		AGENT_APPROVALS_PATH: join(DATA, "approvals.json"),
		AGENT_GATE_AUDIT_PATH: join(DATA, "gate-blocks.jsonl"),
		AGENT_TOOL_USAGE_PATH: join(DATA, "tool-usage.json"),
		AGENT_TURN_TIMELINE_PATH: join(DATA, "turn-timeline.jsonl"),
		PAIRING_STORE_PATH: join(DATA, "pairing.json"),
		USER_PROFILE_PATH: join(DATA, "user-profile.md"),
		MEMORY_PROPOSALS_PATH: join(DATA, "memory-proposals.json"),
		MEMORY_CONSOLIDATE_DIFF_PATH: join(DATA, "memory-consolidate-diff.json"),
		DELEGATIONS_DB_PATH: join(DATA, "delegations.sqlite"),
		AGENT_SSE_SEQ_DB_PATH: join(DATA, "chat-events.sqlite"),
		ROUTINES_STATE_PATH: join(DATA, "routines.json"),
		CHANCELLOR_ENABLED: "false",
		COMPANIONS_ENABLED: "false",
		PARTNER_MEMORY_RECALL: "true",
		MEMORY_ENABLED: "true",
		MEMORY_EXTRACT: "rule",
		MEMORY_BANK_PATH: CONFIG,
		MEMORY_BANK_MCP: "",
		PERSONA_MEMORY_ENABLED: "true",
		PERSONA_MEMORY_INJECT: "true",
		PERSONA_WRITE_ENABLED: "true",
		NODE_OPTIONS: "",
		...extra,
	};
}

function startServer(port: number, extra: NodeJS.ProcessEnv = {}): ChildProcess {
	const child = spawn(process.execPath, [TSX, "src/index.ts"], {
		cwd: SERVER_ROOT,
		env: isolateEnv(port, extra),
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		if (!text.includes("ExperimentalWarning")) process.stderr.write(`  [server:${port}] ${text}`);
	});
	return child;
}

async function stopServer(child: ChildProcess | null): Promise<void> {
	if (!child || child.exitCode !== null) return;
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	child.kill();
	await Promise.race([exited, sleep(3000)]);
}

async function waitForReady(port: number): Promise<void> {
	for (let attempt = 0; attempt < 80; attempt += 1) {
		try {
			const response = await fetch(`http://127.0.0.1:${port}/healthz`);
			if (response.ok) return;
		} catch {
			/* not up yet */
		}
		await sleep(250);
	}
	throw new Error(`服务没能在端口 ${port} 启动`);
}

interface JsonResult {
	status: number;
	body: any;
}

async function api(port: number, path: string, init?: RequestInit): Promise<JsonResult> {
	const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
	const text = await response.text();
	let body: unknown = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = text;
	}
	return { status: response.status, body };
}

function jsonInit(method: string, body: unknown): RequestInit {
	return {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	};
}

interface LogRow {
	pid: number;
	type: string;
	name?: string;
	args?: Record<string, unknown>;
}

function readLog(): LogRow[] {
	if (!existsSync(LOG)) return [];
	return readFileSync(LOG, "utf8")
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => JSON.parse(line) as LogRow);
}

function toolCalls(name: string): LogRow[] {
	return readLog().filter((row) => row.type === "tool" && row.name === name);
}

/**
 * 发一轮对话，收到指定工具的 end 帧就掐掉流（faux 会一直调工具，不掐会跑满回合）。
 * 返回该帧的 output（工具结果正文）。
 */
async function chatUntilToolEnd(
	port: number,
	text: string,
	toolName: string,
	timeoutMs = 45_000,
): Promise<{ output?: string; conversationId?: string }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/v1/agent/chat`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ messages: [{ role: "user", content: text }] }),
			signal: controller.signal,
		});
		if (response.status !== 200) throw new Error(`chat 返回 ${response.status}`);
		const reader = response.body?.getReader();
		if (!reader) return {};
		const decoder = new TextDecoder();
		let buffer = "";
		let conversationId: string | undefined;
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let newline: number;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (!line.startsWith("data:")) continue;
				let frame: { type?: string; conversationId?: string; name?: string; status?: string; output?: string };
				try {
					frame = JSON.parse(line.slice(5).trim());
				} catch {
					continue;
				}
				if (frame.type === "start" && frame.conversationId) conversationId = frame.conversationId;
				if (frame.type === "tool" && frame.name === toolName && frame.status === "end") {
					await reader.cancel();
					return { output: frame.output, conversationId };
				}
			}
		}
		return { conversationId };
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

let serverA: ChildProcess | null = null;
let serverB: ChildProcess | null = null;
let serverB2: ChildProcess | null = null;
let serverA2: ChildProcess | null = null;
let serverA3: ChildProcess | null = null;

try {
	// ── 实例 A：无配置空态 → probe → 保存（不切换）→ 切 external → catalog / search ──
	const PORT_A = Number(process.env.PROBE_PORT ?? 8117);
	serverA = startServer(PORT_A);
	await waitForReady(PORT_A);
	console.log("\n[1] 无配置空态 + probe 不落盘 + 接入不自动切换");
	{
		const state = await api(PORT_A, "/api/v1/agent/memory/bank");
		check(state.status === 200 && state.body.active === "builtin", "GET /bank：active=builtin");
		check(state.body.external === null, "GET /bank：external=null");
		check(
			Array.isArray(state.body.tools) && state.body.tools.includes("recall") && state.body.tools.includes("remember"),
			"GET /bank：工具面 recall + remember",
			JSON.stringify(state.body.tools),
		);

		const probe = await api(
			PORT_A,
			"/api/v1/agent/memory/bank/probe",
			jsonInit("POST", { server: fixtureServer() }),
		);
		check(probe.status === 200 && probe.body.ok === true, "POST /bank/probe：探测通过", probe.body.status);
		check(
			Array.isArray(probe.body.tools) && probe.body.tools.length === 5,
			"probe：tools/list 5 个工具",
			JSON.stringify(probe.body.tools),
		);
		check(
			(probe.body.catalog?.lines ?? []).includes("fixture 记忆库边界"),
			"probe：真调 catalog 拿到库边界",
			JSON.stringify(probe.body.catalog?.lines),
		);
		const afterProbe = await api(PORT_A, "/api/v1/agent/memory/bank");
		check(afterProbe.body.external === null, "probe 不落盘");

		const saved = await api(
			PORT_A,
			"/api/v1/agent/memory/bank/external",
			jsonInit("PUT", { server: fixtureServer(), name: "探针库", vector: true }),
		);
		check(saved.status === 200 && saved.body.external?.name === "探针库", "PUT /bank/external：保存成功");
		check(saved.body.bank.active === "builtin", "保存不自动切换");
		check(saved.body.external?.vector === true, "vector=true 落盘");
	}

	console.log("\n[2] 切 external：capabilities / catalog / search（vector → hybrid）");
	{
		const switched = await api(PORT_A, "/api/v1/agent/memory/bank", jsonInit("PUT", { active: "external" }));
		check(switched.status === 200 && switched.body.active === "external", "PUT /bank：切到 external");

		const search = await api(
			PORT_A,
			"/api/v1/agent/memory/bank/search",
			jsonInit("POST", { query: "旧事", limit: 5 }),
		);
		check(search.status === 200 && search.body.count === 1, "POST /bank/search：1 条命中");
		check(
			String(search.body.hits?.[0]?.text ?? "").includes("fixture 命中正文"),
			"search：命中带 text / group",
			JSON.stringify(search.body.hits?.[0]?.group),
		);
		const recallCall = toolCalls("recall").at(-1);
		check(recallCall?.args?.mode === "hybrid", "MCP recall：vector=true → hybrid", JSON.stringify(recallCall?.args));
		check(recallCall?.args?.scope === "all" && recallCall?.args?.limit === 5, "MCP recall：scope=all / limit=5");

		const state = await api(PORT_A, "/api/v1/agent/memory/bank");
		check(state.body.external?.status === "ok", "GET /bank：external status=ok", state.body.external?.status);
		check(state.body.external?.capabilities.read === true, "capabilities.read=true");
		check(state.body.external?.capabilities.write === true, "capabilities.write=true");
		check(
			(state.body.external?.tools ?? []).includes("recall") && (state.body.external?.tools ?? []).includes("remember"),
			"GET /bank：连接后缓存工具名",
			JSON.stringify(state.body.external?.tools),
		);

		const catalog = await api(PORT_A, "/api/v1/agent/memory/bank/catalog");
		check(
			catalog.status === 200 && (catalog.body.lines ?? []).includes("fixture 记忆库边界"),
			"GET /bank/catalog：MCP catalog",
			JSON.stringify(catalog.body.lines),
		);
	}
	await stopServer(serverA);
	serverA = null;

	// ── 实例 B：faux 只会调 recall → 工具真走 MCP recall ──
	const PORT_B = Number(process.env.PROBE_PORT_B ?? 8118);
	serverB = startServer(PORT_B, { LLM_FAUX_TOOL: "recall", LLM_FAUX_ARGS: '{"query":"旧事","limit":3}' });
	await waitForReady(PORT_B);
	console.log("\n[3] faux 模型：recall 工具真走 MCP");
	{
		const before = toolCalls("recall").length;
		const recalled = await chatUntilToolEnd(PORT_B, "帮我回忆一下旧事", "recall");
		check(
			(recalled.output ?? "").includes("fixture 命中正文"),
			"recall：返回外接库命中（renderPersonaAsk）",
			(recalled.output ?? "").slice(0, 80),
		);
		const calls = toolCalls("recall");
		check(calls.length > before, "recall：MCP server 收到 tools/call");
		check(calls.at(-1)?.args?.query === "旧事", "recall：query 透传", JSON.stringify(calls.at(-1)?.args));
	}
	await stopServer(serverB);
	serverB = null;

	// ── 实例 B2：faux 只会调 remember → 工具真走 MCP remember ──
	const PORT_B2 = Number(process.env.PROBE_PORT_B2 ?? 8119);
	serverB2 = startServer(PORT_B2, {
		LLM_FAUX_TOOL: "remember",
		LLM_FAUX_ARGS: '{"content":"住院的是我姥姥"}',
	});
	await waitForReady(PORT_B2);
	console.log("\n[4] faux 模型：remember 工具真走 MCP");
	{
		const before = toolCalls("remember").length;
		const remembered = await chatUntilToolEnd(PORT_B2, "记一下：住院的是我姥姥", "remember");
		check(
			(remembered.output ?? "").includes("已记住：住院的是我姥姥"),
			"remember：返回「已记住」",
			(remembered.output ?? "").slice(0, 100),
		);
		check(
			(remembered.output ?? "").includes("prop-fixture-1"),
			"remember：proposal_id → statementId 透传",
			(remembered.output ?? "").slice(0, 120),
		);
		const calls = toolCalls("remember");
		check(calls.length > before, "remember：MCP server 收到 tools/call");
		check(calls.at(-1)?.args?.body === "住院的是我姥姥", "remember：body 原话透传");
		check(calls.at(-1)?.args?.why === "用户让记住", "remember：固定 why");
	}
	await stopServer(serverB2);
	serverB2 = null;

	// ── 实例 A2：切回 builtin ──
	const PORT_A2 = Number(process.env.PROBE_PORT_A2 ?? 8120);
	serverA2 = startServer(PORT_A2);
	await waitForReady(PORT_A2);
	console.log("\n[5] 切回 builtin");
	{
		const switched = await api(PORT_A2, "/api/v1/agent/memory/bank", jsonInit("PUT", { active: "builtin" }));
		check(switched.status === 200 && switched.body.active === "builtin", "切回 builtin");
		const catalog = await api(PORT_A2, "/api/v1/agent/memory/bank/catalog");
		check(catalog.status === 400 && catalog.body.error === "bank_builtin", "builtin 时 catalog 400");
		const search = await api(
			PORT_A2,
			"/api/v1/agent/memory/bank/search",
			jsonInit("POST", { query: "旧事" }),
		);
		check(search.status === 400 && search.body.error === "bank_builtin", "builtin 时 search 400");
	}
	await stopServer(serverA2);
	serverA2 = null;

	// 把配置改回 active=external，验证回滚开关优先于文件。
	const rawConfig = JSON.parse(readFileSync(CONFIG, "utf8")) as Record<string, unknown>;
	rawConfig.active = "external";
	writeFileSync(CONFIG, `${JSON.stringify(rawConfig, null, 2)}\n`, "utf8");

	// ── 实例 A3：MEMORY_BANK_MCP=false 回滚 ──
	const PORT_A3 = Number(process.env.PROBE_PORT_A3 ?? 8121);
	serverA3 = startServer(PORT_A3, { MEMORY_BANK_MCP: "false" });
	await waitForReady(PORT_A3);
	console.log("\n[6] MEMORY_BANK_MCP=false 回滚");
	{
		const state = await api(PORT_A3, "/api/v1/agent/memory/bank");
		check(state.status === 200 && state.body.active === "builtin", "配置 active=external 仍强制 builtin");
		check(state.body.external?.status === "disabled", "external.status=disabled", state.body.external?.status);
		const search = await api(
			PORT_A3,
			"/api/v1/agent/memory/bank/search",
			jsonInit("POST", { query: "旧事" }),
		);
		check(search.status === 400 && search.body.error === "bank_builtin", "search 400 bank_builtin");
		const switchBack = await api(
			PORT_A3,
			"/api/v1/agent/memory/bank",
			jsonInit("PUT", { active: "external" }),
		);
		check(switchBack.status === 400 && switchBack.body.error === "bank_mcp_disabled", "切 external 被拒");
	}
	await stopServer(serverA3);
	serverA3 = null;
} catch (error) {
	failures += 1;
	console.error(`\n✗ 探针异常：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
} finally {
	await stopServer(serverA);
	await stopServer(serverB);
	await stopServer(serverB2);
	await stopServer(serverA2);
	await stopServer(serverA3);
	rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

console.log(failures === 0 ? "\n✓ 记忆库槽位探针全部通过" : `\n✗ 记忆库槽位探针有 ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
