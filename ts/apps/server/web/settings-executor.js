/**
 * 设置 → 派活（2026-11-16 多 CLI 打手适配；2026-12-05 可插拔执行器）
 *
 * 用户口径：桌面端要能选"默认派给谁"，并给每个 CLI 配模型 / 权限；
 * 2026-12-05 起执行器是「已加载 / 未加载」两段：本机扫到的 CLI 可以加进注册表，
 * 也可以随时移除再添加。自定义 CLI 走通用模板（命令 + 参数 + 输出解析），
 * 创建即加载；只取最终回答，不支持会话续跑。
 *
 * 「执行器」这个词太硬——它就是一个普通工人，界面统一说「默认派给谁」；
 * 解释性文字不常驻，全收进标签的 data-tip（全局 hover-tip 小黑块）。
 *
 * 模型选择不用 <datalist>（原生下拉箭头丑、清单窗口也窄）：输入框内嵌自画箭头 +
 * 面板挂 body 用 fixed 定位——`.card` 是 overflow:hidden，absolute 弹层会被裁掉，
 * 与 hover-tip 同一个绕法。清单来自 probe 端点（空 model = 只拉清单，不耗模型额度），
 * 点箭头或点「检测」才拉，不在进页时自动跑。
 *
 * 数据：`GET/PUT /api/v1/agent/executor`（落 `.data/executor.json`，见 executor-config.ts）；
 * 加载 / 移除 / 自定义 CRUD 走独立端点（load / unload / custom），扫描走 doctor。
 *
 * 页面结构（2026-12-05）：
 *   ① 默认派给谁（服务端给「可设为默认」标记的条目；2026-12-05 起含 host）
 *   ② 本机 CLI 体检（进页自动扫未加载项；按钮「扫描本机」扫全部）
 *   ③ 已加载的执行器：模型 / 权限卡片；Qoder 多一个「命令路径」；右上「移除 / 编辑 / 删除」
 *   ④ 未加载 / 可添加：名称、来源徽标、扫描状态、「添加」（自定义可「删除定义」）
 *   标题右侧「高级 / 自定义 CLI」展开后，才显示「+ 添加 CLI」自定义模板入口（2026-12-05 收口）。
 *   没有保存按钮（2026-11-26 用户口径）：改了就自动存——权限 / 默认派给谁立即提交，
 *   模型 / 命令路径停手 450ms 提交；下一次派活生效（续跑沿用原单快照）。
 */

import { chevDownSvg, chevSvg } from "./icons.js";
import { esc, attr } from "./markdown.js";
import { request } from "./net.js";
import { mountSegmented, sectionMarkup, syncSegmented } from "./settings-atoms.js";
import { closeModal, openConfirm, openModal, toast } from "./ui-atoms.js";
import { paintAvatar } from "./avatar.js";
import { openAvatarPanel } from "./partner-editor.js";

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
/** 清单请求去重（同一 kind 并发只发一次）。 */
const pendingLists = new Set();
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

export function executorSectionMarkup() {
  // 2026-11-18：左栏分区已经写着「派活」，节标题改成这一页真正的对象「执行器」，
  // 不再和分区名重复（2026-11-21 起 Agent 分区只剩这一页，逻辑不变）。
  return sectionMarkup(
    "执行器",
    `<div class="card">
      <div class="row">
        <div class="row-main">
          <div class="row-label" data-tip="任务中心的活默认交给哪个工人。换默认只影响新单；续跑沿用原单的工人。">默认派给谁</div>
          <div class="row-hint" id="executor-hint" hidden>读取中…</div>
        </div>
        <div class="row-control">
          <div class="executor-kind-box" id="executor-kind-box">
            <!-- 2026-11-21（箭头统一批）：原生 select（系统灰三角 + 原生菜单，和同页自绘
                 模型面板两套语言、箭头也转不了）→ 自绘面板：按钮 + 挂 body 的 fixed 菜单，
                 箭头开合翻 180°（行为在 style-27），面板定位与关闭手势跟模型清单共用 -->
            <button class="set-input executor-select executor-kind-btn" id="executor-kind" type="button"
                    aria-haspopup="listbox" aria-expanded="false" aria-label="默认派给谁" disabled>
              <span id="executor-kind-label">读取中…</span>${chevDownSvg("chev-ud")}
            </button>
            <div class="executor-model-menu executor-kind-menu" id="executor-kind-menu" hidden></div>
          </div>
        </div>
      </div>
    </div>
    <div class="card executor-doctor">
      <div class="row">
        <div class="row-main">
          <div class="row-label" data-tip="扫描本机所有内置 CLI（含未加载的 Qoder）与已定义的自定义执行器，逐个跑一次 --version，看派活能不能找到并起它们。解析口径与派活完全相同（含 npm shim 解开），显示的是实际会 spawn 的文件。只证明能起、能报版本，不代表已登录或模型可用——那要点内置 CLI 卡上的「检测」真调一次。不写任何配置。">本机 CLI 体检</div>
          <button class="executor-doctor-toggle" id="executor-doctor-toggle" type="button" aria-expanded="false" hidden>
            <span id="executor-doctor-summary"></span>${chevSvg("chev")}
          </button>
          <div class="row-hint" id="executor-doctor-hint" hidden></div>
        </div>
        <div class="row-control">
          <button class="ghost executor-doctor-run" id="executor-doctor-run" type="button"
                  data-tip="扫一遍本机所有内置 CLI（含未加载的 Qoder）与自定义执行器，逐个跑 --version；不调模型、不耗额度、不写配置">扫描本机</button>
        </div>
      </div>
      <div class="executor-doctor-list" id="executor-doctor-list" hidden></div>
    </div>
    <div class="executor-group-head" id="executor-loaded-group">
      <h3 class="executor-group-title">已加载的执行器</h3>
    </div>
    <div class="executor-profiles" id="executor-profiles"></div>
    <div class="card executor-unloaded" id="executor-unloaded">
      <div class="row">
        <div class="row-main">
          <div class="row-label" data-tip="没加载的执行器不参与派活。扫描到路径后点「添加」即可加入；自定义项还可以直接删除定义。卸载只影响新单，老任务照旧跑完。">未加载 / 可添加</div>
        </div>
      </div>
      <div class="executor-unloaded-list" id="executor-unloaded-list"></div>
    </div>
    <!-- 2026-12-05 页面收口：技术表单入口收进「高级」，默认收起；
         普通场景用上面的未加载/可添加行，或让总管在对话里安排。 -->
    <div class="card executor-advanced" id="executor-advanced" hidden>
      <div class="row">
        <div class="row-main">
          <div class="row-label" data-tip="用通用模板添加一个本机 CLI：命令 + 参数 + 输出解析；创建后立即加载。只取最终回答，不支持会话续跑。">自定义 CLI</div>
        </div>
        <div class="row-control">
          <button class="ghost executor-add-custom" id="executor-add-custom" type="button" disabled
                  data-tip="用通用模板添加一个本机 CLI：命令 + 参数 + 输出解析；创建后立即加载。">+ 添加 CLI</button>
        </div>
      </div>
    </div>`,
    "",
    // 2026-11-26：原来的「保存」按钮退役，这个位置只回自动保存的状态；
    // 2026-12-05：常驻的「+ 添加 CLI」改成「高级 / 自定义 CLI」开关（表单入口移进展开区）。
    `<span class="executor-head-actions">
       <span class="executor-save-status" id="executor-save-status" hidden></span>
       <button class="ghost executor-advanced-toggle" id="executor-advanced-toggle" type="button"
               aria-expanded="false" aria-controls="executor-advanced"
               data-tip="自定义命令模板 / 输出解析这类高级配置。普通场景直接用上面的「未加载 / 可添加」，或在对话里让总管安排。">高级 / 自定义 CLI</button>
     </span>`,
  );
}

export async function wireExecutorSettings() {
  const select = document.getElementById("executor-kind");
  const kindLabel = document.getElementById("executor-kind-label");
  const profiles = document.getElementById("executor-profiles");
  const hint = document.getElementById("executor-hint");
  // 本机 CLI 体检独立于「默认派给谁」，先接上（2026-11-27）。
  wireDoctor();
  if (!select || !kindLabel || !profiles || !hint) return;
  // 上一次进页可能把默认派给谁的面板关在 body 下（closeModelMenu 只藏不回盒）：
  // section 静态标记每次进页都重建一份新的，旧孤儿不清会顶着重名的 id 躺着
  for (const orphan of document.querySelectorAll("body > #executor-kind-menu")) {
    orphan.remove();
  }
  // 每次进页现拉本机模型清单：供应商可能刚改过。
  poolCatalog = null;
  poolCatalogPending = false;

  const loadedGroup = document.getElementById("executor-loaded-group");
  const unloadedCard = document.getElementById("executor-unloaded");
  const unloadedList = document.getElementById("executor-unloaded-list");
  const addCustomButton = document.getElementById("executor-add-custom");
  const advancedToggle = document.getElementById("executor-advanced-toggle");
  const advancedPanel = document.getElementById("executor-advanced");
  const root = profiles.closest(".set-sec") || document;

  /** 行内小字只放状态与报错；解释一律进 data-tip。 */
  const setHint = (text) => {
    hint.hidden = text === "";
    hint.textContent = text;
  };

  const kindOf = (id) => current?.kinds?.find((kind) => kind.id === id) || null;

  /* ── 本机扫描（2026-12-05）──────────────────────────────
   * 结果只存 scanResults（内存）；未加载行与体检明细共用这一份。
   * 进页自动扫「未加载」：异步、失败静默、不挡渲染；手动按钮扫全部。 */

  function mergeScanResults(results) {
    for (const entry of Array.isArray(results) ? results : []) {
      if (entry && typeof entry.id === "string") scanResults.set(entry.id, entry);
    }
  }

  function refreshScanRow(id) {
    const badge = document.querySelector(`[data-scan-for="${cssEscape(id)}"]`);
    if (!badge) return;
    const meta = scanMetaOf(id);
    badge.textContent = meta.text;
    badge.classList.remove("is-ok", "is-bad", "is-warn");
    if (meta.cls) badge.classList.add(meta.cls);
    if (meta.title) badge.title = meta.title;
    else badge.removeAttribute("title");
    const warn = document.querySelector(`[data-scan-warn="${cssEscape(id)}"]`);
    if (warn) warn.hidden = !(kindOf(id)?.requiresBin === true && meta.state === "missing");
    const input = document.querySelector(`[data-bin-add="${cssEscape(id)}"]`);
    if (
      input instanceof HTMLInputElement &&
      !input.value.trim() &&
      meta.state === "ok" &&
      meta.entry?.path
    ) {
      input.value = String(meta.entry.path);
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
    if (!run || !status) return;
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
        showDoctorReport(report, true);
        status.hidden = true;
        status.textContent = "";
      }
    } catch (error) {
      if (!silent && error.message !== "forbidden") {
        status.hidden = false;
        status.textContent = "扫描失败，稍后再试";
        status.classList.add("is-error");
      }
    } finally {
      if (!silent) run.disabled = false;
    }
  }

  /**
   * 本机 CLI 体检卡（2026-11-27）：只读。
   * 上次结果存 localStorage：进页把摘要亮出来、列表默认收起；点摘要行展开。
   * 点完「扫描本机」的结果直接展开一次（用户刚主动要的），刷新后回到收起态。
   */
  function wireDoctor() {
    const toggle = document.getElementById("executor-doctor-toggle");
    const cached = readDoctorCache();
    if (cached) {
      mergeScanResults(cached.results);
      showDoctorReport(cached, false);
    }
    toggle?.addEventListener("click", () => {
      const list = document.getElementById("executor-doctor-list");
      if (!list || !toggle) return;
      const open = list.hidden;
      list.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
    });
    document
      .getElementById("executor-doctor-run")
      ?.addEventListener("click", () => void scanScope("all"));
  }

  /** 无头像时的首字：两个运行时用短名「外 / 内」，其余取显示名首字。 */
  const executorAvatarText = (id, label) => {
    if (id === "pool") return "外";
    if (id === "host") return "内";
    return label || id || "?";
  };

  /** 头像保存（2026-12-08）：只发 avatar 一个字段，服务端浅合并，不冲掉 model / permission。 */
  const saveExecutorAvatar = async (button, id, next) => {
    const value = typeof next === "string" && next ? next : null;
    try {
      const response = await request("/api/v1/agent/executor", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profiles: { [id]: { avatar: value } } }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        setSaveStatus(body.message || `头像没存成：HTTP ${response.status}`, true);
        return;
      }
      current = body;
      paintAvatar(button, body.profiles?.[id]?.avatar || "", executorAvatarText(id, kindOf(id)?.label));
      setSaveStatus("已保存");
    } catch (error) {
      if (error.message !== "forbidden") setSaveStatus("头像没存成，稍后再试", true);
    }
  };

  const openExecutorAvatar = (button, id) => {
    openAvatarPanel({
      anchor: button,
      current: String(current?.profiles?.[id]?.avatar || ""),
      onPick: (next) => void saveExecutorAvatar(button, id, next),
    });
  };

  const paint = (data) => {
    current = data;
    avatarEnabled = data.avatarEnabled !== false;
    closeModelMenu();
    // 上一次 paint 的面板可能还挂在 body 下（卡片被整体重画，孤儿要摘掉）。
    // 默认派给谁的面板是常驻节点（在 section 静态标记里），收回去而不是删掉。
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

    const kinds = Array.isArray(data.kinds) ? data.kinds : [];
    // 2026-11-21（箭头统一批）：原生 select → 自绘按钮。当前值落在按钮 dataset 与
    // 文字上；phone / mcp 这类部署形态锁定时按钮禁用、文字照常显示当前项。
    const employeeKind = kinds.find((kind) => kind.id === data.employee);
    select.dataset.value = data.employee || "";
    kindLabel.textContent = employeeKind?.label || data.employee || "进程外运行时";
    select.disabled = data.locked === true || data.enabled === false;
    setHint("");
    if (addCustomButton instanceof HTMLButtonElement) {
      addCustomButton.disabled = data.locked === true || data.enabled === false;
    }

    if (data.locked) {
      setHint(data.lockedReason || "默认派给谁由 .env 指定，界面不改。");
      if (loadedGroup) loadedGroup.hidden = true;
      if (unloadedCard) unloadedCard.hidden = true;
      profiles.innerHTML = `<div class="card"><div class="row"><div class="row-main">
        <div class="row-label">当前默认</div>
        <div class="row-hint">${esc(data.lockedReason || "由 .env 指定")}</div>
      </div></div></div>`;
      return;
    }
    if (loadedGroup) loadedGroup.hidden = false;
    if (unloadedCard) unloadedCard.hidden = false;

    const loaded = kinds.filter(
      (kind) =>
        kind.loaded === true &&
        kind.origin !== "deployment" &&
        // 本机运行时（pool / host）卡片只在运行时已开时展示；host 恒可设为默认，
        // 但 WORKER_RUNTIME 没开时它只是下拉里的选项，不占已加载卡片（方案 §七）。
        (kind.origin !== "runtime" || kind.selectable === true),
    );
    const unloaded = kinds.filter(
      (kind) => kind.loaded !== true && kind.origin !== "deployment",
    );

    profiles.innerHTML = loaded
      .map((kind) => profileCard(kind, data.profiles?.[kind.id] || {}, kind.id === data.employee))
      .join("");
    // 本机池的供应商 id 挂在 input 上（2026-11-19）；保存时原样带回，回显时用来对勾。
    for (const input of profiles.querySelectorAll("[data-model]")) {
      const kind = input.dataset.model || "";
      if (kind === "pool" || kind === "host") input.dataset.providerId = data.profiles?.[kind]?.providerId || "";
    }
    // 2026-12-08 头像：已加载卡片标题旁的小圆头像，点开预设 / 本地面板。
    for (const button of profiles.querySelectorAll("[data-executor-ava]")) {
      const id = button.getAttribute("data-executor-ava") || "";
      const label = kindOf(id)?.label || id;
      paintAvatar(button, data.profiles?.[id]?.avatar || "", executorAvatarText(id, label));
      button.addEventListener("click", () => {
        if (!avatarEnabled) return;
        openExecutorAvatar(button, id);
      });
    }
    for (const seg of profiles.querySelectorAll(".segmented")) mountSegmented(seg);

    if (unloadedList) {
      unloadedList.innerHTML = unloaded.length
        ? unloaded
            .map((kind) =>
              unloadedRow(
                kind,
                data.profiles?.[kind.id] || {},
                data.enabled === false,
              ),
            )
            .join("")
        : `<div class="executor-empty-row set-hint">没有可添加的执行器。</div>`;
    }

    if (data.enabled === false) {
      setHint("派活设置已关闭（EXECUTOR_CONFIG=false），当前值由 .env 决定。");
      for (const control of profiles.querySelectorAll("input, button")) {
        control.disabled = true;
      }
      for (const control of unloadedList?.querySelectorAll("input, button") || []) {
        control.disabled = true;
      }
      select.disabled = true;
      if (addCustomButton instanceof HTMLButtonElement) addCustomButton.disabled = true;
    }
  };

  /** 检测：填了模型 = 真跑一次极小请求验证；留空 = 只拉清单。
   *  显式人工动作；填了模型可能消耗一次很小的模型调用；结果只回分类，不回原始 stderr。 */
  const runProbe = async (button) => {
    const kind = button.dataset.probe || "";
    const input = profiles.querySelector(`[data-model="${cssEscape(kind)}"]`);
    const status = profiles.querySelector(`[data-probe-status="${cssEscape(kind)}"]`);
    button.disabled = true;
    if (status) {
      status.hidden = false;
      status.classList.remove("is-error");
      status.textContent = input?.value.trim()
        ? "检测中…（会真实调用一次 CLI）"
        : "取清单中…";
    }
    try {
      const response = await request("/api/v1/agent/executor/probe", {
        method: "POST",
        body: JSON.stringify({
          employee: kind,
          model: input instanceof HTMLInputElement ? input.value.trim() : "",
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (status) {
          status.textContent = body.message || `检测失败：HTTP ${response.status}`;
          status.classList.add("is-error");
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
      if (error.message !== "forbidden" && status) {
        status.hidden = false;
        status.textContent = "检测失败，稍后再试";
        status.classList.add("is-error");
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
     卡片区仍按 `loaded` 展示，两者不要混用。 */
  const canBeDefault = (kind) => kind.defaultable === true;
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
      name.textContent = kind.label || kind.id;
      item.append(name);
      item.addEventListener("click", () => {
        select.dataset.value = kind.id;
        kindLabel.textContent = kind.label || kind.id;
        for (const other of menu.querySelectorAll(".model-item")) {
          other.setAttribute("aria-checked", String(other === item));
        }
        scheduleSave({ immediate: true });
        closeModelMenu();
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

  root.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const load = target.closest("[data-load-executor]");
    if (load) {
      void addExecutor(load.getAttribute("data-load-executor") || "");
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
    // 打字期间按「停手」提交；离开输入框 / 回车则立即落盘，避免改完就走被 450ms 吞掉。
    scheduleSave();
  });
  root.addEventListener("change", (event) => {
    if (isProfileField(event.target)) scheduleSave({ immediate: true });
  });
  root.addEventListener("focusout", (event) => {
    if (isProfileField(event.target)) scheduleSave({ immediate: true });
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && isProfileField(event.target)) {
      scheduleSave({ immediate: true });
    }
  });

  // 「高级 / 自定义 CLI」展开状态只活在这一次进页的 DOM 里：默认收起，刷新/重进自然复位。
  advancedToggle?.addEventListener("click", () => {
    if (!advancedPanel) return;
    const open = advancedPanel.hidden;
    advancedPanel.hidden = !open;
    advancedToggle.setAttribute("aria-expanded", String(open));
  });

  addCustomButton?.addEventListener("click", () => openCustomEditor(null));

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

/** 当前界面 → PUT 载荷；字段口径见 executor-config.parseExecutorInput。 */
function executorPayload() {
  if (!current) return null;
  const select = document.getElementById("executor-kind");
  const employee = select?.dataset.value || current.employee || "";
  if (!employee) return null;
  const payload = { employee, profiles: {} };
  const loaded = (Array.isArray(current.kinds) ? current.kinds : []).filter(
    (kind) =>
      kind.loaded === true &&
      kind.origin !== "deployment" &&
      // 卡片没画出来的运行时（host 未启用）不进载荷，避免用空串冲掉它已存的模型。
      (kind.origin !== "runtime" || kind.selectable === true),
  );
  for (const kind of loaded) {
    // 本机池也存 model（2026-11-16 批1）；2026-11-19 起留空 = 跟随默认模型，
    // 选中清单里的模型时再带供应商 id（只给服务端解析 baseUrl/keyEnv 用）。
    const input = document.querySelector(`[data-model="${cssEscape(kind.id)}"]`);
    const seg = document.querySelector(`[data-perm="${cssEscape(kind.id)}"]`);
    const profile = { model: input?.value ?? "" };
    if (kind.id === "pool" || kind.id === "host") profile.providerId = input?.dataset.providerId || "";
    const checked = seg?.querySelector('button[aria-checked="true"]');
    if (checked?.dataset.value) {
      profile.permission = checked.dataset.value;
    } else {
      // 老配置的值不在当前档位里（如豆包 read / OpenCode edit）：界面不画它，
      // 保存时原样带回，避免「只改了模型」却把权限静默改成 env 缺省（2026-11-23）。
      const previous = current.profiles?.[kind.id]?.permission;
      if (previous) profile.permission = previous;
    }
    // 2026-12-05：Qoder 等需要显式命令路径的条目，输入框原样带回（空串 = 清掉覆盖）。
    if (kind.requiresBin) {
      const binInput = document.querySelector(`[data-bin="${cssEscape(kind.id)}"]`);
      profile.bin = binInput?.value ?? "";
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

/** 拉清单（空 model = 只列清单，不真调模型）；同一 kind 并发去重。 */
async function ensureList(kind) {
  if (kind === "pool" || kind === "host") {
    void ensurePoolCatalog();
    return;
  }
  if (modelLists.has(kind) || pendingLists.has(kind)) return;
  pendingLists.add(kind);
  try {
    const response = await request("/api/v1/agent/executor/probe", {
      method: "POST",
      body: JSON.stringify({ employee: kind, model: "" }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      modelLists.set(kind, {
        models: [],
        message: body.message || `取清单失败：HTTP ${response.status}`,
      });
    } else {
      modelLists.set(kind, {
        models: Array.isArray(body.models) ? body.models.map(String) : [],
        message: body.message || "",
      });
    }
  } catch (error) {
    if (error.message !== "forbidden") {
      modelLists.set(kind, { models: [], message: "取清单失败，稍后再试" });
    }
  } finally {
    pendingLists.delete(kind);
    if (openMenu?.kind === kind) renderModelMenu(kind);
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
  renderModelMenu(kind);
  void ensureList(kind);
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
  const entry = modelLists.get(kind);
  if (!entry) {
    paintMenuNote(menu, "取清单中…");
    return;
  }
  const currentValue = (input?.value ?? "").trim();
  const specs = entry.models.map((model) => ({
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
    entry.message || `共 ${entry.models.length} 个模型`,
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

/**
 * 已加载执行器的一张卡（2026-12-05）：
 * - 内置 CLI：模型 + 清单箭头 + 检测 + 右上「移除」；Qoder 多一行命令路径；
 * - 自定义：模型（手填，候选来自定义）+「编辑 / 删除」；
 * - pool / host：只有模型；权限档固定或由池白名单管。
 */
function profileCard(kind, profile, isCurrent) {
  // 2026-11-23 按厂商收口：优先用服务端给的 permissionOptions（value 仍是内部三值，
  // label 是该 CLI 自己的档名）；没有该字段时回落旧的 permissions 三段，行为不变。
  const isCustom = kind.origin === "custom";
  const options =
    Array.isArray(kind.permissionOptions) && kind.permissionOptions.length > 0
      ? kind.permissionOptions
      : Array.isArray(kind.permissions)
        ? kind.permissions.map((value) => ({ value, label: PERMISSION_LABEL[value] || value }))
        : null;
  const permissionRow = options
    ? `<div class="divider"></div>
       <div class="row">
         <div class="row-main">
           <div class="row-label" data-tip="按该 CLI 实际支持的档位选择；不同 CLI 的档名与含义不同。">权限</div>
         </div>
         <div class="row-control">
           <div class="segmented slide" role="radiogroup" data-perm="${attr(kind.id)}" aria-label="${attr(kind.label)} 权限">
             ${options
               .map(
                 (option) =>
                   `<button type="button" data-value="${attr(option.value)}"${
                     option.hint ? ` data-tip="${attr(`${option.label}：${option.hint}`)}"` : ""
                   } aria-checked="${profile.permission === option.value}">${esc(option.label)}</button>`,
               )
               .join("")}
           </div>
         </div>
       </div>`
    : `<div class="divider"></div>
       <div class="row">
         <div class="row-main">
           <div class="row-label" data-tip="${attr(
             kind.id === "pool"
               ? "权限由进程外运行时内工具白名单管：read / write / edit / bash / escalate。"
               : kind.id === "host"
                 ? "进程内运行时与宿主同进程：权限由本机权限策略管，不在这里单独设。"
                 : kind.note || "",
           )}">权限</div>
         </div>
         <div class="row-control"><span class="set-hint">${esc(
           kind.id === "pool"
             ? "进程外白名单管"
             : kind.id === "host"
               ? "本机策略管"
               : isCustom
                 ? "不追加参数"
                 : "固定全权",
         )}</span></div>
       </div>`;

  // 卡片标题的解释（额度 / 边界 / 留空语义）全收进 data-tip，不常驻。
  // 本机池的留空语义由服务端 kind.note 给（2026-11-19 模型分工），别在两端各写一份。
  const labelTips = [];
  if (kind.note) labelTips.push(kind.note);
  if (kind.id !== "pool" && kind.id !== "host") labelTips.push("模型留空 = 跟随该 CLI 自己的配置。");

  const badges = `<span class="flag-tag accent" data-current-tag${isCurrent ? "" : " hidden"}>当前</span>${
    isCustom ? '<span class="flag-tag core">自定义</span>' : ""
  }`;

  // 2026-12-08 头像可换：EXECUTOR_AVATAR=false 时连入口都不画。
  const avatarButton = avatarEnabled
    ? `<button class="pt-avatar avatar-edit executor-card-ava" type="button"
               data-executor-ava="${attr(kind.id)}"
               aria-label="更换${attr(kind.label)}的头像"
               data-tip="点头像换图：预设或本地图片；用于新建任务选择器与任务空态"></button>`
    : "";

  const actions = isCustom
    ? `<button class="ghost executor-card-action" type="button" data-edit-custom="${attr(kind.id)}"
               data-tip="改命令 / 参数 / 权限参数；id 不变，已建的单不受影响">编辑</button>
       <button class="ghost executor-card-action" type="button" data-delete-custom="${attr(kind.id)}"
               data-tip="删除定义并从已加载里移除；保存的模型 / 权限一起清掉，老任务照旧跑完">删除</button>`
    : kind.removable === true
      ? `<button class="ghost executor-card-action" type="button" data-unload="${attr(kind.id)}"
                 data-tip="从已加载里移除；模型 / 权限 / 命令路径保留，之后能再加回来。只影响新单">移除</button>`
      : "";

  const modelInput = `<input class="set-input executor-model" data-model="${attr(kind.id)}"
          value="${attr(profile.model ?? "")}"
          placeholder="${attr(kind.id === "pool" || kind.id === "host" ? "留空跟随默认模型" : kind.modelHint || "留空跟随 CLI 配置")}"
          aria-label="${attr(kind.label)} 的模型"
          autocomplete="off" spellcheck="false" />`;

  const modelRow = isCustom
    ? `<div class="executor-model-row">${modelInput}${actions}</div>`
    : kind.id === "pool" || kind.id === "host"
      ? `<div class="executor-model-row">
           <div class="executor-model-box" data-model-box="${attr(kind.id)}">
             ${modelInput}
             <button class="executor-model-toggle" type="button" data-model-toggle="${attr(kind.id)}"
                     aria-label="展开${attr(kind.label)}的模型清单"
                     data-tip="从已连接的供应商里选干活模型；第一行「跟随默认模型」= 跟设置 → 模型的默认。清单永远列全部">${ARROW_SVG}</button>
             <div class="executor-model-menu" data-model-menu="${attr(kind.id)}" hidden></div>
           </div>
           ${actions}
         </div>`
      : `<div class="executor-model-row">
           <div class="executor-model-box" data-model-box="${attr(kind.id)}">
             ${modelInput}
             <button class="executor-model-toggle" type="button" data-model-toggle="${attr(kind.id)}"
                     aria-label="展开${attr(kind.label)}的模型清单"
                     data-tip="拉取该 CLI 的完整模型清单（清单命令不耗模型额度）；清单永远列全部">${ARROW_SVG}</button>
             <div class="executor-model-menu" data-model-menu="${attr(kind.id)}" hidden></div>
           </div>
           <button class="ghost executor-probe executor-probe-btn" type="button" data-probe="${attr(kind.id)}"
                   data-tip="填了模型就真调一次该 CLI 验证可用性（很小的请求，可能耗一点额度）；留空只拉清单">检测</button>
           ${actions}
         </div>`;

  const binRow = kind.requiresBin
    ? `<div class="divider"></div>
       <div class="row">
         <div class="row-main">
           <div class="row-label" data-tip="该 CLI 需要绝对路径才能起：扫描到就填好，也可以手改；留空则走 PATH / 环境变量">命令路径</div>
         </div>
         <div class="row-control">
           <input class="set-input executor-bin" data-bin="${attr(kind.id)}"
                  value="${attr(profile.bin ?? "")}" placeholder="留空跟随 PATH / 环境变量"
                  autocomplete="off" spellcheck="false" />
         </div>
       </div>`
    : "";

  const probeStatus =
    !isCustom && kind.id !== "pool" && kind.id !== "host"
      ? `<div class="set-hint executor-probe-status" data-probe-status="${attr(kind.id)}" hidden></div>`
      : "";

  return `<div class="card executor-card" data-executor-card="${attr(kind.id)}">
    <div class="row">
      ${avatarButton}
      <div class="row-main">
        <div class="row-label" data-tip="${attr(labelTips.join("\n"))}">${esc(kind.label)}${badges}</div>
      </div>
      <div class="row-control">${modelRow}</div>
    </div>
    ${probeStatus}
    ${binRow}
    ${permissionRow}
  </div>`;
}

/** 未加载 / 可添加的一行（2026-12-05）：来源徽标 + 扫描状态 + 路径输入 + 添加。 */
function unloadedRow(kind, profile, disabled) {
  const isCustom = kind.origin === "custom";
  const scan = scanMetaOf(kind.id);
  const originTag = `<span class="flag-tag core">${isCustom ? "自定义" : "内置"}</span>`;
  const warn =
    kind.requiresBin && scan.state === "missing"
      ? `<div class="executor-agent-warn" data-scan-warn="${attr(kind.id)}">没找到命令；直接添加的话派活会失败，可以先填命令路径。</div>`
      : kind.requiresBin
        ? `<div class="executor-agent-warn" data-scan-warn="${attr(kind.id)}" hidden>没找到命令；直接添加的话派活会失败，可以先填命令路径。</div>`
        : "";
  const pathValue =
    scan.state === "ok" && scan.entry?.path
      ? String(scan.entry.path)
      : profile?.bin || "";
  const binInput = kind.requiresBin
    ? `<input class="set-input executor-bin-add" data-bin-add="${attr(kind.id)}"
              value="${attr(pathValue)}" placeholder="留空跟随 PATH / 环境变量"
              autocomplete="off" spellcheck="false"${disabled ? " disabled" : ""} />`
    : "";
  return `<div class="executor-agent-row" data-agent-id="${attr(kind.id)}">
    <div class="executor-agent-main">
      <div class="executor-agent-name">${esc(kind.label)}${originTag}</div>
      <div class="executor-agent-meta">
        <span class="executor-scan-badge ${scan.cls}" data-scan-for="${attr(kind.id)}"${
          scan.title ? ` title="${attr(scan.title)}"` : ""
        }>${esc(scan.text)}</span>
      </div>
      ${warn}
    </div>
    <div class="executor-agent-controls">
      ${binInput}
      ${
        isCustom
          ? `<button class="ghost executor-row-btn" type="button" data-delete-custom="${attr(kind.id)}"${
              disabled ? " disabled" : ""
            } data-tip="删除定义并从已加载里移除；保存的模型 / 权限一起清掉">删除定义</button>`
          : ""
      }
      <button class="ghost executor-row-btn" type="button" data-load-executor="${attr(kind.id)}"${
        disabled ? " disabled" : ""
      } data-tip="${
        kind.requiresBin
          ? "把路径写进配置并加载；模型 / 权限可在上面的卡片再改"
          : "加入已加载；模型 / 权限沿用保留的配置"
      }">添加</button>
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

function doctorSummary(results, checkedAt) {
  const list = Array.isArray(results) ? results : [];
  const ok = list.filter((entry) => entry.status === "ok").length;
  const missing = list.filter((entry) => entry.status === "missing").length;
  const broken = list.filter((entry) => entry.status === "error").length;
  const time = checkedAt ? formatDoctorTime(checkedAt) : "";
  const parts = [`${ok}/${list.length} 档可用`];
  if (missing > 0) parts.push(`${missing} 档未找到`);
  if (broken > 0) parts.push(`${broken} 档异常`);
  return `${time ? `${time} · ` : ""}${parts.join("，")}`;
}

function formatDoctorTime(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 体检明细卡：摘要 + 可展开列表（进页用缓存、点「扫描本机」后展开）。 */
function showDoctorReport(report, expand) {
  const list = document.getElementById("executor-doctor-list");
  const toggle = document.getElementById("executor-doctor-toggle");
  const summary = document.getElementById("executor-doctor-summary");
  if (!list || !toggle || !summary) return;
  renderDoctor(list, report.results);
  summary.textContent = doctorSummary(report.results, report.checkedAt);
  toggle.hidden = false;
  list.hidden = !expand;
  toggle.setAttribute("aria-expanded", String(expand));
}

function renderDoctor(list, results) {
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
