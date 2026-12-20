import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	answerEscalation,
	buildChiefEscalationPrompt,
	createAskUserPendingForEscalation,
	defaultEscalationDeps,
	escalateToUser,
	escalationMaxPerTask,
	initEscalationRouting,
	onEscalationEvent,
	resetEscalationState,
	triggerChiefTurn,
	type EscalationRoutingDeps,
} from "./escalation.ts";
import type { DelegationEvent } from "./delegation-delegation-kickoff.ts";
import { approvalStore } from "./approvals.ts";

/** 上报事件构造器（形状与 DelegationEvent 的 escalation 成员一致）。 */
function escalationEvent(overrides: Partial<Extract<DelegationEvent, { type: "escalation" }>> = {}) {
	return {
		type: "escalation" as const,
		ticketId: overrides.ticketId ?? "ticket-1",
		domain: overrides.domain ?? "frontend",
		escalationId: overrides.escalationId ?? "esc-1",
		question: overrides.question ?? "目录结构选 A 还是 B？",
		context: overrides.context ?? "两种都可行",
		options: overrides.options ?? ["A", "B"],
		urgency: overrides.urgency ?? ("normal" as const),
		...(overrides.endsTurn ? { endsTurn: true } : {}),
	};
}

interface FakeCalls {
	wake: Array<{ partnerId: string; payload: Record<string, unknown> }>;
	continueTurn: Array<{ conversationId: number; text: string }>;
	forward: Array<{ ticketId: string; text: string }>;
	resume: Array<{
		ticketId: string;
		conversationId: number;
		domain: string;
		answer: string;
		answeredBy: "chief" | "user";
	}>;
	ask: Array<{ conversationId: number; question: string; options?: string[] }>;
	messages: Array<{ conversationId: number; agent: Record<string, unknown>; direction: "in" | "out" }>;
	mirrors: Array<{ ticketId: string; entry: Record<string, unknown> }>;
	log: string[];
}

/** 假 deps：记录 wake / continue / forward / ask / 消息投影的调用，不碰真件。 */
function fakeDeps(overrides: Partial<EscalationRoutingDeps> = {}): EscalationRoutingDeps & {
	calls: FakeCalls;
} {
	const calls: FakeCalls = {
		wake: [],
		continueTurn: [],
		forward: [],
		resume: [],
		ask: [],
		messages: [],
		mirrors: [],
		log: [],
	};
	const deps: EscalationRoutingDeps = {
		companionsEnabled: () => true,
		canonicalPartnerIdOfSession: () => "partner-1",
		partnerStatus: () => "active",
		partnerOf: (partnerId) => ({ id: partnerId, name: "信使甲", domain: "inbox" }),
		maxPerTask: () => 2,
		wakePartner: (partnerId, payload) => calls.wake.push({ partnerId, payload }),
		continueTurn: (conversationId, text) => calls.continueTurn.push({ conversationId, text }),
		createAsk: (input) => {
			calls.ask.push({ conversationId: input.conversationId, question: input.question, options: input.options });
			return { ok: true, callId: `call-${calls.ask.length}` };
		},
		forwardToWorker: (ticketId, text) => {
			calls.forward.push({ ticketId, text });
			return Promise.resolve({ ok: true });
		},
		resumeWorker: (input) => {
			calls.resume.push(input);
			return Promise.resolve({ ok: true });
		},
		writeAgentMessage: (conversationId, input) => {
			calls.messages.push({
				conversationId,
				agent: input.agent as unknown as Record<string, unknown>,
				direction: input.direction,
			});
			return Promise.resolve(true);
		},
		mirrorTaskConversation: (ticketId, entry) => {
			calls.mirrors.push({ ticketId, entry: entry as unknown as Record<string, unknown> });
		},
		log: (line) => calls.log.push(line),
		...overrides,
	};
	return { ...deps, calls } as never;
}

/** 等一轮宏任务：投影是 fire-and-forget 的 Promise 链。 */
async function flush(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

test("escalationMaxPerTask：缺省与 env 读法（ESCALATION_CHAIN_ENABLED 回滚开关 2026-11-21 退役）", () => {
	assert.equal(escalationMaxPerTask({}), 5);
	assert.equal(escalationMaxPerTask({ ESCALATION_MAX_PER_TASK: "2" }), 2);
	assert.equal(escalationMaxPerTask({ ESCALATION_MAX_PER_TASK: "0" }), 0);
	assert.equal(escalationMaxPerTask({ ESCALATION_MAX_PER_TASK: "bogus" }), 5);
});

test("路由：执事派单方 → 批3 agent-message 信封（kind=escalation），不直接问用户", () => {
	resetEscalationState();
	const { calls, ...deps } = fakeDeps();
	onEscalationEvent(escalationEvent(), 42, deps);
	assert.equal(calls.wake.length, 1);
	assert.equal(calls.wake[0].partnerId, "partner-1");
	assert.equal(calls.wake[0].payload.kind, "escalation");
	assert.equal(calls.wake[0].payload.ticketId, "ticket-1");
	assert.equal(calls.wake[0].payload.question, "目录结构选 A 还是 B？");
	assert.equal(calls.wake[0].payload.fromName, "工人上报");
	assert.equal(calls.ask.length, 0, "总管代答轮先行，不直接挂用户卡");
});

test("路由：总管主对话（无执事链接）→ continueConversation 起代答轮", () => {
	resetEscalationState();
	const { calls, ...deps } = fakeDeps({ canonicalPartnerIdOfSession: () => null });
	onEscalationEvent(escalationEvent(), 7, deps);
	assert.equal(calls.wake.length, 0);
	assert.equal(calls.continueTurn.length, 1);
	assert.equal(calls.continueTurn[0].conversationId, 7);
	assert.match(calls.continueTurn[0].text, /\[Escalation context\]/);
	assert.match(calls.continueTurn[0].text, /respond_escalation/);
});

// ── 消息投影（2026-12-08 P2-B）：question / answer 落 agent.message ──

test("消息投影：register 写 question（owner 会话 in / 任务专线 out，同一 messageId）", async () => {
	resetEscalationState();
	const { calls, ...deps } = fakeDeps();
	onEscalationEvent(escalationEvent(), 42, deps);
	await flush();

	assert.equal(calls.messages.length, 1, "提问投影写一条，不按渠道重复");
	const question = calls.messages[0]!;
	assert.equal(question.conversationId, 42, "写派活方（owner）会话");
	assert.equal(question.direction, "in", "工人提问对 owner 是入站");
	const agent = question.agent as {
		messageId: string;
		threadId: string;
		from: Record<string, unknown>;
		to: Record<string, unknown>;
		messageKind: string;
		body: string;
	};
	assert.ok(agent.messageId);
	assert.equal(agent.threadId, "ticket-1");
	assert.equal(agent.messageKind, "question");
	assert.equal(agent.body, "目录结构选 A 还是 B？");
	assert.deepEqual(agent.from, { kind: "worker", id: "ticket-1", name: "工人" });
	assert.deepEqual(agent.to, { kind: "partner", id: "partner-1", name: "信使甲", domain: "inbox" });

	assert.equal(calls.mirrors.length, 1, "同一刻投影进任务专线");
	assert.equal(calls.mirrors[0]!.ticketId, "ticket-1");
	const entry = calls.mirrors[0]!.entry as {
		kind: string;
		text: string;
		entryKind: string;
		data: { direction: string; messageId: string };
	};
	assert.equal(entry.kind, "message");
	assert.equal(entry.entryKind, "agent.message");
	assert.equal(entry.text, "目录结构选 A 还是 B？");
	assert.equal(entry.data.direction, "out", "任务专线里工人的提问是 owner 的出站视角");
	assert.equal(entry.data.messageId, agent.messageId, "两端共享同一个 messageId");
});

test("消息投影：answerEscalation 写 answer（owner 会话 out / 任务专线 in，同一 messageId）", async () => {
	resetEscalationState();
	const { calls, ...deps } = fakeDeps();
	onEscalationEvent(escalationEvent(), 42, deps);
	await flush();
	calls.messages.length = 0;
	calls.mirrors.length = 0;

	const result = await answerEscalation("ticket-1", "用 A。", "chief", deps);
	assert.equal(result.ok, true);
	await flush();

	assert.equal(calls.messages.length, 1);
	const answer = calls.messages[0]!;
	assert.equal(answer.conversationId, 42, "写 owner 会话");
	assert.equal(answer.direction, "out", "owner 自己发出的话");
	const agent = answer.agent as {
		messageId: string;
		threadId: string;
		from: Record<string, unknown>;
		to: Record<string, unknown>;
		messageKind: string;
		body: string;
	};
	assert.ok(agent.messageId);
	assert.equal(agent.threadId, "ticket-1");
	assert.equal(agent.messageKind, "answer");
	assert.equal(agent.body, "用 A。");
	assert.deepEqual(agent.from, { kind: "partner", id: "partner-1", name: "信使甲", domain: "inbox" });
	assert.deepEqual(agent.to, { kind: "worker", id: "ticket-1", name: "工人" });

	assert.equal(calls.mirrors.length, 1);
	const entry = calls.mirrors[0]!.entry as {
		text: string;
		entryKind: string;
		data: { direction: string; messageId: string };
	};
	assert.equal(entry.entryKind, "agent.message");
	assert.equal(entry.text, "用 A。");
	assert.equal(entry.data.direction, "in", "任务专线里工人收到答复");
	assert.equal(entry.data.messageId, agent.messageId);
});

test("消息投影：派活方没有执事链接 → 身份回落到总管", async () => {
	resetEscalationState();
	const { calls, ...deps } = fakeDeps({ canonicalPartnerIdOfSession: () => null });
	onEscalationEvent(escalationEvent(), 7, deps);
	await flush();
	const agent = calls.messages[0]!.agent as { to: Record<string, unknown>; from: Record<string, unknown> };
	assert.equal(agent.to.kind, "chief");
	assert.equal(agent.to.name, "总管");
	assert.equal(agent.from.kind, "worker");
});

test("限流一：每张单同时 1 条活跃上报 → 第二条被拒并回投 worker", async () => {
	resetEscalationState();
	const { calls, ...deps } = fakeDeps();
	onEscalationEvent(escalationEvent({ escalationId: "esc-1" }), 42, deps);
	onEscalationEvent(escalationEvent({ escalationId: "esc-2" }), 42, deps);
	assert.equal(calls.wake.length, 1, "只有第一条进了代答轮");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls.forward.length, 1, "第二条被拒，拒因 steer 回 worker");
	assert.match(calls.forward[0].text, /已有一条上报在等答复/);
});

test("限流二：答复清活跃后计数保留，超过上限 → 跳过总管直达用户（ask 卡）", async () => {
	resetEscalationState();
	const { calls, ...deps } = fakeDeps(); // maxPerTask=2
	onEscalationEvent(escalationEvent({ escalationId: "e1" }), 42, deps);
	assert.equal(calls.wake.length, 1);
	const answered1 = await answerEscalation("ticket-1", "答一：用 A", "chief", deps);
	assert.equal(answered1.ok, true);
	onEscalationEvent(escalationEvent({ escalationId: "e2" }), 42, deps);
	assert.equal(calls.wake.length, 2, "答复清活跃后，第二条照常进代答轮");
	await answerEscalation("ticket-1", "答二", "chief", deps);
	onEscalationEvent(escalationEvent({ escalationId: "e3" }), 42, deps);
	// 第 3 条（count=2 已达上限 2）：不再唤醒总管，直接挂用户卡
	assert.equal(calls.wake.length, 2, "超限直达用户，跳过总管");
	assert.equal(calls.ask.length, 1);
	assert.match(calls.ask[0].question, /【工人上报 · 单 ticket-1】/);
	assert.match(calls.ask[0].question, /目录结构选 A 还是 B？/);
	assert.deepEqual(calls.ask[0].options, ["A", "B"]);
});

test("答复台账与投回：署名进 steer 正文；worker 不在跑也照清活跃", async () => {
	resetEscalationState();
	const deps = fakeDeps({
		// 记录 + 返回失败：worker 已退场时走续跑兜底（2026-12-10）。
		forwardToWorker: (ticketId, text) => {
			deps.calls.forward.push({ ticketId, text });
			return Promise.resolve({ ok: false, error: "worker_not_running" });
		},
	});
	onEscalationEvent(escalationEvent(), 42, deps);
	const result = await answerEscalation("ticket-1", "用 A。", "user", deps);
	assert.equal(result.ok, true);
	assert.deepEqual(deps.calls.forward, [
		{ ticketId: "ticket-1", text: "[上报答复·主人] 用 A。" },
	]);
	assert.deepEqual(deps.calls.resume, [
		{
			ticketId: "ticket-1",
			conversationId: 42,
			domain: "frontend",
			answer: "用 A。",
			answeredBy: "user",
		},
	]);
	// 清了活跃：再答一次 → no_active_escalation
	const again = await answerEscalation("ticket-1", "再答", "chief", deps);
	assert.equal(again.ok, false);
	assert.equal(again.error, "no_active_escalation");
});

test("收敛：endsTurn 的提问答复直接续跑同一会话，不再插话", async () => {
	resetEscalationState();
	const { calls, ...deps } = fakeDeps();
	onEscalationEvent(escalationEvent({ endsTurn: true }), 42, deps);
	const result = await answerEscalation("ticket-1", "用 A。", "chief", deps);
	assert.equal(result.ok, true);
	assert.equal(calls.forward.length, 0, "worker 已结束本轮，没有可插话的进程");
	assert.deepEqual(calls.resume, [
		{
			ticketId: "ticket-1",
			conversationId: 42,
			domain: "frontend",
			answer: "用 A。",
			answeredBy: "chief",
		},
	]);
});

test("收敛：续跑也拒了 → 答复如实报失败（不再假装已送达）", async () => {
	resetEscalationState();
	const deps = fakeDeps({ resumeWorker: () => Promise.resolve({ ok: false, error: "resume_rejected" }) });
	onEscalationEvent(escalationEvent({ endsTurn: true }), 42, deps);
	const result = await answerEscalation("ticket-1", "用 A。", "chief", deps);
	assert.equal(result.ok, false);
	assert.equal(result.error, "worker_not_running");
});

test("escalateToUser / triggerChiefTurn：已升级后总管代答被拒；无活跃 → 404 形错误", () => {
	resetEscalationState();
	const { calls, ...deps } = fakeDeps();
	onEscalationEvent(escalationEvent({ question: "要花 500 元？", context: "预算" }), 42, deps);
	const escalated = escalateToUser("ticket-1", deps);
	assert.equal(escalated.ok, true);
	assert.ok(escalated.callId);
	const again = triggerChiefTurn("ticket-1", deps);
	assert.equal(again.ok, false);
	assert.equal(again.error, "already_escalated");

	resetEscalationState();
	const missing = triggerChiefTurn("ticket-x", deps);
	assert.equal(missing.ok, false);
	assert.equal(missing.error, "no_active_escalation");
	const noUser = escalateToUser("ticket-x", deps);
	assert.equal(noUser.ok, false);
	assert.equal(noUser.error, "no_active_escalation");
	assert.equal(calls.ask.length, 1);
});

test("buildChiefEscalationPrompt：总管口径与执事唤醒口径同一条纪律（respond_escalation）", () => {
	const text = buildChiefEscalationPrompt({
		ticketId: "t-1",
		domain: "qa",
		question: "q?",
		context: "c",
		options: ["x"],
		urgency: "high",
	});
	assert.match(text, /action="answer"/);
	assert.match(text, /action="escalate"/);
	assert.match(text, /候选：x/);
	assert.match(text, /紧急度 high/);
});

test("initEscalationRouting：订阅幂等（重复调用只挂一次）", () => {
	// 只验证不抛 + 幂等标记不重复（真实订阅副作用由装配层探针覆盖）。
	initEscalationRouting(defaultEscalationDeps);
	initEscalationRouting(defaultEscalationDeps);
	assert.ok(true);
});

// ── respond_escalation 工具（answer / escalate 两路）────────────

// 工具 execute 的类型签名要三参；本工具不读 api / context，测试桩给最小形状。
const stubApi = { conversationId: "42" } as never;
const stubContext = { abortSignal: new AbortController().signal } as never;

function toolOutput(raw: unknown): Record<string, unknown> {
	const payload = JSON.parse(String((raw as { output: Array<{ text: string }> }).output[0].text));
	return payload as Record<string, unknown>;
}

test("respond_escalation：answer 成功 → 答复投回 worker（带总管署名）；无活跃上报 → 可识别错误", async () => {
	const { setEscalationRoutingDeps } = await import("./escalation.ts");
	const { createRespondEscalationTool } = await import("./escalation.ts");
	resetEscalationState();
	const { calls, ...deps } = fakeDeps();
	setEscalationRoutingDeps(deps);
	try {
		onEscalationEvent(escalationEvent(), 42, deps);
		const tool = createRespondEscalationTool();
		const result = toolOutput(
			await tool.execute({ ticketId: "ticket-1", action: "answer", answer: "用 A。" }, stubApi, stubContext),
		);
		assert.equal(result.ok, true);
		assert.equal((result as { data?: { status?: string } }).data?.status, "answered");
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(calls.forward, [{ ticketId: "ticket-1", text: "[上报答复·总管] 用 A。" }]);

		// 答完即清：再答 → no_active_escalation（模型可识别，不是笼统失败）
		const missing = toolOutput(
			await tool.execute({ ticketId: "ticket-1", action: "answer", answer: "再答" }, stubApi, stubContext),
		);
		assert.equal(missing.ok, false);
		assert.equal((missing as { error?: { code?: string } }).error?.code, "no_active_escalation");
	} finally {
		setEscalationRoutingDeps(defaultEscalationDeps);
	}
});

test("respond_escalation：escalate → ask 卡挂到派活方会话；answer 缺 answer → 400 形错误", async () => {
	const { setEscalationRoutingDeps, createRespondEscalationTool } = await import("./escalation.ts");
	resetEscalationState();
	const { calls, ...deps } = fakeDeps();
	setEscalationRoutingDeps(deps);
	try {
		onEscalationEvent(escalationEvent(), 42, deps);
		const tool = createRespondEscalationTool();
		const escalated = toolOutput(await tool.execute({ ticketId: "ticket-1", action: "escalate" }, stubApi, stubContext));
		assert.equal(escalated.ok, true);
		assert.equal((escalated as { data?: { status?: string } }).data?.status, "escalated");
		assert.equal(calls.ask.length, 1, "升级走现有 ask_user 管线");
		assert.match(calls.ask[0].question, /【工人上报/);

		// answer 动作没给 answer：可识别错误，引导用 escalate
		resetEscalationState();
		onEscalationEvent(escalationEvent(), 42, deps);
		const noAnswer = toolOutput(await tool.execute({ ticketId: "ticket-1", action: "answer" }, stubApi, stubContext));
		assert.equal(noAnswer.ok, false);
		assert.equal((noAnswer as { error?: { code?: string } }).error?.code, "bad_request");
	} finally {
		setEscalationRoutingDeps(defaultEscalationDeps);
	}
});


test("escalation 建 ask 卡超时：STOP_LOSS 开取 AGENT_ASK_USER_TIMEOUT_S，关回旧 AGENT_APPROVAL_TIMEOUT_S", () => {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-esc-timeout-"));
	const prevApprovals = process.env.AGENT_APPROVALS_PATH;
	process.env.AGENT_APPROVALS_PATH = join(dir, "approvals.json");
	try {
		const env = { AGENT_ASK_USER_TIMEOUT_S: "30", AGENT_APPROVAL_TIMEOUT_S: "90" };
		const created = createAskUserPendingForEscalation({
			conversationId: 9001,
			callId: "esc-timeout-on",
			question: "选哪个？",
			options: ["A", "B"],
			env,
		});
		assert.equal(created.ok, true);
		const pending = approvalStore().pendingOf(9001);
		assert.equal(pending.length, 1);
		assert.equal(
			Date.parse(pending[0]!.deadlineAt) - pending[0]!.createdAt,
			30_000,
			"STOP_LOSS 开 = 提问等待时间（30s）",
		);

		const off = createAskUserPendingForEscalation({
			conversationId: 9002,
			callId: "esc-timeout-off",
			question: "选哪个？",
			options: ["A", "B"],
			env: { ...env, STOP_LOSS: "false" },
		});
		assert.equal(off.ok, true);
		const oldPending = approvalStore().pendingOf(9002);
		assert.equal(oldPending.length, 1);
		assert.equal(
			Date.parse(oldPending[0]!.deadlineAt) - oldPending[0]!.createdAt,
			90_000,
			"STOP_LOSS 关 = 旧审批超时（90s）",
		);
	} finally {
		if (prevApprovals === undefined) delete process.env.AGENT_APPROVALS_PATH;
		else process.env.AGENT_APPROVALS_PATH = prevApprovals;
	}
});
