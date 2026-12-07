/**
 * 提问超时探针（2026-12-02）：真起服务 + 真 SSE + faux 模型。
 *
 * 验三件：
 *   1. `AGENT_ASK_USER_TIMEOUT_S=2` 时，ask_user 的 pending 会在到点后消失；
 *   2. 会话里出现「提问超时」的可见说明（不是整条隐藏），模型被续跑；
 *   3. 超时后再答复那条问题 → 409 明确说明，不静默 200。
 *
 * faux 被 LLM_FAUX_TOOL 钉成只会调 ask_user；续跑轮会再问一次（假模型不会收尾），
 * 所以本探针只看第一张卡的结局，断言完立刻杀服务。
 *
 *   pnpm --filter @lifediary/server ask-user-timeout
 */
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { probeTempDir } from "../probe-temp.ts";

const PORT = Number(process.env.PROBE_PORT ?? 8101);
const BASE = `http://127.0.0.1:${PORT}`;
const PROBE_TMP = probeTempDir("ask-user-timeout");
const DB = join(PROBE_TMP, "probe-ask-timeout.sqlite");
const APPROVALS = join(PROBE_TMP, "probe-ask-timeout-approvals.json");
const FLAGS = join(PROBE_TMP, "probe-ask-timeout-flags.json");
const POLICY = join(PROBE_TMP, "probe-ask-timeout-policy.json");
const CHAT_META = join(PROBE_TMP, "probe-ask-timeout-chat-meta.json");

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) {
		console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	} else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

interface SseEvent {
	type?: string;
	[key: string]: unknown;
}

function baseEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return {
		...process.env,
		PORT: String(PORT),
		LLM_PROVIDER: "faux",
		LLM_API_KEY: "",
		AGENT_TOKEN: "",
		AGENT_DB_PATH: DB,
		LIFEDIARY_DB_PATH: join(PROBE_TMP, "lifediary.sqlite"),
		MEMORY_ENABLED: "false",
		AGENT_APPROVALS_PATH: APPROVALS,
		AGENT_FLAGS_PATH: FLAGS,
		AGENT_POLICY_PATH: POLICY,
		AGENT_CHAT_META_PATH: CHAT_META,
		CHANCELLOR_ENABLED: "false",
		COMPANIONS_ENABLED: "false",
		PROJECTS_DB_PATH: join(PROBE_TMP, "probe-ask-timeout-projects.sqlite"),
		AGENT_SKILLS_DIR: join(PROBE_TMP, "probe-ask-timeout-skills"),
		AGENT_ASK_USER_TIMEOUT_S: "2",
		AGENT_APPROVAL_TIMEOUT_S: "60",
		AGENT_MAX_TURNS: "2",
		LLM_FAUX_TOOL: "ask_user",
		LLM_FAUX_ARGS: JSON.stringify({
			question: "探针：走哪条路？",
			options: ["甲", "乙"],
			recommended: 0,
		}),
		NODE_OPTIONS: "",
		...extra,
	};
}

let server: ChildProcess | null = null;
function killServer(): void {
	server?.kill();
	server = null;
}

function startServer(extraEnv: NodeJS.ProcessEnv = {}): ChildProcess {
	const child = spawn(process.execPath, ["../../node_modules/tsx/dist/cli.mjs", "src/index.ts"], {
		cwd: import.meta.dirname ? `${import.meta.dirname}/../../..` : ".",
		env: baseEnv(extraEnv),
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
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
	throw new Error("服务没起来");
}

class ChatStream {
	readonly events: SseEvent[] = [];
	conversationId?: string;
	private cursor = 0;
	private finished = false;
	private readonly waiters = new Set<() => void>();
	private readonly controller = new AbortController();
	readonly finishedPromise: Promise<void>;

	constructor(text: string) {
		this.finishedPromise = this.pump(text);
	}

	async next<T extends SseEvent>(
		predicate: (event: SseEvent) => boolean,
		timeoutMs = 15_000,
	): Promise<T | null> {
		const deadline = Date.now() + timeoutMs;
		while (true) {
			while (this.cursor < this.events.length) {
				const event = this.events[this.cursor];
				this.cursor += 1;
				if (event && predicate(event)) return event as T;
			}
			const left = deadline - Date.now();
			if (left <= 0 || this.finished) return null;
			await Promise.race([this.changed(), sleep(left)]);
		}
	}

	async ended(timeoutMs = 20_000): Promise<boolean> {
		return Promise.race([this.finishedPromise.then(() => true), sleep(timeoutMs).then(() => false)]);
	}

	abort(): void {
		this.controller.abort();
	}

	private changed(): Promise<void> {
		return new Promise((resolve) => this.waiters.add(resolve));
	}

	private push(event: SseEvent): void {
		if (event.type === "start" && typeof event.conversationId === "string") {
			this.conversationId = event.conversationId;
		}
		this.events.push(event);
		for (const wake of this.waiters) wake();
		this.waiters.clear();
	}

	private async pump(text: string): Promise<void> {
		try {
			const response = await fetch(`${BASE}/api/v1/agent/chat`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ messages: [{ role: "user", content: text }] }),
				signal: this.controller.signal,
			});
			if (!response.ok || !response.body) return;
			const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
			let buffer = "";
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				buffer += value;
				let index = buffer.indexOf("\n\n");
				while (index >= 0) {
					const raw = buffer.slice(0, index).trim();
					buffer = buffer.slice(index + 2);
					index = buffer.indexOf("\n\n");
					if (!raw.startsWith("data:")) continue;
					try {
						const parsed = JSON.parse(raw.slice(5).trim()) as SseEvent;
						if (parsed.type === "done") this.finished = true;
						this.push(parsed);
					} catch {
						/* 半帧 / 注释行忽略 */
					}
				}
			}
		} catch {
			/* abort / 连接断了都按结束处理 */
		} finally {
			this.finished = true;
			for (const wake of this.waiters) wake();
			this.waiters.clear();
		}
	}
}

interface PendingRow {
	callId: string;
	tool: string;
	kind?: string;
	deadlineAt: string;
}

async function pending(): Promise<PendingRow[]> {
	const response = await fetch(`${BASE}/api/v1/agent/approvals`);
	if (!response.ok) return [];
	const data = (await response.json()) as { approvals?: PendingRow[] };
	return Array.isArray(data.approvals) ? data.approvals : [];
}

async function messages(conversationId: string): Promise<{ role: string; text: string }[]> {
	const response = await fetch(
		`${BASE}/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?page=1&limit=50`,
	);
	if (!response.ok) return [];
	const data = (await response.json()) as { messages?: { role: string; text: string }[] };
	return Array.isArray(data.messages) ? data.messages : [];
}

async function main(): Promise<void> {
	for (const file of [DB, APPROVALS, FLAGS, POLICY, CHAT_META]) rmSync(file, { force: true });
	server = startServer();
	await waitForReady();

	console.log("\n· 1. 触发一次 ask_user");
	const chat = new ChatStream("探针：问我一个问题");
	const approval = await chat.next<SseEvent & { callId: string }>(
		(event) => event.type === "approval" && typeof event.callId === "string",
	);
	check(Boolean(approval?.callId), "收到提问卡（approval 事件）", approval?.callId ?? "没有");
	check(Boolean(chat.conversationId), "拿到会话 id", chat.conversationId ?? "没有");
	await chat.ended(8_000);

	const firstCallId = approval?.callId ?? "";
	check(
		(await pending()).some((row) => row.callId === firstCallId && row.kind === "ask_user"),
		"提问在 pending 里",
	);

	console.log("\n· 2. 等待超时（2 秒 + 扫描 5 秒 ≈ 最多 7 秒）");
	await sleep(8_000);
	const left = await pending();
	check(!left.some((row) => row.callId === firstCallId), "到点后这张提问不再挂 pending", JSON.stringify(left));

	// 续跑轮（faux 还会再问一次，不管它）落盘后再读
	await sleep(2_500);
	const conversationId = chat.conversationId ?? "";
	const list = await messages(conversationId);
	const timeoutNote = list.find((message) => message.text.includes("提问超时"));
	check(Boolean(timeoutNote), "会话里能看到「提问超时」说明", timeoutNote?.text ?? "没有");
	if (timeoutNote) {
		check(timeoutNote.role === "assistant", "超时说明不伪装成主人发言", timeoutNote.role);
		check(timeoutNote.text.includes("2 秒"), "说明里带实际等待秒数", timeoutNote.text);
	}
	check(
		list.some((message) => message.role === "assistant" && !message.text.includes("提问超时")),
		"模型被续跑并产出回复",
	);

	console.log("\n· 3. 超时后再答复 → 409");
	const late = await fetch(
		`${BASE}/api/v1/agent/approvals/${encodeURIComponent(firstCallId)}/answer`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ answer: "甲" }),
		},
	);
	const lateBody = (await late.json().catch(() => ({}))) as { error?: string; message?: string };
	check(late.status === 409, "过期答复返回 409", String(late.status));
	check(lateBody.error === "ask_user_expired", "错误码 ask_user_expired", JSON.stringify(lateBody));
	check(Boolean(lateBody.message?.includes("已超时")), "带中文说明", lateBody.message ?? "");

	chat.abort();
	killServer();
}

try {
	await main();
} catch (error) {
	failures += 1;
	console.error(`\n✗ 探针异常: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
	killServer();
	console.log(failures === 0 ? "\n✓ 提问超时探针全部通过" : `\n✗ 有 ${failures} 项没通过`);
	process.exitCode = failures === 0 ? 0 : 1;
}
