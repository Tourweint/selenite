import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	GenerationTask,
	Harness,
	LiveDoc,
	MemoryStorage,
	createRegistry,
	type Conversation,
	type HarnessSettings,
} from "@earendil-works/pi-durable";
import { Chats } from "./shared.ts";
import { guardTaskSessionResume, taskSessionResumeGuardEnabled } from "./task-resume-guard.ts";

/**
 * 重启恢复排除任务执行会话（2026-12-12 切片 B 安全前提）：
 *
 * - 主库里同时有 `task-<票号>` 和普通会话的 live run 时，guard 只把任务会话的
 *   run 任务标成 abort；resume 后普通会话照常跑，任务会话不再发模型请求。
 * - 开关关（`TASK_SESSION_RESUME_GUARD=false/0/off`）时不拦，两者都恢复。
 *
 * 不起真进程 / 真模型：Harness 用 `MemoryStorage`，模型用 pi-ai 的 faux。
 * “进程重启”用同一个 storage 上再开一个 Harness 模拟；第一个 Harness 从不 resume，
 * live run 状态按 `startRun()` 的落库形状直接写（见 `parkLiveRun()`），因此没有
 * 在跑的调用会干扰第二个。
 */

const CTX = BACKGROUND_CONTEXT;

function baseSettings(): HarnessSettings {
	return {
		retry: { enabled: false },
		progress: { partialIntervalMs: 0, outputIntervalMs: 0 },
	};
}

function fauxModels() {
	const provider = fauxProvider();
	const models = createModels();
	models.setProvider(provider.provider);
	const model = provider.getModel();
	return {
		provider,
		models,
		modelRef: { provider: model.provider, modelId: model.id },
	};
}

async function openHarness(storage: MemoryStorage, models: ReturnType<typeof fauxModels>["models"]) {
	return Harness.open(
		storage,
		{
			models,
			registry: createRegistry(),
			settings: baseSettings(),
		},
		CTX,
	);
}

/** 建一条会话，并像 session-open / slice B 一样把外部 id 写进 `Chats`。 */
async function createChat(
	harness: Harness,
	externalId: string,
	modelRef: { provider: string; modelId: string },
): Promise<Conversation> {
	return harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: { model: modelRef },
			init: async (tx, conversationId) => {
				const chats = await tx.doc(Chats);
				chats.byExternal[externalId] = Number(conversationId);
			},
		},
		CTX,
	);
}

/**
 * 让会话进入“上次进程留下的 live run”状态：直接按 `startRun()` 的落库形状写
 * 用户条目 + placed 输入 + `pi.generation` 任务 + `pi.live.run`。
 *
 * 不用 `conversation.admit()`：它会 `#resume()` 打开调度（submissions.js 的
 * `#traced`），第一个 Harness 会当场把 run 跑起来，模拟不出“进程已死”的状态。
 */
async function parkLiveRun(harness: Harness, chat: Conversation): Promise<void> {
	await harness.commit(async (tx) => {
		const at = Date.now();
		const entry = await tx.appendEntry(chat.id, {
			kind: "pi.user",
			model: [{ role: "user", content: "你好", timestamp: at }],
		});
		const submission = await tx.createSubmission({
			conversationId: chat.id,
			type: "input",
			status: "placed",
			entry: entry.id,
		});
		const taskId = await tx.createTask(
			GenerationTask,
			{},
			{ ownership: { kind: "conversation" }, conversationId: chat.id },
		);
		const live = await tx.doc(LiveDoc, chat.id);
		live.run = { taskId, inputs: [submission.id], turns: 0, first: entry.id };
	}, CTX);
}

async function liveRunTaskIds(harness: Harness): Promise<Map<string, number>> {
	const inspection = await harness.inspect(CTX);
	const byConversation = new Map<string, number>();
	for (const { record } of inspection.tasks) {
		if (record.kind !== "pi.generation") continue;
		// TaskId 是 branded number，按原值存；String 只用于对会话键。
		byConversation.set(String(record.conversationId), record.id);
	}
	return byConversation;
}

async function setupMixedStore() {
	const storage = new MemoryStorage();
	const first = fauxModels();
	const opening = await openHarness(storage, first.models);
	const taskChat = await createChat(opening, "task-ticket-123", first.modelRef);
	const normalChat = await createChat(opening, "chat-normal-1", first.modelRef);
	await parkLiveRun(opening, taskChat);
	await parkLiveRun(opening, normalChat);

	const runTasks = await liveRunTaskIds(opening);
	assert.equal(runTasks.size, 2, "两条会话都应有一条 live 的 run 任务");
	assert.ok(runTasks.has(String(taskChat.id)));
	assert.ok(runTasks.has(String(normalChat.id)));

	// 模拟进程重启：同一个 storage 上再开一个 Harness（第一个从未 resume）。
	const second = fauxModels();
	second.provider.setResponses([fauxAssistantMessage("好的"), fauxAssistantMessage("好的")]);
	const reopened = await openHarness(storage, second.models);
	return { storage, reopened, second, taskChat, normalChat, runTasks };
}

test("开关缺省开；只有 false / 0 / off 才关", () => {
	assert.equal(taskSessionResumeGuardEnabled({}), true);
	assert.equal(taskSessionResumeGuardEnabled({ TASK_SESSION_RESUME_GUARD: "" }), true);
	assert.equal(taskSessionResumeGuardEnabled({ TASK_SESSION_RESUME_GUARD: "true" }), true);
	for (const off of ["false", "0", "off", " OFF "]) {
		assert.equal(taskSessionResumeGuardEnabled({ TASK_SESSION_RESUME_GUARD: off }), false, off);
	}
});

test("resume 前排除 task- 会话：普通会话恢复，task- 会话被 abort 且不发模型请求", async () => {
	const { reopened, second, taskChat, normalChat, runTasks } = await setupMixedStore();

	const guarded = await guardTaskSessionResume(reopened, CTX);
	assert.deepEqual(guarded, { taskConversations: 1, liveRuns: 1, aborted: 1, failed: 0 });

	reopened.resume();
	await reopened.waitForIdle(CTX);

	const taskLive = await reopened.snapshot(LiveDoc, taskChat.id, CTX);
	const normalLive = await reopened.snapshot(LiveDoc, normalChat.id, CTX);
	assert.equal(taskLive?.run, undefined, "task- 会话的 run 应已结束");
	assert.equal(taskLive?.runFailure?.reason, "aborted", "task- 会话应记 aborted 失败原因");
	assert.equal(normalLive?.run, undefined, "普通会话的 run 应正常结束");
	assert.equal(normalLive?.runFailure, undefined, "普通会话不应有失败原因");

	assert.equal(second.provider.state.callCount, 1, "只有普通会话发了一次模型请求");
	// 会话句柄绑在各自的 Harness 上：重启后的读取要用新 Harness 的句柄，
	// 不能拿第一个（已“死”）Harness 的句柄读缓存。
	const reopenedNormal = await reopened.conversation(normalChat.id, CTX);
	const reopenedTask = await reopened.conversation(taskChat.id, CTX);
	assert.ok(reopenedNormal);
	assert.ok(reopenedTask);
	const normalView = await reopenedNormal.context(CTX);
	assert.ok(
		normalView.messages.some((message) => message.role === "assistant"),
		"普通会话应拿到回答",
	);
	const taskView = await reopenedTask.context(CTX);
	assert.ok(
		!taskView.messages.some((message) => message.role === "assistant"),
		"task- 会话不应产生任何模型回答",
	);

	const taskRunTask = await reopened.getTask(runTasks.get(String(taskChat.id)) as never, CTX);
	assert.equal(taskRunTask?.state.status, "terminal", "task- 会话的 run 任务应落终态");
});

test("开关关：不拦，普通会话与 task- 会话都恢复", async () => {
	const { reopened, second, taskChat, normalChat } = await setupMixedStore();

	// 开 = 调用 guard；关 = 不调用（lifecycle-harness 里由 taskSessionResumeGuardEnabled 决定）。
	assert.equal(taskSessionResumeGuardEnabled({ TASK_SESSION_RESUME_GUARD: "false" }), false);
	reopened.resume();
	await reopened.waitForIdle(CTX);

	const taskLive = await reopened.snapshot(LiveDoc, taskChat.id, CTX);
	const normalLive = await reopened.snapshot(LiveDoc, normalChat.id, CTX);
	assert.equal(taskLive?.run, undefined);
	assert.equal(normalLive?.run, undefined);
	assert.equal(taskLive?.runFailure, undefined, "关时 task- 会话不应被 abort");
	assert.equal(normalLive?.runFailure, undefined);
	assert.equal(second.provider.state.callCount, 2, "两条会话各发一次模型请求");
});
