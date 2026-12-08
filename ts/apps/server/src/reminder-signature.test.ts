import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * listReminders 的签名读时兜底（2026-12-07 A+C）。
 *
 * 真 Harness + 真临时 SQLite（照 partner-self-session.test.ts 的隔离口径）：
 * 旧任务 input.partnerId 为 null 时，listReminders 按建任务会话所属执事解析；
 * 解析不到保持 null（前端显示总管，与执行兜底一致）。不改 durable tasks.record。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-reminder-signature-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.LIFEDIARY_DB_PATH = join(root, "lifediary.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_GATE_AUDIT_PATH = join(root, "gate-blocks.jsonl");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.MEMORY_ENABLED = "false";
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.CHIEF_PARTNER = "false";
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.COMPANIONS_ENABLED = "true";
process.env.LLM_PROVIDER = "faux";
process.env.PROVIDERS_CONFIG = "false";

const { installRealPartnerAgentPort } = await import("./agent-port.test-support.ts");
installRealPartnerAgentPort();
const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { openOrCreateChat } = await import("@lifediary/agent/agent/session-open.ts");
const { addReminder, listReminders } = await import("@lifediary/agent/agent/session-transcript.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");

const store = partnersStore();
const partner = store.create("旧任务签名执事");

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 没开过 */
	}
	try {
		store.close();
	} catch {
		/* 没开过 */
	}
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* Windows 句柄延迟释放：留给系统清 */
	}
});

test("listReminders：旧任务 partnerId=null 时会话可解析 → 返回该执事；不可解析 → null", async () => {
	const linked = await openOrCreateChat("test-reminder-linked");
	const plain = await openOrCreateChat("test-reminder-plain");
	store.linkSession({
		partnerId: partner.id,
		role: "canonical",
		routeKey: "canonical",
		sessionId: linked.internalId,
	});

	const at = Date.now() + 60 * 60 * 1000;
	await addReminder(linked, {
		text: "旧任务-会话可解析",
		at,
		partnerId: null,
		reminderId: "test-old-linked",
	});
	await addReminder(plain, {
		text: "旧任务-会话不可解析",
		at,
		partnerId: null,
		reminderId: "test-old-plain",
	});

	const byId = new Map((await listReminders()).map((item) => [item.reminderId, item]));
	assert.equal(byId.get("test-old-linked")?.partnerId, partner.id);
	assert.equal(byId.get("test-old-plain")?.partnerId, null);
});
