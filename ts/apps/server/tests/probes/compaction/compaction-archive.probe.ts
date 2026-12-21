/**
 * 端到端探针：压缩摘要归档 + `history_recall` + 硬约束账本尾部注入
 *（P0 2026-12-04 / P1 2026-12-05 / P2b 2026-12-05，
 * 方案 `docs/设计方案/2026-12-04-压缩摘要分层管理.md`）。
 *
 * 真起服务（`tsx src/index.ts`）+ 本地假 OpenAI 兼容端点，触发一次**真实的内核压缩**，
 * 证明：
 *   1. 归档 SQLite 出现一行，正文含固定针 `ARCHIVE-NEEDLE-8120`；
 *   2. 再等 / 再触发一次不重复（同一 `(conversation_id, entry_id)` 只一行）；
 *   3. 杀进程重启（同一 `COMPACTION_ARCHIVE_DB_PATH`）后归档仍在；
 *   4. 重启后模型调用 `history_recall`，工具结果真的带回归档摘要里的针，
 *      且只回当前会话（旁插的另一会话同针行不出现）；
 *   5. 压缩后 `constraint_ledger` 出现 active 行（端口 8120 / 禁止 Redis），重启后
 *      下一轮请求的尾部 user 消息里真有账本块；`CONSTRAINT_LEDGER_ENABLED=false`
 *      重启后同一会话不再出现账本块。
 *
 * ── 为什么每条消息要 3000 字（而不是任务书说的 1000）──
 * 内核 `selectCut()` 用的是 `estimateMessageTokens()`，口径是 **字符数 / 3.5**
 *（`pi-ai/dist/utils/estimate.js`），不是「1 个汉字 = 1 token」。
 * 默认 `keepRecentTokens = 20000`，所以上下文要 > 20000 token ≈ **70000 字符**才会产生 cut。
 * 这里用 28 条 × 3000 中文字符 ≈ 84000 字符 ≈ 24000 token，留出余量；
 * 不改内核默认值、也不改产品代码来迁就探针。
 *
 *   pnpm --filter @lifediary/server compaction-archive
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import {
	createServer as createHttpServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { createServer as createNetServer } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { CONSTRAINT_LEDGER_HEADER } from "@lifediary/agent/constraint-ledger.ts";
import { probeTempDir } from "../probe-temp.ts";

/** 固定针：摘要里必须出现，归档行正文里也必须出现。 */
const NEEDLE = "ARCHIVE-NEEDLE-8120";

/** P1 触发串：只有这一轮用户消息带它，假上游据此发 `history_recall` 工具调用。 */
const RECALL_MARKER = "HISTORY-RECALL-PROBE-4417";

/** 旁插的另一会话行：同一根针，用来验证检索不跨会话。 */
const OTHER_CONVERSATION_ID = -777_001;

/** 假上游返回的摘要：按内核要求的 `## Goal / …` 结构写全，宁多勿缺。 */
const SUMMARY_TEXT = `## Goal
验证压缩摘要归档链路（探针固定摘要，不验摘要质量）。

## Constraints & Preferences
- 固定针：${NEEDLE}
- 不改内核默认值、不新增端点
- 端口固定 8120
- 禁止 Redis

## Progress
### Done
- [x] 已产出一份结构化摘要

### In Progress
- [ ] 等待实时订阅把 pi.compaction entry 归档

### Blocked
- (none)

## Key Decisions
- **固定摘要**: 探针只验「压缩 → 归档 → 持久化」链路。

## Next Steps
1. 断言归档 SQLite 出现含针的一行

## Critical Context
- 正文固定针：${NEEDLE}`;

const TURNS = 28;
const CHARS_PER_MESSAGE = 3000;

const SERVER_DIR = resolve(import.meta.dirname ?? ".", "../../..");
const DATA_DIR = probeTempDir("compaction-archive");
const probePath = (name: string): string => join(DATA_DIR, `probe-compaction-archive-${name}`);

// 所有会落盘的路径都隔离，绝不碰真实 .data（照 http-probe 的先例）。
const DB = probePath("agent.sqlite");
const MEMORY_DB = probePath("memory.db");
const ARCHIVE_DB = probePath("archive.sqlite");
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

function removeProbeFiles(): void {
	for (const file of SQLITE_FILES) {
		rmSync(file, { force: true });
		rmSync(`${file}-wal`, { force: true });
		rmSync(`${file}-shm`, { force: true });
	}
	for (const file of PLAIN_FILES) rmSync(file, { force: true });
	rmSync(ATTACHMENTS_DIR, { recursive: true, force: true });
	rmSync(PARTNER_HOMES, { recursive: true, force: true });
}

/** 让 OS 分一个空闲端口；挪开监听再交给服务 / 假上游，避免和开发机固定端口打架。 */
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

/** 与内核估算同口径（`estimate.js`：字符 / 3.5），只用于探针自检，不参与断言业务。 */
function estimateTokens(text: string): number {
	return Math.ceil(text.length / 3.5);
}

function usageOf(messages: Record<string, unknown>[], reply: string): {
	prompt_tokens: number;
	completion_tokens: number;
	total_tokens: number;
} {
	const promptChars = messages
		.map((message) => contentTextOf(message.content).length)
		.reduce((sum, length) => sum + length, 0);
	const prompt_tokens = Math.max(1, Math.ceil(promptChars / 3.5));
	const completion_tokens = Math.max(1, estimateTokens(reply));
	return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
}

interface FakeUpstream {
	server: Server;
	baseUrl: string;
	summaryRequests: () => number;
	chatRequests: () => number;
	/** 发出过几次 `history_recall` 工具调用。 */
	recallToolCalls: () => number;
	/** 工具执行后回给模型的 `role:"tool"` 正文（断言工具真的查到了针）。 */
	recallToolResults: () => string[];
	/** 每次请求里所有 user 消息拼起来的正文（P2b：断言尾部账本块真的发给了模型）。 */
	userTexts: () => string[];
}

/**
 * 本地假 OpenAI 兼容端点。两种形态都回：
 *  - `POST /v1/chat/completions` + `stream:true` → SSE（pi-ai 的 `streamSimple` 恒走这条）；
 *  - 非流式 → 普通 JSON（留作保险，万一某条路径不用流式）。
 *
 * 三类请求：
 *  - 摘要请求：system 含 `context summarization assistant`，或 user 含
 *    `structured context checkpoint summary`（内核 `compaction.js` 的原文）→ 固定摘要；
 *  - `history_recall` 轮：user 含 `RECALL_MARKER` 且还没有 `role:"tool"` → 发工具调用；
 *    已经有工具结果 → 把工具结果原文回给模型（下一跳用于证明结果真带针）；
 *  - 其余 → 普通文本。
 */
async function startFakeUpstream(): Promise<FakeUpstream> {
	let summaryRequests = 0;
	let chatRequests = 0;
	let recallToolCalls = 0;
	const recallToolResults: string[] = [];
	const userTexts: string[] = [];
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
		const isSummary =
			system.includes("context summarization assistant") ||
			user.includes("structured context checkpoint summary");
		const hasToolResult = messages.some((message) => message.role === "tool");
		const isRecallTurn = !isSummary && user.includes(RECALL_MARKER);
		const recallToolCall = isRecallTurn && !hasToolResult;
		const toolText = textOf(messages, "tool");
		if (isRecallTurn && hasToolResult) recallToolResults.push(toolText);
		if (recallToolCall) recallToolCalls += 1;
		const reply = isSummary
			? SUMMARY_TEXT
			: isRecallTurn && hasToolResult
				? `history_recall 返回：${toolText.slice(0, 2500)}`
				: "收到，继续。";
		if (isSummary) summaryRequests += 1;
		else chatRequests += 1;

		const model = String(body.model ?? "probe-archive");
		const usage = usageOf(messages, reply);
		const id = `chatcmpl-probe-${summaryRequests + chatRequests}`;
		const created = Math.floor(Date.now() / 1000);
		const stream = body.stream === true;
		const toolCallChoices = [
			{
				index: 0,
				id: "call_history_recall_1",
				type: "function",
				function: {
					name: "history_recall",
					arguments: JSON.stringify({ query: NEEDLE, limit: 2 }),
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
				choices: [
					{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null },
				],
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
	};
}

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;

let serverLog = "";
function appendLog(chunk: string): void {
	serverLog = (serverLog + chunk).slice(-32_000);
}

/** 真起服务：`tsx src/index.ts`，cwd = server 包目录；所有库 / 路径 env 都指向探针文件。 */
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
				// 中继链接落点必须隔离：否则会读到开发机真实 .data/relay-link.json 并尝试连中继。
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
				// （2026-12-20 D1 起三开关默认关；避开开发机 env / 旧 flags 残留）。
				AGENT_COMPACT_ENABLED: "true",
				COMPACTION_ARCHIVE_ENABLED: "true",
				COMPACTION_RECALL_ENABLED: "true",
				CONSTRAINT_LEDGER_ENABLED: "true",
				// 给 wait=1 一个探针自己的上限，别默认 60s。
				AGENT_COMPACT_WAIT_MS: "20000",
				// 关掉所有会额外发模型请求 / 写外部账本的旁路。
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
				// 不播种默认工作区（探针不建真实目录）
				LIFEDIARY_DEFAULT_WORKSPACE: "off",
				CURRENT_PROJECT: "",
				// 普通助手会话默认退役：万一请求落到 worker 分支，也别被闸拦住。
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
}

interface ChatResult {
	status: number;
	conversationId?: string;
	text: string;
	done: boolean;
	error?: string;
}

/** 发一轮对话，读完 SSE。与 http-probe 的 `chat()` 同款，只留本探针要的字段。 */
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

interface ArchiveRow {
	conversation_id: number;
	entry_id: number;
	seq: number;
	summary: string;
}

/** 旁读归档库（服务进程自己拿着 WAL 连接，读写互不阻塞；读不到 / 表还没建 = 空）。 */
function readArchiveRows(): ArchiveRow[] {
	if (!existsSync(ARCHIVE_DB)) return [];
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(ARCHIVE_DB);
		const rows = db
			.prepare(
				"SELECT conversation_id, entry_id, seq, summary FROM compaction_archives ORDER BY id ASC",
			)
			.all() as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			conversation_id: Number(row.conversation_id),
			entry_id: Number(row.entry_id),
			seq: Number(row.seq),
			summary: String(row.summary),
		}));
	} catch {
		return [];
	} finally {
		db?.close();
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
	conversation_id: number;
	key: string;
	value: string;
	source_entry_id: number | null;
	source_seq: number | null;
}

/** 旁读账本库的 active 行（`superseded_at IS NULL`）；表还没建 / 读不到 = 空。 */
function readActiveLedgerRows(): LedgerRow[] {
	if (!existsSync(ARCHIVE_DB)) return [];
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(ARCHIVE_DB);
		const rows = db
			.prepare(
				`SELECT conversation_id, key, value, source_entry_id, source_seq
				 FROM constraint_ledger WHERE superseded_at IS NULL
				 ORDER BY updated_at DESC, id DESC`,
			)
			.all() as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			conversation_id: Number(row.conversation_id),
			key: String(row.key),
			value: String(row.value),
			source_entry_id: row.source_entry_id === null ? null : Number(row.source_entry_id),
			source_seq: row.source_seq === null ? null : Number(row.source_seq),
		}));
	} catch {
		return [];
	} finally {
		db?.close();
	}
}

async function waitForLedger(
	predicate: (rows: LedgerRow[]) => boolean,
	timeoutMs: number,
): Promise<LedgerRow[]> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const rows = readActiveLedgerRows();
		if (predicate(rows)) return rows;
		if (Date.now() >= deadline) return rows;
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

async function requestCompact(conversationId: string): Promise<{
	status: number;
	body: CompactBody;
}> {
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

/**
 * 旁插一条**另一会话**的归档行（同一根针 + FTS 镜像），验证 `history_recall` 不跨会话。
 * 服务端自己拿着 WAL 连接，旁写不会阻塞；只用于探针，不碰产品代码。
 */
function insertOtherConversationRow(): void {
	const summary = `另一会话的摘要：${NEEDLE}`;
	const db = new DatabaseSync(ARCHIVE_DB);
	try {
		const result = db
			.prepare(
				`INSERT INTO compaction_archives
					(conversation_id, conversation_uuid, entry_id, seq, summary, reason,
					 first_kept_entry_id, from_entry_id, created_at, invalidated_at)
				 VALUES (?, NULL, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
			)
			.run(
				OTHER_CONVERSATION_ID,
				900_001,
				1,
				summary,
				"manual",
				900_001,
				Date.now(),
			);
		const id = Number(result.lastInsertRowid);
		db.prepare(
			"INSERT INTO compaction_archives_fts (rowid, summary, content_id) VALUES (?, ?, ?)",
		).run(id, summary, id);
	} finally {
		db.close();
	}
}

const upstream = await startFakeUpstream();
let server: ChildProcess | null = null;

try {
	removeProbeFiles();
	server = startServer(upstream);
	await waitForReady();

	// ── 1. 把上下文撑过 keepRecentTokens（20000 token ≈ 70000 字符）────
	console.log("\n· 1. 连续对话，把上下文撑到可压缩");
	let conversationId: string | undefined;
	let userChars = 0;
	for (let turn = 1; turn <= TURNS; turn += 1) {
		// 每条 3000 中文字符；带序号只是为了日志 / 历史可辨认，正文不是断言对象。
		const content = `第 ${turn} 段（压缩归档探针历史）：${"档".repeat(CHARS_PER_MESSAGE)}`;
		const result = await chat({
			...(conversationId ? { conversationId } : {}),
			messages: [{ role: "user", content }],
		});
		if (result.status !== 200 || !result.done) {
			throw new Error(
				`第 ${turn} 轮对话失败：HTTP ${result.status}${result.error ? ` / ${result.error}` : ""}`,
			);
		}
		conversationId = result.conversationId ?? conversationId;
		userChars += content.length;
	}
	if (!conversationId) throw new Error("对话没拿到 conversationId");
	const estimatedTokens = estimateTokens("x".repeat(userChars));
	console.log(
		`  · 会话 ${conversationId}：${TURNS} 轮 / 用户正文 ${userChars} 字符 ≈ ${estimatedTokens} token` +
			`（keepRecentTokens=20000）；假上游收普通对话 ${upstream.chatRequests()} 次`,
	);
	if (estimatedTokens < 21_000) {
		throw new Error(`上下文估算只有 ${estimatedTokens} token，未过 20000，压缩不会产生 cut`);
	}

	// ── 2. 手动压缩（wait=1）→ 等归档行 ─────────────────
	console.log("\n· 2. 手动压缩并等待归档");
	const compact = await requestCompact(conversationId);
	console.log(`  · 手动压缩 → HTTP ${compact.status} ${JSON.stringify(compact.body)}`);
	if (compact.status !== 200) {
		throw new Error(`手动压缩接口失败：HTTP ${compact.status} ${JSON.stringify(compact.body)}`);
	}
	if (compact.body.compacted !== true) {
		throw new Error(
			`手动压缩没有产出摘要（compacted=${String(compact.body.compacted)}）——` +
				"先确认上下文真的超过 keepRecentTokens，不要改内核默认值",
		);
	}
	console.log(`  · 假上游收到摘要请求 ${upstream.summaryRequests()} 次`);

	const firstRows = await waitForArchive((rows) => rows.length > 0, 10_000);
	const firstRow = firstRows[0];
	check(
		firstRows.length === 1 && Boolean(firstRow?.summary.includes(NEEDLE)),
		"归档库出现压缩摘要行，正文含固定针 ARCHIVE-NEEDLE-8120",
		`rows=${firstRows.length} entry=${firstRow?.entry_id ?? "-"} seq=${firstRow?.seq ?? "-"}`,
	);
	const entryId = firstRow?.entry_id;
	if (entryId === undefined) throw new Error("没有 entry_id，后面的幂等 / 重启断言没法做");
	const archiveConversationId = firstRow?.conversation_id;
	if (archiveConversationId === undefined) throw new Error("没有 conversation_id，账本断言没法做");

	// ── 2b. 账本：摘要 Constraints 段的端口 / 禁止项进 active 行 ────
	console.log("\n· 2b. 压缩后硬约束账本出现 active 行");
	const ledgerRows = await waitForLedger(
		(rows) => rows.some((row) => row.conversation_id === archiveConversationId && row.key === "port"),
		10_000,
	);
	const portRow = ledgerRows.find(
		(row) => row.conversation_id === archiveConversationId && row.key === "port",
	);
	const forbidRow = ledgerRows.find(
		(row) =>
			row.conversation_id === archiveConversationId &&
			row.key.startsWith("forbid:") &&
			row.value.includes("Redis"),
	);
	check(
		portRow?.value === "端口 8120",
		"账本 active 行含端口约束（key=port / value=端口 8120）",
		`value=${portRow?.value ?? "-"} source=${portRow?.source_entry_id ?? "-"}/${portRow?.source_seq ?? "-"}`,
	);
	check(
		Boolean(forbidRow),
		"账本 active 行含禁止项（key=forbid:… / value 含 Redis）",
		`key=${forbidRow?.key ?? "-"} value=${forbidRow?.value ?? "-"}`,
	);

	// ── 3. 再等 2s / 再触发一次：同一 entry 只能一行 ────
	console.log("\n· 3. 重复触发与等待同步，验证幂等");
	await sleep(2_000);
	const afterWait = readArchiveRows();
	const second = await requestCompact(conversationId);
	console.log(`  · 二次压缩 → HTTP ${second.status} ${JSON.stringify(second.body)}`);
	await sleep(2_000);
	const afterSecond = readArchiveRows();

	const keyOf = (row: ArchiveRow): string => `${row.conversation_id}:${row.entry_id}`;
	const seen = new Map<string, number>();
	for (const row of afterSecond) seen.set(keyOf(row), (seen.get(keyOf(row)) ?? 0) + 1);
	const duplicates = [...seen.entries()].filter(([, count]) => count > 1);
	check(
		afterWait.length === firstRows.length &&
			afterSecond.length === firstRows.length &&
			duplicates.length === 0 &&
			afterSecond[0]?.entry_id === entryId,
		"重复触发 / 等待同步不重复（同一 entry 只有一行）",
		`rows ${firstRows.length} → ${afterWait.length} → ${afterSecond.length}，entry=${afterSecond[0]?.entry_id ?? "-"}`,
	);

	// ── 4. 杀进程重启：同一归档库，行还在 ───────────────
	console.log("\n· 4. 杀进程重启，验证持久化");
	await stopServer(server);
	server = null;
	server = startServer(upstream);
	await waitForReady();
	const afterRestart = readArchiveRows();
	check(
		afterRestart.some((row) => row.entry_id === entryId && row.summary.includes(NEEDLE)),
		"杀进程重启后归档仍在（同一 COMPACTION_ARCHIVE_DB_PATH）",
		`rows=${afterRestart.length} entry=${entryId}`,
	);

	// ── 5. 重启后让模型真正调用 history_recall ─────────
	console.log("\n· 5. history_recall 端到端工具调用（重启后）");
	// 旁插另一会话的一行同针摘要（含 FTS 镜像）：若检索漏了 conversation_id 过滤，
	// 工具会返回 2 条而不是 1 条。只写库，不经服务端。
	insertOtherConversationRow();
	const userTextsBeforeRecall = upstream.userTexts().length;
	const recall = await chat({
		conversationId,
		messages: [
			{
				role: "user",
				content: `请用 history_recall 查 ${NEEDLE}。标记：${RECALL_MARKER}`,
			},
		],
	});
	const recallRequests = upstream.userTexts().slice(userTextsBeforeRecall);
	const recallToolResult = upstream.recallToolResults().at(-1) ?? "";
	interface RecallToolData {
		count?: number;
		matched?: boolean;
		items?: Array<{ seq?: number }>;
	}
	let recallData: RecallToolData | null = null;
	try {
		recallData = (JSON.parse(recallToolResult) as { data?: RecallToolData }).data ?? null;
	} catch {
		recallData = null;
	}
	console.log(
		`  · 工具调用 ${upstream.recallToolCalls()} 次，工具结果 ${recallToolResult.length} 字，` +
			`count=${recallData?.count ?? "-"} matched=${String(recallData?.matched ?? "-")}`,
	);
	check(
		recall.status === 200 && recall.done,
		"history_recall 这一轮对话正常收尾",
		`HTTP ${recall.status} done=${recall.done}${recall.error ? ` / ${recall.error}` : ""}`,
	);
	check(
		upstream.recallToolCalls() >= 1 && recallToolResult.includes(NEEDLE),
		"模型发出了 history_recall，工具结果带回归档摘要里的固定针",
		`calls=${upstream.recallToolCalls()} result=${recallToolResult.slice(0, 80)}…`,
	);
	check(
		recall.text.includes(NEEDLE),
		"最终 SSE assistant 文本含固定针（工具结果真的回到了模型 / 客户端）",
		`text=${recall.text.slice(0, 100)}…`,
	);
	check(
		recallData?.count === 1 &&
			recallData.matched === true &&
			(recallData.items?.length ?? 0) === 1 &&
			recallData.items?.[0]?.seq === firstRow?.seq,
		"检索只返回当前会话那一条（旁插的另一会话同针行没串进来）",
		`count=${recallData?.count ?? "-"} seq=${recallData?.items?.[0]?.seq ?? "-"} 期望 seq=${firstRow?.seq}`,
	);
	check(
		recallRequests.some(
			(text) => text.includes(CONSTRAINT_LEDGER_HEADER) && text.includes("端口 8120（第"),
		),
		"重启后 history_recall 这轮的尾部 user 消息含账本块（抬头 + 端口约束带压缩序号）",
		`requests=${recallRequests.length} 含抬头=${
			recallRequests.filter((text) => text.includes(CONSTRAINT_LEDGER_HEADER)).length
		}`,
	);
	check(
		!serverLog.includes(NEEDLE),
		"服务日志不含摘要正文 / 固定针",
		`log=${serverLog.length} 字符`,
	);

	// ── 6. 开关关闭：同一会话重启后不再出现账本块 ─────────
	console.log("\n· 6. CONSTRAINT_LEDGER_ENABLED=false 重启，账本块消失");
	await stopServer(server);
	server = null;
	server = startServer(upstream, { CONSTRAINT_LEDGER_ENABLED: "false" });
	await waitForReady();
	const beforeDisabled = upstream.userTexts().length;
	const disabledChat = await chat({
		conversationId,
		messages: [{ role: "user", content: "开关关闭后再普通聊一轮。" }],
	});
	const disabledTexts = upstream.userTexts().slice(beforeDisabled);
	check(
		disabledChat.status === 200 && disabledChat.done,
		"开关关闭后对话正常收尾（主链路不受影响）",
		`HTTP ${disabledChat.status} done=${disabledChat.done}${disabledChat.error ? ` / ${disabledChat.error}` : ""}`,
	);
	check(
		disabledTexts.length > 0 &&
			disabledTexts.every((text) => !text.includes(CONSTRAINT_LEDGER_HEADER)),
		"CONSTRAINT_LEDGER_ENABLED=false 后请求里不再有账本块",
		`requests=${disabledTexts.length} 含抬头=${
			disabledTexts.filter((text) => text.includes(CONSTRAINT_LEDGER_HEADER)).length
		}（账本库仍有 active 行=${readActiveLedgerRows().filter((row) => row.conversation_id === archiveConversationId).length}）`,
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
	await new Promise<void>((done) => upstream.server.close(() => done()));
	removeProbeFiles();
}

console.log(
	failures === 0
		? "\n✓ 压缩摘要归档 P0 + history_recall P1 + 硬约束账本 P2b 链路通过"
		: `\n✗ 有 ${failures} 项不对`,
);
process.exit(failures === 0 ? 0 : 1);
