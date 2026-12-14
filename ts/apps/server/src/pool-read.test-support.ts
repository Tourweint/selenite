/**
 * Batch 3 测试支撑：临时票目录 / 真 durable 库 / 环境开关。
 *
 * 只给 `*.test.ts` 与探针复用；不参与生产装配。所有库都落在调用方给的临时目录，
 * 不碰仓库 `.data`。
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@lifediary/shared";

export const CTX = BACKGROUND_CONTEXT;

export type FixtureEntry =
	| { kind: "user"; text: string; at: number }
	| { kind: "assistant"; text: string; at: number }
	| { kind: "toolCall"; name: string; at: number; callId: string; args?: Record<string, unknown> }
	| { kind: "toolResult"; at: number; callId: string; text?: string; isError?: boolean }
	| { kind: "agent"; agent: AgentMessage; direction: "in" | "out"; at: number };

export function rawEntry(entry: FixtureEntry): Record<string, unknown> {
	switch (entry.kind) {
		case "user":
			return { kind: "pi.user", model: [{ role: "user", content: entry.text, timestamp: entry.at }] };
		case "assistant":
			return {
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [{ type: "text", text: entry.text }],
						timestamp: entry.at,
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
		case "toolCall":
			return {
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: entry.callId,
								name: entry.name,
								arguments: entry.args ?? {},
							},
						],
						timestamp: entry.at,
					},
				],
			};
		case "toolResult":
			return {
				kind: "pi.tool-result",
				model: [
					{
						role: "toolResult",
						content: [{ type: "text", text: entry.text ?? "ok" }],
						toolCallId: entry.callId,
						timestamp: entry.at,
						...(entry.isError ? { isError: true } : {}),
					},
				],
			};
		case "agent":
			return {
				kind: "agent.message",
				data: { ...entry.agent, direction: entry.direction },
			};
	}
}

/** 真 durable 库写若干会话，返回内部 id；写完关库。 */
export async function seedDurableDb(
	dbPath: string,
	conversations: ReadonlyArray<ReadonlyArray<FixtureEntry>>,
): Promise<number[]> {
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
		const ids: number[] = [];
		for (const entries of conversations) {
			const conversation = await harness.createConversation(
				{ ownership: { kind: "ownerless" } },
				CTX,
			);
			ids.push(Number(conversation.id));
			for (const entry of entries) {
				await conversation.submit({ type: "write", entry: rawEntry(entry) as never }, CTX);
			}
		}
		return ids;
	} finally {
		await harness.close(CTX);
	}
}

export interface TicketTaskFixture {
	dir: string;
	/** `undefined` / `null` = 不写 session.json。 */
	session?: Record<string, unknown> | null;
	/** 是否写 TASK.md（默认 true）。 */
	taskMd?: boolean;
}

export interface TicketFixtureOptions {
	employee?: string;
	/** `plan.json` 的 task 数；缺省 = tasks.length（至少 1）。 */
	taskCount?: number;
	tasks: TicketTaskFixture[];
}

/**
 * 在 `workRoot` 下 seed 一张票：`ticket.json` / `plan.json` / 任务目录。
 *
 * `session` 直接按对象写 JSON；坏 JSON 用 `writeRawSession`。
 */
export function seedTicket(
	workRoot: string,
	ticketId: string,
	options: TicketFixtureOptions,
): string {
	const ticketDir = join(workRoot, ticketId);
	mkdirSync(ticketDir, { recursive: true });
	writeFileSync(
		join(ticketDir, "ticket.json"),
		JSON.stringify({
			id: ticketId,
			prompt: "fixture",
			status: "running",
			...(options.employee ? { employee: options.employee } : {}),
			created_at: new Date(0).toISOString(),
			updated_at: new Date(0).toISOString(),
		}),
		"utf8",
	);
	const count = options.taskCount ?? Math.max(1, options.tasks.length);
	writeFileSync(
		join(ticketDir, "plan.json"),
		JSON.stringify({
			ticket: ticketId,
			ok: true,
			tasks: Array.from({ length: count }, (_value, index) => ({
				slug: `task-${index + 1}`,
				title: `任务 ${index + 1}`,
				instruction: "写 REPORT",
				doneWhen: "REPORT 存在",
				writes: [],
				dependsOn: [],
			})),
		}),
		"utf8",
	);
	for (const task of options.tasks) {
		const dir = join(ticketDir, task.dir);
		mkdirSync(dir, { recursive: true });
		if (task.taskMd !== false) writeFileSync(join(dir, "TASK.md"), "# fixture\n", "utf8");
		if (task.session !== null && task.session !== undefined) {
			writeFileSync(join(dir, "session.json"), JSON.stringify(task.session), "utf8");
		}
	}
	return ticketDir;
}

/** 在票目录里直接写坏 JSON / 任意原文 session.json。 */
export function writeRawSession(
	workRoot: string,
	ticketId: string,
	dir: string,
	raw: string,
): void {
	const taskDir = join(workRoot, ticketId, dir);
	mkdirSync(taskDir, { recursive: true });
	writeFileSync(join(taskDir, "TASK.md"), "# fixture\n", "utf8");
	writeFileSync(join(taskDir, "session.json"), raw, "utf8");
}

export async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-pool-read-"));
	try {
		await fn(dir);
	} finally {
		// Windows 上 SQLite 句柄释放有延迟：删不掉留给系统清理，不挡断言。
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch {
			// ignore
		}
	}
}

/** 临时改 env，结束后逐个还原（含“原来没设”）。 */
export async function withEnv(
	values: Record<string, string | undefined>,
	fn: () => Promise<void>,
): Promise<void> {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(values)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

export function hashFile(file: string): string | null {
	if (!existsSync(file)) return null;
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function agentMessage(
	messageId: string,
	messageKind: AgentMessage["messageKind"],
	body: string,
	at: number,
	from: AgentMessage["from"] = { kind: "worker", id: "t1", name: "工人" },
): AgentMessage {
	return {
		messageId,
		threadId: "t1",
		from,
		to: { kind: "chief", id: "chief", name: "总管" },
		messageKind,
		body,
		status: "delivered",
		createdAt: new Date(at).toISOString(),
	};
}
