/**
 * 助手回答脚注（复制 · 从这里分支 · 收尾时刻/用时）——总管 / 执事与任务会话通用回答共用。
 *
 * 2026-11-06 建这条线；2026-11-08 图标化；2026-11-17 定稿；2026-12-15 从
 * `chat-thread.js` 的 `addMessage()` 拆出（任务会话并入通用链后，总管 / 执事与
 * 任务会话的回答挂同一套脚注）：
 *   - 复制：整轮所有正文段（`.flow > .body` + 直属 `.body`）拼起来，临时隐藏
 *     `.agent-msg` 行（界面控件不是回答原文）；
 *   - 分支：有正文且有可寻址 id 才挂（调用方按 `message.id` 决定 `canBranch`）；
 *     点开优先取 `root.dataset.messageId`，任务会话不再反查 `/messages`；
 *   - 收尾时刻：`.msg-clock` 紧挨复制图标，hover / 聚焦才淡入，流式期间没有值；
 *   - 用时：`chat-notice.js` 的 `attachUsage()` 往这条 `.msg-foot` 里补 `.msg-usage`。
 *
 * 形状与总管 / 执事一致：一条助手消息根（`.msg.assistant`）只挂一条 `.msg-foot`，
 * 放在整轮正文之后；多段正文也只挂这一条，复制时把各段拼起来。
 */

import { branchErrorText } from "./branch.js";
import { openChat } from "./chat-open.js";
import { loadChats } from "./chats-list.js";
import { el } from "./dom.js";
import { setMessageClock } from "./msg-clock.js";
import { request } from "./net.js";
import { state } from "./state.js";
import { toast } from "./ui-atoms.js";

const footSvg = (paths) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICON_COPY = footSvg(
  '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
);
const ICON_COPIED = footSvg('<path d="M20 6 9 17l-5-5"/>');
const ICON_FAILED = footSvg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>');
// 从这里分支（2026-11-17 批3b）：Lucide git-branch，与复制同一套脚注图标
const ICON_BRANCH = footSvg(
  '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
);

/**
 * 取一条消息根的可寻址 messageId（编辑重发 / 分支共用）。
 *
 * 通用 transcript 渲染已把 `message.id` 写到 `root.dataset.messageId`（所有 role），
 * 先直接读它；任务会话（`task-*`）只信这个值，不再按 `/messages` 末尾对齐反查
 *（那会把无关条目的 id 贴到错误的气泡上）。非任务会话的现场 / 乐观消息仍可回读对齐。
 */
export async function resolveMessageId(root) {
  const datasetId = root?.dataset?.messageId || "";
  if (datasetId) return datasetId;
  const conversationId = state.conversationId;
  if (!conversationId) return "";
  if (String(conversationId).startsWith("task-")) return "";
  try {
    const response = await request(
      `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?limit=200`,
      { cache: "no-store" },
    );
    if (!response.ok) return "";
    const data = await response.json();
    const all = (data.messages || []).filter((message) => message.id);
    for (const role of ["user", "assistant"]) {
      const messages = all.filter((message) => message.role === role);
      const roots = [...el.thread.querySelectorAll(`.msg.${role}`)];
      const count = Math.min(roots.length, messages.length);
      for (let offset = 1; offset <= count; offset += 1) {
        const node = roots[roots.length - offset];
        const message = messages[messages.length - offset];
        if (node && message?.id) node.dataset.messageId = message.id;
      }
    }
    return root.dataset.messageId || "";
  } catch {
    return "";
  }
}

/**
 * 给一条助手消息根挂 `.msg-foot`（追加到 wrap 最后）。
 *
 * options:
 * - `clockAt`：收尾时刻（epoch 毫秒；无效 / 0 不显示）；
 * - `canBranch`：是否挂「从这里分支」按钮（调用方判 `canBranchHere` 与有正文）；
 * - `resolveMessageId`：分支点解析（默认本模块的 `resolveMessageId`，测试可换）。
 *
 * 返回 `{ foot, copy, branch, clock }`；不挂分支时 `branch` 为 null。
 */
export function mountMessageFoot(wrap, options = {}) {
  // 回答底下的一条脚注（2026-11-06 建这条线；2026-11-08 图标化；2026-11-17 定稿）：
  // 复制图标 · 收尾时刻 · 用时，三项都只在 hover / 聚焦时出现，平时整条脚注是空的。
  // 以前复制按钮浮在右上角、耗时单独 absolute 在右边，两者都对不齐正文；
  // 现在统一收进正文下方的 .msg-foot。复制从文字改 Lucide 图标
  // （2026-11-08 用户口径：脚注要简洁，能图标就别文字），反馈用图标互换。
  const foot = document.createElement("div");
  foot.className = "msg-foot";
  wrap.append(foot);

  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "copy-btn";
  copy.setAttribute("aria-label", "复制");
  copy.innerHTML = ICON_COPY;
  copy.addEventListener("click", async () => {
    let ok = true;
    try {
      // E1 灰块：一轮可能分成多段正文（话/块/话），复制要把所有正文段拼起来，
      // 不能只取第一段。灰块本身和脚注不属于回答原文。
      // 出站行并进正文后（2026-12-12 A 版）也属于界面控件，不是回答原文：
      // 读 innerText 前把它临时隐藏。不用 detached clone —— 脱离文档的 innerText
      // 会退化成 textContent，段落 / 换行全丢。隐藏后仍走真实渲染树，换行保真。
      const rows = [...wrap.querySelectorAll(".agent-msg")];
      const previousDisplay = rows.map((row) => row.style.display);
      rows.forEach((row) => {
        row.style.display = "none";
      });
      let parts;
      try {
        parts = [...wrap.querySelectorAll(":scope > .flow > .body, :scope > .body")]
          .map((seg) => seg.innerText)
          .filter(Boolean);
      } finally {
        rows.forEach((row, index) => {
          row.style.display = previousDisplay[index];
        });
      }
      await navigator.clipboard.writeText(parts.join("\n\n"));
    } catch {
      ok = false;
    }
    copy.classList.toggle("is-done", ok);
    copy.classList.toggle("is-failed", !ok);
    copy.innerHTML = ok ? ICON_COPIED : ICON_FAILED;
    copy.setAttribute("aria-label", ok ? "已复制" : "复制失败");
    setTimeout(() => {
      copy.classList.remove("is-done", "is-failed");
      copy.innerHTML = ICON_COPY;
      copy.setAttribute("aria-label", "复制");
    }, 1200);
  });
  foot.append(copy);

  let branch = null;
  if (options.canBranch === true) {
    const resolveId =
      typeof options.resolveMessageId === "function" ? options.resolveMessageId : resolveMessageId;
    branch = document.createElement("button");
    branch.type = "button";
    branch.className = "branch-btn";
    branch.setAttribute("aria-label", "从这里分支");
    branch.innerHTML = ICON_BRANCH;
    branch.addEventListener("click", async () => {
      if (branch.disabled) return;
      branch.disabled = true;
      try {
        const id = wrap.dataset.messageId || (await resolveId(wrap));
        if (!id) {
          toast("这条回答还没落盘，稍后再试");
          return;
        }
        const response = await request(
          `/api/v1/agent/chat/${encodeURIComponent(state.conversationId)}/branches`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ atMessageId: id }),
          },
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.conversationId) {
          toast(branchErrorText(data.error));
          return;
        }
        toast("已另开一支");
        void openChat(data.conversationId);
        void loadChats().catch(() => undefined);
      } catch (error) {
        toast(error.message === "forbidden" ? "鉴权失败" : branchErrorText(""));
      } finally {
        branch.disabled = false;
      }
    });
    foot.append(branch);
  }

  // 回答的收尾时刻（2026-11-17 晚间口径）：紧挨复制图标，鼠标移到这条回答上才淡入，
  // 不常显、不钉最右。流式期间还不知道几点答完，先留空节点，
  // `done` 到了由 composer-send 调 stampMessageClock 落笔（工作视图在收尾时传 clockAt）。
  const clock = document.createElement("time");
  clock.className = "msg-clock";
  clock.hidden = true;
  foot.append(clock);
  const clockAt = Number(options.clockAt);
  if (Number.isFinite(clockAt) && clockAt > 0) setMessageClock(clock, clockAt);

  return { foot, copy, branch, clock };
}
