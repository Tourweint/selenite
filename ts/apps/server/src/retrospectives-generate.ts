/**
 * 阶段 4.3 复盘与改进：独立一次性模型调用（2026-12-20）。
 *
 * 口径照 2.7 `split-suggest.ts`：
 * - `auxiliaryModel("review", { current: config.model })` + `completeSimple`；
 * - temperature 0、maxTokens 2400、30 秒超时；
 * - 不读会话历史、不写回上下文、不写 durable / 记忆 / 技能 / 模板；
 * - 日志只记耗时 / 模型名 / 错误摘要（≤120 字），不记证据包或提议正文；
 * - 失败分类：`model_unavailable`（503）与 `retrospective_generation_failed`（502）。
 */

import { contentText } from "@earendil-works/pi-ai";
import { auxiliaryModel, currentModels, readLlmConfig } from "@lifediary/llm";

export const RETROSPECTIVE_TIMEOUT_MS = 30_000;
export const RETROSPECTIVE_MAX_TOKENS = 2400;

export interface RetrospectiveModelInput {
	systemPrompt: string;
	userPrompt: string;
}

export interface RetrospectiveModelDeps {
	/** 测试注入：跳过真实模型调用，返回原始文本（null = 上游失败 / 空输出）。 */
	complete?: (input: RetrospectiveModelInput) => Promise<string | null>;
}

export type RetrospectiveModelResult =
	| { ok: true; raw: string; model: string }
	| {
			ok: false;
			status: 502 | 503;
			error: "model_unavailable" | "retrospective_generation_failed";
			message: string;
	  };

function errorSummary(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 120);
}

export async function completeRetrospectiveModel(
	input: RetrospectiveModelInput,
	deps: RetrospectiveModelDeps = {},
): Promise<RetrospectiveModelResult> {
	const startedAt = Date.now();
	if (deps.complete) {
		try {
			const raw = await deps.complete(input);
			const elapsed = Date.now() - startedAt;
			if (!raw) {
				console.warn(`[retrospective] 生成失败（empty_output） ${elapsed}ms model=injected/test`);
				return {
					ok: false,
					status: 502,
					error: "retrospective_generation_failed",
					message: "复盘没生成出来，请稍后再试",
				};
			}
			return { ok: true, raw, model: "injected/test" };
		} catch (error) {
			console.warn(
				`[retrospective] 生成失败（upstream_error） ${Date.now() - startedAt}ms model=injected/test error=${errorSummary(error)}`,
			);
			return {
				ok: false,
				status: 502,
				error: "retrospective_generation_failed",
				message: "复盘没生成出来，请稍后再试",
			};
		}
	}
	const config = readLlmConfig();
	if (!config) {
		return {
			ok: false,
			status: 503,
			error: "model_unavailable",
			message: "没有可用模型：先配置供应商与模型",
		};
	}
	const ref = auxiliaryModel("review", { current: config.model }) ?? config.model;
	const modelName = `${ref.provider}/${ref.modelId}`;
	const models = currentModels();
	const resolved = models.getModel(ref.provider, ref.modelId);
	if (!resolved) {
		return {
			ok: false,
			status: 503,
			error: "model_unavailable",
			message: "模型不可用：当前模型不在模型目录里",
		};
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), RETROSPECTIVE_TIMEOUT_MS);
	try {
		const response = await models.completeSimple(
			resolved,
			{
				systemPrompt: input.systemPrompt,
				messages: [{ role: "user", content: input.userPrompt, timestamp: Date.now() }],
			},
			{ signal: controller.signal, maxTokens: RETROSPECTIVE_MAX_TOKENS, temperature: 0 },
		);
		const elapsed = Date.now() - startedAt;
		if (response.stopReason === "error" || response.stopReason === "aborted") {
			console.warn(`[retrospective] 生成失败（upstream_error） ${elapsed}ms model=${modelName}`);
			return {
				ok: false,
				status: 502,
				error: "retrospective_generation_failed",
				message: "复盘没生成出来，请稍后再试",
			};
		}
		const raw = contentText(response.content) || "";
		if (!raw.trim()) {
			console.warn(`[retrospective] 生成失败（empty_output） ${elapsed}ms model=${modelName}`);
			return {
				ok: false,
				status: 502,
				error: "retrospective_generation_failed",
				message: "复盘没生成出来，请稍后再试",
			};
		}
		console.log(`[retrospective] 生成完成 chars=${raw.length} ${elapsed}ms model=${modelName}`);
		return { ok: true, raw, model: modelName };
	} catch (error) {
		console.warn(
			`[retrospective] 生成失败（upstream_error） ${Date.now() - startedAt}ms model=${modelName} error=${errorSummary(error)}`,
		);
		return {
			ok: false,
			status: 502,
			error: "retrospective_generation_failed",
			message: "复盘没生成出来，请稍后再试",
		};
	} finally {
		clearTimeout(timer);
	}
}
