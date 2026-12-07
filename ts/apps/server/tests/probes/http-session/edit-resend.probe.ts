/**
 * 编辑重发端到端探针（2026-12-02：会话内截断）。
 *
 * 真起一个隔离服务（faux 模型 + 独立库），跑两轮后编辑最后一条用户消息，验证：
 *  - 返回 202 {ok:true}，不再下发新 conversationId；
 *  - 仍是同一个会话（会话列表不增加）；
 *  - 被编辑的那条旧文本、以及它后面的旧回答都不再出现在回读里；
 *  - 编辑后的文本与新回答接上，旧回答的 messageId 消失、更早的回答还在。
 * 再验证编辑会话第一条：整个 active range 从空上下文重开。
 *
 *   npx tsx scripts/edit-resend-probe.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { probeTempDir } from "../probe-temp.ts";

const PORT = Number(process.env.PROBE_PORT ?? 8101);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = "edit-resend-probe-token";
const PFX = join(probeTempDir("edit-resend"), "probe-edit-resend");

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	console.log(`  ${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures += 1;
}

function cleanData(): void {
	for (const suffix of [
		"-agent.sqlite", "-memory.db", "-projects.sqlite", "-chat-meta.json", "-providers.json",
		"-partners.sqlite", "-flags.json", "-skill-state.json", "-policy.json", "-local-secret",
		"-approvals.json", "-gate.jsonl", "-pairing.json", "-reminder-runs.json",
	]) {
		try {
			rmSync(`${PFX}${suffix}`, { force: true, recursive: true });
		} catch {
			/* ignore */
		}
	}
	try {
		rmSync(`${PFX}-homes`, { force: true, recursive: true });
	} catch {
		/* ignore */
	}
}

function startServer(): ChildProcess {
	const cleanEnv = { ...process.env };
	delete cleanEnv.LLM_FAUX_TOOL;
	delete cleanEnv.LLM_FAUX_ARGS;
	return spawn(process.execPath, ["../../node_modules/tsx/dist/cli.mjs", "src/index.ts"], {
		cwd: import.meta.dirname ? `${import.meta.dirname}/../../..` : ".",
		env: {
			...cleanEnv,
			PORT: String(PORT),
			LLM_PROVIDER: "faux",
			LLM_API_KEY: "",
			AGENT_TOKEN: TOKEN,
			AGENT_DB_PATH: `${PFX}-agent.sqlite`,
			MEMORY_DB_PATH: `${PFX}-memory.db`,
			PROJECTS_DB_PATH: `${PFX}-projects.sqlite`,
			AGENT_CHAT_META_PATH: `${PFX}-chat-meta.json`,
			PROVIDERS_PATH: `${PFX}-providers.json`,
			PARTNERS_DB_PATH: `${PFX}-partners.sqlite`,
			PARTNER_HOMES_ROOT: `${PFX}-homes`,
			AGENT_FLAGS_PATH: `${PFX}-flags.json`,
			AGENT_SKILLS_STATE_PATH: `${PFX}-skill-state.json`,
			AGENT_POLICY_PATH: `${PFX}-policy.json`,
			AGENT_LOCAL_SECRET_PATH: `${PFX}-local-secret`,
			AGENT_APPROVALS_PATH: `${PFX}-approvals.json`,
			AGENT_GATE_AUDIT_PATH: `${PFX}-gate.jsonl`,
			PAIRING_STORE_PATH: `${PFX}-pairing.json`,
			REMINDER_RUNS_STATE_PATH: `${PFX}-reminder-runs.json`,
			ATTACHMENTS_DIR: `${PFX}-attachments`,
			CURRENT_PROJECT: "",
			NODE_OPTIONS: "",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
}

async function waitForReady(): Promise<void> {
	for (let i = 0; i < 80; i += 1) {
		try {
			const res = await fetch(`${BASE}/healthz`);
			if (res.ok) return;
		} catch {
			/* not up */
		}
		await sleep(250);
	}
	throw new Error("服务没能启动");
}

async function stopServer(child: ChildProcess): Promise<void> {
	child.kill("SIGTERM");
	await sleep(400);
	if (!child.killed) child.kill("SIGKILL");
}

function authHeaders(): Record<string, string> {
	return { "content-type": "application/json", authorization: `Bearer ${TOKEN}` };
}

interface TranscriptMessage {
	id?: string;
	role: string;
	text: string;
}

async function readMessages(conversationId: string): Promise<TranscriptMessage[]> {
	const response = await fetch(
		`${BASE}/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?limit=200`,
		{ headers: authHeaders() },
	);
	const data = (await response.json().catch(() => ({}))) as { messages?: TranscriptMessage[] };
	return data.messages ?? [];
}

/** 模型下一轮真正会看到的上下文（context-inspect 的 entries 就是 view.messages 的展开）。 */
async function readModelContext(conversationId: string): Promise<string> {
	const response = await fetch(
		`${BASE}/api/v1/agent/chat/${encodeURIComponent(conversationId)}/context-inspect`,
		{ headers: authHeaders() },
	);
	const data = (await response.json().catch(() => ({}))) as {
		entries?: { text?: string }[];
	};
	return (data.entries ?? []).map((entry) => entry.text ?? "").join("\n");
}

async function waitFor(
	predicate: () => Promise<boolean>,
	label: string,
	timeoutMs = 12_000,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return true;
		await sleep(300);
	}
	console.log(`  （等待超时：${label}）`);
	return false;
}

/** 收一条完整 SSE 流的文本与会话 id（服务端返回 SSE；await text() 会等到流结束）。 */
async function chat(
	body: Record<string, unknown>,
): Promise<{ status: number; conversationId?: string; text: string }> {
	const response = await fetch(`${BASE}/api/v1/agent/chat`, {
		method: "POST",
		headers: { "content-type": "application/json", ...authHeaders() },
		body: JSON.stringify(body),
	});
	if (response.status !== 200) return { status: response.status, text: "" };
	const raw = await response.text();
	let conversationId: string | undefined;
	let text = "";
	for (const line of raw.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const payload = JSON.parse(line.slice(5).trim()) as {
			type: string;
			text?: string;
			conversationId?: string;
		};
		if (payload.type === "start") conversationId = payload.conversationId;
		if (payload.type === "delta") text += payload.text ?? "";
	}
	return { status: response.status, conversationId, text };
}

async function edit(
	conversationId: string,
	messageId: string,
	text: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await fetch(
		`${BASE}/api/v1/agent/chat/${encodeURIComponent(conversationId)}/edit`,
		{
			method: "POST",
			headers: authHeaders(),
			body: JSON.stringify({ messageId, text }),
		},
	);
	const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	return { status: response.status, body };
}

async function chatCount(): Promise<number> {
	const data = (await (
		await fetch(`${BASE}/api/v1/agent/chats?limit=50`, { headers: authHeaders() })
	).json()) as { chats?: unknown[] };
	return Array.isArray(data.chats) ? data.chats.length : 0;
}

async function main(): Promise<void> {
	cleanData();
	const child = startServer();
	process.on("exit", () => {
		if (!child.killed) child.kill("SIGKILL");
	});
	try {
		await waitForReady();

		console.log("\n· 1. 跑两轮");
		const first = await chat({ messages: [{ role: "user", content: "第一句" }] });
		check(first.status === 200 && Boolean(first.conversationId), "首轮成功", first.conversationId || "");
		const conversationId = first.conversationId!;
		const second = await chat({
			conversationId,
			messages: [{ role: "user", content: "第二句" }],
		});
		check(second.status === 200 && second.text.length > 0, "第二轮成功", second.text.slice(0, 12));

		const before = await readMessages(conversationId);
		const oldUser = [...before].reverse().find((message) => message.role === "user");
		const oldAssistant = [...before].reverse().find((message) => message.role === "assistant");
		check(before.filter((message) => message.role === "user").length === 2, "编辑前有两条用户消息");
		check(Boolean(oldUser?.id) && Boolean(oldAssistant?.id), "两条消息都有可寻址 id");
		const chatsBefore = await chatCount();

		console.log("\n· 2. 编辑最后一条（同一会话）");
		const edited = await edit(conversationId, oldUser!.id!, "改过的话");
		check(edited.status === 202, "返回 202", String(edited.status));
		check(edited.body.ok === true, "ok:true");
		check(!("conversationId" in edited.body), "不再下发新 conversationId");

		const answered = await waitFor(async () => {
			const now = await readMessages(conversationId);
			const lastUserIndex = now.map((message) => message.role).lastIndexOf("user");
			return (
				now.some((message) => message.role === "user" && message.text.includes("改过的话")) &&
				lastUserIndex >= 0 &&
				now.slice(lastUserIndex + 1).some((message) => message.role === "assistant")
			);
		}, "编辑后的新回答");
		check(answered, "编辑后生成了新回答");

		const after = await readMessages(conversationId);
		const afterUsers = after.filter((message) => message.role === "user");
		const afterAssistantIds = after
			.filter((message) => message.role === "assistant")
			.map((message) => message.id);
		check(
			JSON.stringify(afterUsers.map((message) => message.text)) ===
				JSON.stringify(["第一句", "改过的话"]),
			"用户消息只剩：第一句 + 改过的话",
			JSON.stringify(afterUsers.map((message) => message.text)),
		);
		check(
			!afterUsers.some((message) => message.text.includes("第二句")),
			"被编辑的旧文本不再出现",
		);
		check(
			!afterAssistantIds.includes(oldAssistant!.id!),
			"被编辑那条之后的旧回答 id 消失",
		);
		check(await chatCount() === chatsBefore, "会话数量不变（没有新建会话）");
		check((await readMessages(conversationId)).length > 0, "同一 conversationId 仍可回读");
		const modelContext = await readModelContext(conversationId);
		check(!modelContext.includes("第二句"), "模型上下文也不含被编辑的旧文本");
		check(modelContext.includes("改过的话"), "模型上下文接上了编辑后的文本");

		console.log("\n· 3. 编辑会话第一条（从空上下文重开）");
		const fresh = await chat({ messages: [{ role: "user", content: "只有一句" }] });
		const freshId = fresh.conversationId!;
		const freshBefore = await readMessages(freshId);
		const freshUser = freshBefore.find((message) => message.role === "user");
		const freshAssistant = freshBefore.find((message) => message.role === "assistant");
		const editedFirst = await edit(freshId, freshUser!.id!, "改过的一句");
		check(editedFirst.status === 202, "编辑第一条返回 202", String(editedFirst.status));

		const firstAnswered = await waitFor(async () => {
			const now = await readMessages(freshId);
			return (
				now.some((message) => message.role === "user" && message.text.includes("改过的一句")) &&
				now.some((message) => message.role === "assistant")
			);
		}, "第一条编辑后的新回答");
		check(firstAnswered, "第一条编辑后生成了新回答");
		const freshAfter = await readMessages(freshId);
		const freshUsers = freshAfter.filter((message) => message.role === "user");
		check(
			freshUsers.length === 1 && freshUsers[0]!.text.includes("改过的一句"),
			"只剩编辑后的这一条用户消息",
			JSON.stringify(freshUsers.map((message) => message.text)),
		);
		check(
			!freshAfter.some((message) => message.id === freshAssistant?.id),
			"原来的回答 id 消失",
		);
		const freshModelContext = await readModelContext(freshId);
		check(!freshModelContext.includes("只有一句"), "第一条编辑后模型上下文不含旧文本");
	} catch (error) {
		console.error("探针异常:", error);
		failures += 1;
	} finally {
		await stopServer(child);
	}
	console.log(`\n结果：${failures === 0 ? "全通过" : `${failures} 项失败`}`);
	process.exit(failures === 0 ? 0 : 1);
}

void main();
