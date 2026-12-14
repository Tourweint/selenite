/**
 * 项目分区：根目录、卡片、归档
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { swapRegionFade } from "./content-swap.js";
import { el } from "./dom.js";
import { openRenameProjectModal, renderProposalList } from "./archive-delete.js";
import { loadArchivePage } from "./archive-page.js";
import { loadChats } from "./chats-list.js";
import { attr, esc } from "./markdown.js";
import { request } from "./net.js";
import { popAnimateIn, popAnimateOut } from "./pop-anim.js";
import { refreshProjectPill, setModalHint } from "./project-modal.js";
import { isResearchProject, toggleResearchProject } from "./research-tag.js";
import { currentSettingsPage } from "./route.js";
import { flagOn } from "./surfaces.js";
import { closeModal, inShell, openModal, selectDirectory, toast } from "./ui-atoms.js";


/* ── 项目分区（2026-11-04 批次六）───────────────────────
   服务端 2026-11-03 就有登记/提案/确认流，这里只是把它接上：
   工作区 = 默认目录（主根）；项目 = 平级的其他根，可以在任意位置；确认提案才建/登记。
   路由以代码为准：确认 / 拒绝是 POST /api/v1/projects/:id/confirm|reject。 */

const PROJECT_ERROR_TEXT = {
  bad_request: "名称和路径都要填。",
  bad_path: "路径不合法：工作区和项目都要写绝对路径。",
  outside_workspace: "项目必须在工作区内（回滚开关 PROJECT_OUTSIDE_WORKSPACE=false 已开启）。",
  no_workspace: "还没有工作区，先去设置。",
  inside_existing_project: "这个路径已经在某个已登记项目里了，不用重复登记。",
  contains_project: "这个目录包含已登记项目，请选更具体的目录。",
  duplicate_project: "同名或同路径的项目已存在。",
  duplicate_root: "这个路径已经被另一个文件夹登记占用了。",
  project_in_flight: "这个项目还有没跑完的任务，先取消或等任务完结，再归档或删除登记。",
  unknown_project: "找不到这个项目，刷新后再试。",
  already_decided: "这条请求已经处理过了。",
  not_found: "找不到这条待确认请求，刷新后再试。",
};

function projectErrorText(data, status) {
  // bad_path / duplicate_root 的服务端文案更具体（盘符根 / 主目录 / 不可写 / 被谁占着），别用笼统那句盖掉
  if (
    (data?.error === "bad_path" || data?.error === "duplicate_root") &&
    typeof data.message === "string" &&
    data.message.trim()
  ) {
    return data.message;
  }
  return PROJECT_ERROR_TEXT[data?.error] || data?.message || `没成功：HTTP ${status}`;
}

/** 设置页最近一次读到的工作区；「添加项目」弹层要用它做默认起点。 */
let settingsWorkspace = null;

/** 项目页 workbench 的选中态（2026-12-09）：工作区根 或 某个活跃项目。
 *  重渲染（改名 / 加文件夹 / 刷新）只重画，不丢选择；项目归档 / 消失后由
 *  renderProjectList 回落到第一个活跃项目，再退回工作区根。 */
const projectsView = {
  workspace: null,
  projects: [],
  selected: null, // { kind: "workspace" } | { kind: "project", id }
};

/* 左目录行与文件夹行共用的图标（2026-12-13 A 版）：同一笔路径，两处类名不同，
   颜色由各自的作用域（选中 / 主文件夹 / 丢失）决定。 */
function folderSvg(className) {
  return `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>`;
}

const copyPathSvg =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

/** options.selectProjectId：新建 / 登记成功后要落到的项目（由 project-modal 传）。 */
async function loadProjectsSettings(options = {}) {
  if (options.selectProjectId) {
    projectsView.selected = { kind: "project", id: options.selectProjectId };
  }
  try {
    const [workspaceResponse, projectsResponse, proposalsResponse] = await Promise.all([
      request("/api/v1/workspaces", { cache: "no-store" }),
      // 归档页要把 archived 的一并读回来；默认列表已滤掉它们。
      request("/api/v1/projects?includeArchived=1", { cache: "no-store" }),
      request("/api/v1/projects/proposals?status=pending", { cache: "no-store" }),
    ]);
    const workspaceData = await workspaceResponse.json();
    const projectsData = await projectsResponse.json();
    const proposalsData = await proposalsResponse.json();
    const workspace = workspaceData.workspace || projectsData.workspace || null;
    const projects = Array.isArray(projectsData.projects) ? projectsData.projects : [];
    settingsWorkspace = workspace;
    projectsView.workspace = workspace;
    projectsView.projects = projects;
    renderProjectList(workspace, projects);
    renderProposalList(proposalsData.proposals || []);
  } catch (error) {
    if (error.message === "forbidden") return;
    const list = document.getElementById("project-list");
    if (list) list.innerHTML = `<div class="set-hint is-error">读不到：${esc(error.message)}</div>`;
    const proposals = document.getElementById("proposal-list");
    if (proposals) {
      proposals.hidden = false;
      proposals.innerHTML = `<div class="set-hint is-error">待确认请求读不到：${esc(error.message)}</div>`;
    }
    const detail = document.getElementById("project-detail");
    if (detail) {
      detail.innerHTML = `<div class="proj-detail-inner"><div class="set-hint is-error">读不到：${esc(error.message)}</div></div>`;
    }
  }
}

/** 工作区详情（2026-12-13 A 版）：标题 + 可改路径，动作收在标题右侧。
 *  保存仍是显式动作——换根目录会清空当前项目选择，不能像普通输入框那样失焦就存。
 *  桌面壳多一个「选择目录」：选完只填进路径，仍然要点保存才生效（避免误改）。
 *  改过还没存时，路径下面出一句浅灰「还没保存」；平时不摆说明句。 */
function workspaceRowMarkup(workspace) {
  const hasWorkspace = Boolean(workspace);
  return `<div class="proj-detail-inner" id="workspace-card">
    <header class="proj-wb-head">
      <div class="proj-wb-head-main">
        <h3 class="proj-wb-title">工作区根目录</h3>
        <div class="proj-wb-path is-field">
          <input class="proj-ws-path is-mono" id="workspace-path" type="text" spellcheck="false"
                 aria-label="工作区根目录" placeholder="选择一个目录"
                 value="${hasWorkspace ? attr(workspace.rootPath) : ""}" />
        </div>
        <div class="proj-card-hint" id="workspace-hint" hidden></div>
      </div>
      <div class="proj-wb-tools">
        ${inShell() ? '<button class="proj-wb-tool" type="button" id="workspace-pick">选择目录</button>' : ""}
        <button class="btn-primary proj-wb-save" type="button" id="workspace-save">${hasWorkspace ? "保存" : "设定"}</button>
      </div>
    </header>
  </div>`;
}

function wireWorkspaceRow(workspace) {
  const hasWorkspace = Boolean(workspace);
  const input = document.getElementById("workspace-path");
  const save = document.getElementById("workspace-save");
  const initial = (input?.value || "").trim();
  const hint = (text, kind = "error") => {
    const node = document.getElementById("workspace-hint");
    if (!node) return;
    node.textContent = text;
    node.classList.toggle("is-error", Boolean(text) && kind === "error");
    node.classList.toggle("is-info", Boolean(text) && kind === "info");
    node.hidden = !text;
  };
  const syncDirty = () => {
    // 按钮一直可点（保存同一路径只是空跑一次），只在改过之后多一句「还没保存」
    if ((input?.value || "").trim() !== initial) hint("还没保存", "info");
    else hint("");
  };

  const commit = async () => {
    const value = (input?.value || "").trim();
    if (!value) {
      hint("填一个绝对路径，或者点「选择目录」。");
      input?.focus();
      return;
    }
    hint("");
    try {
      const response = await request("/api/v1/workspaces", {
        method: "POST",
        body: JSON.stringify({ rootPath: value }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        hint(projectErrorText(data, response.status));
        return;
      }
      toast(hasWorkspace ? "根目录已更新" : "工作区已设定");
      await loadProjectsSettings();
    } catch (error) {
      if (error.message !== "forbidden") hint(`没存成：${error.message}`);
    }
  };

  document.getElementById("workspace-pick")?.addEventListener("click", async () => {
    const chosen = await selectDirectory();
    if (!chosen) return; // 取消选择：保留原值
    if (input) input.value = chosen;
    syncDirty();
    save?.focus();
  });
  save?.addEventListener("click", () => void commit());
  input?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void commit();
  });
  input?.addEventListener("input", syncDirty);
  syncDirty();
}

/** 左目录一行（2026-12-13 A 版）：工作区根与每个活跃项目同一种行，整行可点。
 *  选中态 = 软底 + 左缘竖条（与插件页 / 工具页同构）；副行直接放主文件夹路径。
 *  行尾不再画「›」——点行只切右边详情、不跳页，箭头会误导。
 *  count > 1 才给小数字；单文件夹不出「1 个文件夹」，避开整列重复的噪声。 */
function projectDirRowMarkup({ key, name, sub, selected, mono = false, warn = false, count = 0, research = false }) {
  return `<button class="proj-dir-row${selected ? " is-selected" : ""}${warn ? " is-warn" : ""}"
    type="button" data-project-select="${attr(key)}" ${selected ? 'aria-current="true"' : ""}>
    ${folderSvg("proj-dir-icon")}
    <span class="proj-dir-main">
      <span class="proj-dir-name">
        <span class="proj-dir-name-text">${esc(name)}</span>
        ${research ? '<span class="proj-dir-badge">研究</span>' : ""}
        ${warn ? '<span class="proj-dir-badge is-warn">丢失</span>' : ""}
      </span>
      <span class="proj-dir-sub${mono ? " is-mono" : ""}" title="${attr(sub)}">${esc(sub)}</span>
    </span>
    ${count > 1 ? `<span class="proj-dir-n" title="${count} 个文件夹">${count}</span>` : ""}
  </button>`;
}

/** 项目设置页右详情的文件夹区**恒展开**（2026-12-14 用户拍板撤掉折叠入口）：
 *  项目一般只有一两个文件夹，折叠省不了空间还多一次点击；可折叠只留给归档页的项目卡
 *  （那里可能有几十个项目要扫读）。fold 结构与动画仍是同一套，只是这里没有 toggle、恒开。 */
function projectDetailMarkup(project) {
  const id = attr(project.id);
  const roots = Array.isArray(project.roots) ? project.roots : [];
  const count = roots.length;
  const primary = roots.find((root) => root.role === "primary") || roots[0] || null;
  const tags = [
    isResearchProject(project.id)
      ? '<span class="proj-tag is-research" title="本机界面标记，不影响项目本身">研究</span>'
      : "",
    project.exists === false ? '<span class="proj-tag is-warn">主文件夹丢失</span>' : "",
  ]
    .filter(Boolean)
    .join("");
  const rows = roots.map((root) => rootRowMarkup(id, root, false, count, { wb: true })).join("");
  return `<div class="proj-detail-inner" data-project-detail="${id}">
    <header class="proj-wb-head">
      <div class="proj-wb-head-main">
        <div class="proj-wb-titleline">
          <h3 class="proj-wb-title">${esc(project.name)}</h3>
          ${tags}
        </div>
        <div class="proj-wb-path">
          <span class="proj-wb-path-text is-mono" title="${attr(primary?.path || "")}">${primary ? esc(primary.path) : "—"}</span>
          ${
            primary
              ? `<button class="proj-wb-copy" type="button" title="复制主文件夹路径" aria-label="复制主文件夹路径" data-project-copy="${attr(primary.path)}">${copyPathSvg}</button>`
              : ""
          }
        </div>
      </div>
      <div class="proj-wb-tools">
        <button class="proj-wb-tool" type="button" data-project-action="rename"
                data-project-id="${id}" data-project-name="${attr(project.name)}">改名</button>
        <button class="proj-wb-tool is-danger" type="button" data-project-action="archive"
                data-project-id="${id}" data-project-name="${attr(project.name)}">归档</button>
        <button class="proj-row-more" type="button" aria-haspopup="menu" aria-expanded="false"
                aria-label="项目动作"
                data-project-menu data-project-id="${id}" data-project-name="${attr(project.name)}">⋯</button>
      </div>
    </header>
    <section class="proj-wb-sect">
      <div class="proj-wb-sect-head">
        <h4 class="proj-wb-sect-title">文件夹</h4>
        <span class="proj-wb-sect-count">${count}</span>
        <button class="btn-primary is-quiet proj-wb-addroot" type="button" data-project-action="add-root"
                data-project-id="${id}" data-project-name="${attr(project.name)}">＋ 添加文件夹</button>
      </div>
      ${projectRootsFoldMarkup(id, rows, true)}
      <div class="proj-card-hint" data-project-hint="${id}" hidden></div>
    </section>
  </div>`;
}

/** 归档项目行（2026-12-10 收口，只服务「会话」页的已归档项目目录）：
 *  默认只露一行——折叠箭头 + 项目名 + 主文件夹路径 + 文件夹数（>1）+ 主文件夹缺失提示
 *  + 恢复 + ⋯；文件夹行默认折叠，点箭头展开后才出现（归档态仍留「改路径」找回入口）。
 *  整个视图都是归档项目，不再重复「已归档」pill。 */
const expandedProjects = new Set();

/** 折叠箭头（有文件夹才出现；展开时由 CSS 旋转 90°）。 */
const projectToggleSvg =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';

/** 文件夹区开合结构（归档页项目卡与项目设置页右详情共用）：
 *  外层 .proj-roots-fold 只负责 grid-template-rows 1fr/0fr 过渡，
 *  .proj-roots-clip 是 min-height:0 + overflow:hidden 的裁切层；
 *  行仍直接挂在 .proj-roots 下，原有行样式与单行 33/67 布局不变。 */
function projectRootsFoldMarkup(projectId, rows, open) {
  return `<div class="proj-roots-fold${open ? "" : " is-closed"}" data-project-roots-fold="${attr(projectId)}">
    <div class="proj-roots-clip"><div class="proj-roots">${rows}</div></div>
  </div>`;
}

/** 只切当前项目的 fold 节点；首屏已按展开态渲染，点击才播过渡。
 *  展开 240ms 减速、收起 160ms 加速；reduced-motion 时 CSS 直切。 */
function applyProjectRootsOpen(button, open) {
  button.setAttribute("aria-expanded", String(open));
  button.setAttribute("aria-label", open ? "收起文件夹" : "展开文件夹");
  const fold = button.closest(".proj-card, .proj-detail-inner")?.querySelector(".proj-roots-fold");
  if (!fold) return;
  if (open) {
    // 先强制落一帧 0fr 再撤类，避免起始态被并进同一帧
    if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) void fold.offsetHeight;
    fold.classList.remove("is-closed");
  } else {
    fold.classList.add("is-closed");
  }
}

function projectCardMarkup(project) {
  const archived = Boolean(project.archived);
  const id = attr(project.id);
  const roots = Array.isArray(project.roots) ? project.roots : [];
  const count = roots.length;
  const primary = roots.find((root) => root.role === "primary") || roots[0] || null;
  const expanded = expandedProjects.has(project.id);
  const tags = [
    project.exists === false ? '<span class="pill-tag warn">主文件夹丢失</span>' : "",
    !archived && isResearchProject(project.id)
      ? '<span class="proj-tag is-research" title="本机界面标记，不影响项目本身">研究</span>'
      : "",
  ]
    .filter(Boolean)
    .join("");
  const rows = roots.map((root) => rootRowMarkup(id, root, archived, count)).join("");
  return `<div class="proj-card${archived ? " is-archived" : ""}" data-project-id="${id}">
    <div class="proj-card-main">
      <div class="proj-card-line">
        ${
          count
            ? `<button class="proj-card-toggle" type="button" aria-expanded="${expanded}"
                       aria-label="${expanded ? "收起文件夹" : "展开文件夹"}"
                       data-project-toggle="${id}">${projectToggleSvg}</button>`
            : ""
        }
        <span class="proj-card-title">${esc(project.name)}</span>
        ${
          primary
            ? `<span class="proj-card-path" title="${attr(primary.path)}">${esc(primary.path)}</span>`
            : ""
        }
        ${count > 1 ? `<span class="proj-card-count">${count} 个文件夹</span>` : ""}
        ${tags}
        <span class="proj-card-actions">
          ${
            archived
              ? `<button class="btn-primary is-quiet" type="button" data-project-action="restore" data-project-id="${id}">恢复</button>`
              : ""
          }
          <button class="proj-row-more" type="button" aria-haspopup="menu" aria-expanded="false"
                  aria-label="项目动作"
                  data-project-menu data-project-id="${id}" data-project-name="${attr(project.name)}"${
                    archived ? ' data-project-archived="1"' : ""
                  }>⋯</button>
        </span>
      </div>
      ${projectRootsFoldMarkup(id, rows, expanded)}
      <div class="proj-card-hint" data-project-hint="${id}" hidden></div>
    </div>
  </div>`;
}

/** 一行文件夹：主/附、名字、路径、行尾动作。
 *  主行只有一个 ⋯（改路径）；附加行多一个常驻「设为主」（切换主文件夹要靠它，藏进菜单里没人找得到），
 *  外加 ⋯（改路径 / 从项目移除）。
 *  options.wb（2026-12-13）：项目页右详情用——加文件夹图标、行内「设为主」收成文字钮；
 *  归档页仍用原样式。 */
function rootRowMarkup(projectId, root, archived, rootCount = 1, options = {}) {
  const primary = root.role === "primary";
  const missing = root.exists === false;
  const rid = attr(root.id);
  const promote =
    archived || primary
      ? ""
      : `<button class="btn-primary is-quiet" type="button" data-root-promote
                 data-project-id="${projectId}" data-root-id="${rid}" data-root-label="${attr(root.label)}"
                 title="之后新建的会话在这个文件夹里干活">设为主</button>`;
  // 归档态也留 ⋯（2026-12-08 项目重新定位）：归档页是找回项目的入口，
  // 只把菜单收成「改路径」一项，不给「从项目移除」；「设为主」仍不给（归档项目没有主次之分）。
  const more = `<button class="proj-row-more" type="button" aria-haspopup="menu" aria-expanded="false"
               aria-label="文件夹动作"
               data-root-menu data-project-id="${projectId}" data-root-id="${rid}" data-root-label="${attr(root.label)}"
               data-root-primary="${primary ? "1" : "0"}" data-root-count="${rootCount}"
               data-root-archived="${archived ? "1" : "0"}">⋯</button>`;
  return `<div class="proj-root-row${primary ? " is-primary" : ""}${missing ? " is-missing" : ""}${options.wb ? " is-wb" : ""}" data-root-row="${rid}">
    <span class="proj-root-label">
      ${options.wb ? folderSvg("proj-root-icon") : ""}
      <span class="proj-root-name" title="${attr(root.label)}">${esc(root.label)}</span>
      ${primary ? '<span class="proj-tag">主</span>' : ""}
      ${missing ? '<span class="pill-tag warn">不在了</span>' : ""}
    </span>
    <span class="proj-root-path is-mono${missing ? " is-missing" : ""}" title="${attr(root.path)}">${esc(root.path)}</span>
    <span class="proj-root-acts">${promote}${more}</span>
  </div>`;
}

/** 项目页 workbench（2026-12-13 A 版）：左目录 = 工作区根 + 活跃项目，右详情 = 选中项。
 *  归档项目不出现在这一页（2026-12-09 修订：也不再给「已归档 N」入口，归档管理仍在会话页）；
 *  待确认请求由 renderProposalList 单独画在左目录顶部。
 *  左列头部只给数量；“项目”标题已经在页面节头上，不重复第二遍。 */
function renderProjectList(workspace, projects) {
  const box = document.getElementById("project-list");
  const detail = document.getElementById("project-detail");
  if (!box || !detail) return;
  closeProjMenu();
  const all = Array.isArray(projects) ? projects : [];
  const active = all.filter((project) => !project.archived);
  const countNode = document.getElementById("project-count");
  if (countNode) countNode.textContent = String(active.length);

  // 选中态：保持当前选择；项目归档 / 被删后回落到第一个活跃项目，再退回工作区根。
  let selected = projectsView.selected;
  if (selected?.kind === "project" && !active.some((project) => project.id === selected.id)) {
    selected = null;
  }
  if (!selected) {
    selected = active.length ? { kind: "project", id: active[0].id } : { kind: "workspace" };
  }
  projectsView.selected = selected;

  const workspaceSelected = selected.kind === "workspace";
  const activeRows = active.map((project) => {
    const roots = Array.isArray(project.roots) ? project.roots : [];
    const primary = roots.find((root) => root.role === "primary") || roots[0] || null;
    return projectDirRowMarkup({
      key: project.id,
      name: project.name,
      sub: primary ? primary.path : "没有文件夹",
      selected: !workspaceSelected && selected.id === project.id,
      mono: true,
      warn: project.exists === false,
      count: roots.length,
      research: isResearchProject(project.id),
    });
  });
  box.innerHTML = [
    projectDirRowMarkup({
      key: "workspace",
      name: "工作区根目录",
      sub: workspace ? workspace.rootPath : "还没设置",
      selected: workspaceSelected,
      mono: true,
    }),
    active.length
      ? `<div class="proj-dir-label">活跃项目</div>${activeRows.join("")}`
      : `<div class="proj-dir-empty set-hint">还没有项目</div>`,
  ].join("");

  const current =
    selected.kind === "project" ? active.find((project) => project.id === selected.id) || null : null;
  detail.innerHTML = current ? projectDetailMarkup(current) : workspaceRowMarkup(workspace);

  for (const button of box.querySelectorAll("[data-project-select]")) {
    button.addEventListener("click", () => selectProjectDir(button.dataset.projectSelect || ""));
  }
  if (current) wireProjectActions(detail);
  else wireWorkspaceRow(workspace);
}

/** 切换左目录选中项：只按缓存重画，不重新请求（选中不该有网络往返）。
 *  右详情不是独立滚动（滚的是 `.set-scroll`）：新详情画好后，页面滚动位置能保持就保持。
 *  单入单出（2026-12-14）：默认只淡右详情；新详情更矮、页面滚不动那么远时升到整页淡出
 *  （swapRegionFade）——位置变化一律发生在不可见时。 */
function selectProjectDir(key) {
  if (!key) return;
  const next = key === "workspace" ? { kind: "workspace" } : { kind: "project", id: key };
  const current = projectsView.selected;
  if (current?.kind === next.kind && current?.id === next.id) return; // 点已选中的行不算切换
  const scroller = document.getElementById("settings-scroll");
  const detail = document.getElementById("project-detail");
  if (!scroller || !detail) {
    projectsView.selected = next;
    renderProjectList(projectsView.workspace, projectsView.projects);
    return;
  }
  // 左目录选中态当场换（右详情要到不可见时才换）。
  for (const row of document.querySelectorAll("#project-list [data-project-select]")) {
    row.classList.toggle("is-selected", row.dataset.projectSelect === key);
  }
  const before = scroller.scrollTop;
  const paint = () => {
    projectsView.selected = next;
    renderProjectList(projectsView.workspace, projectsView.projects);
    scroller.scrollTop = Math.min(before, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
  };
  const outsideMoves = () => {
    if (before <= 0) return false;
    // 同一个任务里「先画新详情量一次页面能滚多远、再画回旧的」：中间不经过绘制，用户看不到。
    const previous = projectsView.selected;
    projectsView.selected = next;
    renderProjectList(projectsView.workspace, projectsView.projects);
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    projectsView.selected = previous;
    renderProjectList(projectsView.workspace, projectsView.projects);
    scroller.scrollTop = before;
    return max < before;
  };
  swapRegionFade({ region: detail, root: el.settingsInner, moves: outsideMoves, swap: paint });
}

/* ── 行内 ⋯ 菜单（2026-11-14 按钮统一 B 版）───────────────
   每行只留一个 28×28 的 ⋯，动作收进菜单。菜单挂 document.body + position:fixed，
   跟侧栏文件夹浮卡同一个理由：卡片所在容器可能被 overflow 裁掉，挂在行内会被切。
   点外面 / Esc / 滚动 / 改尺寸都关，同一时刻只开一张。 */
let projMenuState = null;

function closeProjMenu() {
  const open = projMenuState;
  if (!open) return;
  projMenuState = null;
  open.anchor.setAttribute("aria-expanded", "false");
  document.removeEventListener("pointerdown", open.onDown, true);
  window.removeEventListener("keydown", open.onKey, true);
  window.removeEventListener("scroll", closeProjMenu, true);
  window.removeEventListener("resize", closeProjMenu);
  if (!open.node.isConnected) return;
  // 收起动画跑完再拔节点（2026-11-25，pop-anim.js）
  popAnimateOut(open.node).then(() => open.node.remove());
}

/** items: [{ label, action, danger?, separator?, kbd? }] */
function openProjMenu(anchor, items, onPick) {
  if (projMenuState?.anchor === anchor) {
    closeProjMenu();
    return;
  }
  closeProjMenu();
  const menu = document.createElement("div");
  menu.className = "proj-menu";
  menu.setAttribute("role", "menu");
  for (const item of items) {
    if (item.separator) {
      const sep = document.createElement("span");
      sep.className = "proj-menu-sep";
      menu.append(sep);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "proj-menu-item" + (item.danger ? " is-danger" : "");
    button.setAttribute("role", "menuitem");
    button.append(document.createTextNode(item.label));
    if (item.kbd) {
      const kbd = document.createElement("span");
      kbd.className = "proj-menu-kbd";
      kbd.textContent = item.kbd;
      button.append(kbd);
    }
    button.addEventListener("click", () => {
      closeProjMenu();
      onPick(item.action);
    });
    menu.append(button);
  }
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
  let top = rect.bottom + 6;
  if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  anchor.setAttribute("aria-expanded", "true");
  // 入场（2026-11-25）：append + 定位都完成后再跑，动画只动 opacity/transform
  popAnimateIn(menu);
  const onDown = (event) => {
    if (!menu.contains(event.target) && event.target !== anchor) closeProjMenu();
  };
  const onKey = (event) => {
    if (event.key !== "Escape") return;
    // 设置页自己也监听 Esc（返回上一级）：菜单先吃掉，别一按 Esc 就整页退出
    event.preventDefault();
    event.stopPropagation();
    closeProjMenu();
  };
  document.addEventListener("pointerdown", onDown, true);
  // window 捕获阶段：抢在设置页自己的 Esc（返回上一级）之前，菜单开着时 Esc 只关菜单
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("scroll", closeProjMenu, true);
  window.addEventListener("resize", closeProjMenu);
  projMenuState = { anchor, node: menu, onDown, onKey };
}

/** 项目卡片动作接线（项目页与归档页共用）：每次 innerHTML 重建后重新挂即可。
 *  `[data-project-action]` 是直接按钮（添加文件夹 / 恢复），
 *  `[data-project-menu]` 与 `[data-root-menu]` 是 ⋯ 菜单的入口，
 *  `[data-root-action]` 是编辑态的按钮（选择 / 核对 / 保存 / 取消）。 */
function wireProjectActions(box) {
  // 归档项目卡（默认折叠）用这套 fold；项目设置页右详情恒展开，没有 toggle。
  // 只切当前节点的 .is-closed / aria-expanded，不整页重画。
  for (const button of box.querySelectorAll("[data-project-toggle]")) {
    button.addEventListener("click", () => {
      const id = button.dataset.projectToggle || "";
      const next = button.getAttribute("aria-expanded") !== "true";
      applyProjectRootsOpen(button, next);
      if (next) expandedProjects.add(id);
      else expandedProjects.delete(id);
    });
  }
  for (const button of box.querySelectorAll("[data-project-action]")) {
    button.addEventListener("click", () => {
      const id = button.dataset.projectId || "";
      const name = button.dataset.projectName || "";
      switch (button.dataset.projectAction) {
        case "rename":
          openRenameProjectModal(id, name);
          break;
        case "archive":
          confirmArchiveProject(id, name);
          break;
        case "restore":
          void doProjectAction(id, "restore");
          break;
        case "delete":
          confirmDeleteProject(id, name);
          break;
        case "add-root":
          openAddRootModal(id, name);
          break;
      }
    });
  }
  for (const button of box.querySelectorAll("[data-project-menu]")) {
    button.addEventListener("click", () => {
      const id = button.dataset.projectId || "";
      const name = button.dataset.projectName || "";
      // 归档项目的 ⋯ 只留「删除登记」：恢复是常驻按钮，其余项目动作在归档态不适用。
      if (button.dataset.projectArchived === "1") {
        openProjMenu(button, [{ label: "删除登记", action: "delete", danger: true }], (action) => {
          if (action === "delete") confirmDeleteProject(id, name);
        });
        return;
      }
      openProjMenu(
        button,
        [
          {
            label: isResearchProject(id) ? "取消「研究」标记" : "标记为研究项目",
            action: "research",
          },
          // 合并（2026-11-25）：PROJECT_MERGE 关着时这一项不进菜单（后端不接，摆出来只会点了报错）
          ...(flagOn("PROJECT_MERGE")
            ? [{ label: "合并到另一个项目", action: "merge", separator: true }]
            : []),
        ],
        (action) => {
          if (action === "research") {
            const on = toggleResearchProject(id);
            void loadProjectsSettings();
            toast(on ? "已标记为研究项目（只在本机界面显示）" : "已取消研究标记");
          }
          if (action === "merge") void confirmMergeProject(id, name);
        },
      );
    });
  }
  // 复制主文件夹路径（2026-12-13）：图标钮，复制成功只回一句 toast；失败不打扰布局。
  for (const button of box.querySelectorAll("[data-project-copy]")) {
    button.addEventListener("click", async () => {
      const value = button.dataset.projectCopy || "";
      if (!value) return;
      try {
        await navigator.clipboard.writeText(value);
        toast("路径已复制");
      } catch {
        toast("复制失败");
      }
    });
  }
  for (const button of box.querySelectorAll("[data-root-menu]")) {
    button.addEventListener("click", () => {
      const projectId = button.dataset.projectId || "";
      const rootId = button.dataset.rootId || "";
      const label = button.dataset.rootLabel || "";
      const primary = button.dataset.rootPrimary === "1";
      const count = Number(button.dataset.rootCount) || 1;
      const archived = button.dataset.rootArchived === "1";
      const items = [{ label: "改路径", action: "path", kbd: "⏎" }];
      // 归档态菜单只留「改路径」：项目已归档，没有主次可切，也不该从这里移除文件夹
      if (!archived && !primary && count > 1) {
        items.push({ label: "从项目移除", action: "remove", separator: true, danger: true });
      }
      openProjMenu(button, items, (action) => {
        const row = button.closest(".proj-root-row");
        switch (action) {
          case "path":
            if (row) beginRootPathEdit(projectId, rootId, row);
            break;
          case "remove":
            confirmRemoveRoot(projectId, rootId, label);
            break;
        }
      });
    });
  }
  // 「设为主」是常驻按钮（切换主文件夹 = 之后新建会话落在哪个目录，不能藏）
  for (const button of box.querySelectorAll("[data-root-promote]")) {
    button.addEventListener("click", () => {
      void promoteRoot(button.dataset.projectId || "", button.dataset.rootId || "");
    });
  }
  for (const button of box.querySelectorAll("[data-root-action]")) {
    button.addEventListener("click", async () => {
      const projectId = button.dataset.projectId || "";
      const rootId = button.dataset.rootId || "";
      const row = button.closest(".proj-root-row");
      switch (button.dataset.rootAction) {
        case "cancel-path":
          // 归档页（设置「会话」子页）恢复的是归档列表，不能只刷项目页
          if (currentSettingsPage() === "chats") await loadArchivePage();
          else await loadProjectsSettings();
          break;
        case "pick-path":
          if (row) void pickRootPath(projectId, rootId, row);
          break;
        case "check-path":
          if (row) requestRootCheck(projectId, rootId, row);
          break;
        case "save-path":
          if (row) void saveRootPath(projectId, rootId, row);
          break;
      }
    });
  }
}

/** 项目卡片里的行内提示（每个项目一条，不必弹 toast 也能说清错在哪）。 */
function projectCardHint(projectId, text) {
  const node = document.querySelector(`[data-project-hint="${projectId}"]`);
  if (!node) return;
  node.textContent = text;
  node.classList.toggle("is-error", Boolean(text));
  node.hidden = !text;
}

/* ── 改路径的行内核对（2026-12-08 项目重新定位）──────────────
   保存前用登记时的 vcs/head 问服务端「新文件夹还是不是原来那个仓库」。
   核对只提示、不硬拦：只有 blocked（路径不存在 / 不可写 / 重叠）才禁用保存；
   端点关掉 / 网络失败 / Git 对不上都照常允许保存（方案决策 4、7）。 */
const ROOT_CHECK_TEXT = {
  same_repo: "已核对：同一 Git 仓库（登记时的提交仍在）",
  git_mismatch: "Git 历史对不上：找不到登记时的提交，请确认没选错项目",
  not_git: "这个文件夹不是 Git 仓库，无法核对，请自行确认",
  no_git_record: "登记时没有 Git 提交可核对，请自行确认",
  same_path: "路径没有变化",
};

/** 每个编辑行的核对状态只挂在这个行节点上（WeakMap），不进全局 state；重渲染即回收。 */
const rootPathChecks = new WeakMap();

function rootPathCheckState(row) {
  let state = rootPathChecks.get(row);
  if (!state) {
    state = {
      seq: 0, // 只认最后一次请求，旧响应直接丢
      requestedPath: "", // 正在查 / 已查过的路径，同一路径不重复请求
      checkedPath: "", // 已出结果的路径
      verdict: "",
      blockedMessage: "",
      pending: null, // 保存前要等的那次核对
    };
    rootPathChecks.set(row, state);
  }
  return state;
}

/** 编辑框下面那一行小字：普通结果走 .is-info，blocked 用默认错误色并禁用保存。 */
function rootPathCheckHint(row, text, blocked = false) {
  const node = row.querySelector("[data-root-check]");
  if (node) {
    node.textContent = text;
    node.classList.toggle("is-info", Boolean(text) && !blocked);
    node.hidden = !text;
  }
  const save = row.querySelector('[data-root-action="save-path"]');
  if (save) save.disabled = blocked;
}

/** 调 check-path 核对当前输入；只读端点，不落库、不动磁盘。 */
async function checkRootPath(projectId, rootId, row, options = {}) {
  if (!row.isConnected) return;
  const input = row.querySelector("input");
  const value = String(input?.value || "").trim();
  const state = rootPathCheckState(row);
  if (!value) {
    state.seq += 1;
    state.requestedPath = "";
    state.checkedPath = "";
    state.verdict = "";
    state.blockedMessage = "";
    state.pending = null;
    rootPathCheckHint(row, "");
    return;
  }
  // 同一路径已经查过 / 正在查就不再发第二次（选目录后的强制核对除外）
  if (!options.force && state.requestedPath === value) return;

  const seq = ++state.seq;
  state.requestedPath = value;
  state.checkedPath = "";
  state.verdict = "";
  state.blockedMessage = "";
  rootPathCheckHint(row, "");

  const task = (async () => {
    try {
      const response = await request(
        `/api/v1/projects/${encodeURIComponent(projectId)}/roots/${encodeURIComponent(rootId)}/check-path`,
        { method: "POST", body: JSON.stringify({ path: value }) },
      );
      const data = await response.json().catch(() => ({}));
      if (seq !== state.seq || !row.isConnected) return;
      if (!response.ok) {
        // 开关关掉（404）/ 端点异常：核对降级，不显示结果，保存照常可用
        state.requestedPath = "";
        return;
      }
      const check = data?.check || {};
      const verdict = typeof check.verdict === "string" ? check.verdict : "";
      state.checkedPath = value;
      state.verdict = verdict;
      if (verdict === "blocked") {
        state.blockedMessage = String(check.blocked?.message || "").trim();
        rootPathCheckHint(row, state.blockedMessage, true);
        return;
      }
      rootPathCheckHint(row, ROOT_CHECK_TEXT[verdict] || "");
    } catch (error) {
      if (seq !== state.seq) return;
      // 网络失败 / 令牌被拒同样降级：不显示核对结果，保存照常可用（下次还能重查）
      state.requestedPath = "";
      if (error.message === "forbidden") return;
    }
  })();
  state.pending = task;
  await task;
  if (state.pending === task) state.pending = null;
}

/** 点「核对」：强制重查当前路径，但不跟失焦刚发起的那次抢跑（同路径有在途请求就等它）。 */
function requestRootCheck(projectId, rootId, row) {
  const input = row.querySelector("input");
  const value = String(input?.value || "").trim();
  const state = rootPathCheckState(row);
  if (state.pending && state.requestedPath === value) return;
  void checkRootPath(projectId, rootId, row, { force: true });
}

/** 桌面壳里选目录：选完填进输入框，立刻核对（没壳时按钮不渲染）。 */
async function pickRootPath(projectId, rootId, row) {
  const input = row.querySelector("input");
  const chosen = await selectDirectory();
  if (!chosen) {
    input?.focus();
    return;
  }
  if (input) {
    input.value = chosen;
    input.focus();
  }
  await checkRootPath(projectId, rootId, row, { force: true });
}

/** 「改路径」：把这一行的路径换成输入框，并把行尾的 ⋯ 换成「选择 / 核对 / 保存 / 取消」。
 *  平时不摆一堆输入框——路径只是只读文本，改的时候才切换到编辑态（2026-11-13 定稿）。
 *  2026-11-14：编辑态那一列要装按钮，所以给行加 `is-editing`（列宽交给 CSS 改）。
 *  2026-12-08：加「选择」与核对结果行；结果放在输入框正下方，不另起卡片。 */
function beginRootPathEdit(projectId, rootId, row) {
  closeProjMenu();
  const cell = row.querySelector(".proj-root-path");
  if (!cell) return;
  const editor = document.createElement("div");
  // 单行文件夹行里，编辑器仍占「路径」那一列（第二列）
  editor.className = "proj-root-path-edit";
  const input = document.createElement("input");
  input.className = "set-input is-mono proj-path-input is-inline";
  input.type = "text";
  input.spellcheck = false;
  // hover-tip.js 启动后会把原生 title 收编成 data-tip 并删掉 title（2026-11-14 口径）；
  // 两个都读，保证「改路径」在任何收编时序下都能拿到当前路径。
  input.value = cell.getAttribute("data-tip") || cell.getAttribute("title") || "";
  input.setAttribute("aria-label", "文件夹路径");
  const checkLine = document.createElement("div");
  checkLine.className = "proj-card-hint";
  checkLine.setAttribute("data-root-check", "");
  checkLine.hidden = true;
  editor.append(input, checkLine);
  cell.replaceWith(editor);
  const acts = row.querySelector(".proj-root-acts");
  if (acts) {
    acts.innerHTML = `${inShell() ? `<button class="ghost is-mini" type="button" data-root-action="pick-path" data-project-id="${attr(projectId)}" data-root-id="${attr(rootId)}">选择</button>` : ""}
      <button class="ghost is-mini" type="button" data-root-action="check-path" data-project-id="${attr(projectId)}" data-root-id="${attr(rootId)}">核对</button>
      <button class="btn-primary is-quiet" type="button" data-root-action="save-path" data-project-id="${attr(projectId)}" data-root-id="${attr(rootId)}">保存</button>
      <button class="ghost" type="button" data-root-action="cancel-path">取消</button>`;
    wireProjectActions(acts);
  }
  row.classList.add("is-editing");
  const state = rootPathCheckState(row);
  // 改一个字就作废旧结果：保存恢复可用，等下一次失焦 / 选择后再核对
  input.addEventListener("input", () => {
    state.seq += 1;
    state.requestedPath = "";
    state.checkedPath = "";
    state.verdict = "";
    state.blockedMessage = "";
    state.pending = null;
    rootPathCheckHint(row, "");
  });
  // 失焦核对；点「选择」「取消」造成的失焦不算（选完会强制核对，取消无需核对）
  input.addEventListener("blur", (event) => {
    const action = event.relatedTarget?.dataset?.rootAction;
    if (action === "pick-path" || action === "cancel-path") return;
    void checkRootPath(projectId, rootId, row);
  });
  input.focus();
  input.select();
}

/** 改某个文件夹的路径（只改登记，不动磁盘）。 */
async function saveRootPath(projectId, rootId, row) {
  const input = row.querySelector("input");
  const value = String(input?.value || "").trim();
  if (!value) {
    projectCardHint(projectId, "填一个绝对路径。");
    input?.focus();
    return;
  }
  const state = rootPathCheckState(row);
  // 失焦触发的核对还没回来：等它（不重复发请求），blocked 才拦
  if (state.pending) await state.pending;
  if (state.verdict === "blocked" && state.checkedPath === value) {
    rootPathCheckHint(row, state.blockedMessage, true);
    input?.focus();
    return;
  }
  projectCardHint(projectId, "");
  try {
    const response = await request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/roots/${encodeURIComponent(rootId)}`,
      { method: "PATCH", body: JSON.stringify({ path: value }) },
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      projectCardHint(projectId, projectErrorText(data, response.status));
      return;
    }
    toast("文件夹路径已更新");
    // 归档页（设置「会话」子页）刷新的是归档卡片，活跃项目页刷新项目列表
    if (currentSettingsPage() === "chats") await loadArchivePage();
    else await loadProjectsSettings();
  } catch (error) {
    if (error.message !== "forbidden") projectCardHint(projectId, `没存成：${error.message}`);
  }
}

/** 设为主文件夹：只影响之后新建的会话，老会话留在原地（方案 D2）。 */
async function promoteRoot(projectId, rootId) {
  try {
    const response = await request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/roots/${encodeURIComponent(rootId)}/promote`,
      { method: "POST" },
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      projectCardHint(projectId, projectErrorText(data, response.status));
      return;
    }
    toast("已设为主文件夹：之后新建的会话落在它这里，老会话留在原地");
    await loadProjectsSettings();
    void refreshProjectPill();
  } catch (error) {
    if (error.message !== "forbidden") projectCardHint(projectId, `没成功：${error.message}`);
  }
}

/** 移除文件夹（二次确认）：只删登记，磁盘不动。 */
function confirmRemoveRoot(projectId, rootId, label) {
  openModal("移除文件夹", (body) => {
    body.innerHTML = `
      <p class="modal-desc">从项目里移除「${esc(label || "这个文件夹")}」的登记。<b>磁盘上的目录和文件不动</b>；这个项目里已经建好的会话也不受影响。</p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="modal-danger" type="button" id="root-remove-confirm">移除</button>
      </div>`;
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
    body.querySelector("#root-remove-confirm")?.addEventListener("click", async () => {
      try {
        const response = await request(
          `/api/v1/projects/${encodeURIComponent(projectId)}/roots/${encodeURIComponent(rootId)}`,
          { method: "DELETE" },
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          toast(projectErrorText(data, response.status));
          return;
        }
        closeModal();
        toast("文件夹已从项目里移除");
        await loadProjectsSettings();
        void refreshProjectPill();
      } catch (error) {
        if (error.message !== "forbidden") toast(`没成功：${error.message}`);
      }
    });
  });
}

/** 给项目再加一个文件夹（绝对路径；附加文件夹不做 `@别名` 改写）。 */
function openAddRootModal(projectId, projectName) {
  openModal("添加文件夹", (body) => {
    body.innerHTML = `
      <p class="modal-desc">给「${esc(projectName)}」再加一个文件夹。填<b>绝对路径</b>（目录先在资源管理器里建好）。相对路径只以主文件夹为基准，附加文件夹一律写绝对路径。</p>
      <label class="modal-field">
        <span>文件夹路径</span>
        <div class="proj-add-row">
          <input class="modal-input is-mono" id="root-add-path" type="text" spellcheck="false" placeholder="例如：<lifediary 手机仓>" />
          ${inShell() ? '<button class="ghost" type="button" id="root-add-pick">选择</button>' : ""}
        </div>
      </label>
      <label class="modal-field">
        <span>显示名（可留空）</span>
        <input class="modal-input" id="root-add-label" type="text" placeholder="默认用目录名" />
      </label>
      <p class="modal-hint" id="root-add-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="btn-primary" type="button" id="root-add-confirm">添加</button>
      </div>`;
    const pathInput = body.querySelector("#root-add-path");
    const labelInput = body.querySelector("#root-add-label");
    const hint = body.querySelector("#root-add-hint");
    const show = (text) => {
      hint.textContent = text;
      hint.hidden = !text;
    };
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
    body.querySelector("#root-add-pick")?.addEventListener("click", async () => {
      const chosen = await selectDirectory();
      if (!chosen) return;
      pathInput.value = chosen;
      show("");
    });
    body.querySelector("#root-add-confirm")?.addEventListener("click", async () => {
      const value = String(pathInput?.value || "").trim();
      if (!value) {
        show("填一个绝对路径，或者点「选择」。");
        pathInput?.focus();
        return;
      }
      show("");
      const payload = { path: value };
      const label = String(labelInput?.value || "").trim();
      if (label) payload.label = label;
      try {
        const response = await request(
          `/api/v1/projects/${encodeURIComponent(projectId)}/roots`,
          { method: "POST", body: JSON.stringify(payload) },
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          show(projectErrorText(data, response.status));
          return;
        }
        closeModal();
        toast("文件夹已加进项目");
        await loadProjectsSettings();
        void refreshProjectPill();
      } catch (error) {
        if (error.message !== "forbidden") show(`没成功：${error.message}`);
      }
    });
    pathInput?.focus();
  });
}

/** 项目恢复后的刷新（归档走确认弹窗，这里只处理恢复）。
 *  项目页与归档页共用：按当前设置子页决定刷新哪一份数据。 */
async function doProjectAction(id, action) {
  try {
    const response = await request(`/api/v1/projects/${encodeURIComponent(id)}/${action}`, {
      method: "POST",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(projectErrorText(data, response.status));
      return;
    }
    // 恢复项目只恢复登记；归档是独立动作，会话要单独恢复（方案 §5）
    toast(
      action === "restore"
        ? "项目已恢复；它的会话仍在归档里，需要单独恢复"
        : "已更新",
    );
    // 归档管理 2026-11-18 并进会话页：归档列表的刷新守卫跟着改认 chats
    if (currentSettingsPage() === "chats") await loadArchivePage();
    else await loadProjectsSettings();
    void loadChats();
  } catch (error) {
    if (error.message !== "forbidden") toast(`没成功：${error.message}`);
  }
}

/** 归档项目确认（2026-11-12 归档模块）：软退场，只从列表和派活里收起；
 *  磁盘、历史任务、历史会话都不动；这个项目下新建的会话会一起归档。 */
function confirmArchiveProject(id, name) {
  openModal("归档项目", (body) => {
    // 「新建的会话会一起归档」只在 PROJECT_ARCHIVE_CHATS 开着时成立（2026-11-25）；
    // 关着时删掉这半句，别写一句后端不会做的事。
    const chatsNote = flagOn("PROJECT_ARCHIVE_CHATS") ? "这个项目下新建的会话会一起归档；" : "";
    body.innerHTML = `
      <p class="modal-desc">归档「${esc(name)}」后，它会从项目列表和派活选择里收起。<b>磁盘上的目录和文件不动</b>；历史任务和会话都还在。${chatsNote}更早的会话没有项目归属，仍留在列表里。之后可以在「归档」里恢复项目，会话要单独恢复。</p>
      <p class="modal-hint" id="proj-archive-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="modal-danger" type="button" id="proj-archive-confirm">归档项目</button>
      </div>`;
    const hint = body.querySelector("#proj-archive-hint");
    const confirm = body.querySelector("#proj-archive-confirm");
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
    confirm?.addEventListener("click", async () => {
      if (confirm.disabled) return;
      confirm.disabled = true;
      try {
        const response = await request(`/api/v1/projects/${encodeURIComponent(id)}/archive`, {
          method: "POST",
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          setModalHint(hint, projectErrorText(data, response.status));
          confirm.disabled = false;
          return;
        }
        closeModal();
        // archivedChats 为 0 时别假装有会话被一起归档（旧会话没有项目归属，本来就不会动）
        const archivedChats = Number(data.archivedChats) || 0;
        toast(
          archivedChats > 0
            ? `项目已归档，${archivedChats} 个会话一起归档`
            : "项目已归档（磁盘目录保留）",
        );
        // 归档管理 2026-11-18 并进会话页：归档列表的刷新守卫跟着改认 chats
    if (currentSettingsPage() === "chats") await loadArchivePage();
        else await loadProjectsSettings();
        void loadChats();
      } catch (error) {
        if (error.message === "forbidden") {
          closeModal();
          return;
        }
        setModalHint(hint, `没归档成：${error.message}`);
        confirm.disabled = false;
      }
    });
  });
}

/** 删除项目登记确认（2026-11-15；入口只在归档页——活跃项目没有删除，先归档再删）：
 *  只删 SQLite 里的登记行，永久不可恢复；磁盘目录一根手指不动；记忆一条不删；
 *  挂着这个项目的执事由后端一并解除挂载（响应带回条数）。
 *  历史会话不删，留在归档里分组「项目已删除」。 */
function confirmDeleteProject(id, name) {
  openModal("删除项目登记", (body) => {
    body.innerHTML = `
      <p class="modal-desc">永久删除「${esc(name)}」的<b>登记</b>。<b>磁盘上的目录和文件不动</b>；历史会话不删，留在归档里（分组「项目已删除」）。挂着这个项目的执事会一并解除挂载。<b>登记删了不可恢复</b>——重新登记同一个目录会是一个新项目。</p>
      <div class="modal-field"><span>这个项目的记忆</span>
        <select class="modal-input" id="proj-delete-memory">
          <option value="keep">保留（成为孤儿记忆，之后可再迁走）</option>
          <option value="archive">一并封存（不删，只是不再出现）</option>
          <option value="move">迁移到另一个范围</option>
        </select>
      </div>
      <select class="modal-input" id="proj-delete-target" hidden></select>
      <p class="modal-hint" id="proj-delete-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="modal-danger" type="button" id="proj-delete-confirm">删除登记</button>
      </div>`;
    const hint = body.querySelector("#proj-delete-hint");
    const confirm = body.querySelector("#proj-delete-confirm");
    const memorySelect = body.querySelector("#proj-delete-memory");
    const targetSelect = body.querySelector("#proj-delete-target");
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);

    // 选「迁移」时才去读目标清单（少打一次请求；读失败也让用户能退回保留/封存）
    memorySelect?.addEventListener("change", async () => {
      if (!targetSelect) return;
      if (memorySelect.value !== "move") {
        targetSelect.hidden = true;
        return;
      }
      targetSelect.hidden = false;
      targetSelect.innerHTML = `<option value="">正在读取…</option>`;
      try {
        const response = await request("/api/v1/projects", { cache: "no-store" });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.message || String(response.status));
        const rows = (Array.isArray(data.projects) ? data.projects : []).filter((project) => project.id !== id);
        targetSelect.innerHTML = [
          `<option value="global">我的记忆（全局）</option>`,
          ...rows.map(
            (project) => `<option value="${attr(`project:${project.id}`)}">${esc(project.name)}</option>`,
          ),
        ].join("");
      } catch (error) {
        targetSelect.innerHTML = `<option value="">读不到项目列表</option>`;
        setModalHint(hint, `读不到项目列表：${error.message}`);
      }
    });

    confirm?.addEventListener("click", async () => {
      if (confirm.disabled) return;
      const memory = memorySelect?.value || "keep";
      const into = targetSelect?.value || "";
      if (memory === "move" && !into) {
        setModalHint(hint, "先选一个迁移目标（项目或我的记忆）");
        return;
      }
      confirm.disabled = true;
      try {
        const query = new URLSearchParams({ memory });
        if (memory === "move") query.set("into", into);
        const response = await request(
          `/api/v1/projects/${encodeURIComponent(id)}?${query.toString()}`,
          { method: "DELETE" },
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          setModalHint(hint, projectErrorText(data, response.status));
          confirm.disabled = false;
          return;
        }
        closeModal();
        const detached = Number(data.detachedPartners) || 0;
        const moved = Number(data.memory?.records) || 0;
        const memoryNote =
          memory === "move"
            ? `记忆已迁移 ${moved} 条`
            : memory === "archive"
              ? "记忆已封存"
              : "记忆保留为孤儿";
        toast(
          detached > 0
            ? `登记已删除，${detached} 个执事解除挂载（磁盘保留）· ${memoryNote}`
            : `登记已删除（磁盘保留）· ${memoryNote}`,
        );
        // 入口只在归档页，但接线函数两页共用：按当前页刷新对应那份数据
        // 归档管理 2026-11-18 并进会话页：归档列表的刷新守卫跟着改认 chats
    if (currentSettingsPage() === "chats") await loadArchivePage();
        else await loadProjectsSettings();
        void refreshProjectPill();
      } catch (error) {
        if (error.message === "forbidden") {
          closeModal();
          return;
        }
        setModalHint(hint, `没删成：${error.message}`);
        confirm.disabled = false;
      }
    });
  });
}

/**
 * 合并项目（2026-11-17 项目合并与记忆迁移）：把当前项目并进另一个**活**项目。
 *
 * 服务端顺序是「先搬后删」，跨库无事务；失败可能部分完成，但搬的动作幂等，
 * 再点一次就能补齐。界面把这一点如实写在弹窗里（不假装是原子的）。
 */
async function confirmMergeProject(id, name) {
  let targets = [];
  try {
    const response = await request("/api/v1/projects", { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || String(response.status));
    targets = (Array.isArray(data.projects) ? data.projects : []).filter((project) => project.id !== id);
  } catch (error) {
    toast(`读不到项目列表：${error.message}`);
    return;
  }
  if (targets.length === 0) {
    toast("没有别的项目可以合并（先建一个目标项目）");
    return;
  }
  openModal("合并项目", (body) => {
    body.innerHTML = `
      <p class="modal-desc">把「${esc(name)}」并进另一个项目：<b>文件夹登记、会话归属、执事挂载、记忆全部转过去，然后删掉这个项目的登记</b>。磁盘目录一个都不动。</p>
      <p class="modal-hint">跨三个库执行，不是一次原子操作；万一中途失败，再点一次就能补齐（已经搬过的不会重复搬）。</p>
      <div class="modal-field"><span>并进</span>
        <select class="modal-input" id="proj-merge-target">
          ${targets
            .map((project) => `<option value="${attr(project.id)}">${esc(project.name)}</option>`)
            .join("")}
        </select>
      </div>
      <p class="modal-hint" id="proj-merge-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="modal-danger" type="button" id="proj-merge-confirm">合并</button>
      </div>`;
    const hint = body.querySelector("#proj-merge-hint");
    const confirm = body.querySelector("#proj-merge-confirm");
    const select = body.querySelector("#proj-merge-target");
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);
    confirm?.addEventListener("click", async () => {
      if (confirm.disabled) return;
      const into = select?.value || "";
      if (!into) return;
      confirm.disabled = true;
      confirm.textContent = "合并中…";
      try {
        const response = await request(`/api/v1/projects/${encodeURIComponent(id)}/merge`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ into }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          setModalHint(hint, projectErrorText(data, response.status));
          confirm.disabled = false;
          confirm.textContent = "合并";
          return;
        }
        closeModal();
        toast(
          `已合并：文件夹 ${Number(data.rootsMoved) || 0} 个、会话 ${Number(data.chatsRebound) || 0} 条、记忆 ${Number(data.memory?.records) || 0} 条`,
        );
        // 归档管理 2026-11-18 并进会话页：归档列表的刷新守卫跟着改认 chats
    if (currentSettingsPage() === "chats") await loadArchivePage();
        else await loadProjectsSettings();
        void refreshProjectPill();
      } catch (error) {
        if (error.message === "forbidden") {
          closeModal();
          return;
        }
        setModalHint(hint, `没合并成：${error.message}`);
        confirm.disabled = false;
        confirm.textContent = "合并";
      }
    });
  });
}


export { PROJECT_ERROR_TEXT, beginRootPathEdit, confirmArchiveProject, confirmDeleteProject, closeProjMenu, confirmRemoveRoot, doProjectAction, loadProjectsSettings, openAddRootModal, openProjMenu, projectCardHint, projectCardMarkup, projectErrorText, promoteRoot, renderProjectList, rootRowMarkup, saveRootPath, settingsWorkspace, wireProjectActions, wireWorkspaceRow, workspaceRowMarkup };
