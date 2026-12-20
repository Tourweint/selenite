/**
 * composer 加号菜单
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { addBrowserFiles, addImageFiles, captureScreenshot, clearPendingAttachments, closeLightbox, pickFiles } from "./attachments.js";
// 会话画板（2026-11-17）：能力投影决定顶栏入口挂不挂；这里只做一次同步
import { syncChatMapEntry } from "./chat-map.js";
// 工作归属标签（2026-11-18）：能力投影关着时收起输入框左下角的只读标签
import { syncChatProjectPill } from "./chat-project.js";
import { syncEditEntry } from "./chat-thread.js";
import { busyWhenSteerDefault, followUp, send, syncSendEnabled } from "./composer-send.js";
// composer 草稿缓存（2026-12-06）：主输入框的恢复 / 防抖保存挂在这里，
// 切会话（chat-open）与发送成功清草稿（composer-send）共用同一个 controller。
import { chatDraftKey, draftsEnabled, mainDrafts, pruneDrafts } from "./composer-drafts.js";
import { el } from "./dom.js";
import { closeGroupSettingsDrawer, groupSettingsOpen } from "./groups-settings.js";
// 目标模式（2026-11-25）：目标弹层里的状态行与动作按钮；服务端 GOAL_MODE 关着时整段不出
import { goalActionFor, goalStatusText, postGoalAction } from "./goal-status.js";
// 阶段 4.1 目标与里程碑（2026-12-20）：目标弹层里的里程碑折叠区（能力开且已有目标才渲染）
import { milestoneSectionVisible } from "./milestone-view.js";
import { mountMilestonePanel } from "./milestones.js";
import { closeModelMenu } from "./hover-tip.js";
import { esc } from "./markdown.js";
import { request } from "./net.js";
import { closeProjectMenu, setModalHint } from "./project-modal.js";
import { closeRailCards } from "./rail-card.js";
import { currentRoute, currentTicketId, go } from "./route.js";
import { closeChatSettings, csResolveTarget } from "./settings-drawer.js";
import { closeMenu, toggleSidebar } from "./shell.js";
import { closeSkillSuggest, refreshSkillSuggest } from "./skill-picker.js";
import { closeSkillSelects } from "./skills-list.js";
import { findSlashCommand, runSlashCommand } from "./slash-commands.js";
import { state } from "./state.js";
import { isTaskConversation } from "./task-thread.js";
import { KEY_SEND } from "./theme.js";
import { steerIntoTurn } from "./turn-reconcile.js";
import { closeModal, closePopover, modalOpen, nativeScreenshotReady, openModal, openPopover, popoverOpen, toast } from "./ui-atoms.js";

/* ── 加号菜单（2026-11-13，抄 ZCode/cindy 的 composer「+」）────────────
   菜单项按能力现渲染：截图只在壳的原生截图可用、或 getDisplayMedia 存在时出现；「新建目标」只在有执事身份
   （总管 / 执事会话）时出现，普通助手会话没有目标位。菜单向上弹，复用 composer-pop 动效。 */

const PLUS_ICONS = {
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/>',
  monitor:
    '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
  target:
    '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
};

function plusMenuItem(icon, label, onClick) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "plus-item";
  item.setAttribute("role", "menuitem");
  item.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg><span></span>`;
  item.querySelector("span").textContent = label;
  item.addEventListener("click", onClick);
  return item;
}

function renderPlusMenu() {
  const menu = el.composerPlusMenu;
  if (!menu) return;
  menu.replaceChildren();
  menu.append(
    plusMenuItem(PLUS_ICONS.file, "添加图片或文件", () => {
      closePlusMenu();
      void pickFiles();
    }),
  );
  // 截图（2026-11-25）：壳的原生截图工具可用、或浏览器有 getDisplayMedia，二者之一就显示
  const nativeShot = nativeScreenshotReady();
  if (nativeShot || navigator.mediaDevices?.getDisplayMedia) {
    menu.append(
      plusMenuItem(PLUS_ICONS.monitor, "截图", () => {
        closePlusMenu();
        void captureScreenshot();
      }),
    );
  }
  if (csResolveTarget()) {
    const sep = document.createElement("div");
    sep.className = "plus-sep";
    menu.append(sep);
    menu.append(
      plusMenuItem(PLUS_ICONS.target, "新建目标", () => {
        closePlusMenu();
        void openGoalDialog();
      }),
    );
  }
}

function closePlusMenu() {
  if (el.composerPlusMenu) closePopover(el.composerPlusMenu, el.composerAdd);
}

function togglePlusMenu() {
  if (popoverOpen(el.composerPlusMenu)) {
    closePlusMenu();
    return;
  }
  if (!state.capabilities.attachments) {
    toast("附件已在服务端关闭（AGENT_ATTACHMENTS=false）");
    return;
  }
  renderPlusMenu();
  openPopover(el.composerPlusMenu, el.composerAdd);
}

/** 新建目标（抄 cindy：+ → 新建目标，输入框里已有的文字作默认目标）。
 *  initialGoal 由 /goal 命令传入；不传时仍读输入框（原行为）。 */
async function openGoalDialog(initialGoal) {
  const target = csResolveTarget();
  if (!target) {
    toast("普通助手会话没有目标位，到总管或执事会话里设");
    return;
  }
  let current = "";
  // 目标状态（2026-11-25 目标模式）：服务端 GOAL_MODE 关着时详情不带 goal 字段，一直是 null
  let goalState = null;
  try {
    const response = await request(`/api/v1/partners/${encodeURIComponent(target)}`, {
      cache: "no-store",
    });
    if (response.ok) {
      const data = await response.json().catch(() => ({}));
      current = String(data.currentGoal || "");
      goalState = data.goal ?? null;
    }
  } catch {
    // 读不到就按空目标打开；保存仍走同一个 PATCH
  }
  const draft = typeof initialGoal === "string" ? initialGoal.trim() : el.input.value.trim();
  const owner =
    state.partners.find((item) => item.id === target)?.name ||
    (target === "chief" ? "总管" : "这个执事");

  openModal("新建目标", (body) => {
    body.innerHTML = `
      <p class="modal-desc">写给「${esc(owner)}」这一阵要奔的方向。保存后每轮都会带上，下一轮起生效。</p>
      <div class="modal-field">
        <span>目标</span>
        <textarea class="modal-input" id="goal-input" rows="4" maxlength="1000"
                  style="height:auto;min-height:96px;padding:10px;line-height:1.6;resize:vertical"
                  placeholder="例：这个月把日记 v2 的提醒链路跑通，先不碰其他需求。"></textarea>
      </div>
      <p class="modal-hint" id="goal-status" hidden></p>
      <div id="goal-milestones"></div>
      <p class="modal-hint" id="goal-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="ghost" type="button" id="goal-clear">清除目标</button>
        <button class="ghost" type="button" id="goal-action" hidden></button>
        <button class="modal-primary" type="button" id="goal-save">保存</button>
      </div>`;

    const input = body.querySelector("#goal-input");
    const hint = body.querySelector("#goal-hint");
    const save = body.querySelector("#goal-save");
    const clear = body.querySelector("#goal-clear");
    // 目标模式（2026-11-25）：有状态才出状态行；按钮按状态换文案（开始 / 暂停 / 继续 / 撤销完成）。
    const statusLine = body.querySelector("#goal-status");
    const action = body.querySelector("#goal-action");
    const renderGoalState = () => {
      const next = goalState ? goalActionFor(goalState) : null;
      statusLine.hidden = !goalState;
      statusLine.textContent = goalState ? goalStatusText(goalState) : "";
      action.hidden = !next;
      action.textContent = next ? next.label : "";
    };
    renderGoalState();
    action.addEventListener("click", async () => {
      const next = goalState ? goalActionFor(goalState) : null;
      if (!next || action.disabled) return;
      action.disabled = true;
      hint.classList.remove("is-error");
      hint.textContent = "处理中…";
      try {
        goalState = await postGoalAction(target, next);
        renderGoalState();
        hint.textContent = "";
        toast(next.toast);
      } catch (error) {
        if (error.message === "forbidden") return;
        setModalHint(hint, `没做成：${error.message}`);
      } finally {
        action.disabled = false;
      }
    });
    input.value = current || draft;
    const milestonesBox = body.querySelector("#goal-milestones");
    if (milestonesBox) {
      if (milestoneSectionVisible(state.capabilities, current)) {
        mountMilestonePanel(milestonesBox, { partnerId: target });
      } else {
        milestonesBox.hidden = true;
      }
    }
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", closeModal);

    const submit = async (goal) => {
      if (save.disabled) return;
      save.disabled = true;
      clear.disabled = true;
      hint.classList.remove("is-error");
      hint.textContent = "保存中…";
      try {
        const response = await request(`/api/v1/partners/${encodeURIComponent(target)}`, {
          method: "PATCH",
          body: JSON.stringify({ currentGoal: goal || null }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          setModalHint(hint, data.message || data.error || `没存成：HTTP ${response.status}`);
          save.disabled = false;
          clear.disabled = false;
          return;
        }
        // 目标来自输入框草稿且保存成功：把草稿清掉，别让它连着下一句一起发出去
        if (!current && draft && goal) {
          // 草稿已作为目标保存：输入框和草稿一起清，别让它连着下一句再发一遍。
          mainDrafts.clearIfMatches(mainDraftKey(), draft);
          el.input.value = "";
          resize();
          syncSendEnabled();
        }
        const cached = state.partners.find((item) => item.id === target);
        if (cached) cached.currentGoal = data.currentGoal ?? goal ?? null;
        closeModal();
        toast(goal ? "目标已保存，下一轮起生效" : "目标已清除");
      } catch (error) {
        if (error.message === "forbidden") return;
        setModalHint(hint, `没存成：${error.message}`);
        save.disabled = false;
        clear.disabled = false;
      }
    };

    save.addEventListener("click", () => void submit(input.value.trim()));
    clear.addEventListener("click", () => void submit(""));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void submit(input.value.trim());
      }
    });
  });
}

el.composerAdd?.addEventListener("click", () => togglePlusMenu());

el.composerFile?.addEventListener("change", () => {
  const files = el.composerFile.files ? [...el.composerFile.files] : [];
  el.composerFile.value = "";
  void addBrowserFiles(files);
});

// 粘贴图片：输入框里 Ctrl+V 直接进待发条（截图文是最常用的入口；只有这一条路内联）
el.input.addEventListener("paste", (event) => {
  const items = event.clipboardData?.items;
  if (!items) return;
  const files = [];
  for (const item of items) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file && file.type.startsWith("image/")) files.push(file);
  }
  if (!files.length) return;
  event.preventDefault();
  void addImageFiles(files);
});

// 拖拽：整个 composer 是投放区（只拦 dragover 才收得到 drop）；拖入按「选文件」处理 → 上传
el.composer.addEventListener("dragover", (event) => {
  if (!state.capabilities.attachments) return;
  if (!event.dataTransfer?.types?.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
});
el.composer.addEventListener("drop", (event) => {
  if (!state.capabilities.attachments) return;
  const files = event.dataTransfer?.files ? [...event.dataTransfer.files] : [];
  if (!files.length) return;
  event.preventDefault();
  void addBrowserFiles(files);
});

/**
 * 能力投影（2026-11-08 4a）：GET /agent/policy 顺带带回 `attachments` / `editResend`。
 * 关着就把入口**收掉**（而不是点了再报错）；拉不到按默认开处理，不因为一次网络抖动
 * 把功能藏起来。
 *
 * 2026-11-08 扫尾批 8c：顺带读审批形态（`approvalMode`）。`blocking` = 旧的 120s 阻塞，
 * 卡片保留倒计时；缺省 `async` = 等待态落库，卡片显示「等待处理」、不显示倒计时。
 */
async function loadCapabilities() {
  try {
    const response = await request("/api/v1/agent/policy", { cache: "no-store" });
    if (!response.ok) return;
    const data = await response.json();
    state.capabilities.attachments = data.attachments !== false;
    // 2026-11-13：任意文件（路径引用）与浏览器上传入口；关着时只剩图片内联
    state.capabilities.fileAttachments = data.fileAttachments !== false;
    state.capabilities.editResend = data.editResend !== false;
    state.capabilities.approvalMode = data.approvalMode === "blocking" ? "blocking" : "async";
    // 会话画板（2026-11-17）：缺字段按开处理（老服务端不挡）
    state.capabilities.chatMap = data.chatMap !== false;
    // 工作归属标签（2026-11-18）：缺字段按开处理
    state.capabilities.chatProjectLabel = data.chatProjectLabel !== false;
    // 任务会话身份（2026-12-08）：false = 空白任务页回到借总管壳；缺字段按开
    state.capabilities.chatKindTask = data.chatKindTask !== false;
    // 新建任务选工人与模型（2026-12-08）：false = 不渲染执行器 chip；缺字段按开
    state.capabilities.taskExecutorPicker = data.taskExecutorPicker !== false;
    // 阶段 2.7 自动拆解（2026-12-20）：false = 不渲染「拆解」chip、草稿里的
    // splitMode / splitSuggestionId 被忽略并清理（composer-send 直走原建单分支）。
    state.capabilities.splitSuggest = data.splitSuggest !== false;
    // 阶段 2.6 任务模板（2026-12-20）：false = 不渲染模板 chip / 管理入口、草稿里的
    // templateId / templateApplicationId 被忽略并清理；缺字段按开。
    state.capabilities.taskTemplates = data.taskTemplates !== false;
    // 阶段 2.3 验收检查（2026-12-20，默认关）：只有服务端显式 true 才渲染卡片/按钮。
    state.capabilities.acceptanceInspector = data.acceptanceInspector === true;
    // 阶段 4.3 复盘与改进（2026-12-20）：false = 隐藏复盘入口；缺字段按开。
    state.capabilities.retrospective = data.retrospective !== false;
    // 阶段 4.1 目标与里程碑（2026-12-20）：只有服务端显式 true 才渲染里程碑区（默认关）。
    state.capabilities.milestones = data.milestones === true;
    window.dispatchEvent(new Event("capabilitieschange"));
    // 分支按钮（2026-11-25）：同一条能力投影，缺字段按开处理
    state.capabilities.chatBranch = data.chatBranch !== false;
    // 群头像 / 群附件（2026-12-07）：缺字段按开处理，老服务端不挡
    state.capabilities.groupAvatar = data.groupAvatar !== false;
    state.capabilities.groupAttachments = data.groupAttachments !== false;
  } catch {
    return;
  }
  // 回滚（CHAT_KIND_TASK=false）：本地可能还留着任务草稿，不能继续按 task 身份显示；
  // 退回总管新对话（startNewChat 内部会清掉草稿）。正常开时这里什么都不做。
  if (state.capabilities.chatKindTask === false && state.draftTask) {
    void import("./chat-open.js").then((module) => {
      if (state.draftTask) module.startNewChat("chief");
    });
  }
  syncChatMapEntry();
  syncChatProjectPill();
  if (el.composerAdd) el.composerAdd.hidden = !state.capabilities.attachments;
  // 群加号不再跟附件能力隐藏（2026-12-08）：@ 点名已收进菜单，隐藏入口等于把点名也关掉；
  // 附件关着时由 renderGroupPlusMenu 只隐藏「添加图片或文件」项。
  // 文件附件关着：选择器退回只认图片（老行为），不让用户选完才报错
  for (const input of [el.composerFile, el.groupFile]) {
    if (!input) continue;
    if (state.capabilities.fileAttachments) input.removeAttribute("accept");
    else input.setAttribute("accept", "image/*");
  }
  if (!state.capabilities.attachments) clearPendingAttachments();
  // 已经渲染出来的分支按钮跟着投影走一次（关着就收起，别留一个点了没用的图标）；
  // 之后新消息由 chat-thread.js 的 canBranchHere() 自己判，这里不再跟。
  for (const button of document.querySelectorAll(".branch-btn")) {
    button.hidden = !state.capabilities.chatBranch;
  }
  syncEditEntry();
}

// pill 在右组（D2），不能再用 .composer-tools 判内外：按触发 pill 和菜单自己判
document.addEventListener("click", (event) => {
  if (!event.target.closest("#model-pill") && !event.target.closest("#model-menu")) closeModelMenu();
  // 加号菜单（2026-11-13）：触发钮和菜单自己都算里面，点外面才收
  if (!event.target.closest("#composer-add") && !event.target.closest("#composer-plus-menu")) {
    closePlusMenu();
  }
  // 抽屉主选模型弹层（2026-11-08）：点外收起（元素随抽屉重渲，每次现查现判）
  const csPick = document.getElementById("cs-primary-menu");
  if (csPick && !csPick.hidden && !event.target.closest(".cs-model-pick")) {
    closePopover(csPick, document.getElementById("cs-primary-trigger"));
  }
  // 设置 → 模型的「更换」弹层（2026-11-12）：触发钮与弹层同属 .mdl-wrap，
  // 点卡片/弹层里的任何位置都不收，点外面才收。
  const mdlMenu = document.getElementById("mdl-menu");
  if (mdlMenu && !mdlMenu.hidden && !event.target.closest(".mdl-wrap")) {
    closePopover(mdlMenu, document.getElementById("mdl-change"));
  }
  // 技能页筛选/排序下拉（2026-11-13 二轮）：点外面收
  if (!event.target.closest(".sk-select")) closeSkillSelects();
  // 项目弹层与轨道悬停卡：触发钮和卡片自己都算里面，点外才收（2026-11-13）
  if (
    !event.target.closest("#proj-pill") &&
    !event.target.closest("#rail-proj") &&
    !event.target.closest("#proj-menu")
  ) {
    closeProjectMenu();
  }
  // 轨道悬停卡：整个轨道 + 所有悬停卡都算里面。2026-11-13 轨道对齐后卡从两张变五张，
  // 原来只白名单 groups/partners 的写法会让点「对话 / 总管」时把刚开的卡立刻收掉。
  if (!event.target.closest("#side-rail") && !event.target.closest(".proj-pop")) {
    closeRailCards();
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  // 输入法豁免： composing 中 / keyCode 229（安卓输入法）的 Esc 不当关闭用
  if (event.isComposing || event.keyCode === 229) return;
  // 大图查看（2026-11-08）：它压在页面最上层，先关它
  if (el.lightbox && !el.lightbox.hidden) {
    event.stopImmediatePropagation();
    closeLightbox();
    return;
  }
  // 模态在最上层：先关它，别同时把下面的弹层/路由也收掉。
  // stopImmediatePropagation 是给 reduced-motion 的：没有动画时 modalOpen()
  // 立刻变 false，第二个全局 Esc 监听会以为是普通返回。
  if (modalOpen()) {
    event.stopImmediatePropagation();
    closeModal();
    return;
  }
  // 群设置抽屉压在群会话页上：先关抽屉，别把路由带回列表
  if (groupSettingsOpen()) {
    event.stopImmediatePropagation();
    closeGroupSettingsDrawer();
    return;
  }
  // 抽屉主选模型弹层开着：先收它，抽屉留着（同一优先级思路：先收最上层）
  const csPick = document.getElementById("cs-primary-menu");
  if (csPick && !csPick.hidden) {
    closePopover(csPick, document.getElementById("cs-primary-trigger"));
    return;
  }
  // 设置 → 模型的「更换」弹层同样先收（2026-11-12）
  const mdlMenu = document.getElementById("mdl-menu");
  if (mdlMenu && !mdlMenu.hidden) {
    closePopover(mdlMenu, document.getElementById("mdl-change"));
    return;
  }
  // 技能页筛选/排序下拉：先收它（在模型菜单之前，别同时收两层）
  if (document.querySelector(".sk-select-menu:not([hidden])")) {
    closeSkillSelects();
    return;
  }
  closeModelMenu();
  closePlusMenu();
  closeChatSettings();
  closeProjectMenu();
  closeRailCards();
});

/** 插话意图（2026-11-07 消息即引导）：keydown 置位、submit 消费一次。 */
let steerNextSubmit = false;

el.composer.addEventListener("submit", (event) => {
  event.preventDefault();
  // 提交时的草稿 key：异步发送期间可能新建会话拿到 id，清草稿仍按提交这一刻算。
  const draftKey = mainDraftKey();
  // 先把当前文字落盘并取消待执行的防抖：紧接着会清空输入框，不能让旧定时器把草稿写成空。
  mainDrafts.flush();
  // 插话意图先消费（2026-11-07 修）：放回 text 判空之后的话，Ctrl+Enter 对着
  // 空输入框按下时标志会残留，下一次普通发送就被误当成插话
  const steer = steerNextSubmit;
  steerNextSubmit = false;
  const text = el.input.value.trim();
  // 附件条（2026-11-08 4a 图片；2026-11-13 文件）：纯附件消息允许，判空要把两者都算进去
  const images = state.pendingImages.slice();
  const files = state.pendingFiles.slice();
  if (!text && !images.length && !files.length) return;
  // 斜杠命令（2026-12-01 从「只认 /compact」升级为注册表）：名字在 slash-commands.js 里
  // 才当命令，不进消息、不进历史；其余文字原样当参数（/compact [说明]、/init [说明]…）。
  // 名字不在表里的（含技能斜杠）照常当普通消息发——服务端会把技能手册注入那一轮。
  const commandMatch = /^\/([a-z][a-z0-9-_]*)(?:\s+([\s\S]*))?$/i.exec(text);
  if (commandMatch && findSlashCommand(commandMatch[1])) {
    if (images.length || files.length) {
      toast("命令不能带附件");
      return;
    }
    el.input.value = "";
    // 命令已提交（输入被消费掉）：草稿跟着清；命令本身失败也不会把命令名留成草稿。
    mainDrafts.clearIfMatches(draftKey, text);
    // 鼠标点发送时面板可能还开着（键盘回车会先被面板截走做补全）：清输入不会触发 input，
    // 这里显式收掉，免得命令跑完了屏上还挂着一张旧候选单。
    closeSkillSuggest();
    resize();
    void runSlashCommand(commandMatch[1].toLowerCase(), commandMatch[2] || "");
    return;
  }
  // 忙时投递（2026-11-07 消息即引导；2026-11-19 插话统一改缺省）：
  //   默认（插件卡「忙时消息」开）= 插话，带 whenBusy=steer 直接投到正在跑的这一轮；
  //   插件卡切「排队」      = 旧行为，带 whenBusy=followUp 交给服务端落 durable（下一轮的指令）。
  //   Ctrl/⌘+Enter 保留不删：忙时显式指定插话（与默认档同义的快捷键）。
  // 两条都只走纯文本（附件只在空闲时发，附件先留在条上）。
  if (state.sending) {
    if (images.length || files.length) {
      toast("附件消息要等这一轮结束再发");
      return;
    }
    el.input.value = "";
    resize();
    void (async () => {
      // 插话意图（Ctrl/⌘+Enter）优先；普通 Enter 读插件卡档位（缺省插话）。
      // 只有服务端受理（返回 true）才清草稿；没发出去的那句由各分支放回输入框。
      let ok = false;
      if (steer || (await busyWhenSteerDefault())) ok = await steerIntoTurn(text);
      else ok = await followUp(text);
      if (ok) mainDrafts.clearIfMatches(draftKey, text);
    })();
    return;
  }
  // 任务线程先只收文字（2026-11-22）：附件不进池票面，也不伪造进专线。
  if (isTaskConversation(state.conversationId) && (images.length || files.length)) {
    toast("任务线程先只发文字");
    return;
  }
  // 空白任务页（2026-12-05 新建任务去弹窗）：建单结果只有一条文字正文，附件没有落点。
  // 拦在清输入框之前——文字与附件都留在条上，不静默丢。
  if (state.draftTask && (images.length || files.length)) {
    toast("新建任务先只发文字：第一条消息就是任务要求");
    return;
  }
  el.input.value = "";
  resize();
  clearPendingAttachments();
  void send(text, images, files);
});

el.input.addEventListener("input", () => {
  resize();
  syncSendEnabled();
  // 技能斜杠选择器（2026-11-09）：输入「/xxx」时弹可用技能单
  void refreshSkillSuggest();
});

el.input.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  const modSend = localStorage.getItem(KEY_SEND) === "mod-enter";
  const withMod = event.metaKey || event.ctrlKey;
  // 插话快路（2026-11-07 消息即引导）：忙时 Ctrl/⌘+Enter **一律**是插话。
  // 它不受"发送快捷键"设置影响——那是"怎么把这句话变成一轮"的偏好，
  // 而插话是"把这句话塞进正在跑的那一轮"，两件事。
  // 这条必须排在前面的原因：Enter 模式下的发送条件是"不带修饰键"，
  // 若按那个条件判，带 Ctrl 的按键会被直接放行成换行，插话永远进不去（实测踩过）。
  if (state.sending && withMod && !event.shiftKey) {
    event.preventDefault();
    steerNextSubmit = true;
    el.composer.requestSubmit();
    return;
  }
  // Enter 模式：不带修饰键就发送（Shift 仍是换行）；Ctrl+Enter 模式：必须带修饰键。
  if (modSend ? withMod : !event.shiftKey && !withMod) {
    event.preventDefault();
    steerNextSubmit = false;
    el.composer.requestSubmit();
  }
});

// 全局快捷键：跟大多数桌面 Agent 一致
document.addEventListener("keydown", (event) => {
  const mod = event.metaKey || event.ctrlKey;
  if (!mod) {
    if (event.key === "Escape") {
      // 模态的 Esc 由上一处监听处理；这里别再顺手退回设置/任务页
      if (modalOpen()) return;
      if (!el.menuPop.hidden) closeMenu();
      else if (currentRoute() === "settings") go("chat");
      else if (currentRoute() === "search") go("chat");
      else if (currentRoute() === "tasks") {
        // 详情先退回看板，再按一次才回对话；跟设置页的返回逻辑一致
        if (currentTicketId()) go("tasks");
        else go("chat");
      } else if (currentRoute() === "group") {
        // 列表页已删（2026-12-07）：群会话按 Esc 直接回主对话。
        go("chat");
      }
    }
    return;
  }
  if (event.key.toLowerCase() === "k") {
    event.preventDefault();
    // 普通助手（worker）2026-11-23 退役：Ctrl+K 从「新建助手对话」改成「新建任务」（派给池）。
    void openNewTask();
  } else if (event.key === ",") {
    event.preventDefault();
    go("settings");
  } else if (event.key.toLowerCase() === "b") {
    event.preventDefault();
    toggleSidebar();
  }
});

/** 输入栏学 ZCode（2026-11-11）：打字/换行/粘贴实时长高——原来只在发送清空后重算，
 *  打字过程中永远一行；上限交给 CSS 的 max-height: 200px，超出内部滚动。 */
function resize() {
  el.input.style.height = "auto";
  el.input.style.height = `${Math.min(el.input.scrollHeight, 200)}px`;
}
el.input.addEventListener("input", resize);
// 草稿可能在对话页隐藏时恢复（刷新落在设置页），当时量不到 scrollHeight；
// 回到对话页 input 重新获得焦点时补一次高度，避免恢复出 0 高度的输入框。
el.input.addEventListener("focus", resize);

/** 主输入框当前上下文 key：会话 / 伙伴 / 任务 / 新会话共用一套规则（见 composer-drafts.js）。 */
function mainDraftKey() {
  return chatDraftKey({
    conversationId: state.conversationId,
    chatKind: state.chatKind,
    draftTask: Boolean(state.draftTask),
  });
}

mainDrafts.attach({
  input: el.input,
  getKey: mainDraftKey,
  onRestore: () => {
    // 隐藏时不量高度（display:none 下 scrollHeight 为 0），等 focus 时再补。
    if (el.input.offsetParent !== null) resize();
    syncSendEnabled();
    // 切走上下文时，旧输入框上的技能 / 斜杠候选已经过时，收掉。
    closeSkillSuggest();
  },
});
// 启动时先清超过 30 天 / 损坏 / 空正文的草稿，再恢复首屏上下文；
// 开关关着就别动存储。
if (draftsEnabled()) pruneDrafts();
// 首屏恢复：有落盘会话就按会话 key，没有就是 new:chief / new:worker。
mainDrafts.switchTo(mainDraftKey());

/** 停止当前这一轮：人的明确意图（跟客户端断开是两回事） */
async function stopStreaming() {
  if (!state.conversationId) return;
  state.stopRequested = true;
  try {
    await request(`/api/v1/agent/chat/${encodeURIComponent(state.conversationId)}/stop`, {
      method: "POST",
    });
  } catch {
    /* 停不下来也别拦着用户 */
  }
}

// 流式时按钮是「停止」：拦下表单提交，改走停止接口
el.send.addEventListener("click", (event) => {
  if (!state.sending) return;
  event.preventDefault();
  void stopStreaming();
});

el.newChat?.addEventListener("click", () => {
  void openNewTask();
});

/** 「新建」唯一语义（2026-11-23）：建一张派给池的票；2026-12-05 起先进空白任务页。 */
async function openNewTask() {
  const module = await import("./tasks-create.js");
  void module.openNewTask();
}

// 代码块复制（批次一）：事件挂在 thread 上，消息增删不用重挂；
// 读 pre 的 innerText，流式中也能复制到当前最新的文本
el.thread.addEventListener("click", async (event) => {
  const button = event.target.closest(".code-copy");
  if (!button) return;
  const pre = button.parentElement?.querySelector("pre.code");
  if (!pre) return;
  try {
    await navigator.clipboard.writeText(pre.innerText);
    button.textContent = "已复制";
  } catch {
    button.textContent = "复制失败";
  }
  setTimeout(() => {
    button.textContent = "复制";
  }, 1500);
});

export { PLUS_ICONS, closePlusMenu, loadCapabilities, openGoalDialog, plusMenuItem, renderPlusMenu, resize, steerNextSubmit, stopStreaming, togglePlusMenu };
