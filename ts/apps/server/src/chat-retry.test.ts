import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	createRegistry,
	defineExtension,
	Harness,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	backoffDelayMs,
	chatRetryBaseDelayMs,
	classifyForRetry,
	decideRetry,
	newRetryPolicyState,
	resetChatRetryStateForTest,
	retryingModels,
} from "@lifediary/agent/chat-retry.ts";
import { queryEvents } from "./event-log.ts";
import { resetStorageDbForTest } from "./storage-tables.ts";
import { installRealAgentRuntimePorts } from "./agent-runtime-port.test-support.ts";

// 2026-12-07 修复既有红（拆包遗留）：`retryingModels` 的留痕路径会 emitEvent / 记时间线，
// 装配层没接线就直接抛「未注入 AgentToolsPort」。测试不是发布代码，装 server 侧真实实现。
installRealAgentRuntimePorts();

/**
 * 路径 1.2 错误自愈的钉子：
 *   - 四类分类（限流 / 超长 / 空完成+截断 / 工具 schema）；
 *   - 退避参数可注入（base + random + sleep）；
 *   - 已执行写工具 → 不重试；
 *   - `CHAT_RETRY=off` / 单项 off → 不重试；
 *   - 工具只摘一次；压缩只压一次（第二次超长 → fail）；
 *   - 真 Harness + faux：限流一次 → 自动重试成功（不重复落盘）。
 */

process.env.EVENT_LOG = "off";
const CTX = BACKGROUND_CONTEXT;

function env(overrides: Record<string, string> = {}): Record<string, string | undefined> {
	return { EVENT_LOG: "off", ...overrides };
}

test("分类：限流 → retry（3 次，800ms 起步、±20% 抖动）", () => {
	const d = classifyForRetry("model_error", "Error 429: Too Many Requests", {
		baseDelayMs: 800,
		random: () => 0.5,
	});
	assert.equal(d.action, "retry");
	assert.equal(d.category, "rate_limited");
	assert.equal(d.maxRetries, 3);
	assert.equal(d.delayMs, 800);
});

test("分类：上下文超长 → compact_then_retry（不在这层重发请求）", () => {
	const d = classifyForRetry("model_error", "This model's maximum context length is 32768 tokens");
	assert.equal(d.action, "compact_then_retry");
	assert.equal(d.category, "context_overflow");
});

test("分类：空完成 → retry 一次；流截断 → retry 一次", () => {
	const empty = classifyForRetry("empty_completion");
	assert.equal(empty.action, "retry");
	assert.equal(empty.category, "empty_completion");
	assert.equal(empty.maxRetries, 1);

	const truncated = classifyForRetry("model_error", "stream ended without a terminal response event");
	assert.equal(truncated.action, "retry");
	assert.equal(truncated.category, "stream_truncated");
	assert.equal(truncated.maxRetries, 1);
});

test("分类：工具 schema 被拒 → 摘掉解析出的工具重试；解析不出名字 / 名字不在请求里 → fail", () => {
	const detail =
		"400 Invalid schema for function 'group_manage': In context=(), 'additionalProperties' is required to be supplied and to be false.";
	const dropped = classifyForRetry("model_error", detail, { offeredTools: ["group_manage", "read"] });
	assert.equal(dropped.action, "drop_tool_then_retry");
	assert.equal(dropped.category, "tool_schema");
	assert.equal(dropped.dropToolName, "group_manage");

	const nameless = classifyForRetry(
		"model_error",
		"invalid_request_error: tools[0].function.parameters: 'additionalProperties' must be false",
		{ offeredTools: ["group_manage"] },
	);
	assert.equal(nameless.action, "fail");

	const foreign = classifyForRetry("model_error", detail, { offeredTools: ["read"] });
	assert.equal(foreign.action, "fail");
});

test("分类：配额/账单不算限流（不重试）；鉴权失败不重试", () => {
	const quota = classifyForRetry("model_error", "insufficient_quota: quota exceeded");
	assert.equal(quota.action, "fail");
	assert.equal(quota.category, "rate_limited");

	const auth = classifyForRetry("model_error", "401 Invalid API key");
	assert.equal(auth.action, "fail");
	assert.equal(auth.category, "auth");
});

test("分类：本地会话库写入冲突（storage_conflict）→ 一律不重试", () => {
	// 2026-12-07 会话库编号冲突 D4b：号被另一个进程占着 / 库被别的进程打开，
	// 重发同一条请求照样撞。显式归为不重试，不交给 pi-ai 的可重试判定。
	for (const detail of [
		"ID 6360 already belongs to entry",
		"storage_locked: 会话库 .data/agent.sqlite 正被另一个进程打开（pid 18208）。请先结束那个进程再重试。",
		// 裸数字撞上状态码关键词的形态：同样不许被带走。
		"storage_locked: 会话库 x.sqlite 正被另一个进程打开（pid 4290）。",
	]) {
		const d = classifyForRetry("model_error", detail, { baseDelayMs: 800, random: () => 0.5 });
		assert.equal(d.action, "fail", detail);
		assert.equal(d.category, "storage_conflict", detail);
		assert.equal(d.maxRetries, 0);

		// 总闸开着、没执行过写工具、次数也没用掉：带状态的决策同样是不重试。
		const decided = decideRetry({
			reason: "model_error",
			detail,
			state: newRetryPolicyState(),
			env: env(),
			random: () => 0.5,
		});
		assert.equal(decided.action, "fail", detail);
		assert.equal(decided.category, "storage_conflict", detail);
	}
});

test("退避：指数 + 抖动边界 + base 解析", () => {
	assert.equal(backoffDelayMs(1, 800, () => 0.5), 800);
	assert.equal(backoffDelayMs(1, 800, () => 0), 640);
	assert.equal(backoffDelayMs(1, 800, () => 1), 960);
	assert.equal(backoffDelayMs(3, 800, () => 0.5), 3200);
	assert.equal(backoffDelayMs(20, 800, () => 0.5), 60_000);

	assert.equal(chatRetryBaseDelayMs({}), 800);
	assert.equal(chatRetryBaseDelayMs({ CHAT_RETRY_BASE_MS: "1200" }), 1200);
	assert.equal(chatRetryBaseDelayMs({ CHAT_RETRY_BASE_MS: "0" }), 800);
	assert.equal(chatRetryBaseDelayMs({ CHAT_RETRY_BASE_MS: "abc" }), 800);
});

test("幂等边界：已执行写工具 → 限流/空完成/schema 都不重试", () => {
	const state = newRetryPolicyState();
	const e = env();
	for (const [reason, detail] of [
		["model_error", "429 Too Many Requests"],
		["empty_completion", undefined],
		["model_error", "Invalid schema for function 'write': bad"],
	] as const) {
		const d = decideRetry({ reason, detail, state, env: e, wroteTool: true, offeredTools: ["write"] });
		assert.equal(d.action, "fail", `${reason} ${detail ?? ""}`);
	}
});

test("开关：CHAT_RETRY=off 全关；CHAT_RETRY_RATE_LIMIT=off 只关限流", () => {
	const off = decideRetry({
		reason: "model_error",
		detail: "429 Too Many Requests",
		state: newRetryPolicyState(),
		env: env({ CHAT_RETRY: "off" }),
	});
	assert.equal(off.action, "fail");

	const onlyRateOff = decideRetry({
		reason: "model_error",
		detail: "429 Too Many Requests",
		state: newRetryPolicyState(),
		env: env({ CHAT_RETRY_RATE_LIMIT: "off" }),
	});
	assert.equal(onlyRateOff.action, "fail");
	assert.equal(onlyRateOff.category, "rate_limited");

	const emptyStillOn = decideRetry({
		reason: "empty_completion",
		state: newRetryPolicyState(),
		env: env({ CHAT_RETRY_RATE_LIMIT: "off" }),
	});
	assert.equal(emptyStillOn.action, "retry");
});

test("限流最多 3 次：第 4 次判断 fail", () => {
	const state = newRetryPolicyState();
	state.used.rate_limited = 3;
	const d = decideRetry({ reason: "model_error", detail: "429 Too Many Requests", state, env: env() });
	assert.equal(d.action, "fail");
});

test("工具只摘一次：同一个 / 换一个都不再摘", () => {
	const state = newRetryPolicyState();
	state.droppedTools.push("group_manage");
	const same = decideRetry({
		reason: "model_error",
		detail: "Invalid schema for function 'group_manage': bad",
		state,
		env: env(),
		offeredTools: ["group_manage"],
	});
	assert.equal(same.action, "fail");
	const other = decideRetry({
		reason: "model_error",
		detail: "Invalid schema for function 'edit': bad",
		state,
		env: env(),
		offeredTools: ["edit"],
	});
	assert.equal(other.action, "fail");
});

test("压缩只压一次：第一次 overflow 交给内核压，第二次仍超长 → fail；压缩关 → fail", () => {
	const fresh = newRetryPolicyState();
	const first = decideRetry({
		reason: "model_error",
		detail: "maximum context length is 32768 tokens",
		state: fresh,
		env: env(),
		compactionEnabled: true,
	});
	assert.equal(first.action, "compact_then_retry");

	const again = newRetryPolicyState();
	again.overflowSeen = 1;
	const second = decideRetry({
		reason: "model_error",
		detail: "maximum context length is 32768 tokens",
		state: again,
		env: env(),
		compactionEnabled: true,
	});
	assert.equal(second.action, "fail");

	const disabled = decideRetry({
		reason: "model_error",
		detail: "maximum context length is 32768 tokens",
		state: newRetryPolicyState(),
		env: env(),
		compactionEnabled: false,
	});
	assert.equal(disabled.action, "fail");
});

test("模型调用层：限流一次 → 自动退避后成功（注入 sleep，证明等待值来自 base+抖动）", async () => {
	resetChatRetryStateForTest();
	const faux = fauxProvider({ models: [{ id: "retry-unit" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" }),
		fauxAssistantMessage("恢复后的回答"),
	]);
	const slept: number[] = [];
	const wrapped = retryingModels(models, {
		env: env({ CHAT_RETRY_BASE_MS: "10" }),
		random: () => 0.5,
		sleep: async (ms) => {
			slept.push(ms);
		},
	});
	const ref = faux.getModel();
	const stream = wrapped.streamSimple(ref, { messages: [{ role: "user", content: "hi", timestamp: 1 }] });
	for await (const _event of stream) {
		/* drain */
	}
	const result = await stream.result();
	assert.equal(result.stopReason, "stop");
	assert.deepEqual(slept, [10], "第 1 次重试等 base=10ms（抖动用固定 0.5）");
	assert.equal(faux.state.callCount, 2, "只重试一次");
});

test("模型调用层：工具 schema 被拒 → 摘掉该工具重试一次（请求里确实少了它）", async () => {
	resetChatRetryStateForTest();
	const faux = fauxProvider({ models: [{ id: "retry-schema" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const danger = { name: "danger_tool", description: "会触发上游 schema 校验", parameters: Type.Object({}) };
	const response = (context: { messages: Parameters<typeof getCurrentTools>[0] }) => {
		const names = getCurrentTools(context.messages).map((tool) => tool.name);
		if (names.includes("danger_tool")) {
			return fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage:
					"400 Invalid schema for function 'danger_tool': In context=(), 'additionalProperties' must be false.",
			});
		}
		return fauxAssistantMessage("没有危险工具也能回答");
	};
	// 两次都放同一个探测函数：第一次看到危险工具 → 报 schema；第二次应看到它已被摘掉
	faux.setResponses([response, response]);
	const wrapped = retryingModels(models, {
		env: env({ CHAT_RETRY_BASE_MS: "1" }),
		random: () => 0.5,
		sleep: async () => {},
	});
	const context = {
		messages: [
			{
				role: "system" as const,
				content: "sys",
				toolsAdded: [danger],
				timestamp: 1,
			},
		],
	};
	const stream = wrapped.streamSimple(faux.getModel(), context);
	for await (const _event of stream) {
		/* drain */
	}
	const result = await stream.result();
	assert.equal(result.stopReason, "stop");
	assert.equal(faux.state.callCount, 2);
});

test("重试留痕：event_log 写 turn/state，只记次数 / 动作 / 类别，不记上游正文", async () => {
	process.env.EVENT_LOG = "on";
	const logDir = mkdtempSync(join(tmpdir(), "chat-retry-log-"));
	process.env.LIFEDIARY_DB_PATH = join(logDir, "lifediary.sqlite");
	resetChatRetryStateForTest();
	try {
		const faux = fauxProvider({ models: [{ id: "retry-log" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" }),
			fauxAssistantMessage("好了"),
		]);
		const wrapped = retryingModels(models, {
			env: env({ CHAT_RETRY_BASE_MS: "1" }),
			random: () => 0.5,
			sleep: async () => {},
		});
		const stream = wrapped.streamSimple(
			faux.getModel(),
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{ sessionId: "sess-retry-log" },
		);
		for await (const _event of stream) {
			/* drain */
		}
		const { events } = queryEvents({ scope: "turn" });
		const hit = events.find(
			(event) => event.kind === "state" && event.data?.category === "rate_limited",
		);
		assert.ok(hit, "应有一条 turn/state 留痕");
		assert.equal(hit?.data?.retry, "retry");
		assert.equal(hit?.data?.attempt, 1);
		assert.ok(!JSON.stringify(hit?.data ?? {}).includes("Too Many Requests"), "不许记上游正文");
	} finally {
		resetStorageDbForTest();
		rmSync(logDir, { recursive: true, force: true });
		process.env.EVENT_LOG = "off";
		delete process.env.LIFEDIARY_DB_PATH;
	}
});

test("端到端（harness + faux）：限流一次 → 自动重试成功，提交结算 done", async () => {
	process.env.EVENT_LOG = "off";
	resetChatRetryStateForTest();
	const dir = mkdtempSync(join(tmpdir(), "chat-retry-"));
	const db = join(dir, "retry.sqlite");
	const faux = fauxProvider({ models: [{ id: "retry-e2e" }], tokensPerSecond: 0 });
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "retry-test",
			sections: [{ key: "persona", render: () => "测试助手" }],
		}),
	);
	const storage = await openNodeSqliteStorage(db);
	const harness = await Harness.open(
		storage,
		{
			models: retryingModels(models, {
				env: env({ CHAT_RETRY_BASE_MS: "1" }),
				random: () => 0.5,
				sleep: async () => {},
			}),
			registry,
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
			settings: {
				retry: { enabled: false },
				progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
			},
		},
		CTX,
	);
	try {
		harness.resume();
		const ref = { provider: faux.getModel().provider, modelId: faux.getModel().id };
		const root = await harness.root(CTX, { agent: { model: ref } });
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" }),
			fauxAssistantMessage("限流已经恢复"),
		]);
		const submission = await root.submit({ type: "input", content: "你好" }, CTX);
		const settled = await submission.wait(CTX);
		assert.equal(settled.status, "done");
		assert.equal(faux.state.callCount, 2, "第一次 429 → 自动重试一次 → 成功");
		const view = await root.context(CTX);
		const last = [...view.messages].reverse().find((m) => m.role === "assistant");
		assert.ok(last && last.content.some((block) => block.type === "text" && block.text.includes("恢复")));
	} finally {
		await harness.close(CTX);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("端到端（harness + faux）：context_overflow → 内核压缩摘要 → 重发成功（真实压缩分支）", async () => {
	process.env.EVENT_LOG = "off";
	resetChatRetryStateForTest();
	const dir = mkdtempSync(join(tmpdir(), "chat-overflow-"));
	const db = join(dir, "overflow.sqlite");
	const faux = fauxProvider({ models: [{ id: "overflow-e2e" }], tokensPerSecond: 0 });
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "overflow-test",
			sections: [{ key: "persona", render: () => "测试助手" }],
		}),
	);
	const storage = await openNodeSqliteStorage(db);
	const harness = await Harness.open(
		storage,
		{
			models: retryingModels(models, {
				env: env({ CHAT_RETRY_BASE_MS: "1" }),
				random: () => 0.5,
				sleep: async () => {},
			}),
			registry,
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
			settings: {
				retry: { enabled: false },
				compaction: { enabled: true, keepRecentTokens: 100 },
				progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
			},
		},
		CTX,
	);
	let normalCalls = 0;
	let summaryCalls = 0;
	const isSummary = (context: { messages: Array<{ role: string; content: unknown }> }): boolean =>
		context.messages.some((message) => {
			if (message.role !== "system") return false;
			const text =
				typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
			return text.includes("You are a context summarization assistant");
		});
	const scripted = (context: { messages: Array<{ role: string; content: unknown }> }) => {
		if (isSummary(context)) {
			summaryCalls += 1;
			return fauxAssistantMessage("## Goal\n测试压缩摘要");
		}
		normalCalls += 1;
		if (normalCalls === 1) {
			return fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage:
					"This model's maximum context length is 32768 tokens, but your messages are too long.",
			});
		}
		return fauxAssistantMessage("压缩后恢复");
	};
	try {
		harness.resume();
		const ref = { provider: faux.getModel().provider, modelId: faux.getModel().id };
		const root = await harness.root(CTX, { agent: { model: ref, compaction: { keepRecentTokens: 100 } } });
		// 种 4 条旧 user 条目：保证尾段收够 keepRecentTokens 且 cut 之前有内容可压
		for (let index = 0; index < 4; index += 1) {
			const write = await root.submit(
				{
					type: "write",
					entry: {
						kind: "pi.user",
						model: [
							{
								role: "user",
								content: [{ type: "text", text: `历史 ${index}：${"旧上下文内容。".repeat(35)}` }],
								timestamp: Date.now(),
							},
						],
					},
				},
				CTX,
			);
			await write.wait(CTX);
		}
		faux.setResponses(Array.from({ length: 10 }, () => scripted));
		const submission = await root.submit({ type: "input", content: "请继续" }, CTX);
		const settled = await submission.wait(CTX);
		assert.equal(settled.status, "done");
		assert.equal(normalCalls, 2, "第一次 overflow → 压缩后重发一次成功");
		assert.equal(summaryCalls, 1, "内核阻塞压缩摘要请求跑了 1 次");
		assert.equal(faux.state.callCount, 3, "共 3 次模型调用（overflow + 摘要 + 重发）");
		const view = await root.context(CTX);
		assert.ok(
			view.entries.some((entry) => entry.kind === "pi.compaction"),
			"durable 里应落一条 pi.compaction 摘要条目",
		);
		const last = [...view.messages].reverse().find((m) => m.role === "assistant");
		assert.ok(last && last.content.some((block) => block.type === "text" && block.text.includes("压缩后恢复")));
	} finally {
		await harness.close(CTX);
		rmSync(dir, { recursive: true, force: true });
	}
});
