/**
 * 任务执行落点判定（2026-12-12 切片 B3b）。
 *
 * 只读票目录，回答一个问题：这张票是不是在主 Harness 用 `task-<票号>` 执行？
 * 三处共用：
 *   - `task-conversation.ts`：防覆盖（不把执行会话 configure 成回声）与镜像收敛；
 *   - `worker-message.ts` / `direct-task.ts`：同一事实不再双写；
 *   - `agent-chat-api.ts`：拒绝直接对执行会话发消息，指向既有回话 / 插话通道。
 *
 * 判定顺序（与 `host-worker.planHostTicketRoute` 同口径，但**只用于展示侧旁路**，
 * 不参与真正选库）：
 *   0. 票面 `plan.json` 的 tasks > 1 = 多 task 硬规则，永远不是主 Harness；
 *   1. `session.json store:"main"` = 已经是主 Harness 执行会话（显式标记优先，与开关无关）；
 *   2. `session.json` 是 host / pool / 别的 store = 不是主 Harness；
 *   3. 没有 session.json：`TASK_SESSION_UNIFY=host-main` + 票面 employee=host +
 *      单 task（plan 还没写时按未知处理）= 即将在主 Harness 执行；
 *   4. 票目录找不到 = 新票（建票前），按「不是主 Harness」处理；目录在但读不出来 =
 *      保守按「可能是主 Harness」处理（宁可不覆盖、不镜像，也不污染执行会话）。
 *
 * 缓存：只有**显式 `session.json store:"main"`** 才在进程内永久记住；「即将执行」
 * 的推断不缓存（开关可能在跑票前改掉，早缓存会让旧 host 票少写镜像）。
 * 票删除时由 `forgetTaskConversation` 调 `forgetTaskExecutionRoute` 清掉。
 */

import fs from "node:fs";
import path from "node:path";

import { sessionStoreHint } from "@lifediary/chancellor/employee/session-store";
import { chancellorWorkRoot, ticketRunDirs } from "./ticket-locate.ts";
import { hostMainExecutionEnabled } from "./task-session-unify.ts";

export interface TaskExecutionFacts {
	/** 票目录是否存在（不存在 = 建票前的新票）。 */
	found: boolean;
	ticketDir: string | null;
	/** `session.json` 的总体结论；`unreadable` = 有文件但解析失败。 */
	session: "none" | "main" | "other" | "unreadable";
	/** `plan.json` 的 tasks 数；读不到 = null。 */
	taskCount: number | null;
	/** `ticket.json` 的 employee；读不到 = null。 */
	employee: string | null;
	/** `ticket.json` 是否能解析。 */
	ticketReadable: boolean;
}

export interface TaskExecutionRouteOptions {
	workRoot?: string;
	env?: NodeJS.ProcessEnv;
}

const MISSING: TaskExecutionFacts = {
	found: false,
	ticketDir: null,
	session: "none",
	taskCount: null,
	employee: null,
	ticketReadable: false,
};

function readJson(file: string): Record<string, unknown> | null {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
	} catch {
		return null;
	}
}

function locateTicketDir(workRoot: string, ticketId: string): string | null {
	if (!ticketId || ticketId.includes("/") || ticketId.includes("\\") || ticketId.includes("..")) {
		return null;
	}
	let roots: string[] = [];
	try {
		roots = ticketRunDirs(workRoot);
	} catch {
		// 领域登记表读不出来：退回顶层 workRoot，仍可能找到票目录。
		roots = [workRoot];
	}
	for (const root of roots) {
		const candidate = path.join(root, ticketId);
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		} catch {
			/* 下一个根 */
		}
	}
	return null;
}

/**
 * 读一张票的执行事实。只读 `ticket.json` / `plan.json` / 任务目录的 `session.json`，
 * 不打开 Harness / SQLite，不写任何文件。
 */
export function readTaskExecutionFacts(
	ticketId: string,
	options: TaskExecutionRouteOptions = {},
): TaskExecutionFacts {
	const env = options.env ?? process.env;
	const ticketDir = locateTicketDir(options.workRoot ?? chancellorWorkRoot(env), ticketId);
	if (!ticketDir) return MISSING;

	const ticket = readJson(path.join(ticketDir, "ticket.json"));
	const employee = typeof ticket?.employee === "string" ? ticket.employee : null;
	const plan = readJson(path.join(ticketDir, "plan.json"));
	const taskCount = Array.isArray(plan?.tasks) ? plan.tasks.length : null;

	let entries: fs.Dirent[] = [];
	try {
		entries = fs.readdirSync(ticketDir, { withFileTypes: true });
	} catch {
		return {
			found: true,
			ticketDir,
			session: "unreadable",
			taskCount,
			employee,
			ticketReadable: ticket !== null,
		};
	}

	let sawMain = false;
	let sawOther = false;
	let sawUnreadable = false;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const sessionFile = path.join(ticketDir, entry.name, "session.json");
		if (!fs.existsSync(sessionFile)) continue;
		const record = readJson(sessionFile);
		if (!record) {
			sawUnreadable = true;
			continue;
		}
		const hint = sessionStoreHint(record as { store?: unknown; runtime?: unknown });
		if (hint.kind === "store" && hint.store === "main") {
			sawMain = true;
		} else {
			// host / pool / foreign / legacy 都算旧库；显式 main 之外的都不进主 Harness。
			sawOther = true;
		}
	}

	return {
		found: true,
		ticketDir,
		session: sawMain ? "main" : sawUnreadable ? "unreadable" : sawOther ? "other" : "none",
		taskCount,
		employee,
		ticketReadable: ticket !== null,
	};
}

/** 本进程内已确认的主 Harness 票（只缓存 true）。 */
const mainTickets = new Set<string>();

/** 票删除 / 缓存失效时调用。 */
export function forgetTaskExecutionRoute(ticketId: string): void {
	mainTickets.delete(ticketId);
}

/**
 * 这张票是不是（或即将是）在主 Harness 用 `task-<票号>` 执行。
 *
 * 建票前（票目录不存在）返回 false；目录在但读不出来时，只在开关 `host-main`
 * 下保守返回 true（宁可少写镜像，也不把镜像灌进执行工人的上下文）。
 */
export function ticketRunsOnMainHarness(
	ticketId: string,
	options: TaskExecutionRouteOptions = {},
): boolean {
	if (mainTickets.has(ticketId)) return true;
	const env = options.env ?? process.env;
	const facts = readTaskExecutionFacts(ticketId, { ...options, env });
	let main: boolean;
	if (!facts.found) {
		main = false;
	} else if (facts.taskCount !== null && facts.taskCount > 1) {
		// 多 task 是 host-worker 的硬规则（先于 session 标记）：即使留着旧的
		// store:"main" 也不会在主 Harness 执行，镜像不能按主会话跳过。
		main = false;
	} else if (facts.session === "main") {
		main = true;
	} else if (facts.session === "other") {
		main = false;
	} else if (facts.session === "unreadable") {
		main = hostMainExecutionEnabled(env);
	} else if (!hostMainExecutionEnabled(env)) {
		main = false;
	} else if (!facts.ticketReadable) {
		main = true;
	} else {
		main =
			facts.employee === "host" && (facts.taskCount === null || facts.taskCount === 1);
	}
	if (main && facts.found && facts.session === "main") mainTickets.add(ticketId);
	return main;
}

/**
 * 展示路径要不要给这条会话写回声配置（`configureTaskChat`）。
 *
 * `false` 才允许 configure；执行会话（session.json store main / 进程内已标记 /
 * 即将由 host-main 执行的单 task host 票）一律不碰。票目录存在但读不出来时
 * 保守返回 true = 不覆盖。
 */
export function taskConversationShouldSkipConfigure(
	ticketId: string,
	options: TaskExecutionRouteOptions = {},
): boolean {
	const env = options.env ?? process.env;
	const facts = readTaskExecutionFacts(ticketId, { ...options, env });
	if (!facts.found) return false;
	if (facts.session === "main") return true;
	if (facts.session === "other") return false;
	if (facts.session === "unreadable") return true;
	if (!hostMainExecutionEnabled(env)) return false;
	if (!facts.ticketReadable) return true;
	if (facts.employee !== "host") return false;
	return facts.taskCount === null || facts.taskCount === 1;
}

export interface TaskMirrorPlan {
	/** false = 这条镜像根本不写。 */
	write: boolean;
	/** false = 写条目但不带 `model`（不进入执行工人的模型上下文）。 */
	includeModel: boolean;
}

/**
 * 一条派活镜像在「主 Harness 执行会话」里怎么落（B3b 收敛规则）。
 *
 * - 进度 / 汇报 / 留言等文本镜像：执行会话自己有真实过程与终态，整条跳过；
 * - `agent.message`：保留投影，但不带 `model`；
 * - 出站请求 / 答复（direction=in，messageKind=request/answer）：正文已经由
 *   首条输入 / `resumeText` 提交进同一个会话，镜像跳过，避免用户消息出现两次。
 */
export function planTaskMirrorWrite(
	entry: { entryKind?: string; data?: Record<string, unknown> },
	main: boolean,
): TaskMirrorPlan {
	if (!main) return { write: true, includeModel: true };
	if (entry.entryKind !== "agent.message") return { write: false, includeModel: false };
	const direction = entry.data?.direction;
	const kind = entry.data?.messageKind;
	if (direction === "in" && (kind === "request" || kind === "answer")) {
		return { write: false, includeModel: false };
	}
	return { write: true, includeModel: false };
}
