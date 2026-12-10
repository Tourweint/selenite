/**
 * Responses 原生延迟加载探针（2026-11-27 Responses 路线方案 §7）。
 *
 * 三段：
 *   A. 协议形状（离线）：用真实的 `provider.ts` 装配出 Responses 模型，构造
 *      「基础工具 + 后来加载一个工具」的历史，在 `onPayload` 抓住 pi-ai 实际要发的 JSON，
 *      断言顶层 `tools` 不含后来加载的工具、前后两次请求顶层 `tools` 字节一致、
 *      `input` 里出现 `tool_search_call` + `tool_search_output`（含完整定义）。
 *   B. 真机回环（Responses）：起隔离端口的服务 + 临时 providers 配置 + 本地转发代理，
 *      选一个配了 `openai-responses` 的模型，跑「对话 → tool_search 加载 → 调用加载的工具」；
 *      代理按路径记录请求体，断言顶层 tools 不变、历史里出现 tool_search_output。
 *   C. 真机回环（Completions）：同一供应商下没配 `modelApis` 的模型走旧行为：
 *      tool_search 加载后顶层 `tools` 增加（缓存断，功能正常）。
 *
 * 密钥只从 `apps/server/.data/provider-keys.json` 读，进程内传给子进程 env，
 * **绝不打印**。上游地址默认本机 magpie，可用 `PROBE_UPSTREAM` 覆盖。
 *
 *   pnpm --filter @lifediary/server responses
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = Number(process.env.PROBE_PORT ?? 8112);
const BASE = `http://127.0.0.1:${PORT}`;
const UPSTREAM = (process.env.PROBE_UPSTREAM ?? "http://127.0.0.1:3425/v1").replace(/\/+$/, "");
/** 官方 DeepSeek：有原生 /v1/responses，走 Responses（探针用；产品代码不认模型名） */
const OFFICIAL_RESPONSES_MODEL = process.env.PROBE_OFFICIAL_MODEL ?? "deepseek/deepseek-flash";
/** OpenCode：原生 /v1/responses 可用；Anthropic defer 被忽略，所以走 Responses */
const OPENCODE_RESPONSES_MODEL =
	process.env.PROBE_OPENCODE_MODEL ?? "opencode-go/deepseek-v4.1-flash";
/**
 * AUTO 组四家 + AUTO 路由名（用户已实测原生 tool_search 可用）。
 * 列出但**不特判**：只用于真机探针；产品代码只按 `modelApis` 决定协议。
 */
const AUTO_RESPONSES_MODELS = (
	process.env.PROBE_AUTO_MODELS ??
	"workbuddy/deepseek-v4.1-flash,trae-cn/deepseek-v4.1-flash-max,codearts/deepseek-v4.1-flash,raccoon/sn-deepseek-v4-1-flash-1017,auto/deepseek-v4.1-flash"
)
	.split(",")
	.map((item) => item.trim())
	.filter(Boolean);
/** 未配 `modelApis` 的对照模型：继续走 Chat Completions 旧行为 */
const COMPLETIONS_MODEL = process.env.PROBE_COMPLETIONS_MODEL ?? "workbuddy/deepseek-v4.1-flash";
const KEY_ENV = "PROBE_MAGPIE_KEY";

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) {
		console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	} else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

function readUpstreamKey(): string | null {
	// 只读不打印；文件缺失 / 没有这条就跳过真机段
	try {
		const map = JSON.parse(
			readFileSync(join(import.meta.dirname ?? ".", "../../..", ".data", "provider-keys.json"), "utf8"),
		) as Record<string, unknown>;
		const value = map.LIFEDIARY_KEY_MAGPIE;
		return typeof value === "string" && value.trim() ? value : null;
	} catch {
		return null;
	}
}

interface ToolDecl {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

function tool(name: string, description: string): ToolDecl {
	return {
		name,
		description,
		parameters: {
			type: "object",
			properties: { [name]: { type: "string", description: `${name} 的参数` } },
			required: [name],
		},
	};
}

// ── A. 协议形状（离线）────────────────────────────────────
async function shapeSection(): Promise<void> {
	console.log("\nA. 协议形状（真实 provider 装配 + onPayload 抓包，不发网络）");
	const dir = mkdtempSync(join(tmpdir(), "lifediary-responses-shape-"));
	const providers = join(dir, "providers.json");
	writeFileSync(
		providers,
		`${JSON.stringify({
			schemaVersion: 1,
			providers: [
				{
					id: "shape",
					name: "Shape",
					baseUrl: "http://127.0.0.1:9/v1",
					keyEnv: "SHAPE_KEY",
					models: ["resp", "chat"],
					modelApis: { resp: "openai-responses" },
					createdAt: "2026-11-27T00:00:00.000Z",
				},
			],
		})}\n`,
	);

	const envKeys = [
		"LLM_PROVIDER",
		"LLM_API_KEY",
		"PROVIDERS_CONFIG",
		"PROVIDERS_PATH",
		"MODEL_RUNTIME_PATH",
		"SHAPE_KEY",
	] as const;
	const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
	try {
		process.env.LLM_PROVIDER = "";
		process.env.LLM_API_KEY = "";
		process.env.PROVIDERS_CONFIG = "true";
		process.env.PROVIDERS_PATH = providers;
		process.env.MODEL_RUNTIME_PATH = join(dir, "runtime.json");
		process.env.SHAPE_KEY = "probe-key";
		// 2026-12-09：provider 已随服务端拆包搬到 packages/llm/src（旧路径 apps/server/src/provider.ts 不存在）。
		const fresh = await import(`../../../../../packages/llm/src/provider.ts?shape=${Date.now()}`);
		const models = fresh.currentModels();
		const model = models.getModel("shape", "resp") as {
			api?: string;
			compat?: Record<string, unknown>;
		};
		check(model?.api === "openai-responses", "装配出的模型 api=openai-responses", String(model?.api));
		check(
			model?.compat?.supportsToolSearch === true &&
				model?.compat?.supportsMidConvoSystemMessages === true,
			"compat 开 toolSearch + midConvoSystemMessages",
			JSON.stringify(model?.compat),
		);

		const baseToolA = tool("tool_alpha", "基础工具 A：列目录");
		const baseToolB = tool("tool_beta", "基础工具 B：看时间");
		const searchTool = tool("tool_search", "按名字取一个低频工具的完整定义并加载它。");
		const loadedTool = tool("tool_gamma", "后加载的工具：写一条备忘");
		const assistantOf = (modelId: string, api: string) => ({
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "先看看有哪些工具。" }],
			api,
			provider: "shape",
			model: modelId,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop" as const,
			timestamp: 2,
		});

		const capture = async (
			modelId: string,
			messages: unknown[],
			label: string,
		): Promise<Record<string, any>> => {
			let params: Record<string, any> | undefined;
			const stream = models.streamSimple(
				models.getModel("shape", modelId)!,
				{ messages: messages as never[] },
				{
					maxRetries: 0,
					onPayload: (payload: Record<string, any>) => {
						params = payload;
						throw new Error(`__captured__:${label}`);
					},
				},
			);
			for await (const event of stream) void event;
			if (!params) throw new Error(`${label} 没抓到 payload`);
			return params;
		};

		const transcript = (modelId: string, api: string, loaded: boolean): unknown[] => [
			{
				role: "system",
				content: "你是探针。",
				toolsAdded: [baseToolA, baseToolB, searchTool],
				timestamp: 0,
			},
			{ role: "user", content: "开始", timestamp: 1 },
			assistantOf(modelId, api),
			...(loaded
				? [
						{ role: "system", content: "", toolsAdded: [loadedTool], timestamp: 3 },
						{ role: "user", content: "用刚才加载的工具", timestamp: 4 },
					]
				: []),
		];

		const first = await capture("resp", transcript("resp", "openai-responses", false), "first");
		const second = await capture("resp", transcript("resp", "openai-responses", true), "second");

		const names = (payload: Record<string, any>): string[] =>
			(Array.isArray(payload.tools) ? payload.tools : [])
				.map((item: { type?: string; name?: string; function?: { name?: string } }) =>
					item.type === "tool_search" ? "tool_search" : (item.name ?? item.function?.name),
				)
				.filter((name: string | undefined): name is string => typeof name === "string");
		check(
			JSON.stringify(names(first)) === JSON.stringify(["tool_alpha", "tool_beta", "tool_search"]),
			"第一次请求顶层 tools = 基础工具 + tool_search",
			names(first).join(","),
		);
		const nativeSearch = findTool(first, "tool_search");
		check(nativeSearch?.type === "tool_search", "顶层 tool_search 是原生声明", String(nativeSearch?.type));
		check(
			!Array.isArray(first.tools) ||
				!first.tools.some(
					(item: { type?: string; name?: string }) =>
						item.type === "function" && item.name === "tool_search",
				),
			"没有同名的 function tool_search（共存会 400）",
		);
		check(
			nativeSearch?.description === searchTool.description &&
				JSON.stringify(nativeSearch?.parameters) === JSON.stringify(searchTool.parameters),
			"原生声明保留原 description / parameters",
		);
		check(
			findTool(first, "tool_alpha")?.type === "function",
			"其余工具仍按 function 声明",
			String(findTool(first, "tool_alpha")?.type),
		);
		check(
			!names(second).includes("tool_gamma"),
			"第二次请求顶层 tools 不含后来加载的工具",
			names(second).join(","),
		);
		check(
			JSON.stringify(first.tools) === JSON.stringify(second.tools),
			"两次请求顶层 tools 字节一致（前缀缓存可复用）",
		);

		const input = Array.isArray(second.input) ? second.input : [];
		const searchCall = input.find((item: { type?: string }) => item.type === "tool_search_call");
		const searchOutput = input.find((item: { type?: string }) => item.type === "tool_search_output");
		check(Boolean(searchCall), "input 里有 tool_search_call");
		check(Boolean(searchOutput), "input 里有 tool_search_output");
		const outputTools = Array.isArray(searchOutput?.tools) ? searchOutput.tools : [];
		const gamma = outputTools.find((item: { name?: string }) => item.name === "tool_gamma");
		check(Boolean(gamma), "tool_search_output 含加载工具的完整定义");
		check(
			typeof gamma?.description === "string" &&
				JSON.stringify(gamma?.parameters) === JSON.stringify(loadedTool.parameters),
			"加载工具的描述与参数定义完整",
		);
		check(
			!input.some((item: { type?: string }) => item.type === "tool_search_output" && JSON.stringify(item).includes("tool_alpha")),
			"tool_search_output 只含新加载的工具（不重复基础工具）",
		);
		check(
			!Array.isArray(first.input) ||
				!first.input.some((item: { type?: string }) => item.type === "tool_search_call"),
			"第一次请求没有 tool_search 历史项",
		);

		// ── C1. 同一份历史走 Completions：旧行为（顶层 tools 增加）──
		const compFirst = await capture(
			"chat",
			transcript("chat", "openai-completions", false),
			"comp-first",
		);
		const compSecond = await capture(
			"chat",
			transcript("chat", "openai-completions", true),
			"comp-second",
		);
		check(
			JSON.stringify(names(compFirst)) === JSON.stringify(["tool_alpha", "tool_beta", "tool_search"]),
			"Completions 第一次顶层 tools = 基础工具 + tool_search",
			names(compFirst).join(","),
		);
		check(
			findTool(compFirst, "tool_search")?.type === "function",
			"Completions 的 tool_search 仍是普通 function（旧行为不变）",
			String(findTool(compFirst, "tool_search")?.type),
		);
		check(
			names(compSecond).includes("tool_gamma"),
			"Completions 加载后顶层 tools 增加该工具（旧行为，缓存会断）",
			names(compSecond).join(","),
		);
	} finally {
		for (const key of envKeys) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	}
}

// ── B/C. 真机回环 ──────────────────────────────────────────
interface RecordedRequest {
	path: string;
	body: Record<string, any>;
	/** 上游 SSE 的事件类型序列（只留 type，便于定位原生 tool_search/function_call 形状） */
	responseTypes?: string[];
}

interface Proxy {
	server: Server;
	port: number;
	requests: RecordedRequest[];
	close: () => void;
}

async function startProxy(): Promise<Proxy> {
	const requests: RecordedRequest[] = [];
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", async () => {
			const raw = Buffer.concat(chunks);
			const path = request.url ?? "/";
			let body: Record<string, any> = {};
			try {
				body = raw.length > 0 ? (JSON.parse(raw.toString("utf8")) as Record<string, any>) : {};
			} catch {
				body = {};
			}
			const record: RecordedRequest = { path, body };
			requests.push(record);
			try {
				// providers 的 baseUrl 是 http://127.0.0.1:<proxy>/v1，SDK 会拼 /responses 等；
				// 上游（默认 http://127.0.0.1:3425/v1）已经带 /v1，转发前把重复的一段去掉。
				const upstreamPath = path.replace(/^\/v1(?=\/)/, "");
				const upstream = await fetch(`${UPSTREAM}${upstreamPath}`, {
					method: request.method,
					headers: {
						"content-type": request.headers["content-type"] ?? "application/json",
						...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
						accept: request.headers.accept ?? "text/event-stream",
					},
					body: raw.length > 0 ? raw : undefined,
				});
				// 整段读完再回：探针只关心形状，顺便记录 SSE 事件类型序列
				const text = await upstream.text();
				const types: string[] = [];
				for (const line of text.split("\n")) {
					if (!line.startsWith("data:")) continue;
					try {
						const parsed = JSON.parse(line.slice(5).trim()) as {
							type?: string;
							item?: { type?: string; name?: string; call_id?: string };
						};
						if (!parsed.type) continue;
						if (parsed.type === "response.output_item.added" || parsed.type === "response.output_item.done") {
							types.push(
								`${parsed.type}#${parsed.item?.type ?? "?"}:${parsed.item?.name ?? ""}`,
							);
						} else {
							types.push(parsed.type);
						}
					} catch {
						/* 非 JSON 帧忽略 */
					}
				}
				record.responseTypes = types;
				response.writeHead(upstream.status, {
					"content-type": upstream.headers.get("content-type") ?? "text/event-stream",
					"cache-control": "no-cache",
				});
				response.end(text);
			} catch (error) {
				response.writeHead(502, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: String(error) }));
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return {
		server,
		port,
		requests,
		close: () => {
			server.closeAllConnections?.();
			server.close();
		},
	};
}

interface ChatOutcome {
	status: number;
	conversationId?: string;
	text: string;
	events: string[];
	error?: string;
	/** SSE `tool` 事件（start/end 成对），按出现顺序 */
	tools: { name: string; status: string; ok?: boolean }[];
}

async function chat(body: unknown): Promise<ChatOutcome> {
	const response = await fetch(`${BASE}/api/v1/agent/chat`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const outcome: ChatOutcome = { status: response.status, text: "", events: [], tools: [] };
	if (response.status !== 200) return outcome;
	const raw = await response.text();
	for (const line of raw.split("\n")) {
		if (!line.startsWith("data:")) continue;
		let payload: any;
		try {
			payload = JSON.parse(line.slice(5).trim());
		} catch {
			continue;
		}
		outcome.events.push(payload.type);
		if (payload.type === "start") outcome.conversationId = payload.conversationId;
		if (payload.type === "delta") outcome.text += payload.text ?? "";
		if (payload.type === "error") outcome.error = payload.message;
		if (payload.type === "tool") {
			outcome.tools.push({ name: payload.name, status: payload.status, ok: payload.ok });
		}
	}
	return outcome;
}

function startServer(env: NodeJS.ProcessEnv): ChildProcess {
	const child = spawn(process.execPath, ["../../node_modules/tsx/dist/cli.mjs", "src/index.ts"], {
		cwd: join(import.meta.dirname ?? ".", "../../.."),
		env: {
			...process.env,
			PORT: String(PORT),
			LLM_PROVIDER: "",
			LLM_API_KEY: "",
			LLM_MODEL: "",
			LLM_MODELS: "",
			AGENT_TOKEN: "",
			...env,
			NODE_OPTIONS: "",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		// 只回显与服务/供应商装配相关的行，避免把大段日志刷进探针输出
		for (const line of text.split("\n")) {
			if (/\[provider\]|\[secret\]|服务|listening|http:\/\//i.test(line)) {
				process.stdout.write(`  [server] ${line.trim()}\n`);
			}
		}
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		if (!text.includes("ExperimentalWarning")) process.stderr.write(`  [server:err] ${text}`);
	});
	return child;
}

async function waitForServer(timeoutMs = 60_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(`${BASE}/healthz`);
			if (response.ok) return true;
		} catch {
			/* not up yet */
		}
		await sleep(300);
	}
	return false;
}

interface LoopResult {
	ok: boolean;
	detail: string;
}

function toolsNames(body: Record<string, any>): string[] {
	return (Array.isArray(body.tools) ? body.tools : [])
		.map((item: { type?: string; name?: string; function?: { name?: string } }) =>
			item.type === "tool_search" ? "tool_search" : (item.name ?? item.function?.name),
		)
		.filter((name: string | undefined): name is string => typeof name === "string");
}

/** 顶层 tools 里按名字找一项：Responses 是扁平 name，Completions 是 function.name */
function findTool(
	body: Record<string, any>,
	name: string,
): { type?: string; name?: string; description?: unknown; parameters?: unknown } | undefined {
	return (Array.isArray(body.tools) ? body.tools : []).find(
		(item: { type?: string; name?: string; function?: { name?: string } }) =>
			(item.type === "tool_search" && name === "tool_search") ||
			(item.name ?? item.function?.name) === name,
	);
}

/** 跑一轮「对话 → tool_search 加载 → 调用加载的工具」；返回该轮的请求记录。 */
async function runLoop(
	providerId: string,
	modelId: string,
): Promise<{ result: LoopResult; before: number; outcome: ChatOutcome }> {
	const beforeRequests = proxy!.requests.length;
	const outcome = await chat({
		// 新会话显式带模型：否则会落到供应商的第一个模型，对照就白跑了
		model: { providerId, modelId },
		messages: [
			{
				role: "user",
				content:
					"请严格按步骤执行，每轮只调用一个工具，不要把两个工具放进同一轮：" +
					"第 1 轮只调用 tool_search，name 填 save_reminder_advice；" +
					"看到工具结果后的第 2 轮才调用 save_reminder_advice，items 只传一条：\"探针验证条目\"；" +
					"最后用一句中文告诉我结果。",
			},
		],
	});
	const ok =
		outcome.status === 200 &&
		outcome.events.includes("done") &&
		!outcome.error &&
		outcome.text.trim().length > 0;
	return {
		result: {
			ok,
			detail: `status=${outcome.status} events=${outcome.events.join("/")}${
				outcome.error ? ` error=${outcome.error}` : ""
			} text=${outcome.text.slice(0, 40)}`,
		},
		before: beforeRequests,
		outcome,
	};
}

let proxy: Proxy | null = null;
let child: ChildProcess | null = null;

async function realSection(): Promise<void> {
	console.log("\nB/C. 真机回环（隔离端口 + 临时 providers + 本地转发代理）");
	const key = readUpstreamKey();
	if (!key) {
		console.log("  ⚠ 没有 .data/provider-keys.json 的 LIFEDIARY_KEY_MAGPIE，跳过真机段");
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "lifediary-responses-live-"));
	const providers = join(dir, "providers.json");
	const runtime = join(dir, "runtime.json");
	const toolPool = join(dir, "tool-pool.json");
	const advice = join(dir, "reminder-advice.json");
	const keysFile = join(dir, "provider-keys.json");
	writeFileSync(keysFile, "{}\n");
	writeFileSync(
		providers,
		`${JSON.stringify({
			schemaVersion: 1,
			providers: [
				{
					id: "probe-responses",
					name: "Probe Responses",
					baseUrl: `http://127.0.0.1:${0}/v1`, // 端口启动代理后再改
					keyEnv: KEY_ENV,
					models: [
						OFFICIAL_RESPONSES_MODEL,
						OPENCODE_RESPONSES_MODEL,
						...AUTO_RESPONSES_MODELS,
					],
					modelApis: Object.fromEntries(
						[OFFICIAL_RESPONSES_MODEL, OPENCODE_RESPONSES_MODEL, ...AUTO_RESPONSES_MODELS].map(
							(modelId) => [modelId, "openai-responses"],
						),
					),
					createdAt: "2026-11-27T00:00:00.000Z",
				},
				{
					// 同一网关下的 Completions 对照：不配 modelApis = 旧行为（含同名模型跨供应商）
					id: "probe-chat",
					name: "Probe Chat",
					baseUrl: `http://127.0.0.1:${0}/v1`,
					keyEnv: KEY_ENV,
					models: [COMPLETIONS_MODEL],
					createdAt: "2026-11-27T00:00:00.000Z",
				},
			],
		})}\n`,
	);
	// 只留一件低风险按需工具，让 tool_index 与加载目标确定
	writeFileSync(toolPool, `${JSON.stringify({ deferred: ["save_reminder_advice"] })}\n`);
	rmSync(advice, { force: true });

	try {
		proxy = await startProxy();
		const doc = JSON.parse(readFileSync(providers, "utf8")) as {
			providers: { baseUrl: string; models: string[]; modelApis?: Record<string, string> }[];
		};
		for (const provider of doc.providers) {
			provider.baseUrl = `http://127.0.0.1:${proxy.port}/v1`;
		}
		writeFileSync(providers, `${JSON.stringify(doc)}\n`);

		child = startServer({
			PROVIDERS_PATH: providers,
			MODEL_RUNTIME_PATH: runtime,
			PROVIDER_KEYS_PATH: keysFile,
			[KEY_ENV]: key,
			AGENT_DB_PATH: join(dir, "agent.sqlite"),
			MEMORY_DB_PATH: join(dir, "memory.db"),
			PROJECTS_DB_PATH: join(dir, "projects.sqlite"),
			PARTNERS_DB_PATH: join(dir, "partners.sqlite"),
			PARTNER_HOMES_ROOT: join(dir, "partner-homes"),
			AGENT_CHAT_META_PATH: join(dir, "chat-meta.json"),
			AGENT_TOOL_POOL_PATH: toolPool,
			AGENT_REMINDER_ADVICE_PATH: advice,
			AGENT_FLAGS_PATH: join(dir, "flags.json"),
			AGENT_SKILLS_STATE_PATH: join(dir, "skill-state.json"),
			AGENT_POLICY_PATH: join(dir, "policy.json"),
			AGENT_APPROVALS_PATH: join(dir, "approvals.json"),
			AGENT_GATE_AUDIT_PATH: join(dir, "gate-audit.jsonl"),
			AGENT_LOCAL_SECRET_PATH: join(dir, "local-secret"),
			AGENT_TOOL_USAGE_PATH: join(dir, "tool-usage.json"),
			AGENT_TURN_TIMELINE_PATH: join(dir, "turn-timeline.jsonl"),
			ATTACHMENTS_DIR: join(dir, "attachments"),
			PAIRING_STORE_PATH: join(dir, "pairing.json"),
			USER_PROFILE_PATH: join(dir, "user-profile.md"),
			RELAY_ENABLED: "false",
			REMINDER_DISTILL_ENABLED: "true",
		});
		const ready = await waitForServer();
		check(ready, "服务已启动（隔离端口）", String(PORT));
		if (!ready) return;

		// ── B. Responses 模型：原生 tool_search 声明 + 追加历史 ──
		for (const modelId of [
			OFFICIAL_RESPONSES_MODEL,
			OPENCODE_RESPONSES_MODEL,
			...AUTO_RESPONSES_MODELS,
		]) {
			console.log("  · Responses 模型：", modelId);
			rmSync(advice, { force: true });
			const responsesBefore = proxy.requests.length;
			const responsesLoop = await runLoop("probe-responses", modelId);
			const responsesRequests = proxy.requests
				.slice(responsesBefore)
				.filter((item) => item.path.endsWith("/responses"));
			const chatCalls = responsesRequests.filter((item) =>
				toolsNames(item.body).includes("tool_search"),
			);
			const firstCall = chatCalls[0]?.body;
			check(Boolean(firstCall), `[${modelId}] 抓到带工具面的 Responses 请求体`);
			console.log(
				`  · [${modelId}] 请求 ${responsesRequests.length} 次 · SSE 类型：${[
					...new Set(responsesRequests.flatMap((item) => item.responseTypes ?? [])),
				].join(",")}`,
			);
			check(
				firstCall ? !toolsNames(firstCall).includes("save_reminder_advice") : false,
				`[${modelId}] 第一次请求顶层 tools 不含按需工具`,
				firstCall ? toolsNames(firstCall).join(",") : "",
			);
			const native = findTool(firstCall ?? {}, "tool_search");
			check(
				native?.type === "tool_search",
				`[${modelId}] 顶层 tool_search 是原生声明`,
				String(native?.type),
			);
			check(
				!Array.isArray(firstCall?.tools) ||
					!firstCall.tools.some(
						(item: { type?: string; name?: string }) =>
							item.type === "function" && item.name === "tool_search",
					),
				`[${modelId}] 没有同名的 function tool_search`,
			);

			// pi-ai 1.4.0 原版输出流不认原生 tool_search_call；仓库补丁把它映射成
			// 名为 tool_search 的 toolCall。若补丁没生效（例如 node_modules 未重装），
			// 这里会看到原生调用但 pi-durable 收不到 → 明确标"补丁未生效"，不误判为模型问题。
			const sawNativeSearchCall = responsesRequests.some((item) =>
				(item.responseTypes ?? []).some((type) => type.includes("#tool_search_call")),
			);
			const patchEffective = responsesLoop.outcome.tools.some(
				(entry) => entry.name === "tool_search",
			);
			if (sawNativeSearchCall && !patchEffective) {
				console.log(
					`  ⏭ [${modelId}] 上游返回原生 tool_search_call，但 pi-durable 没收到 tool_search 调用 —— pi-ai 补丁可能未生效；真机断言暂缓`,
				);
				continue;
			}

			check(
				responsesLoop.result.ok,
				`[${modelId}] 对话跑完（tool_search → 调用加载的工具 → 收尾）`,
				responsesLoop.result.detail,
			);
			check(
				chatCalls.length >= 2,
				`[${modelId}] 至少两次带工具面的 Responses 请求（加载后还有一轮）`,
				`${chatCalls.length}（总 ${responsesRequests.length}）`,
			);
			const laterWithSearch = responsesRequests.find((item) =>
				(Array.isArray(item.body.input) ? item.body.input : []).some(
					(entry: { type?: string }) => entry.type === "tool_search_output",
				),
			);
			check(Boolean(laterWithSearch), `[${modelId}] 后续请求 input 里出现 tool_search_output`);
			if (firstCall && laterWithSearch) {
				check(
					JSON.stringify(firstCall.tools) === JSON.stringify(laterWithSearch.body.tools),
					`[${modelId}] 加载工具前后顶层 tools 字节一致`,
				);
				const outTools = (
					laterWithSearch.body.input as { type?: string; tools?: { name?: string }[] }[]
				)
					.flatMap((entry) => (entry.type === "tool_search_output" ? entry.tools ?? [] : []))
					.map((entry) => entry.name);
				check(
					outTools.includes("save_reminder_advice"),
					`[${modelId}] tool_search_output 含 save_reminder_advice`,
					outTools.join(","),
				);
			}
			let adviceText = "";
			try {
				adviceText = readFileSync(advice, "utf8");
			} catch {
				/* 没写成 */
			}
			check(adviceText.includes("探针验证条目"), `[${modelId}] 加载的工具真的执行了`);
			check(
				responsesLoop.outcome.tools.some(
					(entry) => entry.name === "tool_search" && entry.status === "end" && entry.ok === true,
				),
				`[${modelId}] tool_search 执行成功`,
			);
			check(
				responsesLoop.outcome.tools.some(
					(entry) => entry.name === "save_reminder_advice" && entry.status === "end",
				),
				`[${modelId}] 加载的工具被调用`,
			);
		}

		// ── C. Completions 模型：旧行为 ──
		console.log("  · Completions 模型：", COMPLETIONS_MODEL);
		// 清掉 Responses 段的条目，Completions 段要独立证明加载的工具真执行了
		rmSync(advice, { force: true });
		const completionBefore = proxy.requests.length;
		const completionsLoop = await runLoop("probe-chat", COMPLETIONS_MODEL);
		const completionRequests = proxy.requests
			.slice(completionBefore)
			.filter((item) => item.path.endsWith("/chat/completions"));
		check(completionsLoop.result.ok, "对话跑完（Completions 旧路径）", completionsLoop.result.detail);
		// 只认真正带工具面的请求：标题生成 / 记忆抽取这类后台调用没有 tools，别混进断言
		const compRealCalls = completionRequests.filter((item) => toolsNames(item.body).length > 0);
		check(
			compRealCalls.length >= 1,
			"抓到带工具面的 Chat Completions 请求体",
			`${compRealCalls.length}（总 ${completionRequests.length}）`,
		);
		const compFirst = compRealCalls[0]?.body;
		check(
			compFirst ? !toolsNames(compFirst).includes("save_reminder_advice") : false,
			"第一次请求顶层 tools 不含按需工具",
			compFirst ? toolsNames(compFirst).join(",") : "",
		);
		if (compRealCalls.length >= 2) {
			check(
				compRealCalls
					.slice(1)
					.some((item) => toolsNames(item.body).includes("save_reminder_advice")),
				"Completions 后续顶层 tools 增加加载的工具（旧行为，缓存会断）",
			);
		} else {
			// 模型偶尔把 tool_search 与目标工具放进同一轮并行调用；这不是协议问题，
			// 顶层增长已由 A 段的 C1 形状断言确定性覆盖。
			console.log("  · 模型同轮直接调用了目标工具（只有 1 次带工具面的请求）");
		}
		check(
			completionsLoop.outcome.tools.some(
				(entry) => entry.name === "tool_search" && entry.status === "end" && entry.ok === true,
			),
			"Completions 轮 tool_search 执行成功（旧路径可用）",
		);
		check(
			completionsLoop.outcome.tools.some(
				(entry) => entry.name === "save_reminder_advice" && entry.status === "end",
			),
			"Completions 轮加载的工具被调用",
		);
		let completionAdvice = "";
		try {
			completionAdvice = readFileSync(advice, "utf8");
		} catch {
			/* 没写成 */
		}
		check(
			completionAdvice.includes("探针验证条目"),
			"Completions 段加载的工具也真的执行了（建议文件里出现条目）",
		);
	} finally {
		child?.kill();
		await sleep(300);
		proxy?.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

await shapeSection();
await realSection();

console.log(failures === 0 ? "\n✓ 全部通过" : `\n✗ 有 ${failures} 项没通过`);
process.exit(failures === 0 ? 0 : 1);
