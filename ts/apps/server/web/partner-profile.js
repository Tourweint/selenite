/**
 * 二级页 · 人设（C 版，2026-11-14）
 *
 * 用户口径：「改人设」不该是一张要塞下所有东西的弹窗——一个同事有一整套档案：
 * 它是谁、岗位怎么定、会什么。所以从「设置 → 人设」的卡片点进去 = 换一页，
 * 面包屑回得去，一页从上往下看全。入口仍是 #/settings/partners/<id>。
 *
 * 三段与数据来源（全部已有端点，零新接口）：
 *   人设：GET /partners/:id（soul/soulVersion/avatar/name/domain）→ 一次 PATCH 打包存
 *   人格：GET/PUT /partners/:id/persona（2026-11-14 批1：预设 + 八个开关 + 静态内容）
 *   岗位：PUT /partners/:id/contract（版本化）+ PATCH currentGoal
 *        （接派单卡 2026-11-15 退役：领域这套没用起来；机制与 env 总闸不动，想找回走 PATCH；
 *        diary 字段随日记功能线退役 2026-11-26）
 *   能力：mountChainEditor（备选链）+ routines 列表/新建 + skills 只读
 *   偏好读取（2026-11-23 从「注入 → 偏好」搬来）：GET /agent/user-profile 取总闸与本人状态，
 *        PUT /agent/user-profile/agents/:id 即时落库（不进页面草稿）；正文仍在注入 → 偏好改。
 *
 * 草稿（2026-12-18 统一保存条）：身份字段、人格模块 / 子开关、右栏内联口吻 / 在乎什么 / 处境 /
 *    契约 / 目标、开场问候、纪律七节、负责项目都只在内存改草稿；底部 #pf-savebar 统一保存 / 撤销，
 *    离开页面（beforeunload / setRouteGuard / pfPromptLeave）以统一 pageDirty 拦截。
 *
 * 刻意不做：不在这一页做删除执事（列表页才有）、不把记忆的增删搬来（设置 → 注入 → 索引是唯一真相）、
 * 不再显示这个人的履历 / 记忆（统一去设置 → 注入 → 索引看）。
 */

import { paintAvatar } from "./avatar.js";
import { swapFade, swapRegionFade } from "./content-swap.js";
import { el } from "./dom.js";
// 目标模式（2026-11-25）：当前目标弹层里的状态行与动作按钮；服务端 GOAL_MODE 关着时整段不出
import { goalActionFor, goalStatusText, postGoalAction } from "./goal-status.js";
// 阶段 4.1 目标与里程碑（2026-12-20）：岗位卡「当前目标」下的里程碑折叠区
import { milestoneSectionVisible } from "./milestone-view.js";
import { mountMilestonePanel } from "./milestones.js";
import { chevSvg } from "./icons.js";
import { attr, esc } from "./markdown.js";
import { request } from "./net.js";
import { openSecMenu } from "./sec-menu.js";
import { openAvatarPanel } from "./partner-editor.js";
import { PT_STATUS, ptTogglePartner } from "./partner-modals.js";
import { ptRenderRoutineList, ptRoutineFormMarkup, ptWireRoutineForm } from "./partner-routines.js";
import { loadRoster, openChiefChat, syncChiefAvatar } from "./partners-status.js";
import { openCreateSkillModal } from "./skills-modals.js";
import { setModalHint } from "./project-modal.js";
import { mountSegmented, switchMarkup, syncSegmented } from "./settings-atoms.js";
import { CS_CONTRACT_TEMPLATE } from "./settings-contract.js";
import { openScheduledTaskModal } from "./settings-reminders.js";
import { csLoadProfileSkills, csProfileWhen } from "./settings-employee.js";
import { mountChainEditor } from "./settings-model.js";
import { applyRoute, setRouteGuard } from "./route.js";
import { state } from "./state.js";
import { showRollbackOffer } from "./soul-rollback.js";
import { closeModal, openConfirm, openModal, toast } from "./ui-atoms.js";

/* 领域标签的服务端口径（companion-api.ts PATCH）：小写 ASCII + 连字符。
   前端先拦一道，不然用户按旧 placeholder 填「写作」会拿到一句 400。 */
const PF_NAME_LIMIT = 40;

/* ── 人格模块（2026-11-14 员工人格模块 · 批1 / 批2 / 批3）────────────────
 *
 * 一个员工 = 必选核心（身份 / 数据红线 / 教诲通道，不可关）+ 可开关模块。
 * 批1 八个模块、批2 三个活模块、批3 学习 / 主动性 / 人设库；解释文字不常驻（data-tip），
 * 预设三选一 = 一键填开关；开关改完立即 PUT，不回滚草稿（与会话设置里的开关同款）。 */

const PF_PERSONA_MODULES = [
  { id: "expression", name: "口吻", tip: "说话风格、句长、口癖、忌用语、示例对话、开场白。填了才进提示词。", editable: "style" },
  { id: "values", name: "在乎什么", tip: "他在乎什么、守什么底线、怕什么、喜欢和厌恶什么。", editable: "values" },
  { id: "scenario", name: "处境", tip: "眼下在忙什么、知识边界（知道什么 / 不知道什么）、和别人的关系。", editable: "scenario" },
  { id: "contract", name: "岗位契约", tip: "职责范围、决策分级、验收标准、汇报对象（人设页「岗位」那张卡）。" },
  { id: "discipline", name: "纪律", tip: "验证铁律、裁决口径、干活期间的安静、提问纪律。主人数据红线不受这个开关影响。" },
  { id: "goal", name: "当前目标", tip: "这一阵在奔什么（人设页「岗位」里的那行）。" },
  { id: "workHistory", name: "履历摘要", tip: "近 10 单完成 / 失败 / 中止的条数，挂在在办段末尾。" },
  { id: "currentWork", name: "在办状态", tip: "在办的单、等你批的、最近一单结果。" },
  // 批2 活模块（2026-11-15）：关 = 不注入、停止更新，已有内容保留（重开即回）。
  { id: "impression", name: "印象", tip: "他对你和群里同事的印象，以及「关系温度」五档。结算时只从真发生过的事提炼。", living: "impression" },
  { id: "mood", name: "心情", tip: "此刻状态 + 近况一句。规则可见（被谢 → 愉悦、连败 → 低落、久无单 → 平静），可手改。", living: "mood" },
  { id: "heart", name: "内心生活", tip: "他的日记、周报末尾那句「他自己的话」、成长笔记与愿望。成长笔记永不回写人设。", living: "heart" },
  // 批3（2026-11-15）：学习只落规则与 ≤40 字例句，不进日志 / 导出。
  { id: "learning", name: "学习", tip: "学主人说话习惯与黑话；只存提炼后的规则和 ≤40 字短例句，不进日志 / 导出。", learning: true },
  // 主动性 = 只做追问（2026-11-15 用户口径：挂念拆出去独立成卡，两个开关不许并排）。
  { id: "proactivity", name: "主动性", tip: "回话末尾可以自然追问一句。只加这一句提示，不新起调度、不自己找时机。", proactive: true },
  { id: "profiles", name: "人设库", tip: "存整套人格快照（≤5 份），一键切回；应用快照不会改人设正文（SOUL）。", profiles: true },
];

/* 预设默认表（2026-11-16 草稿模式）：与服务端 partner-persona.ts 的 `PERSONA_PRESETS` 同步。
   为什么前端也要一份：点预设必须先把开关画出来，不能等保存才看到结果；服务端仍是最终口径
   （保存时按最终开关表推导 preset）。改服务端那张表时，这里同步改。
   2026-11-28：左栏的预设条撤掉了，这张表只留 `pfDerivePreset` 推导 `persona.preset` 用。 */
const PF_PERSONA_PRESET_MODULES = {
  work: {
    expression: false, values: false, scenario: false,
    contract: true, discipline: true, goal: true,
    workHistory: true, currentWork: true,
    impression: false, mood: false, heart: false,
    learning: false, proactivity: false, profiles: false,
  },
  companion: {
    expression: true, values: true, scenario: true,
    contract: false, discipline: false, goal: true,
    workHistory: false, currentWork: false,
    impression: true, mood: true, heart: true,
    learning: false, proactivity: false, profiles: false,
  },
  allrounder: {
    expression: true, values: true, scenario: true,
    contract: true, discipline: true, goal: true,
    workHistory: true, currentWork: true,
    impression: true, mood: true, heart: true,
    learning: false, proactivity: false, profiles: false,
  },
  apprentice: {
    expression: true, values: false, scenario: false,
    contract: false, discipline: false, goal: false,
    workHistory: true, currentWork: true,
    impression: false, mood: false, heart: false,
    learning: true, proactivity: true, profiles: true,
  },
  custom: {
    expression: false, values: false, scenario: false,
    contract: false, discipline: false, goal: false,
    workHistory: false, currentWork: false,
    impression: false, mood: false, heart: false,
    learning: false, proactivity: false, profiles: false,
  },
};

/** 预设推导只比较这 12 个（履历 / 在办固定注入，不参与）——与服务端口径一致。 */
const PF_PERSONA_PRESET_MATCH_IDS = PF_PERSONA_MODULES
  .map((module) => module.id)
  .filter((id) => id !== "workHistory" && id !== "currentWork");

/** 按最终开关表推导预设名（与服务端 `derivePresetFromModules` 同一口径）。 */
function pfDerivePreset(modules) {
  for (const preset of ["work", "companion", "allrounder", "apprentice"]) {
    const table = PF_PERSONA_PRESET_MODULES[preset];
    if (PF_PERSONA_PRESET_MATCH_IDS.every((id) => (modules?.[id] === true) === (table[id] === true))) {
      return preset;
    }
  }
  return "custom";
}

/* 当前详情页的未保存守卫（2026-11-16）：给 route.js 与 beforeunload 共用。
   页面重新渲染会换一个新的；放行导航时守卫自己清空。 */
let activeProfileGuard = null;
let pfLeavePromptOpen = false;

/* 刷新 / 关窗：浏览器自己的确认框（文字不可定制），只有草稿脏的时候才拦。
   页面内切路由由 route.js 的 setRouteGuard + 「保存并退出」弹层负责。 */
window.addEventListener("beforeunload", (event) => {
  if (!activeProfileGuard?.isDirty()) return;
  event.preventDefault();
  event.returnValue = "";
});


/* 静态模块编辑弹层的字段表：上限数字与 shared 的 PARTNER_PERSONA_LIMITS 对齐，
   服务端仍会二次校验（前端只是先拦，避免填完才被打回）。 */
const PF_PERSONA_EDITORS = {
  style: {
    title: "口吻",
    layout: "voice",
    fields: [
      { key: "speakStyle", label: "说话风格", kind: "textarea", limit: 300, rows: 4, hint: "他怎么开口：先给结论还是先铺垫、用不用比喻、句子多克制。空着这一条就不进提示词；可以写两三句，越具体越像他。" },
      { key: "sentenceLength", label: "句子长度", kind: "select", options: ["不限", "短", "中", "长"], hint: "偏好短句还是长句，只是给模型的倾向，不是硬截断；「不限」= 不额外约束。" },
      { key: "catchphrases", label: "口癖", kind: "rows", max: 8, each: 24, chips: true, hint: "他常挂嘴边的口头禅，最多 8 条、每条 ≤24 字；会按「口癖」原样进提示词。" },
      { key: "taboos", label: "忌用语", kind: "rows", max: 6, each: 48, chips: true, hint: "他绝对不会说的词或腔调，最多 6 条、每条 ≤48 字；进提示词时按「忌用语」列出。" },
      { key: "exampleDialogues", label: "示例对话", kind: "rows", max: 3, each: 400, multiline: true, hint: "最能定口吻的锚：照抄一问一答，最多 3 段、每段 ≤400 字；模型会照着这个语气说话。" },
      { key: "altStyle", label: "备用风格", kind: "textarea", limit: 300, rows: 2, hint: "什么时候换成另一种说法（比如下班后、哄人时）。填了它，下面的「切换概率」才有意义。" },
      { key: "switchProbability", label: "切换概率", kind: "number", min: 0, max: 100, hint: "用备用风格的概率，0–100。只在填了备用风格后生效；没填就按默认。" },
      { key: "emojiHabit", label: "表情习惯", kind: "text", limit: 80, hint: "用不用表情、用哪几个、放句尾还是句首。例：最多句尾一个「。」。" },
      { key: "openingLine", label: "开场白", kind: "text", limit: 120, hint: "他说话时的起头习惯：写一句他每次开口会怎么起头（例：先说「我来了」再进正题）。这是常驻在人设里的风格规则，不是左边「开场问候」——开场问候是新建执事后第一次打开专线时，服务端另起一条隐藏会话跑的一次性请求。" },
    ],
  },
  values: {
    title: "在乎什么",
    layout: "stacked",
    main: ["cares", "bottomLines"],
    more: ["fears", "likes", "dislikes", "motivator", "valueKeywords"],
    fields: [
      { key: "cares", label: "在乎什么", kind: "textarea", limit: 200, rows: 2, hint: "他真正在乎什么、愿意为什么花时间。写两三件具体的事，比写价值观名词有用。" },
      { key: "bottomLines", label: "底线", kind: "textarea", limit: 200, rows: 2, hint: "他不会做的事（底线）。违反时会直接拒绝，而不是绕过去。" },
      { key: "fears", label: "怕什么", kind: "text", limit: 120, hint: "他的软肋、怕的东西，可以写小事（怕被否定、怕冷场）。" },
      { key: "likes", label: "喜好", kind: "lines", max: 10, each: 30, chips: true, hint: "他喜欢的具体东西，最多 10 条、每条 ≤30 字。" },
      { key: "dislikes", label: "厌恶", kind: "lines", max: 10, each: 30, chips: true, hint: "他厌恶的东西，最多 10 条、每条 ≤30 字。" },
      { key: "motivator", label: "来劲的事", kind: "text", limit: 100, hint: "什么事会让他来劲、主动多做一步。" },
      { key: "valueKeywords", label: "关键词", kind: "keywords", max: 3, each: 8, chips: true, hint: "三个词概括他的底色，最多 3 个、每个 ≤8 字；会作为关键词进提示词。" },
    ],
  },
  scenario: {
    title: "处境",
    desc: "他现在站在哪。知道什么、不知道什么，比多写十句性格更能约束胡说。",
    fields: [
      { key: "situation", label: "眼下处境", kind: "textarea", limit: 300, rows: 3, hint: "他眼下站在哪：在忙什么、最近在为什么事费心。" },
      { key: "knowledgeBoundary", label: "知识边界", kind: "textarea", limit: 300, rows: 3, hint: "他知道什么、不知道什么。写清边界比多写十句性格更能防止胡说。" },
      { key: "relations", label: "人物关系", kind: "lines", max: 10, each: 60, chips: true, hint: "他和别人的关系（和谁熟、和谁有旧账），最多 10 条、每条 ≤60 字。" },
    ],
  },
};

/** 多值字段：rows 行编辑器，或 chips 胶囊（lines / keywords）——取值都收成字符串数组。 */
const pfIsMulti = (field) => field.kind === "rows" || field.chips === true;

function pfPersonaValue(field, raw) {
  if (field.kind === "rows") {
    const items = (Array.isArray(raw) ? raw : String(raw).split(/\r?\n/))
      .map((item) => String(item ?? "").trim())
      .filter(Boolean);
    if (items.length > field.max) return { problem: `${field.label}最多 ${field.max} 条` };
    const tooLong = items.find((item) => [...item].length > field.each);
    if (tooLong) return { problem: `${field.label}每条不超过 ${field.each} 字` };
    return { value: items };
  }
  if (field.kind === "lines" || field.kind === "keywords") {
    // 胶囊控件给的是数组；旧文本域（新建执事弹层）还是字符串，照旧按顿号 / 换行拆。
    const parts = Array.isArray(raw)
      ? raw
      : field.kind === "keywords"
        ? String(raw).split(/[,，、]/)
        : String(raw).split(/\r?\n/);
    const items = parts.map((item) => String(item ?? "").trim()).filter(Boolean);
    if (items.length > field.max) return { problem: `${field.label}最多 ${field.max} 条` };
    const tooLong = items.find((item) => [...item].length > field.each);
    if (tooLong) return { problem: `${field.label}每条不超过 ${field.each} 字` };
    return { value: items };
  }
  if (field.kind === "number") {
    const text = String(raw).trim();
    if (!text) return { value: undefined };
    const num = Number(text);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < field.min || num > field.max) {
      return { problem: `${field.label}是 ${field.min}–${field.max} 的整数` };
    }
    return { value: num };
  }
  const text = String(raw).trim();
  if (field.limit && [...text].length > field.limit) {
    return { problem: `${field.label}不超过 ${field.limit} 字` };
  }
  return { value: text };
}

/** 字段控件。第二形态（opts.live）：右栏就地编辑用实时计数 + 硬限制列表（rows）；
    不传 opts 的老调用方（新建执事弹层）保持「≤N 字 / ≤N 条 + 一行一条文本域」，取值路径不变。 */
function pfPersonaFieldMarkup(field, current, opts = {}) {
  const live = opts.live === true;
  const value = current?.[field.key];
  /** 解释不再上屏：挂到标签的 data-tip，悬停出全站小黑卡（2026-11-28）。 */
  const tip = field.hint ? ` data-tip="${attr(field.hint)}"` : "";
  /** 字数硬限制 → 标签右侧实时计数（0/300），取代原来的「≤300 字」文案。 */
  const counter = (text) => (live
    ? `<em class="pf-count" data-pf-count="${attr(field.key)}">${[...text].length}/${field.limit}</em>`
    : `<em>≤${field.limit} 字</em>`);
  if (field.kind === "select") {
    const selected = typeof value === "string" && value ? value : field.options[0];
    const options = field.options
      .map((option) => `<option value="${attr(option)}"${option === selected ? " selected" : ""}>${esc(option)}</option>`)
      .join("");
    return `<label class="modal-field" data-pf-wrap="${attr(field.key)}"><span${tip}>${esc(field.label)}</span>
      <select class="modal-input" data-pf-field="${attr(field.key)}">${options}</select></label>`;
  }
  if (field.kind === "textarea") {
    const text = typeof value === "string" ? value : "";
    return `<label class="modal-field" data-pf-wrap="${attr(field.key)}"><span${tip}>${esc(field.label)}${counter(text)}</span>
      <textarea class="pt-ta" rows="${field.rows || 3}" maxlength="${field.limit}" data-pf-field="${attr(field.key)}"
                spellcheck="false"${field.placeholder ? ` placeholder="${attr(field.placeholder)}"` : ""}>${esc(text)}</textarea></label>`;
  }
  if (live && (field.kind === "rows" || field.chips)) {
    if (field.chips) return pfPersonaChipsMarkup(field, value);
    const items = Array.isArray(value) ? value : [];
    const shown = items.length ? items : [""];
    const rows = shown.map((text) => pfPersonaRowMarkup(field, text)).join("");
    return `<div class="modal-field pf-rows-field" data-pf-wrap="${attr(field.key)}">
      <span${tip}>${esc(field.label)}<em class="pf-count" data-pf-rows-count="${attr(field.key)}">${items.length}/${field.max}</em></span>
      <div class="pf-rows" data-pf-rows="${attr(field.key)}">${rows}</div>
      <button class="ghost pf-rows-add" type="button" data-pf-row-add="${attr(field.key)}"${items.length >= field.max ? " disabled" : ""}>＋ 添加一条</button>
    </div>`;
  }
  if (field.kind === "lines" || field.kind === "keywords" || field.kind === "rows") {
    const text = Array.isArray(value) ? value.join(field.kind === "keywords" ? "、" : "\n") : "";
    const rows = Math.min(6, Math.max(2, field.max > 6 ? 3 : field.max));
    return `<label class="modal-field" data-pf-wrap="${attr(field.key)}"><span${tip}>${esc(field.label)}<em>≤${field.max} 条</em></span>
      <textarea class="pt-ta" rows="${rows}" data-pf-field="${attr(field.key)}" spellcheck="false"
                placeholder="${field.kind === "keywords" ? "准确、克制" : "一行一条"}">${esc(text)}</textarea></label>`;
  }
  if (field.kind === "number") {
    const text = typeof value === "number" ? String(value) : "";
    return `<label class="modal-field" data-pf-wrap="${attr(field.key)}"><span${tip}>${esc(field.label)}</span>
      <input class="modal-input" type="number" min="${field.min}" max="${field.max}" step="1"
             value="${attr(text)}" data-pf-field="${attr(field.key)}" /></label>`;
  }
  const text = typeof value === "string" ? value : "";
  return `<label class="modal-field" data-pf-wrap="${attr(field.key)}"><span${tip}>${esc(field.label)}${counter(text)}</span>
    <input class="modal-input" type="text" maxlength="${field.limit}" value="${attr(text)}"
           data-pf-field="${attr(field.key)}"${field.placeholder ? ` placeholder="${attr(field.placeholder)}"` : ""} /></label>`;
}

/** 胶囊字段（chips）：一行标签 + 计数，下面是胶囊与「＋ 添加」；条数由 max 钉死。 */
function pfPersonaChipsMarkup(field, value) {
  const items = Array.isArray(value) ? value : [];
  const chips = items.map((text) => pfPersonaRowMarkup(field, text)).join("");
  const tip = field.hint ? ` data-tip="${attr(field.hint)}"` : "";
  return `<div class="modal-field pf-chips-field" data-pf-wrap="${attr(field.key)}">
    <div class="pf-chips-line"><span${tip}>${esc(field.label)}</span><em data-pf-rows-count="${attr(field.key)}">${items.length}/${field.max}</em></div>
    <div class="pf-chips" data-pf-rows="${attr(field.key)}">${chips}<button class="pf-chip-add" type="button" data-pf-row-add="${attr(field.key)}"${items.length >= field.max ? " disabled" : ""}>＋ 添加</button></div>
  </div>`;
}

/** 硬限制列表的一行：一个输入 + 一个删除钮；条数由外层「＋ 添加一条」管，每条字数由 maxlength 钉死。 */
function pfPersonaRowMarkup(field, text) {
  const value = String(text ?? "");
  if (field.chips) {
    return `<span class="pf-chip"><input class="pf-chip-input" data-pf-row-input size="${Math.max(2, [...value].length * 2)}"
      maxlength="${field.each}" value="${attr(value)}" /><button class="pf-chip-del" type="button"
      data-pf-row-del aria-label="删掉这条">×</button></span>`;
  }
  const input = field.multiline
    ? `<textarea class="pt-ta pf-row-input" rows="3" maxlength="${field.each}" data-pf-row-input
                 spellcheck="false"${field.placeholder ? ` placeholder="${attr(field.placeholder)}"` : ""}>${esc(value)}</textarea>`
    : `<input class="set-input pf-row-input" type="text" maxlength="${field.each}" value="${attr(value)}"
              data-pf-row-input${field.placeholder ? ` placeholder="${attr(field.placeholder)}"` : ""} />`;
  return `<div class="pf-row${field.multiline ? " is-multi" : ""}">${input}
    <button class="pf-row-del" type="button" data-pf-row-del aria-label="删掉这条">×</button></div>`;
}


/** 当前地址里的详情页目标；不在详情路由 / 已经切走时返回空串。 */
function pfRouteId() {
  const match = /^#\/settings\/partners\/([A-Za-z0-9-]+)/.exec(location.hash);
  return match ? match[1] : "";
}

/** 详情页地址（列表卡与面包屑共用）。 */
function pfHash(partnerId) {
  return `#/settings/partners/${encodeURIComponent(partnerId)}`;
}

function pfOpen(partnerId) {
  const next = pfHash(partnerId);
  if (location.hash === next) return;
  location.hash = next;
}

/** 头像上的箭头：告诉用户「这个圈能点」。 */
const PF_CHEV = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;
const PF_BACK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>`;
/* 顶栏只留一个小图标钮（2026-11-15 人设页打磨：试跑退役、暂停/恢复收成图标） */
const PF_PAUSE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/></svg>`;
const PF_PLAY_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 3 20 12 6 21 6 3"/></svg>`;

/* ── 页面骨架 ─────────────────────────────────────────────── */

function pfMarkup(partnerId, partner, detail) {
  const name = String(partner.name || "").trim() || partnerId;
  const soul = String(detail.soul ?? "");
  const status = PT_STATUS[partner.status] || { text: partner.status || "未知", cls: "" };
  const isChief = partnerId === "chief";

  /* B 版骨架（2026-11-27 用户拍板）：左边一列是这个人的全部条目，
     右边只放选中项的详情。所有条目的卡片仍由 pfWirePersona 里那几个 builder 造，
     先落在隐藏容器里，paint() 结束后由 syncNav / syncPane 分拣。 */
  return `
  <div class="pf pf-b" data-pf-id="${attr(partnerId)}">
    <button class="pf-back" type="button" id="pf-back">${PF_BACK}<span>总管与执事</span></button>

    <header class="pf-hero">
      <div class="pf-ava-wrap">
        <button class="pf-ava" type="button" id="pf-avatar" aria-label="更换头像" title="更换头像"></button>
        <span class="pf-ava-chev" aria-hidden="true">${PF_CHEV}</span>
      </div>
      <div class="pf-hero-main">
        <h1 class="pf-title" id="pf-title">${esc(name)}</h1>
        <div class="pf-meta">
          <span class="status-dot ${status.cls}" aria-hidden="true"></span>
          <span id="pf-status-text">${esc(status.text)}</span>
        </div>
      </div>
      ${isChief ? "" : `<div class="pf-hero-actions">
        <button class="pf-iconbtn" type="button" id="pf-pause" data-tip="${partner.status === "active" ? "暂停：他不再接活、专线打不开" : "恢复：他重新接活"}" aria-label="${partner.status === "active" ? "暂停" : "恢复"}">${partner.status === "active" ? PF_PAUSE_ICON : PF_PLAY_ICON}</button>
      </div>`}
    </header>

    <div class="pf-b-grid">
      <aside class="pf-nav">
        <div class="segmented slide" id="pf-group-dims" role="group" aria-label="分组方式"></div>
        <div class="pf-nav-list" id="pf-nav-list"></div>
        <p class="pf-hint" id="pf-persona-hint"></p>
      </aside>

      <div class="pf-pane">
        <div class="pf-pane-head">
          <h2 class="pf-pane-title" id="pf-pane-title">人设正文</h2>
        </div>
        <div class="pf-pane-body" id="pf-pane-body"></div>

        <!-- 人设：名字 / 头像 / 正文，一次保存（服务端 PATCH 本就收多槽位） -->
        <div class="pf-pane-item" id="pf-identity">
          <div class="pf-id-row">
            <label class="pf-field">
              <span>名字</span>
              <input class="set-input" id="pf-name" type="text" maxlength="${PF_NAME_LIMIT}" value="${attr(name)}" />
            </label>
          </div>

          <div class="pf-soul-head"><span class="pf-block-title">正文</span></div>
          <textarea class="pf-soul" id="pf-soul" spellcheck="false" aria-label="人设正文"
                    placeholder="例：你是这个家的总管。先给结论，再给理由；不确定就说不知道。">${esc(soul)}</textarea>

          <p class="pf-hint" id="pf-hint"></p>
        </div>
      </div>
    </div>

    <!-- 卡片工场：builder 照旧往这些容器里放，页面上不显示（syncPane 会把选中的那件搬进右栏）。
         别删：pfWirePersona / pfWireTools 都按这些 id 取容器。 -->
    <div class="pf-stores" hidden aria-hidden="true">
      <section class="pf-sec" id="pf-persona"><div class="pf-mod-cards" id="pf-persona-cards"></div></section>
      <section class="pf-sec" id="pf-injected"><div class="pf-mod-cards" id="pf-injected-cards"></div></section>
      <section class="pf-sec" id="pf-oneshot"><div class="pf-mod-cards" id="pf-oneshot-cards"></div></section>
      <section class="pf-sec" id="pf-recall"><div class="pf-mod-cards" id="pf-recall-cards"></div></section>
      <section class="pf-sec" id="pf-tools"><div class="pf-mod-cards" id="pf-tools-cards"></div></section>
    </div>

    <!-- 统一保存条（2026-11-16；2026-12-18 扩为页面统一草稿条）：身份 / 人格开关 / 内联内容 /
         开场问候 / 纪律 / 负责项目都只改草稿，点这里才落库；
         离开页面前还有未保存改动会弹「保存并退出 / 不保存退出 / 取消」。 -->
    <div class="pf-savebar" id="pf-savebar" hidden>
      <div class="pf-savebar-row">
        <div class="pf-state" id="pf-savebar-state"><i aria-hidden="true"></i><span>没有改动</span></div>
        <button class="ghost" type="button" id="pf-savebar-reset" disabled>撤销</button>
        <button class="btn-primary" type="button" id="pf-savebar-save" disabled>保存</button>
      </div>
      <p class="pf-impact" id="pf-savebar-impact" hidden>
        <span class="pf-impact-tag" id="pf-savebar-impact-tag"></span>
        <span class="pf-impact-text" id="pf-savebar-impact-text"></span>
      </p>
    </div>
  </div>`;
}

/* ── ① 人设：一次保存 ──────────────────────────────────────── */

function pfWireIdentity(root, partnerId, partner, detail, onDirty) {
  const nameInput = root.querySelector("#pf-name");
  const soulArea = root.querySelector("#pf-soul");
  const hint = root.querySelector("#pf-hint");
  const note = root.querySelector("#pf-soul-note");
  const title = root.querySelector("#pf-title");
  const avatarBtn = root.querySelector("#pf-avatar");
  if (!nameInput || !soulArea || !avatarBtn) return null;

  const base = {
    name: String(partner.name || "").trim(),
    avatar: partner.avatar || null,
    soul: String(detail.soul ?? ""),
  };
  const draft = { ...base };
  let decoding = false;
  let saving = false;

  const setHint = (text, isError = false) => {
    hint.textContent = text || "";
    hint.classList.toggle("is-error", Boolean(isError && text));
  };

  const paintAvatarNow = () => {
    paintAvatar(avatarBtn, draft.avatar, draft.name || base.name || "执事");
    avatarBtn.classList.toggle("has-image", Boolean(draft.avatar));
  };

  const dirtyCount = () =>
    Object.keys(base).filter((key) => draft[key] !== base[key]).length;

  const refresh = () => {
    if (note) note.textContent = `${soulArea.value.length} 字`;
    avatarBtn.disabled = saving;
    onDirty?.();
  };

  paintAvatarNow();
  refresh();

  avatarBtn.addEventListener("click", () => {
    if (saving || decoding) return;
    openAvatarPanel({
      anchor: avatarBtn,
      current: draft.avatar,
      onPick: (dataUrl) => {
        draft.avatar = dataUrl;
        paintAvatarNow();
        refresh();
        setHint(dataUrl ? "头像已选好，点保存生效。" : "已改为不用头像，保存后显示名字首字。");
      },
      onBusy: (busy, message) => {
        decoding = busy;
        if (message) setHint(message, true);
        refresh();
      },
    });
  });

  nameInput.addEventListener("input", () => {
    draft.name = nameInput.value;
    paintAvatarNow();
    setHint("");
    refresh();
  });
  soulArea.addEventListener("input", () => {
    draft.soul = soulArea.value;
    // 待保存时先说清代价：人设正文在固定前缀里（总管是 system 的 persona 段，
    // 执事是专线 instructions 的执事说明）。
    setHint(
      draft.soul !== base.soul
        ? "保存后下一轮起用；人设正文在固定前缀（系统提示词）里，下一次请求会重建一次。换风格/立场建议开新会话：旧回答还在历史里。"
        : "",
    );
    refresh();
  });

  const resetDraft = () => {
    Object.assign(draft, base);
    nameInput.value = base.name;
    soulArea.value = base.soul;
    paintAvatarNow();
    setHint("");
    refresh();
  };

  const saveNow = async () => {
    if (saving || decoding) return false;
    const name = draft.name.trim();
    if (!name) {
      setHint("名字不能空。", true);
      nameInput.focus();
      return false;
    }
    if (!draft.soul.trim()) {
      setHint("人设不能是空的。", true);
      soulArea.focus();
      return false;
    }
    const payload = {};
    if (name !== base.name) payload.name = name;
    if (draft.avatar !== base.avatar) payload.avatar = draft.avatar;
    if (draft.soul !== base.soul) payload.soul = draft.soul;
    if (!Object.keys(payload).length) return true;

    saving = true;
    refresh();
    setHint("保存中…");
    try {
      const response = await request(`/api/v1/partners/${encodeURIComponent(partnerId)}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setHint(data.message || data.error || `没存成：HTTP ${response.status}`, true);
        return false;
      }
      // 以服务端回读值为新基准：再点保存不会重复提交同样的内容
      base.name = String(data.partner?.name ?? name);
      base.avatar = data.partner?.avatar ?? null;
      base.soul = draft.soul;
      Object.assign(draft, base);
      if (detail) detail.soul = base.soul;
      nameInput.value = base.name;
      paintAvatarNow();
      title.textContent = base.name;
      // 侧栏花名册与设置列表都吃 state.partners 这份缓存
      const cached = state.partners.find((item) => item.id === partnerId);
      if (cached) {
        cached.name = base.name;
        cached.avatar = base.avatar;
        if (data.soulVersion != null) cached.soulVersion = data.soulVersion;
      }
      syncChiefAvatar();
      void loadRoster();
      // 快照退役（2026-11-15）：保存成功后给一次「回到上一版」，不展示版本号。
      // 人设正文在两种身份里都属于固定前缀（总管 persona 段 / 执事 instructions），别误报"只追加"。
      setHint(
        payload.soul !== undefined
          ? "已保存，下一轮起用。人设正文在固定前缀里，本会话下次请求会重建一次（缓存掉一截属正常）。"
          : "已保存，下一轮起用。",
      );
      showRollbackOffer(hint, partnerId, (restored) => {
        base.soul = restored;
        draft.soul = restored;
        if (detail) detail.soul = restored;
        soulArea.value = restored;
        if (note) note.textContent = `${restored.length} 字`;
        toast("已回到上一版");
      });
      toast("人设已保存");
      return true;
    } catch (error) {
      if (error.message !== "forbidden") setHint(`没存成：${error.message}`, true);
      return false;
    } finally {
      saving = false;
      refresh();
    }
  };

  return {
    isDirty: () => dirtyCount() > 0,
    dirtyCount,
    dirtyKeys: () => Object.keys(base).filter((key) => draft[key] !== base[key]),
    save: saveNow,
    reset: resetDraft,
  };
}

/* ── ②③ 岗位与能力的卡片编辑层（2026-11-15 并入人格模块）──────
   原就地编辑（契约折叠 / 目标行 / 项目行 / 岗位三开关 / 能力三折叠）全部搬进弹层；
   卡片本体由 pfWirePersona 统一画。 */

/** 弹层 / 右栏就地共用（2026-11-28）：这几个编辑器原来只在弹层里，
    现在点条目直接画进右栏；callback 与保存逻辑一个字没改。 */
function pfOpenInto(host, title, builder, options) {
  if (host) builder(host);
  else openModal(title, builder, options);
}

/** partner 行字段 PATCH 公共路（接派单 / 结果契约 / 日记执事 / 负责项目共用）。 */
async function pfPatchPartner(partnerId, patchBody) {
  const response = await request(`/api/v1/partners/${encodeURIComponent(partnerId)}`, {
    method: "PATCH",
    body: JSON.stringify(patchBody),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error || `HTTP ${response.status}`);
  return data;
}

/* ── 注入预览（2026-11-15 人设页打磨）────────────────────── */

const PF_VIEW_FIELDS = {
  discipline: {
    title: "纪律",
    empty: "纪律模块关着：这段现在不注入（主人数据红线照旧强制，只是不在这段里）。",
  },
  currentWork: {
    title: "在办状态",
    empty: "现在没有在办的单：这段整段不会注入。",
  },
  workHistory: {
    title: "履历摘要",
    empty: "还没有干活记录：这段整段不会注入。",
  },
};

/** 纪律编辑的七个固定节；顺序与宿主注入顺序一致。主人数据红线单独只读。 */
const PF_DISCIPLINE_SECTIONS = [
  { key: "partner_verification", title: "验证铁律" },
  { key: "partner_ruling", title: "裁决纪律" },
  { key: "partner_work_silence", title: "干活期间" },
  { key: "partner_grounding", title: "答案接地" },
  { key: "partner_artifact_handoff", title: "产物交接" },
  { key: "partner_brief_card", title: "汇报卡" },
  { key: "partner_attention", title: "提问纪律" },
];
const PF_DISCIPLINE_TITLE_SET = new Set(PF_DISCIPLINE_SECTIONS.map((section) => section.title));

/** 把人写的 `DISCIPLINE.md` 按固定标题拆开；未知标题忽略。 */
function pfParseDisciplineSource(source) {
  const sections = new Map();
  let current = null;
  let buffer = [];
  const flush = () => {
    if (!current) return;
    sections.set(current, buffer.join("\n").trim());
    buffer = [];
  };
  for (const line of String(source || "").split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      current = PF_DISCIPLINE_TITLE_SET.has(heading[1]) ? heading[1] : null;
      continue;
    }
    if (current) buffer.push(line);
  }
  flush();
  return sections;
}

/** 序列化覆盖：只写已经覆盖的节；空内容写成空标题（服务端按“删掉这一条”处理）。 */
function pfSerializeDisciplineSource(sections) {
  const blocks = [];
  for (const section of PF_DISCIPLINE_SECTIONS) {
    if (!sections.has(section.title)) continue;
    blocks.push(`## ${section.title}\n${sections.get(section.title) || ""}`.trimEnd());
  }
  return blocks.join("\n\n");
}

function pfDisciplineRowMarkup(section, value, hasOverride, { editable = true, restoreDisabled = false } = {}) {
  const chars = value.length;
  return `<section class="pf-disc-section" data-pf-disc-key="${esc(section.key)}" data-pf-disc-title="${esc(section.title)}">
      <div class="pf-disc-head">
        <span class="pf-disc-name">${esc(section.title)}</span>
        <span class="pf-disc-state">${hasOverride ? "覆盖" : "默认"} · ${chars} 字</span>
      </div>
      <textarea class="pf-contract pf-disc-text" rows="4" spellcheck="false" aria-label="${esc(section.title)}"
        placeholder="写这一节的正文"${editable ? "" : " readonly"}>${esc(value)}</textarea>
      <div class="pf-disc-actions">
        <button class="pf-mini" type="button" data-pf-disc-restore${restoreDisabled || !editable ? " disabled" : ""}>恢复这一节默认</button>
      </div>
    </section>`;
}

function pfDisciplineRedMarkup(redLine) {
  return `<section class="pf-disc-section" aria-label="主人数据红线（固定）">
      <div class="pf-disc-head">
        <span class="pf-disc-name">主人数据红线</span>
        <span class="pf-disc-state">固定 · ${redLine.length} 字</span>
      </div>
      <pre class="pf-disc-red">${esc(redLine)}</pre>
    </section>`;
}

let pfDisciplineRootSeq = 0;

/**
 * 纪律草稿控制器（2026-12-18 统一保存条）：基线 = 服务端 defaults / overrides / redLine；
 * 七节当前值作为草稿，输入只改内存，保存统一走底部条（合并覆盖后一次 PUT）。
 * 保存合并规则：未改节保持原 overrides；改过的节写 trim 后正文；清空 = 写空节删掉该条；
 * 恢复为默认正文 = 原先是 override 就删掉该 override，否则不写。
 */
function pfCreateDisciplineController(partnerId, { onChange, onError, onSaved } = {}) {
  let loaded = false;
  let loading = false;
  let loadError = "";
  let defaults = new Map();
  let overrides = new Map();
  let redLine = "";
  let editable = true;
  let drafts = new Map();
  let hint = { text: "", isError: false };
  let view = null;
  let saving = false;

  const notify = () => onChange?.();
  const baselineOf = (title) =>
    overrides.has(title) ? String(overrides.get(title) ?? "") : String(defaults.get(title) ?? "");
  const draftOf = (title) => (drafts.has(title) ? String(drafts.get(title) ?? "") : baselineOf(title));
  const dirtySections = () => {
    if (!loaded) return [];
    return PF_DISCIPLINE_SECTIONS.filter((section) => draftOf(section.title) !== baselineOf(section.title));
  };
  const dirtyCount = () => dirtySections().length;
  const dirtyParts = () => (dirtyCount() > 0 ? [{ kind: "discipline", id: "discipline", count: dirtyCount() }] : []);
  const setHint = (text = "", isError = false) => {
    hint = { text: text || "", isError: Boolean(isError && text) };
    view?.applyHint?.();
  };
  const reportError = (message) => {
    setHint(message, true);
    onError?.(message);
  };

  const load = async (force = false) => {
    if (loading) return;
    if (loaded && !force) return;
    if (loadError && !force) return;
    loading = true;
    loadError = "";
    view?.paint?.();
    try {
      const response = await request(
        `/api/v1/partners/${encodeURIComponent(partnerId)}/discipline`,
        { cache: "no-store" },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) {
        throw new Error(data.message || data.error || `HTTP ${response.status}`);
      }
      const previousDrafts = loaded ? new Map(drafts) : new Map();
      defaults = pfParseDisciplineSource(data.defaultDiscipline || "");
      overrides = pfParseDisciplineSource(data.override || "");
      redLine = String(data.redLine ?? "");
      editable = data.editable !== false;
      drafts = previousDrafts;
      hint = editable
        ? { text: "", isError: false }
        : { text: "纪律覆盖当前由服务端关掉了，只能看默认。", isError: false };
      loaded = true;
      loading = false;
      view?.paint?.();
      notify();
    } catch (error) {
      loading = false;
      loadError = error.message === "forbidden" ? "无权查看" : error.message;
      view?.paint?.();
    }
  };

  const rowModel = () =>
    PF_DISCIPLINE_SECTIONS.map((section) => {
      const title = section.title;
      const baseline = baselineOf(title);
      const value = draftOf(title);
      const defaultText = String(defaults.get(title) ?? "");
      return {
        section,
        title,
        value,
        baseline,
        defaultText,
        hasOverride: overrides.has(title),
        dirty: value !== baseline,
      };
    });

  const setDraft = (title, value) => {
    if (!loaded || !editable) return;
    drafts.set(title, String(value ?? ""));
    if (hint.isError) {
      hint = { text: "", isError: false };
      view?.applyHint?.();
    }
    notify();
  };

  const restoreDefault = (title) => {
    if (!loaded || !editable) return;
    if (!PF_DISCIPLINE_SECTIONS.some((section) => section.title === title)) return;
    drafts.set(title, String(defaults.get(title) ?? ""));
    if (hint.isError) hint = { text: "", isError: false };
    view?.paint?.();
    notify();
  };

  const save = async () => {
    if (saving) return false;
    if (!loaded) return true;
    const changed = dirtySections();
    if (!changed.length) return true;
    if (!editable) {
      reportError("纪律覆盖当前由服务端关掉了，只能看默认。");
      return false;
    }
    saving = true;
    const submitted = new Map();
    for (const section of PF_DISCIPLINE_SECTIONS) submitted.set(section.title, draftOf(section.title));
    const next = new Map(overrides);
    for (const section of PF_DISCIPLINE_SECTIONS) {
      const title = section.title;
      const base = baselineOf(title);
      const value = submitted.get(title) ?? "";
      if (value === base) continue;
      const trimmed = value.trim();
      const defaultText = String(defaults.get(title) ?? "");
      if (trimmed === defaultText.trim()) {
        // 恢复默认正文：原先有 override 就删掉，没有就不写
        next.delete(title);
        continue;
      }
      if (!trimmed) {
        // 清空 = 显式写空节，服务端按「删掉这一条」处理
        next.set(title, "");
        continue;
      }
      next.set(title, trimmed);
    }
    const source = pfSerializeDisciplineSource(next);
    setHint("保存中…", false);
    try {
      const response = await request(
        `/api/v1/partners/${encodeURIComponent(partnerId)}/discipline`,
        { method: "PUT", body: JSON.stringify({ discipline: source }) },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) {
        throw new Error(data.message || data.error || `HTTP ${response.status}`);
      }
      const liveDrafts = new Map();
      for (const section of PF_DISCIPLINE_SECTIONS) {
        const title = section.title;
        const live = drafts.has(title) ? String(drafts.get(title) ?? "") : baselineOf(title);
        if (live !== submitted.get(title)) liveDrafts.set(title, live);
      }
      overrides = pfParseDisciplineSource(data.override || "");
      defaults = pfParseDisciplineSource(data.defaultDiscipline || "");
      drafts = liveDrafts;
      hint = editable
        ? { text: "", isError: false }
        : { text: "纪律覆盖当前由服务端关掉了，只能看默认。", isError: false };
      saving = false;
      view?.paint?.();
      toast("纪律已保存");
      notify();
      onSaved?.();
      return true;
    } catch (error) {
      saving = false;
      if (error.message === "forbidden") setHint("", false);
      else reportError(`没存成：${error.message}`);
      return false;
    }
  };

  const discard = () => {
    drafts = new Map();
    hint = editable
      ? { text: "", isError: false }
      : { text: "纪律覆盖当前由服务端关掉了，只能看默认。", isError: false };
    view?.paint?.();
    notify();
  };

  const mount = (body, token, { modal = false } = {}) => {
    const rootToken = String(token ?? ++pfDisciplineRootSeq);
    const rootAlive = () =>
      body.isConnected && Boolean(body.querySelector(`[data-pf-disc-root="${rootToken}"]`));
    const applyHint = () => {
      if (!rootAlive()) return;
      const node = body.querySelector("#pf-discipline-hint");
      if (!node) return;
      const display = hint.text
        ? hint
        : { text: "", isError: false };
      node.textContent = display.text || "";
      node.classList.toggle("is-error", Boolean(display.isError && display.text));
    };
    const paintNow = () => {
      if (!body.isConnected) return;
      if (loadError) {
        body.innerHTML = `<div data-pf-disc-root="${rootToken}"><p class="modal-hint is-error" id="pf-discipline-loading">读不到：${esc(loadError)}</p></div>`;
        return;
      }
      if (loading || !loaded) {
        body.innerHTML = `<div data-pf-disc-root="${rootToken}"><p class="modal-hint" id="pf-discipline-loading">读取中…</p></div>`;
        return;
      }
      const model = rowModel();
      const rows = model
        .map((item) =>
          pfDisciplineRowMarkup(item.section, item.value, item.hasOverride, {
            editable,
            restoreDisabled: !editable || item.value === item.defaultText,
          }),
        )
        .join("");
      const modalFooter = modal
        ? `<div class="modal-actions">
             <button class="ghost" type="button" data-modal-cancel>关闭</button>
             <button class="ghost" type="button" data-pf-disc-modal-reset>撤销</button>
             <button class="modal-primary" type="button" data-pf-disc-modal-save>保存</button>
           </div>`
        : "";
      body.innerHTML = `<div class="pf-discipline-editor" data-pf-disc-root="${rootToken}">
        <div class="pf-disc-list" id="pf-discipline-sections">${rows}${redLine.trim() ? pfDisciplineRedMarkup(redLine) : ""}</div>
        <p class="modal-hint" id="pf-discipline-hint"></p>
        ${modalFooter}
      </div>`;
      const list = body.querySelector("#pf-discipline-sections");
      list?.addEventListener("input", (event) => {
        if (!editable) return;
        const area = event.target.closest?.("textarea");
        const row = area?.closest?.("[data-pf-disc-key]");
        if (!area || !row) return;
        const title = row.dataset.pfDiscTitle || "";
        setDraft(title, area.value);
        const item = rowModel().find((entry) => entry.title === title);
        if (item) {
          const stateNode = row.querySelector(".pf-disc-state");
          if (stateNode) stateNode.textContent = `${item.hasOverride ? "覆盖" : "默认"} · ${area.value.length} 字`;
          const restore = row.querySelector("[data-pf-disc-restore]");
          if (restore) restore.disabled = !editable || area.value === item.defaultText;
        }
      });
      list?.addEventListener("click", (event) => {
        if (!editable) return;
        const restore = event.target.closest?.("[data-pf-disc-restore]");
        if (!restore) return;
        const row = restore.closest("[data-pf-disc-key]");
        const title = row?.dataset.pfDiscTitle;
        if (!title) return;
        event.preventDefault();
        restoreDefault(title);
      });
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
      const modalSave = body.querySelector("[data-pf-disc-modal-save]");
      modalSave?.addEventListener("click", async () => {
        if (modalSave.disabled) return;
        modalSave.disabled = true;
        const ok = await save();
        modalSave.disabled = false;
        if (ok) closeModal();
      });
      body.querySelector("[data-pf-disc-modal-reset]")?.addEventListener("click", () => discard());
      applyHint();
    };
    view = {
      alive: rootAlive,
      paint: () => {
        if (rootAlive()) paintNow();
      },
      applyHint,
    };
    paintNow();
    if (!loaded && !loading && !loadError) void load();
  };

  return {
    dirtyCount,
    dirtyParts,
    save,
    discard,
    rowModel,
    setDraft,
    restoreDefault,
    mount,
    discardDraft: discard,
  };
}

/** 纪律逐节编辑：七个行为节 + 主人数据红线（只读）同在一列；页面走底部统一保存条，弹层旧调用兼容。 */
function pfOpenDisciplineEditor(partnerId, onChanged, host, sharedCtl = null) {
  const ctl =
    sharedCtl ||
    pfCreateDisciplineController(partnerId, {
      onError: (message) => toast(message),
      onSaved: () => {
        if (typeof onChanged === "function") onChanged();
      },
    });
  pfOpenInto(host, "纪律", (body) => {
    ctl.mount(body, ++pfDisciplineRootSeq, { modal: !host });
  }, { className: "modal-wide" });
}

/** 注入预览入口：纪律走编辑层（兼容弹层旧调用），记忆走说明，在办 / 履历走原文。 */
function pfOpenInjectionViewer(partnerId, kind, onChanged) {
  if (kind === "discipline") {
    pfOpenDisciplineEditor(partnerId, onChanged);
    return;
  }
  // 记忆不是固定段：每轮按你说的话现查，没有"原文"可预览——如实说明 + 给去记忆页的入口。
  if (kind === "memory") {
    openModal("记忆怎么被召回", (body) => {
      body.innerHTML = `
        <p class="modal-desc">这一块不是恒定注入：记忆（经历 / 事实 / 偏好 / 人和物）和挂载项目的记忆，每轮都按你这句话算一遍相关度，够线的才浮出，不相关不占位。</p>
        <ul class="pf-inject-list">
          <li>所以这里没有「原文」可看——同一句话不同时间，浮出来的记忆不一样。</li>
          <li>关掉这一项：这一位不再自动带记忆（项目记忆也不带）；他仍可以用 recall 工具主动查。</li>
          <li>想让某个项目的记忆进这个打分池，去上面「每轮固定注入 → 负责项目」挂上它。</li>
          <li>想看具体记了些什么、改哪条，去「设置 → 注入 → 索引」。</li>
        </ul>
        <div class="modal-actions">
          <button class="ghost" type="button" data-modal-cancel>关闭</button>
          <button class="modal-primary" type="button" id="pf-go-memory">去索引页</button>
        </div>`;
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
      body.querySelector("#pf-go-memory")?.addEventListener("click", () => {
        closeModal();
        location.hash = "#/settings/memory";
      });
    });
    return;
  }
  // 开场问候（2026-11-24）：跑在隐藏会话里的一次性请求，不属于每轮注入；
  // 弹层只负责解释 + 指路，请求原文走上下文页（按会话 id 深链）。
  if (kind === "greeting") {
    pfOpenGreetingRecord(partnerId);
    return;
  }
  const def = PF_VIEW_FIELDS[kind];
  if (!def) return;
  openModal(
    `注入预览 · ${def.title}`,
    (body) => {
      body.innerHTML = `
        <p class="modal-desc">这是他现在每轮实际收到的原文。「等你批的」按会话算，预览里看不到；改不了的注释卡片上写了。</p>
        <pre class="pf-inject-text" id="pf-inject-text">读取中…</pre>
        <div class="modal-actions">
          <button class="ghost" type="button" data-modal-cancel>关闭</button>
        </div>`;
      const box = body.querySelector("#pf-inject-text");
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
      void (async () => {
        try {
          const response = await request(
            `/api/v1/partners/${encodeURIComponent(partnerId)}/injection-preview`,
            { cache: "no-store" },
          );
          const data = await response.json().catch(() => ({}));
          if (!response.ok || !data.ok) {
            throw new Error(data.message || data.error || `HTTP ${response.status}`);
          }
          if (!box.isConnected) return; // 用户已经关掉弹层
          const text = typeof data[kind] === "string" ? data[kind] : "";
          box.textContent = text.trim() ? text : def.empty;
          box.classList.toggle("is-empty", !text.trim());
        } catch (error) {
          if (error.message === "forbidden") return;
          if (!box.isConnected) return;
          box.textContent = `读不到：${error.message}`;
          box.classList.add("is-empty");
        }
      })();
    },
    { className: "modal-wide" },
  );
}

let pfGreetingRootSeq = 0;

/**
 * 开场问候草稿控制器（2026-12-18 统一保存条）：
 * prompt 的已保存值与草稿放共享状态，切 pane 再回来草稿还在；GET 只在首次 / 重试时做。
 * 保存统一走底部条：trim 后为空或等于 defaultPrompt.trim() → PUT {prompt:""}，否则提交当前草稿。
 * 请求原文由 /greeting 只查是否已生成；旧弹层调用保留只读说明 + 本地保存。
 */
function pfCreateGreetingController(partnerId, { getSoul, onChange, onError, onSaved } = {}) {
  let loaded = false;
  let loading = false;
  let loadError = "";
  let saved = null;
  let draft = "";
  let greeting = null;
  let greetingRequested = false;
  let hint = { text: "", isError: false };
  let view = null;
  let saving = false;

  const notify = () => onChange?.();
  const dirtyCount = () => (loaded && saved && saved.editable !== false && draft !== saved.prompt ? 1 : 0);
  const dirtyParts = () => (dirtyCount() > 0 ? [{ kind: "greeting", id: "greeting" }] : []);
  const currentHint = () => {
    if (hint.text) return hint;
    if (loaded && saved && saved.editable === false) {
      return { text: "开场提示编辑已关闭（PARTNER_GREETING_PROMPT_EDIT=false）", isError: false };
    }
    return { text: "", isError: false };
  };
  const setHint = (text = "", isError = false) => {
    hint = { text: text || "", isError: Boolean(isError && text) };
    view?.applyHint?.();
  };
  const reportError = (message) => {
    setHint(message, true);
    onError?.(message);
  };

  const load = async (force = false) => {
    if (loading) return;
    if (loaded && !force) return;
    if (loadError && !force) return;
    loading = true;
    loadError = "";
    view?.paint?.();
    try {
      const response = await request(
        `/api/v1/partners/${encodeURIComponent(partnerId)}/greeting-prompt`,
        { cache: "no-store" },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) {
        throw new Error(data.message || data.error || `HTTP ${response.status}`);
      }
      const hadLoaded = Boolean(saved);
      saved = {
        prompt: String(data.prompt ?? ""),
        defaultPrompt: String(data.defaultPrompt ?? ""),
        isDefault: data.isDefault === true,
        editable: data.editable !== false,
        request: String(data.request ?? ""),
      };
      if (!hadLoaded) draft = saved.prompt;
      loaded = true;
      loading = false;
      hint = saved.editable === false
        ? { text: "开场提示编辑已关闭（PARTNER_GREETING_PROMPT_EDIT=false）", isError: false }
        : { text: "", isError: false };
      view?.paint?.();
      notify();
    } catch (error) {
      loading = false;
      loadError = error.message === "forbidden" ? "无权查看" : error.message;
      loaded = false;
      view?.paint?.();
    }
  };

  const loadGreeting = async () => {
    if (greetingRequested) return;
    greetingRequested = true;
    try {
      const response = await request(
        `/api/v1/partners/${encodeURIComponent(partnerId)}/greeting`,
        { cache: "no-store" },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) {
        greetingRequested = false;
        return;
      }
      greeting = data;
    } catch {
      // 404 / 读取失败：只是不显示查看入口，不当错误（下次挂载可再试）
      greetingRequested = false;
    }
    view?.refreshStatus?.();
  };

  const setDraft = (value) => {
    if (loaded && saved?.editable === false) return;
    draft = String(value ?? "");
    if (hint.isError) {
      hint = { text: "", isError: false };
      view?.applyHint?.();
    }
    notify();
  };

  const save = async () => {
    if (saving) return false;
    if (!loaded || !saved) return true;
    if (saved.editable === false || draft === saved.prompt) return true;
    const submitted = draft;
    const trimmed = submitted.trim();
    const next = trimmed === "" || trimmed === saved.defaultPrompt.trim() ? "" : submitted;
    saving = true;
    setHint("保存中…", false);
    try {
      const response = await request(
        `/api/v1/partners/${encodeURIComponent(partnerId)}/greeting-prompt`,
        { method: "PUT", body: JSON.stringify({ prompt: next }) },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) {
        throw new Error(data.message || data.error || `HTTP ${response.status}`);
      }
      saved = {
        ...saved,
        prompt: String(data.prompt ?? ""),
        defaultPrompt: String(data.defaultPrompt ?? saved.defaultPrompt),
        isDefault: data.isDefault === true,
        editable: data.editable !== false,
        request: data.request !== undefined ? String(data.request ?? "") : saved.request,
      };
      if (draft === submitted) draft = saved.prompt;
      hint = saved.editable === false
        ? { text: "开场提示编辑已关闭（PARTNER_GREETING_PROMPT_EDIT=false）", isError: false }
        : { text: "", isError: false };
      saving = false;
      view?.paint?.();
      toast("已保存");
      notify();
      onSaved?.();
      return true;
    } catch (error) {
      saving = false;
      if (error.message === "forbidden") setHint("", false);
      else reportError(`保存失败：${error.message}`);
      return false;
    }
  };

  const discard = () => {
    if (saved) draft = saved.prompt;
    hint = saved?.editable === false
      ? { text: "开场提示编辑已关闭（PARTNER_GREETING_PROMPT_EDIT=false）", isError: false }
      : { text: "", isError: false };
    view?.paint?.();
    notify();
  };

  const mount = (body, token, { modal = false } = {}) => {
    const rootToken = String(token ?? ++pfGreetingRootSeq);
    const soulText = String(getSoul?.() ?? "");
    const rootAlive = () =>
      body.isConnected && Boolean(body.querySelector(`[data-pf-greeting-root="${rootToken}"]`));
    const closeMarkup = modal
      ? `<div class="modal-actions"><button class="ghost" type="button" data-modal-cancel>关闭</button></div>`
      : "";
    const wireClose = () => {
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
    };
    const applyHint = () => {
      if (!rootAlive()) return;
      const node = body.querySelector("#pf-greeting-hint");
      if (!node) return;
      const display = currentHint();
      node.textContent = display.text || "";
      node.classList.toggle("is-error", Boolean(display.isError && display.text));
    };
    const syncPreview = () => {
      if (!rootAlive()) return;
      const area = body.querySelector("#pf-greeting-prompt");
      const sys = body.querySelector("#pf-greeting-sys");
      const user = body.querySelector("#pf-greeting-user");
      if (sys) sys.textContent = [soulText, area ? area.value : draft].join("\n\n");
      if (user && saved) user.textContent = saved.request || "";
    };
    const syncButtons = () => {
      if (!rootAlive()) return;
      const restore = body.querySelector("#pf-greeting-default");
      if (restore) restore.disabled = loading || !saved || saved.editable === false;
    };
    const paintStatus = () => {
      if (!rootAlive()) return;
      const status = body.querySelector("#pf-greeting-status");
      if (!status) return;
      if (!greeting) {
        status.textContent = "";
        return;
      }
      if (greeting.conversationId) {
        status.innerHTML = `已经生成过 <button class="ghost" type="button" data-pf-greeting-open>在上下文页看这次请求</button>`;
        status.querySelector("[data-pf-greeting-open]")?.addEventListener("click", () => {
          if (modal) closeModal();
          location.hash = `#/settings/context?chat=${encodeURIComponent(greeting.conversationId)}&label=${encodeURIComponent("开场问候")}`;
        });
        return;
      }
      status.textContent =
        greeting.enabled === false
          ? "问候开关关着（PARTNER_GREETING_ENABLED=false）"
          : "还没生成过";
    };
    const renderEditor = () => {
      if (!saved) return;
      const canEdit = saved.editable !== false;
      body.innerHTML = `
        <div class="pf-greeting-editor" data-pf-greeting-root="${rootToken}">
          <div class="pf-soul-head"><span class="pf-block-title">开场提示</span></div>
          <textarea class="pf-soul" id="pf-greeting-prompt" spellcheck="false" aria-label="开场提示"${canEdit ? "" : " readonly"}>${esc(draft)}</textarea>
          <div class="pf-greeting-actions">
            <button class="ghost" type="button" id="pf-greeting-default"${canEdit ? "" : " disabled"}>恢复默认</button>
            <span class="pf-hint" id="pf-greeting-hint"></span>
          </div>
          <div class="pf-greeting-section">
            <div class="pf-soul-head"><span class="pf-block-title">这次请求</span></div>
            <p class="pf-greeting-label">系统提示词</p>
            <pre class="pf-pane-pre" id="pf-greeting-sys"></pre>
            <p class="pf-greeting-label">用户消息</p>
            <pre class="pf-pane-pre" id="pf-greeting-user"></pre>
            <p class="pf-hint pf-greeting-status" id="pf-greeting-status"></p>
          </div>
          ${modal ? `<div class="modal-actions">
            <button class="ghost" type="button" data-modal-cancel>关闭</button>
            <button class="modal-primary" type="button" data-pf-greeting-modal-save>保存</button>
          </div>` : ""}
        </div>`;
      wireClose();
      const area = body.querySelector("#pf-greeting-prompt");
      area?.addEventListener("input", () => {
        setDraft(area.value);
        syncPreview();
        syncButtons();
      });
      body.querySelector("#pf-greeting-default")?.addEventListener("click", () => {
        if (!area || !saved || saved.editable === false) return;
        const value = String(saved.defaultPrompt ?? "");
        area.value = value;
        setDraft(value);
        syncPreview();
        syncButtons();
        area.focus();
      });
      const modalSave = body.querySelector("[data-pf-greeting-modal-save]");
      modalSave?.addEventListener("click", async () => {
        if (modalSave.disabled) return;
        modalSave.disabled = true;
        const ok = await save();
        modalSave.disabled = false;
        if (ok) closeModal();
      });
      applyHint();
      syncPreview();
      syncButtons();
      paintStatus();
    };
    const paintNow = () => {
      if (!body.isConnected) return;
      if (loadError) {
        body.innerHTML = `
          <div class="pf-greeting-editor" data-pf-greeting-root="${rootToken}">
            <p class="pf-hint is-error">读不到开场提示：${esc(loadError)}</p>
            <div class="pf-greeting-actions">
              <button class="ghost" type="button" data-pf-greeting-retry>重试</button>
            </div>
            ${closeMarkup}
          </div>`;
        wireClose();
        body.querySelector("[data-pf-greeting-retry]")?.addEventListener("click", () => {
          void load(true);
        });
        return;
      }
      if (loading || !saved) {
        body.innerHTML = `
          <div class="pf-greeting-editor" data-pf-greeting-root="${rootToken}">
            <p class="pf-hint">读取中…</p>
            ${closeMarkup}
          </div>`;
        wireClose();
        return;
      }
      renderEditor();
    };
    view = {
      alive: rootAlive,
      paint: () => {
        if (rootAlive()) paintNow();
      },
      applyHint,
      refreshStatus: () => {
        if (rootAlive()) paintStatus();
      },
    };
    paintNow();
    if (!loaded && !loading && !loadError) void load();
    void loadGreeting();
  };

  return {
    dirtyCount,
    dirtyParts,
    save,
    discard,
    mount,
    setDraft,
    defaultPrompt: () => String(saved?.defaultPrompt ?? ""),
  };
}

function pfOpenGreetingRecord(partnerId, host, soul = "", sharedCtl = null) {
  const ctl =
    sharedCtl ||
    pfCreateGreetingController(partnerId, {
      getSoul: () => String(soul ?? ""),
      onError: (message) => toast(message),
    });
  pfOpenInto(host, "一次性请求 · 开场问候", (body) => {
    ctl.mount(body, ++pfGreetingRootSeq, { modal: !host });
  }, { className: "modal-wide" });
}

let pfProjectRootSeq = 0;

/**
 * 负责项目草稿控制器（2026-12-18 统一保存条）：项目列表异步加载一次后，
 * 勾选只改草稿并通知底部条；保存统一走底部条 PATCH {projectIds}。
 * 已归档项目只在现挂时补进清单；已移除项目占位勾死、不进提交。
 */
function pfCreateProjectController(partnerId, partner, { onChange, onError, onSaved } = {}) {
  let loaded = false;
  let loading = false;
  let loadError = "";
  let rows = [];
  let baselineIds = new Set();
  let draftIds = new Set();
  let hint = { text: "", isError: false };
  let view = null;
  let saving = false;

  const notify = () => onChange?.();
  const sameSet = (a, b) => a.size === b.size && [...a].every((id) => b.has(id));
  const dirtyCount = () => (loaded && !sameSet(draftIds, baselineIds) ? 1 : 0);
  const dirtyParts = () => (dirtyCount() > 0 ? [{ kind: "project", id: "project" }] : []);
  const setHint = (text = "", isError = false) => {
    hint = { text: text || "", isError: Boolean(isError && text) };
    view?.applyHint?.();
  };
  const reportError = (message) => {
    setHint(message, true);
    onError?.(message);
  };

  const load = async (force = false) => {
    if (loading) return;
    if (loaded && !force) return;
    if (loadError && !force) return;
    loading = true;
    loadError = "";
    hint = { text: "", isError: false };
    view?.paint?.();
    try {
      const response = await request("/api/v1/projects?includeArchived=1", { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.message || data.error || `HTTP ${response.status}`);
      }
      const attached = Array.isArray(partner.projectIds) ? partner.projectIds : [];
      const projects = (Array.isArray(data.projects) ? data.projects : [])
        .filter((project) => project && typeof project.id === "string")
        .filter((project) => !project.archived || attached.includes(project.id))
        .map((project) => ({
          id: project.id,
          name: project.name || project.id,
          archived: project.archived === true,
        }));
      const nextRows = [...projects];
      for (const id of attached) {
        if (!nextRows.some((project) => project.id === id)) {
          nextRows.push({ id, name: "（已移除的项目）", archived: false, removed: true });
        }
      }
      rows = nextRows;
      const removedIds = new Set(rows.filter((row) => row.removed).map((row) => row.id));
      const savedIds = Array.isArray(partner.projectIds) ? partner.projectIds : attached;
      baselineIds = new Set(savedIds.filter((id) => !removedIds.has(id)));
      draftIds = new Set(baselineIds);
      loaded = true;
      loading = false;
      view?.paint?.();
      notify();
    } catch (error) {
      loading = false;
      loadError = "读不到项目接口，重启服务后再试";
      hint = { text: loadError, isError: true };
      view?.paint?.();
    }
  };

  const setChecked = (id, checked) => {
    if (!loaded) return;
    const row = rows.find((item) => item.id === id);
    if (!row || row.removed) return;
    if (checked) draftIds.add(id);
    else draftIds.delete(id);
    if (hint.isError) {
      hint = { text: "", isError: false };
      view?.applyHint?.();
    }
    notify();
  };

  const save = async () => {
    if (saving) return false;
    if (!loaded || !dirtyCount()) return true;
    saving = true;
    const submitted = new Set(draftIds);
    const next = rows
      .filter((row) => !row.removed && submitted.has(row.id))
      .map((row) => row.id);
    setHint("保存中…", false);
    try {
      const data = await pfPatchPartner(partnerId, { projectIds: next });
      const saved = Array.isArray(data.partner?.projectIds) ? data.partner.projectIds : next;
      partner.projectIds = saved;
      const cached = state.partners.find((item) => item.id === partnerId);
      if (cached) cached.projectIds = saved;
      onSaved?.(saved);
      const live = new Set(draftIds);
      const keepLive = !sameSet(live, submitted);
      rows = rows.filter((row) => !row.removed || saved.includes(row.id));
      const removedIds = new Set(rows.filter((row) => row.removed).map((row) => row.id));
      baselineIds = new Set(saved.filter((id) => !removedIds.has(id)));
      draftIds = keepLive
        ? new Set([...live].filter((id) => !rows.some((row) => row.removed && row.id === id)))
        : new Set(baselineIds);
      hint = { text: "", isError: false };
      saving = false;
      view?.paint?.();
      toast("负责项目已更新");
      notify();
      return true;
    } catch (error) {
      saving = false;
      if (error.message === "forbidden") setHint("", false);
      else reportError(`没存成：${error.message}`);
      return false;
    }
  };

  const discard = () => {
    draftIds = new Set(baselineIds);
    hint = { text: "", isError: false };
    view?.paint?.();
    notify();
  };

  const mount = (body, token, { modal = false } = {}) => {
    const rootToken = String(token ?? ++pfProjectRootSeq);
    const rootAlive = () =>
      body.isConnected && Boolean(body.querySelector(`[data-pf-project-root="${rootToken}"]`));
    const desc = `<p class="modal-desc">挂上项目只影响记忆，不限定他能改哪些目录：①他每轮固定收到一行「你负责的项目：…」（和纪律一样，100% 每句话都带）；②这些项目的记忆进召回池，按你这轮说的话打分，够相关的才浮出；往项目记忆里写也只写进挂上的这些项目。执事自己的私人记忆照旧。</p>
      <p class="modal-hint">总管 / 执事对所有已登记的工作区 / 项目本来就能读写（文件边界是登记根并集）；派出去的 worker 才由单子绑定的项目限定，一个单子只在一个项目里动。</p>`;
    const applyHint = () => {
      if (!rootAlive()) return;
      const node = body.querySelector("#pf-project-hint");
      if (!node) return;
      node.textContent = hint.text || "";
      node.classList.toggle("is-error", Boolean(hint.isError && hint.text));
    };
    const refreshLine = () => {
      if (!rootAlive()) return;
      const line = body.querySelector("#pf-project-line");
      const list = body.querySelector("#pf-project-list");
      if (!line || !list) return;
      const names = [...list.querySelectorAll("input[data-project-id]:checked")]
        .map((input) => rows.find((row) => row.id === input.dataset.projectId)?.name)
        .filter(Boolean);
      line.hidden = false;
      line.textContent = names.length
        ? `他现在每轮固定收到：你负责的项目：${names.join("、")}。`
        : "现在没挂项目：这一行不出现。";
    };
    const wireClose = () => {
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
    };
    const modalFooter = modal
      ? `<div class="modal-actions">
           <button class="ghost" type="button" data-modal-cancel>关闭</button>
           <button class="ghost" type="button" data-pf-project-modal-reset>撤销</button>
           <button class="modal-primary" type="button" data-pf-project-modal-save>保存</button>
         </div>`
      : "";
    const wireModal = () => {
      wireClose();
      const modalSave = body.querySelector("[data-pf-project-modal-save]");
      modalSave?.addEventListener("click", async () => {
        if (modalSave.disabled) return;
        modalSave.disabled = true;
        const ok = await save();
        modalSave.disabled = false;
        if (ok) closeModal();
      });
      body.querySelector("[data-pf-project-modal-reset]")?.addEventListener("click", () => discard());
    };
    const paintNow = () => {
      if (!body.isConnected) return;
      if (loadError) {
        body.innerHTML = `<div data-pf-project-root="${rootToken}">
          ${desc}
          <div class="export-list" id="pf-project-list"><p class="modal-hint">读不到项目接口，重启服务后再试</p></div>
          <p class="modal-hint is-error" id="pf-project-hint"></p>
          <div class="pf-greeting-actions"><button class="ghost" type="button" data-pf-project-retry>重试</button></div>
          ${modalFooter}
        </div>`;
        wireModal();
        body.querySelector("[data-pf-project-retry]")?.addEventListener("click", () => void load(true));
        applyHint();
        return;
      }
      if (loading || !loaded) {
        body.innerHTML = `<div data-pf-project-root="${rootToken}">
          ${desc}
          <p class="modal-hint" id="pf-project-line" hidden></p>
          <div class="export-list" id="pf-project-list"><label class="export-part"><input type="checkbox" disabled /><span class="export-part-main"><span class="export-part-name">读取中…</span></span></label></div>
          <p class="modal-hint" id="pf-project-hint"></p>
          ${modalFooter}
        </div>`;
        wireModal();
        return;
      }
      const rowsHtml = rows
        .map((project) => {
          const checked = project.removed || draftIds.has(project.id);
          const label = project.archived ? `${project.name}（已归档）` : project.name;
          return `<label class="export-part${project.removed ? " export-part-sub" : ""}">
            <input type="checkbox" data-project-id="${attr(project.id)}"${checked ? " checked" : ""}${project.removed ? " disabled" : ""} />
            <span class="export-part-main"><span class="export-part-name">${esc(label)}</span></span>
          </label>`;
        })
        .join("");
      const listHtml = rows.length
        ? rowsHtml
        : `<p class="modal-hint">还没有登记项目。先到 设置 →项目 里登记。</p>`;
      body.innerHTML = `<div data-pf-project-root="${rootToken}">
        ${desc}
        <p class="modal-hint" id="pf-project-line" hidden></p>
        <div class="export-list" id="pf-project-list">${listHtml}</div>
        <p class="modal-hint" id="pf-project-hint"></p>
        ${modalFooter}
      </div>`;
      wireModal();
      applyHint();
      refreshLine();
      body.querySelector("#pf-project-list")?.addEventListener("change", (event) => {
        const input = event.target.closest?.("input[data-project-id]");
        if (!input || input.disabled) return;
        setChecked(input.dataset.projectId, input.checked);
        refreshLine();
      });
    };
    view = {
      alive: rootAlive,
      paint: () => {
        if (rootAlive()) paintNow();
      },
      applyHint,
    };
    paintNow();
    if (!loaded && !loading && !loadError) void load();
  };

  return { dirtyCount, dirtyParts, save, discard, mount };
}

/** 负责项目编辑（2026-11-15 多挂载：勾选清单；页面走底部统一保存条，弹层旧调用兼容）。 */
async function pfOpenProjectEditor(partnerId, partner, onChanged, host, sharedCtl = null) {
  if (!("projectIds" in partner)) {
    toast("项目记忆未启用（PARTNER_PROJECT_MEMORY=false）");
    return;
  }
  const ctl =
    sharedCtl ||
    pfCreateProjectController(partnerId, partner, {
      onError: (message) => toast(message),
      onSaved: () => {
        if (typeof onChanged === "function") onChanged();
      },
    });
  pfOpenInto(host, "负责项目", (body) => {
    ctl.mount(body, ++pfProjectRootSeq, { modal: !host });
  });
}

/** 备选模型弹层（原能力卡的备选链折叠搬进来；编辑器 mountChainEditor 原样复用）。 */
function pfOpenChainModal(partnerId, detail, onChanged, host) {
  pfOpenInto(host, 
    "备选模型",
    (body) => {
    body.innerHTML = `
      <p class="modal-desc">主模型不可用时按序降级。只含 keyEnv 名，不含密钥。</p>
      <div id="pf-chain"></div>
      <p class="modal-hint" id="pf-chain-hint"></p>`;
    mountChainEditor(body.querySelector("#pf-chain"), {
      partnerId,
      chain: Array.isArray(detail.modelChain) ? detail.modelChain : [],
      onSaved: (next) => {
        detail.modelChain = next;
        if (typeof onChanged === "function") onChanged(next);
      },
    });
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
  },
  { className: "modal-wide" },
  );
}

/* ── 能力两卡的统一口径（2026-11-15「编辑这个人」）──────────────
 *
 * 「例行任务」不只 routines 表：每晚「整理记忆」是进程内调度器，不在表里
 * （2026-11-14 定时任务页已经把它和例行合成一张清单）。这一页按人把两处合起来：
 * routines 来自 /api/v1/routines?partnerId=，整理记忆来自 /api/v1/agent/memory/nightly 的 scopes。
 * 总管（chief）的记忆 scope 是 global，其余执事是 partner:<id>。
 *
 * 「技能」也分两层：全局技能库（设置 → 注入 → 技能，所有会话共用）+ 他自带的技能
 * （家目录 skills/*.md，只对他生效）。之前只数第二层，看起来像"没用全局技能"。
 */

function pfMemoryScopeOf(partnerId) {
  return partnerId === "chief" ? "global" : `partner:${partnerId}`;
}

async function pfLoadMemoryNightly() {
  try {
    const response = await request("/api/v1/agent/memory/nightly", { cache: "no-store" });
    if (!response.ok) return null;
    return await response.json().catch(() => null);
  } catch {
    return null;
  }
}

function pfMemoryTaskOf(nightly, partnerId) {
  if (!nightly) return null;
  const scope = pfMemoryScopeOf(partnerId);
  const task =
    (Array.isArray(nightly.scopes) ? nightly.scopes : []).find((item) => item?.scope === scope) || null;
  return {
    scope,
    task,
    at: String(nightly.at || "03:30"),
    master: nightly.enabled !== false,
    nextAt: nightly.nextAt || null,
  };
}

function pfMemorySummaryOf(nightly, partnerId) {
  const info = pfMemoryTaskOf(nightly, partnerId);
  if (!info) return "每晚整理读不到";
  if (!info.task) return "每晚整理已删除";
  if (!info.master) return "每晚整理总开关关";
  if (info.task.enabled === false) return "每晚整理已暂停";
  return `每晚整理 ${info.at}`;
}

async function pfLoadGlobalSkills(partnerId) {
  try {
    const query = partnerId ? `?partnerId=${encodeURIComponent(partnerId)}` : "";
    const response = await request(`/api/v1/agent/skills${query}`, { cache: "no-store" });
    if (!response.ok) return null;
    const data = await response.json().catch(() => null);
    return Array.isArray(data?.items) ? data.items : null;
  } catch {
    return null;
  }
}

/** 定时任务弹层：整理记忆 + 这个人的 routines / reminders（清单与编辑器两页共用）。 */
async function pfOpenRoutinesModal(partnerId, onChanged, host) {
  let nightly = await pfLoadMemoryNightly();

  pfOpenInto(host, 
    "定时任务",
    (body) => {
      body.innerHTML = `
      <p class="modal-desc">到点让 TA 自己跑一轮的活：内容、时间、暂停都能改；例行规则与手动新建的任务在同一张清单。</p>
      <div class="pf-live-block" id="pf-memory-task"></div>
      <div class="pf-live-block">
        <div class="pf-live-head"><span>他自己的定时任务</span><span class="pf-tag" id="pf-routine-count"></span></div>
        <div class="pt-routine-list" id="pf-routines"><p class="pf-hint">读取中…</p></div>
        <details class="pf-new">
          <summary>${chevSvg("pf-new-chev chev")}<span>新建定时任务</span></summary>
          ${ptRoutineFormMarkup()}
        </details>
      </div>`;

      const memoryBox = body.querySelector("#pf-memory-task");
      const listBox = body.querySelector("#pf-routines");
      const countTag = body.querySelector("#pf-routine-count");

      const report = (routineCount) => {
        if (typeof onChanged === "function") {
          onChanged({ routineCount, memorySummary: pfMemorySummaryOf(nightly, partnerId) });
        }
      };

      const paintMemory = () => {
        if (!nightly) {
          memoryBox.innerHTML = `<p class="pf-hint is-error">读不到每晚整理（记忆功能未启用？）</p>`;
          return;
        }
        const info = pfMemoryTaskOf(nightly, partnerId);
        const tag = !info?.task
          ? "不在列表里"
          : !info.master
            ? "总开关关"
            : info.task.enabled === false
              ? "已暂停"
              : `每天 ${info.at}`;
        // 说明收进标题悬停；动作只留一颗 ⋯，跟下面那张清单同一形态（2026-11-18）。
        const tip =
          "到点先把自己的长记忆拆成短原子（完整原文存进原文档案，不删除），再回看重复、过时、说法不一致的条目。拆分是机械动作，不需要模型；对账只出建议，你逐条点应用才会改。改时间改的是全家共用的时刻，所有人一起变。";
        const head = (tail) =>
          `<div class="pf-live-head"><span data-tip="${attr(tip)}">每晚整理记忆（拆分 + 对账）</span>${tail}</div>`;
        if (!info?.task) {
          memoryBox.innerHTML = `${head(`<span class="pf-tag">${esc(tag)}</span>`)}<p class="pf-hint">这个人的每晚整理任务已被删除；删除不可恢复。</p>`;
          return;
        }
        if (!info.master) {
          memoryBox.innerHTML = `${head(`<span class="pf-tag">${esc(tag)}</span>`)}<p class="pf-hint">每晚整理的总开关关着，单个任务改不了。</p>`;
          return;
        }
        memoryBox.innerHTML = head(
          `<span class="pf-memory-tail"><span class="pf-tag">${esc(tag)}</span><span id="pf-memory-actions"></span></span>`,
        );
        const tools = memoryBox.querySelector("#pf-memory-actions");
        const openTimeEditor = () => {
          openScheduledTaskModal(
            {
              mode: "edit",
              item: {
                kind: "memory",
                id: info.scope,
                memoryScope: info.scope,
                partnerId: partnerId === "chief" ? "chief" : partnerId,
                title: "整理记忆",
                instruction: "整理记忆",
                nextAt: Date.parse(nightly?.nextAt || "") || Date.now(),
                enabled: info.task.enabled !== false,
                visibility: "",
                raw: info.task,
              },
            },
            () => {
              void pfOpenRoutinesModal(partnerId, onChanged, host);
            },
          );
        };
        const toggleMemory = async () => {
          try {
            const response = await request(
              `/api/v1/agent/memory/nightly/${encodeURIComponent(info.scope)}`,
              { method: "PATCH", body: JSON.stringify({ enabled: info.task.enabled === false }) },
            );
            if (!response.ok) throw new Error(String(response.status));
            const next = await pfLoadMemoryNightly();
            if (next) nightly = next;
            paintMemory();
            report(listBox.querySelectorAll(".rm-item").length);
          } catch (error) {
            if (error.message !== "forbidden") toast(`没改到：${error.message}`);
          }
        };
        // 2026-11-18：跟下面那张清单同一形态——动作收进右侧 ⋯，不再并排两颗文字按钮。
        const actions = document.createElement("button");
        actions.type = "button";
        actions.className = "rm-dots";
        actions.textContent = "⋯";
        actions.setAttribute("aria-haspopup", "menu");
        actions.setAttribute("aria-expanded", "false");
        actions.setAttribute("aria-label", "每晚整理的更多操作");
        actions.setAttribute("data-tip", "更多操作");
        actions.addEventListener("click", () => {
          openSecMenu(actions, [
            { label: "改时间", run: openTimeEditor },
            {
              label: info.task.enabled === false ? "启用" : "暂停",
              run: () => void toggleMemory(),
            },
          ]);
        });
        tools.append(actions);
      };
      paintMemory();

      ptWireRoutineForm(body, partnerId, listBox, {
        // 编辑器换掉了当前弹层：保存/删完后重新打开这张任务清单，卡片计数也一并刷新。
        onChanged: () => void pfOpenRoutinesModal(partnerId, onChanged, host),
      });
      const render = () =>
        ptRenderRoutineList(listBox, partnerId, {
          // 列表自己在改动后重拉；这里只回报计数（不再整页重画，弹层还开着）。
          onCount: (count) => {
            if (countTag) countTag.textContent = `${count} 条`;
            report(count);
          },
          onChanged: () => void pfOpenRoutinesModal(partnerId, onChanged, host),
        });
      void render();
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
    },
    { className: "modal-wide" },
  );
}

/**
 * 把一句话预填进对话输入框：不替用户发，只把要说的放好。
 * 总管走 openChiefChat；其他执事动态 import openPartnerChat（避免 partner-profile ↔ partner-roster 的 ESM 环）。
 */
async function pfGuideChat(partnerId, text) {
  const fill = () => {
    const input = document.getElementById("input");
    if (!input) return false;
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    return true;
  };
  try {
    if (partnerId === "chief") {
      openChiefChat();
      // openChiefChat 是同步的：openChat / startNewChat 可能晚一步才清空输入框，
      // 所以总管这条统一延后填，别刚填完又被清掉。
      setTimeout(fill, 300);
      return;
    }
    const { openPartnerChat } = await import("./partner-roster.js");
    await openPartnerChat(partnerId);
  } catch (error) {
    toast(`没打开他的会话：${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  // 会话刚打开时输入框可能还没挂好；下一帧再试一次，不阻塞
  if (!fill()) setTimeout(fill, 250);
}

/**
 * 技能弹层（2026-11-15 个人技能可见性）：
 *   1) 全局已开：所有人都有，个人页锁死只读；
 *   2) 全局未开：可以只给这个人开，不影响别人；
 *   3) 他自带的：只对他生效，正文编辑走「让他改」对话。
 * 新建先落全局库（默认关），成功后自动只给这个人开。
 */
/** 技能弹层的代次：连点 / 新建后重开时，只让最后一次请求回填，避免旧响应盖新弹层。 */
let pfSkillsModalSeq = 0;

async function pfOpenSkillsModal(partnerId, onChanged) {
  const seq = ++pfSkillsModalSeq;
  let ownSkills = null;
  let globalSkills = null;
  let modalBody = null;
  // 先把弹层亮出来：全局技能多时读接口要一两秒，不能让点击看起来没反应。
  openModal(
    "技能",
    (body) => {
      modalBody = body;
      body.innerHTML = `<p class="modal-desc">正在读取技能…</p>
        <p class="pf-hint">全局技能多时可能要一两秒。</p>`;
    },
    { className: "modal-wide", closeOnMask: false },
  );

  try {
    [ownSkills, globalSkills] = await Promise.all([
      csLoadProfileSkills(partnerId).catch(() => null),
      pfLoadGlobalSkills(partnerId),
    ]);
  } catch {
    /* 读不到也照常出弹层，下面按空处理 */
  }

  // 连点 / 新建后重开：旧请求回来时不要再回填，否则会盖掉新弹层。
  if (seq !== pfSkillsModalSeq) return;

  const report = (items = globalSkills) => {
    if (typeof onChanged !== "function") return;
    try {
      onChanged({
        skillCount: Array.isArray(ownSkills) ? ownSkills.length : null,
        globalSkillTotal: Array.isArray(items) ? items.length : null,
        globalSkillEnabled: Array.isArray(items)
          ? items.filter((skill) => skill?.enabled === true).length
          : null,
        globalSkillOverride: Array.isArray(items)
          ? items.filter((skill) => skill?.partnerOverride === true).length
          : null,
      });
    } catch {
      /* 卡片摘要刷新失败不能挡住弹层 */
    }
  };
  report();

  if (seq !== pfSkillsModalSeq) return;

  const render = (body) => {
      body.innerHTML = `
      <p class="modal-desc">技能分三层：<strong>全局已开</strong>所有人都有，这里锁死只读；<strong>全局未开</strong>可以只给这个人开，不影响别人；<strong>他自带的</strong>只对他生效。新建技能会先建到全局库（默认关），再给这个人打开。名字是索引，正文按需取。想让他自己写/改，点下面的对话按钮；全局技能正文去「设置 → 注入 → 技能」改。</p>
      <div class="pf-skill-tools">
        <button class="pf-mini" id="pf-skill-guide" type="button">让他自己写</button>
        <button class="pf-mini" id="pf-skill-new" type="button">手动新建全局技能</button>
      </div>
      <div class="pf-live-block">
        <div class="pf-live-head"><span>全局已开（所有人都有）</span><span class="pf-tag" id="pf-global-on-count"></span></div>
        <div class="pf-skills" id="pf-global-on"><p class="pf-hint">读取中…</p></div>
      </div>
      <div class="pf-live-block">
        <div class="pf-live-head"><span>全局未开（只给这个人开）</span><span class="pf-tag" id="pf-global-off-count"></span></div>
        <div class="pf-skills" id="pf-global-off"><p class="pf-hint">读取中…</p></div>
      </div>
      <div class="pf-live-block">
        <div class="pf-live-head"><span>他自带的技能</span><span class="pf-tag" id="pf-own-count"></span></div>
        <div class="pf-skills" id="pf-own-skills"><p class="pf-hint">读取中…</p></div>
      </div>`;

      const globalOnBox = body.querySelector("#pf-global-on");
      const globalOffBox = body.querySelector("#pf-global-off");
      const ownBox = body.querySelector("#pf-own-skills");
      const globalOnCount = body.querySelector("#pf-global-on-count");
      const globalOffCount = body.querySelector("#pf-global-off-count");
      const ownCount = body.querySelector("#pf-own-count");

      const skillRow = (name, summary, right) => {
        const row = document.createElement("div");
        row.className = "pf-skill";
        row.innerHTML = `<span class="pf-skill-name">${esc(String(name || ""))}</span>
          <span class="pf-skill-sum">${esc(String(summary || ""))}</span>
          <span class="pf-skill-when">${esc(String(right || ""))}</span>`;
        return row;
      };

      const paintGlobalOn = () => {
        if (!Array.isArray(globalSkills)) {
          if (globalOnCount) globalOnCount.textContent = "—";
          globalOnBox.innerHTML = `<p class="pf-hint is-error">读不到全局技能库</p>`;
          return;
        }
        const items = globalSkills
          .filter((skill) => skill?.enabled === true)
          .slice()
          .sort((a, b) => String(a?.name || "").localeCompare(String(b?.name || "")));
        if (globalOnCount) globalOnCount.textContent = `${items.length} 本`;
        globalOnBox.replaceChildren();
        if (!items.length) {
          globalOnBox.innerHTML = `<p class="pf-hint">全局技能现在全关；下面从没开的里面挑。</p>`;
          return;
        }
        for (const skill of items) {
          globalOnBox.append(skillRow(skill.name, skill.summary, "已开 · 锁"));
        }
      };

      const paintGlobalOff = () => {
        if (!Array.isArray(globalSkills)) {
          if (globalOffCount) globalOffCount.textContent = "—";
          globalOffBox.innerHTML = `<p class="pf-hint is-error">读不到全局技能库</p>`;
          return;
        }
        const items = globalSkills
          .filter((skill) => skill?.enabled !== true)
          .slice()
          .sort(
            (a, b) =>
              Number(b?.partnerOverride === true) - Number(a?.partnerOverride === true) ||
              String(a?.name || "").localeCompare(String(b?.name || "")),
          );
        const overridden = items.filter((skill) => skill?.partnerOverride === true).length;
        if (globalOffCount) {
          globalOffCount.textContent = `共 ${items.length} 本 · 已给他开 ${overridden}`;
        }
        globalOffBox.replaceChildren();
        if (!items.length) {
          globalOffBox.innerHTML = `<p class="pf-hint">没有没开的全局技能。</p>`;
          return;
        }
        for (const skill of items) {
          const row = skillRow(skill.name, skill.summary, "");
          const slot = row.querySelector(".pf-skill-when");
          if (!slot) continue;
          slot.className = "pf-skill-switch";
          slot.innerHTML = switchMarkup(skill?.partnerOverride === true, {
            label: `给「${esc(String(skill?.name || ""))}」开`,
          });
          const sw = slot.querySelector(".switch");
          if (!sw) continue;
          sw.addEventListener("click", async () => {
            if (sw.disabled) return;
            const next = sw.getAttribute("aria-checked") !== "true";
            sw.disabled = true;
            try {
              const response = await request(
                `/api/v1/partners/${encodeURIComponent(partnerId)}/skills/${encodeURIComponent(skill.name)}/enabled`,
                { method: "PUT", body: JSON.stringify({ enabled: next }) },
              );
              const data = await response.json().catch(() => ({}));
              if (!response.ok) {
                toast(data.message || `改不了这个开关：HTTP ${response.status}`);
                return;
              }
              skill.partnerOverride = next;
              skill.partnerEnabled = next;
              paintGlobalOff();
              report(globalSkills);
            } catch (error) {
              toast(`改不了这个开关：${error instanceof Error ? error.message : String(error)}`);
            } finally {
              sw.disabled = false;
            }
          });
          globalOffBox.append(row);
        }
      };

      const paintOwn = () => {
        if (!Array.isArray(ownSkills)) {
          if (ownCount) ownCount.textContent = "—";
          ownBox.innerHTML = `<p class="pf-hint is-error">读不到他自带的技能</p>`;
          return;
        }
        if (ownCount) ownCount.textContent = `${ownSkills.length} 本`;
        ownBox.replaceChildren();
        if (!ownSkills.length) {
          ownBox.innerHTML = `<p class="pf-hint">还没有。点「让他自己写」，他把流程讲清楚就会落成技能。</p>`;
          return;
        }
        const sorted = ownSkills
          .slice()
          .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
        for (const skill of sorted) {
          const row = skillRow(skill.name, skill.summary, csProfileWhen(skill.updatedAt).slice(5, 10));
          const slot = row.querySelector(".pf-skill-when");
          if (slot) {
            const edit = document.createElement("button");
            edit.type = "button";
            edit.className = "pf-mini";
            edit.textContent = "让他改";
            edit.addEventListener("click", () => {
              closeModal();
              void pfGuideChat(
                partnerId,
                `帮我改一下技能「${skill.name}」：先读一遍，再问我哪里要改。`,
              );
            });
            slot.append(edit);
          }
          ownBox.append(row);
        }
      };

      paintGlobalOn();
      paintGlobalOff();
      paintOwn();

      body.querySelector("#pf-skill-new")?.addEventListener("click", () => {
        openCreateSkillModal({
          existingHint:
            "已有同名全局技能。改正文去「设置 → 注入 → 技能」；只想让他按新流程做，用「让他自己写」。",
          onCreated: async (name) => {
            try {
              const response = await request(
                `/api/v1/partners/${encodeURIComponent(partnerId)}/skills/${encodeURIComponent(name)}/enabled`,
                { method: "PUT", body: JSON.stringify({ enabled: true }) },
              );
              const data = await response.json().catch(() => ({}));
              if (!response.ok) {
                toast(
                  data.message ||
                    "技能已建到全局库，但没给他打开；在「全局未开」里手动开一下。",
                );
              } else {
                toast(`已新建「${name}」，并只给这个人打开`);
              }
            } catch (error) {
              toast(
                `技能已建到全局库，但没给他打开：${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
            void pfOpenSkillsModal(partnerId, onChanged);
          },
        });
      });

      body.querySelector("#pf-skill-guide")?.addEventListener("click", () => {
        closeModal();
        void pfGuideChat(
          partnerId,
          "帮我写一份技能：先把这套流程的步骤、判据和常见坑问清楚，再落成技能；第一行写一句摘要。",
        );
      });

      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
  };

  if (!modalBody) return;
  const modal = modalBody.closest("#modal");
  const title = document.getElementById("modal-title");
  if (!modal || modal.hidden || title?.textContent !== "技能") return;
  render(modalBody);
}

/* ── ①·五 人格模块 · 活状态（2026-11-15 批2）──────────────────
 *
 * 三行活模块的展示与手改：印象（温度 + 全部条目）、心情（状态 + 原因 + 近况）、
 * 内心生活（日记 / 愿望 / 成长笔记）。都走同一个 PUT /persona 的 `living` 段，
 * 服务端写前过 zod；这里只是前端先拦输入长度，避免填完才被打回。
 * 刻意不做：数值好感度条、写成长笔记（它是生成的，只读展示）、改 SOUL。 */

const PF_OWNER_TIERS = ["生疏", "认识", "熟络", "亲近", "像家人"];
const PF_MOODS = ["平静", "愉悦", "低落", "烦躁", "疲惫"];

function pfShortTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 静态模块（口吻 / 里子 / 处境）有没有内容：草稿影响分类的 hasContent 用。 */
function pfStaticSummary(key, contents) {
  const data = contents?.[key] ?? {};
  let filled = 0;
  for (const value of Object.values(data)) {
    if (Array.isArray(value)) {
      if (value.length) filled += 1;
    } else if (typeof value === "number") {
      filled += 1;
    } else {
      const text = String(value ?? "").trim();
      if (text && text !== "不限") filled += 1;
    }
  }
  return filled ? `已填 ${filled} 项` : "没填";
}

const PF_PRESET_NAMES = { work: "岗位", companion: "陪伴", allrounder: "全才", apprentice: "学徒", custom: "自定义" };

/**
 * 人设库/学习弹层共用的 PUT：只发 persona 段，返回最新 persona（失败时把话说在 hint）。
 * 不走 pfWirePersona 的 save 闭包，避免弹层和页面各存一份状态。
 */
async function pfPutPersona(partnerId, payload, hint) {
  try {
    const response = await request(`/api/v1/partners/${encodeURIComponent(partnerId)}/persona`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (hint) {
        hint.textContent = data.message || data.error || `没存成：HTTP ${response.status}`;
        hint.classList.add("is-error");
      }
      return null;
    }
    return data;
  } catch (error) {
    if (error.message !== "forbidden" && hint) {
      hint.textContent = `没存成：${error.message}`;
      hint.classList.add("is-error");
    }
    return null;
  }
}

function pfApplyPersonaData(persona, data, keepSwitches = false) {
  // 草稿模式（2026-11-16）：活状态 / 静态内容弹层只改内容，返回的 preset/modules/switches
  // 仍是服务端旧值；保留本地未保存的开关，别把页面草稿冲掉。
  const preset = persona.preset;
  const modules = persona.modules;
  const switches = persona.switches;
  persona.preset = data.preset ?? persona.preset;
  persona.modules = data.modules ?? persona.modules;
  persona.contents = data.contents ?? persona.contents;
  persona.switches = data.switches ?? persona.switches;
  persona.living = data.living ?? persona.living;
  persona.voice = data.voice ?? persona.voice;
  persona.proactivity = data.proactivity ?? persona.proactivity;
  persona.profiles = data.profiles ?? persona.profiles;
  if (keepSwitches) {
    persona.preset = preset;
    persona.modules = modules;
    persona.switches = switches;
  }
  return persona;
}

/** 学习弹层：只读展示已学规则（规则由结算 / 盘点时提炼，不在这里手改）。 */
function pfOpenVoiceModal(persona) {
  const voice = persona.voice;
  openModal(
    "人格 · 学习",
    (body) => {
      body.innerHTML = `
        <p class="modal-desc">这些是从主人说话里提炼出的表达习惯，只会存规则和 ≤40 字短例句，不存整段对话，也不进日志 / 导出。模型不可用时只保留确定性统计。</p>
        <div class="pf-live-list" id="pf-voice-list"></div>
        <p class="modal-hint" id="pf-voice-hint"></p>
        <div class="modal-actions">
          <button class="modal-primary" type="button" data-modal-cancel>关闭</button>
        </div>`;
      const list = body.querySelector("#pf-voice-list");
      const rules = voice?.rules ?? [];
      if (rules.length === 0) {
        list.innerHTML = `<p class="pf-hint">还没学到。开着他和主人相处一阵，结算时会自己长出来。</p>`;
      }
      for (const rule of rules) {
        const item = document.createElement("div");
        item.className = "pf-live-item";
        item.innerHTML = `
          <div class="pf-live-head">
            <span>${esc(PF_VOICE_KIND_NAMES[rule.kind] || "表达习惯")}</span>
            <span class="pf-live-at">${esc(pfShortTime(rule.at))}</span>
          </div>
          <p class="pf-live-text">${esc(rule.text)}${rule.example ? `<br><em class="pf-voice-eg">例：${esc(rule.example)}</em>` : ""}</p>`;
        list.append(item);
      }
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
    },
    { className: "modal-wide" },
  );
}

const PF_VOICE_KIND_NAMES = {
  sentenceLength: "句长",
  address: "称呼",
  interjection: "语气词",
  jargon: "黑话 / 新词",
};

/** 人设库弹层：存当前整套 / 应用某份 / 删某份。应用快照不碰 SOUL（服务端保证）。 */
function pfOpenProfilesModal(partnerId, persona, onChanged, host) {
  pfOpenInto(host, 
    "人格 · 人设库",
    (body) => {
      body.innerHTML = `
        <p class="modal-desc">快照存的是整套人格（口吻 / 在乎什么 / 处境 + 开关 + 预设）。应用会整份覆盖当前内容，但人设正文（SOUL）一个字节都不动。</p>
        <div class="pf-live-list" id="pf-profile-list"></div>
        <label class="modal-field"><span>再存一份当前的（≤${persona.profiles?.limit ?? 5} 份，名称 ≤24 字）</span>
          <input class="modal-input" id="pf-profile-name" type="text" maxlength="24" placeholder="如：工作态 / 陪伴态" />
        </label>
        <p class="modal-hint" id="pf-profile-hint"></p>
        <div class="modal-actions">
          <button class="ghost" type="button" data-modal-cancel>关闭</button>
          <button class="modal-primary" id="pf-profile-save" type="button">存一份</button>
        </div>`;
      const hint = body.querySelector("#pf-profile-hint");
      const list = body.querySelector("#pf-profile-list");
      const paint = () => {
        list.replaceChildren();
        const items = persona.profiles?.items ?? [];
        if (items.length === 0) {
          list.innerHTML = `<p class="pf-hint">还没有快照。先配好这一套，再在下面存一份。</p>`;
          return;
        }
        for (const item of items) {
          const row = document.createElement("div");
          row.className = "pf-live-item";
          row.innerHTML = `
            <div class="pf-live-head">
              <span>${esc(item.name)}</span>
              <span class="pf-live-at">${esc(PF_PRESET_NAMES[item.preset] || item.preset)} · ${esc(pfShortTime(item.createdAt))}</span>
            </div>
            <div class="pf-live-tools">
              <button class="pf-mini" type="button" data-pf-apply>应用</button>
              <button class="pf-mini" type="button" data-pf-remove>删掉</button>
            </div>`;
          row.querySelector("[data-pf-apply]").addEventListener("click", async () => {
            const data = await pfPutPersona(partnerId, { profiles: { apply: { id: item.id } } }, hint);
            if (!data) return;
            // 应用快照 = 服务端整份替换；通知父层把草稿基线一起换掉。
            pfApplyPersonaData(persona, data);
            closeModal();
            toast(`已应用「${item.name}」`);
            onChanged?.(true);
          });
          row.querySelector("[data-pf-remove]").addEventListener("click", async () => {
            const data = await pfPutPersona(partnerId, { profiles: { remove: { id: item.id } } }, hint);
            if (!data) return;
            // 只删快照：保留页面里未保存的开关草稿。
            pfApplyPersonaData(persona, data, true);
            paint();
            onChanged?.();
          });
          list.append(row);
        }
      };
      paint();
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
      body.querySelector("#pf-profile-save")?.addEventListener("click", async () => {
        const save = body.querySelector("#pf-profile-save");
        if (save.disabled) return;
        const name = body.querySelector("#pf-profile-name")?.value.trim() ?? "";
        if (!name) {
          hint.textContent = "先给这份人设起个名字";
          hint.classList.add("is-error");
          return;
        }
        save.disabled = true;
        hint.textContent = "保存中…";
        hint.classList.remove("is-error");
        const data = await pfPutPersona(partnerId, { profiles: { save: { name } } }, hint);
        save.disabled = false;
        if (!data) return;
        // 只存快照：保留页面里未保存的开关草稿。
        pfApplyPersonaData(persona, data, true);
        body.querySelector("#pf-profile-name").value = "";
        hint.textContent = "已存一份。";
        paint();
        onChanged?.();
      });
    },
    { className: "modal-wide" },
  );
}

async function pfReloadPersona(partnerId) {
  try {
    const response = await request(`/api/v1/partners/${encodeURIComponent(partnerId)}/persona`, {
      cache: "no-store",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) return null;
    return data;
  } catch {
    return null;
  }
}

/** 手改活状态的一次 PUT；成功回调 `onOk`（拿到最新 persona），失败把话说在弹层里。 */
async function pfPutLiving(partnerId, living, hint, onOk) {
  try {
    const response = await request(`/api/v1/partners/${encodeURIComponent(partnerId)}/persona`, {
      method: "PUT",
      body: JSON.stringify({ living }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (hint) {
        hint.textContent = data.message || data.error || `没存成：HTTP ${response.status}`;
        hint.classList.add("is-error");
      }
      return null;
    }
    onOk?.(data);
    return data;
  } catch (error) {
    if (error.message !== "forbidden" && hint) {
      hint.textContent = `没存成：${error.message}`;
      hint.classList.add("is-error");
    }
    return null;
  }
}

/** 印象弹层：温度五档 + 全部条目（可改 / 可删）+ 加一条对主人的印象。 */
function pfOpenImpressionModal(partnerId, persona, onChanged, host) {
  const living = persona.living;
  if (!living) return;
  pfOpenInto(host, 
    "人格 · 印象",
    (body) => {
      body.innerHTML = `
        <label class="modal-field"><span>关系温度</span>
          <select class="set-input" id="pf-tier">
            ${PF_OWNER_TIERS.map((tier) => `<option value="${tier}"${tier === living.ownerTier ? " selected" : ""}>${tier}</option>`).join("")}
          </select>
        </label>
        ${living.tierNote ? `<p class="modal-hint">最近一次变化：${esc(living.tierNote)}</p>` : ""}
        <div class="pf-live-list" id="pf-imp-list"></div>
        <label class="modal-field"><span>再加一条对主人的印象（≤120 字）</span>
          <textarea class="pt-ta" id="pf-imp-new" rows="2" maxlength="120"></textarea>
        </label>
        <p class="modal-hint" id="pf-imp-hint"></p>
        <div class="modal-actions">
          <button class="ghost" type="button" data-modal-cancel>关闭</button>
          <button class="modal-primary" id="pf-imp-save" type="button">保存改动</button>
        </div>`;
      const hint = body.querySelector("#pf-imp-hint");
      const list = body.querySelector("#pf-imp-list");
      const removed = new Set();
      if (living.impressions.length === 0) {
        list.innerHTML = `<p class="pf-hint">还没有印象。开着他相处一阵，结算时会自己长出来。</p>`;
      }
      for (const entry of living.impressions) {
        const item = document.createElement("div");
        item.className = "pf-live-item";
        item.dataset.id = entry.id;
        item.innerHTML = `
          <div class="pf-live-head">
            <span>对${esc(entry.subjectName)}${entry.tierChange ? ` · 温度到「${esc(entry.tierChange)}」` : ""}</span>
            <span class="pf-live-at">${esc(pfShortTime(entry.at))}${entry.source === "manual" ? " · 手写" : ""}</span>
          </div>
          <textarea class="pt-ta" rows="2" maxlength="120">${esc(entry.text)}</textarea>
          <div class="pf-live-tools">
            <button class="pf-mini" type="button" data-pf-drop>删掉这条</button>
          </div>`;
        item.querySelector("[data-pf-drop]").addEventListener("click", () => {
          removed.add(entry.id);
          item.remove();
        });
        list.append(item);
      }
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
      body.querySelector("#pf-imp-save")?.addEventListener("click", async () => {
        const save = body.querySelector("#pf-imp-save");
        if (save.disabled) return;
        save.disabled = true;
        hint.textContent = "保存中…";
        hint.classList.remove("is-error");
        // 温度先落（一次可解释的手改事件），再逐条改 / 删，最后加新条目。
        const tier = body.querySelector("#pf-tier")?.value;
        if (tier && tier !== living.ownerTier) {
          await pfPutLiving(partnerId, { ownerTier: tier }, hint);
        }
        for (const entry of living.impressions) {
          const node = list.querySelector(`[data-id="${entry.id}"]`);
          if (removed.has(entry.id)) {
            await pfPutLiving(partnerId, { impression: { remove: entry.id } }, hint);
            continue;
          }
          const text = node?.querySelector("textarea")?.value.trim();
          if (text && text !== entry.text) {
            await pfPutLiving(partnerId, { impression: { update: { id: entry.id, text } } }, hint);
          }
        }
        const added = body.querySelector("#pf-imp-new")?.value.trim();
        if (added) {
          await pfPutLiving(
            partnerId,
            { impression: { add: { subject: "owner", text: added.slice(0, 120) } } },
            hint,
          );
        }
        save.disabled = false;
        if (hint.classList.contains("is-error")) return;
        closeModal();
        toast("印象已保存");
        onChanged?.();
      });
    },
    { className: "modal-wide" },
  );
}

/** 心情弹层：五种枚举 + 原因 + 近况（手改 = manual，规则下次仍可再改）。 */
function pfOpenMoodModal(partnerId, persona, onChanged, host) {
  const living = persona.living;
  if (!living) return;
  pfOpenInto(host, "人格 · 心情", (body) => {
    body.innerHTML = `
      <p class="modal-desc">心情只有五种。规则是可见的：被明确致谢 → 愉悦；连续两单失败或中止 → 低落；72 小时没有新单落账 → 平静。手改随时生效，下一次规则事件仍可以再改。</p>
      <label class="modal-field"><span>此刻</span>
        <select class="set-input" id="pf-mood">
          ${PF_MOODS.map((mood) => `<option value="${mood}"${mood === living.mood.mood ? " selected" : ""}>${mood}</option>`).join("")}
        </select>
      </label>
      <label class="modal-field"><span>原因（≤60 字，可空）</span>
        <input class="set-input" id="pf-mood-reason" maxlength="60" value="${attr(living.mood.reason)}" />
      </label>
      <label class="modal-field"><span>近况一句（≤60 字，可空）</span>
        <input class="set-input" id="pf-nearby" maxlength="60" value="${attr(living.mood.nearby)}" />
      </label>
      <p class="modal-hint" id="pf-mood-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>取消</button>
        <button class="modal-primary" id="pf-mood-save" type="button">保存</button>
      </div>`;
    const hint = body.querySelector("#pf-mood-hint");
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
    body.querySelector("#pf-mood-save")?.addEventListener("click", async () => {
      const save = body.querySelector("#pf-mood-save");
      if (save.disabled) return;
      save.disabled = true;
      hint.textContent = "保存中…";
      hint.classList.remove("is-error");
      const data = await pfPutLiving(
        partnerId,
        {
          mood: body.querySelector("#pf-mood")?.value,
          moodReason: body.querySelector("#pf-mood-reason")?.value.trim() ?? "",
          nearby: body.querySelector("#pf-nearby")?.value.trim() ?? "",
        },
        hint,
      );
      save.disabled = false;
      if (!data) return;
      closeModal();
      toast("心情已保存");
      onChanged?.();
    });
  });
}

/** 内心生活弹层：愿望清单（可改）+ 日记列表（赞 / 删 / 补一条）+ 成长笔记（只读）。 */
function pfOpenHeartModal(partnerId, persona, onChanged, host) {
  const living = persona.living;
  if (!living) return;
  pfOpenInto(host, 
    "人格 · 内心生活",
    (body) => {
      body.innerHTML = `
        <p class="modal-desc">日记与成长笔记是他在盘点时自己写的；你可以点赞、删掉、补一条，但成长笔记不会回写人设正文。</p>
        <div class="pf-live-block">
          <div class="pf-live-head"><span>愿望清单（≤${10} 条，每条 ≤40 字）</span></div>
          <textarea class="pt-ta" id="pf-wishes" rows="4" placeholder="一行一条">${esc(living.wishes.join("\n"))}</textarea>
          <div class="pf-live-tools"><button class="pf-mini" type="button" id="pf-wishes-save">保存愿望</button></div>
        </div>
        <div class="pf-live-block">
          <div class="pf-live-head"><span>日记（${living.diary.count} 条）</span></div>
          <div class="pf-live-list" id="pf-diary-list"></div>
          <label class="modal-field"><span>补一条日记（≤300 字）</span>
            <textarea class="pt-ta" id="pf-diary-new" rows="2" maxlength="300"></textarea>
          </label>
          <div class="pf-live-tools"><button class="pf-mini" type="button" id="pf-diary-add">写进去</button></div>
        </div>
        <div class="pf-live-block">
          <div class="pf-live-head"><span>成长笔记（最近一节，只读）</span></div>
          <p class="pf-live-text">${living.growth ? esc(living.growth) : "还没有。"}</p>
        </div>
        <p class="modal-hint" id="pf-heart-hint"></p>
        <div class="modal-actions">
          <button class="modal-primary" type="button" data-modal-cancel>关闭</button>
        </div>`;
      const hint = body.querySelector("#pf-heart-hint");
      const list = body.querySelector("#pf-diary-list");
      const paintDiary = (entries) => {
        list.replaceChildren();
        if (entries.length === 0) {
          list.innerHTML = `<p class="pf-hint">还没有日记。每周盘点跑完，他会自己写一条。</p>`;
          return;
        }
        for (const entry of entries) {
          const item = document.createElement("div");
          item.className = "pf-live-item";
          item.innerHTML = `
            <div class="pf-live-head">
              <span>${esc(pfShortTime(entry.at))}${entry.source === "manual" ? " · 手写" : ""}</span>
              <span class="pf-live-tools">
                <button class="pf-mini${entry.liked ? " is-on" : ""}" type="button" data-pf-like>${entry.liked ? "已赞" : "赞"}</button>
                <button class="pf-mini" type="button" data-pf-del>删</button>
              </span>
            </div>
            <p class="pf-live-text">${esc(entry.text)}</p>`;
          item.querySelector("[data-pf-like]").addEventListener("click", async () => {
            const data = await pfPutLiving(
              partnerId,
              { diary: entry.liked ? { unlike: entry.id } : { like: entry.id } },
              hint,
            );
            if (data?.living) paintDiary(data.living.diary.entries);
            onChanged?.();
          });
          item.querySelector("[data-pf-del]").addEventListener("click", async () => {
            const data = await pfPutLiving(partnerId, { diary: { remove: entry.id } }, hint);
            if (data?.living) paintDiary(data.living.diary.entries);
            onChanged?.();
          });
          list.append(item);
        }
      };
      paintDiary(living.diary.entries);
      body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());
      body.querySelector("#pf-wishes-save")?.addEventListener("click", async () => {
        const wishes = String(body.querySelector("#pf-wishes")?.value ?? "")
          .split(/\r?\n/)
          .map((item) => item.trim())
          .filter(Boolean);
        if (wishes.length > 10 || wishes.some((item) => [...item].length > 40)) {
          hint.textContent = "愿望最多 10 条、每条不超过 40 字";
          hint.classList.add("is-error");
          return;
        }
        const data = await pfPutLiving(partnerId, { wishes }, hint);
        if (data) toast("愿望已保存");
        onChanged?.();
      });
      body.querySelector("#pf-diary-add")?.addEventListener("click", async () => {
        const text = body.querySelector("#pf-diary-new")?.value.trim();
        if (!text) return;
        const data = await pfPutLiving(partnerId, { diary: { add: text } }, hint);
        if (data?.living) {
          body.querySelector("#pf-diary-new").value = "";
          paintDiary(data.living.diary.entries);
        }
        onChanged?.();
      });
    },
    { className: "modal-wide" },
  );
}

function pfOpenLivingEditor(partnerId, persona, kind, onChanged, host) {
  if (kind === "impression") pfOpenImpressionModal(partnerId, persona, onChanged, host);
  else if (kind === "mood") pfOpenMoodModal(partnerId, persona, onChanged, host);
  else if (kind === "heart") pfOpenHeartModal(partnerId, persona, onChanged, host);
}

/** 读插件页的父子锁态（2026-11-16）：人设页只关心 effectiveValue / lockedBy；
 *  端点不可用 / 没令牌就返回空 Map，页面按旧行为不锁。 */
async function pfLoadPluginFlags() {
	const rows = new Map();
	try {
		const response = await request("/api/v1/agent/flags", { cache: "no-store" });
		if (!response.ok) return rows;
		const data = await response.json().catch(() => ({}));
		for (const flag of Array.isArray(data.flags) ? data.flags : []) {
			if (flag && typeof flag.key === "string") rows.set(flag.key, flag);
		}
	} catch {
		/* 403 / 网络错误：不锁，照旧可用 */
	}
	return rows;
}

/**
 * 偏好读取开关（2026-11-23 用户口径：开关从「注入 → 偏好」搬进每个人的人设页）。
 * 读一次 `/agent/user-profile` 拿「总闸 + 这一位读不读」；读不到返回 null，这一张卡就不画。
 * 正文仍在「设置 → 注入 → 偏好」改，这里只切这一位的读取。
 */
async function pfLoadUserProfileRead(partnerId) {
	try {
		const response = await request("/api/v1/agent/user-profile", { cache: "no-store" });
		if (!response.ok) return null;
		const data = await response.json().catch(() => null);
		if (!data) return null;
		const agents = Array.isArray(data.agents) ? data.agents : [];
		const row = agents.find((agent) => agent.id === partnerId);
		return { enabled: data.enabled !== false, read: row ? row.read !== false : true };
	} catch {
		return null;
	}
}

async function pfWirePersona(root, partnerId, partner, detail, onDraftChange) {
  const section = root.querySelector("#pf-persona");
  const dimsBox = root.querySelector("#pf-group-dims");
  const cardsBox = root.querySelector("#pf-persona-cards");
  const injectedBox = root.querySelector("#pf-injected-cards");
  const oneshotBox = root.querySelector("#pf-oneshot-cards");
  const recallBox = root.querySelector("#pf-recall-cards");
  const hint = root.querySelector("#pf-persona-hint");
  const navList = root.querySelector("#pf-nav-list");
  const paneTitle = root.querySelector("#pf-pane-title");
  const paneBody = root.querySelector("#pf-pane-body");
  const identityBox = root.querySelector("#pf-identity");
  if (!section || !dimsBox || !cardsBox || !hint || !injectedBox || !oneshotBox || !recallBox) return;

  /** 端点形状与 shared 的 PartnerPersonaView 一致；这里只留界面要用的三样。
   *  persona = null 时（还没读到 / 总开关关）只画岗位动作卡与能力卡（2026-11-15 并入口径）。 */
  let persona = null;
  let personaEnabled = false;
  let saving = false;
  /** 上一次服务端确认的 persona（草稿的对照）；页面级保存成功后整体替换。 */
  let baseline = null;
  const MODULE_IDS = PF_PERSONA_MODULES.map((module) => module.id);
  const SWITCH_IDS = ["moodAffectTone", "nudgeEnabled", "memoryRecallEnabled"];
  const moduleDirty = (id) =>
    Boolean(persona && baseline) && persona.modules?.[id] !== baseline.modules?.[id];
  const switchDirty = (key) =>
    Boolean(persona && baseline) &&
    Boolean(persona.switches?.[key]) !== Boolean(baseline.switches?.[key]);
  const notify = () => onDraftChange?.();
  // 统一草稿控制器（2026-12-18）：身份字段之外的页面草稿都从这里计数 / 保存 / 撤销；
  // dirtyCount 在下方 inline 与控制器定义完成后才被调用（初始 paint 之前）。
  const dirtyCount = () => {
    let count = 0;
    if (persona && baseline) {
      if (persona.preset !== baseline.preset) count += 1;
      for (const id of MODULE_IDS) if (moduleDirty(id)) count += 1;
      for (const key of SWITCH_IDS) if (switchDirty(key)) count += 1;
    }
    for (const key of INLINE_EDITOR_KEYS) if (inlineDirty(key)) count += 1;
    count += greetingCtl.dirtyCount();
    count += disciplineCtl.dirtyCount();
    count += projectCtl.dirtyCount();
    return count;
  };
  // 跨层父子门（2026-11-16）：人设页的子开关不在 FLAG_DEFS 里，只能读插件页返回的
  // effectiveValue / lockedBy，再决定控件锁不锁。读不到就按旧行为（不锁），不挡页面。
  // 插件锁态与偏好读取并行拉：两个都是页面骨架之外的小请求，别串成两跳。
  const [pluginFlags, prefState] = await Promise.all([
    pfLoadPluginFlags(),
    pfLoadUserProfileRead(partnerId),
  ]);
  const PF_PARENT_LABELS = {
    MEMORY_ENABLED: "记忆总闸",
    PARTNER_MEMORY_RECALL: "记忆召回（总闸）",
    COMPANIONS_ENABLED: "执事体系",
  };
  const flagRowOf = (key) => pluginFlags.get(key);
  const flagLockOf = (key) => {
    const row = flagRowOf(key);
    if (!row) return null;
    return row.lockedBy || (row.effectiveValue === "false" || row.value === "false" ? key : null);
  };
  const flagNameOf = (key) => PF_PARENT_LABELS[key] || key;
  const memoryRecallLock = flagLockOf("PARTNER_MEMORY_RECALL");
  const memoryLock = flagLockOf("MEMORY_ENABLED");

  const setHint = (text, isError = false) => {
    hint.textContent = text || "";
    hint.classList.toggle("is-error", Boolean(isError && text));
  };

  const reportDraftError = (message) => {
    setHint(message, true);
    toast(message);
  };
  const greetingCtl = pfCreateGreetingController(partnerId, {
    getSoul: () => String(detail?.soul ?? ""),
    onChange: notify,
    onError: reportDraftError,
  });
  const disciplineCtl = pfCreateDisciplineController(partnerId, {
    onChange: notify,
    onError: reportDraftError,
  });
  const projectCtl = pfCreateProjectController(partnerId, partner, {
    onChange: notify,
    onError: reportDraftError,
    onSaved: (saved) => {
      if (detail && detail.partner) detail.partner.projectIds = saved;
    },
  });

  /* ── 卡片定义 ──
     persona 模块卡：开关 = persona.modules[id]；contract/goal 带编辑弹层，
     discipline/workHistory/currentWork 是纯注入开关（点卡 = 切开关）；纪律卡另外带编辑层。
     row 卡：开关挂在 partner 行字段（PATCH）；plain 卡：无开关，点开即用。 */
  const mod = (id) => PF_PERSONA_MODULES.find((item) => item.id === id);

  const moduleCard = (module) => {
    const on = persona ? persona.modules?.[module.id] === true : null;
    // 学习模块的父闸是记忆总闸：总闸关着时它不跑，但 persona.modules.learning 的存储值保留。
    const lock = module.id === "learning" ? memoryLock : null;
    const hasEditor =
      Boolean(module.editable) ||
      Boolean(module.living) ||
      module.id === "contract" ||
      module.id === "goal" ||
      module.id === "learning" ||
      module.id === "profiles";
    const switchOnly = !hasEditor; // 纯注入开关：点卡 = 切开关
    const card = document.createElement("div");
    card.className = "pf-mod-card";
    const clickable = hasEditor || switchOnly;
    if (clickable) {
      card.classList.add("is-clickable");
      card.dataset.pfCard = module.id;
    }
    // 关 = 不能改、不进提示词（内容保留）：内容卡降半档视觉，点了说一句
    if ((hasEditor && persona && !on) || lock) card.classList.add("is-off");
    const label = document.createElement("div");
    label.className = "pf-mod-label";
    const name = document.createElement("span");
    name.className = "pf-mod-name";
    name.dataset.tip = lock
      ? `${module.tip} 当前「${flagNameOf(lock)}」关着：显示关、不能打开；原设置保留，总闸重开后恢复。`
      : module.tip;
    name.textContent = module.name;
    label.append(name);
    if (persona) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "switch";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", module.name);
      toggle.setAttribute("aria-checked", String(lock ? false : on === true));
      if (lock) {
        toggle.disabled = true;
        toggle.setAttribute("aria-disabled", "true");
      }
      toggle.dataset.pfMod = module.id;
      toggle.innerHTML = `<span class="switch-thumb" aria-hidden="true"></span>`;
      card.append(label, toggle);
    } else {
      // 总开关关着（PARTNER_PERSONA_MODULES=false）= 旧行为"谁也不裁"：卡不带开关，恒可编辑
      card.append(label);
    }
    return card;
  };

  const plainCard = (def) => {
    const card = document.createElement("div");
    card.className = "pf-mod-card is-clickable";
    card.dataset.pfPlain = def.id;
    const label = document.createElement("div");
    label.className = "pf-mod-label";
    const name = document.createElement("span");
    name.className = "pf-mod-name";
    name.dataset.tip = def.tip;
    name.textContent = def.name;
    label.append(name);
    card.append(label);
    return card;
  };

  /**
   * 技能入口（2026-11-26）：技能卡从人设页撤掉，改成一条超链接直达「注入 → 技能」。
   * 技能按人开关全在那一页（顶部选人）；这里只留发现入口，不再重复一套弹层。
   */
  const skillsLinkCard = () => {
    const card = document.createElement("a");
    card.className = "pf-mod-card is-clickable pf-mod-link";
    card.dataset.pfPane = "skills";
    card.href = "#/settings/skills";
    card.dataset.tip = "技能 = 操作手册。按人开关去「设置 → 注入 → 技能」：顶部选人，只给这个人开或关。";
    const label = document.createElement("div");
    label.className = "pf-mod-label";
    const name = document.createElement("span");
    name.className = "pf-mod-name";
    name.textContent = "技能";
    label.append(name);
    const chev = document.createElement("span");
    chev.className = "pf-mod-chev";
    chev.setAttribute("aria-hidden", "true");
    chev.innerHTML = PF_CHEV;
    card.append(label, chev);
    // 带上这个人：注入 → 技能 页读到后直接选到他（一次性，读完即删）。
    card.addEventListener("click", () => {
      try {
        sessionStorage.setItem("lifediary.skillPerson", partnerId);
      } catch {
        // 隐私模式 / 存储满：退回「所有人」，链接本身照常跳
      }
    });
    return card;
  };

  // 每轮固定注入（2026-11-15 打磨二轮命名）：100% 每句话都带，不带筛。
  // 纪律：宿主默认可看、行为纪律可写覆盖；主人数据红线固定。在办 / 履历现查现拼，
  // 点卡看实际注入原文；负责项目在这一区，是因为挂载会让他每轮收到一行项目索引（100%），
  // 而「项目记忆」是另一件事——那些进下面「按相关度召回」的打分池。
  const VIEW_DEFS = [
    {
      id: "discipline",
      name: "纪律",
      tip: "宿主给了一份默认行为纪律；验证铁律、裁决口径、干活期间的安静、提问纪律等七节在右栏逐节改，改完统一走底部保存条。主人数据红线固定注入，不可覆盖。点开编辑或看默认原文。",
      switchKind: "module",
      switchKey: "discipline",
      checked: () => persona?.modules?.discipline === true,
    },
    {
      id: "currentWork",
      name: "在办状态",
      tip: "在办的单、最近一单结果——现查任务记录现拼，固定注入；没活干时整段不出现。点开看现在实际注入的原文。",
    },
    {
      id: "workHistory",
      name: "履历摘要",
      tip: "近 10 单完成 / 失败 / 中止的条数——从干活记录现查现拼，固定注入；没干过活时整段不出现。点开看现在实际注入的原文。",
    },
  ];

  // 一次性请求（2026-11-24；2026-12-17 右栏可改开场提示并预览这次请求）
  const GREETING_DEF = {
    id: "greeting",
    name: "开场问候",
    tip: "新建执事后第一次打开专线时生成一次，跑在隐藏会话里，不属于每轮注入。点开可改开场提示，并查看这次请求的系统提示词与用户消息。",
  };

  // 按相关度召回（2026-11-15 打磨二轮）：记忆四类 + 挂载项目的记忆。先打分再决定进不进，
  // 所以这里没有"原文"可预览——点卡是机制说明 + 去记忆页。开关 = 关掉这一位自动带记忆。
  const RECALL_DEFS = [
    {
      id: "memory",
      name: "记忆 + 项目记忆",
      tip: "经历 / 事实 / 偏好 / 人和物，加上挂载项目的记忆——每轮按你这句话打分，够相关的才浮出。这是子开关：关了这一位不再自动带（还能用 recall 主动查）；总闸在 设置 → 插件（PARTNER_MEMORY_RECALL）。",
      switchKind: "persona",
      switchKey: "memoryRecallEnabled",
      checked: () => persona?.switches?.memoryRecallEnabled !== false,
    },
  ];

  // 独立子开关卡（2026-11-15 打磨二轮）：开关落在 persona.switches，不挂模块。
  // 点卡体 = 切开关（没有编辑层），所以整张卡就是开关的热区。
  const plainSwitchCard = (def) => {
    const card = document.createElement("div");
    card.className = "pf-mod-card is-clickable";
    card.dataset.pfSwitchCard = def.id;
    const label = document.createElement("div");
    label.className = "pf-mod-label";
    const name = document.createElement("span");
    name.className = "pf-mod-name";
    name.dataset.tip = def.tip;
    name.textContent = def.name;
    label.append(name);
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "switch";
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", def.name);
    toggle.setAttribute("aria-checked", String(def.checked() === true));
    toggle.dataset.pfSwitch = def.id === "nudge" ? "nudgeEnabled" : def.id;
    toggle.innerHTML = `<span class="switch-thumb" aria-hidden="true"></span>`;
    card.append(label, toggle);
    return card;
  };

  const viewCard = (def) => {
    const card = document.createElement("div");
    card.className = "pf-mod-card is-clickable";
    card.dataset.pfView = def.id;
    // 记忆 + 项目记忆：父 = 插件页的记忆召回总闸（它自己还受记忆总闸约束）。
    const lock = def.switchKey === "memoryRecallEnabled" ? memoryRecallLock : null;
    if (lock) card.classList.add("is-off");
    const label = document.createElement("div");
    label.className = "pf-mod-label";
    const name = document.createElement("span");
    name.className = "pf-mod-name";
    name.dataset.tip = lock
      ? `${def.tip} 当前「${flagNameOf(lock)}」关着：显示关、不能单独打开；原设置保留，总闸重开后恢复。`
      : def.tip;
    name.textContent = def.name;
    label.append(name);
    if (def.switchKey && persona) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "switch";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", def.name);
      toggle.setAttribute("aria-checked", String(lock ? false : def.checked() === true));
      if (lock) {
        toggle.disabled = true;
        toggle.setAttribute("aria-disabled", "true");
      }
      // 开关落点两种：人格模块开关（纪律）/ 人格子开关（记忆召回）
      if (def.switchKind === "persona") toggle.dataset.pfSwitch = def.switchKey;
      else toggle.dataset.pfMod = def.switchKey;
      toggle.innerHTML = `<span class="switch-thumb" aria-hidden="true"></span>`;
      card.append(label, toggle);
    } else {
      card.append(label);
    }
    // 小箭头 = "点得开"（点卡看原文）；纯装饰，点击照旧冒到卡上
    const chev = document.createElement("span");
    chev.className = "pf-mod-chev";
    chev.setAttribute("aria-hidden", "true");
    chev.innerHTML = PF_CHEV;
    card.append(chev);
    return card;
  };

  const PLAIN_DEFS = {
    project: {
      id: "project",
      name: "负责项目",
      tip: "只管记忆，不限定他能改哪些目录：挂上项目 = ①每轮固定收到一行「你负责的项目：…」（100% 注入）；②这些项目的记忆进召回池，按你这轮的话打分。所有已登记的工作区 / 项目本来就都能读写（文件边界是登记根并集），挂不挂都一样；派出去的 worker 才按单子绑定的项目限定在单个项目里。总闸是部署配置 PARTNER_PROJECT_MEMORY，不在插件页（缺省开）。",
    },
    chain: {
      id: "chain",
      name: "备选模型",
      tip: "主模型不可用时按序降级。",
    },
    routines: {
      id: "routines",
      name: "定时任务",
      tip: "到点让 TA 自己跑一轮的活：内容、时间、暂停都能改。每晚「整理记忆」也在他名下，但它单独调度，不在这张任务列表里。",
    },
  };

  /* ── 偏好（2026-11-23）──
     放在「每轮固定注入」里的一张开关卡：只切这一位读不读主人写的偏好，正文在
     设置 → 注入 → 偏好 改。落 partners.user_profile_read，点一下立刻 PUT，
     不进页面草稿、不受底部保存条管。 */
  const paintPrefCard = () => {
    const old = injectedBox.querySelector("[data-pf-up-read]");
    if (!old) return;
    old.replaceWith(preferenceCard());
  };

  const flipPref = async () => {
    if (!prefState) return;
    if (!prefState.enabled) {
      toast("「偏好」总闸关着（USER_PROFILE_ENABLED=false）");
      return;
    }
    if (prefState.busy) return;
    const next = !prefState.read;
    prefState.busy = true;
    prefState.read = next;
    paintPrefCard();
    try {
      const response = await request(
        `/api/v1/agent/user-profile/agents/${encodeURIComponent(partnerId)}`,
        { method: "PUT", body: JSON.stringify({ read: next }) },
      );
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) throw new Error(data?.message || "保存失败");
      const row = Array.isArray(data.agents)
        ? data.agents.find((agent) => agent.id === partnerId)
        : null;
      prefState.read = row ? row.read !== false : next;
      prefState.enabled = data.enabled !== false;
      toast(next ? "已设为读取偏好" : "已设为不读偏好");
    } catch (error) {
      prefState.read = !next;
      toast(error instanceof Error ? error.message : String(error));
    } finally {
      prefState.busy = false;
      if (pfRouteId() === partnerId) paintPrefCard();
    }
  };

  const preferenceCard = () => {
    const card = document.createElement("div");
    card.className = "pf-mod-card is-clickable";
    card.dataset.pfUpRead = "1";
    const label = document.createElement("div");
    label.className = "pf-mod-label";
    const name = document.createElement("span");
    name.className = "pf-mod-name";
    name.dataset.tip =
      "把你写的偏好（称呼、输入习惯、说话禁忌）每轮当固定背景带给他。关掉只是这一位不读，别的内容不受影响；正文在 设置 → 注入 → 偏好 改。";
    name.textContent = "偏好";
    label.append(name);
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "switch";
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", "读偏好");
    toggle.setAttribute("aria-checked", String(prefState.enabled && prefState.read === true));
    if (!prefState.enabled || prefState.busy) {
      toggle.disabled = true;
      toggle.setAttribute("aria-disabled", "true");
    }
    toggle.innerHTML = `<span class="switch-thumb" aria-hidden="true"></span>`;
    card.classList.toggle("is-off", !prefState.enabled || prefState.read !== true);
    card.append(label, toggle);
    card.addEventListener("click", () => {
      void flipPref();
    });
    return card;
  };

  /* ── B 版：左清单 + 右正文（2026-11-27 三稿）──────────────────
     用户口径：左栏名字下给一句「这是干啥的」，右栏是这一项的正文 + 解释 + 动作；
     能就地看到的就就地画（契约渲染 MD、印象温度、心情、纪律/在办/履历原文），
     只有真要改才进弹层。*/

  /* 左栏分组维度（2026-11-28，照插件页 E2 的 .dims 做法）：同一批条目按 主题 / 频率 / 注入 三套重新归档。
     覆盖由下面的启动断言把关：topic / freq 恰好一次，inject 按 Responses API 的分层口径允许一条落多组。 */
  const GROUP_MODES = {
    topic: {
      label: "主题",
      groups: [
        { label: "他是谁", keys: ["identity", "expression", "values", "scenario"] },
        { label: "他长出来的", keys: ["impression", "mood", "heart", "learning"] },
        { label: "他怎么找你", keys: ["proactivity", "nudge", "greeting"] },
        {
          label: "干活的规矩",
          keys: ["contract", "goal", "discipline", "currentWork", "workHistory", "project"],
        },
        { label: "他读到什么", keys: ["pref", "memory"] },
        { label: "他会什么", keys: ["skills", "tools", "chain", "routines", "profiles"] },
      ],
    },
    freq: {
      label: "频率",
      groups: [
        { label: "常改", keys: ["expression", "values", "impression", "mood", "heart", "pref", "discipline", "goal", "project"] },
        {
          label: "偶尔改",
          keys: ["scenario", "contract", "learning", "proactivity", "nudge", "memory", "currentWork", "workHistory"],
        },
        { label: "少碰", keys: ["identity", "profiles", "chain", "routines", "skills", "tools", "greeting"] },
      ],
    },
    inject: {
      label: "注入",
      // Responses API 的分层：instructions / tools / input / 一次性 / 不进上下文（一条可以落在多层）
      groups: [
        {
          label: "系统提示词",
          keys: ["identity", "expression", "values", "scenario", "pref", "skills", "contract", "goal", "discipline"],
        },
        { label: "工具定义", keys: ["tools"] },
        {
          label: "每轮用户上下文",
          keys: ["currentWork", "workHistory", "project", "impression", "mood", "heart", "learning", "proactivity", "memory"],
        },
        { label: "一次性请求", keys: ["greeting"] },
        { label: "不进上下文", keys: ["profiles", "chain", "routines", "nudge"] },
      ],
    },
  };

  const NAV_NAMES = {
    identity: "人设正文", expression: "口吻", values: "在乎什么", scenario: "处境",
    contract: "岗位契约", goal: "当前目标",
    impression: "印象", mood: "心情", heart: "内心生活", learning: "学习",
    proactivity: "主动性", nudge: "挂念", profiles: "人设库",
    pref: "偏好", discipline: "纪律", currentWork: "在办状态", workHistory: "履历摘要",
    project: "负责项目", memory: "记忆召回",
    chain: "备选模型", routines: "定时任务", skills: "技能", tools: "工具",
    greeting: "开场问候",
  };

  // 每套分组都必须覆盖 NAV_NAMES 全部条目：topic / freq 恰好一次；inject 按分层口径允许一条落多组，只校验覆盖。
  {
    const all = Object.keys(NAV_NAMES);
    for (const [mode, conf] of Object.entries(GROUP_MODES)) {
      const keys = conf.groups.flatMap((group) => group.keys);
      const missing = all.filter((key) => !keys.includes(key));
      const extra = keys.filter((key) => !all.includes(key));
      const dup = keys.filter((key, index) => keys.indexOf(key) !== index);
      const dupBad = mode === "inject" ? [] : dup;
      if (missing.length || extra.length || dupBad.length) {
        throw new Error(
          `pf 分组「${mode}」没对齐：重复 ${dupBad.join(",") || "-"} / 缺 ${missing.join(",") || "-"} / 多 ${extra.join(",") || "-"}`,
        );
      }
    }
  }

  /** 左栏用哪套分组：存 localStorage（刷新后保持），键名固定。 */
  const GROUP_DIM_KEY = "lifediary.pfGroupDim";
  let groupDim = "topic";
  try {
    const saved = localStorage.getItem(GROUP_DIM_KEY);
    if (saved && GROUP_MODES[saved]) groupDim = saved;
  } catch {
    // 读不到就按默认「主题」
  }

  /** 右栏解释：这一项是什么、怎么生效、有什么边界。不是广告，是给人看的说明。 */
  const NAV_ABOUT = {
    impression: "这些是他对具体的人的真实判断，只从结算时真发生的事里提炼。关系温度只有五档文字，跨档会留一条变化账；下面的条目可以手改、删掉，也能手动加一条对主人的印象。",
    mood: "被谢会愉悦、连败会低落、久无单会平静。心情会轻微影响他说话的语气；可以手改。",
    heart: "日记是白天你说的话的原话底稿，不编不升华；成长笔记与愿望只给他自己看，永不回写人设。",
    learning: "只存提炼后的规则和 ≤40 字的短例句，不进日志、不进导出。",
    proactivity: "只加一句「回话末尾可以自然追问」，不新起调度、不自己找时机。",
    nudge: "一天最多一条：在你忙完一轮或周盘点时，挑一条今天相关的事提醒你。要先开着「主动性」才跑得起来；点左边开关会顺手把主动性也打开。",
    profiles: "存整套人格快照（最多 5 份），一键切回。应用快照不会改人设正文。",
    pref: "你写的称呼、输入习惯、说话禁忌，每轮当固定背景带给他。正文在「设置 → 注入 → 偏好」改；这里只切这一位读不读。",
    discipline: "下面是他现在每轮实际会注入的纪律原文，逐节可改；主人数据红线固定注入，不能覆盖。",
    currentWork: "下面是此刻会注入的原文；没活干时整段不出现。",
    workHistory: "下面是此刻会注入的原文；没干过活时整段不出现。",
    project: "挂上只影响记忆：每轮多一行项目索引，这些项目的记忆进召回池打分。文件边界是全部已登记目录，不靠这个限定。",
    memory: "经历 / 事实 / 偏好 / 人和物 + 挂载项目的记忆，每轮按你这句话打分。关掉只是这一位不再自动带，他仍可以用 recall 主动查。",
    chain: "主模型不可用时从前往后试。只在他这条会话里生效。",
    routines: "到点让他自己跑一轮：内容、时间、暂停都能改。每晚「整理记忆」单独调度，不在这张表里。",
    skills: "技能 = 操作手册，按人开或关。右边按钮会跳到「设置 → 注入 → 技能」，已经带着他预选。",
    tools: "右边按钮会跳到「设置 → 注入 → 工具」：按人三态调（常驻 / 按需 / 关），只影响他一个人。",
    greeting: "新建执事后第一次打开专线时，服务端另起一条隐藏会话跑一次，不在侧栏也不在会话列表里。首条请求没有缓存可命中。它和口吻里的「开场白」不是一回事：开场白是常驻的说话起头习惯，这里是一次性的问候请求。",
  };

  /** 带开关的模块。在办 / 履历的两个 module 位恒为 true、用户不能关，所以不给开关。 */
  const MODULE_SWITCH_KEYS = new Set([
    "expression", "values", "scenario", "contract", "goal",
    "impression", "mood", "heart", "learning", "proactivity", "profiles", "discipline",
  ]);

  /** 需要现拉原文的两项（/injection-preview）。纪律改成右栏直接逐节编辑（2026-11-28）。 */
  const PREVIEW_KEYS = new Set(["currentWork", "workHistory"]);

  const navSwitch = (sw) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "switch is-mini";
    button.setAttribute("role", "switch");
    button.setAttribute("aria-label", sw.label || "");
    button.setAttribute("aria-checked", String(sw.checked === true));
    if (sw.disabled) {
      button.disabled = true;
      button.setAttribute("aria-disabled", "true");
    }
    if (sw.kind === "module") button.dataset.pfMod = sw.key;
    else if (sw.kind === "switch") button.dataset.pfSwitch = sw.key;
    else if (sw.kind === "pref") button.dataset.pfPref = "1";
    button.innerHTML = `<span class="switch-thumb" aria-hidden="true"></span>`;
    return button;
  };

  const moduleSwitch = (id) => {
    const lock = id === "learning" ? memoryLock : null;
    return {
      kind: "module",
      key: id,
      checked: lock ? false : persona?.modules?.[id] === true,
      disabled: Boolean(lock),
      label: NAV_NAMES[id] || id,
    };
  };

  /** 左栏模型：名字 + 一句说明 + 开关。分组跟着当前维度走，组 key = `${维度}:${组名}`。 */
  const navModel = () => {
    const rows = [];
    for (const group of GROUP_MODES[groupDim].groups) {
      const groupKey = `${groupDim}:${group.label}`;
      rows.push({ type: "grp", label: group.label, key: groupKey, collapsed: collapsedGroups.has(groupKey) });
      for (const key of group.keys) {
        // 工具总闸关着时整项不出现（与旧版「整段隐藏」同口径）。
        if (key === "tools" && root.querySelector("#pf-tools")?.hidden) continue;
        let sw = null;
        if (key === "nudge") sw = { kind: "switch", key: "nudgeEnabled", checked: persona?.switches?.nudgeEnabled === true, label: "挂念" };
        else if (key === "pref" && prefState) sw = { kind: "pref", checked: prefState.enabled && prefState.read === true, disabled: !prefState.enabled, label: "读偏好" };
        else if (key === "memory") sw = { kind: "switch", key: "memoryRecallEnabled", checked: persona?.switches?.memoryRecallEnabled !== false, disabled: Boolean(memoryRecallLock), label: "记忆召回" };
        else if (MODULE_SWITCH_KEYS.has(key)) sw = moduleSwitch(key);
        rows.push({
          type: "item",
          key,
          name: NAV_NAMES[key] || key,
          sw,
        });
      }
    }
    return rows;
  };

  let selectedKey = "identity";
  /** 左栏分组的收起状态（键 = `${维度}:${组名}`）：只在这一次进页面内有效，换维度各记各的。 */
  const collapsedGroups = new Set();
  let previewState = { data: null, loading: false, error: "" };

  const ensurePreview = () => {
    if (previewState.data || previewState.loading) return;
    previewState.loading = true;
    void (async () => {
      try {
        const response = await request(
          `/api/v1/partners/${encodeURIComponent(partnerId)}/injection-preview`,
          { cache: "no-store" },
        );
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.ok) {
          throw new Error(data.message || data.error || `HTTP ${response.status}`);
        }
        previewState.data = data;
      } catch (error) {
        previewState.error = error.message === "forbidden" ? "无权查看" : error.message;
      } finally {
        previewState.loading = false;
        if (pfRouteId() === partnerId) syncPane();
      }
    })();
  };

  const syncNav = () => {
    if (!navList) return;
    const frag = document.createDocumentFragment();
    let body = null;
    for (const row of navModel()) {
      if (row.type === "grp") {
        const group = document.createElement("div");
        group.className = "pf-nav-group";
        const head = document.createElement("button");
        head.type = "button";
        head.className = "pf-nav-grp";
        head.dataset.pfGroup = row.key;
        head.setAttribute("aria-expanded", String(!row.collapsed));
        head.innerHTML = `${chevSvg("pf-nav-chev chev")}<span>${esc(row.label)}</span>`;
        const wrap = document.createElement("div");
        wrap.className = "pf-nav-body";
        if (row.collapsed) {
          wrap.classList.add("is-collapsed");
          // 行这次始终在 DOM 里：收起时靠 inert 把它们从 Tab / 读屏顺序里摘掉。
          wrap.inert = true;
        }
        const inner = document.createElement("div");
        inner.className = "pf-nav-inner";
        wrap.append(inner);
        group.append(head, wrap);
        frag.append(group);
        body = inner;
        continue;
      }
      const line = document.createElement("div");
      line.className = "pf-nav-row";
      if (row.key === selectedKey) line.classList.add("is-cur");
      if (row.sw && row.sw.checked !== true) line.classList.add("is-off");
      line.dataset.pfSelect = row.key;
      line.setAttribute("role", "button");
      line.tabIndex = 0;
      const name = document.createElement("span");
      name.className = "pf-nav-name";
      name.textContent = row.name;
      line.append(name);
      if (row.sw) line.append(navSwitch(row.sw));
      body?.append(line);
    }
    navList.replaceChildren(frag);
  };

  const emptyLine = (text) => `<p class="pf-pane-empty">${esc(text)}</p>`;

  /* ── 右栏就地编辑（2026-11-28；2026-12-18 统一保存条）──────────
     条目仍在右栏直接摊开正文，但不再有 pane 内「撤销 / 保存」——输入只更新 inlineDrafts，
     pane 底部保存条统一保存 / 撤销；切 pane 重画后从草稿状态恢复，保存从草稿快照读值。 */

  const INLINE_STATIC = { expression: "style", values: "values", scenario: "scenario" };
  const INLINE_EDITOR_KEYS = ["expression", "values", "scenario", "contract", "goal"];
  /** 空契约只在这一次进页面时预填一次系统模板；撤销 / 存空之后不再回填。 */
  let contractSeedDone = false;

  /** 未保存的就地输入：静态模块存「字段 → 表单原文」，契约 / 目标存 {contract} / {currentGoal}。 */
  const inlineDrafts = new Map();
  /** 每个编辑器的可见提示 / 错误（保存失败、校验不通过时保留到下次编辑）。 */
  const inlineHints = new Map();

  /** 服务端字段值 → 表单原文（行文本、数字、下拉默认「不限」都对齐渲染时的样子）。 */
  const pfFieldRaw = (field, value) => {
    if (pfIsMulti(field)) return Array.isArray(value) ? value.map((item) => String(item ?? "")) : [];
    if (field.kind === "lines") return Array.isArray(value) ? value.join("\n") : "";
    if (field.kind === "keywords") return Array.isArray(value) ? value.join("、") : "";
    if (field.kind === "number") return typeof value === "number" ? String(value) : "";
    if (field.kind === "select") return typeof value === "string" && value ? value : field.options[0];
    return value == null ? "" : String(value);
  };

  /** 表单原文 → 渲染用字段值（只决定 input / textarea 里显示什么）。 */
  const pfFieldValue = (field, raw) => {
    if (pfIsMulti(field)) return Array.isArray(raw) ? raw : [];
    if (field.kind === "lines") return String(raw).split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
    if (field.kind === "keywords") return String(raw).split(/[,，、]/).map((item) => item.trim()).filter(Boolean);
    if (field.kind === "number") {
      const text = String(raw).trim();
      const num = Number(text);
      return text && Number.isFinite(num) ? num : undefined;
    }
    return raw;
  };

  const inlineFieldMarkup = (field, raw) =>
    pfPersonaFieldMarkup(field, { [field.key]: pfFieldValue(field, raw) }, { live: true });

  /** 右栏表单当前值（一律表单原文）：既是草稿快照，也是脏判断的一边。 */
  const inlineSnapshot = (key) => {
    if (key === "contract") {
      const node = paneBody.querySelector("#pf-inline-contract");
      return { contract: node ? node.value : String(detail.contract ?? "") };
    }
    if (key === "goal") {
      const node = paneBody.querySelector("#pf-inline-goal");
      return { currentGoal: node ? node.value : String(detail.currentGoal ?? "") };
    }
    const raw = {};
    for (const field of PF_PERSONA_EDITORS[INLINE_STATIC[key]].fields) {
      if (pfIsMulti(field)) {
        // 空行也留在草稿里：刚点「＋」加的空行要跟着重画活下来（判脏时另做归一化）。
        raw[field.key] = [...paneBody.querySelectorAll(`[data-pf-rows="${field.key}"] [data-pf-row-input]`)]
          .map((node) => node.value);
        continue;
      }
      const node = paneBody.querySelector(`[data-pf-field="${field.key}"]`);
      raw[field.key] = node ? node.value : "";
    }
    return raw;
  };

  /** 服务端当前值（同一套表单原文）：草稿脏不脏只跟它比。 */
  const inlineSaved = (key) => {
    if (key === "contract") return { contract: String(detail.contract ?? "") };
    if (key === "goal") return { currentGoal: String(detail.currentGoal ?? "") };
    const data = persona?.contents?.[INLINE_STATIC[key]] ?? {};
    const raw = {};
    for (const field of PF_PERSONA_EDITORS[INLINE_STATIC[key]].fields) raw[field.key] = pfFieldRaw(field, data[field.key]);
    return raw;
  };

  /** 草稿快照（不依赖当前 DOM）：有草稿用草稿，否则回落到服务端当前值。 */
  const inlineDraft = (key) => {
    const saved = inlineSaved(key);
    if (key === "contract") {
      const draft = inlineDrafts.get("contract");
      return { contract: String(draft && "contract" in draft ? draft.contract : saved.contract) };
    }
    if (key === "goal") {
      const draft = inlineDrafts.get("goal");
      return { currentGoal: String(draft && "currentGoal" in draft ? draft.currentGoal : saved.currentGoal) };
    }
    const draft = inlineDrafts.get(key);
    if (!draft) return saved;
    const out = {};
    for (const field of PF_PERSONA_EDITORS[INLINE_STATIC[key]].fields) {
      out[field.key] = field.key in draft ? draft[field.key] : saved[field.key];
    }
    return out;
  };

  /** 数组字段的空行只是「还没填」的占位：判脏时两侧都剔掉，避免空行把保存按钮点亮。 */
  const pfDraftCompare = (key, raw) => {
    const conf = PF_PERSONA_EDITORS[INLINE_STATIC[key]];
    if (!conf) return raw;
    const out = { ...raw };
    for (const field of conf.fields) {
      if (!pfIsMulti(field) || !Array.isArray(out[field.key])) continue;
      out[field.key] = out[field.key].filter((text) => String(text ?? "").trim() !== "");
    }
    return out;
  };

  const inlineDirty = (key) => {
    if (key === "contract") return inlineDraft(key).contract !== inlineSaved(key).contract;
    if (key === "goal") return inlineDraft(key).currentGoal !== inlineSaved(key).currentGoal;
    return JSON.stringify(pfDraftCompare(key, inlineDraft(key))) !== JSON.stringify(pfDraftCompare(key, inlineSaved(key)));
  };

  /** 提示 / 错误：写进 inlineHints 并同步当前 pane（重画后也能带回）。 */
  const syncInlineHintDom = (key) => {
    const box = paneBody.querySelector(`[data-pf-inline="${key}"]`);
    const node = box?.querySelector("[data-pf-inline-hint]");
    if (!node) return;
    const state = inlineHints.get(key);
    node.textContent = state?.text || "";
    node.classList.toggle("is-error", Boolean(state?.isError && state.text));
  };
  const sayInline = (key, text, isError = false) => {
    if (text) inlineHints.set(key, { text, isError: Boolean(isError) });
    else inlineHints.delete(key);
    syncInlineHintDom(key);
  };
  const clearInlineHint = (key) => {
    if (!inlineHints.has(key)) return;
    inlineHints.delete(key);
    syncInlineHintDom(key);
  };

  /** 把校验 / 保存错误说到看得见的地方：pane 开着写 pane hint；校验失败且 pane 没开就切过去。 */
  const reportInlineError = (key, message, { focusField = null, autoSwitch = false } = {}) => {
    sayInline(key, message, true);
    if (autoSwitch && selectedKey !== key) {
      selectedKey = key;
      paint();
    }
    if (selectedKey === key) {
      const box = paneBody.querySelector(`[data-pf-inline="${key}"]`);
      if (box && focusField) {
        box
          .querySelector(
            pfIsMulti(focusField)
              ? `[data-pf-rows="${focusField.key}"] [data-pf-row-input]`
              : `[data-pf-field="${focusField.key}"]`,
          )
          ?.focus();
      }
      return;
    }
    setHint(message, true);
    toast(message);
  };

  /** 契约的「套用模板」只在正文空着时露出（pane 内已无独立保存/撤销按钮）。 */
  const syncInlineActions = () => {
    const box = paneBody.querySelector("[data-pf-inline]");
    if (!box) return;
    const tpl = box.querySelector("[data-pf-inline-tpl]");
    const area = box.querySelector("#pf-inline-contract");
    if (tpl && area) tpl.hidden = Boolean(area.value.trim());
  };

  /** 硬限制列表：计数按实际行数算（8 行就是 8/8），「＋ 添加一条」按行数到上限禁用。 */
  const syncRowsUi = (key) => {
    const field = PF_PERSONA_EDITORS[INLINE_STATIC[selectedKey]]?.fields.find((item) => item.key === key);
    const box = paneBody.querySelector(`[data-pf-rows="${key}"]`);
    if (!field || !box) return;
    const count = box.querySelectorAll("[data-pf-row-input]").length;
    const countNode = paneBody.querySelector(`[data-pf-rows-count="${key}"]`);
    if (countNode) countNode.textContent = `${count}/${field.max}`;
    const add = paneBody.querySelector(`[data-pf-row-add="${key}"]`);
    if (add) add.disabled = count >= field.max;
  };

  /** 备用风格空着时，切换概率没有意义：直接收起整行（不删值）。 */
  const syncAltStyle = () => {
    const alt = paneBody.querySelector('[data-pf-field="altStyle"]');
    const wrap = paneBody.querySelector('[data-pf-wrap="switchProbability"]');
    if (alt && wrap) wrap.hidden = !alt.value.trim();
  };

  /** 字数硬限制的实时计数（0/300），替代标签上的「≤300 字」文案。 */
  const syncCounts = () => {
    for (const node of paneBody.querySelectorAll("[data-pf-count]")) {
      const key = node.dataset.pfCount;
      const field = PF_PERSONA_EDITORS[INLINE_STATIC[selectedKey]]?.fields.find((item) => item.key === key);
      const input = paneBody.querySelector(`[data-pf-field="${key}"]`);
      if (!field || !input) continue;
      node.textContent = `${[...String(input.value)].length}/${field.limit}`;
    }
  };

  const inlineShell = (key, bodyHtml) => {
    const state = inlineHints.get(key);
    const hintHtml = state?.text
      ? `<p class="pf-pane-hint${state.isError ? " is-error" : ""}" data-pf-inline-hint>${esc(state.text)}</p>`
      : `<p class="pf-pane-hint" data-pf-inline-hint></p>`;
    return `<div class="pf-edit" data-pf-inline="${attr(key)}">
      ${bodyHtml}
      ${hintHtml}
    </div>`;
  };

  /** 口吻 / 里子 / 处境：字段表单就地摊开。口吻走 B 版（只露四项，其余进「更多」）。 */
  const inlineStatic = (key) => {
    if (!persona) return emptyLine("人格模块总开关关着（PARTNER_PERSONA_MODULES=false）：这里只读，不在页面上改。");
    const conf = PF_PERSONA_EDITORS[INLINE_STATIC[key]];
    const data = persona.contents?.[INLINE_STATIC[key]] ?? {};
    const draft = inlineDrafts.get(key);
    const fieldOf = (id) => conf.fields.find((field) => field.key === id);
    const rawOf = (field) => (draft && field.key in draft ? draft[field.key] : pfFieldRaw(field, data[field.key]));
    const fieldHtml = (field) => inlineFieldMarkup(field, rawOf(field));
    const off = persona.modules?.[key] !== true
      ? `<p class="pf-pane-note">模块关着：改了不进提示词。</p>`
      : "";

    if (conf.layout === "stacked") {
      // 里子 / 在乎什么（2026-11-28）：两条主框平铺，其余五项进「更多」。
      const main = (conf.main || []).map((id) => fieldHtml(fieldOf(id))).join("");
      const moreFields = (conf.more || []).map((id) => fieldHtml(fieldOf(id))).join("");
      const more = moreFields
        ? `<details class="pf-more">
            <summary data-tip="怕什么、喜好、厌恶、来劲的事、关键词">${chevSvg("pf-more-chev chev")}<span>更多</span></summary>
            <div class="pf-more-body">${moreFields}</div>
          </details>`
        : "";
      return inlineShell(key, `${off}<div class="pf-edit-grid">${main}${more}</div>`);
    }
    if (conf.layout !== "voice") {
      return inlineShell(key, `${off}<div class="pf-edit-grid">${conf.fields.map(fieldHtml).join("")}</div>`);
    }

    /* 口吻 B 版（2026-11-28）：一个正文、一行两格、口癖 chips、其余五项收进「更多」。
       手写的这几行标签也把字段表的 hint 挂到 data-tip，不在这里另写解释。 */
    const chipsBlock = (field) => pfPersonaChipsMarkup(field, rawOf(field));
    const tipOf = (field) => (field.hint ? ` data-tip="${attr(field.hint)}"` : "");

    const speak = fieldOf("speakStyle");
    const speakText = String(rawOf(speak) ?? "");
    const hero = `<div class="pf-voice-hero">
      <div class="pf-chips-line"><span${tipOf(speak)}>${esc(speak.label)}</span><em data-pf-count="speakStyle">${[...speakText].length}/${speak.limit}</em></div>
      <textarea class="pt-ta" rows="${speak.rows || 4}" maxlength="${speak.limit}" data-pf-field="speakStyle"
                spellcheck="false"${speak.placeholder ? ` placeholder="${attr(speak.placeholder)}"` : ""}>${esc(speakText)}</textarea>
    </div>`;

    const lenField = fieldOf("sentenceLength");
    const lenValue = rawOf(lenField);
    const lenSelected = typeof lenValue === "string" && lenValue ? lenValue : lenField.options[0];
    const pair = `<div class="pf-voice-pair">
      <label class="pf-voice-cell"><span${tipOf(lenField)}>${esc(lenField.label)}</span>
        <select class="modal-input" data-pf-field="sentenceLength">${lenField.options
          .map((option) => `<option value="${attr(option)}"${option === lenSelected ? " selected" : ""}>${esc(option)}</option>`)
          .join("")}</select></label>
      <label class="pf-voice-cell"><span${tipOf(fieldOf("emojiHabit"))}>${esc(fieldOf("emojiHabit").label)}</span>
        <input class="modal-input" type="text" maxlength="${fieldOf("emojiHabit").limit}" data-pf-field="emojiHabit"
               value="${attr(String(rawOf(fieldOf("emojiHabit")) ?? ""))}"${fieldOf("emojiHabit").placeholder
                 ? ` placeholder="${attr(fieldOf("emojiHabit").placeholder)}"`
                 : ""} /></label>
    </div>`;

    const more = `<details class="pf-more">
      <summary data-tip="忌用语、示例对话、开场白、备用风格、切换概率">${chevSvg("pf-more-chev chev")}<span>更多</span></summary>
      <div class="pf-more-body">
        ${chipsBlock(fieldOf("taboos"))}
        ${fieldHtml(fieldOf("exampleDialogues"))}
        ${fieldHtml(fieldOf("openingLine"))}
        ${fieldHtml(fieldOf("altStyle"))}
        ${fieldHtml(fieldOf("switchProbability"))}
      </div>
    </details>`;

    return inlineShell(key, `${off}<div class="pf-voice">${hero}${pair}${chipsBlock(fieldOf("catchphrases"))}${more}</div>`);
  };

  /** 岗位契约：永远是可改的原文（2026-11-28 起不再有预览态）；空契约预填系统模板（算一次未保存草稿，撤销回到空）。 */
  const inlineContract = () => {
    if (!("contract" in detail)) return emptyLine("岗位契约未启用（PARTNER_CONTRACT=false）。");
    const saved = String(detail.contract ?? "");
    let draft = inlineDrafts.get("contract");
    if (!draft && !saved.trim() && !contractSeedDone) {
      contractSeedDone = true;
      draft = { contract: CS_CONTRACT_TEMPLATE };
      inlineDrafts.set("contract", draft);
      notify();
    }
    const text = draft ? draft.contract : saved;
    // 提示跟着「还是模板原文」走，不跟着种模板那一帧走：改了模板就收起来，重画也还在。
    const onTemplate = !saved.trim() && Boolean(draft) && String(text) === CS_CONTRACT_TEMPLATE;
    // 只有正文空着（要露「套用模板」）才渲染那条按钮行：有正文就不留 28px 的空行。
    const tplRow = text.trim()
      ? ""
      : `<div class="pf-pane-actions pf-pane-actions-top">
         <button class="ghost" type="button" data-pf-inline-tpl>套用模板</button>
       </div>`;
    return inlineShell(
      "contract",
      `${onTemplate ? `<p class="pf-pane-note">系统默认模板：可按需修改，保存后生效。</p>` : ""}
       ${tplRow}
       <textarea class="pf-contract" id="pf-inline-contract" rows="14" spellcheck="false"
                 aria-label="岗位契约"
                 data-tip="调岗用：职责范围、决策分级、验收标准、汇报对象。改完下一轮起用；系统默认模板只是起点，可按需修改。">${esc(text)}</textarea>`,
    );
  };

  /** 当前目标：原文 + 目标模式的状态行与动作。 */
  const inlineGoal = () => {
    const draft = inlineDrafts.get("goal");
    const text = draft ? draft.currentGoal : String(detail.currentGoal ?? "");
    const goal = detail.goal ?? null;
    const next = goal ? goalActionFor(goal) : null;
    const status = goal ? `<p class="pf-pane-sub" data-pf-goal-status>${esc(goalStatusText(goal))}</p>` : "";
    const action = next ? `<p class="pf-pane-sub"><button class="ghost" type="button" data-pf-goal-action>${esc(next.label)}</button></p>` : "";
    const milestones = milestoneSectionVisible(state.capabilities, text)
      ? `<div class="pf-milestones" data-pf-milestones></div>`
      : "";
    return inlineShell(
      "goal",
      `${status}${action}
       <textarea class="pf-contract" id="pf-inline-goal" rows="6" maxlength="1000" spellcheck="false"
                 aria-label="当前目标" data-tip="这一阵在奔什么。写了他每轮都记得；留空 = 清除目标。">${esc(text)}</textarea>${milestones}`,
    );
  };

  /**
   * 就地保存（统一走底部保存条）：从草稿快照读值，不依赖当前 pane / DOM；
   * 成功清对应 inlineDrafts 并更新服务端基线，失败保留草稿并给可见错误。
   */
  const saveInline = async (key) => {
    if (!INLINE_EDITOR_KEYS.includes(key)) return true;
    if (!inlineDirty(key)) return true;

    if (key === "contract") {
      if (!("contract" in detail)) {
        reportInlineError("contract", "岗位契约未启用（PARTNER_CONTRACT=false）。");
        return false;
      }
      const submitted = inlineDraft("contract").contract;
      sayInline("contract", "保存中…");
      try {
        const response = await request(`/api/v1/partners/${encodeURIComponent(partnerId)}/contract`, {
          method: "PUT",
          body: JSON.stringify({ contract: submitted }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          reportInlineError("contract", data.message || data.error || `没存成：HTTP ${response.status}`);
          return false;
        }
        const current = inlineDraft("contract").contract;
        detail.contract = data.contract ?? submitted;
        detail.contractVersion = data.contractVersion ?? detail.contractVersion;
        if (current === submitted) inlineDrafts.delete("contract");
        sayInline("contract", "");
        setHint("岗位契约已保存，下一轮起用。");
        toast("岗位契约已保存");
        return true;
      } catch (error) {
        if (error.message !== "forbidden") reportInlineError("contract", `没存成：${error.message}`);
        return false;
      }
    }

    if (key === "goal") {
      const submitted = inlineDraft("goal").currentGoal;
      sayInline("goal", "保存中…");
      try {
        const data = await pfPatchPartner(partnerId, { currentGoal: submitted });
        const current = inlineDraft("goal").currentGoal;
        detail.currentGoal = data.partner?.currentGoal ?? submitted;
        detail.goal = data.goal ?? null;
        if (current === submitted) inlineDrafts.delete("goal");
        sayInline("goal", "");
        setHint(submitted.trim() ? "当前目标已保存，下次对话起生效。" : "已清除目标。");
        toast("当前目标已更新");
        return true;
      } catch (error) {
        if (error.message !== "forbidden") reportInlineError("goal", `没存成：${error.message}`);
        return false;
      }
    }

    // 静态模块：先按 shared 的上限逐字段校验，过了再发（服务端仍全量复核）。
    const conf = PF_PERSONA_EDITORS[INLINE_STATIC[key]];
    const draft = inlineDraft(key);
    const values = {};
    for (const field of conf.fields) {
      const raw = draft[field.key];
      if (raw === undefined) continue;
      const parsed = pfPersonaValue(field, raw);
      if (parsed.problem) {
        reportInlineError(key, parsed.problem, { focusField: field, autoSwitch: true });
        return false;
      }
      values[field.key] = parsed.value;
    }
    if (!persona) {
      reportInlineError(key, "人格模块总开关关着，这一页只读，不在页面上改。", { autoSwitch: true });
      return false;
    }
    sayInline(key, "保存中…");
    try {
      const response = await request(`/api/v1/partners/${encodeURIComponent(partnerId)}/persona`, {
        method: "PUT",
        body: JSON.stringify({ contents: { [INLINE_STATIC[key]]: values } }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) {
        reportInlineError(key, data.message || data.error || `没存成：HTTP ${response.status}`);
        return false;
      }
      const current = inlineDraft(key);
      persona.contents = data.contents || persona.contents;
      if (baseline && data.contents) baseline.contents = JSON.parse(JSON.stringify(data.contents));
      if (JSON.stringify(current) === JSON.stringify(draft)) inlineDrafts.delete(key);
      sayInline(key, "");
      setHint(`${conf.title}已保存。`);
      toast(`${conf.title}已保存`);
      return true;
    } catch (error) {
      if (error.message !== "forbidden") reportInlineError(key, `没存成：${error.message}`);
      return false;
    }
  };

  const livingLearning = () => {
    const voice = persona?.voice;
    const rules = Array.isArray(voice?.rules) ? voice.rules : [];
    const parts = [
      `<div class="pf-pane-kv"><span>学的规则</span><b>${voice?.ruleCount ?? 0} 条</b><span class="pf-read-meta">黑话 ${voice?.jargonCount ?? 0} 个</span></div>`,
    ];
    if (rules.length) {
      parts.push(
        `<ul class="pf-pane-list">${rules
          .slice(0, 8)
          .map((rule) => `<li>${esc(rule.text || "")}</li>`)
          .join("")}</ul>`,
      );
    } else {
      parts.push(emptyLine("还没学到东西——多聊几次，他会自己总结你的说法。"));
    }
    return parts.join("");
  };

  /** 印象 / 心情 / 内心生活：右栏只读，手改收进标题 ⋯ 的「手动修正」（2026-11-28）。 */
  const READONLY_LIVING = new Set(["impression", "mood", "heart"]);

  /** 只读正文：只用右栏现成的 kv / sub / list / quote，不新增大卡片。 */
  const livingReadonly = (key) => {
    const living = persona?.living;
    if (!living) return emptyLine("还没读到他的状态，稍后再看。");
    const stamp = (at) => {
      const text = pfShortTime(at);
      return text ? `<span class="pf-read-meta">${esc(text)}</span>` : "";
    };
    if (key === "impression") {
      const list = Array.isArray(living.impressions) ? living.impressions : [];
      const parts = [
        `<div class="pf-pane-kv"><span>关系温度</span><b>${esc(living.ownerTier || "生疏")}</b></div>`,
        living.tierNote ? `<p class="pf-pane-sub">最近一次变化：${esc(living.tierNote)}</p>` : "",
      ];
      if (!list.length) {
        parts.push(emptyLine("还没有印象。开着他相处一阵，结算时会自己长出来。"));
      } else {
        parts.push(
          `<ul class="pf-pane-list">${list
            .map((entry) => `<li>对${esc(entry.subjectName)}：${esc(entry.text)}${stamp(entry.at)}</li>`)
            .join("")}</ul>`,
        );
      }
      return parts.join("");
    }
    if (key === "mood") {
      const mood = living.mood ?? {};
      return [
        `<div class="pf-pane-kv"><span>此刻</span><b>${esc(mood.mood || "平静")}</b>${stamp(mood.updatedAt)}</div>`,
        mood.reason ? `<p class="pf-pane-sub">原因：${esc(mood.reason)}</p>` : "",
        mood.nearby ? `<p class="pf-pane-sub">近况：${esc(mood.nearby)}</p>` : "",
      ].join("");
    }
    const diary = living.diary ?? {};
    const entries = Array.isArray(diary.entries) ? diary.entries : [];
    const wishes = Array.isArray(living.wishes) ? living.wishes : [];
    const parts = [
      `<div class="pf-pane-kv"><span>日记</span><b>${diary.count ?? entries.length} 条</b>${entries[0] ? stamp(entries[0].at) : ""}</div>`,
    ];
    parts.push(
      entries[0]
        ? `<p class="pf-pane-quote">${esc(entries[0].text)}</p>`
        : emptyLine("还没有日记。每周盘点跑完，他会自己写一条。"),
    );
    parts.push(
      `<div class="pf-pane-kv"><span>成长笔记</span></div>`,
      living.growth ? `<p class="pf-pane-sub">${esc(living.growth)}</p>` : emptyLine("还没有成长笔记。"),
      `<div class="pf-pane-kv"><span>愿望</span><b>${wishes.length} 条</b></div>`,
      wishes.length
        ? `<ul class="pf-pane-list">${wishes.map((wish) => `<li>${esc(wish)}</li>`).join("")}</ul>`
        : emptyLine("还没有愿望。"),
    );
    return parts.join("");
  };

  const paneContent = (key) => {
    if (INLINE_STATIC[key]) return inlineStatic(key);
    if (key === "contract") return inlineContract();
    if (key === "goal") return inlineGoal();
    if (key === "learning") return livingLearning();
    if (READONLY_LIVING.has(key)) return livingReadonly(key);
    if (PREVIEW_KEYS.has(key)) {
      if (previewState.error) return emptyLine(`读不到原文：${previewState.error}`);
      if (!previewState.data) return emptyLine("读取中…");
      const text = previewState.data[key];
      if (!text) return emptyLine(PF_VIEW_FIELDS[key]?.empty || "现在没有这一段。");
      return `<pre class="pf-pane-pre">${esc(text)}</pre>`;
    }
    return "";
  };

  const paneAction = (key) => {
    if (key === "skills") return `<a class="ghost" href="#/settings/skills" data-pf-link="skills">去「注入 → 技能」</a>`;
    if (key === "tools") return `<a class="ghost" href="#/settings/tools" data-pf-link="tools">去「注入 → 工具」</a>`;
    return "";
  };

  /** 原来只能进弹层的编辑块：现在直接挂进右栏（2026-11-28），保存逻辑仍是原来那份。
      印象 / 心情 / 内心生活 2026-11-28 改只读，不再挂编辑层（手改走标题 ⋯ 的「手动修正」）。 */
  const INLINE_MOUNT = new Set([
    "profiles", "discipline", "project", "chain", "routines", "greeting",
  ]);

  const reloadLivingInline = () => {
    void pfReloadPersona(partnerId).then((next) => {
      if (!next) return;
      applyServerPersona(next, true);
      paint();
      notify();
    });
  };

  const mountInline = (key) => {
    if (key === "profiles") {
      if (!persona) {
        paneBody.innerHTML = emptyLine("人格模块总开关关着，人设库读不到。");
        return;
      }
      pfOpenProfilesModal(partnerId, persona, (applied) => {
        if (applied) baseline = JSON.parse(JSON.stringify(persona));
        paint();
        notify();
      }, paneBody);
      return;
    }
    if (key === "discipline") {
      pfOpenDisciplineEditor(partnerId, () => paint(), paneBody, disciplineCtl);
      return;
    }
    if (key === "project") {
      if (!("projectIds" in partner)) {
        paneBody.innerHTML = emptyLine("项目记忆未启用（PARTNER_PROJECT_MEMORY=false）。");
        return;
      }
      void pfOpenProjectEditor(partnerId, partner, () => paint(), paneBody, projectCtl);
      return;
    }
    if (key === "chain") {
      pfOpenChainModal(partnerId, detail, () => paint(), paneBody);
      return;
    }
    if (key === "routines") {
      // 每晚整理要先拉一次状态才画得出来；先给一行占位，别让右栏空着。
      paneBody.innerHTML = emptyLine("读取中…");
      // 摘要已撤，计数回调只为满足既有签名；不重画，避免重挂成循环。
      void pfOpenRoutinesModal(partnerId, () => {}, paneBody);
      return;
    }
    if (key === "greeting") {
      pfOpenGreetingRecord(partnerId, paneBody, detail?.soul ?? "", greetingCtl);
    }
  };

  const paneView = (key) => {
    const about = NAV_ABOUT[key] || "";
    // 自己有正文的（口吻/里子/处境）和自带说明的编辑块（印象/心情/…）不再叠一段解释。
    const showAbout = about && !["expression", "values", "scenario", "identity"].includes(key) && !INLINE_MOUNT.has(key) && !READONLY_LIVING.has(key);
    const parts = [];
    if (showAbout) parts.push(`<p class="pf-pane-about">${esc(about)}</p>`);
    parts.push(paneContent(key));
    const action = paneAction(key);
    if (action) parts.push(`<div class="pf-pane-actions">${action}</div>`);
    return parts.join("");
  };

  const syncPane = () => {
    if (!paneBody || !paneTitle) return;
    const items = navModel().filter((row) => row.type === "item");
    let current = items.find((row) => row.key === selectedKey);
    if (!current) {
      selectedKey = "identity";
      current = items.find((row) => row.key === "identity");
    }
    paneTitle.textContent = current ? current.name : "";
    // 解释不常驻：每个页签的说明挂在标题的 data-tip 上（悬停出全站小黑卡，2026-11-28）。
    const about = NAV_ABOUT[selectedKey] || "";
    if (about) paneTitle.dataset.tip = about;
    else paneTitle.removeAttribute("data-tip");
    const head = paneTitle.parentElement;
    const readonly = READONLY_LIVING.has(selectedKey);
    let paneMore = head?.querySelector("[data-pf-pane-more]");
    if (readonly && head) {
      if (!paneMore) {
        paneMore = document.createElement("button");
        paneMore.type = "button";
        paneMore.className = "pf-pane-more";
        paneMore.dataset.pfPaneMore = "";
        paneMore.setAttribute("aria-haspopup", "menu");
        paneMore.setAttribute("aria-expanded", "false");
        paneMore.setAttribute("aria-label", "这一页的更多操作");
        paneMore.textContent = "⋯";
        head.append(paneMore);
      }
    } else if (paneMore) {
      paneMore.remove();
    }
    const isIdentity = selectedKey === "identity";
    if (identityBox) identityBox.hidden = !isIdentity;
    paneBody.hidden = isIdentity;
    if (isIdentity) {
      paneBody.replaceChildren();
      return;
    }
    // 折叠态跨重画保留：保存 / 重置 / 计数回来都会重画右栏，别把刚展开的「更多」收回去。
    const openGroups = new Map(
      [...paneBody.querySelectorAll(".pf-more")].map((node) => [
        node.querySelector("summary span")?.textContent ?? "",
        node.open,
      ]),
    );
    paneBody.innerHTML = paneView(selectedKey);
    for (const node of paneBody.querySelectorAll(".pf-more")) {
      const title = node.querySelector("summary span")?.textContent ?? "";
      if (openGroups.has(title)) node.open = openGroups.get(title);
    }
    // 编辑块直接挂进右栏（原来是弹层）：挂完再点亮保存态。
    if (INLINE_MOUNT.has(selectedKey)) mountInline(selectedKey);
    // 阶段 4.1 目标与里程碑：当前目标页的里程碑折叠区（能力开且已有目标才渲染）
    if (selectedKey === "goal") {
      const milestonesBox = paneBody.querySelector("[data-pf-milestones]");
      const goalText = String(detail?.currentGoal ?? inlineDrafts.get("goal")?.currentGoal ?? "");
      if (milestonesBox && milestoneSectionVisible(state.capabilities, goalText)) {
        mountMilestonePanel(milestonesBox, { partnerId });
      }
    }
    // 草稿还在（切走再回来 / 后台计数回来重画）：从 inlineDrafts 恢复输入与提示，底部条计数同步。
    syncInlineActions();
    syncCounts();
    syncAltStyle();
    if (PREVIEW_KEYS.has(selectedKey)) ensurePreview();
  };

  const syncLayout = () => {
    syncNav();
    syncPane();
  };

  /** 分组维度用共享胶囊组件（.segmented.slide + mountSegmented）：按钮只建一次，切维度只改 aria-checked
      再 syncSegmented —— 滑行层由组件按实测矩形挪过去（2026-11-28）。 */
  const renderDims = () => {
    if (!dimsBox) return;
    if (dimsBox.dataset.pfDimsBuilt !== "1") {
      dimsBox.innerHTML = Object.entries(GROUP_MODES)
        .map(([mode, conf]) => `<button type="button" data-pf-group-dim="${attr(mode)}" aria-checked="${mode === groupDim}">${esc(conf.label)}</button>`)
        .join("");
      dimsBox.dataset.pfDimsBuilt = "1";
      mountSegmented(dimsBox);
    }
    for (const button of dimsBox.querySelectorAll("button")) {
      button.setAttribute("aria-checked", String(button.dataset.pfGroupDim === groupDim));
    }
    syncSegmented(dimsBox);
  };

  const paint = () => {
    // 分组维度分段条（照插件页 E2 的 .dims）：占原来预设条的位置，切换只重排左栏
    renderDims();

    // 统一卡片区（组标题只做扫读锚）：怎么说 → 岗位 → 心里长的 → 能力
    cardsBox.replaceChildren();
    const groupTitle = (text) => {
      const title = document.createElement("p");
      title.className = "pf-group-title";
      title.textContent = text;
      cardsBox.append(title);
    };

    groupTitle("怎么说");
    for (const id of ["expression", "values", "scenario"]) cardsBox.append(moduleCard(mod(id)));

    // 岗位组（2026-11-15 打磨）：纪律 / 履历 / 在办搬去下面的「注入的内容」，
    // 接派单退役（领域这套没用起来；机制与 env 总闸不动）。
    // 岗位组：契约 / 目标（负责项目已移到下面「每轮固定注入」——它是 100% 注入的一行索引）
    groupTitle("岗位");
    for (const id of ["contract", "goal"]) cardsBox.append(moduleCard(mod(id)));

    groupTitle("心里长的");
    for (const id of ["impression", "mood", "heart", "learning", "proactivity"]) {
      cardsBox.append(moduleCard(mod(id)));
    }
    // 挂念（2026-11-15 打磨二轮）：从主动性卡里拆出来独立成卡——两个开关不许并排。
    // 它依赖主动性在跑（服务端 nudge 判 proactivity 模块 + 这个子开关），
    // 所以点它时若主动性关着就一起打开（一次 PUT 两件事，不做"点了没反应"）。
    cardsBox.append(
      plainSwitchCard({
        id: "nudge",
        name: "挂念",
        tip: "他会自己想起你提过的事：在你忙完一轮、或者周盘点时，挑一条今天相关的，用他的名字提醒你一句。一天最多一条，默认关。要先有「主动性」才跑得起来。",
        checked: () => persona?.switches?.nudgeEnabled === true,
      }),
    );
    cardsBox.append(moduleCard(mod("profiles")));

    groupTitle("能力");
    cardsBox.append(plainCard(PLAIN_DEFS.chain), plainCard(PLAIN_DEFS.routines), skillsLinkCard());

    // 每轮固定注入（100% 每句都带）：偏好（读不读主人写的长期背景）+ 纪律 / 在办 / 履历
    // （看原文）+ 负责项目（管挂载）。项目放这里讲清两件事：挂载 → 每轮带一行项目索引；
    // 项目记忆 → 进下面召回池打分。
    injectedBox.replaceChildren();
    if (prefState) injectedBox.append(preferenceCard());
    for (const def of VIEW_DEFS) injectedBox.append(viewCard(def));
    if ("projectIds" in partner) injectedBox.append(plainCard(PLAIN_DEFS.project));

    // 一次性请求（2026-11-24）：开场问候那次请求的入口（隐藏会话，不列在会话清单里）
    oneshotBox.replaceChildren();
    oneshotBox.append(viewCard(GREETING_DEF));

    // 按相关度召回（打分后才进）：记忆四类 + 挂载项目的记忆
    recallBox.replaceChildren();
    for (const def of RECALL_DEFS) recallBox.append(viewCard({ ...def, recall: true }));

    syncLayout();
  };

  // persona 卡的编辑层路由（无编辑器的卡在别处处理）。
  // 口吻 / 里子 / 处境 / 契约 / 目标 已改成右栏就地编辑（2026-11-28），不走这里。
  const openModuleCard = (module) => {
    if (!persona) return;
    if (module.living) {
      pfOpenLivingEditor(partnerId, persona, module.living, () => {
        void pfReloadPersona(partnerId).then((next) => {
          if (next) {
            // 弹层只改活状态：保留页面里还没保存的开关草稿。
            applyServerPersona(next, true);
            paint();
            notify();
          }
        });
      });
      return;
    }
    if (module.learning) {
      pfOpenVoiceModal(persona);
      return;
    }
    if (module.profiles) {
      if (persona.modules?.profiles !== true) {
        toast("先打开「人设库」模块");
        return;
      }
      pfOpenProfilesModal(partnerId, persona, (applied) => {
        if (applied) {
          // 应用快照是服务端整份替换：草稿基线跟着换，页面不该显示成"一堆未保存"。
          baseline = JSON.parse(JSON.stringify(persona));
        }
        paint();
        notify();
      });
    }
  };

  /**
   * 接住服务端回读的 persona，作为新基准。
   * `keepDraft = true` 用于弹层里的即时保存（静态内容 / 活状态）：它们只改内容，
   * 不能把页面里还没保存的开关草稿冲掉——只把脏字段叠回新基准之上。
   */
  const applyServerPersona = (data, keepDraft = false) => {
    if (!data) return;
    const keep =
      keepDraft && persona && baseline
        ? {
            preset: persona.preset !== baseline.preset ? persona.preset : undefined,
            modules: Object.fromEntries(
              MODULE_IDS.filter((id) => moduleDirty(id)).map((id) => [id, persona.modules[id]]),
            ),
            switches: Object.fromEntries(
              SWITCH_IDS.filter((key) => switchDirty(key)).map((key) => [key, persona.switches?.[key]]),
            ),
          }
        : null;
    persona = { ...data };
    baseline = JSON.parse(JSON.stringify(data));
    if (keep) {
      if (keep.preset !== undefined) persona.preset = keep.preset;
      persona.modules = { ...(data.modules || {}), ...keep.modules };
      persona.switches = { ...(data.switches || {}), ...keep.switches };
    }
  };

  /**
   * 页面级统一保存（2026-12-18）：preset/modules/switches → inline 内容 →
   * greeting → discipline → project；各项独立成败，成功项更新基线并清草稿，
   * 失败项保留草稿并给可见错误；有任一项失败返回 false。
   */
  const savePage = async () => {
    if (saving) return false;
    const personaDirty =
      Boolean(persona && baseline) &&
      (persona.preset !== baseline.preset ||
        MODULE_IDS.some((id) => moduleDirty(id)) ||
        SWITCH_IDS.some((key) => switchDirty(key)));
    const hasWork =
      personaDirty ||
      INLINE_EDITOR_KEYS.some((key) => inlineDirty(key)) ||
      greetingCtl.dirtyCount() > 0 ||
      disciplineCtl.dirtyCount() > 0 ||
      projectCtl.dirtyCount() > 0;
    if (!hasWork) return true;

    saving = true;
    let ok = true;
    let firstError = "";
    if (personaDirty) {
      setHint("保存中…");
      try {
        const response = await request(`/api/v1/partners/${encodeURIComponent(partnerId)}/persona`, {
          method: "PUT",
          body: JSON.stringify({
            preset: persona.preset,
            modules: persona.modules,
            switches: persona.switches,
          }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.ok === false) {
          firstError = data.message || data.error || `没存成：HTTP ${response.status}`;
          setHint(firstError, true);
          ok = false;
        } else {
          applyServerPersona(data);
        }
      } catch (error) {
        if (error.message !== "forbidden") {
          firstError = `没存成：${error.message}`;
          setHint(firstError, true);
        }
        ok = false;
      }
    }
    for (const key of INLINE_EDITOR_KEYS) {
      if (!inlineDirty(key)) continue;
      const saved = await saveInline(key);
      if (!saved) {
        ok = false;
        if (!firstError) firstError = inlineHints.get(key)?.text || "有一项内联内容没存成";
      }
    }
    if (greetingCtl.dirtyCount() > 0 && !(await greetingCtl.save())) ok = false;
    if (disciplineCtl.dirtyCount() > 0 && !(await disciplineCtl.save())) ok = false;
    if (projectCtl.dirtyCount() > 0 && !(await projectCtl.save())) ok = false;
    saving = false;
    if (ok && personaDirty) setHint("已保存，下一轮起用。");
    else if (!ok && firstError) setHint(firstError, true);
    paint();
    notify();
    return ok;
  };

  /** 撤销草稿：开关 / 预设 / 内联内容 / 问候 / 纪律 / 项目全部回到服务端已保存值。 */
  const discardPage = () => {
    if (persona && baseline) {
      persona.preset = baseline.preset;
      persona.modules = { ...baseline.modules };
      persona.switches = { ...baseline.switches };
    }
    inlineDrafts.clear();
    inlineHints.clear();
    greetingCtl.discard();
    disciplineCtl.discard();
    projectCtl.discard();
    setHint("");
    paint();
    notify();
  };

  navList?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const row = event.target.closest("[data-pf-select]");
    if (!row) return;
    event.preventDefault();
    row.click();
  });

  // 工具卡是 pfWireTools 异步画的：画完通知一声，右栏才能把「工具」这一项接上。
  root.addEventListener("pf-cards", () => syncLayout());

  // 左栏维度切换（2026-11-28）：只重排分组，不动右栏、不丢当前选中项。
  // 单入单出（2026-12-14）：胶囊当场滑到位；左栏清单淡出 → 重排 → 淡入。
  dimsBox.addEventListener("click", (event) => {
    const button = event.target.closest("[data-pf-group-dim]");
    if (!button) return;
    const mode = button.dataset.pfGroupDim;
    if (!GROUP_MODES[mode] || mode === groupDim) return;
    groupDim = mode;
    try {
      localStorage.setItem(GROUP_DIM_KEY, mode);
    } catch {
      // 存不了就只本次有效
    }
    renderDims();
    swapFade({ content: navList, swap: () => syncNav() });
  });

  // 统一委托（2026-11-15 打磨：挂到整页容器上，三个区共用）：
  // 人格子开关（挂念 / 记忆）→ 模块开关（含注入区的纪律）→ 行开关（高级区）→ 注入内容卡 → 无开关卡 → 模块卡本体
  const page = section.closest(".pf") || section;
  // 右栏就地编辑（2026-11-28；2026-12-18 统一保存条）：输入即记草稿（切走再回来不丢），
  // 并通知底部条刷新计数与按钮。
  page.addEventListener("input", (event) => {
    const box = event.target.closest?.("[data-pf-inline]");
    if (!box) return;
    const key = box.dataset.pfInline;
    if (!INLINE_EDITOR_KEYS.includes(key)) return;
    inlineDrafts.set(key, inlineSnapshot(key));
    clearInlineHint(key);
    syncInlineActions();
    syncCounts();
    syncAltStyle();
    const rowsBox = event.target.closest?.("[data-pf-rows]");
    if (rowsBox) syncRowsUi(rowsBox.dataset.pfRows);
    notify();
  });
  /* chip 输入失焦还是空的：这颗空胶囊不该留下（示例对话的空 textarea 行不动）。 */
  page.addEventListener("focusout", (event) => {
    const input = event.target.closest?.("[data-pf-row-input]");
    const chip = input?.closest(".pf-chip");
    if (!chip || String(input.value ?? "").trim()) return;
    const boxKey = chip.closest("[data-pf-inline]")?.dataset.pfInline || selectedKey;
    const rowsKey = chip.closest("[data-pf-rows]")?.dataset.pfRows;
    chip.remove();
    if (rowsKey) syncRowsUi(rowsKey);
    if (!INLINE_EDITOR_KEYS.includes(boxKey)) return;
    inlineDrafts.set(boxKey, inlineSnapshot(boxKey));
    clearInlineHint(boxKey);
    syncInlineActions();
    notify();
  });
  page.addEventListener("click", async (event) => {
    // 印象 / 心情 / 内心生活是只读页：手改收在标题 ⋯ 里，点开走原来的编辑弹层（2026-11-28）
    const paneMore = event.target.closest("[data-pf-pane-more]");
    if (paneMore) {
      const kind = selectedKey;
      openSecMenu(paneMore, [
        {
          label: "手动修正",
          run: () => {
            if (!persona?.living) {
              setHint("还没读到他的状态。", true);
              return;
            }
            pfOpenLivingEditor(partnerId, persona, kind, reloadLivingInline);
          },
        },
      ]);
      return;
    }
    // 独立开关卡：点卡体（不是开关本身）= 切那个开关，全卡都是热区
    const cardSwitch = event.target.closest("[data-pf-switch-card]");
    if (cardSwitch && !event.target.closest("[data-pf-switch]")) {
      cardSwitch.querySelector("[data-pf-switch]")?.click();
      return;
    }
    const switchEl = event.target.closest("[data-pf-switch]");
    if (switchEl) {
      if (!persona) return;
      const key = switchEl.dataset.pfSwitch;
      const next = switchEl.getAttribute("aria-checked") !== "true";
      // 草稿模式：挂念依赖主动性在跑（服务端 nudge 判 proactivity 模块 + 这个子开关），
      // 点挂念时若主动性关着就一起打开——同一次草稿，保存时一起落。
      if (key === "nudgeEnabled" && next && persona.modules?.proactivity !== true) {
        persona.modules.proactivity = true;
        persona.preset = pfDerivePreset(persona.modules);
      }
      persona.switches = { ...(persona.switches || {}), [key]: next };
      paint();
      notify();
      return;
    }
    const toggle = event.target.closest("[data-pf-mod]");
    if (toggle) {
      if (!persona) return;
      const next = toggle.getAttribute("aria-checked") !== "true";
      const id = toggle.dataset.pfMod;
      persona.modules[id] = next;
      // 改任一开关都按最终表推导预设（与服务端保存时同一口径），页面上的高亮不会说谎。
      persona.preset = pfDerivePreset(persona.modules);
      paint();
      notify();
      return;
    }
    const plainEl = event.target.closest("[data-pf-plain]");
    if (plainEl) {
      const id = plainEl.dataset.pfPlain;
      if (id === "project") {
        void pfOpenProjectEditor(partnerId, partner, () => paint());
      } else if (id === "chain") {
        pfOpenChainModal(partnerId, detail, () => paint());
      } else if (id === "routines") {
        void pfOpenRoutinesModal(partnerId, () => {});
      }
      return;
    }
    const viewEl = event.target.closest("[data-pf-view]");
    if (viewEl) {
      pfOpenInjectionViewer(partnerId, viewEl.dataset.pfView, () => paint());
      return;
    }
    // B 版左栏（2026-11-27）：点行 = 换右栏；点在开关上就交给上面的开关分支。
    const paneLink = event.target.closest("[data-pf-link]");
    if (paneLink) {
      try {
        sessionStorage.setItem(
          paneLink.dataset.pfLink === "tools" ? "lifediary.toolPerson" : "lifediary.skillPerson",
          partnerId,
        );
      } catch {
        // 隐私模式 / 存储满：链接本身照常跳
      }
      return;
    }
    const prefSwitch = event.target.closest("[data-pf-pref]");
    if (prefSwitch) {
      // 偏好即时落库、不进草稿：回来后重画左栏，开关不会停在旧状态。
      void flipPref().finally(() => syncLayout());
      return;
    }
    const groupToggle = event.target.closest("[data-pf-group]");
    if (groupToggle) {
      // 就地切 class 做高度过渡：不重画左栏，行一直留在 DOM 里。
      const groupKey = groupToggle.dataset.pfGroup;
      const group = groupToggle.closest(".pf-nav-group");
      const wrap = group?.querySelector(".pf-nav-body");
      const open = groupToggle.getAttribute("aria-expanded") === "true";
      if (open) collapsedGroups.add(groupKey);
      else collapsedGroups.delete(groupKey);
      groupToggle.setAttribute("aria-expanded", String(!open));
      wrap?.classList.toggle("is-collapsed", open);
      if (wrap) wrap.inert = open;
      return;
    }
    const navRow = event.target.closest("[data-pf-select]");
    if (navRow && !event.target.closest("button")) {
      const key = navRow.dataset.pfSelect;
      if (key && key !== selectedKey) {
        // 左栏选中态当场换（内容要到不可见时才换）。
        for (const line of navList?.querySelectorAll("[data-pf-select]") || []) {
          line.classList.toggle("is-cur", line.dataset.pfSelect === key);
        }
        // 右栏单入单出（2026-12-14）：淡出 → 换内容（把标题拉回视野也在这时滚）→ 淡入。
        // 页面会跟着滚时升到整页淡出：左栏不会在右栏不可见的那一下自己跳走。
        swapRegionFade({
          region: paneBody?.closest(".pf-pane"),
          root: el.settingsInner,
          moves: () => {
            const scroller = el.settingsScroll;
            if (!scroller || scroller.scrollTop <= 0 || !paneTitle) return false;
            const title = paneTitle.getBoundingClientRect();
            const view = scroller.getBoundingClientRect();
            return title.top < view.top || title.bottom > view.bottom;
          },
          swap: () => {
            selectedKey = key;
            // 纪律 / 在办 / 履历是现查现拼的：换一次选中就重读一次。
            previewState = { data: null, loading: false, error: "" };
            paint();
            // 左栏比视口高：点下面的条目时把右栏标题拉回视野，否则改的是屏幕外的内容。
            paneTitle?.scrollIntoView({ block: "nearest" });
          },
        });
      }
      return;
    }
    // 右栏里挂的编辑块（印象 / 心情 / 内心生活 / 人设库 / 纪律 / 项目 / 链 / 定时任务 / 问候）：
    // 「取消 / 关闭」= 丢掉这次输入、重画右栏。弹层自己的回调照旧跑（closeModal 此时无副作用）。
    if (event.target.closest("[data-modal-cancel]") && event.target.closest("#pf-pane-body")) {
      syncPane();
      return;
    }
    // 右栏就地编辑（2026-11-28）：模板 / 目标动作留在这里；保存与撤销统一走底部条。
    // 硬限制列表的加 / 删也走这里：只动 DOM，条数由 syncRowsUi 回写计数，草稿快照进 inlineDrafts。
    const rowAdd = event.target.closest("[data-pf-row-add]");
    if (rowAdd) {
      const field = PF_PERSONA_EDITORS[INLINE_STATIC[selectedKey]]?.fields.find((item) => item.key === rowAdd.dataset.pfRowAdd);
      const box = paneBody.querySelector(`[data-pf-rows="${rowAdd.dataset.pfRowAdd}"]`);
      if (field && box && box.querySelectorAll("[data-pf-row-input]").length < field.max) {
        // chips 的「＋ 添加」在容器里：新行插在它前面，按钮始终留在末尾。
        const anchor = box.contains(rowAdd) ? rowAdd : null;
        anchor
          ? anchor.insertAdjacentHTML("beforebegin", pfPersonaRowMarkup(field, ""))
          : box.insertAdjacentHTML("beforeend", pfPersonaRowMarkup(field, ""));
        (anchor ? anchor.previousElementSibling : box.lastElementChild)
          ?.querySelector("[data-pf-row-input]")
          ?.focus();
        syncRowsUi(field.key);
        inlineDrafts.set(selectedKey, inlineSnapshot(selectedKey));
        clearInlineHint(selectedKey);
        syncInlineActions();
        notify();
      }
      return;
    }
    const rowDel = event.target.closest("[data-pf-row-del]");
    if (rowDel) {
      const box = rowDel.closest("[data-pf-rows]");
      const key = box?.dataset.pfRows;
      rowDel.closest(".pf-row, .pf-chip")?.remove();
      if (key) syncRowsUi(key);
      inlineDrafts.set(selectedKey, inlineSnapshot(selectedKey));
      clearInlineHint(selectedKey);
      syncInlineActions();
      notify();
      return;
    }
    const inlineTpl = event.target.closest("[data-pf-inline-tpl]");
    if (inlineTpl) {
      const area = paneBody.querySelector("#pf-inline-contract");
      if (area) {
        area.value = CS_CONTRACT_TEMPLATE;
        inlineDrafts.set("contract", { contract: area.value });
        clearInlineHint("contract");
        syncInlineActions();
        notify();
      }
      return;
    }
    const goalAction = event.target.closest("[data-pf-goal-action]");
    if (goalAction) {
      const next = detail.goal ? goalActionFor(detail.goal) : null;
      if (!next || goalAction.disabled) return;
      goalAction.disabled = true;
      try {
        detail.goal = await postGoalAction(partnerId, next);
        toast(next.toast);
        syncPane();
      } catch (error) {
        if (error.message !== "forbidden") setHint(`没做成：${error.message}`, true);
        goalAction.disabled = false;
      }
      return;
    }
    const cardEl = event.target.closest("[data-pf-card]");
    if (!cardEl) return;
    const module = mod(cardEl.dataset.pfCard);
    if (!module) return;
    // 学习模块：记忆总闸关着时先别开编辑层，显示关且不能动。
    if (module.id === "learning" && memoryLock) {
      setHint(`「${flagNameOf(memoryLock)}」关闭时，「学习」显示关且不能打开；原设置保留。`, true);
      return;
    }
    // 关 = 不能改（内容保留）：点了弹一枚小窗问要不要打开，不再只在页脚留一行字
    if (persona && persona.modules?.[module.id] !== true) {
      void openConfirm({
        title: `「${module.name}」还关着`,
        message: "打开之后才能改内容；关着改了也不进提示词。",
        confirmText: "打开并编辑",
        cancelText: "先不",
      }).then((ok) => {
        if (!ok) return;
        // 草稿模式：先只把开关打开（底部保存才落库），再进编辑层；
        // 编辑层保存内容时会保留这个未保存的开关（applyServerPersona 的 keepDraft）。
        persona.modules[module.id] = true;
        persona.preset = pfDerivePreset(persona.modules);
        paint();
        notify();
        openModuleCard(module);
      });
      return;
    }
    openModuleCard(module);
  });

  // 先画一遍岗位动作卡与能力卡（不等 persona）
  paint();

  try {
    const response = await request(`/api/v1/partners/${encodeURIComponent(partnerId)}/persona`, {
      cache: "no-store",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(String(response.status));
    // 晚到的响应不盖掉用户已经切走的页
    if (pfRouteId() !== partnerId) return;
    applyServerPersona(data);
    personaEnabled = data.enabled === true;
    if (!personaEnabled) {
      // 总开关关着（PARTNER_PERSONA_MODULES=false）：老行为"谁也不裁"——
      // 模块卡不带开关、恒可编辑；预设条不出现。
      persona = null;
      setHint("人格模块总开关关着（高级开关 PARTNER_PERSONA_MODULES=false）：内容照旧注入，卡片只管编辑。");
    }
    paint();
    notify();
  } catch (error) {
    if (error.message !== "forbidden" && pfRouteId() === partnerId) {
      setHint(`人格模块读不到：${error.message}（岗位与能力照常可用）`, true);
    }
  }
  return {
    isDirty: () => dirtyCount() > 0,
    dirtyCount,
    /** 草稿影响分类用：模块 / 子开关 / 内联内容 / 问候 / 纪律 / 项目草稿各一条。 */
    dirtyParts: () => {
      const parts = [];
      if (persona && baseline) {
        for (const id of MODULE_IDS) {
          if (!moduleDirty(id)) continue;
          const contentKey = PF_PERSONA_MODULES.find((module) => module.id === id)?.editable;
          parts.push({
            kind: "module",
            id,
            hasContent: contentKey ? pfStaticSummary(contentKey, persona.contents) !== "没填" : false,
          });
        }
        for (const key of SWITCH_IDS) {
          if (switchDirty(key)) parts.push({ kind: "switch", id: key });
        }
      }
      for (const key of INLINE_EDITOR_KEYS) {
        if (!inlineDirty(key)) continue;
        if (key === "contract") parts.push({ kind: "content", id: "contract", label: "岗位契约" });
        else if (key === "goal") parts.push({ kind: "content", id: "goal", label: "当前目标" });
        else {
          const title = PF_PERSONA_EDITORS[INLINE_STATIC[key]]?.title || key;
          parts.push({ kind: "content", id: key, label: `${title}内容` });
        }
      }
      parts.push(...greetingCtl.dirtyParts());
      parts.push(...disciplineCtl.dirtyParts());
      parts.push(...projectCtl.dirtyParts());
      return parts;
    },
    save: savePage,
    discard: discardPage,
  };
}

/* ── ① 能用的工具（2026-11-16 工具裁剪 B）─────────────────────
 * 按人勾选模型可见工具：存"取消名单"、默认全开，取消后下一轮起生效。
 * 数据与弹层都现拉 GET /partners/:id/tools（不拿页面加载时的旧数据）：
 * 页面加载拉一次更新卡片计数，点卡再拉一次打开弹层。 */

const PF_TOOLS_PATH = (partnerId) => `/api/v1/partners/${encodeURIComponent(partnerId)}/tools`;

async function pfFetchTools(partnerId) {
  const response = await request(PF_TOOLS_PATH(partnerId), { cache: "no-store" });
  if (!response.ok) throw new Error(String(response.status));
  const data = await response.json().catch(() => ({}));
  if (data.ok === false) throw new Error(data.error || String(response.status));
  return data;
}

async function pfOpenToolsModal(root, partnerId, onSaved) {
  const partnerName = root.querySelector("#pf-title")?.textContent?.trim() || "这个人";
  openModal("工具 · " + partnerName, async (body) => {
    body.innerHTML = `
      <div class="pf-tool-groups" id="pf-tools-groups"><p class="modal-hint">读取中…</p></div>
      <p class="pf-hint" id="pf-tools-hint"></p>
      <div class="modal-actions">
        <button class="ghost" type="button" data-modal-cancel>关闭</button>
        <button class="ghost" type="button" id="pf-tools-all">全选</button>
        <button class="ghost" type="button" id="pf-tools-none">全不选</button>
        <button class="btn-primary" type="button" id="pf-tools-save" disabled>保存</button>
      </div>`;
    const groupsBox = body.querySelector("#pf-tools-groups");
    const hint = body.querySelector("#pf-tools-hint");
    const save = body.querySelector("#pf-tools-save");
    body.querySelector("[data-modal-cancel]")?.addEventListener("click", () => closeModal());

    let initialDisabled = [];
    let initialPromoted = [];
    let view = null;
    // 常驻提升（2026-11-17）：按需工具可以被人点成常驻（下一轮起就在工具面里，不用再搜）。
    const promotedSet = new Set();
    // 保存按钮只在"勾选态 / 常驻态相对打开时变了"才亮；全选 / 全不选也走这条。
    const markDirty = () => {
      const disabled = [...groupsBox.querySelectorAll("input[data-tool]:not(:checked)")]
        .map((input) => input.dataset.tool);
      const promoted = [...promotedSet];
      const disabledChanged =
        disabled.length !== initialDisabled.length ||
        disabled.some((name) => !initialDisabled.includes(name));
      const promotedChanged =
        promoted.length !== initialPromoted.length ||
        promoted.some((name) => !initialPromoted.includes(name));
      save.disabled = !disabledChanged && !promotedChanged;
    };

    // 弹层打开时现拉一次：页面加载后可能有别的设备改过，别用旧数据。
    // 用量账并行拉（2026-11-17）：给"该不该提升"一个看得见的判据；读不到就不显示，不挡保存。
    let usageByName = new Map();
    const usagePromise = request("/api/v1/agent/tool-usage", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return;
        const data = await response.json().catch(() => ({}));
        for (const row of Array.isArray(data?.tools) ? data.tools : []) {
          if (row && typeof row.name === "string") usageByName.set(row.name, row);
        }
      })
      .catch(() => undefined);
    try {
      view = await pfFetchTools(partnerId);
    } catch (error) {
      if (error.message !== "forbidden") setModalHint(hint, `读不到工具目录：${error.message}`, true);
      save.disabled = true;
      return;
    }
    if (view.enabled === false) {
      groupsBox.innerHTML = `<p class="modal-hint">工具选择未启用（PARTNER_TOOLS_ENABLED=false）。</p>`;
      save.disabled = true;
      return;
    }

    initialDisabled = Array.isArray(view.disabled) ? [...view.disabled] : [];
    initialPromoted = Array.isArray(view.promoted) ? [...view.promoted] : [];
    for (const name of initialPromoted) promotedSet.add(name);
    const byGroup = new Map();
    for (const tool of Array.isArray(view.tools) ? view.tools : []) {
      if (!tool || typeof tool.name !== "string") continue;
      const group = typeof tool.group === "string" ? tool.group : "其他";
      if (!byGroup.has(group)) byGroup.set(group, []);
      byGroup.get(group).push(tool);
    }
    const order = Array.isArray(view.groups) && view.groups.length ? view.groups : [...byGroup.keys()];
    const html = [];
    // 用量文案：用过 N 次；被搜出来过再补一句（帮人判断"藏错了"还是"该关掉"）。
    const usageText = (name) => {
      const row = usageByName.get(name);
      if (!row || typeof row.count !== "number") return "";
      const bits = [`用过 ${row.count} 次`];
      if (row.loads > 0) bits.push(`搜出 ${row.loads} 次`);
      return bits.join(" · ");
    };
    for (const group of order) {
      const items = byGroup.get(group);
      if (!items || !items.length) continue;
      html.push(`<div class="pf-tool-group"><div class="pf-tool-group-title">${esc(group)}</div>`);
      for (const tool of items) {
        const deferred = tool.deferred === true;
        const usage = deferred ? usageText(tool.name) : "";
        html.push(`<label class="pf-tool-row">
          <input type="checkbox" data-tool="${attr(tool.name)}"${tool.enabled === true ? " checked" : ""} />
          <span class="pf-tool-name">${esc(tool.name)}</span>
          <span class="pf-tool-sum">${esc(String(tool.summary || ""))}</span>
          ${usage ? `<span class="pf-tool-use">${esc(usage)}</span>` : ""}
          ${deferred ? `<span class="pf-tool-mode" role="button" tabindex="0" data-mode-for="${attr(tool.name)}" data-on="${promotedSet.has(tool.name) ? "1" : "0"}" data-tip="按需 = 初始不进请求，模型要用得先 tool_search；常驻 = 每轮都带完整定义（多花前缀 token）">${promotedSet.has(tool.name) ? "常驻" : "按需"}</span>` : ""}
        </label>`);
      }
      html.push(`</div>`);
    }
    groupsBox.innerHTML = html.join("") || `<p class="modal-hint">没有可用的模型工具。</p>`;
    // 用量账晚到也不影响：回来后才把数字补进已渲染的行（不重画，避免打断已做的勾选）。
    void usagePromise.then(() => {
      for (const chip of groupsBox.querySelectorAll(".pf-tool-mode")) {
        const name = chip.dataset.modeFor;
        const text = usageText(name);
        if (!text) continue;
        const row = chip.closest(".pf-tool-row");
        if (!row || row.querySelector(".pf-tool-use")) continue;
        const use = document.createElement("span");
        use.className = "pf-tool-use";
        use.textContent = text;
        row.insertBefore(use, chip);
      }
    });
    groupsBox.addEventListener("change", markDirty);
    // 点「按需 / 常驻」胶囊：切这个人的提升状态（不碰勾选；下一轮生效）。
    const togglePromoted = (chip) => {
      if (!chip || !chip.dataset.modeFor) return;
      const name = chip.dataset.modeFor;
      const next = !promotedSet.has(name);
      if (next) promotedSet.add(name);
      else promotedSet.delete(name);
      chip.dataset.on = next ? "1" : "0";
      chip.textContent = next ? "常驻" : "按需";
      markDirty();
    };
    groupsBox.addEventListener("click", (event) => {
      const chip = event.target instanceof Element ? event.target.closest(".pf-tool-mode") : null;
      if (!chip || !groupsBox.contains(chip)) return;
      // 行是 label：不拦一下会把点击变成"勾/取消勾"。
      event.preventDefault();
      event.stopPropagation();
      togglePromoted(chip);
    });
    groupsBox.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const chip = event.target instanceof Element ? event.target.closest(".pf-tool-mode") : null;
      if (!chip || !groupsBox.contains(chip)) return;
      event.preventDefault();
      togglePromoted(chip);
    });

    body.querySelector("#pf-tools-all")?.addEventListener("click", () => {
      for (const input of groupsBox.querySelectorAll("input[data-tool]")) input.checked = true;
      markDirty();
    });
    body.querySelector("#pf-tools-none")?.addEventListener("click", () => {
      for (const input of groupsBox.querySelectorAll("input[data-tool]")) input.checked = false;
      markDirty();
    });

    save.addEventListener("click", async () => {
      if (save.disabled) return;
      save.disabled = true;
      setModalHint(hint, "保存中…", false);
      try {
        // 收集**未勾选**的名字 = 取消名单；空数组 = 全开（恢复默认）。
        const disabled = [...groupsBox.querySelectorAll("input[data-tool]:not(:checked)")]
          .map((input) => input.dataset.tool);
        const response = await request(PF_TOOLS_PATH(partnerId), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          // promoted 一起提交（2026-11-17）：服务端按"带了就全量替换"处理。
          body: JSON.stringify({ disabled, promoted: [...promotedSet] }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.ok !== true) throw new Error(data.message || String(response.status));
        toast("已保存，下一轮生效");
        closeModal();
        if (typeof onSaved === "function") onSaved(data);
      } catch (error) {
        if (error.message !== "forbidden") setModalHint(hint, `没存成：${error.message}`, true);
        save.disabled = false;
      }
    });
  }, { className: "modal-wide" });
}

async function pfWireTools(root, partnerId) {
  const section = root.querySelector("#pf-tools");
  const cards = root.querySelector("#pf-tools-cards");
  if (!section || !cards) return;

  // 2026-11-26：工具也改成超链接——编辑统一在「注入 → 工具」按人三态里做，
  // 这里只留直达入口；拉一次工具视图只为判断总开关，关着整段隐藏。
  const card = document.createElement("a");
  card.className = "pf-mod-card is-clickable pf-mod-link";
  card.dataset.pfPane = "tools";
  card.href = "#/settings/tools";
  card.innerHTML = `<div class="pf-mod-label">
    <span class="pf-mod-name" data-tip="去「注入 → 工具」按人调：常驻 / 按需 / 关">工具</span>
  </div>`;
  const chev = document.createElement("span");
  chev.className = "pf-mod-chev";
  chev.setAttribute("aria-hidden", "true");
  chev.innerHTML = PF_CHEV;
  card.append(chev);
  cards.replaceChildren(card);

  // 带上这个人：注入 → 工具 页读到后直接选到他（一次性，读完即删）。
  card.addEventListener("click", () => {
    try {
      sessionStorage.setItem("lifediary.toolPerson", partnerId);
    } catch {
      // 隐私模式 / 存储满：退回「全局池」，链接本身照常跳
    }
  });

  try {
    const view = await pfFetchTools(partnerId);
    if (pfRouteId() !== partnerId) return;
    if (view.enabled === false) {
      section.hidden = true; // 总开关关着：整段隐藏（data-tip 也不用解释）
      return;
    }
    section.hidden = false;
    root.dispatchEvent(new CustomEvent("pf-cards"));
  } catch {
    // 读不到工具目录就保持可见：链接本身照常能用，不再额外报错。
  }
}

/* ── 页面装配 ─────────────────────────────────────────────── */

/* ── 草稿影响分类（2026-11-23；2026-12-18 固定段进系统提示词）────
   底部保存条与「还没保存」弹层共用。判据以代码为准：
   - 重建固定前缀（system 提示词 + 工具定义）：
     总管 SOUL → lifecycle persona 段；执事 SOUL / 口吻 / 里子 / 处境 →
     专线 instructions（partner-runtime-run-partner-turn.ts 的 renderPartnerIdentity）；
     岗位契约 / 当前目标 / 纪律（模块开关与内容草稿）→
     partnerFixedSystemBlocks 逐节 system 段（2026-12-18 起），改了一并重建前缀；
   - 只追加到本轮尾部：在办 / 履历 / 活模块 / 学习 / 主动性（partner_context）、
     负责项目（project_index）、记忆召回（memory_recall）——走 message 注入；
   - 不进提示词：名字 / 头像 / 人设库 / 挂念 / 开场问候（一次性请求，不属于每轮注入）。
   工具勾选、偏好读取是点了立即保存的另一条路，不在草稿里，因此不在这张表内。 */
const PF_IMPACT_SWITCH_LABELS = {
  moodAffectTone: "心情影响口吻",
  nudgeEnabled: "挂念",
  memoryRecallEnabled: "记忆召回",
};
const PF_IMPACT_PREFIX_MODULES = new Set(["expression", "values", "scenario"]);
/** 固定段模块（2026-12-18 起进系统提示词）：开关一动就重建前缀，不分总管 / 执事。 */
const PF_IMPACT_FIXED_PREFIX_MODULES = new Set(["contract", "goal", "discipline"]);
const PF_IMPACT_IDENTITY_LABELS = {
  soul: "人设正文",
  name: "名字",
  avatar: "头像",
};

function pfImpactBrief(items, max = 2) {
  if (items.length <= max) return items.join("、");
  return `${items.slice(0, max).join("、")}等 ${items.length} 项`;
}

/** 把控制器的脏字段翻译成三组：会重建前缀 / 只追加尾部 / 不进提示词。 */
function pfDraftImpact(partnerId, identityCtl, personaCtl) {
  const prefix = [];
  const append = [];
  const none = [];
  const isChief = partnerId === "chief";

  for (const key of identityCtl?.dirtyKeys?.() ?? []) {
    if (key === "soul") prefix.push(PF_IMPACT_IDENTITY_LABELS[key]);
    else none.push(PF_IMPACT_IDENTITY_LABELS[key] || key);
  }

  for (const item of personaCtl?.dirtyParts?.() ?? []) {
    if (item.kind === "module") {
      const name = PF_PERSONA_MODULES.find((module) => module.id === item.id)?.name || item.id;
      // 固定段模块（契约 / 目标 / 纪律）无论总管还是执事都在系统提示词里，开关即重建前缀。
      if (PF_IMPACT_FIXED_PREFIX_MODULES.has(item.id)) {
        prefix.push(`${name}开关`);
      } else if (PF_IMPACT_PREFIX_MODULES.has(item.id) && !isChief && item.hasContent) {
        prefix.push(`${name}开关`);
      } else if (PF_IMPACT_PREFIX_MODULES.has(item.id) && !isChief) {
        none.push(`${name}开关（内容为空）`);
      } else if (isChief || item.id === "profiles") {
        none.push(name);
      } else {
        append.push(name);
      }
      continue;
    }
    if (item.kind === "switch") {
      const label = PF_IMPACT_SWITCH_LABELS[item.id] || item.id;
      if (item.id === "nudgeEnabled" || isChief) none.push(label);
      else append.push(label);
      continue;
    }
    if (item.kind === "content") {
      const label = item.label || item.id;
      // 契约 / 目标 / 纪律内容进了系统提示词；口吻 / 在乎什么 / 处境是静态人格（总管主对话按原口径不进）。
      if (item.id === "contract" || item.id === "goal") prefix.push(label);
      else if (isChief) none.push(label);
      else prefix.push(label);
      continue;
    }
    if (item.kind === "discipline") {
      prefix.push("纪律");
      continue;
    }
    if (item.kind === "greeting") {
      none.push(item.label || "开场问候");
      continue;
    }
    if (item.kind === "project") {
      const label = item.label || "负责项目";
      if (isChief) none.push(label);
      else append.push(label);
      continue;
    }
  }
  return { prefix, append, none };
}

function pfImpactTip(impact, partnerId) {
  const lines = [];
  if (impact.prefix.length) lines.push(`会重建固定前缀：${impact.prefix.join("、")}`);
  if (impact.append.length) lines.push(`只追加到本轮尾部：${impact.append.join("、")}`);
  if (impact.none.length) {
    // 总管的模块在主对话里不注入（静态人格只在群聊里读）；别把「不进提示词」说得太满。
    const label = partnerId === "chief" ? "主对话不进" : "不进提示词";
    lines.push(`${label}：${impact.none.join("、")}`);
  }
  if (!lines.length) return "";
  lines.push("前缀 = 系统提示词 + 工具定义；重建后下一次请求从头算一次缓存。");
  return lines.join("\n");
}

/** 离开弹层里的影响表：只列这次草稿真正涉及的组，不铺全量清单。 */
function pfImpactRowsMarkup(impact, partnerId) {
  const rows = [];
  if (impact.prefix.length) {
    rows.push(
      `<p class="pf-impact-row is-prefix"><span>会重建固定前缀</span><b>${esc(impact.prefix.join("、"))}</b></p>`,
    );
  }
  if (impact.append.length) {
    rows.push(
      `<p class="pf-impact-row"><span>只追加本轮尾部</span><b>${esc(impact.append.join("、"))}</b></p>`,
    );
  }
  if (impact.none.length) {
    const label = partnerId === "chief" ? "主对话不进" : "不进提示词";
    rows.push(
      `<p class="pf-impact-row"><span>${label}</span><b>${esc(impact.none.join("、"))}</b></p>`,
    );
  }
  if (!rows.length) return "";
  return `<div class="pf-impact-table">${rows.join("")}
    <p class="pf-impact-note">前缀 = 系统提示词 + 工具定义；重建后下一次请求从头算一次缓存，追加只影响本轮尾部。</p>
  </div>`;
}

/**
 * 离开页面时的三选一（2026-11-16 用户口径：「还没保存，是否保存并退出？」）。
 *
 * - 取消 / 点遮罩 / Esc：用 replaceState 把地址改回详情页——**不触发 hashchange**，
 *   所以页面不重渲染，草稿原样保留；
 * - 不保存退出：丢掉草稿后放行；
 * - 保存并退出：保存成功才放行；失败留在弹层里，给一句原因。
 */
function pfPromptLeave({ partnerId, dirtyCount, impact, save, discard }) {
  if (pfLeavePromptOpen) return;
  pfLeavePromptOpen = true;
  const ownHash = pfHash(partnerId);
  let decided = false;
  openModal(
    "还没保存",
    (body) => {
      body.innerHTML = `
        <p class="modal-desc">这个页面还有 ${dirtyCount} 处改动没保存。是否保存并退出？</p>
        ${pfImpactRowsMarkup(impact, partnerId)}
        <p class="modal-hint" id="pf-leave-hint"></p>
        <div class="modal-actions">
          <button class="ghost" type="button" data-leave-cancel>取消</button>
          <button class="ghost" type="button" data-leave-discard>不保存退出</button>
          <button class="modal-primary" type="button" data-leave-save>保存并退出</button>
        </div>`;
      const hint = body.querySelector("#pf-leave-hint");
      const cancel = body.querySelector("[data-leave-cancel]");
      const discardBtn = body.querySelector("[data-leave-discard]");
      const saveBtn = body.querySelector("[data-leave-save]");
      cancel?.addEventListener("click", () => {
        decided = true;
        closeModal();
        state.selfNavHash = "";
        if (location.hash !== ownHash) history.replaceState(null, "", ownHash);
      });
      discardBtn?.addEventListener("click", () => {
        decided = true;
        discard();
        closeModal();
        applyRoute();
      });
      saveBtn?.addEventListener("click", async () => {
        if (saveBtn.disabled) return;
        saveBtn.disabled = true;
        discardBtn.disabled = true;
        cancel.disabled = true;
        if (hint) {
          hint.textContent = "保存中…";
          hint.classList.remove("is-error");
        }
        const ok = await save();
        if (!ok) {
          if (hint) {
            hint.textContent = "没存成，先别退出；改一下再试。";
            hint.classList.add("is-error");
          }
          saveBtn.disabled = false;
          discardBtn.disabled = false;
          cancel.disabled = false;
          return;
        }
        decided = true;
        closeModal();
        applyRoute();
      });
    },
    {
      onClose: () => {
        pfLeavePromptOpen = false;
        // 点遮罩 / Esc 关掉 = 取消：还留在详情页，地址要改回来。
        if (!decided && location.hash !== ownHash) {
          state.selfNavHash = "";
          history.replaceState(null, "", ownHash);
        }
      },
    },
  );
}

async function renderPartnerProfilePage(partnerId) {
  const root = el.settingsInner;
  if (!root) return;
  root.classList.add("is-partner-profile");
  root.innerHTML = `<div class="pf"><p class="set-hint">读取中…</p></div>`;

  let detail;
  try {
    const response = await request(`/api/v1/partners/${encodeURIComponent(partnerId)}`, { cache: "no-store" });
    detail = await response.json().catch(() => ({}));
    if (!response.ok || !detail.ok) throw new Error(String(response.status));
  } catch (error) {
    if (error.message === "forbidden") return;
    if (pfRouteId() !== partnerId) return;
    root.innerHTML = `<div class="pf"><button class="pf-back" type="button" id="pf-back">${PF_BACK}<span>总管与执事</span></button>
      <p class="set-hint is-error">读不到这个人：${esc(error.message)}</p></div>`;
    root.querySelector("#pf-back")?.addEventListener("click", () => pfOpenTo());
    return;
  }
  // 晚到的响应不盖掉用户已经切走的页
  if (pfRouteId() !== partnerId) return;

  const partner = detail.partner || {};
  root.innerHTML = pfMarkup(partnerId, partner, detail);

  root.querySelector("#pf-back")?.addEventListener("click", () => {
    location.hash = "#/settings/partners";
  });
  // 试跑按钮退役（2026-11-15 人设页打磨）：列表页 ⋯ 菜单还有入口；顶栏只留暂停/恢复小图标钮。
  root.querySelector("#pf-pause")?.addEventListener("click", () => {
    // 暂停会整页重渲染（状态变了要重画），草稿会被冲掉：有未保存改动就先拦一下。
    if (activeProfileGuard?.isDirty()) {
      toast("先保存或撤销改动，再暂停/恢复");
      return;
    }
    const next = partner.status === "active" ? "paused" : "active";
    const button = root.querySelector("#pf-pause");
    void ptTogglePartner(partnerId, next, button).then(() => {
      if (pfRouteId() === partnerId) void renderPartnerProfilePage(partnerId);
    });
  });

  // 页面级草稿（2026-11-16）：人格模块 / 高级开关只改本地，点底部保存才落库。
  let identityCtl = null;
  let personaCtl = null;
  let savingAll = false;
  const bar = root.querySelector("#pf-savebar");
  const barState = root.querySelector("#pf-savebar-state");
  const barSave = root.querySelector("#pf-savebar-save");
  const barReset = root.querySelector("#pf-savebar-reset");
  const barImpact = root.querySelector("#pf-savebar-impact");
  const barImpactTag = root.querySelector("#pf-savebar-impact-tag");
  const barImpactText = root.querySelector("#pf-savebar-impact-text");
  const pageDirty = () => (identityCtl?.dirtyCount() ?? 0) + (personaCtl?.dirtyCount() ?? 0);
  const anyDirty = () => pageDirty() > 0;
  const refreshBar = () => {
    if (!bar) return;
    const count = pageDirty();
    bar.hidden = count === 0;
    if (barSave) barSave.disabled = savingAll || count === 0;
    if (barReset) barReset.disabled = savingAll || count === 0;
    barState?.classList.toggle("is-dirty", count > 0);
    const label = barState?.querySelector("span");
    if (label) label.textContent = count ? `${count} 处改动未保存` : "没有改动";
    if (barImpact && barImpactTag && barImpactText) {
      const impact = pfDraftImpact(partnerId, identityCtl, personaCtl);
      const hasPrefix = impact.prefix.length > 0;
      const hasAppend = impact.append.length > 0;
      barImpact.hidden = count === 0;
      barImpact.classList.toggle("is-prefix", hasPrefix);
      barImpact.dataset.tip = count ? pfImpactTip(impact, partnerId) : "";
      if (!count) {
        barImpactTag.textContent = "";
        barImpactText.textContent = "";
      } else if (hasPrefix) {
        const rest = impact.append.length + impact.none.length;
        barImpactTag.textContent = "会重建前缀";
        barImpactText.textContent = rest
          ? `${pfImpactBrief(impact.prefix)} · 其余 ${rest} 项不动前缀`
          : pfImpactBrief(impact.prefix);
      } else if (hasAppend) {
        barImpactTag.textContent = "只追加尾部";
        barImpactText.textContent = `${pfImpactBrief(impact.append)} · 不动固定前缀${
          impact.none.length
            ? `（另 ${impact.none.length} 项${partnerId === "chief" ? "不进主对话" : "不进提示词"}）`
            : ""
        }`;
      } else {
        barImpactTag.textContent = partnerId === "chief" ? "不影响主对话" : "不进提示词";
        barImpactText.textContent = pfImpactBrief(impact.none) || "这次保存不改上下文";
      }
    }
  };
  const saveDraft = async () => {
    if (savingAll) return false;
    savingAll = true;
    refreshBar();
    let ok = true;
    try {
      // 依次保存：身份 → 人格（模块 / 子开关 → 内联 → 问候 → 纪律 → 项目）。
      // 失败项保留草稿并提示，成功项各自更新基线；任一失败返回 false。
      if (identityCtl?.isDirty()) {
        if (!(await identityCtl.save())) ok = false;
      }
      if (personaCtl?.isDirty()) {
        if (!(await personaCtl.save())) ok = false;
      }
    } catch (error) {
      if (error?.message !== "forbidden") {
        toast(`没存成：${error instanceof Error ? error.message : String(error)}`);
      }
      ok = false;
    } finally {
      if (!ok) toast("有改动没存成，草稿还留着，检查后再试");
      savingAll = false;
      refreshBar();
    }
    return ok;
  };
  const discardDraft = () => {
    identityCtl?.reset();
    personaCtl?.discard();
    refreshBar();
  };
  barSave?.addEventListener("click", () => {
    void saveDraft();
  });
  barReset?.addEventListener("click", discardDraft);

  identityCtl = pfWireIdentity(root, partnerId, partner, detail, refreshBar);
  // 岗位与能力已并入人格模块卡片区（2026-11-15 二次重构）：契约/目标/项目/三开关/备选链/
  // 例行/技能全部由 pfWirePersona 统一画卡、弹层编辑。
  void pfWirePersona(root, partnerId, partner, detail, refreshBar).then((ctl) => {
    personaCtl = ctl || null;
    refreshBar();
  });
  // 人设页工具勾选（2026-11-16 工具裁剪 B）：总管（partnerId === "chief"）同样显示，不特殊隐藏。
  void pfWireTools(root, partnerId);

  /* 离开守卫（2026-11-16）：路由切换先经过 route.js；有草稿就弹三选一。
     放行一次即卸任（route.js 负责），同页重渲染会由本次 render 重新注册。 */
  activeProfileGuard = { isDirty: anyDirty };
  setRouteGuard(() => {
    const ownHash = pfHash(partnerId);
    if (!anyDirty()) {
      activeProfileGuard = null;
      return true;
    }
    // 同页重渲染（地址已经是这一页）：不弹"离开"提示，但也别重渲染把草稿冲掉。
    if (location.hash === ownHash) return false;
    void pfPromptLeave({
      partnerId,
      dirtyCount: pageDirty(),
      impact: pfDraftImpact(partnerId, identityCtl, personaCtl),
      save: saveDraft,
      discard: discardDraft,
    });
    return false;
  });
}

/** 面包屑回列表（离开详情页时把窄栏标记摘掉由下一页自己管） */
function pfOpenTo() {
  location.hash = "#/settings/partners";
}

export { PF_PERSONA_EDITORS, pfHash, pfMarkup, pfOpen, pfPersonaFieldMarkup, pfPersonaValue, pfRouteId, renderPartnerProfilePage };
