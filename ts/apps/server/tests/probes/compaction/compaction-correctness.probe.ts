/**
 * 正确性探针：压缩摘要归档 / `history_recall` / 硬约束账本
 *（方案 `docs/设计方案/2026-12-04-压缩摘要分层管理.md`）。
 *
 * 与 `compaction-archive-probe.ts` 的分工：那条探针证明"链路能跑通"（归档一行、幂等、重启还在、
 * 工具能查到）。这条证明"**语义对不对**"：
 *   1. 同一会话压两次 → 两行归档、seq 1/2、from 接上一份 first_kept、两段针分别命中；
 *      账本同 key 不同值只留最新 active（旧行 supersede）。
 *   2. 编辑失效端到端：编辑一条**压缩范围内**的消息 → 覆盖它的归档行 invalidated_at 非空、
 *      `history_recall` 不再返回它、不覆盖的归档行不受影响。
 *      （真实压缩范围消息在 head 之下不可见 —— 见"真实场景可达性"观察；用合成覆盖行验链路。）
 *   3. 删会话：归档 / sync / 账本三张表按 conversation_id 清干净，别的会话不受影响。
 *   4. 回填真被触发：删掉实时归档行 + 水位归零 → 重启 → `history_recall` 前回填把行补回来。
 *   5. 开关矩阵：recall=false / ledger=false / archive=off 三种关闭形态，工具面 / 账本块 /
 *      归档写入分别消失；重启后存储值不被清。
 *   6. 坏库 fail-open：归档库路径非法 → 服务照起、chat 照跑、日志不刷正文。
 *   7. 无压缩会话：新会话直接查 → 空/兜底、不报错、不产生归档行。
 *
 * 隔离口径照 `compaction-archive-probe.ts`：真起服务（`tsx src/index.ts`）+ 本地假 OpenAI 兼容
 * 端点 + 全部落点指向 `probe-compaction-correctness-*`；绝不碰真实 `.data`。
 *
 * 为什么每条消息 3000 字：内核 `selectCut()` 按"字符数 / 3.5"估 token（`pi-ai/dist/utils/estimate.js`），
 * 默认 `keepRecentTokens = 20000` → 上下文要 > 20000 token ≈ 70000 字符才产生 cut。
 * 28 × 3000 ≈ 84000 字符 ≈ 24000 token，留出余量；不改内核默认值、不改产品代码。
 *
 *   pnpm --filter @lifediary/server compaction-correctness
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import {
	createServer as createHttpServer,
	type IncomingMessage,
	type Server,
} from "node:http";
import { createServer as createNetServer } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { CONSTRAINT_LEDGER_HEADER } from "@lifediary/agent/constraint-ledger.ts";
import { probeTempDir } from "../probe-temp.ts";

// ── 固定针（探针自己的固定值，允许打印）──────────────────────────
const NEEDLE_1 = "ALPHAMARKER4471";
const NEEDLE_2 = "BETAMARKER9922";
const NEEDLE_3 = "GAMMAMARKER3366";
const NEEDLE_4 = "DELTAMARKER5588";
const NEEDLE_5 = "EPSILONMARKER7799";
const NEEDLE_SYNTHETIC = "SYNTHETICMARKER7733";
const NEEDLE_NOMATCH = "NOMATCHMARKER8811";

/** 触发 `history_recall` 的标记：只有带它的用户消息才会让假上游发工具调用。 */
const RECALL_MARKER = "HISTORY-RECALL:";

/** 端口约束：第 1 份摘要 8120，第 2 份起 9121（同 key 不同值 → supersede）。 */
const PORT_FIRST = "8120";
const PORT_LATER = "9121";

const TURNS = 28;
const CHARS_PER_MESSAGE = 3000;

const SERVER_DIR = resolve(import.meta.dirname ?? ".", "../../..");
const DATA_DIR = probeTempDir("compaction-correctness");
const probePath = (name: string): string => join(DATA_DIR, `probe-compaction-correctness-${name}`);

const DB = probePath("agent.sqlite");
const MEMORY_DB = probePath("memory.db");
const ARCHIVE_DB = probePath("archive.sqlite");
/** 坏库场景：父路径是普通文件 → 归档库打不开。 */
const BLOCKED_PARENT = probePath("blocked-parent");
const BAD_ARCHIVE_DB = join(BLOCKED_PARENT, "archive.sqlite");
const PROJECTS_DB = probePath("projects.sqlite");
const PARTNERS_DB = probePath("partners.sqlite");
const DELEGATIONS_DB = probePath("delegations.sqlite");
const SSE_SEQ_DB = probePath("chat-events.sqlite");
const CHAT_META = probePath("chat-meta.json");
const PROVIDERS = probePath("providers.json");
const PROVIDER_KEYS = probePath("provider-keys.json");
const MODEL_RUNTIME = probePath("model-runtime.json");
const FLAGS = probePath("flags.json");
const POLICY = probePath("policy.json");
const LOCAL_SECRET = probePath("local-secret");
const APPROVALS = probePath("approvals.json");
const GATE_AUDIT = probePath("gate-audit.jsonl");
const TOOL_USAGE = probePath("tool-usage.json");
const TURN_TIMELINE = probePath("turn-timeline.jsonl");
const SKILLS_STATE = probePath("skill-state.json");
const USER_PROFILE = probePath("user-profile.md");
const PAIRING = probePath("pairing.json");
const RELAY_LINK = probePath("relay-link.json");
const WAKE_PENDING = probePath("wake-pending.json");
const REMINDER_RUNS = probePath("reminder-runs.json");
const ROUTINES_STATE = probePath("routines.json");
const ATTACHMENTS_DIR = probePath("attachments");
const PARTNER_HOMES = probePath("partner-homes");
const MCP_CONFIG = probePath("mcp.json");

const SQLITE_FILES = [DB, MEMORY_DB, ARCHIVE_DB, PROJECTS_DB, PARTNERS_DB, DELEGATIONS_DB, SSE_SEQ_DB];
const PLAIN_FILES = [
	CHAT_META,
	PROVIDERS,
	PROVIDER_KEYS,
	MODEL_RUNTIME,
	FLAGS,
	POLICY,
	LOCAL_SECRET,
	APPROVALS,
	GATE_AUDIT,
	TOOL_USAGE,
	TURN_TIMELINE,
	SKILLS_STATE,
	USER_PROFILE,
	PAIRING,
	RELAY_LINK,
	WAKE_PENDING,
	REMINDER_RUNS,
	ROUTINES_STATE,
	MCP_CONFIG,
];

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) {
		console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	} else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

/** 观察项：既不算通过也不算失败，只把"产品当前就是这么行为"记下来（进报告）。 */
function note(label: string, detail = ""): void {
	console.log(`  · [观察] ${label}${detail ? ` — ${detail}` : ""}`);
}

function removeProbeFiles(): void {
	for (const file of SQLITE_FILES) {
		rmSync(file, { force: true });
		rmSync(`${file}-wal`, { force: true });
		rmSync(`${file}-shm`, { force: true });
	}
	for (const file of PLAIN_FILES) rmSync(file, { force: true });
	rmSync(BLOCKED_PARENT, { force: true });
	rmSync(ATTACHMENTS_DIR, { recursive: true, force: true });
	rmSync(PARTNER_HOMES, { recursive: true, force: true });
}

function freePort(): Promise<number> {
	return new Promise((done, fail) => {
		const server = createNetServer();
		server.once("error", fail);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => done(port));
		});
	});
}

function readRawBody(request: IncomingMessage): Promise<string> {
	return new Promise((done) => {
		let raw = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			raw += chunk;
		});
		request.on("end", () => done(raw));
	});
}

function contentTextOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			if (!part || typeof part !== "object") return "";
			const text = (part as { text?: unknown }).text;
			return typeof text === "string" ? text : "";
		})
		.filter(Boolean)
		.join("\n");
}

function messagesOf(body: Record<string, unknown>): Record<string, unknown>[] {
	return Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
}

function textOf(messages: Record<string, unknown>[], role: string): string {
	return messages
		.filter((message) => message.role === role)
		.map((message) => contentTextOf(message.content))
		.join("\n");
}

function estimateTokens(text: string): number {
	return Math.ceil(text.length / 3.5);
}

function usageOf(
	messages: Record<string, unknown>[],
	reply: string,
): { prompt_tokens: number; completion_tokens: number; total_tokens: number } {
	const promptChars = messages
		.map((message) => contentTextOf(message.content).length)
		.reduce((sum, length) => sum + length, 0);
	const prompt_tokens = Math.max(1, Math.ceil(promptChars / 3.5));
	const completion_tokens = Math.max(1, estimateTokens(reply));
	return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
}

/** 摘要正文：结构写全，Constraints 段只放端口 bullet（账本断言靠它）。 */
function summaryText(needle: string, port: string): string {
	return `## Goal
正确性探针第 ${needle} 段（固定摘要，不验摘要质量）。

## Constraints & Preferences
- 端口固定 ${port}

## Progress
### Done
- [x] 已产出一份结构化摘要

### In Progress
- [ ] 等待实时订阅归档

### Blocked
- (none)

## Key Decisions
- **固定摘要**: 只验链路语义。

## Next Steps
1. 断言归档行

## Critical Context
- 正文固定针：${needle}`;
}

const SUMMARY_TEXTS = [
	summaryText(NEEDLE_1, PORT_FIRST),
	summaryText(NEEDLE_2, PORT_LATER),
	summaryText(NEEDLE_3, PORT_LATER),
	summaryText(NEEDLE_4, PORT_LATER),
	summaryText(NEEDLE_5, PORT_LATER),
];

interface FakeUpstream {
	server: Server;
	baseUrl: string;
	summaryRequests: () => number;
	chatRequests: () => number;
	recallToolCalls: () => number;
	recallToolResults: () => string[];
	/** 每次请求的 user 正文（用于断言账本块 / 标记）。 */
	userTexts: () => string[];
	/** 每次请求的 tools 名清单（用于断言工具面）。 */
	toolNames: () => string[][];
}

function toolNamesOf(body: Record<string, unknown>): string[] {
	const raw = body.tools;
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const record = item as { name?: unknown; function?: { name?: unknown } };
		const name =
			typeof record.function?.name === "string"
				? record.function.name
				: typeof record.name === "string"
					? record.name
					: "";
		if (name) out.push(name);
	}
	return out;
}

/**
 * 本地假 OpenAI 兼容端点（SSE + JSON 双形态）。
 *
 * 三类请求：
 *  - 摘要：system 含 `context summarization assistant` 或 user 含 `structured context checkpoint summary`
 *    → 按第 N 次返回 `SUMMARY_TEXTS[N-1]`；
 *  - `history_recall` 轮：**最后一条带 `HISTORY-RECALL:` 的用户消息之后还没有 tool 消息** → 发工具调用；
 *    已有 tool 消息 → 把工具结果原文回给模型；
 *  - 其余 → 普通文本。
 */
async function startFakeUpstream(): Promise<FakeUpstream> {
	let summaryRequests = 0;
	let chatRequests = 0;
	let recallToolCalls = 0;
	const recallToolResults: string[] = [];
	const userTexts: string[] = [];
	const toolNames: string[][] = [];
	const server = createHttpServer(async (request, response) => {
		if (request.method === "GET") {
			if (request.url?.endsWith("/models")) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ data: [{ id: "probe-archive" }] }));
				return;
			}
			response.writeHead(404).end();
			return;
		}
		if (request.method !== "POST") {
			response.writeHead(404).end();
			return;
		}

		const raw = await readRawBody(request);
		let body: Record<string, unknown> = {};
		try {
			body = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			/* 空对象；断言自然会挂 */
		}

		const messages = messagesOf(body);
		const system = textOf(messages, "system");
		const user = textOf(messages, "user");
		userTexts.push(user);
		toolNames.push(toolNamesOf(body));
		const isSummary =
			system.includes("context summarization assistant") ||
			user.includes("structured context checkpoint summary");

		// 最后一次带标记的用户消息（注入的账本尾巴在它之后，但标记本身仍可定位）。
		let markerIndex = -1;
		let markerNeedle = "";
		for (let index = 0; index < messages.length; index += 1) {
			const message = messages[index];
			if (message.role !== "user") continue;
			const text = contentTextOf(message.content);
			const at = text.indexOf(RECALL_MARKER);
			if (at < 0) continue;
			const match = /[A-Za-z0-9_-]+/.exec(text.slice(at + RECALL_MARKER.length));
			markerIndex = index;
			markerNeedle = match?.[0] ?? "";
		}
		const toolAfterMarker = messages
			.slice(markerIndex + 1)
			.some((message) => message.role === "tool");
		const recallToolCall = !isSummary && markerIndex >= 0 && !toolAfterMarker;
		const toolText = messages
			.slice(markerIndex + 1)
			.filter((message) => message.role === "tool")
			.map((message) => contentTextOf(message.content))
			.join("\n");
		if (recallToolCall) recallToolCalls += 1;
		if (markerIndex >= 0 && !recallToolCall && toolText) recallToolResults.push(toolText);

		let reply: string;
		if (isSummary) {
			const index = Math.min(summaryRequests, SUMMARY_TEXTS.length - 1);
			reply = SUMMARY_TEXTS[index] ?? SUMMARY_TEXTS[0]!;
			summaryRequests += 1;
		} else {
			chatRequests += 1;
			reply = toolText ? `history_recall 返回：${toolText.slice(0, 2500)}` : "收到，继续。";
		}

		const model = String(body.model ?? "probe-archive");
		const usage = usageOf(messages, reply);
		const id = `chatcmpl-probe-${summaryRequests + chatRequests}`;
		const created = Math.floor(Date.now() / 1000);
		const stream = body.stream === true;
		const toolCallChoices = [
			{
				index: 0,
				id: `call_history_recall_${recallToolCalls}`,
				type: "function",
				function: {
					name: "history_recall",
					arguments: JSON.stringify({ query: markerNeedle, limit: 2 }),
				},
			},
		];

		if (!stream) {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					id,
					object: "chat.completion",
					created,
					model,
					choices: [
						recallToolCall
							? {
									index: 0,
									message: { role: "assistant", content: null, tool_calls: toolCallChoices },
									finish_reason: "tool_calls",
								}
							: { index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" },
					],
					usage,
				}),
			);
			return;
		}

		response.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const base = { id, object: "chat.completion.chunk", created, model };
		if (recallToolCall) {
			response.write(
				`data: ${JSON.stringify({
					...base,
					choices: [
						{
							index: 0,
							delta: { role: "assistant", tool_calls: toolCallChoices },
							finish_reason: null,
						},
					],
				})}\n\n`,
			);
			response.write(
				`data: ${JSON.stringify({
					...base,
					choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
					usage,
				})}\n\n`,
			);
			response.write("data: [DONE]\n\n");
			response.end();
			return;
		}
		response.write(
			`data: ${JSON.stringify({
				...base,
				choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }],
			})}\n\n`,
		);
		response.write(
			`data: ${JSON.stringify({
				...base,
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage,
			})}\n\n`,
		);
		response.write("data: [DONE]\n\n");
		response.end();
	});

	await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	if (!port) throw new Error("假上游没拿到端口");
	return {
		server,
		baseUrl: `http://127.0.0.1:${port}/v1`,
		summaryRequests: () => summaryRequests,
		chatRequests: () => chatRequests,
		recallToolCalls: () => recallToolCalls,
		recallToolResults: () => [...recallToolResults],
		userTexts: () => [...userTexts],
		toolNames: () => toolNames.map((names) => [...names]),
	};
}

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;

let serverLog = "";
function appendLog(chunk: string): void {
	serverLog = (serverLog + chunk).slice(-64_000);
}
function resetLog(): void {
	serverLog = "";
}

function startServer(upstream: FakeUpstream, extraEnv: NodeJS.ProcessEnv = {}): ChildProcess {
	const child = spawn(
		process.execPath,
		[join(SERVER_DIR, "../../node_modules/tsx/dist/cli.mjs"), "src/index.ts"],
		{
			cwd: SERVER_DIR,
			env: {
				...process.env,
				PORT: String(PORT),
				LLM_PROVIDER: "",
				LLM_API_KEY: "probe",
				LLM_BASE_URL: upstream.baseUrl,
				LLM_MODEL: "probe-archive",
				LLM_MODEL_FAST: "probe-archive",
				LLM_MODELS: "probe-archive",
				AGENT_TOKEN: "",
				AGENT_DB_PATH: DB,
				LIFEDIARY_DB_PATH: probePath("lifediary.sqlite"),
				MEMORY_DB_PATH: MEMORY_DB,
				COMPACTION_ARCHIVE_DB_PATH: ARCHIVE_DB,
				PROJECTS_DB_PATH: PROJECTS_DB,
				PARTNERS_DB_PATH: PARTNERS_DB,
				DELEGATIONS_DB_PATH: DELEGATIONS_DB,
				AGENT_SSE_SEQ_DB_PATH: SSE_SEQ_DB,
				AGENT_CHAT_META_PATH: CHAT_META,
				PROVIDERS_PATH: PROVIDERS,
				PROVIDER_KEYS_PATH: PROVIDER_KEYS,
				MODEL_RUNTIME_PATH: MODEL_RUNTIME,
				AGENT_FLAGS_PATH: FLAGS,
				AGENT_POLICY_PATH: POLICY,
				AGENT_LOCAL_SECRET_PATH: LOCAL_SECRET,
				AGENT_APPROVALS_PATH: APPROVALS,
				AGENT_GATE_AUDIT_PATH: GATE_AUDIT,
				AGENT_TOOL_USAGE_PATH: TOOL_USAGE,
				AGENT_TURN_TIMELINE_PATH: TURN_TIMELINE,
				AGENT_SKILLS_STATE_PATH: SKILLS_STATE,
				USER_PROFILE_PATH: USER_PROFILE,
				PAIRING_STORE_PATH: PAIRING,
				RELAY_LINK_PATH: RELAY_LINK,
				RELAY_ENABLED: "false",
				AGENT_WAKE_PENDING_PATH: WAKE_PENDING,
				REMINDER_RUNS_STATE_PATH: REMINDER_RUNS,
				ROUTINES_STATE_PATH: ROUTINES_STATE,
				ATTACHMENTS_DIR,
				PARTNER_HOMES_ROOT: PARTNER_HOMES,
				MCP_ENABLED: "false",
				MCP_CONFIG_PATH: MCP_CONFIG,
				// 压缩是探针主题，显式钉开；归档写闸、检索与约束账本也钉开
				// （2026-12-20 D1 起三开关默认关；后续步骤用 PUT flag 切矩阵，JSON 覆盖优先于这里的 env）。
				AGENT_COMPACT_ENABLED: "true",
				COMPACTION_ARCHIVE_ENABLED: "true",
				COMPACTION_RECALL_ENABLED: "true",
				CONSTRAINT_LEDGER_ENABLED: "true",
				AGENT_COMPACT_WAIT_MS: "20000",
				MEMORY_ENABLED: "false",
				MEMORY_EXTRACT: "false",
				MEMORY_NIGHTLY_REVIEW: "false",
				MEMORY_PROACTIVE: "false",
				PERSONA_MEMORY_ENABLED: "false",
				CHANCELLOR_ENABLED: "false",
				COMPANIONS_ENABLED: "false",
				GROUPS_ENABLED: "false",
				GROUP_RELAY_ENABLED: "false",
				PARTNER_SELF_SESSION_ENABLED: "false",
				DEVICE_MATRIX_ENABLED: "false",
				ARCHIVE_AUTO_ENABLED: "false",
				LIFEDIARY_DEFAULT_WORKSPACE: "off",
				CURRENT_PROJECT: "",
				WORKER_CHAT_ENABLED: "true",
				NODE_OPTIONS: "",
				...extraEnv,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	child.stdout?.on("data", (chunk: Buffer) => appendLog(chunk.toString()));
	child.stderr?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		appendLog(text);
		if (!text.includes("ExperimentalWarning")) process.stderr.write(`  [server] ${text}`);
	});
	return child;
}

async function waitForReady(): Promise<void> {
	for (let attempt = 0; attempt < 80; attempt += 1) {
		try {
			const response = await fetch(`${BASE}/healthz`);
			if (response.ok) return;
		} catch {
			/* not up yet */
		}
		await sleep(250);
	}
	throw new Error("服务没能启动");
}

/**
 * Windows 上进程退出后文件句柄释放有延迟（实测 SIGTERM 后 ~100ms 内读归档库会得到
 * "disk I/O error"，之后自愈）。这不是产品缺陷；探针在停服后轮询到库可读再断言，
 * 避免把环境瞬态当失败。
 */
async function settleArchiveFile(timeoutMs = 5_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (!existsSync(ARCHIVE_DB)) return true;
		lastArchiveReadError = null;
		const rows = readArchiveRows();
		if (lastArchiveReadError === null) {
			void rows;
			return true;
		}
		if (Date.now() >= deadline) return false;
		await sleep(100);
	}
}

async function stopServer(child: ChildProcess | null): Promise<void> {
	if (!child || child.exitCode !== null) return;
	await new Promise<void>((done) => {
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				/* 已经退出 */
			}
		}, 5_000);
		child.once("exit", () => {
			clearTimeout(timer);
			done();
		});
		try {
			child.kill("SIGTERM");
		} catch {
			clearTimeout(timer);
			done();
		}
	});
	// 句柄释放不是瞬时的：等到归档库能读为止，后面的旁读断言才是可信的。
	await settleArchiveFile();
}

interface ChatResult {
	status: number;
	conversationId?: string;
	text: string;
	done: boolean;
	error?: string;
}

async function chat(body: Record<string, unknown>): Promise<ChatResult> {
	const response = await fetch(`${BASE}/api/v1/agent/chat`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	if (response.status !== 200) return { status: response.status, text: "", done: false };
	const raw = await response.text();
	const result: ChatResult = { status: response.status, text: "", done: false };
	for (const line of raw.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const payload = JSON.parse(line.slice(5).trim()) as {
			type: string;
			text?: string;
			message?: string;
			conversationId?: string;
		};
		if (payload.type === "start") result.conversationId = payload.conversationId;
		if (payload.type === "delta") result.text += payload.text ?? "";
		if (payload.type === "error") result.error = payload.message;
		if (payload.type === "done") result.done = true;
	}
	return result;
}

interface TranscriptMessage {
	id?: string;
	role?: string;
	text?: string;
}

async function getMessages(
	conversationId: string,
	limit = 200,
): Promise<{ messages: TranscriptMessage[]; running?: boolean }> {
	const response = await fetch(
		`${BASE}/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?limit=${limit}`,
	);
	if (!response.ok) return { messages: [] };
	const body = (await response.json()) as {
		messages?: TranscriptMessage[];
		running?: boolean;
	};
	return { messages: body.messages ?? [], running: body.running };
}

/** 等会话空闲（编辑 / 删除前要它不忙）。 */
async function waitIdle(conversationId: string, timeoutMs = 20_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const { running } = await getMessages(conversationId, 1);
		if (running !== true) return true;
		if (Date.now() >= deadline) return false;
		await sleep(200);
	}
}

interface CompactBody {
	ok?: boolean;
	compacted?: boolean;
	waited?: boolean;
	taskId?: string;
	reason?: string;
	error?: string;
}

async function requestCompact(
	conversationId: string,
): Promise<{ status: number; body: CompactBody }> {
	const response = await fetch(
		`${BASE}/api/v1/agent/chat/${encodeURIComponent(conversationId)}/compact?wait=1`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		},
	);
	const body = (await response.json().catch(() => ({}))) as CompactBody;
	return { status: response.status, body };
}

async function postJson(
	path: string,
	body: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await fetch(`${BASE}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	return { status: response.status, body: parsed };
}

async function putFlag(key: string, value: string): Promise<number> {
	const response = await fetch(`${BASE}/api/v1/agent/flags/${encodeURIComponent(key)}`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ value }),
	});
	return response.status;
}

interface FlagView {
	value?: string;
	effectiveValue?: string;
	overridden?: boolean;
	lockedBy?: string | null;
}

async function getFlag(key: string): Promise<FlagView | null> {
	const response = await fetch(`${BASE}/api/v1/agent/flags`);
	if (!response.ok) return null;
	const body = (await response.json()) as {
		flags?: Array<Record<string, unknown>>;
	};
	const row = (body.flags ?? []).find((item) => item.key === key);
	if (!row) return null;
	return {
		value: typeof row.value === "string" ? row.value : undefined,
		effectiveValue: typeof row.effectiveValue === "string" ? row.effectiveValue : undefined,
		overridden: row.overridden === true,
		lockedBy: typeof row.lockedBy === "string" ? row.lockedBy : null,
	};
}

// ── 归档库旁读 / 旁写（服务进程自己拿着 WAL 连接，读写互不阻塞）──────

interface ArchiveRow {
	id: number;
	conversation_id: number;
	entry_id: number;
	seq: number;
	summary: string;
	first_kept_entry_id: number | null;
	from_entry_id: number | null;
	invalidated_at: number | null;
}

function openArchive(): DatabaseSync | null {
	if (!existsSync(ARCHIVE_DB)) {
		lastArchiveReadError = `归档库文件不存在：${ARCHIVE_DB}`;
		return null;
	}
	try {
		const db = new DatabaseSync(ARCHIVE_DB);
		db.exec("PRAGMA busy_timeout = 3000");
		return db;
	} catch (error) {
		lastArchiveReadError = `打开归档库失败：${error instanceof Error ? error.message : String(error)}`;
		return null;
	}
}

let lastArchiveReadError: string | null = null;

function readArchiveRows(): ArchiveRow[] {
	const db = openArchive();
	if (!db) return [];
	try {
		const rows = db
			.prepare(
				`SELECT id, conversation_id, entry_id, seq, summary, first_kept_entry_id,
					from_entry_id, invalidated_at
				 FROM compaction_archives ORDER BY id ASC`,
			)
			.all() as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			id: Number(row.id),
			conversation_id: Number(row.conversation_id),
			entry_id: Number(row.entry_id),
			seq: Number(row.seq),
			summary: String(row.summary),
			first_kept_entry_id:
				row.first_kept_entry_id === null ? null : Number(row.first_kept_entry_id),
			from_entry_id: row.from_entry_id === null ? null : Number(row.from_entry_id),
			invalidated_at: row.invalidated_at === null ? null : Number(row.invalidated_at),
		}));
	} catch (error) {
		lastArchiveReadError = `查询归档表失败：${error instanceof Error ? error.message : String(error)}`;
		return [];
	} finally {
		db.close();
	}
}

async function waitForArchive(
	predicate: (rows: ArchiveRow[]) => boolean,
	timeoutMs: number,
): Promise<ArchiveRow[]> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const rows = readArchiveRows();
		if (predicate(rows)) return rows;
		if (Date.now() >= deadline) return rows;
		await sleep(200);
	}
}

interface LedgerRow {
	id: number;
	conversation_id: number;
	key: string;
	value: string;
	source_entry_id: number | null;
	source_seq: number | null;
	superseded_at: number | null;
}

function readLedgerRows(): LedgerRow[] {
	const db = openArchive();
	if (!db) return [];
	try {
		const rows = db
			.prepare(
				`SELECT id, conversation_id, key, value, source_entry_id, source_seq, superseded_at
				 FROM constraint_ledger ORDER BY id ASC`,
			)
			.all() as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			id: Number(row.id),
			conversation_id: Number(row.conversation_id),
			key: String(row.key),
			value: String(row.value),
			source_entry_id: row.source_entry_id === null ? null : Number(row.source_entry_id),
			source_seq: row.source_seq === null ? null : Number(row.source_seq),
			superseded_at: row.superseded_at === null ? null : Number(row.superseded_at),
		}));
	} catch {
		return [];
	} finally {
		db.close();
	}
}

function readSyncRows(): Array<{ conversation_id: number; last_entry_id: number }> {
	const db = openArchive();
	if (!db) return [];
	try {
		const rows = db
			.prepare("SELECT conversation_id, last_entry_id FROM compaction_archive_sync")
			.all() as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			conversation_id: Number(row.conversation_id),
			last_entry_id: Number(row.last_entry_id),
		}));
	} catch {
		return [];
	} finally {
		db.close();
	}
}

/** 归档库写操作（合成行 / 删行 / 重置水位）：busy_timeout 内重试一次就够。 */
function withArchiveWrite<T>(fn: (db: DatabaseSync) => T): T {
	const db = new DatabaseSync(ARCHIVE_DB);
	try {
		db.exec("PRAGMA busy_timeout = 3000");
		return fn(db);
	} finally {
		db.close();
	}
}

/** 旁插一条覆盖 `[会话开头, firstKept)` 的合成归档行（+ FTS 镜像）。 */
function insertSyntheticRow(
	conversationId: number,
	entryId: number,
	seq: number,
	firstKept: number,
	summary: string,
): number {
	return withArchiveWrite((db) => {
		const result = db
			.prepare(
				`INSERT INTO compaction_archives
					(conversation_id, conversation_uuid, entry_id, seq, summary, reason,
					 first_kept_entry_id, from_entry_id, created_at, invalidated_at)
				 VALUES (?, NULL, ?, ?, ?, 'manual', ?, NULL, ?, NULL)`,
			)
			.run(conversationId, entryId, seq, summary, firstKept, Date.now());
		const id = Number(result.lastInsertRowid);
		try {
			db.prepare(
				"INSERT INTO compaction_archives_fts (rowid, summary, content_id) VALUES (?, ?, ?)",
			).run(id, summary, id);
		} catch {
			/* FTS 不可用：只写主表，检索走 LIKE */
		}
		return id;
	});
}

function deleteArchiveRowById(id: number): void {
	withArchiveWrite((db) => {
		try {
			db.prepare("DELETE FROM compaction_archives_fts WHERE rowid = ?").run(id);
		} catch {
			/* FTS 镜像清不掉不挡主表删除 */
		}
		db.prepare("DELETE FROM compaction_archives WHERE id = ?").run(id);
	});
}

function deleteArchiveRowsByConversation(conversationId: number): void {
	withArchiveWrite((db) => {
		const rows = db
			.prepare("SELECT id FROM compaction_archives WHERE conversation_id = ?")
			.all(conversationId) as Array<{ id: number }>;
		for (const row of rows) {
			try {
				db.prepare("DELETE FROM compaction_archives_fts WHERE rowid = ?").run(Number(row.id));
			} catch {
				/* 同上 */
			}
		}
		db.prepare("DELETE FROM compaction_archives WHERE conversation_id = ?").run(conversationId);
		db.prepare("DELETE FROM compaction_archive_sync WHERE conversation_id = ?").run(conversationId);
		db.prepare("DELETE FROM constraint_ledger WHERE conversation_id = ?").run(conversationId);
	});
}

// ── durable 库旁读（只读打开，避免抢锁）────────────────────────────

interface DurableEntry {
	id: number;
	kind: string;
	text: string;
}

function readDurableEntries(conversationId: number): DurableEntry[] {
	if (!existsSync(DB)) return [];
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(DB, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 3000");
		const rows = db
			.prepare("SELECT id, record FROM entries WHERE conversation_id = ? ORDER BY id ASC")
			.all(conversationId) as Array<{ id: number; record: string }>;
		const out: DurableEntry[] = [];
		for (const row of rows) {
			let record: Record<string, unknown>;
			try {
				record = JSON.parse(row.record) as Record<string, unknown>;
			} catch {
				continue;
			}
			const kind = typeof record.kind === "string" ? record.kind : "";
			const model = Array.isArray(record.model) ? record.model : [];
			const text = model.map((message) => contentTextOf((message as { content?: unknown }).content)).join("\n");
			out.push({ id: Number(row.id), kind, text });
		}
		return out;
	} catch {
		return [];
	} finally {
		db?.close();
	}
}

/** 与 `session-transcript.ts` 的 `messageIdOf` 同口径（sha256(externalId:entryId) → uuid 形状）。 */
function messageIdOf(externalId: string, entryId: number): string {
	const hex = createHash("sha256").update(`${externalId}:${entryId}`).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

interface RecallData {
	count?: number;
	matched?: boolean;
	items?: Array<{ seq?: number; excerpt?: string }>;
	message?: string;
}

function recallDataOf(raw: string): RecallData | null {
	try {
		const parsed = JSON.parse(raw) as { data?: RecallData };
		return parsed.data ?? null;
	} catch {
		return null;
	}
}

/** 发一轮带标记的对话，让假上游发 `history_recall`，返回工具结果解析后的 data。 */
async function recall(
	conversationId: string,
	needle: string,
): Promise<{ result: ChatResult; data: RecallData | null; raw: string }> {
	const before = upstreamRef.recallToolResults().length;
	const result = await chat({
		conversationId,
		messages: [{ role: "user", content: `请用 history_recall 查 ${needle}。标记：${RECALL_MARKER}${needle}` }],
	});
	const results = upstreamRef.recallToolResults();
	const raw = results.length > before ? (results.at(-1) ?? "") : "";
	return { result, data: recallDataOf(raw), raw };
}

/** 28 轮 × 3000 字，把上下文撑过 keepRecentTokens。返回会话 id。 */
async function pushContext(
	conversationId: string | undefined,
	label: string,
	chatKind?: "worker",
): Promise<string> {
	let id = conversationId;
	for (let turn = 1; turn <= TURNS; turn += 1) {
		const content = `${label} 第 ${turn} 段：${"档".repeat(CHARS_PER_MESSAGE)}`;
		const result = await chat({
			...(id ? { conversationId: id } : {}),
			// 种类只在新建时采用：带 conversationId 时忽略。
			...(id || !chatKind ? {} : { chatKind }),
			messages: [{ role: "user", content }],
		});
		if (result.status !== 200 || !result.done) {
			throw new Error(
				`${label} 第 ${turn} 轮失败：HTTP ${result.status}${result.error ? ` / ${result.error}` : ""}`,
			);
		}
		id = result.conversationId ?? id;
	}
	if (!id) throw new Error(`${label} 没拿到 conversationId`);
	return id;
}

async function compactAndWait(conversationId: string, expectRows: number): Promise<ArchiveRow[]> {
	const compact = await requestCompact(conversationId);
	if (compact.status !== 200 || compact.body.compacted !== true) {
		throw new Error(
			`手动压缩没产出摘要：HTTP ${compact.status} ${JSON.stringify(compact.body)}` +
				"（先确认上下文真的超过 keepRecentTokens，不要改内核默认值）",
		);
	}
	return waitForArchive((rows) => rows.length >= expectRows, 10_000);
}

/** 按断言条件等归档行（多会话共用一库时，不能只看总行数）。 */
async function compactAndWaitFor(
	conversationId: string,
	predicate: (rows: ArchiveRow[]) => boolean,
): Promise<ArchiveRow[]> {
	const compact = await requestCompact(conversationId);
	if (compact.status !== 200 || compact.body.compacted !== true) {
		throw new Error(
			`手动压缩没产出摘要：HTTP ${compact.status} ${JSON.stringify(compact.body)}`,
		);
	}
	return waitForArchive(predicate, 10_000);
}

const upstreamRef = { recallToolResults: (): string[] => [] };

// 确定赋值：下面 try 块第一句就建它；finally 里用 `if (upstream)` 兜住"建都没建起来"。
let upstream!: FakeUpstream;
let server: ChildProcess | null = null;

try {
	removeProbeFiles();
	upstream = await startFakeUpstream();
	upstreamRef.recallToolResults = upstream.recallToolResults;
	server = startServer(upstream);
	await waitForReady();

	// ── 1. 多次压缩 ────────────────────────────────────────────
	console.log("\n· 1. 同一会话压两次：seq / from / 两段针 / 账本 supersede");
	let conversationId = await pushContext(undefined, "压缩前第一段");
	const firstUserChars = TURNS * (CHARS_PER_MESSAGE + 12);
	console.log(
		`  · 会话 ${conversationId}：${TURNS} 轮 / 约 ${firstUserChars} 字符 ≈ ${estimateTokens("x".repeat(firstUserChars))} token`,
	);
	if (estimateTokens("x".repeat(firstUserChars)) < 21_000) {
		throw new Error("上下文没超过 20000 token，压缩不会产生 cut");
	}
	const afterFirst = await compactAndWait(conversationId, 1);
	check(
		afterFirst.length === 1 && afterFirst[0]?.summary.includes(NEEDLE_1),
		"第一次压缩后归档 1 行，正文含第一段针",
		`rows=${afterFirst.length} seq=${afterFirst[0]?.seq ?? "-"} entry=${afterFirst[0]?.entry_id ?? "-"}`,
	);
	const row1 = afterFirst[0];
	if (!row1) throw new Error("没有第一行归档，后面断言没法做");
	const internalId = row1.conversation_id;

	conversationId = await pushContext(conversationId, "压缩前第二段");
	const afterSecond = await compactAndWait(conversationId, 2);
	const rowsOfConv = afterSecond.filter((row) => row.conversation_id === internalId);
	const row2 = rowsOfConv.find((row) => row.seq === 2);
	check(
		rowsOfConv.length === 2 &&
			rowsOfConv[0]?.seq === 1 &&
			row2?.seq === 2 &&
			row2.summary.includes(NEEDLE_2) &&
			row2.from_entry_id === rowsOfConv[0]?.first_kept_entry_id &&
			row2.entry_id > (rowsOfConv[0]?.entry_id ?? 0),
		"第二次压缩后归档 2 行：seq 1/2、from 接上一份 first_kept、entry 递增",
		`seq=${rowsOfConv.map((row) => row.seq).join("/")} from2=${row2?.from_entry_id ?? "-"} firstKept1=${rowsOfConv[0]?.first_kept_entry_id ?? "-"}`,
	);

	const recall1 = await recall(conversationId, NEEDLE_1);
	const recall2 = await recall(conversationId, NEEDLE_2);
	check(
		recall1.data?.matched === true &&
			recall1.data.items?.[0]?.seq === 1 &&
			(recall1.data.items?.[0]?.excerpt ?? "").includes(NEEDLE_1),
		"history_recall 查第一段针命中 seq=1",
		`count=${recall1.data?.count ?? "-"} seq=${recall1.data?.items?.[0]?.seq ?? "-"}`,
	);
	check(
		recall2.data?.matched === true &&
			recall2.data.items?.[0]?.seq === 2 &&
			(recall2.data.items?.[0]?.excerpt ?? "").includes(NEEDLE_2),
		"history_recall 查第二段针命中 seq=2",
		`count=${recall2.data?.count ?? "-"} seq=${recall2.data?.items?.[0]?.seq ?? "-"}`,
	);

	const ledgerRows = readLedgerRows().filter((row) => row.conversation_id === internalId);
	const activePort = ledgerRows.filter((row) => row.key === "port" && row.superseded_at === null);
	const oldPort = ledgerRows.filter(
		(row) => row.key === "port" && row.value.includes(PORT_FIRST) && row.superseded_at !== null,
	);
	check(
		activePort.length === 1 &&
			activePort[0]?.value === `端口 ${PORT_LATER}` &&
			oldPort.length === 1,
		"账本同 key 不同值只留最新 active，旧「端口 8120」被 supersede",
		`active=${activePort.map((row) => row.value).join(",") || "-"} superseded=${oldPort.length}`,
	);

	const ledgerChat = await chat({
		conversationId,
		messages: [{ role: "user", content: "压缩后普通聊一轮，看尾部有没有账本。" }],
	});
	const ledgerTexts = upstream.userTexts().slice(-1);
	check(
		ledgerChat.status === 200 &&
			ledgerChat.done &&
			ledgerTexts.some(
				(text) => text.includes(CONSTRAINT_LEDGER_HEADER) && text.includes(PORT_LATER),
			),
		"压缩后下一轮请求尾部含账本块（最新端口 9121）",
		`requests=${ledgerTexts.length} 含抬头=${ledgerTexts.filter((text) => text.includes(CONSTRAINT_LEDGER_HEADER)).length}`,
	);

	// ── 2. 编辑失效端到端 ─────────────────────────────────────
	console.log("\n· 2. 编辑失效：覆盖 target 的归档行失效、检索不再返回");
	await waitIdle(conversationId);
	const messagesBeforeEdit = await getMessages(conversationId, 200);
	const earlyVisible = messagesBeforeEdit.messages.some((message) =>
		(message.text ?? "").startsWith("压缩前第一段 第 1 段"),
	);
	note(
		"压缩范围（head 之前）的早期消息是否还能从 /messages 看到",
		earlyVisible
			? "仍在（与 pi-durable context 扫描下界=head.head 的预期不符，需复核）"
			: "不可见（head 之下不进 context 视图，truncateForEdit 也找不到 → 真实场景不可达）",
	);

	const visibleUsers = messagesBeforeEdit.messages.filter(
		(message) => message.role === "user" && typeof message.id === "string",
	);
	const target = visibleUsers[0];
	if (!target?.id) throw new Error("没有可编辑的可见 user 消息，编辑失效断言没法做");
	const durableEntries = readDurableEntries(internalId);
	const targetEntryId = durableEntries.find(
		(entry) => entry.kind === "pi.user" && messageIdOf(conversationId, entry.id) === target.id,
	)?.id;
	if (targetEntryId === undefined) throw new Error("拿不到目标消息的 entry id");

	// 合成一行覆盖 [会话开头, targetEntryId + 1) 的归档，验证失效链路本身。
	const syntheticId = insertSyntheticRow(
		internalId,
		900_002,
		Math.max(...rowsOfConv.map((row) => row.seq), 0) + 1,
		targetEntryId + 1,
		`合成覆盖行（探针固定针 ${NEEDLE_SYNTHETIC}）`,
	);
	const edit = await postJson(
		`/api/v1/agent/chat/${encodeURIComponent(conversationId)}/edit`,
		{ messageId: target.id, text: "编辑后的内容（正确性探针）" },
	);
	check(
		edit.status === 202,
		"编辑端点受理（202）",
		`HTTP ${edit.status} ${JSON.stringify(edit.body)}`,
	);
	const invalidated = await waitForArchive(
		(rows) => (rows.find((row) => row.id === syntheticId)?.invalidated_at ?? null) !== null,
		10_000,
	);
	const syntheticRow = invalidated.find((row) => row.id === syntheticId);
	check(
		(syntheticRow?.invalidated_at ?? null) !== null,
		"覆盖被编辑 target 的归档行 invalidated_at 非空",
		`id=${syntheticId} invalidated=${syntheticRow?.invalidated_at ?? "-"}`,
	);
	const realRowsAfterEdit = invalidated.filter(
		(row) => row.conversation_id === internalId && row.id !== syntheticId,
	);
	check(
		realRowsAfterEdit.length === 2 &&
			realRowsAfterEdit.every((row) => row.invalidated_at === null),
		"不覆盖该 target 的归档行不受影响（两行真实归档仍未失效）",
		`rows=${realRowsAfterEdit.length} invalidated=${realRowsAfterEdit.filter((row) => row.invalidated_at !== null).length}`,
	);

	await waitIdle(conversationId);
	const recallSynthetic = await recall(conversationId, NEEDLE_SYNTHETIC);
	check(
		recallSynthetic.data?.matched === false &&
			!(recallSynthetic.data.items ?? []).some((item) =>
				(item.excerpt ?? "").includes(NEEDLE_SYNTHETIC),
			),
		"失效后 history_recall 不再返回该摘要 / 针",
		`matched=${String(recallSynthetic.data?.matched ?? "-")} count=${recallSynthetic.data?.count ?? "-"}`,
	);
	const recallStill2 = await recall(conversationId, NEEDLE_2);
	check(
		recallStill2.data?.matched === true && recallStill2.data.items?.[0]?.seq === 2,
		"未失效的归档仍可检索（第二段针仍命中 seq=2）",
		`matched=${String(recallStill2.data?.matched ?? "-")} seq=${recallStill2.data?.items?.[0]?.seq ?? "-"}`,
	);
	deleteArchiveRowById(syntheticId);

	// ── 3. 回填真被触发 ───────────────────────────────────────
	console.log("\n· 3. 回填：删掉实时归档行 + 水位归零 → 重启 → 检索前补回");
	await waitIdle(conversationId);
	// 注意（环境口径）：Windows 上进程退出后文件句柄释放有延迟，SIGTERM 刚返回时读归档库
	// 会得到 "disk I/O error"，约 100ms 内自愈；`stopServer()` 里已轮询到库可读再返回，
	// 所以这里的行数断言不会把环境瞬态当失败。
	await stopServer(server);
	server = null;
	const beforeBackfill = readArchiveRows().filter((row) => row.conversation_id === internalId);
	const row2Before = beforeBackfill.find((row) => row.seq === 2);
	if (!row2Before) {
		throw new Error(
			`找不到第二行归档（会话 ${internalId} 现有 ${beforeBackfill.length} 行：` +
				`${beforeBackfill.map((row) => `id=${row.id}/seq=${row.seq}/entry=${row.entry_id}/inv=${row.invalidated_at ?? "-"}`).join("; ") || "空"}）` +
				`；全库 ${readArchiveRows().length} 行；读错误=${lastArchiveReadError ?? "无"}` +
				`；库文件存在=${existsSync(ARCHIVE_DB)}`,
		);
	}
	deleteArchiveRowById(row2Before.id);
	withArchiveWrite((db) => {
		db.prepare(
			`INSERT INTO compaction_archive_sync (conversation_id, last_entry_id, updated_at)
			 VALUES (?, 0, ?)
			 ON CONFLICT(conversation_id) DO UPDATE SET
				last_entry_id = 0, updated_at = excluded.updated_at`,
		).run(internalId, Date.now());
	});
	const afterDelete = readArchiveRows().filter((row) => row.conversation_id === internalId);
	check(
		afterDelete.length === 1 && !afterDelete.some((row) => row.seq === 2),
		"停服后删掉第二行并把水位重置为 0（模拟实时漏掉）",
		`rows=${afterDelete.length} watermark=${readSyncRows().find((row) => row.conversation_id === internalId)?.last_entry_id ?? "-"}`,
	);

	server = startServer(upstream);
	await waitForReady();
	const missingAfterRestart = readArchiveRows().filter((row) => row.conversation_id === internalId);
	check(
		missingAfterRestart.length === 1,
		"重启后库里确实还缺第二行（回填尚未发生）",
		`rows=${missingAfterRestart.length}`,
	);
	const recallBackfill = await recall(conversationId, NEEDLE_2);
	const restored = await waitForArchive(
		(rows) =>
			rows.some(
				(row) =>
					row.conversation_id === internalId &&
					row.entry_id === row2Before.entry_id &&
					row.seq === 2,
			),
		10_000,
	);
	const restoredRow = restored.find(
		(row) => row.conversation_id === internalId && row.entry_id === row2Before.entry_id,
	);
	const restoredRow1 = restored.find(
		(row) => row.conversation_id === internalId && row.seq === 1,
	);
	check(
		restoredRow?.seq === 2 && restoredRow.from_entry_id === restoredRow1?.first_kept_entry_id,
		"history_recall 触发回填，第二行被补回（seq=2、from 接第一行 first_kept）",
		`seq=${restoredRow?.seq ?? "-"} from=${restoredRow?.from_entry_id ?? "-"}`,
	);
	check(
		recallBackfill.data?.matched === true && recallBackfill.data.items?.[0]?.seq === 2,
		"回填后的这一轮检索就命中 seq=2",
		`matched=${String(recallBackfill.data?.matched ?? "-")} seq=${recallBackfill.data?.items?.[0]?.seq ?? "-"}`,
	);

	// ── 4. 开关矩阵 ───────────────────────────────────────────
	console.log("\n· 4a. COMPACTION_RECALL_ENABLED=false：工具面消失、归档照写、账本仍注");
	check((await putFlag("COMPACTION_RECALL_ENABLED", "false")) === 200, "PUT recall=false 受理");
	await stopServer(server);
	server = null;
	server = startServer(upstream);
	await waitForReady();
	const recallFlag = await getFlag("COMPACTION_RECALL_ENABLED");
	check(
		recallFlag?.value === "false" && recallFlag.overridden === true,
		"重启后 flags 显示 recall=false 且 overridden（存储值没被清）",
		`value=${recallFlag?.value ?? "-"} overridden=${String(recallFlag?.overridden ?? "-")}`,
	);
	const beforeA = upstream.toolNames().length;
	const chatA = await chat({ conversationId, messages: [{ role: "user", content: "开关关掉后聊一轮。" }] });
	const toolsA = upstream.toolNames().slice(beforeA).flat();
	const textA = upstream.userTexts().slice(-1);
	check(
		chatA.status === 200 && chatA.done,
		"recall=false 后对话正常收尾",
		`HTTP ${chatA.status} done=${chatA.done}`,
	);
	check(
		!toolsA.includes("history_recall"),
		"recall=false 后模型工具面里没有 history_recall",
		`tools=${toolsA.length} 含=${toolsA.includes("history_recall")}`,
	);
	check(
		textA.some((text) => text.includes(CONSTRAINT_LEDGER_HEADER)),
		"recall=false 但父闸开，账本仍注入",
		`含抬头=${textA.filter((text) => text.includes(CONSTRAINT_LEDGER_HEADER)).length}`,
	);
	const countBeforeA = readArchiveRows().filter((row) => row.conversation_id === internalId).length;
	conversationId = await pushContext(conversationId, "recall 关时第三段");
	const afterA = await compactAndWait(conversationId, countBeforeA + 1);
	const countAfterA = afterA.filter((row) => row.conversation_id === internalId).length;
	check(
		countAfterA === countBeforeA + 1,
		"recall=false 不影响归档写入（压缩后归档 +1）",
		`rows ${countBeforeA} → ${countAfterA}`,
	);

	console.log("\n· 4b. CONSTRAINT_LEDGER_ENABLED=false：账本不注、工具在、归档照写");
	check((await putFlag("COMPACTION_RECALL_ENABLED", "true")) === 200, "PUT recall=true 受理");
	check((await putFlag("CONSTRAINT_LEDGER_ENABLED", "false")) === 200, "PUT ledger=false 受理");
	await stopServer(server);
	server = null;
	server = startServer(upstream);
	await waitForReady();
	const ledgerFlag = await getFlag("CONSTRAINT_LEDGER_ENABLED");
	check(
		ledgerFlag?.value === "false" && ledgerFlag.overridden === true,
		"重启后 flags 显示 ledger=false 且 overridden（存储值没被清）",
		`value=${ledgerFlag?.value ?? "-"} overridden=${String(ledgerFlag?.overridden ?? "-")}`,
	);
	const beforeB = upstream.toolNames().length;
	const chatB = await chat({ conversationId, messages: [{ role: "user", content: "账本关掉后聊一轮。" }] });
	const toolsB = upstream.toolNames().slice(beforeB).flat();
	const textB = upstream.userTexts().slice(-1);
	check(
		chatB.status === 200 && chatB.done && toolsB.includes("history_recall"),
		"ledger=false 后对话正常且 history_recall 仍在工具面",
		`HTTP ${chatB.status} tools=${toolsB.length} 含=${toolsB.includes("history_recall")}`,
	);
	check(
		textB.every((text) => !text.includes(CONSTRAINT_LEDGER_HEADER)),
		"ledger=false 后请求里不再有账本块",
		`含抬头=${textB.filter((text) => text.includes(CONSTRAINT_LEDGER_HEADER)).length}`,
	);
	const countBeforeB = readArchiveRows().filter((row) => row.conversation_id === internalId).length;
	conversationId = await pushContext(conversationId, "账本关时第四段");
	const afterB = await compactAndWait(conversationId, countBeforeB + 1);
	const countAfterB = afterB.filter((row) => row.conversation_id === internalId).length;
	check(
		countAfterB === countBeforeB + 1,
		"ledger=false 不影响归档写入（压缩后归档 +1）",
		`rows ${countBeforeB} → ${countAfterB}`,
	);
	const recallNew = await recall(conversationId, NEEDLE_4);
	check(
		recallNew.data?.matched === true && recallNew.data.items?.[0]?.seq === 4,
		"ledger=false 时 history_recall 仍命中新归档（seq=4）",
		`matched=${String(recallNew.data?.matched ?? "-")} seq=${recallNew.data?.items?.[0]?.seq ?? "-"}`,
	);

	console.log("\n· 4c. COMPACTION_ARCHIVE_ENABLED=off：归档停写、工具与账本都不上架");
	check((await putFlag("CONSTRAINT_LEDGER_ENABLED", "true")) === 200, "PUT ledger=true 受理");
	await stopServer(server);
	server = null;
	server = startServer(upstream, { COMPACTION_ARCHIVE_ENABLED: "off" });
	await waitForReady();
	const archiveFlag = await getFlag("COMPACTION_ARCHIVE_ENABLED");
	const recallLocked = await getFlag("COMPACTION_RECALL_ENABLED");
	check(
		archiveFlag?.value === "off" && archiveFlag.effectiveValue === "false",
		"archive=off 生效值为 false（off 也算关）",
		`value=${archiveFlag?.value ?? "-"} effective=${archiveFlag?.effectiveValue ?? "-"}`,
	);
	check(
		recallLocked?.value === "true" &&
			recallLocked.effectiveValue === "false" &&
			recallLocked.lockedBy === "COMPACTION_ARCHIVE_ENABLED",
		"父闸关：recall 存储值仍是 true，但生效值 false 且被父闸锁",
		`value=${recallLocked?.value ?? "-"} effective=${recallLocked?.effectiveValue ?? "-"} lockedBy=${recallLocked?.lockedBy ?? "-"}`,
	);
	const beforeC = upstream.toolNames().length;
	const chatC = await chat({ conversationId, messages: [{ role: "user", content: "归档关掉后聊一轮。" }] });
	const toolsC = upstream.toolNames().slice(beforeC).flat();
	const textC = upstream.userTexts().slice(-1);
	check(
		chatC.status === 200 && chatC.done,
		"archive=off 后对话正常收尾",
		`HTTP ${chatC.status} done=${chatC.done}`,
	);
	check(
		!toolsC.includes("history_recall") &&
			textC.every((text) => !text.includes(CONSTRAINT_LEDGER_HEADER)),
		"archive=off 后工具面没有 history_recall、请求里没有账本块",
		`tools=${toolsC.length} 含=${toolsC.includes("history_recall")}`,
	);
	const countBeforeC = readArchiveRows().filter((row) => row.conversation_id === internalId).length;
	conversationId = await pushContext(conversationId, "归档关时第五段");
	await requestCompact(conversationId);
	await sleep(2_000);
	const countAfterC = readArchiveRows().filter((row) => row.conversation_id === internalId).length;
	check(
		countAfterC === countBeforeC && countAfterC > 0,
		"archive=off 压缩后不再新增归档行，已有行保留",
		`rows ${countBeforeC} → ${countAfterC}`,
	);
	const recallAfterC = await getFlag("COMPACTION_RECALL_ENABLED");
	const ledgerAfterC = await getFlag("CONSTRAINT_LEDGER_ENABLED");
	check(
		recallAfterC?.value === "true" && ledgerAfterC?.value === "true",
		"archive=off 重启后 recall / ledger 存储值没被清",
		`recall=${recallAfterC?.value ?? "-"} ledger=${ledgerAfterC?.value ?? "-"}`,
	);

	// ── 5. 删会话清理 ─────────────────────────────────────────
	console.log("\n· 5. 删会话：归档 / sync / 账本三张表按会话清干净");
	await stopServer(server);
	server = null;
	server = startServer(upstream);
	await waitForReady();
	// 永久删除只放行普通 worker 会话（总管 / 执事 / 任务专线都会被 kind 闸拦），
	// 所以这里另起一条 worker 会话当删除目标，不动前面那条会话。
	const deleteTarget = await pushContext(undefined, "删除目标会话", "worker");
	// 多会话共库：按"不属于主会话的第一条 seq=1"定位目标会话自己的归档。
	const deletedRows = await compactAndWaitFor(
		deleteTarget,
		(rows) => rows.some((row) => row.conversation_id !== internalId && row.seq === 1),
	);
	const deleteTargetInternal = deletedRows.find(
		(row) => row.conversation_id !== internalId && row.seq === 1,
	)?.conversation_id;
	if (deleteTargetInternal === undefined) throw new Error("删除目标会话没有归档行");
	const FAKE_CONVERSATION_ID = 999_001;
	insertSyntheticRow(FAKE_CONVERSATION_ID, 910_001, 1, 910_001, `别的会话（${NEEDLE_1}）`);
	withArchiveWrite((db) => {
		db.prepare(
			`INSERT OR REPLACE INTO compaction_archive_sync (conversation_id, last_entry_id, updated_at)
			 VALUES (?, ?, ?)`,
		).run(FAKE_CONVERSATION_ID, 910_001, Date.now());
		db.prepare(
			`INSERT INTO constraint_ledger
				(conversation_id, key, value, source_entry_id, source_seq, updated_at, superseded_at)
			 VALUES (?, 'port', '端口 9999', 910_001, 1, ?, NULL)`,
		).run(FAKE_CONVERSATION_ID, Date.now());
	});
	await waitIdle(deleteTarget);
	const targetRowsBefore = readArchiveRows().filter(
		(row) => row.conversation_id === deleteTargetInternal,
	);
	const targetLedgerBefore = readLedgerRows().filter(
		(row) => row.conversation_id === deleteTargetInternal,
	);
	const targetSyncBefore = readSyncRows().filter(
		(row) => row.conversation_id === deleteTargetInternal,
	);
	check(
		targetRowsBefore.length > 0 && targetLedgerBefore.length > 0,
		"删除目标会话已有归档 / 账本行（删除前基线）",
		`archive=${targetRowsBefore.length} ledger=${targetLedgerBefore.length} sync=${targetSyncBefore.length}`,
	);
	const mainRowsBefore = readArchiveRows().filter((row) => row.conversation_id === internalId).length;

	const archiveMain = await postJson(
		`/api/v1/agent/chat/${encodeURIComponent(deleteTarget)}/archive`,
	);
	const deleted = await postJson(`/api/v1/agent/chat/${encodeURIComponent(deleteTarget)}/delete`);
	check(
		archiveMain.status === 200 && deleted.status === 200 && deleted.body.ok === true,
		"归档后永久删除受理（worker 会话）",
		`archive=${archiveMain.status} delete=${deleted.status} ${JSON.stringify(deleted.body)}`,
	);
	const rowsAfterDelete = readArchiveRows();
	const ledgerAfterDelete = readLedgerRows();
	const syncAfterDelete = readSyncRows();
	check(
		rowsAfterDelete.filter((row) => row.conversation_id === deleteTargetInternal).length === 0 &&
			ledgerAfterDelete.filter((row) => row.conversation_id === deleteTargetInternal).length === 0 &&
			syncAfterDelete.filter((row) => row.conversation_id === deleteTargetInternal).length === 0,
		"删除后三张表里该 conversation_id 的行都没了",
		`archive=${rowsAfterDelete.filter((row) => row.conversation_id === deleteTargetInternal).length} ledger=${ledgerAfterDelete.filter((row) => row.conversation_id === deleteTargetInternal).length} sync=${syncAfterDelete.filter((row) => row.conversation_id === deleteTargetInternal).length}`,
	);
	check(
		rowsAfterDelete.filter((row) => row.conversation_id === FAKE_CONVERSATION_ID).length === 1 &&
			ledgerAfterDelete.filter((row) => row.conversation_id === FAKE_CONVERSATION_ID).length === 1 &&
			syncAfterDelete.filter((row) => row.conversation_id === FAKE_CONVERSATION_ID).length === 1,
		"别的会话的归档 / 账本 / sync 行不受影响",
		`fake archive=${rowsAfterDelete.filter((row) => row.conversation_id === FAKE_CONVERSATION_ID).length}`,
	);
	check(
		rowsAfterDelete.filter((row) => row.conversation_id === internalId).length === mainRowsBefore &&
			mainRowsBefore > 0,
		"另一条真实会话的归档行不受影响",
		`rows=${rowsAfterDelete.filter((row) => row.conversation_id === internalId).length} 期望=${mainRowsBefore}`,
	);
	deleteArchiveRowsByConversation(FAKE_CONVERSATION_ID);

	// ── 6. 坏库 fail-open ─────────────────────────────────────
	console.log("\n· 6. 坏库 fail-open：父路径是文件 → 服务照起、chat 照跑、日志不刷正文");
	await stopServer(server);
	server = null;
	writeFileSync(BLOCKED_PARENT, "not a directory");
	resetLog();
	server = startServer(upstream, { COMPACTION_ARCHIVE_DB_PATH: BAD_ARCHIVE_DB });
	await waitForReady();
	const health = await fetch(`${BASE}/healthz`);
	const marker = "BADDB-USER-TEXT-5521";
	const chatBad1 = await chat({ messages: [{ role: "user", content: `坏库场景第一轮 ${marker}` }] });
	const chatBad2 = await chat({
		...(chatBad1.conversationId ? { conversationId: chatBad1.conversationId } : {}),
		messages: [{ role: "user", content: `坏库场景第二轮 ${marker}` }],
	});
	check(
		health.ok && chatBad1.status === 200 && chatBad1.done && chatBad2.status === 200 && chatBad2.done,
		"坏库下 /healthz 与普通 chat 都正常（服务没崩）",
		`health=${health.status} chat1=${chatBad1.status}/${chatBad1.done} chat2=${chatBad2.status}/${chatBad2.done}`,
	);
	check(
		serverLog.includes("压缩摘要归档库打不开"),
		"服务日志出现归档库打不开的枚举提示",
		`log=${serverLog.length} 字符`,
	);
	check(
		!serverLog.includes(marker),
		"坏库日志不含用户正文",
		`含标记=${serverLog.includes(marker)}`,
	);
	await stopServer(server);
	server = null;
	rmSync(BLOCKED_PARENT, { force: true });

	// ── 7. 无压缩会话 ─────────────────────────────────────────
	console.log("\n· 7. 无压缩会话：直接查 → 空/兜底、不报错、不产生归档行");
	server = startServer(upstream);
	await waitForReady();
	const totalBeforeG = readArchiveRows().length;
	const freshConversation = await pushContext(undefined, "未压缩会话");
	const recallEmpty = await recall(freshConversation, NEEDLE_NOMATCH);
	const totalAfterG = readArchiveRows().length;
	check(
		recallEmpty.result.status === 200 && recallEmpty.result.done,
		"无压缩会话里 history_recall 这一轮正常收尾（不报错）",
		`HTTP ${recallEmpty.result.status} done=${recallEmpty.result.done}`,
	);
	check(
		recallEmpty.data?.count === 0 &&
			recallEmpty.data.matched === false &&
			(recallEmpty.data.message ?? "").includes("还没有已归档的压缩摘要"),
		"无压缩会话返回空 + 兜底文案",
		`count=${recallEmpty.data?.count ?? "-"} matched=${String(recallEmpty.data?.matched ?? "-")}`,
	);
	check(
		totalAfterG === totalBeforeG,
		"无压缩会话不产生归档行（全局归档行数不变）",
		`rows ${totalBeforeG} → ${totalAfterG}`,
	);
} catch (error) {
	failures += 1;
	console.log(`  ✗ 探针中断：${error instanceof Error ? error.message : String(error)}`);
	if (serverLog.trim()) {
		console.log("  · 服务日志（尾部）:");
		for (const line of serverLog.trim().split("\n").slice(-25)) console.log(`    ${line}`);
	}
} finally {
	await stopServer(server);
	if (upstream) await new Promise<void>((done) => upstream.server.close(() => done()));
	removeProbeFiles();
}

console.log(
	failures === 0
		? "\n✓ 压缩摘要归档 / history_recall / 约束账本 正确性矩阵通过"
		: `\n✗ 有 ${failures} 项不对`,
);
process.exit(failures === 0 ? 0 : 1);
