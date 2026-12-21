/**
 * 档 1 写侧：执行端自写 `agent.message`（无 model）到当前执行会话；
 * 2026-12-15 档 4 删除旧任务镜像 / 预建 / 回滚分支，写侧行为固定为单一事实源。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, Registry } from "@earendil-works/pi-durable";
import type { AgentMessage } from "@lifediary/shared";
import { firstInputOf, runTicketOnHarness } from "./pool/run-ticket.ts";
import type { QueuedRun, RunHandle } from "./pool/run-queue.ts";
import type { TicketRunState } from "./pool/run-ticket.ts";
import { directTaskRuntime } from "./direct-task.ts";

function sampleMessage(messageId = "m-self-1"): AgentMessage {
	return {
		messageId,
		threadId: "T-write",
		from: { kind: "worker", id: "T-write", name: "工人" },
		to: { kind: "chief", id: "chief", name: "总管" },
		messageKind: "report",
		body: "写进执行会话的结论",
		status: "delivered",
		createdAt: new Date(1000).toISOString(),
	};
}

test("firstInputOf：inputAuthor=human 不加来源头；总管 / 执事保留来源说明；续跑同理", () => {
	assert.equal(
		firstInputOf({
			messageBody: "直派需求",
			inputAuthor: { kind: "human", name: "主人" },
		}),
		"直派需求",
	);
	assert.equal(
		firstInputOf({
			messageBody: "派活正文",
			inputAuthor: { kind: "chief", name: "总管" },
		}),
		"[来源] 这条来自「总管」，不是主人本人输入。\n\n派活正文",
	);
	assert.equal(
		firstInputOf({
			messageBody: "执事派单",
			inputAuthor: { kind: "partner", name: "信使甲" },
		}),
		"[来源] 这条来自「信使甲」（partner），不是主人本人输入。\n\n执事派单",
	);
	assert.equal(
		firstInputOf({
			resumeText: "主人返工",
			resumeAuthor: { kind: "human", name: "主人" },
		}),
		"主人返工",
	);
	assert.equal(
		firstInputOf({
			resumeText: "总管答复",
			resumeAuthor: { kind: "chief", name: "总管" },
		}),
		"[来源] 总管回话：\n\n总管答复",
	);
});

async function runWithSelfWrite(options: {
	inputAuthor?: QueuedRun["inputAuthor"];
} = {}): Promise<{
	entries: Array<Record<string, unknown>>;
	state: TicketRunState | null;
}> {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-self-write-"));
	try {
		writeFileSync(
			join(dir, "REPORT.md"),
			'```json\n{"status":"ready","summary":"完成"}\n```\n',
			"utf8",
		);
		const entries: Array<Record<string, unknown>> = [];
		let state: TicketRunState | null = null;
		let wroteSelf = false;
		const conversation = {
			id: 701,
			configure: async () => undefined,
			submit: async (payload: Record<string, unknown>) => {
				if (payload.type === "write") {
					entries.push(payload.entry as Record<string, unknown>);
					return { wait: async () => undefined };
				}
				if (payload.type === "input") {
					entries.push({
						kind: "pi.user",
						model: [{ role: "user", content: payload.content, timestamp: 1 }],
					});
					if (!wroteSelf && state?.appendSelfMessage) {
						wroteSelf = true;
						await state.appendSelfMessage(sampleMessage());
					}
				}
				return { wait: async () => undefined };
			},
			context: async () => ({ messages: [] }),
			abort: async () => undefined,
		};
		const harness = {
			createConversation: async () => conversation,
			conversation: async () => conversation,
		} as unknown as Harness;
		const registry = {
			snapshot: () => ({ tools: () => [] }),
		} as unknown as Registry;
		const controller = new AbortController();
		const handle: RunHandle = {
			emit: () => undefined,
			signal: controller.signal,
			onSay: () => () => undefined,
		};
		const run: QueuedRun = {
			ticketId: "T-write",
			dir,
			workDir: dir,
			instruction: "写 REPORT",
			doneWhen: "REPORT 存在",
			messageBody: "直派需求",
			...(options.inputAuthor ? { inputAuthor: options.inputAuthor } : {}),
		};
		const result = await runTicketOnHarness({
			harness,
			registry,
			ctx: BACKGROUND_CONTEXT,
			run,
			handle,
			model: { provider: "faux", modelId: "faux-1" },
			persona: "人设",
			logPrefix: "[test]",
			bind: (_cid, bound) => {
				state = bound;
			},
			unbind: () => undefined,
			store: "host",
			sessionDir: dir,
		});
		assert.deepEqual(result, { ok: true });
		return { entries, state };
	} finally {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
}

test("单一事实源：执行端自写 agent.message（无 model、messageId 一致）；human 首条不加来源头", async () => {
	const { entries } = await runWithSelfWrite({
		inputAuthor: { kind: "human", name: "主人" },
	});
	const user = entries.find((entry) => entry.kind === "pi.user") as
		| { model?: Array<{ content?: unknown }> }
		| undefined;
	assert.equal(user?.model?.[0]?.content, "直派需求", "直派首条 = 主人原话，不包 [来源]");
	const self = entries.find((entry) => entry.kind === "agent.message") as
		| { data?: Record<string, unknown>; model?: unknown }
		| undefined;
	assert.ok(self, "自写 agent.message 落进执行会话");
	assert.equal(self?.model, undefined, "无 model：不进入工人上下文");
	assert.equal(self?.data?.messageId, "m-self-1");
	assert.equal(self?.data?.direction, "out");
	assert.equal(self?.data?.body, "写进执行会话的结论");
});

test("直派 runtime：emit 不写任务镜像（no-op）；无 mirror 字段", async () => {
	const runtime = directTaskRuntime({
		run: async () => ({
			ticketId: "T-mirror",
			status: "done",
			line: "完成",
			tasks: [],
		}),
	});
	assert.equal("mirror" in runtime, false, "直派 runtime 不再挂任务镜像");
	runtime.emit(0, {
		type: "agent_message",
		message: sampleMessage("m-direct"),
		direction: "in",
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
	// emit 是 no-op：旧任务镜像已删，不会抛错、不会打开任何会话。
	assert.equal(typeof runtime.emit, "function");
});
