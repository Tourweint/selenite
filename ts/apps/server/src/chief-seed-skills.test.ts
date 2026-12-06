import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * 总管首次播种的角色默认技能（2026-11-26）。
 *
 * 钉两件：① 首次创建总管 → `partners.chief` 覆盖层开出 writing_plan / memory_import；
 * ② 之后用户手动关掉，再启动不补（不是每次启动都强推）。
 * 临时目录，不碰真实 .data；先钉 env 再动态 import（assist 模块顶层会建库/建技能库）。
 */
const root = mkdtempSync(join(tmpdir(), "lifediary-chief-skills-"));
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "homes");
process.env.AGENT_SKILLS_STATE_PATH = join(root, "skills-state.json");
process.env.COMPANIONS_ENABLED = "true";
process.env.LLM_PROVIDER = "faux";
process.env.MEMORY_ENABLED = "false";
process.env.CHANCELLOR_ENABLED = "false";
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.AGENT_SSE_SEQ_DB_PATH = join(root, "chat-events.sqlite");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.MEMORY_DB_PATH = join(root, "memory.db");
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.PROVIDERS_PATH = join(root, "providers.json");
process.env.DELEGATIONS_DB_PATH = join(root, "delegations.sqlite");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");

const { seedChiefPartner } = await import("@lifediary/agent/agent/assist.ts");
const { getSkillState } = await import("@lifediary/skills");
const { CHIEF_PARTNER_ID } = await import("@lifediary/agent/partner-contract.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");

after(() => {
	partnersStore().close();
	rmSync(root, { recursive: true, force: true });
});

test("首次播种总管：开出 writing_plan / memory_import；二启不重补已关掉的", () => {
	seedChiefPartner();
	const state = getSkillState();
	assert.equal(state.isEnabledFor(CHIEF_PARTNER_ID, "writing_plan"), true);
	assert.equal(state.isEnabledFor(CHIEF_PARTNER_ID, "memory_import"), true);

	// 用户手动关掉一个
	state.setEnabledFor(CHIEF_PARTNER_ID, "writing_plan", false);
	assert.equal(state.isEnabledFor(CHIEF_PARTNER_ID, "writing_plan"), false);

	// 二次启动（总管已存在）：不补回
	seedChiefPartner();
	assert.equal(state.isEnabledFor(CHIEF_PARTNER_ID, "writing_plan"), false, "存量总管不重补");
	assert.equal(state.isEnabledFor(CHIEF_PARTNER_ID, "memory_import"), true, "没关的保持");
});
