import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { intake } from "./intake.ts";
import { Store } from "./store.ts";
import type { Ticket } from "./types.ts";

/** 仿 intake.test.ts 的 tempRoot：每次一份临时 runs/，finally close，不碰 live 库。 */
function tempRoot(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chancellor-orch-"));
	return path.join(dir, "runs");
}

function ticketDir(store: Store, id: string): string {
	return store.ticketDir(id);
}

test("O1：迁移后 tickets 表含 5 个编排列 + 2 个索引", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		const db = (store as unknown as { conn: () => import("node:sqlite").DatabaseSync }).conn();
		const cols = db.prepare("PRAGMA table_info(tickets)").all() as Array<{ name: string }>;
		const names = cols.map((c) => c.name);
		for (const col of ["group_id", "depends_on", "budget_json", "spent_json", "blocked_reason"]) {
			assert.ok(names.includes(col), `缺列 ${col}`);
		}
		const indexes = db.prepare("PRAGMA index_list(tickets)").all() as Array<{ name: string }>;
		const idx = indexes.map((i) => i.name);
		assert.ok(idx.includes("idx_tickets_group"), "缺 idx_tickets_group");
		assert.ok(idx.includes("idx_tickets_parent"), "缺 idx_tickets_parent");
	} finally {
		store.close();
	}
});

test("O1：childrenOf 从 ticket.json 明文返回子票（含新字段）", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		const parent = intake(store, "父任务", { dry: false, maxTasks: 1, workRoot }, "pool");
		const child = intake(
			store,
			"B 子任务",
			{ dry: false, maxTasks: 1, workRoot },
			"pool",
			undefined,
			parent.id,
			undefined,
			undefined,
			undefined,
			"grp-1",
			[parent.id],
			{ maxTokens: 100, maxMinutes: 5, maxToolCalls: 10, onExceed: "pause" },
		);
		assert.equal(child.parentTicketId, parent.id);
		assert.equal(child.groupId, "grp-1");
		assert.deepEqual(child.dependsOn, [parent.id]);
		assert.equal(child.blockedReason, "deps");
		const children = store.childrenOf(parent.id);
		assert.equal(children.length, 1);
		assert.equal(children[0]!.id, child.id);
		// childrenOf 读的是磁盘 ticket.json，新字段必须在 ticket.json 里存在。
		assert.equal(children[0]!.groupId, "grp-1");
		assert.deepEqual(children[0]!.dependsOn, [parent.id]);
		assert.equal(children[0]!.budgetJson?.maxTokens, 100);
	} finally {
		store.close();
	}
});

test("O1：ticketsInGroup / ticketsByBlockedReason 只读同组 / 指定阻塞原因", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		const a = intake(store, "A", { dry: false, maxTasks: 1, workRoot }, "pool", undefined, undefined, undefined, undefined, undefined, "grp-x");
		intake(store, "B", { dry: false, maxTasks: 1, workRoot }, "pool", undefined, undefined, undefined, undefined, undefined, "grp-x", [a.id]);
		intake(store, "other", { dry: false, maxTasks: 1, workRoot }, "pool", undefined, undefined, undefined, undefined, undefined, "grp-y");
		assert.equal(store.ticketsInGroup("grp-x").length, 2);
		assert.equal(store.ticketsByBlockedReason("deps").length, 1);
	} finally {
		store.close();
	}
});

test("O2：坏 JSON 的 ticket.json 不把 childrenOf / 组查询读挂", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		const parent = intake(store, "P", { dry: false, maxTasks: 1, workRoot }, "pool");
		const child = intake(store, "C", { dry: false, maxTasks: 1, workRoot }, "pool", undefined, parent.id);
		const file = path.join(ticketDir(store, child.id), "ticket.json");
		// 坏数据直接写进 ticket.json：读的一方必须跳过坏票而不是抛。
		fs.writeFileSync(file, "{not valid json", "utf8");
		assert.deepEqual(store.childrenOf(parent.id), []);
		assert.deepEqual(store.ticketsInGroup("grp-none"), []);
		// 写回一张好票确认后续仍能读。
		const good: Ticket = { ...child, groupId: "grp-z" };
		fs.writeFileSync(file, JSON.stringify(good), "utf8");
		assert.equal(store.childrenOf(parent.id).length, 1);
	} finally {
		store.close();
	}
});

test("O2：JSON 字段坏数据（字符串坏值）落库容错，saveTicket 不抛", () => {
	const workRoot = tempRoot();
	const store = new Store(workRoot);
	try {
		const t = intake(store, "bad-json", { dry: false, maxTasks: 1, workRoot }, "pool");
		// dependsOn 写成非数组的坏值：jsonOrNull 仍序列化成功，DB 里留下坏数据；
		// 真正的容错在读侧（parseBudget / parseSpent / readJson），这里只确认落库不抛。
		const withBad = { ...t, dependsOn: "not-an-array" as unknown as string[] };
		assert.doesNotThrow(() => store.saveTicket(withBad));
	} finally {
		store.close();
	}
});
