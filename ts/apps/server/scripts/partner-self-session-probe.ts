/**
 * 执事自开新会话线探针（2026-11-30）：真工具 + 真存储 + 隔离端口真 HTTP。
 *
 * 为什么不能只走 HTTP：`partner_self_session` 是模型工具，没有对应端点。这里先在探针进程里
 * 用真 `createTools` 执行这个工具（注入的生产实现 `openPartnerSelfSessionLine` 与 lifecycle 同一段），
 * 落一条 side 会话并投递一条交接话；再起一个独立服务进程（同一套临时库、隔离端口），用真实 HTTP 确认：
 *   1. 工具建出的 externalId 能按 id 打开（`GET /agent/chat/:id/messages` 200）；
 *   2. 会话出现在执事选择器（`GET /partners/:id/sessions`，含 `role=side` 与首行标题）；
 *   3. 交接话真落进新线 entries（带 `[来自 <执事名> 的另一条线]` 标记）。
 *
 * 全程临时目录，不碰真实 `.data/`。
 *
 *   pnpm --filter @lifediary/server self-session
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "lifediary-self-session-probe-"));
const PORT = Number(process.env.PROBE_PORT ?? 8197);

function check(name: string, ok: boolean, detail?: string): void {
	console.log(`${ok ? "✓" : "✗"} ${name}${detail ? `：${detail}` : ""}`);
	if (!ok) process.exitCode = 1;
}

/** 探针进程与随后起的服务共用这套隔离落点。 */
function isolatedEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
	return {
		...process.env,
		PORT: String(PORT),
		AGENT_TOKEN: "probe-token",
		AGENT_DB_PATH: join(ROOT, "agent.sqlite"),
		AGENT_SSE_SEQ_DB_PATH: join(ROOT, "chat-events.sqlite"),
		AGENT_CHAT_META_PATH: join(ROOT, "chat-meta.json"),
		AGENT_APPROVALS_PATH: join(ROOT, "approvals.json"),
		AGENT_POLICY_PATH: join(ROOT, "policy.json"),
			AGENT_GATE_AUDIT_PATH: join(ROOT, "gate-blocks.jsonl"),
		AGENT_FLAGS_PATH: join(ROOT, "agent-flags.json"),
		AGENT_LOCAL_SECRET_PATH: join(ROOT, "local-secret"),
		MEMORY_DB_PATH: join(ROOT, "memory.db"),
		MEMORY_ENABLED: "false",
		PROJECTS_DB_PATH: join(ROOT, "projects.sqlite"),
		PROVIDERS_PATH: join(ROOT, "providers.json"),
		DELEGATIONS_DB_PATH: join(ROOT, "delegations.sqlite"),
		PARTNERS_DB_PATH: join(ROOT, "partners.sqlite"),
		PARTNER_HOMES_ROOT: join(ROOT, "partner-homes"),
		ROUTINES_STATE_PATH: join(ROOT, "routines.json"),
		AUTONOMY_STATE_PATH: join(ROOT, "autonomy-state.json"),
		AUTONOMY_ENABLED: "false",
		CHANCELLOR_ENABLED: "false",
		LLM_PROVIDER: "faux",
		COMPANIONS_ENABLED: "true",
		PARTNER_SIDE_SESSIONS: "true",
		PARTNER_SELF_SESSION_ENABLED: "true",
		...extra,
	};
}

async function main(): Promise<void> {
	// 探针进程先按隔离 env 起真装配：动态 import，避免模块顶层先读开发机路径。
	Object.assign(process.env, isolatedEnv({}));
	const { createTools } = await import("../src/tools.ts");
	const { partnersStore } = await import("../src/partners.ts");
	const { openPartnerSelfSessionLine } = await import("../src/agent/lifecycle-harness.ts");
	const lifecycle = await import("../src/agent/lifecycle.ts");

	const companionTools = createTools({
		memory: null,
		scopeOf: () => ({ type: "global" }),
		partners: true,
	});
	check("实现未注入：工具不上架（回滚形态）", !companionTools.some((tool) => tool.name === "partner_self_session"));

	const tools = createTools({
		memory: null,
		scopeOf: () => ({ type: "global" }),
		partners: true,
		// 与 lifecycle 注入的生产实现同一段：建 side + 可选 renameChat + 可选投递交接话。
		partnerSelfSession: openPartnerSelfSessionLine,
	});
	const tool = tools.find((entry) => entry.name === "partner_self_session");
	check("开关开：工具在册", Boolean(tool));
	if (!tool) return;

	const store = partnersStore();
	const partner = store.create("探针执事");
	store.linkSession({ partnerId: partner.id, role: "canonical", routeKey: "canonical", sessionId: 9_001 });
	// 只给 message、不给 title：标题取首行，正文带来源标记并真落 durable。
	const result = await tool.execute(
		{ message: "探针新线标题\n这是交接话正文。" } as never,
		{ conversationId: 9_001 } as never,
		{} as never,
	);
	const text = (result.output ?? []).map((item) => (item.type === "text" ? item.text : "")).join("");
	const parsed = JSON.parse(text) as {
		ok: boolean;
		data?: { conversationId?: string; messageDelivered?: boolean; message_failed?: unknown };
	};
	const externalId = parsed.data?.conversationId ?? "";
	check("工具执行：ok 并回 side externalId", parsed.ok && /-side-[0-9a-f]{8}$/.test(externalId), externalId);
	check("交接话：投递成功（messageDelivered）", parsed.data?.messageDelivered === true, text.slice(0, 120));
	const { openChat } = await import("../src/agent/session.ts");
	const chat = await openChat(externalId);
	check("会话行真实可打开", Boolean(chat), String(chat?.internalId));
	const link = chat ? store.linkOfSession(chat.internalId) : null;
	check(
		"链接行挂同一执事 / role=side",
		link?.partnerId === partner.id && link?.role === "side",
		`${link?.partnerId}/${link?.role}`,
	);

	// 交还 SQLite 句柄，再起独立服务进程读同一套库。
	await lifecycle.closeHarnessForMaintenance().catch(() => undefined);
	store.close();

	const server = await startServer();
	try {
		const sessions = await api("GET", `/api/v1/partners/${partner.id}/sessions`);
		const listed = (sessions.body.sessions ?? []).find(
			(item: { conversationId?: string }) => item.conversationId === externalId,
		);
		check(
			"隔离端口 GET 选择器：会话在列（role=side + 首行标题）",
			sessions.status === 200 && listed?.role === "side" && listed?.title === "探针新线标题",
			`status=${sessions.status} role=${listed?.role} title=${listed?.title}`,
		);
		const messages = await api("GET", `/api/v1/agent/chat/${externalId}/messages`);
		const body = JSON.stringify(messages.body);
		check(
			"externalId 可用：按 id 打开会话（200）",
			messages.status === 200 && Array.isArray(messages.body.messages),
			`status=${messages.status}`,
		);
		check(
			"交接话落库可见：entries 里有带来源标记的 user 文本",
			body.includes("[来自 探针执事 的另一条线]") && body.includes("这是交接话正文。"),
			body.slice(0, 160),
		);
	} finally {
		await stopServer(server);
	}
}

// ── 起停服务 / HTTP 辅助（companion-probe 同款骨架）────────────
let child: ChildProcess | null = null;

async function startServer(): Promise<ChildProcess> {
	const proc = spawn(process.execPath, ["../../node_modules/tsx/dist/cli.mjs", "src/index.ts"], {
		cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
		env: isolatedEnv({}),
		stdio: ["ignore", "pipe", "pipe"],
	});
	proc.stdout?.on("data", (chunk: Buffer) => process.stdout.write(`  [server] ${chunk}`));
	proc.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`  [server!] ${chunk}`));
	child = proc;
	const deadline = Date.now() + 30_000;
	for (;;) {
		try {
			const res = await fetch(`http://127.0.0.1:${PORT}/healthz`);
			if (res.ok) return proc;
		} catch {
			/* 还没起来 */
		}
		if (Date.now() > deadline) throw new Error("服务 30 秒没起来（看上面的 [server!] 输出）");
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
}

async function stopServer(proc: ChildProcess): Promise<void> {
	if (child !== proc) return;
	child = null;
	proc.kill();
	await new Promise((resolve) => setTimeout(resolve, 300));
}

async function api(method: string, path: string): Promise<{ status: number; body: any }> {
	const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
		method,
		headers: { "Content-Type": "application/json", Authorization: "Bearer probe-token" },
	});
	const text = await res.text();
	let parsed: any = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = { raw: text.slice(0, 200) };
	}
	return { status: res.status, body: parsed };
}

main()
	.catch((error) => {
		console.error(`✗ 探针异常: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	})
	.finally(() => {
		try {
			rmSync(ROOT, { recursive: true, force: true });
		} catch {
			/* Windows 句柄延迟：留给系统清 */
		}
	});
