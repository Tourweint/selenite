import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import {
	EXTERNAL_BANK_CATALOG_TITLE,
	personaCatalogTrim,
	personaInjectGatesClosed,
	personaLightRecall,
	resetPersonaLightRecallForTests,
} from "@lifediary/agent/persona-inject.ts";
import { resetMemoryBankCacheForTests } from "./memory-bank.ts";
import { memoryLightTimeoutMs, resetToolPolicyCacheForTests } from "@lifediary/agent/tool-policy.ts";
import type { PersonaAskResult, PersonaHit } from "@lifediary/core/bank-types";

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();

/**
 * 一生记忆库外挂注入（2026-12-05 轻召回改注入 retrieve 回调）单测。
 *
 * 不再 spawn ask.py：闸门仍读真实槽位配置（v2 external），检索本身是注入的回调；
 * 覆盖前置过滤 / 节流 / 单飞 / 参数 / 相关性 / echo / 去重 / 限额 / 失败静默 / 目录裁剪。
 */

const ROOT = mkdtempSync(join(tmpdir(), "lifediary-persona-inject-"));
const FLAGS = join(ROOT, "agent-flags.json");
const POLICY = join(ROOT, "tool-policy.json");

function writeBankConfig(name: string, active: "builtin" | "external"): string {
	const path = join(ROOT, name);
	writeFileSync(
		path,
		`${JSON.stringify({
			v: 2,
			active,
			external:
				active === "external"
					? {
							// 闸门只校验配置可用性；http 形态不需要 command，检索回调是注入的，
							// 本文件不 spawn 任何进程。
							id: "memory_lab",
							name: "memory-lab",
							transport: "http",
							url: "http://127.0.0.1:9/mcp",
							env: {},
							headers: {},
							vector: false,
							origin: "user",
							addedAt: "2026-12-05T00:00:00+08:00",
						}
					: null,
			timeouts: { lightMs: 8000, askMs: 15000 },
		})}\n`,
		"utf8",
	);
	return path;
}

const EXTERNAL_CONFIG = writeBankConfig("bank-external.json", "external");
const BUILTIN_CONFIG = writeBankConfig("bank-builtin.json", "builtin");

function envFor(over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return {
		...process.env,
		MEMORY_BANK_PATH: EXTERNAL_CONFIG,
		AGENT_FLAGS_PATH: FLAGS,
		TOOL_POLICY_PATH: POLICY,
		MEMORY_ENABLED: "true",
		PERSONA_MEMORY_ENABLED: "true",
		PERSONA_MEMORY_INJECT: "true",
		PERSONA_WRITE_ENABLED: "true",
		MEMORY_BANK_MCP: "",
		...over,
	};
}

after(() => {
	resetMemoryBankCacheForTests();
	rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

afterEach(() => {
	resetPersonaLightRecallForTests();
	resetMemoryBankCacheForTests();
	resetToolPolicyCacheForTests();
});

interface RetrieveCall {
	text: string;
	options: { limit?: number };
}

function recordingRetrieve(
	hits: PersonaHit[],
	calls: RetrieveCall[],
): (text: string, options: { limit?: number }) => Promise<PersonaAskResult> {
	return async (text, options) => {
		calls.push({ text, options });
		return { ok: true, question: text, hits };
	};
}

function relevantHit(id: string, text: string, why = "时间锁定"): PersonaHit {
	return { id, date: "2026-01-02", text, kind: "event", source: "diary", group: "event", why };
}

test("闸门：PERSONA_MEMORY_INJECT / PERSONA_MEMORY_ENABLED / 槽位 external / MEMORY_BANK_MCP 任一关都不检索", async () => {
	const text = "今天天气不错";
	const cases: Array<[string, NodeJS.ProcessEnv]> = [
		["总闸关", envFor({ PERSONA_MEMORY_INJECT: "false" })],
		["读闸关", envFor({ PERSONA_MEMORY_ENABLED: "false" })],
		["槽位 builtin", envFor({ MEMORY_BANK_PATH: BUILTIN_CONFIG })],
		["MCP 回滚", envFor({ MEMORY_BANK_MCP: "false" })],
	];
	for (const [label, env] of cases) {
		const calls: RetrieveCall[] = [];
		const lines = await personaLightRecall(text, {
			conversationId: label,
			env,
			retrieve: recordingRetrieve([relevantHit("h1", "今天天气确实晴朗")], calls),
		});
		assert.deepEqual(lines, [], `${label} 应静默空`);
		assert.equal(calls.length, 0, `${label} 不该调用 retrieve`);
		assert.equal(personaInjectGatesClosed(env), true);
	}

	const calls: RetrieveCall[] = [];
	const lines = await personaLightRecall("今天天气不错", {
		conversationId: "open",
		env: envFor(),
		retrieve: recordingRetrieve([relevantHit("h1", "今天天气确实晴朗")], calls),
	});
	assert.equal(personaInjectGatesClosed(envFor()), false);
	assert.equal(calls.length, 1);
	assert.equal(lines.length, 1);
});

test("有效汉字门槛：少于 6 个不检索；正好 6 个放行", async () => {
	const calls: RetrieveCall[] = [];
	const retrieve = recordingRetrieve([relevantHit("h1", "今天天气确实晴朗")], calls);
	assert.deepEqual(
		await personaLightRecall("今天天气不", { conversationId: 1, env: envFor(), retrieve }),
		[],
	);
	assert.deepEqual(
		await personaLightRecall("hello world 123", { conversationId: 2, env: envFor(), retrieve }),
		[],
	);
	assert.equal(calls.length, 0);

	const lines = await personaLightRecall("今天天气不错", { conversationId: 3, env: envFor(), retrieve });
	assert.equal(calls.length, 1);
	assert.equal(lines.length, 1);
});

test("60s 节流：同一会话 60s 内命中缓存；跨 60s 重新检索；不同会话各记各的", async () => {
	let now = 1_000_000;
	const calls: RetrieveCall[] = [];
	const retrieve = recordingRetrieve([relevantHit("h1", "今天天气确实晴朗")], calls);
	const options = { conversationId: 7, env: envFor(), retrieve, now: () => now };

	const first = await personaLightRecall("今天天气不错", options);
	assert.equal(calls.length, 1);
	now += 30_000;
	const cached = await personaLightRecall("今天天气不错", options);
	assert.equal(calls.length, 1, "60s 内不重复检索");
	assert.deepEqual(cached, first);

	now += 31_000;
	await personaLightRecall("今天天气不错", options);
	assert.equal(calls.length, 2, "超过 60s 重新检索");

	now += 1_000;
	await personaLightRecall("今天天气不错", { ...options, conversationId: 8 });
	assert.equal(calls.length, 3, "节流按会话记账");
});

test("单飞：同一会话并发调用只发一次 retrieve", async () => {
	const calls: RetrieveCall[] = [];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const retrieve = async (text: string, options: { limit?: number }) => {
		calls.push({ text, options });
		await gate;
		return { ok: true, question: text, hits: [relevantHit("h1", "今天天气确实晴朗")] };
	};
	const first = personaLightRecall("今天天气不错", { conversationId: 9, env: envFor(), retrieve });
	const second = personaLightRecall("今天天气不错", { conversationId: 9, env: envFor(), retrieve });
	release();
	const [a, b] = await Promise.all([first, second]);
	assert.equal(calls.length, 1);
	assert.deepEqual(a, b);
});

test("参数与渲染：limit=2；行格式 `- 日期 正文（组 · 来源）`", async () => {
	const calls: RetrieveCall[] = [];
	const lines = await personaLightRecall("今天天气不错", {
		conversationId: 10,
		env: envFor(),
		retrieve: recordingRetrieve([relevantHit("h1", "今天天气确实晴朗")], calls),
	});
	assert.equal(calls[0]?.options.limit, 2);
	assert.equal(lines.length, 1);
	assert.match(lines[0]!, /^- 2026-01-02 今天天气确实晴朗（event · diary）$/);
});

test("相关性门槛：只拦 why=关键词命中 且正文没有内容词命中的条目", async () => {
	const calls: RetrieveCall[] = [];
	const lines = await personaLightRecall("今天天气不错", {
		conversationId: 11,
		env: envFor(),
		retrieve: recordingRetrieve(
			[
				relevantHit("noise", "股票账户密码是另一个", "关键词命中"),
				relevantHit("topic", "今天天气确实晴朗", "关键词命中"),
				relevantHit("time", "股票账户密码是另一个", "时间锁定"),
			],
			calls,
		),
	});
	assert.equal(lines.length, 2);
	assert.ok(lines.some((line) => line.includes("今天天气确实晴朗")));
	assert.equal(
		lines.filter((line) => line.includes("股票账户密码是另一个")).length,
		1,
		"关键词噪声被拦；时间锁那条同正文保留（两条同类才去重）",
	);
});

test("echo 去重：正文包含 query 或近重复的条目不注回", async () => {
	const calls: RetrieveCall[] = [];
	const lines = await personaLightRecall("去年在杭州住院", {
		conversationId: 12,
		env: envFor(),
		retrieve: recordingRetrieve(
			[
				relevantHit("echo1", "去年在杭州住院"),
				relevantHit("echo2", "去年在杭州住院治疗"),
				relevantHit("fresh", "姥姥的病历还在抽屉里"),
			],
			calls,
		),
	});
	assert.deepEqual(lines, ["- 2026-01-02 姥姥的病历还在抽屉里（event · diary）"]);
});

test("限额：最多 3 条；单行 ≤120 字；总长 ≤800", async () => {
	const long = "姥".repeat(300);
	const calls: RetrieveCall[] = [];
	const lines = await personaLightRecall("今天天气不错", {
		conversationId: 14,
		env: envFor(),
		retrieve: recordingRetrieve(
			[
				relevantHit("1", `${long}一`),
				relevantHit("2", `${long}二`),
				relevantHit("3", `${long}三`),
				relevantHit("4", `${long}四`),
				relevantHit("5", `${long}五`),
			],
			calls,
		),
	});
	assert.equal(lines.length, 3, "最多 3 条");
	for (const line of lines) {
		assert.ok(line.length <= 120, `单行 ≤120（实际 ${line.length}）`);
		assert.ok(line.includes("…（"), "超长正文截断带省略号（省略号后接组标注）");
	}
	assert.ok(lines.reduce((sum, line) => sum + line.length, 0) <= 800);
});

test("失败静默：retrieve 抛错 / ok:false / 空命中都返回 []，且失败也按 60s 记账", async () => {
	let now = 2_000_000;
	const throwing = await personaLightRecall("今天天气不错", {
		conversationId: 15,
		env: envFor(),
		retrieve: async () => {
			throw new Error("boom");
		},
	});
	assert.deepEqual(throwing, []);

	const failing = await personaLightRecall("今天天气不错", {
		conversationId: 16,
		env: envFor(),
		retrieve: async (text) => ({ ok: false, question: text, error: "down" }),
	});
	assert.deepEqual(failing, []);

	const empty = await personaLightRecall("今天天气不错", {
		conversationId: 17,
		env: envFor(),
		retrieve: async (text) => ({ ok: true, question: text, hits: [] }),
	});
	assert.deepEqual(empty, []);

	let calls = 0;
	const options = {
		conversationId: 18,
		env: envFor(),
		now: () => now,
		retrieve: async () => {
			calls += 1;
			throw new Error("boom");
		},
	};
	await personaLightRecall("今天天气不错", options);
	now += 30_000;
	await personaLightRecall("今天天气不错", options);
	assert.equal(calls, 1, "失败结果在 60s 内也不重复撞坏库");
});

test("personaCatalogTrim：预算内原样；超预算先砍空月行；还超则硬截断", () => {
	assert.equal(personaCatalogTrim(["a", "b"]), "a\nb");

	const withGap = ["a".repeat(300), `空月2022-03：0 条${"x".repeat(180)}`, "b".repeat(200)];
	const trimmed = personaCatalogTrim(withGap);
	assert.ok(!trimmed.includes("空月"), "先砍空月行");
	assert.equal(trimmed.length, 501, "砍完预算内 = 原样 join（含换行）");

	const hard = ["甲".repeat(300), "乙".repeat(300), "丙".repeat(300)];
	const truncated = personaCatalogTrim(hard);
	assert.equal(truncated.length, 600);
	assert.ok(truncated.endsWith("…"));

	assert.equal(personaCatalogTrim(["一二三四五六七八九十"], 5), "一二三四…");
	assert.ok(EXTERNAL_BANK_CATALOG_TITLE.includes("recall"));
});

test("memoryLightTimeoutMs：策略关回 legacy；策略开沿用 legacy、显式覆盖生效", () => {
	const envOn = envFor({ TOOL_TIMEOUT_POLICY: "true" });
	const policyPath = join(ROOT, "tool-policy.json");
	writeFileSync(policyPath, `${JSON.stringify({ v: 1 })}\n`, "utf8");
	resetToolPolicyCacheForTests();
	assert.equal(memoryLightTimeoutMs(6000, envOn), 6000, "策略开、没配 → 沿用 legacy（配置里的 lightMs）");

	writeFileSync(
		policyPath,
		`${JSON.stringify({ v: 1, injections: { memoryLight: { timeoutMs: 2500 } } })}\n`,
		"utf8",
	);
	resetToolPolicyCacheForTests();
	assert.equal(memoryLightTimeoutMs(6000, envOn), 2500);

	assert.equal(
		memoryLightTimeoutMs(6000, envFor({ TOOL_TIMEOUT_POLICY: "false" })),
		6000,
		"策略关 = 原样返回 legacy",
	);
});
