import assert from "node:assert/strict";
import { test } from "node:test";
import { createSseDecoder, encodeSseEvent, type ChatEvent } from "@lifediary/shared";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatMessageLine, formatProgressLine, formatReport } from "./delegation-delegation-kickoff.ts";
import { startDelegation } from "./delegation-start-delegation.ts";
import type { DelegationEvent, DelegationMirrorEntry, DelegationReport } from "./delegation-delegation-kickoff.ts";
import { DelegationMessages } from "./delegation-messages.ts";
import type {
	ChancellorEvent,
	ChancellorRequest,
	TicketResult,
} from "@lifediary/chancellor";

function result(overrides: Partial<TicketResult> = {}): TicketResult {
	return {
		ticketId: "T-1",
		status: "done",
		line: "改完了",
		tasks: [],
		...overrides,
	};
}

/**
 * 假 chancellor：`sync` 在返回 Promise 之前先发事件，模拟 `runChancellor`
 * "第一次 await 之前就拿到单号"的行为。
 */
function fakeRun(
	sync: (emit: (event: ChancellorEvent) => void) => void,
	finish: Promise<TicketResult>,
): (request: ChancellorRequest, options: { onEvent?: (event: ChancellorEvent) => void }) => Promise<TicketResult> {
	return (_request, options) => {
		sync((event) => options.onEvent?.(event));
		return finish;
	};
}

test("立即返回任务单号，并把 domain 传给负责人", async () => {
	const events: DelegationEvent[] = [];
	let seen: ChancellorRequest | undefined;
	let resolveFinish: (value: TicketResult) => void = () => undefined;
	const finish = new Promise<TicketResult>((resolve) => {
		resolveFinish = resolve;
	});

	const { ticketId, outcome } = startDelegation(
		{ conversationId: 7, domain: "前端", requirement: "把按钮改成蓝色" },
		{
			run: (request, options) => {
				seen = request;
				options.onEvent?.({ type: "ticket", ticketId: "T-1", message: "已受理" });
				return finish;
			},
			emit: (_conversationId, event) => events.push(event),
			report: () => undefined,
			autoReport: false,
		},
	);

	// 关键：返回的时候单号已经有了，没有等后台跑完。
	assert.equal(ticketId, "T-1");
	assert.equal(seen?.requirement, "把按钮改成蓝色");
	assert.equal(seen?.domain, "前端");
	assert.equal(events.length, 1);
	assert.deepEqual(
		{
			type: events[0]?.type,
			ticketId: events[0]?.type === "delegate" ? events[0].ticketId : "",
			domain: events[0]?.type === "delegate" ? events[0].domain : "",
			phase: events[0]?.type === "delegate" ? events[0].phase : "",
			done: events[0]?.type === "delegate" ? events[0].done : -1,
			total: events[0]?.type === "delegate" ? events[0].total : -1,
			current: events[0]?.type === "delegate" ? events[0].current : "",
			lastAction: events[0]?.type === "delegate" ? events[0].lastAction : "",
		},
		{
			type: "delegate",
			ticketId: "T-1",
			domain: "前端",
			phase: "accepted",
			done: 0,
			total: 0,
			current: "已受理",
			lastAction: "已受理",
		},
	);
	assert.match(events[0]?.type === "delegate" ? events[0].lastHeartbeat ?? "" : "", /^\d{4}-/);

	resolveFinish(result({ ticketId: "T-1" }));
	await outcome;
});

test("domain 只作标签随票透传，不再带 managers / managerIdentity", async () => {
	let seen: ChancellorRequest | undefined;
	const { outcome } = startDelegation(
		{ conversationId: 11, domain: "frontend", requirement: "把登录页的按钮对齐" },
		{
			run: (request, options) => {
				seen = request;
				options.onEvent?.({ type: "ticket", ticketId: "T-9", message: "已受理" });
				return Promise.resolve(result({ ticketId: "T-9" }));
			},
			emit: () => undefined,
			report: () => undefined,
			autoReport: false,
		},
	);
	await outcome;

	assert.equal(seen?.domain, "frontend", "domain 随票落盘，任务中心看得出是哪个领域派的");
	const raw = (seen ?? {}) as Record<string, unknown>;
	assert.equal("managers" in raw, false, "分管已撤：请求不再带 managers");
	assert.equal("managerIdentity" in raw, false, "不再注入领域负责人身份");
});

test("派活留言：受理落一条 out（带发送者），终态落一条 in", async () => {
	// 2026-11-07 派活留言：任务详情要能回答"谁让我干这个"。
	const dir = mkdtempSync(join(tmpdir(), "lifediary-msg-"));
	const messages = new DelegationMessages(join(dir, "delegations.sqlite"));
	const realPath = process.env.DELEGATIONS_DB_PATH;
	process.env.DELEGATIONS_DB_PATH = join(dir, "delegations.sqlite");
	// delegation.ts 用模块级单例；探针里换落点，别写进真实 .data
	const { resetDelegationMessages } = await import("./delegation-messages.ts");
	resetDelegationMessages(join(dir, "delegations.sqlite"));
	try {
		const mirrored: DelegationMirrorEntry[] = [];
		const events: DelegationEvent[] = [];
		const { outcome, messageId } = startDelegation(
			{
				conversationId: 21,
				domain: "frontend",
				requirement: "把登录页的按钮对齐",
				sender: { kind: "chief", name: "总管" },
			},
			{
				run: (_request, options) => {
					options.onEvent?.({ type: "ticket", ticketId: "T-MSG", message: "已受理" });
					return Promise.resolve(result({ ticketId: "T-MSG", line: "对齐了，三个文件" }));
				},
				emit: (_conversationId, event) => events.push(event),
				mirror: (_ticketId, entry) => mirrored.push(entry),
				report: () => undefined,
				autoReport: false,
			},
		);
		await outcome;

		const stored = messages.list("T-MSG");
		assert.equal(stored.length >= 2, true, `至少 out + in 两条，实际 ${stored.length}`);
		const out = stored.find((m) => m.direction === "out");
		const back = stored.find((m) => m.direction === "in");
		assert.ok(out, "必须有派出去的那条");
		assert.equal(out?.fromKind, "chief");
		assert.equal(out?.fromName, "总管");
		assert.match(out?.body ?? "", /按钮对齐/);
		assert.ok(back, "必须有交回来的那条");
		assert.match(back?.body ?? "", /三个文件/);
		assert.equal(back?.fromKind, "worker", "新消息路径的汇报来自工人，不是执行端");
		assert.equal(back?.fromName, "工人");
		// 2026-12-08 P1：出站 messageId 在工具返回值 / 留言行 / 专线条目三处共享。
		assert.ok(messageId, "工具返回值必须带 messageId");
		assert.equal(out?.messageId, messageId);
		const outMirror = mirrored.find(
			(entry) => (entry.data as { messageId?: string } | undefined)?.messageId === messageId,
		);
		assert.ok(outMirror, "专线里必须有同一 messageId 的出站消息");
		assert.equal(outMirror?.entryKind, "agent.message");
		assert.equal((outMirror?.data as { direction?: string } | undefined)?.direction, "in");
		// 入站汇报：留言行与专线条目共享另一个 messageId。
		assert.ok(back?.messageId, "汇报留言必须带 messageId");
		const backMirror = mirrored.find(
			(entry) => (entry.data as { messageId?: string } | undefined)?.messageId === back?.messageId,
		);
		assert.ok(backMirror, "专线里必须有同一 messageId 的汇报消息");
		assert.equal(backMirror?.entryKind, "agent.message");
		assert.equal((backMirror?.data as { direction?: string } | undefined)?.direction, "out");
		// 现场推送：出站与入站各一帧 agent_message，方向相对本会话。
		const agentFrames = events.filter((event) => event.type === "agent_message");
		assert.equal(agentFrames.length, 2, "出站 + 入站两条现场推送");
		const outFrame = agentFrames.find((event) => event.type === "agent_message" && event.direction === "out");
		const inFrame = agentFrames.find((event) => event.type === "agent_message" && event.direction === "in");
		assert.equal(outFrame?.type === "agent_message" ? outFrame.message.from.kind : "", "chief");
		assert.equal(outFrame?.type === "agent_message" ? outFrame.message.messageId : "", messageId);
		assert.equal(inFrame?.type === "agent_message" ? inFrame.message.from.kind : "", "worker");
		assert.equal(inFrame?.type === "agent_message" ? inFrame.message.messageId : "", back?.messageId);
		// 终态汇报带 terminal：worker-message 的全局订阅靠它跳过，避免同一 messageId 写两遍。
		assert.equal(
			inFrame?.type === "agent_message" ? inFrame.terminal : undefined,
			true,
			"settle 的入站汇报必须标 terminal",
		);
		// delegate 帧带上新消息路径的 messageId（前端据此不画旧派活 chip）。
		// accepted 帧在单号刚出来时发出，早于消息创建，允许没有；终态帧必须有。
		const delegateFrames = events.filter((event) => event.type === "delegate");
		assert.ok(delegateFrames.length > 0);
		assert.ok(
			delegateFrames.some((event) => event.type === "delegate" && Boolean(event.messageId)),
			"至少一帧 delegate 带消息 id",
		);
		// P2-B：所有 delegate 帧都标明走新消息路径（accepted 帧还没有 messageId）
		assert.ok(
			delegateFrames.every((event) => event.type === "delegate" && event.messagePath === true),
			"delegate 帧全部带 messagePath",
		);
		const settleFrame = delegateFrames.at(-1);
		assert.equal(
			settleFrame?.type === "delegate" ? settleFrame.messageId : "",
			back?.messageId,
			"终态帧带汇报消息 id",
		);
		assert.equal(messages.list("T-NOT-EXIST").length, 0, "没有记录 = 空数组，不是错误");
	} finally {
		resetDelegationMessages();
		if (realPath === undefined) delete process.env.DELEGATIONS_DB_PATH;
		else process.env.DELEGATIONS_DB_PATH = realPath;
		messages.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("回滚：AGENT_MESSAGE_ENABLED=false 回到纯文本回执与旧镜像", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-msg-off-"));
	const messages = new DelegationMessages(join(dir, "delegations.sqlite"));
	const realPath = process.env.DELEGATIONS_DB_PATH;
	const realFlag = process.env.AGENT_MESSAGE_ENABLED;
	process.env.DELEGATIONS_DB_PATH = join(dir, "delegations.sqlite");
	process.env.AGENT_MESSAGE_ENABLED = "false";
	const { resetDelegationMessages } = await import("./delegation-messages.ts");
	resetDelegationMessages(join(dir, "delegations.sqlite"));
	try {
		const mirrored: DelegationMirrorEntry[] = [];
		const events: DelegationEvent[] = [];
		const { outcome, messageId } = startDelegation(
			{
				conversationId: 22,
				domain: "frontend",
				requirement: "把按钮改蓝",
				sender: { kind: "chief", name: "总管" },
			},
			{
				run: (_request, options) => {
					options.onEvent?.({ type: "ticket", ticketId: "T-OFF", message: "已受理" });
					return Promise.resolve(result({ ticketId: "T-OFF", line: "改完了" }));
				},
				emit: (_conversationId, event) => events.push(event),
				mirror: (_ticketId, entry) => mirrored.push(entry),
				report: () => undefined,
				autoReport: false,
			},
		);
		await outcome;

		assert.equal(messageId, undefined, "关掉后工具返回值不出现 messageId");
		assert.equal(
			events.some((event) => event.type === "agent_message"),
			false,
			"关掉后不发 agent_message 帧",
		);
		assert.equal(
			events.every(
				(event) => event.type !== "delegate" || event.messageId === undefined,
			),
			true,
			"关掉后 delegate 帧不带 messageId（旧 chip 路径）",
		);
		assert.equal(
			events.every(
				(event) => event.type !== "delegate" || event.messagePath === undefined,
			),
			true,
			"关掉后 delegate 帧不带 messagePath（旧 chip 路径）",
		);
		const stored = messages.list("T-OFF");
		assert.equal(stored.length, 2);
		assert.ok(stored.every((row) => row.messageId === undefined), "旧路径留言行不带 messageId");
		assert.equal(mirrored[0]?.entryKind, undefined);
		assert.equal(mirrored[0]?.text, "【留言】总管：把按钮改蓝");
		assert.equal(mirrored[1]?.entryKind, undefined);
		assert.equal(mirrored[1]?.text, "【汇报】改完了");
		assert.equal(stored.find((row) => row.direction === "in")?.fromKind, "system");
	} finally {
		resetDelegationMessages();
		if (realPath === undefined) delete process.env.DELEGATIONS_DB_PATH;
		else process.env.DELEGATIONS_DB_PATH = realPath;
		if (realFlag === undefined) delete process.env.AGENT_MESSAGE_ENABLED;
		else process.env.AGENT_MESSAGE_ENABLED = realFlag;
		messages.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("派活汇报：执事派单方 → 汇报 to=partner（与留言行同一 messageId）", async () => {
	// 2026-12-08 P2-B：P1 把汇报 to 硬编码成总管，执事派的活汇报会投错人。
	const dir = mkdtempSync(join(tmpdir(), "lifediary-msg-partner-"));
	const messages = new DelegationMessages(join(dir, "delegations.sqlite"));
	const realPath = process.env.DELEGATIONS_DB_PATH;
	process.env.DELEGATIONS_DB_PATH = join(dir, "delegations.sqlite");
	const { resetDelegationMessages } = await import("./delegation-messages.ts");
	resetDelegationMessages(join(dir, "delegations.sqlite"));
	try {
		const reports: DelegationReport[] = [];
		const events: DelegationEvent[] = [];
		const { outcome } = startDelegation(
			{
				conversationId: 31,
				domain: "frontend",
				requirement: "把登录页的按钮对齐",
				sender: { kind: "partner", id: "p-1", name: "信使甲" },
			},
			{
				run: (_request, options) => {
					options.onEvent?.({ type: "ticket", ticketId: "T-P", message: "已受理" });
					return Promise.resolve(result({ ticketId: "T-P", line: "对齐了，三个文件" }));
				},
				emit: (_conversationId, event) => events.push(event),
				mirror: () => undefined,
				report: (_conversationId, report) => reports.push(report),
				autoReport: true,
			},
		);
		await outcome;

		assert.equal(reports.length, 1);
		const report = reports[0]!;
		assert.ok(report.agent, "P2-B：汇报带完整消息，不只是 messageId");
		assert.equal(report.agent.messageId, report.messageId);
		assert.equal(report.agent.from.kind, "worker");
		assert.equal(report.agent.from.id, "T-P");
		assert.deepEqual(
			report.agent.to,
			{ kind: "partner", id: "p-1", name: "信使甲" },
			"执事派的活汇报回执事，不是总管",
		);
		const back = messages.list("T-P").find((row) => row.direction === "in");
		assert.equal(back?.messageId, report.agent.messageId, "留言行与消息共享 id");

		const frames = events.filter(
			(event): event is Extract<DelegationEvent, { type: "delegate" }> => event.type === "delegate",
		);
		assert.ok(frames.length > 0);
		assert.ok(
			frames.every((frame) => frame.messagePath === true),
			"每一帧 delegate 都标明走新消息路径",
		);
		assert.equal(frames.at(-1)?.messageId, report.agent.messageId, "终态帧带汇报消息 id");
	} finally {
		resetDelegationMessages();
		if (realPath === undefined) delete process.env.DELEGATIONS_DB_PATH;
		else process.env.DELEGATIONS_DB_PATH = realPath;
		messages.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("汇报消息：report.agent 优先（to / createdAt 原样），旧调用仍退回总管", async () => {
	const { reportAgentMessageOf } = await import("@lifediary/agent/agent/lifecycle-thinking.ts");
	const agent = {
		messageId: "m-1",
		threadId: "T-1",
		from: { kind: "worker" as const, id: "T-1", name: "工人" },
		to: { kind: "partner" as const, id: "p-1", name: "信使甲" },
		messageKind: "report" as const,
		body: "改完了",
		status: "delivered" as const,
		createdAt: "2026-12-08T01:02:03.000Z",
	};
	const report = {
		ticketId: "T-1",
		domain: "frontend",
		phase: "done" as const,
		text: "改完了",
		messageId: "m-1",
		agent,
	};
	assert.equal(reportAgentMessageOf(report), agent, "带完整消息时原样使用（含 to / createdAt）");
	assert.equal(reportAgentMessageOf(report)?.createdAt, "2026-12-08T01:02:03.000Z");

	const legacy = reportAgentMessageOf({
		ticketId: "T-1",
		domain: "frontend",
		phase: "done",
		text: "改完了",
		messageId: "m-2",
	});
	assert.equal(legacy?.to.kind, "chief", "旧调用只有 messageId → 仍按 P1 口径回总管");
	assert.equal(legacy?.body, "改完了");
	assert.equal(reportAgentMessageOf({ ticketId: "T-1", domain: "", phase: "done", text: "x" }), null);
});

test("后台完成：发终态 +「需要你」并回灌会话", async () => {
	const events: DelegationEvent[] = [];
	const reports: DelegationReport[] = [];

	const { outcome } = startDelegation(
		{ conversationId: 9, domain: "文档", requirement: "整理变更记录" },
		{
			run: fakeRun(
				(emit) => emit({ type: "ticket", ticketId: "T-2", message: "已受理" }),
				Promise.resolve(
					result({
						ticketId: "T-2",
						status: "needs_you",
						line: "缺一份素材",
						attention: { kind: "need_input", question: "把原始素材发我？" },
					}),
				),
			),
			emit: (_conversationId, event) => events.push(event),
			report: (_conversationId, report) => reports.push(report),
			autoReport: true,
		},
	);

	await outcome;

	const terminal = events.filter((event) => event.type === "delegate").at(-1);
	assert.equal(terminal?.type, "delegate");
	if (terminal?.type === "delegate") {
		assert.equal(terminal.phase, "needs_you");
		assert.equal(terminal.ticketId, "T-2");
		assert.equal(terminal.domain, "文档");
		assert.equal(terminal.message, "缺一份素材");
	}
	const attention = events.find((event) => event.type === "attention");
	assert.ok(attention);
	if (attention?.type === "attention") {
		assert.equal(attention.ticketId, "T-2");
		assert.equal(attention.kind, "need_input");
		assert.equal(attention.question, "把原始素材发我？");
	}
	assert.equal(reports.length, 1);
	assert.equal(reports[0]?.phase, "needs_you");
	assert.match(reports[0]?.text ?? "", /T-2/);
	assert.match(reports[0]?.text ?? "", /文档/);
});

test("续跑的单号对不上时改派新单", async () => {
	const requests: ChancellorRequest[] = [];
	const events: DelegationEvent[] = [];

	const { ticketId, fellBack } = startDelegation(
		{ conversationId: 11, domain: "前端", requirement: "验证码 1234", resumeTicketId: "T-old" },
		{
			run: (request, options) => {
				requests.push(request);
				if (requests.length === 1) {
					// 续跑在派活前就被拒了：没有发任何带单号的事件。
					return Promise.reject(new Error("这张单已经结束"));
				}
				options.onEvent?.({ type: "ticket", ticketId: "T-new", message: "已受理" });
				return new Promise<TicketResult>(() => undefined);
			},
			emit: (_conversationId, event) => events.push(event),
			report: () => undefined,
			autoReport: false,
		},
	);

	assert.equal(requests.length, 2);
	assert.equal(requests[0]?.resumeTicketId, "T-old");
	assert.equal(requests[0]?.answer, "验证码 1234");
	assert.equal(requests[1]?.resumeTicketId, undefined);
	assert.equal(requests[1]?.requirement, "验证码 1234");
	assert.equal(requests[1]?.domain, "前端");
	// 第二次派活发了带单号的 ticket 事件；返回的也应当是这张新单，
	// 这样调用方不会把它当成续跑成功。
	assert.equal(ticketId, "T-new");
	assert.equal(fellBack, true);

	// 让第一次的拒绝被消费掉，避免测试进程里留下未处理拒绝。
	await new Promise((resolve) => setImmediate(resolve));
});

test("formatReport 按 80 字截断，并写清单号与领域", () => {
	const report = formatReport(
		result({ ticketId: "T-9", status: "done", line: "x".repeat(200) }),
		"前端",
	);
	assert.equal(report.phase, "done");
	assert.ok(report.text.startsWith("【任务 T-9 · 前端】已完成："));
	assert.equal(report.text.length, 80);
	assert.ok(report.text.endsWith("…"));
});

test("formatReport 填充产物指针（批 31）：截 3 个、无目录时缺省无字段", () => {
	const task = (dir: string) => ({ seq: 1, slug: "s", title: "t", status: "passed" as const, reason: "", dir });
	// 有任务目录：填 productDirs（最多 3 个，与 work-record 同口径）
	const withDirs = formatReport(
		result({
			ticketId: "T-10",
			status: "done",
			line: "ok",
			tasks: [task("runs/T-10/task-1"), task("runs/T-10/task-2"), task("runs/T-10/task-3"), task("runs/T-10/task-4")],
		}),
		"前端",
	);
	assert.deepEqual(withDirs.productDirs, ["runs/T-10/task-1", "runs/T-10/task-2", "runs/T-10/task-3"]);
	// 没有任务目录：无 productDirs 字段（旧结果逐字节不变）
	const noTasks = formatReport(result({ ticketId: "T-11", status: "done", line: "ok" }), "前端");
	assert.equal("productDirs" in noTasks, false, "无任务目录 → 缺省无字段");
	// 任务全无目录：同样缺省
	const emptyDirs = formatReport(
		result({
			ticketId: "T-12",
			status: "failed",
			line: "bad",
			tasks: [task("")],
		}),
		"前端",
	);
	assert.equal("productDirs" in emptyDirs, false, "目录全空 → 缺省无字段");
});

test("formatReport 失败/中断单带 resume（批次二），成功与 needs_you 不带", () => {
	const uuid = "3f2a91ff-ffff-4fff-8fff-ffffffffffff";
	const failed = formatReport(result({ ticketId: uuid, status: "failed", line: "编译炸了：第 3 步类型错误" }), "前端");
	assert.ok(failed.resume, "失败单有 resume");
	assert.equal(failed.resume?.id, uuid);
	assert.match(failed.resume?.id ?? "", /^[0-9a-f-]{36}$/i, "resume.id 为 uuid");
	assert.equal(failed.resume?.conversationId, `task-${uuid}`, "子会话对外 id 是 task-<id>");
	assert.ok(failed.resume?.partialReport.includes("类型错误"), "partialReport 带失败前已知进展");

	const aborted = formatReport(result({ ticketId: uuid, status: "aborted", line: "被打断" }), "前端");
	assert.ok(aborted.resume, "中断单同样可续接");

	const done = formatReport(result({ ticketId: uuid, status: "done", line: "好了" }), "前端");
	assert.equal("resume" in done, false, "成功单无 resume");
	const needsYou = formatReport(result({ ticketId: uuid, status: "needs_you", line: "问你" }), "前端");
	assert.equal("resume" in needsYou, false, "needs_you 无 resume");
});

test("SSE 编解码能往返 delegate / attention 的新字段", () => {
	const event: ChatEvent = {
		type: "delegate",
		ticketId: "T-3",
		domain: "桌面壳",
		phase: "running",
		done: 1,
		total: 3,
		current: "改窗口",
	};
	assert.deepEqual(createSseDecoder().push(encodeSseEvent(event)), [event]);

	const attention: ChatEvent = {
		type: "attention",
		ticketId: "T-3",
		domain: "桌面壳",
		kind: "need_action",
		question: "请点一下登录按钮",
	};
	assert.deepEqual(createSseDecoder().push(encodeSseEvent(attention)), [attention]);
});

// ── 任务专线双写（2026-11-08 扫尾批 8g）────────────────────

test("formatProgressLine / formatMessageLine 是单行、带阶段与计数", () => {
	assert.equal(
		formatProgressLine({ phase: "running", done: 1, total: 3, current: "改窗口" }),
		"【进度】进行中：改窗口（1/3）",
	);
	assert.equal(
		formatProgressLine({
			phase: "running",
			done: 0,
			total: 0,
			current: "等文件",
			waitingOn: "src/a.ts",
		}),
		"【进度】进行中：等文件，等 src/a.ts",
	);
	assert.equal(formatProgressLine({ phase: "accepted", done: 0, total: 0, current: "" }), "【进度】已受理：…");
	assert.equal(formatMessageLine("总管", "把按钮改蓝"), "【留言】总管：把按钮改蓝");
});

test("双写：工作视图开着时进度不镜像，只留言+汇报", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-mirror-"));
	const realPath = process.env.DELEGATIONS_DB_PATH;
	const realFlag = process.env.WORKER_WORK_VIEW;
	process.env.DELEGATIONS_DB_PATH = join(dir, "delegations.sqlite");
	process.env.WORKER_WORK_VIEW = "true";
	const { resetDelegationMessages } = await import("./delegation-messages.ts");
	resetDelegationMessages(join(dir, "delegations.sqlite"));
	try {
		const mirrored: Array<{ ticketId: string; entry: DelegationMirrorEntry }> = [];
		const { outcome } = startDelegation(
			{
				conversationId: 41,
				domain: "前端",
				requirement: "把按钮改蓝",
				sender: { kind: "chief", name: "总管" },
			},
			{
				run: (_request, options) => {
					options.onEvent?.({ type: "ticket", ticketId: "T-MIRROR", message: "已受理" });
					options.onEvent?.({ type: "planned", ticketId: "T-MIRROR", total: 2 });
					options.onEvent?.({ type: "task-start", ticketId: "T-MIRROR", slug: "改按钮" });
					options.onEvent?.({ type: "task-done", ticketId: "T-MIRROR", slug: "改按钮" });
					return Promise.resolve(result({ ticketId: "T-MIRROR", line: "改完了，两个文件" }));
				},
				emit: () => undefined,
				mirror: (ticketId, entry) => mirrored.push({ ticketId, entry }),
				report: () => undefined,
				autoReport: false,
			},
		);
		await outcome;

		assert.deepEqual(
			mirrored.map((item) => item.entry.kind),
			["message", "report"],
			"工作视图开着：进度走 work.jsonl，不再写专线；只保留留言与汇报",
		);
		assert.ok(mirrored.every((item) => item.ticketId === "T-MIRROR"));
		// 2026-12-08 P1：新消息路径下专线条目是 agent.message（带方向），
		// text 只是人读投影 / 旧路径文本。
		assert.equal(mirrored[0]?.entry.entryKind, "agent.message");
		assert.equal(mirrored[0]?.entry.text, "把按钮改蓝");
		assert.equal(
			(mirrored[0]?.entry.data as { direction?: string } | undefined)?.direction,
			"in",
			"任务专线里总管的话是入站",
		);
		assert.equal(mirrored[1]?.entry.entryKind, "agent.message");
		assert.equal(mirrored[1]?.entry.text, "改完了，两个文件");
		assert.equal(
			(mirrored[1]?.entry.data as { direction?: string } | undefined)?.direction,
			"out",
			"任务专线里工人的汇报是出站",
		);
		const outMessageId = (mirrored[0]?.entry.data as { messageId?: string } | undefined)
			?.messageId;
		const inMessageId = (mirrored[1]?.entry.data as { messageId?: string } | undefined)
			?.messageId;
		assert.ok(outMessageId, "出站消息必须带 messageId");
		assert.ok(inMessageId, "入站汇报必须带 messageId");
	} finally {
		resetDelegationMessages();
		if (realPath === undefined) delete process.env.DELEGATIONS_DB_PATH;
		else process.env.DELEGATIONS_DB_PATH = realPath;
		if (realFlag === undefined) delete process.env.WORKER_WORK_VIEW;
		else process.env.WORKER_WORK_VIEW = realFlag;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("回滚：WORKER_WORK_VIEW=false 时进度照旧镜像进专线", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-mirror-off-"));
	const realPath = process.env.DELEGATIONS_DB_PATH;
	const realFlag = process.env.WORKER_WORK_VIEW;
	process.env.DELEGATIONS_DB_PATH = join(dir, "delegations.sqlite");
	process.env.WORKER_WORK_VIEW = "false";
	const { resetDelegationMessages } = await import("./delegation-messages.ts");
	resetDelegationMessages(join(dir, "delegations.sqlite"));
	try {
		const mirrored: Array<{ ticketId: string; entry: DelegationMirrorEntry }> = [];
		const { outcome } = startDelegation(
			{
				conversationId: 41,
				domain: "前端",
				requirement: "把按钮改蓝",
				sender: { kind: "chief", name: "总管" },
			},
			{
				run: (_request, options) => {
					options.onEvent?.({ type: "ticket", ticketId: "T-MIRROR", message: "已受理" });
					return Promise.resolve(result({ ticketId: "T-MIRROR", line: "改完了，两个文件" }));
				},
				emit: () => undefined,
				mirror: (ticketId, entry) => mirrored.push({ ticketId, entry }),
				report: () => undefined,
				autoReport: false,
			},
		);
		await outcome;
		assert.deepEqual(
			mirrored.map((item) => item.entry.kind),
			["notice", "message", "report"],
		);
		assert.equal(mirrored[0]?.entry.text, "【进度】已受理：已受理");
	} finally {
		resetDelegationMessages();
		if (realPath === undefined) delete process.env.DELEGATIONS_DB_PATH;
		else process.env.DELEGATIONS_DB_PATH = realPath;
		if (realFlag === undefined) delete process.env.WORKER_WORK_VIEW;
		else process.env.WORKER_WORK_VIEW = realFlag;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resumeOnly：续跑被拒不改派新单，也不发失败播报", async () => {
	const requests: ChancellorRequest[] = [];
	const { ticketId, fellBack, outcome } = startDelegation(
		{
			conversationId: 42,
			domain: "前端",
			requirement: "验证码 1234",
			resumeTicketId: "T-DONE",
			resumeOnly: true,
		},
		{
			run: (request) => {
				requests.push(request);
				return Promise.reject(new Error("这单没有在等回答的任务"));
			},
			emit: () => {
				throw new Error("resumeOnly 被拒时不该发任何事件");
			},
			report: () => {
				throw new Error("resumeOnly 被拒时不该汇报");
			},
			autoReport: true,
		},
	);

	assert.equal(requests.length, 1, "只尝试续跑一次，没有第二次派活");
	assert.equal(requests[0]?.resumeTicketId, "T-DONE");
	assert.equal(requests[0]?.answer, "验证码 1234");
	assert.equal(fellBack, true);
	assert.equal(ticketId, "");
	await assert.rejects(outcome);
});

// ── 送达记账（2026-11-15 回信送达兜底，方案 §A.2）────────────────

test("settle 落待送达行并把行 id 随汇报带出；idle 单销为跳过", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lifediary-delivery-"));
	const realPath = process.env.DELEGATIONS_DB_PATH;
	process.env.DELEGATIONS_DB_PATH = join(dir, "delegations.sqlite");
	// 模块级单例要重指到临时库（照上一条留言测试的口径），否则 rm 会被打开的句柄卡住；
	// import 放 try 外面：try 块里的 const 在 finally 不可见。
	const { delegationMessages, resetDelegationMessages } = await import("./delegation-messages.ts");
	resetDelegationMessages(join(dir, "delegations.sqlite"));
	const reports: DelegationReport[] = [];
	try {
		// needs_you（非 idle）：汇报会写回 → in 行留 0，行 id 随 report 带出
		const { outcome } = startDelegation(
			{ conversationId: 9, domain: "文档", requirement: "整理变更记录" },
			{
				run: fakeRun(
					(emit) => emit({ type: "ticket", ticketId: "T-delivery", message: "已受理" }),
					Promise.resolve(
						result({ ticketId: "T-delivery", status: "needs_you", line: "缺一份素材" }),
					),
				),
				emit: () => undefined,
				report: (_conversationId, report) => reports.push(report),
				autoReport: true,
			},
		);
		await outcome;
		const tracked = reports[0]?.deliveryMessageId;
		assert.equal(typeof tracked, "number", "汇报带 deliveryMessageId");
		const undelivered = delegationMessages().listUndelivered();
		assert.deepEqual(
			undelivered.map((row) => row.id),
			[tracked],
			"in 行留 0，等写回成功销账",
		);
		delegationMessages().markDelivery(tracked as number, 1);
		assert.deepEqual(delegationMessages().listUndelivered(), [], "销账后清零");

		// idle（父单等子单）：按设计不写回 → 行直接销 2，不进补送扫描
		reports.length = 0;
		const { outcome: idleOutcome } = startDelegation(
			{ conversationId: 9, domain: "文档", requirement: "等子单" },
			{
				run: fakeRun(
					(emit) => emit({ type: "ticket", ticketId: "T-idle", message: "已受理" }),
					Promise.resolve(result({ ticketId: "T-idle", status: "idle", line: "等下一单" })),
				),
				emit: () => undefined,
				report: () => reports.push({} as DelegationReport),
				autoReport: true,
			},
		);
		await idleOutcome;
		assert.equal(reports.length, 0, "idle 不发汇报");
		assert.deepEqual(delegationMessages().listUndelivered(), [], "idle 的行已销为跳过");
	} finally {
		resetDelegationMessages();
		if (realPath === undefined) delete process.env.DELEGATIONS_DB_PATH;
		else process.env.DELEGATIONS_DB_PATH = realPath;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("按单指定的工作目录与权限档会进 ChancellorRequest（2026-11-17）", async () => {
	let seen: ChancellorRequest | undefined;
	const { ticketId } = startDelegation(
		{
			conversationId: 11,
			domain: "文档",
			requirement: "在子目录里改一个文件",
			workDir: "<repo>\\docs",
			employeePermission: "read",
		},
		{
			run: (request, options) => {
				seen = request;
				options.onEvent?.({ type: "ticket", ticketId: "T-wd", message: "已受理" });
				return Promise.resolve(result({ ticketId: "T-wd" }));
			},
			emit: () => undefined,
			report: () => undefined,
			autoReport: false,
		},
	);
	assert.equal(ticketId, "T-wd");
	assert.equal(seen?.workDir, "<repo>\\docs");
	// 权限档覆盖执行器设置里的默认值，其余执行器字段照带
	assert.equal(seen?.employeeProfile?.permission, "read");
});

test("续跑不带按单目录与权限（沿用原单快照）", async () => {
	let seen: ChancellorRequest | undefined;
	startDelegation(
		{
			conversationId: 12,
			domain: "文档",
			requirement: "验证码 1234",
			resumeTicketId: "T-old",
			workDir: "<repo>\\docs",
			employeePermission: "full",
		},
		{
			run: (request, options) => {
				seen = request;
				options.onEvent?.({ type: "ticket", ticketId: "T-old", message: "已受理" });
				return Promise.resolve(result({ ticketId: "T-old" }));
			},
			emit: () => undefined,
			report: () => undefined,
			autoReport: false,
		},
	);
	assert.equal(seen?.resumeTicketId, "T-old");
	assert.equal(seen?.employeeProfile?.permission, undefined, "续跑不覆盖权限档");
});
