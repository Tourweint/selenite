/**
 * 偏好抽取的**装配层**（2026-11-06）。
 *
 * 分工：
 * - `@lifediary/memory` 只提供 `DialogueExtractor`（偏好 + 经验）的形状与解析（不碰模型、不读 env）；
 * - 这里负责"用哪个模型、超时多久、失败怎么办、日志记什么"。
 *
 * 为什么值得单独一层：memory 包是纯内核，装配策略会随供应商/配额/开关变；
 * 混在一起会让"记忆包能单独跑 selftest"这件事失效。
 *
 * 红线（AGENTS.md）：日志不含对话内容。这里只记条数 / 字数 / 耗时 / 枚举，
 * 原始错误只留摘要（不含消息正文）。
 */
import { contentText } from "@earendil-works/pi-ai";
import {
	DialogueExtractor,
	HeuristicExtractor,
	experienceExtractionEnabled,
	isSyntheticUserText,
	renderTranscript,
	type ExtractMessage,
	type Extractor,
	type MemoryCandidate,
	type MemoryScope,
} from "@lifediary/memory";
import { auxiliaryModel } from "@lifediary/llm";
import { currentModels, isFaux, readLlmConfig } from "@lifediary/llm";
import { flagEnabled } from "@lifediary/core/flags";
import {
	memoryExtractStats,
	noteExtractAttempt,
	noteExtractModelAnswered,
	noteExtractModelNull,
	noteExtractOutcome,
} from "./memory-extract-stats.ts";

export type { MemoryExtractMode } from "@lifediary/core/memory-extract-mode";
export { memoryExtractMode } from "@lifediary/core/memory-extract-mode";
import { memoryExtractMode, type MemoryExtractMode } from "@lifediary/core/memory-extract-mode";

/** `off` 档用的空抽取器：一轮跑完不产生任何候选，别的写入路径不受影响。 */
export const NOOP_EXTRACTOR: Extractor = {
	async extract(): Promise<MemoryCandidate[]> {
		return [];
	},
};

/**
 * 规则版经历（episode）抽取开关（2026-11-30 用户拍板，默认关）。
 *
 * 关（默认）：`HeuristicExtractor` 不跑——偏好 / 经验仍走模型，但不再每轮按句长 / 关键词
 * 抓一段"经历"落库；开（`MEMORY_EXTRACT_EPISODE=true`）= 回到 2026-11-30 之前的现状。
 *
 * 只动**自动抽取**这一路；导入记忆 / 手动 remember / 工作履历 / 召回都不经过它。
 * 抽取器在记忆引擎装配时取一次，所以清单里 `hot:false`，改完重启服务生效。
 */
export function episodeExtractionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return flagEnabled("MEMORY_EXTRACT_EPISODE", env);
}

/** 单次偏好抽取的超时。记忆写入是后台动作，宁可丢一轮也不能挂着不结束。 */
const PREFERENCE_TIMEOUT_MS = 20_000;

/**
 * 一次抽取没拿到模型输出：计数 + 同类原因只提示一次（2026-12-24）。
 *
 * 以前这里是**完全静默**的 null：没配模型 / faux / 模型解析不出来 / 上游报错都一个样，
 * 于是"链路断了"和"这轮没东西可抽"在日志里长得一模一样。计数落在 memory-extract-stats.ts。
 */
const warnedNullReasons = new Set<string>();

function noteNull(reason: string): null {
	noteExtractModelNull(reason);
	if (!warnedNullReasons.has(reason)) {
		warnedNullReasons.add(reason);
		console.warn(`[memory] 偏好抽取这轮没拿到模型输出：${reason}（同类原因只提示一次）`);
	}
	return null;
}

/**
 * 一次性模型调用：**独立请求、不进主会话**。
 *
 * 用 `completeSimple` 而不是再开一个 durable 会话：
 * - 它是一次"有输入、要一段输出"的判断，不需要历史、不需要工具、不需要落库；
 * - 失败就是失败，不会在会话库里留一个半截的空会话。
 *
 * 模型走 `auxiliaryModel("extract")`（2026-11-10 批 20 §二）：`AUX_MODEL_EXTRACT`
 * 可以给偏好抽取单独 pin 一个小模型；没配 / `AUX_LLM=false` 时回落当前会话模型。
 *
 * 返回 null = 这次没拿到文本（未配置 / faux / 报错 / 超时）。
 */
async function generateOnce(messages: ExtractMessage[]): Promise<string | null> {
	const config = readLlmConfig();
	if (!config) return noteNull("no_llm_config");
	// faux 是"真实 durable 链路 + 假模型"，它的输出对抽取没有意义；
	// 走它只会把假文本写成偏好，所以直接当"没有模型"。
	if (isFaux()) return noteNull("faux");

	const ref = auxiliaryModel("extract", { current: config.model }) ?? config.model;
	const models = currentModels();
	const model = models.getModel(ref.provider, ref.modelId);
	if (!model) return noteNull("model_not_resolved");

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PREFERENCE_TIMEOUT_MS);
	try {
		const response = await models.completeSimple(
			model,
			{
				systemPrompt: messages.find((message) => message.role === "system")?.content,
				messages: messages
					.filter((message) => message.role !== "system")
					.map((message) => ({
						role: "user" as const,
						content: message.content,
						timestamp: Date.now(),
					})),
			},
			{ signal: controller.signal, maxTokens: 600, temperature: 0 },
		);
		if (response.stopReason === "error") return noteNull("upstream_error");
		if (response.stopReason === "aborted") return noteNull("aborted");
		const text = contentText(response.content);
		if (!text) return noteNull("empty_output");
		noteExtractModelAnswered();
		return text;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		// 只有错误摘要，没有对话正文
		console.warn(`[memory] 偏好抽取调用失败: ${detail.slice(0, 200)}`);
		return noteNull(controller.signal.aborted ? "timeout" : "upstream_error");
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 组合抽取器：**偏好/经验走 LLM，其余走规则**（2026-11-30 起规则版 episode 默认不跑）。
 *
 * 为什么本来两类都跑（而不是二选一）：
 * - LLM 只判"规则做不了、又高频影响回答"的窄口径（偏好 + 经验，2026-11-10 对标
 *   Anthropic 加了经验，`MEMORY_EXTRACT_EXPERIENCE=false` 可单独关），
 *   经历仍然靠规则——它做这件事已经够好且免费；
 * - 两套产出的 kind 不相交（preference / experience vs episode），不会互相打架；
 * - `auto` 档的语义因此是"在旧行为之上**增加**"，而不是"换一套行为"。
 *   这一点很重要：升级不该让用户已经习惯的记忆突然少一半。
 *
 * 2026-11-30 用户拍板只留 LLM：`MEMORY_EXTRACT_EPISODE=false`（默认）时 fallback 不跑，
 * 规则版 episode 不再自动入库；偏好 / 经验仍走 LLM。
 */
export class LayeredExtractor implements Extractor {
	private readonly judgment = new DialogueExtractor(generateOnce, {
		experience: experienceExtractionEnabled(),
	});
	//（MEMORY_EXTRACT_NOISE 回滚开关 2026-11-21 退役，噪声过滤恒开。）
	// 规则版 episode 2026-11-30 默认关：关掉时这台 fallback 不跑，只留模型判断偏好 / 经验。
	private readonly fallback = episodeExtractionEnabled()
		? new HeuristicExtractor({ filterNoise: true })
		: null;

	async extract(input: {
		messages: ExtractMessage[];
		scope: MemoryScope;
		now: Date;
	}): Promise<MemoryCandidate[]> {
		const started = Date.now();
		noteExtractAttempt(input.now);
		// 合成指令（审批续跑 / 结构化提问回答等）既不该进规则记忆，也不该喂给偏好判断：
		// 那几句里常带"不要…""继续…"，喂进去只会污染抽取。（噪声过滤恒开，2026-11-21。）
		const messages = input.messages.filter(
			(message) => message.role !== "user" || !isSyntheticUserText(message.content),
		);
		const cleanInput = messages.length === input.messages.length ? input : { ...input, messages };
		const [judged, episodes] = await Promise.all([
			this.judgment.extract(cleanInput).catch((error: unknown) => {
				const detail = error instanceof Error ? error.message : String(error);
				console.warn(`[memory] 偏好抽取异常: ${detail.slice(0, 200)}`);
				return [] as MemoryCandidate[];
			}),
			this.fallback ? this.fallback.extract(cleanInput) : Promise.resolve([] as MemoryCandidate[]),
		]);
		// 只记条数与枚举，不记内容（D8）。经验关着时恒为 0，等于旧的"偏好抽取 +N 条"。
		const preferenceCount = judged.filter((candidate) => candidate.kind === "preference").length;
		const experienceCount = judged.filter((candidate) => candidate.kind === "experience").length;
		noteExtractOutcome({
			preferences: preferenceCount,
			experiences: experienceCount,
			episodes: episodes.length,
		});
		if (preferenceCount + experienceCount > 0) {
			console.log(
				`[memory] 偏好/经验抽取 +${preferenceCount + experienceCount} 条（偏好${preferenceCount}/经验${experienceCount}，${Date.now() - started}ms，输入 ${renderTranscript(cleanInput.messages).length} 字）`,
			);
		} else {
			// 零产出也要留痕（2026-12-24）：每连续 10 回合说一句，只数数不记内容。
			const stats = memoryExtractStats();
			if (stats.zeroStreak > 0 && stats.zeroStreak % 10 === 0) {
				console.log(
					`[memory] 抽取连续 ${stats.zeroStreak} 回合 0 条（累计尝试 ${stats.attempts}，模型应答 ${stats.modelAnswered}，没拿到输出 ${stats.modelNull}）`,
				);
			}
		}
		// 偏好在前：巩固层按顺序处理，同一段话里"偏好"优先占位（DialogueExtractor 已保证，这里兜一层）
		return [...judged, ...episodes];
	}
}

/**
 * 按当前开关给出这次要用的抽取器；返回 null = 调用方应保持 2026-11-06 之前的装配。
 */
export function preferenceExtractor(): Extractor | null {
	const mode = memoryExtractMode();
	if (mode === "off" || mode === "rule") return null;
	if (mode === "auto" && (!readLlmConfig() || isFaux())) return null;
	return new LayeredExtractor();
}

/**
 * 模型不可用时的规则兜底（2026-11-13）：只有开了噪声过滤才返回；
 * `MEMORY_EXTRACT=rule` 仍返回 null（装配层回落到老引擎的旧行为）；
 * `MEMORY_EXTRACT=off` 也返回 null（装配层换 no-op 抽取器，不回落老引擎）。
 *
 * 2026-11-30：`MEMORY_EXTRACT_EPISODE` 关（默认）时返回 `NOOP_EXTRACTOR`——
 * **不能返回 null**：装配处 `null` 会回落老引擎，episode 又回来了。
 * 开时才返回规则抽取器（回到旧现状）。
 */
export function memoryFallbackExtractor(): Extractor | null {
	const mode = memoryExtractMode();
	if (mode === "off" || mode === "rule") return null;
	if (!episodeExtractionEnabled()) return NOOP_EXTRACTOR;
	return new HeuristicExtractor({ filterNoise: true });
}

/** 供探针/测试：当前会不会真的发模型调用。 */
export function preferenceExtractionEnabled(): boolean {
	return preferenceExtractor() !== null;
}
