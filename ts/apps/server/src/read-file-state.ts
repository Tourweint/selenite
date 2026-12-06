/**
 * 读文件状态（2026-12-06 阶段 1.1 B）：
 * `afterTool` 里记住「同一会话读过哪个路径、内容哈希是什么」，再次读到同一路径且哈希
 * 不变时，把结果换成「未变」短桩，省掉重复的全文 token。
 *
 * 口径（任务书阶段 1.1 B）：
 * - 只处理 `read`（CodingTools 的读文件），成功且**纯文本**时记录；
 * - 键 = 会话 id + 归一化绝对路径；只对同一会话生效，防跨会话串味；
 * - 内存 Map，每会话 LRU 上限 512 个路径；服务重启即清空（不落盘，避免陈旧状态）；
 * - 只认「整文件读」：带 offset / limit 的读不记录、也不判未变（否则短桩会谎称
 *   "内容与上文一致"，而上文可能只是其中一段）；
 * - 带图片的结果不处理（短桩会把图片换成文字）；
 * - 开关 `TOOL_READ_STATE=off`（大小写不敏感，`0` / `false` / `off` 关）。
 *
 * 顺序（阶段 1.1 C）：本模块先跑，命中就替换；剩下的再交给 `tool-result-spill` 判大小。
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { TextContent } from "@earendil-works/pi-ai";
import { contentText } from "@earendil-works/pi-ai";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

/** 每个会话最多记多少个路径（LRU；超出淘汰最久未用的）。 */
export const READ_FILE_STATE_MAX_PATHS = 512;

interface ReadStateEntry {
	/** 文件字节的 sha256（hex）。 */
	hash: string;
	/** 文件字节数。 */
	size: number;
	/** 首次记录 / 最近一次内容变化的时间（毫秒）。 */
	at: number;
}

/** conversationId -> (绝对路径 -> 状态)。Map 的插入顺序就是 LRU 顺序。 */
const statesByConversation = new Map<string, Map<string, ReadStateEntry>>();

/** `TOOL_READ_STATE`：默认开；`0` / `false` / `off`（大小写不敏感）才关。 */
export function readFileStateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env.TOOL_READ_STATE ?? "").trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off";
}

/** 测试 / 诊断：清空全部会话状态。 */
export function resetReadFileStateForTest(): void {
	statesByConversation.clear();
}

/** 测试 / 诊断：某会话当前记了多少个路径。 */
export function readFileStateSizeForTest(conversationId: number | string): number {
	return statesByConversation.get(String(conversationId))?.size ?? 0;
}

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

/** 短桩里的时间：本地 `YYYY-MM-DD HH:mm:ss`，不依赖 locale。 */
function formatStateTime(at: number): string {
	const date = new Date(at);
	return (
		`${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
		`${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
	);
}

/** 只接受纯 text 且非空的结果；图片 / 空文本一律不处理。 */
function renderedTextOnly(result: ToolExecutionResult): string | null {
	const output: unknown = result.output;
	if (typeof output === "string") return output.trim() ? output : null;
	if (!Array.isArray(output) || output.length === 0) return null;
	for (const block of output) {
		if ((block as { type?: unknown }).type !== "text") return null;
	}
	const text = contentText(output as Parameters<typeof contentText>[0]);
	return text.trim() ? text : null;
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function normalizeStatePath(path: string, cwd?: string): string {
	const trimmed = path.startsWith("@") ? path.slice(1) : path;
	if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) {
		return resolve(trimmed);
	}
	return resolve(cwd ?? process.cwd(), trimmed);
}

function conversationStates(conversationId: number | string): Map<string, ReadStateEntry> {
	const key = String(conversationId);
	let map = statesByConversation.get(key);
	if (!map) {
		map = new Map();
		statesByConversation.set(key, map);
	}
	return map;
}

/** 写入并维护 LRU：重新插入保证顺序；超上限淘汰最久未用的。 */
function remember(map: Map<string, ReadStateEntry>, key: string, entry: ReadStateEntry): void {
	map.delete(key);
	map.set(key, entry);
	while (map.size > READ_FILE_STATE_MAX_PATHS) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

function touch(map: Map<string, ReadStateEntry>, key: string, entry: ReadStateEntry): void {
	map.delete(key);
	map.set(key, entry);
}

/** 未变短桩：只陈述「文件没改动 + 内容与上文一致」，并指回 offset/limit。 */
export function unchangedStubText(path: string, at: number): string {
	return `【未变】${path} 自上次读取（${formatStateTime(at)}）没有改动，内容与上文一致。需要重看请带 offset/limit。`;
}

export interface ReadFileStateOptions {
	conversationId: number | string;
	toolName: string;
	arguments?: unknown;
	/** 会话工作目录；相对路径按它解析（与内核 execution env 的 cwd 同口径）。 */
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	now?: Date;
}

export interface ReadFileStateOutcome {
	result: ToolExecutionResult;
	/** 命中「未变」，结果已换成短桩。 */
	hit: boolean;
	/** 本次是否记录了状态（首次读 / 内容变了）。 */
	recorded: boolean;
	/** 归一化后的绝对路径（仅记录 / 命中时有值）。 */
	path?: string;
}

/**
 * 判断并执行「未变」替换。**不抛错**：读文件 / 哈希失败就退回原结果。
 */
export async function applyReadFileState(
	result: ToolExecutionResult,
	options: ReadFileStateOptions,
): Promise<ReadFileStateOutcome> {
	const env = options.env ?? process.env;
	if (!readFileStateEnabled(env)) return { result, hit: false, recorded: false };
	if (options.toolName !== "read") return { result, hit: false, recorded: false };
	if (result.isError === true) return { result, hit: false, recorded: false };
	if (renderedTextOnly(result) === null) return { result, hit: false, recorded: false };

	const args = (options.arguments ?? {}) as { path?: unknown; offset?: unknown; limit?: unknown };
	if (typeof args.path !== "string" || !args.path.trim()) return { result, hit: false, recorded: false };
	// 整文件读才记 / 才判未变：局部读的上文不是全文。
	if (args.offset !== undefined || args.limit !== undefined) {
		return { result, hit: false, recorded: false };
	}

	const rawPath = args.path.trim();
	const absolutePath = normalizeStatePath(rawPath, options.cwd);
	let bytes: Uint8Array;
	try {
		bytes = await readFile(absolutePath);
	} catch {
		return { result, hit: false, recorded: false };
	}
	const hash = sha256Hex(bytes);
	const map = conversationStates(options.conversationId);
	const existing = map.get(absolutePath);
	if (existing && existing.hash === hash) {
		touch(map, absolutePath, existing);
		const blocks: TextContent[] = [{ type: "text", text: unchangedStubText(rawPath, existing.at) }];
		return { result: { ...result, output: blocks }, hit: true, recorded: false, path: absolutePath };
	}

	remember(map, absolutePath, {
		hash,
		size: bytes.length,
		at: (options.now ?? new Date()).getTime(),
	});
	return { result, hit: false, recorded: true, path: absolutePath };
}
