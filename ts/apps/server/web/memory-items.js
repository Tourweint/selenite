/**
 * 记忆页 A 版：条目、复盘、提案、整理
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { attr, esc } from "./markdown.js";
import { MEMORY_A_PAGE_SIZE, loadMemoryDocuments, loadMemorySummary, memoryElapsedSeconds, memoryGroupOf, memoryPageAlive, memoryPageState, memoryShortDate, memorySourceLabel, memoryStatusTime, renderMemoryGroupBody, startMemoryPolling, stopMemoryPolling, switchMemoryScope, updateAcceptAllButton, updateMemoryControls } from "./memory-page.js";
import { request } from "./net.js";
import { MEMORY_KIND_LABEL } from "./settings-memory.js";
import { closeModal, openConfirm, openModal, toast } from "./ui-atoms.js";

/* 行内只留预览，全文进「看全文」弹层：建行时记一份，弹层按 id 取。
   上限 300 条（删最早）：长列表 / 反复翻页也不会无限涨。 */
const MEMORY_ITEM_FULL_LIMIT = 300;
const memoryItemFullText = new Map();

async function loadMemoryGroup(kind, gen, { append = false } = {}) {
  if (!kind) return;
  const group = memoryGroupOf(kind);
  if (group.loading) return;
  group.loading = true;
  if (!append) group.error = "";
  renderMemoryGroupBody(kind);
  const offset = append ? group.items.length : 0;
  const scope = memoryPageState.scope;
  const q = memoryPageState.q;
  const query = q ? `&q=${encodeURIComponent(q)}` : "";
  try {
    const response = await request(
      `/api/v1/agent/memory?scope=${encodeURIComponent(scope)}&kind=${encodeURIComponent(kind)}&limit=${MEMORY_A_PAGE_SIZE}&offset=${offset}&excludeKinds=work${query}`,
      { cache: "no-store" },
    );
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope || memoryPageState.q !== q) return;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    const items = Array.isArray(data.items) ? data.items : [];
    group.items = append ? [...group.items, ...items] : items;
    group.total = Number(data.total) || group.items.length;
    group.loaded = true;
  } catch (error) {
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope || memoryPageState.q !== q) return;
    if (error.message === "forbidden") return;
    group.error = `读不到记忆：${error.message}`;
  } finally {
    group.loading = false;
    if (memoryPageAlive(gen)) renderMemoryGroupBody(kind);
  }
}

/** 印象条目的 content 落库是一段 JSON（{id, subject, text, at, source, tierChange?}）：
 *  行内只给人看 text，解析不出来就原样返回（不猜、不吞内容）。 */
function impressionTextA(raw) {
  try {
    const parsed = JSON.parse(raw);
    const text = typeof parsed?.text === "string" ? parsed.text.trim() : "";
    return text || raw;
  } catch {
    return raw;
  }
}

function memoryItemMarkupA(item) {
  const stored = String(item.content || "");
  const raw = item.kind === "impression" ? impressionTextA(stored) : stored;
  // 预览只取第一行非空文本；其余行不再在行内铺开
  const filled = raw.split("\n").filter((line) => line.trim());
  let head = filled[0] || "";
  let contentDate = "";
  if (item.kind === "episode") {
    const match = /^(\d{4}-\d{2}-\d{2})：\s*/.exec(head);
    if (match) {
      contentDate = match[1];
      head = head.slice(match[0].length);
    }
  }
  const when = memoryShortDate(contentDate || item.createdAt);
  const source = memorySourceLabel(item.source);
  const recalled = Number(item.recallCount) > 0 ? ` · 想起 ${Number(item.recallCount)} 次` : "";
  let expiry = "";
  if (item.kind === "intention" && item.expiresAt) {
    const days = Math.ceil((Date.parse(item.expiresAt) - Date.now()) / 86_400_000);
    if (Number.isFinite(days)) expiry = days >= 0 ? ` · 还有 ${days} 天` : " · 已过期";
  }
  // 多行或超长才需要「看全文」，单行短条目不给多余入口
  const hasMore = filled.length > 1 || raw.length > 120;
  if (item.id) {
    // 重渲染同一行时先删再插，把它挪到最新，避免被当成最旧的清掉
    memoryItemFullText.delete(item.id);
    memoryItemFullText.set(item.id, { content: raw, when, source, quote: item.quote || "" });
    while (memoryItemFullText.size > MEMORY_ITEM_FULL_LIMIT) {
      memoryItemFullText.delete(memoryItemFullText.keys().next().value);
    }
  }
  return `<div class="mem-a-item" data-memory-id="${esc(item.id)}">
    <div class="mem-a-item-main">
      <div class="mem-a-item-text">${esc(head)}</div>
      <div class="mem-a-item-meta"><span class="mem-a-item-kind">${esc(MEMORY_KIND_LABEL[item.kind] || item.kind || "记忆")}</span>${esc(when)} · ${esc(source)}${esc(recalled)}${esc(expiry)}</div>
    </div>
    <div class="mem-a-item-actions">
      ${hasMore ? `<button class="mem-a-icon" type="button" data-mem-view="${esc(item.id)}" title="看全文" aria-label="看全文">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 12s3.7-7 10.2-7 10.2 7 10.2 7-3.7 7-10.2 7S1.8 12 1.8 12z"/><circle cx="12" cy="12" r="3"/></svg>
      </button>` : ""}
      ${item.docId ? `<button class="mem-a-icon" type="button" data-mem-doc="${esc(item.docId)}" title="看原文" aria-label="看原文">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2z"/><path d="M22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7z"/></svg>
      </button>` : ""}
      <button class="mem-a-icon" type="button" data-mem-supersede="${esc(item.id)}" title="标为过时" aria-label="标为过时">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/></svg>
      </button>
      ${item.kind === "contract" ? "" : `<button class="mem-a-icon" type="button" data-mem-forget="${esc(item.id)}" title="删除" aria-label="删除">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
      </button>`}
    </div>
  </div>`;
}

/** 已作废行（2026-12-20 纠错闭环）：只读预览 + 「恢复」按钮；正文弱化显示。 */
function memorySupersededItemMarkupA(item) {
  const raw = String(item.content || "");
  const filled = raw.split("\n").filter((line) => line.trim());
  let head = filled[0] || "";
  let contentDate = "";
  if (item.kind === "episode") {
    const match = /^(\d{4}-\d{2}-\d{2})：\s*/.exec(head);
    if (match) {
      contentDate = match[1];
      head = head.slice(match[0].length);
    }
  }
  const when = memoryShortDate(contentDate || item.createdAt);
  const source = memorySourceLabel(item.source);
  const hasMore = filled.length > 1 || raw.length > 120;
  if (item.id) {
    memoryItemFullText.delete(item.id);
    memoryItemFullText.set(item.id, { content: raw, when, source, quote: item.quote || "" });
    while (memoryItemFullText.size > MEMORY_ITEM_FULL_LIMIT) {
      memoryItemFullText.delete(memoryItemFullText.keys().next().value);
    }
  }
  return `<div class="mem-a-item mem-a-item-void" data-memory-id="${esc(item.id)}">
    <div class="mem-a-item-main">
      <div class="mem-a-item-text">${esc(head)}</div>
      <div class="mem-a-item-meta"><span class="mem-a-item-kind">${esc(MEMORY_KIND_LABEL[item.kind] || item.kind || "记忆")}</span>${esc(when)} · ${esc(source)} · 已作废</div>
    </div>
    <div class="mem-a-item-actions">
      ${hasMore ? `<button class="mem-a-icon" type="button" data-mem-view="${esc(item.id)}" title="看全文" aria-label="看全文">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 12s3.7-7 10.2-7 10.2 7 10.2 7-3.7 7-10.2 7S1.8 12 1.8 12z"/><circle cx="12" cy="12" r="3"/></svg>
      </button>` : ""}
      <button class="mem-a-icon" type="button" data-mem-restore="${esc(item.id)}" title="恢复" aria-label="恢复">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>
      </button>
    </div>
  </div>`;
}

/** 已作废列表（2026-12-20）：按当前 scope 拉 `?superseded=1`；无作废行时折叠块收起。 */
async function loadMemoryVoid(gen) {
  const card = document.getElementById("mem-a-void");
  const countEl = document.getElementById("mem-a-void-count");
  const list = document.getElementById("mem-a-void-list");
  if (!card || !countEl || !list) return;
  const scope = memoryPageState.scope;
  try {
    const response = await request(
      `/api/v1/agent/memory?scope=${encodeURIComponent(scope)}&superseded=1&limit=100`,
      { cache: "no-store" },
    );
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope) return;
    if (response.status === 404) {
      card.hidden = true;
      list.replaceChildren();
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    const items = Array.isArray(data.items) ? data.items : [];
    const total = Number(data.total) || items.length;
    countEl.textContent = String(total);
    card.hidden = total === 0;
    if (!items.length) {
      list.replaceChildren();
      return;
    }
    list.innerHTML = items.map((item) => memorySupersededItemMarkupA(item)).join("");
  } catch (error) {
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope || error.message === "forbidden") return;
    card.hidden = true;
    list.replaceChildren();
  }
}

async function restoreMemoryItem(id, gen) {
  if (!id) return;
  const ok = await openConfirm({
    title: "恢复记忆",
    message: "恢复这条记忆？",
    detail: "恢复后它会重新出现在列表里，并可能被重新想起。",
    confirmText: "恢复",
  });
  if (!ok) return;
  try {
    const response = await request(`/api/v1/agent/memory/${encodeURIComponent(id)}/restore`, {
      method: "POST",
    });
    if (!response.ok) throw new Error(String(response.status));
    toast("已恢复");
    await refreshMemoryGroups(gen);
  } catch (error) {
    if (error.message !== "forbidden") toast(`恢复失败：${error.message}`);
  }
}

/** 「看全文」：行里只有预览，全文（含多行）走弹层；样式复用原文档案的 meta / body。 */
function openMemoryItemFull(id) {
  const entry = memoryItemFullText.get(id);
  if (!entry) {
    toast("这条记忆已经不在了");
    return;
  }
  openModal("记忆全文", (body) => {
    // 原话引文（2026-12-23 记忆出处链）：抽取类记忆带用户当时的原话片段，可直接核对。
    const quote = entry.quote ? `<div class="mem-doc-quote">原话：${esc(String(entry.quote))}</div>` : "";
    body.innerHTML = `<div class="mem-doc-meta">${esc([entry.when, entry.source].filter(Boolean).join(" · "))}</div>
      <pre class="mem-doc-body">${esc(entry.content)}</pre>
      ${quote}
      <div class="modal-actions"><button class="modal-primary" type="button" data-modal-ok>关闭</button></div>`;
    body.querySelector("[data-modal-ok]")?.addEventListener("click", closeModal);
  }, { className: "modal-doc" });
}

async function supersedeMemoryItem(id, gen) {
  if (!id) return;
  const ok = await openConfirm({
    title: "标为过时",
    message: "把这条标成过时？",
    detail: "之后不会再被想起，但记录还留着。",
    confirmText: "标为过时",
  });
  if (!ok) return;
  try {
    const response = await request(`/api/v1/agent/memory/${encodeURIComponent(id)}/supersede`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    if (!response.ok) throw new Error(String(response.status));
    toast("已标为过时");
    await refreshMemoryGroups(gen);
  } catch (error) {
    if (error.message !== "forbidden") toast(`操作失败：${error.message}`);
  }
}

async function forgetMemoryItem(id, gen) {
  if (!id) return;
  const ok = await openConfirm({
    title: "删除记忆",
    message: "删掉这条记忆？",
    detail: "删了就找不回来了。",
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    const response = await request(`/api/v1/agent/memory/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!response.ok) throw new Error(String(response.status));
    toast("已删除");
    await refreshMemoryGroups(gen);
  } catch (error) {
    if (error.message !== "forbidden") toast(`删除失败：${error.message}`);
  }
}

async function refreshMemoryGroups(gen) {
  for (const group of memoryPageState.groups.values()) {
    group.items = [];
    group.loaded = false;
    group.loading = false;
    group.error = "";
  }
  await loadMemorySummary(gen);
  await loadMemoryVoid(gen);
}

async function loadMemoryReviewState(gen) {
  const statusEl = document.getElementById("mem-a-status");
  if (!statusEl) return;
  const scope = memoryPageState.scope;
  try {
    const response = await request(
      `/api/v1/agent/memory/consolidate/state?scope=${encodeURIComponent(scope)}`,
      { cache: "no-store" },
    );
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope) return;
    if (response.status === 404) {
      memoryPageState.canConsolidate = false;
      updateMemoryControls();
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    memoryPageState.status = {
      running: data.running === true,
      startedAt: data.startedAt || null,
      generatedAt: data.generatedAt || null,
      proposals: Array.isArray(data.proposals) ? data.proposals : [],
      source: data.source || "none",
      error: data.error || null,
      audit: data.audit || null,
    };
    if (memoryPageState.status.running) startMemoryPolling(gen);
    else stopMemoryPolling();
    renderMemoryReviewState();
  } catch (error) {
    if (!memoryPageAlive(gen) || error.message === "forbidden") return;
    statusEl.textContent = `整理状态读取失败：${error.message}`;
  }
}

function renderMemoryReviewState() {
  const status = memoryPageState.status;
  const batch = memoryPageState.batch;
  const statusEl = document.getElementById("mem-a-status");
  const auditEl = document.getElementById("mem-a-audit");
  const runEl = document.getElementById("mem-a-run");
  if (!statusEl) return;

  if (batch?.running) {
    const current = Math.min(batch.done + 1, batch.total);
    statusEl.textContent = `正在逐个整理 ${current}/${batch.total}${batch.label ? ` · ${batch.label}` : ""}…`;
    if (auditEl) auditEl.hidden = true;
    if (runEl) {
      runEl.hidden = false;
      const text = document.getElementById("mem-a-run-text");
      const elapsed = document.getElementById("mem-a-elapsed");
      if (text) text.textContent = "逐个整理每个人的记忆 · 只出建议，不会自动改";
      if (elapsed) elapsed.textContent = `已 ${memoryElapsedSeconds(batch.startedAt)}s`;
    }
    updateMemoryControls();
    renderMemoryProposalCards();
    return;
  }

  if (batch) {
    const failed = batch.errors.length ? ` · ${batch.errors.length} 个范围失败` : "";
    statusEl.textContent = batch.proposals.length
      ? `全部整理完成 · ${batch.proposals.length} 条建议待看${failed}`
      : `全部整理完成 · 暂无建议${failed}`;
  } else if (status?.running) {
    statusEl.textContent = `正在整理… 已 ${memoryElapsedSeconds(status.startedAt)} 秒`;
  } else if (status?.error) {
    const pending = status.proposals?.length || 0;
    const reason = status.error.message || status.error.error || "未知原因";
    statusEl.textContent = pending
      ? `${pending} 条旧建议待看 · 上次整理失败：${reason}`
      : `上次整理失败：${reason}`;
  } else if (status?.proposals?.length) {
    statusEl.textContent = `上次整理 ${memoryStatusTime(status.generatedAt)} · ${status.proposals.length} 条建议待看`;
  } else if (status?.generatedAt) {
    statusEl.textContent = `上次整理 ${memoryStatusTime(status.generatedAt)} · 暂无待处理建议`;
  } else if (!batch) {
    statusEl.textContent = "还没整理过";
  }

  if (auditEl) {
    const merged = Array.isArray(status?.audit?.merged) ? status.audit.merged.length : 0;
    const retired = Array.isArray(status?.audit?.retired) ? status.audit.retired.length : 0;
    if (merged + retired > 0) {
      auditEl.hidden = false;
      auditEl.textContent = `系统自检：${merged} 条完全重复${retired ? ` · ${retired} 条 90 天没用到` : ""}`;
    } else {
      auditEl.hidden = true;
      auditEl.textContent = "";
    }
  }

  if (runEl) {
    runEl.hidden = !status?.running;
    if (status?.running) {
      const text = document.getElementById("mem-a-run-text");
      const elapsed = document.getElementById("mem-a-elapsed");
      if (text) text.textContent = "正在整理这个范围的记忆 · 找重复、找过时、回原始对话找证据";
      if (elapsed) elapsed.textContent = `已 ${memoryElapsedSeconds(status.startedAt)}s`;
    }
  }

  updateMemoryControls();
  renderMemoryProposalCards();
}

function clearMemoryProposalCard() {
  const card = document.getElementById("mem-a-props-card");
  const box = document.getElementById("mem-a-props");
  if (card) card.hidden = true;
  if (box) box.replaceChildren();
  updateAcceptAllButton();
}

function renderMemoryProposalCards() {
  const card = document.getElementById("mem-a-props-card");
  const box = document.getElementById("mem-a-props");
  const count = document.getElementById("mem-a-prop-count");
  const note = document.getElementById("mem-a-prop-note");
  if (!card || !box) return;
  const proposals = memoryPageState.batch?.proposals?.length
    ? memoryPageState.batch.proposals
    : (memoryPageState.status?.proposals ?? []);
  if (!proposals.length) {
    card.hidden = true;
    box.replaceChildren();
    if (count) count.textContent = "";
    updateAcceptAllButton();
    return;
  }
  card.hidden = false;
  if (count) count.textContent = `${proposals.length} 条`;
  if (note) {
    note.textContent = memoryPageState.batch?.proposals?.length
      ? "全部整理 · 只建议，不会自动改"
      : memoryPageState.status?.source === "pending"
        ? "存档建议"
        : "只建议，不会自动改";
  }
  box.innerHTML = proposals.map((item) => memoryProposalMarkupA(item)).join("");
  syncSuggestFold(card);
  updateAcceptAllButton();
}

function memoryProposalMarkupA(item) {
  const keep = String(item.keep?.content || item.keepId || "");
  const drop = String(item.drop?.content || item.dropId || "");
  const reason = String(item.reason || "");
  const scope = String(item.scope || memoryPageState.scope);
  const scopeLabel = String(item.scopeLabel || "");
  // 证据引文（原始出处反查）已退役（2026-11-17）：原子化后逐字匹配条条落空，服务端不再下发 evidence。
  return `<div class="mem-prop" data-keep="${esc(item.keepId)}" data-drop="${esc(item.dropId)}" data-scope="${attr(scope)}">
    <div class="mem-prop-main">
      ${scopeLabel ? `<div class="mem-prop-scope">来自：${esc(scopeLabel)}</div>` : ""}
      <div class="mem-prop-line"><span class="mem-prop-tag is-keep">保留</span><span class="mem-prop-text">${esc(keep)}</span></div>
      <div class="mem-prop-line"><span class="mem-prop-tag is-drop">收编</span><span class="mem-prop-text">${esc(drop)}</span></div>
      ${reason ? `<div class="mem-prop-reason">${esc(reason)}</div>` : ""}
    </div>
    <div class="mem-prop-actions">
      <button class="ghost mem-act" type="button" data-prop-apply>应用</button>
      <button class="ghost mem-act" type="button" data-prop-ignore>忽略</button>
    </div>
  </div>`;
}

async function applyMemoryProposalA(card, gen) {
  if (!card || card.classList.contains("is-done")) return;
  const keepId = card.getAttribute("data-keep") || "";
  const dropId = card.getAttribute("data-drop") || "";
  const scope = card.getAttribute("data-scope") || memoryPageState.scope;
  if (!keepId || !dropId) return;
  const apply = card.querySelector("[data-prop-apply]");
  const ignore = card.querySelector("[data-prop-ignore]");
  if (apply) apply.disabled = true;
  if (ignore) ignore.disabled = true;
  try {
    const response = await request("/api/v1/agent/memory/consolidate/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope, keepId, dropId }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    card.classList.add("is-done");
    const actions = card.querySelector(".mem-prop-actions");
    if (actions) {
      actions.innerHTML = `<span class="mem-prop-status">已应用${data.alreadyApplied ? "（之前已应用过）" : ""}</span>`;
    }
    removeMemoryProposalLocally(keepId, dropId);
    const remaining = memoryProposalCount();
    const count = document.getElementById("mem-a-prop-count");
    if (count) count.textContent = remaining ? `${remaining} 条` : "";
    if (remaining === 0) clearMemoryProposalCard();
    else renderMemoryProposalCards();
    renderMemoryReviewState();
    await refreshMemoryGroups(gen);
  } catch (error) {
    if (error.message !== "forbidden") toast(`应用失败：${error.message}`);
    if (apply) apply.disabled = false;
    if (ignore) ignore.disabled = false;
  }
}

async function dismissMemoryProposalA(card, gen) {
  if (!card) return;
  const keepId = card.getAttribute("data-keep") || "";
  const dropId = card.getAttribute("data-drop") || "";
  const scope = card.getAttribute("data-scope") || memoryPageState.scope;
  if (!keepId || !dropId) return;
  try {
    const response = await request("/api/v1/agent/memory/consolidate/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope, keepId, dropId }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    card.remove();
    removeMemoryProposalLocally(keepId, dropId);
    const remaining = memoryProposalCount();
    const count = document.getElementById("mem-a-prop-count");
    if (count) count.textContent = remaining ? `${remaining} 条` : "";
    if (remaining === 0) clearMemoryProposalCard();
    if (memoryPageAlive(gen)) renderMemoryReviewState();
  } catch (error) {
    if (error.message !== "forbidden") toast(`忽略失败：${error.message}`);
  }
}

/** 建议计数：全部整理优先看 batch，否则看当前 scope 的 status。 */
function memoryProposalCount() {
  const batch = memoryPageState.batch;
  if (batch?.proposals?.length) return batch.proposals.length;
  return memoryPageState.status?.proposals?.length ?? 0;
}

/** 应用 / 忽略后本地摘掉同一条：两份列表都清，避免切来切去又冒出来。 */
function removeMemoryProposalLocally(keepId, dropId) {
  const keep = (item) => !(item.keepId === keepId && item.dropId === dropId);
  if (memoryPageState.status?.proposals) {
    memoryPageState.status.proposals = memoryPageState.status.proposals.filter(keep);
  }
  if (memoryPageState.batch?.proposals) {
    memoryPageState.batch.proposals = memoryPageState.batch.proposals.filter(keep);
  }
}

/** 拆分长记忆：找当前范围里 >200 字的记忆，预览后一次确认。
 *  两种模式：代码拆分（免费、按文件摘要/正文句子切）/ 智能拆分（用所选模型拆，一条一次调用）。 */
async function openMemorySplitDialog(gen) {
  if (memoryPageState.batch?.running || memoryPageState.status?.running) {
    toast("正在整理，等它跑完");
    return;
  }
  const scope = memoryPageState.scope;
  openModal("拆分长记忆", (body) => {
    body.innerHTML = `<div class="mem-import-loading"><p class="set-hint">正在找超过 200 字的长记忆…</p></div>`;
    void (async () => {
      try {
        const response = await request(
          `/api/v1/agent/memory/split/candidates?scope=${encodeURIComponent(scope)}`,
          { cache: "no-store" },
        );
        if (response.status === 404) {
          body.innerHTML = `<div class="mem-split"><p class="set-hint">拆分未启用（服务端 MEMORY_SPLIT=false）。</p><div class="modal-actions"><button class="ghost" type="button" data-modal-cancel>关闭</button></div></div>`;
          wireSplitDialogChrome(body);
          return;
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.message || String(response.status));
        const items = Array.isArray(data.items) ? data.items : [];
        if (!items.length) {
          body.innerHTML = `<div class="mem-split"><p class="set-hint">这个范围没有超过 200 字的长记忆，不需要拆。</p><div class="modal-actions"><button class="ghost" type="button" data-modal-cancel>关闭</button></div></div>`;
          wireSplitDialogChrome(body);
          return;
        }
        const totalAtoms = items.reduce((sum, item) => sum + (Number(item.atomCount) || 0), 0);
        body.innerHTML = `<div class="mem-split">
          <div class="mem-split-modes" role="radiogroup" aria-label="拆分方式">
            <button class="mem-split-mode is-on" type="button" data-split-mode="code">代码拆分</button>
            <button class="mem-split-mode" type="button" data-split-mode="smart">智能拆分</button>
          </div>
          <p class="set-hint mem-split-note">代码拆分：按文件摘要或正文句子机械切分，<b>不调模型、不花 token</b>。</p>
          <div class="mem-split-model" id="mem-split-model" hidden></div>
          <div class="mem-split-summary"><b>${items.length}</b> 条长记忆 · 预计 <b>${totalAtoms}</b> 条原子${Number(data.unmatched) > 0 ? ` · ${Number(data.unmatched)} 条没有源文件，用正文拆` : ""}</div>
          <div class="mem-split-list">${items.map((item) => splitCandidateMarkup(item)).join("")}</div>
          <div class="mem-split-foot">
            <span class="mem-split-picked">已选 ${items.length} 条</span>
            <div class="modal-actions">
              <button class="ghost" type="button" data-modal-cancel>取消</button>
              <button class="modal-primary" type="button" data-split-start>开始拆分</button>
            </div>
          </div>
        </div>`;
        wireSplitDialogChrome(body);

        const start = body.querySelector("[data-split-start]");
        const boxes = [...body.querySelectorAll("[data-split-id]")];
        const note = body.querySelector(".mem-split-note");
        const modelBox = body.querySelector("#mem-split-model");
        const modeButtons = [...body.querySelectorAll("[data-split-mode]")];
        const picked = () => boxes.filter((box) => box.checked);
        let mode = "code";
        let modelValue = "";

        const updatePicked = () => {
          const count = picked().length;
          const label = body.querySelector(".mem-split-picked");
          if (label) label.textContent = `已选 ${count} 条`;
          if (start) start.disabled = count === 0;
          if (start && mode === "smart") start.textContent = `智能拆分选中 ${count} 条`;
        };

        const renderModelBox = (models) => {
          if (!models || models.length === 0) {
            modelBox.innerHTML = `<p class="set-hint is-error">这台机器还没配可用模型，智能拆分用不了。</p>`;
            return;
          }
          const options = models
            .map(
              (entry) =>
                `<option value="${attr(`${entry.provider}\u0000${entry.modelId}`)}" ${entry.current ? "selected" : ""}>${esc(entry.label)}</option>`,
            )
            .join("");
          modelBox.innerHTML = `<label class="mem-split-model-row">
              <span>用哪个模型</span>
              <select id="mem-split-model-select">${options}</select>
            </label>
            <p class="set-hint">每条长记忆调用一次模型（独立请求，不占当前对话上下文），会消耗 token。</p>`;
          const select = modelBox.querySelector("#mem-split-model-select");
          const first = models.find((entry) => entry.current) ?? models[0];
          modelValue = `${first.provider}\u0000${first.modelId}`;
          select?.addEventListener("change", () => {
            modelValue = select.value;
          });
        };

        const setMode = (next) => {
          mode = next;
          for (const button of modeButtons) {
            button.classList.toggle("is-on", button.getAttribute("data-split-mode") === next);
          }
          modelBox.hidden = next !== "smart";
          if (next === "smart") {
            note.innerHTML = "智能拆分：用所选模型把一条长记忆拆成几条原子，每条都要求原文逐字引文；<b>会消耗 token</b>，先出预览，你确认后才写库。";
            void loadSplitModels().then(renderModelBox);
          } else {
            note.innerHTML = "代码拆分：按文件摘要或正文句子机械切分，<b>不调模型、不花 token</b>。";
          }
          updatePicked();
        };
        for (const button of modeButtons) {
          button.addEventListener("click", () => setMode(button.getAttribute("data-split-mode") || "code"));
        }

        for (const box of boxes) box.addEventListener("change", updatePicked);

        start?.addEventListener("click", async () => {
          const ids = picked().map((box) => box.getAttribute("data-split-id") || "").filter(Boolean);
          if (!ids.length) return;
          start.disabled = true;
          if (mode === "smart") {
            start.textContent = "正在让模型拆…";
            await runSmartSplitPreview(body, scope, ids, modelValue, gen);
            return;
          }
          start.textContent = "拆分中…";
          try {
            const applyResponse = await request("/api/v1/agent/memory/split/apply", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ scope, ids }),
            });
            const result = await applyResponse.json().catch(() => ({}));
            if (!applyResponse.ok) throw new Error(result.message || String(applyResponse.status));
            closeModal();
            toast(`已拆分 ${Number(result.documents) || 0} 条，新增 ${Number(result.atoms) || 0} 条原子`);
            await refreshMemoryGroups(gen);
            void loadMemoryDocuments(gen);
          } catch (error) {
            if (error.message !== "forbidden") toast(`拆分失败：${error.message}`);
            start.disabled = false;
            start.textContent = "开始拆分";
          }
        });
      } catch (error) {
        if (error.message === "forbidden") return;
        body.innerHTML = `<div class="mem-split"><p class="set-hint is-error">读取长记忆失败：${esc(error.message)}</p><div class="modal-actions"><button class="ghost" type="button" data-modal-cancel>关闭</button></div></div>`;
        wireSplitDialogChrome(body);
      }
    })();
  }, { className: "modal-split" });
}

/** 智能拆分的模型清单：直接用现有 /agent/model 投影（按供应商分组、带 hasKey）。 */
async function loadSplitModels() {
  try {
    const response = await request("/api/v1/agent/model", { cache: "no-store" });
    if (!response.ok) return [];
    const data = await response.json().catch(() => ({}));
    const current = data?.current || null;
    const out = [];
    for (const provider of Array.isArray(data?.providers) ? data.providers : []) {
      if (provider?.hasKey === false) continue;
      for (const model of Array.isArray(provider?.models) ? provider.models : []) {
        const modelId = String(model?.id || "");
        if (!modelId) continue;
        const isCurrent = current?.providerId === provider.id && current?.modelId === modelId;
        out.push({
          provider: String(provider.id),
          modelId,
          label: `${provider.label || provider.id} · ${modelId}`,
          current: isCurrent,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 智能拆分：先出预览（不写库），确认后再应用。 */
async function runSmartSplitPreview(body, scope, ids, modelValue, gen) {
  const panel = body.querySelector(".mem-split");
  const list = body.querySelector(".mem-split-list");
  const foot = body.querySelector(".mem-split-foot");
  const start = body.querySelector("[data-split-start]");
  const note = body.querySelector(".mem-split-note");
  const [provider, modelId] = String(modelValue || "").split("\u0000");
  const model = provider && modelId ? { provider, modelId } : null;
  if (note) note.textContent = `正在让模型拆 ${ids.length} 条，每条一次调用，请稍等…`;
  if (start) {
    start.disabled = true;
    start.textContent = "正在拆…";
  }
  try {
    const response = await request("/api/v1/agent/memory/split/smart", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope, ids, ...(model ? { model } : {}) }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    const records = Array.isArray(data.records) ? data.records : [];
    const usable = records.filter((record) => Array.isArray(record.atoms) && record.atoms.length > 0);
    if (!usable.length) {
      if (note) {
        note.innerHTML = `模型没能拆出可用的原子（${records.length} 条都失败了）。可以换一个模型再试，或改用代码拆分。`;
      }
      if (start) {
        start.disabled = false;
        start.textContent = "重新智能拆分";
      }
      return;
    }
    const totalAtoms = usable.reduce((sum, record) => sum + record.atoms.length, 0);
    list.innerHTML = usable
      .map((record) => smartSplitPreviewMarkup(record))
      .join("");
    if (note) {
      note.innerHTML = `模型拆出 <b>${totalAtoms}</b> 条原子（${usable.length} 条长记忆）· 用 ${esc(data.model || "所选模型")}；每条都带原文引文，确认后才会写库。`;
    }
    if (foot) {
      foot.innerHTML = `<span class="mem-split-picked">${usable.length} 条待应用</span>
        <div class="modal-actions">
          <button class="ghost" type="button" data-modal-cancel>取消</button>
          <button class="modal-primary" type="button" data-smart-apply>应用这批拆分</button>
        </div>`;
      wireSplitDialogChrome(body);
      foot.querySelector("[data-smart-apply]")?.addEventListener("click", async (event) => {
        const applyButton = event.currentTarget;
        applyButton.disabled = true;
        applyButton.textContent = "应用中…";
        try {
          const applyResponse = await request("/api/v1/agent/memory/split/smart/apply", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ scope, records: usable }),
          });
          const result = await applyResponse.json().catch(() => ({}));
          if (!applyResponse.ok) throw new Error(result.message || String(applyResponse.status));
          closeModal();
          toast(`已拆分 ${Number(result.documents) || 0} 条，新增 ${Number(result.atoms) || 0} 条原子`);
          await refreshMemoryGroups(gen);
          void loadMemoryDocuments(gen);
        } catch (error) {
          if (error.message !== "forbidden") toast(`应用失败：${error.message}`);
          applyButton.disabled = false;
          applyButton.textContent = "应用这批拆分";
        }
      });
    }
    void panel;
  } catch (error) {
    if (error.message === "forbidden") return;
    if (note) note.textContent = `智能拆分失败：${error.message}`;
    if (start) {
      start.disabled = false;
      start.textContent = "重新智能拆分";
    }
  }
}

/** 智能拆分预览：一条长记忆 → 它拆出的原子（带引文）。 */
function smartSplitPreviewMarkup(record) {
  const kind = MEMORY_KIND_LABEL[record.kind] || record.kind || "记忆";
  const atoms = Array.isArray(record.atoms) ? record.atoms : [];
  return `<div class="mem-split-smart">
    <div class="mem-split-smart-head">
      <span class="mem-split-title">${esc(record.title || "未命名")}</span>
      <span class="mem-split-meta">${esc(kind)} · ${Number(record.chars) || 0} 字 → ${atoms.length} 条${Number(record.dropped) > 0 ? ` · 丢弃 ${Number(record.dropped)} 条无引文` : ""}</span>
    </div>
    ${atoms
      .map(
        (atom) => `<div class="mem-split-atom">
          <div class="mem-split-atom-text">${esc(atom.content)}</div>
          <div class="mem-split-atom-quote">引文：${esc(String(atom.quote || "").slice(0, 120))}</div>
        </div>`,
      )
      .join("")}
  </div>`;
}

function wireSplitDialogChrome(body) {
  body.querySelectorAll("[data-modal-cancel]").forEach((button) => {
    button.addEventListener("click", closeModal);
  });
}

function splitCandidateMarkup(item) {
  const kind = MEMORY_KIND_LABEL[item.kind] || item.kind || "记忆";
  const samples = Array.isArray(item.samples) ? item.samples : [];
  return `<label class="mem-split-row">
    <input type="checkbox" data-split-id="${attr(item.id)}" checked>
    <span class="mem-split-main">
      <span class="mem-split-title">${esc(item.title || "未命名")}</span>
      <span class="mem-split-meta">${esc(kind)} · ${Number(item.chars) || 0} 字 → ${Number(item.atomCount) || 0} 条${item.fallback ? " · 无源文件" : ""}</span>
      ${samples.length ? `<span class="mem-split-samples">${samples.map((sample) => esc(sample)).join(" / ")}</span>` : ""}
    </span>
  </label>`;
}

/** 整理入口：先问"整理谁的"（我的 / 某个同事 / 全部），再决定跑单人或逐个。 */
async function openMemoryConsolidateDialog(gen) {
  if (memoryPageState.batch?.running || memoryPageState.status?.running) {
    toast("正在整理，等它跑完");
    return;
  }
  const pending = memoryPageState.status?.proposals?.length || 0;
  const people = memoryPageState.people?.length
    ? memoryPageState.people
    : [{ scope: "global", label: "我的记忆", count: memoryPageState.counts.all }];
  const total = people.reduce((sum, person) => sum + (Number(person.count) || 0), 0);
  // 默认选"当前正在看的这个人"，省一次点选；当前 scope 不在清单里就落第一个
  const defaultScope = people.some((person) => person.scope === memoryPageState.scope)
    ? memoryPageState.scope
    : people[0]?.scope || "global";
  openModal("整理谁的记忆", (body) => {
    body.innerHTML = `<div class="mem-pick">
      <p class="set-hint">只出建议，不会自动改；应用要你逐条点。</p>
      ${pending ? `<p class="set-hint">上次还有 ${pending} 条没处理；重新整理会替换它们，已应用的不受影响。</p>` : ""}
      ${people
        .map(
          (person) => `<label class="mem-pick-row">
            <input type="radio" name="mem-pick" value="${attr(person.scope)}" ${person.scope === defaultScope ? "checked" : ""}>
            <span class="mem-pick-name">${esc(person.label)}${person.kind === "partner" ? `<span class="mem-a-person-tag">同事</span>` : ""}</span>
            <b>${Number(person.count) || 0}</b>
          </label>`,
        )
        .join("")}
      <label class="mem-pick-row is-all">
        <input type="radio" name="mem-pick" value="__all__">
        <span class="mem-pick-name">全部（逐个整理）</span><b>${total}</b>
      </label>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="modal-primary" type="button" data-modal-start>开始整理</button>
      </div>
    </div>`;
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
    body.querySelector("[data-modal-start]")?.addEventListener("click", () => {
      const picked = body.querySelector('input[name="mem-pick"]:checked')?.value || "global";
      closeModal();
      if (picked === "__all__") {
        void runMemoryConsolidateAll(gen, people);
        return;
      }
      if (picked !== memoryPageState.scope) {
        // 先打这一枪再切页：切页后的状态轮询能看到 running，避免先用旧 scope 渲染。
        void startScopeReview(picked)
          .then((outcome) => {
            switchMemoryScope(picked, gen);
            if (outcome.kind === "sync") {
              memoryPageState.status = {
                running: false,
                startedAt: null,
                generatedAt: outcome.generatedAt || null,
                proposals: outcome.proposals || [],
                source: "live",
                error: null,
                audit: null,
              };
              renderMemoryReviewState();
            }
          })
          .catch((error) => showReviewError(error));
        return;
      }
      void runMemoryConsolidateA(gen);
    });
  });
}

/** 单 scope：POST 一次 review，返回 202/409/200/404 的归一结果。 */
async function startScopeReview(scope) {
  const response = await request(
    `/api/v1/agent/memory/consolidate/review${memoryPageState.consolidateJob ? "?background=1" : ""}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope }),
    },
  );
  const data = await response.json().catch(() => ({}));
  if (response.status === 404) return { kind: "disabled" };
  if (response.status === 202) return { kind: "background", startedAt: data.startedAt || null };
  if (response.status === 409) return { kind: "background", startedAt: data.startedAt || null, already: true };
  if (!response.ok) throw new Error(data.message || String(response.status));
  return {
    kind: "sync",
    generatedAt: data.generatedAt || null,
    proposals: Array.isArray(data.proposals) ? data.proposals : [],
  };
}

function showReviewError(error) {
  if (error?.message === "forbidden") return;
  toast(`整理失败：${error?.message || error}`);
  const statusEl = document.getElementById("mem-a-status");
  if (statusEl) statusEl.textContent = `整理失败：${error?.message || error}`;
}

async function runMemoryConsolidateA(gen) {
  const scope = memoryPageState.scope;
  if (memoryPageState.batch?.running || memoryPageState.status?.running) {
    toast("正在整理，等它跑完");
    return;
  }
  memoryPageState.batch = null;
  const button = document.getElementById("mem-consolidate");
  if (button) {
    button.disabled = true;
    button.textContent = "整理中…";
  }
  try {
    const outcome = await startScopeReview(scope);
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope) return;
    if (outcome.kind === "disabled") {
      toast("整理未启用（服务端 MEMORY_CONSOLIDATE_LLM=false）");
      memoryPageState.canConsolidate = false;
      updateMemoryControls();
      return;
    }
    if (outcome.kind === "background") {
      memoryPageState.status = {
        running: true,
        startedAt: outcome.startedAt || new Date().toISOString(),
        generatedAt: null,
        proposals: [],
        source: "none",
        error: null,
        audit: memoryPageState.status?.audit ?? null,
      };
      renderMemoryReviewState();
      startMemoryPolling(gen);
      return;
    }
    // MEMORY_CONSOLIDATE_JOB=false / 旧服务端：同步结果直接上屏。
    memoryPageState.status = {
      running: false,
      startedAt: null,
      generatedAt: outcome.generatedAt || null,
      proposals: outcome.proposals || [],
      source: "live",
      error: null,
      audit: memoryPageState.status?.audit ?? null,
    };
    renderMemoryReviewState();
  } catch (error) {
    showReviewError(error);
  } finally {
    if (memoryPageAlive(gen)) updateMemoryControls();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 等某个 scope 的整理跑完（最多约 2 分钟），返回建议。 */
async function waitScopeProposals(gen, scope) {
  for (let tick = 0; tick < 80; tick += 1) {
    await sleep(1500);
    if (!memoryPageAlive(gen)) return [];
    const response = await request(
      `/api/v1/agent/memory/consolidate/state?scope=${encodeURIComponent(scope)}`,
      { cache: "no-store" },
    );
    if (response.status === 404) return [];
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    if (data.running !== true) return Array.isArray(data.proposals) ? data.proposals : [];
  }
  throw new Error("等整理结果超时");
}

/** 全部：逐个 scope 跑，建议汇总到 batch，卡片按"来自谁"标注；一个失败不影响下一个。 */
async function runMemoryConsolidateAll(gen, people) {
  if (!people?.length) return;
  if (memoryPageState.batch?.running) {
    toast("正在逐个整理，等它跑完");
    return;
  }
  memoryPageState.status = null;
  memoryPageState.batch = {
    running: true,
    startedAt: new Date().toISOString(),
    total: people.length,
    done: 0,
    label: "",
    proposals: [],
    errors: [],
  };
  renderMemoryReviewState();
  updateMemoryControls();
  try {
    for (const person of people) {
      if (!memoryPageAlive(gen)) return;
      memoryPageState.batch.label = person.label;
      renderMemoryReviewState();
      try {
        const outcome = await startScopeReview(person.scope);
        if (outcome.kind === "disabled") {
          memoryPageState.batch.errors.push({ label: person.label, error: "整理未启用" });
          break;
        }
        const proposals =
          outcome.kind === "sync" ? outcome.proposals || [] : await waitScopeProposals(gen, person.scope);
        for (const proposal of proposals) {
          memoryPageState.batch.proposals.push({
            ...proposal,
            scope: person.scope,
            scopeLabel: person.label,
          });
        }
      } catch (error) {
        memoryPageState.batch.errors.push({
          label: person.label,
          error: error?.message || String(error),
        });
      }
      memoryPageState.batch.done += 1;
      memoryPageState.batch.label = "";
      renderMemoryReviewState();
      updateMemoryControls();
    }
  } finally {
    if (memoryPageAlive(gen)) {
      memoryPageState.batch.running = false;
      renderMemoryReviewState();
      updateMemoryControls();
    } else if (memoryPageState.batch) {
      memoryPageState.batch.running = false;
    }
  }
}

/* 头像预设图库（2026-11-06 落地，2026-11-07 改挂到「人设」弹窗里）：
 * 30 张 PNG（10 男 / 20 女）由 web.ts 的 /assets/preset/:file 白名单路由供图。
 * 原来这里还有一整页「设置 → 头像」（选对象 + 网格 + 上传 + 保存），
 * 2026-11-07 合并进人设弹窗后整页删除——头像不是独立设置项，是这个角色的一部分。 */

const MEMORY_PROMOTION_KIND_LABEL = {
  episode: "情节",
  fact: "事实",
  entity: "人事物",
  preference: "偏好",
  contract: "契约",
};

/** 晋升建议的层级标签：episode 按三级模型叫「情节」，事实/人事物/偏好/契约沿用记忆分类名。 */
function memoryPromotionKindLabel(kind) {
  const key = String(kind || "");
  return MEMORY_PROMOTION_KIND_LABEL[key] || MEMORY_KIND_LABEL[key] || key || "记忆";
}

/** 晋升建议一条（2026-12-20 3.1）：目标层高亮、源正文、确定性证据行、逐条确认/暂不。 */
function memoryPromotionMarkupA(item) {
  const content = String(item?.content || "");
  const sourceLabel = memoryPromotionKindLabel(item?.sourceKind);
  const targetLabel = memoryPromotionKindLabel(item?.targetKind);
  const evidence = item?.evidence && typeof item.evidence === "object" ? item.evidence : {};
  const parts = [];
  if (evidence.taught) parts.push("你说过「记住」");
  const recall = Number(evidence.recallCount) || 0;
  const usage = Number(evidence.usageCount) || 0;
  const mention = Number(evidence.mentionCount) || 0;
  if (recall >= 3) parts.push(`被召回过 ${recall} 次`);
  else if (usage >= 3) parts.push(`用过 ${usage} 次`);
  if (mention >= 2) parts.push(`重复提及 ${mention} 次`);
  const when = memoryShortDate(evidence.createdAt || item?.createdAt || "");
  if (when) parts.push(`记于 ${when}`);
  const long = content.length > 120 || content.includes("\n");
  const preview = content.length > 120 ? `${content.slice(0, 120)}…` : content;
  return `<div class="mem-prop" data-promo-id="${attr(String(item?.id || ""))}" data-promo-target="${attr(String(item?.targetKind || "contract"))}">
    <div class="mem-prop-main">
      <div class="mem-prop-line"><span class="mem-prop-tag is-keep">${esc(`${sourceLabel} → ${targetLabel}`)}</span><span class="mem-prop-text">${esc(preview)}</span></div>
      ${long ? `<details class="mem-prop-more"><summary>看全文</summary><div class="mem-prop-reason">${esc(content)}</div></details>` : ""}
      <div class="mem-prop-reason">${esc(parts.join(" · "))}</div>
    </div>
    <div class="mem-prop-actions">
      <button class="ghost mem-act" type="button" data-promo-confirm>确认晋升</button>
      <button class="ghost mem-act" type="button" data-promo-reject>暂不</button>
    </div>
  </div>`;
}

/** 建议卡折叠（2026-12-23 重做）：超过 3 条默认只露 3 条，点「展开全部」看全。
 *  折叠只藏 DOM（CSS display:none），条目都还在：批量动作与计数照旧按全部算。 */
const SUGGEST_FOLD_LIMIT = 3;

function syncSuggestFold(card) {
  if (!card) return;
  const list = card.querySelector(".mem-a-props-list");
  const fold = card.querySelector("[data-sugg-fold]");
  if (!list || !fold) return;
  const total = list.querySelectorAll(".mem-prop").length;
  const expanded = card.classList.contains("is-expanded");
  card.classList.toggle("is-folded", !expanded);
  fold.hidden = total <= SUGGEST_FOLD_LIMIT;
  fold.textContent = expanded ? "收起" : `展开全部 ${total} 条`;
}

export { applyMemoryProposalA, clearMemoryProposalCard, dismissMemoryProposalA, forgetMemoryItem, loadMemoryGroup, loadMemoryReviewState, loadMemoryVoid, memoryItemMarkupA, memoryPromotionMarkupA, memoryProposalMarkupA, memorySupersededItemMarkupA, openMemoryConsolidateDialog, openMemoryItemFull, openMemorySplitDialog, refreshMemoryGroups, renderMemoryProposalCards, renderMemoryReviewState, restoreMemoryItem, runMemoryConsolidateA, supersedeMemoryItem, syncSuggestFold };
