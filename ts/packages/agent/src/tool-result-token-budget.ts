/**
 * 工具结果大小预算（按 token 估算，阶段 1.1 第三项）：
 * `afterTool` 在 `read-file-state` / 字符阈值落盘之后，再按估算 token 数判一次；
 * 超预算的纯文本结果落盘并换成「预算内头部 + 完整路径指针」，预算内原引用透传。
 *
 * 口径：
 * - 估算器复用 `@lifediary/core/token-estimate`：CJK 字符 ≈ 1 token/字，其它字符 ≈ 1 token/4 字符；
 *   与 `context-inspect` / `tool-token-ab` 同一口径，不是真实 tokenizer，只做预算闸门。
 * - 预算按**单条工具结果**计（不是单轮累计）：`TOOL_RESULT_TOKEN_BUDGET_TOKENS`，默认 4,000 token；
 *   与字符落盘默认（16,000 字符 ≈ 4,000 个 ASCII token）对齐，CJK 文本则由本层兜住。
 * - 超限写 `.data/tool-results/<yyyy-mm-dd>/<uuid>.txt`（复用 `tool-result-spill` 的落盘目录与写入；
 *   `TOOL_RESULT_SPILL_DIR` 仍生效，沿用 storage-retention 7 天清理 / data-doctor 统计）。
 * - 短桩 = 预算内能保留的最长前缀（不劈开代理对）+ 指针：
 *   `【超出 token 预算】完整内容 N 字符（约 M token），已存到 <绝对路径>。...read 工具带 offset/limit...`；
 *   短桩本身（除掉极小预算下的指针下限）不超过预算。
 * - 失败结果（`isError:true`）、`read` 工具、纯文本之外的块（图片等）、文本里已含落盘目录的结果
 *   一律不处理：与 `tool-result-spill` 同一护栏，避免把错误 / 附件弄丢或路径越滚越多。
 * - 落盘失败保留原结果 + warn（不因为磁盘问题丢模型输出）。
 * - 开关 `TOOL_RESULT_TOKEN_BUDGET=off`（大小写不敏感，`0` / `false` / `off` 关）；
 *   关时原引用、逐字节透传。
 *
 * 只替换模型可见的 `output`；`structuredOutput / details / diagnostics / usage / control` 原样保留。
 */

import type { TextContent } from "@earendil-works/pi-ai";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { estimateTokens } from "@lifediary/core/token-estimate";
import {
	formatCount,
	renderedTextOnly,
	toolResultDumpBaseDir,
	writeToolResultDump,
} from "./tool-result-spill.ts";

/** 默认单条结果 token 预算：4,000（与 16,000 ASCII 字符的落盘阈值同量级）。 */
export const TOOL_RESULT_TOKEN_BUDGET_DEFAULT_TOKENS = 4_000;

/** `TOOL_RESULT_TOKEN_BUDGET`：默认开；`0` / `false` / `off`（大小写不敏感）才关。 */
export function toolResultTokenBudgetEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.TOOL_RESULT_TOKEN_BUDGET ?? "").trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off";
}

/** 预算大小：`TOOL_RESULT_TOKEN_BUDGET_TOKENS` 必须是正整数，否则回默认值。 */
export function toolResultTokenBudgetLimit(env: NodeJS.ProcessEnv = process.env): number {
	const raw = (env.TOOL_RESULT_TOKEN_BUDGET_TOKENS ?? "").trim();
	if (!raw) return TOOL_RESULT_TOKEN_BUDGET_DEFAULT_TOKENS;
	const parsed = Number(raw);
	return Number.isSafeInteger(parsed) && parsed > 0
		? parsed
		: TOOL_RESULT_TOKEN_BUDGET_DEFAULT_TOKENS;
}

export function tokenBudgetStubText(chars: number, tokens: number, file: string): string {
	return `【超出 token 预算】完整内容 ${formatCount(chars)} 字符（约 ${formatCount(tokens)} token），已存到 ${file}。需要更多请用 read 工具带 offset/limit 读取该文件。`;
}

/**
 * 截取估算 token 不超过 `maxTokens` 的最长前缀；`maxTokens <= 0` 返回空串。
 * 用码点数组二分，避免把 emoji / 生僻字的代理对切成半个字符。
 */
export function truncateToTokenBudget(text: string, maxTokens: number): string {
	if (!text || maxTokens <= 0) return "";
	if (estimateTokens(text) <= maxTokens) return text;
	const chars = Array.from(text);
	let lo = 0;
	let hi = chars.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		const candidate = chars.slice(0, mid).join("");
		if (estimateTokens(candidate) <= maxTokens) lo = mid;
		else hi = mid - 1;
	}
	return chars.slice(0, lo).join("");
}

/** 组件短桩：指针自身 token 先扣掉，剩余预算留给正文头部（极小预算时只留指针）。 */
function budgetStub(text: string, tokens: number, file: string, limit: number): string {
	const marker = tokenBudgetStubText(text.length, tokens, file);
	const separator = "\n\n";
	const overhead = estimateTokens(`${separator}${marker}`);
	const headBudget = Math.max(0, limit - overhead);
	const head = truncateToTokenBudget(text, headBudget);
	return head ? `${head}${separator}${marker}` : marker;
}

export interface TokenBudgetOptions {
	env?: NodeJS.ProcessEnv;
	now?: Date;
	/**
	 * 发起工具名。`read` 一律不处理：模型按指针读落盘文件时，再超预算落盘会路径越滚越多。
	 * 省略时按「非 read」处理（测试 / 独立调用）。
	 */
	toolName?: string;
	/** 测试注入口；默认按 `env` 的落盘目录。 */
	dir?: string;
	warn?: (line: string) => void;
}

export interface TokenBudgetOutcome {
	result: ToolExecutionResult;
	/** true = 超预算并已替换为落盘短桩；预算内 / 开关关 / 跳过时 false 且 result 原引用。 */
	truncated: boolean;
	/** 原结果的估算 token 数（仅判过大小后有值）。 */
	tokens?: number;
	/** 落盘文件绝对路径（truncated=true 时存在）。 */
	file?: string;
	/** 落盘失败的原因（只记短消息，不记内容）。 */
	error?: string;
}

function errorLine(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 200);
}

/**
 * 判断并执行 token 预算替换。**不抛错**：任何异常都退回原结果。
 * 调用顺序：`read-file-state` → `spillToolResult`（字符阈值）→ 本函数（token 阈值）。
 */
export async function applyToolResultTokenBudget(
	result: ToolExecutionResult,
	options: TokenBudgetOptions = {},
): Promise<TokenBudgetOutcome> {
	const env = options.env ?? process.env;
	if (!toolResultTokenBudgetEnabled(env)) return { result, truncated: false };
	// 与 spill 同护栏：失败结果直接给模型看；read 不再二次落盘。
	if (result.isError === true) return { result, truncated: false };
	if (options.toolName === "read") return { result, truncated: false };

	const text = renderedTextOnly(result);
	if (text === null) return { result, truncated: false };
	const tokens = estimateTokens(text);
	const limit = toolResultTokenBudgetLimit(env);
	if (tokens <= limit) return { result, truncated: false, tokens };

	const now = options.now ?? new Date();
	const base = toolResultDumpBaseDir({ env, now, dir: options.dir });
	// 结果里已出现落盘目录（spill 短桩 / bash cat 回显旧文件）：不再套一层。
	if (text.includes(base)) return { result, truncated: false, tokens };

	const warn = options.warn ?? ((line: string) => console.warn(line));
	let file: string;
	try {
		file = await writeToolResultDump(text, { env, now, dir: base });
	} catch (error) {
		const message = errorLine(error);
		warn(`[tool-budget] 落盘失败，保留原结果：${message}`);
		return { result, truncated: false, tokens, error: message };
	}

	const stub = budgetStub(text, tokens, file, limit);
	const blocks: TextContent[] = [{ type: "text", text: stub }];
	return {
		result: { ...result, output: blocks },
		truncated: true,
		tokens,
		file,
	};
}
