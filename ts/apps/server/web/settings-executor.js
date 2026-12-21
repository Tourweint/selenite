/**
 * 设置 → 派活（2026-11-16 多 CLI 打手适配；2026-12-05 可插拔执行器；
 * 2026-12-09 A 版「左目录 + 右详情」）
 *
 * 用户口径：桌面端要能选"默认派给谁"，并给每个 CLI 配模型 / 权限；
 * 2026-12-05 起执行器是「已加载 / 未加载」两段：本机扫到的 CLI 可以加进注册表，
 * 也可以随时移除再添加。自定义 CLI 走通用模板（命令 + 参数 + 输出解析），
 * 创建即加载；只取最终回答，不支持会话续跑。
 *
 * 2026-12-09：版式对齐插件页 / 工具页——340px 左目录 + 右详情，左列分组
 * 「运行时 / 外部 CLI / 未加载·可添加」，底部两个入口。
 * 进程外（pool）与进程内（host）运行时是左目录两条独立条目，右详情只画选中的那一档；
 * 两档的模型 / 头像各自独立保存（载荷仍按 profiles 分开发；2026-12-17 拆开）。
 *
 * 「执行器」这个词太硬——它就是一个普通工人，界面统一说「默认派给谁」；
 * 解释性文字不常驻，全收进标签的 data-tip（全局 hover-tip 小黑块）。
 *
 * 模型选择不用 <datalist>（原生下拉箭头丑、清单窗口也窄）：输入框内嵌自画箭头 +
 * 面板挂 body 用 fixed 定位——右详情 / `.card` 都可能 overflow，absolute 弹层会被裁掉，
 * 与 hover-tip 同一个绕法。清单来自 probe 端点（空 model = 只拉清单，不耗模型额度），
 * 点箭头或点「检测」才拉，不在进页时自动跑。
 *
 * 数据：`GET/PUT /api/v1/agent/executor`（落 `.data/executor.json`，见 executor-config.ts）；
 * 加载 / 移除 / 自定义 CRUD 走独立端点（load / unload / custom），扫描走 doctor。
 *
 * 页面结构（2026-12-09；2026-12-17 收口）：
 *   ① 页头：标题「派活」+ 默认派给谁下拉 + 自动保存状态
 *   ② 左目录：搜索 + 全部 / 已加载 / 未加载 + 运行时 / 外部 CLI / 未加载·可添加
 *   ③ 右详情：选中的运行时一档 + 模型 / 权限 / 并发、外部 CLI、未加载项、体检
 *   ④ 左列底部「本机 CLI 体检」「添加自定义 CLI」两个入口
 *   没有保存按钮（2026-11-26 用户口径）：改了就自动存——权限 / 默认派给谁立即提交，
 *   模型 / 命令路径停手 450ms 提交；下一次派活生效（续跑沿用原单快照）。
 */

import { swapFade } from "./content-swap.js";
import { chevDownSvg, chevSvg } from "./icons.js";
import { esc, attr } from "./markdown.js";
import {
  EXECUTOR_PROBE_TIMEOUT_MS,
  localModelEntry,
  sanitizeProbeFailure,
} from "./executor-model-cache.js";
import { request } from "./net.js";
import { mountSegmented, syncSegmented } from "./settings-atoms.js";
import { closeModal, openConfirm, openModal, toast } from "./ui-atoms.js";
import { iconForKind } from "./tasks-executor-chip.js";

const PERMISSION_LABEL = {
  read: "只读",
  edit: "可改",
  full: "全权",
};

// 2026-11-21（箭头统一批）：内联 arrowDown → icons.js 的 chevDownSvg（挂 .chev-ud，
// 面板开合时由 aria-expanded 驱动翻 180°，行为在 style-27）
const ARROW_SVG = chevDownSvg("chev-ud");

let current = null;
/** 2026-12-08：头像入口是否可用（GET /agent/executor 的 avatarEnabled；EXECUTOR_AVATAR=false 时隐藏）。 */
let avatarEnabled = true;
/** 每个 CLI 拉到的清单：kind → { models, message }；没拉过就不在 Map 里。 */
const modelLists = new Map();
/**
 * 本机内核的干活模型清单（2026-11-19 模型分工）：来自服务端已连接供应商目录，
 * 不是 CLI 探测。`entries` = [{ providerId, providerName, modelId, hasKey }]。
 */
let poolCatalog = null;
let poolCatalogPending = false;
/** 当前打开的 { menu, kind, trigger, box }；面板挂在 body 下，关 = 藏起来。
 *  trigger = 开它的按钮（aria-expanded 挂这上面）；box = 触发区域（点里面不算外点）。 */
let openMenu = null;
/**
 * 本机扫描结果（2026-12-05）：id → doctor 条目（status / version / path / detail…）。
 * 只存在页面内存，不落盘；刷新页面后重新扫。进页自动扫「未加载」、按钮扫全部。
 */
const scanResults = new Map();
/** 上次体检报告（读取 localStorage 或本次扫描结果），右详情与左列摘要共用。 */
let lastDoctorReport = null;
/**
 * 左目录状态（2026-12-09）：筛选 / 搜索只在客户端过滤，不落盘、不新增端点。
 * activeEntry = { type: "runtime", id: "pool" | "host" } | { type: "cli" | "unloaded", id } | { type: "doctor" }。
 */
let listFilter = "all";
let listQuery = "";
let activeEntry = { type: "runtime", id: "pool" };

export function executorSectionMarkup() {
  // 2026-12-09 A 版：页内标题与左栏分区名一致（「派活」），下面整页是左目录 + 右详情。
  // 不套 sectionMarkup：页头需要「标题 + 副标题 + 三件控件」，比通用节头多一层。
  return `<section class="set-sec executor-page">
    <div class="set-sec-head executor-page-head">
      <div class="executor-page-heading">
        <h2 class="set-sec-title executor-page-title">派活</h2>
        <div class="row-hint executor-page-hint" id="executor-hint" hidden>读取中…</div>
      </div>
      <div class="executor-head-actions">
        <div class="executor-default-pick">
          <span class="executor-default-label">默认派给谁</span>
          <div class="executor-kind-box" id="executor-kind-box">
            <!-- 2026-11-21（箭头统一批）：原生 select → 自绘按钮 + 挂 body 的 fixed 菜单，
                 箭头开合翻 180°（行为在 style-27），面板定位与关闭手势跟模型清单共用 -->
            <button class="set-input executor-select executor-kind-btn" id="executor-kind" type="button"
                    aria-haspopup="listbox" aria-expanded="false" aria-label="默认派给谁" disabled
                    data-tip="派出去的活默认交给哪个工人。换默认只影响新单；续跑沿用原单的工人。">
              <span class="executor-kind-ava" id="executor-kind-ava" aria-hidden="true"></span>
              <span id="executor-kind-label">读取中…</span>${chevDownSvg("chev-ud")}
            </button>
            <div class="executor-model-menu executor-kind-menu" id="executor-kind-menu" hidden></div>
          </div>
        </div>
        <span class="executor-save-status" id="executor-save-status" hidden></span>
      </div>
    </div>

    <div class="executor-workbench flag-workbench" id="executor-workbench">
      <aside class="flag-list-panel executor-list-panel" aria-label="派活目录">
        <div class="flag-list-top executor-list-top">
          <label class="mem-a-search executor-search">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
            <input id="executor-search" type="search" spellcheck="false"
                   placeholder="搜索工人 / CLI" aria-label="搜索工人或 CLI" />
          </label>
          <div class="segmented slide executor-filter" id="executor-filter" role="radiogroup" aria-label="筛选范围">
            <button type="button" data-executor-filter="all" aria-checked="true">全部</button>
            <button type="button" data-executor-filter="loaded" aria-checked="false">已加载</button>
            <button type="button" data-executor-filter="unloaded" aria-checked="false">未加载</button>
          </div>
        </div>
        <div class="flag-list-scroll executor-list-scroll" id="executor-list-scroll">
          <div class="executor-group" id="executor-runtime-group">
            <button class="flag-list-head" type="button" data-executor-group-toggle="runtime" aria-expanded="true">
              ${chevSvg("chev flag-list-chev")}
              运行时
              <span class="executor-group-count" id="executor-runtime-count">1</span>
            </button>
            <div class="flag-list-body"><div class="flag-list-inner" id="executor-runtime-list"></div></div>
          </div>
          <div class="executor-group" id="executor-loaded-group">
            <button class="flag-list-head" type="button" data-executor-group-toggle="external" aria-expanded="true">
              ${chevSvg("chev flag-list-chev")}
              外部 CLI
              <span class="executor-group-count" id="executor-external-count">0</span>
            </button>
            <div class="flag-list-body"><div class="flag-list-inner" id="executor-list-external"></div></div>
          </div>
          <div class="executor-group" id="executor-unloaded">
            <button class="flag-list-head" type="button" data-executor-group-toggle="unloaded" aria-expanded="true"
                    data-tip="没加载的执行器不参与派活。扫描到路径后点「添加」即可加入；自定义项还可以直接删除定义。卸载只影响新单，老任务照旧跑完。">
              ${chevSvg("chev flag-list-chev")}
              未加载 / 可添加
              <span class="executor-group-count" id="executor-unloaded-count">0</span>
            </button>
            <div class="flag-list-body"><div class="flag-list-inner" id="executor-unloaded-list"></div></div>
          </div>
          <div class="set-hint executor-list-empty" id="executor-list-empty" hidden>没有匹配的工人 / CLI</div>
        </div>
        <button class="executor-doctor-entry" id="executor-doctor-entry" type="button"
                data-executor-select="doctor" aria-label="打开本机 CLI 体检">
          <span class="executor-doctor-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l3 8 4-16 3 8h4"/></svg></span>
          <span class="executor-doctor-main">
            <span class="executor-doctor-title">本机 CLI 体检</span>
          </span>
          ${chevSvg("chev")}
        </button>
        <button class="executor-doctor-entry" id="executor-add-custom" type="button" disabled
                aria-label="添加自定义 CLI"
                data-tip="用通用模板添加一个本机 CLI：命令 + 参数 + 输出解析；创建后立即加载。">
          <span class="executor-doctor-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></span>
          <span class="executor-doctor-main">
            <span class="executor-doctor-title">添加自定义 CLI</span>
          </span>
          ${chevSvg("chev")}
        </button>
      </aside>
      <section class="flag-detail-pane executor-detail-pane" aria-label="派活详情">
        <div class="flag-detail-pane-inner executor-detail-inner" id="executor-profiles">
          <div class="set-hint executor-loading">读取中…</div>
        </div>
      </section>
    </div>
  </section>`;
}

export async function wireExecutorSettings() {
  const select = document.getElementById("executor-kind");
  const kindLabel = document.getElementById("executor-kind-label");
  const kindAva = document.getElementById("executor-kind-ava");
  const profiles = document.getElementById("executor-profiles");
  const hint = document.getElementById("executor-hint");
  // 上一次进页可能把默认派给谁的面板关在 body 下（closeModelMenu 只藏不回盒）：
  // section 静态标记每次进页都重建一份新的，旧孤儿不清会顶着重名的 id 躺着
  for (const orphan of document.querySelectorAll("body > #executor-kind-menu")) {
    orphan.remove();
  }
  // 每次进页现拉本机模型清单：供应商可能刚改过。
  poolCatalog = null;
  poolCatalogPending = false;

  // 每次进页左目录回到「全部 / 无搜索 / 运行时进程外」；右详情由 paint 按当前默认落到具体条目。
  listFilter = "all";
  listQuery = "";
  activeEntry = { type: "runtime", id: "pool" };
  let selectionReady = false;
  let pageEnabled = true;
  const groupCollapsed = { runtime: false, external: false, unloaded: false };

  const workbench = document.getElementById("executor-workbench");
  const listPanel = document.querySelector(".executor-list-panel");
  const listScroll = document.getElementById("executor-list-scroll");
  const searchInput = document.getElementById("executor-search");
  const filterSeg = document.getElementById("executor-filter");
  const runtimeGroup = document.getElementById("executor-runtime-group");
  const runtimeList = document.getElementById("executor-runtime-list");
  const runtimeCount = document.getElementById("executor-runtime-count");
  const loadedGroup = document.getElementById("executor-loaded-group");
  const externalList = document.getElementById("executor-list-external");
  const externalCount = document.getElementById("executor-external-count");
  const unloadedCard = document.getElementById("executor-unloaded");
  const unloadedList = document.getElementById("executor-unloaded-list");
  const unloadedCount = document.getElementById("executor-unloaded-count");
  const listEmpty = document.getElementById("executor-list-empty");
  const doctorEntry = document.getElementById("executor-doctor-entry");
  const addCustomButton = document.getElementById("executor-add-custom");
  const root = profiles?.closest(".set-sec") || document;

  // 本机 CLI 体检独立于「默认派给谁」，先接上（2026-11-27）。
  wireDoctor();
  if (!select || !kindLabel || !profiles || !hint) return;

  /** 行内小字只放状态与报错；解释一律进 data-tip。 */
  const setHint = (text) => {
    hint.hidden = text === "";
    hint.textContent = text;
  };

  const kindOf = (id) => current?.kinds?.find((kind) => kind.id === id) || null;
  const runtimeKind = (id) => kindOf(id);

  /** 本页统一图标节点：头像（EXECUTOR_AVATAR 开启且已配）优先，否则品牌 / 线条图标。
   *  自定义项没有品牌映射，按「custom」取内联线条图标。 */
  const executorIconNode = (id, kind) => {
    const iconId = kind?.origin === "custom" ? "custom" : id;
    const avatar = avatarEnabled ? String(current?.profiles?.[id]?.avatar || "") : "";
    return iconForKind(iconId, avatar);
  };

  const paintExecutorIcon = (host, id, kind) => {
    if (host) host.replaceChildren(executorIconNode(id, kind));
  };

  /** 默认按钮 / 下拉里的显示名：两个运行时合并成「派活工人 · 进程外 / 进程内」。 */
  const setKindButton = (employee) => {
    select.dataset.value = employee || "";
    const kind = kindOf(employee);
    kindLabel.textContent = kind ? executorDisplayName(kind) : employee || "进程外运行时";
    paintHeaderAvatar();
  };

  const paintHeaderAvatar = () => {
    if (!kindAva) return;
    const id = select.dataset.value || current?.employee || "";
    paintExecutorIcon(kindAva, id, kindOf(id));
  };

  /** 上一次 paint / 切详情挂在 body 下的模型面板：收回到原盒并摘掉孤儿。 */
  const resetModelMenus = () => {
    closeModelMenu();
    for (const stale of document.querySelectorAll("body > .executor-model-menu")) {
      if (stale.id === "executor-kind-menu") continue;
      stale.remove();
    }
    const kindMenuEl = document.getElementById("executor-kind-menu");
    const kindBoxEl = document.getElementById("executor-kind-box");
    if (kindMenuEl && kindBoxEl && !kindBoxEl.contains(kindMenuEl)) {
      kindMenuEl.hidden = true;
      kindBoxEl.append(kindMenuEl);
    }
  };

  const rowAvatarMarkup = (id, extraClass = "") =>
    `<span class="executor-list-ava${extraClass ? ` ${extraClass}` : ""}" data-executor-row-ava="${attr(id)}"></span>`;

  const runtimeRowMarkup = (tier) => {
    const isDefault = current?.employee === tier;
    const unavailable = tier === "host" && runtimeKind("host")?.selectable !== true;
    const tags = `${isDefault ? '<span class="flag-tag accent">默认</span>' : ""}${
      unavailable ? '<span class="flag-tag core">未启用</span>' : ""
    }`;
    const selected = activeEntry.type === "runtime" && activeEntry.id === tier;
    return `<button class="flag-list-row executor-list-row${selected ? " is-selected" : ""}"
              type="button" data-executor-select="runtime" data-executor-id="${attr(tier)}">
      ${rowAvatarMarkup(tier)}
      <span class="executor-list-main">
        <span class="executor-list-name">${esc(runtimeFullLabel(tier))}${tags}</span>
      </span>
      <span class="executor-list-tail"><span class="dot ok"></span></span>
    </button>`;
  };

  const externalRowMarkup = (kind) => {
    const isDefault = current?.employee === kind.id;
    const tags = `${isDefault ? '<span class="flag-tag accent">默认</span>' : ""}${
      kind.origin === "custom" ? '<span class="flag-tag core">自定义</span>' : ""
    }`;
    return `<button class="flag-list-row executor-list-row${
      activeEntry.type === "cli" && activeEntry.id === kind.id ? " is-selected" : ""
    }" type="button" data-executor-select="cli" data-executor-id="${attr(kind.id)}">
      ${rowAvatarMarkup(kind.id)}
      <span class="executor-list-main">
        <span class="executor-list-name">${esc(kind.label)}${tags}</span>
      </span>
      <span class="executor-list-tail"><span class="dot ok"></span></span>
    </button>`;
  };

  const unloadedRowMarkup = (kind) => {
    const scan = scanMetaOf(kind.id);
    const needsPath = kind.requiresBin === true && scan.state === "missing";
    return `<button class="flag-list-row executor-list-row${
      activeEntry.type === "unloaded" && activeEntry.id === kind.id ? " is-selected" : ""
    }" type="button" data-executor-select="unloaded" data-executor-id="${attr(kind.id)}">
      ${rowAvatarMarkup(kind.id, "executor-list-ava-unloaded")}
      <span class="executor-list-main">
        <span class="executor-list-name">${esc(kind.label)}</span>
      </span>
      <span class="executor-row-add${needsPath ? " is-warn" : ""}" data-load-executor="${attr(kind.id)}">${needsPath ? "填路径" : "添加"}</span>
    </button>`;
  };

  const paintRowAvatars = () => {
    for (const host of listScroll?.querySelectorAll("[data-executor-row-ava]") || []) {
      const id = host.getAttribute("data-executor-row-ava") || "";
      paintExecutorIcon(host, id, kindOf(id));
    }
  };

  function renderList() {
    if (!current) return;
    const query = listQuery.trim().toLowerCase();
    const matches = (...parts) =>
      !query ||
      parts
        .filter((part) => part !== undefined && part !== null && String(part).trim() !== "")
        .join(" ")
        .toLowerCase()
        .includes(query);
    const kinds = Array.isArray(current.kinds) ? current.kinds : [];
    const external = kinds.filter(
      (kind) => kind.loaded === true && kind.origin !== "deployment" && kind.origin !== "runtime",
    );
    const unloaded = kinds.filter(
      (kind) => kind.loaded !== true && kind.origin !== "deployment" && kind.origin !== "runtime",
    );
    const runtimeTiers =
      listFilter === "unloaded"
        ? []
        : ["pool", "host"].filter((tier) =>
            matches(runtimeFullLabel(tier), runtimeTierLabel(tier), tier, "运行时"),
          );
    const externalHit =
      listFilter === "unloaded"
        ? []
        : external.filter((kind) =>
            matches(kind.label, kind.id, current.profiles?.[kind.id]?.model, kind.modelHint),
          );
    const unloadedHit =
      listFilter === "loaded"
        ? []
        : unloaded.filter((kind) =>
            matches(kind.label, kind.id, scanMetaOf(kind.id).text, current.profiles?.[kind.id]?.bin),
          );

    if (runtimeGroup) runtimeGroup.hidden = runtimeTiers.length === 0;
    if (loadedGroup) loadedGroup.hidden = externalHit.length === 0;
    if (unloadedCard) unloadedCard.hidden = unloadedHit.length === 0;
    if (runtimeList) runtimeList.innerHTML = runtimeTiers.map(runtimeRowMarkup).join("");
    if (externalList) externalList.innerHTML = externalHit.map(externalRowMarkup).join("");
    if (unloadedList) unloadedList.innerHTML = unloadedHit.map(unloadedRowMarkup).join("");
    if (runtimeCount) runtimeCount.textContent = String(runtimeTiers.length);
    if (externalCount) externalCount.textContent = String(externalHit.length);
    if (unloadedCount) unloadedCount.textContent = String(unloadedHit.length);
    if (listEmpty) listEmpty.hidden = runtimeTiers.length > 0 || externalHit.length > 0 || unloadedHit.length > 0;

    // 搜索 / 筛选时无视收起；清空后回到用户记住的收起态。
    const forceOpen = Boolean(query) || listFilter !== "all";
    for (const [key, group] of [
      ["runtime", runtimeGroup],
      ["external", loadedGroup],
      ["unloaded", unloadedCard],
    ]) {
      if (!group || group.hidden) continue;
      const head = group.querySelector("[data-executor-group-toggle]");
      const body = group.querySelector(".flag-list-body");
      const collapsed = !forceOpen && groupCollapsed[key] === true;
      body?.classList.toggle("is-collapsed", collapsed);
      head?.setAttribute("aria-expanded", String(!collapsed));
    }
    doctorEntry?.classList.toggle("is-selected", activeEntry.type === "doctor");
    paintRowAvatars();
  }

  /* ── 本机扫描（2026-12-05）──────────────────────────────
   * 结果只存 scanResults（内存）；未加载行与体检明细共用这一份。
   * 进页自动扫「未加载」：异步、失败静默、不挡渲染；手动按钮扫全部。 */

  function mergeScanResults(results) {
    for (const entry of Array.isArray(results) ? results : []) {
      if (entry && typeof entry.id === "string") scanResults.set(entry.id, entry);
    }
  }

  function refreshScanRow(id) {
    const badges = document.querySelectorAll(`[data-scan-for="${cssEscape(id)}"]`);
    if (!badges.length) return;
    const meta = scanMetaOf(id);
    for (const badge of badges) {
      badge.textContent = scanBadgeText(meta);
      badge.classList.remove("is-ok", "is-bad", "is-warn");
      if (meta.cls) badge.classList.add(meta.cls);
      if (meta.title) badge.title = meta.title;
      else badge.removeAttribute("title");
    }
    for (const warn of document.querySelectorAll(`[data-scan-warn="${cssEscape(id)}"]`)) {
      warn.hidden = !(kindOf(id)?.requiresBin === true && meta.state === "missing");
    }
    for (const input of document.querySelectorAll(`[data-bin-add="${cssEscape(id)}"]`)) {
      if (
        input instanceof HTMLInputElement &&
        !input.value.trim() &&
        meta.state === "ok" &&
        meta.entry?.path
      ) {
        input.value = String(meta.entry.path);
      }
    }
  }

  function refreshScanRows() {
    for (const badge of document.querySelectorAll("[data-scan-for]")) {
      refreshScanRow(badge.getAttribute("data-scan-for") || "");
    }
  }

  /**
   * 调体检端点。`scope` 交给服务端过滤（当前服务端忽略未知字段，扫全部也安全）：
   * all = 手动「扫描本机」；unloaded = 进页自动扫。
   */
  async function scanScope(scope, { silent = false } = {}) {
    const run = document.getElementById("executor-doctor-run");
    const status = document.getElementById("executor-doctor-hint");
    // 进页自动扫「未加载」时右详情可能还停在运行时，没有扫描按钮 / 状态行；
    // 静默模式不依赖它们，照样发请求（2026-12-09 左列体检入口）。
    if (!silent && (!run || !status)) return;
    if (!silent) {
      run.disabled = true;
      status.hidden = false;
      status.classList.remove("is-error");
      status.textContent = "扫描中…（逐档跑一次 --version，几秒内完成）";
    }
    try {
      const response = await request("/api/v1/agent/executor/doctor", {
        method: "POST",
        body: JSON.stringify({ scope }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (!silent) {
          status.textContent = body.message || `扫描失败：HTTP ${response.status}`;
          status.classList.add("is-error");
        }
        return;
      }
      const report = {
        checkedAt: Number(body.checkedAt) || Date.now(),
        results: Array.isArray(body.results) ? body.results : [],
      };
      mergeScanResults(report.results);
      refreshScanRows();
      if (!silent) {
        writeDoctorCache(report);
        showDoctorReport(report);
        status.hidden = true;
        status.textContent = "";
        // 未加载项的详情里也有扫描状态 / 路径，重画一次让结果立刻落到当前详情。
        if (activeEntry.type === "unloaded") renderDetail();
      }
    } catch (error) {
      if (!silent && error.message !== "forbidden") {
        status.hidden = false;
        status.textContent = "扫描失败，稍后再试";
        status.classList.add("is-error");
      }
    } finally {
      if (!silent && run) run.disabled = false;
    }
  }

  /**
   * 本机 CLI 体检入口（2026-11-27；2026-12-09 移到左列底部）。
   * 上次结果存 localStorage：进页把摘要亮到左列；点入口在右详情看结果。
   */
  function wireDoctor() {
    const cached = readDoctorCache();
    if (cached) {
      lastDoctorReport = cached;
      mergeScanResults(cached.results);
      showDoctorReport(cached);
    }
  }

  const defaultEntry = () => {
    const employee = current?.employee || "";
    if (employee === "pool" || employee === "host") return { type: "runtime", id: employee };
    const kind = kindOf(employee);
    if (kind && kind.loaded === true && kind.origin !== "runtime" && kind.origin !== "deployment") {
      return { type: "cli", id: employee };
    }
    return { type: "runtime", id: "pool" };
  };

  const ensureActiveEntry = () => {
    if (!current) return activeEntry;
    if (!selectionReady) {
      selectionReady = true;
      activeEntry = defaultEntry();
    }
    if (current.locked) return { type: "locked" };
    if (activeEntry.type === "runtime") {
      if (activeEntry.id === "pool" || activeEntry.id === "host") return activeEntry;
      activeEntry = { type: "runtime", id: "pool" };
      return activeEntry;
    }
    if (activeEntry.type === "doctor") return activeEntry;
    const kind = activeEntry.id ? kindOf(activeEntry.id) : null;
    if (activeEntry.type === "cli") {
      if (kind && kind.loaded === true && kind.origin !== "runtime" && kind.origin !== "deployment") {
        return activeEntry;
      }
    } else if (activeEntry.type === "unloaded") {
      if (kind && kind.loaded !== true && kind.origin !== "runtime" && kind.origin !== "deployment") {
        return activeEntry;
      }
    }
    activeEntry = defaultEntry();
    return activeEntry;
  };

  function renderDetail() {
    if (!current) return;
    resetModelMenus();
    const scrollHost = profiles.parentElement;
    if (current.locked) {
      profiles.innerHTML = lockedDetailMarkup(current);
      if (scrollHost) scrollHost.scrollTop = 0;
      return;
    }
    const entry = ensureActiveEntry();
    if (entry.type === "runtime") {
      const tier = entry.id === "host" ? "host" : "pool";
      profiles.innerHTML = runtimeDetailMarkup({
        tier,
        kind: runtimeKind(tier),
        profile: current.profiles?.[tier] || {},
        employee: current.employee || "",
        enabled: current.enabled !== false,
      });
    } else if (entry.type === "cli") {
      const kind = kindOf(entry.id);
      if (kind) {
        profiles.innerHTML = cliDetailMarkup(
          kind,
          current.profiles?.[kind.id] || {},
          current.employee === kind.id,
        );
      }
    } else if (entry.type === "unloaded") {
      const kind = kindOf(entry.id);
      if (kind) {
        profiles.innerHTML = unloadedDetailMarkup(
          kind,
          current.profiles?.[kind.id] || {},
          current.enabled === false,
        );
      }
    } else if (entry.type === "doctor") {
      profiles.innerHTML = doctorDetailMarkup();
    }
    // 本机池的供应商 id 挂在 input 上（2026-11-19）；保存时原样带回，回显时用来对勾。
    for (const input of profiles.querySelectorAll("[data-model]")) {
      const kind = input.dataset.model || "";
      if (kind === "pool" || kind === "host") {
        input.dataset.providerId = current.profiles?.[kind]?.providerId || "";
      }
    }
    // 详情 hero 的大图标：本页只展示，不改头像（换头像统一在注入的人设里）。
    for (const host of profiles.querySelectorAll("[data-executor-ava]")) {
      const id = host.getAttribute("data-executor-ava") || "";
      paintExecutorIcon(host, id, kindOf(id));
    }
    // 未加载详情的 hero 图标不可点：只画品牌 / 线条图标。
    for (const host of profiles.querySelectorAll("[data-executor-hero-icon]")) {
      const id = host.getAttribute("data-executor-hero-icon") || "";
      paintExecutorIcon(host, id, kindOf(id));
    }
    for (const seg of profiles.querySelectorAll(".segmented")) mountSegmented(seg);
    if (entry.type === "doctor") {
      if (lastDoctorReport) showDoctorReport(lastDoctorReport);
      else {
        const list = document.getElementById("executor-doctor-list");
        if (list) {
          list.innerHTML = `<div class="executor-doctor-empty set-hint">尚未扫描</div>`;
        }
      }
    }
    // 体检是只读的，配置关闭（EXECUTOR_CONFIG=false）也照常能扫；其余详情控件全锁。
    if (!pageEnabled && entry.type !== "doctor") {
      for (const control of profiles.querySelectorAll("input, button")) control.disabled = true;
    }
    if (scrollHost) scrollHost.scrollTop = 0;
  }

  const paint = (data) => {
    current = data;
    avatarEnabled = data.avatarEnabled !== false;
    pageEnabled = data.enabled !== false;
    resetModelMenus();

    const kinds = Array.isArray(data.kinds) ? data.kinds : [];
    // 2026-11-21（箭头统一批）：原生 select → 自绘按钮。当前值落在按钮 dataset 与
    // 文字上；phone / mcp 这类部署形态锁定时按钮禁用、文字照常显示当前项。
    const employeeKind = kinds.find((kind) => kind.id === data.employee);
    select.dataset.value = data.employee || "";
    kindLabel.textContent = employeeKind
      ? executorDisplayName(employeeKind)
      : data.employee || "进程外运行时";
    paintHeaderAvatar();
    select.disabled = data.locked === true || data.enabled === false;
    setHint("");
    if (addCustomButton instanceof HTMLButtonElement) {
      addCustomButton.disabled = data.locked === true || data.enabled === false;
    }

    if (data.locked) {
      setHint(data.lockedReason || "默认派给谁由 .env 指定，界面不改。");
      workbench?.classList.add("is-locked");
      if (listPanel) listPanel.hidden = true;
      if (loadedGroup) loadedGroup.hidden = true;
      if (unloadedCard) unloadedCard.hidden = true;
      activeEntry = { type: "locked" };
      profiles.innerHTML = lockedDetailMarkup(data);
      return;
    }
    workbench?.classList.remove("is-locked");
    if (listPanel) listPanel.hidden = false;
    if (loadedGroup) loadedGroup.hidden = false;
    if (unloadedCard) unloadedCard.hidden = false;

    ensureActiveEntry();
    renderList();
    renderDetail();

    if (data.enabled === false) {
      setHint("派活设置已关闭（EXECUTOR_CONFIG=false），当前值由 .env 决定。");
      select.disabled = true;
      if (addCustomButton instanceof HTMLButtonElement) addCustomButton.disabled = true;
    }
  };

  /** 检测：填了模型 = 真跑一次极小请求验证；留空 = 只拉清单。
   *  显式人工动作；填了模型可能消耗一次很小的模型调用；结果只回分类，不回原始 stderr。
   *  2026-12-12：ACP / Amp / 自定义本身没有清单命令，留空检测不再 probe（避免白挨 3 秒节流
   *  和上游限流文案）；慢 CLI 用 probe 专用超时，失败保留上次清单。 */
  const runProbe = async (button) => {
    const kind = button.dataset.probe || "";
    const kindInfo = kindOf(kind);
    const profile = current?.profiles?.[kind] || {};
    const input = profiles.querySelector(`[data-model="${cssEscape(kind)}"]`);
    const status = profiles.querySelector(`[data-probe-status="${cssEscape(kind)}"]`);
    const model = input instanceof HTMLInputElement ? input.value.trim() : "";
    const local = model ? null : localModelEntry(kindInfo, profile);
    if (local) {
      modelLists.set(kind, { models: local.models, message: local.message });
      if (openMenu?.kind === kind) renderModelMenu(kind);
      if (status) {
        status.hidden = false;
        status.classList.remove("is-error");
        status.textContent = local.message;
      }
      return;
    }
    const previous = modelLists.get(kind) || null;
    button.disabled = true;
    if (status) {
      status.hidden = false;
      status.classList.remove("is-error");
      status.textContent = model ? "检测中…（会真实调用一次 CLI）" : "取清单中…";
    }
    try {
      const response = await request("/api/v1/agent/executor/probe", {
        method: "POST",
        body: JSON.stringify({ employee: kind, model }),
        timeoutMs: EXECUTOR_PROBE_TIMEOUT_MS,
      });
      const body = await response.json().catch(() => ({}));
      const hasPrevious = Array.isArray(previous?.models) && previous.models.length > 0;
      if (!response.ok) {
        const message = sanitizeProbeFailure({
          status: response.status,
          message: body.message,
          hasCache: hasPrevious,
        });
        modelLists.set(kind, {
          models: hasPrevious ? previous.models : [],
          message,
        });
        if (openMenu?.kind === kind) renderModelMenu(kind);
        if (status) {
          status.textContent = message;
          status.classList.toggle("is-error", response.status !== 429);
        }
        return;
      }
      modelLists.set(kind, {
        models: Array.isArray(body.models) ? body.models.map(String) : [],
        message: body.message || "",
      });
      if (openMenu?.kind === kind) renderModelMenu(kind);
      if (status) {
        status.textContent = body.message || (body.ok ? "可用" : "检测失败");
        status.classList.toggle("is-error", body.ok !== true);
      }
    } catch (error) {
      if (error.message !== "forbidden") {
        const hasPrevious = Array.isArray(previous?.models) && previous.models.length > 0;
        const message = sanitizeProbeFailure({ hasCache: hasPrevious });
        modelLists.set(kind, {
          models: hasPrevious ? previous.models : [],
          message,
        });
        if (openMenu?.kind === kind) renderModelMenu(kind);
        if (status) {
          status.hidden = false;
          status.textContent = message;
          status.classList.add("is-error");
        }
      }
    } finally {
      button.disabled = false;
    }
  };

  /* ── 加载 / 移除 / 自定义 CRUD（2026-12-05）──────────────── */

  async function postJson(path, body) {
    const response = await request(path, {
      method: "POST",
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
    return data;
  }

  async function addExecutor(id) {
    const kind = kindOf(id);
    if (!kind) return;
    const binInput = root.querySelector(`[data-bin-add="${cssEscape(id)}"]`);
    // 只有需要显式路径的条目（Qoder）才把扫描结果写进配置；其它内置留空走 PATH。
    const bin = kind.requiresBin
      ? binInput instanceof HTMLInputElement
        ? binInput.value.trim()
        : scanMetaOf(id).entry?.path?.trim() || ""
      : "";
    try {
      const view = await postJson("/api/v1/agent/executor/load", {
        id,
        ...(bin ? { bin } : {}),
      });
      activeEntry = { type: "cli", id };
      paint(view);
      setSaveStatus("已添加");
    } catch (error) {
      if (error.message !== "forbidden") setSaveStatus(`添加失败：${error.message}`, true);
    }
  }

  async function removeExecutor(id) {
    const kind = kindOf(id);
    if (!kind) return;
    const confirmed = await openConfirm({
      title: "移除执行器",
      message: `把「${kind.label || id}」从已加载里移除？`,
      detail: "只影响新单；模型 / 权限 / 命令路径都保留，之后能再加回来。",
      confirmText: "移除",
    });
    if (!confirmed) return;
    try {
      const view = await postJson("/api/v1/agent/executor/unload", { id });
      activeEntry = { type: "unloaded", id };
      paint(view);
      setSaveStatus("已移除");
    } catch (error) {
      if (error.message !== "forbidden") setSaveStatus(`移除失败：${error.message}`, true);
    }
  }

  async function deleteCustomExecutor(id) {
    const kind = kindOf(id);
    if (!kind) return;
    const confirmed = await openConfirm({
      title: "删除自定义执行器",
      message: `删除「${kind.label || id}」的定义？`,
      detail: "会同时从已加载里移除，并清掉它保存的模型 / 权限；老任务按票面快照照旧跑完。",
      confirmText: "删除",
      danger: true,
    });
    if (!confirmed) return;
    try {
      const response = await request(
        `/api/v1/agent/executor/custom/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
      activeEntry = { type: "runtime", id: "pool" };
      paint(data);
      setSaveStatus("已删除");
    } catch (error) {
      if (error.message !== "forbidden") setSaveStatus(`删除失败：${error.message}`, true);
    }
  }

  /* ── 自定义 CLI 表单（2026-12-05）──────────────────────────
   * 与供应商 / MCP 弹层同一套：openModal + .modal-field + .field；
   * 字段口径见 custom-executor.parseCustomExecutorInput；服务端 400 文案原样显示。 */

  function openCustomEditor(def) {
    const isNew = !def;
    const editingId = def?.id || "";
    openModal(
      isNew ? "添加 CLI" : "编辑 CLI",
      (body) => {
        body.innerHTML = customFormHtml(def);
        const form = body.querySelector(".executor-form");
        if (!form) return;
        const promptSeg = form.querySelector("#ex-prompt-mode");
        const outputSeg = form.querySelector("#ex-output");
        mountSegmented(promptSeg);
        mountSegmented(outputSeg);
        const syncOutputField = () => {
          const field = form.querySelector("#ex-output-field");
          if (field instanceof HTMLInputElement) {
            field.hidden = segmentValue(outputSeg, "output-format") !== "json";
          }
        };
        syncOutputField();
        promptSeg?.addEventListener("click", (event) => {
          const target = event.target instanceof Element ? event.target : null;
          const button = target?.closest("[data-prompt-mode]");
          if (!button) return;
          setSegment(promptSeg, "prompt-mode", button.getAttribute("data-prompt-mode") || "");
        });
        outputSeg?.addEventListener("click", (event) => {
          const target = event.target instanceof Element ? event.target : null;
          const button = target?.closest("[data-output-format]");
          if (!button) return;
          setSegment(outputSeg, "output-format", button.getAttribute("data-output-format") || "");
          syncOutputField();
        });
        body.querySelector("#ex-cancel")?.addEventListener("click", closeModal);
        body
          .querySelector("#ex-test")
          ?.addEventListener("click", () => void testCustom(form, body, editingId));
        body
          .querySelector("#ex-save")
          ?.addEventListener("click", () =>
            void saveCustom(form, body, { isNew, editingId }),
          );
      },
      { className: "modal-wide" },
    );
  }

  async function testCustom(form, body, editingId) {
    showFormError(body, "");
    const result = body.querySelector("#ex-test-result");
    let payload;
    try {
      payload = readCustomForm(form);
    } catch (error) {
      showFormError(body, error.message);
      return;
    }
    if (editingId) payload.id = editingId;
    const button = body.querySelector("#ex-test");
    if (button instanceof HTMLButtonElement) button.disabled = true;
    if (result) {
      result.hidden = false;
      result.classList.remove("is-error");
      result.textContent = "测试中…（只跑体检参数，不派活）";
    }
    try {
      const response = await request("/api/v1/agent/executor/custom/test", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (result) {
          result.classList.add("is-error");
          result.textContent = data.message || `测试失败：HTTP ${response.status}`;
        }
        return;
      }
      const parts = [data.ok === true ? "检测通过" : data.message || "检测失败"];
      if (data.version) parts.push(String(data.version));
      if (data.path) parts.push(String(data.path));
      if (Number.isFinite(Number(data.elapsedMs))) parts.push(`${data.elapsedMs} ms`);
      if (result) {
        result.textContent = parts.join(" · ");
        result.classList.toggle("is-error", data.ok !== true);
      }
    } catch (error) {
      if (error.message !== "forbidden" && result) {
        result.hidden = false;
        result.classList.add("is-error");
        result.textContent = "测试失败，稍后再试";
      }
    } finally {
      if (button instanceof HTMLButtonElement) button.disabled = false;
    }
  }

  async function saveCustom(form, body, { isNew, editingId }) {
    showFormError(body, "");
    let payload;
    try {
      payload = readCustomForm(form);
    } catch (error) {
      showFormError(body, error.message);
      return;
    }
    const saveButton = body.querySelector("#ex-save");
    if (saveButton instanceof HTMLButtonElement) saveButton.disabled = true;
    try {
      const path = isNew
        ? "/api/v1/agent/executor/custom"
        : `/api/v1/agent/executor/custom/${encodeURIComponent(editingId)}`;
      const response = await request(path, {
        method: isNew ? "POST" : "PUT",
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        showFormError(body, data.message || `没存成：HTTP ${response.status}`);
        return;
      }
      // 服务端生成 id：从写接口回的视图里找「之前不存在的自定义项」。
      const before = new Set(
        (current?.kinds || [])
          .filter((kind) => kind.origin === "custom")
          .map((kind) => kind.id),
      );
      const created = isNew && Array.isArray(data.kinds)
        ? data.kinds.find((kind) => kind.origin === "custom" && !before.has(kind.id))
        : null;
      const makeDefault =
        isNew && form.querySelector("#ex-default")?.checked === true && Boolean(created?.id);
      let view = data;
      let defaultError = "";
      try {
        const fresh = await request("/api/v1/agent/executor", { cache: "no-store" });
        if (fresh.ok) view = await fresh.json();
      } catch {
        // 用写接口回的视图兜底
      }
      if (makeDefault) {
        try {
          const responsePut = await request("/api/v1/agent/executor", {
            method: "PUT",
            body: JSON.stringify({ employee: created.id }),
          });
          const putBody = await responsePut.json().catch(() => ({}));
          if (responsePut.ok) view = putBody;
          else defaultError = putBody.message || `HTTP ${responsePut.status}`;
        } catch (error) {
          if (error.message !== "forbidden") defaultError = error.message;
        }
      }
      closeModal();
      const selectedId = created?.id || editingId;
      if (selectedId) activeEntry = { type: "cli", id: selectedId };
      paint(view);
      if (defaultError) setSaveStatus(`已添加，但设为默认失败：${defaultError}`, true);
      else setSaveStatus(isNew ? "已添加 CLI" : "已保存");
    } catch (error) {
      if (error.message !== "forbidden") showFormError(body, `没存成：${error.message}`);
    } finally {
      if (saveButton instanceof HTMLButtonElement) saveButton.disabled = false;
    }
  }

  /* ── 默认派给谁：自绘面板（2026-11-21 箭头统一批）──
     面板行 = 服务端 `defaultable` 标记的条目（2026-12-05 双运行时 §七）：
     host 即使 WORKER_RUNTIME 没开也恒为 true，选中后服务端自动写 both；
     左目录 / 详情仍按 `loaded` 展示，两者不要混用。 */
  const canBeDefault = (kind) => kind.defaultable === true;
  /* ── 右详情的单入单出（2026-12-14；切换统一口径见 content-swap.js）──
     左目录的选中态当场换；右详情淡出 → 重画并回顶 → 淡入。
     右栏自己滚（scrollHost），回顶发生在不可见时。 */
  const viewKey = () => `${activeEntry.type}:${activeEntry.id || ""}`;

  const repaintDetail = () => {
    const scrollHost = profiles.parentElement;
    if (!scrollHost) {
      renderDetail();
      return;
    }
    const key = viewKey();
    swapFade({
      content: scrollHost,
      swap: () => {
        renderDetail();
        // 选中的那条已经不在清单里时，renderDetail 会兜底改选中项：左目录跟着改一次。
        if (viewKey() !== key) renderList();
      },
    });
  };

  const applyDefaultChoice = (kind) => {
    const before = viewKey();
    setKindButton(kind.id);
    if (current) current.employee = kind.id;
    if (kind.id === "pool" || kind.id === "host") {
      activeEntry = { type: "runtime", id: kind.id };
    } else {
      activeEntry = { type: "cli", id: kind.id };
    }
    // 先读旧详情里的输入再重画（切详情会换 DOM）；已失焦的改动由 input 监听补发。
    scheduleSave({ immediate: true });
    renderList();
    // 看的还是同一条（只是「当前默认」徽标变了）就地重画；换了条目才走单入单出。
    if (viewKey() === before) renderDetail();
    else repaintDetail();
    closeModelMenu();
  };
  const renderKindMenu = () => {
    const menu = document.getElementById("executor-kind-menu");
    if (!menu || menu.hidden || !current) return;
    menu.replaceChildren();
    const kinds = Array.isArray(current.kinds)
      ? current.kinds.filter(canBeDefault)
      : [];
    for (const kind of kinds) {
      const row = document.createElement("div");
      row.className = "model-row";
      const item = document.createElement("button");
      item.type = "button";
      item.className = "model-item";
      item.setAttribute("role", "option");
      if (kind.id === current.employee) item.setAttribute("aria-checked", "true");
      const name = document.createElement("span");
      name.className = "model-name";
      name.textContent = executorDisplayName(kind);
      item.append(executorIconNode(kind.id, kind), name);
      item.addEventListener("click", () => {
        for (const other of menu.querySelectorAll(".model-item")) {
          other.setAttribute("aria-checked", String(other === item));
        }
        applyDefaultChoice(kind);
      });
      row.append(item);
      menu.append(row);
    }
    if (!menu.childElementCount) {
      const empty = document.createElement("div");
      empty.className = "executor-model-note";
      empty.textContent = "没有已加载的执行器。";
      menu.append(empty);
    }
  };

  const openKindMenu = () => {
    closeModelMenu();
    const menu = document.getElementById("executor-kind-menu");
    if (!menu || !current || select.disabled) return;
    menu.hidden = false;
    document.body.append(menu);
    placeMenu(menu, select.getBoundingClientRect(), 240);
    select.setAttribute("aria-expanded", "true");
    openMenu = { menu, kind: "__kind__", trigger: select };
    renderKindMenu();
  };

  select.addEventListener("click", () => {
    if (openMenu?.kind === "__kind__") {
      closeModelMenu();
      return;
    }
    openKindMenu();
  });

  /* ── 页内事件委派（卡片每次重画，不逐节点挂）──────────────── */

  const setDefaultRuntime = (id) => {
    if (id !== "pool" && id !== "host") return;
    setKindButton(id);
    if (current) current.employee = id;
    activeEntry = { type: "runtime", id };
    scheduleSave({ immediate: true });
    renderList();
    renderDetail();
  };

  root.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    // 行内「添加」先于行选择：否则点添加会被外层 data-executor-select 吞掉，只变成选中行。
    const load = target.closest("[data-load-executor]");
    if (load) {
      void addExecutor(load.getAttribute("data-load-executor") || "");
      return;
    }
    const row = target.closest("[data-executor-select]");
    if (row) {
      // 执行器右栏语义是“切条目回顶”：回顶放在不可见时做（repaintDetail）。
      const type = row.getAttribute("data-executor-select") || "";
      if (type === "runtime") {
        const id = row.getAttribute("data-executor-id") || "";
        if (id !== "pool" && id !== "host") return;
        if (activeEntry.type === "runtime" && activeEntry.id === id) return;
        // 两档的输入不一定同时都在 DOM 里；先回写草稿再切，切换不丢输入。
        syncProfileDraft("pool");
        syncProfileDraft("host");
        activeEntry = { type: "runtime", id };
      } else if (type === "doctor") {
        if (activeEntry.type === "doctor") return;
        activeEntry = { type: "doctor" };
      } else if (type === "cli" || type === "unloaded") {
        const id = row.getAttribute("data-executor-id") || "";
        if (activeEntry.type === type && activeEntry.id === id) return;
        activeEntry = { type, id };
      }
      renderList();
      repaintDetail();
      return;
    }
    const filterButton = target.closest("[data-executor-filter]");
    if (filterButton) {
      const next = filterButton.getAttribute("data-executor-filter") || "all";
      if (next === listFilter) return; // 重复点当前档
      listFilter = next;
      for (const button of filterSeg?.querySelectorAll("[data-executor-filter]") || []) {
        button.setAttribute("aria-checked", String(button === filterButton));
      }
      if (filterSeg) syncSegmented(filterSeg);
      // 筛选只换左清单：胶囊当场滑到位，清单淡出 → 重画 → 淡入。
      swapFade({ content: listScroll, swap: () => renderList() });
      return;
    }
    const groupToggle = target.closest("[data-executor-group-toggle]");
    if (groupToggle) {
      const key = groupToggle.getAttribute("data-executor-group-toggle") || "";
      if (key === "runtime" || key === "external" || key === "unloaded") {
        groupCollapsed[key] = !groupCollapsed[key];
        const group = groupToggle.closest(".executor-group");
        group?.querySelector(".flag-list-body")?.classList.toggle("is-collapsed", groupCollapsed[key]);
        groupToggle.setAttribute("aria-expanded", String(!groupCollapsed[key]));
      }
      return;
    }
    const defaultToggle = target.closest("[data-executor-default]");
    if (defaultToggle) {
      const id = defaultToggle.getAttribute("data-executor-default") || "";
      const checked = defaultToggle.getAttribute("aria-checked") === "true";
      setDefaultRuntime(checked ? (id === "pool" ? "host" : "pool") : id);
      return;
    }
    if (target.closest("#executor-doctor-run")) {
      void scanScope("all");
      return;
    }
    const unload = target.closest("[data-unload]");
    if (unload) {
      void removeExecutor(unload.getAttribute("data-unload") || "");
      return;
    }
    const edit = target.closest("[data-edit-custom]");
    if (edit) {
      const kind = kindOf(edit.getAttribute("data-edit-custom") || "");
      if (kind?.custom) openCustomEditor(kind.custom);
      return;
    }
    const remove = target.closest("[data-delete-custom]");
    if (remove) {
      void deleteCustomExecutor(remove.getAttribute("data-delete-custom") || "");
      return;
    }
    const probe = target.closest("[data-probe]");
    if (probe instanceof HTMLButtonElement) {
      void runProbe(probe);
      return;
    }
    const toggle = target.closest("[data-model-toggle]");
    if (toggle) {
      const kind = toggle.getAttribute("data-model-toggle") || "";
      if (openMenu?.kind === kind) {
        closeModelMenu();
        return;
      }
      openModelMenu(kind);
      return;
    }
    const permButton = target.closest("[data-perm] button");
    if (permButton) {
      const seg = permButton.closest("[data-perm]");
      if (!seg) return;
      for (const other of seg.querySelectorAll("button")) {
        other.setAttribute("aria-checked", String(other === permButton));
      }
      syncSegmented(seg);
      syncProfileDraft(seg.getAttribute("data-perm") || "");
      scheduleSave({ immediate: true });
    }
  });

  const isProfileField = (target) =>
    target instanceof HTMLInputElement &&
    (target.dataset.model !== undefined || target.dataset.bin !== undefined);

  root.addEventListener("input", (event) => {
    const target = event.target;
    if (!isProfileField(target)) return;
    // 手打模型名 = 供应商不再确定；从清单点选时会在 dispatch 之后补回 providerId。
    if (target.dataset.model === "pool" || target.dataset.model === "host") delete target.dataset.providerId;
    syncProfileDraft(target.dataset.model || target.dataset.bin || "");
    // 打字期间按「停手」提交；离开输入框 / 回车则立即落盘，避免改完就走被 450ms 吞掉。
    scheduleSave();
  });
  root.addEventListener("change", (event) => {
    if (!isProfileField(event.target)) return;
    syncProfileDraft(event.target.dataset.model || event.target.dataset.bin || "");
    scheduleSave({ immediate: true });
  });
  root.addEventListener("focusout", (event) => {
    if (!isProfileField(event.target)) return;
    syncProfileDraft(event.target.dataset.model || event.target.dataset.bin || "");
    scheduleSave({ immediate: true });
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && isProfileField(event.target)) {
      syncProfileDraft(event.target.dataset.model || event.target.dataset.bin || "");
      scheduleSave({ immediate: true });
    }
  });

  addCustomButton?.addEventListener("click", () => openCustomEditor(null));

  searchInput?.addEventListener("input", () => {
    listQuery = searchInput.value;
    renderList();
  });
  if (filterSeg) mountSegmented(filterSeg);

  try {
    const response = await request("/api/v1/agent/executor", { cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    paint(await response.json());
    // 进页自动扫一次「未加载」：Qoder 等扫到就能直接添加；异步、失败静默、不挡渲染。
    if (current?.locked !== true) void scanScope("unloaded", { silent: true });
  } catch (error) {
    if (error.message === "forbidden") return;
    setHint("读不到派活设置，稍后再试。");
    hint.classList.add("is-error");
    profiles.innerHTML = `<div class="set-hint executor-loading">读不到派活设置，稍后再试。</div>`;
  }
}

/* ---- 自动保存（2026-11-26 用户口径：保存按钮退役，改完就存） ----
   立即提交：默认派给谁、权限档、清单里点选、模型 / 命令路径回车或失焦；
   模型 / 命令路径打字走「停手 450ms」。自 2026-12-05 起只遍历已加载条目。
   载荷在安排保存时就冻结——定时器可能在离开设置页之后才响，那时卡片 DOM 已经没了。
   连续改动只发一轮：在飞时把最新载荷挂 pending，落地再补发。 */

const SAVE_DEBOUNCE_MS = 450;
let saveTimer = null;
let saving = false;
let pendingPayload = null;
let saveStatusTimer = null;

/** 标题右侧的状态字：成功只亮 1.6 秒，错误留在原地直到下一次保存。 */
function setSaveStatus(text, isError = false) {
  const status = document.getElementById("executor-save-status");
  if (!status) return;
  if (saveStatusTimer) {
    clearTimeout(saveStatusTimer);
    saveStatusTimer = null;
  }
  status.hidden = text === "";
  status.textContent = text;
  status.classList.toggle("is-error", isError);
  if (text && !isError) {
    saveStatusTimer = setTimeout(() => {
      status.hidden = true;
      saveStatusTimer = null;
    }, 1600);
  }
}

/** 把当前详情里的即时输入回写进内存基线：切走 / 切回时不至于拿旧值重画。 */
function syncProfileDraft(id) {
  if (!current?.profiles || !id) return;
  const input = document.querySelector(`[data-model="${cssEscape(id)}"]`);
  const seg = document.querySelector(`[data-perm="${cssEscape(id)}"]`);
  const bin = document.querySelector(`[data-bin="${cssEscape(id)}"]`);
  const next = { ...(current.profiles[id] || {}) };
  if (input instanceof HTMLInputElement) {
    next.model = input.value;
    if (id === "pool" || id === "host") next.providerId = input.dataset.providerId || "";
  }
  if (seg) {
    const checked = seg.querySelector('button[aria-checked="true"]');
    if (checked?.dataset.value) next.permission = checked.dataset.value;
  }
  if (bin instanceof HTMLInputElement) next.bin = bin.value;
  current.profiles[id] = next;
}

/** 当前界面 → PUT 载荷；字段口径见 executor-config.parseExecutorInput。 */
function executorPayload() {
  if (!current) return null;
  const select = document.getElementById("executor-kind");
  const employee = select?.dataset.value || current.employee || "";
  if (!employee) return null;
  const payload = { employee, profiles: {} };
  // 2026-12-09：右详情一次只画一个条目，没画出来的已加载项按 current 里的基线带回，
  // 避免「只改了当前项」却把别的模型 / 权限冲成空串。运行时两档始终都进载荷：
  // 左目录合并成一条，但 pool / host 的配置仍是两份，各自独立保存。
  const savedKinds = (Array.isArray(current.kinds) ? current.kinds : []).filter((kind) => {
    if (kind.origin === "deployment") return false;
    if (kind.origin === "runtime") return kind.id === "pool" || kind.id === "host";
    return kind.loaded === true;
  });
  for (const kind of savedKinds) {
    // 本机池也存 model（2026-11-16 批1）；2026-11-19 起留空 = 跟随默认模型，
    // 选中清单里的模型时再带供应商 id（只给服务端解析 baseUrl/keyEnv 用）。
    const saved = current.profiles?.[kind.id] || {};
    const input = document.querySelector(`[data-model="${cssEscape(kind.id)}"]`);
    const seg = document.querySelector(`[data-perm="${cssEscape(kind.id)}"]`);
    const profile = {
      model: input instanceof HTMLInputElement ? input.value : saved.model ?? "",
    };
    if (kind.id === "pool" || kind.id === "host") {
      profile.providerId =
        input instanceof HTMLInputElement ? input.dataset.providerId || "" : saved.providerId || "";
    }
    const checked = seg?.querySelector('button[aria-checked="true"]');
    if (checked?.dataset.value) {
      profile.permission = checked.dataset.value;
    } else if (saved.permission) {
      // 老配置的值不在当前档位里（如豆包 read / OpenCode edit）：界面不画它，
      // 保存时原样带回，避免「只改了模型」却把权限静默改成 env 缺省（2026-11-23）。
      profile.permission = saved.permission;
    }
    // 2026-12-05：Qoder 等需要显式命令路径的条目，输入框原样带回（空串 = 清掉覆盖）。
    if (kind.requiresBin) {
      const binInput = document.querySelector(`[data-bin="${cssEscape(kind.id)}"]`);
      profile.bin = binInput instanceof HTMLInputElement ? binInput.value : saved.bin ?? "";
    }
    payload.profiles[kind.id] = profile;
  }
  return payload;
}

function scheduleSave({ immediate = false } = {}) {
  if (!current || current.enabled === false || current.locked) return;
  const payload = executorPayload();
  if (!payload) return;
  pendingPayload = payload;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (immediate) {
    void flushSave();
    return;
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushSave();
  }, SAVE_DEBOUNCE_MS);
}

async function flushSave() {
  if (saving) return; // 在飞：pendingPayload 留给落地后的补发
  const payload = pendingPayload;
  if (!payload) return;
  pendingPayload = null;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  saving = true;
  setSaveStatus("保存中…");
  try {
    const response = await request("/api/v1/agent/executor", {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      setSaveStatus(body.message || `没存成：HTTP ${response.status}`, true);
      return;
    }
    // 服务端规范化后的视图：不重画卡片（会掀掉正在输入的焦点和打开的面板），
    // 只更新内存里的基准值；后续载荷照旧从 DOM 读。
    current = body;
    setSaveStatus("已保存");
    // 2026-12-05 双运行时：选中 host 而 WORKER_RUNTIME 原本不允许时，服务端会切到 both
    // 并在响应里给 runtimeChanged / restartRequired——前端只认响应，不自己推断。
    const changed = typeof body.runtimeChanged === "string" ? body.runtimeChanged : "";
    if (body.restartRequired === true || changed) {
      const target = changed === "both" ? "都开（进程外 + 进程内）" : changed || "都开";
      toast(`进程内运行时已切到${target}，重启服务后生效`);
    }
  } catch (error) {
    if (error.message !== "forbidden") setSaveStatus("没存成，稍后再试", true);
  } finally {
    saving = false;
    if (pendingPayload) void flushSave();
  }
}

/* ---- 模型清单下拉（面板挂 body，fixed 定位绕开 .card 的 overflow 裁切） ---- */

/** 本机池的清单来自已连接供应商目录（`GET /agent/model`），不 spawn CLI。 */
async function ensurePoolCatalog() {
  if (poolCatalog || poolCatalogPending) return;
  poolCatalogPending = true;
  try {
    const response = await request("/api/v1/agent/model", { cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    const body = await response.json().catch(() => ({}));
    const providers = Array.isArray(body.providers) ? body.providers : [];
    const entries = [];
    for (const provider of providers) {
      if (!provider || !Array.isArray(provider.models)) continue;
      for (const raw of provider.models) {
        const modelId = typeof raw === "string" ? raw : raw?.id;
        if (typeof modelId !== "string" || !modelId) continue;
        entries.push({
          providerId: String(provider.id || ""),
          providerName: String(provider.name || provider.id || ""),
          modelId,
          hasKey: provider.hasKey !== false,
        });
      }
    }
    poolCatalog = {
      entries,
      current: body.current || null,
      message: entries.length ? "" : "还没有已连接的模型：先到设置 → 模型里配供应商",
    };
  } catch (error) {
    poolCatalog = {
      entries: [],
      current: null,
      message:
        error.message === "forbidden"
          ? "没有权限读取模型清单"
          : "取清单失败，稍后再试",
    };
  } finally {
    poolCatalogPending = false;
    // pool / host 共用同一份已连接供应商目录（2026-12-05：host 与池同一套模型分工）。
    if (openMenu?.kind === "pool" || openMenu?.kind === "host") renderModelMenu(openMenu.kind);
  }
}

/** 把挂 body 的 fixed 面板贴到锚点正下方（放不下且上方够放就朝上开）。
 *  2026-11-21 从 openModelMenu 抽出来：默认派给谁的自绘面板共用同一条路。 */
function placeMenu(menu, rect, preferredWidth) {
  const width = Math.min(Math.max(rect.width, preferredWidth), window.innerWidth - 16);
  menu.style.width = `${Math.round(width)}px`;
  menu.style.left = `${Math.max(8, Math.min(Math.round(rect.left), window.innerWidth - width - 8))}px`;
  // 下方放不下（面板 300 高 + 间距）且上方够放就朝上开；否则朝下，让视口自己裁
  const openUp = window.innerHeight - rect.bottom < 316 && rect.top > 316;
  menu.style.top = `${Math.round(openUp ? rect.top - 6 : rect.bottom + 6)}px`;
  menu.style.transform = openUp ? "translateY(-100%)" : "";
}

function openModelMenu(kind) {
  closeModelMenu();
  const box = document.querySelector(`[data-model-box="${cssEscape(kind)}"]`);
  const menu = document.querySelector(`[data-model-menu="${cssEscape(kind)}"]`);
  if (!box || !menu) return;
  const trigger = box.querySelector("[data-model-toggle]");
  menu.hidden = false;
  document.body.append(menu);
  placeMenu(menu, box.getBoundingClientRect(), 340);
  // 2026-11-21（箭头统一批）：开合状态落在触发钮的 aria-expanded 上，箭头跟着翻
  trigger?.setAttribute("aria-expanded", "true");
  openMenu = { menu, kind, trigger, box };
  // pool / host 的清单来自 GET /agent/model（本地目录，不碰上游）；CLI 清单只在显式
  // 「检测」时才 probe（2026-12-12：展开不再自动探测）。
  if (kind === "pool" || kind === "host") void ensurePoolCatalog();
  renderModelMenu(kind);
}

function closeModelMenu() {
  if (!openMenu) return;
  openMenu.menu.hidden = true;
  openMenu.trigger?.setAttribute("aria-expanded", "false");
  openMenu = null;
}

function renderModelMenu(kind) {
  const menu = document.querySelector(`[data-model-menu="${cssEscape(kind)}"]`);
  if (!menu || menu.hidden) return;
  const input = document.querySelector(`[data-model="${cssEscape(kind)}"]`);
  if (kind === "pool" || kind === "host") renderPoolModelMenu(menu, input);
  else renderCliModelMenu(menu, kind, input);
}

/**
 * 清单面板只列「检测到的全部模型」，不拿输入框的值当筛选词（2026-11-26 用户口径：
 * 能填模型名就够，变搜索没用）。输入框始终只是「当前值」，所以填了模型也照样翻全表。
 *
 * 行按 MENU_CHUNK 分批追加、滚到底再续：OpenCode 这类清单可能上千条，
 * 一次性塞 DOM 会把打开动作拖慢。清单本身由服务端 24h 缓存兜着（空 model 只读文件）。
 */
const MENU_CHUNK = 80;

function renderCliModelMenu(menu, kind, input) {
  const kindInfo = (current?.kinds || []).find((item) => item.id === kind) || null;
  // ACP / Amp 的清单来自 CLI 自己的配置，自定义的候选来自定义；都不 probe。
  const local = kindInfo ? localModelEntry(kindInfo, current?.profiles?.[kind] || {}) : null;
  const entry = local || modelLists.get(kind);
  if (!entry) {
    const hint = String(kindInfo?.modelHint || "").trim();
    paintMenuNote(
      menu,
      hint
        ? `点「检测」读取模型清单；${hint}`
        : "点「检测」读取模型清单（清单命令不耗模型额度）",
    );
    return;
  }
  const currentValue = (input?.value ?? "").trim();
  const specs = entry.models
    .map((raw) => (typeof raw === "string" ? raw : String(raw?.id || "")))
    .filter(Boolean)
    .map((model) => ({
      label: model,
      checked: model === currentValue,
      pick: () => {
        if (input) {
          input.value = model;
          // 先走一遍 input 监听（清 providerId 等），点选是离散动作，直接落盘不等停手。
          input.dispatchEvent(new Event("input", { bubbles: true }));
          scheduleSave({ immediate: true });
        }
      },
    }));
  paintMenuRows(
    menu,
    entry.message || `共 ${specs.length} 个模型`,
    specs,
  );
}

/**
 * 本机池的模型清单（2026-11-19 模型分工）：
 * 第一行「跟随默认模型」= 留空；其余行来自已连接供应商，点选后把 providerId 记到 input 上。
 */
function renderPoolModelMenu(menu, input) {
  if (!poolCatalog) {
    paintMenuNote(menu, "取清单中…");
    return;
  }
  const currentValue = (input?.value ?? "").trim();
  const pickedProvider = input?.dataset.providerId || "";
  const specs = [
    {
      label: "跟随默认模型",
      meta: poolCatalog.current?.modelId || "设置 → 模型",
      checked: currentValue === "",
      pick: () => {
        if (input) {
          input.value = "";
          delete input.dataset.providerId;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          scheduleSave({ immediate: true });
        }
      },
    },
  ];
  for (const entry of poolCatalog.entries) {
    specs.push({
      label: entry.modelId,
      meta: entry.hasKey ? entry.providerName : `${entry.providerName} · 无 key`,
      checked:
        entry.modelId === currentValue &&
        (!pickedProvider || entry.providerId === pickedProvider),
      pick: () => {
        if (input) {
          input.value = entry.modelId;
          // dispatch 的 input 监听会清掉 providerId（手打语义）；点选之后再补回来。
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dataset.providerId = entry.providerId;
          syncProfileDraft(input.dataset.model || "");
          scheduleSave({ immediate: true });
        }
      },
    });
  }
  paintMenuRows(
    menu,
    poolCatalog.entries.length
      ? `共 ${poolCatalog.entries.length} 个已连接模型`
      : poolCatalog.message || "还没有已连接的模型",
    specs,
  );
}

/** 只有一行说明（清单没到 / 空）：面板不挂滚动续接。 */
function paintMenuNote(menu, text) {
  menu.onscroll = null;
  menu.replaceChildren();
  menu.append(menuNote(text));
}

/** 说明行 + 分批追加的模型行；滚到接近底部再补下一批。 */
function paintMenuRows(menu, noteText, specs) {
  menu.onscroll = null;
  menu.replaceChildren();
  menu.append(menuNote(noteText));
  menu.scrollTop = 0;
  let shown = 0;
  const appendChunk = () => {
    const end = Math.min(specs.length, shown + MENU_CHUNK);
    const fragment = document.createDocumentFragment();
    for (let index = shown; index < end; index += 1) {
      fragment.append(modelRow(specs[index]));
    }
    menu.append(fragment);
    shown = end;
  };
  appendChunk();
  if (shown >= specs.length) return;
  menu.onscroll = () => {
    if (menu.scrollTop + menu.clientHeight < menu.scrollHeight - 160) return;
    appendChunk();
  };
}

/** 一行的 DOM：名字（左，可点）+ 可选右侧注脚。 */
function modelRow(spec) {
  const row = document.createElement("div");
  row.className = "model-row";
  const item = document.createElement("button");
  item.type = "button";
  item.className = "model-item";
  item.setAttribute("role", "option");
  item.setAttribute("aria-checked", String(spec.checked === true));
  const name = document.createElement("span");
  name.className = "model-name";
  name.textContent = spec.label;
  item.append(name);
  if (spec.meta) {
    const meta = document.createElement("span");
    meta.className = "model-meta";
    meta.textContent = spec.meta;
    item.append(meta);
  }
  item.addEventListener("click", () => {
    spec.pick();
    closeModelMenu();
  });
  row.append(item);
  return row;
}

function menuNote(text) {
  const div = document.createElement("div");
  div.className = "executor-model-note";
  div.textContent = text;
  return div;
}

// 关闭手势：点外面 / Escape / 页面滚动（fixed 定位会跟滚动脱节，直接关）。
// 挂模块顶层一次，wireExecutorSettings 每次进页都跑也不叠加。
document.addEventListener("pointerdown", (event) => {
  if (!openMenu) return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  if (openMenu.menu.contains(target)) return;
  // 触发区（模型输入框整块 / 默认派给谁的按钮）里按下不算外点：输入框是面板的锚点，
  // 在里面改值不该把面板关掉；触发钮自己再点一下走各自 click 的开合
  if (openMenu.box?.contains(target)) return;
  if (openMenu.trigger?.contains(target)) return;
  closeModelMenu();
});
document.addEventListener(
  "keydown",
  (event) => {
    if (!openMenu || event.key !== "Escape") return;
    // 面板开着时 Escape 只关面板：捕获阶段截下，不让全局手势抢走（2026-11-16 实测会连设置页一起退回）
    event.stopImmediatePropagation();
    event.preventDefault();
    closeModelMenu();
  },
  true,
);
window.addEventListener(
  "scroll",
  (event) => {
    if (!openMenu) return;
    // 面板自己的列表滚动不算页面滚动
    if (event.target instanceof Node && openMenu.menu.contains(event.target)) return;
    closeModelMenu();
  },
  true,
);

/** 运行时两档的短名 / 全名；左目录合并成「派活工人」，右详情再用它分档。 */
function runtimeTierLabel(id) {
  return id === "host" ? "进程内" : "进程外";
}

function runtimeFullLabel(id) {
  return id === "host" ? "进程内运行时" : "进程外运行时";
}

/** 默认派给谁下拉 / 按钮里的显示名：运行时两档带档位，其它走 CLI 自己的名字。 */
function executorDisplayName(kind) {
  if (!kind) return "";
  if (kind.id === "pool" || kind.id === "host") {
    return `派活工人 · ${runtimeTierLabel(kind.id)}`;
  }
  return kind.label || kind.id;
}

/** ACP 档：看 modelHint 的固定前缀，别拿 note 里是否有「ACP」猜（「不是 ACP」也会命中）。 */
function isAcpKind(kind) {
  return typeof kind?.modelHint === "string" && kind.modelHint.startsWith("ACP");
}

/** 权限档：优先服务端给的 permissionOptions，没有就回落旧 permissions 三段。 */
function permissionOptionsOf(kind) {
  return Array.isArray(kind?.permissionOptions) && kind.permissionOptions.length > 0
    ? kind.permissionOptions
    : Array.isArray(kind?.permissions)
      ? kind.permissions.map((value) => ({ value, label: PERMISSION_LABEL[value] || value }))
      : null;
}

/** 详情 hero 的大图标；本页只展示，不改头像。 */
function executorHeroAvatarMarkup(id) {
  return `<span class="executor-hero-ava-wrap">
    <span class="executor-hero-ava" data-executor-ava="${attr(id)}" aria-hidden="true"></span>
  </span>`;
}

/** 模型输入 + 自画箭头 + 挂 body 的清单（运行时 / 外部 CLI 共用）。 */
function executorModelBoxMarkup(kind, profile, poolRuntime) {
  const placeholder = poolRuntime
    ? "留空跟随默认模型"
    : kind.modelHint || "留空跟随 CLI 配置";
  const tip = poolRuntime
    ? "从已连接的供应商里选干活模型；第一行「跟随默认模型」= 跟设置 → 模型的默认。清单永远列全部"
    : "拉取该 CLI 的完整模型清单（清单命令不耗模型额度）；清单永远列全部";
  return `<div class="executor-model-box" data-model-box="${attr(kind.id)}">
    <input class="set-input executor-model" data-model="${attr(kind.id)}"
           value="${attr(profile.model ?? "")}" placeholder="${attr(placeholder)}"
           aria-label="${attr(kind.label)} 的模型" autocomplete="off" spellcheck="false" />
    <button class="executor-model-toggle" type="button" data-model-toggle="${attr(kind.id)}"
            aria-label="展开${attr(kind.label)}的模型清单" data-tip="${attr(tip)}">${ARROW_SVG}</button>
    <div class="executor-model-menu" data-model-menu="${attr(kind.id)}" hidden></div>
  </div>`;
}

function executorPermissionSegMarkup(kind, profile) {
  const options = permissionOptionsOf(kind);
  if (!options) return "";
  return `<div class="segmented slide" role="radiogroup" data-perm="${attr(kind.id)}"
               aria-label="${attr(kind.label)} 权限">
    ${options
      .map(
        (option) =>
          `<button type="button" data-value="${attr(option.value)}"${
            option.hint ? ` data-tip="${attr(`${option.label}：${option.hint}`)}"` : ""
          } aria-checked="${profile.permission === option.value}">${esc(option.label)}</button>`,
      )
      .join("")}
  </div>`;
}

function executorFixedPermissionText(kind, isCustom) {
  if (isCustom) return "不追加参数";
  if (isAcpKind(kind)) return "ACP 逐次审批";
  if (kind.permissions === null) return "跟随 CLI 设置";
  return "固定全权";
}

const EXECUTOR_MODE_LABELS = { acp: "ACP", stream: "实时输出 CLI", oneshot: "仅结果 CLI" };

/** 外部 CLI / 自定义的接入方式文案：ACP / 实时输出 CLI / 仅结果 CLI。 */
function modeLabelOf(mode) {
  return EXECUTOR_MODE_LABELS[mode] || "";
}

/** 接入只读行：仅外部 CLI / 自定义 kinds 带 mode（后端按真实协议算）。 */
function executorModeRowMarkup(kind) {
  const label = modeLabelOf(kind?.mode);
  if (!label) return "";
  return `<div class="executor-form-row">
    <div class="executor-form-label">接入</div>
    <div class="executor-form-ctrl"><span class="executor-form-note">${esc(label)}</span></div>
  </div>`;
}

/** 运行时两档中的一档：右详情只画当前选中的这一档。 */
function runtimePaneMarkup({ tier, kind, profile, employee, enabled }) {
  const safeKind =
    kind ||
    {
      id: tier,
      label: runtimeFullLabel(tier),
      note: "",
      modelHint: "",
      selectable: tier === "pool",
    };
  const isHost = tier === "host";
  const isDefault = employee === tier;
  const unavailable = isHost && safeKind.selectable !== true;
  const envKey = isHost ? "WORKER_HOST_SIZE" : "WORKER_POOL_SIZE";
  const permissionText = isHost ? "本机策略管" : "进程外白名单管";

  return `<section class="executor-runtime-pane executor-card" data-runtime-pane="${tier}"
                   data-executor-card="${attr(safeKind.id)}">
    <div class="executor-hero">
      ${executorHeroAvatarMarkup(tier)}
      <div class="executor-hero-text">
        <div class="executor-crumb"><span class="executor-crumb-dot"></span>派活 / 运行时</div>
        <div class="executor-hero-line">
          <h1>${runtimeFullLabel(tier)}</h1>
          ${isDefault ? '<span class="flag-tag accent">当前默认</span>' : ""}
          ${unavailable ? '<span class="flag-tag warn">进程内未启用</span>' : ""}
        </div>
      </div>
    </div>

    <div class="executor-form">
      <div class="executor-form-row">
        <div class="executor-form-label">默认派给谁</div>
        <div class="executor-form-ctrl">
          <button class="switch" type="button" role="switch" data-executor-default="${tier}"
                  aria-checked="${isDefault}" aria-label="默认派给派活工人（${runtimeTierLabel(tier)}）"${
                    enabled ? "" : " disabled"
                  }><span class="switch-thumb" aria-hidden="true"></span></button>
        </div>
      </div>
      <div class="divider"></div>

      <div class="executor-form-row">
        <div class="executor-form-label">模型 <span class="executor-form-q" data-tip="留空 = 跟随设置 → 模型的默认；进程外 / 进程内各存一份，互不影响。">?</span></div>
        <div class="executor-form-ctrl">${executorModelBoxMarkup(safeKind, profile, true)}</div>
      </div>
      <div class="divider"></div>

      <div class="executor-form-row">
        <div class="executor-form-label">权限</div>
        <div class="executor-form-ctrl">
          <span class="executor-form-note">${permissionText}</span>
          ${isHost ? "" : '<span class="flag-tag core">read / write / edit / bash / escalate</span>'}
        </div>
      </div>
      <div class="divider"></div>

      <div class="executor-form-row">
        <div class="executor-form-label">并发上限</div>
        <div class="executor-form-ctrl">
          <span class="executor-mono">${envKey}</span>
          <span class="flag-tag">由 .env 控制</span>
        </div>
      </div>
    </div>

  </section>`;
}

function runtimeDetailMarkup({ tier, kind, profile, employee, enabled }) {
  return `<div class="executor-runtime-detail">
    ${runtimePaneMarkup({ tier, kind, profile, employee, enabled })}
  </div>`;
}

/** 外部 CLI / 自定义 CLI 的右详情。 */
function cliDetailMarkup(kind, profile, isCurrent) {
  const isCustom = kind.origin === "custom";
  const options = permissionOptionsOf(kind);
  const permissionSeg = executorPermissionSegMarkup(kind, profile);
  const fixedPermission = executorFixedPermissionText(kind, isCustom);
  const actions = isCustom
    ? `<button class="ghost executor-card-action" type="button" data-edit-custom="${attr(kind.id)}"
               data-tip="改命令 / 参数 / 权限参数；id 不变，已建的单不受影响">编辑</button>
       <button class="ghost executor-card-action" type="button" data-delete-custom="${attr(kind.id)}"
               data-tip="删除定义并从已加载里移除；保存的模型 / 权限一起清掉，老任务照旧跑完">删除</button>`
    : kind.removable === true
      ? `<button class="ghost executor-card-action" type="button" data-unload="${attr(kind.id)}"
                 data-tip="从已加载里移除；模型 / 权限 / 命令路径保留，之后能再加回来。只影响新单">移除</button>`
      : "";
  const badges = `${isCurrent ? '<span class="flag-tag accent">当前默认</span>' : ""}${
    isCustom ? '<span class="flag-tag core">自定义</span>' : ""
  }`;
  const probeStatus =
    !isCustom && kind.id !== "pool" && kind.id !== "host"
      ? `<div class="set-hint executor-probe-status" data-probe-status="${attr(kind.id)}" hidden></div>`
      : "";
  const modeRow = executorModeRowMarkup(kind);

  return `<section class="executor-cli-detail executor-card" data-executor-card="${attr(kind.id)}">
    <div class="executor-hero">
      ${executorHeroAvatarMarkup(kind.id)}
      <div class="executor-hero-text">
        <div class="executor-crumb"><span class="executor-crumb-dot"></span>派活 / ${
          isCustom ? "自定义 CLI" : "外部 CLI"
        }</div>
        <div class="executor-hero-line">
          <h1>${esc(kind.label)}</h1>
          ${badges}
        </div>
      </div>
      ${actions ? `<div class="executor-hero-actions">${actions}</div>` : ""}
    </div>

    <div class="executor-form">
      <div class="executor-form-row">
        <div class="executor-form-label">模型 <span class="executor-form-q" data-tip="${
          isCustom
            ? "手填模型名；自定义 CLI 的模型候选来自定义本身。"
            : "留空 = 跟随该 CLI 自己的配置；点箭头拉完整清单，点「检测」真调一次验证。"
        }">?</span></div>
        <div class="executor-form-ctrl">
          ${executorModelBoxMarkup(kind, profile, false)}
          ${
            isCustom
              ? ""
              : `<button class="ghost executor-probe executor-probe-btn" type="button" data-probe="${attr(kind.id)}"
                   data-tip="填了模型就真调一次该 CLI 验证可用性（很小的请求，可能耗一点额度）；留空只拉清单">检测</button>`
          }
        </div>
      </div>
      ${probeStatus}
      <div class="divider"></div>
      ${modeRow ? `${modeRow}<div class="divider"></div>` : ""}

      <div class="executor-form-row">
        <div class="executor-form-label">权限</div>
        <div class="executor-form-ctrl">${
          options ? permissionSeg : `<span class="executor-form-note">${esc(fixedPermission)}</span>`
        }</div>
      </div>
      ${
        kind.requiresBin
          ? `<div class="divider"></div>
             <div class="executor-form-row">
               <div class="executor-form-label">命令路径</div>
               <div class="executor-form-ctrl">
                 <input class="set-input executor-bin" data-bin="${attr(kind.id)}"
                        value="${attr(profile.bin ?? "")}" placeholder="留空跟随 PATH / 环境变量"
                        autocomplete="off" spellcheck="false" />
               </div>
             </div>`
          : ""
      }
    </div>
  </section>`;
}

/** 未加载项详情：路径、添加、删除定义。 */
function unloadedDetailMarkup(kind, profile, disabled) {
  const isCustom = kind.origin === "custom";
  const scan = scanMetaOf(kind.id);
  const pathValue =
    scan.state === "ok" && scan.entry?.path ? String(scan.entry.path) : profile?.bin || "";
  const warn =
    kind.requiresBin && scan.state === "missing"
      ? `<div class="executor-agent-warn" data-scan-warn="${attr(kind.id)}">没找到命令；直接添加的话派活会失败，可以先填命令路径。</div>`
      : kind.requiresBin
        ? `<div class="executor-agent-warn" data-scan-warn="${attr(kind.id)}" hidden>没找到命令；直接添加的话派活会失败，可以先填命令路径。</div>`
        : "";
  const binRow = kind.requiresBin
    ? `<div class="executor-form-row">
         <div class="executor-form-label">命令路径</div>
         <div class="executor-form-ctrl">
           <input class="set-input executor-bin executor-bin-add" data-bin-add="${attr(kind.id)}"
                  value="${attr(pathValue)}" placeholder="留空跟随 PATH / 环境变量"
                  autocomplete="off" spellcheck="false"${disabled ? " disabled" : ""} />
         </div>
       </div>`
    : "";
  const modeRow = executorModeRowMarkup(kind);
  const actions = `${
    isCustom
      ? `<button class="ghost executor-card-action" type="button" data-delete-custom="${attr(kind.id)}"${
          disabled ? " disabled" : ""
        } data-tip="删除定义并从已加载里移除；保存的模型 / 权限一起清掉">删除定义</button>`
      : ""
  }<button class="ghost executor-card-action" type="button" data-load-executor="${attr(kind.id)}"${
    disabled ? " disabled" : ""
  } data-tip="${
    kind.requiresBin
      ? "把路径写进配置并加载；模型 / 权限可在详情里再改"
      : "加入已加载；模型 / 权限沿用保留的配置"
  }">添加</button>`;
  return `<section class="executor-card executor-unloaded-detail" data-agent-id="${attr(kind.id)}" data-executor-card="${attr(kind.id)}">
    <div class="executor-hero">
      <span class="executor-hero-ava-wrap">
        <span class="executor-hero-ava executor-hero-ava-muted" data-executor-hero-icon="${attr(kind.id)}" aria-hidden="true"></span>
      </span>
      <div class="executor-hero-text">
        <div class="executor-crumb"><span class="executor-crumb-dot"></span>派活 / 未加载</div>
        <div class="executor-hero-line">
          <h1>${esc(kind.label)}</h1>
          <span class="flag-tag core">${isCustom ? "自定义" : "内置"}</span>
          <span class="executor-scan-badge ${scan.cls}" data-scan-for="${attr(kind.id)}"${
            scan.title ? ` title="${attr(scan.title)}"` : ""
          }>${esc(scanBadgeText(scan))}</span>
        </div>
      </div>
      <div class="executor-hero-actions">${actions}</div>
    </div>
    ${warn}

    <div class="executor-form">${modeRow}${modeRow && binRow ? '<div class="divider"></div>' : ""}${binRow}</div>
  </section>`;
}

/** 本机 CLI 体检详情：扫描按钮 + 结果列表（结果渲染仍走 renderDoctor）。 */
function doctorDetailMarkup() {
  return `<section class="executor-card executor-doctor-detail">
    <div class="executor-hero">
      <span class="executor-hero-ava-wrap">
        <span class="executor-hero-ava executor-hero-ava-muted"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l3 8 4-16 3 8h4"/></svg></span>
      </span>
      <div class="executor-hero-text">
        <div class="executor-crumb"><span class="executor-crumb-dot"></span>派活 / 体检</div>
        <div class="executor-hero-line"><h1>本机 CLI 体检</h1></div>
      </div>
    </div>
    <div class="executor-doctor-actions">
      <button class="ghost executor-doctor-run" id="executor-doctor-run" type="button"
              data-tip="扫一遍本机所有内置 CLI（含未加载的 Qoder）与自定义执行器，逐个跑 --version；不调模型、不耗额度、不写配置">扫描本机</button>
      <span class="set-hint" id="executor-doctor-hint" hidden></span>
    </div>
    <div class="executor-doctor-list" id="executor-doctor-list"></div>
  </section>`;
}

function lockedDetailMarkup(data) {
  return `<div class="card executor-locked">
    <div class="row">
      <div class="row-main">
        <div class="row-label">当前默认</div>
        <div class="row-hint">${esc(data.lockedReason || "由 .env 指定")}</div>
      </div>
    </div>
  </div>`;
}

/** 未加载行的扫描摘要：ok / missing / error / 未扫描（只读模块级 scanResults）。 */
function scanMetaOf(id) {
  const entry = scanResults.get(id) || null;
  if (!entry) return { state: "none", text: "未扫描", cls: "", title: "", entry: null };
  if (entry.status === "ok") {
    const parts = ["已检测到"];
    if (entry.version) parts.push(String(entry.version));
    if (entry.path) parts.push(String(entry.path));
    const text = parts.join(" · ");
    return { state: "ok", text, cls: "is-ok", title: text, entry };
  }
  if (entry.status === "missing") {
    return {
      state: "missing",
      text: "未检测到",
      cls: "is-bad",
      title: entry.detail ? String(entry.detail) : "未检测到",
      entry,
    };
  }
  return {
    state: "error",
    text: "检测失败",
    cls: "is-warn",
    title: entry.detail ? String(entry.detail) : "检测失败",
    entry,
  };
}

/** 左目录 / 未加载详情里的扫描徽标：只放状态和版本，完整路径留给 title 和路径输入。 */
function scanBadgeText(meta) {
  if (!meta) return "未扫描";
  if (meta.state === "ok") {
    const version = meta.entry?.version ? String(meta.entry.version) : "";
    return version ? `已检测到 · ${version}` : "已检测到";
  }
  return meta.text;
}

/* ── 自定义 CLI 表单（2026-12-05）──────────────────────────
 * 视觉复用 .field / .modal-* / .segmented；字段与校验口径对齐
 * custom-executor.parseCustomExecutorInput。客户端只拦必填与 {prompt}/{model}
 * 这类会立刻失败的错，其余服务端 400 文案原样显示。 */

function customFormHtml(def) {
  const d = def || {};
  const isNew = !def;
  const args = Array.isArray(d.args) ? d.args : [];
  const modelArgs = Array.isArray(d.modelArgs) ? d.modelArgs : [];
  const permissions =
    d.permissions && typeof d.permissions === "object" ? d.permissions : {};
  const output = d.output && d.output.format === "json" ? d.output : { format: "text" };
  const models = Array.isArray(d.models) ? d.models : [];
  const doctorArgs = Array.isArray(d.doctorArgs) ? d.doctorArgs : [];
  const promptMode = d.promptMode === "stdin" ? "stdin" : "arg";
  const stdoutFile = d.stdout === "file";
  const timeout = d.timeoutS !== undefined && d.timeoutS !== null ? String(d.timeoutS) : "";
  const permLines = (tier) =>
    Array.isArray(permissions[tier]) ? permissions[tier].join("\n") : "";
  const json = output.format === "json";

  return `<div class="executor-form">
    <div class="executor-form-grid">
      <div class="field">
        <span>名称</span>
        <input class="modal-input" id="ex-label" type="text" maxlength="40" spellcheck="false"
               autocomplete="off" value="${attr(d.label || "")}" placeholder="例如：My CLI" />
      </div>
      <div class="field">
        <span>命令</span>
        <input class="modal-input is-mono" id="ex-command" type="text" spellcheck="false"
               autocomplete="off" value="${attr(d.command || "")}" placeholder="mycli 或绝对路径" />
      </div>
    </div>

    <div class="field">
      <span>参数模板（一行一个；{prompt} 表示把提示词拼进参数）</span>
      <textarea class="modal-input executor-textarea" id="ex-args" rows="4" spellcheck="false"
                placeholder="-p&#10;{prompt}&#10;--output-format&#10;json">${esc(args.join("\n"))}</textarea>
    </div>

    <div class="field">
      <span>提示词方式</span>
      <div class="segmented slide" id="ex-prompt-mode" role="radiogroup" aria-label="提示词方式">
        <button type="button" role="radio" data-prompt-mode="arg" aria-checked="${promptMode === "arg"}">拼进参数</button>
        <button type="button" role="radio" data-prompt-mode="stdin" aria-checked="${promptMode === "stdin"}">写进 stdin</button>
      </div>
    </div>

    <div class="field">
      <span>模型参数模板（一行一个；填了就要有一行含 {model}）</span>
      <textarea class="modal-input executor-textarea" id="ex-model-args" rows="2" spellcheck="false"
                placeholder="--model&#10;{model}">${esc(modelArgs.join("\n"))}</textarea>
    </div>

    <div class="field">
      <span>权限档追加参数（每行一个；留空 = 该档不追加）</span>
      <div class="executor-form-grid-3">
        <div class="field">
          <span>只读</span>
          <textarea class="modal-input executor-textarea executor-textarea-sm" rows="2"
                    data-perm-lines="read" spellcheck="false"
                    placeholder="--read-only">${esc(permLines("read"))}</textarea>
        </div>
        <div class="field">
          <span>可改</span>
          <textarea class="modal-input executor-textarea executor-textarea-sm" rows="2"
                    data-perm-lines="edit" spellcheck="false"
                    placeholder="--sandbox">${esc(permLines("edit"))}</textarea>
        </div>
        <div class="field">
          <span>全权</span>
          <textarea class="modal-input executor-textarea executor-textarea-sm" rows="2"
                    data-perm-lines="full" spellcheck="false"
                    placeholder="--dangerously-skip-permissions">${esc(permLines("full"))}</textarea>
        </div>
      </div>
    </div>

    <div class="field">
      <span>输出格式</span>
      <div class="segmented slide" id="ex-output" role="radiogroup" aria-label="输出格式">
        <button type="button" role="radio" data-output-format="text" aria-checked="${!json}">文本</button>
        <button type="button" role="radio" data-output-format="json" aria-checked="${json}">JSON</button>
      </div>
      <input class="modal-input is-mono" id="ex-output-field" type="text" maxlength="100"
             spellcheck="false" autocomplete="off" value="${attr(json ? output.field || "" : "")}"
             placeholder="JSON 字段，例如 result"${json ? "" : " hidden"} />
    </div>

    <div class="executor-form-grid">
      <div class="field">
        <span>模型候选（一行一个，可留空）</span>
        <textarea class="modal-input executor-textarea executor-textarea-sm" id="ex-models" rows="3"
                  spellcheck="false" placeholder="my-model&#10;my-fast-model">${esc(models.join("\n"))}</textarea>
      </div>
      <div class="field">
        <span>体检参数（一行一个，默认 --version）</span>
        <textarea class="modal-input executor-textarea executor-textarea-sm" id="ex-doctor-args" rows="3"
                  spellcheck="false" placeholder="--version">${esc(doctorArgs.join("\n"))}</textarea>
      </div>
    </div>

    <div class="executor-form-grid">
      <div class="field">
        <span>超时（秒，30–7200；留空用服务端默认）</span>
        <input class="modal-input" id="ex-timeout" type="number" min="30" max="7200" step="1"
               value="${attr(timeout)}" placeholder="1800" />
      </div>
      <div class="field">
        <span>输出方式</span>
        <label class="executor-form-check">
          <input type="checkbox" id="ex-stdout"${stdoutFile ? " checked" : ""} />
          <span>stdout 走文件（Windows 管道异常时勾选）</span>
        </label>
      </div>
    </div>

    <p class="modal-hint" id="ex-test-result" hidden></p>
    <p class="modal-hint is-error" id="ex-form-msg" hidden></p>
    <div class="modal-actions">
      ${
        isNew
          ? `<label class="executor-form-default">
               <input type="checkbox" id="ex-default" checked />
               <span>添加后设为默认</span>
             </label>`
          : ""
      }
      <button class="ghost" type="button" id="ex-cancel">取消</button>
      <button class="ghost" type="button" id="ex-test">测试命令</button>
      <button class="modal-primary" type="button" id="ex-save">保存</button>
    </div>
  </div>`;
}

function segmentValue(root, key) {
  const active = root?.querySelector(`button[data-${key}][aria-checked="true"]`);
  return active?.getAttribute(`data-${key}`) || "";
}

function setSegment(root, key, value) {
  if (!root || !value) return;
  for (const button of root.querySelectorAll("button")) {
    button.setAttribute(
      "aria-checked",
      String(button.getAttribute(`data-${key}`) === value),
    );
  }
  syncSegmented(root);
}

function showFormError(body, message) {
  const line = body.querySelector("#ex-form-msg");
  if (!line) return;
  line.hidden = !message;
  line.textContent = message || "";
}

/** 表单 → 服务端定义（只做会立刻失败的客户端校验；其余交给服务端 400）。 */
function readCustomForm(form) {
  const value = (selector) => {
    const field = form.querySelector(selector);
    return field && "value" in field ? String(field.value) : "";
  };
  const lines = (selector) =>
    value(selector)
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);

  const label = value("#ex-label").trim();
  if (!label) throw new Error("名称不能为空");
  const command = value("#ex-command").trim();
  if (!command) throw new Error("命令不能为空");

  const args = lines("#ex-args");
  const promptMode = segmentValue(form.querySelector("#ex-prompt-mode"), "prompt-mode") || "arg";
  const promptHits = args.filter((arg) => arg.includes("{prompt}")).length;
  if (promptMode === "arg" && promptHits !== 1) {
    throw new Error("「拼进参数」方式下，参数模板要恰好有一行包含 {prompt}");
  }
  if (promptMode === "stdin" && promptHits > 0) {
    throw new Error("「写进 stdin」方式下，参数里不能出现 {prompt}");
  }

  const modelArgs = lines("#ex-model-args");
  if (modelArgs.length > 0 && !modelArgs.some((arg) => arg.includes("{model}"))) {
    throw new Error("模型参数里要有一行包含 {model}");
  }

  const permissions = {};
  for (const tier of ["read", "edit", "full"]) {
    const tierLines = lines(`[data-perm-lines="${tier}"]`);
    if (tierLines.length > 0) permissions[tier] = tierLines;
  }

  const format =
    segmentValue(form.querySelector("#ex-output"), "output-format") === "json"
      ? "json"
      : "text";
  const outputField = value("#ex-output-field").trim();
  if (format === "json" && !outputField) {
    throw new Error("输出格式选了 JSON，字段名不能为空");
  }

  const models = lines("#ex-models");
  const doctorArgs = lines("#ex-doctor-args");

  const timeoutRaw = value("#ex-timeout").trim();
  let timeoutS;
  if (timeoutRaw) {
    const timeout = Number(timeoutRaw);
    if (!Number.isInteger(timeout) || timeout < 30 || timeout > 7200) {
      throw new Error("超时要在 30–7200 秒之间");
    }
    timeoutS = timeout;
  }

  const stdout = form.querySelector("#ex-stdout")?.checked === true ? "file" : "";

  return {
    label,
    command,
    args,
    promptMode,
    output: format === "json" ? { format: "json", field: outputField } : { format: "text" },
    ...(modelArgs.length > 0 ? { modelArgs } : {}),
    ...(Object.keys(permissions).length > 0 ? { permissions } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(doctorArgs.length > 0 ? { doctorArgs } : {}),
    ...(timeoutS !== undefined ? { timeoutS } : {}),
    ...(stdout ? { stdout } : {}),
  };
}

function cssEscape(value) {
  return String(value).replace(/["\\]/g, "\\$&");
}

/* ── 本机 CLI 体检（2026-11-27）────────────────────────────
 * 只覆盖外部 CLI（执行器池是常驻进程，不在体检里）。
 * 状态三类：能起 / 找不到 / 找到了但异常。
 * 路径与失败说明都可能很长，整行省略号 + title 全文；不拆摘要、不常驻解释。 */

const DOCTOR_STATUS = {
  ok: { text: "可用", cls: "is-ok" },
  missing: { text: "未找到", cls: "is-bad" },
  error: { text: "异常", cls: "is-warn" },
};

/** 上次体检结果（localStorage，按浏览器存；换机器/清站点数据就没了）。
 *  v2（2026-11-27）：结果结构去掉执行器池，旧的含 pool 缓存不再读取。 */
const DOCTOR_CACHE_KEY = "lifediary.executor-doctor.v2";

function readDoctorCache() {
  try {
    const raw = localStorage.getItem(DOCTOR_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.results)) return null;
    // 2026-11-27：旧进程可能回过含 pool 的结果；池不是 CLI，读缓存时直接剔掉，
    // 免得旧数据把「无需 CLI」渲染成未知状态。
    const results = parsed.results.filter(
      (entry) => entry && typeof entry.id === "string" && entry.id !== "pool",
    );
    if (results.length === 0) return null;
    return {
      checkedAt: Number(parsed.checkedAt) || 0,
      results,
    };
  } catch {
    // 坏值 / 隐私模式禁用存储：当作没有上次结果，不影响本次检测。
    return null;
  }
}

function writeDoctorCache(report) {
  try {
    localStorage.setItem(DOCTOR_CACHE_KEY, JSON.stringify(report));
  } catch {
    // 存不下不影响本次展示。
  }
}

/** 体检结果：右详情开着时把明细画进去（2026-12-09）。 */
function showDoctorReport(report) {
  if (!report) return;
  lastDoctorReport = report;
  const list = document.getElementById("executor-doctor-list");
  if (list) {
    renderDoctor(list, report.results);
    list.hidden = false;
  }
}

function renderDoctor(list, results) {
  if (!Array.isArray(results) || results.length === 0) {
    list.innerHTML = `<div class="executor-doctor-empty set-hint">没有可扫描的 CLI。</div>`;
    return;
  }
  list.innerHTML = results
    .map((entry) => {
      const meta = DOCTOR_STATUS[entry.status] || DOCTOR_STATUS.error;
      const id = String(entry.id ?? "");
      const label = String(entry.label ?? id);
      const detail =
        entry.status === "ok" ? String(entry.path ?? "") : String(entry.detail ?? "");
      const version = entry.version ? String(entry.version) : "";
      return `<div class="executor-doctor-row" data-doctor-id="${attr(id)}" data-status="${attr(String(entry.status ?? ""))}">
        <span class="executor-doctor-name" title="${attr(label)}">${esc(label)}</span>
        <span class="executor-doctor-badge ${meta.cls}">${esc(meta.text)}</span>
        <span class="executor-doctor-version" title="${attr(version)}">${esc(version)}</span>
        <span class="executor-doctor-detail" title="${attr(detail)}">${esc(detail)}</span>
      </div>`;
    })
    .join("");
}
