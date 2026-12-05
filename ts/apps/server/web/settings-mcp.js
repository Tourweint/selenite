/**
 * 设置 → 注入 → MCP（2026-11-30）
 *
 * 外部 MCP 服务（本机 stdio / 远程 Streamable HTTP）：列出、增删改、测试连接、
 * 从 Claude / Cursor 配置导入。配置整体 PUT `/api/v1/agent/mcp`；工具是注册期属性，
 * 保存后要重启服务才生效（`restartPending`）。
 *
 * 密钥口径（设计稿 §4）：GET 只回 `env` / `headers` 的掩码值 "***"；保存时原样
 * 回传 = 保留旧值，删掉一行 = 清掉这个 key。本页不把配置写进 localStorage，
 * 也不把配置打进日志。
 */

import { chevSvg } from "./icons.js";
import { attr, esc } from "./markdown.js";
import { request } from "./net.js";
import { openSecMenu } from "./sec-menu.js";
import { mountSegmented, sectionMarkup, syncSegmented, switchMarkup } from "./settings-atoms.js";
import { closeModal, openConfirm, openModal, toast } from "./ui-atoms.js";

const MCP_PATH = "/api/v1/agent/mcp";
const MCP_TEST_PATH = "/api/v1/agent/mcp/test";

/** 与服务端校验同口径：1–32 位小写字母 / 数字 / - / _，且不能是原型链上的 key。 */
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_IDS = new Set(["__proto__", "constructor", "prototype"]);

const STATUS_META = {
  ready: { label: "已连接", cls: "is-ok" },
  disabled: { label: "已停用", cls: "is-off" },
  "invalid-config": { label: "配置无效", cls: "is-bad" },
  "missing-env": { label: "缺少环境变量", cls: "is-bad" },
  timeout: { label: "连接超时", cls: "is-bad" },
  failed: { label: "连接失败", cls: "is-bad" },
  "not-loaded": { label: "尚未加载", cls: "is-off" },
  "no-tools": { label: "没有工具", cls: "is-warn" },
  truncated: { label: "工具已截断", cls: "is-warn" },
  "schema-simplified": { label: "参数已简化", cls: "is-warn" },
  unknown: { label: "状态未知", cls: "is-off" },
};

const state = {
  /** 正在 PUT；连点开关不叠请求。 */
  busy: false,
  servers: [],
  /** 至少成功读过一次：再进标签页先画缓存，不再把已读到的列表换成「读取中…」。 */
  loaded: false,
  restartPending: false,
  /** MCP_ENABLED=false 时服务端回 enabled:false；页面只提示，不阻止预配。 */
  enabled: true,
};

/** 每次读取 / 落盘配置都换一代；读响应回来时对不上就丢弃，避免旧数据盖掉刚保存的。 */
let payloadEpoch = 0;

/** 页面骨架：标题 + 顶部轻提示 + 状态 + 服务列表；技术入口收进底部「高级」（2026-12-05）。 */
function mcpMarkup() {
  return sectionMarkup(
    `<span data-tip="MCP 服务 = 外部的工具服务：本机命令或远程地址。工具和自带工具一样能被调用；保存后重启服务生效。">MCP 服务</span>`,
    `<p class="set-hint mcp-chat-hint">也可以在对话里让总管帮你加</p>
     <p class="set-hint" id="mcp-summary" hidden></p>
     <p class="set-hint mcp-pending" id="mcp-pending" hidden></p>
     <p class="set-hint is-error mcp-error" id="mcp-error" hidden></p>
     <div class="card mcp-card" id="mcp-card"><div class="use-loading">读取中…</div></div>
     <details class="settings-advanced mcp-advanced-entry">
       <summary>高级${chevSvg("chev")}</summary>
       <div class="settings-advanced-body">
         <button class="ghost" type="button" id="mcp-import" disabled>从 Claude / Cursor 配置导入</button>
         <button class="btn-primary" type="button" id="mcp-add" disabled>添加</button>
       </div>
     </details>`,
    "",
    // 2026-12-05：默认视图只留「刷新」（重读已配置服务与状态，不扫描本机）；
    // 添加 / 导入收进上面的「高级」。
    `<span class="mcp-head-actions">
       <button class="ghost mcp-refresh" type="button" id="mcp-refresh"
               data-tip="重新读取已配置的 MCP 服务与连接状态；不扫描本机安装包、不起新进程。">刷新</button>
     </span>`,
  );
}

/* ── 配置形状 ─────────────────────────────────────────── */

function toStringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function optionalNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function stringMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null || item === undefined) continue;
    out[key] = typeof item === "string" ? item : String(item);
  }
  return out;
}

/**
 * env / headers 只回掩码：优先用 `env` / `headers` 对象（值为 "***"），
 * 没有就按 `envKeys` / `headerKeys` 重建一份掩码。PUT 原样回传即保留旧值。
 */
function secretValuesOf(server, kind) {
  const map = stringMap(server?.[kind]);
  if (Object.keys(map).length) return map;
  const keys = Array.isArray(server?.[`${kind}Keys`]) ? server[`${kind}Keys`] : [];
  const out = {};
  for (const key of keys) {
    if (typeof key === "string" && key) out[key] = "***";
  }
  return out;
}

/** 一条 GET server → PUT 用的配置（只留配置文件该有的键，丢掉 status / toolCount 这类投影）。 */
function configOf(server) {
  const transport = server?.transport === "http" ? "http" : "stdio";
  const config = {
    transport,
    enabled: server?.enabled !== false,
    access: server?.access === "read" ? "read" : "write",
  };
  if (transport === "http") {
    config.url = typeof server?.url === "string" ? server.url : "";
    config.headers = secretValuesOf(server, "headers");
  } else {
    config.command = typeof server?.command === "string" ? server.command : "";
    config.args = toStringList(server?.args);
    const cwd = typeof server?.cwd === "string" ? server.cwd.trim() : "";
    if (cwd) config.cwd = cwd;
    config.env = secretValuesOf(server, "env");
  }
  const connect = optionalNumber(server?.connectTimeoutMs);
  if (connect !== null) config.connectTimeoutMs = connect;
  const call = optionalNumber(server?.callTimeoutMs);
  if (call !== null) config.callTimeoutMs = call;
  const includeTools = toStringList(server?.includeTools);
  if (includeTools.length) config.includeTools = includeTools;
  return config;
}

/** 整份配置（PUT 是整体替换：没动的 server 也要带上，掩码原样回传）。 */
function serverMap() {
  return Object.fromEntries(state.servers.map((server) => [server.id, configOf(server)]));
}

function serverById(id) {
  return state.servers.find((server) => server.id === id) || null;
}

function blankDraft() {
  return {
    isNew: true,
    originalId: "",
    id: "",
    enabled: true,
    transport: "stdio",
    command: "",
    args: [],
    cwd: "",
    env: {},
    url: "",
    headers: {},
    access: "write",
    connectTimeoutMs: "",
    callTimeoutMs: "",
    includeTools: [],
  };
}

function draftOfServer(server) {
  const config = configOf(server);
  return {
    isNew: false,
    originalId: server.id,
    id: server.id,
    enabled: config.enabled !== false,
    transport: config.transport === "http" ? "http" : "stdio",
    command: config.command || "",
    args: Array.isArray(config.args) ? config.args : [],
    cwd: config.cwd || "",
    env: secretValuesOf(server, "env"),
    url: config.url || "",
    headers: secretValuesOf(server, "headers"),
    access: config.access === "read" ? "read" : "write",
    connectTimeoutMs: config.connectTimeoutMs ?? "",
    callTimeoutMs: config.callTimeoutMs ?? "",
    includeTools: Array.isArray(config.includeTools) ? config.includeTools : [],
  };
}

/* ── 渲染 ─────────────────────────────────────────────── */

function applyPayload(data) {
  payloadEpoch += 1;
  state.servers = Array.isArray(data?.servers)
    ? data.servers.filter((server) => server && typeof server.id === "string" && server.id)
    : [];
  state.restartPending = data?.restartPending === true;
  state.enabled = data?.enabled !== false;
}

function toolTotal() {
  return state.servers.reduce((sum, server) => sum + (Number(server.toolCount) || 0), 0);
}

function shorten(text, limit) {
  const raw = String(text || "");
  return raw.length > limit ? `${raw.slice(0, limit)}…` : raw;
}

function rowHtml(server) {
  const enabled = server.enabled !== false;
  const statusKey = String(server.status || (enabled ? "unknown" : "disabled"));
  const status = STATUS_META[statusKey] || STATUS_META.unknown;
  const count = Number(server.toolCount) || 0;
  const error = typeof server.error === "string" ? server.error.trim() : "";
  const errorText = error
    ? ` · <span class="mcp-row-error" title="${attr(error)}">${esc(shorten(error, 72))}</span>`
    : "";
  return `<div class="mcp-row" data-mcp-row="${attr(server.id)}">
    <span class="mcp-dot ${status.cls}" role="img" aria-label="${attr(status.label)}" title="${attr(status.label)}"></span>
    <div class="mcp-row-main">
      <div class="mcp-row-head">
        <span class="mcp-name">${esc(server.id)}</span>
        <span class="mcp-transport">${server.transport === "http" ? "远程" : "本机"}</span>
      </div>
      <div class="mcp-row-meta">${esc(status.label)} · ${count} 个工具${errorText}</div>
    </div>
    ${switchMarkup(enabled, { label: `启用 ${server.id}`, attrs: `data-mcp-toggle="${attr(server.id)}"` })}
    <button class="mcp-dots" type="button" data-mcp-menu="${attr(server.id)}"
            aria-haspopup="menu" aria-expanded="false"
            aria-label="${attr(`「${server.id}」的更多操作`)}">⋯</button>
  </div>`;
}

function renderPage() {
  const card = document.getElementById("mcp-card");
  if (!card) return;
  const summary = document.getElementById("mcp-summary");
  if (summary) {
    summary.hidden = false;
    summary.textContent = state.enabled
      ? `MCP 服务 ${state.servers.length} 个，共 ${toolTotal()} 个工具`
      : "MCP 已关闭（MCP_ENABLED=false）；这里的配置保存后不会加载";
  }
  const pending = document.getElementById("mcp-pending");
  if (pending) {
    pending.hidden = !state.restartPending;
    pending.textContent = state.restartPending ? "已保存，重启服务生效" : "";
  }
  if (!state.servers.length) {
    // 2026-12-05 收口：添加入口统一进底部「高级」，空态只留指路文案（功能不删）。
    card.innerHTML = `<div class="use-empty">
      <div class="use-empty-title">还没有 MCP 服务</div>
      <div class="use-empty-hint">到下方「高级」里添加，或在对话里让总管帮你加。</div>
    </div>`;
    return;
  }
  card.innerHTML = state.servers.map(rowHtml).join("");
}

function setControlsEnabled(on) {
  for (const id of ["mcp-add", "mcp-import"]) {
    const button = document.getElementById(id);
    if (button) button.disabled = !on;
  }
}

/* ── 读写接口 ─────────────────────────────────────────── */

async function putServers(servers) {
  const response = await request(MCP_PATH, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ servers }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok !== true) {
    throw new Error(data.message || data.error || `HTTP ${response.status}`);
  }
  return data;
}

function applyPayloadOrReload(data) {
  if (Array.isArray(data?.servers)) applyPayload(data);
  else void loadMcp();
}

function clearLoadError() {
  const line = document.getElementById("mcp-error");
  if (!line) return;
  line.hidden = true;
  line.textContent = "";
}

/** 读失败：有缓存就只贴一行错误、列表不动；没缓存整卡换成错误面板，两边都给重试。 */
function showLoadError(message) {
  if (state.loaded) {
    const line = document.getElementById("mcp-error");
    if (!line) return;
    line.innerHTML = `刷新失败：${esc(message)}（显示的是上次读到的配置）<button class="ghost mcp-retry" type="button" data-mcp-retry>重试</button>`;
    line.hidden = false;
    line.querySelector("[data-mcp-retry]")?.addEventListener("click", () => void loadMcp());
    return;
  }
  const card = document.getElementById("mcp-card");
  if (!card) return;
  card.innerHTML = `<div class="use-empty">
    <div class="use-empty-title">读取失败</div>
    <div class="use-empty-hint">${esc(message)}</div>
    <button class="ghost archive-retry" type="button" data-mcp-retry>重试</button>
  </div>`;
  card.querySelector("[data-mcp-retry]")?.addEventListener("click", () => void loadMcp());
}

async function loadMcp() {
  const epoch = ++payloadEpoch;
  const card = document.getElementById("mcp-card");
  if (state.loaded) {
    // 先画缓存再静默刷新：进出标签页时已有列表不该闪成「读取中…」。
    setControlsEnabled(true);
    renderPage();
  } else {
    setControlsEnabled(false);
    if (card) card.innerHTML = `<div class="use-loading">读取中…</div>`;
    const summary = document.getElementById("mcp-summary");
    if (summary) summary.hidden = true;
    const pending = document.getElementById("mcp-pending");
    if (pending) pending.hidden = true;
  }
  try {
    const response = await request(MCP_PATH, { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok !== true) {
      throw new Error(data.message || data.error || `HTTP ${response.status}`);
    }
    // 期间已落过更新的一次配置（保存 / 另一次读取），这次的响应可能已经过时。
    if (epoch !== payloadEpoch) return;
    applyPayload(data);
    state.loaded = true;
    setControlsEnabled(true);
    clearLoadError();
    renderPage();
  } catch (error) {
    if (error.message === "forbidden") return;
    // 没缓存时不放开控件：servers 还是空的，此时 PUT 会把服务端配置整份覆盖成空。
    showLoadError(error.message);
  }
}

async function toggleServer(id, enabled) {
  if (state.busy) {
    renderPage();
    return;
  }
  const server = serverById(id);
  if (!server) return;
  const servers = serverMap();
  servers[id] = { ...configOf(server), enabled };
  state.busy = true;
  try {
    const data = await putServers(servers);
    applyPayloadOrReload(data);
  } catch (error) {
    if (error.message !== "forbidden") toast(`没存成：${error.message}`);
  } finally {
    state.busy = false;
    renderPage();
  }
}

async function removeServer(id) {
  const confirmed = await openConfirm({
    title: "删除 MCP 服务",
    message: `删除「${id}」？`,
    detail: "保存后重启服务生效。",
    confirmText: "删除",
    danger: true,
  });
  if (!confirmed) return;
  const servers = serverMap();
  delete servers[id];
  try {
    const data = await putServers(servers);
    applyPayloadOrReload(data);
    renderPage();
  } catch (error) {
    if (error.message !== "forbidden") toast(`没删成：${error.message}`);
  }
}

/* ── 测试连接 ─────────────────────────────────────────── */

function formatDuration(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** 只显示工具数 / 耗时 / 错误摘要；响应里的 error 由服务端脱敏（不带命令行与密钥）。 */
async function runTest(config, result, button) {
  if (!result) return;
  if (button) button.disabled = true;
  result.hidden = false;
  result.classList.remove("is-error");
  result.textContent = "测试中…";
  try {
    const response = await request(MCP_TEST_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok !== true) {
      throw new Error(data.message || data.error || `HTTP ${response.status}`);
    }
    const count = Number.isFinite(Number(data.toolCount))
      ? Number(data.toolCount)
      : Array.isArray(data.tools)
        ? data.tools.length
        : 0;
    result.textContent = `连接成功：${count} 个工具，耗时 ${formatDuration(data.durationMs)}`;
  } catch (error) {
    if (error.message === "forbidden") {
      result.hidden = true;
      return;
    }
    result.classList.add("is-error");
    result.textContent = `测试失败：${error.message}`;
  } finally {
    if (button) button.disabled = false;
  }
}

function openTestModal(server) {
  openModal("测试连接", (body) => {
    body.innerHTML = `<div class="mcp-test">
      <p class="modal-desc">${esc(server.id)}</p>
      <p class="modal-hint mcp-test-result" id="mcp-test-result">连接中…</p>
      <div class="modal-actions">
        <button class="ghost" type="button" id="mcp-test-close">关闭</button>
      </div>
    </div>`;
    body.querySelector("#mcp-test-close")?.addEventListener("click", closeModal);
    void runTest(
      { id: server.id, server: configOf(server) },
      body.querySelector("#mcp-test-result"),
      null,
    );
  });
}

/* ── 新增 / 编辑弹层 ──────────────────────────────────── */

function kvRowHtml(key, value) {
  return `<div class="mcp-kv-row">
    <input class="modal-input mcp-kv-key" type="text" value="${attr(key)}" placeholder="KEY"
           spellcheck="false" autocomplete="off" />
    <input class="modal-input mcp-kv-val" type="password" value="${attr(value)}" placeholder="值"
           spellcheck="false" autocomplete="new-password" />
    <button class="ghost is-mini mcp-kv-del" type="button" data-kv-del aria-label="删除这一行">移除</button>
  </div>`;
}

function kvBlockHtml(map) {
  return Object.entries(map)
    .map(([key, value]) => kvRowHtml(key, value))
    .join("");
}

function formHtml(draft) {
  const editing = !draft.isNew;
  const stdio = draft.transport !== "http";
  return `<div class="mcp-form">
    <div class="modal-field">
      <span>${editing ? "名称（不可改）" : "名称"}</span>
      <input class="modal-input is-mono" id="mcp-id" type="text" maxlength="32" spellcheck="false"
             autocomplete="off" value="${attr(draft.id)}" placeholder="filesystem"${editing ? " disabled" : ""} />
    </div>

    <div class="segmented slide" id="mcp-transport" role="radiogroup" aria-label="传输方式">
      <button type="button" role="radio" data-transport="stdio" aria-checked="${stdio}">本机命令</button>
      <button type="button" role="radio" data-transport="http" aria-checked="${!stdio}">远程地址</button>
    </div>

    <div class="mcp-transport-fields" data-transport-fields="stdio"${stdio ? "" : " hidden"}>
      <div class="modal-field">
        <span>命令</span>
        <input class="modal-input is-mono" id="mcp-command" type="text" spellcheck="false"
               autocomplete="off" value="${attr(draft.command)}" placeholder="npx" />
      </div>
      <p class="modal-hint mcp-field-hint">命令会以当前服务进程的权限运行。</p>
      <div class="modal-field">
        <span>参数（一行一个）</span>
        <textarea class="modal-input mcp-textarea" id="mcp-args" rows="3" spellcheck="false"
                  placeholder="-y">${esc(draft.args.join("\n"))}</textarea>
      </div>
      <div class="modal-field">
        <span>工作目录</span>
        <input class="modal-input is-mono" id="mcp-cwd" type="text" spellcheck="false"
               autocomplete="off" value="${attr(draft.cwd)}" placeholder="默认：服务进程当前目录" />
      </div>
      <div class="modal-field">
        <span>环境变量</span>
        <div class="mcp-kv-list" data-kv="env">${kvBlockHtml(draft.env)}</div>
        <button class="ghost is-mini mcp-kv-add" type="button" data-kv-add="env">添加一行</button>
      </div>
      <p class="modal-hint mcp-field-hint">值为 *** 表示保留原值；删掉这一行即清除。</p>
    </div>

    <div class="mcp-transport-fields" data-transport-fields="http"${stdio ? " hidden" : ""}>
      <div class="modal-field">
        <span>URL</span>
        <input class="modal-input is-mono" id="mcp-url" type="text" spellcheck="false"
               autocomplete="off" value="${attr(draft.url)}" placeholder="https://example.com/mcp" />
      </div>
      <div class="modal-field">
        <span>Headers</span>
        <div class="mcp-kv-list" data-kv="headers">${kvBlockHtml(draft.headers)}</div>
        <button class="ghost is-mini mcp-kv-add" type="button" data-kv-add="headers">添加一行</button>
      </div>
      <p class="modal-hint mcp-field-hint">值为 *** 表示保留原值；删掉这一行即清除。</p>
    </div>

    <details class="mcp-advanced">
      <summary>${chevSvg("mcp-adv-caret chev")}高级</summary>
      <div class="mcp-advanced-body">
        <div class="modal-field">
          <span>权限</span>
          <div class="segmented slide" id="mcp-access" role="radiogroup" aria-label="权限">
            <button type="button" role="radio" data-access="read" aria-checked="${draft.access === "read"}">只读</button>
            <button type="button" role="radio" data-access="write" aria-checked="${draft.access !== "read"}">可写</button>
          </div>
          <p class="modal-hint mcp-field-hint">可写会按写工具过只读档与审批；只读不进写闸门。</p>
        </div>
        <div class="mcp-adv-grid">
          <div class="modal-field">
            <span>连接超时（ms）</span>
            <input class="modal-input" id="mcp-connect-timeout" type="number" min="3000" max="60000" step="1000"
                   value="${attr(draft.connectTimeoutMs)}" placeholder="15000" />
          </div>
          <div class="modal-field">
            <span>调用超时（ms）</span>
            <input class="modal-input" id="mcp-call-timeout" type="number" min="1000" max="600000" step="1000"
                   value="${attr(draft.callTimeoutMs)}" placeholder="120000" />
          </div>
        </div>
        <div class="modal-field">
          <span>只挂这些工具（一行一个）</span>
          <textarea class="modal-input mcp-textarea" id="mcp-include" rows="2" spellcheck="false"
                    placeholder="留空 = 全部">${esc(draft.includeTools.join("\n"))}</textarea>
        </div>
      </div>
    </details>

    <p class="modal-hint mcp-test-result" id="mcp-test-result" hidden></p>
    <p class="modal-hint is-error mcp-form-msg" id="mcp-form-msg" hidden></p>
    <div class="modal-actions">
      <button class="ghost" type="button" id="mcp-cancel">取消</button>
      <button class="ghost" type="button" id="mcp-test">测试连接</button>
      <button class="modal-primary" type="button" id="mcp-save">保存</button>
    </div>
  </div>`;
}

function fieldValue(form, selector) {
  const field = form.querySelector(selector);
  return field && "value" in field ? String(field.value) : "";
}

function segmentValue(root, key) {
  const active = root?.querySelector(`button[data-${key}][aria-checked="true"]`);
  return active?.getAttribute(`data-${key}`) || "";
}

function setSegment(root, key, value) {
  if (!root || !value) return;
  for (const button of root.querySelectorAll("button")) {
    button.setAttribute("aria-checked", String(button.getAttribute(`data-${key}`) === value));
  }
  syncSegmented(root);
}

function readKv(form, kind) {
  const map = {};
  for (const row of form.querySelectorAll(`[data-kv="${kind}"] .mcp-kv-row`)) {
    const key = row.querySelector(".mcp-kv-key")?.value.trim() || "";
    if (!key) continue;
    map[key] = row.querySelector(".mcp-kv-val")?.value || "";
  }
  return map;
}

function linesOf(form, selector) {
  return fieldValue(form, selector)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function readConfig(form, draft) {
  const transport = segmentValue(form.querySelector("#mcp-transport"), "transport") || "stdio";
  const config = {
    transport,
    enabled: draft.enabled !== false,
    access: segmentValue(form.querySelector("#mcp-access"), "access") === "read" ? "read" : "write",
  };
  if (transport === "http") {
    config.url = fieldValue(form, "#mcp-url").trim();
    config.headers = readKv(form, "headers");
  } else {
    config.command = fieldValue(form, "#mcp-command").trim();
    config.args = linesOf(form, "#mcp-args");
    const cwd = fieldValue(form, "#mcp-cwd").trim();
    if (cwd) config.cwd = cwd;
    config.env = readKv(form, "env");
  }
  const connect = fieldValue(form, "#mcp-connect-timeout").trim();
  if (connect) config.connectTimeoutMs = Number(connect);
  const call = fieldValue(form, "#mcp-call-timeout").trim();
  if (call) config.callTimeoutMs = Number(call);
  const includeTools = linesOf(form, "#mcp-include");
  if (includeTools.length) config.includeTools = includeTools;
  return config;
}

function validateId(id, draft) {
  if (!id) throw new Error("名称不能为空");
  if (!ID_PATTERN.test(id)) {
    throw new Error("名称只能用小写字母、数字、- 和 _，以字母或数字开头，最长 32 位");
  }
  if (RESERVED_IDS.has(id)) throw new Error("这个名称不可用");
  const taken = state.servers.some((server) => server.id === id);
  if (taken && (!draft.originalId || draft.originalId !== id)) throw new Error("已经有同名服务了");
}

function validateConnection(config) {
  if (config.transport === "http") {
    if (!config.url) throw new Error("URL 不能为空");
    let url;
    try {
      url = new URL(config.url);
    } catch {
      throw new Error("URL 格式不对");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("只支持 http / https");
    if (url.username || url.password) throw new Error("URL 里不能带用户名或密码");
  } else {
    if (!config.command) throw new Error("命令不能为空");
    if (config.args.length > 64) throw new Error("参数最多 64 项");
    if (config.args.some((item) => item.length > 4096)) throw new Error("单个参数不能超过 4096 字符");
  }
  if (
    config.connectTimeoutMs != null &&
    (config.connectTimeoutMs < 3000 || config.connectTimeoutMs > 60000)
  ) {
    throw new Error("连接超时要在 3000–60000 ms 之间");
  }
  if (config.callTimeoutMs != null && (config.callTimeoutMs < 1000 || config.callTimeoutMs > 600000)) {
    throw new Error("调用超时要在 1000–600000 ms 之间");
  }
}

function showFormError(body, message) {
  const line = body.querySelector("#mcp-form-msg");
  if (!line) return;
  line.hidden = !message;
  line.textContent = message || "";
}

function syncTransportFields(form, transport) {
  for (const group of form.querySelectorAll("[data-transport-fields]")) {
    group.hidden = group.getAttribute("data-transport-fields") !== transport;
  }
}

function addKvRow(form, kind) {
  const list = form.querySelector(`[data-kv="${kind}"]`);
  if (!list) return;
  const holder = document.createElement("div");
  holder.innerHTML = kvRowHtml("", "");
  const row = holder.firstElementChild;
  if (!row) return;
  list.append(row);
  row.querySelector(".mcp-kv-key")?.focus();
}

async function saveFromForm(form, draft, body) {
  showFormError(body, "");
  let id = "";
  let config = null;
  try {
    id = fieldValue(form, "#mcp-id").trim();
    validateId(id, draft);
    config = readConfig(form, draft);
    validateConnection(config);
  } catch (error) {
    showFormError(body, error.message);
    return;
  }
  const save = body.querySelector("#mcp-save");
  if (save) save.disabled = true;
  try {
    const servers = serverMap();
    if (draft.originalId && draft.originalId !== id) delete servers[draft.originalId];
    servers[id] = config;
    const data = await putServers(servers);
    applyPayloadOrReload(data);
    closeModal();
    renderPage();
  } catch (error) {
    if (error.message !== "forbidden") showFormError(body, `没存成：${error.message}`);
  } finally {
    if (save) save.disabled = false;
  }
}

async function testFromForm(form, body, draft) {
  showFormError(body, "");
  let config;
  let id = "";
  try {
    id = fieldValue(form, "#mcp-id").trim() || draft.originalId || draft.id || "";
    config = readConfig(form, { enabled: true });
    validateConnection(config);
  } catch (error) {
    showFormError(body, error.message);
    return;
  }
  // 编辑已有 server 时带上 id：env / headers 里是 "***"，服务端要按 id 还原旧值。
  await runTest(
    id ? { id, server: config } : config,
    body.querySelector("#mcp-test-result"),
    body.querySelector("#mcp-test"),
  );
}

function openEditor(draft) {
  openModal(draft.isNew ? "添加 MCP 服务" : "编辑 MCP 服务", (body) => {
    body.innerHTML = formHtml(draft);
    const form = body.querySelector(".mcp-form");
    if (!form) return;
    const transport = form.querySelector("#mcp-transport");
    const access = form.querySelector("#mcp-access");
    mountSegmented(transport);
    mountSegmented(access);

    transport?.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const button = target?.closest("[data-transport]");
      if (!button) return;
      const value = button.getAttribute("data-transport") || "";
      setSegment(transport, "transport", value);
      syncTransportFields(form, value);
    });
    access?.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const button = target?.closest("[data-access]");
      if (!button) return;
      setSegment(access, "access", button.getAttribute("data-access") || "");
    });
    // 高级里的分段在收起时量不到宽：展开后重排一次胶囊，否则选中底不显示。
    const advanced = form.querySelector(".mcp-advanced");
    advanced?.addEventListener("toggle", () => {
      requestAnimationFrame(() => syncSegmented(access, { animate: false }));
    });

    form.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const remove = target.closest("[data-kv-del]");
      if (remove) {
        remove.closest(".mcp-kv-row")?.remove();
        return;
      }
      const add = target.closest("[data-kv-add]");
      if (add) addKvRow(form, add.getAttribute("data-kv-add") || "env");
    });

    body.querySelector("#mcp-cancel")?.addEventListener("click", closeModal);
    body.querySelector("#mcp-test")?.addEventListener("click", () => void testFromForm(form, body, draft));
    body.querySelector("#mcp-save")?.addEventListener("click", () => void saveFromForm(form, draft, body));
  });
}

/* ── 从 Claude / Cursor 配置导入 ──────────────────────── */

function normalizeServerId(raw) {
  let id = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!id) return "";
  if (!/^[a-z0-9]/.test(id)) id = `srv-${id}`;
  return id.slice(0, 32).replace(/-+$/g, "");
}

function draftFromImport(id, raw, transport) {
  const draft = blankDraft();
  draft.id = id;
  draft.transport = transport;
  draft.enabled = raw.enabled !== false && raw.disabled !== true;
  draft.access = raw.access === "read" ? "read" : "write";
  if (transport === "http") {
    draft.url = typeof raw.url === "string" ? raw.url.trim() : "";
    draft.headers = stringMap(raw.headers);
  } else {
    draft.command = typeof raw.command === "string" ? raw.command.trim() : "";
    draft.args = toStringList(raw.args).filter((item) => item.length);
    draft.cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
    draft.env = stringMap(raw.env);
  }
  const connect = optionalNumber(raw.connectTimeoutMs);
  if (connect !== null) draft.connectTimeoutMs = connect;
  const call = optionalNumber(raw.callTimeoutMs);
  if (call !== null) draft.callTimeoutMs = call;
  draft.includeTools = toStringList(raw.includeTools);
  return draft;
}

/** 只做分流与预填；不认识的条目记下原因，交给界面提示。 */
function parseMcpConfig(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("不是合法的 JSON");
  }
  const map =
    data && typeof data === "object" && !Array.isArray(data)
      ? data.mcpServers && typeof data.mcpServers === "object" && !Array.isArray(data.mcpServers)
        ? data.mcpServers
        : data.servers
      : null;
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    throw new Error("没找到 mcpServers 对象");
  }
  const entries = [];
  const skipped = [];
  const used = new Set(state.servers.map((server) => server.id));
  for (const [rawId, raw] of Object.entries(map)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      skipped.push({ name: rawId, reason: "不是对象" });
      continue;
    }
    if (raw.type === "sse" || raw.transport === "sse") {
      skipped.push({ name: rawId, reason: "不支持 SSE" });
      continue;
    }
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    const url = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!command && !url) {
      skipped.push({ name: rawId, reason: "缺少 command / url" });
      continue;
    }
    const base = normalizeServerId(rawId);
    if (!base || RESERVED_IDS.has(base)) {
      skipped.push({ name: rawId, reason: "名称不可用" });
      continue;
    }
    let id = base;
    let suffix = 2;
    while (used.has(id)) {
      const tag = `-${suffix++}`;
      id = `${base.slice(0, 32 - tag.length)}${tag}`;
    }
    used.add(id);
    entries.push({ draft: draftFromImport(id, raw, command ? "stdio" : "http") });
  }
  return { entries, skipped };
}

function renderSkipped(note, skipped) {
  if (!note) return;
  if (!skipped.length) {
    note.hidden = true;
    note.textContent = "";
    return;
  }
  const shown = skipped
    .slice(0, 5)
    .map((item) => `${item.name}（${item.reason}）`)
    .join("、");
  note.hidden = false;
  note.textContent = `已跳过 ${skipped.length} 个：${shown}${skipped.length > 5 ? "…" : ""}`;
}

function openImportModal() {
  openModal("从 Claude / Cursor 配置导入", (body) => {
    body.innerHTML = `<div class="mcp-import">
      <div class="modal-field">
        <span>粘贴配置</span>
        <textarea class="modal-input mcp-textarea mcp-import-text" id="mcp-import-text" rows="8"
                  spellcheck="false" autocomplete="off"
                  placeholder='{"mcpServers": { "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/Workspace"] } }}'></textarea>
      </div>
      <p class="modal-hint mcp-import-note" id="mcp-import-note" hidden></p>
      <p class="modal-hint is-error" id="mcp-import-error" hidden></p>
      <div class="mcp-import-pick" id="mcp-import-pick"></div>
      <div class="modal-actions">
        <button class="ghost" type="button" id="mcp-import-cancel">取消</button>
        <button class="modal-primary" type="button" id="mcp-import-parse">解析</button>
      </div>
    </div>`;

    const pick = body.querySelector("#mcp-import-pick");
    const note = body.querySelector("#mcp-import-note");
    const errorLine = body.querySelector("#mcp-import-error");
    const text = body.querySelector("#mcp-import-text");
    /** 最近一次解析结果：列表按钮按 id 取回 draft（导入只是预填，保存仍走 PUT）。 */
    let drafts = new Map();

    const showError = (message) => {
      if (!errorLine) return;
      errorLine.hidden = !message;
      errorLine.textContent = message || "";
    };

    body.querySelector("#mcp-import-cancel")?.addEventListener("click", closeModal);
    body.querySelector("#mcp-import-parse")?.addEventListener("click", () => {
      showError("");
      let parsed;
      try {
        parsed = parseMcpConfig(text?.value || "");
      } catch (error) {
        showError(error.message);
        return;
      }
      drafts = new Map(parsed.entries.map((entry) => [entry.draft.id, entry.draft]));
      if (!parsed.entries.length) {
        if (pick) pick.innerHTML = "";
        renderSkipped(note, parsed.skipped);
        showError("没有可导入的 MCP 服务");
        return;
      }
      if (parsed.entries.length === 1) {
        if (parsed.skipped.length) toast(`已跳过 ${parsed.skipped.length} 个条目`);
        openEditor(parsed.entries[0].draft);
        return;
      }
      if (pick) {
        pick.innerHTML = parsed.entries
          .map(
            (entry) => `<button class="mcp-import-item" type="button" data-import-id="${attr(entry.draft.id)}">
              <span class="mcp-name">${esc(entry.draft.id)}</span>
              <span class="mcp-transport">${entry.draft.transport === "http" ? "远程" : "本机"}</span>
            </button>`,
          )
          .join("");
      }
      renderSkipped(note, parsed.skipped);
    });

    pick?.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const button = target?.closest("[data-import-id]");
      if (!button) return;
      const draft = drafts.get(button.getAttribute("data-import-id") || "");
      if (draft) openEditor(draft);
    });
  });
}

/* ── 接线 ─────────────────────────────────────────────── */

function wireMcp() {
  const card = document.getElementById("mcp-card");
  const add = document.getElementById("mcp-add");
  const importButton = document.getElementById("mcp-import");
  if (!card) return;

  add?.addEventListener("click", () => openEditor(blankDraft()));
  importButton?.addEventListener("click", openImportModal);
  document.getElementById("mcp-refresh")?.addEventListener("click", () => void loadMcp());

  card.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest("[data-mcp-add]")) {
      openEditor(blankDraft());
      return;
    }
    const toggle = target.closest("[data-mcp-toggle]");
    if (toggle) {
      const id = toggle.getAttribute("data-mcp-toggle") || "";
      const server = serverById(id);
      if (!server) return;
      const wanted = toggle.getAttribute("aria-checked") !== "true";
      toggle.setAttribute("aria-checked", String(wanted));
      void toggleServer(id, wanted);
      return;
    }
    const menuButton = target.closest("[data-mcp-menu]");
    if (menuButton) {
      const server = serverById(menuButton.getAttribute("data-mcp-menu") || "");
      if (!server) return;
      openSecMenu(menuButton, [
        { label: "编辑", run: () => openEditor(draftOfServer(server)) },
        { label: "测试连接", run: () => openTestModal(server) },
        { separator: true },
        { label: "删除", danger: true, run: () => void removeServer(server.id) },
      ]);
    }
  });

  void loadMcp();
}

export { mcpMarkup, wireMcp };
