/**
 * 重启恢复排除任务执行会话（2026-12-12 切片 B 安全前提）。
 *
 * 主 Harness 打开后会 `resume()`，把上次进程留下的 live run 接着跑。切片 B 把
 * 新票直接放进主库的 `task-<票号>` 会话执行；chancellor 也会按票据恢复自己的
 * inflight → 两边同时跑同一张单，就是双重执行。
 *
 * 这里在 `resume()` 之前做一次最小拦截：从 `Chats` 映射里取出外部 id 以 `task-`
 * 开头的会话，把其中仍 live 的 `pi.generation`（run）任务用上游 `abortTask()`
 * 中止。中止是 durable 的：resume 后内核先跑 abort 处理器（结束这一轮、结算输入），
 * 不会再发模型请求；它拥有的工具任务由上游的 abort 级联一并标记。
 *
 * 为什么不用 `abandonOnRestart`：它是 `TaskOptions` 的创建期不可变标记，而 run
 * 任务由 `submit()` 内部创建，宿主拿不到创建点；`HarnessOptions` 也没有 resume
 * 过滤钩子。改 pi-durable 源码不在本切片范围。
 *
 * 回滚：`TASK_SESSION_RESUME_GUARD=false` / `0` / `off` 时整块跳过，回到改动前
 * “所有 live run 都恢复”的行为。默认开：这是切片 B 的安全前提；只读 env，
 * 不进插件页（改完重启生效，与 open 时机的读取一致）。
 */

import type { Context } from "@earendil-works/chord/context";
import { GenerationTask, type Harness } from "@earendil-works/pi-durable";
import { Chats, TASK_CONVERSATION_PREFIX } from "./shared.ts";

/** run 任务的 kind；用定义里的名字，避免和上游命名漂移。 */
const RUN_TASK_KIND = GenerationTask.definition.name;

export interface TaskResumeGuardResult {
	/** `Chats` 映射里外部 id 以 `task-` 开头的会话数。 */
	taskConversations: number;
	/** 这些会话里仍 live 的 run 任务数。 */
	liveRuns: number;
	/** 已成功提交 abort 标记的 run 任务数。 */
	aborted: number;
	/** 中止失败的任务数（只告警，不挡启动）。 */
	failed: number;
}

/** 开关：缺省开；显式 `false` / `0` / `off` 才关（回到所有 live run 都恢复的旧行为）。 */
export function taskSessionResumeGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.TASK_SESSION_RESUME_GUARD ?? "").trim().toLowerCase();
	return !(raw === "false" || raw === "0" || raw === "off");
}

/**
 * 在 `harness.resume()` 之前调用：把 `task-` 会话的 live run 任务标成 abort。
 *
 * 只读（`snapshot` / `inspect`）加 abort 提交，不启用调度；单个任务中止失败不挡启动，
 * 结果里的计数交给调用方记一行服务端日志（只记条数，不含会话内容）。
 */
export async function guardTaskSessionResume(
	harness: Harness,
	context: Context,
): Promise<TaskResumeGuardResult> {
	const result: TaskResumeGuardResult = {
		taskConversations: 0,
		liveRuns: 0,
		aborted: 0,
		failed: 0,
	};

	const chats = await harness.snapshot(Chats, context);
	const taskConversationIds = new Set<string>();
	for (const [externalId, internalId] of Object.entries(chats?.byExternal ?? {})) {
		if (externalId.startsWith(TASK_CONVERSATION_PREFIX)) {
			taskConversationIds.add(String(internalId));
		}
	}
	result.taskConversations = taskConversationIds.size;
	// 主库还没有任务会话（切片 B 之前最常见）：连 live 任务都不用扫。
	if (taskConversationIds.size === 0) return result;

	const inspection = await harness.inspect(context);
	const runTasks = inspection.tasks.filter(
		({ record }) =>
			record.kind === RUN_TASK_KIND && taskConversationIds.has(String(record.conversationId)),
	);
	result.liveRuns = runTasks.length;

	for (const { record } of runTasks) {
		try {
			await harness.abortTask(record.id, context);
			result.aborted += 1;
		} catch (error) {
			result.failed += 1;
			const detail = error instanceof Error ? error.message : String(error);
			// 原始错误可能带上游地址，只留摘要；会话内容不进来。
			console.warn(
				`[agent] TASK_SESSION_RESUME_GUARD 中止 run 任务失败（继续启动）: ${detail.slice(0, 120)}`,
			);
		}
	}

	return result;
}
