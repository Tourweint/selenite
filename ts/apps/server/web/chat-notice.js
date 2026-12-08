/**
 * 文件变更汇总 / 提示与错误 / 用量 / 桌面通知
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { loadOlderMessages, openConversation } from "./chat-open.js";
import { send } from "./composer-send.js";
import { el } from "./dom.js";
import { chevSvg } from "./icons.js";
import { request } from "./net.js";
import { formatTokenCount } from "./providers.js";
import { currentRoute } from "./route.js";
import { state } from "./state.js";
import { openModal, toast } from "./ui-atoms.js";

/* ── 文件变更汇总（2026-11-10 批 33，学 ZCode ConversationFileSummaryPanel）──
 * ZCode 的形状：折叠行「改了 N 个文件 +A -B」，点开逐文件列表（路径 + 每文件 +/-）。
 * 数据源走现成的 edit/write 工具步骤（事件与历史 steps 都带 label=路径、diff），
 * 不新增存储、不动契约口径——工具事件这批起带 diff（纯增量），两边终于同一份事实。
 * 刻意没有：ZCode 的逐文件 diff 查看器与回退按钮——MyGo 没有 code viewer 与 rewind
 * 机制，完整改动在工作过程折叠区里点开 edit 步骤就能看，这里只做"动了哪些"的提示。
 */

/** 只认改文件的工具；read/bash 不算（bash 改的文件事件里没有路径，编不出来） */
const FILECHANGE_TOOLS = new Set(["edit", "write"]);

/** unified diff → +N / -M 行数：跳过文件头（+++ / ---），逐行数前缀 */
function diffStats(diff) {
  let add = 0;
  let del = 0;
  for (const line of String(diff || "").split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) add += 1;
    else if (line.startsWith("-")) del += 1;
  }
  return { add, del };
}

/** 一轮的文件变更收集器：按路径聚合（同一个文件改三次算一个文件、行数累加） */
function fileChangeCollector() {
  const map = new Map();
  return {
    add(name, label, diff) {
      if (!FILECHANGE_TOOLS.has(name) || !label) return;
      const entry = map.get(label) || { add: 0, del: 0 };
      const stats = diffStats(diff);
      entry.add += stats.add;
      entry.del += stats.del;
      map.set(label, entry);
    },
    /** 展开用的有序列表：按第一次动手的先后排（时间序，不按字母序） */
    list() {
      return [...map.entries()].map(([path, counts]) => ({ path, ...counts }));
    },
  };
}

/* 文件清单展开 / 收起（2026-11-25）：清单显隐靠 .fsum[data-open="1"] .fsum-files{display:flex}
 * 直切，没有过渡。改走 WAAPI：展开先把 dataset.open 置 1 让 display:flex 生效再量高度，
 * 收起要等动画跑到 0 才把 dataset.open 归 0；只动 height / opacity 与 inline overflow，
 * 结束后清掉回 CSS 原样。fsumGens 按 .fsum 节点各记代际——每条消息一张卡，
 * 模块级单计数器会让同页另一张卡的 .then 互相打断；收起动画晚到也不能把已重新展开的清单藏掉。 */
const fsumGens = new WeakMap();

function animateFsumFiles(box, list, open) {
  if (!box || !list) return;
  list.getAnimations().forEach((animation) => animation.cancel());
  const mine = (fsumGens.get(box) || 0) + 1;
  fsumGens.set(box, mine);
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (open) {
    box.dataset.open = "1";
    if (reduce) {
      list.style.height = "";
      list.style.overflow = "";
      list.style.opacity = "";
      return;
    }
    const height = list.scrollHeight;
    list.style.overflow = "hidden";
    const animation = list.animate(
      [{ height: "0px", opacity: "0" }, { height: `${height}px`, opacity: "1" }],
      { duration: 200, easing: "cubic-bezier(0,0,.2,1)" },
    );
    animation.finished.catch(() => {}).then(() => {
      if (mine !== fsumGens.get(box)) return;
      list.style.height = "";
      list.style.overflow = "";
      list.style.opacity = "";
    });
    return;
  }
  if (reduce) {
    box.dataset.open = "0";
    return;
  }
  const height = list.scrollHeight;
  list.style.overflow = "hidden";
  const animation = list.animate(
    [{ height: `${height}px`, opacity: "1" }, { height: "0px", opacity: "0" }],
    { duration: 160, easing: "cubic-bezier(.4,0,1,1)", fill: "forwards" },
  );
  animation.finished.catch(() => {}).then(() => {
    if (mine !== fsumGens.get(box)) return;
    box.dataset.open = "0";
    list.style.height = "";
    list.style.overflow = "";
    list.style.opacity = "";
  });
}

/**
 * 「改了 N 个文件」汇总卡：挂在正文下方、灰块之后。
 * 历史回读从 steps 收集（collectFileChangesFromSteps），形状与现场一致。
 */
function mountFileSummary(root, files) {
  if (!root || !files.length) return;
  const totalAdd = files.reduce((sum, file) => sum + file.add, 0);
  const totalDel = files.reduce((sum, file) => sum + file.del, 0);

  const box = document.createElement("section");
  box.className = "fsum";
  box.dataset.open = "0";

  const chevron = document.createElement("span");
  chevron.className = "fsum-chevron";
  // 2026-11-21（箭头统一批）：内联 SVG → chevSvg，旋转行为归 style-27
  chevron.innerHTML = chevSvg("chev");

  const title = document.createElement("span");
  title.className = "fsum-title";
  title.textContent = files.length === 1 ? "改了 1 个文件" : `改了 ${files.length} 个文件`;

  const nums = document.createElement("span");
  nums.className = "fsum-nums";
  if (totalAdd > 0) {
    const add = document.createElement("i");
    add.className = "fsum-add";
    add.textContent = `+${totalAdd}`;
    nums.append(add);
  }
  if (totalDel > 0) {
    const del = document.createElement("i");
    del.className = "fsum-del";
    del.textContent = `-${totalDel}`;
    nums.append(del);
  }

  const head = document.createElement("button");
  head.type = "button";
  head.className = "fsum-head";
  head.setAttribute("aria-expanded", "false");
  head.append(chevron, title, nums);

  const list = document.createElement("div");
  list.className = "fsum-files";
  for (const file of files) {
    const row = document.createElement("div");
    row.className = "fsum-file";
    const path = document.createElement("span");
    path.className = "fsum-path";
    path.textContent = file.path;
    row.append(path);
    if (file.add > 0) {
      const add = document.createElement("i");
      add.className = "fsum-add";
      add.textContent = `+${file.add}`;
      row.append(add);
    }
    if (file.del > 0) {
      const del = document.createElement("i");
      del.className = "fsum-del";
      del.textContent = `-${file.del}`;
      row.append(del);
    }
    list.append(row);
  }

  head.addEventListener("click", () => {
    // 意图以 aria-expanded 为准：收起动画跑完才把 dataset.open 归 0，那段时间里
    // dataset 还是 "1"，拿它判会把"再点一次展开"读成"继续收起"。
    const open = head.getAttribute("aria-expanded") !== "true";
    head.setAttribute("aria-expanded", String(open));
    animateFsumFiles(box, list, open);
  });

  box.append(head, list);
  root.append(box);
}

/** 历史回读的收集：从一条回答的 steps 里捞出 edit / write 步骤（与现场同口径） */
function collectFileChangesFromSteps(steps) {
  const collector = fileChangeCollector();
  for (const step of Array.isArray(steps) ? steps : []) {
    if (step && step.label) collector.add(step.name, step.label, step.diff);
  }
  return collector.list();
}

/** 错误行。`retryable` 时带「重试」——重发这条错误的最后一句话（批次一，2026-11-04） */
/**
 * 系统提示行（2026-11-07 消息即引导）。
 *
 * 只用于"这件事变了但你不需要看模型说话"：插话请求落到下一个边界、
 * 补充已受理之类。与 addError 分开的理由：它不是失败，不该染成红色，
 * 也不该被当成模型的正文进 markdown 渲染。
 */
function addNotice(text) {
  // 空 / 纯空白都不挂：否则会留下一枚没有字的胶囊（看起来像"空气泡"）。
  const content = String(text ?? "");
  if (!content.trim()) return null;
  const wrap = document.createElement("div");
  wrap.className = "msg notice";
  const body = document.createElement("div");
  body.className = "body";
  body.textContent = content;
  wrap.append(body);
  el.thread.append(wrap);
  if (state.stick) scrollToEnd();
  return wrap;
}

/**
 * 短驻留回执（2026-11-29）：插话「已受理」的那条 notice 只是交代这一刻发生了什么，
 * 展示几秒后淡出移除；失败 / 要人处理的回执不走这里，保持常驻。
 * 只作用于调用方传进来的那一条节点——addNotice 是公共函数，不给它加全局副作用，
 * 别的调用方（断流补帧、排队、错误说明）都不受影响。
 */
const NOTICE_LEAVE_MS = 5000;
const NOTICE_FADE_MS = 350;

function fadeNotice(node, delay = NOTICE_LEAVE_MS) {
  if (!node) return;
  setTimeout(() => {
    if (!node.isConnected) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      node.remove();
      return;
    }
    node.classList.add("is-leaving");
    let removed = false;
    const done = () => {
      if (removed) return;
      removed = true;
      node.remove();
    };
    node.addEventListener("transitionend", done, { once: true });
    // 节点被隐藏 / 过渡被系统跳过时 transitionend 不会来，兜底清掉
    setTimeout(done, NOTICE_FADE_MS + 120);
  }, delay);
}

function addError(text, opts = {}) {
  // 批 32（对齐 ZCode ChatErrorBanner）：错误不再插进消息流（流里一行红字
  // 会把正文挤乱、滚动跳位），改挂 composer 上方一张卡：一行摘要 +
  // 详情（弹窗）/ 复制 / 重试 / ×。opts.detail 为脱敏摘要，opts.code 稳定类别。
  showChatError({
    message: text,
    detail: opts.detail || "",
    retryable: Boolean(opts.retryable && state.lastUserText),
  });
}

/**
 * 错误卡（2026-11-10 批 32）：渲染 / 更新 composer 上方那张卡。
 * 一轮只留一张卡——同一轮里接连报错时后到的覆盖先到的（人在意的是最新一次）。
 * `retryPayload` 存「重试」要重发的那条话；切会话 / 发新消息时整卡退场。
 *
 * 2026-12-08：卡改成浮在输入框上方（CSS 负责位置），入场 / 退场由这里挂类：
 * - 只有「卡本来没显示」才播一次上浮淡入；同一轮覆盖更新时卡一直在屏上，
 *   不能每覆盖一次就重播（会闪）；
 * - 关闭时向下淡出，动画结束再真正 hidden + 清空（原来是一步隐藏）。
 *
 * 2026-12-08 会话错误持久化（方案 §2.3 / §2.7）：卡是**会话级状态**，服务端
 * `GET /messages` 会带回 `lastError`。因此：
 * - 卡记住自己是哪条会话的（`chatErrorOwner`），用户点 × 时按**那条会话**清服务端，
 *   不读 `state.conversationId`（那时可能已经切走）；
 * - 只有 × 这条路径清服务端；发新消息 / 收到 done / 切会话都只隐藏——
 *   服务端在 done 收尾时自己会清，重复打 DELETE 是多余的写。
 */
const CHAT_ERROR_EXIT_MS = 120;

let chatErrorExitTimer = 0;
let chatErrorExitCleanup = null;
/** 当前这张卡属于哪条会话（× 时按它清服务端；空 = 没有卡）。 */
let chatErrorOwner = "";
/** 同一会话的清除请求只打一次：连点 × / 重试按钮连点都复用同一个 Promise。 */
const chatErrorClears = new Map();

function cancelChatErrorExit() {
  if (chatErrorExitTimer) {
    clearTimeout(chatErrorExitTimer);
    chatErrorExitTimer = 0;
  }
  if (chatErrorExitCleanup) {
    const cleanup = chatErrorExitCleanup;
    chatErrorExitCleanup = null;
    cleanup();
  }
}

/**
 * 清服务端那条会话的持久错误（`DELETE .../last-error`，幂等）。
 * 失败静默：用户已经关掉了卡，再弹一句"清除失败"只会更吵；刷新后若又出现，
 * 那是服务端状态没清掉，属可接受降级（服务端 done 时还会再清一次）。
 */
function clearPersistedChatError(conversationId) {
  const id = String(conversationId || "");
  if (!id) return Promise.resolve(false);
  const inflight = chatErrorClears.get(id);
  if (inflight) return inflight;
  const task = request(`/api/v1/agent/chat/${encodeURIComponent(id)}/last-error`, {
    method: "DELETE",
  })
    .then((response) => response.ok)
    .catch(() => false)
    .finally(() => {
      chatErrorClears.delete(id);
    });
  chatErrorClears.set(id, task);
  return task;
}

function showChatError({
  message,
  detail = "",
  retryable = false,
  retryPayload = null,
  conversationId = "",
}) {
  const host = el.chatError;
  if (!host) return;
  // 卡属于哪条会话：显式传入优先，否则取当下正看着的这条。
  chatErrorOwner = String(conversationId || state.conversationId || "");
  // 退场途中来了新错误：取消退场，按「重新出现」播入场。
  const firstShow = host.hidden || host.classList.contains("is-leaving");
  cancelChatErrorExit();
  host.classList.remove("is-leaving");
  host.hidden = false;
  host.replaceChildren();
  if (firstShow) {
    host.classList.remove("is-entering");
    void host.offsetWidth; // 强制回流：重新挂同一个类才会重新播
    host.classList.add("is-entering");
  }

  const icon = document.createElement("span");
  icon.className = "chat-error-icon";
  icon.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="9"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>';

  const text = document.createElement("div");
  text.className = "chat-error-text";
  text.textContent = message || "出错了";

  const actions = document.createElement("div");
  actions.className = "chat-error-actions";
  const button = (label, onClick) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ghost chat-error-btn";
    b.textContent = label;
    b.addEventListener("click", onClick);
    actions.append(b);
    return b;
  };

  // 详情才进小窗（ZCode 的理由：内嵌展开会把消息区撑高、滚动跳动）
  if (detail) {
    button("详情", () => {
      openModal("错误详情", (body) => {
        const pre = document.createElement("pre");
        pre.className = "chat-error-detail";
        pre.textContent = detail;
        body.append(pre);
      });
    });
  }
  if (detail || message) {
    button("复制", async () => {
      const full = detail ? `${message}\n\n${detail}` : message;
      try {
        await navigator.clipboard.writeText(full);
        toast("已复制（不含密钥与上游地址）");
      } catch {
        toast("复制失败，手动选文本吧");
      }
    });
  }
  if (retryable) {
    button("重试", () => {
      // 用户明确要再试一次 = 这条错误不再是"当前状态"：本地隐藏 + 服务端清掉。
      // 新一轮若仍失败，服务端会写回一条新的 lastError，卡照样回来。
      dismissChatError({ clearServer: true });
      void send(retryPayload ?? state.lastUserText);
    });
  }
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "ghost chat-error-btn chat-error-close";
  dismiss.setAttribute("aria-label", "关闭");
  dismiss.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  // × = 用户主动关掉：服务端也要跟着清，否则刷新后同一张卡又冒出来（方案 §2.3）。
  dismiss.addEventListener("click", () => dismissChatError({ clearServer: true }));
  actions.append(dismiss);

  host.append(icon, text, actions);
}

/** 错误卡退场。切会话 / 发出新消息时调用——错误是"那一轮"的事，不追着人跑。 */
function hideChatError() {
  dismissChatError({ clearServer: false });
}

/**
 * 一轮正常收尾（收到 `done` 且 finishReason 不是 error）后的清理。
 *
 * 服务端在 done 时已经清掉 `lastError`（方案 §2.3），所以这里**只隐藏、不打 DELETE**：
 * 屏幕上的卡已经不是事实了，但请求清一个已经清空的东西只是多余的写。
 * 单独一个名字是为了让两条收尾链路（现场 `composer-send.js`、刷新续看 `live-turn.js`）
 * 一眼看出这是"服务端已清、本地跟上"，而不是用户关掉。
 */
function hideChatErrorAfterDone() {
  dismissChatError({ clearServer: false });
}

/**
 * 错误卡退场的唯一实现。
 *
 * `clearServer` 只给**用户主动关掉**（× / 重试）这条路径开：服务端是这条错误的事实源，
 * 用户说了"不看了"就得清，否则刷新后它又回来。切会话 / 发新消息 / 收到 done 一律只本地隐藏：
 * - 发新消息：服务端在 done 收尾时自己清（方案 §2.3 的「done 清除」）；
 * - 收到 done：同一条服务端事实已经清了，再打 DELETE 是多余的写；
 * - 切会话：清的是**上一条**会话的错误，用户并没有说"那条不看了"。
 */
function dismissChatError({ clearServer = false } = {}) {
  const host = el.chatError;
  const owner = chatErrorOwner;
  chatErrorOwner = "";
  if (clearServer && owner) void clearPersistedChatError(owner);
  if (!host || host.hidden || host.classList.contains("is-leaving")) return;
  const settle = () => {
    cancelChatErrorExit();
    host.classList.remove("is-leaving", "is-entering");
    host.hidden = true;
    host.replaceChildren();
  };
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    settle();
    return;
  }
  host.classList.remove("is-entering");
  host.classList.add("is-leaving");
  const onEnd = (event) => {
    if (event.target !== host || event.animationName !== "chatErrorSink") return;
    settle();
  };
  host.addEventListener("animationend", onEnd);
  chatErrorExitCleanup = () => host.removeEventListener("animationend", onEnd);
  // 节点被隐藏 / 过渡被系统跳过时 animationend 不会来，兜底清掉。
  chatErrorExitTimer = window.setTimeout(settle, CHAT_ERROR_EXIT_MS + 80);
}

/**
 * 消息级用时（批次一；2026-11-17 晚间改）：脚注里只留秒数，不再显示 token。
 * token 数对"这一轮等了多久"没有帮助，反而把 11px 的脚注撑成两截数字。
 * 与复制图标、收尾时刻同一行，三者都 hover 才出现。
 *
 * 两路数据源共用：现场那一轮给 `usage + 墙钟`，历史回读只给 `workMs`；
 * 现在只看墙钟——没有耗时就不挂这条。
 */
function attachUsage(root, _usage, ms) {
  const hasDuration = typeof ms === "number" && ms > 0;
  if (!root.isConnected || !hasDuration) return;
  const foot = root.querySelector(".msg-foot");
  if (!foot) return;
    let chip = foot.querySelector(".msg-usage");
    if (!chip) {
      chip = document.createElement("span");
      chip.className = "msg-usage";
      // 复制按钮 → 收尾时刻 → 用时。时刻是 2026-11-17 晚加的，插在复制后面；
      // 用时排在它后面，所以找时刻节点当锚，别再用 copy.nextSibling。
      const clock = foot.querySelector(".msg-clock");
      if (clock) clock.after(chip);
      else {
        const copy = foot.querySelector(".copy-btn");
        if (copy) copy.after(chip);
        else foot.prepend(chip);
      }
    }
  chip.textContent = `${(ms / 1000).toFixed(1)}s`;
}

function scrollToEnd() {
  el.scroll.scrollTop = el.scroll.scrollHeight;
}

/** 回到底部按钮（2026-11-16）：离底部超过一屏才露出来，点一下跳回最新。
 *  显隐挂在既有滚动监听上（同一份 distance，不另起监听）；首页态没有消息，永不显示。 */
const chatBackbottom = document.getElementById("chat-backbottom");

el.scroll.addEventListener("scroll", () => {
  const distance = el.scroll.scrollHeight - el.scroll.scrollTop - el.scroll.clientHeight;
  state.stick = distance < 80;
  if (chatBackbottom && el.viewChat?.dataset.home !== "1") {
    chatBackbottom.hidden = distance < 300;
  }
  // 滑到顶附近自动续上一页（2026-11-13 历史分页）。loadOlderMessages 自己挡重复请求，
  // 切会话/开关关着/已经到最早时它直接返回，不会打扰普通滚动。
  if (el.scroll.scrollTop < 120) void loadOlderMessages();
});

chatBackbottom?.addEventListener("click", () => {
  scrollToEnd();
  chatBackbottom.hidden = true;
});

/* ── 桌面通知（批次二，三时机：完成 / 出错 / 待你处理）──────
   静默判定是前置条件不是优化：窗口可见且正看着这个会话 → 不打扰
   （cindy notificationService 的口径）。开关在设置-服务分区，默认关。
   三时机过滤（2026-11-07 抽屉改造）：纯前端 localStorage，
   KEY_NOTIFY_TIMING = all | error | attention，默认 all（= 现行为）。
   maybeNotify 带 kind：all 放行全部；error 放行 error+attention；attention 只放行 attention。 */
const KEY_NOTIFY = "lifediary.notify";
const KEY_NOTIFY_TIMING = "lifediary.notify.timing";

function maybeNotify(title, body, convId, kind = "done") {
  if (localStorage.getItem(KEY_NOTIFY) !== "1") return;
  const timing = localStorage.getItem(KEY_NOTIFY_TIMING) || "all";
  if (timing === "attention" && kind !== "attention") return;
  if (timing === "error" && kind !== "error" && kind !== "attention") return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  if (
    document.visibilityState === "visible" &&
    convId &&
    convId === state.conversationId &&
    currentRoute() === "chat"
  ) {
    return;
  }
  const n = new Notification(title, { body: (body || "").slice(0, 120), tag: "lifediary" });
  n.addEventListener("click", () => {
    window.focus();
    // 通知点进来就是"我要看这条对话"：在群聊 / 任务页上收到通知也要真切过去，
    // 所以走 openConversation（先切路由再回读），不是只换背后的会话。
    if (convId && convId !== state.conversationId) void openConversation(convId);
    n.close();
  });
}

/** 上下文环形指示（2026-11-04 从顶栏搬进 composer 右下）：done 后与切会话时刷新；
    used / window 任一读不到就整块隐藏（维持原口径） */
const CTX_R = 8.25;
const CTX_C = 2 * Math.PI * CTX_R;

/* 上下文容量卡（2026-11-14，学 ZCode 的 chat.contextUsage 浮层）：
   环本身不摆数字，悬停/聚焦/点击时向上弹一张卡——顶部「已用 / 总量（占比）」，
   中间一条按构成分段的进度条，下面按字符占比列「这一窗里是什么在占地方」。
   构成来自服务端 /context 新增的 breakdown（按上下文实文计字符，口径同 ZCode）。 */
const CTX_SOURCE_LABEL = {
  messages: "消息",
  system_prompt: "系统提示词",
  skills: "技能",
  tool_prompt: "工具定义",
  tool_calls: "工具调用",
  tool_results: "工具结果",
};
let ctxPayload = null;
let ctxCard = null;
let ctxPinned = false;
let ctxFocused = false;
let ctxHovering = false;
let ctxVisible = false;
/* 渲染缓存（2026-11-26）：内容是「上一次拉回的 ctxPayload」，悬停只负责显隐，
 * 同一份 payload 不重画 DOM。旧的写法每次指针进来都 rebuild 一遍进度条和 legend，
 * 卡本身就抖；这也是用户说的「第二次不出现 / 卡」的温床。 */
let ctxRenderedPayload = null;
/* 悬停判定区（2026-11-26）：显示时量三个盒子（环盒 / 卡盒 / 缝隙盒），
 * 之后 pointermove 只做纯算术，不再靠 enter/leave 计时器接力。
 * 不能用一个并集外框：卡宽 320、以环为中心水平居中，环右侧的模型 pill 落在卡的
 * 横向范围里，指针右移时在环的纵向带上仍被判成「在区内」，卡就不收。
 * 三个盒子各管一块：环盒只外扩一点；卡盒就是卡本身；缝隙盒只补卡与环之间那条
 * 10px 竖缝，绝不向下延伸到环的纵向带，所以 pill 不在任何盒子里。 */
let ctxRegion = null;
const CTX_HIT_PAD_X = 5;
const CTX_HIT_PAD_Y = 6;

function ctxPct(used, windowSize) {
  return Math.min(100, Math.max(0, Math.round((used / windowSize) * 100)));
}

/** 构成百分比：先取整再用最大余数补足 100，避免 6 段各自四舍五入后合计 101%。 */
function ctxShares(items, total) {
  const raw = items.map((item) => (item.chars / total) * 100);
  const shares = raw.map((value) => Math.floor(value));
  let left = 100 - shares.reduce((sum, value) => sum + value, 0);
  const order = raw
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction);
  for (let index = 0; index < left; index += 1) {
    shares[order[index % order.length].index] += 1;
  }
  return shares;
}

function renderCtxCard(payload) {
  if (!ctxCard || !payload) return;
  const used = payload.used;
  const windowSize = payload.window;
  // measured=false = 这条会话还没有真实模型用量（新会话 / 只有播报条目）。
  // 环照画（空环），卡里如实写「尚未统计」，不编一个 0%。
  const measured = payload.measured !== false && typeof used === "number" && used > 0;
  const pct = measured ? (payload.pct ?? ctxPct(used, windowSize)) : 0;
  const breakdown = (payload.breakdown || []).filter((item) => item && item.chars > 0);
  const totalChars = breakdown.reduce((sum, item) => sum + item.chars, 0);
  const shares = totalChars > 0 ? ctxShares(breakdown, totalChars) : [];

  const usage = ctxCard.querySelector(".ctx-card-usage");
  usage.textContent = measured
    ? `${formatTokenCount(used)} / ${formatTokenCount(windowSize)}（${pct}%）`
    : `尚未统计 / ${formatTokenCount(windowSize)}`;
  ctxCard.querySelector(".ctx-bar-fill").style.width = `${Math.max(pct, pct > 0 ? 1.5 : 0)}%`;

  const fill = ctxCard.querySelector(".ctx-bar-fill");
  fill.replaceChildren();
  breakdown.forEach((item, index) => {
    const segment = document.createElement("span");
    segment.className = "ctx-seg";
    segment.style.width = `${(item.chars / totalChars) * 100}%`;
    segment.style.background = `var(--ctx-seg-${(index % 6) + 1})`;
    // 下面 legend 已经写了同一个标签与百分比；分段块不再挂 title，
    // 否则卡片里悬停又会冒一份浏览器默认框。
    fill.append(segment);
  });

  const legend = ctxCard.querySelector(".ctx-legend");
  legend.replaceChildren();
  breakdown.forEach((item, index) => {
    const row = document.createElement("li");
    const dot = document.createElement("span");
    dot.className = "ctx-dot";
    dot.style.background = `var(--ctx-seg-${(index % 6) + 1})`;
    const name = document.createElement("span");
    name.className = "ctx-name";
    name.textContent = CTX_SOURCE_LABEL[item.source] || "其他";
    const percent = document.createElement("span");
    percent.className = "ctx-percent";
    percent.textContent = shares[index] === 0 ? "＜1%" : `${shares[index] ?? Math.round((item.chars / totalChars) * 100)}%`;
    row.append(dot, name, percent);
    legend.append(row);
  });
  legend.hidden = breakdown.length === 0;
}

function placeCtxCard() {
  if (!ctxCard || ctxCard.hidden) return;
  const ring = el.ctxRing.getBoundingClientRect();
  const box = ctxCard.getBoundingClientRect();
  const gap = 10;
  let left = ring.left + ring.width / 2 - box.width / 2;
  left = Math.min(Math.max(8, left), window.innerWidth - box.width - 8);
  let top = ring.top - box.height - gap;
  // 上面放不下就翻到下面；两端都越界时贴住上边
  if (top < 8) top = Math.min(ring.bottom + gap, window.innerHeight - box.height - 8);
  ctxCard.style.left = `${Math.round(left)}px`;
  ctxCard.style.top = `${Math.round(top)}px`;
}

function ensureCtxCard() {
  if (ctxCard) return ctxCard;
  ctxCard = document.createElement("div");
  ctxCard.className = "ctx-card";
  ctxCard.setAttribute("role", "dialog");
  ctxCard.setAttribute("aria-label", "上下文容量");
  ctxCard.hidden = true;
  ctxCard.innerHTML = `
    <div class="ctx-card-head">
      <span class="ctx-card-title">上下文容量</span>
      <span class="ctx-card-usage"></span>
    </div>
    <div class="ctx-bar" aria-hidden="true"><div class="ctx-bar-fill"></div></div>
    <ul class="ctx-legend"></ul>`;
  document.body.append(ctxCard);
  return ctxCard;
}

/** 悬停判定区：三个盒子，命中任一即「在区内」（2026-11-26）。
 *  1) 环盒：#ctx-ring 的 rect 左右各外扩 CTX_HIT_PAD_X、上下各外扩 CTX_HIT_PAD_Y
 *     （与 .ctx-ring::before 的命中区同尺寸）；
 *  2) 卡盒：.ctx-card 的 border box，不外扩；
 *  3) 缝隙盒：只覆盖卡与环之间那 10px 视觉缝。卡在环上方时是 [卡.bottom, 环盒.top]，
 *     卡翻到下方时反过来是 [环盒.bottom, 卡.top]；横向取卡盒与环盒的并集。
 *     卡与环贴住/重叠时 top >= bottom，退化成空缝，直接不收录。
 *  缝隙盒刻意不覆盖环的纵向带：模型 pill 就在环右侧，一旦把那段补进来，指针右移到
 *  pill 上又会被判成「在区内」。 */
function measureCtxRegion() {
  const ringRect = el.ctxRing.getBoundingClientRect();
  const cardRect = ctxCard.getBoundingClientRect();
  const ring = {
    left: ringRect.left - CTX_HIT_PAD_X,
    right: ringRect.right + CTX_HIT_PAD_X,
    top: ringRect.top - CTX_HIT_PAD_Y,
    bottom: ringRect.bottom + CTX_HIT_PAD_Y,
  };
  const card = {
    left: cardRect.left,
    right: cardRect.right,
    top: cardRect.top,
    bottom: cardRect.bottom,
  };
  const boxes = [ring, card];
  const cardAbove = card.bottom <= ringRect.top;
  const gap = {
    left: Math.min(card.left, ring.left),
    right: Math.max(card.right, ring.right),
    top: cardAbove ? card.bottom : ring.bottom,
    bottom: cardAbove ? ring.top : card.top,
  };
  if (gap.top < gap.bottom) boxes.push(gap);
  return boxes;
}

function ctxPointInside(x, y) {
  const boxes = ctxRegion;
  if (!Array.isArray(boxes)) return false;
  return boxes.some((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
}

/** 卡的真身只受三件事驱动：钉住 / 键盘焦点 / 指针在判定区内。
 *  每次输入变化都按这三项重新结算一遍，没有计时器、没有异步收尾，
 *  所以「闪一下 / 第二次不出来」这类状态卡死从结构上不存在。 */
function syncCtxCard() {
  if (ctxPinned || ctxFocused || ctxHovering) showCtxCard();
  else hideCtxCard();
}

function showCtxCard() {
  if (!ctxPayload || ctxPayload.conv !== state.conversationId || el.ctxRing.hidden) return;
  ensureCtxCard();
  // 同一份 payload 不重画：显隐只是 hidden 开关，悬停不进渲染路径
  const payloadChanged = ctxRenderedPayload !== ctxPayload;
  if (payloadChanged) {
    renderCtxCard(ctxPayload);
    ctxRenderedPayload = ctxPayload;
  }
  const wasHidden = !ctxVisible;
  if (wasHidden) {
    ctxVisible = true;
    ctxCard.hidden = false;
    el.ctxRing.setAttribute("aria-expanded", "true");
  }
  // 内容变了高度会变、刚显示时量不到位置：这两种情况才重新摆位 + 重量判定框
  if (payloadChanged || wasHidden) {
    placeCtxCard();
    ctxRegion = measureCtxRegion();
  }
}

function hideCtxCard() {
  if (!ctxCard || !ctxVisible) return;
  ctxVisible = false;
  ctxRegion = null;
  ctxCard.hidden = true;
  el.ctxRing.setAttribute("aria-expanded", "false");
}

function toggleCtxCard() {
  if (ctxPinned) {
    // 再点一次 = 取消钉住并立即收：不等指针挪开（旧口径也是点了就收）
    ctxPinned = false;
    ctxFocused = false;
    ctxHovering = false;
    hideCtxCard();
    el.ctxRing.blur();
    return;
  }
  ctxPinned = true;
  syncCtxCard();
}

function onCtxPointerMove(event) {
  if (!ctxVisible || ctxPinned) return;
  const inside = ctxPointInside(event.clientX, event.clientY);
  if (inside === ctxHovering) return;
  ctxHovering = inside;
  syncCtxCard();
}

/* 外部点击 / Esc / 指针离开窗口：统一「三输入归零 + 立即收」。
   这里的收起是同步的，没有动画收尾，点了就一定收得掉。 */
function dismissCtxCard() {
  ctxPinned = false;
  ctxFocused = false;
  ctxHovering = false;
  hideCtxCard();
}

function mountCtxCard() {
  ensureCtxCard(); // 提前建好空壳：第一次悬停只做 hidden 开关，不在指针帧里建 DOM
  el.ctxRing.setAttribute("tabindex", "0");
  el.ctxRing.setAttribute("role", "button");
  el.ctxRing.setAttribute("aria-haspopup", "dialog");
  el.ctxRing.setAttribute("aria-expanded", "false");
  el.ctxRing.addEventListener("pointerenter", () => {
    ctxHovering = true;
    syncCtxCard();
  });
  el.ctxRing.addEventListener("focus", () => {
    ctxFocused = true;
    syncCtxCard();
  });
  el.ctxRing.addEventListener("blur", () => {
    ctxFocused = false;
    syncCtxCard();
  });
  el.ctxRing.addEventListener("click", toggleCtxCard);
  el.ctxRing.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleCtxCard();
    } else if (event.key === "Escape") {
      dismissCtxCard();
      el.ctxRing.blur();
    }
  });
  document.addEventListener("pointermove", onCtxPointerMove);
  document.addEventListener("pointerdown", (event) => {
    if (!ctxVisible) return;
    if (el.ctxRing.contains(event.target) || ctxCard.contains(event.target)) return;
    dismissCtxCard();
  });
  // 指针整个离开窗口：mouseleave 不冒泡，挂在 <html> 上收这一种情况
  document.documentElement.addEventListener("pointerleave", () => {
    if (!ctxVisible) return;
    ctxHovering = false;
    syncCtxCard();
  });
  // 只在 resize 时重新摆位：环在固定位置的 composer 里，页面纵向滚动不会带跑它；
  // 旧版本用 capture 监听 scroll，聊天区自动滚动每帧都会触发一次量测（强制布局），
  // 悬停时发卡会跟着掉帧（2026-11-26 性能收口）。
  window.addEventListener("resize", () => {
    if (!ctxVisible) return;
    placeCtxCard();
    ctxRegion = measureCtxRegion();
  });
}

/**
 * 拉取这个会话的上下文占用并画环（2026-11-24 常显口径）。
 *
 * - 只要服务端给得出窗口（window）就画：还没有真实用量（新会话 / 只有 `lifediary.say`
 *   播报）时画空环，卡里写「尚未统计」，不再整块消失。
 * - 读取失败不撤已有画面：同一会话的旧数值留着；换会话后第一拉失败才真隐藏。
 * - 网络抖动重试一次（700ms），服务端 404/500 由下方分支处理，不进重试。
 */
async function syncCtxMeter(stillCurrent = () => true, retries = 1) {
  const convId = state.conversationId;
  if (!stillCurrent()) return;
  if (!convId || currentRoute() !== "chat") {
    el.ctxRing.hidden = true;
    ctxPayload = null;
    dismissCtxCard();
    return;
  }
  try {
    const response = await request(
      `/api/v1/agent/chat/${encodeURIComponent(convId)}/context`,
      { cache: "no-store" },
    );
    const data = await response.json();
    // 请求期间切了会话 / 路由：旧游标不许画到新会话上
    if (!stillCurrent() || state.conversationId !== convId) return;
    const windowSize = typeof data.window === "number" && data.window > 0 ? data.window : 0;
    if (!windowSize) {
      // 窗口本身读不到（mock / 未配置 / 模型目录缺失）：没有占比可画，维持旧口径整块隐藏。
      el.ctxRing.hidden = true;
      ctxPayload = null;
      dismissCtxCard();
      return;
    }
    const measured = typeof data.used === "number" && data.used > 0;
    const pct = measured
      ? Math.min(100, Math.max(0, Math.round((data.used / windowSize) * 100)))
      : 0;
    el.ctxFill.style.strokeDasharray = `${CTX_C}`;
    el.ctxFill.style.strokeDashoffset = `${CTX_C * (1 - pct / 100)}`;
    // 环边不摆数字（2026-11-13 拍板）；2026-11-14 起悬停不再用一句话浮签，
    // 改为「上下文容量」卡片（占比 + 构成 + 进度条，对齐 ZCode）：数字、构成都在卡里。
    ctxPayload = { ...data, used: measured ? data.used : null, window: windowSize, conv: convId, pct, measured };
    el.ctxRing.setAttribute(
      "aria-label",
      measured
        ? `上下文已用 ${formatTokenCount(data.used)} / ${formatTokenCount(windowSize)}`
        : `上下文尚未统计（窗口 ${formatTokenCount(windowSize)}）`,
    );
    // 阈值：<70% 中性灰；70–90% 警示；>90% 错误
    el.ctxRing.classList.toggle("warn", measured && pct >= 70 && pct <= 90);
    el.ctxRing.classList.toggle("danger", measured && pct > 90);
    el.ctxRing.classList.toggle("unmeasured", !measured);
    el.ctxRing.dataset.conv = convId;
    el.ctxRing.hidden = false;
    // 渲染跟着数据走，不跟着悬停走（2026-11-26）：新数据一到就在后台画好，
    // 悬停时只切 hidden；已经开着就按新高度重新摆位，指针在环上也能直接出卡。
    if (ctxRenderedPayload !== ctxPayload) {
      renderCtxCard(ctxPayload);
      ctxRenderedPayload = ctxPayload;
    }
    if (ctxVisible) {
      placeCtxCard();
      ctxRegion = measureCtxRegion();
    } else {
      syncCtxCard();
    }
  } catch {
    if (!stillCurrent() || state.conversationId !== convId) return;
    if (retries > 0) {
      setTimeout(() => {
        if (state.conversationId === convId && currentRoute() === "chat") {
          void syncCtxMeter(stillCurrent, retries - 1);
        }
      }, 700);
      return;
    }
    // 同一会话已经有画好的环：一次读失败不动它，免得看起来"时有时无"。
    if (el.ctxRing.dataset.conv === convId) return;
    el.ctxRing.hidden = true;
    ctxPayload = null;
    dismissCtxCard();
  }
}

export { CTX_C, CTX_R, FILECHANGE_TOOLS, KEY_NOTIFY, KEY_NOTIFY_TIMING, addError, addNotice, attachUsage, clearPersistedChatError, collectFileChangesFromSteps, diffStats, dismissChatError, dismissCtxCard, fadeNotice, fileChangeCollector, hideChatError, hideChatErrorAfterDone, maybeNotify, mountCtxCard, mountFileSummary, scrollToEnd, showChatError, syncCtxMeter };
