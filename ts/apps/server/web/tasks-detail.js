/**
 * 任务详情页 + 专线回读回话
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { el } from "./dom.js";
import { chevSvg } from "./icons.js";
import { esc } from "./markdown.js";
import { request } from "./net.js";
import { go } from "./route.js";
import { state } from "./state.js";
import { flagOn } from "./surfaces.js";
import { ticketActionButtons } from "./tasks-board.js";
import { hideTasksState } from "./tasks-cards.js";
import { SUBTASK_STATUS, TASK_STATUS, employeeText, relativeTime, stalenessHint, statusError, ticketStagesHtml } from "./tasks-model.js";
import { billCardHtml } from "./task-bill-model.js";
import { acceptanceCardHtml, acceptanceErrorText, acceptanceRunButtonText } from "./task-acceptance-check.js";
import { openSaveTemplateFromOrchestration } from "./tasks-template.js";
import { openRetrospectiveForGroup } from "./retrospectives.js";
import { mountTicketMilestones } from "./milestones.js";

async function showTicketDetail(ticketId) {
  hideTasksState();
  // 详情页压住新视图，回来时由 renderTasksView 重画（旧看板 2026-11-21 已退役）
  el.tasksRedesign.hidden = true;
  el.tasksDetail.hidden = false;
  el.tasksBack.hidden = false;
  el.tasksTitleText.textContent = "任务单";
  el.tasksTitleSub.textContent = ticketId;
  const loading = document.createElement("p");
  loading.className = "td-note";
  loading.textContent = "正在读取任务单…";
  el.tasksDetail.replaceChildren(loading);

  try {
    // 任务账单（2026-12-20）：与详情并行拉；/bill 404（开关关）或失败只是不渲染账单卡，
    // 不能把详情页带成报错页。
    const billPromise = request(`/api/v1/tickets/${encodeURIComponent(ticketId)}/bill`, {
      cache: "no-store",
    })
      .then(async (billResponse) => {
        if (!billResponse.ok) return null;
        const body = await billResponse.json().catch(() => null);
        return body && body.ok === true ? body.bill || null : null;
      })
      .catch(() => null);
    const response = await request(`/api/v1/tickets/${encodeURIComponent(ticketId)}`, {
      cache: "no-store",
    });
    const bill = await billPromise;
    if (!response.ok) throw statusError(response.status);
    const data = await response.json();
    renderTicketDetail(data, ticketId, bill);
  } catch (error) {
    const notFound = error && error.status === 404;
    const wrap = document.createElement("div");
    wrap.className = "td-card";
    const note = document.createElement("p");
    note.className = "td-note";
    note.dataset.tone = "fail";
    note.textContent = notFound
      ? "找不到这张任务单，可能已经被清理了。"
      : "任务单详情没读出来，稍后再试一次。";
    const row = document.createElement("div");
    row.className = "tasks-actions";
    row.style.marginTop = "12px";
    if (!notFound) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "ghost";
      retry.textContent = "重试";
      retry.addEventListener("click", () => void showTicketDetail(ticketId));
      row.append(retry);
    }
    const back = document.createElement("button");
    back.type = "button";
    back.className = "ghost";
    back.textContent = "返回任务中心";
    back.addEventListener("click", () => go("tasks"));
    row.append(back);
    wrap.append(note, row);
    el.tasksDetail.replaceChildren(wrap);
  }
}

function renderTicketDetail(data, fallbackId, bill = null) {
  const ticket = data.ticket || {};
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const reviews = Array.isArray(data.reviews) ? data.reviews : [];
  const children = Array.isArray(data.children) ? data.children : [];
  const [statusLabel, statusTone] = TASK_STATUS[ticket.status] || [ticket.status || "未知", "idle"];
  const total = tasks.length;
  const passed = tasks.filter((task) => task.status === "passed").length;
  const percent = total > 0 ? Math.min(100, Math.round((passed / total) * 100)) : 0;
  // 派给谁（2026-11-30）：服务端给 worker.text（`执行器池 · 模型 X · 全权`）；
  // 老服务端 / 老票没有这个键 → 退回原来的 employeeText，只显示执行器名。
  const workerTextOf = String(data.worker?.text || "").trim();
  const employee = workerTextOf || employeeText(ticket.employee || ticket.options?.employee);
  const project = data.project?.name || ticket.options?.project?.name || "";
  const error = ticket.error ? String(ticket.error).trim() : "";
  // 失败红条（2026-12-09 用户口径）：失败 / 中止不再在详情里铺错误正文，只保留顶部状态片「失败待看」；
  // 「待你处理」（ask）的原因条照旧。回滚开关 TASK_FAIL_NOTE=false 退回显示红条；
  // 开关读不到按开（flagOn 的缺省口径），即默认新形态。
  const failTone = ticket.status === "failed" || ticket.status === "aborted";
  const noteVisible = Boolean(error) && (!failTone || !flagOn("TASK_FAIL_NOTE"));
  // 接口带回这三项后才显示；现在没有就完全不渲染（等后端落盘）
  const lastAction = String(ticket.lastAction || data.lastAction || "").trim();
  const waitingOn = String(ticket.waitingOn || data.waitingOn || "").trim();
  const heartbeat = ticket.lastHeartbeat || data.lastHeartbeat || "";
  // 计划附件（2026-11-09 §2.4）：没有 steps 时整块不渲染（零影响）。
  // "现在到哪一步"按已过任务数估（任务中心没有逐 step 状态，不编一个假进度）。
  const steps = Array.isArray(data.steps)
    ? data.steps
    : Array.isArray(ticket.steps)
      ? ticket.steps
      : [];
  const stepIndex = steps.length > 0 ? Math.min(passed, steps.length - 1) : -1;

  const taskRows = tasks.length
    ? tasks
        .map((task) => {
          const [label, tone] = SUBTASK_STATUS[task.status] || [task.status || "未知", "idle"];
          return `<li class="td-task">
            <span class="td-seq">${String(task.seq).padStart(2, "0")}</span>
            <span class="td-task-title">${esc(task.title || task.slug || "")}</span>
            <span class="tk-chip" data-tone="${tone}">${esc(label)}</span>
          </li>`;
        })
        .join("")
    : `<div class="td-note">任务还没拆出来；等负责人规划后会出现在这里。</div>`;

  const childRows = children.length
    ? `<section class="td-section">
        <h3>子任务单<span>${children.length}</span></h3>
        ${children
          .map((child) => {
            const [label, tone] = TASK_STATUS[child.status] || [child.status || "未知", "idle"];
            return `<a class="td-child" href="#/tasks?ticket=${encodeURIComponent(child.id)}">
              <span>任务单</span>
              <span class="td-child-id">${esc(child.id)}</span>
              <span class="tk-chip" data-tone="${tone}">${esc(label)}</span>
            </a>`;
          })
          .join("")}
      </section>`
    : "";


  // 迟到的回报（E2 #2）：父单终态后才回来的子单结果，只读记账，不自动并入。
  // 空数组整节不渲染；每行照 reviewRows 的写法：子单 id · 状态 pill · note · 时间。
  const deadLetters = Array.isArray(data.deadLetters) ? data.deadLetters : [];
  const deadLetterRows = deadLetters.length
    ? `<section class="td-section">
        <h3>迟到的回报<span>${deadLetters.length}</span></h3>
        <p class="td-sec-hint">父单已终态后子单才回的结果，记账在此，不会自动并入。</p>
        ${deadLetters
          .map((letter) => {
            const [label, tone] = TASK_STATUS[letter.childStatus] || [letter.childStatus || "未知", "idle"];
            return `<div class="td-review">
              <div class="td-review-top">
                <span class="td-deadletter-id">${esc(letter.childTicketId || "")}</span>
                <span class="tk-chip" data-tone="${tone}">${esc(label)}</span>
                <span class="td-stage" title="${esc(letter.createdAt || "")}">${esc(relativeTime(letter.createdAt))}</span>
              </div>
              <p>${esc(letter.note || "（没有说明）")}</p>
            </div>`;
          })
          .join("")}
      </section>`
    : "";

  // 动作区（扫尾批 1 A1）：详情与行内共用一套按钮；开关随本页响应下发。
  const actionButtons = ticketActionButtons(
    ticket,
    data.cancelEnabled === true || state.ticketsCancelEnabled,
  );

  // 任务就是会话（2026-12-10）：消息 / 进度 / 回话都在 `task-<票号>` 会话里，
  // 任务中心的会话行点击即打开。这里不再放「打开会话」按钮（用户口径：不要工单式的会话入口）。
  // 阶段 2.6 任务模板（2026-12-20）：有子票的任务树可「存为模板」（开关关时不渲染）。
  const templateSaveId = children.length > 0 && state.capabilities.taskTemplates !== false
    ? String(ticket.id || fallbackId || "")
    : "";
  const templateButtonHtml = templateSaveId
    ? `<button class="ghost" type="button" data-save-template="${esc(templateSaveId)}">存为模板</button>`
    : "";
  // 阶段 4.3 复盘与改进（2026-12-20）：有子票的任务树可「写复盘」（开关关时不渲染）。
  const retrospectiveSaveId = children.length > 0 && state.capabilities.retrospective !== false
    ? String(ticket.id || fallbackId || "")
    : "";
  const retrospectiveButtonHtml = retrospectiveSaveId
    ? `<button class="ghost" type="button" data-write-retrospective="${esc(retrospectiveSaveId)}">写复盘</button>`
    : "";

  // 阶段 2.3 验收检查（2026-12-20）：开关开时渲染参考报告卡，或满足条件时渲染运行按钮。
  const detailTicketId = String(ticket.id || fallbackId || "");
  const acceptanceHtml = acceptanceCardHtml(data.acceptanceCheck || null, {
    capability: state.capabilities?.acceptanceInspector === true,
    children,
    ticketId: detailTicketId,
  });

  // 计划附件（2026-11-09 §2.4）：默认只显示"现在到哪一步"，点开才展开全部 steps。
  // 没有 steps 就整块不出现；返工单在行尾带上轮次，避免"怎么又回到第一步"的困惑。
  const stepsSection =
    steps.length > 0
      ? `<details class="td-steps">
          <summary>
            ${chevSvg("td-step-chev chev")}
            <span class="td-step-label">现在到哪一步</span>
            <span class="td-step-now">第 ${stepIndex + 1}/${steps.length} 步：${esc(steps[stepIndex] || "")}</span>
          </summary>
          <ol class="td-step-list">
            ${steps.map((step) => `<li>${esc(step)}</li>`).join("")}
          </ol>
        </details>`
      : "";

  el.tasksDetail.innerHTML = `
    <div class="td-card"${ticket.status === "needs_you" ? ' data-attn="1"' : ""}>
      <div class="td-head">
        <span class="tk-chip" data-tone="${statusTone}">${esc(statusLabel)}</span>
        <span class="td-domain">${esc(data.domain || ticket.options?.domain || "")}</span>
        ${project ? `<span class="td-proj">项目 ${esc(project)}</span>` : ""}
        <span class="td-time">${esc(relativeTime(ticket.updated_at))}${esc(stalenessHint(ticket.status, ticket.updated_at))}</span>
      </div>
      <h2 class="td-prompt">${esc(String(ticket.prompt || "").trim() || "（没有说明）")}</h2>
      ${ticketStagesHtml(ticket.status)}
      ${stepsSection}
      <div class="td-meta">
        <span>任务 <b>${passed}/${total}</b></span>
        ${employee ? `<span>派给 ${esc(employee)}</span>` : ""}
        <span>任务单 ${esc(ticket.id || fallbackId)}</span>
        ${lastAction ? `<span>最近 ${esc(lastAction)}</span>` : ""}
        ${waitingOn ? `<span>等文件 ${esc(waitingOn)}</span>` : ""}
        ${heartbeat ? `<span>心跳 ${esc(relativeTime(heartbeat))}${esc(stalenessHint(ticket.status, heartbeat))}</span>` : ""}
      </div>
      ${total > 0 ? `<div class="tk-bar"><i style="width:${percent}%"></i></div>` : ""}
      ${noteVisible ? `<p class="td-note" data-tone="${failTone ? "fail" : "ask"}">${esc(error)}</p>` : ""}
    </div>
    ${billCardHtml(bill)}
    ${acceptanceHtml}
    ${actionButtons || templateButtonHtml || retrospectiveButtonHtml ? `<div class="td-actions">${actionButtons}${templateButtonHtml}${retrospectiveButtonHtml}</div>` : ""}
    <section class="td-section">
      <h3>任务<span>${passed}/${total}</span></h3>
      <ul class="td-tasks">${taskRows}</ul>
    </section>
    ${childRows}
    ${deadLetterRows}
    <div data-ticket-milestones-slot></div>
  `;
  const templateSaveButton = el.tasksDetail.querySelector("[data-save-template]");
  if (templateSaveButton) {
    templateSaveButton.addEventListener("click", () => {
      void openSaveTemplateFromOrchestration(templateSaveButton.getAttribute("data-save-template") || "");
    });
  }
  const retrospectiveButton = el.tasksDetail.querySelector("[data-write-retrospective]");
  if (retrospectiveButton) {
    retrospectiveButton.addEventListener("click", () => {
      void openRetrospectiveForGroup(
        retrospectiveButton.getAttribute("data-write-retrospective") || "",
        String(data.projectId || project?.id || ""),
      );
    });
  }
  const runAcceptanceButton = el.tasksDetail.querySelector("[data-run-acceptance-check]");
  if (runAcceptanceButton) {
    runAcceptanceButton.addEventListener("click", () => {
      void runAcceptanceCheckFromDetail(runAcceptanceButton, detailTicketId);
    });
  }
  const milestoneSlot = el.tasksDetail.querySelector("[data-ticket-milestones-slot]");
  if (milestoneSlot) {
    mountTicketMilestones(
      milestoneSlot,
      detailTicketId,
      String(ticket.groupId || data.groupId || ""),
    );
  }
}

/** 手动触发验收检查：按钮显示「检查中…」并禁用；成功后重拉详情，失败给一行人话并允许再点。 */
async function runAcceptanceCheckFromDetail(button, ticketId) {
  if (!button || button.disabled) return;
  button.disabled = true;
  button.textContent = acceptanceRunButtonText(true);
  const card = button.closest("[data-acceptance-check]");
  const errorEl = card ? card.querySelector("[data-acceptance-error]") : null;
  if (errorEl) {
    errorEl.hidden = true;
    errorEl.textContent = "";
  }
  try {
    const response = await request(`/api/v1/tickets/${encodeURIComponent(ticketId)}/acceptance-check`, {
      method: "POST",
      cache: "no-store",
    });
    const body = await response.json().catch(() => null);
    if (response.ok && body && body.ok === true && body.acceptanceCheck) {
      await showTicketDetail(ticketId);
      return;
    }
    const text = acceptanceErrorText({
      status: response.status,
      error: body?.error,
      reason: body?.reason,
    });
    if (errorEl) {
      errorEl.hidden = false;
      errorEl.textContent = text;
    } else if (card) {
      const line = document.createElement("p");
      line.className = "td-note";
      line.dataset.tone = "fail";
      line.textContent = text;
      card.append(line);
    }
    button.disabled = false;
    button.textContent = acceptanceRunButtonText(false);
  } catch {
    const text = acceptanceErrorText({ status: 0 });
    if (errorEl) {
      errorEl.hidden = false;
      errorEl.textContent = text;
    }
    button.disabled = false;
    button.textContent = acceptanceRunButtonText(false);
  }
}

export { renderTicketDetail, showTicketDetail };
