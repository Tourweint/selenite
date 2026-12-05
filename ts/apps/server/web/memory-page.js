/**
 * 记忆页 A 版：骨架、分组、摘要
 *
 * 2026-11-23：顶部新增「记忆库」卡（原生 / 外部接入两态，切换只换后面的库）。
 * 其余仍是 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出的原文搬运。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { el } from "./dom.js";
import { chevSvg } from "./icons.js";
import { attr, esc } from "./markdown.js";
import { applyMemoryProposalA, clearMemoryProposalCard, dismissMemoryProposalA, forgetMemoryItem, loadMemoryGroup, loadMemoryReviewState, memoryItemMarkupA, openMemoryConsolidateDialog, openMemoryItemFull, openMemorySplitDialog, supersedeMemoryItem } from "./memory-items.js";
import { request } from "./net.js";
// 提醒沉淀（2026-11-19 批4）：入口动作与建议卡（采纳/忽略）走同一个轻模块。
import { runReminderDistill } from "./reminder-distill.js";
import { currentInjectTab, currentSettingsPage } from "./route.js";
import { sectionMarkup } from "./settings-atoms.js";
import { MEMORY_KIND_LABEL, MEMORY_KIND_ORDER, MEMORY_KIND_TIPS } from "./settings-memory.js";
import { closeModal, openConfirm, openModal, toast } from "./ui-atoms.js";

/* ── 记忆页 A 版（2026-11-13）──────────────────────────────
 * 大字概览 + 分类计数片（唯一筛选）+ 搜索 + 分组折叠 + 可恢复的整理状态。
 * 2026-11-14：工作履历从对话设置档案卡搬进来，作为记忆分组下方的一条独立折叠；
 * 只对 partner scope 显示，不混进「N 条记忆」计数。
 * 旧版页 2026-11-21 随 MEMORY_PAGE_A 退役删除，本页成为唯一形态。
 * 整理：?background=1 立即 202，页面轮询 /consolidate/state；
 * 切页回来能看见"正在整理 / 上次建议 / 失败原因"，同一 scope 在跑时不会重复调模型。 */

const MEMORY_A_PAGE_SIZE = 20;
// 所有分组默认收起（2026-11-15 用户拍板，原 preference/intention 默认展开）：
// 页面只留分组头与计数，展开才按需拉正文。
const MEMORY_A_DEFAULT_OPEN = new Set();

const memoryPageState = {
  gen: 0,
  scope: "global",
  /** 搜索已下线（2026-11-25）：恒为空串；memory-items.js 的竞态守卫还在读它，字段留着。 */
  q: "",
  kind: "",
  counts: { all: 0, byKind: {}, superseded: 0 },
  total: 0,
  groups: new Map(),
  status: null,
  /** 范围清单：{ scope, label, count, kind }；null = 还没读回来。 */
  people: null,
  /** "全部整理"的聚合状态：{ running, total, done, label, proposals, errors }。 */
  batch: null,
  canConsolidate: false,
  canImport: false,
  canSplit: false,
  consolidateJob: false,
  /** 原文档案列表（拆分后可看，不参与召回） */
  docs: null,
  externalLines: [],
  /** 记忆库槽位（2026-11-23 外部记忆库接入）：GET /bank 的规范化结果；null = 未启用/读不到。 */
  bank: null,
  /** "unknown"（还没问） / "enabled"（槽位卡已读回） / "error"（读不到，卡上给重试）。 */
  bankMode: "unknown",
  bankError: "",
  /** 接入表单：是否展开 / JSON 草稿 / 上一次检测结果。 */
  bankFormOpen: false,
  /** 一条 MCP server 定义（或 {servers:{id:{...}}}）的 JSON 草稿；vector 也写在 JSON 里。 */
  bankServerDraft: "",
  bankProbe: null,
  /** 外部库边界原文（GET /bank/catalog，服务端缓存 10 分钟）。 */
  bankCatalog: { loading: false, loaded: false, lines: [], error: "" },
  /** 外部库页面搜索（POST /bank/search）。 */
  bankSearch: { query: "", running: false, hits: [], note: "", error: "" },
  /** 切换库后重渲染索引页的回调（settings-router 注入；缺省时就地刷新）。 */
  rerender: null,
  pollTimer: 0,
};

/** 记忆页「回到顶部」按钮的 scroll 监听；随记忆页装卸（离开设置页/重进时摘掉）。 */
let memoryBacktopHandler = null;

/* 分组正文展开/收起的高度动画（2026-11-25）。
 * 全局 [hidden]{display:none!important} 会直接杀掉 CSS transition，所以这里走 WAAPI：
 * 只动 height / opacity / inline overflow，结束后清掉回 CSS 原样；.open class 仍管组头底色与箭头。
 * memGroupGens 是代际守卫，按 body 节点各记一份（同页可同时展开多个分组，
 * 模块级单计数器会让先展开的那个 .then 被后来的分组打断，留下清不掉的 inline height）：
 * 收起动画还没跑完又被点开时，旧动画的 .then 不能再把正文藏回去。 */
const memGroupGens = new WeakMap();

function bumpMemGroupGen(body) {
  const next = (memGroupGens.get(body) || 0) + 1;
  memGroupGens.set(body, next);
  return next;
}

function animateMemGroup(body, open) {
  if (!body) return;
  body.getAnimations().forEach((a) => a.cancel());
  const mine = bumpMemGroupGen(body);
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (open) {
    body.hidden = false;
    if (reduce) { body.style.height = ""; body.style.overflow = ""; return; }
    const height = body.scrollHeight;
    body.style.overflow = "hidden";
    const animation = body.animate(
      [{ height: "0px", opacity: "0" }, { height: `${height}px`, opacity: "1" }],
      { duration: 200, easing: "cubic-bezier(0,0,.2,1)" },
    );
    animation.finished.catch(() => {}).then(() => {
      if (mine !== (memGroupGens.get(body) || 0)) return;
      body.style.height = "";
      body.style.overflow = "";
    });
  } else {
    if (reduce) { body.hidden = true; return; }
    const height = body.scrollHeight;
    body.style.overflow = "hidden";
    const animation = body.animate(
      [{ height: `${height}px`, opacity: "1" }, { height: "0px", opacity: "0" }],
      { duration: 160, easing: "cubic-bezier(.4,0,1,1)", fill: "forwards" },
    );
    animation.finished.catch(() => {}).then(() => {
      if (mine !== (memGroupGens.get(body) || 0)) return;
      body.hidden = true;
      body.style.height = "";
      body.style.overflow = "";
    });
  }
}

function memoryPageAlive(gen) {
  return (
    memoryPageState.gen === gen &&
    // 2026-11-21：记忆并入「注入」分区，只有落在索引 tab 时才算这一页还活着；
    // 切到关于我 / 上下文 / 工具要停掉整理轮询。
    currentSettingsPage() === "inject" &&
    currentInjectTab() === "memory" &&
    Boolean(document.getElementById("mem-a-groups"))
  );
}

function stopMemoryPolling() {
  if (memoryPageState.pollTimer) {
    clearInterval(memoryPageState.pollTimer);
    memoryPageState.pollTimer = 0;
  }
}

/** 卸掉「回到顶部」监听。只在记忆页重新装配时调（wireMemorySettings / renderSettings 离页），
 *  不能塞进 stopMemoryPolling —— 后者每次读整理状态都会调，会把回顶监听一起摘掉。 */
function stopMemoryBacktop() {
  if (memoryBacktopHandler) {
    el.settingsScroll?.removeEventListener("scroll", memoryBacktopHandler);
    memoryBacktopHandler = null;
  }
}

function startMemoryPolling(gen) {
  if (memoryPageState.pollTimer) return;
  if (!memoryPageAlive(gen)) return;
  memoryPageState.pollTimer = window.setInterval(() => {
    void loadMemoryReviewState(gen);
  }, 1500);
}

function memoryShortDate(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const date = /^\d{4}-\d{2}-\d{2}/.test(raw) ? new Date(`${raw.slice(0, 10)}T00:00:00`) : new Date(raw);
  if (Number.isNaN(date.getTime())) return raw.slice(0, 10);
  const now = new Date();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return date.getFullYear() === now.getFullYear()
    ? `${mm}-${dd}`
    : `${date.getFullYear()}-${mm}-${dd}`;
}

function memoryStatusTime(value) {
  const date = new Date(String(value || ""));
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return date.toDateString() === now.toDateString()
    ? `今天 ${hh}:${mm}`
    : `${memoryShortDate(date.toISOString())} ${hh}:${mm}`;
}

function memoryElapsedSeconds(value) {
  const started = Date.parse(String(value || ""));
  if (Number.isNaN(started)) return 0;
  return Math.max(0, Math.round((Date.now() - started) / 1000));
}

function memorySourceLabel(source) {
  const value = String(source || "");
  if (value === "user") return "你说";
  if (value === "taught") return "你教的";
  if (value === "imported" || value.startsWith("import:")) return "导入";
  if (value === "work") return "派单";
  if (value === "persona") return "长期库";
  if (value.startsWith("extract")) return "对话";
  return value || "—";
}

function memoryGroupOf(kind, total = 0) {
  let group = memoryPageState.groups.get(kind);
  if (!group) {
    group = {
      items: [],
      total,
      loaded: false,
      loading: false,
      error: "",
      open: MEMORY_A_DEFAULT_OPEN.has(kind),
    };
    memoryPageState.groups.set(kind, group);
  }
  if (total > 0) group.total = total;
  return group;
}

/** 外部导入区的来源分节（2026-11-15 当天撤回）：导入条目按 kind 落进普通分组，
 *  条目右上角照常带来源标（memorySourceLabel 把 import:* 标成「导入」），不再单开一区。 */

function memorySettingsMarkup() {
  return sectionMarkup(
    // 2026-11-21：定位从「记忆」改成「记忆索引」——这一页不是全量注入，
    // 是挑哪些值得长期记住；每轮只按相关度取几条进上下文（见「注入」分区）。
    `<span data-tip="${attr(
      "索引 = 从日常里挑出值得长期记住的，按人、按项目分开放；每轮只按相关度取几条注入上下文，不是全量带上。删除、标过时、整理都只影响这份索引。",
    )}">记忆索引</span>`,
    // 2026-11-25 A 版左右布局（用户拍板）：左栏选「谁 / 看什么 / 干什么」，右栏全是内容。
    // 只搬位置，id 与 data-* 一个不动；页头右侧的动作区清空，五个操作只存在于左栏工作台里。
    // 同批下线搜索框，以及分组头、两张建议卡上的解释性小字（可见文案，提示仍在 data-tip 里）。
    `<div class="mem-a-layout">
      <aside class="mem-a-rail">
        <div class="card mem-bank" id="mem-bank" hidden>
          <div class="mem-bank-body" id="mem-bank-body"></div>
        </div>
        <section class="mem-a-rail-block">
          <div class="mem-a-rail-head"><span>范围</span></div>
          <div class="mem-a-people" id="mem-a-people" role="tablist" aria-label="选择记忆范围"></div>
        </section>
        <section class="mem-a-rail-block">
          <div class="mem-a-rail-head"><span>类型</span></div>
          <div class="mem-a-chips" id="mem-a-chips"></div>
        </section>
        <details class="mem-a-workbench">
          <summary class="mem-a-wb-head">
            ${chevSvg("mem-a-chev mem-a-wb-chev chev")}
            <span class="mem-a-gtitle">工作台</span>
          </summary>
          <div class="mem-a-wb-body">
            <div class="mem-a-head-actions">
              <button class="ghost mem-act" type="button" id="mem-distill" hidden
                data-tip="沉淀提醒 = 代码先从最近 30 天收集你反复说过的话（0 token），跳总管蒸馏成教诲建议；你回这里逐条采纳才写进偏好（永不删）。">沉淀提醒</button>
              <button class="ghost mem-act" type="button" id="mem-migrate" hidden
                data-tip="迁移 = 把这个范围的记忆整体搬到另一个项目或「我的记忆」。只搬家，不去重、不调模型；搬迁后原范围就空了。">迁移</button>
              <button class="ghost mem-act" type="button" id="mem-import" hidden>导入</button>
              <button class="ghost mem-act" type="button" id="mem-consolidate" hidden
                data-tip="整理 = 让辅助模型回看最近的记忆，找出重复、过时、说法不一致的条目。&#10;&#10;它只给建议：你逐条点「应用」才会把旧的那条标成过时；不会自动删，也没有「全部应用」。&#10;&#10;这一步会调用一次辅助模型（单独请求，不占当前对话上下文），会消耗 token。">整理</button>
              <button class="btn-primary mem-a-split" type="button" id="mem-split" hidden
                data-tip="拆分记忆 = 把一条超过 200 字、记了很多事的长记忆，拆成几条短原子；完整原文会存进「原文档案」，不删任何东西。&#10;&#10;纯代码拆分，不调用模型、不消耗 token；按文件摘要或正文句子机械切分。">拆分记忆</button>
            </div>
            <details class="mem-a-work mem-a-docs" id="mem-a-docs" hidden>
              <summary class="mem-a-work-head">
                ${chevSvg("mem-a-chev mem-a-work-chev chev")}
                <span class="mem-a-gtitle">原文档案</span>
                <span class="mem-a-gcount" id="mem-a-docs-count">0</span>
              </summary>
              <div class="mem-a-work-body" id="mem-a-docs-list"></div>
            </details>
          </div>
        </details>
      </aside>
      <div class="mem-a-main">
        <div class="card mem-a-overview">
          <div class="mem-a-overview-main">
            <div class="mem-a-total"><b id="mem-a-total">—</b><span>条记忆</span></div>
          </div>
          <div class="mem-a-overview-side">
            <div class="mem-a-status" id="mem-a-status">读取中…</div>
            <div class="mem-a-audit" id="mem-a-audit" hidden></div>
          </div>
        </div>
        <div class="mem-a-run" id="mem-a-run" hidden>
          <span class="mem-a-spinner" aria-hidden="true"></span>
          <span id="mem-a-run-text">正在整理…</span>
          <span class="mem-a-elapsed" id="mem-a-elapsed"></span>
        </div>
        <div class="card mem-a-props" id="mem-a-props-card" hidden>
          <div class="mem-a-props-head">
            <span class="mem-a-props-title" data-tip="整理 = 让模型回看最近的记忆，找出重复、过时、说法不一致的条目。它只给建议：你逐条点「应用」才会把旧的那条标成过时；不会自动改，也没有「全部应用」。">整理建议</span>
            <span class="mem-a-count" id="mem-a-prop-count"></span>
          </div>
          <div class="mem-a-props-list" id="mem-a-props"></div>
        </div>
        <div class="card mem-a-props" id="mem-a-remcard" hidden>
          <div class="mem-a-props-head">
            <span class="mem-a-props-title" data-tip="沉淀建议 = 总管把你反复说的提醒蒸馏出来的教诲候选。点「采纳」才写进偏好（永不删）；「忽略」只是从清单划掉，不写库。">沉淀建议</span>
            <span class="mem-a-count" id="mem-a-rem-count"></span>
          </div>
          <div class="mem-a-props-list" id="mem-a-rem-list"></div>
        </div>
        <div class="mem-a-groups" id="mem-a-groups"><div class="set-hint">读取中…</div></div>
        <details class="mem-a-work" id="mem-a-work" hidden>
          <summary class="mem-a-work-head">
            ${chevSvg("mem-a-chev mem-a-work-chev chev")}
            <span class="mem-a-gtitle">工作履历</span>
            <span class="mem-a-gcount" id="mem-a-work-count">0</span>
          </summary>
          <div class="mem-a-work-body" id="mem-a-work-list"></div>
        </details>
        <div class="mem-a-external" id="mem-a-external" hidden>
          <div class="mem-a-external-main">
            <div class="mem-a-external-title">一生记忆库</div>
            <div class="mem-a-external-line" id="mem-a-external-line"></div>
          </div>
          <button class="ghost mem-act" type="button" id="mem-a-ext-open" hidden>查看</button>
        </div>
      </div>
    </div>
    <button class="mem-a-backtop" type="button" id="mem-a-backtop" hidden
      aria-label="回到顶部" data-tip="回到顶部">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/><path d="M12 19V9"/></svg>
    </button>`,
    `id="mem-a-page"`,
    // 2026-11-25：页头右侧动作区清空（五个操作搬进左栏工作台）。
    "",
  );
}

async function wireMemorySettings({ rerender = null } = {}) {
  const gen = ++memoryPageState.gen;
  stopMemoryPolling();
  stopMemoryBacktop();
  wireMemoryBacktop(gen);
  memoryPageState.scope = "global";
  memoryPageState.kind = "";
  memoryPageState.counts = { all: 0, byKind: {}, superseded: 0 };
  memoryPageState.total = 0;
  memoryPageState.groups.clear();
  memoryPageState.status = null;
  memoryPageState.people = null;
  memoryPageState.batch = null;
  memoryPageState.externalLines = [];
  memoryPageState.rerender = typeof rerender === "function" ? rerender : null;
  memoryPageState.bank = null;
  memoryPageState.bankMode = "unknown";
  memoryPageState.bankError = "";
  memoryPageState.bankFormOpen = false;
  memoryPageState.bankServerDraft = "";
  memoryPageState.bankProbe = null;
  memoryPageState.bankCatalog = { loading: false, loaded: false, lines: [], error: "" };
  memoryPageState.bankSearch = { query: "", running: false, hits: [], note: "", error: "" };

  document.getElementById("mem-a-people")?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-mem-scope]");
    if (!button) return;
    if (memoryPageState.batch?.running) {
      toast("正在逐个整理，等它跑完再切");
      return;
    }
    switchMemoryScope(button.getAttribute("data-mem-scope") || "global", gen);
  });

  // 范围 tabs 溢出横滚（2026-11-15 项目记忆之后一排能到 20 个）：滚动条刻意隐藏（A 版口径），
  // 所以把滚轮直转成横滚、并支持按住拖拽滑动；拖过 6px 就吃掉落点 click，防止拖完误触 tab。
  // 2026-11-25 起这份清单在左栏竖排：横向溢出不成立（max 恒为 0，滚轮分支直接 return），
  // 监听原样保留——竖排时它等价于空转，不必再挂第二套。
  const peopleBox = document.getElementById("mem-a-people");
  if (peopleBox) {
    peopleBox.addEventListener("wheel", (event) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const max = peopleBox.scrollWidth - peopleBox.clientWidth;
      if (max <= 0) return;
      event.preventDefault();
      peopleBox.scrollLeft += event.deltaY;
    }, { passive: false });
    let dragFrom = 0, dragStart = 0, dragged = 0;
    peopleBox.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "touch") return; // 触屏原生能滑
      dragFrom = event.clientX;
      dragStart = peopleBox.scrollLeft;
      dragged = 0;
      const onMove = (moveEvent) => {
        dragged = moveEvent.clientX - dragFrom;
        if (Math.abs(dragged) > 4) peopleBox.scrollLeft = dragStart - dragged;
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (Math.abs(dragged) > 6) {
          peopleBox.addEventListener("click", (clickEvent) => {
            clickEvent.stopPropagation();
            clickEvent.preventDefault();
          }, { capture: true, once: true });
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
  }

  document.getElementById("mem-import")?.addEventListener("click", () => void openMemoryImportDialog(gen));
  document.getElementById("mem-migrate")?.addEventListener("click", () => {
    void openMemoryMigrateDialog(gen);
  });
  document.getElementById("mem-split")?.addEventListener("click", () => {
    void openMemorySplitDialog(gen);
  });
  document.getElementById("mem-consolidate")?.addEventListener("click", () => {
    void openMemoryConsolidateDialog(gen);
  });

  const chips = document.getElementById("mem-a-chips");
  chips?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-mem-kind]");
    if (!button) return;
    const kind = button.getAttribute("data-mem-kind") || "all";
    memoryPageState.kind = kind === "all" || kind === memoryPageState.kind ? "" : kind;
    if (memoryPageState.kind) memoryGroupOf(memoryPageState.kind).open = true;
    renderMemoryChips();
    renderMemoryGroups(gen);
  });

  const groups = document.getElementById("mem-a-groups");
  groups?.addEventListener("click", (event) => {
    const doc = event.target.closest?.("[data-mem-doc]");
    if (doc) {
      void openMemoryDocument(doc.getAttribute("data-mem-doc") || "");
      return;
    }
    const head = event.target.closest?.(".mem-a-ghead");
    if (head) {
      const kind = head.closest("[data-mem-group]")?.getAttribute("data-mem-group") || "";
      const group = memoryGroupOf(kind);
      group.open = !group.open;
      const section = head.closest(".mem-a-group");
      section?.classList.toggle("open", group.open);
      const body = section?.querySelector(".mem-a-gbody");
      animateMemGroup(body, section?.classList.contains("open") === true);
      head.setAttribute("aria-expanded", String(group.open));
      if (group.open && !group.loaded) void loadMemoryGroup(kind, gen);
      return;
    }
    const more = event.target.closest?.("[data-mem-more]");
    if (more) {
      void loadMemoryGroup(more.getAttribute("data-mem-more") || "", gen, { append: true });
      return;
    }
    const view = event.target.closest?.("[data-mem-view]");
    if (view) {
      openMemoryItemFull(view.getAttribute("data-mem-view") || "");
      return;
    }
    const supersede = event.target.closest?.("[data-mem-supersede]");
    if (supersede) {
      void supersedeMemoryItem(supersede.getAttribute("data-mem-supersede") || "", gen);
      return;
    }
    const forget = event.target.closest?.("[data-mem-forget]");
    if (forget) void forgetMemoryItem(forget.getAttribute("data-mem-forget") || "", gen);
  });

  document.getElementById("mem-a-docs-list")?.addEventListener("click", (event) => {
    const doc = event.target.closest?.("[data-doc-id]");
    if (doc) void openMemoryDocument(doc.getAttribute("data-doc-id") || "");
  });

  const props = document.getElementById("mem-a-props");
  props?.addEventListener("click", (event) => {
    const apply = event.target.closest?.("[data-prop-apply]");
    if (apply) {
      void applyMemoryProposalA(apply.closest(".mem-prop"), gen);
      return;
    }
    const ignore = event.target.closest?.("[data-prop-ignore]");
    if (ignore) void dismissMemoryProposalA(ignore.closest(".mem-prop"), gen);
  });

  // 提醒沉淀（2026-11-19 批4）：入口 + 建议卡的采纳 / 忽略。
  document.getElementById("mem-distill")?.addEventListener("click", (event) => {
    void runReminderDistill(event.currentTarget);
  });
  const remList = document.getElementById("mem-a-rem-list");
  remList?.addEventListener("click", (event) => {
    const adopt = event.target.closest?.("[data-rem-adopt]");
    const dismiss = adopt ? null : event.target.closest?.("[data-rem-dismiss]");
    if (!adopt && !dismiss) return;
    const text = (adopt || dismiss)?.closest("[data-rem-item]")?.getAttribute("data-rem-item") || "";
    if (!text) return;
    void applyReminderAdviceRow(adopt ? "adopt" : "dismiss", text, gen);
  });

  document.getElementById("mem-a-ext-open")?.addEventListener("click", () => {
    const lines = memoryPageState.externalLines;
    openModal("一生记忆库", (body) => {
      body.innerHTML = `<div class="mem-a-ext-lines">${lines
        .map((line) => `<p>${esc(line)}</p>`)
        .join("")}</div>
        <div class="modal-actions"><button class="modal-primary" type="button" data-modal-ok>知道了</button></div>`;
      body.querySelector("[data-modal-ok]")?.addEventListener("click", closeModal);
    });
  });

  // 记忆库卡：卡体每次整块重建，监听挂在稳定的 #mem-bank 上（2026-11-23）。
  const bankCard = document.getElementById("mem-bank");
  bankCard?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-bank-action]");
    if (!button) return;
    void handleBankAction(button.getAttribute("data-bank-action") || "", button, gen);
  });
  bankCard?.addEventListener("input", (event) => {
    const target = event.target;
    if (target?.id === "mem-bank-server") memoryPageState.bankServerDraft = target.value;
    else if (target?.id === "mem-bank-q") memoryPageState.bankSearch.query = target.value;
  });
  bankCard?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.target?.id !== "mem-bank-q") return;
    event.preventDefault();
    void searchMemoryBank(gen);
  });

  // 先问槽位（2026-11-23）：GET /bank 回话后才知道当前挂哪个库；读不到就按内置态继续。
  const bank = await loadMemoryBank(gen);
  if (!memoryPageAlive(gen)) return;
  if (memoryPageState.bankMode === "enabled" && bank?.active === "external") {
    // 外部态：内置库专属模块由 CSS 整块隐藏，这里只拉库边界；搜索按需发。
    await loadMemoryBankCatalog(gen);
    return;
  }
  // 内置态（含读状态失败）：内置模块照常；槽位卡恒在，旧页脚不再渲染。
  await Promise.all(builtinMemoryJobs(gen));
}

/* ── 记忆库卡（2026-11-23 外部记忆库接入；2026-12-05 改走 MCP）────────
 * 设置 → 注入 → 索引页顶部：原生（本机）/ 外部接入 两态。
 * 切换只换槽位（PUT /bank {active}），工具名不变：recall（读）/ remember（写）。
 * 外部库 = 一条内嵌 MCP server（stdio / http），页面只传 server 定义；连接与校验归服务端。
 * 2026-12-05 旧「目录 + ask.py / repair.py」形态退役，不再由页面识别入口文件。
 * 端点口径见 docs/设计方案/2026-12-05-记忆库槽位改走MCP（退役一读一写）.md。 */

function memoryBankStatusMeta(status) {
	switch (String(status || "")) {
		case "ok":
			return { dot: "ok", text: "可用" };
		case "disabled":
			return { dot: "idle", text: "已关闭" };
		case "invalid":
			return { dot: "error", text: "配置不合法" };
		case "missing_env":
			return { dot: "warn", text: "缺环境变量" };
		case "missing_tool":
			return { dot: "error", text: "缺工具" };
		case "timeout":
			return { dot: "warn", text: "连接超时" };
		case "failed":
			return { dot: "error", text: "连接失败" };
		default:
			return { dot: "idle", text: "未检测" };
	}
}

function memoryBankLink(action, label, extra = "") {
	return `<button class="mem-bank-link ${extra}" type="button" data-bank-action="${action}">${label}</button>`;
}

function memoryBankLinks(items) {
	return items.length ? `<div class="mem-bank-links">${items.join("")}</div>` : "";
}

function bankButton(action, label, options = {}) {
	const { primary = false, disabled = false } = options;
	return `<button class="${primary ? "btn-primary" : "ghost"}" type="button" data-bank-action="${action}"${
		disabled ? " disabled" : ""
	}>${label}</button>`;
}

function splitCatalogText(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
}

/** catalog 可能是纯文本 / {lines|text} / {catalog:{lines|text}} / {catalog:"…"}，一律摊平成行。 */
function bankCatalogLines(payload) {
  if (!payload) return [];
  if (typeof payload === "string") return splitCatalogText(payload);
  const raw = payload.catalog ?? payload.lines ?? payload.text;
  if (Array.isArray(raw)) return raw.map((line) => String(line)).filter((line) => line.trim() !== "");
  if (raw && typeof raw === "object") {
    if (Array.isArray(raw.lines)) {
      return raw.lines.map((line) => String(line)).filter((line) => line.trim() !== "");
    }
    if (typeof raw.text === "string") return splitCatalogText(raw.text);
    return [];
  }
  if (typeof raw === "string") return splitCatalogText(raw);
  return [];
}

function bankRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function bankStringArray(value) {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

function bankStringMap(value) {
  const source = bankRecord(value);
  if (!source) return {};
  const out = {};
  for (const [key, item] of Object.entries(source)) out[String(key)] = String(item);
  return out;
}

/** GET /bank 的规范化（2026-12-05 MCP 形态）：external 视图含 transport / command / args /
 *  cwd / url / env(***) / headers(***) / capabilities / tools / missingEnv；state 带 legacy。
 *  同时兼容 PUT /bank 返回的 {bank:{...}} 外壳。 */
function normalizeBankPayload(raw) {
  const data = bankRecord(raw) || {};
  const nested = bankRecord(data.bank);
  const state = nested && (nested.active !== undefined || nested.external !== undefined || nested.legacy !== undefined)
    ? nested
    : data;
  const rawExternal = data.external !== undefined ? data.external : state.external;
  const ext = bankRecord(rawExternal);
  const tools = ext ? bankStringArray(ext.tools) : [];
  const caps = ext ? bankRecord(ext.capabilities) : null;
  const env = ext ? bankStringMap(ext.env) : {};
  const headers = ext ? bankStringMap(ext.headers) : {};
  const external = ext
    ? {
        id: String(ext.id || ""),
        name: String(ext.name || "外部记忆库"),
        transport: ext.transport === "http" ? "http" : "stdio",
        command: String(ext.command || ""),
        args: bankStringArray(ext.args),
        cwd: String(ext.cwd || ""),
        env,
        url: String(ext.url || ""),
        headers,
        envKeys: Array.isArray(ext.envKeys) ? bankStringArray(ext.envKeys) : Object.keys(env),
        headerKeys: Array.isArray(ext.headerKeys) ? bankStringArray(ext.headerKeys) : Object.keys(headers),
        vector: ext.vector === true,
        origin: String(ext.origin || ""),
        addedAt: String(ext.addedAt || ""),
        status: String(ext.status || ""),
        capabilities: {
          read: caps ? caps.read === true : (tools.length ? tools.includes("recall") : true),
          write: caps ? caps.write === true : tools.includes("remember"),
          catalog: caps ? caps.catalog === true : (tools.length ? tools.includes("catalog") : true),
        },
        tools,
        missingEnv: bankStringArray(ext.missingEnv),
      }
    : null;
  return {
    enabled: state.enabled !== false,
    active: external && state.active === "external" ? "external" : "builtin",
    external,
    legacy: state.legacy === true,
    tools: bankRecord(state.tools) ? state.tools : null,
  };
}

/** probe 失败时给人看的原因：message 优先，其次字段级 errors，最后才是 error 码。 */
function bankProbeErrorText(source, fallback) {
  const data = bankRecord(source) || {};
  const message = String(data.message || "").trim();
  const errors = Array.isArray(data.errors)
    ? data.errors
        .map((error) => {
          const row = bankRecord(error);
          if (!row) return String(error || "").trim();
          return [row.field, row.message].filter(Boolean).map(String).join("：");
        })
        .filter(Boolean)
        .join("；")
    : "";
  const parts = [];
  if (message) parts.push(message);
  if (errors && !message.includes(errors)) parts.push(errors);
  if (!parts.length && data.error) parts.push(String(data.error));
  return parts.join("；") || fallback;
}

/** POST /bank/probe 的规范化（2026-12-05 MCP 形态）：
 *  read = tools 含 recall、write = tools 含 remember；缺 recall = 检测未通过。
 *  catalog 行来自 catalog.lines；错误原因取 message / error / errors。 */
function normalizeBankProbe(raw) {
  const data = bankRecord(raw) || {};
  const source = bankRecord(data.probe) || bankRecord(data.result) || bankRecord(data.external) || data;
  const tools = bankStringArray(source.tools);
  const read = tools.includes("recall");
  const write = tools.includes("remember");
  const catalog = bankCatalogLines(source.catalog);
  const ok = source.ok === true && read;
  return {
    status: ok ? "ok" : "error",
    ok,
    bankStatus: String(source.status || ""),
    tools,
    read,
    write,
    catalog,
    message: ok ? String(source.message || "") : "",
    error: ok ? "" : bankProbeErrorText(source, "检测没通过"),
  };
}

/** 搜索命中：优先扁平 hits；给了 groups 就按组摊平（组名带进展示）。 */
function bankSearchHits(data) {
  const out = [];
  const push = (item, group) => {
    if (!item || typeof item !== "object") return;
    const text = String(item.text || item.title || "");
    if (!text && !item.id) return;
    out.push({
      id: String(item.id || ""),
      date: String(item.date || ""),
      group: String(item.group || item.groupName || group || ""),
      text,
      why: String(item.why || ""),
    });
  };
  const flat = [data?.hits, data?.results, data?.items].find((list) => Array.isArray(list));
  if (flat) {
    for (const item of flat) push(item, "");
    return out.slice(0, 50);
  }
  if (data?.groups && typeof data.groups === "object") {
    for (const [group, list] of Object.entries(data.groups)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) push(item, group);
    }
  }
  return out.slice(0, 50);
}

function memoryBankActiveExternal(bank) {
  return Boolean(bank?.external) && bank?.active === "external";
}

function memoryBankSegMarkup(bank) {
	const activeExternal = memoryBankActiveExternal(bank);
	return `<div class="mem-bank-head">
    <div class="mem-bank-title" data-tip="切换只换后面的库；recall / remember 的工具名与描述不变。">记忆库</div>
    <div class="mem-bank-head-right">
      <div class="mem-bank-seg" role="radiogroup" aria-label="用哪个记忆库">
        <button class="mem-bank-seg-btn ${activeExternal ? "" : "is-on"}" type="button" role="radio"
          aria-checked="${activeExternal ? "false" : "true"}" data-bank-action="seg" data-bank-value="builtin">原生</button>
        <button class="mem-bank-seg-btn ${activeExternal ? "is-on" : ""}" type="button" role="radio"
          aria-checked="${activeExternal ? "true" : "false"}" data-bank-action="seg" data-bank-value="external">外部</button>
      </div>
      <span class="mem-bank-sep" aria-hidden="true"></span>
      ${memoryBankLink("manual", "操作手册")}
    </div>
  </div>`;
}

function memoryBankStatusLine({ dot, name, hint = "", tip = "", sub = "", actions = "", idle = false }) {
	return `<div class="mem-bank-line${idle ? " is-idle" : ""}">
    <span class="status-dot ${dot}" aria-hidden="true"></span>
    <div class="mem-bank-line-main">
      <div class="mem-bank-line-title">
        <span class="mem-bank-name">${esc(name)}</span>
        ${hint ? `<span class="mem-bank-hint"${tip ? ` data-tip="${attr(tip)}"` : ""}>${esc(hint)}</span>` : ""}
      </div>
      ${sub ? `<div class="mem-bank-endpoint" title="${attr(sub)}">${esc(sub)}</div>` : ""}
    </div>
    ${actions}
  </div>`;
}

/** stdio 显示 command + args，http 显示 url；完整值放 title，行内靠 CSS 省略。 */
function bankEndpointText(external) {
	if (external.transport === "http") return external.url ? `http · ${external.url}` : "http";
	const tail = [external.command, ...(external.args || [])].filter(Boolean).join(" ");
	return tail ? `stdio · ${tail}` : "stdio";
}

function memoryBankExternalLine(external, active) {
	const meta = memoryBankStatusMeta(external.status);
	const readOn = external.capabilities.read !== false;
	const writeOn = external.capabilities.write === true;
	const hint = !active
		? "未启用"
		: external.status !== "ok"
			? meta.text
			: !readOn
				? "读已关闭"
				: writeOn
					? "可用"
					: "只读";
	// 向量检索是库声明的能力：JSON 里 vector=true 就标在状态后面，省得点开表单才看见。
	const vectorHint = active && external.vector === true ? " · 向量检索" : "";
	return memoryBankStatusLine({
		dot: active ? meta.dot : "idle",
		name: external.name,
		hint: `${hint}${vectorHint}`,
		tip: active && readOn && !writeOn ? "这个库没有 remember 工具：remember 不能写。" : "",
		sub: bankEndpointText(external),
		idle: !active,
		actions: memoryBankLinks([
			memoryBankLink("form", "更换配置"),
			memoryBankLink("remove", "移除", "is-danger"),
		]),
	});
}

function memoryBankLegacyLine() {
	return `<div class="mem-bank-line is-idle mem-bank-legacy">
    <span class="status-dot idle" aria-hidden="true"></span>
    <div class="mem-bank-line-main">
      <div class="mem-bank-line-title">
        <span class="mem-bank-hint">旧版 ask/repair 配置已退役，请按 MCP server 重新接入</span>
      </div>
    </div>
    ${memoryBankLinks([memoryBankLink("form", "接入外部库")])}
  </div>`;
}

function memoryBankStateMarkup(bank) {
	const external = bank?.external;
	if (memoryBankActiveExternal(bank)) return memoryBankExternalLine(external, true);
	// 原生是当前库时只给一行；外部库已接入但没启用 = 第二行灰态，切不切由上方「外部」段决定。
	// legacy 配置（旧 root / ask / repair）external 为空：原生行下面只提示重新接入，不画空外部行。
	const legacy = !external && bank?.legacy === true;
	const builtin = memoryBankStatusLine({
		dot: "ok",
		name: "内置库（本机）",
		actions: external || legacy ? "" : memoryBankLinks([memoryBankLink("form", "接入外部库")]),
	});
	return [builtin, legacy ? memoryBankLegacyLine() : "", external ? memoryBankExternalLine(external, false) : ""]
		.filter(Boolean)
		.join("");
}

function memoryBankProbeMarkup(probe) {
	if (!probe) return "";
	if (probe.status === "loading") {
		return `<div class="mem-bank-result"><span class="set-hint">检测中…</span></div>`;
	}
	if (probe.status === "error") {
		return `<div class="mem-bank-result is-error">
      <div class="set-hint is-error">检测没通过：${esc(probe.error || "未知原因")}</div>
    </div>`;
	}
	const tools = probe.tools?.length ? `<div class="mem-bank-result-meta">工具：${esc(probe.tools.join(" / "))}</div>` : "";
	return `<div class="mem-bank-result">
    <div class="mem-bank-result-title">检测通过</div>
    <div class="mem-bank-result-meta">读（recall）✓${probe.write ? " · 写（remember）✓" : " · 只读（没有 remember）"}</div>
    ${tools}
    ${probe.message ? `<div class="mem-bank-result-meta">${esc(probe.message)}</div>` : ""}
    ${
			probe.catalog.length
				? `<details class="mem-bank-result-details"><summary>边界预览</summary><pre class="mem-bank-result-catalog">${esc(
						probe.catalog.join("\n"),
					)}</pre></details>`
				: ""
		}
  </div>`;
}

const BANK_SERVER_EXAMPLE = {
	id: "memory-lab",
	name: "memory-lab",
	transport: "stdio",
	command: "C:\\Users\\you\\AppData\\Local\\Programs\\Python\\Python311\\python.exe",
	args: ["-m", "service.mcp_server"],
	cwd: "D:\\Projects\\projects\\memory-lab",
	env: { DASHSCOPE_API_KEY: "${DASHSCOPE_API_KEY}" },
	vector: true,
};
const BANK_SERVER_EXAMPLE_TEXT = JSON.stringify(BANK_SERVER_EXAMPLE, null, 2);

/** 接受一条 server、{server:{...}} 或 {servers:{id:{...}}}（恰好一条）。
 *  JSON / 形状错误直接抛出中文原因；调用方 toast 后不发请求。 */
function parseBankServerJson(text) {
	const sourceText = String(text ?? "").trim();
	if (!sourceText) throw new Error("先填一条 MCP server 配置（JSON）");
	let parsed;
	try {
		parsed = JSON.parse(sourceText);
	} catch (error) {
		throw new Error(`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
	}
	const root = bankRecord(parsed);
	if (!root) throw new Error("JSON 顶层必须是对象");
	let server = root;
	if (root.server !== undefined) {
		if (!bankRecord(root.server)) throw new Error("server 必须是对象");
		server = root.server;
	} else if (root.servers !== undefined) {
		const servers = bankRecord(root.servers);
		if (!servers) throw new Error("servers 必须是对象");
		const entries = Object.entries(servers);
		if (entries.length !== 1) throw new Error(`servers 里要恰好一条 server（当前 ${entries.length} 条）`);
		const [id, entry] = entries[0];
		const definition = bankRecord(entry);
		if (!definition) throw new Error("servers 里的 server 定义必须是对象");
		server = { ...definition, id: String(definition.id || id) };
	}
	if (!bankRecord(server)) throw new Error("server 定义必须是对象");
	return server;
}

/** 更换配置：把 GET /bank 的 external 视图还原成一份可再提交的 server 定义。
 *  env / headers 的值是 `***`，原样带上；服务端按同一个 id 还原旧值。 */
function bankServerFromExternal(external) {
	const server = {
		id: external.id,
		name: external.name,
		transport: external.transport === "http" ? "http" : "stdio",
	};
	if (server.transport === "http") {
		if (external.url) server.url = external.url;
	} else {
		if (external.command) server.command = external.command;
		if (external.args?.length) server.args = [...external.args];
		if (external.cwd) server.cwd = external.cwd;
	}
	if (Object.keys(external.env).length) server.env = { ...external.env };
	if (Object.keys(external.headers).length) server.headers = { ...external.headers };
	server.vector = external.vector === true;
	return server;
}

function memoryBankFormMarkup() {
	const probe = memoryPageState.bankProbe;
	const probing = probe?.status === "loading";
	const ready = probe?.ok === true;
	const actions = ready
		? [
				bankButton("add", "接入", { primary: true }),
				bankButton("probe", "重新检测"),
				bankButton("form-cancel", "取消"),
			]
		: [
				bankButton("probe", probing ? "检测中…" : "检测", { primary: true, disabled: probing }),
				bankButton("form-cancel", "取消"),
			];
	return `<div class="mem-bank-form">
    <div class="mem-bank-form-head">MCP server 配置（一条定义，或 {servers:{id:{...}}}）</div>
    <textarea class="set-input mem-bank-json" id="mem-bank-server" spellcheck="false"
      rows="9" placeholder="${attr(BANK_SERVER_EXAMPLE_TEXT)}"
      aria-label="MCP server 配置（JSON）">${esc(memoryPageState.bankServerDraft)}</textarea>
    <div class="mem-bank-form-foot">
      <span class="mem-bank-form-note">stdio 用 command / args / cwd，http 用 url / headers；vector 也写在 JSON 里。
        env 支持 \${VAR} 占位符；密钥归库自己保管，Lifediary 不读不存。</span>
      <span class="mem-bank-form-actions">${actions.join("")}</span>
    </div>
    <div class="mem-bank-form-note">检测 = 连接 + tools/list + 调一次 catalog；最低需要 catalog + recall，缺 remember = 只读库。</div>
    ${memoryBankProbeMarkup(probe)}
  </div>`;
}

function memoryBankCatalogMarkup() {
	const catalog = memoryPageState.bankCatalog;
	if (catalog.error) return `<div class="set-hint is-error">${esc(catalog.error)}</div>`;
	if (!catalog.loaded) return `<div class="set-hint">${catalog.loading ? "读取中…" : "展开后加载…"}</div>`;
	if (!catalog.lines.length) return `<div class="set-hint">这个库还没提供边界说明。</div>`;
	return `<pre class="mem-bank-catalog-text">${esc(catalog.lines.join("\n"))}</pre>`;
}

function memoryBankResultsMarkup() {
	const state = memoryPageState.bankSearch;
	if (state.running) return `<div class="set-hint">搜索中…</div>`;
	if (state.error) return `<div class="set-hint is-error">${esc(state.error)}</div>`;
	if (!state.query) return "";
	if (!state.hits.length) return `<div class="set-hint">这个库里没有查到相关记录。</div>`;
	const hits = state.hits
		.map(
			(hit) => `<div class="mem-bank-hit">
        <div class="mem-bank-hit-meta">${esc(hit.date || "—")}${hit.group ? ` · ${esc(hit.group)}` : ""}</div>
        <div class="mem-bank-hit-text">${esc(hit.text || "（这条没有正文）")}</div>
        ${hit.why ? `<div class="mem-bank-hit-why">${esc(hit.why)}</div>` : ""}
      </div>`,
		)
		.join("");
	return `${hits}${state.note ? `<div class="set-hint mem-bank-hit-note">${esc(state.note)}</div>` : ""}`;
}

function memoryBankToolsMarkup() {
	return `<div class="mem-bank-content">
    <details class="mem-bank-catalog">
      <summary class="mem-bank-catalog-head">
        ${chevSvg("mem-bank-chev chev")}
        <span>库边界</span>
      </summary>
      <div class="mem-bank-catalog-body" id="mem-bank-catalog-body">${memoryBankCatalogMarkup()}</div>
    </details>
    <div class="mem-bank-search">
      <div class="mem-bank-search-row">
        <input class="set-input mem-bank-search-input" id="mem-bank-q" type="search" spellcheck="false"
          placeholder="搜这个库" aria-label="搜索外部记忆库"
          value="${attr(memoryPageState.bankSearch.query)}">
        <button class="btn-primary" type="button" data-bank-action="search">搜索</button>
      </div>
      <div class="mem-bank-results" id="mem-bank-results">${memoryBankResultsMarkup()}</div>
    </div>
  </div>`;
}

// 操作手册（2026-12-05 MCP 版）：外部库 = 一个 MCP server。
const BANK_MANUAL_TEXT = `外部记忆库接入 · MCP server

外部库是一个 MCP server（stdio 或 http）。Lifediary 只连接、tools/list、tools/call，
不打开你的数据库、不跑 SQL、不知道表名。

工具面（五个，按需实现）：
  catalog   必填 · 库的规模 / 层（counts / layers / note）
  recall    必填 · 按 query / scope / mode / limit / date_from / date_to 召回；
            返回 evidence[]，每项至少 id
  get       可选 · 按 id 回读全文（harness 不注册成模型工具）
  graph     可选 · 从人 / 事件 / 主题种子取邻域（同上）
  remember  可选 · 生成待批准提案；缺 = 只读库，仍可接入

协议：stdio；newline-delimited JSON-RPC 2.0；UTF-8。
  stdout 只写协议，日志 / 意外 print 一律走 stderr。
  initialize → notifications/initialized → tools/list → tools/call。

检测：连接 + tools/list + 真调一次 catalog；通过才保存，不自动切换。
  最低需要 catalog + recall；缺 recall 不通过；缺 remember 只读；catalog 超时 / 报错不通过。

配置：
  id / name / transport / vector 照填；stdio 给 command + args（+ cwd），http 给 url + headers。
  env 从 harness 的 process.env 展开 \${VAR}；展开不到 = missing_env，GET /bank 的 missingEnv 会列出。
  key 归库自己保管：Lifediary 只存 \${VAR} 占位符，不读不存不传；env / headers 回显一律 ***，
  再次保存时原样保留 ***，服务端会还原旧值。
  vector=true → recall mode=hybrid；false → keyword；轻召回永远 keyword。

切换：工具名不变（recall / remember）；「原生 / 外部」只换后面的库。
只读库：没有 remember 工具；remember 回「只读」，其余能力不变。`;

function openBankManual() {
	openModal("外部记忆库 · 操作手册", (body) => {
		body.innerHTML = `<div class="mem-bank-manual">
      <pre class="mem-bank-manual-code">${esc(BANK_MANUAL_TEXT)}</pre>
      <div class="modal-actions">
        <button class="ghost" type="button" data-manual-copy>复制</button>
        <button class="modal-primary" type="button" data-modal-ok>关闭</button>
      </div>
    </div>`;
		const copy = body.querySelector("[data-manual-copy]");
		copy?.addEventListener("click", async () => {
			try {
				await navigator.clipboard.writeText(BANK_MANUAL_TEXT);
				toast("操作手册已复制");
				copy.textContent = "已复制";
				setTimeout(() => {
					copy.textContent = "复制";
				}, 1200);
			} catch {
				toast("复制失败，手动选文本吧");
			}
		});
		body.querySelector("[data-modal-ok]")?.addEventListener("click", closeModal);
	});
}

function renderMemoryBank() {
	const card = document.getElementById("mem-bank");
	const body = document.getElementById("mem-bank-body");
	if (!card || !body) return;
	if (memoryPageState.bankMode === "error") {
		card.hidden = false;
		body.innerHTML = `<div class="mem-bank-line">
      <span class="status-dot error" aria-hidden="true"></span>
      <div class="mem-bank-line-main">
        <div class="mem-bank-line-title"><span class="mem-bank-name">记忆库状态读不到</span></div>
        <div class="mem-bank-endpoint">${esc(memoryPageState.bankError || "服务端没回话")}</div>
      </div>
      ${memoryBankLinks([memoryBankLink("retry", "重试")])}
    </div>`;
		return;
	}
	const bank = memoryPageState.bank;
	if (!bank) {
		card.hidden = true;
		body.replaceChildren();
		return;
	}
	const activeExternal = memoryBankActiveExternal(bank);
	card.hidden = false;
	body.innerHTML = [
		memoryBankSegMarkup(bank),
		memoryBankStateMarkup(bank),
		memoryPageState.bankFormOpen ? memoryBankFormMarkup() : "",
		activeExternal ? memoryBankToolsMarkup() : "",
	]
		.filter(Boolean)
		.join("");
}

function renderMemoryBankCatalog() {
  const box = document.getElementById("mem-bank-catalog-body");
  if (!box) return;
  box.innerHTML = memoryBankCatalogMarkup();
}

function renderMemoryBankSearch() {
  const box = document.getElementById("mem-bank-results");
  if (!box) return;
  box.innerHTML = memoryBankResultsMarkup();
  const input = document.getElementById("mem-bank-q");
  if (input && input.value !== memoryPageState.bankSearch.query) {
    input.value = memoryPageState.bankSearch.query;
  }
}

/** 外部态：隐藏内置库专属模块（概览 / 人物 / 分组 / 履历 / 档案 / 整理 / 导入 / 拆分…）。
 *  切回原生由整页重渲染恢复（类不会残留）。 */
function applyMemoryBankMode(external) {
  document.getElementById("mem-a-page")?.classList.toggle("mem-bank-ext", Boolean(external));
}

/** 槽位卡恒在：旧页脚（.mem-a-external）不再渲染，避免两套入口；端点与 MEMORY_EXTERNAL 开关保留。 */
function hideLegacyMemoryFooter() {
  const footer = document.getElementById("mem-a-external");
  if (footer) footer.hidden = true;
}

function builtinMemoryJobs(gen) {
  return [
    loadMemoryPeople(gen),
    loadMemorySummary(gen),
    loadMemoryWork(gen),
    loadMemoryDocuments(gen),
    loadMemoryReviewState(gen),
    loadMemoryReminderAdvice(gen),
  ];
}

/** GET /bank：槽位端点恒在（2026-11-24 旧总闸退役）；读失败 = 卡上给一行可读错误 +
 *  重试，不挡内置模块。 */
async function loadMemoryBank(gen) {
  const card = document.getElementById("mem-bank");
  if (!card) return null;
  try {
    const response = await request("/api/v1/agent/memory/bank", { cache: "no-store" });
    if (!memoryPageAlive(gen)) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(String(data.message || data.error || `HTTP ${response.status}`));
    }
    const bank = normalizeBankPayload(data);
    memoryPageState.bank = bank;
    memoryPageState.bankMode = "enabled";
    memoryPageState.bankError = "";
    hideLegacyMemoryFooter();
    renderMemoryBank();
    applyMemoryBankMode(memoryBankActiveExternal(bank));
    return bank;
  } catch (error) {
    if (!memoryPageAlive(gen) || error.message === "forbidden") return null;
    memoryPageState.bankMode = "error";
    memoryPageState.bank = null;
    memoryPageState.bankError = `读不到记忆库状态：${error.message}`;
    hideLegacyMemoryFooter();
    renderMemoryBank();
    applyMemoryBankMode(false);
    return null;
  }
}

/** GET /bank/catalog：纯文本或 JSON（{lines} / {catalog:{lines}}）都吃下。 */
async function loadMemoryBankCatalog(gen) {
  const catalog = memoryPageState.bankCatalog;
  if (catalog.loading) return;
  catalog.loading = true;
  renderMemoryBankCatalog();
  try {
    const response = await request("/api/v1/agent/memory/bank/catalog", { cache: "no-store" });
    if (!memoryPageAlive(gen)) return;
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      catalog.error = String(data.message || data.error || `库边界读不到：HTTP ${response.status}`);
    } else {
      const text = await response.text();
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text; // 纯文本
      }
      catalog.lines = bankCatalogLines(parsed);
      catalog.error = "";
    }
    catalog.loaded = true;
  } catch (error) {
    if (!memoryPageAlive(gen) || error.message === "forbidden") return;
    catalog.error = `库边界读不到：${error.message}`;
    catalog.loaded = true;
  } finally {
    catalog.loading = false;
    if (memoryPageAlive(gen)) renderMemoryBankCatalog();
  }
}

function readBankServerInput() {
  const input = document.getElementById("mem-bank-server");
  const value = String(input?.value ?? memoryPageState.bankServerDraft ?? "").trim();
  memoryPageState.bankServerDraft = value;
  return value;
}

/** 解析失败只 toast，不改变检测态、不发请求。 */
function readBankServerDefinition() {
  try {
    return parseBankServerJson(readBankServerInput());
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error));
    document.getElementById("mem-bank-server")?.focus();
    return null;
  }
}

/** POST /bank/probe：连接 + tools/list + 调一次 catalog，不落盘。body {server}。 */
async function probeMemoryBank(gen, button) {
  if (!memoryPageAlive(gen)) return;
  const server = readBankServerDefinition();
  if (!server) return;
  if (button) {
    button.disabled = true;
    button.textContent = "检测中…";
  }
  memoryPageState.bankProbe = { status: "loading", tools: [], read: false, write: false, catalog: [], message: "", error: "" };
  renderMemoryBank();
  try {
    const response = await request("/api/v1/agent/memory/bank/probe", {
      method: "POST",
      body: JSON.stringify({ server }),
    });
    const data = await response.json().catch(() => ({}));
    if (!memoryPageAlive(gen)) return;
    if (!response.ok) {
      const source = bankRecord(data.probe) || data;
      memoryPageState.bankProbe = {
        status: "error",
        error: bankProbeErrorText(source, `检测失败：HTTP ${response.status}`),
      };
    } else {
      memoryPageState.bankProbe = normalizeBankProbe(data);
    }
    renderMemoryBank();
  } catch (error) {
    if (error.message === "forbidden" || !memoryPageAlive(gen)) return;
    memoryPageState.bankProbe = { status: "error", error: `检测失败：${error.message}` };
    renderMemoryBank();
  }
}

/** PUT /bank/external：探测通过才保存；成功后**不自动切换**，由用户点「外部」启用。body {server}。 */
async function saveBankExternal(gen, button) {
  if (!memoryPageAlive(gen)) return;
  const server = readBankServerDefinition();
  if (!server) return;
  const wasActive = memoryBankActiveExternal(memoryPageState.bank);
  if (button) {
    button.disabled = true;
    button.textContent = "接入中…";
  }
  try {
    const response = await request("/api/v1/agent/memory/bank/external", {
      method: "PUT",
      body: JSON.stringify({ server }),
    });
    const data = await response.json().catch(() => ({}));
    if (!memoryPageAlive(gen)) return;
    if (!response.ok) {
      const source = bankRecord(data.probe) || data;
      const message = bankProbeErrorText(source, `接入失败：HTTP ${response.status}`);
      memoryPageState.bankProbe = { status: "error", error: message };
      renderMemoryBank();
      toast(message);
      return;
    }
    memoryPageState.bankFormOpen = false;
    memoryPageState.bankProbe = null;
    memoryPageState.bankServerDraft = "";
    // 换了库：边界原文与搜索结果都属于旧库，全部作废。
    memoryPageState.bankCatalog = { loading: false, loaded: false, lines: [], error: "" };
    memoryPageState.bankSearch = { query: "", running: false, hits: [], note: "", error: "" };
    toast(wasActive ? "已更新外部记忆库配置" : "已接入外部记忆库；点上方「外部」启用");
    await loadMemoryBank(gen);
    if (memoryPageAlive(gen) && memoryBankActiveExternal(memoryPageState.bank)) {
      void loadMemoryBankCatalog(gen);
    }
  } catch (error) {
    if (error.message === "forbidden" || !memoryPageAlive(gen)) return;
    const message = `接入失败：${error.message}`;
    memoryPageState.bankProbe = { status: "error", error: message };
    renderMemoryBank();
    toast(message);
  }
}

/** PUT /bank {active}：成功就重渲染索引页（复用 wireMemorySettings 路径），不整页刷新。 */
async function switchMemoryBank(active, gen) {
  if (!memoryPageAlive(gen)) return;
  if (memoryPageState.bank?.active === active) return;
  try {
    const response = await request("/api/v1/agent/memory/bank", {
      method: "PUT",
      body: JSON.stringify({ active }),
    });
    const data = await response.json().catch(() => ({}));
    if (!memoryPageAlive(gen)) return;
    if (!response.ok) {
      toast(String(data.message || data.error || `切换失败：HTTP ${response.status}`));
      return;
    }
    const readonly =
      active === "external" && memoryPageState.bank?.external?.capabilities?.write !== true;
    toast(
      active === "external"
        ? readonly
          ? "已切到外部记忆库（只读）：recall 读它，remember 不能写"
          : "已切到外部记忆库：recall / remember 现在用它"
        : "已切回内置库",
    );
    rerenderMemoryPage();
  } catch (error) {
    if (error.message === "forbidden") return;
    toast(`切换失败：${error.message}`);
  }
}

/** DELETE /bank/external：只删这份 MCP server 配置，不碰库里的数据；当前是 external 时服务端先切回 builtin。 */
async function removeBankExternal(gen) {
  if (!memoryPageAlive(gen)) return;
  const external = memoryPageState.bank?.external;
  if (!external) return;
  const wasActive = memoryBankActiveExternal(memoryPageState.bank);
  const ok = await openConfirm({
    title: "移除外接记忆库",
    message: `移除「${external.name}」的接入？`,
    detail: wasActive
      ? "当前正在用它；移除后会先切回内置库。库里的数据不会动。"
      : "只删掉这份 MCP server 接入配置；库里的数据不会动。",
    confirmText: "移除",
    danger: true,
  });
  if (!ok) return;
  try {
    const response = await request("/api/v1/agent/memory/bank/external", { method: "DELETE" });
    const data = await response.json().catch(() => ({}));
    if (!memoryPageAlive(gen)) return;
    if (!response.ok) {
      toast(String(data.message || data.error || `移除失败：HTTP ${response.status}`));
      return;
    }
    toast("已移除外接记忆库");
    memoryPageState.bankCatalog = { loading: false, loaded: false, lines: [], error: "" };
    memoryPageState.bankSearch = { query: "", running: false, hits: [], note: "", error: "" };
    if (wasActive) rerenderMemoryPage();
    else await loadMemoryBank(gen);
  } catch (error) {
    if (error.message === "forbidden") return;
    toast(`移除失败：${error.message}`);
  }
}

/** POST /bank/search：页面搜索只展示 MCP recall 返回的片段（不提供 get / 全文回读）。 */
async function searchMemoryBank(gen, button) {
  if (!memoryPageAlive(gen)) return;
  const input = document.getElementById("mem-bank-q");
  const query = String(input?.value ?? memoryPageState.bankSearch.query ?? "").trim();
  if (!query) {
    input?.focus();
    return;
  }
  if (memoryPageState.bankSearch.running) return;
  const state = memoryPageState.bankSearch;
  state.query = query;
  state.running = true;
  state.error = "";
  state.hits = [];
  state.note = "";
  if (button) {
    button.disabled = true;
    button.textContent = "搜索中…";
  }
  renderMemoryBankSearch();
  try {
    const response = await request("/api/v1/agent/memory/bank/search", {
      method: "POST",
      body: JSON.stringify({ query, limit: 20 }),
    });
    const data = await response.json().catch(() => ({}));
    if (!memoryPageAlive(gen)) return;
    if (!response.ok) {
      state.error = String(data.message || data.error || `搜索失败：HTTP ${response.status}`);
    } else {
      state.hits = bankSearchHits(data);
      state.note = String(data.unknown || "");
    }
  } catch (error) {
    if (error.message === "forbidden") return;
    state.error = `搜索失败：${error.message}`;
  } finally {
    state.running = false;
    if (memoryPageAlive(gen)) {
      renderMemoryBankSearch();
      const searchButton = document.querySelector('#mem-bank [data-bank-action="search"]');
      if (searchButton) {
        searchButton.disabled = false;
        searchButton.textContent = "搜索";
      }
    }
  }
}

/** 卡上所有动作的入口（监听挂在 #mem-bank 上，卡体重建不掉线）。 */
async function handleBankAction(action, button, gen) {
  switch (action) {
    case "seg": {
      const next = button.getAttribute("data-bank-value") === "external" ? "external" : "builtin";
      if (next === "external" && !memoryPageState.bank?.external) {
        memoryPageState.bankFormOpen = true;
        memoryPageState.bankProbe = null;
        memoryPageState.bankServerDraft = "";
        renderMemoryBank();
        toast("先把 MCP server 配置填进来，检测通过后接入");
        document.getElementById("mem-bank-server")?.focus();
        return;
      }
      await switchMemoryBank(next, gen);
      return;
    }
    case "form": {
      const external = memoryPageState.bank?.external;
      memoryPageState.bankFormOpen = true;
      memoryPageState.bankProbe = null;
      // 「更换配置」带上当前 external（env / headers 的值是 ***，服务端按 id 还原旧值）；
      // 「接入外部库」给空草稿，占位符就是 memory-lab 示例。
      memoryPageState.bankServerDraft = external
        ? JSON.stringify(bankServerFromExternal(external), null, 2)
        : "";
      renderMemoryBank();
      document.getElementById("mem-bank-server")?.focus();
      return;
    }
    case "form-cancel":
      memoryPageState.bankFormOpen = false;
      memoryPageState.bankProbe = null;
      renderMemoryBank();
      return;
    case "manual":
      openBankManual();
      return;
    case "probe":
      await probeMemoryBank(gen, button);
      return;
    case "add":
      await saveBankExternal(gen, button);
      return;
    case "switch":
      await switchMemoryBank(
        button.getAttribute("data-bank-value") === "external" ? "external" : "builtin",
        gen,
      );
      return;
    case "remove":
      await removeBankExternal(gen);
      return;
    case "search":
      await searchMemoryBank(gen, button);
      return;
    case "retry":
      button.disabled = true;
      await refreshMemoryView(gen);
      return;
    default:
      return;
  }
}

/** 没有路由重渲染回调时的就地刷新：重问槽位，按当前态拉对应数据。 */
async function refreshMemoryView(gen) {
  const bank = await loadMemoryBank(gen);
  if (!memoryPageAlive(gen)) return;
  if (memoryPageState.bankMode === "enabled" && bank?.active === "external") {
    await loadMemoryBankCatalog(gen);
    return;
  }
  await Promise.all(builtinMemoryJobs(gen));
}

/** 切库后重渲染索引页：优先走 settings-router 注入的 renderSettings（重建卡与模块），
 *  没有回调时就地刷新（不重建 DOM）。 */
function rerenderMemoryPage() {
  const rerender = memoryPageState.rerender;
  if (typeof rerender === "function") {
    try {
      rerender();
      return;
    } catch {
      // 掉到就地刷新
    }
  }
  void refreshMemoryView(memoryPageState.gen);
}

/* ── 提醒沉淀（2026-11-19 批4）──────────────────────────────
 * 入口（mem-distill）动作在 web/reminder-distill.js（与设置抽屉人设页共用）；
 * 这里只管两件界面的事：入口显隐（跟建议端点是否 404 走）与建议卡（采纳/忽略）。
 * 建议端点是轻文件读（.data/reminder-advice.json），跟其它并行加载一起拉，不加重页面。 */

/** 待采纳建议卡 + 入口显隐：404（REMINDER_DISTILL_ENABLED=false）→ 都不出现。 */
async function loadMemoryReminderAdvice(gen) {
  const card = document.getElementById("mem-a-remcard");
  const distill = document.getElementById("mem-distill");
  if (!card && !distill) return;
  try {
    const response = await request("/api/v1/agent/reminder-advice", { cache: "no-store" });
    if (!memoryPageAlive(gen)) return;
    if (response.status === 404) {
      if (distill) distill.hidden = true;
      if (card) card.hidden = true;
      return;
    }
    if (distill) distill.hidden = false;
    const data = await response.json().catch(() => ({}));
    const items = Array.isArray(data.items) ? data.items : [];
    const count = document.getElementById("mem-a-rem-count");
    const list = document.getElementById("mem-a-rem-list");
    if (!card || !items.length) {
      if (card) card.hidden = true;
      if (list) list.replaceChildren();
      if (count) count.textContent = "";
      return;
    }
    card.hidden = false;
    if (count) count.textContent = `${items.length} 条`;
    if (list) {
      list.innerHTML = items
        .map((text) => `<div class="mem-prop" data-rem-item="${attr(String(text))}">
          <div class="mem-prop-line"><span class="mem-prop-tag is-keep">建议</span><span class="mem-prop-text">${esc(String(text))}</span></div>
          <div class="mem-prop-actions">
            <button class="ghost mem-act" type="button" data-rem-adopt>采纳</button>
            <button class="ghost mem-act" type="button" data-rem-dismiss>忽略</button>
          </div>
        </div>`)
        .join("");
    }
  } catch (error) {
    if (!memoryPageAlive(gen) || error.message === "forbidden") return;
    // 读失败不挡页面：卡片收起，入口照常（收集端点可能仍是好的）
    if (card) card.hidden = true;
  }
}

/** 采纳 / 忽略一条沉淀建议。采纳 = 服务端写偏好（taught，永不删）；忽略 = 只从清单划掉。 */
async function applyReminderAdviceRow(action, text, gen) {
  try {
    const response = await request("/api/v1/agent/reminder-advice", {
      method: "PUT",
      body: JSON.stringify({ actions: [{ text, action }] }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data.message || `没存成：HTTP ${response.status}`);
      // 400 多半是清单变了（总管重新蒸馏过 / 之前已点过）：刷新一份新的
      if (response.status === 400) void loadMemoryReminderAdvice(gen);
      return;
    }
    if (action === "adopt") {
      toast(Number(data.duplicates) > 0 ? "这条已经在偏好里了，已从清单划掉" : "已采纳：写进偏好（永不删），下一轮召回可见");
    } else {
      toast("已忽略");
    }
    void loadMemorySummary(gen);
    void loadMemoryReminderAdvice(gen);
  } catch (error) {
    if (error.message === "forbidden") return;
    toast(`没存成：${error.message}`);
  }
}

/** 回到顶部（2026-11-16）：分组/原文档案一展开能滚很长，页内给一枚浮动按钮，
 *  跟随内容列滚动显隐；点在设置页自己的滚动容器上做 smooth 回顶。 */
function wireMemoryBacktop(gen) {
  const button = document.getElementById("mem-a-backtop");
  const scroll = el.settingsScroll;
  if (!button || !scroll) return;
  const update = () => {
    if (!memoryPageAlive(gen)) return;
    button.hidden = scroll.scrollTop < 240;
  };
  memoryBacktopHandler = update;
  scroll.addEventListener("scroll", update, { passive: true });
  button.addEventListener("click", () => {
    // 直接设 scrollTop：内嵌 webview 里平滑滚动（scrollTo smooth / rAF）都是 no-op，
    // 一步到顶最可靠；按钮随 scroll 事件自动收起。
    scroll.scrollTop = 0;
    update();
  });
  update();
}

/**
 * 迁移记忆（2026-11-17 项目合并与记忆迁移）：把当前 scope 整体搬到另一个项目或「我的记忆」。
 *
 * 只对 `project:` scope 显示（活项目与孤儿都能搬）。目标列表来自 `/api/v1/projects`（不含归档）：
 * 搬到归档项目等于搬进另一次封存，界面不给这个选项。
 * 服务端是纯搬家（不去重、不调模型）；搬完后源 scope 就空了，页面顺势切到目标范围。
 */
async function openMemoryMigrateDialog(gen) {
  const from = memoryPageState.scope;
  if (!from.startsWith("project:")) return;
  if (memoryPageState.batch?.running || memoryPageState.status?.running) {
    toast("正在整理，等它跑完");
    return;
  }
  let projects = [];
  try {
    const response = await request("/api/v1/projects", { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    projects = Array.isArray(data.projects) ? data.projects : [];
  } catch (error) {
    if (error.message === "forbidden") return;
    toast(`读不到项目列表：${error.message}`);
    return;
  }
  const currentProjectId = from.slice("project:".length);
  const options = [
    `<option value="global">我的记忆（全局）</option>`,
    ...projects
      .filter((project) => project.id !== currentProjectId)
      .map((project) => `<option value="${attr(`project:${project.id}`)}">${esc(project.name)}</option>`),
  ].join("");
  const fromLabel = memoryPageState.people?.find((person) => person.scope === from)?.label || "当前范围";

  openModal("迁移记忆", (body) => {
    body.innerHTML = `
      <p class="modal-desc">把「${esc(fromLabel)}」里的记忆整体搬到另一个范围。<b>只搬家，不删、不去重</b>；搬完原范围就空了，重复内容之后可以用「整理」处理。</p>
      <div class="modal-field"><span>搬到</span>
        <select class="modal-input" id="mem-migrate-target">${options}</select>
      </div>
      <p class="modal-hint" id="mem-migrate-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="btn-primary" type="button" id="mem-migrate-confirm">开始迁移</button>
      </div>`;
    const hint = body.querySelector("#mem-migrate-hint");
    const confirm = body.querySelector("#mem-migrate-confirm");
    const select = body.querySelector("#mem-migrate-target");
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
    confirm?.addEventListener("click", async () => {
      if (confirm.disabled) return;
      const to = select?.value || "";
      if (!to) return;
      confirm.disabled = true;
      confirm.textContent = "迁移中…";
      try {
        const response = await request("/api/v1/agent/memory/scope/move", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ from, to }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          if (hint) {
            hint.textContent = data.message || `迁移失败：HTTP ${response.status}`;
            hint.classList.add("is-error");
          }
          confirm.disabled = false;
          confirm.textContent = "开始迁移";
          return;
        }
        closeModal();
        toast(`已迁移 ${Number(data.records) || 0} 条记忆`);
        if (memoryPageAlive(gen)) {
          // 源已空：先刷新「范围清单」的计数（孤儿 tab 可能因此消失），再切到目标范围看结果
          await loadMemoryPeople(gen);
          if (!memoryPageAlive(gen)) return;
          if (to !== memoryPageState.scope) switchMemoryScope(to, gen);
          else void loadMemorySummary(gen);
        }
      } catch (error) {
        if (error.message === "forbidden") {
          closeModal();
          return;
        }
        if (hint) {
          hint.textContent = `迁移失败：${error.message}`;
          hint.classList.add("is-error");
        }
        confirm.disabled = false;
        confirm.textContent = "开始迁移";
      }
    });
  });
}

/** 导入弹窗（2026-11-15 第二轮，方案 docs/设计方案/2026-11-15-记忆导入第二轮（全量来源与勾选批量）.md）：
 *  所有 Agent 一张清单，有货的勾选后底部一键批量导入；没检测到的只列灰态。
 *  同一 Agent 的「全局」与「项目」来源合成一个可展开组，不再并排成两张卡。
 *  文件导入第二轮删除——ChatGPT/Claude 的云端记忆本机本来就没有可读文件，按用户要求
 *  这两个来源也不再列出。全部只增不改、重复跳过，条目进「我的记忆」或对应项目。 */
async function openMemoryImportDialog(gen) {
  if (memoryPageState.batch?.running || memoryPageState.status?.running) {
    toast("正在整理，等它跑完");
    return;
  }
  openModal("导入记忆", (body) => {
    body.innerHTML = `<div class="mem-import-loading"><p class="set-hint">正在看这台机器上有哪些 Agent 的记忆…</p></div>`;
    void (async () => {
      let sources = [];
      try {
        const response = await request("/api/v1/agent/memory/import/sources", { cache: "no-store" });
        if (response.status === 404) {
          body.innerHTML = `<div class="mem-import-loading"><p class="set-hint">来源扫描未启用（服务端 MEMORY_IMPORT_SOURCES=false）。</p><div class="modal-actions"><button class="ghost" type="button" data-modal-cancel>关闭</button></div></div>`;
          wireImportDialogChrome(body);
          return;
        }
        if (!response.ok) throw new Error(String(response.status));
        sources = (await response.json().catch(() => ({})))?.sources || [];
      } catch (error) {
        if (error.message === "forbidden") return;
        body.innerHTML = `<div class="mem-import-loading"><p class="set-hint">读取来源失败：${esc(error.message)}</p><div class="modal-actions"><button class="ghost" type="button" data-modal-cancel>关闭</button></div></div>`;
        wireImportDialogChrome(body);
        return;
      }

      const available = sources.filter((source) => Number(source.count) > 0);
      const rest = sources.filter((source) => Number(source.count) <= 0);
      const total = available.reduce((sum, source) => sum + Number(source.count || 0), 0);
      const availableMarkup = available.length
        ? `<div class="mem-import-grid">${importSourceBlocks(available)}</div>`
        : `<p class="set-hint mem-import-empty">这台机器上没检测到可导入的记忆。下面仍然把支持检测的 Agent 都列出来。</p>`;
      const restMarkup = rest.length
        ? `<details class="mem-import-absent" open>
             <summary class="mem-import-sub">${chevSvg("mem-import-absent-chev chev")}没检测到本地记忆（${rest.length}）</summary>
             <div class="mem-import-grid">${rest.map((source) => importSourceCard(source)).join("")}</div>
           </details>`
        : "";

      body.innerHTML = `<div class="mem-import-panel">
        <div class="mem-import-head">
          <div class="mem-import-summary"><b>${available.length}</b> 个来源可用 <span>·</span> 共 <b>${total}</b> 条</div>
          ${available.length ? `<button class="ghost mem-act" type="button" data-toggle-all>全不选</button>` : ""}
        </div>
        <p class="set-hint mem-import-tip">勾选要并进记忆库的来源。只增不改；本 scope 或其它全局/项目 scope 已有的重复条目自动跳过。</p>
        ${availableMarkup}
        ${restMarkup}
        <div class="mem-import-foot">
          <div class="mem-import-picked" data-picked>已选 ${available.length} 个 · 约 ${total} 条</div>
          <div class="modal-actions">
            <button class="ghost" type="button" data-modal-cancel>关闭</button>
            <button class="modal-primary" type="button" data-import-selected ${available.length ? "" : "disabled"}>一键导入</button>
          </div>
        </div>
      </div>`;
      wireImportDialogChrome(body);
      wireImportDialogActions(body, gen);
    })();
  }, { className: "modal-import" });
}

/** 来源 id / 名称里判断是不是项目级记忆：只有 `（项目）` 后缀或明确写「的项目记忆」才算，
 *  避免把 Qoder CLI 的「跨项目记忆」误判成项目 scope。 */
function importSourceIsProject(source) {
  const name = String(source?.name || "");
  const note = String(source?.note || "");
  return String(source?.id || "").endsWith("-projects") || /（项目）/.test(name) || /的项目记忆/.test(note);
}

/** 同一 Agent 的全局/项目来源共用 family：`qoder-cli-projects` → `qoder-cli`。 */
function importSourceFamily(source) {
  const id = String(source?.id || "");
  return id.endsWith("-projects") ? id.slice(0, -"-projects".length) : id;
}

/** 组头显示名：去掉「（项目）」后缀，组内再用「全局 / 项目」小标签区分。 */
function importSourceFamilyName(source) {
  return String(source?.name || "").replace(/（项目）$/, "");
}

/** 把有货来源按 family 分组；同一 family 同时有全局和项目时才折叠成一张组卡，
 *  单来源（ZCode、Claude Code 等）保持原样，不为了「统一」多套一层点击。 */
function importSourceBlocks(sources) {
  const groups = new Map();
  for (const source of sources) {
    const key = importSourceFamily(source);
    let group = groups.get(key);
    if (!group) {
      group = { key, name: importSourceFamilyName(source), all: [], global: [], project: [] };
      groups.set(key, group);
    }
    group.all.push(source);
    (importSourceIsProject(source) ? group.project : group.global).push(source);
  }
  return [...groups.values()]
    .map((group) =>
      group.global.length > 0 && group.project.length > 0
        ? importSourceFamilyMarkup(group)
        : group.all.map((source) => importSourceCard(source)).join(""),
    )
    .join("");
}

function importSourceFamilyMarkup(group) {
  const total = group.all.reduce((sum, source) => sum + Number(source.count || 0), 0);
  const scopeBits = [
    group.global.length ? `全局 ${group.global.reduce((sum, source) => sum + Number(source.count || 0), 0)}` : "",
    group.project.length ? `项目 ${group.project.reduce((sum, source) => sum + Number(source.count || 0), 0)}` : "",
  ].filter(Boolean).join(" · ");
  return `<details class="mem-import-family" data-family="${attr(group.key)}">
    <summary class="mem-import-family-head">
      ${chevSvg("mem-import-family-chev chev")}
      <span class="mem-import-family-name">${esc(group.name)}</span>
      <span class="mem-import-family-count">${total} 条</span>
      <span class="mem-import-family-scopes">${esc(scopeBits)}</span>
    </summary>
    <div class="mem-import-family-body">${group.all.map((source) => importSourceCard(source, true)).join("")}</div>
  </details>`;
}

/** 一个来源一张小方框：复选框 + 名字 + 条数 + 一行说明；count=0 的 disabled 灰态。
 *  inFamily=true 时去掉名字里的「（项目）」，改用右上角的「全局 / 项目」小标签。 */
function importSourceCard(source, inFamily = false) {
  const count = Math.max(0, Number(source.count) || 0);
  const found = count > 0;
  const project = importSourceIsProject(source);
  const name = inFamily ? importSourceFamilyName(source) : String(source.name || "");
  const badge = found ? `${count} 条` : "没检测到";
  return `<label class="mem-import-card${found ? " is-on" : " is-off"}${inFamily ? " is-in-family" : ""}" data-source="${attr(source.id)}" data-count="${count}">
    <input type="checkbox" ${found ? "checked" : "disabled"} data-source-check aria-label="${attr(source.name)}">
    <span class="mem-import-box" aria-hidden="true"></span>
    <span class="mem-import-body">
      <span class="mem-import-name">${esc(name)}${inFamily ? `<span class="mem-import-scope-tag">${project ? "项目" : "全局"}</span>` : ""}<b>${badge}</b></span>
      <span class="mem-import-note">${esc(source.note)}</span>
      ${found ? `<span class="mem-import-state" data-import-state></span>` : ""}
    </span>
  </label>`;
}


/** 弹窗底部的关闭钮：内容渲染成败都要有。 */function wireImportDialogChrome(body) {
  body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
}

/** 勾选 + 一键批量。导完刷新当前列表；来源接口幂等（重复导只会全是跳过）。
 *  批量 = 按勾选顺序逐个 POST，不新增服务端批处理端点；一个失败不挡后面的。 */
function wireImportDialogActions(body, gen) {
  const checks = [...body.querySelectorAll("[data-source-check]:not(:disabled)")];
  const picked = body.querySelector("[data-picked]");
  const button = body.querySelector("[data-import-selected]");
  const toggleAll = body.querySelector("[data-toggle-all]");
  let running = false;
  let progressText = "";

  const update = () => {
    const selected = checks.filter((input) => input.checked);
    const total = selected.reduce(
      (sum, input) => sum + Number(input.closest("[data-source]")?.getAttribute("data-count") || 0),
      0,
    );
    if (picked) {
      picked.textContent = running
        ? progressText || "正在导入…"
        : selected.length
          ? `已选 ${selected.length} 个来源 · 约 ${total} 条`
          : "还没勾选来源";
    }
    if (button) {
      button.disabled = running || selected.length === 0;
      button.textContent = running ? "导入中…" : "一键导入";
    }
    if (toggleAll) toggleAll.textContent = checks.length > 0 && selected.length === checks.length ? "全不选" : "全选";
  };

  const panel = body.querySelector(".mem-import-panel") || body;
  panel.addEventListener("change", (event) => {
    const input = event.target.closest?.("[data-source-check]");
    if (!input || input.disabled) return;
    input.closest("[data-source]")?.classList.toggle("is-on", input.checked);
    update();
  });

  toggleAll?.addEventListener("click", () => {
    const allOn = checks.length > 0 && checks.every((input) => input.checked);
    checks.forEach((input) => {
      input.checked = !allOn;
      input.closest("[data-source]")?.classList.toggle("is-on", input.checked);
    });
    update();
  });

  button?.addEventListener("click", async () => {
    if (running) return;
    const selected = checks.filter((input) => input.checked);
    if (selected.length === 0) return;
    running = true;
    update();
    let added = 0;
    let skipped = 0;
    let failed = 0;

    for (let index = 0; index < selected.length; index += 1) {
      const card = selected[index].closest("[data-source]");
      const id = card?.getAttribute("data-source") || "";
      const state = card?.querySelector("[data-import-state]");
      progressText = `正在导入 ${index + 1}/${selected.length}…`;
      update();
      if (state) {
        state.className = "mem-import-state";
        state.textContent = `导入中…（${index + 1}/${selected.length}）`;
      }
      try {
        const response = await request(`/api/v1/agent/memory/import/sources/${encodeURIComponent(id)}`, {
          method: "POST",
        });
        const data = await response.json().catch(() => ({}));
        if (response.status === 404) {
          failed += 1;
          if (state) {
            state.textContent = "没检测到这个来源";
            state.classList.add("is-error");
          }
          continue;
        }
        if (!response.ok) throw new Error(data.message || String(response.status));
        added += Number(data.added) || 0;
        skipped += Number(data.skipped) || 0;
        if (state) state.textContent = `新增 ${Number(data.added) || 0} · 跳过 ${Number(data.skipped) || 0}`;
      } catch (error) {
        if (error.message === "forbidden") {
          running = false;
          progressText = "";
          update();
          return;
        }
        failed += 1;
        if (state) {
          state.textContent = `失败：${error.message}`;
          state.classList.add("is-error");
        }
      }
    }

    running = false;
    progressText = "";
    update();
    if (failed > 0) toast(`导入完成：新增 ${added} 条，${failed} 个来源失败`);
    else toast(`导入完成：新增 ${added} 条${skipped > 0 ? `，跳过 ${skipped} 条` : ""}`);
    void loadMemorySummary(gen);
  });

  update();
}


/** 范围清单：一次请求拿全（我的 + 各在职执事 + 条数）。读不到就只剩"我的记忆"。 */
async function loadMemoryPeople(gen) {
  const box = document.getElementById("mem-a-people");
  if (!box) return;
  try {
    const response = await request("/api/v1/agent/memory/scopes", { cache: "no-store" });
    if (!memoryPageAlive(gen)) return;
    if (response.status === 404) {
      // 旧服务端没有 /memory/scopes（网页先于进程更新）：退回"执事列表 + 逐人计数"，
      // 页面不至于只剩一行"我的记忆"。新服务端上线后这里不会再走到。
      await loadMemoryPeopleFallback(gen);
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    const rows = Array.isArray(data.scopes) ? data.scopes : [];
    memoryPageState.people = rows
      .filter((row) => row && typeof row.scope === "string")
      // 外部导入伪 scope（__imported__）2026-11-15 已撤：老服务端可能还下发，直接滤掉
      .filter((row) => row.scope !== "__imported__")
      .map((row) => ({
        scope: row.scope,
        label: String(row.label || (row.scope === "global" ? "我的记忆" : "执事")),
        count: Number(row.count) || 0,
        // 2026-11-15：kind 扩了 project（项目记忆）；2026-11-17 扩 orphan（已删除项目的孤儿记忆）
        kind: ["partner", "project", "orphan"].includes(row.kind) ? row.kind : "mine",
      }));
    renderMemoryPeople();
  } catch (error) {
    if (!memoryPageAlive(gen) || error.message === "forbidden") return;
    // 范围清单读不到不挡页面：先按"我的记忆"渲染，正文照常加载
    memoryPageState.people = [];
    renderMemoryPeople();
  }
}

function renderMemoryPeople() {
  const box = document.getElementById("mem-a-people");
  if (!box) return;
  const people = memoryPageState.people;
  if (!people || people.length === 0) {
    box.innerHTML = `<button class="mem-a-person on" type="button" data-mem-scope="global" role="tab" aria-selected="true"><span class="mem-a-person-name">我的记忆</span></button>`;
    return;
  }
  box.innerHTML = people
    .map((person) => {
      const on = person.scope === memoryPageState.scope;
      const badge =
        person.kind === "partner"
          ? `<span class="mem-a-person-tag">同事</span>`
          : person.kind === "project"
            ? `<span class="mem-a-person-tag">项目</span>`
            : person.kind === "orphan"
              ? `<span class="mem-a-person-tag">已删除</span>`
              : "";
      return `<button class="mem-a-person ${on ? "on" : ""}" type="button"
        data-mem-scope="${attr(person.scope)}" role="tab" aria-selected="${on}">
        <span class="mem-a-person-name">${esc(person.label)}</span>${badge}<b>${person.count}</b>
      </button>`;
    })
    .join("");
}

async function scopeCount(scope) {
  const response = await request(
    `/api/v1/agent/memory?scope=${encodeURIComponent(scope)}&limit=0&excludeKinds=work`,
    { cache: "no-store" },
  );
  if (!response.ok) return 0;
  const data = await response.json().catch(() => ({}));
  const counts = data.counts && typeof data.counts === "object" ? data.counts : {};
  return Number(counts.all ?? data.total) || 0;
}

/** 旧服务端兼容：用 /partners + 逐 scope 计数拼出同一份"范围清单"。 */
async function loadMemoryPeopleFallback(gen) {
  const rows = [{ scope: "global", label: "我的记忆", count: 0, kind: "mine" }];
  try {
    const response = await request("/api/v1/partners", { cache: "no-store" });
    if (response.ok) {
      const data = await response.json().catch(() => ({}));
      for (const partner of Array.isArray(data.partners) ? data.partners : []) {
        if (!partner?.id || partner.id === "chief" || partner.status === "archived") continue;
        rows.push({
          scope: `partner:${partner.id}`,
          label: String(partner.name || "执事"),
          count: 0,
          kind: "partner",
        });
      }
    }
  } catch (error) {
    if (error.message === "forbidden") return;
  }
  for (const row of rows) {
    if (!memoryPageAlive(gen)) return;
    row.count = await scopeCount(row.scope);
  }
  memoryPageState.people = rows;
  renderMemoryPeople();
}

/** 切人：清筛选、清分组、重拉概览与整理状态；全部整理进行中时由调用方拦住。 */
function switchMemoryScope(scope, gen) {
  if (!scope || scope === memoryPageState.scope) return;
  memoryPageState.scope = scope;
  memoryPageState.kind = "";
  memoryPageState.groups.clear();
  memoryPageState.status = null;
  // 单人视图不背"全部整理"的旧汇总；正在跑时上面已经拦住，不会走到这里
  if (memoryPageState.batch && !memoryPageState.batch.running) memoryPageState.batch = null;
  clearMemoryProposalCard();
  renderMemoryPeople();
  renderMemoryChips();
  void loadMemorySummary(gen);
  void loadMemoryWork(gen);
  void loadMemoryDocuments(gen);
  void loadMemoryReviewState(gen);
}

async function loadMemorySummary(gen) {
  const totalEl = document.getElementById("mem-a-total");
  const chipsEl = document.getElementById("mem-a-chips");
  if (!totalEl || !chipsEl) return;
  const scope = memoryPageState.scope;
  try {
    const response = await request(
      `/api/v1/agent/memory?scope=${encodeURIComponent(scope)}&limit=0&excludeKinds=work`,
      { cache: "no-store" },
    );
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope) return;
    if (response.status === 404) {
      totalEl.textContent = "—";
      chipsEl.replaceChildren();
      const groups = document.getElementById("mem-a-groups");
      if (groups) groups.innerHTML = `<div class="set-hint">记忆未启用（服务端 MEMORY_ENABLED=false）。</div>`;
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    const counts = data.counts && typeof data.counts === "object"
      ? data.counts
      : { all: Number(data.total) || 0, byKind: data.byKind || {}, superseded: 0 };
    memoryPageState.counts = {
      all: Number(counts.all) || 0,
      byKind: counts.byKind && typeof counts.byKind === "object" ? counts.byKind : {},
      superseded: Number(counts.superseded) || 0,
    };
    memoryPageState.total = Number(data.total) || memoryPageState.counts.all;
    memoryPageState.canConsolidate = data.canConsolidate === true;
    memoryPageState.canImport = data.canImport === true;
    memoryPageState.canSplit = data.canSplit === true;
    memoryPageState.consolidateJob = data.consolidateJob === true;
    totalEl.textContent = String(memoryPageState.counts.all);
    const person = memoryPageState.people?.find((item) => item.scope === scope);
    if (person) {
      person.count = memoryPageState.counts.all;
      renderMemoryPeople();
    }
    updateMemoryControls();
    renderMemoryChips();
    renderMemoryGroups(gen);
  } catch (error) {
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope) return;
    if (error.message === "forbidden") return;
    totalEl.textContent = "—";
    chipsEl.replaceChildren();
    const groups = document.getElementById("mem-a-groups");
    if (groups) groups.innerHTML = `<div class="set-hint is-error">读不到记忆：${esc(error.message)}</div>`;
  }
}

async function loadMemoryWork(gen) {
  const card = document.getElementById("mem-a-work");
  const countEl = document.getElementById("mem-a-work-count");
  const list = document.getElementById("mem-a-work-list");
  if (!card || !countEl || !list) return;
  const scope = memoryPageState.scope;
  // work 只落在执事的 partner scope；「我的记忆」没有派单履历，不摆这一块。
  if (!scope.startsWith("partner:")) {
    card.hidden = true;
    list.replaceChildren();
    return;
  }
  card.hidden = false;
  countEl.textContent = "…";
  try {
    const response = await request(
      `/api/v1/agent/memory?scope=${encodeURIComponent(scope)}&kind=work&limit=200`,
      { cache: "no-store" },
    );
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope) return;
    if (response.status === 404) {
      countEl.textContent = "—";
      list.innerHTML = `<div class="set-hint">记忆未启用，看不到工作履历。</div>`;
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    const items = Array.isArray(data.items) ? data.items.slice() : [];
    const total = Number(data.total ?? items.length) || 0;
    countEl.textContent = String(total);
    if (!items.length) {
      list.innerHTML = `<div class="set-hint">还没有派单结算</div>`;
      return;
    }
    items.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    list.innerHTML = items
      .map((item) => {
        const day = memoryShortDate(item.createdAt);
        const raw = String(item.content || "").replace(/\s+/g, " ").trim();
        const parts = raw.split("｜");
        if (parts[0]?.startsWith("work:")) parts.shift();
        const title = parts.shift() || raw || "（空）";
        const meta = parts.join(" · ");
        return `<div class="mem-a-work-row">
          <span class="mem-a-work-date">${esc(day || "—")}</span>
          <span class="mem-a-work-main">
            <span class="mem-a-work-text">${esc(title)}</span>
            ${meta ? `<span class="mem-a-work-meta">${esc(meta)}</span>` : ""}
          </span>
        </div>`;
      })
      .join("");
  } catch (error) {
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope || error.message === "forbidden") return;
    countEl.textContent = "—";
    list.innerHTML = `<div class="set-hint is-error">工作履历读不到：${esc(error.message)}</div>`;
  }
}

/** 原文档案（拆分后的长文）：列表只给标题/字数/来源，点开才拉正文。 */
async function loadMemoryDocuments(gen) {
  const card = document.getElementById("mem-a-docs");
  const countEl = document.getElementById("mem-a-docs-count");
  const list = document.getElementById("mem-a-docs-list");
  if (!card || !countEl || !list) return;
  const scope = memoryPageState.scope;
  card.hidden = false;
  countEl.textContent = "…";
  try {
    const response = await request(
      `/api/v1/agent/memory/documents?scope=${encodeURIComponent(scope)}&limit=200`,
      { cache: "no-store" },
    );
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope) return;
    if (response.status === 404) {
      card.hidden = true;
      return;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    const items = Array.isArray(data.items) ? data.items : [];
    const total = Number(data.total ?? items.length) || 0;
    memoryPageState.docs = items;
    countEl.textContent = String(total);
    card.hidden = total === 0;
    if (!items.length) {
      list.replaceChildren();
      return;
    }
    list.innerHTML = items
      .map((doc) => {
        const file = String(doc.sourceRef || "").split(/[\\/]/).pop() || "";
        return `<button class="mem-a-work-row mem-doc-row" type="button" data-doc-id="${attr(doc.id)}">
          <span class="mem-a-work-date">${esc(memoryShortDate(doc.createdAt) || "—")}</span>
          <span class="mem-a-work-main">
            <span class="mem-a-work-text">${esc(doc.title || "未命名原文")}</span>
            <span class="mem-a-work-meta">${esc(memorySourceLabel(doc.source))} · ${Number(doc.chars) || 0} 字${file ? ` · ${esc(file)}` : ""}</span>
          </span>
        </button>`;
      })
      .join("");
  } catch (error) {
    if (!memoryPageAlive(gen) || memoryPageState.scope !== scope || error.message === "forbidden") return;
    countEl.textContent = "—";
    list.innerHTML = `<div class="set-hint is-error">原文档案读不到：${esc(error.message)}</div>`;
  }
}

/** 读一份原文并弹层显示；只读，不提供编辑/删除。 */
async function openMemoryDocument(id) {
  if (!id) return;
  try {
    const response = await request(`/api/v1/agent/memory/documents/${encodeURIComponent(id)}`, {
      cache: "no-store",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    const doc = data.document || {};
    // 原文档案存的是整份文件（含 frontmatter，逐字引文的偏移依赖它）；
    // 给人阅读时剥掉 frontmatter，别让 name/description/metadata 抢正文的位置。
    const readable = String(doc.content || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    openModal(doc.title || "原文", (body) => {
      body.innerHTML = `<div class="mem-doc-meta">${esc(memorySourceLabel(doc.source))} · ${Number(doc.chars) || 0} 字 · ${esc(memoryShortDate(doc.createdAt) || "")}</div>
        <pre class="mem-doc-body">${esc(readable)}</pre>
        <div class="modal-actions"><button class="modal-primary" type="button" data-modal-ok>关闭</button></div>`;
      body.querySelector("[data-modal-ok]")?.addEventListener("click", closeModal);
    }, { className: "modal-doc" });
  } catch (error) {
    if (error.message !== "forbidden") toast(`原文读不到：${error.message}`);
  }
}

function updateMemoryControls() {
  const consolidate = document.getElementById("mem-consolidate");
  const importButton = document.getElementById("mem-import");
  const split = document.getElementById("mem-split");
  const migrate = document.getElementById("mem-migrate");
  if (consolidate) consolidate.hidden = !memoryPageState.canConsolidate;
  if (importButton) importButton.hidden = !memoryPageState.canImport;
  if (split) split.hidden = !memoryPageState.canSplit;
  // 迁移只对项目 scope 有意义（活项目与孤儿都能搬）；global / 执事不给这个入口。
  if (migrate) migrate.hidden = !memoryPageState.scope.startsWith("project:");
  const running = memoryPageState.status?.running === true || memoryPageState.batch?.running === true;
  if (consolidate) {
    consolidate.disabled = running;
    consolidate.textContent = running ? "整理中…" : "整理";
  }
  if (split) {
    split.disabled = running;
    split.textContent = running ? "拆分中…" : "拆分记忆";
  }
}

function renderMemoryChips() {
  const box = document.getElementById("mem-a-chips");
  if (!box) return;
  const counts = memoryPageState.counts;
  const parts = [
    `<button class="mem-a-chip ${memoryPageState.kind ? "" : "on"}" type="button" data-mem-kind="all">全部<b>${counts.all}</b></button>`,
  ];
  for (const kind of MEMORY_KIND_ORDER) {
    if (kind === "work") continue;
    const count = Number(counts.byKind[kind]) || 0;
    if (count <= 0 && memoryPageState.kind !== kind) continue;
    const on = memoryPageState.kind === kind ? "on" : "";
    parts.push(
      `<button class="mem-a-chip ${on}" type="button" data-mem-kind="${kind}">${esc(MEMORY_KIND_LABEL[kind] || kind)}<b>${count}</b></button>`,
    );
  }
  box.innerHTML = parts.join("");
}

function renderMemoryGroups(gen) {
  const box = document.getElementById("mem-a-groups");
  if (!box) return;
  const counts = memoryPageState.counts.byKind;
  const kinds = memoryPageState.kind
    ? [memoryPageState.kind]
    : MEMORY_KIND_ORDER.filter((kind) => kind !== "work" && (Number(counts[kind]) || 0) > 0);
  if (kinds.length === 0) {
    box.innerHTML = `<div class="set-hint">还没有记忆。聊几次之后，偏好会自动出现在这里；也可以直接对助手说「记住：……」。</div>`;
    return;
  }
  box.innerHTML = kinds
    .map((kind) => {
      const total = Number(counts[kind]) || 0;
      const group = memoryGroupOf(kind, total);
      if (memoryPageState.kind === kind) group.open = true;
      const label = esc(MEMORY_KIND_LABEL[kind] || kind);
      const tip = MEMORY_KIND_TIPS[kind] || "";
      return `<section class="mem-a-group ${group.open ? "open" : ""}" data-mem-group="${kind}">
        <button class="mem-a-ghead" type="button" aria-expanded="${group.open}">
          ${chevSvg("mem-a-chev chev")}
          <span class="mem-a-gtitle"${tip ? ` data-tip="${attr(tip)}"` : ""}>${label}</span>
          <span class="mem-a-gcount">${total}</span>
        </button>
        <div class="mem-a-gbody"${group.open ? "" : " hidden"}>${memoryGroupBodyMarkup(group, kind)}</div>
      </section>`;
    })
    .join("");
  for (const kind of kinds) {
    const group = memoryGroupOf(kind);
    if (group.open && !group.loaded && !group.loading) void loadMemoryGroup(kind, gen);
  }
}

function memoryGroupBodyMarkup(group, kind) {
  if (group.loading && group.items.length === 0) return `<div class="set-hint">读取中…</div>`;
  if (group.error) return `<div class="set-hint is-error">${esc(group.error)}</div>`;
  if (group.items.length === 0) return `<div class="set-hint">还没有这类记忆。</div>`;
  const more =
    group.items.length < group.total
      ? `<button class="mem-a-more" type="button" data-mem-more="${kind}">还有 ${group.total - group.items.length} 条 · 加载更多</button>`
      : "";
  return group.items.map((item) => memoryItemMarkupA(item)).join("") + more;
}

function renderMemoryGroupBody(kind) {
  const section = document.querySelector(`.mem-a-group[data-mem-group="${CSS.escape(kind)}"]`);
  const body = section?.querySelector(".mem-a-gbody");
  if (!body) return;
  body.innerHTML = memoryGroupBodyMarkup(memoryGroupOf(kind), kind);
}

export { MEMORY_A_DEFAULT_OPEN, MEMORY_A_PAGE_SIZE, loadMemoryDocuments, loadMemoryPeople, loadMemorySummary, memoryElapsedSeconds, memoryGroupBodyMarkup, memoryGroupOf, memoryPageAlive, memoryPageState, memorySettingsMarkup, memoryShortDate, memorySourceLabel, memoryStatusTime, openMemoryImportDialog, renderMemoryChips, renderMemoryGroupBody, renderMemoryGroups, renderMemoryPeople, startMemoryPolling, stopMemoryPolling, switchMemoryScope, updateMemoryControls, wireMemorySettings };
