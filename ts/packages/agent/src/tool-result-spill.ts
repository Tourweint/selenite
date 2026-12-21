/**
 * 大结果落盘（2026-12-06 阶段 1.1）：
 * `afterTool` 里把超过阈值的结果换成「前 N 字符 + 完整文件路径」的短桩，
 * 让模型需要细节时自己 `read`，而不是把整段输出塞进上下文。
 *
 * 口径（任务书阶段 1.1 A）：
 * - 阈值 `TOOL_RESULT_SPILL_CHARS`，默认 16,000 字符；按**渲染后文本**计（多个 text 块按 `\n` 拼）。
 * - 超限写 `.data/tool-results/<yyyy-mm-dd>/<uuid>.txt`，目录可用 `TOOL_RESULT_SPILL_DIR` 覆盖。
 * - 短桩保留前 2,000 字符，并给出完整字符数 + 绝对路径。
 * - 失败结果（`isError:true`）不落盘，错误要直接看。
 * - 只含图片 / 非纯文本的结果不落盘：落盘只保留文本，会把附件弄丢。
 * - 落盘失败保留原结果 + warn，不能因为磁盘问题丢模型输出。
 * - 开关 `TOOL_RESULT_SPILL=off`（大小写不敏感，`0` / `false` / `off` 关）。
 *
 * 不改 `structuredOutput` / `details` / `diagnostics` / `usage` / `control`：
 * 只替换模型可见的 `output`；程序侧拿到的结构化字段原样保留。
 */

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TextContent } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

/** 默认落盘阈值：16,000 字符（约 4k–8k token，视内容而定）。 */
export const TOOL_RESULT_SPILL_DEFAULT_CHARS = 16_000;
/** 短桩保留的原文字符数：够模型判断「要不要再读」。 */
export const TOOL_RESULT_SPILL_HEAD_CHARS = 2_000;

/** `TOOL_RESULT_SPILL`：默认开；`0` / `false` / `off`（大小写不敏感）才关。 */
export function toolResultSpillEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.TOOL_RESULT_SPILL ?? "").trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off";
}

/** 阈值：`TOOL_RESULT_SPILL_CHARS` 必须是正整数，否则回默认值。 */
export function toolResultSpillCharLimit(env: NodeJS.ProcessEnv = process.env): number {
	const raw = (env.TOOL_RESULT_SPILL_CHARS ?? "").trim();
	if (!raw) return TOOL_RESULT_SPILL_DEFAULT_CHARS;
	const parsed = Number(raw);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : TOOL_RESULT_SPILL_DEFAULT_CHARS;
}

/** 落盘根目录：`TOOL_RESULT_SPILL_DIR` 优先，默认 `.data/tool-results`（相对进程 cwd）。 */
export function toolResultsBaseDir(env: NodeJS.ProcessEnv = process.env): string {
	const custom = env.TOOL_RESULT_SPILL_DIR?.trim();
	return custom ? resolve(custom) : resolve(".data/tool-results");
}

/** 千分位只用于展示，不参与判定；手工实现，避免 toLocaleString 受运行环境 locale 影响。 */
export function formatCount(value: number): string {
	return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

/** 本地日期目录 `<yyyy-mm-dd>`（跟随用户时区，和「今天」的直觉一致）。 */
function dayDirName(now: Date): string {
	return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** 渲染后的模型可见文本；`output` 不是纯 text 块时返回 null（不落盘）。 */
export function renderedTextOnly(result: ToolExecutionResult): string | null {
	const output: unknown = result.output;
	if (output === undefined) return "";
	if (typeof output === "string") return output;
	if (!Array.isArray(output)) return null;
	for (const block of output) {
		if ((block as { type?: unknown }).type !== "text") return null;
	}
	return contentText(output as Parameters<typeof contentText>[0]);
}

export function spillStubText(chars: number, file: string): string {
	return `【结果过大】完整内容 ${formatCount(chars)} 字符，已存到 ${file}。需要更多请用 read 工具带 offset/limit 读取该文件。`;
}

export interface SpillOptions {
	env?: NodeJS.ProcessEnv;
	now?: Date;
	/**
	 * 发起工具名。`read` 一律不落盘：read 本身带 offset/limit，落盘文件再读再落盘会无限套娃。
	 * 省略时按「非 read」处理（测试 / 独立调用）。
	 */
	toolName?: string;
	/** 测试注入口；默认 `toolResultsBaseDir(env)`。 */
	dir?: string;
	warn?: (line: string) => void;
}

export interface ToolResultDumpOptions {
	env?: NodeJS.ProcessEnv;
	now?: Date;
	/** 显式落盘根目录；省略 = `toolResultsBaseDir(env)`。 */
	dir?: string;
}

/** 落盘根目录：显式 `dir` 优先，否则按 `env` 取（spill 与 token 预算共用同一目录口径）。 */
export function toolResultDumpBaseDir(options: ToolResultDumpOptions = {}): string {
	const env = options.env ?? process.env;
	return options.dir ? resolve(options.dir) : toolResultsBaseDir(env);
}

/**
 * 把完整结果文本写到 `<base>/<yyyy-mm-dd>/<uuid>.txt`，返回绝对路径。
 * 失败直接抛错，由调用方决定「保留原结果 + warn」的兜底。
 */
export async function writeToolResultDump(
	text: string,
	options: ToolResultDumpOptions = {},
): Promise<string> {
	const base = toolResultDumpBaseDir(options);
	const now = options.now ?? new Date();
	const day = dayDirName(now);
	const file = join(base, day, `${randomUUID()}.txt`);
	await mkdir(join(base, day), { recursive: true });
	await writeFile(file, text, "utf8");
	return file;
}

export interface SpillOutcome {
	result: ToolExecutionResult;
	spilled: boolean;
	/** 落盘文件绝对路径（spilled=true 时存在）。 */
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
 * 判断并执行落盘。**不抛错**：任何异常都退回原结果。
 * 顺序（阶段 1.1 C）：先读文件状态（未变就替换），再对本函数判断大小。
 */
export async function spillToolResult(
	result: ToolExecutionResult,
	options: SpillOptions = {},
): Promise<SpillOutcome> {
	const env = options.env ?? process.env;
	if (!toolResultSpillEnabled(env)) return { result, spilled: false };
	// 失败结果保持原样：错误正文通常不长，且模型需要直接看到错误细节。
	if (result.isError === true) return { result, spilled: false };
	// read 不落盘：模型读到的就是（可能被落盘的）结果，再落盘会路径越滚越多。
	if (options.toolName === "read") return { result, spilled: false };

	const text = renderedTextOnly(result);
	if (text === null) return { result, spilled: false };
	const chars = text.length;
	if (chars <= toolResultSpillCharLimit(env)) return { result, spilled: false };

	const now = options.now ?? new Date();
	const base = toolResultDumpBaseDir({ env, now, dir: options.dir });
	// 保险：结果里已经出现落盘目录（如 bash cat 回显旧文件），不再套一层。
	if (text.includes(base)) return { result, spilled: false };
	const warn = options.warn ?? ((line: string) => console.warn(line));
	let file: string;
	try {
		file = await writeToolResultDump(text, { env, now, dir: base });
	} catch (error) {
		const message = errorLine(error);
		warn(`[tool-spill] 落盘失败，保留原结果：${message}`);
		return { result, spilled: false, error: message };
	}

	const stub = `${text.slice(0, TOOL_RESULT_SPILL_HEAD_CHARS)}\n\n${spillStubText(chars, file)}`;
	const blocks: TextContent[] = [{ type: "text", text: stub }];
	return {
		result: { ...result, output: blocks },
		spilled: true,
		file,
	};
}

