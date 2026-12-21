/**
 * 档 1 读侧：统一 `readTaskTranscript` 的分类 / 只读分发 / 合并 / 前缀归一化 /
 * 种子 id / taskPlan 从原始 entries 提取 / 失败原因码（2026-12-15）。
 *
 * 全部用临时目录与真 durable 库，不碰真实 `.data`。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { messageIdOf } from "@lifediary/agent/agent/session.ts";
import { foldTranscriptEntries } from "@lifediary/agent/agent/session.ts";
import type { AgentMessage } from "@lifediary/shared";
import { normalizeExecutionUserText, readTaskTranscript } from "./host-transcript.ts";
import { locateTaskSessions } from "./task-transcript-route.ts";
import {
	seedDurableDb,
	seedTicket,
	withEnv,
	withTempDir,
} from "./pool-read.test-support.ts";

function agentMessage(
	messageId: string,
	kind: "progress" | "report" | "question" | "answer",
	body: string,
	at: number,
): AgentMessage {
	return {
		messageId,
		threadId: "t1",
		from: { kind: "worker", id: "t1", name: "工人" },
		to: { kind: "chief", id: "chief", name: "总管" },
		messageKind: kind,
		body,
		status: "delivered",
		createdAt: new Date(at).toISOString(),
	};
}

function withIds(entries: Array<Record<string, unknown>>): EntryRecord[] {
	return entries.map((entry, index) => ({ ...entry, id: index + 1 })) as unknown as EntryRecord[];
}

async function withTemp(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-task-transcript-read-"));
	try {
		await fn(dir);
	} finally {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			/* Windows 句柄延迟释放 */
		}
	}
}

// ── 分类矩阵 ───────────────────────────────────────────────────────────────

test("分类：main / host / pool / external / legacy_display / mixed / foreign / partial / bad", async () => {
	await withTemp(async (dir) => {
		const workRoot = join(dir, "runs");
		seedTicket(workRoot, "T-main", {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 1, store: "main" } }],
		});
		seedTicket(workRoot, "T-host", {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 2, store: "host" } }],
		});
		seedTicket(workRoot, "T-pool", {
			employee: "pool",
			tasks: [{ dir: "01-task", session: { conversationId: 3, poolIndex: 0, store: "pool" } }],
		});
		seedTicket(workRoot, "T-ext", {
			employee: "cli",
			tasks: [{ dir: "01-task", session: { session_id: "sess-1" } }],
		});
		seedTicket(workRoot, "T-legacy", {
			employee: "host",
			tasks: [{ dir: "01-task", session: null, taskMd: false }],
		});
		seedTicket(workRoot, "T-mixed", {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: 1, store: "host" } },
				{ dir: "02-task", session: { conversationId: 2, poolIndex: 0, store: "pool" } },
			],
		});
		seedTicket(workRoot, "T-ext-mixed", {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { session_id: "sess-1" } },
				{ dir: "02-task", session: { conversationId: 1, store: "host" } },
			],
		});
		seedTicket(workRoot, "T-foreign", {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 1, store: "mystery" } }],
		});
		seedTicket(workRoot, "T-partial", {
			employee: "host",
			tasks: [
				{ dir: "01-task", session: { conversationId: 1, store: "host" } },
				{ dir: "02-task", session: null, taskMd: true },
			],
		});
		seedTicket(workRoot, "T-bad", {
			employee: "host",
			tasks: [{ dir: "01-task", session: null, taskMd: false }],
		});
		writeFileSync(
			join(workRoot, "T-bad", "01-task", "session.json"),
			"{坏 json",
			"utf8",
		);

		const main = locateTaskSessions(workRoot, "T-main");
		assert.equal(main.ok, true);
		assert.equal(main.ok && main.store, "main");
		assert.deepEqual(main.ok && main.sessions.map((s) => s.conversationId), [1]);
		assert.equal((locateTaskSessions(workRoot, "T-host") as { store: string }).store, "host");
		assert.equal((locateTaskSessions(workRoot, "T-pool") as { store: string }).store, "pool");
		assert.equal((locateTaskSessions(workRoot, "T-ext") as { store: string }).store, "external");
		assert.equal(
			(locateTaskSessions(workRoot, "T-legacy") as { store: string }).store,
			"legacy_display",
		);
		assert.deepEqual(locateTaskSessions(workRoot, "T-mixed"), {
			ok: false,
			reason: "mixed_store",
		});
		assert.deepEqual(locateTaskSessions(workRoot, "T-ext-mixed"), {
			ok: false,
			reason: "mixed_store",
		});
		assert.deepEqual(locateTaskSessions(workRoot, "T-foreign"), {
			ok: false,
			reason: "foreign_store",
		});
		assert.deepEqual(locateTaskSessions(workRoot, "T-partial"), {
			ok: false,
			reason: "partial_session",
		});
		assert.deepEqual(locateTaskSessions(workRoot, "T-bad"), {
			ok: false,
			reason: "bad_session",
		});
	});
});

// ── 前缀归一化 ─────────────────────────────────────────────────────────────

test("normalizeExecutionUserText：human / chief / partner / [插话] 显示 / [续行] 隐藏", () => {
	assert.deepEqual(normalizeExecutionUserText("[插话]\n换成 A"), {
		kind: "plain",
		text: "[插话]\n换成 A",
	});
	assert.deepEqual(
		normalizeExecutionUserText("[续行]\n预算内自动接轮"),
		{ kind: "hidden", text: "预算内自动接轮" },
	);
	assert.deepEqual(
		normalizeExecutionUserText("[来源] 这条来自「主人」（human），不是主人本人输入。\n\n直派需求"),
		{ kind: "plain", text: "直派需求" },
	);
	assert.deepEqual(normalizeExecutionUserText("[来源] 主人回话：\n\n返工说明"), {
		kind: "plain",
		text: "返工说明",
	});
	assert.deepEqual(
		normalizeExecutionUserText("[来源] 这条来自「总管」（chief），不是主人本人输入。\n\n派活"),
		{ kind: "agent", from: { kind: "chief", id: "chief", name: "总管" }, text: "派活" },
	);
	assert.deepEqual(
		normalizeExecutionUserText("[来源] 这条来自「信使甲」（partner），不是主人本人输入。\n\n执事派单"),
		{ kind: "agent", from: { kind: "partner", id: "", name: "信使甲" }, text: "执事派单" },
	);
	assert.deepEqual(normalizeExecutionUserText("[上报答复·总管] 按 A 继续"), {
		kind: "agent",
		from: { kind: "chief", id: "chief", name: "总管" },
		text: "按 A 继续",
	});
});

test("折叠层 agent.message 带可寻址 id = messageId；pi 消息按种子 id 稳定", () => {
	const entries = withIds([
		{
			kind: "agent.message",
			data: { ...agentMessage("m-fold-1", "report", "报告", 1000), direction: "out" },
		},
		{
			kind: "pi.user",
			model: [{ role: "user", content: "你好", timestamp: 2000 }],
		},
		{
			kind: "pi.assistant",
			model: [{ role: "assistant", content: [{ type: "text", text: "答" }], timestamp: 3000 }],
		},
	]);
	const folded = foldTranscriptEntries("host-7", entries);
	assert.equal(folded[0]!.agent?.messageId, "m-fold-1");
	assert.equal(folded[0]!.id, "m-fold-1");
	assert.equal(folded[1]!.id, messageIdOf("host-7", 2));
	assert.equal(folded[2]!.id, messageIdOf("host-7", 3));
});

// ── main：原始 entries、前缀归一化、taskPlan 完整提取 ───────────────────────

test("main：从原始 entries 读、[插话] 显示、[续行] 隐藏、taskPlan 取最新合法 write_plan 且不被 1200 截断", async () => {
	await withTemp(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "T-main-read";
		seedTicket(workRoot, ticketId, {
			employee: "host",
			tasks: [{ dir: "01-task", session: { conversationId: 1, store: "main" } }],
		});
		const stepText = (index: number) => `第 ${index + 1} 步：${"产出结果".repeat(30)}`;
		const longSteps = Array.from({ length: 30 }, (_, index) => ({
			text: stepText(index),
			status: index === 0 ? "done" : "todo",
		}));
		assert.ok(JSON.stringify({ steps: longSteps }).length > 1200, "计划 JSON 超过 1200 字符");
		const entries = withIds([
			{
				kind: "pi.user",
				model: [{ role: "user", content: "[插话]\n换一条路", timestamp: 1000 }],
			},
			{
				kind: "pi.user",
				model: [{ role: "user", content: "[续行]\n预算内自动接轮", timestamp: 1100 }],
			},
			{
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "call-plan",
								name: "write_plan",
								arguments: { steps: longSteps },
							},
						],
						timestamp: 1200,
					},
				],
			},
			{
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "call-plan-bad",
								name: "write_plan",
								arguments: { steps: [] },
							},
						],
						timestamp: 1300,
					},
				],
			},
			{
				kind: "agent.message",
				data: { ...agentMessage("m-main-report", "report", "结论", 1400), direction: "out" },
			},
			{
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [{ type: "text", text: "收尾" }],
						timestamp: 1500,
					},
				],
			},
		]);
		const result = await readTaskTranscript({
			workRoot,
			ticketId,
			limit: 50,
			deps: { readMainEntries: async () => entries },
		});
		assert.equal(result.ok, true);
		assert.equal(result.ok && result.store, "main");
		const texts = result.ok ? result.messages.map((message) => message.text) : [];
		assert.ok(texts.includes("[插话]\n换一条路"), "[插话] 显示为带徽标的用户行");
		assert.equal(texts.some((text) => text.includes("[续行]")), false, "[续行] 仍隐藏");
		const report = result.ok
			? result.messages.find((message) => message.agent?.messageId === "m-main-report")
			: undefined;
		assert.equal(report?.id, "m-main-report", "agent.message 带 id");
		const plan = result.ok ? result.taskPlan : undefined;
		assert.equal(plan?.steps.length, 30);
		assert.equal(plan?.steps[29]?.text, stepText(29), "完整 30 步不被 steps.args 截断影响");
		assert.equal(plan?.steps[0]?.status, "done");
		assert.equal(plan?.steps[1]?.status, "todo");
	});
});

// ── host：多 task 按 at 合并、不合并展示镜像、taskPlan 跨会话取最新 ──────

test("host：多 task 按 at 稳定合并、不合并主库展示镜像、taskPlan 取最新有效计划", async () => {
	await withTemp(async (dir) => {
		const hostDbDir = join(dir, "worker-host");
		mkdirSync(hostDbDir, { recursive: true });
		const ids = await seedDurableDb(join(hostDbDir, "host.sqlite"), [
			[
				{ kind: "user", text: "[来源] 这条来自「总管」，不是主人本人输入。\n\n任务 1", at: 1000 },
				{
					kind: "toolCall",
					name: "write_plan",
					at: 1500,
					callId: "c1",
					args: { steps: [{ text: "旧计划", status: "doing" }] },
				},
				{ kind: "assistant", text: "A 完成", at: 3000 },
			],
			[
				{ kind: "user", text: "任务 2 开始", at: 1500 },
				{ kind: "assistant", text: "B 完成", at: 2000 },
				{
					kind: "toolCall",
					name: "write_plan",
					at: 3500,
					callId: "c2",
					args: { steps: [{ text: "新计划", status: "done" }] },
				},
			],
		]);
		const workRoot = join(dir, "runs");
		const ticketId = "T-host-read";
		seedTicket(workRoot, ticketId, {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: ids[0]!, store: "host" } },
				{ dir: "02-task", session: { conversationId: ids[1]!, store: "host" } },
			],
		});
		const result = await readTaskTranscript({
			workRoot,
			ticketId,
			hostDbDir,
			deps: {
				// 展示镜像故意给一份：单一事实源下不得并入。
				readMainEntries: async () =>
					withIds([
						{
							kind: "pi.assistant",
							model: [
								{
									role: "assistant",
									content: [{ type: "text", text: "旧展示镜像" }],
									timestamp: 1200,
								},
							],
						},
					]),
			},
		});
		assert.equal(result.ok, true);
		assert.equal(result.ok && result.store, "host");
		assert.deepEqual(
			result.ok
				? result.messages.map((message) => message.text).filter((text) => text !== "")
				: [],
			["任务 1", "任务 2 开始", "B 完成", "A 完成"],
			"正文按 at 稳定合并（工具轮产生空正文 assistant 步骤行不算正文）",
		);
		assert.equal(
			result.ok ? result.messages.some((message) => message.text === "旧展示镜像") : true,
			false,
			"不再合并主库展示镜像",
		);
		assert.equal(result.ok ? result.messages[0]!.author?.kind : null, "chief");
		const plan = result.ok ? result.taskPlan : undefined;
		assert.deepEqual(plan, { steps: [{ text: "新计划", status: "done" }] });
	});
});

// ── pool：多会话按 at、种子 id 不同、开关关闭原因码 ────────────────────────

test("pool：多 task 按 at 合并、同消息号不碰撞、TASK_SESSION_POOL_READ=off → pool_read_disabled", async () => {
	await withTemp(async (dir) => {
		const poolDbDir = join(dir, "worker-pool");
		mkdirSync(poolDbDir, { recursive: true });
		const ids = await seedDurableDb(join(poolDbDir, "pool-0.sqlite"), [
			[
				{ kind: "user", text: "A 开始", at: 1000 },
				{ kind: "assistant", text: "A 完成", at: 3000 },
			],
			[
				{ kind: "user", text: "B 开始", at: 1500 },
				{ kind: "assistant", text: "B 完成", at: 2000 },
			],
		]);
		const workRoot = join(dir, "runs");
		const ticketId = "T-pool-read";
		seedTicket(workRoot, ticketId, {
			employee: "pool",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: ids[0]!, poolIndex: 0, store: "pool" } },
				{ dir: "02-task", session: { conversationId: ids[1]!, poolIndex: 0, store: "pool" } },
			],
		});
		const result = await readTaskTranscript({ workRoot, ticketId, poolDbDir });
		assert.equal(result.ok, true);
		assert.equal(result.ok && result.store, "pool");
		assert.deepEqual(
			result.ok ? result.messages.map((message) => message.text) : [],
			["A 开始", "B 开始", "B 完成", "A 完成"],
		);
		const doneIds = result.ok
			? result.messages
					.filter((message) => message.text.endsWith("完成"))
					.map((message) => message.id)
			: [];
		assert.ok(doneIds[0] && doneIds[1] && doneIds[0] !== doneIds[1], "多池会话种子 id 不碰撞");

		await withEnv({ TASK_SESSION_POOL_READ: "off" }, async () => {
			const off = await readTaskTranscript({ workRoot, ticketId, poolDbDir });
			assert.deepEqual(off, { ok: false, reason: "pool_read_disabled", tasks: 2 });
		});
	});
});

// ── external / legacy_display ──────────────────────────────────────────────

test("external / legacy_display：读主库 task-<id>；没有则明确原因码", async () => {
	await withTemp(async (dir) => {
		const workRoot = join(dir, "runs");
		const externalTicket = "T-ext-read";
		seedTicket(workRoot, externalTicket, {
			employee: "cli",
			tasks: [{ dir: "01-task", session: { session_id: "sess-1" } }],
		});
		const external = await readTaskTranscript({
			workRoot,
			ticketId: externalTicket,
			deps: {
				readMainEntries: async () =>
					withIds([
						{ kind: "pi.user", model: [{ role: "user", content: "外部输入", timestamp: 1000 }] },
						{
							kind: "agent.message",
							data: {
								...agentMessage("m-ext", "report", "外部结论", 2000),
								direction: "out",
								synthesized: true,
							},
						},
					]),
			},
		});
		assert.equal(external.ok, true);
		assert.equal(external.ok && external.store, "external");
		assert.equal(
			external.ok ? external.messages.find((m) => m.agent?.messageId === "m-ext")?.synthesized : false,
			true,
		);

		const missing = await readTaskTranscript({
			workRoot,
			ticketId: externalTicket,
			deps: { readMainEntries: async () => null },
		});
		assert.deepEqual(missing, { ok: false, reason: "conversation_missing", tasks: 0 });

		const legacyTicket = "T-legacy-read";
		seedTicket(workRoot, legacyTicket, {
			employee: "host",
			tasks: [{ dir: "01-task", session: null, taskMd: false }],
		});
		const legacy = await readTaskTranscript({
			workRoot,
			ticketId: legacyTicket,
			deps: {
				readMainEntries: async () =>
					withIds([
						{ kind: "pi.user", model: [{ role: "user", content: "极老展示内容", timestamp: 1000 }] },
					]),
			},
		});
		assert.equal(legacy.ok, true);
		assert.equal(legacy.ok && legacy.store, "legacy_display");
		assert.deepEqual(
			legacy.ok ? legacy.messages.map((m) => m.text) : [],
			["极老展示内容"],
		);
		const legacyMissing = await readTaskTranscript({
			workRoot,
			ticketId: legacyTicket,
			deps: { readMainEntries: async () => null },
		});
		assert.deepEqual(legacyMissing, { ok: false, reason: "no_task_session", tasks: 0 });
	});
});

// ── 失败原因码 ─────────────────────────────────────────────────────────────

test("readTaskTranscript：mixed / partial / bad / no_ticket 返回原因码", async () => {
	await withTemp(async (dir) => {
		const workRoot = join(dir, "runs");
		seedTicket(workRoot, "T-r-mixed", {
			employee: "host",
			taskCount: 2,
			tasks: [
				{ dir: "01-task", session: { conversationId: 1, store: "host" } },
				{ dir: "02-task", session: { conversationId: 2, poolIndex: 0, store: "pool" } },
			],
		});
		seedTicket(workRoot, "T-r-partial", {
			employee: "host",
			tasks: [
				{ dir: "01-task", session: { conversationId: 1, store: "host" } },
				{ dir: "02-task", session: null, taskMd: true },
			],
		});
		seedTicket(workRoot, "T-r-bad", {
			employee: "host",
			tasks: [{ dir: "01-task", session: null, taskMd: false }],
		});
		writeFileSync(join(workRoot, "T-r-bad", "01-task", "session.json"), "{坏", "utf8");
		assert.equal((await readTaskTranscript({ workRoot, ticketId: "T-r-mixed" })).ok, false);
		assert.equal(
			(await readTaskTranscript({ workRoot, ticketId: "T-r-mixed" }) as { reason: string }).reason,
			"mixed_store",
		);
		assert.equal(
			(await readTaskTranscript({ workRoot, ticketId: "T-r-partial" }) as { reason: string }).reason,
			"partial_session",
		);
		assert.equal(
			(await readTaskTranscript({ workRoot, ticketId: "T-r-bad" }) as { reason: string }).reason,
			"bad_session",
		);
		assert.equal(
			(await readTaskTranscript({ workRoot, ticketId: "T-r-none" }) as { reason: string }).reason,
			"no_ticket",
		);
	});
});

test("开关：TASK_SESSION_UNIFY 缺省 host-main；TASK_SESSION_POOL_READ 缺省 on（档 4 固定口径）", async () => {
	const { taskSessionUnifyMode, hostMainExecutionEnabled, poolSessionReadEnabled } = await import(
		"./task-session-unify.ts"
	);
	assert.equal(taskSessionUnifyMode({} as NodeJS.ProcessEnv), "host-main");
	assert.equal(hostMainExecutionEnabled({} as NodeJS.ProcessEnv), true);
	assert.equal(poolSessionReadEnabled({} as NodeJS.ProcessEnv), true);
	assert.equal(
		poolSessionReadEnabled({ TASK_SESSION_POOL_READ: "off" } as NodeJS.ProcessEnv),
		false,
	);
	assert.equal(
		poolSessionReadEnabled({ TASK_SESSION_UNIFY: "off" } as NodeJS.ProcessEnv),
		false,
		"总开关 off 优先",
	);
});
