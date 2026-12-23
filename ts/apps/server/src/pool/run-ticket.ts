import path from "node:path";
import process from "node:process";
import { readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import type { Conversation, ConversationId, Harness, ModelRef, Registry, ToolRegistration } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";

import type { AgentMessage, AgentParty, ThinkingLevel } from "@lifediary/shared";
import type { WorkerConfigRuntime } from "@lifediary/agent/delegation-vocab.ts";
import { WORKER_EXTENSION_NAME, type WorkerExtensionSelection } from "@lifediary/agent/agent/worker-extension.ts";
import { agentMessageEnabled } from "@lifediary/agent/agent-message-write.ts";
import { agentMessageEntryOf } from "@lifediary/agent/agent-message.ts";

import type { QueuedRun, RunHandle, RunInputAuthor, RunResult } from "./run-queue.ts";
import { poolBoundaryDirs, resetPoolTurnCalls } from "./pool-tools.ts";
import { buildTaskProfile, readProjectAgentsSnapshot } from "./task-profile.ts";
import { poolEscalationWaitMs } from "./pool-settings.ts";
import { poolFauxResponseFactory } from "./pool-models.ts";
import {
	isMcpToolName,
	workerToolAllowed,
} from "@lifediary/chancellor/work-task-profile";
import { WORKER_EXTENDED_TOOL_NAMES } from "@lifediary/chancellor/worker-tools-source";
import { workerSkillsEnabled } from "@lifediary/core/flags";
import {
	bindWorkerSkillSnapshot,
	prepareWorkerSkillSnapshot,
	type WorkerSkillSnapshot,
} from "./worker-expanded.ts";
import type { WorkerSessionStore } from "@lifediary/chancellor/employee/session-store";
// 续行预算 / 无进展保险丝 / REPORT 状态解析：与 worker-main 共用同一套纯函数
// （`worker-continue.ts` 是 chancellor 的零 IO 模块，宿主 import 它不破依赖方向）。
import {
	NO_PROGRESS_FUSE,
	buildContinueInput,
	countToolCallsSince,
	markReportBlocked,
	nextNoProgressStreak,
	planNextRound,
} from "@lifediary/chancellor/worker-continue";
import { workerTurnBudget } from "@lifediary/chancellor/escalation-payload";

/**
 * 一票的完整跑票循环（池进程 / host 运行时共用，2026-12-05 双运行时方案 §4.2–§4.5）。
 *
 * 只做"给定 Harness + 一票，把它跑完"：建任务 profile、选工具、建 / 续会话、插话 / abort、
 * 上报等待、续行主循环、REPORT 回传。进程装配、模型配置、队列、HTTP 面都留在调用方——
 * 池与 host 的差别只在"状态绑到哪"（进程级 current vs 按会话 Map）与日志前缀。
 *
 * 状态由本模块建、经 `bind` 交给调用方的 registry 读：`dirs` 是这一票的路径边界，
 * `escalation` 是"等答复"的开关与唤醒。池串行跑票、一次只有一张"当前票"；
 * host 并发多票，按 `conversationId` 路由到自己的表（方案 §4.3）。
 */
export interface TicketRunState {
	/** 本票边界目录；registry 的 dirsOf(cid) 读它 */
	dirs: readonly string[];
	/** 上报状态；registry 的 submitEscalation(cid, input) 写它 */
	escalation: {
		/** 旧形态（WORKER_QUESTION_ENDS_TURN=false）：worker 挂起等答复。 */
		pending: boolean;
		/** 新形态（默认）：本轮已发问题、即将结束；宿主答复后新起一轮。 */
		asked: { question: string; context?: string } | null;
		wake: (() => void) | null;
	};
	/** 本票号；`reply` 消息的 threadId / 工人 id（2026-12-08 P2-A）。 */
	ticketId: string;
	/** `reply` 的收件人；缺省 = 总管（由 worker-message 兜底），装配层按 run.messageOwner 覆盖。 */
	messageOwner?: AgentParty;
	/**
	 * 入站 reporter 自写（2026-12-15 档 1）：把工人自己发出的 `agent.message` 写进当前
	 * 执行会话（无 model，不进模型上下文）。
	 */
	appendSelfMessage?: (agent: AgentMessage) => Promise<void>;
}

/**
 * 既有会话的完整 configure 计划（2026-12-12 切片 B 第一步）。
 *
 * 只给主 Harness 路径用：会话由调用方先按 `task-<票号>` 打开，这里在**每次**
 * 首次 / 续跑都把任务提示词、工具面、扩展选择、模型 / 推理档、cwd 一次性写全。
 * 字段缺省 = 用本票从 `run` / `buildTaskProfile` 算出的默认值（与新建路径同源）。
 */
export interface TicketSessionConfigure {
	instructions?: string;
	tools?: readonly ToolRegistration[];
	extensions?: WorkerExtensionSelection;
	model?: ModelRef;
	/** `null` = 清掉推理档（任务会话缺省 off）；`undefined` = 本路径不写。 */
	thinkingLevel?: ThinkingLevel | null;
	cwd?: string;
}

export interface TicketRunArgs {
	harness: Harness;
	registry: Registry;
	ctx: Context;
	run: QueuedRun;
	handle: RunHandle;
	/**
	 * 本票模型（provider + modelId）。模型目录 / 供应商 / 窗口由调用方在调用前配好——
	 * 池按 `run.model` / `run.modelRoute` 现配，host 按自己的 Models 配；本模块只把它写进会话。
	 */
	model: ModelRef;
	/**
	 * 本票的 system prompt 人设正文（2026-12-05 双运行时方案 §六）。由调用方按自己的运行时传：
	 * 池传 `readWorkerPersona("pool")`，host 传 `readWorkerPersona("host")`；
	 * 本模块不再自己读文件，两档不会再共用同一份人设。
	 */
	persona: string;
	/** 本票所属运行时（2026-12-17 注入段九段可编辑）：池传 pool、host 传 host；缺省 pool。 */
	runtime?: WorkerConfigRuntime;
	/** 日志前缀："[pool]" / "[host]" */
	logPrefix: string;
	/** 会话建立后绑定状态；池实现写进程级 current，host 实现写 Map<cid,state> */
	bind: (conversationId: number, state: TicketRunState) => void;
	/** 会话结束 / 失败时解绑；池清 current，host 删 Map 并清 turnCalls */
	unbind: (conversationId: number) => void;
	/** session.json 的额外字段；池传 {poolIndex}，host 传 {runtime:"host"} */
	sessionExtra?: Record<string, unknown>;
	/**
	 * 本票会话所在的库；写进 session.json 的 `store`（2026-12-12 切片 B 铺路）。
	 * 池传 `"pool"`、host 传 `"host"`：数字 conversation id 只在对应库里有效。
	 */
	store: WorkerSessionStore;
	/** faux 测试钩子；不传 = 不装 */
	armFaux?: (factory: FauxResponseFactory) => void;
	/** 写 session.json 的绝对目录（就是 run.dir） */
	sessionDir: string;
	/**
	 * 会话的 agent cwd（2026-12-05 双运行时方案 §4.2）。池不传：env 自己按"当前票"取 cwd，
	 * 行为不变；host 并发多票时按会话传 workDir，env 的 `target.cwd` 才是这一票的目录。
	 */
	agentCwd?: string;
	/**
	 * 已打开的既有会话（主 Harness `task-<票号>` 路径）。给了就用它，不再按
	 * `resumeConversationId` 查 / 新建；`configure` 在提交首条输入前整套写一遍。
	 * 缺省 = 原路径，逐字节不变。
	 */
	conversation?: Conversation;
	/** 本票对外会话 id（`task-<票号>`）：只进日志与扩展选择，不参与库路由。 */
	externalId?: string;
	/** 既有会话的 configure 计划（见 `TicketSessionConfigure`）。 */
	configure?: TicketSessionConfigure;
}

/**
 * 一票的首条用户输入（2026-12-08 P2-A）。
 *
 * 新跑：总管发来的消息正文在前，并补一行来源说明（与 relay 来信同规，正文只放原话）；
 * 续跑：resumeText 是总管 / 主人的回话，同样标来源；两者都没有才退回 "开始"。
 *
 * 顺序按方案 §8：`messageBody` 优先。装配层（chancellor 的 pool / host 雇员）保证
 * 续跑不带 messageBody，两种输入不会同时出现。
 */
function sourcePrefix(author: RunInputAuthor, body: string): string {
	return `[来源] 这条来自「${author.name}」（${author.kind}），不是主人本人输入。\n\n${body}`;
}

export function firstInputOf(
	run: Pick<QueuedRun, "messageBody" | "resumeText" | "inputAuthor" | "resumeAuthor">,
): string {
	const messageBody = run.messageBody?.trim();
	if (messageBody) {
		const author = run.inputAuthor;
		if (author?.kind === "human") return messageBody;
		if (!author) return `[来源] 这条来自「总管」，不是主人本人输入。\n\n${messageBody}`;
		if (author.kind === "chief" && author.name === "总管") {
			return `[来源] 这条来自「总管」，不是主人本人输入。\n\n${messageBody}`;
		}
		return sourcePrefix(author, messageBody);
	}
	const resumeText = run.resumeText?.trim();
	if (resumeText) {
		const author = run.resumeAuthor;
		if (author?.kind === "human") return resumeText;
		if (!author || (author.kind === "chief" && author.name === "总管")) {
			return `[来源] 总管回话：\n\n${resumeText}`;
		}
		return sourcePrefix(author, resumeText);
	}
	return "开始";
}

function readStoredSkillSnapshot(sessionDir: string): WorkerSkillSnapshot | null {
	try {
		const raw = readFileSync(path.join(sessionDir, "session.json"), "utf8");
		const parsed = JSON.parse(raw) as { workerSkills?: unknown };
		const snapshot = parsed.workerSkills;
		if (
			snapshot &&
			typeof snapshot === "object" &&
			Array.isArray((snapshot as { names?: unknown }).names) &&
			typeof (snapshot as { indexText?: unknown }).indexText === "string"
		) {
			return {
				names: (snapshot as { names: string[] }).names.filter((name) => typeof name === "string"),
				indexText: (snapshot as { indexText: string }).indexText,
			};
		}
		return null;
	} catch {
		return null;
	}
}

export async function runTicketOnHarness(args: TicketRunArgs): Promise<RunResult> {
	const {
		harness,
		registry,
		ctx,
		run,
		handle,
		model,
		persona,
		logPrefix,
		sessionExtra,
		store,
		armFaux,
		sessionDir,
		conversation: givenConversation,
		externalId,
		configure,
	} = args;
	const state: TicketRunState = {
		dirs: poolBoundaryDirs(run.dir, run.workDir, run.roots ?? []),
		escalation: { pending: false, asked: null, wake: null },
		ticketId: run.ticketId,
		...(run.messageOwner ? { messageOwner: run.messageOwner } : {}),
	};
	let boundConversationId: number | undefined;

	try {
		// faux 自测：每票换一份新脚本（步数从 1 起）。
		armFaux?.(poolFauxResponseFactory(() => run.dir));

		// 续跑判定提前到拼 profile 之前：续跑沿用会话里已有的 instructions / 技能索引 /
		// AGENTS.md 快照，不重读磁盘、不重扫技能目录（设计 §五/§六、验收 ⑦）。
		const resumingTicket = run.resumeConversationId !== undefined;

		const profile = buildTaskProfile({
			persona,
			...(args.runtime ? { runtime: args.runtime } : {}),
			...(run.profilePersona ? { profilePersona: run.profilePersona } : {}),
			instruction: run.instruction,
			doneWhen: run.doneWhen,
			...(run.upstream ? { upstream: run.upstream } : {}),
			...(run.writes ? { writes: run.writes } : {}),
			...(run.roots?.length ? { roots: run.roots } : {}),
			taskDir: run.dir,
			workDir: run.workDir,
			// 2026-12-08 P2-A：正文由首条输入承载后，任务段不再重复整段任务书。
			hasMessageBody: Boolean(run.messageBody?.trim()),
			replyEnabled: agentMessageEnabled(),
			// 项目约定（AGENTS.md）快照：开关关着 / 无项目 / 无文件 / 空文件都回空，不出段。
			// 续跑不再读文件（沿用会话里已有的 instructions 快照）。
			agentsMd: resumingTicket ? "" : readProjectAgentsSnapshot(run.roots ?? [], run.workDir, process.env),
		});

		// 技能索引（2026-12-22 扩容 §四）：票开工冻结 names + 索引摘要；摘要进系统提示，
		// 全文按需调 `skill` 取。续跑沿用 session.json 里的旧快照，不重读目录 / 开关；
		// WORKER_SKILLS / 总闸关着时既不读目录，也不往提示词里加索引。
		const skillsEnabled = workerSkillsEnabled(process.env);
		const storedSnapshot = resumingTicket ? readStoredSkillSnapshot(sessionDir) : null;
		const emptySkillSnapshot: WorkerSkillSnapshot = { names: [], indexText: "" };
		const skillSnapshot: WorkerSkillSnapshot = skillsEnabled
			? (storedSnapshot ?? (resumingTicket ? emptySkillSnapshot : prepareWorkerSkillSnapshot(process.env)))
			: (storedSnapshot ?? emptySkillSnapshot);
		if (skillsEnabled && skillSnapshot.indexText.trim()) {
			profile.systemPrompt = `${profile.systemPrompt.trim()}\n\n## 可用技能\n\n${skillSnapshot.indexText.trim()}`;
		}

		// 工具面（2026-11-22；2026-12-11 AgentProfile 一期；2026-12-22 扩容）：
		// 全局勾选仍是上限；`run.profileTools` 是模板给的子集，只减不加。
		// 协议三件恒开（发消息开关关闭时由 profile.tools 剔除 escalate/reply）；
		// 扩展工具（探索 / 技能 / 搜索）与 MCP 工具只放行本票注册集合里的。
		// 只取工人扩展自己的工具：主 Harness registry 还装着 lifediary 全量工具（含主进程
		// skill / web_search / MCP），它们同名也不能被工人拣进来。
		const globalAllowed = Array.isArray(run.tools) ? run.tools : null;
		const profileTools = Array.isArray(run.profileTools) ? run.profileTools : undefined;
		const allTools = registry
			.snapshot()
			.tools()
			.filter(
				(entry) =>
					entry.extension === undefined ||
					entry.extension.name === WORKER_EXTENSION_NAME ||
					entry.extension.name === "coding-tools",
			)
			.map((entry) => entry.tool);
		const extendedSet = new Set<string>(WORKER_EXTENDED_TOOL_NAMES);
		// 本票技能集为空：`skill` 工具不出现（空集不注册进本票工具面）。
		if (skillSnapshot.names.length === 0) extendedSet.delete("skill");
		const presentExtended = allTools
			.filter((tool) => extendedSet.has(tool.name))
			.map((tool) => tool.name);
		const presentMcp = allTools.filter((tool) => isMcpToolName(tool.name)).map((tool) => tool.name);
		const registrations = allTools.filter((tool) => {
			// 旧七件（含协议三件）的剔除口径仍听 profile.tools（例如发消息关闭时去掉
			// escalate/reply）；扩容新增的扩展与 MCP 走各自的注册集合 / 白名单。
			const allowedByProfile =
				profile.tools.includes(tool.name) || extendedSet.has(tool.name) || isMcpToolName(tool.name);
			if (!allowedByProfile) return false;
			return workerToolAllowed(tool.name, globalAllowed, profileTools, {
				extended: presentExtended,
				mcpTools: presentMcp,
			});
		});

		// 续跑同一个池会话（2026-12-02）：上一轮落过 conversation id 就重新打开；
		// 读不到（老单 / 换了池库）才新建——新建时第一条输入仍是主人的返工说明。
		// 2026-12-12：会话号由工人侧按 session.json 的 store 认领后传入（host/pool 各认各库）；
		// 本函数只拿 run 载荷、不读票目录，不做二次跨库校验。
		//
		// 主 Harness 路径（切片 B 第一步）：调用方已经按 `task-<票号>` 打开会话，这里
		// 不查 `resumeConversationId`、也不新建；在提交前把整套 configure 写全。
		let conversation = givenConversation;
		let resumed = conversation !== undefined;
		// 续跑沿用建单快照（2026-12-22 设计 §六）：旧票续跑不重写 instructions / tools，
		// 避免突然多出扩容工具或新系统提示；模型 / 推理档 / cwd / 扩展选择仍按票面写。
		// 判定：带 resumeConversationId 且在库里找回了既有会话；主 Harness 路径的
		// `givenConversation` 同时覆盖新票与续跑，不能单凭它判续跑。
		let isResume = run.resumeConversationId !== undefined && conversation !== undefined;
		if (conversation) {
			const effectiveModel = configure?.model ?? model;
			const effectiveCwd = configure?.cwd ?? args.agentCwd;
			await conversation.configure(
				{
					// 续跑不重写 extensions（与 instructions / tools 同口径）；模型 / 推理档 / cwd 仍按票面写。
					...(configure?.extensions && !isResume ? { extensions: configure.extensions } : {}),
					...(effectiveModel ? { model: effectiveModel } : {}),
					// 主 Harness 的执行会话要显式写票面档位（含 off / 清空），不吃主聊天默认档。
					...(configure?.thinkingLevel !== undefined
						? { thinkingLevel: configure.thinkingLevel }
						: run.reasoning
							? { thinkingLevel: run.reasoning }
							: {}),
					...(effectiveCwd ? { cwd: effectiveCwd } : {}),
					...(isResume
						? {}
						: {
								instructions: configure?.instructions ?? profile.systemPrompt,
								tools: configure?.tools ? [...configure.tools] : registrations,
							}),
				},
				ctx,
			);
			console.log(
				`${logPrefix} ticket=${run.ticketId} ${externalId ?? `conversation=${conversation.id}`} 已 configure`,
			);
		} else {
			conversation = run.resumeConversationId
				? await harness.conversation(run.resumeConversationId as ConversationId, ctx)
				: undefined;
			resumed = conversation !== undefined;
			isResume = run.resumeConversationId !== undefined && conversation !== undefined;
			if (conversation && run.reasoning) {
				// 续跑沿用建单快照（2026-12-12）：老会话可能建立在本功能之前（thinkingLevel=off），
				// 这里把快照里的档位显式写回同一会话；没有快照的老单一个字节都不动。
				await conversation.configure({ thinkingLevel: run.reasoning }, ctx);
			}
			if (!conversation) {
				conversation = await harness.createConversation(
					{
						ownership: { kind: "ownerless" },
						agent: {
						model,
						tools: registrations,
						instructions: profile.systemPrompt,
						// 思考档只在有快照时落；不传 = 内核缺省 off（旧行为）。
						...(run.reasoning ? { thinkingLevel: run.reasoning } : {}),
						...(args.agentCwd ? { cwd: args.agentCwd } : {}),
					},
					},
					ctx,
				);
			}
		}

		// 会话一建立就交给调用方：工具边界 / 上报出口都要能按会话号找到这一票。
		boundConversationId = conversation.id;
		// 技能快照绑到会话号：本票 skill 工具只认冻结的 names；续跑已从快照恢复。
		bindWorkerSkillSnapshot(conversation.id, skillSnapshot);
		{
			const selfConversation = conversation;
			state.appendSelfMessage = async (agent: AgentMessage): Promise<void> => {
				const shape = agentMessageEntryOf(agent, "out");
				await selfConversation.submit(
					{
						type: "write",
						entry: { kind: shape.kind, data: shape.data as never },
					},
					ctx,
				);
			};
		}
		args.bind(conversation.id, state);

		// 落盘给下一轮续跑用：会话号 + 槽位。写失败不挡这一票。
		try {
			writeFileSync(
				path.join(sessionDir, "session.json"),
				JSON.stringify({
					conversationId: conversation.id,
					...(sessionExtra ?? {}),
					// 会话在哪个库（2026-12-12 切片 B 铺路）：放在 extra 之后，声明值不会被覆盖；
					// 旧票缺省时读取方按 runtime 推断。
					store,
					// 技能快照（2026-12-22 扩容 §四）：续跑直接读回，不重读目录 / 开关。
					workerSkills: skillSnapshot,
					updatedAt: new Date().toISOString(),
					...(resumed && run.resumeConversationId ? { resumedFrom: run.resumeConversationId } : {}),
				}),
			);
		} catch {
			// 展示层续跑元数据：写不进去最多退化成新会话
		}

		const submitAndWait = async (content: string, whenBusy?: "steer" | "followUp"): Promise<void> => {
			// 每轮工具额度独立（2026-12-10）：宿主 AGENT_MAX_TURNS 的口径是"每轮"，
			// 续行轮 / 答复后的新一轮都不该继承上一轮已用次数。
			if (boundConversationId !== undefined) resetPoolTurnCalls(registry, boundConversationId);
			const submission = await conversation.submit(
				whenBusy === undefined
					? { type: "input", content }
					: { type: "input", content, whenBusy },
				ctx,
			);
			await submission.wait(ctx);
		};

		const first = submitAndWait(firstInputOf(run));

		// 插话走队列 → runTicket 的 onSay → 同一会话（steer 打断当前输出 / followUp 排后面）。
		// 上报等待中的第一条消息即答复：解除等待，主循环接着判断要不要续轮。
		handle.onSay((text, mode) => {
			if (state.escalation.pending) {
				state.escalation.pending = false;
				state.escalation.wake?.();
				state.escalation.wake = null;
			}
			void conversation
				.submit({ type: "input", content: text, whenBusy: mode }, ctx)
				.catch((error: unknown) => {
					console.error(
						`${logPrefix} 插话没有进会话: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
		});

		handle.signal.addEventListener(
			"abort",
			() => {
				state.escalation.wake?.();
				state.escalation.wake = null;
				void conversation.abort(ctx).catch(() => undefined);
			},
			{ once: true },
		);

		await first;

		// 2026-12-10 收敛：提问 = 发消息 + 结束本轮。工具已用 `control.terminate` 收掉这一轮；
		// 这里补一份 blocked REPORT（status=needs_you、槽位释放），既不接续轮、也不等答复。
		// 答复由宿主投回后在同一会话新起一轮（见 escalation.ts 的 forward→resume 兜底）。
		if (state.escalation.asked) {
			writeQuestionEndedReport(run.dir, state.escalation.asked);
			console.log(`${logPrefix} ticket=${run.ticketId} 已发出问题，本轮结束（答复后从任务会话续跑）`);
		}

		// ── 续行主循环（与 worker-main 同口径，2026-11-22 P6）─────────
		// 上报等待中：不接续轮；答复（say）或 abort 唤醒后再判断。
		// 2026-11-23 M4：等待有上限（默认 10 分钟）。超时把 REPORT 改 blocked 后正常退场，
		// 槽位让给下一票；人回来在任务线程回话走宿主既有 resume 链路续跑。
		// 2026-12-10：默认走「提问结束本轮」，这一整段只在 WORKER_QUESTION_ENDS_TURN=false 时生效。
		const maxBudget = workerTurnBudget(process.env);
		const escalationWaitMs = poolEscalationWaitMs(process.env);
		let usedBudget = 0;
		let noProgressStreak = 0;
		while (state.escalation.asked === null) {
			if (handle.signal.aborted) break;
			if (state.escalation.pending) {
				console.log(`${logPrefix} ticket=${run.ticketId} 上报等待答复中`);
				const timedOut = await new Promise<boolean>((resolve) => {
					let settled = false;
					let timer: NodeJS.Timeout | null = null;
					const finish = (value: boolean): void => {
						if (settled) return;
						settled = true;
						if (timer !== null) clearTimeout(timer);
						resolve(value);
					};
					state.escalation.wake = () => finish(false);
					if (escalationWaitMs > 0) {
						timer = setTimeout(() => finish(true), escalationWaitMs);
						timer.unref?.();
					}
					if (handle.signal.aborted) finish(false);
				});
				if (timedOut) {
					state.escalation.pending = false;
					ensureBlockedReport(
						run.dir,
						`等待答复超过 ${Math.round(escalationWaitMs / 60_000)} 分钟，已释放池槽位；回答后从任务线程续跑。`,
					);
					console.log(`${logPrefix} ticket=${run.ticketId} 上报等待超时，已释放槽位`);
					break;
				}
				continue;
			}
			const report = readReportJson(run.dir);
			const decision = planNextRound({
				reportStatus: report.status,
				usedBudget,
				maxBudget,
				noProgressStreak,
			});
			if (decision.kind === "stop") {
				if (decision.reason === "fuse") {
					markReportBlocked(
						run.dir,
						`续行保险丝触发：连续 ${NO_PROGRESS_FUSE} 个续行轮没有一次工具调用，停止续行（需要人接管）。`,
					);
					console.log(`${logPrefix} ticket=${run.ticketId} 续行保险丝触发，REPORT 已改 blocked`);
				} else if (decision.reason === "budget") {
					console.log(`${logPrefix} ticket=${run.ticketId} 续行预算用尽（${usedBudget}/${maxBudget}）`);
				}
				break;
			}
			usedBudget += 1;
			const before = (await conversation.context(ctx)).messages.length;
			await submitAndWait(buildContinueInput(usedBudget, report.summary), "followUp");
			const messages = (await conversation.context(ctx)).messages;
			noProgressStreak = nextNoProgressStreak(
				noProgressStreak,
				countToolCallsSince(messages, before),
			);
			console.log(
				`${logPrefix} ticket=${run.ticketId} 续行轮 ${usedBudget}/${maxBudget} 无进展连击=${noProgressStreak}`,
			);
			// 续行轮里也可能提问：同样是「结束本轮」，补 blocked REPORT 后直接退场。
			if (state.escalation.asked) {
				writeQuestionEndedReport(run.dir, state.escalation.asked);
				console.log(`${logPrefix} ticket=${run.ticketId} 已发出问题，本轮结束（答复后从任务会话续跑）`);
				break;
			}
		}

		// 读 REPORT 发给宿主；正文只进事件与宿主日志，这里只记字数。
		const reportPath = path.join(run.dir, "REPORT.md");
		const raw = await readFileOrNull(reportPath);
		if (raw !== null) handle.emit({ type: "report", raw });
		console.log(
			`${logPrefix} ticket=${run.ticketId} settled report=${raw === null ? "missing" : `${raw.length}字`}`,
		);
		return { ok: true };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`${logPrefix} ticket=${run.ticketId} failed: ${message.slice(0, 200)}`);
		return { ok: false, reason: message.slice(0, 200) };
	} finally {
		if (boundConversationId !== undefined) args.unbind(boundConversationId);
	}
}

async function readFileOrNull(file: string): Promise<string | null> {
	try {
		return await readFile(file, "utf8");
	} catch {
		return null;
	}
}

/**
 * 读 REPORT.md 的第一个 ```json 块，取 status / summary。
 * 读不到 / 没有 json 块 → `{status:null, summary:null}`（续行判定把 null 当"还想干"，
 * 与 worker-continue 的 `planNextRound` 同口径）。
 */
function readReportJson(taskDir: string): { status: string | null; summary: string | null } {
	try {
		const raw = readFileSync(path.join(taskDir, "REPORT.md"), "utf8");
		const match = /```json\s*([\s\S]*?)```/i.exec(raw);
		if (!match?.[1]) return { status: null, summary: null };
		const data = JSON.parse(match[1]) as { status?: unknown; summary?: unknown };
		return {
			status: typeof data.status === "string" ? (data.status === "done" ? "ready" : data.status) : null,
			summary: typeof data.summary === "string" ? data.summary : null,
		};
	} catch {
		return { status: null, summary: null };
	}
}

/**
 * 「提问结束本轮」的 REPORT 兜底（2026-12-10 收敛）。
 *
 * 提问的语义事实已经是会话里的 `agent.message`（question）；这里只补执行层需要的结论：
 * - 没写 / 解析不出 → 写最小 blocked（不带 attention——问题已有自己的消息，不再挂第二张卡）；
 * - waiting / progress → 改成 blocked（都不是终局结论，本轮确实在等答复）；
 * - ready / failed / dropped / blocked → 保留（worker 已给出终局结论，不覆盖）。
 */
function writeQuestionEndedReport(
	taskDir: string,
	asked: { question: string; context?: string },
): void {
	const existing = readReportJson(taskDir);
	if (existing.status === null) {
		const json = JSON.stringify(
			{ status: "blocked", summary: "已发出问题，等答复", artifacts: [] },
			null,
			2,
		);
		const body = [
			"## 结论",
			"",
			"已发出问题，本轮结束，等答复后继续。",
			"",
			`问题：${asked.question}`,
			"",
			"```json",
			json,
			"```",
			"",
		].join("\n");
		try {
			writeFileSync(path.join(taskDir, "REPORT.md"), body, "utf8");
		} catch {
			// 写不进去就按缺报告走：宿主会如实报 failed，不静默当成完成。
		}
		return;
	}
	if (existing.status === "waiting" || existing.status === "progress") {
		markReportBlocked(taskDir, "工人已发出问题并结束本轮，等答复。");
	}
}

/**
 * 上报等待超时：把结论改成 blocked 后正常退场（2026-11-23 M4）。
 *
 * 有合法 REPORT 就沿用 `markReportBlocked` 保留 worker 写的 summary/artifacts；
 * 没有 REPORT（worker 上报后还没写交付物）就补一份最小 blocked 报告——
 * 不能让调度层把"等待超时"误判成 report_missing 失败。
 */
function ensureBlockedReport(taskDir: string, note: string): void {
	const existing = readReportJson(taskDir);
	if (existing.status !== null) {
		markReportBlocked(taskDir, note);
		return;
	}
	const json = JSON.stringify(
		{
			status: "blocked",
			summary: note,
			artifacts: [],
			attention: {
				kind: "need_input",
				question: "任务在等你的答复；回答后从任务线程继续。",
			},
		},
		null,
		2,
	);
	try {
		writeFileSync(path.join(taskDir, "REPORT.md"), `## 结论\n\n${note}\n\n\`\`\`json\n${json}\n\`\`\`\n`, "utf8");
	} catch {
		// 写不进去就按原 REPORT 结论走；不能因为兜底报告让池进程崩掉。
	}
}
