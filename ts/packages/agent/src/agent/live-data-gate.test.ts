import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import {
	ALLOW_LIVE_DATA_ENV,
	DEFAULT_AGENT_DB_PATH,
	LIVE_DATA_GATE_ERROR_PREFIX,
	assertLiveDataAllowed,
	isTestProcess,
	liveDataAllowed,
	liveDataGateVerdict,
} from "./live-data-gate.ts";

/**
 * 测试闸门（2026-12-07 方案《会话库编号冲突》D1）钉住的口径：
 *   - 测试进程 + 默认相对路径 → 拦下，文案说清「为什么 / 去设 AGENT_DB_PATH / 确需真实数据设豁免」并带库路径；
 *   - 显式 AGENT_DB_PATH（指到别处）→ 放行；豁免开关 → 放行；非测试进程 → 放行；
 *   - env 设了但实际库路径仍是默认（模块加载后才改 env / 显式指回默认值）→ 照样拦；
 *   - 接线：`openHarness()` 第一行就是闸门。
 *
 * 全部喂入参，不读盘、不起 Harness。唯一调用 `openHarness()` 的用例只在拦下路径上走
 * （闸门先于一切，库 / MCP 子进程都不会拉起）。
 */

type Env = Record<string, string | undefined>;

const CWD = "D:/repo/ts/apps/server";
const TMP_DB = "C:/Users/someone/AppData/Local/Temp/lifediary-x/agent.sqlite";

/** 与 `shared.ts` 的 `DB_PATH` 同一式子：没设 AGENT_DB_PATH 就是默认相对路径。 */
function dbPathOf(env: Env): string {
	return env.AGENT_DB_PATH?.trim() || DEFAULT_AGENT_DB_PATH;
}

function verdictOf(env: Env) {
	return liveDataGateVerdict({ env, dbPath: dbPathOf(env), cwd: CWD });
}

test("测试进程 + 默认相对路径 → 拦下；文案带库路径并说清三件事", () => {
	const verdict = verdictOf({ NODE_TEST_CONTEXT: "child-v8" });
	assert.equal(verdict.ok, false);
	if (verdict.ok) return;
	const reason = verdict.reason;
	assert.ok(reason.startsWith(LIVE_DATA_GATE_ERROR_PREFIX), "稳定前缀，日志 / 单测按它认");
	assert.ok(reason.includes("测试进程不许打开仓库真实的会话库"), "① 说清为什么");
	assert.ok(reason.includes("AGENT_DB_PATH") && reason.includes("临时目录"), "② 去设 AGENT_DB_PATH 指到临时目录");
	assert.ok(reason.includes(`${ALLOW_LIVE_DATA_ENV}=1`), "③ 确需真实数据设豁免开关");
	// 路径按 cwd 解析成绝对路径，照着就能找到是哪个库。
	assert.ok(reason.includes(resolve(CWD, DEFAULT_AGENT_DB_PATH)), "带库路径");
	assert.equal(isTestProcess({ NODE_TEST_CONTEXT: "child-v8" }), true);
	assert.equal(liveDataAllowed({ NODE_TEST_CONTEXT: "child-v8" }), false);
	assert.throws(
		() => assertLiveDataAllowed({ env: { NODE_TEST_CONTEXT: "child-v8" }, dbPath: DEFAULT_AGENT_DB_PATH, cwd: CWD }),
		(error: unknown) => error instanceof Error && error.message.startsWith(LIVE_DATA_GATE_ERROR_PREFIX),
	);
});

test("显式 AGENT_DB_PATH（指到临时目录）→ 放行", () => {
	const verdict = verdictOf({ NODE_TEST_CONTEXT: "child-v8", AGENT_DB_PATH: `  ${TMP_DB}  ` });
	assert.deepEqual(verdict, { ok: true });
	assert.doesNotThrow(() =>
		assertLiveDataAllowed({ env: { NODE_TEST_CONTEXT: "child-v8", AGENT_DB_PATH: TMP_DB }, dbPath: TMP_DB, cwd: CWD }),
	);
});

test("豁免开关 LIFEDIARY_ALLOW_LIVE_DATA=true / 1 / on → 放行；其它值不豁免", () => {
	for (const value of ["1", "true", "on", " TRUE ", "On"]) {
		assert.deepEqual(verdictOf({ NODE_TEST_CONTEXT: "child-v8", [ALLOW_LIVE_DATA_ENV]: value }), { ok: true }, value);
	}
	for (const value of ["", "0", "false", "off", "yes", "tru", "2"]) {
		assert.equal(verdictOf({ NODE_TEST_CONTEXT: "child-v8", [ALLOW_LIVE_DATA_ENV]: value }).ok, false, `不豁免：${value}`);
	}
});

test("非测试进程（没设 NODE_TEST_CONTEXT，或设成空串）→ 放行", () => {
	assert.deepEqual(verdictOf({}), { ok: true }, "live 服务：默认相对路径就是它该开的库");
	assert.deepEqual(verdictOf({ NODE_TEST_CONTEXT: "" }), { ok: true });
	assert.deepEqual(verdictOf({ NODE_TEST_CONTEXT: "   " }), { ok: true });
	assert.deepEqual(verdictOf({ NODE_TEST_CONTEXT: undefined }), { ok: true });
});

test("env 设了但实际库路径仍是默认（加载后才改 env / 显式指回默认值）→ 照样拦", () => {
	// `shared.ts` 的 DB_PATH 是加载时捕获的常量：之后才把 AGENT_DB_PATH 改成临时路径，
	// 实际要打开的还是默认相对路径。闸门看的是「实际库路径」，不看 env 说了什么。
	const late = liveDataGateVerdict({
		env: { NODE_TEST_CONTEXT: "child-v8", AGENT_DB_PATH: TMP_DB },
		dbPath: DEFAULT_AGENT_DB_PATH,
		cwd: CWD,
	});
	assert.equal(late.ok, false);
	if (!late.ok) {
		assert.ok(late.reason.includes(TMP_DB), "文案如实带出 env 里设的值");
		assert.ok(late.reason.includes(`默认的 ${DEFAULT_AGENT_DB_PATH}`), "并点明实际仍是默认路径");
	}

	// 显式把 AGENT_DB_PATH 指回默认值 = 还是要开 live 库：要放行请用豁免开关。
	assert.equal(verdictOf({ NODE_TEST_CONTEXT: "child-v8", AGENT_DB_PATH: DEFAULT_AGENT_DB_PATH }).ok, false);
	assert.equal(
		verdictOf({ NODE_TEST_CONTEXT: "child-v8", AGENT_DB_PATH: DEFAULT_AGENT_DB_PATH, [ALLOW_LIVE_DATA_ENV]: "1" }).ok,
		true,
	);
});

test("接线：openHarness() 第一行就是闸门（源码顺序），取锁在开库之前", () => {
	const source = readFileSync(new URL("./lifecycle-harness.ts", import.meta.url), "utf8");
	const head = source.indexOf("async function openHarness(): Promise<Harness> {");
	assert.ok(head >= 0, "没找到 openHarness()");
	const body = source.slice(head);
	const gate = body.indexOf("assertLiveDataAllowed(");
	const lock = body.indexOf("acquireSessionDbLock(DB_PATH)");
	const open = body.indexOf("openNodeSqliteStorage(DB_PATH)");
	assert.ok(gate >= 0, "openHarness 里要有闸门调用");
	assert.ok(lock >= 0, "openHarness 里要取会话库锁");
	assert.ok(open >= 0, "openHarness 里要打开会话库");
	assert.ok(gate < lock && lock < open, "顺序：闸门 → 取锁 → 开库");
	// 闸门之前不许有任何动作（注释除外）。
	const beforeGate = body.slice("async function openHarness(): Promise<Harness> {".length, gate);
	assert.equal(
		beforeGate
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line !== "" && !line.startsWith("//")).length,
		0,
		"闸门必须是 openHarness 的第一条语句",
	);
	// 闸门与开库之间只有读配置 / 取锁 / 建目录，不许夹带会拉起副作用的调用。
	assert.equal(/Harness\.open|loadMcpTools|harness\.resume/.test(body.slice(0, open)), false);
});

test("接线：测试进程里没设 AGENT_DB_PATH 时，openHarness() 在第一行就被拦下", async (t) => {
	if (!process.env.NODE_TEST_CONTEXT) {
		t.skip("只在 node --test 的子进程里跑（闸门只认测试进程）");
		return;
	}
	const savedDbPath = process.env.AGENT_DB_PATH;
	const savedAllow = process.env[ALLOW_LIVE_DATA_ENV];
	// 不论外面怎么设，都按「测试进程 + 没设 AGENT_DB_PATH + 没豁免」来调：
	// 这三条同时成立时闸门必拦，openHarness() 走不到读配置 / 取锁 / 开库那几行。
	delete process.env.AGENT_DB_PATH;
	delete process.env[ALLOW_LIVE_DATA_ENV];
	try {
		const { openHarness } = await import("./lifecycle-harness.ts");
		await assert.rejects(
			() => openHarness(),
			(error: unknown) => error instanceof Error && error.message.startsWith(LIVE_DATA_GATE_ERROR_PREFIX),
			"应当被闸门拦下，而不是去打开库",
		);
	} finally {
		if (savedDbPath === undefined) delete process.env.AGENT_DB_PATH;
		else process.env.AGENT_DB_PATH = savedDbPath;
		if (savedAllow === undefined) delete process.env[ALLOW_LIVE_DATA_ENV];
		else process.env[ALLOW_LIVE_DATA_ENV] = savedAllow;
	}
});
