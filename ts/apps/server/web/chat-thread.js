/**
 * 消息渲染 + 用户附件 / 编辑重发
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { approvalCards } from "./approval-card.js";
import { renderAgentMessage } from "./agent-message.js";
import { clearPendingAttachments, openLightbox } from "./attachments.js";
import { branchErrorText } from "./branch.js";
import { hideChatError, scrollToEnd } from "./chat-notice.js";
import { openChat, openConversation } from "./chat-open.js";
import { loadChats } from "./chats-list.js";
import { setSending } from "./composer-send.js";
import { el } from "./dom.js";
import { renderMarkdown } from "./markdown.js";
import { isSyntheticContextText, syntheticContextClean, taskReportBody, taskReportMirrorBody, taskTicketIdsOfText } from "./msg-context.js";
import { setMessageClock } from "./msg-clock.js";
import { request } from "./net.js";
import { parsePartnerExternalId } from "./partner-sessions.js";
import { syncEmptyMark } from "./partners-status.js";
import { updateHomeMode } from "./shell.js";
import { state } from "./state.js";
import { toast } from "./ui-atoms.js";

/* ── 消息渲染 ─────────────────────────────────────────── */

/**
 * 插话标记（2026-11-19 插话统一 批1）：忙时 steer 提交的文本，服务端在进内核前
 * 于最前面加了这一行标记（agent/session-stream.ts）。渲染处检测该前缀：剥掉标记行、
 * 换成「插话」徽标（tk-badge 同款皮）。现场乐观气泡没有标记，回读归位后自动对齐。
 */
const STEER_MARK = "[插话]";

/** 已经被唤醒来信吃掉（合并）的工单；同一张单的旧 assistant 镜像不再单独出现。 */
const mergedWorkerTickets = new Set();


function clearThread() {
  // 切会话/新建时把审批卡片的倒计时停掉，免得旧卡在后面空转
  for (const { timer } of approvalCards.values()) clearInterval(timer);
  approvalCards.clear();
  // 错误卡同理（批 32）：报错是"那一条会话里那一轮"的事，不追着人跑
  hideChatError();
  // 待发附件属于"这一屏的这条会话"：切走就清，别把附件带到另一条对话里
  clearPendingAttachments();
  mergedWorkerTickets.clear();
  el.thread.replaceChildren();
  if (el.empty) el.thread.append(el.empty);
  // 起首图标先重置成水晶，由调用方在身份确定后补画（startNewChat / openChat 回读 chatKind 之后）；
  // 不重置的话切会话的第一帧还挂着上一个人的脸
  syncEmptyMark(null);
  // 历史分页状态跟着这一屏一起归零（2026-11-13）：旧的 top 节点已随 replaceChildren
  // 移除，但 state 里还指着它的话，下一次 renderHistoryTop 会去改一个脱离 DOM 的节点。
  state.history = { started: false, cursor: null, hasMore: false, loading: false, pages: 0, top: null };
  updateHomeMode();
}

function hideEmpty() {
  if (el.empty && el.empty.isConnected) el.empty.remove();
}

/**
 * 合成上下文消息（2026-11-30 最终口径）：后台唤醒 / 定时轮的内部指令不再做胶囊，
 * 改成一条**普通来信**——作者「工人 · <ticketId>」或「后台任务」，正文只留清理过的
 * 汇报（不含任何中括号前缀 / 原文）。
 *
 * 执事会话里紧挨在唤醒前面的那条 assistant 汇报镜像（`【任务 t-…】已完成：…`）
 * 也在这里吃掉：合并进同一封来信，一次唤醒只留一条来信；没有汇报就整条不显示，
 * 不留空白消息。来信宽度 / 换行沿用普通 `.msg.letter`。
 */
function mountSyntheticContext(text, at, options = {}) {
  const parsed = syntheticContextClean(text);
  if (!parsed) return { root: null, body: null, foot: null, clock: null };

  const parent = options.parent || el.thread;
  const mirrors = takeReportMirrors(parent, parsed.ticketIds);
  const body = mirrors.length
    ? mirrors.map((item) => item.body).join("\n\n")
    : parsed.body;
  if (!body) return { root: null, body: null, foot: null, clock: null };

  const ids = mirrors.length > 0
    ? [...new Set(mirrors.flatMap((item) => item.ids))]
    : parsed.ticketIds;
  const author = ids.length === 0
    ? { kind: "background", name: "后台任务" }
    : { kind: "worker", name: ids.length === 1 ? ids[0] : `${ids.length} 张单`, tickets: ids };

  const shown = addMessage("user", body, at, [], {
    author,
    parent: options.parent,
    fresh: options.fresh,
  });
  if (shown.root && ids.length > 0) shown.root.dataset.workerReport = ids.join(",");
  return shown;
}

/** 吃掉紧挨在唤醒前面、属于同一批工单的汇报（assistant 镜像或已渲染的工人来信）。 */
function takeReportMirrors(parent, contextIds) {
  if (contextIds.length === 0) {
    // 认不出工单就不猜：上一封 assistant 可能只是普通回答，不能当成本次唤醒的汇报。
    return [];
  }
  const reports = [];
  let node = parent.lastElementChild;
  while (node && node.classList.contains("msg")) {
    let text = "";
    let ids = [];
    if (node.classList.contains("assistant")) {
      text = String(node.querySelector(".body")?.textContent || "").trim();
      ids = taskTicketIdsOfText(text);
      if (!taskReportMirrorBody(text)) break;
    } else if (node.dataset.workerReport) {
      text = String(node.querySelector(".body")?.textContent || "").trim();
      ids = String(node.dataset.workerReport).split(",").map((id) => id.trim()).filter(Boolean);
    } else {
      break;
    }
    if (
      ids.length > 0 &&
      !ids.some((id) => contextIds.some((ticketId) => ticketId.startsWith(id) || id.startsWith(ticketId)))
    ) {
      break;
    }
    const body = taskReportBody(text) || text;
    if (!body) break;
    reports.unshift({ node, body, ids });
    node = node.previousElementSibling;
  }
  for (const report of reports) {
    report.node.remove();
    for (const id of report.ids) mergedWorkerTickets.add(id);
  }
  return reports;
}

/**
 * 这一屏能不能从回答分支（2026-11-17 批3b；2026-11-18 起还看插件清单的 chatBranch 能力投影）：
 * worker / chief 显示；执事 canonical / side 仅插件开时显示；group / task- 等不显示。
 */
function canBranchHere() {
  const id = String(state.conversationId || "");
  if (!id) return false;
  if (state.capabilities?.chatBranch === false) return false;
  const parsed = parsePartnerExternalId(id);
  if (parsed) {
    if (parsed.role !== "canonical" && parsed.role !== "side") return false;
    return state.sideSessionsEnabled === true;
  }
  if (id.startsWith("task-")) return false;
  return true;
}

function addMessage(role, text, at, images = [], options = {}) {
  hideEmpty();
  // 2026-11-15 作者标记：非主人来源（`author.kind === "partner"`）不是"我说的话"，
  // 不占右侧气泡位、不挂 .user（编辑入口按 .msg.user 找，不挂类就天然不可编辑）。
  const author = options.author && options.author.kind ? options.author : null;
  const letter = role === "user" && Boolean(author);

  // 所有 `【任务 <id>】…` 的 assistant 镜像都不按普通回答渲染（2026-11-30 验收补口）：
  // 不管它在不在唤醒旁边，一律变成工人来信；已经并进唤醒来信的同号旧镜像不再重复。
  if (role === "assistant") {
    const report = taskReportBody(text);
    if (report) {
      const ids = taskTicketIdsOfText(text);
      if (ids.length > 0 && ids.every((id) => mergedWorkerTickets.has(id))) {
        return { root: null, body: null, foot: null, clock: null };
      }
      const shown = addMessage("user", report, at, images, {
        author: {
          kind: "worker",
          name: ids.length === 1 ? ids[0] : ids.length > 1 ? `${ids.length} 张单` : "任务",
          tickets: ids,
        },
        parent: options.parent,
        fresh: options.fresh,
      });
      if (shown.root) shown.root.dataset.workerReport = ids.join(",");
      return shown;
    }
  }
  // 后台唤醒 / 定时轮把内部指令当 user 消息落库（2026-11-30）：收成一行可展开的
  // 「后台任务提醒」，原文留在 DOM。只认无附件、无来信作者的正文。
  if (
    role === "user" &&
    !letter &&
    !images.length &&
    !(options.files && options.files.length) &&
    isSyntheticContextText(text)
  ) {
    return mountSyntheticContext(text, at, options);
  }
  // 工人汇报（2026-12-01 B 版）：总管 / 执事会话里不再是一张来信卡，
  // 改成「工人头像 + ↙ 收到徽章 + 点击查看」的一行；名字和正文都藏在整页里。
  // 行里保留 hidden `.body`：唤醒合并（takeReportMirrors）仍按它读原文。
  if (role === "user" && author?.kind === "worker") {
    const ticket = String(author.name || "").trim();
    return renderAgentMessage(options.parent || el.thread, {
      direction: "in",
      role: "worker",
      name: "工人",
      // 单号只在整页里露一行，帮人认出是哪张单；行上仍然只有一个头像和一个图标。
      worker: /^t-/.test(ticket) ? ticket : "",
      body: text,
      at,
      fresh: options.fresh,
    });
  }
  const wrap = document.createElement("div");
  wrap.className = letter ? "msg letter" : `msg ${role}`;
  // 只有"人刚发/刚回"的消息才播入场；历史回读、搜索跳转、补帧重建都不播。
  // 以前动画直接挂在 .msg.user/.assistant 上，刷新一条 200 条的会话会整屏同时入场。
  if (options.fresh) {
    wrap.classList.add("is-new");
    wrap.addEventListener("animationend", () => wrap.classList.remove("is-new"), { once: true });
  }
  // 时间戳只留给 `data-at`（搜索定位要用），不再挂 title 弹悬停框。
  if (at) wrap.dataset.at = String(at);

  // 助手那一侧多一层「工作过程」（2026-11-07）：思考块 + 工具步骤 + 派活，
  // 2026-11-17 起思考也是同一排灰块（见 tool-flow.js）。
  // 用户消息没有这一层。刻意**不在建消息时就插占位块**——没有工具的轮次
  // 不该多出一条空壳（旧 .acts 靠 :empty 隐藏，这里直接不建）。
  // 用户消息的附件（图片 + 文件）在文字**上方**（2026-11-13 用户口径）：
  // 先挂附件再挂 body，flex 列顺序就是「附件 → 我们说的话」。
  if (role === "user" && !letter) mountMessageAttachments(wrap, images, options.files);
  // 插话徽标（2026-11-19 插话统一）：检测 [插话] 前缀 → 剥掉标记行、挂「插话」徽标。
  // 来信（letter）没有这个语义；其它角色的正文不参与检测。
  const steerMarked =
    role === "user" && !letter && typeof text === "string" && text.startsWith(STEER_MARK)
      ? text.slice(STEER_MARK.length).replace(/^[ \t]*\r?\n/, "")
      : null;
  if (steerMarked !== null) {
    const mark = document.createElement("div");
    mark.className = "msg-steer";
    const badge = document.createElement("span");
    badge.className = "tk-badge";
    badge.textContent = "插话";
    mark.append(badge);
    wrap.append(mark);
  }
  const body = document.createElement("div");
  body.className = "body";
  if (role === "user") body.textContent = steerMarked ?? text;
  else body.innerHTML = renderMarkdown(text);
  if (letter) {
    mountLetter(wrap, body, author, at);
  } else if (role !== "user" || text) {
    // 纯附件消息没有文字：不挂空 body，附件卡直接贴住气泡（少一格 gap）
    wrap.append(body);
  }

  // 消息时刻（2026-11-17 晚间口径）：只留回答的收尾时刻，且在脚注里 hover 才出现。
  // 用户自己的消息不再显示时刻（气泡下方那一行已经够挤，发消息的人也不关心自己几点发的）。
  // 来信有自己的抬头时间（letter-when），不重复。
  let clock = null;

  // 回答底下的一条脚注（2026-11-06 建这条线；2026-11-08 图标化；2026-11-17 定稿）：
  // 复制图标 · 收尾时刻 · 用时，三项都只在 hover / 聚焦时出现，平时整条脚注是空的。
  // 以前复制按钮浮在右上角、耗时单独 absolute 在右边，两者都对不齐正文；
  // 现在统一收进正文下方的 .msg-foot。复制从文字改 Lucide 图标
  // （2026-11-08 用户口径：脚注要简洁，能图标就别文字），反馈用图标互换。
  let foot = null;
  if (role === "assistant") {
    foot = document.createElement("div");
    foot.className = "msg-foot";
    wrap.append(foot);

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
        const parts = [...wrap.querySelectorAll(":scope > .flow > .body, :scope > .body")]
          .map((seg) => seg.innerText)
          .filter(Boolean);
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

    // 「从这里分支」：只在有正文的回答、且这一屏支持分支时出现（空壳 / 群 / task 不挂）。
    if (text.trim() && canBranchHere()) {
      const branch = document.createElement("button");
      branch.type = "button";
      branch.className = "branch-btn";
      branch.setAttribute("aria-label", "从这里分支");
      branch.innerHTML = ICON_BRANCH;
      branch.addEventListener("click", async () => {
        if (branch.disabled) return;
        branch.disabled = true;
        try {
          const id = wrap.dataset.messageId || (await resolveMessageId(wrap));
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
    // `done` 到了由 composer-send 调 stampMessageClock 落笔。
    clock = document.createElement("time");
    clock.className = "msg-clock";
    clock.hidden = true;
    foot.append(clock);
    const clockAt = Number(options.clockAt);
    if (Number.isFinite(clockAt) && clockAt > 0) setMessageClock(clock, clockAt);
  }

  // 前插历史（2026-11-13 上滑加载）走 `options.parent`：先渲进 DocumentFragment 再整体插进
  // thread 顶部，避免逐条 prepend 把顺序弄反；fragment 里也不触发自动滚底。
  (options.parent || el.thread).append(wrap);
  updateHomeMode();
  if (!options.parent && state.stick) scrollToEnd();
  return { root: wrap, body, foot, clock };
}

/**
 * 回答的收尾时刻（2026-11-17）：流式期间只有开始时间，拿到 `done` 才补上"几点答完"。
 * 幂等——重放 / 补帧重复调用只是把同一个值再写一遍。
 */
function stampMessageClock(root, at = Date.now()) {
  const clock = root?.querySelector(".msg-clock") ?? null;
  return setMessageClock(clock, at);
}

/* 来信正文展开 / 收起（2026-11-25）：折叠态靠 .letter-body.is-collapsed 的
 * max-height:1.65em 直切，没有过渡。这里走 WAAPI 只动 max-height 与必要的 inline overflow，
 * 结束后清掉 inline 回 CSS 原样；is-collapsed 仍管业务判定，动画不改变它。
 * 不收 opacity：折叠态留着首行，淡出再淡入会让那行闪一下。
 * letterGens 按节点各记代际：一页可以同时有多封来信，模块级单计数器会让先展开的那封
 * 被后来的打断；收起动画晚到也不能把已经重新展开的正文收回去。 */
const letterGens = new WeakMap();

/** 折叠态那一行的高度：CSS 写的是 max-height:1.65em，em 按本元素字号解析，
 *  所以像素等价是 fontSize × 1.65（不是 lineHeight × 1.65——那会到约 1.65 行，
 *  动画收完再加 class 时还会往上跳一截）。 */
function collapsedLineHeight(body) {
  const fontSize = parseFloat(getComputedStyle(body).fontSize);
  return Math.round((Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 13.5) * 1.65);
}

function animateLetterBody(body, open) {
  if (!body) return;
  body.getAnimations().forEach((animation) => animation.cancel());
  const mine = (letterGens.get(body) || 0) + 1;
  letterGens.set(body, mine);
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (open) {
    body.classList.remove("is-collapsed");
    if (reduce) {
      body.style.maxHeight = "";
      body.style.overflow = "";
      return;
    }
    const collapsed = collapsedLineHeight(body);
    const height = body.scrollHeight;
    body.style.overflow = "hidden";
    const animation = body.animate(
      [{ maxHeight: `${collapsed}px` }, { maxHeight: `${height}px` }],
      { duration: 200, easing: "cubic-bezier(0,0,.2,1)" },
    );
    animation.finished.catch(() => {}).then(() => {
      if (mine !== letterGens.get(body)) return;
      body.style.maxHeight = "";
      body.style.overflow = "";
    });
    return;
  }
  if (reduce) {
    body.classList.add("is-collapsed");
    return;
  }
  const collapsed = collapsedLineHeight(body);
  const height = body.scrollHeight; // 展开态 max-height 是 none / auto，量内容高度
  body.style.overflow = "hidden";
  const animation = body.animate(
    [{ maxHeight: `${height}px` }, { maxHeight: `${collapsed}px` }],
    { duration: 160, easing: "cubic-bezier(.4,0,1,1)", fill: "forwards" },
  );
  animation.finished.catch(() => {}).then(() => {
    if (mine !== letterGens.get(body)) return;
    body.classList.add("is-collapsed");
    body.style.maxHeight = "";
    body.style.overflow = "";
  });
}

/* ── 来信（2026-11-15 作者标记方案 §3.3）──────────────────
   同事递来的话不是"我说的话"：不占右侧气泡，收成左侧一张卡——抬头写清是谁发来的
   （名字 · 领域），正文默认只露首行，点开看全文。与 cindy 的 botLetter 同一套口径：
   右侧只代表主人本人或替主人发的输入。卡片不带 .msg.user，所以没有编辑重发入口。 */

function mountLetter(root, body, author, at) {
  const card = document.createElement("div");
  card.className = "letter-card";

  const meta = document.createElement("div");
  meta.className = "letter-meta";
  const from = document.createElement("span");
  from.className = "letter-from";
  const name = String(author.name || "执事");
  if (author.kind === "worker") {
    from.textContent = name ? `工人 · ${name} 发来` : "工人发来";
  } else if (author.kind === "background") {
    from.textContent = `${name || "后台任务"} 发来`;
  } else if (author.kind === "chief") {
    // 总管派活不是执事递话（2026-12-01）：以前一律套「执事「总管」发来」，
    // 把总管写成了执事。总管会话只有这一个身份，抬头直写「总管 发来」。
    from.textContent = "总管 发来";
  } else {
    from.textContent = author.domain
      ? `执事「${name}」· ${author.domain} 发来`
      : `执事「${name}」发来`;
  }
  meta.append(from);
  const clock = letterClock(at);
  if (clock) {
    const when = document.createElement("time");
    when.className = "letter-when";
    when.dateTime = new Date(at).toISOString();
    when.textContent = clock;
    meta.append(when);
  }
  card.append(meta);

  body.classList.add("letter-body");
  const text = body.textContent || "";
  const lineCount = text.split("\n").filter((line) => line.trim()).length;
  // 只有一行且不长：原样摊开，不为了"看起来像卡片"硬加一个展开按钮
  const collapsible = lineCount > 1 || text.length > 140;
  if (collapsible) body.classList.add("is-collapsed");
  card.append(body);

  if (collapsible) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "letter-toggle";
    toggle.textContent = "展开全文";
    // 展开态由闭包自己记：收起动画期间 is-collapsed 还没加上，拿 class 判会把
    // 连点两下读成“再收起一次”。
    let expanded = false;
    const setOpen = (open) => {
      expanded = open;
      animateLetterBody(body, open);
      toggle.textContent = open ? "收起" : "展开全文";
    };
    toggle.addEventListener("click", (event) => {
      event.stopPropagation();
      setOpen(!expanded);
    });
    card.addEventListener("click", () => setOpen(!expanded));
    card.append(toggle);
  }
  root.append(card);
}

/** 来信抬头的时刻（`14:32`）；时间戳缺失就不显示，不编一个数出来。 */
function letterClock(at) {
  if (!at) return "";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/* ── 用户消息的附件 / 编辑重发（2026-11-08 扫尾批 4a；2026-11-13 文件走路径）──
   附件在文字上方（2026-11-13 用户口径）：图片是缩略图（base64 data URL，点击开 lightbox），
   文件是「图标 + 名字 + 体积」小卡（只有路径，不预览内容）。 */

/** 文件卡图标（Lucide file），输入框与消息里共用 */
const ATT_FILE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>';

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function mountMessageAttachments(root, images, files) {
  if (!root) return;
  if (Array.isArray(images) && images.length > 0) {
    const host = document.createElement("div");
    host.className = "msg-images";
    for (const image of images) {
      if (!image || !image.data) continue;
      const img = document.createElement("img");
      img.src = `data:${image.mimeType || "image/png"};base64,${image.data}`;
      img.alt = "图片";
      img.loading = "lazy";
      img.addEventListener("click", () => openLightbox(img.src));
      host.append(img);
    }
    if (host.children.length) root.append(host);
  }
  if (Array.isArray(files) && files.length > 0) {
    const host = document.createElement("div");
    host.className = "msg-files";
    for (const file of files) {
      if (!file || !file.name) continue;
      const card = document.createElement("div");
      card.className = "msg-file";
      const icon = document.createElement("span");
      icon.innerHTML = ATT_FILE_ICON;
      const main = document.createElement("span");
      main.className = "msg-file-main";
      const name = document.createElement("span");
      name.className = "msg-file-name";
      name.textContent = file.name;
      const meta = document.createElement("span");
      meta.className = "msg-file-meta";
      meta.textContent =
        [file.mimeType, formatBytes(file.bytes)].filter(Boolean).join(" · ") || "文件";
      main.append(name, meta);
      card.append(icon, main);
      host.append(card);
    }
    if (host.children.length) root.append(host);
  }
}

function userActionsOf(root) {
  let actions = root.querySelector(":scope > .msg-user-actions");
  if (!actions) {
    actions = document.createElement("div");
    actions.className = "msg-user-actions";
    root.prepend(actions);
  }
  return actions;
}

/**
 * 把「编辑」入口挂到**最后一条**用户消息上（其它历史消息不提供，方案登记的刻意没有）。
 * 会话切换 / 每轮发送后各刷一次；能力开关关着时一个都不渲染。
 */
function syncEditEntry() {
  for (const button of el.thread.querySelectorAll(".msg-edit")) button.remove();
  if (!state.capabilities.editResend) return;
  const users = el.thread.querySelectorAll(".msg.user");
  const last = users[users.length - 1];
  if (!last) return;
  const actions = userActionsOf(last);
  if (actions.querySelector(".msg-edit")) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "msg-edit";
  button.textContent = "编辑";
  button.addEventListener("click", () => void startEditing(last));
  actions.append(button);
}

/**
 * 现场刚发出去的消息没有 messageId（SSE 不带它，契约没动）。点编辑 / 分支时再拉一次历史，
 * 按"从末尾对齐"把 id 写回对风气泡——limit 截断的是最早的部分，末尾一定对得上。
 * 2026-11-17 批3b：从"只回填 user"扩成按角色回填（user / assistant 各自对齐）；
 * `.msg.letter`（来信）不是 `.msg.user`、且来信本身没有 id，两边自然排除。
 */
async function resolveMessageId(root) {
  const conversationId = state.conversationId;
  if (!conversationId) return "";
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

async function startEditing(root) {
  if (state.sending) {
    toast("等这一轮结束再改");
    return;
  }
  const conversationId = state.conversationId;
  if (!conversationId) return;
  const text = (root.querySelector(":scope > .body")?.textContent || "").trim();
  const messageId = root.dataset.messageId || (await resolveMessageId(root));
  if (!messageId) {
    toast("这条消息暂时定位不到，刷新页面后再试");
    return;
  }
  openInlineEditor(root, text, messageId);
}

function openInlineEditor(root, text, messageId) {
  if (root.querySelector(":scope > .msg-editor")) return;
  const body = root.querySelector(":scope > .body");
  const images = root.querySelector(":scope > .msg-images");
  const files = root.querySelector(":scope > .msg-files");
  const actions = root.querySelector(":scope > .msg-user-actions");
  if (body) body.hidden = true;
  if (images) images.hidden = true;
  if (files) files.hidden = true;
  if (actions) actions.hidden = true;

  const editor = document.createElement("div");
  editor.className = "msg-editor";
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("aria-label", "编辑这条消息");
  const bar = document.createElement("div");
  bar.className = "msg-editor-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "取消";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "primary";
  save.textContent = "改并重发";
  bar.append(cancel, save);
  editor.append(area, bar);
  root.append(editor);
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
  if (state.stick) scrollToEnd();

  const close = () => {
    editor.remove();
    if (body) body.hidden = false;
    if (images) images.hidden = false;
    if (files) files.hidden = false;
    if (actions) actions.hidden = false;
  };
  cancel.addEventListener("click", close);
  area.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
      return;
    }
    // Ctrl/⌘+Enter 提交（与 composer 的"带修饰键发送"同习惯）；裸 Enter 留给换行
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      save.click();
    }
  });
  save.addEventListener("click", () => {
    const next = area.value.trim();
    if (!next) return;
    if (next === text) {
      close();
      return;
    }
    save.disabled = true;
    cancel.disabled = true;
    save.textContent = "重发中…";
    void submitEdit(messageId, next, { save, cancel });
  });
}

/**
 * 提交编辑重发。成功 = 202 + 新 conversationId：立刻切过去（老会话原样留在列表里），
 * 再等这一轮落库把回答补上。
 */
async function submitEdit(messageId, text, ui) {
  const conversationId = state.conversationId;
  try {
    const response = await request(
      `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/edit`,
      { method: "POST", body: JSON.stringify({ messageId, text }) },
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.conversationId) {
      const why =
        data.message ||
        (response.status === 404
          ? "编辑重发未开启（AGENT_EDIT_RESEND=false）"
          : response.status === 409
            ? "这一轮还在跑，等它结束再改"
            : `改不了：HTTP ${response.status}`);
      toast(why);
      ui.save.disabled = false;
      ui.cancel.disabled = false;
      ui.save.textContent = "改并重发";
      return;
    }
    await openConversation(data.conversationId);
    // 新会话要立刻出现在侧栏里（与发送路径的 start 帧同一做法）
    void loadChats();
    await waitEditedTurn(data.conversationId);
  } catch (error) {
    ui.save.disabled = false;
    ui.cancel.disabled = false;
    ui.save.textContent = "改并重发";
    toast(`改不了：${error.message}`);
  }
}

/**
 * 编辑重发后的回答是后台跑的（端点立刻 202），所以这里轮询回读：
 * 一出现新的 assistant 消息就整屏重读一次（工作过程/用量脚注都跟着补上）。
 * 轮询窗口 90s；期间按钮是「停止」，点了会走正常的 `POST .../stop`。
 */
async function waitEditedTurn(conversationId) {
  if (state.conversationId !== conversationId) return;
  setSending(true);
  const deadline = Date.now() + 90_000;
  try {
    while (Date.now() < deadline && state.conversationId === conversationId) {
      // 判据：最后一条 user 之后出现了 assistant。不按"条数变多"判——
      // 分叉历史本身就带旧回答，数数会把"还没开始"当成"已经答完"。
      const response = await request(
        `/api/v1/agent/chat/${encodeURIComponent(conversationId)}/messages?limit=200`,
        { cache: "no-store" },
      ).catch(() => null);
      if (response && response.ok) {
        const data = await response.json().catch(() => ({}));
        const messages = Array.isArray(data.messages) ? data.messages : [];
        const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
        const answered =
          lastUserIndex >= 0 &&
          messages.slice(lastUserIndex + 1).some((message) => message.role === "assistant");
        if (answered) {
          // 重答完成：同一条会话，显式 force 才重读新条目。
          await openChat(conversationId, { force: true });
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
      if (state.conversationId !== conversationId || state.stopRequested) return;
    }
  } finally {
    setSending(false);
  }
}

export { ATT_FILE_ICON, addMessage, clearThread, formatBytes, hideEmpty, mountMessageAttachments, openInlineEditor, resolveMessageId, stampMessageClock, startEditing, submitEdit, syncEditEntry, userActionsOf, waitEditedTurn };
