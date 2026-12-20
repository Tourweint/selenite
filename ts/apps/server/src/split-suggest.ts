/**
 * 阶段 2.7 自动拆解（半自动）建议生成（2026-12-20）。
 *
 * 方案：docs/设计方案/2026-12-20-阶段2.7自动拆解（半自动）方案.md §三。
 * - 独立一次性模型调用（`completeSimple`，temperature 0，30 秒超时），不读会话历史、
 *   不写回上下文、不影响任何会话 prompt 前缀；
 * - 严格 JSON + 服务端机械校验（不信任模型）；失败即不落库；
 * - faux（`LLM_PROVIDER=faux`）走确定性两步建议，但同样经过同一套解析 / 校验；
 * - 日志只记耗时 / 条数 / 模型名 / 错误摘要（≤120 字），不记需求原文与建议正文。
 */

import { randomUUID } from "node:crypto";
import { contentText } from "@earendil-works/pi-ai";
import { auxiliaryModel, currentModels, isFaux, readLlmConfig } from "@lifediary/llm";
import type { SplitSuggestionItem } from "@lifediary/shared";

export const SPLIT_SUGGEST_TIMEOUT_MS = 30_000;
export const SPLIT_SUGGEST_MAX_REQUIREMENT_CHARS = 20_000;
export const SPLIT_SUGGEST_MIN_ITEMS = 1;
export const SPLIT_SUGGEST_MAX_ITEMS = 5;
export const SPLIT_SUGGEST_MAX_RISKS = 8;
export const SPLIT_SUGGEST_MAX_RISK_CHARS = 200;
export const SPLIT_SUGGEST_MAX_WRITES = 20;
export const SPLIT_SUGGEST_MAX_TITLE_CHARS = 80;
export const SPLIT_SUGGEST_MAX_INSTRUCTION_CHARS = 4_000;
export const SPLIT_SUGGEST_MAX_DONEWHEN_CHARS = 500;

/** 固定系统提示词（不含用户内容；不进任何会话 prompt 前缀）。 */
export const SPLIT_SUGGEST_SYSTEM_PROMPT = [
	"你是任务拆解器。用户会给一段要办的事，你把它拆成 1-5 个可独立派工的子任务，并给出依赖、风险与建议并发数。",
	"",
	"规则：",
	"1. 子任务 1-5 条；一件事本来就不必拆时只给 1 条。",
	"2. 每条：ref（本条短标签，a/b/c…）、title（≤ 40 字）、instruction（能直接交给工人执行的要求，写清要做什么、在哪个范围做）、doneWhen（可核对的完成标准）、writes（预计会写/改的文件路径或目录，没有就空数组 []）、dependsOn（只能引用排在它前面的 ref；没有就 []）。",
	"3. 依赖只表达\"必须等前面那条做完\"；不要成环，不要引用后面的项，不要引用不存在的 ref。",
	"4. 只根据用户给的需求拆；不要臆造不存在的文件、命令或外部系统。信息不足时把不确定点写进 risks，不要编。",
	"5. risks：最多 8 条，每条一句（≤ 120 字），写清拆分假设、可能踩的坑、需要人拍板的地方。",
	"6. estimatedConcurrency：1-5 的整数，建议最多同时跑几条（不超过子任务数，且尊重依赖）。",
	"7. 只输出严格 JSON，不要解释，不要 markdown 围栏。",
	"",
	"输出 JSON 形状：",
	'{"items":[{"ref":"a","title":"…","instruction":"…","doneWhen":"…","writes":["…"],"dependsOn":[]}],"risks":["…"],"estimatedConcurrency":1}',
].join("\n");

/** 用户提示词装配：只含本次输入（需求原文 trim 后截断到上限 + 可选目标项目）。 */
export function buildSplitSuggestUserPrompt(input: {
	requirement: string;
	projectName?: string;
}): string {
	const requirement = [...String(input.requirement ?? "").trim()]
		.slice(0, SPLIT_SUGGEST_MAX_REQUIREMENT_CHARS)
		.join("");
	const projectName = String(input.projectName ?? "").trim();
	const lines = ["原始需求：", requirement, ""];
	if (projectName) lines.push("目标项目：", projectName, "");
	lines.push("请按系统提示词规则输出严格 JSON。");
	return lines.join("\n");
}

function charLength(value: string): number {
	return [...value].length;
}

function clipChars(value: string, max: number): string {
	const chars = [...value];
	return chars.length <= max ? value : chars.slice(0, max).join("");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 解析模型输出：容忍 ```json 围栏与前后废话，只取最外层 JSON；
 * 解析失败返回 null。顶层形状由 `normalizeSplitSuggestion` 校验。
 */
export function parseSplitSuggestionJson(raw: string): unknown | null {
	const text = String(raw ?? "").trim();
	if (!text) return null;
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
	const unfenced = (fenced?.[1] ?? text).trim();
	const start = unfenced.indexOf("{");
	const end = unfenced.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		return JSON.parse(unfenced.slice(start, end + 1)) as unknown;
	} catch {
		return null;
	}
}

export interface NormalizedSplitSuggestion {
	suggestionId: string;
	items: SplitSuggestionItem[];
	risks: string[];
	estimatedConcurrency: number;
}

/**
 * 机械校验与规范化（方案 §三.3）：
 * - 顶层必须是对象，含 items / risks / estimatedConcurrency；
 * - items 1–5，ref 非空唯一，title ≤80 / instruction ≤4000 / doneWhen ≤500 非空，
 *   writes 字符串数组 ≤20（trim，空串丢弃），dependsOn 只能引用排在更前的 ref；
 * - risks 字符串数组，逐条 trim、空串丢弃、截断 200 字，最多 8 条；
 * - estimatedConcurrency 整数 1–5 且不超过 items.length（超界按
 *   `min(items.length, clamp(1..5))` 规范化；仅此一项宽容）；
 * - 规范化后分配 draftId / suggestionId（uuid v4），把 dependsOn 的 ref 映射成 draftId。
 * 任一步失败返回 null（整条建议判无效，不丢半截）。
 */
export function normalizeSplitSuggestion(raw: unknown): NormalizedSplitSuggestion | null {
	if (!isPlainObject(raw)) return null;
	const rawItems = raw.items;
	const rawRisks = raw.risks;
	const rawConcurrency = raw.estimatedConcurrency;
	if (!Array.isArray(rawItems)) return null;
	if (rawItems.length < SPLIT_SUGGEST_MIN_ITEMS || rawItems.length > SPLIT_SUGGEST_MAX_ITEMS) {
		return null;
	}
	if (!Array.isArray(rawRisks)) return null;
	if (
		typeof rawConcurrency !== "number" ||
		!Number.isFinite(rawConcurrency) ||
		!Number.isInteger(rawConcurrency)
	) {
		return null;
	}

	const risks: string[] = [];
	for (const entry of rawRisks) {
		if (typeof entry !== "string") return null;
		const trimmed = entry.trim();
		if (!trimmed) continue;
		risks.push(clipChars(trimmed, SPLIT_SUGGEST_MAX_RISK_CHARS));
	}
	if (risks.length > SPLIT_SUGGEST_MAX_RISKS) return null;

	const seenRefs = new Set<string>();
	const seenRefsInOrder: string[] = [];
	const draftIds: string[] = [];
	const items: SplitSuggestionItem[] = [];
	for (let index = 0; index < rawItems.length; index += 1) {
		const rawItem = rawItems[index];
		if (!isPlainObject(rawItem)) return null;
		if (typeof rawItem.ref !== "string") return null;
		const ref = rawItem.ref.trim();
		if (!ref || seenRefs.has(ref)) return null;

		if (typeof rawItem.title !== "string") return null;
		const title = rawItem.title.trim();
		if (!title || charLength(title) > SPLIT_SUGGEST_MAX_TITLE_CHARS) return null;

		if (typeof rawItem.instruction !== "string") return null;
		const instruction = rawItem.instruction.trim();
		if (!instruction || charLength(instruction) > SPLIT_SUGGEST_MAX_INSTRUCTION_CHARS) {
			return null;
		}

		if (typeof rawItem.doneWhen !== "string") return null;
		const doneWhen = rawItem.doneWhen.trim();
		if (!doneWhen || charLength(doneWhen) > SPLIT_SUGGEST_MAX_DONEWHEN_CHARS) return null;

		if (!Array.isArray(rawItem.writes)) return null;
		const writes: string[] = [];
		for (const write of rawItem.writes) {
			if (typeof write !== "string") return null;
			const text = write.trim();
			if (text) writes.push(text);
		}
		if (writes.length > SPLIT_SUGGEST_MAX_WRITES) return null;

		if (!Array.isArray(rawItem.dependsOn)) return null;
		const dependsRefs: string[] = [];
		for (const dependency of rawItem.dependsOn) {
			if (typeof dependency !== "string") return null;
			const refName = dependency.trim();
			if (!refName) return null;
			// 只能引用排在它前面的项（自依赖 / 后向依赖 / 未知 ref / 重复都判无效）。
			if (!seenRefs.has(refName)) return null;
			if (!dependsRefs.includes(refName)) dependsRefs.push(refName);
		}
		const dependsOn = dependsRefs.map((refName) => draftIds[seenRefsInOrder.indexOf(refName)]!);

		const draftId = randomUUID();
		seenRefs.add(ref);
		seenRefsInOrder.push(ref);
		draftIds.push(draftId);
		items.push({
			draftId,
			title,
			instruction,
			doneWhen,
			writes,
			dependsOn,
		});
	}

	const clamped = Math.min(5, Math.max(1, rawConcurrency));
	const estimatedConcurrency = Math.min(items.length, clamped);
	return {
		suggestionId: randomUUID(),
		items,
		risks,
		estimatedConcurrency,
	};
}

export type SplitGenerationError = "model_unavailable" | "suggestion_generation_failed";

export interface SplitSuggestionInput {
	requirement: string;
	projectName?: string;
}

export interface SplitGenerationDeps {
	/** 测试注入：跳过真实模型调用，返回原始文本（null = 上游失败/超时）。 */
	complete?: (input: {
		systemPrompt: string;
		userPrompt: string;
	}) => Promise<string | null>;
}

export type SplitGenerationResult =
	| {
			ok: true;
			suggestion: NormalizedSplitSuggestion;
			model: string;
	  }
	| {
			ok: false;
			status: 502 | 503;
			error: SplitGenerationError;
			message: string;
	  };

/** faux 的确定性两步建议（固定 2 条，b 依赖 a；不依赖随机数）。 */
export function fauxSplitSuggestionRaw(): string {
	return JSON.stringify({
		items: [
			{
				ref: "a",
				title: "调研与方案",
				instruction: "先梳理需求范围、相关文件与约束，产出可执行的方案要点",
				doneWhen: "列出要改的位置与验证方式",
				writes: [],
				dependsOn: [],
			},
			{
				ref: "b",
				title: "实现与验证",
				instruction: "按方案完成修改并运行相关验证",
				doneWhen: "改动完成且验证命令通过",
				writes: [],
				dependsOn: ["a"],
			},
		],
		risks: ["faux 占位建议：未调用真实模型"],
		estimatedConcurrency: 1,
	});
}

function errorSummary(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 120);
}

async function completeWithModel(
	resolved: ReturnType<ReturnType<typeof currentModels>["getModel"]>,
	input: { systemPrompt: string; userPrompt: string },
): Promise<string | null> {
	if (!resolved) return null;
	const models = currentModels();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SPLIT_SUGGEST_TIMEOUT_MS);
	try {
		const response = await models.completeSimple(
			resolved,
			{
				systemPrompt: input.systemPrompt,
				messages: [{ role: "user", content: input.userPrompt, timestamp: Date.now() }],
			},
			{ signal: controller.signal, maxTokens: 1600, temperature: 0 },
		);
		if (response.stopReason === "error" || response.stopReason === "aborted") return null;
		return contentText(response.content) || null;
	} finally {
		clearTimeout(timer);
	}
}

export async function generateSplitSuggestion(
	input: SplitSuggestionInput,
	deps: SplitGenerationDeps = {},
): Promise<SplitGenerationResult> {
	const startedAt = Date.now();
	const requirement = String(input.requirement ?? "").trim();
	const userPrompt = buildSplitSuggestUserPrompt({
		requirement,
		projectName: input.projectName,
	});

	let raw: string | null = null;
	let modelName = "faux/faux";
	if (isFaux()) {
		raw = fauxSplitSuggestionRaw();
	} else if (deps.complete) {
		modelName = "injected/test";
		try {
			raw = await deps.complete({
				systemPrompt: SPLIT_SUGGEST_SYSTEM_PROMPT,
				userPrompt,
			});
		} catch (error) {
			raw = null;
			console.warn(
				`[split-suggest] 生成失败（upstream_error） ${Date.now() - startedAt}ms model=${modelName} error=${errorSummary(error)}`,
			);
		}
	} else {
		const config = readLlmConfig();
		if (!config) {
			return {
				ok: false,
				status: 503,
				error: "model_unavailable",
				message: "没有可用模型：先配置供应商与模型",
			};
		}
		const ref = auxiliaryModel("split", { current: config.model }) ?? config.model;
		modelName = `${ref.provider}/${ref.modelId}`;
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
		try {
			raw = await completeWithModel(resolved, {
				systemPrompt: SPLIT_SUGGEST_SYSTEM_PROMPT,
				userPrompt,
			});
		} catch (error) {
			raw = null;
			console.warn(
				`[split-suggest] 生成失败（upstream_error） ${Date.now() - startedAt}ms model=${modelName} error=${errorSummary(error)}`,
			);
		}
	}

	const elapsed = Date.now() - startedAt;
	if (!raw) {
		console.warn(`[split-suggest] 生成失败（empty_output） ${elapsed}ms model=${modelName}`);
		return {
			ok: false,
			status: 502,
			error: "suggestion_generation_failed",
			message: "拆解建议没生成出来，请稍后再试",
		};
	}
	const parsed = parseSplitSuggestionJson(raw);
	const normalized = parsed === null ? null : normalizeSplitSuggestion(parsed);
	if (!normalized) {
		console.warn(`[split-suggest] 生成失败（invalid_output） ${elapsed}ms model=${modelName}`);
		return {
			ok: false,
			status: 502,
			error: "suggestion_generation_failed",
			message: "拆解建议格式不对，请稍后再试",
		};
	}
	console.log(
		`[split-suggest] 生成 items=${normalized.items.length} risks=${normalized.risks.length} ${elapsed}ms model=${modelName}`,
	);
	return { ok: true, suggestion: normalized, model: modelName };
}
