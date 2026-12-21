/**
 * 派活任务自动标题（2026-12-17）。
 *
 * 派新单时，拿派活方（总管 / 主人 / 执事）那条消息正文，额外调一次杂活模型
 * （`auxiliaryModel("title")`，可用 `AUX_MODEL_TITLE` pin 一个小模型）概括成一句
 * 短标题，写进 `ticket.json` 的 `title` 字段；侧栏 / 任务会话读取时优先用它，
 * 没有（旧票 / 没配模型 / 失败 / 开关关）就回落需求首行（`taskChatTitle` 旧规则）。
 *
 * 约束：
 * - 只在派新单时触发一次，fire-and-forget，不阻塞派单；失败只记枚举与耗时，不记消息原文；
 * - `TASK_TITLE_AUTO=false` 一行回滚（不调模型、不写 title）；
 * - 只在票面还没有 title 时写入；票被删 / 写失败都不影响主流程。
 */

import fs from "node:fs";
import path from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import { auxiliaryModel, currentModels, isFaux, readLlmConfig } from "@lifediary/llm";
import type { Ticket } from "@lifediary/chancellor/types";
import { chancellorWorkRoot, ticketRunDirs } from "./ticket-locate.ts";

/** 单次生成超时：派单本身不等它，只防止后台请求永久挂着。 */
export const TASK_TITLE_TIMEOUT_MS = 10_000;

/** 落盘标题长度上限（模型被要求 ≤16 字，这里留余量并兜底截断）。 */
export const TASK_TITLE_MAX = 24;

/** 回滚开关：默认开，只有显式 `false` 才关（与仓库其它"默认开"开关同口径）。 */
export function taskTitleAutoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return (env.TASK_TITLE_AUTO ?? "").trim().toLowerCase() !== "false";
}

const SYSTEM_PROMPT = [
	"你是任务标题生成器。",
	"把用户派给工人的一段任务说明概括成一句简洁的中文标题。",
	"要求：不超过 16 个字，只写这件事要做什么；不要引号、不要句号、不要前缀，只输出标题本身。",
].join("\n");

/**
 * 把模型输出收拾成可展示的标题：取第一行、压空格、去列表符号 / 包裹引号 /
 * 「标题：」前缀 / 句尾标点，超长截断。收拾完为空 → null（调用方按没生成处理）。
 */
export function sanitizeTaskTitle(raw: string): string | null {
	const line = String(raw ?? "")
		.split(/\r?\n/)
		.map((item) => item.trim())
		.find(Boolean) ?? "";
	let text = line.replace(/\s+/g, " ").trim();
	// 行首 Markdown 列表 / 引用 / 标题符号 + 包裹整句的强调符（** / _）
	text = text.replace(/^[#>*\-_\s]+/u, "").replace(/[*_]+$/u, "").trim();
	text = text.replace(/^(任务)?标题[：:]\s*/u, "");
	// 引号 / 书名号 / 方括号 → 句尾标点交替去，最多两轮（覆盖「甲。」这类套娃）
	for (let pass = 0; pass < 2; pass++) {
		const before = text;
		text = text
			.replace(/^[「『“"'《【\[（(]+/u, "")
			.replace(/[」』”"'》】\]）)]+$/u, "")
			.trim();
		text = text.replace(/[。.!！?？；;，,、]+$/u, "").trim();
		if (text === before) break;
	}
	if (!text) return null;
	return text.length > TASK_TITLE_MAX ? text.slice(0, TASK_TITLE_MAX) : text;
}

/**
 * 调一次模型生成任务标题。没配模型 / faux / 超时 / 报错 / 输出不可用 → null，
 * 不抛。消息正文最多带 4000 字，避免超长需求顶爆这次小调用。
 */
export async function generateTaskTitle(message: string): Promise<string | null> {
	const text = String(message ?? "").trim();
	if (!text) return null;
	const config = readLlmConfig();
	// faux 是"真实 durable 链路 + 假模型"：它的回答对标题没有意义，直接当没有模型。
	if (!config || isFaux()) return null;
	const ref = auxiliaryModel("title", { current: config.model }) ?? config.model;
	const models = currentModels();
	const model = models.getModel(ref.provider, ref.modelId);
	if (!model) return null;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TASK_TITLE_TIMEOUT_MS);
	const started = Date.now();
	try {
		const response = await models.completeSimple(
			model,
			{
				systemPrompt: SYSTEM_PROMPT,
				messages: [{ role: "user" as const, content: text.slice(0, 4000), timestamp: Date.now() }],
			},
			{ signal: controller.signal, maxTokens: 48, temperature: 0.2 },
		);
		if (response.stopReason === "error" || response.stopReason === "aborted") return null;
		const title = sanitizeTaskTitle(contentText(response.content));
		if (!title) {
			console.warn(`[task-title] 模型没有给出可用标题（${Date.now() - started}ms）`);
			return null;
		}
		return title;
	} catch (error) {
		// 只记摘要与耗时，不记消息原文（日志不含对话内容）。
		console.warn(
			`[task-title] 生成失败（${Date.now() - started}ms）: ${
				error instanceof Error ? error.message.slice(0, 120) : "unknown"
			}`,
		);
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 把标题写进票面 `ticket.json`：只补 `title` 字段，不刷新 `updated_at`、不动 sqlite
 * 索引（标题是展示字段，不影响任务状态）。票已被删、已有标题或写失败 → false。
 */
export function saveTaskTitle(
	ticketId: string,
	title: string,
	workRoot: string = chancellorWorkRoot(),
): boolean {
	const safeId = String(ticketId ?? "").trim();
	const clean = sanitizeTaskTitle(title);
	if (!safeId || !clean || safeId.includes("/") || safeId.includes("\\") || safeId.includes("..")) {
		return false;
	}
	for (const runsDir of ticketRunDirs(workRoot)) {
		const file = path.join(runsDir, safeId, "ticket.json");
		let ticket: Ticket;
		try {
			ticket = JSON.parse(fs.readFileSync(file, "utf8")) as Ticket;
		} catch {
			continue;
		}
		if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) continue;
		if (typeof ticket.title === "string" && ticket.title.trim()) return false;
		try {
			fs.writeFileSync(file, `${JSON.stringify({ ...ticket, title: clean }, null, 2)}\n`, "utf8");
			return true;
		} catch {
			return false;
		}
	}
	return false;
}

/**
 * 派新单时触发一次后台标题生成（不阻塞更新，不抛）。
 * workRoot 在调用时同步锁定：异步回来时 env 可能已变（单测常见）。
 */
export function scheduleTaskTitle(
	ticketId: string,
	message: string,
	options: { workRoot?: string } = {},
): void {
	if (!taskTitleAutoEnabled()) return;
	const id = String(ticketId ?? "").trim();
	const text = String(message ?? "").trim();
	if (!id || !text) return;
	const workRoot = options.workRoot ?? chancellorWorkRoot();
	void (async () => {
		try {
			const title = await generateTaskTitle(text);
			if (!title) return;
			const saved = saveTaskTitle(id, title, workRoot);
			if (saved) console.log(`[task-title] 已生成标题 ticket=${id.slice(0, 12)}`);
		} catch {
			/* 后台动作：任何异常都不许冒泡成未处理拒绝 */
		}
	})();
}