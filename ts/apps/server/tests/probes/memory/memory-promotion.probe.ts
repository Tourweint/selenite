/**
 * 记忆晋升 HTTP 探针（2026-12-20 阶段3.1：情节/事实→偏好、偏好→契约，global）。
 *
 * 真起服务、真 HTTP（faux 模型）、临时目录隔离（不碰 `.data/`）：
 *   1. 种一条 taught 偏好 → GET /memory/promotions 出建议；
 *   2. confirm → 新建契约 + 源偏好被 supersede；GET /memory?kind=contract 可见；
 *   2b. 种 recall 事实 / mention 情节 → GET /memory/promotions 出 情节/事实→偏好 卡；
 *       confirm 情节 → 新建偏好 + 源情节 supersede；reject 事实 → 不再出卡；
 *   3. faux 对话一轮 → context-inspect：注入含【定下的规矩】且排在【用户偏好】前、
 *      records 带 contract / source=promoted；
 *   4. 契约「标为过时 / 恢复」往返；
 *   5. 重启服务并 `MEMORY_PROMOTION_ENABLED=false`：晋升端点 404、注入跳过契约、
 *      库里契约仍在。
 *
 * 用法：pnpm --filter @lifediary/server exec tsx tests/probes/memory/memory-promotion.probe.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SqliteMemoryStore } from "@lifediary/memory";

const SERVER_ROOT = join(import.meta.dirname, "../../..");
const TSX = join(SERVER_ROOT, "..", "..", "node_modules", "tsx", "dist", "cli.mjs");
const ROOT = mkdtempSync(join(tmpdir(), "lifediary-promotion-probe-"));
const DATA = join(ROOT, "data");
const MEMORY_DB = join(DATA, "memory.db");
mkdirSync(DATA, { recursive: true });

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
	if (ok) {
		console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ""}`);
	} else {
		failures += 1;
		console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

function isolateEnv(port: number, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return {
		...process.env,
		PORT: String(port),
		LLM_PROVIDER: "faux",
		LLM_API_KEY: "",
		AGENT_TOKEN: "",
		AGENT_DB_PATH: join(DATA, "agent.sqlite"),
		MEMORY_DB_PATH: MEMORY_DB,
		LIFEDIARY_DB_PATH: join(DATA, "lifediary.sqlite"),
		PROJECTS_DB_PATH: join(DATA, "projects.sqlite"),
		AGENT_CHAT_META_PATH: join(DATA, "chat-meta.json"),
		CURRENT_PROJECT: "",
		CHAT_PROJECT_LABEL: "",
		PROVIDERS_PATH: join(DATA, "providers.json"),
		PARTNERS_DB_PATH: join(DATA, "partners.sqlite"),
		PARTNER_HOMES_ROOT: join(DATA, "partner-homes"),
		AGENT_POLICY_PATH: join(DATA, "policy.json"),
		TOOL_POLICY_PATH: join(DATA, "tool-policy.json"),
		AGENT_LOCAL_SECRET_PATH: join(DATA, "local-secret"),
		ATTACHMENTS_DIR: join(DATA, "attachments"),
		AGENT_FLAGS_PATH: join(DATA, "agent-flags.json"),
		AGENT_SKILLS_STATE_PATH: join(DATA, "skill-state.json"),
		AGENT_APPROVALS_PATH: join(DATA, "approvals.json"),
		AGENT_GATE_AUDIT_PATH: join(DATA, "gate-blocks.jsonl"),
		AGENT_TOOL_USAGE_PATH: join(DATA, "tool-usage.json"),
		AGENT_TURN_TIMELINE_PATH: join(DATA, "turn-timeline.jsonl"),
		PAIRING_STORE_PATH: join(DATA, "pairing.json"),
		USER_PROFILE_PATH: join(DATA, "user-profile.md"),
		MEMORY_PROPOSALS_PATH: join(DATA, "memory-proposals.json"),
		MEMORY_CONSOLIDATE_DIFF_PATH: join(DATA, "memory-consolidate-diff.json"),
		DELEGATIONS_DB_PATH: join(DATA, "delegations.sqlite"),
		AGENT_SSE_SEQ_DB_PATH: join(DATA, "chat-events.sqlite"),
		ROUTINES_STATE_PATH: join(DATA, "routines.json"),
		CHANCELLOR_ENABLED: "false",
		COMPANIONS_ENABLED: "false",
		PARTNER_MEMORY_RECALL: "true",
		MEMORY_ENABLED: "true",
		MEMORY_EXTRACT: "rule",
		MEMORY_PROMOTION_ENABLED: "",
		MEMORY_BANK_PATH: join(DATA, "memory-bank.json"),
		PERSONA_MEMORY_ENABLED: "false",
		NODE_OPTIONS: "",
		...extra,
	};
}

function startServer(port: number, extra: NodeJS.ProcessEnv = {}): ChildProcess {
	const child = spawn(process.execPath, [TSX, "src/index.ts"], {
		cwd: SERVER_ROOT,
		env: isolateEnv(port, extra),
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		const text = chunk.toString();
		if (!text.includes("ExperimentalWarning")) process.stderr.write(`  [server:${port}] ${text}`);
	});
	return child;
}

async function stopServer(child: ChildProcess | null): Promise<void> {
	if (!child || child.exitCode !== null) return;
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	child.kill();
	await Promise.race([exited, sleep(3000)]);
}

async function waitForReady(port: number): Promise<void> {
	for (let attempt = 0; attempt < 80; attempt += 1) {
		try {
			const response = await fetch(`http://127.0.0.1:${port}/healthz`);
			if (response.ok) return;
		} catch {
			/* not up yet */
		}
		await sleep(250);
	}
	throw new Error(`服务没能在端口 ${port} 启动`);
}

interface JsonResult {
	status: number;
	body: any;
}

async function api(port: number, path: string, init?: RequestInit): Promise<JsonResult> {
	const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
	const text = await response.text();
	let body: unknown = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = text;
	}
	return { status: response.status, body };
}

function jsonInit(method: string, body: unknown): RequestInit {
	return {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	};
}

interface ChatResult {
	status: number;
	conversationId?: string;
	events: string[];
	error?: string;
	done: boolean;
}

async function chat(port: number, content: string): Promise<ChatResult> {
	const response = await fetch(`http://127.0.0.1:${port}/api/v1/agent/chat`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ messages: [{ role: "user", content }] }),
	});
	const result: ChatResult = { status: response.status, events: [], done: false };
	if (response.status !== 200) return result;
	const raw = await response.text();
	for (const line of raw.split("\n")) {
		if (!line.startsWith("data:")) continue;
		let payload: { type?: string; conversationId?: string; message?: string };
		try {
			payload = JSON.parse(line.slice(5).trim());
		} catch {
			continue;
		}
		if (payload.type) result.events.push(payload.type);
		if (payload.type === "start" && payload.conversationId) result.conversationId = payload.conversationId;
		if (payload.type === "error") result.error = payload.message;
		if (payload.type === "done") result.done = true;
	}
	return result;
}

// 种一条 taught 偏好（确认后会成为契约）与一条未达门槛的普通偏好（用于对比注入顺序）。
const seedStore = new SqliteMemoryStore(MEMORY_DB, { fts: false, redact: false });
const nowIso = new Date().toISOString();
seedStore.put({
	id: "11111111-1111-4111-8111-111111111111",
	kind: "preference",
	scope: "global",
	content: "汇报先给结论，不要铺垫",
	importance: 0.9,
	veracity: "stated",
	source: "taught",
	createdAt: nowIso,
	validUntil: null,
	supersededBy: null,
	recallCount: 0,
	lastRecalledAt: null,
});
seedStore.put({
	id: "22222222-2222-4222-8222-222222222222",
	kind: "preference",
	scope: "global",
	content: "早上先列待办",
	importance: 0.8,
	veracity: "stated",
	source: "user",
	createdAt: new Date(Date.now() - 1000).toISOString(),
	validUntil: null,
	supersededBy: null,
	recallCount: 0,
	lastRecalledAt: null,
});
// S2：一条被召回过 3 次的事实、一条重复提及 2 次的情节（都满足 情节/事实 → 偏好）。
seedStore.put({
	id: "33333333-3333-4333-8333-333333333333",
	kind: "fact",
	scope: "global",
	content: "偏好晋升探针：喜欢早上喝美式",
	importance: 0.8,
	veracity: "stated",
	source: "extract:fact",
	createdAt: new Date(Date.now() - 2000).toISOString(),
	validUntil: null,
	supersededBy: null,
	recallCount: 3,
	lastRecalledAt: null,
});
seedStore.put({
	id: "44444444-4444-4444-8444-444444444444",
	kind: "episode",
	scope: "global",
	content: "偏好晋升探针：上次说以后每周跑步",
	importance: 0.8,
	veracity: "stated",
	source: "extract:episode",
	createdAt: new Date(Date.now() - 3000).toISOString(),
	validUntil: null,
	supersededBy: null,
	recallCount: 0,
	lastRecalledAt: null,
	mentionCount: 2,
});
seedStore.close();

let serverA: ChildProcess | null = null;
let serverB: ChildProcess | null = null;
try {
	const PORT_A = Number(process.env.PROBE_PORT ?? 8118);
	serverA = startServer(PORT_A);
	await waitForReady(PORT_A);
	console.log("\n[1] 收集晋升建议 → 确认 → 契约入记忆库");
	const listed = await api(PORT_A, "/api/v1/agent/memory/promotions?scope=global");
	check(listed.status === 200 && listed.body?.ok === true, "GET /memory/promotions 200");
	const item = (listed.body?.items ?? []).find(
		(entry: { sourceId?: string }) => entry.sourceId === "11111111-1111-4111-8111-111111111111",
	);
	check(Boolean(item), "taught 偏好出晋升建议", JSON.stringify(listed.body?.items ?? []).slice(0, 160));

	let contractId = "";
	if (item) {
		const confirmed = await api(
			PORT_A,
			`/api/v1/agent/memory/promotions/${encodeURIComponent(item.id)}/confirm`,
			jsonInit("POST", {}),
		);
		check(confirmed.status === 200 && confirmed.body?.ok === true, "POST confirm 200");
		check(
			confirmed.body?.record?.kind === "contract" && confirmed.body?.record?.source === "promoted",
			"确认后新建 contract / source=promoted",
			JSON.stringify(confirmed.body?.record ?? null),
		);
		contractId = String(confirmed.body?.record?.id ?? "");
		const list = await api(PORT_A, "/api/v1/agent/memory?scope=global&kind=contract&limit=50");
		check(
			list.status === 200 && (list.body?.items ?? []).some((row: { id?: string }) => row.id === contractId),
			"GET /memory?kind=contract 可见契约",
		);
	}

	console.log("\n[1b] 情节/事实 → 偏好：建议、确认新建偏好并 supersede 源、拒绝");
	const prefSuggestions = await api(PORT_A, "/api/v1/agent/memory/promotions?scope=global");
	const factItem = (prefSuggestions.body?.items ?? []).find(
		(entry: { sourceId?: string; targetKind?: string }) =>
			entry.sourceId === "33333333-3333-4333-8333-333333333333",
	);
	const episodeItem = (prefSuggestions.body?.items ?? []).find(
		(entry: { sourceId?: string; targetKind?: string }) =>
			entry.sourceId === "44444444-4444-4444-8444-444444444444",
	);
	check(
		factItem?.targetKind === "preference" && factItem?.sourceKind === "fact",
		"recall 事实出 事实→偏好 建议",
		JSON.stringify(factItem ?? null).slice(0, 160),
	);
	check(
		episodeItem?.targetKind === "preference" && episodeItem?.sourceKind === "episode",
		"mention 情节出 情节→偏好 建议",
		JSON.stringify(episodeItem ?? null).slice(0, 160),
	);
	if (episodeItem) {
		const confirmedPref = await api(
			PORT_A,
			`/api/v1/agent/memory/promotions/${encodeURIComponent(episodeItem.id)}/confirm`,
			jsonInit("POST", {}),
		);
		check(confirmedPref.status === 200 && confirmedPref.body?.ok === true, "POST confirm 情节→偏好 200");
		check(
			confirmedPref.body?.record?.kind === "preference" &&
				confirmedPref.body?.record?.source === "promoted",
			"确认后新建 preference / source=promoted",
			JSON.stringify(confirmedPref.body?.record ?? null),
		);
		const prefId = String(confirmedPref.body?.record?.id ?? "");
		const prefList = await api(PORT_A, "/api/v1/agent/memory?scope=global&kind=preference&limit=100");
		check(
			prefList.status === 200 &&
				(prefList.body?.items ?? []).some((row: { id?: string }) => row.id === prefId),
			"GET /memory?kind=preference 可见新偏好",
		);
		const voidFacts = await api(PORT_A, "/api/v1/agent/memory?scope=global&superseded=1&limit=100");
		check(
			(voidFacts.body?.items ?? []).some(
				(row: { id?: string }) => row.id === "44444444-4444-4444-8444-444444444444",
			),
			"源情节被显式 supersede 进已作废",
		);
	}
	if (factItem) {
		const rejectedFact = await api(
			PORT_A,
			`/api/v1/agent/memory/promotions/${encodeURIComponent(factItem.id)}/reject`,
			jsonInit("POST", {}),
		);
		check(rejectedFact.status === 200 && rejectedFact.body?.status === "rejected", "POST reject 事实→偏好 200");
		const afterReject = await api(PORT_A, "/api/v1/agent/memory/promotions?scope=global");
		check(
			!(afterReject.body?.items ?? []).some(
				(entry: { sourceId?: string }) => entry.sourceId === "33333333-3333-4333-8333-333333333333",
			),
			"暂不后不再出现该建议",
		);
	}

	console.log("\n[2] faux 对话 → context-inspect：契约置顶注入");
	const turn = await chat(PORT_A, "汇报先给结论 早上先列待办");
	check(turn.status === 200 && Boolean(turn.conversationId), "faux 对话返回 conversationId", turn.error ?? "");
	let inspectText = "";
	if (turn.conversationId) {
		const inspect = await api(
			PORT_A,
			`/api/v1/agent/chat/${encodeURIComponent(turn.conversationId)}/context-inspect`,
		);
		const memory = inspect.body?.memory?.last ?? null;
		inspectText = String(memory?.text ?? "");
		const records = Array.isArray(memory?.records) ? memory.records : [];
		const contractIndex = records.findIndex((record: { kind?: string }) => record.kind === "contract");
		const prefIndex = records.findIndex((record: { kind?: string }) => record.kind === "preference");
		check(contractIndex >= 0, "context-inspect records 含 contract");
		check(records[contractIndex]?.source === "promoted", "contract 记录 source=promoted");
		check(prefIndex > contractIndex, "records 顺序：契约在偏好之前");
		check(
			inspectText.includes("【定下的规矩】") &&
				inspectText.indexOf("【定下的规矩】") < inspectText.indexOf("【用户偏好】"),
			"注入文本含【定下的规矩】且排在【用户偏好】前",
		);
		check(inspectText.includes("汇报先给结论，不要铺垫"), "契约正文全文注入");
	}

	console.log("\n[3] 契约标为过时 / 恢复往返");
	if (contractId) {
		const superseded = await api(
			PORT_A,
			`/api/v1/agent/memory/${encodeURIComponent(contractId)}/supersede`,
			jsonInit("POST", {}),
		);
		check(superseded.status === 200, "POST /memory/:id/supersede 200");
		const voidList = await api(PORT_A, "/api/v1/agent/memory?scope=global&superseded=1&limit=100");
		check(
			(voidList.body?.items ?? []).some((row: { id?: string }) => row.id === contractId),
			"已作废列表含契约",
		);
		const restored = await api(
			PORT_A,
			`/api/v1/agent/memory/${encodeURIComponent(contractId)}/restore`,
			jsonInit("POST", {}),
		);
		check(restored.status === 200, "POST /memory/:id/restore 200");
	}
	await stopServer(serverA);
	serverA = null;

	console.log("\n[4] MEMORY_PROMOTION_ENABLED=false：端点 404、注入跳过契约、库中契约保留");
	const PORT_B = PORT_A + 1;
	serverB = startServer(PORT_B, { MEMORY_PROMOTION_ENABLED: "false" });
	await waitForReady(PORT_B);
	const offList = await api(PORT_B, "/api/v1/agent/memory/promotions?scope=global");
	check(offList.status === 404 && offList.body?.error === "promotion_disabled", "晋升端点 404 promotion_disabled");
	const stillThere = await api(PORT_B, "/api/v1/agent/memory?scope=global&kind=contract&limit=50");
	check(
		stillThere.status === 200 &&
			(stillThere.body?.items ?? []).some((row: { id?: string }) => row.id === contractId),
		"关开关后库里契约仍在",
	);
	const turnOff = await chat(PORT_B, "汇报先给结论 早上先列待办");
	if (turnOff.conversationId) {
		const inspectOff = await api(
			PORT_B,
			`/api/v1/agent/chat/${encodeURIComponent(turnOff.conversationId)}/context-inspect`,
		);
		const memoryOff = inspectOff.body?.memory?.last ?? null;
		const offText = String(memoryOff?.text ?? "");
		const offRecords = Array.isArray(memoryOff?.records) ? memoryOff.records : [];
		check(!offText.includes("【定下的规矩】"), "关开关后注入不含【定下的规矩】");
		check(!offRecords.some((record: { kind?: string }) => record.kind === "contract"), "关开关后 records 无契约");
		check(offText.includes("【用户偏好】"), "普通偏好仍照常注入");
	} else {
		check(false, "关开关后 faux 对话应返回 conversationId", turnOff.error ?? "");
	}
	check(Boolean(inspectText), "前一轮注入文本非空（对照）");
} catch (error) {
	failures += 1;
	console.error(`探针异常：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
} finally {
	await stopServer(serverA);
	await stopServer(serverB);
	try {
		rmSync(ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		/* Windows 临时目录偶发占用，留给系统清理 */
	}
}

console.log(failures === 0 ? "\n记忆晋升探针通过" : `\n记忆晋升探针失败 ${failures} 项`);
process.exit(failures === 0 ? 0 : 1);
