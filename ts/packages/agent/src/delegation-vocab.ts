/**
 * 派活词汇层（B7，2026-12-06）。
 *
 * 为什么这层存在：agent 域与 delegation 域**都**需要下面这些符号——agent 要读终态口径、
 * 渲染 worker 人设提示、按 run 身份计数、给执事上下文拼派活纪律；delegation 域自己也要用。
 * 放在任一侧都会造成反向依赖（agent → delegation 或 delegation → agent），所以下沉到
 * 双方都不占的中立模块。这里只放**纯常量 / 纯类型 / 纯函数**：无运行时状态、无 IO、无单例。
 * 有行为或状态的依赖走 `agent-delegation-port.ts`，别往这里加。
 */

import type { AgentMessage, DelegationPhase } from "@lifediary/shared";

// ── 派活事件 / 汇报（原 delegation-delegation-kickoff.ts） ─────────

export type DelegationEvent =
	/** 进度：这张单在哪个阶段、办到第几件、共几件、这件叫什么 */
	| {
			type: "delegate";
			ticketId: string;
			domain: string;
			phase: DelegationPhase;
			done: number;
			total: number;
			current: string;
			message?: string;
			/** 项目名；没有项目的旧链路为空。 */
			project?: string;
			/** 最近一次动作，和 current 同源，但读接口按这个口径展示。 */
			lastAction?: string;
			/** 发事件这一刻的心跳；客户端据此判断「还活着」。 */
			lastHeartbeat?: string;
			/** 等文件租约时被谁卡住。 */
			waitingOn?: string;
			/**
			 * 新消息路径的 messageId（2026-12-08 双向消息 P1，纯增量）。
			 * 只有 `AGENT_MESSAGE_ENABLED` 开、且这条单已发出 `agent.message` 时才有；
			 * 前端据此判断"这是新消息行，不要画旧派活 chip"，旧路径不带。
			 */
			messageId?: string;
			/**
			 * 新消息路径标记（2026-12-08 P2-B，纯增量）。
			 *
			 * `true` = 这一单走 `agent.message` 行，前端不要画旧派活 chip。
			 * 与 `messageId` 的分工：accepted 帧发出时消息还没建、拿不到 id，
			 * 靠这个标记兜住"chip + 消息行"双画；旧路径不带。
			 */
			messagePath?: boolean;
	  }
	/** 需要人：一个问题，不是一句「出错了」 */
	| {
			type: "attention";
			ticketId: string;
			domain: string;
			kind: "need_input" | "need_decision" | "need_action";
			question: string;
	  }
	/** 写类工具要人确认（2026-11-04 批次二）；借本通道传输，与派活无关 */
	| {
			type: "approval";
			callId: string;
			tool: string;
			args: string;
			deadlineAt: string;
			/** 自主轮标记（批次C C2）：例行轮的审批卡，纯增量字段 */
			origin?: "autonomous";
	  }
	/**
	 * agent 中途播报（2026-11-10 批 13 §三，`report_progress`）。
	 *
	 * 只借本通道送到**正在流式的那条会话**（conversationId 就是发射方），
	 * 与派活进度同款：进程内轻事件，没开流就收不到、不落盘。
	 */
	| { type: "notice"; text: string }
	/**
	 * worker 决策上报（2026-11-19 批2：worker→总管→用户上报链）。
	 *
	 * 本机池 worker 跑动中调 `escalate` 上报一个要拍板的事，chancellor 原样透传上来。
	 * 借本通道送到**派活方会话**出上报卡；路由（唤醒总管 / 升级用户 / 限流）在
	 * escalation.ts。与 attention 的分工：那个是 worker 退场后从 REPORT 读出的终态
	 * 问题，这个是跑动中的实时上报，worker 不退场、等插话答复继续跑。
	 */
	| {
			type: "escalation";
			ticketId: string;
			domain: string;
			escalationId: string;
			question: string;
			context: string;
			options?: string[];
			urgency: "low" | "normal" | "high";
			/**
			 * 2026-12-10 收敛：true = worker 发完提问已结束本轮（池 / host 运行时），
			 * 答复要续跑会话而不是插话。缺省 / false = 旧形态（worker 挂起等答复）。
			 */
			endsTurn?: boolean;
	  }
	/**
	 * Agent 消息现场推送（2026-12-08 双向消息 P1）。
	 *
	 * 与 `notice` 同款：借派活通道送到正在流式的会话，不进落盘日志；
	 * 消息本体已由写入缝落进 transcript，这一帧只负责"立刻画出来"。
	 *
	 * `terminal`（2026-12-08 P2-A）只由 settle 的终态汇报带：那份汇报已经在
	 * `reportDelegationResult` 里自己写回 owner 会话并触发唤醒，全局订阅
	 * （`worker-message`）不能再按"工人中途回话"写第二遍。
	 *
	 * `synthesized`（2026-12-12 F 第 3 档）：这条 report 是外部运行时（外部 CLI /
	 * ACP）没有真实 transcript 时由入口层合成的终态；写入端把它放进
	 * `agent.message` 条目的 data，界面可据此注明"合成，不是真实执行会话"。
	 * 纯增量字段，pool / host 的 reply 不带。
	 */
	| {
			type: "agent_message";
			message: AgentMessage;
			direction: "in" | "out";
			terminal?: boolean;
			synthesized?: boolean;
	  };

export interface DelegationReport {
	ticketId: string;
	phase: DelegationPhase;
	/** 写回会话的一行话，已截断到 80 字 */
	text: string;
	/**
	 * 产物目录指针（批 31 痕迹协作补课）：`result.tasks[].dir`，最多 3 个，与
	 * work 履历同口径。**只进唤醒提示词**（delegation-wake.ts 渲染成"落点"行），
	 * 汇报正文与镜像不动；没有任务目录的旧结果缺省无此字段。
	 */
	productDirs?: string[];
	/**
	 * 失败回执的可续接信息（2026-11-13 工具层结果契约化批次二，ZCode 教训 §1.4：
	 * 父模型拿不到 agentId，跑几十步的子代理无法续接）。只在 phase = failed / aborted 时带：
	 * - id：子单号（uuid），GET /api/v1/tickets/:id 可查，父模型可据此查进度 / 续派；
	 * - conversationId：子单任务专线会话的对外 id（`task-<id>`，确定性；未建过时读详情
	 *   自然 404，不拉 harness）——续接这个会话就能看到子代理已跑出的过程；
	 * - partialReport：失败前的最后一行结论（已折行、截到 160 字），交接信息与错误对象分离。
	 * 交接信息（给模型）与错误对象（给系统）分离：UI / 事件流不多字段，旧客户端忽略即可
	 * （回执 JSON 旧字段只增不改，手机端零改动）。
	 */
	resume?: {
		id: string;
		conversationId: string;
		partialReport: string;
	};
	/**
	 * 终止回执（2026-11-23）：失败 / 中止的结构化信息，只进唤醒提示词与任务线程，
	 * 不进汇报正文、不改旧客户端字段。
	 */
	failure?: {
		class: string;
		retryable: boolean;
		canceled?: boolean;
		timedOut?: boolean;
	};
	/**
	 * 这条汇报对应的 Agent 消息 id（2026-12-08 双向消息 P1，纯增量）。
	 * 旧路径 / 外部调用可能没有——`reportDelegationResult` 缺省退回文本写回，
	 * 保证汇报不丢。
	 */
	messageId?: string;
	/** 消息意图：只在 report / progress / question 三种里取；缺省按 report。 */
	messageKind?: "report" | "progress" | "question";
	/** 完整正文（`text` 仍是 80 字摘要）；缺省 = 用 `text`。 */
	body?: string;
	/**
	 * 完整的入站 Agent 消息（2026-12-08 P2-B，纯增量）。
	 *
	 * P1 只带 `messageId / messageKind / body`，`to` 由 `reportAgentMessageOf`
	 * 硬编码成总管——执事派单方的汇报会被投错人。带 `agent` 时写入端与可见总管
	 * 补投都用这一封（同一个 messageId），`to` 以它为准；缺省退回 P1 的组装。
	 */
	agent?: AgentMessage;
	/**
	 * 这份终态汇报已经由工人 `reply(report)` 自己落库（2026-12-11）。
	 *
	 * 结算复用那条消息去唤醒，`reportDelegationResult` 见到本标记直接返回：
	 * 再写一次就是同一事实的第二个消息条目（用户实测：底部出现两条汇报）。
	 */
	alreadyDelivered?: boolean;
	/**
	 * 复用消息的真实投递承诺（2026-12-12）。
	 *
	 * settle 复用工人的 `reply(report)` 时，`alreadyDelivered` 只是"别再写第二条"
	 * 的意图；这条消息实际由 `worker-message` 异步写 owner，可能失败。
	 * `delivery` 是那条写入的 promise：`reportDelegationResult` 必须等它，
	 * 结果为 false 时改走 `sayInConversation` 旧文本路径补写，避免"已交付"只活在记账里。
	 * 旧调用方 / 没有异步写入时缺省 = 视为已交付。
	 */
	delivery?: Promise<boolean>;
}

export interface DelegationMirrorEntry {
	kind: "notice" | "report" | "message";
	text: string;
	/**
	 * 新消息路径（2026-12-08 P1）：专线条目写成 `{kind,data}`（`kind` 如
	 * `agent.message`），`text` 仍作为人读投影 / 旧路径文本。缺省 = 旧行为
	 * （`pi.assistant` 文本条目）。
	 */
	entryKind?: string;
	data?: Record<string, unknown>;
}

// ── 派活纪律提示词（原 delegation-delegation-kickoff.ts） ──────────

export const ATTENTION_REPLY_GUIDANCE = [
	"工人回报「需要你」（need_input / need_decision / need_action）时：",
	"- 答得了就直接答（缺什么信息就补什么，要主人拍板的就明确说是哪一项）。",
	"- 一时答不了，就明确告诉工人：「这一项先跳过，继续其余部分，这项回头再补」——不要让整单停在这一项上，也不要自己猜一个答案糊过去。",
].join("\n");

export const ATTENTION_ONE_QUESTION = [
	"【提问纪律】",
	"- 一次只问一个具体问题，别把三个问题塞进一段话。",
	"- 问题要点名对象与期望：「第 2 条的标题你想要哪种：A / B」，不要问「这样可以吗」。",
	"- 问题若是因为某条消息 / 某个文件引起的，点名那条消息或文件，别让人自己去回忆。",
].join("\n");

// 2026-11-26：完整盘点流程搬进 core 技能 skills/work_review.md（工具描述与执事上下文
// 各只留一行指路，按需 skill() 取）。这里只留指路句，别再回拼原文。
export const WORK_REVIEW_HINT =
	"要做周期盘点（总结这一阵子接单、成败、教训）时，先调 skill({name:\"work_review\"}) 读流程。";

export const WORK_SILENCE_DISCIPLINE = [
	"【干活期间】",
	"- 接单确认只发一次，点名说清要干什么；之后干活期间不说话（不播报「我正在…」）。",
	"- 再开口只有三种情况：有结果了 / 需要人做决定 / 干不完要交代。",
	"- 交付物必须自己带着验收证据：改了哪个文件、跑了什么、看到什么。没有证据的「做完了」不算完成。",
].join("\n");

export const GROUNDING_DISCIPLINE = [
	"【答案接地】",
	"- 汇报里的数值、日期、引文，必须真的能在记忆 / transcript / 文件里查到；查不到就不写。",
	"- 说「你上次说过 X」之前，先用 recall 或 recall_sessions 确认 X 真的存在。",
	"- 查不到就说「我记不清了」，不要编；宁可少说一句，不要补一个像真的细节。",
].join("\n");

// ── 任务单终态口径（原 delegation-receipts.ts） ────────────────────

/**
 * chancellor 任务单终态口径，宿主侧**唯一一份**（2026-11-10 状态机清点收口）。
 *
 * chancellor/src/store.ts 里另有同名私有集合（未导出，跨仓不可 import），升级 chancellor
 * 时以它的五值为准对齐。此前 delegation-api / agent/partner-context / recovery-report 各抄一份、
 * 靠注释互指"同一套"——第 4 份（recovery-report，2026-11-04 批次四）的出现证明注释守不住，
 * 收口成共享常量；partner-context 原注"刻意不导出"（怕为只读展示改两处形状）随之推翻：
 * import 共享 Set 不改任何调用方的形状。取消/重试用的 CANCEL_TERMINAL_STATUSES（delegation-api）
 * 是本集合的真子集、语义不同，刻意不合并。
 */
export const TERMINAL_TICKET_STATUS = new Set([
	"done",
	"needs_you",
	"failed",
	"idle",
	"aborted",
]);

// ── run 身份键（原 run-key.ts） ─────────────────────────────────────

/**
 * run 身份键（2026-11-10 状态机清点收口；此前同一表达式在三个文件各写一份，靠注释互指"同一口径"）。
 *
 * 一次模型请求 = 一个工具回合，三个模块要认"现在是哪一轮"：回合上限计数（agent/lifecycle）、
 * 递话防乒乓（partner-relay）、播报配额（progress-report）。口径 = `run.inputs[0] ?? run.taskId`：
 * run.taskId 每一轮都变（每轮是一个新的 generation 任务），拿它计数永远归零、上限形同虚设——
 * 这个坑是实测踩出来的；inputs[0] 才是提交时定下的 run 身份。"none" 兜底给快照还没落 run 的时刻。
 *
 * 参数用结构类型，不引 durable 的 LiveDoc——三个使用方原本也都是这么写的。
 */
export function runIdentityKey(
	conversationId: number,
	live: { run?: { inputs?: readonly unknown[]; taskId?: unknown } } | null | undefined,
): string {
	return `${conversationId}:${String(live?.run?.inputs?.[0] ?? live?.run?.taskId ?? "none")}`;
}

// ── Worker 人设默认正文（原 worker-persona.ts） ────────────────────

/** 默认正文（共享层）：只有身份与作风，工具提示不在这里。 */
const WORKER_PERSONA_DEFAULT_TEXT = [
	"你是一个普通任务助手，负责把交到你手上的具体事情办完。",
	"交代的事一定办到底：不推、不挑、不抱怨；办不成要说清卡在哪一步、缺什么。",
	"说话直接、克制、就事论事，给结论也给依据；不冒充总管，也不代表任何执事。",
	"涉及真实文件、真实数据、真实日程或当前时间的事，必须先用工具去看，不许凭印象回答或编造；看不到就说明缺什么。",
	"做不到、做不完或做偏了就如实说，不硬凑结果，更不谎报完成。",
	"没有预设的私人档案，也不主动建立执事身份。",
].join("");

/** 会话工具提示（仅 chatKind=worker 注入；派活工人没有这三件工具，不进 TASK.md）。 */
export const WORKER_PERSONA_CHAT_TOOLS =
	"需要长期记住的事用 remember；想不起对方说过什么用 recall；要定时提醒用 set_reminder。";

/**
 * 两档本机运行时（2026-12-05 双运行时方案 §三）：池与宿主内各存一份配置。
 * 池保持 `.data/worker-persona.md` / `WORKER_PERSONA_PATH` 逐字节不变；
 * host 走 `.data/worker-persona-host.md` / `WORKER_PERSONA_HOST_PATH`，
 * 缺文件 / 空 / 读失败回内置默认，**不读池文件**。
 */
export type WorkerConfigRuntime = "pool" | "host";

export function workerPersonaDefault(): string {
	return WORKER_PERSONA_DEFAULT_TEXT;
}
