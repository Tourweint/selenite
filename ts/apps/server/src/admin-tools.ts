/**
 * 控制类工具（2026-12-01，直注册批次 2）
 *
 * 把已有的写类能力直接暴露成工具：会话改名 / 归档、任务单作废 / 重试 / 插话、
 * 提醒改 / 删 / 立刻跑、后台任务终止、项目登记维护。全部直注册，不走 MCP——
 * 自有能力、进程内、直接复用现有存储与校验。
 *
 * 依赖方向：本模块不 import tools.ts / agent.ts。需要 agent 侧实现的模块
 * （session-meta / delegation-actions / session-transcript / scheduled-run-deliverer）
 * 在 execute 里动态 import，装配期不拉整条 agent 模块图；项目 / 后台任务 / 派活根目录
 * 的导入方本身无 tools 环，可以静态 import。
 *
 * 注册顺序与能力声明是缓存前缀资产：能力声明（WRITE_TOOLS / 关键清单）由 tools.ts
 * 统一维护，本文件只负责工具本身。
 */
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { bashJobsDir, killBgJob } from "./bash-background.ts";
import { chancellorWorkRoot } from "./delegation-delegation-kickoff.ts";
import { chancellorRuntimeEnabled, flagEnabled } from "@lifediary/core/flags";
import { ProjectError, projectsStore } from "@lifediary/agent/projects.ts";
import type { Project } from "@lifediary/agent/projects.ts";
import type { ReminderRepeat, ReminderVisibility } from "./reminder.ts";
import { recordReminderRun } from "./reminder-runs.ts";
import { encodeToolResult, err, ok, type ToolResult } from "@lifediary/tools";

const REPEATS: readonly ReminderRepeat[] = ["none", "daily", "weekly", "monthly"];
const SESSION_ACTIONS = ["rename", "archive", "unarchive"] as const;
const TASK_ACTIONS = ["cancel", "retry", "say", "continue"] as const;
const PROJECT_ACTIONS = [
	"rename",
	"archive",
	"unarchive",
	"add_root",
	"remove_root",
	"promote_root",
] as const;

/** 工具输出统一一行 JSON；与 query-tools.ts / tools.ts 的同名局部 helper 同形。 */
function textToolResult<T>(value: ToolResult<T>) {
	return { output: [{ type: "text" as const, text: encodeToolResult(value) }] };
}

function asPositiveInt(value: unknown): number | null {
	const num =
		typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
	return Number.isInteger(num) && num > 0 ? num : null;
}

function isRepeat(value: unknown): value is ReminderRepeat {
	return typeof value === "string" && (REPEATS as readonly string[]).includes(value);
}

function isVisibility(value: unknown): value is ReminderVisibility {
	return value === "hidden" || value === "visible";
}

/**
 * 派活 side 的 `{status, body}` 投影成工具契约：
 * 2xx → `ok(body)`；其它 → `err(code, message)`，message 取 body 的中文说明。
 */
function projectTicketResult(result: {
	status: number;
	body: Record<string, unknown>;
}): ToolResult<Record<string, unknown>> {
	if (result.status >= 200 && result.status < 300) return ok(result.body);
	const code = typeof result.body.error === "string" ? result.body.error : "ticket_action_failed";
	const message =
		typeof result.body.message === "string"
			? result.body.message
			: result.status === 404
				? "没有找到这张任务单。"
				: `任务单操作失败（HTTP ${result.status}）。`;
	return err(code, message);
}

function projectSummary(project: Project) {
	return {
		id: project.id,
		name: project.name,
		archived: project.archived,
		rootPath: project.rootPath,
		roots: project.roots.map((root) => ({
			id: root.id,
			label: root.label,
			path: root.path,
			role: root.role,
		})),
	};
}

export function createAdminTools(): ToolRegistration[] {
	const sessionUpdate = defineTool({
		name: "session_update",
		description:
			"改一条对话的登记信息：改名、归档或取消归档。归档只是从活跃清单里收起，不删会话与正文；" +
			"正在运行的会话会被拒绝，先让它停下再归档。找不到会话或会话正忙时回错误码，不改任何东西。",
		parameters: Type.Object({
			conversationId: Type.String({ description: "session_list 返回的 conversationId" }),
			action: Type.Union(
				SESSION_ACTIONS.map((action) => Type.Literal(action)),
				{ description: "rename = 改名；archive = 归档；unarchive = 取消归档" },
			),
			title: Type.Optional(
				Type.String({ description: "rename 时必填的新名字，1–80 字；archive / unarchive 不传" }),
			),
		}),
		execute: async (args) => {
			const conversationId = String(args.conversationId ?? "").trim();
			if (!conversationId) {
				return textToolResult(err("bad_request", "conversationId 不能为空。"));
			}
			const action = String(args.action ?? "");
			if (action !== "rename" && action !== "archive" && action !== "unarchive") {
				return textToolResult(err("bad_request", "action 只能是 rename / archive / unarchive。"));
			}
			const title = typeof args.title === "string" ? args.title.trim() : "";
			if (action === "rename" && (!title || title.length > 80)) {
				return textToolResult(err("bad_request", "rename 需要 1–80 字的 title。"));
			}

			const meta = await import("@lifediary/agent/agent/session-meta.ts");
			if (action === "rename") {
				const renamed = meta.renameChat(conversationId, title);
				return textToolResult(
					ok({
						conversationId,
						action,
						...(renamed.title ? { title: renamed.title } : {}),
					}),
				);
			}
			if (action === "archive") {
				const archived = await meta.archiveChatGuarded(conversationId);
				if (!archived.ok) return textToolResult(err(archived.error, archived.message));
				return textToolResult(ok({ conversationId, action }));
			}
			meta.unarchiveChat(conversationId);
			return textToolResult(ok({ conversationId, action }));
		},
	});

	const taskControl = defineTool({
		name: "task_control",
		description:
			"控制一张派活任务单：作废（cancel）、按原需求重派（retry）、给正在跑的打手插话（say），" +
			"或对已完成 / 失败的单带返工说明续跑（continue）。" +
			"作废与重派会停止 / 重启执行并烧 token，插话只对正在跑的单有效；" +
			"continue 会让同一个工人会话再跑一轮，文字必须写清这次要改什么。" +
			"先 task_list / task_get 确认单号与状态；回的是 HTTP 语义投影——2xx 算成功，其它带错误码与说明。",
		parameters: Type.Object({
			ticketId: Type.String({ description: "task_list 返回的任务单号" }),
			action: Type.Union(
				TASK_ACTIONS.map((action) => Type.Literal(action)),
				{
					description:
						"cancel = 作废；retry = 按原需求重派；say = 给正在跑的打手插话；continue = 对终态单续跑返工",
				},
			),
			text: Type.Optional(
				Type.String({ description: "say / continue 时必填的正文，1–4000 字" }),
			),
			mode: Type.Optional(
				Type.Union([Type.Literal("steer"), Type.Literal("followUp")], {
					description: "say 的模式：steer 插进当前轮（默认），followUp 排到本轮收尾之后",
				}),
			),
		}),
		execute: async (args) => {
			const ticketId = String(args.ticketId ?? "").trim();
			if (!ticketId) return textToolResult(err("bad_request", "ticketId 不能为空。"));
			const action = String(args.action ?? "");
			if (action !== "cancel" && action !== "retry" && action !== "say" && action !== "continue") {
				return textToolResult(err("bad_request", "action 只能是 cancel / retry / say / continue。"));
			}
			// 四档开关（2026-12-05 全关语义）：retry 新建单、continue 续跑都算派活；
			// cancel（停止）与 say（对已在跑的票通信）保留。
			if ((action === "retry" || action === "continue") && !chancellorRuntimeEnabled()) {
				return textToolResult(err("dispatch_disabled", "派活未开启"));
			}
			const text = typeof args.text === "string" ? args.text : "";
			if (text.length > 4_000) {
				return textToolResult(err("bad_request", "text 最多 4000 字。"));
			}
			if ((action === "say" || action === "continue") && !text.trim()) {
				return textToolResult(err("bad_request", `${action} 需要 1–4000 字的 text。`));
			}
			const mode = args.mode === "followUp" ? "followUp" : "steer";

			const actions = await import("./delegation-actions.ts");
			if (action === "continue") {
				const continued = await actions.continueTaskReplyAction(
					chancellorWorkRoot(),
					ticketId,
					text,
				);
				return textToolResult(projectTicketResult(continued));
			}
			if (action === "say") {
				const said = await actions.forwardWorkerMessageAction(
					chancellorWorkRoot(),
					ticketId,
					{ mode, text },
					null,
				);
				return textToolResult(projectTicketResult(said));
			}
			// 簿记库懒加载：与 delegation-actions 同源，放同一个动态 import 段里取。
			const { deadLetterStore } = await import("./delegation-jobs.ts");
			const store = deadLetterStore();
			const workRoot = chancellorWorkRoot();
			const result =
				action === "cancel"
					? actions.cancelTicketAction(store, workRoot, ticketId)
					: actions.retryTicketAction(
							store,
							workRoot,
							ticketId,
							actions.defaultRetryRuntime(store),
						);
			return textToolResult(projectTicketResult(result));
		},
	});

	const reminderUpdate = defineTool({
		name: "reminder_update",
		description:
			"改一条还活着的定时提醒：正文、下次触发、重复规则、暂停、可见性都能改，没传的沿用原值。" +
			"只改活的提醒，已结束 / 找不到的回错误；时间一律 epoch 毫秒。改时间后旧任务会被取消并重排一条同 id 的提醒。",
		parameters: Type.Object({
			taskId: Type.Number({ description: "reminder_list 返回的 taskId" }),
			text: Type.Optional(Type.String({ description: "新正文，1–100000 字；不传沿用原值" })),
			at: Type.Optional(
				Type.Number({ description: "下一次触发时间，epoch 毫秒正整数；不传沿用原值" }),
			),
			repeat: Type.Optional(
				Type.Union(
					REPEATS.map((repeat) => Type.Literal(repeat)),
					{ description: "重复规则：none / daily / weekly / monthly" },
				),
			),
			weekdays: Type.Optional(
				Type.Array(Type.Number(), {
					description: "weekly 的星期几：0 = 周日 … 6 = 周六；不传沿用原值",
				}),
			),
			dayOfMonth: Type.Optional(
				Type.Number({ description: "monthly 的几号：1–31；不传沿用原值" }),
			),
			until: Type.Optional(
				Type.Number({ description: "重复到什么时候为止，epoch 毫秒；只对重复提醒有效" }),
			),
			enabled: Type.Optional(Type.Boolean({ description: "false = 暂停，true = 继续" })),
			visibility: Type.Optional(
				Type.Union([Type.Literal("hidden"), Type.Literal("visible")], {
					description: "这一轮对用户是否可见",
				}),
			),
		}),
		execute: async (args) => {
			const taskId = asPositiveInt(args.taskId);
			if (taskId === null) {
				return textToolResult(err("bad_request", "taskId 必须是正整数。"));
			}
			const text = typeof args.text === "string" ? args.text.trim() : undefined;
			if (args.text !== undefined && (!text || text.length > 100_000)) {
				return textToolResult(err("bad_request", "text 需要 1–100000 字。"));
			}
			if (args.at !== undefined && asPositiveInt(args.at) === null) {
				return textToolResult(err("bad_request", "at 必须是 epoch 毫秒正整数。"));
			}
			if (args.repeat !== undefined && !isRepeat(args.repeat)) {
				return textToolResult(
					err("bad_request", "repeat 只能是 none / daily / weekly / monthly。"),
				);
			}
			if (args.enabled !== undefined && typeof args.enabled !== "boolean") {
				return textToolResult(err("bad_request", "enabled 必须是布尔值。"));
			}
			if (args.visibility !== undefined && !isVisibility(args.visibility)) {
				return textToolResult(err("bad_request", "visibility 只能是 hidden / visible。"));
			}

			const { reminderTaskById, rescheduleReminder } = await import(
				"@lifediary/agent/agent/session-transcript.ts"
			);
			const origin = await reminderTaskById(taskId);
			if (!origin || !origin.live) {
				return textToolResult(
					err(
						"reminder_not_found",
						`没有找到提醒「${taskId}」，或它已经结束。`,
						"先用 reminder_list 确认 taskId；已结束的提醒不能改。",
					),
				);
			}

			const at = args.at === undefined ? origin.at : (asPositiveInt(args.at) as number);
			const repeat = args.repeat === undefined ? origin.repeat : args.repeat;

			let weekdays: number[] | undefined;
			if (repeat === "weekly") {
				const raw = args.weekdays === undefined ? origin.weekdays : args.weekdays;
				const normalized = Array.isArray(raw)
					? Array.from(
							new Set(
								raw
									.map((value) => (typeof value === "number" ? Math.trunc(value) : NaN))
									.filter((value) => Number.isInteger(value) && value >= 0 && value <= 6),
							),
						).sort((a, b) => a - b)
					: [];
				if (normalized.length === 0) {
					return textToolResult(
						err("bad_request", "weekly 需要 weekdays（0 = 周日 … 6 = 周六）。"),
					);
				}
				weekdays = normalized;
			}

			let dayOfMonth: number | undefined;
			if (repeat === "monthly") {
				const raw = args.dayOfMonth === undefined ? origin.dayOfMonth : args.dayOfMonth;
				const parsed = typeof raw === "number" ? Math.trunc(raw) : NaN;
				if (!Number.isInteger(parsed) || parsed < 1 || parsed > 31) {
					return textToolResult(err("bad_request", "monthly 需要 dayOfMonth（1–31）。"));
				}
				dayOfMonth = parsed;
			}

			let until: number | undefined;
			if (repeat === "none") {
				if (args.until !== undefined) {
					return textToolResult(
						err("bad_request", "until 只对重复提醒有意义（repeat 不能是 none）。"),
					);
				}
			} else if (args.until !== undefined) {
				const parsed = asPositiveInt(args.until);
				if (parsed === null) {
					return textToolResult(err("bad_request", "until 必须是 epoch 毫秒正整数。"));
				}
				until = parsed;
			} else if (origin.until !== undefined) {
				until = origin.until;
			}

			const nextText = text ?? origin.text;
			const enabled = args.enabled === undefined ? origin.enabled : args.enabled;
			const visibility =
				args.visibility === undefined ? origin.visibility : args.visibility;

			const nextId = await rescheduleReminder(taskId, {
				at,
				repeat,
				...(weekdays ? { weekdays } : {}),
				...(dayOfMonth !== undefined ? { dayOfMonth } : {}),
				...(until !== undefined ? { until } : {}),
				text: nextText,
				enabled,
				visibility,
			});
			if (nextId === null) {
				return textToolResult(
					err("reminder_not_found", "没有这条提醒，或它已经结束。"),
				);
			}
			return textToolResult(
				ok({
					taskId: nextId,
					previousTaskId: taskId,
					text: nextText,
					at,
					repeat,
					...(weekdays ? { weekdays } : {}),
					...(dayOfMonth !== undefined ? { dayOfMonth } : {}),
					...(until !== undefined ? { until } : {}),
					enabled,
					visibility,
				}),
			);
		},
	});

	const reminderDelete = defineTool({
		name: "reminder_delete",
		description:
			"取消一条提醒：之后不再按原规则触发。只删活的提醒，已结束 / 找不到的回错误。" +
			"不确定是哪一个先 reminder_list 拿 taskId。",
		parameters: Type.Object({
			taskId: Type.Number({ description: "reminder_list 返回的 taskId" }),
		}),
		execute: async (args) => {
			const taskId = asPositiveInt(args.taskId);
			if (taskId === null) {
				return textToolResult(err("bad_request", "taskId 必须是正整数。"));
			}
			const { cancelReminder } = await import("@lifediary/agent/agent/session-transcript.ts");
			const canceled = await cancelReminder(taskId);
			if (!canceled) {
				return textToolResult(
					err("reminder_not_found", `没有找到提醒「${taskId}」，或它已经结束。`),
				);
			}
			return textToolResult(ok({ taskId, status: "canceled" }));
		},
	});

	const reminderRunNow = defineTool({
		name: "reminder_run_now",
		description:
			"立刻把一条提醒跑一次（不等下一个触发点），不动原来的定时链。会真起一轮模型、烧 token；" +
			"只对活的提醒有效，`SCHEDULED_TASK_MODEL_RUN=false` 的回滚形态下拒绝执行。",
		parameters: Type.Object({
			taskId: Type.Number({ description: "reminder_list 返回的 taskId" }),
		}),
		execute: async (args) => {
			const taskId = asPositiveInt(args.taskId);
			if (taskId === null) {
				return textToolResult(err("bad_request", "taskId 必须是正整数。"));
			}
			if (!flagEnabled("SCHEDULED_TASK_MODEL_RUN")) {
				return textToolResult(
					err("scheduled_run_disabled", "定时任务当前是回滚形态（到点不调模型），不能立即跑。"),
				);
			}
			const [{ reminderTaskById }, { invokeScheduledRun }] = await Promise.all([
				import("@lifediary/agent/agent/session-transcript.ts"),
				import("./scheduled-run-deliverer.ts"),
			]);
			const task = await reminderTaskById(taskId);
			if (!task || !task.live) {
				return textToolResult(
					err("reminder_not_found", `没有找到提醒「${taskId}」，或它已经结束。`),
				);
			}
			const result = await invokeScheduledRun({
				conversationId: task.conversationId,
				partnerId: task.partnerId,
				text: task.text,
				visible: task.visibility === "visible",
			});
			if (!result) {
				return textToolResult(err("run_unavailable", "到点执行器未装配，稍后再试。"));
			}
			recordReminderRun({
				reminderId: task.reminderId,
				partnerId: task.partnerId,
				conversationId: result.conversationId ?? null,
				trigger: "manual",
				status: result.ok ? "success" : "failed",
				at: task.at,
				summary: result.ok ? result.text : "这一轮没跑完（详情看服务端日志）",
			});
			if (!result.ok) {
				return textToolResult(
					err("run_failed", result.error ?? "这一轮没跑完（详情看服务端日志）。"),
				);
			}
			return textToolResult(ok({ taskId, text: result.text ?? "" }));
		},
	});

	const bgjobKill = defineTool({
		name: "bgjob_kill",
		description:
			"终止一个本进程起的、仍在跑的后台任务（bash 转到后台的命令），子进程一起收。只能杀当前进程认识的单；" +
			"重启前起的 / 已经结束的会如实回对应错误。先 bgjob_list 拿 id。",
		parameters: Type.Object({
			id: Type.String({ description: "bgjob_list 返回的 id" }),
		}),
		execute: async (args) => {
			const id = String(args.id ?? "").trim();
			if (!id) return textToolResult(err("bad_request", "id 不能为空。"));
			const result = killBgJob(id, bashJobsDir());
			if (result === "killed") return textToolResult(ok({ id, status: "killed" }));
			if (result === "not_owned") {
				return textToolResult(
					err(
						"bgjob_not_owned",
						"这个后台任务不属于当前进程（可能是重启前起的），这里终止不了。",
					),
				);
			}
			if (result === "not_running") {
				return textToolResult(err("bgjob_not_running", "这个后台任务已经结束或不在运行。"));
			}
			return textToolResult(err("bgjob_not_found", `没有找到后台任务「${id}」。`));
		},
	});

	const projectUpdate = defineTool({
		name: "project_update",
		description:
			"维护已登记的项目：改名、归档 / 恢复、加 / 删 / 主推文件夹。只改登记表，不动磁盘；" +
			"add_root 要求目录已经存在（不会替你建），主文件夹不能直接移除。新建项目用 propose_project（它在按需工具里，先调 tool_search 加载）。",
		parameters: Type.Object({
			projectId: Type.String({ description: "project_list 返回的项目 id" }),
			action: Type.Union(
				PROJECT_ACTIONS.map((action) => Type.Literal(action)),
				{
					description:
						"rename = 改名；archive / unarchive = 归档 / 恢复；" +
						"add_root = 加文件夹；remove_root = 删文件夹；promote_root = 设为主文件夹",
				},
			),
			name: Type.Optional(Type.String({ description: "rename 时必填的新项目名，≤60 字" })),
			path: Type.Optional(
				Type.String({ description: "add_root 时必填：已存在的绝对路径" }),
			),
			label: Type.Optional(
				Type.String({ description: "add_root 时的文件夹显示名，≤40 字" }),
			),
			rootId: Type.Optional(
				Type.String({ description: "remove_root / promote_root 时必填的文件夹 id" }),
			),
		}),
		execute: async (args) => {
			const projectId = String(args.projectId ?? "").trim();
			if (!projectId) return textToolResult(err("bad_request", "projectId 不能为空。"));
			const action = String(args.action ?? "");
			if (!(PROJECT_ACTIONS as readonly string[]).includes(action)) {
				return textToolResult(
					err(
						"bad_request",
						"action 只能是 rename / archive / unarchive / add_root / remove_root / promote_root。",
					),
				);
			}
			const name = typeof args.name === "string" ? args.name.trim() : "";
			const path = typeof args.path === "string" ? args.path.trim() : "";
			const label = typeof args.label === "string" ? args.label.trim() : "";
			const rootId = typeof args.rootId === "string" ? args.rootId.trim() : "";
			if (action === "rename" && !name) {
				return textToolResult(err("bad_request", "rename 需要 name。"));
			}
			if (action === "add_root" && !path) {
				return textToolResult(err("bad_request", "add_root 需要 path。"));
			}
			if ((action === "remove_root" || action === "promote_root") && !rootId) {
				return textToolResult(err("bad_request", `${action} 需要 rootId。`));
			}

			const store = projectsStore();
			try {
				let project: Project;
				if (action === "rename") {
					project = store.renameProject(projectId, name);
				} else if (action === "archive") {
					project = store.setArchived(projectId, true);
				} else if (action === "unarchive") {
					project = store.setArchived(projectId, false);
				} else if (action === "add_root") {
					project = store.addRoot(projectId, {
						path,
						...(label ? { label } : {}),
					});
				} else if (action === "remove_root") {
					project = store.removeRoot(projectId, rootId);
				} else {
					project = store.promoteRoot(projectId, rootId);
				}
				return textToolResult(ok({ projectId, action, project: projectSummary(project) }));
			} catch (error) {
				if (error instanceof ProjectError) {
					return textToolResult(err(error.code, error.message));
				}
				// 原始错误只进服务端日志（可能带磁盘路径）。
				console.warn(
					`[admin-tools] project_update 失败: ${error instanceof Error ? error.message : String(error)}`,
				);
				return textToolResult(err("internal", "项目操作失败。"));
			}
		},
	});

	return [
		sessionUpdate,
		taskControl,
		reminderUpdate,
		reminderDelete,
		reminderRunNow,
		bgjobKill,
		projectUpdate,
	];
}
