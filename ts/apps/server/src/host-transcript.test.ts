/**
 * host 执行 transcript 的只读投影与合并（2026-12-12 切片 A；2026-12-15 档 4 删旧镜像合并）。
 *
 * 覆盖：前缀归一化、合并 / 去重、任务详情投影、只读不写、真 host 库（临时目录）
 * 只读读取与 WAL 读穿。不碰 live `.data`。
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry, type Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import { foldTranscriptEntries, type TranscriptMessage } from "@lifediary/agent/agent/session.ts";
import {
	mergeExecutionTranscripts,
	normalizeExecutionUserText,
	openReadOnlyHostStorage,
	readTaskTranscript,
	resetHostTranscriptWarningsForTest,
	toTaskSessionMessages,
} from "./host-transcript.ts";
import { taskTranscriptTimeoutMs } from "./task-session-unify.ts";

const CTX = BACKGROUND_CONTEXT;

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-host-transcript-"));
	resetHostTranscriptWarningsForTest();
	try {
		await fn(dir);
	} finally {
		resetHostTranscriptWarningsForTest();
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// Windows 上 SQLite 句柄释放有延迟：删不掉留给系统清理，不挡断言。
		}
	}
}

function userEntry(text: string, at: number): Record<string, unknown> {
	return { kind: "pi.user", model: [{ role: "user", content: text, timestamp: at }] };
}

function assistantEntry(text: string, at: number): Record<string, unknown> {
	return {
		kind: "pi.assistant",
		model: [
			{
				role: "assistant",
				content: [{ type: "text", text }],
				timestamp: at,
				api: "test",
				provider: "test",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
			},
		],
	};
}

async function seedHostDb(
	dbPath: string,
	conversations: ReadonlyArray<ReadonlyArray<{ role: "user" | "assistant"; text: string; at: number }>>,
): Promise<number[]> {
	const storage = await openNodeSqliteStorage(dbPath);
	const harness = await Harness.open(
		storage,
		{
			models: createModels(),
			registry: createRegistry(),
			settings: { retry: { enabled: false }, progress: { partialIntervalMs: 0, outputIntervalMs: 0 } },
		},
		CTX,
	);
	try {
		const ids: number[] = [];
		for (const entries of conversations) {
			const conversation = await harness.createConversation(
				{ ownership: { kind: "ownerless" } },
				CTX,
			);
			ids.push(Number(conversation.id));
			for (const entry of entries) {
				await conversation.submit(
					{
						type: "write",
						entry:
							entry.role === "user"
								? (userEntry(entry.text, entry.at) as never)
								: (assistantEntry(entry.text, entry.at) as never),
					},
					CTX,
				);
			}
		}
		return ids;
	} finally {
		await harness.close(CTX);
	}
}

function seedTicket(
	workRoot: string,
	ticketId: string,
	tasks: ReadonlyArray<{
		dir: string;
		session?: { conversationId: number; runtime?: string; store?: string };
	}>,
): void {
	const ticketDir = join(workRoot, ticketId);
	mkdirSync(ticketDir, { recursive: true });
	writeFileSync(
		join(ticketDir, "ticket.json"),
		JSON.stringify({
			id: ticketId,
			prompt: "fixture",
			status: "running",
			created_at: new Date(0).toISOString(),
			updated_at: new Date(0).toISOString(),
		}),
		"utf8",
	);
	for (const task of tasks) {
		const dir = join(ticketDir, task.dir);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "TASK.md"), "# fixture\n", "utf8");
		if (task.session) {
			writeFileSync(join(dir, "session.json"), JSON.stringify(task.session), "utf8");
		}
	}
}

function agentOf(
	messageId: string,
	body: string,
	from: { kind: string; id: string; name: string },
): TranscriptMessage["agent"] {
	return {
		messageId,
		threadId: "t1",
		from: from as never,
		to: { kind: "chief", id: "chief", name: "总管" } as never,
		messageKind: "progress",
		body,
		status: "delivered",
		createdAt: new Date(2000).toISOString(),
	};
}

function seedExternalTicket(
	workRoot: string,
	ticketId: string,
	dirs: readonly string[],
	options: { status?: string; employee?: string; session?: Record<string, unknown> } = {},
): string {
	const ticketDir = join(workRoot, ticketId);
	mkdirSync(ticketDir, { recursive: true });
	writeFileSync(
		join(ticketDir, "ticket.json"),
		JSON.stringify({
			id: ticketId,
			prompt: "fixture",
			status: options.status ?? "running",
			employee: options.employee ?? "claude-code",
			created_at: "2026-12-17T00:00:00.000Z",
			updated_at: "2026-12-17T00:00:00.000Z",
		}),
		"utf8",
	);
	for (const dir of dirs) {
		const taskDir = join(ticketDir, dir);
		mkdirSync(taskDir, { recursive: true });
		writeFileSync(join(taskDir, "TASK.md"), "# fixture\n", "utf8");
		if (options.session) {
			writeFileSync(join(taskDir, "session.json"), JSON.stringify(options.session), "utf8");
		}
	}
	return ticketDir;
}

function writeSteps(file: string, lines: ReadonlyArray<Record<string, unknown> | string>): void {
	writeFileSync(
		file,
		lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n",
		"utf8",
	);
}

function textOf(message: TranscriptMessage): string {
	return message.text;
}

test("normalizeExecutionUserText：[来源] 归一化、[插话] 显示（带徽标）、[续行] 隐藏、普通文本不动", () => {
	assert.deepEqual(
		normalizeExecutionUserText(
			"[来源] 这条来自「总管」，不是主人本人输入。\n\n把登录超时改成 30s",
		),
		{
			kind: "agent",
			from: { kind: "chief", id: "chief", name: "总管" },
			text: "把登录超时改成 30s",
		},
	);
	assert.deepEqual(
		normalizeExecutionUserText(
			"[来源] 这条来自「总管」（chief），不是主人本人输入。\n\n第二段",
		),
		{
			kind: "agent",
			from: { kind: "chief", id: "chief", name: "总管" },
			text: "第二段",
		},
	);
	assert.deepEqual(normalizeExecutionUserText("[来源] 总管回话：\n\n按 A 方案继续"), {
		kind: "agent",
		from: { kind: "chief", id: "chief", name: "总管" },
		text: "按 A 方案继续",
	});
	assert.deepEqual(normalizeExecutionUserText("[插话]\n换成 A"), {
		kind: "plain",
		text: "[插话]\n换成 A",
	});
	assert.deepEqual(
		normalizeExecutionUserText("[来源] 这条来自「主人」（human），不是主人本人输入。\n\n直派需求"),
		{ kind: "plain", text: "直派需求" },
	);
	assert.deepEqual(normalizeExecutionUserText("[来源] 主人回话：\n\n返工说明"), {
		kind: "plain",
		text: "返工说明",
	});
	assert.deepEqual(
		normalizeExecutionUserText("[来源] 这条来自「信使甲」（partner），不是主人本人输入。\n\n执事派单"),
		{ kind: "agent", from: { kind: "partner", id: "", name: "信使甲" }, text: "执事派单" },
	);
	assert.deepEqual(
		normalizeExecutionUserText("[续行]\n预算内自动接轮（第 2 段续轮）。继续按 TASK.md 推进："),
		{
			kind: "hidden",
			text: "预算内自动接轮（第 2 段续轮）。继续按 TASK.md 推进：",
		},
	);
	assert.deepEqual(normalizeExecutionUserText("[来源] 这条来自「总管」，不是主人本人输入。\n\n"), {
		kind: "hidden",
		text: "",
	});
	assert.deepEqual(normalizeExecutionUserText("主人真的说了这句话"), {
		kind: "plain",
		text: "主人真的说了这句话",
	});
});

test("mergeExecutionTranscripts：跨会话按 at 稳定合并；同 messageId 只留第一条；前缀归一化", () => {
	const messages: TranscriptMessage[] = [
		{
			role: "user",
			text: "[来源] 这条来自「总管」，不是主人本人输入。\n\n修登录",
			at: 1000,
		},
		{
			role: "assistant",
			text: "第一次",
			at: 2000,
			agent: agentOf("m1", "第一次", { kind: "worker", id: "t1", name: "工人" }),
		},
		{
			role: "assistant",
			text: "重复同 id",
			at: 2100,
			agent: agentOf("m1", "重复同 id", { kind: "worker", id: "t1", name: "工人" }),
		},
		{ role: "user", text: "[续行]\n自动接轮", at: 2200 },
		{ role: "user", text: "[插话]\n换一条路", at: 2300 },
		{ role: "assistant", text: "修好了", at: 3000 },
	];
	const merged = mergeExecutionTranscripts(messages);
	assert.deepEqual(merged.map(textOf), ["修登录", "第一次", "[插话]\n换一条路", "修好了"]);
	assert.equal(merged[0]!.author?.kind, "chief");
	assert.equal(merged.filter((message) => message.agent?.messageId === "m1").length, 1);
});

test("timeout 开关：缺省 1500；正数覆盖；非法 / 非正数回落缺省", () => {
	assert.equal(taskTranscriptTimeoutMs({} as NodeJS.ProcessEnv), 1500);
	assert.equal(
		taskTranscriptTimeoutMs({ TASK_SESSION_POOL_READ_TIMEOUT_MS: "80" } as NodeJS.ProcessEnv),
		80,
	);
	assert.equal(
		taskTranscriptTimeoutMs({ TASK_SESSION_POOL_READ_TIMEOUT_MS: "0" } as NodeJS.ProcessEnv),
		1500,
	);
	assert.equal(
		taskTranscriptTimeoutMs({ TASK_SESSION_POOL_READ_TIMEOUT_MS: "nope" } as NodeJS.ProcessEnv),
		1500,
	);
});

test("toTaskSessionMessages：总管来信标 in/chief；[续行] 隐藏；report 只一条", () => {
	const messages: TranscriptMessage[] = [
		{ role: "user", text: "[来源] 这条来自「总管」，不是主人本人输入。\n\n修登录", at: 1000 },
		{ role: "user", text: "[续行]\n预算内自动接轮", at: 1200 },
		{ role: "assistant", text: "修好了", at: 2000 },
	];
	const merged = mergeExecutionTranscripts(messages);
	const out = toTaskSessionMessages(merged, 200);
	assert.deepEqual(
		out.map((message) => [message.direction, message.fromKind, message.fromName, message.body]),
		[
			["in", "chief", "总管", "修登录"],
			["in", "worker", "工人", "修好了"],
		],
	);
	assert.equal(out.some((message) => message.fromKind === "human"), false);
});

test("toTaskSessionMessages：user=主人 out、assistant=工人 in、agent 按发送者", () => {
	const messages: TranscriptMessage[] = [
		{ role: "user", text: "请修", at: 1000 },
		{ role: "assistant", text: "  ", at: 1500 },
		{ role: "assistant", text: "修好了", at: 2000 },
		{
			role: "assistant",
			text: "工人汇报",
			at: 3000,
			agent: agentOf("m1", "工人汇报", { kind: "worker", id: "t1", name: "工人" }),
		},
		{
			role: "user",
			text: "总管答复",
			at: 4000,
			agent: agentOf("m2", "总管答复", { kind: "chief", id: "chief", name: "总管" }),
		},
	];
	const out = toTaskSessionMessages(messages, 200);
	assert.deepEqual(
		out.map((message) => [message.direction, message.fromKind, message.body]),
		[
			["out", "human", "请修"],
			["in", "worker", "修好了"],
			["in", "worker", "工人汇报"],
			["out", "chief", "总管答复"],
		],
	);
});

test("toTaskSessionMessages：外部运行时合成的 synthesized 标记透传；普通消息不带", () => {
	const source = agentOf("m-syn", "外部报告", { kind: "worker", id: "t1", name: "工人" })!;
	const entries = [
		{
			id: 1,
			kind: "agent.message",
			data: { ...source, direction: "in", synthesized: true },
			model: [{ role: "user", content: "外部报告", timestamp: 1000 }],
		},
		{
			id: 2,
			kind: "agent.message",
			data: { ...source, messageId: "m-plain", direction: "in" },
			model: [{ role: "user", content: "普通报告", timestamp: 2000 }],
		},
	];
	const folded = foldTranscriptEntries("task-t", entries as never);
	assert.equal(folded[0]?.synthesized, true, "fold 层保留 synthesized");
	assert.equal(folded[1]?.synthesized, undefined, "普通消息不凭空标记");
	const detail = toTaskSessionMessages(folded, 200);
	assert.equal(detail[0]?.synthesized, true, "任务详情投影透传 synthesized");
	assert.equal(detail[1]?.synthesized, undefined);
});

// ── 外部票：steps.jsonl 只读投影 ──────────────────────────────────────────

test("外部票运行中（partial_session）：无 session.json 时投影 steps.jsonl，不 404", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "T-ext-live";
		const ticketDir = seedExternalTicket(workRoot, ticketId, ["01-task", "02-task"]);
		writeSteps(join(ticketDir, "01-task", "steps.jsonl"), [
			{
				type: "tool",
				id: "call-1",
				state: "run",
				name: "read",
				detail: "TASK.md",
				at: "2026-12-17T00:00:01.000Z",
			},
			{
				type: "tool",
				id: "call-1",
				state: "done",
				name: "read",
				detail: "TASK.md",
				at: "2026-12-17T00:00:02.000Z",
			},
			{ type: "tool", name: "bash", detail: "echo ok", at: "2026-12-17T00:00:03.000Z" },
			{ type: "status", name: "read", detail: "工具失败", failed: true, at: "2026-12-17T00:00:03.500Z" },
			{ type: "text", detail: "输出", at: "2026-12-17T00:00:03.600Z" },
			"{坏行",
		]);
		writeSteps(join(ticketDir, "02-task", "steps.jsonl"), [
			{
				type: "tool",
				id: "call-2",
				state: "run",
				name: "write",
				detail: "a.txt",
				at: "2026-12-17T00:00:04.000Z",
			},
			{
				type: "tool",
				id: "call-2",
				state: "failed",
				name: "write",
				detail: "a.txt",
				failed: true,
				at: "2026-12-17T00:00:05.000Z",
			},
		]);

		const result = await readTaskTranscript({
			workRoot,
			ticketId,
			deps: { readMainEntries: async () => null },
		});
		assert.ok(result.ok, "运行中部分缺失（无 session.json）应返回 ok");
		assert.equal(result.store, "external");
		assert.equal(result.tasks, 0);
		assert.equal(result.messages.length, 1, "只有一条步骤投影消息（主库合成记录还没建）");
		const message = result.messages[0]!;
		assert.equal(message.role, "assistant");
		assert.equal(message.text, "");
		assert.equal(message.id, undefined, "步骤投影不带可寻址 id");
		assert.equal(message.at, Date.parse("2026-12-17T00:00:05.000Z"), "at = 最后一步时间");
		assert.deepEqual(message.steps, [
			{ name: "read", label: "TASK.md", ok: true },
			{ name: "bash", label: "echo ok", ok: true },
			{ name: "write", label: "a.txt", ok: false },
		]);
	});
});

test("外部票结束：保留 steps 投影 + 最终报告；顺序 user → steps → report；无 steps 不产生空消息", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "T-ext-done";
		const ticketDir = seedExternalTicket(workRoot, ticketId, ["01-task"], {
			status: "done",
			session: { ticket_id: ticketId, seq: 1, employee: "claude-code", session_id: "ext-sess", updated_at: "2026-12-17T00:00:06.000Z" },
		});
		writeSteps(join(ticketDir, "01-task", "steps.jsonl"), [
			{
				type: "tool",
				id: "call-1",
				state: "run",
				name: "read",
				detail: "TASK.md",
				at: "2026-12-17T00:00:01.000Z",
			},
			{
				type: "tool",
				id: "call-1",
				state: "done",
				name: "read",
				detail: "TASK.md",
				at: "2026-12-17T00:00:02.000Z",
			},
		]);
		const reportAgent = agentOf("m-ext-report", "外部结论", { kind: "worker", id: "t1", name: "工人" });
		const entries = [
			{ id: 1, kind: "pi.user", model: [{ role: "user", content: "外部输入", timestamp: 1000 }] },
			{
				id: 2,
				kind: "agent.message",
				data: { ...reportAgent, direction: "out", synthesized: true },
			},
		] as never;
		const result = await readTaskTranscript({
			workRoot,
			ticketId,
			deps: { readMainEntries: async () => entries },
		});
		assert.ok(result.ok);
		assert.equal(result.store, "external");
		assert.equal(result.messages.length, 3);
		assert.equal(result.messages[0]!.role, "user");
		assert.equal(result.messages[0]!.text, "外部输入");
		const stepsMessage = result.messages[1]!;
		assert.equal(stepsMessage.role, "assistant");
		assert.equal(stepsMessage.text, "");
		assert.equal(stepsMessage.id, undefined);
		assert.deepEqual(stepsMessage.steps, [{ name: "read", label: "TASK.md", ok: true }]);
		assert.equal(result.messages[2]!.agent?.messageId, "m-ext-report");

		const noStepsTicket = "T-ext-done-empty";
		seedExternalTicket(workRoot, noStepsTicket, ["01-task"], {
			status: "done",
			session: { ticket_id: noStepsTicket, seq: 1, employee: "claude-code", session_id: "ext-sess", updated_at: "2026-12-17T00:00:06.000Z" },
		});
		const noSteps = await readTaskTranscript({
			workRoot,
			ticketId: noStepsTicket,
			deps: { readMainEntries: async () => entries },
		});
		assert.ok(noSteps.ok);
		assert.deepEqual(
			noSteps.messages.map((message) => message.role),
			["user", "assistant"],
			"无 steps.jsonl 不产生空步骤消息",
		);
	});
});

test("外部票非 running 且无 session.json 的 partial_session 仍可按 steps 读（结束保留步骤）", async () => {
	await withTempDir(async (dir) => {
		const workRoot = join(dir, "runs");
		const ticketId = "T-ext-finished-no-session";
		const ticketDir = seedExternalTicket(workRoot, ticketId, ["01-task"], { status: "failed" });
		writeSteps(join(ticketDir, "01-task", "steps.jsonl"), [
			{ type: "tool", name: "bash", detail: "false", failed: true, at: "2026-12-17T00:00:09.000Z" },
		]);
		const result = await readTaskTranscript({
			workRoot,
			ticketId,
			deps: { readMainEntries: async () => null },
		});
		assert.ok(result.ok);
		assert.equal(result.messages[0]!.steps?.[0]?.ok, false);
	});
});

// ── 真 host 库只读 ─────────────────────────────────────────────────────────

test("readTaskTranscript：store:host 走只读投影；库缺失 / 部分 session 缺失给出原因码", async () => {
	await withTempDir(async (dir) => {
		const hostDbDir = join(dir, "worker-host");
		mkdirSync(hostDbDir, { recursive: true });
		const ids = await seedHostDb(join(hostDbDir, "host.sqlite"), [
			[{ role: "user", text: "store 新票", at: 1000 }],
		]);
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-cccc2";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: ids[0]!, store: "host" } },
		]);
		const result = await readTaskTranscript({ workRoot, ticketId, hostDbDir });
		assert.ok(result.ok);
		assert.equal(result.store, "host");
		assert.deepEqual(result.messages.map(textOf), ["store 新票"]);

		const missingTicket = "t-20261212-000000-dddd";
		seedTicket(workRoot, missingTicket, [
			{ dir: "01-task", session: { conversationId: 31, runtime: "host" } },
		]);
		assert.deepEqual(
			await readTaskTranscript({
				workRoot,
				ticketId: missingTicket,
				hostDbDir: join(dir, "worker-host-missing"),
			}),
			{ ok: false, reason: "db_missing", tasks: 1 },
		);

		const partialTicket = "t-20261212-000000-eeee";
		seedTicket(workRoot, partialTicket, [
			{ dir: "01-task", session: { conversationId: ids[0]!, runtime: "host" } },
			{ dir: "02-task" },
		]);
		assert.deepEqual(
			await readTaskTranscript({ workRoot, ticketId: partialTicket, hostDbDir }),
			{ ok: false, reason: "partial_session", tasks: 0 },
		);
	});
});

test("真 host 库：多 task 按 at 合并；只读打开后库文件一个字节不变、零 commit", async () => {
	await withTempDir(async (dir) => {
		const hostDbDir = join(dir, "worker-host");
		mkdirSync(hostDbDir, { recursive: true });
		const dbPath = join(hostDbDir, "host.sqlite");
		const ids = await seedHostDb(dbPath, [
			[
				{ role: "user", text: "task1 开始", at: 1000 },
				{ role: "assistant", text: "task1 完成", at: 4000 },
			],
			[
				{ role: "user", text: "task2 开始", at: 2000 },
				{ role: "assistant", text: "task2 完成", at: 3000 },
			],
		]);
		const workRoot = join(dir, "runs");
		const ticketId = "t-20261212-000000-ffff";
		seedTicket(workRoot, ticketId, [
			{ dir: "01-task", session: { conversationId: ids[0]!, runtime: "host" } },
			{ dir: "02-task", session: { conversationId: ids[1]!, runtime: "host" } },
		]);
		const before = createHash("sha256").update(readFileSync(dbPath)).digest("hex");

		const first = await readTaskTranscript({ workRoot, ticketId, hostDbDir });
		assert.ok(first.ok);
		assert.equal(first.tasks, 2);
		assert.deepEqual(first.messages.map(textOf), [
			"task1 开始",
			"task2 开始",
			"task2 完成",
			"task1 完成",
		]);

		// 假 storage（真实只读库外面套一层计数 Proxy）：证明投影链路零 commit。
		let commits = 0;
		let opened = 0;
		const counted = async (path: string): Promise<Storage> => {
			opened += 1;
			const storage = await openReadOnlyHostStorage(path);
			return new Proxy(storage, {
				get(target, property) {
					if (property === "commit") {
						return (...args: Parameters<Storage["commit"]>) => {
							commits += 1;
							return target.commit(...args);
						};
					}
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as Storage;
		};
		const second = await readTaskTranscript({
			workRoot,
			ticketId,
			hostDbDir,
			deps: { openStorage: counted },
		});
		assert.ok(second.ok);
		assert.equal(opened, 1);
		assert.equal(commits, 0, "只读投影不应调用 Storage.commit");

		const after = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
		assert.equal(after, before, "host 库文件内容不应变化");
	});
});

test("真 host 库：writer 还开着时，只读投影能读到新提交（WAL 读穿）", async () => {
	await withTempDir(async (dir) => {
		const hostDbDir = join(dir, "worker-host");
		mkdirSync(hostDbDir, { recursive: true });
		const dbPath = join(hostDbDir, "host.sqlite");
		const storage = await openNodeSqliteStorage(dbPath);
		const harness = await Harness.open(
			storage,
			{
				models: createModels(),
				registry: createRegistry(),
				settings: {
					retry: { enabled: false },
					progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
				},
			},
			CTX,
		);
		try {
			const conversation = await harness.createConversation(
				{ ownership: { kind: "ownerless" } },
				CTX,
			);
			const conversationId = Number(conversation.id);
			await conversation.submit(
				{ type: "write", entry: userEntry("第一段", 1000) as never },
				CTX,
			);
			const workRoot = join(dir, "runs");
			const ticketId = "t-20261212-000000-gggg";
			seedTicket(workRoot, ticketId, [
				{ dir: "01-task", session: { conversationId, runtime: "host" } },
			]);
			const first = await readTaskTranscript({ workRoot, ticketId, hostDbDir });
			assert.ok(first.ok);
			assert.deepEqual(first.messages.map(textOf), ["第一段"]);

			await conversation.submit(
				{ type: "write", entry: assistantEntry("第二段", 2000) as never },
				CTX,
			);
			const second = await readTaskTranscript({ workRoot, ticketId, hostDbDir });
			assert.ok(second.ok);
			assert.deepEqual(second.messages.map(textOf), ["第一段", "第二段"]);
		} finally {
			await harness.close(CTX);
		}
	});
});
