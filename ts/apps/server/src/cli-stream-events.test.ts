import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildClaudeInvocation,
	parseClaudeStepLine,
} from "@lifediary/chancellor/employee/claude";
import {
	buildCodeBuddyInvocation,
	isCodeBuddySuccess,
	parseCodeBuddyStepLine,
	parseCodeBuddyStdout,
	runCodeBuddy,
} from "@lifediary/chancellor/employee/codebuddy";
import {
	buildAmpInvocation,
	parseAmpStepLine,
	parseAmpStreamStdout,
	runAmp,
} from "@lifediary/chancellor/employee/amp";
import { parseCodexStepLine } from "@lifediary/chancellor/employee/codex";
import {
	buildDoubaoInvocation,
	createDoubaoStreamContext,
	doubaoStepEvents,
	interpretDoubao,
	parseDoubaoStepLine,
	parseDoubaoStdout,
	runDoubao,
	trackDoubaoStreamStep,
} from "@lifediary/chancellor/employee/doubao";
import {
	buildCopilotInvocation,
	parseCopilotStepLine,
	parseCopilotStdout,
	runCopilot,
} from "@lifediary/chancellor/employee/copilot";
import { buildQoderInvocation, parseQoderStepLine } from "@lifediary/chancellor/employee/qoder";
import { parseOpencodeStepLine } from "@lifediary/chancellor/employee/opencode";
import { parsePiStepLine, parsePiStdout, runPi } from "@lifediary/chancellor/employee/pi";
import { runCliProcess } from "@lifediary/chancellor/employee/cli";
import { createToolCallState } from "@lifediary/chancellor/employee/claude-stream";
import {
	emptyToolStats,
	formatStatsLine,
	readSteps,
	stepLineOf,
	stepRunEventsEnabled,
	STEPS_FILE,
	summarizeSteps,
	type CliStepEvent,
} from "@lifediary/chancellor/employee/steps";
import type { Employee } from "@lifediary/chancellor/employee/index";
import { cliStreamEventsEnabled } from "@lifediary/chancellor/config";
import { dispatchTask } from "@lifediary/chancellor/dispatch";
import type { PlannedTask, Ticket } from "@lifediary/chancellor/types";

/* ── Claude Code（2026-11-23 实测：stream-json + --verbose）──────────── */

test("Claude：给 onStep 才切 stream-json + --verbose；不给保持单结果 json", () => {
	const base = {
		prompt: "读 a.txt",
		cwd: "/tmp",
		model: "",
		permission: "full" as const,
		timeoutMs: 1000,
		label: "01-test",
	};
	const plain = buildClaudeInvocation(base);
	assert.ok(plain.args.includes("json"));
	assert.ok(!plain.args.includes("stream-json"));
	assert.ok(!plain.args.includes("--verbose"));

	const streamed = buildClaudeInvocation({ ...base, onStep: () => {} });
	assert.ok(streamed.args.includes("stream-json"));
	assert.ok(streamed.args.includes("--verbose"));
});

test("Claude：tool_use 出工具事件；tool_result 失败出失败状态；thinking/text 不产生事件", () => {
	const toolNames = new Map<string, string>();
	const toolUse = parseClaudeStepLine(
		JSON.stringify({
			type: "assistant",
			message: {
				content: [
					{ type: "thinking", thinking: "先读文件" },
					{
						type: "tool_use",
						id: "call-1",
						name: "Read",
						input: { file_path: "C:\\work\\a.txt" },
					},
				],
			},
		}),
		toolNames,
	);
	assert.equal(toolUse.length, 1);
	assert.equal(toolUse[0]?.type, "tool");
	assert.equal(toolUse[0]?.name, "Read");
	assert.equal(toolUse[0]?.detail, "a.txt");

	const failed = parseClaudeStepLine(
		JSON.stringify({
			type: "user",
			message: {
				content: [
					{ type: "tool_result", tool_use_id: "call-1", is_error: true, content: "x" },
				],
			},
		}),
		toolNames,
	);
	assert.equal(failed.length, 1);
	assert.equal(failed[0]?.type, "status");
	assert.equal(failed[0]?.failed, true);
	assert.equal(failed[0]?.name, "Read");

	assert.deepEqual(
		parseClaudeStepLine(
			JSON.stringify({
				type: "assistant",
				message: { content: [{ type: "text", text: "做完了" }] },
			}),
		),
		[],
	);
	assert.deepEqual(parseClaudeStepLine("not json"), []);
});

/* ── Codex（2026-11-23 实测：item.started / item.completed）──────────── */

test("Codex：命令 / 非零退出 / file_change / 元数据提示的口径", () => {
	const started = parseCodexStepLine(
		JSON.stringify({
			type: "item.started",
			item: {
				id: "item_1",
				type: "command_execution",
				command: "Get-Content a.txt",
				status: "in_progress",
			},
		}),
	);
	assert.equal(started.length, 1);
	assert.equal(started[0]?.type, "tool");
	assert.equal(started[0]?.name, "command");
	assert.equal(started[0]?.detail, "Get-Content a.txt");

	const failed = parseCodexStepLine(
		JSON.stringify({
			type: "item.completed",
			item: { id: "item_1", type: "command_execution", command: "x", exit_code: 1 },
		}),
	);
	assert.equal(failed.length, 1);
	assert.equal(failed[0]?.failed, true);

	const fileChange = parseCodexStepLine(
		JSON.stringify({
			type: "item.completed",
			item: {
				id: "item_2",
				type: "file_change",
				changes: [{ path: "a.txt" }, { path: "src/b.ts" }],
			},
		}),
	);
	assert.equal(fileChange.length, 1);
	assert.equal(fileChange[0]?.name, "write");
	assert.equal(fileChange[0]?.detail, "a.txt、b.ts");

	// 上游元数据提示（priority tier / model metadata）不是工具失败。
	assert.deepEqual(
		parseCodexStepLine(
			JSON.stringify({
				type: "item.completed",
				item: {
					id: "item_0",
					type: "error",
					message: "Configured service tier `priority` is not advertised",
				},
			}),
		),
		[],
	);

	const turnFailed = parseCodexStepLine(
		JSON.stringify({ type: "turn.failed", error: { message: "boom" } }),
	);
	assert.equal(turnFailed[0]?.failed, true);
});

/* ── OpenCode（2026-11-23 实测：tool_use + part.state）───────────────── */

test("OpenCode：tool_use 落定出事件；error 标失败；同一 part 不重复", () => {
	const seen = new Set<string>();
	const read = parseOpencodeStepLine(
		JSON.stringify({
			type: "tool_use",
			part: {
				id: "prt_1",
				type: "tool",
				tool: "read",
				state: {
					status: "completed",
					input: { path: "C:\\work\\a.txt" },
					output: "full file content",
				},
			},
		}),
		seen,
	);
	assert.equal(read.length, 1);
	assert.equal(read[0]?.name, "read");
	assert.equal(read[0]?.detail, "a.txt");
	assert.deepEqual(
		parseOpencodeStepLine(
			JSON.stringify({
				type: "tool_use",
				part: { id: "prt_1", type: "tool", tool: "read", state: { status: "completed" } },
			}),
			seen,
		),
		[],
	);

	const failed = parseOpencodeStepLine(
		JSON.stringify({
			type: "tool_use",
			part: {
				id: "prt_2",
				type: "tool",
				tool: "read",
				state: { status: "error", input: { path: "a.txt" }, error: "File not found" },
			},
		}),
	);
	assert.equal(failed[0]?.failed, true);
	assert.equal(failed[0]?.detail, "File not found");
});

/* ── 豆包（降级口径：最终 tool_calls）────────────────────────────────── */

test("豆包：tool_calls 转步骤；失败照实标；没有 tool_calls 就不产生事件", () => {
	const parsed = parseDoubaoStdout(
		JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			session_id: "d-9",
			result: { type: "text", content: "完成" },
			tool_calls: [
				{ name: "Read", input: { file_path: "C:\\work\\a.txt" }, result: { is_error: false } },
				{ name: "Bash", input: { command: "ls" }, result: { is_error: false } },
				{ name: "Write", input: { file_path: "b.txt" }, result: { is_error: true } },
			],
			tool_calls_truncated: true,
		}),
	);
	assert.equal(parsed.toolCalls.length, 3);
	assert.deepEqual(
		parsed.toolCalls.map((call) => call.failed),
		[false, false, true],
	);
	assert.equal(parsed.toolCallsTruncated, true);

	const events: CliStepEvent[] = [];
	const reading = interpretDoubao(
		JSON.stringify({
			type: "result",
			is_error: false,
			result: { type: "text", content: "完成" },
			tool_calls: [
				{ name: "Read", input: { file_path: "a.txt" }, result: { is_error: false } },
				{ name: "Bash", input: { command: "ls" }, result: { is_error: false } },
				{ name: "Write", input: { file_path: "b.txt" }, result: { is_error: true } },
			],
		}),
		0,
		(step) => events.push(step),
	);
	assert.equal(reading.ok, true);
	assert.equal(events.length, 3);
	assert.equal(events[2]?.failed, true);

	assert.deepEqual(
		doubaoStepEvents(
			parseDoubaoStdout(
				JSON.stringify({ type: "result", result: { type: "text", content: "x" } }),
			),
		),
		[],
	);
});

/* ── 2026-12-17 全部内置 CLI 实时流式接入 ───────────────────────────── */

test("CodeBuddy：有 onStep 切 stream-json（无需 --verbose），工具事件成对", () => {
	const plain = buildCodeBuddyInvocation("干活", "m");
	assert.ok(plain.args.includes("json"));
	assert.ok(!plain.args.includes("stream-json"));
	const streamed = buildCodeBuddyInvocation("干活", "m", null, "full", true);
	assert.ok(streamed.args.includes("stream-json"));
	assert.ok(!streamed.args.includes("--verbose"));

	const state = createToolCallState();
	const run = parseCodeBuddyStepLine(
		JSON.stringify({
			type: "assistant",
			message: {
				content: [
					{ type: "thinking", thinking: "先读文件" },
					{
						type: "tool_use",
						id: "cb-1",
						name: "Read",
						input: { file_path: "C:\\work\\a.txt" },
					},
				],
			},
		}),
		state,
	);
	assert.deepEqual(
		run.map((step) => [step.type, step.id, step.state, step.name, step.detail]),
		[["tool", "cb-1", "run", "Read", "a.txt"]],
	);
	const done = parseCodeBuddyStepLine(
		JSON.stringify({
			type: "user",
			message: {
				content: [
					{ type: "tool_result", tool_use_id: "cb-1", is_error: false, content: "全文不展示" },
				],
			},
		}),
		state,
	);
	assert.deepEqual(
		done.map((step) => [step.type, step.id, step.state, step.name, step.detail, step.failed]),
		[["tool", "cb-1", "done", "Read", "a.txt", undefined]],
	);

	const run2 = parseCodeBuddyStepLine(
		JSON.stringify({
			type: "assistant",
			message: {
				content: [{ type: "tool_use", id: "cb-2", name: "Bash", input: { command: "ls" } }],
			},
		}),
		state,
	);
	assert.equal(run2[0]?.detail, "ls");
	const failed = parseCodeBuddyStepLine(
		JSON.stringify({
			type: "user",
			message: { content: [{ type: "tool_result", tool_use_id: "cb-2", is_error: true }] },
		}),
		state,
	);
	assert.deepEqual(
		failed.map((step) => [step.type, step.id, step.state, step.name, step.detail, step.failed]),
		[["tool", "cb-2", "failed", "Bash", "ls", true]],
	);

	// text / 非 JSON 不产生步骤；缺 tool_use 的失败保持旧行为（status）。
	assert.deepEqual(
		parseCodeBuddyStepLine(
			JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "做完了" }] } }),
			state,
		),
		[],
	);
	const orphan = parseCodeBuddyStepLine(
		JSON.stringify({
			type: "user",
			message: { content: [{ type: "tool_result", tool_use_id: "missing", is_error: true }] },
		}),
		state,
	);
	assert.equal(orphan[0]?.type, "status");
	assert.equal(orphan[0]?.failed, true);
});

test("Qoder：有 onStep 用 -o stream-json；Claude 风格工具事件成对（真机工具事件未验）", () => {
	const call = {
		prompt: "干活",
		cwd: "/tmp",
		tools: "all" as const,
		timeoutMs: 1000,
		label: "t",
	};
	const plain = buildQoderInvocation(call, "m");
	assert.equal(plain.args[plain.args.indexOf("-o") + 1], "json");
	const streamed = buildQoderInvocation({ ...call, onStep: () => {} }, "m");
	assert.equal(streamed.args[streamed.args.indexOf("-o") + 1], "stream-json");

	// 2026-12-17 探针只到 system init / artifacts_update / model_queue_status（模型排队超时）；
	// 工具事件按 Claude 风格样例构造，未真机验证。
	const state = createToolCallState();
	assert.deepEqual(
		parseQoderStepLine(JSON.stringify({ type: "system", subtype: "init", session_id: "q-1" }), state),
		[],
	);
	assert.deepEqual(
		parseQoderStepLine(
			JSON.stringify({ type: "system", subtype: "artifacts_update", artifacts: [] }),
			state,
		),
		[],
	);
	const run = parseQoderStepLine(
		JSON.stringify({
			type: "assistant",
			message: {
				content: [
					{
						type: "tool_use",
						id: "q-t1",
						name: "Read",
						input: { file_path: "/work/a.txt" },
					},
				],
			},
		}),
		state,
	);
	assert.deepEqual(
		run.map((step) => [step.type, step.id, step.state, step.name, step.detail]),
		[["tool", "q-t1", "run", "Read", "a.txt"]],
	);
	const failed = parseQoderStepLine(
		JSON.stringify({
			type: "user",
			message: { content: [{ type: "tool_result", tool_use_id: "q-t1", is_error: true }] },
		}),
		state,
	);
	assert.deepEqual(
		failed.map((step) => [step.type, step.id, step.state, step.name, step.detail, step.failed]),
		[["tool", "q-t1", "failed", "Read", "a.txt", true]],
	);
});

test("豆包：有 onStep 用 stream-json；流式 tool_use 与最终 tool_calls 对齐不重复", () => {
	const streamed = buildDoubaoInvocation("x", "D:/work", "m", "full", null, true);
	assert.equal(streamed.args[streamed.args.length - 1], "stream-json");
	const plain = buildDoubaoInvocation("x", "D:/work", "m", "full");
	assert.equal(plain.args[plain.args.length - 1], "json");

	const state = createToolCallState();
	const stream = createDoubaoStreamContext();
	const events: CliStepEvent[] = [];
	const lines = [
		JSON.stringify({
			type: "assistant",
			message: {
				content: [
					{ type: "tool_use", id: "d-1", name: "Read", input: { file_path: "C:\\work\\a.txt" } },
				],
			},
		}),
		JSON.stringify({
			type: "assistant",
			message: { content: [{ type: "tool_use", id: "d-2", name: "Bash", input: { command: "ls" } }] },
		}),
		JSON.stringify({
			type: "result",
			subtype: "success",
			is_error: false,
			session_id: "d-s",
			result: { type: "text", content: "完成" },
			tool_calls: [
				{ name: "Read", input: { file_path: "a.txt" }, result: { is_error: false } },
				{ name: "Bash", input: { command: "ls" }, result: { is_error: true } },
			],
		}),
	];
	for (const line of lines) {
		for (const step of parseDoubaoStepLine(line, state)) {
			trackDoubaoStreamStep(stream, step);
			events.push(step);
		}
	}
	assert.deepEqual(
		events.map((step) => [step.type, step.id, step.state, step.name]),
		[
			["tool", "d-1", "run", "Read"],
			["tool", "d-2", "run", "Bash"],
		],
	);
	const reading = interpretDoubao(lines.join("\n"), 0, (step) => events.push(step), stream);
	assert.equal(reading.ok, true);
	assert.equal(reading.sessionId, "d-s");
	assert.deepEqual(
		events.map((step) => [step.type, step.id, step.state, step.name, step.failed]),
		[
			["tool", "d-1", "run", "Read", undefined],
			["tool", "d-2", "run", "Bash", undefined],
			["tool", "d-1", "done", "Read", undefined],
			["tool", "d-2", "failed", "Bash", true],
		],
	);

	// 流里完全没有工具事件时保持旧口径：最终 tool_calls 逐条补发（无 id/state）。
	const fallback: CliStepEvent[] = [];
	const resultOnly = JSON.stringify({
		type: "result",
		is_error: false,
		result: { type: "text", content: "完成" },
		tool_calls: [{ name: "Read", input: { file_path: "a.txt" } }],
	});
	interpretDoubao(resultOnly, 0, (step) => fallback.push(step), createDoubaoStreamContext());
	assert.equal(fallback.length, 1);
	assert.equal(fallback[0]?.name, "Read");
	assert.equal(fallback[0]?.state, undefined);

	// 流式已经用 user.tool_result 收束的工具，不再从最终 tool_calls 重复补发。
	const ctx = createDoubaoStreamContext();
	const seen: CliStepEvent[] = [];
	const state2 = createToolCallState();
	for (const line of [
		JSON.stringify({
			type: "assistant",
			message: { content: [{ type: "tool_use", id: "d-3", name: "Read", input: { file_path: "a.txt" } }] },
		}),
		JSON.stringify({
			type: "user",
			message: { content: [{ type: "tool_result", tool_use_id: "d-3", is_error: false }] },
		}),
	]) {
		for (const step of parseDoubaoStepLine(line, state2)) {
			trackDoubaoStreamStep(ctx, step);
			seen.push(step);
		}
	}
	const doneReading = interpretDoubao(
		JSON.stringify({
			type: "result",
			is_error: false,
			result: { type: "text", content: "ok" },
			tool_calls: [{ name: "Read", input: { file_path: "a.txt" } }],
		}),
		0,
		(step) => seen.push(step),
		ctx,
	);
	assert.equal(doneReading.ok, true);
	assert.equal(seen.length, 2, "run + done 之外不许再补发 tool_calls");
});

test("Copilot：--output-format json 本身实时；tool.execution_start/complete 成对", () => {
	const call = {
		prompt: "只回复 OK",
		cwd: "/tmp",
		model: "",
		permission: "full" as const,
		timeoutMs: 1000,
		label: "t",
	};
	assert.deepEqual(buildCopilotInvocation(call).args, [
		"--allow-all",
		"-p",
		"只回复 OK",
		"--output-format",
		"json",
	]);

	const state = createToolCallState();
	const start = parseCopilotStepLine(
		JSON.stringify({
			type: "tool.execution_start",
			data: { toolCallId: "tc-1", toolName: "bash", arguments: { command: "ls -la" } },
		}),
		state,
	);
	assert.deepEqual(
		start.map((step) => [step.type, step.id, step.state, step.name, step.detail]),
		[["tool", "tc-1", "run", "bash", "ls -la"]],
	);
	const done = parseCopilotStepLine(
		JSON.stringify({
			type: "tool.execution_complete",
			data: { toolCallId: "tc-1", success: true },
		}),
		state,
	);
	assert.deepEqual(
		done.map((step) => [step.type, step.id, step.state, step.name, step.detail, step.failed]),
		[["tool", "tc-1", "done", "bash", "ls -la", undefined]],
	);
	// arguments 也可能是 JSON 字符串。
	const start2 = parseCopilotStepLine(
		JSON.stringify({
			type: "tool.execution_start",
			data: { toolCallId: "tc-2", toolName: "read", arguments: '{"path":"C:\\\\work\\\\a.txt"}' },
		}),
		state,
	);
	assert.equal(start2[0]?.detail, "a.txt");
	const failed = parseCopilotStepLine(
		JSON.stringify({
			type: "tool.execution_complete",
			data: { toolCallId: "tc-2", success: false },
		}),
		state,
	);
	assert.deepEqual(
		failed.map((step) => [step.type, step.id, step.state, step.name, step.detail, step.failed]),
		[["tool", "tc-2", "failed", "read", "a.txt", true]],
	);
	assert.deepEqual(
		parseCopilotStepLine(
			JSON.stringify({ type: "assistant.tool_call_delta", data: { toolCallId: "x" } }),
			state,
		),
		[],
	);
	assert.deepEqual(
		parseCopilotStepLine(JSON.stringify({ type: "assistant.message", data: { toolRequests: [] } }), state),
		[],
	);
});

test("Pi：tool_execution_start/end 成对；其他事件不产生步骤", () => {
	const state = createToolCallState();
	const start = parsePiStepLine(
		JSON.stringify({
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "read",
			args: { path: "C:\\work\\a.txt" },
		}),
		state,
	);
	assert.deepEqual(
		start.map((step) => [step.type, step.id, step.state, step.name, step.detail]),
		[["tool", "tc-1", "run", "read", "a.txt"]],
	);
	const done = parsePiStepLine(
		JSON.stringify({ type: "tool_execution_end", toolCallId: "tc-1", isError: false }),
		state,
	);
	assert.deepEqual(
		done.map((step) => [step.type, step.id, step.state, step.name, step.detail, step.failed]),
		[["tool", "tc-1", "done", "read", "a.txt", undefined]],
	);
	const run2 = parsePiStepLine(
		JSON.stringify({
			type: "tool_execution_start",
			toolCallId: "tc-2",
			toolName: "bash",
			args: { command: "ls" },
		}),
		state,
	);
	assert.equal(run2[0]?.detail, "ls");
	const failed = parsePiStepLine(
		JSON.stringify({ type: "tool_execution_end", toolCallId: "tc-2", isError: true }),
		state,
	);
	assert.deepEqual(
		failed.map((step) => [step.type, step.id, step.state, step.name, step.failed]),
		[["tool", "tc-2", "failed", "bash", true]],
	);
	assert.deepEqual(parsePiStepLine(JSON.stringify({ type: "message_update" }), state), []);
	assert.deepEqual(parsePiStepLine("not json", state), []);
});

test("Amp：有 onStep 才带 --stream-json；Claude 风格流解析（真机只测到 result error）", () => {
	const base = { prompt: "x", cwd: "/tmp", timeoutMs: 1000, label: "t" };
	assert.deepEqual(buildAmpInvocation(base).args, ["-x"]);
	const streamed = buildAmpInvocation({ ...base, onStep: () => {} });
	assert.deepEqual(streamed.args, ["-x", "--stream-json"]);
	const modeled = buildAmpInvocation({
		...base,
		model: "openai/gpt-5.1",
		onStep: () => {},
	});
	assert.deepEqual(modeled.args, ["--model", "openai/gpt-5.1", "-x", "--stream-json"]);

	// 2026-12-17 真机账号 Out of Credits：只到 system / assistant / user / result error，
	// 工具事件按 Claude 风格样例构造，未真机验证。
	const state = createToolCallState();
	const run = parseAmpStepLine(
		JSON.stringify({
			type: "assistant",
			message: { content: [{ type: "tool_use", id: "a-1", name: "Bash", input: { command: "ls" } }] },
		}),
		state,
	);
	assert.deepEqual(
		run.map((step) => [step.type, step.id, step.state, step.name, step.detail]),
		[["tool", "a-1", "run", "Bash", "ls"]],
	);
	const failed = parseAmpStepLine(
		JSON.stringify({
			type: "user",
			message: { content: [{ type: "tool_result", tool_use_id: "a-1", is_error: true }] },
		}),
		state,
	);
	assert.deepEqual(
		failed.map((step) => [step.type, step.id, step.state, step.name, step.failed]),
		[["tool", "a-1", "failed", "Bash", true]],
	);

	const ok = parseAmpStreamStdout(
		[
			JSON.stringify({ type: "system", subtype: "init", session_id: "amp-s" }),
			JSON.stringify({
				type: "assistant",
				message: { content: [{ type: "text", text: "working" }] },
			}),
			JSON.stringify({
				type: "result",
				subtype: "success",
				is_error: false,
				result: "AMP-OK",
				session_id: "amp-s",
			}),
		].join("\n"),
		0,
	);
	assert.deepEqual(ok, { ok: true, sessionId: null, text: "AMP-OK", error: null });
	const outOfCredits = parseAmpStreamStdout(
		JSON.stringify({
			type: "result",
			subtype: "error_during_execution",
			is_error: true,
			result: "You are out of credits",
		}),
		0,
	);
	assert.equal(outOfCredits.ok, false);
	assert.match(outOfCredits.error ?? "", /out of credits/);
	const exited = parseAmpStreamStdout(
		JSON.stringify({ type: "result", is_error: false, result: "OK" }),
		1,
	);
	assert.equal(exited.ok, false);
	assert.match(exited.error ?? "", /退出码 1/);
});

test("runCliProcess：stdoutFile + onLine 在进程退出前增量尾读完整行，退出后补尾行不重复", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cli-file-tail-"));
	const file = join(dir, "stdout.jsonl");
	const marker = join(dir, "line1-seen");
	const script = [
		"const fs = require('node:fs');",
		"fs.writeSync(1, JSON.stringify({type:'a'}) + '\\n');",
		"const wait = new Int32Array(new SharedArrayBuffer(4));",
		"const started = Date.now();",
		"while (!fs.existsSync(process.env.TAIL_MARKER) && Date.now() - started < 4000) {",
		"  Atomics.wait(wait, 0, 0, 20);",
		"}",
		"const ok = fs.existsSync(process.env.TAIL_MARKER);",
		"fs.writeSync(1, JSON.stringify({type:'b'}));",
		"process.exit(ok ? 0 : 3);",
	].join("\n");
	const lines: string[] = [];
	try {
		const result = await runCliProcess({
			label: "file-tail",
			command: process.execPath,
			args: ["-e", script],
			stdin: null,
			cwd: dir,
			timeoutMs: 10_000,
			stdoutFile: file,
			env: { ...process.env, TAIL_MARKER: marker },
			onLine: (line) => {
				lines.push(line);
				if (line.includes('"type":"a"')) writeFileSync(marker, "seen");
			},
			interpret: () => ({ ok: true, sessionId: null, error: null, result: "ok" }),
		});
		assert.equal(result.exitCode, 0, "首行必须在进程退出前送达，否则子进程超时退出 3");
		assert.deepEqual(lines, ['{"type":"a"}', '{"type":"b"}']);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("新流式档 run 适配器：onStep 边跑边收步骤，结果判定 / 会话号仍按旧口径", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cli-stream-run-"));
	const fake = (name: string, lines: unknown[], prelude = ""): string => {
		const file = join(dir, name);
		const source = [
			prelude,
			`const lines = ${JSON.stringify(lines)};`,
			"process.stdout.write(lines.map((line) => JSON.stringify(line)).join('\\n') + '\\n');",
		].join("\n");
		writeFileSync(file, source, "utf8");
		return file;
	};
	try {
		const cbSteps: CliStepEvent[] = [];
		const codebuddy = await runCodeBuddy({
			prompt: "x",
			cwd: dir,
			timeoutMs: 10_000,
			label: "t",
			model: "m",
			permission: "full",
			bin: fake("codebuddy.mjs", [
				{ type: "system", subtype: "init", session_id: "cb-s" },
				{
					type: "assistant",
					message: {
						content: [
							{ type: "tool_use", id: "cb-1", name: "Read", input: { file_path: "C:\\work\\a.txt" } },
						],
					},
				},
				{
					type: "user",
					message: { content: [{ type: "tool_result", tool_use_id: "cb-1", is_error: false }] },
				},
				{
					type: "result",
					subtype: "success",
					is_error: false,
					result: "CB-OK",
					session_id: "cb-s",
					permission_denials: [],
				},
			]),
			onStep: (step) => cbSteps.push(step),
		});
		assert.equal(codebuddy.ok, true);
		assert.equal(codebuddy.result, "CB-OK");
		assert.equal(codebuddy.sessionId, "cb-s");
		assert.deepEqual(
			cbSteps.map((step) => [step.type, step.id, step.state, step.name]),
			[
				["tool", "cb-1", "run", "Read"],
				["tool", "cb-1", "done", "Read"],
			],
		);

		const dbSteps: CliStepEvent[] = [];
		const doubao = await runDoubao({
			prompt: "x",
			cwd: dir,
			timeoutMs: 10_000,
			label: "t",
			model: "m",
			permission: "full",
			bin: fake("doubao.mjs", [
				{
					type: "assistant",
					message: {
						content: [
							{ type: "tool_use", id: "db-1", name: "Read", input: { file_path: "C:\\work\\a.txt" } },
						],
					},
				},
				{
					type: "result",
					subtype: "success",
					is_error: false,
					session_id: "db-s",
					result: { type: "text", content: "DB-OK" },
					tool_calls: [
						{ name: "Read", input: { file_path: "a.txt" }, result: { is_error: false } },
					],
				},
			]),
			onStep: (step) => dbSteps.push(step),
		});
		assert.equal(doubao.ok, true);
		assert.equal(doubao.result, "DB-OK");
		assert.equal(doubao.sessionId, "db-s");
		assert.deepEqual(
			dbSteps.map((step) => [step.type, step.id, step.state, step.name]),
			[
				["tool", "db-1", "run", "Read"],
				["tool", "db-1", "done", "Read"],
			],
		);

		const cpSteps: CliStepEvent[] = [];
		const copilot = await runCopilot({
			prompt: "x",
			cwd: dir,
			model: "",
			permission: "full",
			timeoutMs: 10_000,
			label: "t",
			bin: fake("copilot.mjs", [
				{ type: "session.start", data: { sessionId: "cp-s" } },
				{
					type: "tool.execution_start",
					data: { toolCallId: "cp-1", toolName: "bash", arguments: { command: "ls" } },
				},
				{ type: "tool.execution_complete", data: { toolCallId: "cp-1", success: true } },
				{ type: "assistant.message", data: { content: "CP-OK" } },
				{ type: "assistant.turn_end" },
				{ type: "result", sessionId: "cp-s", exitCode: 0 },
			]),
			onStep: (step) => cpSteps.push(step),
		});
		assert.equal(copilot.ok, true);
		assert.equal(copilot.result, "CP-OK");
		assert.equal(copilot.sessionId, "cp-s");
		assert.deepEqual(
			cpSteps.map((step) => [step.type, step.id, step.state, step.name]),
			[
				["tool", "cp-1", "run", "bash"],
				["tool", "cp-1", "done", "bash"],
			],
		);

		const piSteps: CliStepEvent[] = [];
		const pi = await runPi({
			prompt: "x",
			cwd: dir,
			model: "",
			permission: "full",
			timeoutMs: 10_000,
			label: "t",
			bin: fake("pi.mjs", [
				{ type: "session", id: "pi-s" },
				{
					type: "tool_execution_start",
					toolCallId: "pi-1",
					toolName: "read",
					args: { path: "C:\\work\\a.txt" },
				},
				{ type: "tool_execution_end", toolCallId: "pi-1", isError: false },
				{
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "PI-OK" }] },
				},
				{
					type: "agent_end",
					messages: [{ role: "assistant", content: [{ type: "text", text: "PI-OK" }] }],
				},
			]),
			onStep: (step) => piSteps.push(step),
		});
		assert.equal(pi.ok, true);
		assert.equal(pi.result, "PI-OK");
		assert.equal(pi.sessionId, "pi-s");
		assert.deepEqual(
			piSteps.map((step) => [step.type, step.id, step.state, step.name]),
			[
				["tool", "pi-1", "run", "read"],
				["tool", "pi-1", "done", "read"],
			],
		);

		const ampSteps: CliStepEvent[] = [];
		const amp = await runAmp({
			prompt: "x",
			cwd: dir,
			timeoutMs: 10_000,
			label: "t",
			bin: fake(
				"amp.mjs",
				[
					{ type: "system", subtype: "init" },
					{
						type: "assistant",
						message: {
							content: [{ type: "tool_use", id: "am-1", name: "Bash", input: { command: "ls" } }],
						},
					},
					{
						type: "user",
						message: { content: [{ type: "tool_result", tool_use_id: "am-1", is_error: false }] },
					},
					{ type: "result", subtype: "success", is_error: false, result: "AMP-OK" },
				],
				"if (!process.argv.includes('--stream-json')) process.exit(9);",
			),
			onStep: (step) => ampSteps.push(step),
		});
		assert.equal(amp.ok, true);
		assert.equal(amp.result, "AMP-OK");
		assert.equal(amp.sessionId, null);
		assert.deepEqual(
			ampSteps.map((step) => [step.type, step.id, step.state, step.name]),
			[
				["tool", "am-1", "run", "Bash"],
				["tool", "am-1", "done", "Bash"],
			],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ── 统计行 / steps.jsonl ───────────────────────────────────────────── */

test("统计：读 / 命令 / 写 / 失败各算一类；state=run 不重复计数；空事件不硬凑一行", () => {
	const steps: CliStepEvent[] = [
		// 2026-12-09 起点上报：run 与终态是同一次调用，只算终态。
		{ type: "tool", id: "t1", state: "run", name: "read", detail: "a.txt", at: "" },
		{ type: "tool", id: "t1", state: "done", name: "read", detail: "a.txt", at: "" },
		{ type: "tool", name: "bash", detail: "ls", at: "" },
		{ type: "tool", name: "write", detail: "b.txt", at: "" },
		{ type: "status", name: "bash", detail: "退出码 1", failed: true, at: "" },
	];
	const stats = summarizeSteps(steps);
	assert.deepEqual(stats, {
		reads: 1,
		writes: 1,
		commands: 1,
		other: 0,
		total: 3,
		failed: 1,
	});
	assert.equal(
		formatStatsLine(stats),
		"（过程：读了 1 个文件、跑了 1 条命令、改了 1 个文件；1 次失败）",
	);
	assert.equal(formatStatsLine(emptyToolStats()), null);
	assert.equal(stepLineOf(steps[0]!), "读取 a.txt");
	assert.equal(stepLineOf(steps[4]!), "退出码 1（失败）");
});

test("WORK_STEP_RUN_EVENTS：默认开，false/0/off 才关", () => {
	assert.equal(stepRunEventsEnabled({}), true);
	assert.equal(stepRunEventsEnabled({ WORK_STEP_RUN_EVENTS: "true" }), true);
	for (const value of ["false", "0", "off", "FALSE", " off "]) {
		assert.equal(stepRunEventsEnabled({ WORK_STEP_RUN_EVENTS: value }), false, value);
	}
	// 只认这三档；其它值（含 "no"）保持默认开。
	assert.equal(stepRunEventsEnabled({ WORK_STEP_RUN_EVENTS: "no" }), true);
});

test("runCliProcess：onLine 按行回调，末行无换行也补发", async () => {
	const lines: string[] = [];
	const result = await runCliProcess({
		label: "lines",
		command: process.execPath,
		args: ["-e", "process.stdout.write('{\"a\":1}\\n{\"b\":2}')"],
		stdin: null,
		cwd: tmpdir(),
		timeoutMs: 10_000,
		onLine: (line) => lines.push(line),
		interpret: () => ({ ok: true, sessionId: null, error: null, result: "ok" }),
	});
	assert.equal(result.ok, true);
	assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
});

test("dispatchTask：步骤落 steps.jsonl、算出统计；关开关后既不落盘也不回统计", async () => {
	const workRoot = mkdtempSync(join(tmpdir(), "cli-steps-"));
	const ticket = {
		id: "t-steps",
		prompt: "演示",
		status: "dispatching",
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
		options: { dry: false, maxTasks: 1, workRoot },
	} as Ticket;
	const task: PlannedTask = {
		title: "演示",
		slug: "demo",
		instruction: "做点事。",
		done_when: "REPORT.md 写清楚。",
		dependsOn: [],
		writes: [],
	};
	const report = '```json\n{"status":"ready","summary":"完成","artifacts":[]}\n```';
	const makeEmployee = (seen: { onStep: boolean }): Employee => ({
		kind: "claude-code",
		capabilities: { artifacts: "taskDir", canWriteFiles: true },
		run: async (employeeTask) => {
			seen.onStep = typeof employeeTask.onStep === "function";
			employeeTask.onStep?.({ type: "tool", name: "read", detail: "a.txt", at: "" });
			employeeTask.onStep?.({ type: "tool", name: "bash", detail: "ls", at: "" });
			employeeTask.onStep?.({ type: "tool", name: "write", detail: "b.txt", at: "" });
			employeeTask.onStep?.({
				type: "status",
				name: "bash",
				detail: "退出码 1",
				failed: true,
				at: "",
			});
			return {
				processOk: true,
				exitCode: 0,
				timedOut: false,
				aborted: false,
				reportRaw: report,
				stderrTail: "",
				sessionId: null,
				error: null,
			};
		},
	});

	try {
		const firstSeen = { onStep: false };
		const first = await dispatchTask(ticket, task, 1, workRoot, undefined, [], {
			employeeKind: "claude-code",
			employeeFactory: () => makeEmployee(firstSeen),
			streamEvents: true,
		});
		assert.equal(firstSeen.onStep, true);
		assert.deepEqual(first.toolStats, {
			reads: 1,
			writes: 1,
			commands: 1,
			other: 0,
			total: 3,
			failed: 1,
		});
		const stepsFile = join(workRoot, "01-demo", STEPS_FILE);
		const written = readSteps(stepsFile);
		assert.equal(written.length, 4);
		assert.equal(written[0]?.name, "read");
		assert.equal(written[3]?.failed, true);

		const secondSeen = { onStep: false };
		const second = await dispatchTask(ticket, task, 1, workRoot, undefined, [], {
			employeeKind: "claude-code",
			employeeFactory: () => makeEmployee(secondSeen),
			streamEvents: false,
		});
		assert.equal(secondSeen.onStep, false);
		assert.equal(second.toolStats, undefined);
		assert.equal(existsSync(stepsFile), false);
	} finally {
		rmSync(workRoot, { recursive: true, force: true });
	}
});

test("回滚开关：CHANCELLOR_CLI_STREAM_EVENTS=false/0/off 才关，默认开", () => {
	assert.equal(cliStreamEventsEnabled({} as NodeJS.ProcessEnv), true);
	assert.equal(
		cliStreamEventsEnabled({ CHANCELLOR_CLI_STREAM_EVENTS: "false" }),
		false,
	);
	assert.equal(
		cliStreamEventsEnabled({ CHANCELLOR_CLI_STREAM_EVENTS: "0" }),
		false,
	);
	assert.equal(
		cliStreamEventsEnabled({ CHANCELLOR_CLI_STREAM_EVENTS: "off" }),
		false,
	);
	assert.equal(
		cliStreamEventsEnabled({ CHANCELLOR_CLI_STREAM_EVENTS: "true" }),
		true,
	);
});
