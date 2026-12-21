/**
 * 任务账单前端纯函数（2026-12-20）
 *
 * 契约：GET /api/v1/tickets/:id/bill → { ok, ticketId, bill }；
 * 列表行可选 ticket.bill（短摘要）。
 * 原则：null = 未采集/未记录，绝不能显示成 0；未知态与 0 分开。
 */
import { esc } from "./markdown.js";

function formatCompactNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  if (n < 1000) return String(Math.floor(n));
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  if (n < 1_000_000_000) {
    const m = n / 1_000_000;
    return `${m >= 100 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
}

/** token 总数 / 分项：null/undefined = 未采集（不能显示 0）；0 照常显示 0。 */
function formatTokens(value) {
  if (value === null || value === undefined) return "未采集";
  if (typeof value !== "number" || !Number.isFinite(value)) return "未采集";
  return formatCompactNumber(value);
}

/** 毫秒 → 人话时长；null/undefined = 未记录；0 显示 0 秒。 */
function formatDurationMs(value) {
  if (value === null || value === undefined) return "未记录";
  if (typeof value !== "number" || !Number.isFinite(value)) return "未记录";
  const ms = Math.max(0, Math.floor(value));
  if (ms < 1000) return ms === 0 ? "0 秒" : `${ms} 毫秒`;
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds ? `${totalMinutes} 分 ${seconds} 秒` : `${totalMinutes} 分钟`;
  }
  const hours = Math.floor(totalMinutes / 60);
  if (hours < 24) {
    const minutes = totalMinutes % 60;
    return minutes ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

function formatCalls(calls) {
  if (calls === null || calls === undefined) return "未记录";
  if (typeof calls !== "number" || !Number.isFinite(calls)) return "未记录";
  return `${Math.max(0, Math.floor(calls))} 次`;
}

const FAILURE_CLASS_LABEL = {
  usage_limit: "模型额度用尽",
  rate_limit: "限流",
  transient: "网络/传输抖动",
  timeout: "超时",
  permission: "权限/登录被拒",
  unauthorized_write: "越权写入",
  merge_conflict: "合并冲突",
  report_missing: "缺 REPORT",
  crashed: "执行器崩溃",
  aborted: "已中止",
  unknown: "未知失败",
};

function failureTextOf(failure) {
  if (!failure) return "";
  const label = FAILURE_CLASS_LABEL[failure.failureClass] || failure.failureClass || "失败";
  const task = failure.taskSlug ? `任务 ${failure.taskSlug}` : failure.taskSeq ? `任务 ${failure.taskSeq}` : "";
  const attempt = failure.attempt ? `第 ${failure.attempt} 次` : "";
  return [label, task, attempt].filter(Boolean).join(" · ");
}

/** 「卡在哪」的主一句 + 副一句（结构化投影 → 人话）。 */
function stuckSummaryOf(stuck) {
  const s = stuck || {};
  const status = String(s.status || "");
  let main = "状态未知";
  switch (s.waitingFor) {
    case "worker":
      main = "执行器在跑";
      break;
    case "user":
      main = "等你回复";
      break;
    case "dependencies":
      main = "等依赖任务";
      break;
    case "queue":
      main = "排队中";
      break;
    case "budget":
      main = "预算已用尽";
      break;
    case "file_lease":
      main = s.waitingOn ? `等文件 ${s.waitingOn}` : "等文件租约";
      break;
    case "next_step":
      main = "等下一步触发";
      break;
    case "none":
      main =
        status === "done"
          ? "已完成"
          : status === "canceled"
            ? "已作废"
            : status === "failed"
              ? "失败"
              : status === "aborted"
                ? "已中止"
                : "已停止";
      break;
    default:
      main = status ? `状态 ${status}` : "状态未知";
  }
  const details = [];
  const fail = failureTextOf(s.failure);
  if (fail) details.push(`失败点：${fail}`);
  if (s.waitingOn && s.waitingFor !== "file_lease") details.push(`等文件 ${s.waitingOn}`);
  if (s.blockedReason && s.waitingFor !== s.blockedReason) details.push(`阻塞 ${s.blockedReason}`);
  if (s.lastAction) details.push(`最近 ${s.lastAction}`);
  if (s.lastHeartbeat) details.push(`心跳 ${s.lastHeartbeat}`);
  if (!fail && s.error) details.push(s.error);
  return { main, detail: details.join(" · ") };
}

/** 详情页四格账单卡（纯字符串，方便单测）。bill 为空返回空串。 */
function billCardHtml(bill) {
  if (!bill) return "";
  const tokens = bill.tokens || null;
  const elapsed = bill.elapsed || {};
  const tools = bill.tools || {};
  const stuck = stuckSummaryOf(bill.stuck);

  const tokenValue = tokens ? formatTokens(tokens.total) : "未采集";
  const tokenSub = tokens
    ? `输入 ${formatTokens(tokens.input)} · 输出 ${formatTokens(tokens.output)} · 缓存读 ${formatTokens(
        tokens.cacheRead,
      )} / 写 ${formatTokens(tokens.cacheWrite)}`
    : "执行器未回传用量";

  const elapsedValue = formatDurationMs(elapsed.elapsedMs);
  const elapsedParts = [];
  if (elapsed.activeMs !== null && elapsed.activeMs !== undefined) {
    elapsedParts.push(`执行 ${formatDurationMs(elapsed.activeMs)}`);
  }
  if (elapsed.queueMs !== null && elapsed.queueMs !== undefined) {
    elapsedParts.push(`排队 ${formatDurationMs(elapsed.queueMs)}`);
  }
  if (elapsed.attempts > 0) elapsedParts.push(`${elapsed.attempts} 次尝试`);
  const elapsedSub = elapsedParts.length ? elapsedParts.join(" · ") : "没有 attempt 记录";

  const callsValue = formatCalls(tools.calls);
  const toolParts = [];
  if (tools.calls !== null && tools.calls !== undefined) {
    toolParts.push(tools.errors > 0 ? `失败 ${tools.errors} 次` : "含失败 0 次");
  }
  if (tools.source === "backfilled") toolParts.push("工作日志回算");
  else if (tools.source === "unrecorded" || tools.calls === null || tools.calls === undefined) {
    toolParts.push("外部 CLI / 老单未回传");
  }
  const toolSub = toolParts.join(" · ");

  const waitTone =
    bill.stuck?.waitingFor === "user"
      ? "ask"
      : bill.stuck?.waitingFor === "none" && bill.stuck?.status === "failed"
        ? "fail"
        : bill.stuck?.waitingFor === "none"
          ? "done"
          : "run";

  const unknown = (value) =>
    value === null || value === undefined ? ' data-unknown="1"' : "";

  return `<section class="tb-card" aria-label="任务账单">
    <div class="tb-head">
      <h3>任务账单</h3>
      ${bill.partial ? '<span class="tb-partial">部分数据（含估算/未采集）</span>' : ""}
    </div>
    <div class="tb-grid">
      <div class="tb-cell" data-kind="tokens"${unknown(bill.tokens)}>
        <span class="tb-label">模型用量</span>
        <span class="tb-value">${esc(tokenValue)}</span>
        <span class="tb-sub">${esc(tokenSub)}</span>
      </div>
      <div class="tb-cell" data-kind="elapsed"${unknown(elapsed.elapsedMs)}>
        <span class="tb-label">耗时</span>
        <span class="tb-value">${esc(elapsedValue)}</span>
        <span class="tb-sub">${esc(elapsedSub)}</span>
      </div>
      <div class="tb-cell" data-kind="tools"${unknown(tools.calls)}>
        <span class="tb-label">工具调用</span>
        <span class="tb-value">${esc(callsValue)}</span>
        <span class="tb-sub">${esc(toolSub)}</span>
      </div>
      <div class="tb-cell" data-kind="stuck" data-tone="${esc(waitTone)}">
        <span class="tb-label">卡在哪</span>
        <span class="tb-value">${esc(stuck.main)}</span>
        <span class="tb-sub">${esc(stuck.detail || "没有更多信息")}</span>
      </div>
    </div>
  </section>`;
}

/** 任务中心行短摘要（一行）；没有 brief 返回空串。 */
function billBriefLine(bill) {
  if (!bill) return "";
  const parts = [
    `用量 ${formatTokens(bill.tokens)}`,
    `工具 ${formatCalls(bill.calls)}`,
    `耗时 ${formatDurationMs(bill.elapsedMs)}`,
  ];
  return parts.join(" · ");
}

export {
  FAILURE_CLASS_LABEL,
  billBriefLine,
  billCardHtml,
  failureTextOf,
  formatCalls,
  formatDurationMs,
  formatTokens,
  stuckSummaryOf,
};
