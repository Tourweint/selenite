/**
 * 任务会话删除（2026-12-11 方案 B）
 *
 * 任务会话与普通会话同一条删除链路：先 `archive`（永久删除预检要求已归档），
 * 再 `delete`。服务端在 delete 时级联清理任务单 / 执行记录；任务还在跑时
 * 归档或删除都会 400，前端只展示服务端给的原因。
 *
 * 复用归档页的弹层样式（openModal / modal-danger / modal-hint），不新造视觉。
 * 任务标题来自需求首行，不是稳定的会话标题，所以不做「输入标题确认」，
 * 改为明确的二次确认按钮。
 */

import { loadChats } from "./chats-list.js";
import { esc } from "./markdown.js";
import { request } from "./net.js";
import { go } from "./route.js";
import { loadTickets } from "./tickets-data.js";
import { closeModal, modalOpen, openModal, toast } from "./ui-atoms.js";

/** 还在办 / 还在等的票面状态：只用于前端提示，最终拦截在服务端。 */
const ACTIVE_TICKET_STATUS = new Set([
  "received",
  "planning",
  "planned",
  "dispatching",
  "reviewing",
  "running",
  "idle",
  "needs_you",
]);

function activeHintOf(status) {
  return ACTIVE_TICKET_STATUS.has(String(status || ""))
    ? "这张任务还在执行或等你回复；服务端会拒绝删除。先在详情里取消，或等它结束再删。"
    : "";
}

/**
 * 打开删除确认弹层。
 * @param {{id: string, title?: string, prompt?: string, status?: string}} ticket
 * @param {{ stay?: boolean, onDeleted?: () => void }} [options] stay = 删除成功后留在当前页
 *   （侧栏右键删除用）；onDeleted = 级联清理后的回调（会话页执行抽屉用它收抽屉并回新会话）。
 */
function openTaskDeleteModal(ticket, { stay = false, onDeleted = null } = {}) {
  const ticketId = String(ticket?.id || "").trim();
  if (!ticketId) return;
  const title =
    String(ticket.title || ticket.prompt || "").replace(/\s+/g, " ").trim() || ticketId;
  const externalId = `task-${ticketId}`;
  const activeHint = activeHintOf(ticket.status);

  openModal("删除任务会话", (body) => {
    // 防竞态：预检回来前弹窗被关掉又为另一条打开时，旧响应不许覆盖新内容。
    const token = `${ticketId}:${Date.now()}`;
    body.dataset.delToken = token;
    const isStale = () => body.dataset.delToken !== token || !modalOpen();

    body.innerHTML = `
      <p class="modal-desc">将永久删除任务会话「${esc(title)}」。</p>
      <p class="modal-hint">会同时删除任务单与执行记录（票据目录、派单回执）；文件与记忆不受影响。</p>
      ${activeHint ? `<p class="modal-hint is-error">${esc(activeHint)}</p>` : ""}
      <p class="modal-hint"><b>删除不可恢复。</b></p>
      <p class="modal-hint" id="task-del-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="modal-danger" type="button" id="task-del-confirm">永久删除</button>
      </div>`;

    const hint = body.querySelector("#task-del-hint");
    const confirm = body.querySelector("#task-del-confirm");
    const showHint = (text) => {
      if (hint) hint.textContent = text;
    };
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);

    confirm?.addEventListener("click", async () => {
      if (confirm.disabled) return;
      confirm.disabled = true;
      try {
        // 1) 先归档：永久删除预检要求已归档；在跑时归档接口会直接 400。
        const archived = await request(
          `/api/v1/agent/chat/${encodeURIComponent(externalId)}/archive`,
          { method: "POST" },
        );
        const archiveBody = await archived.json().catch(() => ({}));
        if (!archived.ok) {
          if (isStale()) return;
          showHint(archiveBody?.message || archiveBody?.error || `归档没成功：HTTP ${archived.status}`);
          confirm.disabled = false;
          return;
        }
        // 2) 永久删除：服务端重跑预检并级联清票据。
        const response = await request(
          `/api/v1/agent/chat/${encodeURIComponent(externalId)}/delete`,
          { method: "POST" },
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          if (isStale()) return;
          showHint(data?.message || data?.error || `删除没成功：HTTP ${response.status}`);
          confirm.disabled = false;
          return;
        }
        closeModal();
        toast("已删除任务会话与执行记录");
        // 任务中心已拆（2026-12-12 P2）：不在会话页时删除后回目录；侧栏右键删除留在原地，只刷新清单。
        if (!stay) go("chat");
        await loadTickets({ force: true });
        void loadChats();
        onDeleted?.();
      } catch (error) {
        if (error.message === "forbidden") {
          closeModal();
          return;
        }
        if (isStale()) return;
        showHint(`删除没成功：${error.message}`);
        confirm.disabled = false;
      }
    });

    confirm?.focus();
  });
}

export { ACTIVE_TICKET_STATUS, openTaskDeleteModal };
