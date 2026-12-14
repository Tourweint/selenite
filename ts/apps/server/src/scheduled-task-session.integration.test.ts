import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ResolvedChat } from "@lifediary/agent/agent/shared.ts";

/**
 * 定时任务专用会话集成测试（2026-12-14，方案 §9.3）。
 *
 * 真 Harness + 临时 SQLite + `LLM_PROVIDER=faux`：
 *   - run_now 形状：任务 owner 是普通会话 → entry 落在 owner，canonical 0 新增；
 *   - 无可用会话（owner=canonical）→ 首跑建 sched-chief-*，第二次复用同一条；
 *   - deliver：下一次任务行的 conversationId = 解析出的落点内部 id；
 *   - 回滚开关 false → 不建任务会话、下一次任务行不绑定。
 * 全程不碰仓库 `.data/` 与 live 服务。
 */

const root = mkdtempSync(join(tmpdir(), "lifediary-scheduled-session-"));
process.env.AGENT_DB_PATH = join(root, "agent.sqlite");
process.env.LIFEDIARY_DB_PATH = join(root, "lifediary.sqlite");
process.env.AGENT_CHAT_META_PATH = join(root, "chat-meta.json");
process.env.AGENT_APPROVALS_PATH = join(root, "approvals.json");
process.env.AGENT_POLICY_PATH = join(root, "policy.json");
process.env.AGENT_GATE_AUDIT_PATH = join(root, "gate-blocks.jsonl");
process.env.AGENT_FLAGS_PATH = join(root, "agent-flags.json");
process.env.PARTNERS_DB_PATH = join(root, "partners.sqlite");
process.env.PARTNER_HOMES_ROOT = join(root, "partner-homes");
process.env.PARTNER_CWD_WORKSPACE = "false";
process.env.PROJECTS_DB_PATH = join(root, "projects.sqlite");
process.env.MEMORY_ENABLED = "false";
process.env.COMPANIONS_ENABLED = "true";
process.env.CHIEF_PARTNER = "true";
process.env.LLM_PROVIDER = "faux";
process.env.PROVIDERS_CONFIG = "false";
process.env.LLM_API_KEY = "";
process.env.CHANCELLOR_ENABLED = "false";
process.env.CHANCELLOR_WORK_ROOT = join(root, "chancellor");
process.env.SCHEDULED_TASK_SESSION = "";

const { installRealPartnerAgentPort } = await import("./agent-port.test-support.ts");
installRealPartnerAgentPort();
const { installRealAgentDelegationPort } = await import("./agent-delegation-port.test-support.ts");
installRealAgentDelegationPort();

const { CTX } = await import("@lifediary/agent/agent/shared.ts");
const { openChat, openOrCreateChat } = await import("@lifediary/agent/agent/session-open.ts");
const { addReminder, reminderTaskById } = await import(
	"@lifediary/agent/agent/session-transcript.ts"
);
const { liveScheduledTasksIn, resolveNewScheduledTaskOwner } = await import(
	"@lifediary/agent/scheduled-task-owner.ts"
);
const { ensureChiefPartner } = await import("@lifediary/agent/partner-rows.ts");
const { partnersStore } = await import("@lifediary/agent/partner-rows.ts");
const { recordReminderRun, listReminderRuns } = await import("./reminder-runs.ts");
const {
	installScheduledRunHandler,
} = await import("./scheduled-run-handler.ts");
const { invokeScheduledRun, setScheduledRunHandler } = await import(
	"./scheduled-run-deliverer.ts"
);
const { ReminderTask } = await import("./reminder.ts");
const lifecycle = await import("@lifediary/agent/agent/lifecycle.ts");

const store = partnersStore();
ensureChiefPartner("测试总管 SOUL");
installScheduledRunHandler();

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

function entryCount(chat: ResolvedChat): Promise<number> {
	return chat.conversation.context(CTX).then((view) => view.entries.length);
}

test("run_now 形状：任务建在普通会话里 → entry 落那条会话，canonical 0 新增", async () => {
	const owner = await openOrCreateChat("test-owner-plain");
	const canonical = await openOrCreateChat("partner-chief");
	if (!store.findSessionLink("chief", "canonical", "canonical")) {
		store.linkSession({
			partnerId: "chief",
			role: "canonical",
			routeKey: "canonical",
			sessionId: canonical.internalId,
		});
	}
	const canonicalBefore = await entryCount(canonical);
	const ownerBefore = await entryCount(owner);

	const at = Date.now() + 60_000;
	await addReminder(owner, {
		text: "每周复盘一次",
		at,
		repeat: "weekly",
		weekdays: [0],
		partnerId: null,
		reminderId: "integration-owner",
		enabled: true,
		visibility: "visible",
	});

	const result = await invokeScheduledRun({
		conversationId: owner.internalId,
		partnerId: null,
		text: "每周复盘一次",
		visible: true,
		reminderId: "integration-owner",
	});
	assert.ok(result, "handler 已装配");
	assert.equal(result.ok, true);
	assert.equal(result.conversationId, owner.externalId, "落任务自己的会话");

	const ownerAfter = await entryCount(owner);
	const canonicalAfter = await entryCount(canonical);
	assert.ok(ownerAfter > ownerBefore, "owner 会话有新增 entry");
	assert.equal(canonicalAfter, canonicalBefore, "canonical 0 新增");

	recordReminderRun({
		reminderId: "integration-owner",
		partnerId: null,
		conversationId: result.conversationId ?? null,
		trigger: "manual",
		status: result.ok ? "success" : "failed",
		at,
		summary: result.text,
	});
	const run = listReminderRuns("integration-owner", 1)[0];
	assert.equal(run?.conversationId, owner.externalId);
});

test("无可用会话（owner=canonical）→ 首跑建 sched-chief-*，第二次复用同一条；canonical 0 新增", async () => {
	const canonical = await openOrCreateChat("partner-chief");
	if (!store.findSessionLink("chief", "canonical", "canonical")) {
		store.linkSession({
			partnerId: "chief",
			role: "canonical",
			routeKey: "canonical",
			sessionId: canonical.internalId,
		});
	}
	const canonicalBefore = await entryCount(canonical);
	const at = Date.now() + 60_000;
	await addReminder(canonical, {
		text: "设置页新建的任务",
		at,
		repeat: "daily",
		partnerId: null,
		reminderId: "integration-canonical",
		enabled: true,
		visibility: "visible",
	});

	const first = await invokeScheduledRun({
		conversationId: canonical.internalId,
		partnerId: null,
		text: "设置页新建的任务",
		visible: true,
		reminderId: "integration-canonical",
	});
	assert.equal(first?.ok, true);
	assert.equal(first?.conversationId, "sched-chief-integration-canonical");
	const taskChat = await openOrCreateChat("sched-chief-integration-canonical");
	const firstCount = await entryCount(taskChat);
	assert.ok(firstCount > 0, "首跑 entry 落任务会话");

	const second = await invokeScheduledRun({
		conversationId: canonical.internalId,
		partnerId: null,
		text: "设置页新建的任务",
		visible: true,
		reminderId: "integration-canonical",
	});
	assert.equal(second?.conversationId, first?.conversationId, "第二次复用同一条任务会话");
	assert.ok((await entryCount(taskChat)) > firstCount, "第二次也写同一条会话");
	assert.equal(await entryCount(canonical), canonicalBefore, "canonical 0 新增");
});

test("deliver：下一次任务行绑定到解析出的落点内部 id，reminderId / input 不变", async () => {
	const owner = await openOrCreateChat("test-bind-owner");
	const created: Array<{ input: Record<string, unknown>; options: Record<string, unknown> }> = [];
	const inputs: Array<Record<string, unknown>> = [];
	setScheduledRunHandler(async (input) => {
		inputs.push(input as unknown as Record<string, unknown>);
		return { ok: true, text: "ok", conversationId: input.landing?.externalId };
	});

	// deliver 真实发生在 at 已到点之后；用过去时间才能验证下一次 at 推进。
	const at = Date.now() - 60_000;
	const deliverTask = ReminderTask.definition.phases.deliver as unknown as (
		task: unknown,
		runtime: unknown,
		context: unknown,
	) => Promise<void>;
	const runtime = {
		taskId: 9001,
		conversationId: owner.internalId,
		commit: async (change: (tx: unknown, current: unknown) => Promise<unknown>) => {
			await change(
				{
					appendEntry: async () => undefined,
					createTask: async (
						_task: unknown,
						input: Record<string, unknown>,
						options: Record<string, unknown>,
					) => {
						created.push({ input, options });
						return 9002;
					},
				},
				{},
			);
		},
	};
	await deliverTask(
		{
			input: {
				text: "绑定测试",
				at,
				repeat: "daily",
				partnerId: null,
				reminderId: "integration-bind",
				enabled: true,
				visibility: "visible",
			},
			state: { phase: "deliver" },
		},
		runtime,
		{},
	);
	assert.equal(created.length, 1, "周期任务排下一次");
	const nextOptions = created[0]!.options as { conversationId?: number };
	assert.equal(nextOptions.conversationId, owner.internalId, "下一次任务行绑到 owner 会话");
	assert.equal(created[0]!.input.reminderId, "integration-bind", "reminderId 不变");
	assert.notEqual(created[0]!.input.at, at, "at 已推进");
	assert.equal(inputs[0]?.landingResolved, true, "deliver 已解析过，handler 不重复解析");
	assert.equal(
		(inputs[0]?.landing as { internalId?: number } | undefined)?.internalId,
		owner.internalId,
	);
});

test("deliver：owner=canonical 时下一次任务行绑到新建的 sched-chief-*，两次解析同一条", async () => {
	const canonical = await openOrCreateChat("partner-chief");
	if (!store.findSessionLink("chief", "canonical", "canonical")) {
		store.linkSession({
			partnerId: "chief",
			role: "canonical",
			routeKey: "canonical",
			sessionId: canonical.internalId,
		});
	}
	const created: Array<{ options: { conversationId?: number } }> = [];
	setScheduledRunHandler(async (input) => ({
		ok: true,
		text: "ok",
		conversationId: input.landing?.externalId,
	}));
	const deliverTask = ReminderTask.definition.phases.deliver as unknown as (
		task: unknown,
		runtime: unknown,
		context: unknown,
	) => Promise<void>;
	const taskInput = {
		text: "canonical 绑定测试",
		at: Date.now() + 60_000,
		repeat: "daily",
		partnerId: null,
		reminderId: "integration-bind-canonical",
		enabled: true,
		visibility: "visible",
	};
	const runDeliver = async (taskId: number) => {
		await deliverTask(
			{ input: taskInput, state: { phase: "deliver" } },
			{
				taskId,
				conversationId: canonical.internalId,
				commit: async (change: (tx: unknown, current: unknown) => Promise<unknown>) => {
					await change(
						{
							appendEntry: async () => undefined,
							createTask: async (
								_task: unknown,
								_input: unknown,
								options: { conversationId?: number },
							) => {
								created.push({ options });
								return 1;
							},
						},
						{},
					);
				},
			},
			{},
		);
	};
	await runDeliver(9101);
	const sched = await openOrCreateChat("sched-chief-integration-bind-canonical");
	assert.equal(created[0]?.options.conversationId, sched.internalId);
	await runDeliver(9102);
	assert.equal(created[1]?.options.conversationId, sched.internalId, "第二次复用同一内部 id");
});

test("durable 探针：在 A 会话事务里创建 owner=B 的下一次任务行（方案 §4.5）", async () => {
	const a = await openOrCreateChat("test-probe-owner-a");
	const b = await openOrCreateChat("test-probe-landing-b");
	const id = await a.conversation.commit(
		(tx) =>
			tx.createTask(
				ReminderTask,
				{
					text: "跨会话探针",
					at: Date.now() + 3_600_000,
					repeat: "daily",
					reminderId: "probe-cross-conversation",
					enabled: true,
					visibility: "hidden",
				},
				{
					ownership: { kind: "conversation" },
					conversationId: b.internalId as never,
				},
			),
		CTX,
	);
	const task = await reminderTaskById(Number(id));
	assert.ok(task, "任务行已创建");
	assert.equal(task.conversationId, b.internalId, "owner 已写到新的落点会话");
	assert.equal(task.reminderId, "probe-cross-conversation");
});

test("回滚开关 false：不建任务会话、下一次任务行不绑定", async () => {
	const canonical = await openOrCreateChat("partner-chief");
	if (!store.findSessionLink("chief", "canonical", "canonical")) {
		store.linkSession({
			partnerId: "chief",
			role: "canonical",
			routeKey: "canonical",
			sessionId: canonical.internalId,
		});
	}
	process.env.SCHEDULED_TASK_SESSION = "false";
	try {
		const created: Array<{ options: { conversationId?: number } }> = [];
		setScheduledRunHandler(async () => ({ ok: true, text: "legacy", conversationId: "partner-chief" }));
		const deliverTask = ReminderTask.definition.phases.deliver as unknown as (
			task: unknown,
			runtime: unknown,
			context: unknown,
		) => Promise<void>;
		await deliverTask(
			{
				input: {
					text: "回滚测试",
					at: Date.now() + 60_000,
					repeat: "daily",
					partnerId: null,
					reminderId: "integration-rollback",
					enabled: true,
					visibility: "visible",
				},
				state: { phase: "deliver" },
			},
			{
				taskId: 9201,
				conversationId: canonical.internalId,
				commit: async (change: (tx: unknown, current: unknown) => Promise<unknown>) => {
					await change(
						{
							appendEntry: async () => undefined,
							createTask: async (
								_task: unknown,
								_input: unknown,
								options: { conversationId?: number },
							) => {
								created.push({ options });
								return 1;
							},
						},
						{},
					);
				},
			},
			{},
		);
		assert.equal(created[0]?.options.conversationId, undefined, "回滚不绑定下一次任务行");
		assert.equal(await openChat("sched-chief-integration-rollback"), null, "回滚不建任务会话");
	} finally {
		process.env.SCHEDULED_TASK_SESSION = "";
	}
});

test("同一会话建第二个任务 → 新任务另开专用会话，各自 owner 正确", async () => {
	const conversation = await openOrCreateChat("test-two-reminders");
	const at = Date.now() + 60_000;
	const firstId = await addReminder(conversation, {
		text: "第一个任务",
		at,
		repeat: "daily",
		partnerId: null,
		reminderId: "two-reminders-a",
		enabled: true,
		visibility: "visible",
	});

	const owner = await resolveNewScheduledTaskOwner(conversation.internalId, {
		reminderId: "two-reminders-b",
		partnerId: null,
		text: "第二个任务",
	});
	assert.equal(owner.created, true, "已有另一个 live 任务 → 另开专用会话");
	assert.ok(owner.chat, "返回新建的会话");
	assert.notEqual(owner.conversationId, conversation.internalId, "不是原会话");
	assert.equal(owner.chat?.externalId, "sched-chief-two-reminders-b", "总管专用会话外部 id");

	const secondId = await addReminder(owner.chat!, {
		text: "第二个任务",
		at,
		repeat: "daily",
		partnerId: null,
		reminderId: "two-reminders-b",
		enabled: true,
		visibility: "visible",
	});

	const first = await reminderTaskById(firstId);
	const second = await reminderTaskById(secondId);
	assert.equal(first?.conversationId, conversation.internalId, "第一个任务留在原会话");
	assert.equal(second?.conversationId, owner.conversationId, "第二个任务归新会话");
	assert.deepEqual(
		(await liveScheduledTasksIn(conversation.internalId)).map((task) => task.reminderId),
		["two-reminders-a"],
		"原会话只有第一个任务",
	);
	assert.deepEqual(
		(await liveScheduledTasksIn(owner.conversationId)).map((task) => task.reminderId),
		["two-reminders-b"],
		"新会话只装第二个任务",
	);
});

test("不同会话各建一个 → 都留在各自会话；同一 reminderId 重排不另开", async () => {
	const left = await openOrCreateChat("test-owner-left");
	const right = await openOrCreateChat("test-owner-right");
	const at = Date.now() + 60_000;
	await addReminder(left, {
		text: "左边任务",
		at,
		repeat: "daily",
		partnerId: null,
		reminderId: "left-one",
		enabled: true,
		visibility: "visible",
	});
	await addReminder(right, {
		text: "右边任务",
		at,
		repeat: "daily",
		partnerId: null,
		reminderId: "right-one",
		enabled: true,
		visibility: "visible",
	});

	assert.equal(
		(await resolveNewScheduledTaskOwner(left.internalId, {
			reminderId: "left-two",
			partnerId: null,
			text: "左边第二个任务",
		})).created,
		true,
		"左边已有另一个任务 → 另开",
	);
	assert.equal(
		(await resolveNewScheduledTaskOwner(right.internalId, {
			reminderId: "right-one",
			partnerId: null,
			text: "右边同一任务重排",
		})).created,
		false,
		"同一 reminderId 的重排不算另一个任务",
	);
});

test("第二个任务创建失败不污染第一个任务", async () => {
	const conversation = await openOrCreateChat("test-second-failure");
	const at = Date.now() + 60_000;
	const firstId = await addReminder(conversation, {
		text: "先建好的任务",
		at,
		repeat: "daily",
		partnerId: null,
		reminderId: "failure-first",
		enabled: true,
		visibility: "visible",
	});
	const owner = await resolveNewScheduledTaskOwner(conversation.internalId, {
		reminderId: "failure-second",
		partnerId: null,
		text: "第二个任务",
	});
	assert.equal(owner.created, true);
	const broken = {
		internalId: owner.conversationId,
		externalId: owner.chat?.externalId,
		conversation: {
			commit: async () => {
				throw new Error("injected create failure");
			},
		},
	};
	await assert.rejects(
		() =>
			addReminder(broken as never, {
				text: "第二个任务",
				at,
				repeat: "daily",
				partnerId: null,
				reminderId: "failure-second",
				enabled: true,
				visibility: "visible",
			}),
		/injected create failure/,
	);
	const first = await reminderTaskById(firstId);
	assert.equal(first?.live, true, "第一个任务仍然 live");
	assert.equal(first?.conversationId, conversation.internalId, "第一个任务 owner 未变");
	assert.deepEqual(
		(await liveScheduledTasksIn(conversation.internalId)).map((task) => task.reminderId),
		["failure-first"],
		"原会话仍只有第一个任务",
	);
});
