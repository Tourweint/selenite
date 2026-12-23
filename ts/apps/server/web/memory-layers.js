/**
 * 记忆页 · 四层 Tab（2026-12-23 记忆四层与归属）
 *
 * 在现有「记忆索引」之外增加：注入层 / 每日原始层 / 主题画像 / 检索统计 / 项目记忆。
 * 全部只读浏览；写操作只有两个：手动「提升为共享」与「重新拼装」（重算派生快照）。
 * 依赖 DOM；静态接线由 web-memory-layers.test.mjs 守。
 */

import { attr, esc } from "./markdown.js";
import { request } from "./net.js";
import { closeModal, openConfirm, openModal, toast } from "./ui-atoms.js";

export const MEMORY_LAYERS = [
  { id: "index", label: "记忆索引" },
  { id: "inject", label: "注入层" },
  { id: "daily", label: "每日原始层" },
  { id: "profiles", label: "主题画像" },
  { id: "stats", label: "检索统计" },
  { id: "projects", label: "项目记忆" },
];

/* 视图图标（2026-12-23 重做）：Lucide 线性图标，线宽与条目行图标一致（1.8）。
   只给左栏这六个 tab 用，不进共享 icons.js——别处没有第二处要画同一批图形。 */
const LAYER_ICON = {
  index: '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/>',
  inject: '<path d="M12 17V3"/><path d="m6 11 6 6 6-6"/><path d="M19 21H5"/>',
  daily: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="M8 14h.01"/><path d="M12 14h.01"/><path d="M16 14h.01"/><path d="M8 18h.01"/><path d="M12 18h.01"/><path d="M16 18h.01"/>',
  profiles: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><path d="M9 9h.01"/><path d="M15 9h.01"/>',
  stats: '<path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
  projects: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
};

function layerIconMarkup(id) {
  const path = LAYER_ICON[id];
  if (!path) return "";
  return `<svg class="mem-layer-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

const SECTION_LABEL = {
  memory: "MEMORY.md",
  user: "USER.md",
  alignment: "alignment.md",
  people: "人物索引",
  groups: "群组索引",
};

const CATEGORY_LABEL = {
  people: "人物",
  groups: "群组",
  topics: "主题",
  shopping: "购物",
  travel: "出行",
};

const KIND_LABEL = {
  contract: "规矩",
  preference: "偏好",
  intention: "打算",
  fact: "事实",
  entity: "人事物",
  episode: "经历",
  experience: "经验",
  work: "履历",
  impression: "印象",
};

const STATUS_LABEL = {
  active: "生效中",
  superseded: "已作废",
  archived: "已归档",
  stale: "待重算",
};

const layerState = {
  layer: "index",
  day: "",
  projectId: "",
  docId: "",
  loading: false,
};

export function currentMemoryLayer() {
  return layerState.layer;
}

export function memoryLayerTabsMarkup() {
  return `<nav class="mem-layer-tabs" id="mem-layer-tabs" role="tablist" aria-label="记忆四层">
    ${MEMORY_LAYERS.map(
      (layer) =>
        `<button class="mem-layer-tab ${layer.id === "index" ? "on" : ""}" type="button" role="tab"
          data-mem-layer="${layer.id}" aria-selected="${layer.id === "index" ? "true" : "false"}">${layerIconMarkup(layer.id)}<span>${esc(layer.label)}</span></button>`,
    ).join("")}
  </nav>`;
}

export function memoryLayerViewsMarkup() {
  return MEMORY_LAYERS.filter((layer) => layer.id !== "index")
    .map(
      (layer) =>
        `<div class="mem-layer-view" id="mem-layer-${layer.id}" hidden><div class="set-hint">读取中…</div></div>`,
    )
    .join("");
}

function layerBox(layer) {
  return document.getElementById(`mem-layer-${layer}`);
}

function switchMemoryLayerView(layer) {
  layerState.layer = layer;
  for (const item of MEMORY_LAYERS) {
    const view = layerBox(item.id);
    if (view) view.hidden = item.id !== layer;
  }
  for (const button of document.querySelectorAll("#mem-layer-tabs [data-mem-layer]")) {
    const on = button.getAttribute("data-mem-layer") === layer;
    button.classList.toggle("on", on);
    button.setAttribute("aria-selected", on ? "true" : "false");
  }
  // 类型只属于「记忆索引」这个视图：其它视图不显示，避免把全局筛选和视图混成一层
  const sub = document.getElementById("mem-a-index-sub");
  if (sub) sub.hidden = layer !== "index";
}

function formatStamp(value) {
  const date = new Date(String(value || ""));
  if (Number.isNaN(date.getTime())) return String(value || "—");
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function errorMarkup(message) {
  return `<div class="card mem-layer-empty is-error">${esc(message)}</div>`;
}

async function jsonOf(response) {
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new Error(data?.message || `请求失败（${response.status}）`);
  }
  return data;
}

async function reloadCurrentLayer(gen, scope) {
  const layer = layerState.layer;
  if (layer === "index") return;
  const box = layerBox(layer);
  if (!box) return;
  layerState.loading = true;
  try {
    if (layer === "inject") await loadInjectLayer(box, scope);
    else if (layer === "daily") await loadDailyLayer(box, scope);
    else if (layer === "profiles") await loadProfilesLayer(box, scope);
    else if (layer === "stats") await loadStatsLayer(box, scope);
    else if (layer === "projects") await loadProjectsLayer(box, scope);
  } catch (error) {
    if (error?.message === "forbidden") return;
    if (layerBox(layer) === box) box.innerHTML = errorMarkup(error?.message || "读取失败");
  } finally {
    layerState.loading = false;
  }
}

export function reloadActiveMemoryLayer(gen, scope) {
  return reloadCurrentLayer(gen, scope || "global");
}

export function wireMemoryLayerTabs(gen, getScope) {
  const nav = document.getElementById("mem-layer-tabs");
  if (!nav) return;
  nav.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-mem-layer]");
    if (!button) return;
    const layer = button.getAttribute("data-mem-layer") || "index";
    if (layer === layerState.layer) return;
    switchMemoryLayerView(layer);
    void reloadCurrentLayer(gen, getScope());
  });
  // 首屏若还停在非索引层（切页回来），刷新一次
  if (layerState.layer !== "index") {
    switchMemoryLayerView(layerState.layer);
    void reloadCurrentLayer(gen, getScope());
  }
}

function wireLayerBox(box, layer, gen, scope) {
  box.onclick = async (event) => {
    const rebuild = event.target.closest?.("[data-mem-layers-rebuild]");
    if (rebuild) {
      rebuild.disabled = true;
      try {
        const response = await request("/api/v1/agent/memory/layers/rebuild", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope }),
        });
        await jsonOf(response);
        toast("已重新拼装");
        await reloadCurrentLayer(gen, scope);
      } catch (error) {
        if (error?.message !== "forbidden") toast(`重算失败：${error?.message || error}`);
        rebuild.disabled = false;
      }
      return;
    }
    if (layer === "daily") {
      const dayButton = event.target.closest?.("[data-mem-day]");
      if (dayButton) {
        layerState.day = dayButton.getAttribute("data-mem-day") || "";
        void loadDailyLayer(box, scope);
        return;
      }
      const shareButton = event.target.closest?.("[data-mem-share]");
      if (shareButton) {
        const id = shareButton.getAttribute("data-mem-share") || "";
        if (!id) return;
        const ok = await openConfirm({
          title: "提升为共享",
          message: "把这条执事私有记忆提升为共享记忆？",
          detail: "会在「共享记忆（关于我）」里新建一条（保留原执事出处）；原执事私有记录不动。",
          confirmText: "提升为共享",
        });
        if (!ok) return;
        shareButton.disabled = true;
        try {
          const response = await request(`/api/v1/agent/memory/${encodeURIComponent(id)}/promote-shared`, {
            method: "POST",
          });
          const data = await jsonOf(response);
          toast(data.existing ? "共享里已有同一条" : "已提升为共享");
          await reloadCurrentLayer(gen, scope);
        } catch (error) {
          if (error?.message !== "forbidden") toast(`提升失败：${error?.message || error}`);
          shareButton.disabled = false;
        }
        return;
      }
    }
    if (layer === "profiles") {
      const claimChip = event.target.closest?.("[data-mem-claim]");
      if (claimChip) {
        void openClaimTrace(claimChip.getAttribute("data-mem-claim") || "");
      }
      return;
    }
    if (layer === "projects") {
      const projectButton = event.target.closest?.("[data-proj-id]");
      if (projectButton) {
        layerState.projectId = projectButton.getAttribute("data-proj-id") || "";
        layerState.docId = "";
        void loadProjectsLayer(box, scope);
        return;
      }
      const docButton = event.target.closest?.("[data-proj-doc]");
      if (docButton) {
        layerState.docId = docButton.getAttribute("data-proj-doc") || "";
        void loadProjectsLayer(box, scope);
      }
    }
  };
}

async function loadInjectLayer(box, scope) {
  wireLayerBox(box, "inject", 0, scope);
  box.innerHTML = `<div class="set-hint">读取中…</div>`;
  const response = await request(`/api/v1/agent/memory/inject?scope=${encodeURIComponent(scope)}`, {
    cache: "no-store",
  });
  const data = await jsonOf(response);
  const snapshots = Array.isArray(data.snapshots) ? data.snapshots : [];
  const head = `<div class="mem-layer-head">
      <div class="mem-layer-head-main">
        <span class="mem-layer-title">注入层快照</span>
        <span class="mem-layer-sub">${esc(data.renderedDir || ".data/memory/rendered/")}</span>
      </div>
      <button class="ghost" type="button" data-mem-layers-rebuild>重新拼装</button>
    </div>`;
  if (snapshots.length === 0) {
    box.innerHTML = `${head}<div class="card mem-layer-empty">还没有拼装过。点「重新拼装」按当前记忆生成模板快照（零模型，可复现）。</div>`;
    return;
  }
  box.innerHTML = `${head}<div class="mem-layer-list">${snapshots
    .map(
      (snapshot) => `<section class="card mem-layer-card">
        <div class="mem-layer-card-head">
          <b>${esc(SECTION_LABEL[snapshot.section] || snapshot.section)}</b>
          <span class="mem-layer-meta">${esc(formatStamp(snapshot.generatedAt))} · 来源 ${Number(snapshot.sourceCount) || 0} 条 · 约 ${Number(snapshot.estimatedTokens) || 0} tokens · hash ${esc(String(snapshot.hash || "").slice(0, 12))}</span>
        </div>
        <pre class="mem-layer-md">${esc(String(snapshot.contentMd || ""))}</pre>
      </section>`,
    )
    .join("")}</div>`;
}

async function loadDailyLayer(box, scope) {
  wireLayerBox(box, "daily", 0, scope);
  box.innerHTML = `<div class="set-hint">读取中…</div>`;
  const listResponse = await request(`/api/v1/agent/memory/daily?scope=${encodeURIComponent(scope)}`, {
    cache: "no-store",
  });
  const listData = await jsonOf(listResponse);
  const days = Array.isArray(listData.days) ? listData.days : [];
  if (days.length === 0) {
    box.innerHTML = `<div class="card mem-layer-empty">这一天还没有记忆（每日层按记忆创建时间本地日期一天一个文件）。</div>`;
    return;
  }
  if (!layerState.day || !days.some((day) => day.date === layerState.day)) {
    layerState.day = days[0].date;
  }
  const dayBar = `<div class="mem-layer-days">${days
    .map(
      (day) => `<button class="mem-layer-day ${day.date === layerState.day ? "on" : ""}" type="button"
        data-mem-day="${attr(day.date)}">${esc(day.date)}<b>${Number(day.count) || 0}</b></button>`,
    )
    .join("")}</div>`;
  const dayResponse = await request(
    `/api/v1/agent/memory/daily/${encodeURIComponent(layerState.day)}?scope=${encodeURIComponent(scope)}`,
    { cache: "no-store" },
  );
  const dayData = await jsonOf(dayResponse);
  const items = Array.isArray(dayData.items) ? dayData.items : [];
  const isPrivate = String(scope).startsWith("partner:");
  const cards = items
    .map((item) => {
      const status = String(item.status || "active");
      const quote = item.quote ? `<div class="mem-layer-quote">原话：${esc(String(item.quote))}</div>` : "";
      const sourceRef = item.sourceRef
        ? `<div class="mem-layer-source">来源：${esc(String(item.sourceRef))}</div>`
        : "";
      const chain = item.supersededBy
        ? `<div class="mem-layer-chain">被取代 → ${esc(String(item.supersededBy))}${item.supersededAt ? `（${esc(formatStamp(item.supersededAt))}）` : ""}</div>`
        : "";
      const share = isPrivate && status === "active"
        ? `<button class="ghost mem-layer-share" type="button" data-mem-share="${attr(item.id)}">提升为共享</button>`
        : "";
      return `<article class="card mem-layer-claim">
        <div class="mem-layer-claim-head">
          <span class="mem-layer-status is-${esc(status)}">${esc(STATUS_LABEL[status] || status)}</span>
          <span class="mem-layer-meta">${esc(formatStamp(item.createdAt))}</span>
        </div>
        <div class="mem-layer-claim-content">${esc(String(item.content || ""))}</div>
        ${quote}${sourceRef}${chain}
        <div class="mem-layer-claim-foot">
          <span class="mem-layer-kind">${esc(KIND_LABEL[item.kind] || item.kind)}</span>
          ${share}
        </div>
      </article>`;
    })
    .join("");
  box.innerHTML = `${dayBar}<div class="mem-layer-list">${cards || `<div class="card mem-layer-empty">这一天没有记忆</div>`}</div>`;
}

async function openClaimTrace(id) {
  if (!id) return;
  try {
    const response = await request(`/api/v1/agent/memory/claim/${encodeURIComponent(id)}`, { cache: "no-store" });
    const data = await jsonOf(response);
    const record = data.record || {};
    openModal(
      "溯源链",
      (body) => {
        const quote = record.quote ? `<div class="mem-layer-quote">原话：${esc(String(record.quote))}</div>` : "";
        const ref = record.sourceRef
          ? `<div class="mem-layer-source">来源：${esc(String(record.sourceRef))}</div>`
          : "";
        const chain = record.supersededBy
          ? `<div class="mem-layer-chain">被取代 → ${esc(String(record.supersededBy))}${record.supersededAt ? `（${esc(formatStamp(record.supersededAt))}）` : ""}</div>`
          : "";
        body.innerHTML = `<div class="mem-doc-meta">${esc([KIND_LABEL[record.kind] || record.kind, STATUS_LABEL[record.status] || record.status, formatStamp(record.createdAt)].filter(Boolean).join(" · "))}</div>
          <pre class="mem-doc-body">${esc(String(record.content || ""))}</pre>
          ${quote}${ref}${chain}
          <div class="modal-actions"><button class="modal-primary" type="button" data-modal-ok>关闭</button></div>`;
        body.querySelector("[data-modal-ok]")?.addEventListener("click", closeModal);
      },
      { className: "modal-doc" },
    );
  } catch (error) {
    if (error?.message !== "forbidden") toast(`读取失败：${error?.message || error}`);
  }
}

async function loadProfilesLayer(box, scope) {
  wireLayerBox(box, "profiles", 0, scope);
  box.innerHTML = `<div class="set-hint">读取中…</div>`;
  const response = await request(`/api/v1/agent/memory/profiles?scope=${encodeURIComponent(scope)}`, {
    cache: "no-store",
  });
  const data = await jsonOf(response);
  const profiles = Array.isArray(data.profiles) ? data.profiles : [];
  if (profiles.length === 0) {
    box.innerHTML = `<div class="card mem-layer-empty">还没有主题画像。每晚整理或点「注入层 → 重新拼装」后按 active claim 模板生成。</div>`;
    return;
  }
  const groups = new Map();
  for (const profile of profiles) {
    const list = groups.get(profile.category) || [];
    list.push(profile);
    groups.set(profile.category, list);
  }
  box.innerHTML = [...groups.entries()]
    .map(
      ([category, list]) => `<section class="mem-layer-group">
        <div class="mem-layer-group-head"><span>${esc(CATEGORY_LABEL[category] || category)}</span><b>${list.length}</b></div>
        <div class="mem-layer-list">${list
          .map(
            (profile) => `<article class="card mem-layer-card">
              <div class="mem-layer-card-head">
                <b>${esc(profile.subjectKey)}</b>
                <span class="mem-layer-status is-${esc(profile.status)}">${esc(STATUS_LABEL[profile.status] || profile.status)}</span>
                <span class="mem-layer-meta">${esc(formatStamp(profile.generatedAt))}</span>
              </div>
              <pre class="mem-layer-md">${esc(String(profile.contentMd || ""))}</pre>
              <div class="mem-layer-derived">来源：${(profile.derivedFrom || [])
                .map(
                  (id) =>
                    `<button class="mem-layer-chip" type="button" data-mem-claim="${attr(id)}" title="${attr(id)}">${esc(String(id).slice(0, 8))}</button>`,
                )
                .join("")}</div>
            </article>`,
          )
          .join("")}</div>
      </section>`,
    )
    .join("");
}

async function loadStatsLayer(box, scope) {
  box.innerHTML = `<div class="set-hint">读取中…</div>`;
  const response = await request(`/api/v1/agent/memory/stats?scope=${encodeURIComponent(scope)}`, {
    cache: "no-store",
  });
  const data = await jsonOf(response);
  const claims = data.claims || {};
  const profiles = data.profiles || {};
  const byKind = claims.byKind && typeof claims.byKind === "object" ? claims.byKind : {};
  const cells = [
    ["总 claim", Number(claims.total) || 0],
    ["生效中", Number(claims.active) || 0],
    ["已作废", Number(claims.superseded) || 0],
    ["已归档", Number(claims.archived) || 0],
    ["有效画像", Number(profiles.active) || 0],
    ["待重算画像", Number(profiles.stale) || 0],
  ];
  box.innerHTML = `<div class="mem-layer-stats">
      ${cells.map(([label, value]) => `<div class="card mem-layer-stat"><b>${value}</b><span>${esc(label)}</span></div>`).join("")}
    </div>
    <div class="card mem-layer-card">
      <div class="mem-layer-card-head"><b>按类型</b><span class="mem-layer-meta">FTS 检索索引：${data.fts ? "可用" : "不可用"}</span></div>
      <div class="mem-layer-kinds">${
        Object.keys(byKind).length
          ? Object.entries(byKind)
              .sort((a, b) => Number(b[1]) - Number(a[1]))
              .map(([kind, count]) => `<span class="mem-layer-pill">${esc(KIND_LABEL[kind] || kind)} <b>${count}</b></span>`)
              .join("")
          : `<span class="set-hint">暂无 claim</span>`
      }</div>
      <div class="mem-layer-meta">最近拼装：${esc(data.lastSnapshotAt ? formatStamp(data.lastSnapshotAt) : "未拼装")} · 最近画像：${esc(data.lastProfileAt ? formatStamp(data.lastProfileAt) : "未生成")}</div>
    </div>`;
}

async function loadProjectsLayer(box, scope) {
  if (!layerState.projectId) box.innerHTML = `<div class="set-hint">读取中…</div>`;
  const response = await request("/api/v1/agent/memory/project-docs", { cache: "no-store" });
  const data = await jsonOf(response);
  const projects = Array.isArray(data.projects) ? data.projects : [];
  if (projects.length === 0) {
    box.innerHTML = `<div class="card mem-layer-empty">还没有登记项目（或项目库不可用）。项目记忆与人的记忆分开，只读浏览各项目的 AGENTS.md 与基线文档。</div>`;
    return;
  }
  if (!layerState.projectId || !projects.some((project) => project.id === layerState.projectId)) {
    // 默认选中第一个有文档的项目（2026-12-23 重做）：按列表顺序选第一个的话，
    // 首屏右栏常常是空的（那个项目没有 AGENTS.md / 基线文档）。
    const withDocs = projects.find((project) => Array.isArray(project.docs) && project.docs.length > 0);
    layerState.projectId = (withDocs || projects[0]).id;
    layerState.docId = "";
  }
  const project = projects.find((item) => item.id === layerState.projectId) || projects[0];
  const docs = Array.isArray(project.docs) ? project.docs : [];
  if (!layerState.docId || !docs.some((doc) => doc.id === layerState.docId)) {
    layerState.docId = docs[0]?.id || "";
  }
  let docContent = "";
  if (layerState.docId) {
    const docResponse = await request(
      `/api/v1/agent/memory/project-docs/${encodeURIComponent(project.id)}/${encodeURIComponent(layerState.docId)}`,
      { cache: "no-store" },
    );
    const docData = await jsonOf(docResponse);
    docContent = `<section class="card mem-layer-card">
      <div class="mem-layer-card-head"><b>${esc(docData.path || docData.title || "")}</b><span class="mem-layer-meta">${esc(docData.projectName || "")}</span></div>
      <pre class="mem-layer-md">${esc(String(docData.content || ""))}</pre>
    </section>`;
  }
  box.innerHTML = `<div class="mem-layer-projects">
      <aside class="mem-layer-project-list">
        ${projects
          .map(
            (item) => `<button class="mem-layer-project ${item.id === project.id ? "on" : ""}" type="button" data-proj-id="${attr(item.id)}">
              <span>${esc(item.name)}</span>${item.archived ? `<small>已归档</small>` : ""}<b>${(item.docs || []).length}</b>
            </button>`,
          )
          .join("")}
      </aside>
      <div class="mem-layer-project-main">
        <div class="mem-layer-docs">${docs
          .map(
            (doc) => `<button class="mem-layer-doc ${doc.id === layerState.docId ? "on" : ""}" type="button" data-proj-doc="${attr(doc.id)}" title="${attr(doc.path)}">
              ${esc(doc.title)}<small>${esc(String(doc.chars || 0))} 字</small>
            </button>`,
          )
          .join("") || `<span class="set-hint">这个项目没有 AGENTS.md 或 docs/基线文档</span>`}</div>
        ${docContent || `<div class="card mem-layer-empty">选一份文档只读查看</div>`}
      </div>
    </div>`;
  void scope;
}

export function resetMemoryLayers() {
  layerState.layer = "index";
  layerState.day = "";
  layerState.projectId = "";
  layerState.docId = "";
}