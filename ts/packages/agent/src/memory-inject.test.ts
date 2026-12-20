/**
 * 记忆注入预算开关（2026-11-15 追加批）：解析口径与边界。
 *
 * 这两条的关键性质是"填错不会把能力弄没"：非法值回落默认、越界 clamp 到边界，
 * 而不是关掉注入；要关记忆是 MEMORY_ENABLED=false，不在这层的语义里。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryStore, MemoryEngine } from "@lifediary/memory";
import {
	MEMORY_INJECT_DEFAULTS,
	MEMORY_RELEVANCE_HINT,
	appendMemoryRelevanceHint,
	memoryInjectDedupeEnabled,
	memoryInjectKeywordGateEnabled,
	memoryInjectLimit,
	memoryInjectMaxChars,
	memoryInjectPrefMax,
	memoryInjectTraceEnabled,
	memoryRelevanceHintEnabled,
} from "./memory-inject.ts";

const env = (pairs: Record<string, string> = {}): NodeJS.ProcessEnv =>
	pairs as unknown as NodeJS.ProcessEnv;

test("注入预算：缺省放宽到 16 条 / 2000 字", () => {
	assert.equal(memoryInjectLimit(env()), 16);
	assert.equal(memoryInjectMaxChars(env()), 2000);
	assert.equal(memoryInjectPrefMax(env()), 6);
	assert.equal(MEMORY_INJECT_DEFAULTS.limit, 16);
	assert.equal(MEMORY_INJECT_DEFAULTS.maxChars, 2000);
	assert.equal(MEMORY_INJECT_DEFAULTS.prefMax, 6);
});

test("偏好条数上限：MEMORY_INJECT_PREF_MAX=0 / 负数 = 不限；非法值回落默认", () => {
	assert.equal(memoryInjectPrefMax(env({ MEMORY_INJECT_PREF_MAX: "3" })), 3);
	assert.equal(memoryInjectPrefMax(env({ MEMORY_INJECT_PREF_MAX: "0" })), 0);
	assert.equal(memoryInjectPrefMax(env({ MEMORY_INJECT_PREF_MAX: "-1" })), -1);
	assert.equal(memoryInjectPrefMax(env({ MEMORY_INJECT_PREF_MAX: "abc" })), 6);
	assert.equal(memoryInjectPrefMax(env({ MEMORY_INJECT_PREF_MAX: "   " })), 6);
});

test("注入预算：显式 8 / 1200 = 逐字节回到旧形态（一行回滚）", () => {
	const rollback = env({ MEMORY_INJECT_LIMIT: "8", MEMORY_INJECT_MAX_CHARS: "1200" });
	assert.equal(memoryInjectLimit(rollback), 8);
	assert.equal(memoryInjectMaxChars(rollback), 1200);
});

test("注入预算：非法值回落默认，不关能力", () => {
	for (const bad of ["abc", "NaN", "--", "1e999"]) {
		assert.equal(memoryInjectLimit(env({ MEMORY_INJECT_LIMIT: bad })), 16, `limit 非法值 ${bad}`);
		assert.equal(
			memoryInjectMaxChars(env({ MEMORY_INJECT_MAX_CHARS: bad })),
			2000,
			`maxChars 非法值 ${bad}`,
		);
	}
	// 空串 / 纯空白 = 未设
	assert.equal(memoryInjectLimit(env({ MEMORY_INJECT_LIMIT: "   " })), 16);
	assert.equal(memoryInjectMaxChars(env({ MEMORY_INJECT_MAX_CHARS: "" })), 2000);
});

test("注入预算：越界 clamp 到边界（0 / 负数 / 超大都不会把注入弄没或撑爆）", () => {
	// 下限：0 和负数 → 1 条 / 200 字（不是关闭）
	assert.equal(memoryInjectLimit(env({ MEMORY_INJECT_LIMIT: "0" })), 1);
	assert.equal(memoryInjectLimit(env({ MEMORY_INJECT_LIMIT: "-5" })), 1);
	assert.equal(memoryInjectMaxChars(env({ MEMORY_INJECT_MAX_CHARS: "0" })), 200);
	// 上限：避免填成一个数把上下文撑爆
	assert.equal(memoryInjectLimit(env({ MEMORY_INJECT_LIMIT: "999" })), 40);
	assert.equal(memoryInjectMaxChars(env({ MEMORY_INJECT_MAX_CHARS: "999999" })), 8000);
});

test("注入预算：小数四舍五入到整数", () => {
	assert.equal(memoryInjectLimit(env({ MEMORY_INJECT_LIMIT: "12.6" })), 13);
	assert.equal(memoryInjectMaxChars(env({ MEMORY_INJECT_MAX_CHARS: "1500.4" })), 1500);
});

test("召回后去重开关：默认开，false / 0 / off 关", () => {
	assert.equal(memoryInjectDedupeEnabled(env()), true);
	assert.equal(memoryInjectDedupeEnabled(env({ MEMORY_INJECT_DEDUPE: "false" })), false);
	assert.equal(memoryInjectDedupeEnabled(env({ MEMORY_INJECT_DEDUPE: "0" })), false);
	assert.equal(memoryInjectDedupeEnabled(env({ MEMORY_INJECT_DEDUPE: "off" })), false);
	assert.equal(memoryInjectDedupeEnabled(env({ MEMORY_INJECT_DEDUPE: "true" })), true);
	assert.equal(memoryInjectDedupeEnabled(env({ MEMORY_INJECT_DEDUPE: "  " })), true);
});

test("注入溯源开关：默认开，false / 0 / off 关", () => {
	assert.equal(memoryInjectTraceEnabled(env()), true);
	assert.equal(memoryInjectTraceEnabled(env({ MEMORY_INJECT_TRACE: "  " })), true);
	assert.equal(memoryInjectTraceEnabled(env({ MEMORY_INJECT_TRACE: "true" })), true);
	assert.equal(memoryInjectTraceEnabled(env({ MEMORY_INJECT_TRACE: "false" })), false);
	assert.equal(memoryInjectTraceEnabled(env({ MEMORY_INJECT_TRACE: "FALSE" })), false);
	assert.equal(memoryInjectTraceEnabled(env({ MEMORY_INJECT_TRACE: "0" })), false);
	assert.equal(memoryInjectTraceEnabled(env({ MEMORY_INJECT_TRACE: "off" })), false);
	assert.equal(memoryInjectTraceEnabled(env({ MEMORY_INJECT_TRACE: " OFF " })), false);
});

test("注入关键词闸门 / 相关性口径提示：默认开，false / 0 / off 关", () => {
	assert.equal(memoryInjectKeywordGateEnabled(env()), true);
	assert.equal(memoryInjectKeywordGateEnabled(env({ MEMORY_INJECT_KEYWORD_GATE: "  " })), true);
	for (const off of ["false", "FALSE", "0", "off", " OFF "]) {
		assert.equal(memoryInjectKeywordGateEnabled(env({ MEMORY_INJECT_KEYWORD_GATE: off })), false);
	}
	assert.equal(memoryRelevanceHintEnabled(env()), true);
	for (const off of ["false", "0", "off"]) {
		assert.equal(memoryRelevanceHintEnabled(env({ MEMORY_RELEVANCE_HINT: off })), false);
	}
	assert.equal(appendMemoryRelevanceHint("", env()), "", "空注入不加提示");
	const on = appendMemoryRelevanceHint("【记忆】\n- 甲", env());
	assert.ok(on.endsWith(MEMORY_RELEVANCE_HINT), "默认追加口径提示");
	assert.equal(
		appendMemoryRelevanceHint("【记忆】\n- 甲", env({ MEMORY_RELEVANCE_HINT: "false" })),
		"【记忆】\n- 甲",
		"关掉开关回到旧文案",
	);
});

test("注入预算：buildContext 真按 16 条 / 2000 字截断；空库返回空串", () => {
	const at = new Date("2026-12-05T00:00:00.000Z");
	const remember = (engine: MemoryEngine, content: string): void => {
		engine.remember({ kind: "fact", scope: { type: "global" }, content });
	};

	// 条数上限：30 条同话题短记忆，注入只取 16 条。
	const many = new MemoryEngine({ store: new InMemoryStore(), now: () => at });
	for (let index = 0; index < 30; index += 1) remember(many, `预算测试第 ${index} 条`);
	const manyText = many.buildContext(
		{ text: "预算测试", scopes: ["global"], limit: memoryInjectLimit(env()) },
		{ maxChars: memoryInjectMaxChars(env()) },
	);
	const manyLines = manyText.split("\n").filter((line) => line.startsWith("- "));
	assert.equal(manyLines.length, 16, "缺省 limit=16");

	// 字数上限：单条 300 字，200 字预算内只保留截断后的一条，正文总长不越界。
	const long = new MemoryEngine({ store: new InMemoryStore(), now: () => at });
	for (let index = 0; index < 5; index += 1) {
		remember(long, `预算测试长文 ${index} ${"细节".repeat(150)}`);
	}
	const longText = long.buildContext(
		{ text: "预算测试", scopes: ["global"], limit: 16 },
		{ maxChars: 200 },
	);
	const longLines = longText.split("\n").filter((line) => line.startsWith("- "));
	assert.ok(longLines.length >= 1, "预算内至少留一条可读记忆");
	assert.ok(
		longLines.reduce((sum, line) => sum + line.length, 0) <= 200,
		"注入正文总长不超过 maxChars",
	);
	assert.ok(longText.includes("…"), "放不下的长条按预算截断，而不是整段丢弃");

	// 空态：没有可注入记忆时返回空串，调用方无需判断。
	const empty = new MemoryEngine({ store: new InMemoryStore(), now: () => at });
	assert.equal(empty.buildContext({ text: "预算测试", scopes: ["global"] }), "");
});
