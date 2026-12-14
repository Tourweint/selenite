/**
 * 派单模型 / 思考档的优先级解析（2026-12-12 子智能体建设 一期 C）。
 *
 * 口径（用户 2026-12-11/12 拍板）：
 *   显式（delegate / 新建任务按单参数） > profile > 执行器「干活模型」 > 默认。
 * 只作用于**单张新单**，由调用方在落单前解析；续跑不重新解析，只读票面快照。
 *
 * 与两条既有车道的关系：
 * - 主对话 / 规划车道仍走 `readLlmConfig()` 的默认模型，本模块不碰；
 * - 执行器「干活模型」仍是 pool/host 的运行时默认，本模块只在它之上加一层单票覆盖。
 *
 * 回滚（两个 env，关时忽略对应字段，回到现状）：
 * - `WORKER_PROFILE_MODEL=false`：忽略 profile 与按单 model / providerId；
 * - `WORKER_PROFILE_REASONING=false`：忽略 profile 与按单 reasoning。
 *
 * 外部 CLI 不传假参数：能力表 `reasoning !== true` 时，只要请求了思考档就明确失败
 * （`profile_not_supported`），不静默忽略、也不假装降级成功。
 */

import { ThinkingLevelSchema, type ThinkingLevel } from "@lifediary/shared";

import {
	RUNTIME_EXECUTOR_KINDS,
	executorSupportsReasoning,
	lookupConfiguredModel,
	type ConfiguredModelLookup,
	type CustomExecutorDef,
	type ExecutorKind,
} from "./executor-config.ts";
import {
	workerProfileModelEnabled,
	workerProfileReasoningEnabled,
} from "./worker-profiles.ts";

export type WorkerModelSelectionFailureCode =
	| "invalid_model"
	| "unknown_model"
	| "model_provider_mismatch"
	| "catalog_unavailable"
	| "invalid_reasoning"
	| "reasoning_not_supported"
	/** 执行器（外部 CLI）没有原生 reasoning 参数，明确拒绝。 */
	| "profile_not_supported";

export interface WorkerModelSelectionInput {
	executorKind: ExecutorKind;
	custom?: CustomExecutorDef;
	/** 执行器设置里解析出的「干活模型」（`executorForDelegation` 的结果）。 */
	workModel?: string;
	workProviderId?: string;
	/** profile 钉的模型 / 供应商 / 思考档（已解析、已校验的快照）。 */
	profileModel?: string;
	profileProviderId?: string;
	profileReasoning?: string;
	/** 本次派单显式给的模型 / 供应商 / 思考档。 */
	explicitModel?: string;
	explicitProviderId?: string;
	explicitReasoning?: string;
	env?: NodeJS.ProcessEnv;
	/** 单测注入：默认读本机 providers.json。 */
	lookup?: (modelId: string, providerId?: string) => ConfiguredModelLookup;
}

export interface WorkerModelSelection {
	model?: string;
	providerId?: string;
	/**
	 * 本机 pool/host 的供应商路由；`null` = 显式 / profile 换了模型但该模型没有可用 key，
	 * 调用方必须清掉旧 route（不能把新模型指到旧供应商）。
	 */
	route?: { baseUrl: string; keyEnv: string } | null;
	reasoning?: ThinkingLevel;
	modelSource?: "explicit" | "profile" | "work";
	reasoningSource?: "explicit" | "profile";
}

export type WorkerModelSelectionResult =
	| { ok: true; selection: WorkerModelSelection }
	| {
			ok: false;
			code: WorkerModelSelectionFailureCode;
			message: string;
			candidates?: string[];
	  };

function trimmed(value: string | undefined): string {
	return String(value ?? "").trim();
}

function lookupFailure(
	found: Extract<ConfiguredModelLookup, { ok: false }>,
	modelId: string,
	providerId?: string,
): WorkerModelSelectionResult {
	if (found.reason === "unknown_model") {
		return {
			ok: false,
			code: "unknown_model",
			message:
				`未知模型「${modelId}」：不在本机已配置模型清单里` +
				(found.candidates.length > 0 ? `。可用：${found.candidates.join("、")}` : "") +
				"（到设置 → 模型里添加，或去掉 model）",
			candidates: found.candidates,
		};
	}
	if (found.reason === "provider_mismatch") {
		return {
			ok: false,
			code: "model_provider_mismatch",
			message:
				`模型「${modelId}」不在供应商「${providerId ?? ""}」下。` +
				`含该模型的供应商：${found.candidates.join("、") || "（无）"}`,
			candidates: found.candidates,
		};
	}
	return {
		ok: false,
		code: "catalog_unavailable",
		message: `读不到本机模型清单（providers.json），暂时不能校验模型「${modelId}」`,
	};
}

/**
 * 解析一票最终的模型 / 思考档。调用方只在**新单**上调用；续跑走票面快照。
 */
export function selectWorkerModel(
	input: WorkerModelSelectionInput,
): WorkerModelSelectionResult {
	const env = input.env ?? process.env;
	const modelOn = workerProfileModelEnabled(env);
	const reasoningOn = workerProfileReasoningEnabled(env);
	const lookup = input.lookup ?? lookupConfiguredModel;
	const localRuntime = (RUNTIME_EXECUTOR_KINDS as readonly string[]).includes(
		input.executorKind,
	);

	const explicitModel = modelOn ? trimmed(input.explicitModel) : "";
	const explicitProviderId = modelOn ? trimmed(input.explicitProviderId) : "";
	const profileModel = modelOn ? trimmed(input.profileModel) : "";
	const profileProviderId = modelOn ? trimmed(input.profileProviderId) : "";
	const workModel = trimmed(input.workModel);
	const workProviderId = trimmed(input.workProviderId);

	if (!explicitModel && explicitProviderId) {
		return {
			ok: false,
			code: "invalid_model",
			message: "providerId 必须和 model 一起给；只写供应商无法确定用哪个模型",
		};
	}

	let model: string | undefined;
	let providerId: string | undefined;
	let modelSource: WorkerModelSelection["modelSource"];
	let route: WorkerModelSelection["route"];
	if (explicitModel) {
		model = explicitModel;
		providerId = explicitProviderId || undefined;
		modelSource = "explicit";
	} else if (profileModel) {
		model = profileModel;
		providerId = profileProviderId || undefined;
		modelSource = "profile";
	} else if (workModel) {
		model = workModel;
		providerId = workProviderId || undefined;
		modelSource = "work";
	}

	// 显式 / profile 钉的模型：本机运行时必须能在已配置清单里找到；外部 CLI 的模型是
	// 自由文本（沿用 2026-12-08 口径），不拿本机清单去卡它。
	let lookedUp: Extract<ConfiguredModelLookup, { ok: true }> | null = null;
	if (model && (modelSource === "explicit" || modelSource === "profile")) {
		if (localRuntime) {
			const found = lookup(model, providerId);
			if (!found.ok) return lookupFailure(found, model, providerId);
			lookedUp = found;
			providerId = providerId || found.providerId;
			route = found.route;
		}
	} else if (model && modelSource === "work" && localRuntime) {
		// 干活模型来自执行器设置，可能不在清单里（旧配置 / 自由文本）；找得到才校验档位，
		// 找不到不在这里挡单——真正请求时由上游明确报错。
		const found = lookup(model, providerId);
		if (found.ok) {
			lookedUp = found;
			providerId = providerId || found.providerId;
		}
	}

	// 思考档：显式 > profile；两开关任一关掉就整段忽略。
	let reasoning: ThinkingLevel | undefined;
	let reasoningSource: WorkerModelSelection["reasoningSource"];
	if (reasoningOn) {
		const explicit = trimmed(input.explicitReasoning).toLowerCase();
		const fromProfile = trimmed(input.profileReasoning).toLowerCase();
		const raw = explicit || fromProfile;
		if (raw) {
			const parsed = ThinkingLevelSchema.safeParse(raw);
			if (!parsed.success) {
				return {
					ok: false,
					code: "invalid_reasoning",
					message:
						`reasoning 只能是 off / minimal / low / medium / high / xhigh / max（当前 ${raw}）`,
				};
			}
			reasoning = parsed.data;
			reasoningSource = explicit ? "explicit" : "profile";
		}
	}

	if (reasoning) {
		if (!executorSupportsReasoning(input.executorKind, input.custom)) {
			return {
				ok: false,
				code: "profile_not_supported",
				message:
					`执行器「${input.executorKind}」不支持思考档（没有原生 reasoning 参数），` +
					`已拒绝「${reasoning}」；请去掉 reasoning、或改用执行器池 / 宿主运行时。`,
			};
		}
		if (lookedUp && !lookedUp.thinkingLevels.includes(reasoning)) {
			return {
				ok: false,
				code: "reasoning_not_supported",
				message:
					`模型「${lookedUp.modelId}」不支持思考档「${reasoning}」。` +
					`该模型可用：${lookedUp.thinkingLevels.join(" / ") || "（无）"}`,
			};
		}
	}

	return {
		ok: true,
		selection: {
			...(model ? { model } : {}),
			...(providerId ? { providerId } : {}),
			...(route !== undefined ? { route } : {}),
			...(reasoning ? { reasoning } : {}),
			...(modelSource ? { modelSource } : {}),
			...(reasoningSource ? { reasoningSource } : {}),
		},
	};
}
