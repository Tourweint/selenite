import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import {
	bankAsk,
	bankAskLight,
	bankCatalog,
	bankReadable,
	bankWritable,
	bankWrite,
	memoryBankState,
	probeBank,
	readMemoryBankConfig,
	resetMemoryBankCacheForTests,
	setActiveBank,
	setExternalBank,
	setMemoryBankTimeouts,
} from "./memory-bank.ts";
import { resetToolPolicyCacheForTests } from "@lifediary/agent/tool-policy.ts";

/**
 * 记忆库槽位（2026-12-05 改走 MCP）单测。
 *
 * 真起 fixture MCP server 子进程（scripts/fixtures/memory-bank-fixture.mjs），不再 spawn
 * ask.py / repair.py。覆盖配置 v2 / v1 legacy / 掩码 / 超时 clamp / recall 参数与
 * evidence 映射 / 轻召回固定参数 / remember 提案 / catalog / 失败不回落 / 配置变更重建连接。
 *
 * 断言的"连接是否复用"看 fixture 日志里的 pid：同一配置连续调用 pid 不变，配置变更后
 * 下一次调用是新进程。日志只含工具名与参数（测试用，不是生产日志）。
 */

const ROOT = mkdtempSync(join(tmpdir(), "lifediary-memory-bank-"));
const FIXTURE = join(import.meta.dirname, "..", "scripts", "fixtures", "memory-bank-fixture.mjs");
let seq = 0;

after(() => {
	resetMemoryBankCacheForTests();
	rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

afterEach(() => {
	resetMemoryBankCacheForTests();
	resetToolPolicyCacheForTests();
});

interface FixtureServerOptions {
	log?: string;
	mode?: "normal" | "iserror" | "no-tools" | "catalog-only" | "timeout";
	env?: Record<string, string>;
}

function fixtureServer(options: FixtureServerOptions = {}): Record<string, unknown> {
	const env: Record<string, string> = { ...(options.env ?? {}) };
	if (options.log) env.MEMORY_BANK_FIXTURE_LOG = options.log;
	if (options.mode) env.MEMORY_BANK_FIXTURE_MODE = options.mode;
	return {
		id: "memory_lab",
		name: "memory-lab",
		transport: "stdio",
		command: process.execPath,
		args: [FIXTURE],
		env,
		headers: {},
	};
}

function paths(prefix = "bank"): { config: string; log: string; flags: string; policy: string } {
	seq += 1;
	const dir = join(ROOT, `${prefix}-${seq}`);
	mkdirSync(dir, { recursive: true });
	return {
		config: join(dir, "memory-bank.json"),
		log: join(dir, "fixture.log"),
		flags: join(dir, "agent-flags.json"),
		policy: join(dir, "tool-policy.json"),
	};
}

function envFor(p: ReturnType<typeof paths>, over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return {
		...process.env,
		MEMORY_BANK_PATH: p.config,
		AGENT_FLAGS_PATH: p.flags,
		TOOL_POLICY_PATH: p.policy,
		MEMORY_ENABLED: "true",
		PERSONA_MEMORY_ENABLED: "true",
		PERSONA_WRITE_ENABLED: "true",
		MEMORY_BANK_MCP: "",
		...over,
	};
}

interface ConfigInput {
	active?: "builtin" | "external";
	server?: Record<string, unknown>;
	vector?: boolean;
	timeouts?: { lightMs?: number; askMs?: number };
	legacy?: boolean;
}

function writeConfig(p: ReturnType<typeof paths>, input: ConfigInput = {}): string {
	const server = input.server ?? fixtureServer({ log: p.log });
	const body = input.legacy
		? {
				v: 1,
				active: input.active ?? "external",
				external: { id: "bank_old", name: "旧库", root: ROOT, ask: "ask.py", repair: "repair.py" },
				timeouts: input.timeouts ?? { lightMs: 6000, askMs: 20000 },
			}
		: {
				v: 2,
				active: input.active ?? "external",
				external: { ...server, vector: input.vector ?? false, origin: "user", addedAt: "2026-12-05T00:00:00+08:00" },
				timeouts: input.timeouts ?? { lightMs: 8000, askMs: 15000 },
			};
	writeFileSync(p.config, `${JSON.stringify(body, null, 2)}\n`, "utf8");
	resetMemoryBankCacheForTests();
	return p.config;
}

interface LogRow {
	pid: number;
	type: "start" | "list" | "tool";
	mode?: string;
	name?: string;
	names?: string[];
	args?: Record<string, unknown>;
}

function readLog(path: string): LogRow[] {
	try {
		return readFileSync(path, "utf8")
			.split(/\r?\n/)
			.filter(Boolean)
			.map((line) => JSON.parse(line) as LogRow);
	} catch {
		return [];
	}
}

function toolCalls(path: string, name: string): LogRow[] {
	return readLog(path).filter((row) => row.type === "tool" && row.name === name);
}

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
test("配置 v2：读 / 超时 clamp / env 与 headers 掩码 / 写入保留扩展字段", () => {
	const p = paths("v2");
	const server = fixtureServer({ log: p.log, env: { FIXTURE_TOKEN: "super-secret" } });
	writeFileSync(
		p.config,
		`${JSON.stringify({
			v: 2,
			active: "external",
			external: {
				...server,
				vector: true,
				origin: "user",
				addedAt: "2026-12-05T00:00:00+08:00",
				noteExtension: "keep-me",
			},
			timeouts: { lightMs: 10, askMs: 999_999 },
			customTopLevel: "keep-me-too",
		})}\n`,
		"utf8",
	);
	resetMemoryBankCacheForTests();
	const env = envFor(p);

	const config = readMemoryBankConfig(env);
	assert.equal(config.v, 2);
	assert.equal(config.active, "external");
	assert.equal(config.legacy, false);
	assert.equal(config.external?.id, "memory_lab");
	assert.equal(config.external?.vector, true);
	assert.deepEqual(config.timeouts, { lightMs: 500, askMs: 120_000 }, "10 → 500，999999 → 120000");

	const state = memoryBankState(env);
	assert.equal(state.active, "external");
	assert.equal(state.external?.env.FIXTURE_TOKEN, "***");
	assert.ok(state.external?.envKeys.includes("FIXTURE_TOKEN"));
	assert.ok(!JSON.stringify(state).includes("super-secret"), "视图里不得出现 env 值");

	const clamped = setMemoryBankTimeouts({ lightMs: 40_000, askMs: 900 }, env);
	assert.deepEqual(clamped.timeouts, { lightMs: 30_000, askMs: 1_000 }, "越界收进边界");

	const raw = JSON.parse(readFileSync(p.config, "utf8")) as Record<string, unknown>;
	assert.equal(raw.customTopLevel, "keep-me-too", "不认识的顶层字段原样保留");
	const rawExternal = raw.external as Record<string, unknown>;
	assert.equal(rawExternal.noteExtension, "keep-me", "external 扩展字段原样保留");
	assert.equal(rawExternal.vector, true);
	assert.deepEqual(raw.timeouts, { lightMs: 30_000, askMs: 1_000 });
});

test("配置 v1（root/ask/repair）：legacy 且不改写，超时仍可读", () => {
	const p = paths("v1");
	writeConfig(p, { legacy: true });
	const env = envFor(p);

	const config = readMemoryBankConfig(env);
	assert.equal(config.legacy, true);
	assert.equal(config.external, null, "v1 外接库视为不可用");
	assert.equal(config.active, "builtin");
	assert.deepEqual(config.timeouts, { lightMs: 6000, askMs: 20_000 });
	assert.equal(bankReadable(env), false);

	const saved = setMemoryBankTimeouts({ lightMs: 7000 }, env);
	assert.equal(saved.ok, true);
	const raw = JSON.parse(readFileSync(p.config, "utf8")) as {
		v: number;
		active: string;
		external: Record<string, unknown>;
		timeouts: Record<string, number>;
	};
	assert.equal(raw.v, 1, "不自动升级版本");
	assert.equal(raw.active, "external", "原文件的 active 原样保留");
	assert.equal(raw.external.root, ROOT, "旧 external 不删除、不改写");
	assert.equal(raw.external.ask, "ask.py");
	assert.deepEqual(raw.timeouts, { lightMs: 7000, askMs: 20_000 });
});

test("v2 但 external 非法：按 builtin 处理，external=null", () => {
	const p = paths("invalid");
	writeFileSync(
		p.config,
		`${JSON.stringify({
			v: 2,
			active: "external",
			external: { id: "bad_id!", transport: "socket", command: "", args: [], env: {}, headers: {} },
			timeouts: {},
		})}\n`,
		"utf8",
	);
	resetMemoryBankCacheForTests();
	const config = readMemoryBankConfig(envFor(p));
	assert.equal(config.external, null);
	assert.equal(config.active, "builtin");
	assert.equal(config.legacy, false);
});

test("MEMORY_BANK_MCP=false：强制 builtin，bankAsk 明确拒绝，切 external 也拒绝", async () => {
	const p = paths("rollback");
	writeConfig(p, { active: "external" });
	const env = envFor(p, { MEMORY_BANK_MCP: "false" });

	const state = memoryBankState(env);
	assert.equal(state.active, "builtin", "回滚开关优先于文件里的 active");
	assert.equal(state.external?.status, "disabled");

	const asked = await bankAsk("旧事", {}, { env });
	assert.equal(asked.ok, false);
	assert.match(asked.error ?? "", /已关闭/);

	const switched = setActiveBank("external", env);
	assert.equal(switched.ok, false);
	assert.equal(switched.error, "bank_mcp_disabled");
});

test("bankAsk：evidence → hits，且 recall 参数为 keyword + scope=all + limit", async () => {
	const p = paths("ask");
	writeConfig(p, { vector: false });
	const env = envFor(p);

	const result = await bankAsk("旧事", { limit: 7 }, { env });
	assert.equal(result.ok, true);
	assert.deepEqual(result.hits, [
		{
			id: "ev-1",
			date: "2026-01-02",
			text: "fixture 命中正文：旧事",
			kind: "event",
			source: "diary",
			group: "event",
		},
	]);

	const [call] = toolCalls(p.log, "recall");
	assert.ok(call, "fixture 应收到 recall");
	assert.deepEqual(call.args, {
		query: "旧事",
		scope: "all",
		mode: "keyword",
		limit: 7,
		date_from: "",
		date_to: "",
	});

	await bankAsk("旧事2", { limit: 99 }, { env });
	const calls = toolCalls(p.log, "recall");
	assert.equal(calls.at(-1)?.args?.limit, 30, "limit 收进 1..30");
});

test("bankAsk：vector=true → mode=hybrid", async () => {
	const p = paths("ask-hybrid");
	writeConfig(p, { vector: true });
	const env = envFor(p);

	const result = await bankAsk("旧事", {}, { env });
	assert.equal(result.ok, true);
	const [call] = toolCalls(p.log, "recall");
	assert.equal(call.args?.mode, "hybrid");
	assert.equal(call.args?.limit, 5, "缺省 limit 5");
});

test("bankAsk：tool-policy 的 recall.timeoutMs 覆盖配置里的 askMs", async () => {
	const p = paths("ask-policy");
	writeConfig(p, { timeouts: { lightMs: 8000, askMs: 15_000 }, server: fixtureServer({ log: p.log, mode: "timeout" }) });
	writeFileSync(p.policy, `${JSON.stringify({ v: 1, tools: { recall: { timeoutMs: 1000 } } })}\n`, "utf8");
	resetToolPolicyCacheForTests();
	const env = envFor(p, { TOOL_TIMEOUT_POLICY: "true" });

	const started = Date.now();
	const result = await bankAsk("旧事", {}, { env });
	const elapsed = Date.now() - started;
	assert.equal(result.ok, false);
	assert.equal(result.timedOut, true);
	assert.match(result.error ?? "", /超时/);
	assert.ok(elapsed < 8000, `应按 policy 的 1s 超时而不是 askMs 15s（实际 ${elapsed}ms）`);
});

test("bankAskLight：固定 keyword / limit=2 / 用 lightMs 超时（永不 hybrid）", async () => {
	const p = paths("light");
	writeConfig(p, { vector: true, timeouts: { lightMs: 8000, askMs: 15_000 } });
	let env = envFor(p);

	const result = await bankAskLight("想起一件旧事", { env });
	assert.equal(result.ok, true);
	const [call] = toolCalls(p.log, "recall");
	assert.equal(call.args?.mode, "keyword", "vector=true 也不许 hybrid");
	assert.equal(call.args?.limit, 2);
	assert.equal(call.args?.query, "想起一件旧事");

	// 超时用 lightMs（2s），不是 askMs（15s）。
	const p2 = paths("light-timeout");
	writeConfig(p2, {
		timeouts: { lightMs: 2000, askMs: 15_000 },
		server: fixtureServer({ log: p2.log, mode: "timeout" }),
	});
	env = envFor(p2);
	const started = Date.now();
	const timedOut = await bankAskLight("想起一件旧事", { env });
	const elapsed = Date.now() - started;
	assert.equal(timedOut.ok, false);
	assert.equal(timedOut.timedOut, true);
	assert.ok(elapsed < 9000, `应按 lightMs 2s 超时而不是 askMs 15s（实际 ${elapsed}ms）`);
});

test("bankWrite：remember 的 proposal_id → statementId；about 透传；校验与写开关", async () => {
	const p = paths("write");
	writeConfig(p);
	const env = envFor(p);

	const result = await bankWrite({ body: "住院的是我姥姥", why: "用户让记住", about: "2020-05" }, { env });
	assert.deepEqual(result, { ok: true, line: "已生成待批准提案", statementId: "prop-fixture-1" });
	const [call] = toolCalls(p.log, "remember");
	assert.deepEqual(call.args, { body: "住院的是我姥姥", why: "用户让记住", about: "2020-05" });

	const before = toolCalls(p.log, "remember").length;
	const emptyBody = await bankWrite({ body: "  ", why: "why" }, { env });
	assert.equal(emptyBody.ok, false);
	assert.match(emptyBody.error ?? "", /body 不能为空/);
	const emptyWhy = await bankWrite({ body: "原话", why: " " }, { env });
	assert.equal(emptyWhy.ok, false);
	assert.match(emptyWhy.error ?? "", /why 不能为空/);
	const tooLong = await bankWrite({ body: "字".repeat(501), why: "why" }, { env });
	assert.equal(tooLong.ok, false);
	assert.match(tooLong.error ?? "", /超过 500 字/);
	assert.equal(toolCalls(p.log, "remember").length, before, "校验失败不调用工具");

	const disabled = await bankWrite({ body: "原话", why: "why" }, { env: envFor(p, { PERSONA_WRITE_ENABLED: "false" }) });
	assert.equal(disabled.ok, false);
	assert.match(disabled.error ?? "", /写入未开启/);
});

test("只读库（只有 catalog）：bankWritable=false，bankWrite 明说没有 remember", async () => {
	const p = paths("readonly");
	writeConfig(p, { server: fixtureServer({ log: p.log, mode: "catalog-only" }) });
	const env = envFor(p);

	const catalog = await bankCatalog({ env });
	assert.equal(catalog.ok, true);
	assert.equal(bankWritable(env), false, "连接后缓存到工具名，缺 remember → 不可写");
	assert.equal(bankReadable(env), false, "缺 recall → 不可读");

	const wrote = await bankWrite({ body: "原话", why: "why" }, { env });
	assert.equal(wrote.ok, false);
	assert.match(wrote.error ?? "", /没有 remember/);
	assert.equal(toolCalls(p.log, "remember").length, 0);
});

test("bankCatalog：counts / layers / note → 文本行，并缓存（不重复调工具）", async () => {
	const p = paths("catalog");
	writeConfig(p);
	const env = envFor(p);

	const first = await bankCatalog({ env });
	assert.equal(first.ok, true);
	assert.ok(first.lines.includes("events: 3"));
	assert.ok(first.lines.includes("people: 2"));
	assert.ok(first.lines.includes("months: 4"));
	assert.ok(first.lines.includes("层：event / segment"));
	assert.ok(first.lines.includes("fixture 记忆库边界"));
	assert.ok(first.lines.length <= 20);

	const second = await bankCatalog({ env });
	assert.deepEqual(second.lines, first.lines);
	assert.equal(toolCalls(p.log, "catalog").length, 1, "10 分钟成功缓存，不重复调用");
});

test("bankCatalog：builtin / 读闸关闭时不连接、不抛", async () => {
	const p = paths("catalog-off");
	writeConfig(p, { active: "builtin" });
	const env = envFor(p);
	const builtin = await bankCatalog({ env });
	assert.equal(builtin.ok, false);
	assert.equal(builtin.error, "bank_builtin");
	assert.equal(readLog(p.log).length, 0, "builtin 不该起进程");

	writeConfig(p, { active: "external" });
	const gated = await bankCatalog({ env: envFor(p, { PERSONA_MEMORY_ENABLED: "false" }) });
	assert.equal(gated.ok, false);
	assert.match(gated.error ?? "", /PERSONA_MEMORY_ENABLED=false/);
	assert.equal(readLog(p.log).length, 0, "读闸关闭不该起进程");
});

test("失败不回落内置库：isError / 连接失败都 ok=false，且不产出 hits", async () => {
	const p = paths("iserror");
	writeConfig(p, { server: fixtureServer({ log: p.log, mode: "iserror" }) });
	const env = envFor(p);

	const asked = await bankAsk("旧事", {}, { env });
	assert.equal(asked.ok, false);
	assert.equal(asked.hits, undefined);
	assert.match(asked.error ?? "", /fixture failure/);

	const wrote = await bankWrite({ body: "原话", why: "why" }, { env });
	assert.equal(wrote.ok, false);
	assert.match(wrote.error ?? "", /fixture failure/);

	const p2 = paths("dead");
	writeConfig(p2, {
		server: {
			id: "dead",
			name: "dead",
			transport: "stdio",
			command: "lifediary-definitely-missing-binary-xyz",
			args: [],
			env: {},
			headers: {},
		},
	});
	const dead = await bankAsk("旧事", {}, { env: envFor(p2) });
	assert.equal(dead.ok, false);
	assert.equal(dead.hits, undefined);
	assert.match(dead.error ?? "", /不可用|失败/);
});

test("probeBank：成功 / 非法 / missing-env / 缺工具 / no-tools，且不落盘", async () => {
	const p = paths("probe");
	const env = envFor(p);

	const ok = await probeBank(fixtureServer({ log: p.log }), { env });
	assert.equal(ok.ok, true);
	assert.equal(ok.status, "ok");
	assert.deepEqual(ok.tools.sort(), ["catalog", "get", "graph", "recall", "remember"]);
	assert.ok(ok.catalog?.lines.some((line) => line.includes("events: 3")));
	assert.equal(readLog(p.log).filter((row) => row.type === "start").length, 1, "probe 只起一个临时进程");

	const invalid = await probeBank({ id: "bad id", transport: "stdio", command: "" }, { env });
	assert.equal(invalid.ok, false);
	assert.equal(invalid.status, "invalid");

	const missing = await probeBank(fixtureServer({ env: { NEEDS_THIS: "${LIFEDIARY_TEST_ENV_NOT_SET_XYZ}" } }), {
		env,
	});
	assert.equal(missing.ok, false);
	assert.equal(missing.status, "missing_env");

	const catalogOnly = await probeBank(fixtureServer({ mode: "catalog-only" }), { env });
	assert.equal(catalogOnly.ok, false);
	assert.equal(catalogOnly.status, "missing_tool");
	assert.deepEqual(catalogOnly.tools, ["catalog"]);

	const noTools = await probeBank(fixtureServer({ mode: "no-tools" }), { env });
	assert.equal(noTools.ok, false);
	assert.equal(noTools.status, "failed");
	assert.deepEqual(noTools.tools, []);

	assert.throws(() => readFileSync(p.config, "utf8"), "probe 不落盘");
});

test("配置变更后连接重建；同配置连续调用复用同一子进程", async () => {
	const p = paths("rebuild");
	writeConfig(p);
	const env = envFor(p);

	const first = await bankAsk("第一次", {}, { env });
	assert.equal(first.ok, true);
	const firstPid = toolCalls(p.log, "recall")[0]?.pid;
	assert.ok(firstPid);

	const second = await bankAsk("第二次", {}, { env });
	assert.equal(second.ok, true);
	assert.equal(toolCalls(p.log, "recall")[1]?.pid, firstPid, "同配置复用连接");

	const saved = await setExternalBank({ server: fixtureServer({ log: p.log }) }, { env });
	assert.equal(saved.ok, true, "重新保存同一 server 也要成功");
	assert.equal(saved.active, "external", "不自动切换（本来就在 external）");

	const third = await bankAsk("第三次", {}, { env });
	assert.equal(third.ok, true);
	const thirdPid = toolCalls(p.log, "recall")[2]?.pid;
	assert.notEqual(thirdPid, firstPid, "配置变更后下一次调用重建连接");
});

test("外接库配置有效但缺 env：状态 missing_env，bankAsk / bankWrite 明说缺哪个变量", async () => {
	const p = paths("missing-env");
	writeConfig(p, {
		server: fixtureServer({ log: p.log, env: { NEEDS_THIS: "${LIFEDIARY_TEST_ENV_NOT_SET_XYZ}" } }),
	});
	const env = envFor(p);

	const state = memoryBankState(env);
	assert.equal(state.external?.status, "missing_env");
	assert.deepEqual(state.external?.missingEnv, ["LIFEDIARY_TEST_ENV_NOT_SET_XYZ"]);
	assert.equal(state.external?.capabilities.read, false);
	assert.equal(state.external?.capabilities.write, false);

	const asked = await bankAsk("旧事", {}, { env });
	assert.equal(asked.ok, false);
	assert.match(asked.error ?? "", /缺少环境变量/);
	assert.equal(readLog(p.log).length, 0, "缺 env 不该起进程");
});
