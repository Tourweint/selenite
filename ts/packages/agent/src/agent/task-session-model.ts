/**
 * 执行会话模型 / 推理档按会话隔离（2026-12-12 切片 B 最后一个硬前提）。
 *
 * 主 Harness 的 `settings` 是进程级一份，但 pi-durable 的 `pi.agent` 本来就是
 * **按会话**存的（`AgentState.model` / `thinkingLevel`，types.d.ts:482-485），
 * 生成时每次按该会话的引用解析（generation.js:47-48）。所以隔离不需要改内核：
 *   - 每张票的（路由 + 模型）注册一份专用 provider（`task-<hash>`，见
 *     `taskSessionModelRef`），会话的 `pi.agent.model` 指向它；
 *   - 推理档写同一会话的 `pi.agent.thinkingLevel`，不经过全局 settings；
 *   - 主聊天 / 其他票继续引用自己的 provider / model，互不覆盖。
 *
 * 本模块只做「给一条 task- 会话算出该写什么 + 写进去」；不切执行路径：
 * 现有 host / pool 仍跑自己的 Harness，只有调用方显式传 `taskModel` 时才生效。
 *
 * 回滚：`TASK_SESSION_MODEL_ISOLATION=false/0/off` → 不注册专用 provider，
 * 所有 task- 会话回到当前全局聊天模型（与开关前同样的 provider 行为），
 * 推理档不生效。默认开；主库目前没有执行会话，展示回声会话不传 `taskModel`，
 * 因此默认开对现状零影响。
 */

import type { Conversation } from "@earendil-works/pi-durable";
import type { ThinkingLevel } from "@lifediary/shared";
import {
	chatModelRef,
	isFaux,
	readLlmConfig,
	TASK_SESSION_PROVIDER_PREFIX,
	taskSessionModelRef,
	type ModelRef,
} from "@lifediary/llm";
import { CTX } from "./shared.ts";

/** 一张票的模型快照（与 `EmployeeProfile` / `QueuedRun` 的同名部分对齐）。 */
export interface TaskSessionModelSpec {
	/** 基座模型 id（profile / 执行器「干活模型」）；空 = 跟随当前全局模型 */
	model?: string;
	/** providers.json 的供应商 id；给了就必须包含该模型 */
	providerId?: string;
	/** 票面 modelRoute；给了就以它为准（跨供应商） */
	route?: { baseUrl: string; keyEnv: string };
	/** 七档推理档；缺省 off（任务会话不继承全局默认档） */
	reasoning?: ThinkingLevel;
	contextWindow?: number;
	maxTokens?: number;
}

export interface TaskSessionModelPlan {
	/** 要写进 `pi.agent.model` 的引用；undefined = 无模型（调用方自行报错） */
	model?: ModelRef;
	/** 要写进 `pi.agent.thinkingLevel` 的档；undefined = 不写（回滚路径） */
	thinkingLevel?: ThinkingLevel;
	/** true = 走了专用 provider；false = 全局模型 / faux */
	isolated: boolean;
}

/**
 * 开关（2026-12-12）：默认开；只有 false / 0 / off 才关。
 * 每次现读 env，改完重启生效（与 `TASK_SESSION_RESUME_GUARD` 同口径）。
 */
export function taskSessionModelIsolationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.TASK_SESSION_MODEL_ISOLATION ?? "").trim().toLowerCase();
	return !["false", "0", "off"].includes(raw);
}

/** 这条模型引用是不是执行会话专用 provider（用于跳过全局模型修复 / 思考升级）。 */
export function isTaskSessionModelRef(
	ref: { provider?: string | null } | null | undefined,
): boolean {
	return Boolean(ref?.provider?.startsWith(TASK_SESSION_PROVIDER_PREFIX));
}

/**
 * 一张票要写进会话的模型 / 推理档。
 *
 * - 开关关 / faux：全局聊天模型（`#think-off` 变体），不注册专用 provider、不写档位；
 * - 开关开：模型为空且没指定推理档 → 全局模型；否则按票面模型（或全局模型）
 *   注册 `task-` provider，并写 `reasoning`（缺省 off）。
 *
 * 抛错 = 票面模型不可用（未知供应商 / 无 key）；调用方应把票判失败，
 * 不能静默换一个模型继续跑（与 `configurePoolModel` 的口径一致）。
 */
export function planTaskSessionModel(
	spec: TaskSessionModelSpec,
	env: NodeJS.ProcessEnv = process.env,
): TaskSessionModelPlan {
	const config = readLlmConfig();
	const globalRef = (): TaskSessionModelPlan => ({
		model: config ? chatModelRef("off") : undefined,
		isolated: false,
	});

	const explicitModel = spec.model?.trim();
	if (!taskSessionModelIsolationEnabled(env) || isFaux()) return globalRef();
	if (!explicitModel && !spec.reasoning && !spec.providerId && !spec.route) return globalRef();

	const modelId = explicitModel || config?.model.modelId;
	if (!modelId) throw new Error("执行会话模型隔离：没有可用模型（LLM 未配置）");
	const target = taskSessionModelRef(
		{
			modelId,
			// 只有显式票面模型才允许跨供应商猜；跟随全局模型时钉住全局供应商。
			providerId: spec.providerId ?? (explicitModel ? undefined : config?.model.provider),
			route: spec.route,
			contextWindow: spec.contextWindow,
			maxTokens: spec.maxTokens,
		},
		env,
	);
	return {
		model: { provider: target.provider, modelId: target.modelId },
		thinkingLevel: spec.reasoning ?? "off",
		isolated: true,
	};
}

/**
 * 把计划写进已有会话（续跑 / 已打开的 task- 会话）。
 *
 * 只在模型或档位真的不同时 `configure()`，避免每轮白写一次 durable。
 * 回滚路径会把 `thinkingLevel` 清回 null（不留下上一形态的档位）。
 */
export async function configureTaskSessionModel(
	conversation: Pick<Conversation, "agent" | "configure">,
	spec: TaskSessionModelSpec,
	env: NodeJS.ProcessEnv = process.env,
): Promise<TaskSessionModelPlan> {
	const plan = planTaskSessionModel(spec, env);
	if (!plan.model) return plan;
	const agent = await conversation.agent(CTX).catch(() => null);
	const sameModel =
		agent?.model?.provider === plan.model.provider && agent.model.modelId === plan.model.modelId;
	const sameLevel = (agent?.thinkingLevel ?? "off") === (plan.thinkingLevel ?? "off");
	if (sameModel && sameLevel) return plan;
	await conversation.configure(
		{ model: plan.model, thinkingLevel: plan.thinkingLevel ?? null },
		CTX,
	);
	return plan;
}
