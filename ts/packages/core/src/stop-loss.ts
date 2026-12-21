/**
 * 阶段 4.4：统一止损口径与文案（2026-12-20）。
 *
 * 只放纯逻辑：触发枚举 / 固定模板 / 清洗 / 进程内去重。不碰 IO、不 import apps。
 * 所有可见停止文案只含枚举、数字与固定文案；唯一可变文本是 `goal_blocked`
 * 清洗后的说明（压单行、trim、≤200 字），**不含 stdout/stderr / 工具输出 / 错误原文 /
 * 对话 / 提示词 / 密钥**（日志与事件另守同一条红线：`goal_blocked` 说明不进审计事件）。
 */

/** 止损来源（固定枚举，供审计 / 文案 / 去重）。 */
export type StopCause =
	| "ticket_budget"
	| "goal_budget"
	| "goal_no_progress"
	| "goal_blocked"
	| "goal_failed"
	| "check_failed"
	| "worker_failure_streak";

/** 停止动作（票预算沿用编排四态；目标停点只是停下等人）。 */
export type StopAction = "pause" | "degrade" | "escalate" | "await_user";

/** 同类失败三次接管提示（与 turn-gate 的 TAKEOVER_HINT 同一份常量：单源在 core）。 */
export const TAKEOVER_HINT_TEXT =
	"这类问题已经连着 3 次没解决，建议你来接手，或者换个说法重新派一次。";

export interface StopBudgetLike {
	maxTokens: number;
	maxMinutes: number;
	maxToolCalls: number;
}

export interface StopSpentLike {
	tokens: number;
	minutes: number;
	toolCalls: number;
}

export interface StopLineInput {
	cause: StopCause;
	action?: StopAction;
	/** blocked 说明 / 4.2 检查固定摘要（只清洗，不补正文） */
	note?: string;
	reason?: string;
	roundsUsed?: number;
	maxRounds?: number;
	tokensUsed?: number;
	tokenBudget?: number | null;
	streak?: number;
	threshold?: number;
	budget?: StopBudgetLike;
	spent?: StopSpentLike;
	/** 是否追加组效果（缺省 true；`STOP_LOSS=false` 走旧行时传 false） */
	groupEffect?: boolean;
}

/** 清洗唯一可变说明：折成单行、压缩空白、trim、截断到 max 字（超出加 …）。 */
export function sanitizeStopNote(raw: string | undefined | null, max = 200): string {
	const collapsed = String(raw ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (!collapsed) return "";
	const chars = [...collapsed];
	if (chars.length <= max) return collapsed;
	if (max <= 1) return "…".slice(0, Math.max(0, max));
	return `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * 票预算超限行（沿用旧前缀与字段）。`groupEffect` = true 时追加组效果：
 * pause → 本组已暂停后续派单；degrade → 父汇总已跳过；escalate → 等待主人决定是否继续。
 */
export function ticketBudgetLine(
	action: "pause" | "degrade" | "escalate",
	budget: StopBudgetLike,
	spent: StopSpentLike,
	groupEffect = true,
): string {
	const base =
		`【预算】超限（${action}）：tokens=${spent.tokens}/${budget.maxTokens}，` +
		`minutes=${spent.minutes}/${budget.maxMinutes}，toolCalls=${spent.toolCalls}/${budget.maxToolCalls}`;
	if (!groupEffect) return base;
	const effect =
		action === "pause"
			? "；本组已暂停后续派单"
			: action === "degrade"
				? "；父汇总已跳过"
				: "；等待主人决定是否继续";
	return `${base}${effect}`;
}

/** 统一停止文案。固定模板 + 枚举/数字；只有 goal_blocked 的说明是用户可读文本（已清洗）。 */
export function buildStopLine(input: StopLineInput): string {
	const rounds = `${input.roundsUsed ?? 0}/${input.maxRounds ?? 0}`;
	switch (input.cause) {
		case "goal_blocked": {
			const note = sanitizeStopNote(input.note);
			const head = note
				? `【止损】目标暂停：需要你介入 —— ${note}`
				: "【止损】目标暂停：需要你介入。";
			return `${head}\n恢复提示：处理完后 resume 或 start 继续；不会自动重试或替你提问。`;
		}
		case "goal_budget": {
			const reason = input.reason === "tokens" || input.reason === "rounds" ? input.reason : "budget";
			const budget =
				input.tokenBudget === null || input.tokenBudget === undefined
					? "无"
					: String(input.tokenBudget);
			return (
				`【止损】目标暂停：预算耗尽（${reason}）—— rounds=${rounds}，` +
				`tokens=${input.tokensUsed ?? 0}/${budget}\n` +
				"恢复提示：上调 maxRounds / tokenBudget 后 resume；不会自动恢复或花钱。"
			);
		}
		case "goal_no_progress":
			return (
				`【止损】目标暂停：连续 ${input.streak ?? 0} 次零工具调用（no_progress）—— rounds=${rounds}\n` +
				"恢复提示：resume 或 start 重新推进；不会自动重试。"
			);
		case "goal_failed":
			return (
				`【止损】目标暂停：连续失败 ${input.streak ?? 0}/${input.threshold ?? 3} 次 —— rounds=${rounds}\n` +
				"恢复提示：处理后 resume 或 start；不会自动恢复。"
			);
		case "check_failed": {
			const detail = sanitizeStopNote(input.note || "检查未通过", 600);
			return `【止损】${detail}\n恢复提示：查看证据后 resume 或调整检查；不会自动恢复。`;
		}
		case "ticket_budget": {
			const action = input.action;
			if (
				(input.action === "pause" || input.action === "degrade" || input.action === "escalate") &&
				input.budget &&
				input.spent
			) {
				return ticketBudgetLine(
					action as "pause" | "degrade" | "escalate",
					input.budget,
					input.spent,
					input.groupEffect ?? true,
				);
			}
			return "【预算】超限：等待主人决定是否继续";
		}
		case "worker_failure_streak":
			return TAKEOVER_HINT_TEXT;
	}
}

/**
 * 进程内上报去重（与状态迁移双保险：状态层是主去重，Set 防同进程重入）。
 * key 形如 `ticket-group:<groupKey>:budget:<action>` / `ticket:<ticketId>:escalate` /
 * `partner:<partnerId>:stop:<updatedAt token>`。重启清零，靠状态（非 active / 已标记）
 * 保证不重发。
 */
export class StopDeduper {
	private readonly seen = new Set<string>();

	/** 第一次见到该 key → true；同 key 再来 → false。 */
	shouldReport(key: string): boolean {
		const trimmed = key.trim();
		if (!trimmed || this.seen.has(trimmed)) return false;
		this.seen.add(trimmed);
		return true;
	}

	reset(): void {
		this.seen.clear();
	}
}

/** 进程内单例（运行时用；单测可 reset）。 */
export const stopLossDeduper = new StopDeduper();
