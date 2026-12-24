import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * 一致性检查（2026-12-24）：跨库孤儿晋升建议 + 磁盘派生 md 与库内快照 hash 核对。
 * 真开记忆库 + 临时目录隔离，不碰 `.data/`。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-memory-consistency-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.MEMORY_RENDERED_DIR = join(root, "memory", "rendered");
process.env.MEMORY_PROPOSALS_PATH = join(root, "memory-proposals.json");
process.env.MEMORY_CONSOLIDATE_DIFF_PATH = join(root, "memory-consolidate-diff.json");
process.env.LIFEDIARY_DB_PATH = join(root, "lifediary.sqlite");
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
const { insertPendingPromotion } = await import("./promotion-store.ts");
const { checkPromotionOrphans, verifyLayersOnDisk } = await import("./memory-consistency.ts");
const { rebuildMemoryLayers, INJECT_FILE, memoryScopeRenderDir } = await import("./memory-layers.ts");

test("跨库引用：指向已不存在记忆的晋升建议记为孤儿；清理开关打开后置 stale", () => {
	const engine = memoryEngine!;
	const real = engine.remember({ kind: "fact", scope: { type: "global" }, content: "真实存在的一条" });
	insertPendingPromotion({
		scope: "global",
		sourceId: real.id,
		sourceKind: "fact",
		targetKind: "preference",
		content: "真实源",
		evidence: {},
	});
	const orphanId = insertPendingPromotion({
		scope: "global",
		sourceId: "no-such-memory-id",
		sourceKind: "fact",
		targetKind: "preference",
		content: "孤儿源",
		evidence: {},
	});

	const report = checkPromotionOrphans(engine);
	assert.equal(report.orphanSource.length, 1, "一条孤儿源引用");
	assert.equal(report.orphanSource[0]!.id, orphanId);
	assert.equal(report.cleaned, 0, "默认不清理");

	const cleaned = checkPromotionOrphans(engine, { cleanup: true });
	assert.equal(cleaned.cleaned, 1, "清理开关打开后置 stale");
});

test("派生核对：重算后磁盘 md 与库内快照一致；正文被改后报 hash 不一致", () => {
	const engine = memoryEngine!;
	engine.remember({ kind: "fact", scope: { type: "global" }, content: "派生核对测试事实" });
	rebuildMemoryLayers("global");

	const ok = verifyLayersOnDisk("global", engine);
	assert.equal(ok.checked, 5, "五个注入快照都核对");
	assert.deepEqual(ok.mismatches, [], "重算后无不一致");

	// 篡改 alignment.md 正文（保留只读头），hash 应对不上。
	const dir = memoryScopeRenderDir("global");
	const path = join(dir, "inject", INJECT_FILE.alignment);
	assert.ok(existsSync(path));
	const markdown = readFileSync(path, "utf8");
	writeFileSync(path, markdown.replace(/（暂无沟通与相处偏好）|^- .*$/m, "被手工改过的正文"), "utf8");

	const broken = verifyLayersOnDisk("global", engine);
	assert.ok(broken.mismatches.some((item) => item.section === "alignment" && item.reason === "hash_mismatch"), "正文不一致被识别");
});
