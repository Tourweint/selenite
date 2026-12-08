import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

/**
 * pi-ai 原生 `tool_search_call` 的流式参数回归（2026-12-08）。
 *
 * 背景（真实请求复现）：上游把原生 tool_search 拆成两条事件——
 * `response.output_item.added`（`item.type = "tool_search_call"`）先到，
 * 随后 `response.function_call_arguments.delta` 带完整参数文本。
 * 我们 2026-11-27 加的 `tool_search_call` 分支建槽时**没有 `input` 字段**，
 * 而 pi-ai 通用的参数增量处理器第一行就读 `slot?.input.kind` →
 * `Cannot read properties of undefined (reading 'kind')`，
 * 整轮被内核记成 `unanswered / model_error`（live 任务 6651）。
 *
 * 补丁在 `ts/patches/@earendil-works__pi-ai@1.8.0.patch`：建槽时带上与
 * `function_call` 同形的 `input: { kind: "json", arguments: ToolCallArgumentsStream }`，
 * 收尾时优先用流式文本解析（done 事件可能带 `arguments: {}`）。
 * 这里直接 import 发布版 dist（file URL，不经包 exports），测 node_modules 里实际生效的代码。
 */

type StreamEvent = Record<string, unknown>;
type ProcessStream = (
	events: AsyncIterable<StreamEvent>,
	output: Record<string, unknown>,
	stream: { push: (event: StreamEvent) => void; end: () => void },
	model: Record<string, unknown>,
	options: Record<string, unknown>,
) => Promise<void>;

async function loadProcessResponsesStream(): Promise<ProcessStream> {
	// pi-ai 的 exports 只有 `import` 条件（无 main / require），所以直接动态 import 子路径。
	const mod = (await import("@earendil-works/pi-ai/api/openai-responses-shared")) as unknown as {
		processResponsesStream?: ProcessStream;
	};
	const fn = mod.processResponsesStream;
	assert.equal(typeof fn, "function", "pi-ai 应导出 processResponsesStream");
	return fn as ProcessStream;
}

const MODEL = {
	provider: "magpie",
	id: "auto/deepseek-v4.1-flash",
	api: "openai-responses",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function freshOutput(): Record<string, unknown> {
	return {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "magpie",
		model: (MODEL as { id: string }).id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function collectPushes() {
	const pushes: StreamEvent[] = [];
	return { pushes, stream: { push: (event: StreamEvent) => pushes.push(event), end: () => {} } };
}

function contentOf(output: Record<string, unknown>): Array<Record<string, unknown>> {
	return output.content as Array<Record<string, unknown>>;
}

/** live 抓到的真实事件骨架：tool_search_call 先 added，紧跟参数 delta，再 done。 */
async function* realToolSearchEvents(doneArguments: Record<string, unknown>): AsyncIterable<StreamEvent> {
	yield { type: "response.created", response: { id: "resp_real" } };
	yield {
		type: "response.output_item.added",
		output_index: 0,
		item: { type: "reasoning", id: "rs_real", status: "in_progress" },
	};
	yield {
		type: "response.output_item.done",
		output_index: 0,
		item: { type: "reasoning", id: "rs_real", status: "completed" },
	};
	yield {
		type: "response.output_item.added",
		output_index: 1,
		item: {
			type: "tool_search_call",
			id: "tsc_real",
			call_id: "call_real",
			arguments: {},
			status: "in_progress",
			execution: "client",
		},
	};
	yield {
		type: "response.function_call_arguments.delta",
		output_index: 1,
		delta: '{"name": "mcp__memory_lab__',
	};
	yield {
		type: "response.function_call_arguments.delta",
		output_index: 1,
		delta: 'entities"}',
	};
	yield {
		type: "response.output_item.done",
		output_index: 1,
		item: {
			type: "tool_search_call",
			id: "tsc_real",
			call_id: "call_real",
			arguments: doneArguments,
			status: "completed",
			execution: "client",
		},
	};
	yield { type: "response.completed", response: { id: "resp_real", status: "completed", output: [] } };
}

test("tool_search_call + 参数 delta：不崩，参数从流式文本解析", async () => {
	const processStream = await loadProcessResponsesStream();
	const output = freshOutput();
	const { pushes, stream } = collectPushes();

	await assert.doesNotReject(
		processStream(realToolSearchEvents({ name: "mcp__memory_lab__entities" }), output, stream, MODEL, {}),
		"参数增量不应再抛 reading 'kind'",
	);

	const toolCalls = contentOf(output).filter((block) => block.type === "toolCall");
	assert.equal(toolCalls.length, 1);
	assert.equal(toolCalls[0]?.name, "tool_search");
	assert.equal(toolCalls[0]?.id, "call_real|tsc_real");
	assert.deepEqual(toolCalls[0]?.arguments, { name: "mcp__memory_lab__entities" });
	assert.equal(toolCalls[0]?.partialJson, undefined, "收尾后不该留 partialJson");
	assert.equal((output as { stopReason?: string }).stopReason, "toolUse");
	assert.ok(pushes.some((event) => event.type === "toolcall_end"));
});

test("tool_search_call：done 带完整参数、没有 delta 的老形态仍可用", async () => {
	const processStream = await loadProcessResponsesStream();
	const output = freshOutput();
	const { stream } = collectPushes();

	async function* noDeltaEvents(): AsyncIterable<StreamEvent> {
		yield { type: "response.created", response: { id: "resp_real2" } };
		yield {
			type: "response.output_item.added",
			output_index: 0,
			item: {
				type: "tool_search_call",
				id: "tsc_only_done",
				call_id: "call_only_done",
				arguments: { name: "mcp__memory_lab__recall" },
				status: "in_progress",
				execution: "client",
			},
		};
		yield {
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "tool_search_call",
				id: "tsc_only_done",
				call_id: "call_only_done",
				arguments: { name: "mcp__memory_lab__recall" },
				status: "completed",
				execution: "client",
			},
		};
		yield { type: "response.completed", response: { id: "resp_real2", status: "completed", output: [] } };
	}

	await processStream(noDeltaEvents(), output, stream, MODEL, {});
	const toolCalls = contentOf(output).filter((block) => block.type === "toolCall");
	assert.equal(toolCalls.length, 1);
	assert.deepEqual(toolCalls[0]?.arguments, { name: "mcp__memory_lab__recall" });
});

test("普通 function_call 的参数增量路径不回归", async () => {
	const processStream = await loadProcessResponsesStream();
	const output = freshOutput();
	const { stream } = collectPushes();

	async function* functionCallEvents(): AsyncIterable<StreamEvent> {
		yield { type: "response.created", response: { id: "resp_fc" } };
		yield {
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "function_call", id: "fc_real", call_id: "call_fc", name: "grep" },
		};
		yield { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"path":"D:\\\\x","pattern":"y"}' };
		yield { type: "response.function_call_arguments.done", output_index: 0, arguments: '{"path":"D:\\\\x","pattern":"y"}' };
		yield {
			type: "response.output_item.done",
			output_index: 0,
			item: { type: "function_call", id: "fc_real", call_id: "call_fc", name: "grep", status: "completed" },
		};
		yield { type: "response.completed", response: { id: "resp_fc", status: "completed", output: [] } };
	}

	await processStream(functionCallEvents(), output, stream, MODEL, {});
	const toolCalls = contentOf(output).filter((block) => block.type === "toolCall");
	assert.equal(toolCalls.length, 1);
	assert.equal(toolCalls[0]?.name, "grep");
	assert.deepEqual(toolCalls[0]?.arguments, { path: "D:\\x", pattern: "y" });
});
