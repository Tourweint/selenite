/**
 * 阶段 2.3 验收检查前端纯函数（2026-12-20）。
 *
 * 依赖：GET /api/v1/tickets/:id 的可选 `acceptanceCheck` +
 * state.capabilities.acceptanceInspector（GET /agent/policy 投影，默认关）。
 * 原则：纯文本转义渲染、固定免责声明、不作为验收门槛；开关关 / 非父票 /
 * 子票未全终态不渲染按钮。
 */
import { esc } from "./markdown.js";

const ACCEPTANCE_DISCLAIMER =
	"独立只读检查的意见，不是验收门槛，不改变任务状态与结果";

const TERMINAL_CHILD_STATUSES = new Set(["done", "needs_you", "idle", "failed", "aborted"]);

function acceptanceTriggerLabel(trigger) {
	if (trigger === "auto") return "自动";
	if (trigger === "manual") return "手动";
	return "未知触发";
}

function formatDurationMs(value) {
	const ms = Number(value);
	if (!Number.isFinite(ms) || ms < 0) return "耗时未知";
	const totalSeconds = Math.floor(ms / 1000);
	if (totalSeconds < 60) return totalSeconds <= 0 ? "不到 1 秒" : `${totalSeconds} 秒`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
}

/** meta 行：时间 / 自动·手动 / 工具次数 / 是否截断。 */
function acceptanceMetaLine(check) {
	if (!check || typeof check !== "object") return "";
	const time = String(check.checkedAt || "").trim() || "时间未知";
	const tools = Number.isFinite(Number(check.toolsUsed))
		? `${Math.max(0, Math.floor(Number(check.toolsUsed)))} 次工具调用`
		: "工具次数未知";
	const duration = formatDurationMs(check.durationMs);
	const truncated = check.truncated === true ? "已截断" : "未截断";
	return `${time} · ${acceptanceTriggerLabel(check.trigger)} · ${tools} · ${duration} · ${truncated}`;
}

/** 是否显示「运行验收检查」按钮：能力开 + 有子票 + 子票全部终态（且还没有报告）。 */
function canRunAcceptanceCheck(input) {
	const capability = input?.capability === true;
	const children = Array.isArray(input?.children) ? input.children : [];
	const hasCheck = Boolean(input?.acceptanceCheck && typeof input.acceptanceCheck.report === "string");
	if (!capability || hasCheck || children.length === 0) return false;
	return children.every((child) => TERMINAL_CHILD_STATUSES.has(String(child?.status || "")));
}

function acceptanceRunButtonText(running) {
	return running === true ? "检查中…" : "运行验收检查";
}

/** 失败提示：服务端错误枚举 → 一行人话（不展示原始报告/堆栈）。 */
function acceptanceErrorText(input) {
	const status = Number(input?.status || 0);
	const error = String(input?.error || "");
	const reason = String(input?.reason || "");
	if (status === 409 || error === "check_in_progress") {
		return "已有检查正在进行，稍等再看结果。";
	}
	if (status === 404 && error === "acceptance_inspector_disabled") {
		return "验收检查未开启。";
	}
	if (status === 400 && error === "not_parent_ticket") {
		return "这张任务单没有子任务，不需要验收检查。";
	}
	if (status === 400 && error === "children_not_terminal") {
		return "还有子任务没收尾，收尾后再试。";
	}
	const reasonText = {
		model_unavailable: "模型不可用",
		timeout: "检查超时",
		aborted: "检查被中止",
		empty_output: "检查没有给出内容",
		session_failed: "检查会话失败",
	}[reason];
	if (reasonText) return `检查没完成：${reasonText}，可以再点一次重试。`;
	return "检查没跑成，请稍后再试。";
}

/** 详情页「验收检查（参考）」卡（纯字符串，方便单测）。 */
function acceptanceCardHtml(check, context = {}) {
	const capability = context.capability === true;
	if (!capability) return "";
	const hasReport = Boolean(check && typeof check === "object" && typeof check.report === "string");
	if (hasReport) {
		const report = String(check.report || "");
		const meta = acceptanceMetaLine(check);
		return `<section class="tb-card" aria-label="验收检查（参考）" data-acceptance-check="report">
    <div class="tb-head"><h3>验收检查（参考）</h3></div>
    <p class="td-note" data-acceptance-disclaimer="1">${esc(ACCEPTANCE_DISCLAIMER)}</p>
    <p class="td-note" data-acceptance-meta="1">${esc(meta)}</p>
    <div class="td-note" data-acceptance-report="1" style="white-space:pre-wrap;word-break:break-word">${esc(report)}</div>
  </section>`;
	}
	const runnable = canRunAcceptanceCheck({ ...context, capability, acceptanceCheck: check });
	if (!runnable) return "";
	const ticketId = String(context.ticketId || "");
	return `<section class="tb-card" aria-label="验收检查（参考）" data-acceptance-check="run">
    <div class="tb-head"><h3>验收检查（参考）</h3></div>
    <p class="td-note" data-acceptance-disclaimer="1">${esc(ACCEPTANCE_DISCLAIMER)}</p>
    <div class="td-actions">
      <button class="ghost" type="button" data-run-acceptance-check="${esc(ticketId)}">${esc(acceptanceRunButtonText(false))}</button>
    </div>
    <p class="td-note" data-tone="fail" data-acceptance-error="1" hidden></p>
  </section>`;
}

export {
	ACCEPTANCE_DISCLAIMER,
	acceptanceCardHtml,
	acceptanceErrorText,
	acceptanceMetaLine,
	acceptanceRunButtonText,
	acceptanceTriggerLabel,
	canRunAcceptanceCheck,
	formatDurationMs,
};
