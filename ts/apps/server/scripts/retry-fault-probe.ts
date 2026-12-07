#!/usr/bin/env node
/**
 * 阶段 1.2 验收探针：四类对话错误在**真实模型调用路径**上是否真的自愈（2026-12-06）。
 *
 * 路径：`chat-retry.retryingModels()` → `@lifediary/llm` 的 provider 装配
 * （`providers.json` → pi-ai `openAICompletionsApi`）→ HTTP → 本地假上游。
 * 不启动服务、不依赖网络；临时 providers.json / runtime.json 写到 `os.tmpdir()`，跑完自删。
 *
 * 假上游（`node:http`）按"剧本"返回：
 *   - `rate_limited`       429 + 限流错误体（含 `rate limit` / `429`）
 *   - `context_overflow`   400 + 上下文超长错误体（含 `maximum context length` / `too long`）
 *   - `empty_completion`   200 正常结束但 `choices` 无内容（空完成）
 *   - `tool_schema`        400 + 指向 `read` 的工具 schema 错误体
 *   - `ok`                 200 + 一段固定文本
 * 剧本按请求顺序消费（最后一个步骤会重复），同时记录每次请求的 tool 名，供断言"摘工具"真的上了线。
 *
 * 五个**本层**用例各跑 N 次，统计 HTTP 调用数与恢复率，决定 PASS/FAIL：
 * rate_limited / empty_completion / tool_schema / 幂等边界 / 总闸关闭。
 * `context_overflow` 单列"跨层"：本层只交回错误、不重发是**正确行为**，真实自愈在
 * pi-durable 内核 `GenerationTask` 的 compaction 分支（`harness/generation.js:407,423`）；
 * `reliability.ts:98` 恒传 compaction（压缩始终开启），我们关掉的只是 `retry`。
 * 探针里另做一条代码路径断言：`compactionSettings(readCompactionConfig(env), new Map()).enabled === true`。
 * 它不计入本层 PASS/FAIL，表格恢复率记 "—（未驱动，内核层）"。
 *
 * 用法（在 `ts/apps/server` 下）：
 *   node --import tsx scripts/retry-fault-probe.ts          # N=20
 *   node --import tsx scripts/retry-fault-probe.ts --n 3    # 快速冒烟
 *
 * 退出码：5 个本层用例全部达标（且跨层前提成立）→ 0；否则 1。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, AssistantMessage, Context, Model, Models, Tool } from "@earendil-works/pi-ai";
import { currentModels } from "@lifediary/llm";
import {
	classifyForRetry,
	noteModelRequestTurn,
	noteWriteToolExecuted,
	resetChatRetryStateForTest,
	retryingModels,
} from "@lifediary/agent/chat-retry.ts";
import { compactionSettings, readCompactionConfig } from "@lifediary/agent/compaction-settings.ts";

const PROVIDER_ID = "retry-probe";
const MODEL_ID = "fault-probe";
const KEY_ENV = "RETRY_PROBE_KEY";
const PROBE_REPLY = "探针固定回复：本轮成功。";

type Step = "rate_limited" | "context_overflow" | "empty_completion" | "tool_schema" | "ok";

interface RunRecord {
	calls: number;
	recovered: boolean;
	text: string;
	stopReason: string;
	errorMessage: string;
	/** 每次 HTTP 请求实际带的 tool 名 */
	toolsPerCall: string[][];
	elapsedMs: number;
}

interface ProbeScript {
	id: string;
	plan: Step[];
	/** 用真实记账（noteModelRequestTurn + noteWriteToolExecuted）模拟"本轮已执行写工具" */
	wroteTool?: boolean;
}

interface Scenario extends ProbeScript {
	label: string;
	/** 覆盖给 chat-retry 的 env（决定总闸 / 单项开关 / 退避） */
	env?: Record<string, string | undefined>;
	/** 按任务口径的期望：本类应发出的 HTTP 调用总数 */
	expectCalls: number;
	expectRecovered: boolean;
	/** 附加断言（返回失败原因；null = 通过） */
	extraCheck?: (record: RunRecord) => string | null;
	/** 附加断言通过时的展示文案 */
	extraSummary?: string;
}

/** 跨层用例：chat-retry 本身不重发 overflow，真实自愈在内核 GenerationTask 的 compaction 分支 */
interface CrossLayerScenario extends ProbeScript {
	label: string;
}

// ── 临时目录 / 模型装配 ───────────────────────────────────────────

const tempRoot = mkdtempSync(join(tmpdir(), "lifediary-retry-probe-"));
const originalEnv = { ...process.env };

// event_log 只用于留痕，探针不需要落库；关掉避免写仓库 .data
process.env.EVENT_LOG = "off";
process.env.LLM_PROVIDER = "probe";
process.env.PROVIDERS_CONFIG = "true";
process.env.PROVIDERS_PATH = join(tempRoot, "providers.json");
process.env.MODEL_RUNTIME_PATH = join(tempRoot, "runtime.json");
process.env[KEY_ENV] = "probe-key";

function chatEnv(extra?: Record<string, string | undefined>): Record<string, string | undefined> {
	return { ...process.env, CHAT_RETRY_BASE_MS: "1", [KEY_ENV]: "probe-key", ...extra };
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
						createdAt: new Date().toISOString(),
					},
				],
			},
			null,
			2,
		)}\n`,
	);
}

// ── 假上游 ────────────────────────────────────────────────────────

let plan: Step[] = ["ok"];
let records: RunRecord["toolsPerCall"] = [];

function setPlan(steps: Step[]): void {
	plan = [...steps];
	records = [];
}

function nextStep(): Step {
	return plan.length > 1 ? plan.shift()! : (plan[0] ?? "ok");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(body));
}

function chunk(delta: Record<string, unknown>, finishReason: string | null): unknown {
	return {
		id: "retry-probe-chunk",
		object: "chat.completion.chunk",
		created: 0,
		model: MODEL_ID,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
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

function respond(step: Step, res: ServerResponse): void {
	switch (step) {
		case "rate_limited":
			sendJson(res, 429, {
				error: {
					message: "Rate limit reached for model fault-probe: 429 too many requests. Please retry later.",
					type: "rate_limit_error",
					code: "rate_limit_exceeded",
				},
			});
			return;
		case "context_overflow":
			sendJson(res, 400, {
				error: {
					message:
						"This model's maximum context length is 200000 tokens, but your messages are too long.",
					type: "invalid_request_error",
					code: "context_length_exceeded",
				},
			});
			return;
		case "tool_schema":
			sendJson(res, 400, {
				error: {
					message:
						"Invalid schema for tool 'read' (tools[2].schema): parameters.properties.path.type must be string.",
					type: "invalid_request_error",
					code: "invalid_tool_schema",
				},
			});
			return;
		case "empty_completion":
			// 正常结束（finish_reason=stop）但没有任何 content / toolCall
			sendSse(res, [chunk({}, "stop")]);
			return;
		case "ok":
			sendSse(res, [chunk({ content: PROBE_REPLY }, null), chunk({}, "stop")]);
			return;
	}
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
				// 空体 / 坏体照常走剧本：探针不靠请求体判定
			}
			const tools = Array.isArray(body.tools)
				? body.tools
						.map((tool) => {
							const entry = tool as { function?: { name?: unknown } };
							return typeof entry.function?.name === "string" ? entry.function.name : "";
						})
						.filter(Boolean)
				: [];
			records.push(tools);
			respond(nextStep(), res);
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

// ── 对话上下文（工具声明走 transcript 的 toolsAdded） ──────────────

const READ_TOOL: Tool = {
	name: "read",
	description: "读取一个文件（探针用）",
	parameters: {
		type: "object",
		properties: { path: { type: "string" } },
		required: ["path"],
	},
};

const WRITE_TOOL: Tool = {
	name: "write",
	description: "写入一个文件（探针用）",
	parameters: {
		type: "object",
		properties: { path: { type: "string" }, content: { type: "string" } },
		required: ["path", "content"],
	},
};

function makeContext(): Context {
	return {
		messages: [
			{
				role: "system",
				content: "你是故障注入探针的测试目标，请只回复一句固定确认语。",
				toolsAdded: [READ_TOOL, WRITE_TOOL],
				timestamp: Date.now(),
			},
			{ role: "user", content: "请回复固定确认语。", timestamp: Date.now() },
		],
	};
}

// ── 单次运行 ─────────────────────────────────────────────────────

async function runOnce(
	models: Models,
	model: Model<Api>,
	scenario: ProbeScript,
	index: number,
): Promise<RunRecord> {
	resetChatRetryStateForTest();
	setPlan(scenario.plan);

	const sessionId = `probe-${scenario.id}-${index}`;
	if (scenario.wroteTool) {
		// 走生产同一份记账：登记本轮 → 标记已执行写工具
		noteModelRequestTurn(4242, `run-${scenario.id}-${index}`, sessionId);
		noteWriteToolExecuted(4242);
	}

	const started = Date.now();
	let message: AssistantMessage;
	try {
		const stream = models.streamSimple(model, makeContext(), {
			sessionId,
			signal: AbortSignal.timeout(10_000),
		});
		message = await stream.result();
	} catch (error) {
		message = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: Date.now(),
		};
	}

	const text = message.content
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("");
	return {
		calls: records.length,
		recovered: message.stopReason !== "error" && text.trim().length > 0,
		text,
		stopReason: message.stopReason,
		errorMessage: message.errorMessage ?? "",
		toolsPerCall: records.map((tools) => [...tools]),
		elapsedMs: Date.now() - started,
	};
}

// ── 场景 ────────────────────────────────────────────────────────

const SCENARIOS: Scenario[] = [
	{
		id: "rate_limited",
		label: "rate_limited（429 退避重试）",
		plan: ["rate_limited", "ok"],
		expectCalls: 2,
		expectRecovered: true,
	},
	{
		id: "empty_completion",
		label: "empty_completion（空完成重试一次）",
		plan: ["empty_completion", "ok"],
		expectCalls: 2,
		expectRecovered: true,
	},
	{
		id: "tool_schema",
		label: "tool_schema（摘工具重试）",
		plan: ["tool_schema", "ok"],
		expectCalls: 2,
		expectRecovered: true,
		extraCheck: (record) => {
			const first = record.toolsPerCall[0] ?? [];
			const second = record.toolsPerCall[1];
			if (!first.includes("read")) return "第一次请求没带 read，摘工具无从验证";
			if (!second) return "第二次请求未发生，摘工具未上线";
			if (second.includes("read")) return "第二次请求仍带 read，摘工具没生效";
			return null;
		},
		extraSummary: "第二次请求已不含 read",
	},
	{
		id: "idempotent",
		label: "幂等边界（本轮已执行写工具 + 429）",
		plan: ["rate_limited", "ok"],
		wroteTool: true,
		expectCalls: 1,
		expectRecovered: false,
	},
	{
		id: "gate_off",
		label: "CHAT_RETRY=off（429）",
		plan: ["rate_limited", "ok"],
		env: { CHAT_RETRY: "off" },
		expectCalls: 1,
		expectRecovered: false,
	},
];

const CROSS_LAYER: CrossLayerScenario = {
	id: "context_overflow",
	label: "context_overflow（压缩后重发）",
	plan: ["context_overflow"],
};

// ── 输出 ────────────────────────────────────────────────────────

function displayWidth(text: string): number {
	let width = 0;
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		width += code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)) ? 2 : 1;
	}
	return width;
}

function padCell(text: string, width: number): string {
	return `${text}${" ".repeat(Math.max(0, width - displayWidth(text)))}`;
}

function printTable(rows: Array<{ label: string; runs: RunRecord[]; recoveryOverride?: string }>): void {
	const headers = ["类别", "次数", "平均调用数", "恢复率"];
	const body = rows.map(({ label, runs, recoveryOverride }) => {
		const calls = runs.reduce((sum, run) => sum + run.calls, 0);
		const recovered = runs.filter((run) => run.recovered).length;
		const avg = runs.length === 0 ? "0.00" : (calls / runs.length).toFixed(2);
		const recovery = recoveryOverride ?? `${recovered}/${runs.length}（${Math.round((recovered / runs.length) * 100)}%）`;
		return [label, String(runs.length), avg, recovery];
	});
	const widths = headers.map((header, index) =>
		Math.max(displayWidth(header), ...body.map((row) => displayWidth(row[index] ?? ""))),
	);
	const line = (cells: string[]) => `| ${cells.map((cell, index) => padCell(cell, widths[index]!)).join(" | ")} |`;
	console.log("");
	console.log(line(headers));
	console.log(`| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`);
	for (const row of body) console.log(line(row));
	console.log("");
}

// ── 主流程 ──────────────────────────────────────────────────────

function parseCount(argv: string[]): number {
	const index = argv.indexOf("--n");
	if (index < 0) return 20;
	const value = Number(argv[index + 1]);
	return Number.isInteger(value) && value > 0 ? value : 20;
}

async function main(): Promise<void> {
	const n = parseCount(process.argv.slice(2));
	const server = createFakeUpstream();
	let exitCode = 1;

	try {
		const baseUrl = await listen(server);
		writeProvidersFile(baseUrl);

		const catalog = currentModels();
		const model = catalog.getModel(PROVIDER_ID, MODEL_ID);
		if (!model) throw new Error(`目录里没有 ${PROVIDER_ID}/${MODEL_ID}：providers.json 装配失败`);

		console.log(`假上游：${baseUrl}（OpenAI Completions，SSE）`);
		console.log(`路径：retryingModels → @lifediary/llm provider → pi-ai openai-completions → ${baseUrl}`);
		console.log(`每类 N=${n}；退避基准 CHAT_RETRY_BASE_MS=1ms`);

		const tableRows: Array<{ label: string; runs: RunRecord[]; recoveryOverride?: string }> = [];
		const verdicts: string[] = [];

		for (const scenario of SCENARIOS) {
			const models = retryingModels(catalog, {
				compactionEnabled: true,
				env: chatEnv(scenario.env),
			});
			const runs: RunRecord[] = [];
			for (let index = 0; index < n; index += 1) {
				runs.push(await runOnce(models, model, scenario, index));
			}
			tableRows.push({ label: scenario.label, runs });

			const callsOk = runs.every((run) => run.calls === scenario.expectCalls);
			const recoveredOk = runs.every((run) => run.recovered === scenario.expectRecovered);
			const extraFailures = scenario.extraCheck
				? [...new Set(runs.map((run) => scenario.extraCheck!(run)).filter((reason): reason is string => reason !== null))]
				: [];
			const calls = runs.map((run) => run.calls);
			const distribution = [...new Set(calls)].sort((a, b) => a - b).map((value) => `${value} 次 ×${calls.filter((item) => item === value).length}`).join("，");
			const pass = callsOk && recoveredOk && extraFailures.length === 0;

			const verdict = [
				`[${pass ? "PASS" : "FAIL"}] ${scenario.id}：调用数 ${distribution}（期望 ${scenario.expectCalls}），` +
					`恢复 ${runs.filter((run) => run.recovered).length}/${n}` +
					`${scenario.expectRecovered ? "" : "（期望不恢复）"}` +
					`${extraFailures.length > 0 ? `；附加断言失败：${extraFailures.join("；")}` : ""}` +
					`${extraFailures.length === 0 && scenario.extraSummary ? `；附加断言通过（${scenario.extraSummary}）` : ""}`,
			];
			verdicts.push(verdict.join("\n"));
			console.log(verdict.join("\n"));
		}

		// ── 跨层：context_overflow 的真实自愈在内核 GenerationTask 的 compaction 分支 ──
		const crossModels = retryingModels(catalog, { compactionEnabled: true, env: chatEnv() });
		const crossRuns: RunRecord[] = [];
		for (let index = 0; index < n; index += 1) {
			crossRuns.push(await runOnce(crossModels, model, CROSS_LAYER, index));
		}
		tableRows.push({ label: `${CROSS_LAYER.label}`, runs: crossRuns, recoveryOverride: "—（未驱动，内核层）" });

		const crossCalls = crossRuns.map((run) => run.calls);
		const crossCallsOk = crossCalls.every((value) => value === 1);
		const crossClassified = crossRuns.filter(
			(run) => classifyForRetry("model_error", run.errorMessage).action === "compact_then_retry",
		).length;
		const compactionEvidence = compactionSettings(readCompactionConfig(chatEnv()), new Map());
		const compactionOn = compactionEvidence.enabled === true;
		const crossOk = crossCallsOk && crossClassified === n && compactionOn;

		console.log("");
		console.log("[跨层] context_overflow（压缩后重发）—— 不计入本层 PASS/FAIL");
		console.log(
			`  本层行为：调用数 ${[...new Set(crossCalls)].join("/")} 次（×${n}）；不重发同一请求是正确行为（原样重发仍放不进上下文）`,
		);
		console.log(
			`  分类断言：classifyForRetry(model_error, 上游原文) → compact_then_retry ${crossClassified}/${n} ${crossClassified === n ? "✓" : "✗"}`,
		);
		console.log("  真实自愈：pi-durable GenerationTask 的 compaction 分支");
		console.log("    - harness/generation.js:407  if (overflow && compacted === undefined && compaction.enabled)");
		console.log("    - harness/generation.js:423  An overflow is never retried: only a compaction can make the next request fit");
		console.log("    - apps/server/src/reliability.ts:98  compaction 恒传 → 压缩始终开启（关掉的只是 retry，两者互不牵连）");
		console.log(
			`  代码路径断言：compactionSettings(readCompactionConfig(env), new Map()).enabled === ${compactionEvidence.enabled} ${compactionOn ? "✓" : "✗"}`,
		);

		printTable(tableRows);

		const passed = verdicts.filter((line) => line.startsWith("[PASS]")).length;
		const allLayerPassed = passed === SCENARIOS.length;
		console.log(
			`总判定：${passed}/${SCENARIOS.length} 本层用例达标 → ${allLayerPassed && crossOk ? "PASS（exit 0）" : "FAIL（exit 1）"}；` +
				`context_overflow 跨层前提${crossOk ? "成立" : "不成立"}（不计入 PASS/FAIL）`,
		);
		console.log(
			allLayerPassed && crossOk
				? "本层 5/5 达标；context_overflow 由内核 compaction 自愈，本探针不驱动内核层，故表中记 —。"
				: "未达标项见上面 [FAIL] 行（context_overflow 不计入本层判定）。",
		);
		exitCode = allLayerPassed && crossOk ? 0 : 1;
	} finally {
		// 先断 keep-alive 连接再 close，否则 close 会一直等空闲连接
		server.closeAllConnections?.();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(tempRoot, { recursive: true, force: true });
		// 还原探针改过的 env，避免同一进程内残留（脚本本身跑完即退）
		for (const key of Object.keys(process.env)) {
			if (!(key in originalEnv)) delete process.env[key];
		}
		Object.assign(process.env, originalEnv);
	}
	process.exitCode = exitCode;
}

main().catch((error) => {
	console.error("[retry-fault-probe] 失败：", error);
	process.exitCode = 1;
});
