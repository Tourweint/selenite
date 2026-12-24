import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * 记忆四层 API（2026-12-23）：注入快照 / 每日原始层 / 主题画像 / 统计 / 提升共享 / 项目记忆只读。
 * 真挂 Hono + 真记忆库（临时目录，不碰 .data/）。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-memory-layers-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.MEMORY_RENDERED_DIR = join(root, "memory", "rendered");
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
process.env.USER_PROFILE_PATH = join(root, "user-profile.md");
process.env.LLM_PROVIDER = "faux";
process.env.MEMORY_ENABLED = "true";
process.env.MEMORY_BANK_PATH = join(root, "memory-bank.json");
process.env.PERSONA_MEMORY_ASK = "";
process.env.MEMORY_EXTRACT = "rule";
process.env.CHANCELLOR_ENABLED = "false";
process.env.COMPANIONS_ENABLED = "false";
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
writeFileSync(process.env.USER_PROFILE_PATH, "我是测试用户，来自测试。" , "utf8");

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
const { Hono } = await import("hono");
const { mountMemoryApi } = await import("./memory-api.ts");
const { memoryEngine } = await import("@lifediary/agent/agent/assist.ts");

function newApp(enabled = true) {
	const app = new Hono();
	mountMemoryApi(app, { enabled });
	return app;
}

test("四层 API：重算生成快照 / 画像 / 每日文件，并可只读浏览", async () => {
	const engine = memoryEngine!;
	const contract = engine.remember({ kind: "contract", scope: { type: "global" }, content: "先给结论再展开", source: "promoted" });
	engine.remember({ kind: "preference", scope: { type: "global" }, content: "一次只问一个问题" });
	const entity = engine.remember({ kind: "entity", scope: { type: "global" }, content: "豆豆是一只猫" });
	engine.remember({
		kind: "impression",
		scope: { type: "global" },
		content: JSON.stringify({ subject: "owner", text: "主人喜欢安静" }),
	});
	const app = newApp();

	const rebuild = await app.request("/api/v1/agent/memory/layers/rebuild", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	assert.equal(rebuild.status, 200);
	const rebuilt = (await rebuild.json()) as { ok: boolean; snapshotCount: number; profileCount: number; dailyFiles: number; dir: string };
	assert.equal(rebuilt.snapshotCount, 5);
	assert.ok(rebuilt.profileCount >= 1);
	assert.ok(rebuilt.dailyFiles >= 1);

	const memoryMd = readFileSync(join(process.env.MEMORY_RENDERED_DIR!, "inject", "MEMORY.md"), "utf8");
	assert.match(memoryMd, /只读派生快照/);
	assert.match(memoryMd, /先给结论再展开/);
	assert.match(memoryMd, /豆豆是一只猫/);
	const userMd = readFileSync(join(process.env.MEMORY_RENDERED_DIR!, "inject", "USER.md"), "utf8");
	assert.match(userMd, /我是测试用户/);

	const injectRes = await app.request("/api/v1/agent/memory/inject?scope=global");
	assert.equal(injectRes.status, 200);
	const inject = (await injectRes.json()) as {
		ok: boolean;
		renderedDir: string;
		snapshots: Array<{ section: string; contentMd: string; sourceCount: number; estimatedTokens: number }>;
	};
	assert.equal(inject.snapshots.length, 5);
	assert.equal(inject.renderedDir, process.env.MEMORY_RENDERED_DIR);
	const memorySnap = inject.snapshots.find((item) => item.section === "memory")!;
	assert.ok(memorySnap.sourceCount >= 2 && memorySnap.estimatedTokens > 0);
	// 2026-12-24：偏好归 alignment 快照承载，MEMORY 快照不再单列偏好。
	const alignSnap = inject.snapshots.find((item) => item.section === "alignment")!;
	assert.ok(alignSnap.contentMd.includes("一次只问一个问题"));
	assert.ok(!memorySnap.contentMd.includes("一次只问一个问题"));

	const dailyListRes = await app.request("/api/v1/agent/memory/daily?scope=global");
	const dailyList = (await dailyListRes.json()) as { days: Array<{ date: string; count: number }> };
	assert.ok(dailyList.days.length >= 1);
	const day = dailyList.days[0]!.date;
	assert.ok(existsSync(join(process.env.MEMORY_RENDERED_DIR!, "daily", `${day}.md`)), "每日 md 已落盘");
	const dayRes = await app.request(`/api/v1/agent/memory/daily/${day}?scope=global`);
	assert.equal(dayRes.status, 200);
	const dayBody = (await dayRes.json()) as { items: Array<{ id: string; kind: string; status: string }> };
	assert.ok(dayBody.items.some((item) => item.kind === "contract" && item.status === "active"));

	const profilesRes = await app.request("/api/v1/agent/memory/profiles?scope=global");
	const profilesBody = (await profilesRes.json()) as {
		profiles: Array<{ category: string; subjectKey: string; derivedFrom: string[]; status: string }>;
	};
	assert.ok(profilesBody.profiles.some((item) => item.category === "people" && item.subjectKey === "owner"));

	const statsRes = await app.request("/api/v1/agent/memory/stats?scope=global");
	const stats = (await statsRes.json()) as {
		ok: boolean;
		claims: { total: number; active: number; superseded: number; byKind: Record<string, number> };
		profiles: { active: number; stale: number };
		lastSnapshotAt: string | null;
	};
	assert.equal(stats.claims.total, 4);
	assert.equal(stats.claims.byKind.contract, 1);
	assert.ok(stats.lastSnapshotAt);

	// 源 claim 作废 → 画像标 stale；重算后只从 active 生成。
	const supersede = await app.request(`/api/v1/agent/memory/${encodeURIComponent(entity.id)}/supersede`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({}),
	});
	assert.equal(supersede.status, 200);
	const staleRes = await app.request("/api/v1/agent/memory/profiles?scope=global");
	const staleBody = (await staleRes.json()) as { profiles: Array<{ derivedFrom: string[]; status: string }> };
	const staleProfile = staleBody.profiles.find((item) => item.derivedFrom.includes(entity.id));
	if (staleProfile) assert.equal(staleProfile.status, "stale");
	const rebuild2 = await app.request("/api/v1/agent/memory/layers/rebuild", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ scope: "global" }),
	});
	assert.equal(rebuild2.status, 200);
	const cleanRes = await app.request("/api/v1/agent/memory/profiles?scope=global");
	const cleanBody = (await cleanRes.json()) as { profiles: Array<{ derivedFrom: string[] }> };
	assert.ok(!cleanBody.profiles.some((item) => item.derivedFrom.includes(entity.id)));
	assert.ok(contract.id);
});

test("四层 API：执事私有记忆手动提升为共享，幂等且保留原记录", async () => {
	const engine = memoryEngine!;
	const priv = engine.remember({
		kind: "preference",
		scope: { type: "partner", id: "p-layer" },
		content: "不喜欢被追问太多",
		quote: "别一直问",
		sourceRef: "conversation:c1#turn:2",
	});
	const pub = engine.remember({ kind: "fact", scope: { type: "global" }, content: "已经在共享里的一条" });
	const app = newApp();

	const first = await app.request(`/api/v1/agent/memory/${encodeURIComponent(priv.id)}/promote-shared`, { method: "POST" });
	assert.equal(first.status, 200);
	const firstBody = (await first.json()) as { ok: boolean; existing: boolean; record: { scope: string; content: string; promotedFrom: string } };
	assert.equal(firstBody.ok, true);
	assert.equal(firstBody.existing, false);
	assert.equal(firstBody.record.scope, "global");
	assert.equal(firstBody.record.promotedFrom, priv.id);
	assert.equal(engine.getRecord(priv.id)?.scope, "partner:p-layer", "原执事私有记录不动");

	const second = await app.request(`/api/v1/agent/memory/${encodeURIComponent(priv.id)}/promote-shared`, { method: "POST" });
	assert.equal(second.status, 200);
	assert.equal(((await second.json()) as { existing: boolean }).existing, true);

	const notPrivate = await app.request(`/api/v1/agent/memory/${encodeURIComponent(pub.id)}/promote-shared`, { method: "POST" });
	assert.equal(notPrivate.status, 400);
	assert.equal(((await notPrivate.json()) as { error: string }).error, "not_private");

	const missing = await app.request("/api/v1/agent/memory/no-such-id/promote-shared", { method: "POST" });
	assert.equal(missing.status, 404);
});

test("四层 API：非法 scope 400；项目记忆只读端点可用；记忆关闭 404", async () => {
	const app = newApp();
	const badScope = await app.request("/api/v1/agent/memory/inject?scope=__imported__");
	assert.equal(badScope.status, 400);
	const badDate = await app.request("/api/v1/agent/memory/daily/not-a-date?scope=global");
	assert.equal(badDate.status, 400);
	const projectDocs = await app.request("/api/v1/agent/memory/project-docs");
	assert.equal(projectDocs.status, 200);
	const body = (await projectDocs.json()) as { ok: boolean; projects: unknown[] };
	assert.equal(body.ok, true);
	assert.ok(Array.isArray(body.projects));

	const off = newApp(false);
	const disabled = await off.request("/api/v1/agent/memory/inject?scope=global");
	assert.equal(disabled.status, 404);
});