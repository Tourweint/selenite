import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * 记忆管理端点（2026-11-06）：GET / DELETE / POST supersede。
 *
 * 真挂 Hono + 真开记忆库（临时目录，不碰 `.data/`）。env 必须在动态 import
 * `agent.ts` 之前设好——记忆引擎是模块级单例，加载即按 env 建库。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-memory-api-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
// 整理建议的待决文件：必须隔离，别碰真实 .data/memory-proposals.json
process.env.MEMORY_PROPOSALS_PATH = join(root, "memory-proposals.json");
// 巩固审计 diff 落点（2026-11-10 批 17 §三）：同样隔离
process.env.MEMORY_CONSOLIDATE_DIFF_PATH = join(root, "memory-consolidate-diff.json");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.ROUTINES_STATE_PATH = join(root, "routines.json");
process.env.LLM_PROVIDER = "faux";
process.env.MEMORY_ENABLED = "true";
// 记忆库槽位配置（2026-11-24 旧形态退役后 /external 读当前槽位）：隔离到临时文件，
// 不读开发机 `.data/memory-bank.json`。
process.env.MEMORY_BANK_PATH = join(root, "memory-bank.json");
process.env.PERSONA_MEMORY_ASK = "";
// 端点测试不关心抽取档位；锁定 rule 以免将来默认值变化时这里莫名多打一次模型
process.env.MEMORY_EXTRACT = "rule";
process.env.CHANCELLOR_ENABLED = "false";
process.env.COMPANIONS_ENABLED = "false";
// 开关覆盖文件同样隔离：别读开发机真实 .data/agent-flags.json（2026-11-25）
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
const { Hono } = await import("hono");
const { mountMemoryApi } = await import("./memory-api.ts");
const { memoryEngine } = await import("@lifediary/agent/agent/assist.ts");
const { pendingProposalCount } = await import("./memory-consolidate.ts");

type Generator = (input: { system: string; user: string }) => Promise<string | null>;

function newApp(enabled = true, generate?: Generator) {
	const app = new Hono();
	mountMemoryApi(app, { enabled, ...(generate ? { generate } : {}) });
	return app;
}

test("记忆端点：列表按 kind 分组，偏好排最前", async () => {
	assert.ok(memoryEngine, "记忆引擎应已按 env 建好");
	memoryEngine.remember({ kind: "episode", scope: { type: "global" }, content: "上周去了杭州" });
	memoryEngine.remember({ kind: "fact", scope: { type: "global" }, content: "住在上海" });
	memoryEngine.remember({
		kind: "preference",
		scope: { type: "global" },
		content: "不喜欢被追问太多\nWhy: 说过会累\nHow: 一次只问一个",
	});

	const response = await newApp().request("/api/v1/agent/memory");
	assert.equal(response.status, 200);
	const body = (await response.json()) as {
		ok: boolean;
		enabled: boolean;
		total: number;
		byKind: Record<string, number>;
		items: Array<{ id: string; kind: string; content: string }>;
	};
	assert.equal(body.ok, true);
	assert.equal(body.enabled, true);
	assert.equal(body.total, 3);
	assert.equal(body.byKind.preference, 1);
	assert.deepEqual(
		body.items.map((item) => item.kind),
		["preference", "fact", "episode"],
		"列表应按 preference → fact → episode 分组",
	);
	assert.ok(body.items[0]!.content.includes("Why:"), "正文应保留 Why/How 段");
});

test("记忆端点：删除是硬删，重复删除 404", async () => {
	const engine = memoryEngine!;
	const record = engine.remember({ kind: "fact", scope: { type: "global" }, content: "待删除的一条" });
	const app = newApp();

	const first = await app.request(`/api/v1/agent/memory/${encodeURIComponent(record.id)}`, {
		method: "DELETE",
	});
	assert.equal(first.status, 200);
	assert.equal(((await first.json()) as { deleted: string }).deleted, record.id);

	const second = await app.request(`/api/v1/agent/memory/${encodeURIComponent(record.id)}`, {
		method: "DELETE",
	});
	assert.equal(second.status, 404);
	assert.equal(((await second.json()) as { error: string }).error, "not_found");
});

test("记忆端点：取代后旧条不再进召回，历史仍可查", async () => {
	const engine = memoryEngine!;
	const old = engine.remember({ kind: "fact", scope: { type: "global" }, content: "我住在北京" });
	const fresh = engine.remember({ kind: "fact", scope: { type: "global" }, content: "我搬到上海了" });
	const app = newApp();

	const response = await app.request(
		`/api/v1/agent/memory/${encodeURIComponent(old.id)}/supersede`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ byId: fresh.id }),
		},
	);
	assert.equal(response.status, 200);
	const body = (await response.json()) as { superseded: string; byId: string };
	assert.equal(body.byId, fresh.id);

	assert.ok(!engine.recall({ text: "北京", scopes: ["global"] }).some((hit) => hit.record.id === old.id));
	assert.ok(engine.list({ scopes: ["global"], includeSuperseded: true }).some((row) => row.id === old.id));
});

test("记忆端点：缺 id / 替代者不存在 / byId 类型不对，各归其位", async () => {
	const engine = memoryEngine!;
	const record = engine.remember({ kind: "fact", scope: { type: "global" }, content: "一条普通事实" });
	const app = newApp();

	const badType = await app.request(
		`/api/v1/agent/memory/${encodeURIComponent(record.id)}/supersede`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ byId: 42 }),
		},
	);
	assert.equal(badType.status, 400);

	const missing = await app.request("/api/v1/agent/memory/不存在的-id/supersede", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({}),
	});
	assert.equal(missing.status, 404);
});

test("记忆端点：只有 global 以外的 scope 时不串（session 沉淀不进列表）", async () => {
	const engine = memoryEngine!;
	engine.remember({ kind: "episode", scope: { type: "session", id: "999" }, content: "只在会话里的一条" });
	const response = await newApp().request("/api/v1/agent/memory?scope=global&limit=200");
	const body = (await response.json()) as { items: Array<{ content: string }> };
	assert.ok(
		!body.items.some((item) => item.content.includes("只在会话里的一条")),
		"默认列 global，不应带出 session scope 的记录",
	);
});

test("记忆端点：未启用时三个端点统一 404 memory_disabled", async () => {
	const app = newApp(false);
	const list = await app.request("/api/v1/agent/memory");
	assert.equal(list.status, 404);
	assert.equal(((await list.json()) as { error: string }).error, "memory_disabled");

	const remove = await app.request("/api/v1/agent/memory/any-id", { method: "DELETE" });
	assert.equal(remove.status, 404);

	const supersede = await app.request("/api/v1/agent/memory/any-id/supersede", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({}),
	});
	assert.equal(supersede.status, 404);
});

// ── 整理记忆（2026-11-08 扫尾批 6 §二）────────────────────

/** 从模型的输入清单里按正文找 id —— 假模型只"看得到"和真模型一样的东西。 */
function idOf(user: string, content: string): string {
	const line = user.split("\n").find((row) => row.includes(content));
	assert.ok(line, `输入清单里应包含「${content}」`);
	return /id=([^\s]+)/.exec(line!)?.[1] ?? "";
}

test("整理记忆：只出建议不动库；应用落 supersededBy；忽略无副作用", async () => {
	const engine = memoryEngine!;
	const keep1 = engine.remember({ kind: "fact", scope: { type: "global" }, content: "整理测试：我住在北京" });
	const drop1 = engine.remember({ kind: "fact", scope: { type: "global" }, content: "整理测试：我搬到上海了" });
	const keep2 = engine.remember({ kind: "fact", scope: { type: "global" }, content: "整理测试：养了一只猫" });
	const drop2 = engine.remember({ kind: "fact", scope: { type: "global" }, content: "整理测试：猫叫豆豆" });

	const generate: Generator = async ({ user }) =>
		JSON.stringify({
			proposals: [
				{ keepId: idOf(user, "我搬到上海了"), dropId: idOf(user, "我住在北京"), reason: "后者已过时" },
				{ keepId: idOf(user, "猫叫豆豆"), dropId: idOf(user, "养了一只猫"), reason: "前者更完整" },
			],
		});

	const app = newApp(true, generate);
	const reviewed = await app.request("/api/v1/agent/memory/consolidate/review", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	assert.equal(reviewed.status, 200);
	const reviewBody = (await reviewed.json()) as {
		proposals: Array<{ keepId: string; dropId: string; reason: string; keep: { content: string }; drop: { content: string } }>;
	};
	assert.equal(reviewBody.proposals.length, 2, "应返回两条建议");
	assert.ok(reviewBody.proposals.every((item) => item.reason.length > 0), "建议应带理由");
	assert.ok(reviewBody.proposals.every((item) => item.keep.content && item.drop.content), "建议应带两端正文");

	// 只建议、不执行（D18 底线）
	assert.equal(engine.list({ scopes: ["global"], includeSuperseded: true }).find((row) => row.id === drop1.id)!.supersededBy, null);
	assert.equal(engine.list({ scopes: ["global"], includeSuperseded: true }).find((row) => row.id === drop2.id)!.supersededBy, null);
	assert.equal(pendingProposalCount("global"), 2, "待决建议应落到文件，按 scope 记");

	// 应用第一条
	const applied = await app.request("/api/v1/agent/memory/consolidate/apply", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global", keepId: drop1.id, dropId: keep1.id }),
	});
	assert.equal(applied.status, 200);
	assert.equal(((await applied.json()) as { alreadyApplied: boolean }).alreadyApplied, false);
	assert.equal(
		engine.list({ scopes: ["global"], includeSuperseded: true }).find((row) => row.id === keep1.id)!.supersededBy,
		drop1.id,
		"应用后旧记录应被 supersede（保留可追溯）",
	);
	assert.equal(pendingProposalCount("global"), 1, "应用过的建议应从待决文件摘掉");

	// 幂等：再点一次同一个按钮
	const again = await app.request("/api/v1/agent/memory/consolidate/apply", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global", keepId: drop1.id, dropId: keep1.id }),
	});
	assert.equal(again.status, 200);
	assert.equal(((await again.json()) as { alreadyApplied: boolean }).alreadyApplied, true);

	// 忽略 = 前端不调 apply：第二条建议涉及的记录一个字段都不动
	const untouched = engine.list({ scopes: ["global"], includeSuperseded: true });
	assert.equal(untouched.find((row) => row.id === drop2.id)!.supersededBy, null, "忽略的建议不得有副作用");
	assert.equal(untouched.find((row) => row.id === keep2.id)!.supersededBy, null);
});

test("整理记忆：一键全部应用（apply-all）逐条幂等 supersede，重复调用只计 skipped", async () => {
	const engine = memoryEngine!;
	const keep1 = engine.remember({ kind: "fact", scope: { type: "global" }, content: "批量测试：我住在成都" });
	const drop1 = engine.remember({ kind: "fact", scope: { type: "global" }, content: "批量测试：我搬到重庆了" });
	const keep2 = engine.remember({ kind: "fact", scope: { type: "global" }, content: "批量测试：养了只狗" });
	const drop2 = engine.remember({ kind: "fact", scope: { type: "global" }, content: "批量测试：狗叫旺财" });
	const generate: Generator = async ({ user }) =>
		JSON.stringify({
			proposals: [
				{ keepId: idOf(user, "我搬到重庆了"), dropId: idOf(user, "我住在成都"), reason: "后者已过时" },
				{ keepId: idOf(user, "狗叫旺财"), dropId: idOf(user, "养了只狗"), reason: "前者更完整" },
			],
		});
	const app = newApp(true, generate);
	const reviewed = await app.request("/api/v1/agent/memory/consolidate/review", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	assert.equal(reviewed.status, 200);
	assert.ok(pendingProposalCount("global") >= 2);

	const bad = await app.request("/api/v1/agent/memory/consolidate/apply-all", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({}),
	});
	assert.equal(bad.status, 400);

	const all = await app.request("/api/v1/agent/memory/consolidate/apply-all", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	assert.equal(all.status, 200);
	const body = (await all.json()) as { ok: boolean; total: number; applied: number; skipped: number; failed: unknown[]; remaining: number };
	assert.equal(body.ok, true);
	assert.ok(body.applied >= 2);
	assert.equal(body.failed.length, 0);
	assert.equal(body.remaining, 0);
	assert.equal(pendingProposalCount("global"), 0, "全部应用后待决文件应清空");
	const rows = engine.list({ scopes: ["global"], includeSuperseded: true });
	assert.equal(rows.find((row) => row.id === keep1.id)!.supersededBy, drop1.id);
	assert.equal(rows.find((row) => row.id === keep2.id)!.supersededBy, drop2.id);

	const again = await app.request("/api/v1/agent/memory/consolidate/apply-all", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	assert.equal(again.status, 200);
	const againBody = (await again.json()) as { applied: number; skipped: number };
	assert.equal(againBody.applied, 0, "没有待决建议时不再应用");
});

test("整理记忆：没有可用模型（faux）→ 503 不假装", async () => {
	const app = newApp();
	const response = await app.request("/api/v1/agent/memory/consolidate/review", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	assert.equal(response.status, 503);
	assert.equal(((await response.json()) as { error: string }).error, "llm_not_configured");
});

test("整理记忆：模型输出不是 JSON → 502（如实报错不假装）", async () => {
	const app = newApp(true, async () => "好的，我觉得这两条可以合并。");
	const response = await app.request("/api/v1/agent/memory/consolidate/review", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	assert.equal(response.status, 502);
	assert.equal(((await response.json()) as { error: string }).error, "llm_failed");
});

test("整理记忆：id 编造 / 自指的建议被丢掉，只留清单内的", async () => {
	const engine = memoryEngine!;
	const a = engine.remember({ kind: "fact", scope: { type: "global" }, content: "整理测试：编造 id 的保留句" });
	const b = engine.remember({ kind: "fact", scope: { type: "global" }, content: "整理测试：编造 id 的收编句" });
	const app = newApp(true, async () =>
		JSON.stringify({
			proposals: [
				{ keepId: a.id, dropId: b.id, reason: "有效" },
				{ keepId: "不存在的-id", dropId: b.id, reason: "编造" },
				{ keepId: a.id, dropId: a.id, reason: "自指" },
			],
		}),
	);
	const response = await app.request("/api/v1/agent/memory/consolidate/review", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	const body = (await response.json()) as { proposals: Array<{ keepId: string; dropId: string }> };
	assert.equal(body.proposals.length, 1, "只有清单内、非自指的建议保留");
	assert.equal(body.proposals[0]!.keepId, a.id);
});

test("整理记忆：MEMORY_CONSOLIDATE_LLM=false → 两个端点 404，列表能力位为 false", async () => {
	process.env.MEMORY_CONSOLIDATE_LLM = "false";
	try {
		const app = newApp(true, async () => '{"proposals":[]}');
		const review = await app.request("/api/v1/agent/memory/consolidate/review", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ scope: "global" }),
		});
		assert.equal(review.status, 404);
		const apply = await app.request("/api/v1/agent/memory/consolidate/apply", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ scope: "global", keepId: "a", dropId: "b" }),
		});
		assert.equal(apply.status, 404);

		const list = (await (await app.request("/api/v1/agent/memory")).json()) as {
			canConsolidate: boolean;
			canImport: boolean;
		};
		assert.equal(list.canConsolidate, false, "能力位关着时前端不该渲染按钮");
		assert.equal(list.canImport, true, "导入是另一条开关，互不牵连");
	} finally {
		delete process.env.MEMORY_CONSOLIDATE_LLM;
	}
});

// ── 2026-11-13 A 版：真实计数 / 搜索 / 分页 / 排除 work ─────────────

test("记忆列表：q 精确子串、真实计数、kind/offset/excludeKinds 分页", async () => {
	const engine = memoryEngine!;
	const partner = "44444444-4444-4444-8444-444444444444";
	const scope = { type: "partner" as const, id: partner };
	engine.remember({ kind: "fact", scope, content: "搜索测试：家里有两只猫" });
	engine.remember({ kind: "fact", scope, content: "搜索测试：猫叫豆豆" });
	engine.remember({ kind: "preference", scope, content: "搜索测试：汇报先给结论" });
	engine.remember({ kind: "episode", scope, content: "搜索测试：上周去了杭州" });
	engine.remember({ kind: "work", scope, content: "搜索测试：T-1 写周报" });

	const app = newApp();
	const scopeKey = `partner:${partner}`;
	const summary = await app.request(
		`/api/v1/agent/memory?scope=${encodeURIComponent(scopeKey)}&limit=0&q=${encodeURIComponent("搜索测试")}&excludeKinds=work`,
	);
	assert.equal(summary.status, 200);
	const body = (await summary.json()) as {
		total: number;
		items: unknown[];
		counts: { all: number; byKind: Record<string, number>; superseded: number };
	};
	assert.equal(body.items.length, 0, "limit=0 只回计数");
	assert.equal(body.total, 4, "真实总数不含 work");
	assert.equal(body.counts.all, 4);
	assert.equal(body.counts.byKind.fact, 2);
	assert.equal(body.counts.byKind.preference, 1);
	assert.equal(body.counts.byKind.episode, 1);
	assert.equal(body.counts.byKind.work, undefined, "excludeKinds=work 不把履历算进来");

	const page = await app.request(
		`/api/v1/agent/memory?scope=${encodeURIComponent(scopeKey)}&kind=fact&q=${encodeURIComponent("搜索测试")}&excludeKinds=work&limit=1&offset=1`,
	);
	const pageBody = (await page.json()) as {
		total: number;
		items: Array<{ kind: string; content: string }>;
		hasMore: boolean;
	};
	assert.equal(pageBody.total, 2, "kind 过滤后的真实总数");
	assert.equal(pageBody.items.length, 1);
	assert.equal(pageBody.items[0]!.kind, "fact");
	assert.equal(pageBody.hasMore, false, "offset+1 已到末尾");

	const bad = await app.request("/api/v1/agent/memory?kind=nope");
	assert.equal(bad.status, 400, "认不出的 kind 应 400");
});

test("整理后台任务：202 单飞、state 可恢复、dismiss 持久化", async () => {
	const engine = memoryEngine!;
	const partner = "55555555-5555-4555-8555-555555555555";
	const scope = { type: "partner" as const, id: partner };
	const scopeKey = `partner:${partner}`;
	const keep = engine.remember({ kind: "fact", scope, content: "后台测试：养了一只猫" });
	const drop = engine.remember({ kind: "fact", scope, content: "后台测试：猫叫豆豆" });

	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const generate: Generator = async ({ user }) => {
		await gate;
		return JSON.stringify({
			proposals: [{ keepId: idOf(user, "养了一只猫"), dropId: idOf(user, "猫叫豆豆"), reason: "并进" }],
		});
	};
	const app = newApp(true, generate);

	const start = await app.request("/api/v1/agent/memory/consolidate/review?background=1", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: scopeKey }),
	});
	assert.equal(start.status, 202);
	const startBody = (await start.json()) as { running: boolean; startedAt: string };
	assert.equal(startBody.running, true);

	// 同 scope 再点：不重复调模型，直接 202 alreadyRunning
	const second = await app.request("/api/v1/agent/memory/consolidate/review?background=1", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: scopeKey }),
	});
	assert.equal(second.status, 202);
	assert.equal(((await second.json()) as { alreadyRunning?: boolean }).alreadyRunning, true);

	const running = await app.request(
		`/api/v1/agent/memory/consolidate/state?scope=${encodeURIComponent(scopeKey)}`,
	);
	const runningBody = (await running.json()) as { running: boolean; startedAt: string };
	assert.equal(runningBody.running, true);

	release();
	const deadline = Date.now() + 3000;
	let state: {
		running: boolean;
		source: string;
		proposals: Array<{ keepId: string; dropId: string }>;
	} = { running: true, source: "none", proposals: [] };
	while (Date.now() < deadline) {
		const response = await app.request(
			`/api/v1/agent/memory/consolidate/state?scope=${encodeURIComponent(scopeKey)}`,
		);
		state = (await response.json()) as typeof state;
		if (!state.running) break;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.equal(state.running, false);
	assert.equal(state.source, "live");
	assert.equal(state.proposals.length, 1);
	assert.equal(state.proposals[0]!.keepId, keep.id);
	assert.equal(state.proposals[0]!.dropId, drop.id);

	const dismissed = await app.request("/api/v1/agent/memory/consolidate/dismiss", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: scopeKey, keepId: keep.id, dropId: drop.id }),
	});
	assert.equal(dismissed.status, 200);
	const dismissedBody = (await dismissed.json()) as { dismissed: boolean };
	assert.equal(dismissedBody.dismissed, true);

	const after = await app.request(
		`/api/v1/agent/memory/consolidate/state?scope=${encodeURIComponent(scopeKey)}`,
	);
	const afterBody = (await after.json()) as { proposals: unknown[] };
	assert.equal(afterBody.proposals.length, 0, "忽略过的不再回来");
	assert.equal(pendingProposalCount(scopeKey), 0);
});

test("外接记忆库状态：槽位不是 external 时不 spawn，configured/ready 均为 false", async () => {
	const previousAsk = process.env.PERSONA_MEMORY_ASK;
	const previousEnabled = process.env.PERSONA_MEMORY_ENABLED;
	delete process.env.PERSONA_MEMORY_ASK;
	process.env.PERSONA_MEMORY_ENABLED = "true";
	try {
		const app = newApp();
		const response = await app.request("/api/v1/agent/memory/external");
		assert.equal(response.status, 200);
		const body = (await response.json()) as {
			configured: boolean;
			ready: boolean;
			reason: string;
			provider: { name: string };
		};
		assert.equal(body.configured, false);
		assert.equal(body.ready, false);
		assert.equal(body.reason, "not_configured");
		assert.equal(body.provider.name, "一生记忆库");
	} finally {
		if (previousAsk === undefined) delete process.env.PERSONA_MEMORY_ASK;
		else process.env.PERSONA_MEMORY_ASK = previousAsk;
		if (previousEnabled === undefined) delete process.env.PERSONA_MEMORY_ENABLED;
		else process.env.PERSONA_MEMORY_ENABLED = previousEnabled;
	}
});

// ── 巩固审计（2026-11-10 批 17 §三）────────────────────────

test("巩固审计：pass 只出建议并落 diff；usage 排序 / 未用淘汰 / 库一个字段都不动", async () => {
	const { SqliteMemoryStore } = await import("@lifediary/memory");
	const engine = memoryEngine!;
	const partnerId = "77777777-7777-4777-8777-777777777777";
	const scope = `partner:${partnerId}`;
	const partnerScope = { type: "partner" as const, id: partnerId };

	const keep = engine.remember({
		kind: "fact",
		scope: partnerScope,
		content: "审计测试：同一条重复事实",
		importance: 0.4,
	});
	const drop = engine.remember({
		kind: "fact",
		scope: partnerScope,
		content: "审计测试：同一条重复事实。",
		importance: 0.4,
	});
	const stale = engine.remember({
		kind: "fact",
		scope: partnerScope,
		content: "审计测试：很久以前的低价值记录",
		importance: 0.3,
	});
	const pref = engine.remember({
		kind: "preference",
		scope: partnerScope,
		content: "审计测试：低重要度偏好",
		importance: 0.2,
	});

	// 用量 / 创建时间只能直接改库（remember 不接受这两个字段）
	const db = new SqliteMemoryStore(process.env.MEMORY_DB_PATH as string);
	const old = new Date(Date.now() - 200 * 86_400_000).toISOString();
	db.patch(keep.id, {
		usageCount: 5,
		lastUsedAt: new Date().toISOString(),
		createdAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
	});
	db.patch(drop.id, {
		usageCount: 0,
		lastUsedAt: null,
		createdAt: new Date().toISOString(),
	});
	db.patch(stale.id, { usageCount: 0, lastUsedAt: null, createdAt: old, importance: 0.3 });
	db.patch(pref.id, { usageCount: 0, lastUsedAt: null, createdAt: old, importance: 0.2 });
	db.close();

	const before = engine.list({ scopes: [scope], includeSuperseded: true }).length;
	const response = await newApp().request("/api/v1/agent/memory/consolidate/pass", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope }),
	});
	assert.equal(response.status, 200);
	const body = (await response.json()) as {
		merged: Array<{ keepId: string; dropId: string; summary: string }>;
		retired: Array<{ id: string; kind: string; summary: string }>;
		kept: number;
	};
	assert.equal(body.merged.length, 1, "一条合并建议");
	assert.equal(body.merged[0]!.keepId, keep.id, "保留 usage 更高的那条");
	assert.equal(body.merged[0]!.dropId, drop.id);
	assert.deepEqual(
		body.retired.map((entry) => entry.id),
		[stale.id],
		"只建议淘汰久未使用的低重要度条目；偏好不动",
	);
	assert.equal(body.kept, before - 2);

	// 红线：库一个字段都不动
	assert.equal(engine.list({ scopes: [scope], includeSuperseded: true }).length, before, "不删任何一条");
	assert.equal(engine.getRecord(drop.id)!.supersededBy, null, "不自动 supersede");
	assert.equal(engine.getRecord(stale.id)!.supersededBy, null);

	// diff 文件形状：按 scope 分片，只 id / kind / ≤40 字摘要，不抄正文
	const raw = readFileSync(process.env.MEMORY_CONSOLIDATE_DIFF_PATH as string, "utf8");
	const file = JSON.parse(raw) as Record<string, Record<string, unknown>>;
	const scopeFile = file[scope]!;
	assert.deepEqual(
		Object.keys(scopeFile).sort(),
		["generatedAt", "kept", "merged", "retired", "scope"],
		"diff 形状 = { merged, retired, kept }（加 scope / generatedAt）",
	);
	assert.ok(body.retired.every((entry) => entry.summary.length <= 40), "摘要 ≤40 字");

	// 界面可查：GET 读回同一份
	const read = await newApp().request(`/api/v1/agent/memory/consolidate/diff?scope=${encodeURIComponent(scope)}`);
	assert.equal(read.status, 200);
	const readBody = (await read.json()) as { scope: string; retired: Array<{ id: string }> };
	assert.equal(readBody.scope, scope);
	assert.deepEqual(readBody.retired.map((entry) => entry.id), [stale.id]);

	// 回滚开关：MEMORY_USAGE_RANKING=false → 给不出淘汰建议，保留优先级回到创建时间
	process.env.MEMORY_USAGE_RANKING = "false";
	try {
		const legacy = await newApp().request("/api/v1/agent/memory/consolidate/pass", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		const legacyBody = (await legacy.json()) as {
			merged: Array<{ keepId: string }>;
			retired: unknown[];
		};
		assert.equal(legacy.status, 200);
		assert.equal(legacyBody.retired.length, 0, "关掉 usage 排序后不出淘汰建议");
		assert.equal(legacyBody.merged[0]!.keepId, drop.id, "按创建时间保留最新一条");
	} finally {
		delete process.env.MEMORY_USAGE_RANKING;
	}
});

test("巩固审计：缺 scope / 非法的 scope → 400；没跑过 diff → 404", async () => {
	const app = newApp();
	const missing = await app.request("/api/v1/agent/memory/consolidate/pass", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({}),
	});
	assert.equal(missing.status, 400);
	const bad = await app.request("/api/v1/agent/memory/consolidate/pass", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "session:1" }),
	});
	assert.equal(bad.status, 400);

	// 指到一个从未写过的路径：读口按"还没跑过"处理
	const previous = process.env.MEMORY_CONSOLIDATE_DIFF_PATH;
	process.env.MEMORY_CONSOLIDATE_DIFF_PATH = join(root, "never-written.json");
	try {
		const absent = await app.request("/api/v1/agent/memory/consolidate/diff");
		assert.equal(absent.status, 404);
	} finally {
		if (previous === undefined) delete process.env.MEMORY_CONSOLIDATE_DIFF_PATH;
		else process.env.MEMORY_CONSOLIDATE_DIFF_PATH = previous;
	}
});

// ── 导入（2026-11-08 扫尾批 6 §三）────────────────────────

test("导入：只增不改，返回新增/跳过条数，source=imported", async () => {
	const engine = memoryEngine!;
	const scope = "partner:33333333-3333-4333-8333-333333333333";
	const existing = engine.remember({
		kind: "fact",
		scope: { type: "partner", id: "33333333-3333-4333-8333-333333333333" },
		content: "导入测试：已有的一条",
		importance: 0.8,
	});

	const app = newApp();
	const response = await app.request("/api/v1/agent/memory/import", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			scope,
			items: [
				{ text: "导入测试：已有的一条。" },
				{ text: "导入测试：新的一条" },
				{ text: "导入测试：新的一条！" },
				{ text: "" },
			],
		}),
	});
	assert.equal(response.status, 200);
	const body = (await response.json()) as { added: number; skipped: number; total: number };
	assert.deepEqual([body.added, body.skipped, body.total], [1, 3, 4]);

	const rows = engine.list({ scopes: [scope], includeSuperseded: true });
	assert.equal(rows.filter((row) => row.source === "imported").length, 1, "新记录标记为 imported");
	assert.equal(rows.find((row) => row.id === existing.id)!.importance, 0.8, "已有记录不得被改动");
});

test("导入：MEMORY_IMPORT=false → 404；坏 body 400", async () => {
	const app = newApp();
	const badScope = await app.request("/api/v1/agent/memory/import", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "session:1", items: [] }),
	});
	assert.equal(badScope.status, 400);

	const badItems = await app.request("/api/v1/agent/memory/import", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global", items: "不是数组" }),
	});
	assert.equal(badItems.status, 400);

	process.env.MEMORY_IMPORT = "false";
	try {
		const off = await app.request("/api/v1/agent/memory/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ scope: "global", items: [] }),
		});
		assert.equal(off.status, 404, "开关关着 = 端点不挂");
		const list = (await (await app.request("/api/v1/agent/memory")).json()) as { canImport: boolean };
		assert.equal(list.canImport, false);
	} finally {
		delete process.env.MEMORY_IMPORT;
	}
});

test("范围清单：未开执事时只回我的记忆，条数与列表一致", async () => {
	const app = newApp();
	const list = (await (
		await app.request("/api/v1/agent/memory?scope=global&limit=0&excludeKinds=work")
	).json()) as {
		counts: { all: number };
	};
	const response = await app.request("/api/v1/agent/memory/scopes");
	assert.equal(response.status, 200);
	const body = (await response.json()) as {
		ok: boolean;
		scopes: Array<{ scope: string; label: string; count: number; kind: string }>;
	};
	assert.equal(body.ok, true);
	// 2026-11-15 项目记忆：scope 清单多了项目 tab（有记忆的项目）。执事关着时**执事 tab 必须没有**，
	// global 永远第一；多余条目只能是 project。外部导入伪 scope 当天撤回（导入条目就落在
	// global / 项目 scope 里照常显示与召回），不许再下发 __imported__。
	const partners = body.scopes.filter((row) => row.kind === "partner");
	assert.equal(partners.length, 0, "执事关着时没有执事 tab");
	const mine = body.scopes.find((row) => row.kind === "mine");
	assert.ok(mine, "global（我的记忆）必须在");
	assert.equal(mine.scope, "global");
	assert.equal(mine.label, "共享记忆（关于我）");
	assert.equal(mine.count, list.counts.all);
	// 2026-12-23 总管记忆拆分：总管私有一栏不依赖执事开关，默认就在，排在执事之前。
	const chief = body.scopes.find((row) => row.kind === "chief");
	assert.ok(chief, "总管私有范围必须在（CHIEF_MEMORY_PRIVATE 默认开）");
	assert.equal(chief.scope, "partner:chief");
	assert.equal(chief.label, "总管");
	assert.equal(chief.count, 0, "测试库还没写总管私有记忆");
	assert.equal(body.scopes[1]?.kind, "chief", "总管私有排在共享之后、执事之前");
	assert.ok(!body.scopes.some((row) => row.scope === "__imported__"), "外部导入伪 scope 已撤，不该再下发");
	for (const row of body.scopes) {
		if (row.scope !== "global") {
			assert.ok(
				row.kind === "project" || row.kind === "chief",
				`多出来的只能是项目或总管私有，来的是 ${row.scope}(${row.kind})`,
			);
		}
	}
});


test("拆分长记忆：预览 → 应用 → 原文档案可读，原记录不再出现在列表", async () => {
	const engine = memoryEngine!;
	const long = [
		"2026-11-16 记忆原子化落地：长记忆先写原文档案，再拆成多条原子事实。",
		"原子必须带 docId 和 quote，quote 必须是原文里的逐字片段。",
		"原记录不删除，只标记 archivedAt；归档后不再参与召回和默认列表。",
		"原文档案默认不进每轮注入，需要核对时从记忆页打开。",
		"导入的新记忆优先使用 frontmatter description，正文进档案。",
		"拆分只做机械摘要，不调用模型；语义拆分以后单独接，仍然只出建议。",
		"记忆页把「整理记忆」改成「拆分记忆」，原文档案单独一块，可看不可改。",
		"拆完以后召回只拿短原子，同样的 2000 字预算能装更多条。",
	].join("");
	assert.ok(long.length > 200);
	const record = engine.remember({ kind: "fact", scope: { type: "global" }, content: long, source: "test" });
	const app = newApp();

	const preview = await app.request("/api/v1/agent/memory/split/candidates?scope=global");
	assert.equal(preview.status, 200);
	const previewBody = (await preview.json()) as {
		ok: boolean;
		items: Array<{ id: string; atomCount: number; title: string }>;
	};
	assert.ok(previewBody.ok);
	const candidate = previewBody.items.find((item) => item.id === record.id);
	assert.ok(candidate, "长记录应进入拆分候选");
	assert.ok(candidate.atomCount >= 2, "长记录应拆出多条原子");

	const applied = await app.request("/api/v1/agent/memory/split/apply", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global", ids: [record.id] }),
	});
	assert.equal(applied.status, 200);
	const appliedBody = (await applied.json()) as {
		documents: number;
		atoms: number;
		archived: number;
	};
	assert.equal(appliedBody.documents, 1);
	assert.equal(appliedBody.archived, 1);
	assert.ok(appliedBody.atoms >= 2);

	const archived = engine.getRecord(record.id);
	assert.ok(archived?.archivedAt);
	assert.ok(archived?.docId);

	const docs = await app.request("/api/v1/agent/memory/documents?scope=global");
	assert.equal(docs.status, 200);
	const docsBody = (await docs.json()) as { items: Array<{ id: string; title: string; chars: number }> };
	const doc = docsBody.items.find((item) => item.id === archived?.docId);
	assert.ok(doc, "原文档案列表应包含这份原文");

	const docResponse = await app.request(`/api/v1/agent/memory/documents/${encodeURIComponent(doc!.id)}`);
	assert.equal(docResponse.status, 200);
	const docBody = (await docResponse.json()) as { document: { content: string } };
	assert.ok(docBody.document.content.includes("原文档案默认不进每轮注入"));

	const list = await app.request("/api/v1/agent/memory?scope=global&kind=fact&limit=200");
	const listBody = (await list.json()) as {
		canSplit: boolean;
		items: Array<{ id: string; docId: string | null }>;
	};
	assert.equal(listBody.canSplit, true);
	assert.ok(!listBody.items.some((item) => item.id === record.id), "归档长记录不再出现在列表");
	assert.ok(listBody.items.some((item) => item.docId === doc!.id), "原子应指回原文档案");
});

test("纠错闭环：?superseded=1 只列作废行；POST /restore 恢复后可重新召回", async () => {
	const engine = memoryEngine!;
	const scope = { type: "project" as const, id: "api-restore-test" };
	const scopeKey = "project:api-restore-test";
	const old = engine.remember({ kind: "fact", scope, content: "旧说法：我不喜欢喝咖啡" });
	const fresh = engine.remember({ kind: "fact", scope, content: "新说法：我喜欢喝咖啡" });
	const app = newApp();

	const superseded = await app.request(
		`/api/v1/agent/memory/${encodeURIComponent(old.id)}/supersede`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ byId: fresh.id }),
		},
	);
	assert.equal(superseded.status, 200);

	const activeList = await app.request(
		`/api/v1/agent/memory?scope=${encodeURIComponent(scopeKey)}&limit=50`,
	);
	const activeBody = (await activeList.json()) as {
		items: Array<{ id: string }>;
		counts: { all: number; superseded: number };
	};
	assert.ok(!activeBody.items.some((item) => item.id === old.id), "默认列表不含作废行");
	assert.equal(activeBody.counts.superseded, 1, "counts.superseded 照旧报数");

	const voidList = await app.request(
		`/api/v1/agent/memory?scope=${encodeURIComponent(scopeKey)}&superseded=1&limit=50`,
	);
	assert.equal(voidList.status, 200);
	const voidBody = (await voidList.json()) as {
		ok: boolean;
		total: number;
		items: Array<{ id: string; supersededBy: string | null }>;
		counts: { all: number; superseded: number };
	};
	assert.equal(voidBody.ok, true);
	assert.equal(voidBody.total, 1, "superseded=1 只回作废条数");
	assert.deepEqual(voidBody.items.map((item) => item.id), [old.id]);
	assert.equal(voidBody.items[0]!.supersededBy, fresh.id);
	assert.equal(voidBody.counts.all, 1, "counts 仍按活跃口径");

	const restored = await app.request(
		`/api/v1/agent/memory/${encodeURIComponent(old.id)}/restore`,
		{ method: "POST" },
	);
	assert.equal(restored.status, 200);
	assert.deepEqual(await restored.json(), { ok: true, restored: old.id });
	assert.equal(engine.getRecord(old.id)!.supersededBy, null, "restore 清掉 supersededBy");
	assert.ok(
		engine.recall({ text: "咖啡", scopes: [scopeKey], limit: 5 }).some((hit) => hit.record.id === old.id),
		"恢复后可重新召回",
	);
	const voidAfter = (await (
		await app.request(`/api/v1/agent/memory?scope=${encodeURIComponent(scopeKey)}&superseded=1&limit=50`)
	).json()) as { total: number; items: Array<{ id: string }> };
	assert.equal(voidAfter.total, 0, "恢复后不再列在作废行");

	const missing = await app.request("/api/v1/agent/memory/不存在的-id/restore", { method: "POST" });
	assert.equal(missing.status, 404);
	assert.equal(((await missing.json()) as { error: string }).error, "not_found");

	const disabled = await newApp(false).request(
		`/api/v1/agent/memory/${encodeURIComponent(old.id)}/restore`,
		{ method: "POST" },
	);
	assert.equal(disabled.status, 404);
	assert.equal(((await disabled.json()) as { error: string }).error, "memory_disabled");
});

test("范围清单：CHIEF_MEMORY_PRIVATE=false 不列总管私有", async () => {
	process.env.CHIEF_MEMORY_PRIVATE = "false";
	try {
		const body = (await (await newApp().request("/api/v1/agent/memory/scopes")).json()) as {
			scopes: Array<{ scope: string; kind: string }>;
		};
		assert.ok(!body.scopes.some((row) => row.kind === "chief"), "开关关着 = 不列总管私有");
	} finally {
		delete process.env.CHIEF_MEMORY_PRIVATE;
	}
});

test("主题范围（2026-12-23 分类处置）：列表 / 范围清单 / 四层重建都认 topic:*，开关可回滚", async () => {
	const record = memoryEngine!.remember({
		kind: "fact",
		scope: { type: "topic", name: "local-env" },
		content: "本机 Everything 的 es.exe 装在 D:\\Projects\\apps",
	});
	assert.ok(record.id, "topic 范围应能写入");

	const listed = (await (
		await newApp().request("/api/v1/agent/memory?scope=topic%3Alocal-env&limit=50")
	).json()) as { items: Array<{ id: string }> };
	assert.ok(
		listed.items.some((item) => item.id === record.id),
		"列表应能按 topic 范围读",
	);

	const scopesBody = (await (await newApp().request("/api/v1/agent/memory/scopes")).json()) as {
		scopes: Array<{ scope: string; kind: string; count: number }>;
	};
	const topicRow = scopesBody.scopes.find((row) => row.scope === "topic:local-env");
	assert.ok(topicRow, "范围清单应列出有记忆的主题范围");
	assert.equal(topicRow!.kind, "topic");
	assert.ok(topicRow!.count >= 1);

	const rebuild = await newApp().request("/api/v1/agent/memory/layers/rebuild", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "topic:local-env" }),
	});
	assert.equal(rebuild.status, 200, "四层重建应认 topic 范围");

	process.env.MEMORY_TOPIC_SCOPES = "false";
	try {
		const off = (await (await newApp().request("/api/v1/agent/memory/scopes")).json()) as {
			scopes: Array<{ scope: string }>;
		};
		assert.ok(!off.scopes.some((row) => row.scope.startsWith("topic:")), "开关关着 = 不列主题范围");
	} finally {
		delete process.env.MEMORY_TOPIC_SCOPES;
	}
});
