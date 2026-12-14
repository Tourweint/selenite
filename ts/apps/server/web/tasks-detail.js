/**
 * 任务会话执行抽屉正文（2026-12-12 P3；2026-12-14 按状态简化）。
 *
 * 三档各自只留必要信息（用户口径「简化它」）：
 * - 终态 done / canceled / aborted：一行结果（状态片 + 完成时间 + 任务 passed/total）、
 *   产物、看工作过程、删除会话；不再铺阶段条 / 目标原文 / 验收项 / 心跳 / 进度条。
 * - failed：失败原因置顶（票面 error + 任务 failureClass / 第几次），「重试」主按钮，
 *   产物与看工作过程保留。
 * - queued / running / waiting / needs_you：最近动作、心跳 / 等文件、极简阶段点（4 个）、
 *   步骤、取消；不再重复目标原文。
 *
 * 只拼字符串，不碰 DOM；点击行为由 execution-ui.js 委托。
 */

import { attr, esc } from "./markdown.js";
import { state } from "./state.js";
import { flagOn } from "./surfaces.js";
import { SUBTASK_STATUS, TASK_STATUS, relativeTime, stalenessHint } from "./tasks-model.js";

/** 票面 passed/total 优先（终态摘要），老票没有就从任务列表数。 */
function countsOf(data) {
  const ticket = data?.ticket || {};
  const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
  const total = Number.isFinite(Number(ticket.total)) ? Number(ticket.total) : tasks.length;
  const passed = Number.isFinite(Number(ticket.passed))
    ? Number(ticket.passed)
    : tasks.filter((task) => task.status === "passed").length;
  return { total, passed };
}

/** 终态结果：状态片 + 完成/结束时间 + 任务 passed/total（一行，同一基线）。 */
function summarySectionHtml(data) {
  const ticket = data.ticket || {};
  const status = String(ticket.status || "");
  const [label, tone] = TASK_STATUS[status] || ["已结束", "idle"];
  const when = relativeTime(ticket.updated_at);
  const verb = status === "done" ? "完成于" : "结束于";
  const { total, passed } = countsOf(data);
  return `<section class="ex-summary" aria-label="执行结果">
      <span class="tk-chip" data-tone="${tone}">${esc(label)}</span>
      ${when ? `<span class="ex-summary-time">${verb} ${esc(when)}</span>` : ""}
      ${total > 0 ? `<span class="ex-summary-count">任务 <b>${passed}/${total}</b></span>` : ""}
    </section>`;
}

/** 活跃态极简阶段点：最多 4 个，只有当前档和「已过」两档颜色，不做大阶段条。 */
const ACTIVE_STAGES = ["受理", "规划", "执行", "验收"];
const ACTIVE_STAGE_OF_STATUS = {
  received: 0,
  planned: 0,
  planning: 1,
  dispatching: 2,
  idle: 2,
  running: 2,
  reviewing: 3,
  needs_you: 3,
};

function activeStagesHtml(status) {
  const index = ACTIVE_STAGE_OF_STATUS[status];
  if (!Number.isInteger(index)) return "";
  const nodes = ACTIVE_STAGES.map((label, i) => {
    const stateOf = i < index ? "done" : i === index ? "now" : "todo";
    return `<li data-state="${stateOf}">${label}</li>`;
  }).join("");
  return `<ol class="ex-stages" aria-label="执行阶段">${nodes}</ol>`;
}

/** 活跃态：阶段点 + 最近动作 + 心跳 / 等文件；needs_you 的原因补一行。 */
function activeMetaHtml(data) {
  const ticket = data.ticket || {};
  const status = String(ticket.status || "");
  const lastAction = String(ticket.lastAction || data.lastAction || "").trim();
  const waitingOn = String(ticket.waitingOn || data.waitingOn || "").trim();
  const heartbeat = ticket.lastHeartbeat || data.lastHeartbeat || "";
  const error = String(ticket.error || "").trim();
  const parts = [];
  const stages = activeStagesHtml(status);
  if (stages) parts.push(stages);
  if (lastAction) {
    parts.push(
      `<p class="ex-last"><span class="ex-last-k">最近动作</span><span class="ex-last-v" title="${attr(lastAction)}">${esc(lastAction)}</span></p>`,
    );
  }
  const facts = [];
  if (heartbeat) {
    facts.push(`<span>心跳 ${esc(relativeTime(heartbeat))}${esc(stalenessHint(status, heartbeat))}</span>`);
  }
  if (waitingOn) facts.push(`<span>等文件 ${esc(waitingOn)}</span>`);
  if (facts.length) parts.push(`<div class="ex-facts">${facts.join("")}</div>`);
  if (status === "needs_you" && error) {
    parts.push(`<p class="td-note" data-tone="ask">${esc(error)}</p>`);
  }
  return parts.length ? `<section class="ex-active">${parts.join("")}</section>` : "";
}

/** 任务（步骤）列表：一行一个执行子任务 + 状态片；没有任务就整节省掉。 */
function taskSectionHtml(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return "";
  const passed = tasks.filter((task) => task.status === "passed").length;
  const rows = tasks
    .map((task) => {
      const [label, tone] = SUBTASK_STATUS[task.status] || [task.status || "未知", "idle"];
      return `<li class="td-task">
          <span class="td-seq">${String(task.seq).padStart(2, "0")}</span>
          <span class="td-task-title">${esc(task.title || task.slug || "")}</span>
          <span class="tk-chip" data-tone="${tone}">${esc(label)}</span>
        </li>`;
    })
    .join("");
  return `<section class="td-section">
      <h3>步骤<span>${passed}/${tasks.length}</span></h3>
      <ul class="td-tasks">${rows}</ul>
    </section>`;
}

/** 产物目录：一行一个相对路径；整行可点复制（键盘可达的是原生 button）。 */
function productsSectionHtml(dirs) {
  const list = [...new Set((Array.isArray(dirs) ? dirs : []).map((dir) => String(dir || "").trim()).filter(Boolean))];
  if (!list.length) return "";
  const rows = list
    .map(
      (dir) =>
        `<li><button class="td-product" type="button" data-exec-copy="${attr(dir)}"
           title="复制路径" aria-label="复制路径 ${attr(dir)}"><code>${esc(dir)}</code></button></li>`,
    )
    .join("");
  return `<section class="td-section td-exec-products">
      <h3>产物<span>${list.length}</span></h3>
      <ul class="td-product-list">${rows}</ul>
    </section>`;
}

/** 失败原因（failed 档置顶）：票面 error + 任务 failureClass / 第几次。 */
function failureSectionHtml(data) {
  const ticket = data.ticket || {};
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const error = String(ticket.error || "").trim();
  const rows = tasks
    .filter((task) => String(task.failureClass || "").trim())
    .map((task) => {
      const seq = Number.isFinite(Number(task.seq)) ? String(task.seq).padStart(2, "0") : "";
      const title = String(task.title || task.slug || task.dir || "").trim();
      const attempt = Number.isFinite(Number(task.attempt)) ? `第 ${task.attempt} 次` : "";
      return `<li class="td-fail">
          <span class="td-seq">${esc(seq)}</span>
          <span class="td-task-title">${esc(title)}</span>
          <span class="td-fail-class">${esc(task.failureClass)}</span>
          ${attempt ? `<span class="td-fail-attempt">${esc(attempt)}</span>` : ""}
        </li>`;
    });
  return `<section class="td-section ex-failures">
      <h3>失败原因${rows.length ? `<span>${rows.length}</span>` : ""}</h3>
      ${error ? `<p class="td-note" data-tone="fail">${esc(error)}</p>` : ""}
      ${rows.length ? `<ul class="td-fail-list">${rows.join("")}</ul>` : ""}
      ${!error && rows.length === 0 ? '<p class="td-note">票面没有记录失败原因，看工作过程或服务端日志。</p>' : ""}
    </section>`;
}

/**
 * 父子会话组容器（2026-12-12 二期 E）：组号来自票面 `groupId` / 顶层 `orchGroupId`。
 * 执行抽屉由 `execution-ui.js` 挂载后调共享组面板，组件只有一份。
 */
function groupSectionHtml(data) {
  const ticket = data.ticket || {};
  const groupId = String(ticket.groupId || data.orchGroupId || "").trim();
  if (!groupId) return "";
  return `<div class="orch-group-host" data-orch-group-host="${attr(groupId)}"></div>`;
}

function actionsEnabled(data) {
  return data.cancelEnabled === true || state.ticketsCancelEnabled;
}

/** 动作按钮：取消 / 重试只在服务端允许操作时出现；删除跟 CHAT_HARD_DELETE 走。 */
function cancelButtonHtml(data, fallbackId) {
  if (!actionsEnabled(data)) return "";
  return `<button class="tk-act" type="button" data-ticket-action="cancel"
      data-ticket="${attr(data.ticket?.id || fallbackId)}">取消</button>`;
}

function retryButtonHtml(data, fallbackId) {
  if (!actionsEnabled(data)) return "";
  return `<button class="btn-primary" type="button" data-ticket-action="retry"
      data-ticket="${attr(data.ticket?.id || fallbackId)}">重试</button>`;
}

function deleteButtonHtml(data, fallbackId) {
  if (!flagOn("CHAT_HARD_DELETE")) return "";
  const ticket = data.ticket || {};
  const title = String(ticket.conversationTitle || ticket.prompt || fallbackId).replace(/\s+/g, " ").trim();
  return `<button class="tk-act is-danger" type="button" data-ticket-action="delete-chat"
      data-ticket="${attr(ticket.id || fallbackId)}" data-ticket-title="${attr(title)}"
      data-ticket-status="${attr(ticket.status || "")}">删除会话</button>`;
}

function workButtonHtml() {
  return '<button class="tk-act" type="button" data-exec-work>看工作过程</button>';
}

function actionsRowHtml(buttons) {
  const html = buttons.filter(Boolean).join("");
  return html ? `<div class="ex-actions">${html}</div>` : "";
}

/**
 * 执行抽屉正文：按 `mode`（execution-view.js 的 executionModeOf）分流。
 * `productDirs` 由调用方从 `execution.productDirs` 或任务目录还原。
 */
function executionDrawerHtml(data, fallbackId, { productDirs = [], mode = "active" } = {}) {
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const group = groupSectionHtml(data);
  if (mode === "terminal") {
    return (
      summarySectionHtml(data) +
      group +
      productsSectionHtml(productDirs) +
      actionsRowHtml([workButtonHtml(), deleteButtonHtml(data, fallbackId)])
    );
  }
  if (mode === "failed") {
    return (
      failureSectionHtml(data) +
      group +
      actionsRowHtml([retryButtonHtml(data, fallbackId), deleteButtonHtml(data, fallbackId)]) +
      productsSectionHtml(productDirs) +
      actionsRowHtml([workButtonHtml()])
    );
  }
  return (
    activeMetaHtml(data) +
    group +
    actionsRowHtml([cancelButtonHtml(data, fallbackId)]) +
    taskSectionHtml(tasks) +
    productsSectionHtml(productDirs)
  );
}

export { executionDrawerHtml, failureSectionHtml, groupSectionHtml, productsSectionHtml, taskSectionHtml };
