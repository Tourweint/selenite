import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * 建议收口（2026-12-24）：确定性重复自动合并 / 超期 pending 收口 / 开关回滚 / 人物事实归入画像。
 * 真开记忆库 + 临时目录隔离，不碰 `.data/`。env 先于动态 import 设好。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-memory-closure-"));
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
process.env.MEMORY_BANK_PATH = join(root, "memory-bank.json");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.USER_PROFILE_PATH = join(root, "user-profile.md");
process.env.LLM_PROVIDER = "faux";
process.env.MEMORY_ENABLED = "true";
process.env.MEMORY_EXTRACT = "rule";
process.env.CHANCELLOR_ENABLED = "false";
process.env.COMPANIONS_ENABLED = "false";
process.env.PERSONA_MEMORY_ASK = "";
writeFileSync(process.env.USER_PROFILE_PATH, "我是测试用户", "utf8");

const { installRealAgentRuntimePorts } = await import("./agent-runtime-port.test-support.ts");
installRealAgentRuntimePorts();
const { memoryEngine } = await import("@lifediary/agent/agent/assist.ts");
const { applyDeterministicMerges, applyAgingProposals } = await import("./memory-proposal-closure.ts");
const { writePending } = await import("./memory-consolidate-parse-proposal-json.ts");

test("确定性重复：自动合并保留高引用/较新一条，其余取代并留原文档案", () => {
	const engine = memoryEngine!;
	const first = engine.remember({ kind: "fact", scope: { type: "global" }, content: "重复的事实", source: "test" });
	const second = engine.remember({ kind: "fact", scope: { type: "global" }, content: "重复的事实。", source: "test" });

	const result = applyDeterministicMerges(engine, "global");
	assert.equal(result.archived.length, 1, "一条被收编");
	assert.equal(result.documents.length, 1, "原文档案留一份");

	const active = engine.list({ scopes: ["global"] });
	assert.equal(active.length, 1, "只剩一条生效");
	const archived = engine.getRecord(result.archived[0]!);
	assert.ok(archived?.supersededBy, "被收编条目标记取代链");
	const docs = engine.listDocuments({ scopes: ["global"] });
	assert.ok(docs.some((doc) => doc.id === result.documents[0]!), "档案可回查");
	void first;
	void second;
});

test("超期 pending：较旧低引用者归档，建议从待决账摘除", () => {
	const engine = memoryEngine!;
	const oldRecord = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "超期旧记录",
	});
	const fresh = engine.remember({ kind: "fact", scope: { type: "global" }, content: "较新记录" });

	// 待决账：条目生成时间锚点用 60 天前（超过 30 天窗口）。
	writePending(process.env.MEMORY_PROPOSALS_PATH!, {
		global: {
			generatedAt: new Date(Date.now() - 60 * 86_400_000).toISOString(),
			proposals: [
				{
					keepId: fresh.id,
					dropId: oldRecord.id,
					reason: "重复",
					keep: { id: fresh.id, kind: "fact", content: fresh.content, importance: 0.5, createdAt: fresh.createdAt },
					drop: { id: oldRecord.id, kind: "fact", content: oldRecord.content, importance: 0.5, createdAt: oldRecord.createdAt },
				},
			],
		},
	});

	const result = applyAgingProposals(engine, "global", { maxDays: 30 });
	assert.equal(result.archived.length, 1, "一端被归档");
	const archived = engine.getRecord(result.archived[0]!);
	assert.ok(archived?.archivedAt, "旧条目软归档");
	const pendingRaw = JSON.parse(readFileSync(process.env.MEMORY_PROPOSALS_PATH!, "utf8")) as {
		global: { proposals: unknown[] };
	};
	assert.equal(pendingRaw.global.proposals.length, 0, "超期建议清账");
});

test("回滚开关：MEMORY_AUTO_MERGE=false 时不自动收编", () => {
	const engine = memoryEngine!;
	process.env.MEMORY_AUTO_MERGE = "false";
	try {
		const a = engine.remember({ kind: "fact", scope: { type: "global" }, content: "开关关闭的重复甲" });
		const b = engine.remember({ kind: "fact", scope: { type: "global" }, content: "开关关闭的重复甲。" });
		const result = applyDeterministicMerges(engine, "global");
		assert.equal(result.archived.length, 0, "开关关着不收编");
		assert.ok(engine.getRecord(a.id) && engine.getRecord(b.id));
	} finally {
		delete process.env.MEMORY_AUTO_MERGE;
	}
});

test("人物派生：印象主体之外，点名到该主体的事实/情节进 people 画像", () => {
	const engine = memoryEngine!;
	const impression = engine.remember({
		kind: "impression",
		scope: { type: "global" },
		content: JSON.stringify({ subject: "小明", text: "小明很热情" }),
	});
	const fact = engine.remember({
		kind: "fact",
		scope: { type: "global" },
		content: "小明最近在写一个日记 App",
	});
	engine.rebuildLayers("global");
	const profiles = engine.listProfiles("global", "people");
	const person = profiles.find((item) => item.subjectKey === "小明");
	assert.ok(person, "people 画像含小明");
	assert.ok(person!.derivedFrom.includes(impression.id), "印象来源在册");
	assert.ok(person!.derivedFrom.includes(fact.id), "点名到主体的事实进画像");
});
