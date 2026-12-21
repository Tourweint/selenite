/**
 * Agent 消息行的纯函数层（2026-12-08 双向消息 P1）。
 *
 * 只做「一条 AgentMessage → 行上那几段字」的判断，不碰 DOM：
 * 动作词、发送者 / 接收者、正文首行、旧前缀剥离、SSE 帧转 transcript 形状。
 * 渲染在 agent-message.js；单测直接 import 本文件（Node 里没有 document）。
 */

/**
 * 信封方向（相对当前会话）：新消息按 transcript 的 `role` 判（入站 user → in，
 * 出站 assistant → out），任务会话与总管 / 执事会话同一口径；legacy 旧前缀适配
 * 仍按信封 `to.kind` 判（发给工人的 = 发出，其余 = 收到）。
 */
export function directionOfAgentMessage(agent, role) {
	if (agent?.legacy === true) return agent?.to?.kind === "worker" ? "out" : "in";
	if (role === "user") return "in";
	if (role === "assistant") return "out";
	return agent?.to?.kind === "worker" ? "out" : "in";
}

/** 消息意图 → 行上的动作词（2026-12-08 用户拍板的一行式）。 */
const ACTION_WORDS = {
	request: "派活",
	reply: "回话",
	answer: "回话",
	question: "提问",
	progress: "进度",
	report: "汇报",
	notice: "通知",
};

/** 未知 / 缺省 kind 不猜语义，只说「消息」。 */
export function actionWordOf(kind) {
	return ACTION_WORDS[String(kind || "").trim()] || "消息";
}

/**
 * 一方在行上的称呼。
 *
 * 总管 / 执事 / 主人优先用信封里的 name；工人统一带「工人」前缀，
 * name 已经是「工人…」时不重复拼（P1 服务端可能把工人 name 写成任务标题）。
 */
export function partyLabel(party) {
	const name = String(party?.name || "").trim();
	switch (party?.kind) {
		case "human":
			return name || "主人";
		case "chief":
			return name || "总管";
		case "worker":
			if (!name) return "工人";
			return name.startsWith("工人") ? name : `工人·${name}`;
		case "partner":
			return name || "执事";
		case "system":
			return name || "系统";
		default:
			return name || "未知";
	}
}

/** `发送者 → 接收者` 两段文字。 */
export function routeLabelOf(agent) {
	return {
		from: partyLabel(agent?.from),
		to: partyLabel(agent?.to),
	};
}

/** 线程头写谁：工人那一侧的名字（去掉「工人·」前缀），拿不到就落到 ticketId。 */
export function threadHeadOf(agent) {
	const threadId = String(agent?.threadId || "").trim();
	const worker = agent?.from?.kind === "worker" ? agent.from : agent?.to?.kind === "worker" ? agent.to : null;
	const name = String(worker?.name || "").trim();
	const stripped = name.replace(/^工人[·・]\s*/u, "").trim();
	return {
		threadId,
		workerLabel: stripped && stripped !== "工人" ? stripped : threadId,
	};
}

/**
 * 旧条目的一次性只读适配可能把前缀留在正文里（服务端 P0 已尽量剥掉）。
 * 界面已经用动作词表达了「汇报 / 派活」，正文里再出现一遍前缀就是重复。
 * 只认方案 §5 登记过的三种前缀，别的方括号不动。
 */
const LEGACY_PREFIXES = [
	/^【任务\s+[^】]*】\s*/u,
	/^【汇报】\s*/u,
	/^【留言】[^：:\n]{0,40}[：:]\s*/u,
];

export function stripLegacyPrefix(text) {
	let body = String(text ?? "").trimStart();
	for (const prefix of LEGACY_PREFIXES) body = body.replace(prefix, "");
	return body;
}

/** 行上真正该显示的正文：legacy 条目剥掉旧前缀，新条目原样；信封正文优先于旧 payload。 */
export function bodyTextOf(agent, fallback) {
	const source = agent?.body ?? fallback ?? "";
	return agent?.legacy === true ? stripLegacyPrefix(source) : String(source);
}

/** 正文首行：跳过空行取第一段有内容的行；预览靠 CSS clamp 到一行。 */
export function firstLineOf(text) {
	for (const line of String(text ?? "").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed) return trimmed;
	}
	return "";
}

/**
 * 收起态的一行字（2026-12-08 用户拍板）：不露正文预览，只说「发来了一条消息」。
 * 方向相对当前会话：收到 = 发来，发出 = 发出去。动作词 / 正文都在展开后看。
 */
export function collapsedLabelOf(direction) {
	return direction === "out" ? "发出去一条消息" : "发来了一条消息";
}

/**
 * 收起态一行里的文字段（按 DOM 顺序；图标由渲染层补）。
 *
 * 发出（2026-12-11 用户口径）：不写发送者（发送者就是当前会话自己），
 * 只留「发出去一条消息」+「→ 收件人」；`to` 缺失时不画目标段，
 * `to.name` 为空串由 partyLabel 兜底，文字不会空。
 * 收到：发送者本身是信息，保持「<发送者> 发来了一条消息」。
 */
export function rowPartsOf(direction, from, to) {
	if (direction === "out") {
		const parts = [{ className: "agent-generic", text: collapsedLabelOf("out") }];
		if (to) parts.push({ className: "agent-route", text: `→ ${partyLabel(to)}` });
		return parts;
	}
	return [
		{ className: "agent-sender", text: partyLabel(from) },
		{ className: "agent-generic", text: collapsedLabelOf("in") },
	];
}

/**
 * SSE `agent_message` 帧 → 回读层同形的 transcript 消息（chat-open 现场渲染用）。
 *
 * 方向相对当前会话：收到是 user（左），发出是 assistant（右）。
 * 时间取消息自己的 createdAt；解析不出来给 0（行上不显示时间，不编一个）。
 */
export function agentEventToTranscript(message, direction, synthesized = false) {
	const at = Date.parse(String(message?.createdAt || ""));
	return {
		role: direction === "in" ? "user" : "assistant",
		text: String(message?.body ?? ""),
		at: Number.isFinite(at) ? at : 0,
		agent: message,
		// 外部运行时终态合成（2026-12-12）：SSE 帧的 synthesized 与回读层同形，
		// 任务专线渲染器据此显示轻量注记，不用等下一次轮询重建。
		...(synthesized === true ? { synthesized: true } : {}),
	};
}
