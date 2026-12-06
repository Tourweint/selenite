import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

/**
 * 记忆库槽位端点（2026-12-05 改走 MCP）单测。
 *
 * 真挂 Hono + 真 HTTP（@hono/node-server 监听 127.0.0.1:0）+ 真 fixture MCP 子进程。
 * env 必须在动态 import `memory-api.ts`（会拉 `agent.ts`）之前设好——记忆引擎是模块级单例。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-memory-bank-api-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.MEMORY_PROPOSALS_PATH = join(root, "memory-proposals.json");
process.env.MEMORY_CONSOLIDATE_DIFF_PATH = join(root, "memory-consolidate-diff.json");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.ROUTINES_STATE_PATH = join(root, "routines.json");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.MEMORY_BANK_PATH = join(root, "memory-bank.json");
process.env.LLM_PROVIDER = "faux";
process.env.MEMORY_ENABLED = "true";
process.env.PERSONA_MEMORY_ENABLED = "true";
process.env.PERSONA_MEMORY_INJECT = "true";
process.env.PERSONA_WRITE_ENABLED = "true";
process.env.MEMORY_EXTRACT = "rule";
process.env.CHANCELLOR_ENABLED = "false";
process.env.COMPANIONS_ENABLED = "false";
delete process.env.MEMORY_BANK_MCP;

const FIXTURE = join(import.meta.dirname, "..", "scripts", "fixtures", "memory-bank-fixture.mjs");
const CONFIG = process.env.MEMORY_BANK_PATH;
const LOG = join(root, "fixture.log");
let seq = 0;

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
const { Hono } = await import("hono");
const { serve } = await import("@hono/node-server");
const { mountMemoryApi } = await import("./memory-api.ts");
const { closeMemoryBankMcp, resetMemoryBankCacheForTests, stopBankCatalogTimer } = await import(
	"./memory-bank.ts",
);

let apiEnabled = true;
const app = new Hono();
mountMemoryApi(app, { enabled: () => apiEnabled });
const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
if (!server.listening) await new Promise<void>((resolve) => server.once("listening", () => resolve()));
const PORT = (server.address() as AddressInfo).port;

after(async () => {
	stopBankCatalogTimer();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	// agent.ts 启动时可能排了一次目录预取（void 异步）：等它落地再收连接，
	// 否则进程会被遗留的 fixture 子进程挂住（package.json 的 test 带 force-exit，这里也尽量自然退出）。
	for (let attempt = 0; attempt < 5; attempt += 1) {
		resetMemoryBankCacheForTests();
		closeMemoryBankMcp();
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	try {
		rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
	} catch {
		/* Windows 上 SQLite 句柄可能还握着临时目录，交给系统清理 */
	}
});

afterEach(() => {
	apiEnabled = true;
	delete process.env.MEMORY_BANK_MCP;
	resetMemoryBankCacheForTests();
});

interface JsonResult {
	status: number;
	body: any;
}

async function api(path: string, init?: RequestInit): Promise<JsonResult> {
	const response = await fetch(`http://127.0.0.1:${PORT}${path}`, init);
	const text = await response.text();
	let body: any = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = text;
	}
	return { status: response.status, body };
}

function jsonInit(method: string, body: unknown): RequestInit {
	return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

interface FixtureServerOptions {
	log?: string;
	mode?: "normal" | "iserror" | "recall-error" | "no-tools" | "catalog-only" | "timeout";
	env?: Record<string, string>;
	command?: string;
}

function fixtureServer(options: FixtureServerOptions = {}): Record<string, unknown> {
	seq += 1;
	const env: Record<string, string> = { ...(options.env ?? {}) };
	if (options.log !== undefined) env.MEMORY_BANK_FIXTURE_LOG = options.log;
	if (options.mode !== undefined) env.MEMORY_BANK_FIXTURE_MODE = options.mode;
	return {
		id: "memory_lab",
		name: `memory-lab-${seq}`,
		transport: "stdio",
		command: options.command ?? process.execPath,
		args: options.command ? [] : [FIXTURE],
		env,
		headers: {},
	};
}

function clearConfig(): void {
	rmSync(CONFIG, { force: true });
	resetMemoryBankCacheForTests();
}

function writeLegacyConfig(): void {
	writeFileSync(
		CONFIG,
		`${JSON.stringify({
			v: 1,
			active: "external",
			external: { id: "bank_old", name: "旧库", root: root, ask: "ask.py", repair: "repair.py" },
			timeouts: { lightMs: 8000, askMs: 15000 },
		})}\n`,
		"utf8",
	);
	resetMemoryBankCacheForTests();
}

function readConfigFile(): any {
	return JSON.parse(readFileSync(CONFIG, "utf8"));
}

interface LogRow {
	pid: number;
	type: string;
	name?: string;
	args?: Record<string, unknown>;
}

function toolCalls(name: string): LogRow[] {
	if (!existsSync(LOG)) return [];
	return readFileSync(LOG, "utf8")
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => JSON.parse(line) as LogRow)
		.filter((row) => row.type === "tool" && row.name === name);
}

test("GET /bank：空态；接入 v2 后 external 视图掩码、capabilities、工具面恒为 recall/remember", async () => {
	clearConfig();
	const empty = await api("/api/v1/agent/memory/bank");
	assert.equal(empty.status, 200);
	assert.equal(empty.body.active, "builtin");
	assert.equal(empty.body.external, null);
	assert.deepEqual(empty.body.tools, ["recall", "remember"]);
	assert.equal(empty.body.legacy, false);

	const saved = await api(
		"/api/v1/agent/memory/bank/external",
		jsonInit("PUT", {
			server: fixtureServer({ log: LOG, env: { FIXTURE_TOKEN: "super-secret" } }),
			name: "探针库",
			vector: true,
		}),
	);
	assert.equal(saved.status, 200, JSON.stringify(saved.body));
	assert.equal(saved.body.ok, true);
	assert.equal(saved.body.external.name, "探针库");
	assert.equal(saved.body.external.vector, true);
	assert.equal(saved.body.bank.active, "builtin", "接入不自动切换");

	const state = await api("/api/v1/agent/memory/bank");
	assert.equal(state.status, 200);
	assert.equal(state.body.external.env.FIXTURE_TOKEN, "***");
	assert.ok(state.body.external.envKeys.includes("FIXTURE_TOKEN"));
	assert.equal(state.body.external.status, "ok");
	assert.equal(state.body.external.capabilities.read, true);
	assert.equal(state.body.external.capabilities.write, true);
	assert.ok(!JSON.stringify(state.body).includes("super-secret"), "任何投影都不得回 env 值");
});

test("GET /bank：读到 v1（root/ask/repair）→ legacy=true、external=null、active=builtin", async () => {
	clearConfig();
	writeLegacyConfig();
	const state = await api("/api/v1/agent/memory/bank");
	assert.equal(state.status, 200);
	assert.equal(state.body.legacy, true);
	assert.equal(state.body.external, null);
	assert.equal(state.body.active, "builtin");
});

test("POST /bank/probe：成功 / 失败 / 非法 / missing-env，且不落盘", async () => {
	clearConfig();
	const ok = await api(
		"/api/v1/agent/memory/bank/probe",
		jsonInit("POST", { server: fixtureServer({ log: LOG }) }),
	);
	assert.equal(ok.status, 200, JSON.stringify(ok.body));
	assert.equal(ok.body.ok, true);
	assert.equal(ok.body.status, "ok");
	assert.deepEqual(ok.body.tools.sort(), ["catalog", "get", "graph", "recall", "remember"]);
	assert.ok(ok.body.catalog.lines.some((line: string) => line.includes("events: 3")));
	assert.equal(existsSync(CONFIG), false, "probe 不落盘");

	const failed = await api(
		"/api/v1/agent/memory/bank/probe",
		jsonInit("POST", { server: fixtureServer({ command: "lifediary-definitely-missing-binary-xyz" }) }),
	);
	assert.equal(failed.status, 200);
	assert.equal(failed.body.ok, false);
	assert.equal(failed.body.status, "failed");

	const invalid = await api(
		"/api/v1/agent/memory/bank/probe",
		jsonInit("POST", { server: { id: "bad id", transport: "socket", command: "" } }),
	);
	assert.equal(invalid.status, 200);
	assert.equal(invalid.body.ok, false);
	assert.equal(invalid.body.status, "invalid");

	const missing = await api(
		"/api/v1/agent/memory/bank/probe",
		jsonInit("POST", {
			server: fixtureServer({ env: { NEEDS_THIS: "${LIFEDIARY_TEST_ENV_NOT_SET_XYZ}" } }),
		}),
	);
	assert.equal(missing.status, 200);
	assert.equal(missing.body.ok, false);
	assert.equal(missing.body.status, "missing_env");

	const badBody = await api("/api/v1/agent/memory/bank/probe", jsonInit("POST", {}));
	assert.equal(badBody.status, 400);
	assert.equal(badBody.body.error, "bad_request");
});

test("PUT /bank/external：探测通过才保存、不自动切换、vector 落盘、*** 保留旧值", async () => {
	clearConfig();
	const rejected = await api(
		"/api/v1/agent/memory/bank/external",
		jsonInit("PUT", { server: fixtureServer({ command: "lifediary-definitely-missing-binary-xyz" }) }),
	);
	assert.equal(rejected.status, 400);
	assert.equal(rejected.body.error, "probe_failed");
	assert.equal(existsSync(CONFIG), false, "探测失败不保存");

	const first = await api(
		"/api/v1/agent/memory/bank/external",
		jsonInit("PUT", {
			server: fixtureServer({ log: LOG, env: { FIXTURE_TOKEN: "real-secret" } }),
			name: "探针库",
			vector: true,
		}),
	);
	assert.equal(first.status, 200, JSON.stringify(first.body));
	assert.equal(first.body.external.vector, true);
	assert.equal(first.body.bank.active, "builtin", "保存不自动切换");
	let raw = readConfigFile();
	assert.equal(raw.external.vector, true);
	assert.equal(raw.external.env.FIXTURE_TOKEN, "real-secret");
	assert.equal(raw.active, "builtin");

	// 页面回传的是掩码：*** 必须保留旧值，不能把字面量写进配置。
	const second = await api(
		"/api/v1/agent/memory/bank/external",
		jsonInit("PUT", {
			server: fixtureServer({ log: LOG, env: { FIXTURE_TOKEN: "***" } }),
			name: "探针库",
		}),
	);
	assert.equal(second.status, 200, JSON.stringify(second.body));
	raw = readConfigFile();
	assert.equal(raw.external.env.FIXTURE_TOKEN, "real-secret", "*** 保留旧值");
	assert.equal(second.body.bank.active, "builtin");

	const badVector = await api(
		"/api/v1/agent/memory/bank/external",
		jsonInit("PUT", { server: fixtureServer(), vector: "yes" }),
	);
	assert.equal(badVector.status, 400);
	assert.equal(badVector.body.error, "bad_request");
});

test("PUT /bank：active 切换、timeouts 局部更新与 clamp、参数校验", async () => {
	clearConfig();
	const noExternal = await api(
		"/api/v1/agent/memory/bank",
		jsonInit("PUT", { active: "external" }),
	);
	assert.equal(noExternal.status, 400);
	assert.equal(noExternal.body.error, "no_external_bank");

	await api(
		"/api/v1/agent/memory/bank/external",
		jsonInit("PUT", { server: fixtureServer({ log: LOG }), vector: false }),
	);
	const switched = await api("/api/v1/agent/memory/bank", jsonInit("PUT", { active: "external" }));
	assert.equal(switched.status, 200, JSON.stringify(switched.body));
	assert.equal(switched.body.active, "external");

	const patched = await api(
		"/api/v1/agent/memory/bank",
		jsonInit("PUT", { timeouts: { lightMs: 1234 } }),
	);
	assert.equal(patched.status, 200);
	assert.deepEqual(patched.body.timeouts, { lightMs: 1234, askMs: 15000 }, "只改给了的字段");

	const clamped = await api(
		"/api/v1/agent/memory/bank",
		jsonInit("PUT", { timeouts: { lightMs: 100, askMs: 500 } }),
	);
	assert.equal(clamped.status, 200);
	assert.deepEqual(clamped.body.timeouts, { lightMs: 500, askMs: 1000 }, "越界收进边界");

	const empty = await api("/api/v1/agent/memory/bank", jsonInit("PUT", {}));
	assert.equal(empty.status, 400);
	assert.equal(empty.body.error, "bad_request");

	const badActive = await api("/api/v1/agent/memory/bank", jsonInit("PUT", { active: "remote" }));
	assert.equal(badActive.status, 400);
	assert.equal(badActive.body.error, "bad_active");

	const badTimeout = await api(
		"/api/v1/agent/memory/bank",
		jsonInit("PUT", { timeouts: { askMs: "15000" } }),
	);
	assert.equal(badTimeout.status, 400);
	assert.equal(badTimeout.body.error, "bad_request");
});

test("capabilities / catalog / search：真走 MCP recall（vector=true → hybrid），builtin 时 400", async () => {
	clearConfig();
	await api(
		"/api/v1/agent/memory/bank/external",
		jsonInit("PUT", { server: fixtureServer({ log: LOG }), vector: true }),
	);
	await api("/api/v1/agent/memory/bank", jsonInit("PUT", { active: "external" }));

	const catalog = await api("/api/v1/agent/memory/bank/catalog");
	assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
	assert.ok(catalog.body.lines.some((line: string) => line.includes("fixture 记忆库边界")));

	const search = await api(
		"/api/v1/agent/memory/bank/search",
		jsonInit("POST", { query: "旧事", limit: 5 }),
	);
	assert.equal(search.status, 200, JSON.stringify(search.body));
	assert.equal(search.body.count, 1);
	assert.equal(search.body.hits[0].id, "ev-1");
	assert.equal(search.body.hits[0].group, "event");
	assert.match(search.body.hits[0].text, /fixture 命中正文：旧事/);
	let [call] = toolCalls("recall");
	assert.equal(call.args?.mode, "hybrid", "vector=true → hybrid");
	assert.equal(call.args?.scope, "all");

	const state = await api("/api/v1/agent/memory/bank");
	assert.equal(state.body.external.status, "ok");
	assert.equal(state.body.external.capabilities.read, true);
	assert.equal(state.body.external.capabilities.write, true);
	assert.ok(state.body.external.tools.includes("recall"), "连接后缓存工具名");
	assert.ok(state.body.external.tools.includes("remember"));

	const clampedLimit = await api(
		"/api/v1/agent/memory/bank/search",
		jsonInit("POST", { query: "旧事", limit: 99 }),
	);
	assert.equal(clampedLimit.status, 200);
	[call] = toolCalls("recall").slice(-1);
	assert.equal(call.args?.limit, 20, "端点 limit 收进 1..20");

	const noQuery = await api("/api/v1/agent/memory/bank/search", jsonInit("POST", {}));
	assert.equal(noQuery.status, 400);
	assert.equal(noQuery.body.error, "bad_request");

	await api("/api/v1/agent/memory/bank", jsonInit("PUT", { active: "builtin" }));
	const builtinCatalog = await api("/api/v1/agent/memory/bank/catalog");
	assert.equal(builtinCatalog.status, 400);
	assert.equal(builtinCatalog.body.error, "bank_builtin");
	const builtinSearch = await api(
		"/api/v1/agent/memory/bank/search",
		jsonInit("POST", { query: "旧事" }),
	);
	assert.equal(builtinSearch.status, 400);
	assert.equal(builtinSearch.body.error, "bank_builtin");
});

test("search：MCP isError → 502 memory_unavailable（不回落内置库）", async () => {
	clearConfig();
	await api(
		"/api/v1/agent/memory/bank/external",
		jsonInit("PUT", { server: fixtureServer({ log: LOG, mode: "recall-error" }) }),
	);
	await api("/api/v1/agent/memory/bank", jsonInit("PUT", { active: "external" }));
	const search = await api(
		"/api/v1/agent/memory/bank/search",
		jsonInit("POST", { query: "旧事" }),
	);
	assert.equal(search.status, 502);
	assert.equal(search.body.error, "memory_unavailable");
	assert.match(search.body.message, /暂时查不了/);
});

test("DELETE /bank/external：在用先切 builtin；没有配置 → 404", async () => {
	clearConfig();
	await api(
		"/api/v1/agent/memory/bank/external",
		jsonInit("PUT", { server: fixtureServer({ log: LOG }) }),
	);
	await api("/api/v1/agent/memory/bank", jsonInit("PUT", { active: "external" }));

	const deleted = await api("/api/v1/agent/memory/bank/external", { method: "DELETE" });
	assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
	assert.equal(deleted.body.ok, true);
	assert.equal(deleted.body.deleted, "memory_lab");
	assert.equal(deleted.body.active, "builtin", "在用库删除前先切 builtin");

	const state = await api("/api/v1/agent/memory/bank");
	assert.equal(state.body.external, null);
	assert.equal(state.body.active, "builtin");

	const again = await api("/api/v1/agent/memory/bank/external", { method: "DELETE" });
	assert.equal(again.status, 404);
	assert.equal(again.body.error, "not_found");
});

test("MEMORY_BANK_MCP=false：GET 回 builtin、search/catalog 400、切 external 被拒", async () => {
	clearConfig();
	await api(
		"/api/v1/agent/memory/bank/external",
		jsonInit("PUT", { server: fixtureServer({ log: LOG }) }),
	);
	await api("/api/v1/agent/memory/bank", jsonInit("PUT", { active: "external" }));
	process.env.MEMORY_BANK_MCP = "false";

	const state = await api("/api/v1/agent/memory/bank");
	assert.equal(state.body.active, "builtin", "回滚开关强制 builtin");
	assert.equal(state.body.external.status, "disabled");

	const search = await api(
		"/api/v1/agent/memory/bank/search",
		jsonInit("POST", { query: "旧事" }),
	);
	assert.equal(search.status, 400);
	assert.equal(search.body.error, "bank_builtin");

	const catalog = await api("/api/v1/agent/memory/bank/catalog");
	assert.equal(catalog.status, 400);

	const switchBack = await api(
		"/api/v1/agent/memory/bank",
		jsonInit("PUT", { active: "external" }),
	);
	assert.equal(switchBack.status, 400);
	assert.equal(switchBack.body.error, "bank_mcp_disabled");
});

test("MEMORY_ENABLED=false：记忆库这组端点整组 404", async () => {
	clearConfig();
	apiEnabled = false;
	const requests: Array<[string, RequestInit?]> = [
		["/api/v1/agent/memory/bank"],
		["/api/v1/agent/memory/bank", jsonInit("PUT", { active: "builtin" })],
		["/api/v1/agent/memory/bank/probe", jsonInit("POST", { server: fixtureServer() })],
		["/api/v1/agent/memory/bank/external", jsonInit("PUT", { server: fixtureServer() })],
		["/api/v1/agent/memory/bank/external", { method: "DELETE" }],
		["/api/v1/agent/memory/bank/catalog"],
		["/api/v1/agent/memory/bank/search", jsonInit("POST", { query: "旧事" })],
	];
	for (const [path, init] of requests) {
		const response = await api(path, init);
		assert.equal(response.status, 404, `${path} 应 404`);
		assert.equal(response.body.error, "memory_disabled");
	}
});
