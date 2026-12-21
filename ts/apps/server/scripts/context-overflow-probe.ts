#!/usr/bin/env node
/**
 * context_overflow 真实注入探针（阶段 1.2 补齐）。
 *
 * 走完整产品链路：chatStream → durable GenerationTask → retryingModels（chat-retry）
 * → @lifediary/llm openai-completions → 本地假上游 HTTP。
 * 假上游按剧本在**第一次正常生成请求**返回「上下文超长」400；内核 GenerationTask
 * 看见 overflow + compaction.enabled，创建阻塞压缩任务 → 摘要请求（同模型）成功
 * → 下一轮生成请求成功。探针统计 N 次里恢复数、真实请求序列、写工具执行次数。
 *
 * 场景：
 *   1. overflow-only   ：无写工具，1 次 overflow → 摘要 → 恢复（N=20）
 *   2. overflow-write  ：先执行 write 工具落盘一次，下一轮生成请求才 overflow；
 *                        压缩后继续生成。断言：恢复成功 + write 只执行 1 次（无误重写）
 *   3. write-then-429  ：先执行 write 工具，下一轮生成请求 429；断言：不自动重试（1 次请求）
 *
 * 不落仓库 .data：所有持久化文件 / providers / 工作目录都在 os.tmpdir()，跑完自删。
 * 用法（在 ts/apps/server 下）：
 *   node --import tsx scripts/context-overflow-probe.ts
 *   node --import tsx scripts/context-overflow-probe.ts --n 2
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROVIDER_ID = "ctx-probe";
const MODEL_ID = "ctx-probe-model";
const KEY_ENV = "CTX_PROBE_KEY";
const MARKER_PREFIX = "CTXPROBE-";
const OVERFLOW_MESSAGE =
	"This model's maximum context length is 200000 tokens, but your messages are too long.";
const WRITE_CONTENT = "written once by context-overflow probe\n";

type ScenarioKind = "overflow-only" | "overflow-write" | "write-then-429";

interface RequestRecord {
	body: Record<string, unknown>;
	kind: "summary" | "normal";
	marker: string;
	status: "ok" | "overflow" | "rate_limited" | "tool_call";
}

interface ScenarioState {
	marker: string;
	kind: ScenarioKind;
	normalCalls: number;
	summaryCalls: number;
	requests: RequestRecord[];
}

const root = mkdtempSync(join(tmpdir(), "lifediary-ctx-probe-"));
const workdir = join(root, "work");
mkdirSync(workdir, { recursive: true });
const originalEnv = { ...process.env };

// 所有环境路径指向临时目录，先设 env 再动态 import agent 模块。
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_GATE_AUDIT_PATH = join(root, "gate-blocks.jsonl");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.MEMORY_ENABLED = "false";
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHIEF_PARTNER = "false";
process.env.COMPANIONS_ENABLED = "false";
process.env.CHANCELLOR_ENABLED = "false";
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.ROUTINES_STATE_PATH = join(root, "routines.json");
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.EVENT_LOG = "off";
process.env.PROVIDERS_CONFIG = "true";
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.MODEL_RUNTIME_PATH = join(root, "runtime.json");
process.env.STORAGE_RETENTION = "off";
process.env.STORAGE_ARCHIVE_DIR = join(root, "archive");
process.env.TOOL_RESULT_SPILL_DIR = join(root, "tool-results");
process.env.CHAT_RETRY_BASE_MS = "1";
process.env[KEY_ENV] = "probe-key";
process.env.AGENT_COMPACT_ENABLED = "true";
// 防止误用外部环境里的 LLM 配置
delete process.env.LLM_API_KEY;
delete process.env.LLM_BASE_URL;
delete process.env.LLM_MODEL;
delete process.env.LLM_PROVIDER;

const { installRealAgentDelegationPort } = await import(
	"../src/agent-delegation-port.test-support.ts"
);
installRealAgentDelegationPort();
const { resetChatRetryStateForTest } = await import("@lifediary/agent/chat-retry.ts");
const { resetReadFileStateForTest } = await import("@lifediary/agent/read-file-state.ts");

// ── 假上游 ─────────────────────────────────────────────────────

let states = new Map<string, ScenarioState>();

function markerOf(body: Record<string, unknown>): string {
	const text = JSON.stringify(body);
	const match = new RegExp(`${MARKER_PREFIX}[A-Za-z0-9-]+`).exec(text);
	return match?.[0] ?? "UNKNOWN";
}

function isSummaryRequest(body: Record<string, unknown>): boolean {
	const messages = Array.isArray(body.messages) ? body.messages : [];
	return messages.some((message) => {
		const m = message as { role?: string; content?: unknown };
		if (m.role !== "system") return false;
		const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
		return text.includes("You are a context summarization assistant");
	});
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(body));
}

function chunk(delta: Record<string, unknown>, finishReason: string | null): unknown {
	return {
		id: "ctx-probe-chunk",
		object: "chat.completion.chunk",
		created: 0,
		model: MODEL_ID,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
	};
}

function sendSse(res: ServerResponse, chunks: unknown[]): void {
	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	for (const item of chunks) res.write(`data: ${JSON.stringify(item)}\n\n`);
	res.write("data: [DONE]\n\n");
	res.end();
}

function respondForNormal(state: ScenarioState, body: Record<string, unknown>, res: ServerResponse): void {
	const callIndex = state.normalCalls;
	state.normalCalls += 1;

	// tool_call? 写工具放在 call 0（overflow-write / write-then-429 才有）
	if (state.kind !== "overflow-only" && callIndex === 0) {
		const target = join(workdir, `${state.marker}.txt`);
		const record: RequestRecord = { body, kind: "normal", marker: state.marker, status: "tool_call" };
		state.requests.push(record);
		const sse = [
			chunk(
				{
					tool_calls: [
						{
							index: 0,
							id: `call_${state.marker}`,
							type: "function",
							function: {
								name: "write",
								arguments: JSON.stringify({ path: target, content: WRITE_CONTENT }),
							},
						},
					],
				},
				"tool_calls",
			),
		];
		sendSse(res, sse);
		return;
	}

	if (state.kind === "write-then-429") {
		state.requests.push({ body, kind: "normal", marker: state.marker, status: "rate_limited" });
		sendJson(res, 429, {
			error: {
				message: "Rate limit reached for model ctx-probe-model: 429 too many requests.",
				type: "rate_limit_error",
				code: "rate_limit_exceeded",
			},
		});
		return;
	}

	// overflow 场景：第一次正常生成（无工具轮 / 写完工具后的第二轮）返回 overflow
	const overflowAt = state.kind === "overflow-only" ? 0 : 1;
	if (callIndex === overflowAt) {
		state.requests.push({ body, kind: "normal", marker: state.marker, status: "overflow" });
		sendJson(res, 400, {
			error: {
				message: OVERFLOW_MESSAGE,
				type: "invalid_request_error",
				code: "context_length_exceeded",
			},
		});
		return;
	}

	state.requests.push({ body, kind: "normal", marker: state.marker, status: "ok" });
	sendSse(res, [
		chunk({ content: `恢复成功：${state.marker}` }, null),
		chunk({}, "stop"),
	]);
}

function createFakeUpstream(): Server {
	return createServer((req, res) => {
		if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
			sendJson(res, 404, { error: { message: "not found" } });
			return;
		}
		const parts: Buffer[] = [];
		req.on("data", (part: Buffer) => parts.push(Buffer.from(part)));
		req.on("end", () => {
			let body: Record<string, unknown> = {};
			try {
				body = JSON.parse(Buffer.concat(parts).toString("utf8")) as Record<string, unknown>;
			} catch {
				/* 坏体按空体 */
			}
			const marker = markerOf(body);
			const state = states.get(marker);
			if (!state) {
				sendJson(res, 400, { error: { message: `unknown probe marker ${marker}` } });
				return;
			}
			if (isSummaryRequest(body)) {
				state.summaryCalls += 1;
				state.requests.push({ body, kind: "summary", marker, status: "ok" });
				sendSse(res, [
					chunk({ content: "## Goal\n探针压缩摘要\n\n## Progress\n### Done\n- 已压缩旧上下文" }, null),
					chunk({}, "stop"),
				]);
				return;
			}
			respondForNormal(state, body, res);
		});
	});
}

async function listen(server: Server): Promise<string> {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address() as AddressInfo;
	return `http://127.0.0.1:${address.port}/v1`;
}

function writeProvidersFile(baseUrl: string): void {
	writeFileSync(
		process.env.PROVIDERS_PATH!,
		`${JSON.stringify(
			{
				schemaVersion: 1,
				providers: [
					{
						id: PROVIDER_ID,
						name: "本地假上游",
						baseUrl,
						keyEnv: KEY_ENV,
						models: [MODEL_ID],
						modelMeta: { [MODEL_ID]: { contextWindow: 200_000, maxTokens: 10_000 } },
						modelThinkingLevels: { [MODEL_ID]: ["off", "low", "high"] },
						createdAt: new Date().toISOString(),
					},
				],
			},
			null,
			2,
		)}\n`,
	);
}

// ── 探针场景 ───────────────────────────────────────────────────

interface RunResult {
	status: string;
	normalCalls: number;
	summaryCalls: number;
	writeStarts: number;
	writeEnds: number;
	fileContent: string | null;
	requestKinds: string[];
	requests: RequestRecord[];
	text: string;
}

function parseCount(argv: string[]): number {
	const index = argv.indexOf("--n");
	if (index < 0) return 20;
	const value = Number(argv[index + 1]);
	return Number.isInteger(value) && value > 0 ? value : 20;
}

const seedText = (marker: string, turn: number) =>
	`${marker} 历史记录第 ${turn} 条：${"这是一段用于撑起压缩候选的旧上下文句子。".repeat(20)}`;

async function main(): Promise<void> {
	const n = parseCount(process.argv.slice(2));
	const server = createFakeUpstream();
	let exitCode = 1;
	try {
		const baseUrl = await listen(server);
		writeProvidersFile(baseUrl);
		const { BACKGROUND_CONTEXT: CTX } = await import("@earendil-works/chord/context");
		const session = await import("@lifediary/agent/agent/session.ts");
		const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");

		async function runOne(kind: ScenarioKind, index: number): Promise<RunResult> {
			const marker = `${MARKER_PREFIX}${kind}-${index}`;
			const state: ScenarioState = {
				marker,
				kind,
				normalCalls: 0,
				summaryCalls: 0,
				requests: [],
			};
			states.set(marker, state);
			resetChatRetryStateForTest();
			resetReadFileStateForTest();
			const chat = await session.openChat(undefined, undefined, "worker");
			if (!chat) throw new Error("openChat failed（providers.json 装配失败？）");
			await chat.conversation.configure(
				{ cwd: workdir, compaction: { keepRecentTokens: 150 } },
				CTX,
			);
			// 种 4 条旧 user 条目：保证尾段 > keepRecentTokens 且 cut 之前有内容可压
			for (let turn = 0; turn < 4; turn += 1) {
				await chat.conversation.submit(
					{
						type: "write",
						entry: {
							kind: "pi.user",
							model: [
								{
									role: "user",
									content: [{ type: "text", text: seedText(marker, turn) }],
									timestamp: Date.now(),
								},
							],
						},
					},
					CTX,
				);
			}

			let settledStatus = "unknown";
			let replyText = "";
			let writeStarts = 0;
			let writeEnds = 0;
			const onSettled = (record: { status: string }) => {
				settledStatus = record.status;
			};
			for await (const event of session.chatStream({
				conversation: chat.conversation,
				text: `请处理 ${marker} 的任务`,
				onSettled: onSettled as never,
			})) {
				if (event.type === "tool" && event.name === "write") {
					if (event.status === "start") writeStarts += 1;
					if (event.status === "end") writeEnds += 1;
				}
				if (event.type === "delta") replyText += event.text;
			}
			await new Promise((resolve) => setTimeout(resolve, 30));
			let fileContent: string | null = null;
			try {
				fileContent = readFileSync(join(workdir, `${marker}.txt`), "utf8");
			} catch {
				fileContent = null;
			}
			return {
				status: settledStatus,
				normalCalls: state.normalCalls,
				summaryCalls: state.summaryCalls,
				writeStarts,
				writeEnds,
				fileContent,
				requestKinds: state.requests.map((r) => `${r.kind}:${r.status}`),
				requests: state.requests,
				text: replyText,
			};
		}

		const scenarios: Array<{ kind: ScenarioKind; label: string }> = [
			{ kind: "overflow-only", label: "overflow-only（无写工具 → 压缩 → 恢复）" },
			{ kind: "overflow-write", label: "overflow-write（先写一次再 overflow → 压缩 → 恢复，无误重写）" },
			{ kind: "write-then-429", label: "write-then-429（已执行写工具 + 429 → 不重试）" },
		];

		const summaryRows: Array<{ label: string; runs: RunResult[]; expected: (run: RunResult) => boolean; note: string }> = [];

		for (const scenario of scenarios) {
			const runs: RunResult[] = [];
			for (let index = 0; index < n; index += 1) {
				runs.push(await runOne(scenario.kind, index));
			}

			for (let index = 0; index < n; index += 1) {
				// 打印前几次的请求序列供人工核对（默认 N=20 只打印每组第 0 次）
				if (index === 0) {
					const r = runs[index]!;
					console.log(
						`[trace] ${scenario.kind}#0 requests=${r.requestKinds.join(" → ")} ` +
							`write=${r.writeStarts}/${r.writeEnds} status=${r.status} text=${JSON.stringify(r.text.slice(0, 40))}`,
					);
				}
			}

			if (scenario.kind === "overflow-only") {
				const ok = runs.filter(
					(r) =>
						r.status === "done" &&
						r.normalCalls === 2 &&
						r.summaryCalls === 1 &&
						r.writeStarts === 0 &&
						r.text.includes("恢复成功"),
				).length;
				summaryRows.push({
					label: scenario.label,
					runs,
					expected: (r) => r.status === "done" && r.normalCalls === 2 && r.summaryCalls === 1,
					note: `恢复 ${ok}/${n}`,
				});
			} else if (scenario.kind === "overflow-write") {
				const ok = runs.filter(
					(r) =>
						r.status === "done" &&
						r.normalCalls === 3 &&
						r.summaryCalls === 1 &&
						r.writeStarts === 1 &&
						r.writeEnds === 1 &&
						r.fileContent === WRITE_CONTENT,
				).length;
				summaryRows.push({
					label: scenario.label,
					runs,
					expected: (r) =>
						r.status === "done" &&
						r.normalCalls === 3 &&
						r.summaryCalls === 1 &&
						r.writeStarts === 1 &&
						r.writeEnds === 1 &&
						r.fileContent === WRITE_CONTENT,
					note: `恢复 ${ok}/${n}，write 执行 ${runs[0]?.writeStarts ?? 0} 次`,
				});
			} else {
				const ok = runs.filter(
					(r) =>
						r.status === "unanswered" &&
						r.normalCalls === 2 &&
						r.summaryCalls === 0 &&
						r.writeStarts === 1 &&
						r.writeEnds === 1,
				).length;
				summaryRows.push({
					label: scenario.label,
					runs,
					expected: (r) =>
						r.status === "unanswered" &&
						r.normalCalls === 2 &&
						r.summaryCalls === 0 &&
						r.writeStarts === 1 &&
						r.writeEnds === 1,
					note: `${ok}/${n}（期望不重试）`,
				});
			}
		}

		console.log("");
		console.log("| 场景 | 次数 | 达标 | 平均正常请求 | 平均摘要请求 | 平均 write |");
		console.log("|---|---:|---:|---:|---:|---:|");
		let allOk = true;
		for (const row of summaryRows) {
			const passed = row.runs.filter(row.expected).length;
			if (passed !== row.runs.length) allOk = false;
			const avg = (fn: (r: RunResult) => number) =>
				(row.runs.reduce((sum, r) => sum + fn(r), 0) / row.runs.length).toFixed(2);
			console.log(
				`| ${row.label} | ${row.runs.length} | ${passed}/${row.runs.length} ${passed === row.runs.length ? "PASS" : "FAIL"} | ` +
					`${avg((r) => r.normalCalls)} | ${avg((r) => r.summaryCalls)} | ${avg((r) => r.writeStarts)} |`,
			);
			console.log(`  - ${row.note}`);
			const failed = row.runs.find((r) => !row.expected(r));
			if (failed) {
				console.log(
					`  - 失败样例：status=${failed.status} requests=${failed.requestKinds.join(" → ")} ` +
						`write=${failed.writeStarts}/${failed.writeEnds} text=${JSON.stringify(failed.text.slice(0, 80))}`,
				);
			}
		}
		exitCode = allOk ? 0 : 1;

		await lifecycle.closeHarnessForMaintenance().catch(() => undefined);
		try {
			const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
			partnersStore().close();
		} catch {
			/* 没开过 */
		}
	} finally {
		server.closeAllConnections?.();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		revertEnv();
		// Windows 句柄释放可能延迟，忽略清理失败
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
		} catch {
			/* 留给 OS 清 */
		}
	}
	process.exitCode = exitCode;

	function revertEnv(): void {
		for (const key of Object.keys(process.env)) {
			if (!(key in originalEnv)) delete process.env[key];
		}
		Object.assign(process.env, originalEnv);
	}
}

main().catch((error) => {
	console.error("[context-overflow-probe] 失败：", error);
	process.exitCode = 1;
});
