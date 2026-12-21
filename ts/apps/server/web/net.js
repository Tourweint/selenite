/**
 * 令牌 / 网络请求 / 状态灯
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { openChat } from "./chat-open.js";
import { loadChats } from "./chats-list.js";
import { KEY_TOKEN, el } from "./dom.js";
import { syncPartnerDots } from "./partners-status.js";
import { refreshProjectPill } from "./project-modal.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, parseRequestInit } from "./request-timeout.js";
import { applyRoute, currentRoute, noteRouteChange } from "./route.js";
import { state } from "./state.js";

/* ── 令牌 ─────────────────────────────────────────────── */

// 壳会把令牌带在 URL 上（?token=），读一次就存起来并从地址栏抹掉。
function readToken() {
  const url = new URL(location.href);
  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
  const fromUrl = url.searchParams.get("token") || hash.get("token");
  if (fromUrl) {
    localStorage.setItem(KEY_TOKEN, fromUrl);
    url.searchParams.delete("token");
    url.hash = "";
    history.replaceState(null, "", url.toString());
    return fromUrl;
  }
  return localStorage.getItem(KEY_TOKEN) || "";
}

function showGate(message) {
  setStatus("waiting", "需要令牌");
  if (message) {
    el.gateErr.textContent = message;
    el.gateErr.hidden = false;
  }
  if (!el.gate.hidden) return;
  el.gate.hidden = false;
  el.gateInput.value = "";
  el.gateInput.focus();
}

// 页面已经开着的时候再补一个 #token= 只是改 hash，不会重新加载模块。
// 监听一次，别让人以为"贴了没反应"。
window.addEventListener("hashchange", () => {
  // go() 自己写 hash 时已经同步推进过世代；其余 hashchange（后退/前进/手改）都要推进。
  if (state.selfNavHash && state.selfNavHash === location.hash) {
    state.selfNavHash = "";
  } else {
    state.selfNavHash = "";
    noteRouteChange();
  }
  const next = readToken();
  if (next && next !== state.token) {
    state.token = next;
    void checkHealth();
    void loadChats();
    if (state.conversationId) void openChat(state.conversationId, { force: true });
  }
  applyRoute();
  // 设置页可能刚改过工作区/项目，回到对话页顺带把侧栏项目区补齐
  if (currentRoute() === "chat") void refreshProjectPill();
});

el.gateForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = el.gateInput.value.trim();
  if (!value) return;
  state.token = value;
  localStorage.setItem(KEY_TOKEN, value);
  el.gate.hidden = true;
  el.gateErr.hidden = true;
  checkHealth();
  void loadChats();
  void refreshProjectPill();
  if (state.conversationId) void openChat(state.conversationId, { force: true });
});

/* ── 网络 ─────────────────────────────────────────────── */

function authHeaders(extra) {
  const headers = { ...(extra || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  return headers;
}

/* 请求超时（2026-12-08，2026-12-20 加可选 timeoutMs）：此前是裸 fetch，服务没响应时 promise 永远挂着。
 * 首次 checkHealth 卡在启动链的 await 上 → 后面的 8 秒轮询根本没注册，
 * 左下角永久停在「连接中」。缺省 5 秒只覆盖「连上 + 拿到响应头」；流式响应的 body
 * 在响应头到齐后就交还给调用方，长连接不会被这次超时打断。
 * 慢接口（拆解生成 30s / 确认建票）可在 init.timeoutMs 单独传，缺省仍 5000ms。 */

async function request(path, init = {}) {
  // 调用方可传 timeoutMs 覆盖（2026-12-12：执行器 probe 要 spawn 慢 CLI，
  // Qoder 冷启动约 120 秒；默认 5 秒会在服务端还在读清单时就把前端截断）。
  // 拆参数规则走 proud 抽出的纯函数（2026-12-20 `parseRequestInit`），校验口径仍在这里：
  // 非有限 / <=0 一律回落 5000ms，别把 0 当"永不超时"。
  const { timeoutMs, fetchInit } = parseRequestInit(init);
  const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, limitMs);
  const callerSignal = fetchInit.signal;
  const relayAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", relayAbort, { once: true });
  }
  try {
    const response = await fetch(path, {
      ...fetchInit,
      signal: controller.signal,
      headers: authHeaders({
        ...(fetchInit.body ? { "Content-Type": "application/json" } : {}),
        ...(fetchInit.headers || {}),
      }),
    });
    if (response.status === 403) {
      // 手里根本没有令牌，和「令牌被拒」是两件事，别混成同一句话。
      showGate(state.token ? "这个令牌没被接受。" : "");
      throw new Error("forbidden");
    }
    return response;
  } catch (error) {
    // 超时按普通网络错误抛出（checkHealth 的 catch 只看 message !== "forbidden"）。
    if (timedOut) throw new Error("request timeout");
    throw error;
  } finally {
    clearTimeout(timer);
    // 调用方的 signal 监听不摘：响应头之后可能还要用它中断流式 body（当前没有
    // 调用方传 signal，这里按 fetch 的原始语义保留，别把后路堵死）。
  }
}

/* ── 状态灯 ───────────────────────────────────────────── */

/* ── 重新连接（2026-12-08）───────────────────────────────
 * 页面内统一的「重新连接」入口：桌面壳里先让壳把本地服务拉起来（运行时健康时
 * Shell.StartRuntime 立即返回），再整页刷新；浏览器里只剩刷新。
 *
 * 回滚：localStorage["lifediary.reconnectUi"] === "off" 时不渲染三处新入口
 *（状态灯不可点、☰ 菜单不显示该项、断线横幅不带按钮）。超时 / 轮询 / 启动兜底
 * 是 bug 修复，不随这个开关回滚。
 */
const KEY_RECONNECT_UI = "lifediary.reconnectUi";
// 壳里冷启动服务通常 10–25 秒（见设置 → 连接页）；再久就说明壳没接上，照样刷新。
const SHELL_START_TIMEOUT_MS = 20000;

function reconnectUiEnabled() {
  try {
    return localStorage.getItem(KEY_RECONNECT_UI) !== "off";
  } catch {
    return true;
  }
}

let reconnecting = false;

/** 执行期把三处入口一起禁掉（壳里拉服务可能要十几秒，防连点）。 */
function markReconnecting() {
  document.documentElement.classList.add("reconnecting");
  for (const node of document.querySelectorAll("[data-reconnect]")) {
    if (node instanceof HTMLButtonElement) node.disabled = true;
    node.setAttribute("aria-busy", "true");
  }
}

/** 桌面壳里让壳拉起本地服务；失败 / 超时都不拦着刷新——刷新本身就是再试一次。 */
async function ensureRuntimeForReconnect() {
  const call = window.mygo?.call;
  if (typeof call !== "function") return;
  try {
    const start = Promise.resolve(call.call(window.mygo, "Shell.StartRuntime")).catch(() => {});
    await Promise.race([
      start,
      new Promise((resolve) => setTimeout(resolve, SHELL_START_TIMEOUT_MS)),
    ]);
  } catch {
    /* 老壳没这个方法 / 同步抛错：吞掉，走刷新兜底 */
  }
}

async function reconnect() {
  if (reconnecting) return;
  reconnecting = true;
  markReconnecting();
  try {
    let inShell = false;
    try {
      inShell = typeof window.isMyGo === "function" && Boolean(window.isMyGo());
    } catch {
      inShell = false;
    }
    if (inShell) await ensureRuntimeForReconnect();
  } finally {
    location.reload();
  }
}

/** 按回滚开关布置三处入口。只在模块加载时跑一次（改 localStorage 后刷新生效）。 */
function applyReconnectUi() {
  const enabled = reconnectUiEnabled();
  if (el.status instanceof HTMLButtonElement) {
    el.status.disabled = !enabled;
    if (enabled) {
      el.status.title = "重新连接";
      el.status.setAttribute("aria-label", "重新连接");
    } else {
      el.status.removeAttribute("title");
      el.status.removeAttribute("aria-label");
    }
  }
  const menuItem = document.querySelector('#menu-pop [data-action="reconnect"]');
  if (menuItem) menuItem.hidden = !enabled;
}

el.status?.addEventListener("click", () => void reconnect());
applyReconnectUi();

/* ── 连接横幅（2026-11-25）───────────────────────────────
 * 用户口径：网断了、它自动重连，界面上什么提示都没有。
 * 这里给一条全站固定的提示：断开时说明"正在自动重连"，回来后报一句"已重新连接"。
 * 不替代侧栏状态点，只是让这件事在视野里有一句话（任何页面都看得到）。
 * 首次连接成功不弹横幅；只有"先连上过、后来断了"才提示。
 */
let everConnected = false;
// idle（还没连过 / 正常且没断过）| down（客户端断网）| retry（服务失联，重连中）| ok（已恢复）
let connState = "idle";
let connBannerTimer = 0;

function ensureConnBanner() {
  const existing = document.getElementById("connBanner");
  if (existing) return existing;
  const banner = document.createElement("div");
  banner.id = "connBanner";
  banner.className = "conn-banner";
  banner.setAttribute("role", "status");
  banner.setAttribute("aria-live", "polite");
  banner.hidden = true;
  const dot = document.createElement("span");
  dot.className = "conn-banner-dot";
  const text = document.createElement("span");
  text.className = "conn-banner-text";
  // 断线横幅里的「重新连接」（2026-12-08）：只在 down / retry 时露出，恢复态不带。
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "conn-banner-retry";
  retry.dataset.reconnect = "";
  retry.textContent = "重新连接";
  retry.setAttribute("aria-label", "重新连接");
  retry.hidden = true;
  retry.addEventListener("click", () => void reconnect());
  banner.append(dot, text, retry);
  document.body.append(banner);
  return banner;
}

function showConnBanner(kind, text, hideAfter = 0) {
  const banner = ensureConnBanner();
  clearTimeout(connBannerTimer);
  banner.dataset.kind = kind;
  banner.querySelector(".conn-banner-text").textContent = text;
  const retry = banner.querySelector(".conn-banner-retry");
  if (retry) retry.hidden = !(reconnectUiEnabled() && (kind === "down" || kind === "retry"));
  banner.hidden = false;
  if (hideAfter > 0) {
    connBannerTimer = setTimeout(() => {
      banner.hidden = true;
    }, hideAfter);
  }
}

function offlineNow() {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

// 浏览器自己的在线事件先到一步：不等 8 秒轮询，立刻把话说出来。
window.addEventListener("offline", () => {
  if (!everConnected) return;
  // 用户自己停的服务：断网提示会跟"已停止"打架（同 checkHealth 的口径）。
  if (document.body.dataset.runtime === "stopped") return;
  connState = "down";
  showConnBanner("down", "网络已断开，正在等待恢复…");
  setStatus("off", "网络断开");
});

window.addEventListener("online", () => {
  if (!everConnected) return;
  if (document.body.dataset.runtime === "stopped") return;
  connState = "retry";
  showConnBanner("retry", "网络已恢复，正在重新连接…");
  void checkHealth();
});

/** 展开侧栏的状态点（唯一的服务状态灯，2026-11-08 收起态的点退役；
 *  收起轨道齿轮的 data-tip 兜底 2026-11-13 一并退役——悬停说明文字全部不挂）。 */
function setStatus(stateName, text) {
  el.status.dataset.state = stateName;
  el.statusText.textContent = text;
}

async function checkHealth() {
  // 用户自己停的（2026-11-07）：别再每 8 秒把状态灯刷成"服务离线"并弹错误，
  // 那是我们的操作结果，不是故障。启动/刷新后 body 上没有这个标记，自然恢复轮询。
  if (document.body.dataset.runtime === "stopped") return false;
  try {
    const response = await request("/healthz", { cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    const info = await response.json();
    state.serviceOk = true;
    everConnected = true;
    // 之前报过断（down / retry）才提示恢复；首屏连接成功不弹横幅。
    if (connState === "down" || connState === "retry") {
      connState = "ok";
      showConnBanner("ok", "已重新连接", 2400);
    }
    // 门开着的时候别把状态灯改回"在线"——那会跟"需要令牌"自相矛盾。
    if (el.gate.hidden) {
      setStatus("ok", info.llm === "mock" ? "已连接 · mock" : "已连接");
    }
    syncPartnerDots();
    return true;
  } catch (error) {
    if (error.message !== "forbidden") {
      state.serviceOk = false;
      if (everConnected) {
        const kind = offlineNow() ? "down" : "retry";
        // 状态没变就不重复弹（轮询 8 秒一次，别让横幅一直重播入场动画）。
        if (connState !== kind) {
          showConnBanner(
            kind,
            kind === "down" ? "网络已断开，正在等待恢复…" : "与服务的连接中断，正在自动重连…",
          );
        }
        connState = kind;
      }
      setStatus("off", offlineNow() ? "网络断开" : "服务离线");
      syncPartnerDots();
    }
    return false;
  }
}

export { authHeaders, checkHealth, readToken, reconnect, reconnectUiEnabled, request, setStatus, showGate };
