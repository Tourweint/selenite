/**
 * 任务会话终态附加：失败原因（2026-12-15 从已删除的执行抽屉迁入；2026-12-16 移除产物目录）。
 *
 * 失败原因：票 `failed`（或 `needs_you` 且有 `error`）时显示票面 `error` 原文 +
 * 任务 `failureClass` / `attempt 第 N 次`；正常不显示。
 *
 * 纯字符串，不碰 DOM；样式见 style-06-tool-blocks.css 的 .task-worker-*。
 */

import { esc } from "./markdown.js";
import { failureNotesOf } from "./execution-view.js";

function failureSectionHtml(detail) {
	const failures = failureNotesOf(detail, null);
	const hadFailureClass = failures.taskFailures;
	const rows = hadFailureClass.map((task) => {
		const seq = Number.isFinite(task.seq) ? String(task.seq).padStart(2, "0") : "";
		const attempt = Number.isFinite(task.attempt) ? `第 ${task.attempt} 次` : "";
		return `<li class="task-worker-fail">
        <span class="task-worker-seq">${esc(seq)}</span>
        <span class="task-worker-fail-title">${esc(task.title || "")}</span>
        <span class="task-worker-fail-class">${esc(task.failureClass)}</span>
        ${attempt ? `<span class="task-worker-fail-attempt">${esc(attempt)}</span>` : ""}
      </li>`;
	});
	const error = failures.error;
	return `<section class="task-worker-section task-worker-failures" aria-label="失败原因">
      <h3>失败原因${rows.length ? `<span>${rows.length}</span>` : ""}</h3>
      ${error ? `<p class="task-worker-note" data-tone="fail">${esc(error)}</p>` : ""}
      ${rows.length ? `<ul class="task-worker-fail-list">${rows.join("")}</ul>` : ""}
      ${!error && rows.length === 0 ? '<p class="task-worker-note">票面没有记录失败原因，看工作过程或服务端日志。</p>' : ""}
    </section>`;
}

/** 一张票详情 → 工作块收尾附加 HTML（只有失败原因；没有就返回空串）。 */
function workExtrasHtml(detail) {
	const ticket = detail?.ticket || null;
	const status = String(ticket?.status || "").trim();
	const failures = failureNotesOf(detail, null);
	const showFailure = status === "failed" || (status === "needs_you" && Boolean(failures.error));
	return showFailure ? failureSectionHtml(detail) : "";
}

export { failureSectionHtml, workExtrasHtml };
