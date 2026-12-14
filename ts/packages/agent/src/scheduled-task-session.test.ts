import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Conversation } from "@earendil-works/pi-durable";
import type { ResolvedChat } from "./agent/shared.ts";
import {
	ensureScheduledTaskSessionWith,
	isUsableLandingExternalId,
	resolveLanding,
	scheduledTaskExternalId,
	scheduledTaskName,
	scheduledTaskSessionEnabled,
	type ScheduledLandingOps,
} from "./scheduled-task-session.ts";

/**
 * 落点解析 / 按需建会话的纯单测（2026-12-14）。
 * 不碰 durable / .data：存储操作全部用内存假实现。
 */

const conversation = {
	configure: async () => undefined,
	agent: async () => ({ model: null, cwd: "" }),
} as unknown as Conversation;

function chat(internalId: number, externalId: string): ResolvedChat {
	return { conversation, externalId, internalId };
}

class FakeOps implements ScheduledLandingOps {
	readonly byExternal = new Map<string, ResolvedChat>();
	readonly byInternal = new Map<number, ResolvedChat>();
	readonly sessionOwner = new Map<number, string>();
	readonly links = new Map<string, number>();
	createCount = 0;
	prepareCalls: Array<{ externalId: string; owner: string; title: string }> = [];
	private nextInternal = 100;

	seed(externalId: string, internalId: number, options: { owner?: string } = {}): ResolvedChat {
		const value = chat(internalId, externalId);
		this.byExternal.set(externalId, value);
		this.byInternal.set(internalId, value);
		if (options.owner) this.sessionOwner.set(internalId, options.owner);
		return value;
	}

	async openByInternal(internalId: number): Promise<ResolvedChat | null> {
		return this.byInternal.get(internalId) ?? null;
	}

	async openByExternal(externalId: string): Promise<ResolvedChat | null> {
		return this.byExternal.get(externalId) ?? null;
	}

	async createOrOpen(externalId: string): Promise<ResolvedChat> {
		const existing = this.byExternal.get(externalId);
		if (existing) return existing;
		this.createCount += 1;
		return this.seed(externalId, this.nextInternal++);
	}

	partnerIdOfSession(internalId: number): string | null {
		return this.sessionOwner.get(internalId) ?? null;
	}

	findSideLink(owner: string, routeKey: string): { sessionId: number } | null {
		const sessionId = this.links.get(`${owner}|${routeKey}`);
		return sessionId === undefined ? null : { sessionId };
	}

	linkSide(owner: string, routeKey: string, sessionId: number): void {
		this.links.set(`${owner}|${routeKey}`, sessionId);
	}

	async prepare(value: ResolvedChat, owner: string, _origin: number | null, title: string): Promise<void> {
		this.prepareCalls.push({ externalId: value.externalId, owner, title });
	}
}

test("isUsableLandingExternalId：普通 chief / partner side 可用；canonical / task- / 群不可用", () => {
	assert.equal(isUsableLandingExternalId("30cb1b92-c0ce-4b2d-aab6-36d3da381112"), true);
	assert.equal(isUsableLandingExternalId("partner-chief-side-abcdef01"), true);
	assert.equal(isUsableLandingExternalId("partner-chief"), false, "canonical 是共享主会话");
	assert.equal(isUsableLandingExternalId("partner-x-group-g1"), false, "群会话不落任务");
	assert.equal(isUsableLandingExternalId("task-abc"), false, "派活展示会话不能跑任务");
	assert.equal(isUsableLandingExternalId(null), false);
});

test("resolveLanding：任务自己的普通会话 → 直接用（归档不判死）", async () => {
	const ops = new FakeOps();
	const plain = ops.seed("30cb1b92-c0ce-4b2d-aab6-36d3da381112", 3971);
	const result = await resolveLanding(
		{ conversationId: 3971, partnerId: null, reminderId: "legacy-4057", text: "每周复盘" },
		ops,
	);
	assert.deepEqual(result, { chat: plain, source: "task-conversation" });
	assert.equal(ops.createCount, 0);
});

test("resolveLanding：canonical / task- / 群 / 已删除 → 按需建会话", async () => {
	for (const [label, internalId, externalId] of [
		["canonical", 4328, "partner-chief"],
		["task-", 5000, "task-abc"],
		["群", 6000, "partner-chief-group-g1"],
	] as const) {
		const ops = new FakeOps();
		ops.seed(externalId, internalId);
		const result = await resolveLanding(
			{ conversationId: internalId, partnerId: null, reminderId: `r-${label}`, text: "任务" },
			ops,
		);
		assert.equal(result?.source, "created", `${label} 应走新建`);
		assert.equal(result?.chat.externalId.startsWith("sched-chief-"), true, `${label} 总管任务会话`);
		assert.equal(ops.createCount, 1, `${label} 只建一条`);
	}

	const deleted = new FakeOps();
	const result = await resolveLanding(
		{ conversationId: 9999, partnerId: null, reminderId: "r-deleted", text: "任务" },
		deleted,
	);
	assert.equal(result?.source, "created");
	assert.equal(result?.chat.externalId, "sched-chief-r-deleted");
});

test("resolveLanding：owner 优先级 = 显式 partnerId → 会话所属执事 → 总管", async () => {
	const explicit = new FakeOps();
	explicit.seed("partner-chief", 4328);
	const explicitResult = await resolveLanding(
		{ conversationId: 4328, partnerId: "writer", reminderId: "r1", text: "任务" },
		explicit,
	);
	assert.equal(explicitResult?.chat.externalId.startsWith("partner-writer-side-"), true);

	const fromSession = new FakeOps();
	fromSession.seed("partner-chief", 4328, { owner: "planner" });
	const sessionResult = await resolveLanding(
		{ conversationId: 4328, partnerId: null, reminderId: "r2", text: "任务" },
		fromSession,
	);
	assert.equal(sessionResult?.chat.externalId.startsWith("partner-planner-side-"), true);

	const chief = new FakeOps();
	chief.seed("partner-chief", 4328);
	const chiefResult = await resolveLanding(
		{ conversationId: 4328, partnerId: null, reminderId: "r3", text: "任务" },
		chief,
	);
	assert.equal(chiefResult?.chat.externalId, "sched-chief-r3");
});

test("ensureScheduledTaskSessionWith：同 reminderId 幂等、只建一条", async () => {
	const ops = new FakeOps();
	const first = await ensureScheduledTaskSessionWith(ops, "chief", "same-id", { text: "长任务" });
	const second = await ensureScheduledTaskSessionWith(ops, "chief", "same-id", { text: "长任务" });
	assert.ok(first && second);
	assert.equal(first.internalId, second.internalId);
	assert.equal(ops.createCount, 1);
	assert.equal(ops.prepareCalls.length, 2, "每次调用都做一次幂等准备");
});

test("ensureScheduledTaskSessionWith：不同 reminderId / 不同执事 → 不同会话", async () => {
	const ops = new FakeOps();
	const a = await ensureScheduledTaskSessionWith(ops, "chief", "r-a");
	const b = await ensureScheduledTaskSessionWith(ops, "chief", "r-b");
	const c = await ensureScheduledTaskSessionWith(ops, "writer", "r-a");
	assert.ok(a && b && c);
	assert.notEqual(a.externalId, b.externalId);
	assert.notEqual(a.externalId, c.externalId);
	assert.equal(c.externalId.startsWith("partner-writer-side-"), true);
});

test("ensureScheduledTaskSessionWith：side 8hex 由 sha256(reminderId) 前 8 位派生且稳定", async () => {
	const expected = `partner-writer-side-${createHash("sha256")
		.update("stable-reminder")
		.digest("hex")
		.slice(0, 8)}`;
	assert.equal(scheduledTaskExternalId("writer", "stable-reminder"), expected);
	const ops = new FakeOps();
	const first = await ensureScheduledTaskSessionWith(ops, "writer", "stable-reminder");
	const second = await ensureScheduledTaskSessionWith(ops, "writer", "stable-reminder");
	assert.equal(first?.externalId, expected);
	assert.equal(second?.internalId, first?.internalId);
});

test("ensureScheduledTaskSessionWith：同外部 id 已登记到别的会话 → 拒绝复用、不覆盖", async () => {
	const ops = new FakeOps();
	const reminderId = "conflict";
	const externalId = scheduledTaskExternalId("writer", reminderId);
	ops.seed(externalId, 700);
	ops.links.set(`writer|${externalId}`, 999);
	const result = await ensureScheduledTaskSessionWith(ops, "writer", reminderId, {
		text: "冲突",
	});
	assert.equal(result, null, "routeKey 冲突必须拒绝，让调用方回退旧链路");
	assert.equal(ops.links.get(`writer|${externalId}`), 999, "不能覆盖旧链接");
	assert.equal(ops.prepareCalls.length, 0);
});

test("resolveLanding：其它 reminderId 不会解析到同一条任务会话（隔离）", async () => {
	const ops = new FakeOps();
	const taskA = "partner-writer-side-" + createHash("sha256").update("A").digest("hex").slice(0, 8);
	ops.seed(taskA, 800, { owner: "writer" });
	ops.links.set(`writer|${taskA}`, 800);
	// 任务 B 的 owner 会话就是 A 的任务会话：作为“已有普通会话”它可用，会跑在 A 里，
	// 这是任务 B 自己 owner 指向 A 的结果；执行侧不会主动把 B 写到 A 的确定性 id。
	const result = await resolveLanding(
		{ conversationId: 800, partnerId: "writer", reminderId: "B", text: "任务 B" },
		ops,
	);
	assert.equal(result?.source, "task-conversation");
	assert.equal(result?.chat.internalId, 800);
	// 没有 owner 会话的 B 会拿到自己的确定性会话，不会复用 A。
	const fresh = new FakeOps();
	const createdB = await resolveLanding(
		{ conversationId: 4328, partnerId: "writer", reminderId: "B", text: "任务 B" },
		fresh,
	);
	assert.equal(createdB?.chat.externalId, scheduledTaskExternalId("writer", "B"));
});

test("回滚开关：默认开；false / 0 / off 关（大小写与空白容错）", () => {
	assert.equal(scheduledTaskSessionEnabled({}), true);
	assert.equal(scheduledTaskSessionEnabled({ SCHEDULED_TASK_SESSION: "true" }), true);
	for (const value of ["false", "FALSE", "0", "off", " OFF "]) {
		assert.equal(scheduledTaskSessionEnabled({ SCHEDULED_TASK_SESSION: value }), false, value);
	}
});

test("任务名规则：短任务整行；长任务取首个分句符号前；冒号/英文句点不切", () => {
	assert.equal(scheduledTaskName("每天 9:00 提醒我"), "每天 9:00 提醒我");
	assert.equal(
		scheduledTaskName("读 README.md 并总结这一周的变更，然后写一份复盘给我，再发到群里给大家看"),
		"读 README.md 并总结这一周的变更",
	);
	assert.equal(scheduledTaskName("【重要】先备份数据库"), "【重要】先备份数据库");
	assert.equal(scheduledTaskName("1、先做这个，再做那个"), "1、先做这个，再做那个");
	assert.equal(scheduledTaskName(""), "未命名");
});
