import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/**
 * set_reminder 签名（2026-12-07 A+C）。
 *
 * 钉两件：从执事会话建任务会把该执事写进 input.partnerId；普通会话兜底 chief。
 * 两路都必须带非空 reminderId（否则列表按 legacy-<taskId> 归组、执行历史记不上）。
 * 不跑模型、不碰仓库 .data：执事库与 flags 全在临时目录。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-scheduler-tools-"));
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.LIFEDIARY_DB_PATH = join(root, "lifediary.sqlite");
process.env.MEMORY_ENABLED = "false";
process.env.COMPANIONS_ENABLED = "true";
process.env.LLM_PROVIDER = "faux";

const { createSetReminderTool } = await import("./scheduler-tools.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
// 2026-12-14：set_reminder 现在会读 durable 的 live 任务（同一会话第二个任务另开会话），
// 需要真实的两个 port 才能打开 Harness；收尾时先关 Harness 再删临时目录（Windows 句柄）。
const { installRealPartnerAgentPort } = await import("./agent-port.test-support.ts");
installRealPartnerAgentPort();
const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");

const TOOL = createSetReminderTool();
const AT = "2030-01-01T08:00:00+08:00";
const NOW = 1_800_000_000_000;

interface CapturedTask {
	input: {
		partnerId?: string | null;
		reminderId?: string;
		text: string;
		at: number;
	};
}

async function createReminder(conversationId: number): Promise<CapturedTask> {
	const captured: CapturedTask[] = [];
	const api = {
		conversationId,
		now: () => NOW,
		commit: async (change: (tx: unknown) => unknown) =>
			change({
				createTask: (_task: unknown, input: CapturedTask["input"]) => {
					captured.push({ input });
					return 1;
				},
			}),
	};
	const result = (await TOOL.execute({ text: "喝茶", at: AT } as never, api as never, {} as never)) as {
		output?: Array<{ type: string; text?: string }>;
	};
	const text = (result.output ?? [])
		.map((item) => (item.type === "text" ? item.text ?? "" : ""))
		.join("");
	const parsed = JSON.parse(text) as { ok: boolean; data?: { message?: string } };
	assert.equal(parsed.ok, true, `set_reminder 应成功：${text}`);
	assert.equal(captured.length, 1, "成功路径应提交一次 createTask");
	return captured[0]!;
}

const store = partnersStore();
const linkedPartner = store.create("签名测试执事");
store.linkSession({
	partnerId: linkedPartner.id,
	role: "canonical",
	routeKey: "canonical",
	sessionId: 9001,
});

after(async () => {
	try {
		await lifecycle.closeHarnessForMaintenance();
	} catch {
		/* 没开过 */
	}
	try {
		store.close();
	} catch {
		/* 已关 */
	}
	rmSync(root, { recursive: true, force: true });
});

test("set_reminder：执事会话建任务 → partnerId 是该执事，reminderId 非空", async () => {
	const task = await createReminder(9001);
	assert.equal(task.input.partnerId, linkedPartner.id);
	assert.equal(typeof task.input.reminderId, "string");
	assert.ok((task.input.reminderId ?? "").length > 0, "reminderId 必须非空");
});

test("set_reminder：普通会话建任务 → partnerId 兜底 chief，reminderId 非空", async () => {
	const task = await createReminder(9002);
	assert.equal(task.input.partnerId, "chief");
	assert.equal(typeof task.input.reminderId, "string");
	assert.ok((task.input.reminderId ?? "").length > 0, "reminderId 必须非空");
});

test("set_reminder：多次创建 reminderId 不重复", async () => {
	const first = await createReminder(9002);
	const second = await createReminder(9002);
	assert.notEqual(first.input.reminderId, second.input.reminderId);
});
