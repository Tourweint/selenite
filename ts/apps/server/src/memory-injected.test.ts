import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * 注入 / 召回去重（2026-11-26）：自动注入记下真正渲染进上文的正文，recall 剔除已注入条目。
 *
 * 前半是纯函数的边界；后半走真记忆引擎 + 真 provider + 真工具，守"接线没漏"。
 * 全程临时目录，不碰真实 .data；memtest 不该为这条单测被拉起（不需要 python）。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-skip-injected-"));
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "homes");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.MEMORY_ENABLED = "true";
delete process.env.MEMORY_RECALL_SKIP_INJECTED;
delete process.env.MEMORY_RECALL_KEYWORD_GATE;
delete process.env.MEMORY_INJECT_KEYWORD_GATE;
delete process.env.MEMORY_RELEVANCE_HINT;
delete process.env.MEMORY_STABLE_ALWAYS_INJECT;

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
test("快照：记正文 / 空串清掉 / 按会话隔离", async () => {
	const {
		clearInjectedMemoryText,
		injectedMemoryTextOf,
		noteInjectedMemoryText,
	} = await import("@lifediary/agent/memory-injected.ts");
	clearInjectedMemoryText(1);
	clearInjectedMemoryText(2);
	assert.equal(injectedMemoryTextOf(1), "");
	noteInjectedMemoryText(1, "<memory>甲</memory>");
	assert.equal(injectedMemoryTextOf(1), "<memory>甲</memory>");
	assert.equal(injectedMemoryTextOf(2), "");
	noteInjectedMemoryText(1, "   ");
	assert.equal(injectedMemoryTextOf(1), "", "空正文 = 清掉，不拿旧快照继续剔");
});

test("快照：records 与正文一起存、默认空数组、空正文清掉", async () => {
	const {
		clearInjectedMemoryText,
		injectedMemoryRecordsOf,
		injectedMemorySnapshotOf,
		noteInjectedMemoryText,
	} = await import("@lifediary/agent/memory-injected.ts");
	clearInjectedMemoryText(7);
	assert.deepEqual(injectedMemoryRecordsOf(7), [], "无快照 = 空记录列表");
	noteInjectedMemoryText(7, "- 甲");
	assert.deepEqual(injectedMemoryRecordsOf(7), [], "不传 records 默认空数组");
	const record = {
		id: "m-1",
		kind: "preference" as const,
		source: "user",
		createdAt: "2026-12-20T00:00:00.000Z",
		scope: "global",
		content: "用户偏好：深夜写代码",
	};
	noteInjectedMemoryText(7, "- 用户偏好：深夜写代码", [record]);
	assert.deepEqual(injectedMemoryRecordsOf(7), [record]);
	assert.deepEqual(injectedMemorySnapshotOf(7), {
		text: "- 用户偏好：深夜写代码",
		records: [record],
	});
	noteInjectedMemoryText(7, "  ", [record]);
	assert.deepEqual(injectedMemoryRecordsOf(7), [], "空正文清掉整份快照（含 records）");
	assert.equal(injectedMemorySnapshotOf(7).text, "");
	clearInjectedMemoryText(7);
});

test("剔除：整条正文出现在注入文本里才剔；空注入不剔", async () => {
	const { dropInjectedHits } = await import("@lifediary/agent/memory-injected.ts");
	const hits = [
		{ record: { content: "用户偏好：深夜写代码" } },
		{ record: { content: "用户在修 教师职业道德 SPOC" } },
	];
	const injected = "【用户偏好】\n- 用户偏好：深夜写代码\n";
	assert.deepEqual(
		dropInjectedHits(hits, injected).map((hit) => hit.record.content),
		["用户在修 教师职业道德 SPOC"],
		"只有逐字包含的那条被剔",
	);
	assert.equal(dropInjectedHits(hits, "").length, 2, "没有注入快照 = 不打折");
	// 注入侧会把换行压成空格；比对也按同一口径（否则跨行正文永远剔不掉）。
	assert.equal(
		dropInjectedHits([{ record: { content: "多行\n偏好" } }], "- 多行 偏好\n").length,
		0,
	);
});

test("接线：注入过的条目 recall 不再返回；清掉后恢复；开关关 = 旧行为", async () => {
	const { memoryEngine, memoryRecallProvider } = await import("@lifediary/agent/agent/assist.ts");
	assert.ok(memoryEngine, "记忆总闸开着应建出引擎");
	const content = "用户偏好：深夜写代码，白天不要排会";
	memoryEngine.remember({ kind: "preference", scope: { type: "global" }, content });

	const { createTools } = await import("./tools.ts");
	const tools = createTools({
		memory: memoryEngine,
		scopeOf: () => ({ type: "global" }),
	});
	const recall = tools.find((tool) => tool.name === "recall");
	assert.ok(recall, "recall 应注册");
	const run = async (query: string): Promise<{
		count: number;
		message: string;
		items?: Array<{ id: string; content: string }>;
		alreadyInjected?: Array<{ id: string; content: string }>;
	}> => {
		const output = await recall.execute({ query, limit: 5 } as never, { conversationId: 1 } as never, {} as never);
		const text = (output.output ?? [])
			.map((item) => (item.type === "text" ? item.text : ""))
			.join("");
		const parsed = JSON.parse(text) as {
			data?: {
				count: number;
				message: string;
				items?: Array<{ id: string; content: string }>;
				alreadyInjected?: Array<{ id: string; content: string }>;
			};
		};
		return parsed.data ?? { count: -1, message: "" };
	};

	// 1) 没有注入快照：正常返回。
	const plain = await run("深夜 写代码");
	assert.equal(plain.count, 1);
	assert.match(plain.message, /深夜写代码/);
	assert.equal(plain.items?.[0]?.id, memoryEngine.list({ scopes: ["global"], limit: 5 })[0]?.id, "recall 每条带 id");

	// 2) provider 真渲染一次（走 recallContext + buildContext）：recall 只说"已在上下文"。
	const entry = memoryRecallProvider({ conversationId: 1, userText: "深夜 写代码" });
	assert.ok(entry && !Array.isArray(entry), "provider 应返回一条注入");
	assert.match(entry.text, /深夜写代码/);
	const { injectedMemoryRecordsOf } = await import("@lifediary/agent/memory-injected.ts");
	const records = injectedMemoryRecordsOf(1);
	assert.equal(records.length, 1, "provider 接线后应记下真正渲染成功的记录");
	assert.match(records[0]!.content, /深夜写代码/);
	assert.equal(records[0]!.kind, "preference");
	assert.ok(records[0]!.id, "记录应带记忆 id 供页面操作");
	const skipped = await run("深夜 写代码");
	assert.equal(skipped.count, 0);
	assert.match(skipped.message, /已经在当前上下文里/);
	assert.ok(
		skipped.alreadyInjected?.some((item) => item.id === records[0]!.id && item.content.includes("深夜写代码")),
		"全被剔除时也要带 alreadyInjected 的 id，模型才能一步纠正",
	);
	// 注入行没有日期；被剔除的条目要把记录日期带回结果（否则模型答不了「什么时候说的」）。
	assert.match(skipped.message, /记录日期：\d{4}-\d{2}-\d{2}/);

	// 3) 回滚开关：不做剔除，回到旧行为。
	process.env.MEMORY_RECALL_SKIP_INJECTED = "false";
	try {
		const legacy = await run("深夜 写代码");
		assert.equal(legacy.count, 1);
	} finally {
		delete process.env.MEMORY_RECALL_SKIP_INJECTED;
	}

	// 4) 自动注入被清掉（下一轮为空）：快照清空，不再误剔。
	const { clearInjectedMemoryText } = await import("@lifediary/agent/memory-injected.ts");
	clearInjectedMemoryText(1);
	const again = await run("深夜 写代码");
	assert.equal(again.count, 1);

	// 5) MEMORY_INJECT_TRACE=false：正文照旧注入，records 恒空。
	process.env.MEMORY_INJECT_TRACE = "false";
	try {
		const legacy = memoryRecallProvider({ conversationId: 1, userText: "深夜 写代码" });
		assert.ok(legacy && !Array.isArray(legacy), "关掉溯源仍照旧注入正文");
		assert.match(legacy.text, /深夜写代码/);
		assert.deepEqual(injectedMemoryRecordsOf(1), [], "关掉溯源时 records 恒空");
	} finally {
		delete process.env.MEMORY_INJECT_TRACE;
		clearInjectedMemoryText(1);
	}
});

test("自动注入：无关问题不注入非稳定类；稳定类常驻可回滚；相关性口径提示可回滚", async () => {
	const { memoryEngine, memoryRecallProvider, recallContext } = await import(
		"@lifediary/agent/agent/assist.ts"
	);
	const { memoryStableAlwaysInjectEnabled } = await import("@lifediary/agent/memory-inject.ts");
	assert.ok(memoryEngine, "记忆总闸开着应建出引擎");

	// 非稳定类噪声（fact）：与下面两个问题都无关，闸门必须挡下（2026-12-24 补的噪声断言）。
	memoryEngine.remember({ kind: "fact", scope: { type: "global" }, content: "豆豆是只三岁的橘猫" });

	// 1) 无关问题：非稳定类一条都不进；稳定类（偏好）走注入层 top-up 常驻。
	//    召回层已不再放行稳定类（2026-12-24 撤掉），"常驻"只剩注入层这一处。
	const unrelated = recallContext(1, "今天天气怎么样");
	assert.doesNotMatch(unrelated, /橘猫/, "无关问题不注入非稳定类噪声");
	assert.match(unrelated, /深夜写代码/, "稳定类（偏好）常驻注入，不吃关键词闸门");

	// 相关问题：非稳定类照旧按关键词命中进注入。
	assert.match(recallContext(1, "豆豆 猫"), /橘猫/, "相关问题照旧注入非稳定类");

	const matched = recallContext(1, "深夜 写代码");
	assert.match(matched, /深夜写代码/);
	assert.match(matched, /可能相关的记忆.*无关就忽略.*不要用通识冒充记忆/s);

	// 2) 稳定类常驻可回滚（`MEMORY_STABLE_ALWAYS_INJECT`，缺省开）。
	//    装配层口径：`stableLimit: memoryStableAlwaysInjectEnabled() ? memoryInjectLimit() : 0`
	//    （assist.ts 的接线由总管在合并时落地；这里按同一口径直接验引擎这一处）。
	assert.equal(memoryStableAlwaysInjectEnabled({}), true, "缺省开");
	assert.equal(memoryStableAlwaysInjectEnabled({ MEMORY_STABLE_ALWAYS_INJECT: "false" }), false);
	assert.equal(memoryStableAlwaysInjectEnabled({ MEMORY_STABLE_ALWAYS_INJECT: "0" }), false);
	assert.equal(memoryStableAlwaysInjectEnabled({ MEMORY_STABLE_ALWAYS_INJECT: "off" }), false);
	process.env.MEMORY_STABLE_ALWAYS_INJECT = "false";
	try {
		const built = memoryEngine.buildContextDetailed(
			{
				text: "今天天气怎么样",
				scopes: ["global", "session:1"],
				requireKeyword: true,
				limit: 16,
			},
			{ stableLimit: memoryStableAlwaysInjectEnabled() ? 16 : 0, trace: false },
		);
		assert.equal(built.text, "", "关掉常驻后无关问题注入为空（回到 12-20 口径）");
	} finally {
		delete process.env.MEMORY_STABLE_ALWAYS_INJECT;
	}

	// 3) 回滚关键词闸门：无关问题回到旧行为（最近窗口噪声会进来）。
	process.env.MEMORY_INJECT_KEYWORD_GATE = "false";
	try {
		assert.match(recallContext(1, "今天天气怎么样"), /深夜写代码/, "关掉闸门回到旧行为");
	} finally {
		delete process.env.MEMORY_INJECT_KEYWORD_GATE;
	}

	// 4) 回滚提示文案：正文照旧但不带口径提示。
	process.env.MEMORY_RELEVANCE_HINT = "false";
	try {
		const entry = memoryRecallProvider({ conversationId: 1, userText: "深夜 写代码" });
		assert.ok(entry && !Array.isArray(entry));
		assert.match(entry.text, /深夜写代码/);
		assert.doesNotMatch(entry.text, /可能相关的记忆/, "关掉提示回到旧文案");
	} finally {
		delete process.env.MEMORY_RELEVANCE_HINT;
		const { clearInjectedMemoryText } = await import("@lifediary/agent/memory-injected.ts");
		clearInjectedMemoryText(1);
	}
});

test("群聊：内置记忆整段不召回、不注入；普通会话照旧", async () => {
	const { memoryRecallProvider, recallContext } = await import("@lifediary/agent/agent/assist.ts");
	const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
	const store = partnersStore();
	const member = store.create("群成员");
	const groupSession = 4242;
	store.linkSession({
		partnerId: member.id,
		role: "group",
		routeKey: "group:probe",
		sessionId: groupSession,
	});

	assert.equal(recallContext(groupSession, "深夜 写代码"), "", "群会话不读个人记忆");
	assert.equal(
		memoryRecallProvider({ conversationId: groupSession, userText: "深夜 写代码" }),
		undefined,
		"群会话不产生 memory_recall 注入",
	);
	assert.match(recallContext(1, "深夜 写代码"), /深夜写代码/, "普通会话仍正常召回");
});
