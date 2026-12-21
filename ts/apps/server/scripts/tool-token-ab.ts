#!/usr/bin/env node
/**
 * 阶段 1.1 省 token A/B 基准（2026-12-20 补测；2026-12-21 补 token 预算层变量）。
 *
 * 同一合成任务，2×2×2 八种开关组合各跑一次（走完整产品链路）：
 *   chatStream → durable GenerationTask → lifecycle-harness afterTool
 *   （applyReadFileState + spillToolResult + applyToolResultTokenBudget）
 *   → pi-ai openai-completions → 本地假上游 HTTP。
 *
 * 合成任务：模型按脚本依次调用
 *   1. bash 打印 20,000 字符（触发大结果落盘：默认阈值 16,000 字符）
 *   2. bash `cat cjk.txt` 输出 12,000 个汉字（12,000 token；字符数 12,000 < 16,000
 *      不触发落盘，但估算 token 超过默认预算 4,000，用来单独触发 token 预算层）
 *   3. read 一个 12,000 字符的文件（首次读取）
 *   4. 再 read 同一个文件（触发读文件状态「未变」短桩）
 *   5. 输出收尾文本
 *
 * 统计口径：每个发往假上游的请求记录 `messages` + `tools` 的估算 token
 * （`@lifediary/core/token-estimate`：CJK=1 token/字、其它=1 token/4 字符），
 * 五请求求和；另列 messages-only（可变部分）与字符数，避免固定前缀稀释误导。
 * 不是真实 tokenizer，也不是真网关计费；只做同一任务开/关的相对比较。
 *
 * 三个配套的开关（均可独立开关）：
 *   - 大结果落盘：`TOOL_RESULT_SPILL=off` 关（默认开）
 *   - 读文件状态：`TOOL_READ_STATE=off` 关（默认开）
 *   - 工具结果大小预算（按 token 计）：`TOOL_RESULT_TOKEN_BUDGET=off` 关（默认开，4,000 token）
 *
 * 不落仓库 .data：DB / providers / 工作目录 / 落盘目录都在 os.tmpdir()，跑完自删。
 * 用法（在 ts/apps/server 下）：
 *   node --import tsx scripts/tool-token-ab.ts
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROVIDER_ID = "token-ab";
const MODEL_ID = "token-ab-model";
const KEY_ENV = "TOKEN_AB_KEY";
const MARKER_PREFIX = "TOKENAB-";
const BIG_BASH_CHARS = 20_000;
const NOTE_FILE_CHARS = 12_000;
const NOTE_CONTENT = "A".repeat(NOTE_FILE_CHARS);
const CJK_BASH_CHARS = 12_000;
const CJK_CONTENT = "汉".repeat(CJK_BASH_CHARS);

type CapturedRequest = {
	kind: "normal";
	marker: string;
	body: Record<string, unknown>;
	callIndex: number;
}

interface State {
	marker: string;
	normalCalls: number;
	requests: CapturedRequest[];
}

const root = mkdtempSync(join(tmpdir(), "lifediary-token-ab-"));
const workdir = join(root, "work");
const spillDir = join(root, "tool-results");
mkdirSync(workdir, { recursive: true });
writeFileSync(join(workdir, "note.txt"), NOTE_CONTENT, "utf8");
writeFileSync(join(workdir, "cjk.txt"), CJK_CONTENT, "utf8");
const originalEnv = { ...process.env };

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
process.env.TOOL_RESULT_SPILL_DIR = spillDir;
process.env[KEY_ENV] = "probe-key";
process.env.AGENT_COMPACT_ENABLED = "true";
// 清掉外层可能带进来的开关，初始按默认（开）
delete process.env.TOOL_RESULT_SPILL;
delete process.env.TOOL_READ_STATE;
delete process.env.TOOL_RESULT_SPILL_CHARS;
// token 预算也作为变量，由 runCondition 按条件设置。
delete process.env.TOOL_RESULT_TOKEN_BUDGET;
delete process.env.TOOL_RESULT_TOKEN_BUDGET_TOKENS;
delete process.env.LLM_API_KEY;
delete process.env.LLM_BASE_URL;
delete process.env.LLM_MODEL;
delete process.env.LLM_PROVIDER;

const { installRealAgentDelegationPort } = await import(
	"../src/agent-delegation-port.test-support.ts"
);
installRealAgentDelegationPort();
const { estimateTokens } = await import("@lifediary/core/token-estimate");
const { resetReadFileStateForTest } = await import("@lifediary/agent/read-file-state.ts");
const { resetChatRetryStateForTest } = await import("@lifediary/agent/chat-retry.ts");

// ── 假上游 ─────────────────────────────────────────────────────

let states = new Map<string, State>();

function markerOf(body: Record<string, unknown>): string {
	const match = new RegExp(`${MARKER_PREFIX}[A-Za-z0-9-]+`).exec(JSON.stringify(body));
	return match?.[0] ?? "UNKNOWN";
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(body));
}

function chunk(delta: Record<string, unknown>, finishReason: string | null): unknown {
	return {
		id: "token-ab-chunk",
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

function toolCallSse(
	res: ServerResponse,
	id: string,
	name: string,
	args: Record<string, unknown>,
): void {
	sendSse(res, [
		chunk(
			{
				tool_calls: [
					{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
				],
			},
			"tool_calls",
		),
	]);
}

function respondNormal(state: State, body: Record<string, unknown>, res: ServerResponse): void {
	const callIndex = state.normalCalls;
	state.normalCalls += 1;
	state.requests.push({ kind: "normal", marker: state.marker, body, callIndex });
	const marker = state.marker;

	if (callIndex === 0) {
		toolCallSse(res, `call_big_${marker}`, "bash", {
			command: `printf 'X%.0s' {1..${BIG_BASH_CHARS}}`,
		});
		return;
	}
	if (callIndex === 1) {
		toolCallSse(res, `call_cjk_${marker}`, "bash", { command: "cat cjk.txt" });
		return;
	}
	if (callIndex === 2 || callIndex === 3) {
		toolCallSse(res, `call_read_${callIndex}_${marker}`, "read", { path: "note.txt" });
		return;
	}
	sendSse(res, [
		chunk({ content: `总结完成：${marker}` }, null),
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
				sendJson(res, 400, { error: { message: `unknown marker ${marker}` } });
				return;
			}
			respondNormal(state, body, res);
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

// ── 测量 ───────────────────────────────────────────────────────

interface Condition {
	name: string;
	spill: boolean;
	readState: boolean;
	budget: boolean;
}

interface Metrics {
	condition: Condition;
	requests: number;
	messagesTokens: number;
	toolsTokens: number;
	totalTokens: number;
	payloadChars: number;
	bigResultStubbed: boolean;
	readSecondStubbed: boolean;
	budgetStubbed: boolean;
	bigResultCharsInLastRequest: number;
	budgetResultCharsInLastRequest: number;
}

function messageText(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content;
	return JSON.stringify(content ?? "");
}

/** 请求里 tool 消息（转换后的 toolResult），按顺序取。 */
function toolMessages(body: Record<string, unknown>): Array<Record<string, unknown>> {
	const messages = Array.isArray(body.messages) ? body.messages : [];
	return messages.filter((message) => (message as { role?: string }).role === "tool") as Array<
		Record<string, unknown>
	>;
}

async function runCondition(
	session: typeof import("@lifediary/agent/agent/session.ts"),
	CTX: unknown,
	condition: Condition,
	index: number,
): Promise<Metrics> {
	const marker = `${MARKER_PREFIX}${index}`;
	if (condition.spill) delete process.env.TOOL_RESULT_SPILL;
	else process.env.TOOL_RESULT_SPILL = "off";
	if (condition.readState) delete process.env.TOOL_READ_STATE;
	else process.env.TOOL_READ_STATE = "off";
	if (condition.budget) delete process.env.TOOL_RESULT_TOKEN_BUDGET;
	else process.env.TOOL_RESULT_TOKEN_BUDGET = "off";
	delete process.env.TOOL_RESULT_TOKEN_BUDGET_TOKENS;

	const state: State = { marker, normalCalls: 0, requests: [] };
	states.set(marker, state);
	resetReadFileStateForTest();
	resetChatRetryStateForTest();
	const chat = await session.openChat(undefined, undefined, "worker");
	if (!chat) throw new Error("openChat failed（providers.json 装配失败？）");
	await chat.conversation.configure({ cwd: workdir }, CTX as never);

	let text = "";
	for await (const event of session.chatStream({
		conversation: chat.conversation,
		text: `请执行合成任务 ${marker}：先跑一条大输出命令，再把 note.txt 读两遍，最后收尾。`,
	})) {
		if (event.type === "delta") text += event.text;
	}
	if (!text.includes("总结完成")) {
		throw new Error(`条件 ${condition.name} 未正常收尾，text=${JSON.stringify(text.slice(0, 80))}`);
	}

	// 找到五个请求的统计
	let messagesTokens = 0;
	let toolsTokens = 0;
	let totalTokens = 0;
	let payloadChars = 0;
	let bigResultStubbed = false;
	let readSecondStubbed = false;
	let budgetStubbed = false;
	let bigResultCharsInLastRequest = 0;
	let budgetResultCharsInLastRequest = 0;

	for (const request of state.requests) {
		const body = request.body;
		const messages = body.messages ?? [];
		const tools = body.tools ?? [];
		messagesTokens += estimateTokens(JSON.stringify(messages));
		toolsTokens += estimateTokens(JSON.stringify(tools));
		totalTokens += estimateTokens(JSON.stringify({ messages, tools }));
		payloadChars += JSON.stringify(body).length;
		const results = toolMessages(body).map(messageText);
		for (const result of results) {
			if (result.includes("【结果过大】")) bigResultStubbed = true;
			if (result.includes("【未变】")) readSecondStubbed = true;
			if (result.includes("【超出 token 预算】")) budgetStubbed = true;
		}
		if (request.callIndex === 4 && results.length > 0) {
			// 最后一个请求里前两条 tool 消息依次是 bash 大结果与 cjk 结果
			bigResultCharsInLastRequest = results[0]!.length;
			budgetResultCharsInLastRequest = results[1]?.length ?? 0;
		}
	}

	return {
		condition,
		requests: state.requests.length,
		messagesTokens,
		toolsTokens,
		totalTokens,
		payloadChars,
		bigResultStubbed,
		readSecondStubbed,
		budgetStubbed,
		bigResultCharsInLastRequest,
		budgetResultCharsInLastRequest,
	};
}

async function main(): Promise<void> {
	const server = createFakeUpstream();
	let exitCode = 1;
	try {
		const baseUrl = await listen(server);
		writeProvidersFile(baseUrl);
		const { BACKGROUND_CONTEXT: CTX } = await import("@earendil-works/chord/context");
		const session = await import("@lifediary/agent/agent/session.ts");
		const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");

		const conditions: Condition[] = [
			{ name: "spill=off, read=off, budget=off", spill: false, readState: false, budget: false },
			{ name: "spill=off, read=off, budget=on ", spill: false, readState: false, budget: true },
			{ name: "spill=off, read=on,  budget=off", spill: false, readState: true, budget: false },
			{ name: "spill=off, read=on,  budget=on ", spill: false, readState: true, budget: true },
			{ name: "spill=on,  read=off, budget=off", spill: true, readState: false, budget: false },
			{ name: "spill=on,  read=off, budget=on ", spill: true, readState: false, budget: true },
			{ name: "spill=on,  read=on,  budget=off", spill: true, readState: true, budget: false },
			{ name: "spill=on,  read=on,  budget=on ", spill: true, readState: true, budget: true },
		];

		const metrics: Metrics[] = [];
		for (let index = 0; index < conditions.length; index += 1) {
			metrics.push(await runCondition(session, CTX, conditions[index]!, index));
		}

		const base = metrics[0]!;
		console.log("");
		console.log(
			"合成任务：bash 打印 20,000 字符 + bash cat 12,000 汉字（12,000 token）+ read 12,000 字符文件两次 + 收尾；5 次模型请求",
		);
		console.log("口径：估算 token（CJK=1/字，其它=1/4 字符）；total = messages + tools");
		console.log("");
		console.log(
			"| 条件 | 请求数 | total 估算 tokens | 变化 | messages 估算 tokens | tools 估算 tokens | 请求字符数 | 大结果落盘 | 读文件短桩 | token 预算短桩 |",
		);
		console.log("|---|---:|---:|---:|---:|---:|---:|---|---|---|");
		for (const m of metrics) {
			const delta = base.totalTokens
				? `${(((m.totalTokens - base.totalTokens) / base.totalTokens) * 100).toFixed(1)}%`
				: "—";
			const msgDelta = base.messagesTokens
				? `${(((m.messagesTokens - base.messagesTokens) / base.messagesTokens) * 100).toFixed(1)}%`
				: "—";
			console.log(
				`| ${m.condition.name} | ${m.requests} | ${m.totalTokens} | ${delta} | ${m.messagesTokens}（${msgDelta}） | ${m.toolsTokens} | ${m.payloadChars} | ${m.bigResultStubbed ? "✓" : "✗"}（末次 ${m.bigResultCharsInLastRequest} 字符） | ${m.readSecondStubbed ? "✓" : "✗"} | ${m.budgetStubbed ? "✓" : "✗"}（末次 cjk ${m.budgetResultCharsInLastRequest} 字符） |`,
			);
		}
		console.log("");

		// 自检：验证开关真的生效（metrics 顺序见 conditions：0=off/off/off ... 7=on/on/on）
		const off = metrics[0]!;
		const budgetOnly = metrics[1]!;
		const readOnly = metrics[2]!;
		const spillOnly = metrics[4]!;
		const bothNoBudget = metrics[6]!;
		const bothBudget = metrics[7]!;
		const checks = [
			["off/off/off 不出现落盘、未变、预算短桩", !off.bigResultStubbed && !off.readSecondStubbed && !off.budgetStubbed],
			["spill=on 出现落盘短桩", spillOnly.bigResultStubbed],
			["read=on 出现「未变」短桩", readOnly.readSecondStubbed],
			["budget=on 出现 token 预算短桩", budgetOnly.budgetStubbed && bothBudget.budgetStubbed],
			["budget=off 条件不出现 token 预算短桩", metrics.filter((m) => !m.condition.budget).every((m) => !m.budgetStubbed)],
			["both-on（预算关）同时出现落盘与未变短桩", bothNoBudget.bigResultStubbed && bothNoBudget.readSecondStubbed && !bothNoBudget.budgetStubbed],
			["both-on（预算开）三种短桩都出现", bothBudget.bigResultStubbed && bothBudget.readSecondStubbed && bothBudget.budgetStubbed],
			["both-on 预算开的 total 低于预算关", bothBudget.totalTokens < bothNoBudget.totalTokens],
		] as const;
		let allOk = true;
		for (const [label, ok] of checks) {
			if (!ok) allOk = false;
			console.log(`[${ok ? "PASS" : "FAIL"}] ${label}`);
		}
		const totalDrop = ((off.totalTokens - bothNoBudget.totalTokens) / off.totalTokens) * 100;
		const msgDrop = ((off.messagesTokens - bothNoBudget.messagesTokens) / off.messagesTokens) * 100;
		console.log(
			`结论（spill+read，预算关）：比 off/off/off total 估算 token ${off.totalTokens} → ${bothNoBudget.totalTokens}（-${totalDrop.toFixed(1)}%）；` +
				`messages 可变部分 ${off.messagesTokens} → ${bothNoBudget.messagesTokens}（-${msgDrop.toFixed(1)}%）`,
		);
		const budgetTotalDrop =
			((bothNoBudget.totalTokens - bothBudget.totalTokens) / bothNoBudget.totalTokens) * 100;
		const budgetMsgDrop =
			((bothNoBudget.messagesTokens - bothBudget.messagesTokens) / bothNoBudget.messagesTokens) * 100;
		console.log(
			`结论（spill+read 开）：token 预算关 → 开 total 估算 token ${bothNoBudget.totalTokens} → ${bothBudget.totalTokens}（-${budgetTotalDrop.toFixed(1)}%）；` +
				`messages ${bothNoBudget.messagesTokens} → ${bothBudget.messagesTokens}（-${budgetMsgDrop.toFixed(1)}%）；` +
				`末次 cjk 结果 ${bothNoBudget.budgetResultCharsInLastRequest} → ${bothBudget.budgetResultCharsInLastRequest} 字符`,
		);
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
		for (const key of Object.keys(process.env)) {
			if (!(key in originalEnv)) delete process.env[key];
		}
		Object.assign(process.env, originalEnv);
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
		} catch {
			/* Windows 句柄延迟释放 */
		}
	}
	process.exit(exitCode);
}

main().catch((error) => {
	console.error("[tool-token-ab] 失败：", error);
	process.exit(1);
});
