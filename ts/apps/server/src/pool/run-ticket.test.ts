import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, Registry } from "@earendil-works/pi-durable";
import type { WorkerSessionStore } from "@lifediary/chancellor/employee/session-store";
import { firstInputOf, runTicketOnHarness } from "./run-ticket.ts";
import type { QueuedRun, RunHandle } from "./run-queue.ts";

/**
 * 首条输入形状（2026-12-08 P2-A）：正文由 `messageBody` 承载，补一行来源说明；
 * 续跑用 `resumeText`（总管回话）；两者都没有才退回 "开始"。
 *
 * 纯函数测试：不起 Harness、不碰 durable。
 */

test("新跑：总管消息正文 + [来源] 头", () => {
	assert.equal(
		firstInputOf({ messageBody: "  把登录超时改成 30s  " }),
		"[来源] 这条来自「总管」，不是主人本人输入。\n\n把登录超时改成 30s",
	);
});

test("续跑：resumeText 用「总管回话」来源头", () => {
	assert.equal(
		firstInputOf({ resumeText: "按 A 方案继续" }),
		"[来源] 总管回话：\n\n按 A 方案继续",
	);
});

test("两者都有：messageBody 优先（装配层保证续跑不带 messageBody）", () => {
	assert.equal(
		firstInputOf({ messageBody: "新任务正文", resumeText: "旧答复" }),
		"[来源] 这条来自「总管」，不是主人本人输入。\n\n新任务正文",
	);
});

test("空白正文 = 没有：逐级回退到 resumeText / 开始", () => {
	assert.equal(firstInputOf({ messageBody: "   ", resumeText: "继续" }), "[来源] 总管回话：\n\n继续");
	assert.equal(firstInputOf({ resumeText: "  " }), "开始");
	assert.equal(firstInputOf({}), "开始");
});

// ── session.json 的 store 标记（2026-12-12 切片 B 铺路）─────────────────────

/** 跑一票（假 Harness，不碰真库），返回落盘的 session.json。 */
async function runOneTicket(
	store: WorkerSessionStore,
	sessionExtra: Record<string, unknown>,
	conversationId: number,
): Promise<Record<string, unknown>> {
	const dir = mkdtempSync(join(tmpdir(), "run-ticket-store-"));
	try {
		// 预写终态 REPORT：续行主循环直接收口，不进入接续轮。
		writeFileSync(
			join(dir, "REPORT.md"),
			'```json\n{"status":"ready","summary":"完成"}\n```\n',
			"utf8",
		);
		const conversation = {
			id: conversationId,
			submit: async () => ({ wait: async () => undefined }),
			context: async () => ({ messages: [] }),
			abort: async () => undefined,
		};
		const harness = {
			createConversation: async () => conversation,
			conversation: async () => undefined,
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
			ticketId: "T-store",
			dir,
			workDir: dir,
			instruction: "写 REPORT",
			doneWhen: "REPORT 存在",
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
			bind: () => undefined,
			unbind: () => undefined,
			sessionExtra,
			store,
			sessionDir: dir,
		});
		assert.deepEqual(result, { ok: true });
		return JSON.parse(readFileSync(join(dir, "session.json"), "utf8")) as Record<
			string,
			unknown
		>;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("新票写入 store：host 路径写 host，runtime 仍保留", async () => {
	const record = await runOneTicket("host", { runtime: "host" }, 501);
	assert.equal(record.conversationId, 501);
	assert.equal(record.store, "host");
	assert.equal(record.runtime, "host");
	assert.equal(typeof record.updatedAt, "string");
});

test("新票写入 store：pool 路径写 pool，poolIndex 仍保留", async () => {
	const record = await runOneTicket("pool", { poolIndex: 2 }, 502);
	assert.equal(record.conversationId, 502);
	assert.equal(record.store, "pool");
	assert.equal(record.poolIndex, 2);
	assert.equal("runtime" in record, false);
});
