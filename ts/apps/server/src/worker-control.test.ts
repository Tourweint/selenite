import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmployeeKind } from "@lifediary/chancellor/types";
import { registerAcpControl } from "@lifediary/chancellor/employee/acp/control";
import {
	abortTicket,
	registerTicketAbort,
	sayWorker,
	setHostControl,
	setPoolControl,
	unregisterTicketAbort,
} from "./worker-control.ts";

test("票级取消控制器：注册后可中止，摘掉后查不到", () => {
	const ticketId = "T-abort-1";
	const controller = new AbortController();
	registerTicketAbort(ticketId, controller);
	assert.equal(abortTicket(ticketId), true);
	assert.equal(controller.signal.aborted, true);
	// abortTicket 用过即摘（同一票不会重复触发）。
	assert.equal(controller.signal.aborted, true);
	assert.equal(abortTicket(ticketId), false);

	const second = new AbortController();
	registerTicketAbort("T-abort-2", second);
	unregisterTicketAbort("T-abort-2");
	assert.equal(abortTicket("T-abort-2"), false);
	assert.equal(second.signal.aborted, false, "摘掉的控制器不应被中止");
});

test("sayWorker：pool 走池控制面", async () => {
	const calls: Array<{ ticketId: string; text: string; mode: string }> = [];
	setPoolControl({
		abort: async () => ({ ok: true }),
		say: async (ticketId, text, mode) => {
			calls.push({ ticketId, text, mode });
			return { ok: true };
		},
	});
	try {
		const result = await sayWorker("pool", "T-pool-1", "[插话]\n换成 A", "steer");
		assert.deepEqual(result, { ok: true });
		assert.equal(calls.length, 1);
		assert.deepEqual(calls[0], {
			ticketId: "T-pool-1",
			text: "[插话]\n换成 A",
			mode: "steer",
		});
	} finally {
		setPoolControl(null);
	}
});

test("sayWorker：pool 未接线时如实返回错误", async () => {
	setPoolControl(null);
	const result = await sayWorker("pool", "T-pool-2", "在吗", "followUp");
	assert.equal(result.ok, false);
	assert.match(result.message ?? "", /未接线/);
});

test("sayWorker：外部 CLI 没有注入口", async () => {
	for (const employee of ["claude-code", "codex", "opencode", "mcp", "phone"] as const) {
		const result = await sayWorker(employee, `T-${employee}`, "插一句", "steer");
		assert.equal(result.ok, false, `${employee} 不该被当成可注入口`);
		assert.equal(result.message, "外部 CLI 打手没有注入口");
	}
});

test("sayWorker：历史 native 单 / 无 employee 字段的老单并入 pool", async () => {
	const calls: string[] = [];
	setPoolControl({
		abort: async () => ({ ok: true }),
		say: async (ticketId) => {
			calls.push(ticketId);
			return { ok: true };
		},
	});
	try {
		// 2026-11-23：native 已退役；持久化数据里仍可能是这个值（类型外），按 pool 送。
		const legacyNative = "native" as unknown as EmployeeKind;
		assert.deepEqual(
			await sayWorker(legacyNative, "T-native-legacy", "插一句", "steer"),
			{ ok: true },
		);
		assert.deepEqual(
			await sayWorker(undefined, "T-old-ticket", "插一句", "steer"),
			{ ok: true },
		);
		assert.deepEqual(calls, ["T-native-legacy", "T-old-ticket"]);
	} finally {
		setPoolControl(null);
	}
});

test("sayWorker：ACP 会话优先，审批答复按选项名匹配（2026-12-07）", async () => {
	const answers: boolean[] = [];
	const unregister = registerAcpControl("T-acp-1", {
		ticketId: "T-acp-1",
		deliverAnswer: (allow) => {
			answers.push(allow);
			return true;
		},
		cancel: () => {},
		hasPendingPermission: () => true,
	});
	try {
		assert.deepEqual(await sayWorker("opencode", "T-acp-1", "允许", "steer"), {
			ok: true,
		});
		assert.deepEqual(await sayWorker("opencode", "T-acp-1", "Reject", "steer"), {
			ok: true,
		});
		// 说不清 = 拒绝（fail-closed），不是放任。
		assert.deepEqual(await sayWorker("opencode", "T-acp-1", "你看着办", "steer"), {
			ok: true,
		});
		assert.deepEqual(answers, [true, false, false]);
	} finally {
		unregister();
	}
	// 摘线后回到旧口径：一次性外部 CLI 没有注入口。
	const after = await sayWorker("opencode", "T-acp-1", "允许", "steer");
	assert.equal(after.ok, false);
	assert.equal(after.message, "外部 CLI 打手没有注入口");
});

test("sayWorker：ACP 会话命中但不在等审批时如实返回错误", async () => {
	const unregister = registerAcpControl("T-acp-2", {
		ticketId: "T-acp-2",
		deliverAnswer: () => false,
		cancel: () => {},
		hasPendingPermission: () => false,
	});
	try {
		const result = await sayWorker("opencode", "T-acp-2", "允许", "steer");
		assert.equal(result.ok, false);
		assert.match(result.message ?? "", /没有在等审批/);
	} finally {
		unregister();
	}
});

test("sayWorker：host 走 host 控制面，不落到池（2026-12-05 双运行时）", async () => {
	const poolCalls: string[] = [];
	const hostCalls: string[] = [];
	setPoolControl({
		abort: async () => ({ ok: true }),
		say: async (ticketId) => {
			poolCalls.push(ticketId);
			return { ok: true };
		},
	});
	setHostControl({
		abort: async () => ({ ok: true }),
		say: async (ticketId, text, mode) => {
			hostCalls.push(`${ticketId}:${mode}:${text}`);
			return { ok: true };
		},
	});
	try {
		assert.deepEqual(await sayWorker("host", "T-host-1", "[插话]\n换成 B", "steer"), {
			ok: true,
		});
		assert.deepEqual(hostCalls, ["T-host-1:steer:[插话]\n换成 B"]);
		assert.deepEqual(poolCalls, [], "host 票不该落到池控制面");
	} finally {
		setPoolControl(null);
		setHostControl(null);
	}
});

test("sayWorker：host 未接线时如实返回错误", async () => {
	setHostControl(null);
	const result = await sayWorker("host", "T-host-2", "在吗", "steer");
	assert.equal(result.ok, false);
	assert.match(result.message ?? "", /host 运行时未接线/);
});
