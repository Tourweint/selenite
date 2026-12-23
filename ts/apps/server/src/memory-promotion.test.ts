import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * 记忆晋升（2026-12-20 阶段3.1 最小第一批：偏好 → 契约，global）。
 *
 * 真挂 Hono + 真开记忆库 + 真开本地 SQLite 迁移（临时目录隔离，不碰 `.data/`）。
 * env 必须在动态 import `agent.ts` / `memory-api.ts` 之前设好（模块级单例）。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-memory-promotion-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.LIFEDIARY_DB_PATH = join(root, "lifediary.sqlite");
process.env.MEMORY_PROPOSALS_PATH = join(root, "memory-proposals.json");
process.env.MEMORY_CONSOLIDATE_DIFF_PATH = join(root, "memory-consolidate-diff.json");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.ROUTINES_STATE_PATH = join(root, "routines.json");
process.env.MEMORY_BANK_PATH = join(root, "memory-bank.json");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.LLM_PROVIDER = "faux";
process.env.MEMORY_ENABLED = "true";
process.env.MEMORY_EXTRACT = "rule";
process.env.CHANCELLOR_ENABLED = "false";
process.env.COMPANIONS_ENABLED = "false";
process.env.PERSONA_MEMORY_ASK = "";

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
const { Hono } = await import("hono");
const { mountMemoryApi } = await import("./memory-api.ts");
const { memoryEngine } = await import("@lifediary/agent/agent/assist.ts");
const { createMaintenanceTools } = await import("./maintenance-tools.ts");
const { createTools } = await import("./tools.ts");
const { SqliteMemoryStore } = await import("@lifediary/memory");
const { getPromotionSuggestion } = await import("./promotion-store.ts");
const { resetStorageDbForTest: resetStorage } = await import("./storage-tables.ts");

function newApp(enabled: boolean | (() => boolean) = true) {
	const app = new Hono();
	mountMemoryApi(app, { enabled });
	return app;
}

async function jsonOf<T>(response: Response): Promise<T> {
	return (await response.json()) as T;
}

interface PromoItem {
	id: string;
	sourceId: string;
	sourceKind: string;
	targetKind: string;
	content: string;
	evidence: {
		taught?: boolean;
		recallCount?: number;
		usageCount?: number;
		mentionCount?: number;
		triggers?: string[];
	};
	createdAt: string;
}

test("GET /memory/promotions：确定性收集 pending、幂等；非 global 400；开关关 / 记忆关 404", async () => {
	const engine = memoryEngine!;
	const taught = engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "晋升测试：汇报先给结论",
		source: "taught",
	});
	const recalled = engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "晋升测试：被召回三次的偏好",
	});
	const mention = engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "晋升测试：重复提及两次的偏好",
	});
	engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "晋升测试：低证据偏好不应出卡",
	});
	engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "晋升测试：推断可信度不应出卡",
		source: "taught",
		veracity: "inferred",
	});
	engine.remember({
		kind: "preference",
		scope: { type: "session", id: "promo-other" },
		content: "晋升测试：跨 scope 偏好不应出卡",
		source: "taught",
	});
	const db = new SqliteMemoryStore(process.env.MEMORY_DB_PATH as string, { fts: false });
	db.patch(recalled.id, { recallCount: 3 });
	db.patch(mention.id, { mentionCount: 2 });
	db.close();

	const app = newApp();
	const first = await app.request("/api/v1/agent/memory/promotions?scope=global");
	assert.equal(first.status, 200);
	const body = await jsonOf<{ ok: boolean; scope: string; items: PromoItem[] }>(first);
	assert.equal(body.ok, true);
	assert.equal(body.scope, "global");
	const bySource = new Map(body.items.map((item) => [item.sourceId, item]));
	assert.ok(bySource.has(taught.id), "taught 1 次应出卡");
	assert.ok(bySource.has(recalled.id), "recallCount≥3 应出卡");
	assert.ok(bySource.has(mention.id), "mentionCount≥2 应出卡");
	assert.equal(bySource.size, 3, "低证据 / inferred / 跨 scope 不出卡");
	assert.equal(bySource.get(taught.id)!.targetKind, "contract");
	assert.equal(bySource.get(taught.id)!.sourceKind, "preference");
	assert.equal(bySource.get(taught.id)!.evidence.taught, true);
	assert.ok(bySource.get(recalled.id)!.evidence.recallCount! >= 3);
	assert.equal(bySource.get(mention.id)!.evidence.mentionCount, 2);
	assert.ok(bySource.get(taught.id)!.content.includes("汇报先给结论"));

	// 二次访问幂等：同一批 pending（id 不变，不重复插入）。
	const second = await app.request("/api/v1/agent/memory/promotions?scope=global");
	assert.equal(second.status, 200);
	const secondBody = await jsonOf<{ items: PromoItem[] }>(second);
	assert.equal(secondBody.items.length, 3);
	assert.deepEqual(
		secondBody.items.map((item) => item.id).sort(),
		body.items.map((item) => item.id).sort(),
	);

	const badScope = await app.request("/api/v1/agent/memory/promotions?scope=partner:11111111-1111-4111-8111-111111111111");
	assert.equal(badScope.status, 400);
	assert.equal((await jsonOf<{ error: string }>(badScope)).error, "bad_request");

	// 记忆总闸关 → memory_disabled
	const disabled = await newApp(false).request("/api/v1/agent/memory/promotions?scope=global");
	assert.equal(disabled.status, 404);
	assert.equal((await jsonOf<{ error: string }>(disabled)).error, "memory_disabled");

	// 晋升开关关 → 404 promotion_disabled（三个端点一致）
	process.env.MEMORY_PROMOTION_ENABLED = "false";
	try {
		const offApp = newApp();
		const getOff = await offApp.request("/api/v1/agent/memory/promotions?scope=global");
		assert.equal(getOff.status, 404);
		assert.equal((await jsonOf<{ error: string }>(getOff)).error, "promotion_disabled");
		const confirmOff = await offApp.request("/api/v1/agent/memory/promotions/nope/confirm", { method: "POST" });
		assert.equal(confirmOff.status, 404);
		assert.equal((await jsonOf<{ error: string }>(confirmOff)).error, "promotion_disabled");
		const rejectOff = await offApp.request("/api/v1/agent/memory/promotions/nope/reject", { method: "POST" });
		assert.equal(rejectOff.status, 404);
		assert.equal((await jsonOf<{ error: string }>(rejectOff)).error, "promotion_disabled");
	} finally {
		delete process.env.MEMORY_PROMOTION_ENABLED;
	}
});

test("confirm：新建契约 + 显式 supersede 源偏好；证据快照落库；重复确认幂等", async () => {
	const engine = memoryEngine!;
	const app = newApp();
	const listed = await jsonOf<{ items: PromoItem[] }>(
		await app.request("/api/v1/agent/memory/promotions?scope=global"),
	);
	const taughtItem = listed.items.find((item) => item.content.includes("汇报先给结论"));
	assert.ok(taughtItem, "应存在 taught 的晋升建议");
	const beforeContracts = engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 100 }).total;

	const confirmed = await app.request(
		`/api/v1/agent/memory/promotions/${encodeURIComponent(taughtItem!.id)}/confirm`,
		{ method: "POST" },
	);
	assert.equal(confirmed.status, 200);
	const body = await jsonOf<{
		ok: boolean;
		promotion: { id: string; status: string };
		record: { id: string; kind: string; source: string };
		supersededSourceId: string;
	}>(confirmed);
	assert.equal(body.ok, true);
	assert.deepEqual(body.promotion, { id: taughtItem!.id, status: "confirmed" });
	assert.equal(body.record.kind, "contract");
	assert.equal(body.record.source, "promoted");
	assert.equal(body.supersededSourceId, taughtItem!.sourceId);

	const target = engine.getRecord(body.record.id)!;
	const source = engine.getRecord(taughtItem!.sourceId)!;
	assert.equal(target.kind, "contract");
	assert.equal(target.source, "promoted");
	assert.equal(target.promotedFrom, taughtItem!.sourceId);
	assert.equal(source.supersededBy, target.id, "源偏好被显式 supersede");
	assert.equal(engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 100 }).total, beforeContracts + 1);
	const evidence = JSON.parse(target.promotionEvidence ?? "{}") as {
		from?: string;
		to?: string;
		sourceId?: string;
		confirmedBy?: string;
		evidence?: { taught?: boolean };
		sourceIds?: string[];
	};
	assert.equal(evidence.from, "preference");
	assert.equal(evidence.to, "contract");
	assert.equal(evidence.sourceId, taughtItem!.sourceId);
	assert.equal(evidence.confirmedBy, "user");
	assert.equal(evidence.evidence?.taught, true);
	assert.deepEqual(evidence.sourceIds, [taughtItem!.sourceId]);

	// 重复确认幂等返回同一结果，不再新建记录。
	const again = await app.request(
		`/api/v1/agent/memory/promotions/${encodeURIComponent(taughtItem!.id)}/confirm`,
		{ method: "POST" },
	);
	assert.equal(again.status, 200);
	const againBody = await jsonOf<{ record: { id: string; kind: string; source: string } }>(again);
	assert.equal(againBody.record.id, body.record.id);
	assert.equal(engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 100 }).total, beforeContracts + 1);

	// GET /memory?kind=contract 能列出来（ALL_MEMORY_KINDS 含 contract）。
	const list = await app.request("/api/v1/agent/memory?scope=global&kind=contract&limit=50");
	assert.equal(list.status, 200);
	const listBody = await jsonOf<{ items: Array<{ id: string; kind: string }> }>(list);
	assert.ok(listBody.items.some((item) => item.id === body.record.id));

	// 注入：契约在偏好之前；开关关跳过契约。
	const injected = engine.buildContextDetailed(
		{ text: "晋升测试 汇报 结论 偏好", scopes: ["global"], limit: 10 },
		{ maxChars: 4000 },
	);
	assert.ok(injected.text.includes("【定下的规矩】"));
	assert.ok(
		injected.text.indexOf("【定下的规矩】") < injected.text.indexOf("【用户偏好】"),
		"契约分组应排在偏好之前",
	);
	assert.equal(injected.records[0]?.kind, "contract");
	const off = engine.buildContext(
		{ text: "晋升测试 汇报 结论 偏好", scopes: ["global"], limit: 10 },
		{ maxChars: 4000, promotionEnabled: false },
	);
	assert.ok(!off.includes("【定下的规矩】"));

	// 作废 / 恢复往返（人可操作契约，模型工具不可）。
	const supersede = await app.request(
		`/api/v1/agent/memory/${encodeURIComponent(body.record.id)}/supersede`,
		{ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) },
	);
	assert.equal(supersede.status, 200);
	const voidList = await jsonOf<{ items: Array<{ id: string }> }>(
		await app.request("/api/v1/agent/memory?scope=global&superseded=1&limit=100"),
	);
	assert.ok(voidList.items.some((item) => item.id === body.record.id));
	const restore = await app.request(
		`/api/v1/agent/memory/${encodeURIComponent(body.record.id)}/restore`,
		{ method: "POST" },
	);
	assert.equal(restore.status, 200);
	assert.equal(engine.getRecord(body.record.id)!.supersededBy, null);
});

test("reject：只置 rejected 不写记忆库；不再出卡；confirm 已拒 409；stale 不出卡", async () => {
	const engine = memoryEngine!;
	const app = newApp();
	const listed = await jsonOf<{ items: PromoItem[] }>(
		await app.request("/api/v1/agent/memory/promotions?scope=global"),
	);
	const recallItem = listed.items.find((item) => item.content.includes("被召回三次"));
	assert.ok(recallItem, "应存在 recall 证据的建议");
	const contractsBefore = engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 100 }).total;
	const sourceBefore = engine.getRecord(recallItem!.sourceId)!;

	const rejected = await app.request(
		`/api/v1/agent/memory/promotions/${encodeURIComponent(recallItem!.id)}/reject`,
		{ method: "POST" },
	);
	assert.equal(rejected.status, 200);
	assert.deepEqual(await rejected.json(), { ok: true, id: recallItem!.id, status: "rejected" });
	const row = getPromotionSuggestion(recallItem!.id);
	assert.equal(row?.status, "rejected");
	assert.equal(row?.resultId, null);
	assert.equal(engine.getRecord(recallItem!.sourceId)!.supersededBy, sourceBefore.supersededBy, "库未变");
	assert.equal(engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 100 }).total, contractsBefore);

	// 再拉不出卡（rejected 不自动重现）；重复 reject 幂等。
	const afterList = await jsonOf<{ items: PromoItem[] }>(
		await app.request("/api/v1/agent/memory/promotions?scope=global"),
	);
	assert.ok(!afterList.items.some((item) => item.id === recallItem!.id));
	const rejectAgain = await app.request(
		`/api/v1/agent/memory/promotions/${encodeURIComponent(recallItem!.id)}/reject`,
		{ method: "POST" },
	);
	assert.equal(rejectAgain.status, 200);

	const confirmRejected = await app.request(
		`/api/v1/agent/memory/promotions/${encodeURIComponent(recallItem!.id)}/confirm`,
		{ method: "POST" },
	);
	assert.equal(confirmRejected.status, 409);
	assert.equal((await jsonOf<{ error: string }>(confirmRejected)).error, "already_rejected");

	// stale：源记录被标为过时后再 confirm → 409 stale；GET 之后不再出卡。
	const mentionItem = afterList.items.find((item) => item.content.includes("重复提及两次"));
	assert.ok(mentionItem, "应存在 mention 证据的建议");
	const superseded = await app.request(
		`/api/v1/agent/memory/${encodeURIComponent(mentionItem!.sourceId)}/supersede`,
		{ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) },
	);
	assert.equal(superseded.status, 200);
	const staleConfirm = await app.request(
		`/api/v1/agent/memory/promotions/${encodeURIComponent(mentionItem!.id)}/confirm`,
		{ method: "POST" },
	);
	assert.equal(staleConfirm.status, 409);
	assert.equal((await jsonOf<{ error: string }>(staleConfirm)).error, "stale");
	const finalList = await jsonOf<{ items: PromoItem[] }>(
		await app.request("/api/v1/agent/memory/promotions?scope=global"),
	);
	assert.ok(!finalList.items.some((item) => item.id === mentionItem!.id), "stale 建议不再返回");

	const missing = await app.request("/api/v1/agent/memory/promotions/不存在/confirm", { method: "POST" });
	assert.equal(missing.status, 404);
});

test("并发确认同一建议：两次都返回同一契约，只建一条记录", async () => {
	const engine = memoryEngine!;
	const source = engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "晋升测试：并发确认只建一条契约",
		source: "taught",
	});
	const app = newApp();
	const listed = await jsonOf<{ items: PromoItem[] }>(
		await app.request("/api/v1/agent/memory/promotions?scope=global"),
	);
	const item = listed.items.find((entry) => entry.sourceId === source.id);
	assert.ok(item);
	const before = engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 200 }).total;
	const url = `/api/v1/agent/memory/promotions/${encodeURIComponent(item!.id)}/confirm`;
	const [first, second] = await Promise.all([
		app.request(url, { method: "POST" }),
		app.request(url, { method: "POST" }),
	]);
	assert.equal(first.status, 200);
	assert.equal(second.status, 200);
	const [a, b] = await Promise.all([
		jsonOf<{ record: { id: string } }>(first),
		jsonOf<{ record: { id: string } }>(second),
	]);
	assert.equal(a.record.id, b.record.id);
	assert.equal(engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 200 }).total, before + 1);
});

test("情节/事实/人事物 → 偏好：确定性收集、确认新建偏好并 supersede 源、拒绝不再出卡", async () => {
	const engine = memoryEngine!;
	const db = new SqliteMemoryStore(process.env.MEMORY_DB_PATH as string, { fts: false });
	const fact = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "偏好晋升测试：喜欢早上喝美式",
	});
	const episode = engine.remember({
		kind: "episode",
		scope: { type: "global" },
		content: "偏好晋升测试：上次说想每周跑步",
	});
	const entity = engine.remember({
		kind: "entity",
		scope: { type: "global" },
		content: "偏好晋升测试：豆豆是猫",
	});
	engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "偏好晋升测试：低证据事实不应出卡",
	});
	engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "偏好晋升测试：只标 taught 但无计数的事实",
		source: "taught",
	});
	const experience = engine.remember({
		kind: "experience",
		scope: { type: "global" },
		content: "偏好晋升测试：经验不收进偏好候选",
	});
	engine.remember({
		kind: "fact",
		scope: { type: "session", id: "promo-pref-other" },
		content: "偏好晋升测试：跨 scope 事实不应出卡",
	});
	db.patch(fact.id, { recallCount: 3 });
	db.patch(episode.id, { mentionCount: 2 });
	db.patch(entity.id, { usageCount: 3 });
	db.patch(experience.id, { recallCount: 3 });
	db.close();

	const app = newApp();
	const first = await jsonOf<{ items: PromoItem[] }>(
		await app.request("/api/v1/agent/memory/promotions?scope=global"),
	);
	const prefItems = first.items.filter((item) => item.targetKind === "preference");
	const bySourcePref = new Map(prefItems.map((item) => [item.sourceId, item]));
	assert.ok(bySourcePref.has(fact.id), "fact recallCount≥3 应出 情节/事实→偏好 卡");
	assert.ok(bySourcePref.has(episode.id), "episode mentionCount≥2 应出卡");
	assert.ok(bySourcePref.has(entity.id), "entity usageCount≥3 应出卡");
	assert.equal(bySourcePref.size, 3, "低证据 / 仅 taught 无计数 / experience / 跨 scope 不出卡");
	assert.equal(bySourcePref.get(fact.id)!.sourceKind, "fact");
	assert.equal(bySourcePref.get(episode.id)!.sourceKind, "episode");
	assert.equal(bySourcePref.get(entity.id)!.sourceKind, "entity");
	assert.equal(bySourcePref.get(fact.id)!.evidence.recallCount, 3);

	// 幂等：同一批 pending id 不变。
	const second = await jsonOf<{ items: PromoItem[] }>(
		await app.request("/api/v1/agent/memory/promotions?scope=global"),
	);
	const secondPrefIds = second.items
		.filter((item) => item.targetKind === "preference")
		.map((item) => item.id)
		.sort();
	assert.deepEqual(secondPrefIds, prefItems.map((item) => item.id).sort());

	// confirm：从 episode 新建 preference + 显式 supersede 源。
	const episodeItem = bySourcePref.get(episode.id)!;
	const confirmed = await app.request(
		`/api/v1/agent/memory/promotions/${encodeURIComponent(episodeItem.id)}/confirm`,
		{ method: "POST" },
	);
	assert.equal(confirmed.status, 200);
	const confirmedBody = await jsonOf<{
		promotion: { id: string; status: string };
		record: { id: string; kind: string; source: string };
		supersededSourceId: string;
	}>(confirmed);
	assert.equal(confirmedBody.record.kind, "preference");
	assert.equal(confirmedBody.record.source, "promoted");
	assert.equal(confirmedBody.supersededSourceId, episode.id);
	const target = engine.getRecord(confirmedBody.record.id)!;
	const source = engine.getRecord(episode.id)!;
	assert.equal(target.kind, "preference");
	assert.equal(target.source, "promoted");
	assert.equal(target.promotedFrom, episode.id);
	assert.equal(target.content, episodeItem.content);
	assert.equal(source.supersededBy, target.id, "源情节被显式 supersede");
	const evidence = JSON.parse(target.promotionEvidence ?? "{}") as {
		from?: string;
		to?: string;
		evidence?: { mentionCount?: number };
	};
	assert.equal(evidence.from, "episode");
	assert.equal(evidence.to, "preference");
	assert.equal(evidence.evidence?.mentionCount, 2);
	const prefList = await jsonOf<{ items: Array<{ id: string; kind: string }> }>(
		await app.request("/api/v1/agent/memory?scope=global&kind=preference&limit=100"),
	);
	assert.ok(prefList.items.some((item) => item.id === target.id), "新偏好可在记忆列表看到");

	// reject：只置 rejected，不写库；后续 GET 不再出卡。
	const factItem = bySourcePref.get(fact.id)!;
	const rejected = await app.request(
		`/api/v1/agent/memory/promotions/${encodeURIComponent(factItem.id)}/reject`,
		{ method: "POST" },
	);
	assert.equal(rejected.status, 200);
	assert.equal(engine.getRecord(fact.id)!.supersededBy, null, "拒绝不改源事实");
	const afterReject = await jsonOf<{ items: PromoItem[] }>(
		await app.request("/api/v1/agent/memory/promotions?scope=global"),
	);
	assert.ok(!afterReject.items.some((item) => item.id === factItem.id), "拒绝后不再出卡");

	// stale：源实体被作废后 confirm → 409 stale，GET 不再出卡。
	const entityItem = bySourcePref.get(entity.id)!;
	const superseded = await app.request(
		`/api/v1/agent/memory/${encodeURIComponent(entity.id)}/supersede`,
		{ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) },
	);
	assert.equal(superseded.status, 200);
	const staleConfirm = await app.request(
		`/api/v1/agent/memory/promotions/${encodeURIComponent(entityItem.id)}/confirm`,
		{ method: "POST" },
	);
	assert.equal(staleConfirm.status, 409);
	assert.equal((await jsonOf<{ error: string }>(staleConfirm)).error, "stale");
	const finalList = await jsonOf<{ items: PromoItem[] }>(
		await app.request("/api/v1/agent/memory/promotions?scope=global"),
	);
	assert.ok(!finalList.items.some((item) => item.id === entityItem.id), "stale 建议不再返回");
});

test("模型工具边界：记住不能写 contract；契约 memory_delete / memory_supersede 返回 contract_locked", async () => {
	const engine = memoryEngine!;
	const contract = engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 100 }).items[0];
	assert.ok(contract, "前面应已晋升出契约");
	const pref = engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "晋升测试：普通工具可操作的偏好",
	});

	const tools = createMaintenanceTools({
		memory: engine,
		scopeOf: () => ({ type: "global" }),
	});
	const invoke = async (name: string, args: Record<string, unknown>) => {
		const tool = tools.find((entry) => entry.name === name);
		assert.ok(tool, `缺少工具 ${name}`);
		const result = await tool.execute(args as never, { conversationId: 42 } as never, {} as never);
		const text = (result.output ?? []).map((item) => (item.type === "text" ? item.text : "")).join("");
		return JSON.parse(text) as { ok: boolean; error?: { code?: string } };
	};
	const deleteContract = await invoke("memory_delete", { id: contract.id });
	assert.equal(deleteContract.ok, false);
	assert.equal(deleteContract.error?.code, "contract_locked");
	assert.ok(engine.getRecord(contract.id), "契约未被删除");
	const supersedeContract = await invoke("memory_supersede", { id: contract.id });
	assert.equal(supersedeContract.ok, false);
	assert.equal(supersedeContract.error?.code, "contract_locked");
	assert.equal(engine.getRecord(contract.id)!.supersededBy, null, "契约未被标过时");

	// 普通记忆仍可操作。
	const deletedPref = await invoke("memory_delete", { id: pref.id });
	assert.equal(deletedPref.ok, true);
	assert.equal(engine.getRecord(pref.id), undefined);

	// remember 工具不能创建 contract（schema 枚举不含 contract，运行时也兜一层）。
	const allTools = createTools({
		memory: engine,
		scopeOf: () => ({ type: "global" }),
	});
	const remember = allTools.find((entry) => entry.name === "remember");
	assert.ok(remember);
	const before = engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 100 }).total;
	const attempt = await remember!.execute(
		{ content: "绕过 schema 想直接写契约", kind: "contract" } as never,
		{ conversationId: 42, now: () => Date.now() } as never,
		{} as never,
	);
	const attemptText = (attempt.output ?? []).map((item) => (item.type === "text" ? item.text : "")).join("");
	const attemptBody = JSON.parse(attemptText) as { ok: boolean; error?: { code?: string } };
	assert.equal(attemptBody.ok, false);
	assert.equal(attemptBody.error?.code, "contract_locked");
	assert.equal(engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 100 }).total, before);
});

test("confirm-all：一键晋升全部待决建议，逐条确认、建契约并 supersede，重复调用幂等", async () => {
	const engine = memoryEngine!;
	const app = newApp();
	const a = engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "批量晋升测试：先给结论再说理由",
		source: "taught",
	});
	const b = engine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "批量晋升测试：回答用中文",
		source: "taught",
	});
	const beforeContracts = engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 100 }).total;
	const res = await app.request("/api/v1/agent/memory/promotions/confirm-all", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	assert.equal(res.status, 200);
	const body = await jsonOf<{ ok: boolean; confirmed: number; skipped: number; failed: unknown[]; remaining: number }>(res);
	assert.equal(body.ok, true);
	assert.ok(body.confirmed >= 2, "两条新偏好都应被晋升");
	assert.equal(body.failed.length, 0);
	assert.equal(engine.getRecord(a.id)!.supersededBy !== null, true);
	assert.equal(engine.getRecord(b.id)!.supersededBy !== null, true);
	assert.equal(
		engine.browse({ scopes: ["global"], kinds: ["contract"], limit: 100 }).total,
		beforeContracts + body.confirmed,
	);

	const again = await app.request("/api/v1/agent/memory/promotions/confirm-all", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	assert.equal(again.status, 200);
	const againBody = await jsonOf<{ confirmed: number; total: number }>(again);
	assert.equal(againBody.confirmed, 0, "已确认的不再重复晋升");

	const bad = await app.request("/api/v1/agent/memory/promotions/confirm-all", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "project:x" }),
	});
	assert.equal(bad.status, 400);
});

test("存储不可用：晋升端点读写失败回 503 storage_unavailable（不把服务打成 500）", async () => {
	const app = newApp();
	const original = process.env.LIFEDIARY_DB_PATH;
	resetStorage();
	process.env.LIFEDIARY_DB_PATH = root;
	try {
		const getRes = await app.request("/api/v1/agent/memory/promotions?scope=global");
		assert.equal(getRes.status, 503);
		const getBody = await jsonOf<{ ok: boolean; error: string; message: string }>(getRes);
		assert.equal(getBody.ok, false);
		assert.equal(getBody.error, "storage_unavailable");
		assert.equal(getBody.message, "本地存储不可用，请稍后再试");

		const confirmRes = await app.request("/api/v1/agent/memory/promotions/some-id/confirm", { method: "POST" });
		assert.equal(confirmRes.status, 503);
		assert.equal((await jsonOf<{ error: string }>(confirmRes)).error, "storage_unavailable");

		const rejectRes = await app.request("/api/v1/agent/memory/promotions/some-id/reject", { method: "POST" });
		assert.equal(rejectRes.status, 503);
		assert.equal((await jsonOf<{ error: string }>(rejectRes)).error, "storage_unavailable");
	} finally {
		resetStorage();
		process.env.LIFEDIARY_DB_PATH = original;
	}
});

test("公共语义闸门（2026-12-23）：导入 / 推断的源事实不再升成偏好；用户明说照旧；开关可回滚", async () => {
	const engine = memoryEngine!;
	const db = new SqliteMemoryStore(process.env.MEMORY_DB_PATH as string, { fts: false });
	const imported = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "闸门测试：导入的本机环境事实",
		source: "import:zcode-projects",
		veracity: "imported",
	});
	const inferred = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "闸门测试：推断出来的事实",
		source: "extract:heuristic",
		veracity: "inferred",
	});
	const stated = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "闸门测试：用户明说的事实",
		source: "user",
		veracity: "stated",
	});
	db.patch(imported.id, { recallCount: 3 });
	db.patch(inferred.id, { recallCount: 3 });
	db.patch(stated.id, { recallCount: 3 });
	db.close();

	const app = newApp();
	const listed = await jsonOf<{ items: PromoItem[] }>(
		await app.request("/api/v1/agent/memory/promotions?scope=global"),
	);
	const bySource = new Map(listed.items.map((item) => [item.sourceId, item]));
	assert.ok(!bySource.has(imported.id), "导入事实不应出 情节→偏好 卡");
	assert.ok(!bySource.has(inferred.id), "推断事实不应出 情节→偏好 卡");
	assert.ok(bySource.has(stated.id), "用户明说的事实仍应出卡");

	process.env.MEMORY_PROMOTION_SHARED_ONLY = "false";
	try {
		const off = await jsonOf<{ items: PromoItem[] }>(
			await app.request("/api/v1/agent/memory/promotions?scope=global"),
		);
		const offBySource = new Map(off.items.map((item) => [item.sourceId, item]));
		assert.ok(offBySource.has(imported.id), "开关关着 = 回到旧口径，导入事实可出卡");
		assert.ok(offBySource.has(inferred.id), "开关关着 = 回到旧口径，推断事实可出卡");
	} finally {
		delete process.env.MEMORY_PROMOTION_SHARED_ONLY;
	}
});

test.after(() => {
	resetStorage();
});
