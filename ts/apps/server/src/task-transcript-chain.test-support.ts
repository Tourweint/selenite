/**
 * 任务会话正确链路端到端测试的公共夹具（2026-12-16）。
 *
 * 只给 `task-transcript-chain*.test.ts` 用：起一个本地 OpenAI 兼容的「脚本模型」
 * HTTP 服务，按对话里的场景标记返回预定的工具调用 / 正文（真实 HTTP，不上游、
 * 不碰真实 `.data`）。池子进程 / 主 Harness / host 旧库都通过真实模型适配层请求它。
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, statSync } from "node:fs";

export interface ScriptContext {
	marker: string;
	taskDir: string;
	rawText: string;
	requestIndex: number;
}

export interface ScriptedTool {
	name: string;
	args: Record<string, unknown>;
}

export interface ScriptedReply {
	text?: string;
	tool?: ScriptedTool;
}

export type ScriptedStep = (context: ScriptContext) => ScriptedReply;

export interface RecordedModelRequest {
	marker: string | null;
	taskDir: string | null;
	model: string | null;
	rawText: string;
}

function collectTexts(value: unknown, out: string[]): void {
	if (typeof value === "string") {
		out.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectTexts(item, out);
		return;
	}
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		if (typeof record.text === "string") out.push(record.text);
		if (record.content !== undefined) collectTexts(record.content, out);
		if (Array.isArray(record.messages)) {
			for (const message of record.messages) collectTexts(message, out);
		}
	}
}

function sseChunk(payload: Record<string, unknown>): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-task-chain",
		object: "chat.completion.chunk",
		created: 0,
		model: "test",
		...payload,
	})}\n\n`;
}

const USAGE = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

export interface ScriptedModelServer {
	baseUrl: string;
	requests: RecordedModelRequest[];
	close(): Promise<void>;
}

/**
 * 本地脚本模型：`scripts` 的键是测试要求句里的 ASCII 标记（如 `HOST-MAIN-E2E`），
 * 值是按该标记逐次请求消费的步骤序列（超出后重复最后一步）。
 *
 * `taskDir` 从系统提示词的「任务目录：<绝对路径>」行抽，供 `write REPORT.md` 用。
 * 不带任何标记的请求（例如总管代答轮）回一句固定正文。
 */
export async function startScriptedModelServer(
	scripts: Record<string, ScriptedStep[]>,
): Promise<ScriptedModelServer> {
	const requests: RecordedModelRequest[] = [];
	const counters = new Map<string, number>();
	let globalIndex = 0;

	const handler = async (
		req: import("node:http").IncomingMessage,
		res: import("node:http").ServerResponse,
	): Promise<void> => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		const rawText = Buffer.concat(chunks).toString("utf8");
		let body: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(rawText) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				body = parsed as Record<string, unknown>;
			}
		} catch {
			body = {};
		}
		const texts: string[] = [];
		collectTexts(body.messages, texts);
		const joined = texts.join("\n");
		const marker =
			Object.keys(scripts).find((key) => joined.includes(key) || rawText.includes(key)) ?? null;
		const taskDirMatch = joined.match(/任务目录[：:]\s*([^\r\n]+)/u);
		const taskDir = taskDirMatch ? taskDirMatch[1]!.trim() : "";
		requests.push({
			marker,
			taskDir: taskDir || null,
			model: typeof body.model === "string" ? body.model : null,
			rawText,
		});
		globalIndex += 1;

		let reply: ScriptedReply = { text: "（脚本模型）收到" };
		// 任务标题（2026-12-17 `auxiliaryModel("title")`）也打这台脚本模型，且请求正文里
		// 带需求原文 → 会被上面的 marker 命中、白吃一步脚本（把 write_plan 顶掉）。
		// 标题不是本夹具要验的东西：直接回一句短标题，不推脚本游标。
		const isTitleRequest = texts.some((text) => text.includes("任务标题生成器"));
		if (isTitleRequest) {
			reply = { text: "端到端任务" };
		} else if (marker) {
			const script = scripts[marker]!;
			const index = counters.get(marker) ?? 0;
			counters.set(marker, index + 1);
			const step = script[Math.min(index, script.length - 1)]!;
			reply = step({
				marker,
				taskDir,
				rawText,
				requestIndex: globalIndex,
			});
		}

		const toolCallId = `call_${marker ?? "generic"}_${globalIndex}`;
		const toolArgs = reply.tool ? JSON.stringify(reply.tool.args) : "";
		const stream = body.stream !== false;

		if (!stream) {
			const message = reply.tool
				? {
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: toolCallId,
								type: "function",
								function: { name: reply.tool.name, arguments: toolArgs },
							},
						],
					}
				: { role: "assistant", content: reply.text ?? "" };
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					id: "chatcmpl-task-chain",
					object: "chat.completion",
					created: 0,
					model: "test",
					choices: [
						{
							index: 0,
							message,
							finish_reason: reply.tool ? "tool_calls" : "stop",
						},
					],
					usage: USAGE,
				}),
			);
			return;
		}

		let payload: string;
		if (reply.tool) {
			payload = [
				sseChunk({
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								content: null,
								tool_calls: [
									{
										index: 0,
										id: toolCallId,
										type: "function",
										function: { name: reply.tool.name, arguments: toolArgs },
									},
								],
							},
							finish_reason: null,
						},
					],
				}),
				sseChunk({
					choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
					usage: USAGE,
				}),
				"data: [DONE]\n\n",
			].join("");
		} else {
			payload = [
				sseChunk({
					choices: [
						{
							index: 0,
							delta: { role: "assistant", content: reply.text ?? "" },
							finish_reason: null,
						},
					],
				}),
				sseChunk({
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: USAGE,
				}),
				"data: [DONE]\n\n",
			].join("");
		}
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
		});
		res.end(payload);
	};

	const server: Server = createServer((req, res) => {
		void handler(req, res).catch((error: unknown) => {
			res.writeHead(500, { "content-type": "text/plain" });
			res.end(error instanceof Error ? error.message : String(error));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		requests,
		async close() {
			server.closeAllConnections?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

export const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor<T>(
	label: string,
	probe: () => Promise<T | null | undefined> | T | null | undefined,
	timeoutMs = 20_000,
	intervalMs = 50,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const value = await probe();
			if (value !== null && value !== undefined) return value;
		} catch (error) {
			lastError = error;
		}
		await sleep(intervalMs);
	}
	throw new Error(
		`${label} 超时（${timeoutMs}ms）${lastError ? `；最后错误：${String(lastError)}` : ""}`,
	);
}

export function hashFile(file: string): string | null {
	if (!existsSync(file)) return null;
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function mtimeOf(file: string): number | null {
	if (!existsSync(file)) return null;
	return statSync(file).mtimeMs;
}
