/**
 * 插件页（行为开关，原「高级开关」）+ 自动归档设置区
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 2026-11-15：通用开关卡改成「工具活动 + 分组的全部开关」，名字从「高级开关」改成「行为开关」。
 * 2026-11-16：整页从「设置 → 服务」拆出，独立成「设置 → 插件」——这些开关就是做出来的功能，
 * 按插件卡片墙摆；服务页只留服务自身状态。本文件仍是这一页的唯一渲染入口。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { chevSvg } from "./icons.js";
import { swapFade } from "./content-swap.js";
import { attr, esc } from "./markdown.js";
import {
  pluginSettingsButtonMarkup,
  pluginSettingsPanelMarkup,
  wirePluginSettings,
} from "./plugin-settings.js";
import { request } from "./net.js";
import { mountSegmented, setSwitchChecked, switchMarkup, syncSegmented } from "./settings-atoms.js";
// 2026-11-24 M4：工具异常处理是独立模块（拉 /tool-policy、画卡片与弹层）；本文件只留挂载点，
// 外加总开关拨动后的即时刷新（不整页重画 flags）和浮层里的内嵌快捷面板。
import { refreshToolPolicySection, renderInlinePolicyPanel, renderToolPolicySection } from "./settings-tool-policy.js";
import { state } from "./state.js";
import { applySurfaces } from "./surfaces.js";
import { closeModal, openModal, toast } from "./ui-atoms.js";
import { setChipPagingEnabled } from "./tool-chips.js";

/* ── 高级开关（2026-11-09）：服务端 env 行为开关搬进界面 ──────────
 * 清单 / 中文名 / 简介 / 分组 / 档位：服务端 `src/plugins.json`（2026-11-16 改从 JSON 读）；
 * 值：`GET/PUT /api/v1/agent/flags`（`.data/agent-flags.json` 覆盖 env，见 flags.ts）。
 * hot=true 改完即时生效；hot=false（路由挂载/工具注册类，启动时冻结）重启后生效——
 * toast 与悬停提示都写明，不装即时。密钥/路径/令牌类 env 不进这张表（密钥纪律）。 */

/** 多档开关的选项（键不在表里 = 布尔开关）。value 是写进 env 的真值，label 给人看。 */
/** 插件清单、中文名、简介、分组、档位全部来自服务端 plugins.json（GET /agent/flags）；
 *  前端不再维护 key / label / group / choice 四张表。2026-11-16 用户拍板：从 JSON 清单读。 */
async function loadFlagsSettings() {
  const card = document.getElementById("flags-card");
  if (!card) return;
  // 从别的页重新进插件页时清掉上一次的搜索串（不跨页面保留）；
  // 同一页内父开关回读时旧搜索框还在，查询与筛选结果保持不动。
  if (!card.querySelector("#flags-search")) flagQuery = "";
  try {
    const response = await request("/api/v1/agent/flags", { cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    const data = await response.json().catch(() => ({}));
    renderFlagRows(
      card,
      Array.isArray(data.flags) ? data.flags : [],
      Array.isArray(data.groups) ? data.groups : [],
      Array.isArray(data.sceneGroups) ? data.sceneGroups : [],
    );
    // 界面显隐注册表（2026-11-25）：renderFlagRows 刚把整份行写进 state.flagsCache，
    // 这里就着同一份缓存把注册表重铺一次（不再发第二次请求）。
    applySurfaces();
  } catch (error) {
    if (error.message === "forbidden") return;
    card.innerHTML = `<div class="card flag-empty"><p class="set-hint">读不到开关：${esc(String(error.message))}</p></div>`;
  }
}

/** 关档的取值口径与 flags.ts 的 flagIsOff 同源：false / 0 / off 都算关（布尔 / 旧清单兜底）。
 *  多档插件的关优先读清单的 `offValue`（2026-11-18）：关可以是某个既有档位——
 *  `CHANCELLOR_INTERNAL` 的关是 `qoder`（外部 CLI），`AGENT_TOOL_POLICY` 的关是 `full`（完全访问）。 */
const OFF_VALUES = new Set(["false", "0", "off"]);
function isOffValue(value) {
  return OFF_VALUES.has(String(value ?? "").trim().toLowerCase());
}

function flagOffChoice(flag) {
  const choices = Array.isArray(flag?.choices) ? flag.choices : [];
  const explicit = String(flag?.offValue ?? "").trim();
  if (explicit) {
    return choices.find((choice) => String(choice.value) === explicit) || { value: explicit, label: "关" };
  }
  return choices.find((choice) => OFF_VALUES.has(String(choice.value).trim().toLowerCase())) || null;
}

function flagOffValue(flag) {
  return flagOffChoice(flag)?.value ?? null;
}

function flagOnChoices(flag) {
  const choices = Array.isArray(flag?.choices) ? flag.choices : [];
  const off = flagOffValue(flag);
  return off === null ? choices : choices.filter((choice) => String(choice.value) !== String(off));
}

/** 这个值算不算「关」：多档看清单的 offValue，布尔 / 旧清单看 false / 0 / off。 */
function flagIsOff(flag, value) {
  const off = flagOffValue(flag);
  return off === null ? isOffValue(value) : String(value) === String(off);
}

/** 本次打开插件页时的值基线（2026-11-24 用户口径）：「已改」只表示"这次打开页面后动过它"，
 *  刷新 / 重进页面 / 重启服务后基线重建，徽标自然消失。存下来的值照旧保留；
 *  「默认」仍是 plugins.json 里第一次安装时的出厂值，不随重启变化。 */
const flagBaseline = new Map();
function resetFlagBaseline() {
  flagBaseline.clear();
}

/** 开关从「关」拨回「开」时回到哪一档：记住本次页面里最后选过的开档，
 *  没选过就回默认值，再不行取第一个开档。 */
const lastOnChoice = new Map();
function rememberOnChoice(key, value, flag) {
  if (!flagIsOff(flag, value)) lastOnChoice.set(key, String(value));
}
function onChoiceValue(key, flag) {
  const remembered = lastOnChoice.get(key);
  if (remembered && !flagIsOff(flag, remembered)) return remembered;
  const fallback = String(flag?.defaultValue ?? "");
  if (fallback && !flagIsOff(flag, fallback)) return fallback;
  return flagOnChoices(flag)[0]?.value || "true";
}

/** 常开能力（不是开关）：只作为卡片解释，不参与计数，也不写服务端。
 *  2026-11-18 从卡尾一句话改成卡片（用户口径「顺手把这个工具活动也做成卡片」）；
 *  刻意不提供开关——工具活动是事后复核的凭据，不是可选项。 */
const ALWAYS_ON_PLUGINS = [
  {
    key: "__tool_activity__",
    label: "工具活动",
    summary:
      "对话里始终显示它读了哪个文件、跑了什么命令、花了多久。这是事后复核它到底动过什么的凭据，所以刻意不提供关闭；想看细节，点对话里的灰块。",
    alwaysOn: true,
  },
];

/** 本次渲染的完整详情表：服务端开关 + 常开卡。点卡开弹层时按 key 取最新一份。 */
let flagDetailByKey = new Map();
function flagByKey(key) {
  if (state.flagsCache instanceof Map && state.flagsCache.has(key)) return state.flagsCache.get(key);
  return flagDetailByKey.get(key) || null;
}

/* ── 级联层在不在（B1a 四端点，2026-11-25）──────────
 * enable-plan / enable / disable-plan / disable 整组由 FLAG_CASCADE_ENABLE 控制，门关着是 404，
 * 界面继续走原来那条 PUT。这里只缓存 Bool：null = 还没探测；policy 拉不到按在（true）处理，
 * 端点 404 再把它钉成 false。缓存只作用于本次页面，不跨会话。 */
let cascadeAvailable = null;

async function ensureCascadeAvailable() {
  if (cascadeAvailable !== null) return cascadeAvailable;
  try {
    const response = await request("/api/v1/agent/policy", { cache: "no-store" });
    const data = response.ok ? await response.json().catch(() => ({})) : {};
    cascadeAvailable = data.flagCascade !== false;
  } catch {
    // 拉不到（离线 / 令牌被拒）就按「在」处理，真不在时端点自己会 404。
    cascadeAvailable = true;
  }
  return cascadeAvailable;
}

/** 把值翻成人话：布尔只有开 / 关，多档用服务端清单里的 choices。 */
function flagValueText(flag, value) {
  const choices = Array.isArray(flag?.choices) ? flag.choices : [];
  if (choices.length) return choices.find((choice) => choice.value === value)?.label || value;
  if (value === "true") return "开";
  if (value === "false") return "关";
  return value || "未设";
}

/** 父键的中文名：优先用服务端返回的 lockedByLabel，其次查本次清单缓存，不露 env key。 */
function flagParentLabel(key) {
  const row = state.flagsCache instanceof Map ? state.flagsCache.get(key) : null;
  return row?.label || key;
}

/** 徽标只标「例外」：系统核心、待重启、已改。状态（开 / 关 / 被父关 / 常开）另有一枚，见 flagStatusMarkup；
 *  默认值不在卡面另挂徽标，详情弹层里有「默认」一行（2026-11-25 晚卡片 v2.1：卡面不铺元信息文字）。
 *  「待重启」只在 hot:false 的改动还没被进程装载时出现（服务端 pendingRestart）；重启后自动消失，
 *  不再像旧版那样对所有 hot:false 开关常驻「需重启」——那个字与"这次是否生效"无关。
 *  「已改」只跟本次打开页面时读到的值比：它表示"这次进来动过它"，不是"它跟出厂默认不同"。
 *  后者刷新 / 重启后还在就变成永久标签（2026-11-24 用户口径：每次刷新重启都要回到没改过的样子）；
 *  与出厂默认的差异在详情弹层里看。 */
function flagTags(flag) {
  const tags = [];
  // 2026-11-16 用户拍板「一套展示、两层存储」：core 仍可拨，但明确标成系统核心，
  // 不跟普通插件混成一类；加载逻辑不拆，仍是同一份 GET /agent/flags。
  if (flag.scope === "core") {
    tags.push(
      '<span class="flag-tag core" data-tip="系统核心：服务端环境配置是缺省；这里改的值会保存，重启后仍保持。">系统核心</span>',
    );
  }
  if (flag.pendingRestart) tags.push('<span class="flag-tag warn">待重启</span>');
  if (!flag.lockedBy && flagBaseline.has(flag.key) && String(flag.value) !== flagBaseline.get(flag.key)) tags.push('<span class="flag-tag accent">已改</span>');
  return tags.join("");
}

const FLAG_LOCK_TIP = "「{name}」关闭时，这项显示关、拨不动；它自己的存储值保留，总闸重开后恢复。";

/** 数字型开关（如目标续跑轮数）：服务端 type === "number" 且没有档位表。它没有「开 / 关」，
 *  值是一个整数；别让它落进布尔兜底（2026-11-25 返工：之前徽标按「不是关」显示开、拨杆按 !== "true" 显示关）。 */
function isNumberFlag(flag) {
  return String(flag?.type || "") === "number" && !(Array.isArray(flag?.choices) && flag.choices.length);
}

/** 状态徽标（2026-11-25 卡片 v2）：开 / 关 / 被父关 / 常开。锁态看服务端 lockedBy，不自己推。
 *  数字型没有开关态，徽标写「数字」。 */
function flagStatusMarkup(flag) {
  if (flag.alwaysOn) return '<span class="flag-tag is-status always">常开</span>';
  if (flag.lockedBy) {
    const name = flag.lockedByLabel || flagParentLabel(flag.lockedBy);
    return `<span class="flag-tag is-status locked" data-tip="${attr(FLAG_LOCK_TIP.replace("{name}", name))}">被父关</span>`;
  }
  if (isNumberFlag(flag)) return '<span class="flag-tag is-status number">数字</span>';
  return flagIsOff(flag, String(flag.effectiveValue ?? flag.value ?? ""))
    ? '<span class="flag-tag is-status off">关</span>'
    : '<span class="flag-tag is-status on">开</span>';
}

/** 状态 + 例外徽标，包在一个固定容器里（data-flag-badges）：拨完开关只换容器内容，不动头部结构。
 *  例外徽标在前、状态在最后（2026-11-25 晚）：整组靠右，状态徽标永远贴着卡片右缘，不随例外徽标数量左右跑。 */
function flagBadges(flag) {
  const inner = flagTags(flag) + flagStatusMarkup(flag);
  return `<span class="flag-tags${inner ? "" : " is-empty"}" data-flag-badges="${attr(flag.key)}">${inner}</span>`;
}

/** 拨完开关就地更新这张卡（以及打开着的同键弹层）的徽标与「当前」值：值已写进 state.flagsCache，
 *  不整页重画，卡片墙的滚动位置不动。 */
function paintFlagTags(key) {
  const flag = flagByKey(key);
  if (!flag) return;
  for (const box of document.querySelectorAll(`[data-flag-badges="${key}"]`)) {
    box.innerHTML = flagTags(flag) + flagStatusMarkup(flag);
    box.classList.remove("is-empty");
  }
  for (const node of document.querySelectorAll(`[data-flag-current="${key}"]`)) {
    node.textContent = flagCurrentText(flag);
  }
}

/** 「当前」值的人话。被父关时显示关档的名字（多档的关档标签可能是「关」以外的字），不露 "false"。 */
function flagCurrentText(flag) {
  if (flag.alwaysOn) return "常开";
  if (flag.lockedBy) return flagOffChoice(flag)?.label || "关";
  if (isNumberFlag(flag)) {
    // 数字不走布尔口径：显示数值本身；没设过就显示默认值。
    return String(flag.effectiveValue ?? flag.value ?? "") || String(flag.defaultValue ?? "") || "未设";
  }
  return flagValueText(flag, String(flag.effectiveValue ?? flag.value ?? ""));
}

/** 存储那一格：面板写过（agent-flags.json 覆盖）/ 来自环境变量 / 出厂默认。
 *  只用接口现有字段推：overridden = 覆盖文件里有这个键；没覆盖但值 ≠ 默认 = env 里配了。 */
function flagStorageText(flag) {
  if (flag.overridden) return "面板覆盖";
  if (String(flag.value ?? "") !== String(flag.defaultValue ?? "")) return "env";
  return "默认";
}

/* ── 左清单右详情（2026-11-28 版E2 落地）──────────────────────
 * 左列：搜索 + 功能 / 频率 / 场景 / 生效 / 类型五维度切换 + 可收起分组 + 行（名字 + 开关 / 档位短标签）。
 * 右列：点行就地显示全部详情，不开弹层；只有「打开这些前置」与确认类动作仍用弹层。
 * 维度与各维度组收起存 localStorage；查询串仍只在本次页面内存里，不持久化。
 * 组说明只进悬停 data-tip（全站 hover-tip 小黑卡），不上卡面。 */
const FLAG_DIM_KEY = "lifediary.flagsDim";
const FLAG_COLLAPSE_KEY = "lifediary.flagsCollapsed";
const FLAG_DIM_VALUES = ["func", "freq", "scene", "hot", "type"];
const FLAG_COLLAPSE_DIMS = ["func", "freq", "scene", "hot", "type", "special"];
const FLAG_FREQ_GROUPS = [
  { key: "freq-common", title: "常用", desc: "平时最常动", freq: "常用" },
  { key: "freq-sometimes", title: "偶尔", desc: "想调时才来", freq: "偶尔" },
  { key: "freq-rare", title: "低频", desc: "很少碰的边角", freq: "低频" },
];
/** 生效维度：按清单的 hot 分——即时生效 / 要重启。 */
const FLAG_HOT_GROUPS = [
  { key: "hot-now", title: "即时生效", desc: "改完刷新页面就生效", hot: true },
  { key: "hot-restart", title: "要重启", desc: "改完要重启服务端才生效", hot: false },
];
/** 类型维度：按清单的 type 分；没有项的组不画。 */
const FLAG_TYPE_GROUPS = [
  { key: "type-switch", title: "开关", desc: "一拨就开或关", type: "boolean" },
  { key: "type-mode", title: "多档", desc: "在几个档位里选一个", type: "enum" },
  { key: "type-number", title: "数值", desc: "填一个数字，按数值生效", type: "number" },
];

function readStored(value, fallback) {
  try {
    return localStorage.getItem(value) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 隐私模式 / 存储满：本次页面内照常工作，只是不记住。 */
  }
}

let flagDim = FLAG_DIM_VALUES.includes(readStored(FLAG_DIM_KEY, "func")) ? readStored(FLAG_DIM_KEY, "func") : "func";

function readFlagCollapsed() {
  const empty = Object.fromEntries(FLAG_COLLAPSE_DIMS.map((dim) => [dim, {}]));
  try {
    const parsed = JSON.parse(readStored(FLAG_COLLAPSE_KEY, "{}"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
    for (const dim of FLAG_COLLAPSE_DIMS) {
      if (parsed[dim] && typeof parsed[dim] === "object" && !Array.isArray(parsed[dim])) {
        empty[dim] = { ...parsed[dim] };
      }
    }
  } catch {
    /* 坏 JSON 当没存过，别让一次手改 localStorage 把页面打空。 */
  }
  return empty;
}

const flagCollapsed = readFlagCollapsed();

function saveFlagDim() {
  writeStored(FLAG_DIM_KEY, flagDim);
}

function saveFlagCollapsed() {
  writeStored(FLAG_COLLAPSE_KEY, JSON.stringify(flagCollapsed));
}

function setFlagCollapsed(dim, groupKey, collapsed) {
  if (!flagCollapsed[dim] || !groupKey) return;
  // 展开也落一个 false：缺省值是「收起」，只删键会让下一次重画又收回去。
  flagCollapsed[dim][groupKey] = collapsed === true;
  saveFlagCollapsed();
}

/** 首次进页 / 清空存储后所有组默认收起；localStorage 里记过什么就以什么为准。 */
function groupCollapsed(dim, groupKey) {
  const stored = flagCollapsed[dim]?.[groupKey];
  return typeof stored === "boolean" ? stored : true;
}

/** 本次选中项：重画 / 父开关回读后保持；没有就落到清单第一项。 */
let selectedFlagKey = "";

/** 本轮渲染的分组定义：功能组来自 groups，场景组来自 sceneGroups。 */
let flagGroupDefs = [];
let flagSceneGroupDefs = [];

function visibleFlags() {
  if (!(state.flagsCache instanceof Map)) return [];
  return [...state.flagsCache.values()].filter((flag) => flag && flag.surface !== "settings");
}

/** 功能维度下这个 key 属于哪组（含「其他」兜底）；jumpToFlag 用它展开。 */
function functionGroupOf(key) {
  for (const group of flagGroupDefs) {
    if (Array.isArray(group.keys) && group.keys.includes(key)) return { key: group.id, title: group.title };
  }
  return { key: "other", title: "其他" };
}

function sceneGroupOf(key) {
  const flag = flagByKey(key);
  const scene = String(flag?.scene || "");
  if (!scene) return { key: "other", title: "其他" };
  return flagSceneGroupDefs.find((group) => group.id === scene) || { key: "other", title: "其他" };
}

/* ── 依赖 chips（2026-11-25 卡片 v2.1，只在右栏详情用）────────────
 * 「前置」= 自己的 requires；「被依赖」= requires 里带自己的那些插件（renderFlagRows 现算）。
 * 名字与开 / 关从 state.flagsCache 取；不认识的 key 原样显示 key、不能点。
 * 圆点三态：开（--ok）/ 关（灰）/ 被锁（--warn）；锁住自己的那个父插件整枚 chip 用警示色。 */
const FLAG_CHIP_STATE_TEXT = { on: "开", off: "关", locked: "被锁", unknown: "?" };

function flagChipState(key) {
  const row = flagByKey(key);
  if (!row) return "unknown";
  if (row.lockedBy) return "locked";
  return flagIsOff(row, String(row.effectiveValue ?? row.value ?? "")) ? "off" : "on";
}

function flagChipMarkup(key, kind, locker) {
  const row = flagByKey(key);
  const chipState = flagChipState(key);
  const name = row?.label || key;
  const onPage = Boolean(row) && row.surface !== "settings" && !row.alwaysOn;
  const classes = `flag-chip is-${chipState} ${kind === "child" ? "is-child" : "is-parent"}${locker ? " is-locker" : ""}`;
  const body = `<i class="flag-chip-dot" aria-hidden="true"></i>${esc(name)}<span class="flag-chip-state">${FLAG_CHIP_STATE_TEXT[chipState]}</span>`;
  if (!onPage) return `<span class="${classes} is-static">${body}</span>`;
  return `<button type="button" class="${classes}" data-flag-jump="${attr(key)}" title="点到这张卡">${body}</button>`;
}

/** 详情里的依赖明细（2026-11-25 晚从卡面收进来）：前置 / 被依赖都按 chip 列，点一下滚到那张卡。
 *  2026-11-29 右栏排版 A 版：返回组内内容，空态写「无前置 · 无子插件」，外壳由详情统一包。 */
function flagDetailDepsMarkup(flag, children) {
  if (flag.alwaysOn) return "";
  const parents = Array.isArray(flag.requires) ? flag.requires : [];
  const groups = [];
  if (parents.length) {
    groups.push(
      `<span class="flag-deps-group"><span class="flag-deps-label">前置</span>${parents.map((key) => flagChipMarkup(key, "parent", key === flag.lockedBy)).join("")}</span>`,
    );
  }
  if (children.length) {
    groups.push(
      `<span class="flag-deps-group"><span class="flag-deps-label">被依赖</span>${children.map((key) => flagChipMarkup(key, "child", false)).join("")}</span>`,
    );
  }
  return groups.length
    ? groups.join("")
    : '<span class="flag-deps-group"><span class="flag-deps-label">依赖</span><span class="flag-inline-deps-empty">无前置 · 无子插件</span></span>';
}

/** 点依赖 chip：切到「功能」维度、展开它所在组、选中该行并滚过去。
 *  目标被搜索过滤掉时先清空搜索（不清就滚不到一张看不见的行）。 */
function jumpToFlag(key) {
  const card = document.getElementById("flags-card");
  if (!card || !flagByKey(key)) return;
  flagDim = "func";
  saveFlagDim();
  if (flagQuery) {
    flagQuery = "";
    const search = card.querySelector("#flags-search");
    if (search) search.value = "";
  }
  const group = functionGroupOf(key);
  if (group) setFlagCollapsed("func", group.key, false);
  syncFlagDimButtons(card);
  paintFlagList(card, { resetScroll: true });
  selectFlag(card, key, { scroll: true });
}

/** 清单行尾的档位短标签（只有非开关型才用）：数字显示值，纯档位显示当前档名。
 *  被父关时不再假装一个档位，直接写「被父关」。 */
function flagRowPillText(flag) {
  if (flag.alwaysOn) return "常开";
  if (flag.lockedBy) return "被父关";
  if (isNumberFlag(flag)) {
    return String(flag.effectiveValue ?? flag.value ?? "") || String(flag.defaultValue ?? "") || "未设";
  }
  return flagValueText(flag, String(flag.effectiveValue ?? flag.value ?? ""));
}

/** 行尾：布尔 / 带关档的多档画开关（关掉了也还是开关）；数字与纯档位画一枚短标签。
 *  行本身可点开详情，开关只负责拨值，不触发选中。 */
function flagRowTailMarkup(flag) {
  const label = flag.label || flag.key;
  const locked = Boolean(flag.lockedBy);
  const choices = Array.isArray(flag.choices) ? flag.choices : [];
  if (flag.alwaysOn) return `<span class="flag-list-pill is-always">常开</span>`;
  if (isNumberFlag(flag) || (choices.length && !flagOffChoice(flag))) {
    return `<span class="flag-list-pill${locked ? " is-locked" : ""}" data-flag-row-pill="${attr(flag.key)}">${esc(flagRowPillText(flag))}</span>`;
  }
  const on = !locked && !flagIsOff(flag, String(flag.effectiveValue ?? flag.value ?? ""));
  return switchMarkup(on, {
    label,
    attrs: `data-flag-switch="${attr(flag.key)}"${locked ? ' disabled aria-disabled="true"' : ""}`,
  });
}

function flagRowMarkup(flag) {
  const label = flag.label || flag.key;
  const selected = flag.key === selectedFlagKey;
  return `<div class="flag-list-row${selected ? " is-selected" : ""}${flag.lockedBy ? " is-locked" : ""}" data-flag-row="${attr(flag.key)}" role="button" tabindex="0" aria-pressed="${selected}">
    <span class="flag-list-name" title="${attr(label)}">${esc(label)}</span>
    ${flagRowTailMarkup(flag)}
  </div>`;
}

function flagGroupMarkup(group) {
  const collapsed = !flagQuery.trim() && groupCollapsed(group.collapsedDim, group.key);
  return `<section class="flag-list-group" data-flag-group="${attr(group.key)}" data-flag-group-dim="${attr(group.collapsedDim)}">
    <button class="flag-list-head" type="button" data-flag-group-toggle="${attr(group.key)}" data-flag-group-dim="${attr(group.collapsedDim)}" aria-expanded="${!collapsed}"${group.desc ? ` data-tip="${attr(group.desc)}"` : ""}>
      ${chevSvg("chev flag-list-chev")}
      <span class="flag-list-title">${esc(group.title)}</span>
    </button>
    <div class="flag-list-body${collapsed ? " is-collapsed" : ""}">
      <div class="flag-list-inner">${group.items.map(flagRowMarkup).join("")}</div>
    </div>
  </section>`;
}

/** 当前维度下的分组。功能 / 场景按清单 keys 顺序；频率按三档归并（清单顺序）；
 *  生效按 hot、类型按 type（空组不画）。
 *  「始终开启」是特殊组（常开卡，不参与切换但可收起），五个维度下都挂在组尾。 */
function flagGroupsModel() {
  const flags = visibleFlags();
  const byKey = new Map(flags.map((flag) => [flag.key, flag]));
  const groups = [];
  if (flagDim === "freq") {
    for (const def of FLAG_FREQ_GROUPS) {
      const items = flags.filter((flag) => String(flag.freq || "") === def.freq);
      groups.push({ key: def.key, title: def.title, desc: def.desc, items, collapsedDim: "freq" });
    }
    const known = new Set(FLAG_FREQ_GROUPS.map((def) => def.freq));
    const rest = flags.filter((flag) => !known.has(String(flag.freq || "")));
    if (rest.length) groups.push({ key: "other", title: "其他", desc: "清单还没标频率的项。", items: rest, collapsedDim: "freq" });
  } else if (flagDim === "scene") {
    const seen = new Set();
    for (const def of flagSceneGroupDefs) {
      const items = (Array.isArray(def.keys) ? def.keys : []).map((key) => byKey.get(key)).filter(Boolean);
      for (const key of Array.isArray(def.keys) ? def.keys : []) seen.add(key);
      if (items.length) groups.push({ key: def.id, title: def.title, desc: def.desc, items, collapsedDim: "scene" });
    }
    const rest = flags.filter((flag) => !seen.has(flag.key));
    if (rest.length) groups.push({ key: "other", title: "其他", desc: "还没归场景的开关。", items: rest, collapsedDim: "scene" });
  } else if (flagDim === "hot") {
    for (const def of FLAG_HOT_GROUPS) {
      const items = flags.filter((flag) => (flag.hot === true) === def.hot);
      if (items.length) groups.push({ key: def.key, title: def.title, desc: def.desc, items, collapsedDim: "hot" });
    }
  } else if (flagDim === "type") {
    for (const def of FLAG_TYPE_GROUPS) {
      const items = flags.filter((flag) => String(flag.type || "boolean") === def.type);
      // 某组 0 项就整组不画（不出现空组头）。
      if (items.length) groups.push({ key: def.key, title: def.title, desc: def.desc, items, collapsedDim: "type" });
    }
  } else {
    const seen = new Set();
    for (const def of flagGroupDefs) {
      const items = (Array.isArray(def.keys) ? def.keys : []).map((key) => byKey.get(key)).filter(Boolean);
      for (const key of Array.isArray(def.keys) ? def.keys : []) seen.add(key);
      if (items.length) groups.push({ key: def.id, title: def.title, desc: def.desc, items, collapsedDim: "func" });
    }
    const rest = flags.filter((flag) => !seen.has(flag.key));
    if (rest.length) groups.push({ key: "other", title: "其他", desc: "还没归组的开关；先按原样列出来，等下次整理。", items: rest, collapsedDim: "func" });
  }
  groups.push({
    key: "always",
    title: "始终开启",
    desc: "不是开关，是固定行为；只解释它是什么、为什么不给关。",
    items: ALWAYS_ON_PLUGINS,
    collapsedDim: "special",
  });
  return groups;
}

function paintFlagList(card, { resetScroll = false } = {}) {
  const list = card.querySelector("[data-flag-list]");
  const scroll = card.querySelector(".flag-list-scroll");
  if (!list) return;
  const keepTop = scroll ? scroll.scrollTop : 0;
  list.innerHTML = flagGroupsModel().map(flagGroupMarkup).join("");
  if (scroll) scroll.scrollTop = resetScroll ? 0 : keepTop;
  wireFlagControls(card);
  applyFlagFilter(card);
}

function syncFlagDimButtons(card) {
  const seg = card.querySelector("[data-flag-dim]");
  if (!seg) return;
  for (const button of seg.querySelectorAll("button")) {
    button.setAttribute("aria-checked", String(button.dataset.flagDimValue === flagDim));
  }
  syncSegmented(seg);
}

function selectFlag(card, key, { scroll = false } = {}) {
  if (!flagByKey(key)) return;
  // 右栏 .flag-detail-pane 自己滚：新详情画好、滚动位置按新上限落定，都放在不可见时做
  //（单入单出，2026-12-14；胶囊切换的统一口径见 content-swap.js）。
  const pane = card.querySelector("[data-flag-detail-panel]");
  const before = pane ? pane.scrollTop : 0;
  selectedFlagKey = key;
  for (const row of card.querySelectorAll("[data-flag-row]")) {
    const selected = row.dataset.flagRow === key;
    row.classList.toggle("is-selected", selected);
    row.setAttribute("aria-pressed", String(selected));
  }
  const paint = () => {
    paintFlagDetail(card);
    if (pane) pane.scrollTop = Math.min(before, Math.max(0, pane.scrollHeight - pane.clientHeight));
  };
  if (scroll || !pane) {
    paint();
  } else {
    swapFade({ content: pane, swap: paint });
  }
  if (!scroll) return;
  const row = card.querySelector(`[data-flag-row="${key}"]`);
  if (!row) return;
  row.scrollIntoView?.({ block: "center", behavior: "smooth" });
  row.classList.add("is-flash-hit");
  window.setTimeout(() => {
    if (row.isConnected) row.classList.remove("is-flash-hit");
  }, 1800);
}

/** 一张卡的控件（2026-11-18 四版）：开关固定在右下角，档位往左放。
 *  - 布尔 = 单独拨杆；
 *  - 多档且清单给了 offValue = 档位（开态选项）在左 + 拨杆在右；
 *  - 多档只有一档开态（内部质检）= 当前档位文字在左 + 拨杆在右；
 *  - 旧清单没有 offValue 的多档（不该再有）= 退回纯分段选择器，不造开关。 */
/** 数字型控件：一个数字输入框 + 灰字默认值。回车或失焦提交（change 事件），留空 = 回到默认。
 *  上下界：接口现在不下发 min / max（listFlags 的返回里没有），所以 min 取 1、max 取 999999；
 *  哪天接口带了这两个字段，这里自动用上，不用再改。真正的上下界由服务端校验，越界时它的报错原样弹 toast。
 *  被父关时显示它自己存的值（接口这时 effectiveValue 是 "false"），禁用。 */
function numberControlMarkup(flag, locked) {
  const label = flag.label || flag.key;
  const shown = String((locked ? flag.value : flag.effectiveValue) ?? flag.value ?? "") || String(flag.defaultValue ?? "");
  return `<div class="flag-number-control">
    <input type="number" class="set-input flag-number-input" step="1" min="${Number(flag.min ?? 1)}" max="${Number(flag.max ?? 999999)}" inputmode="numeric"
      value="${attr(shown)}" data-flag-number="${attr(flag.key)}" aria-label="${attr(label)}"${locked ? " disabled" : ""} />
    <span class="flag-number-default">默认 ${esc(flagValueText(flag, flag.defaultValue))}</span>
  </div>`;
}

function flagControlMarkup(flag) {
  const label = flag.label || flag.key;
  const effective = String(flag.effectiveValue ?? flag.value ?? "");
  const choices = Array.isArray(flag.choices) ? flag.choices : [];
  if (isNumberFlag(flag)) return numberControlMarkup(flag, Boolean(flag.lockedBy));
  if (flag.lockedBy) {
    return switchMarkup(false, {
      label,
      attrs: `data-flag-switch="${attr(flag.key)}" disabled aria-disabled="true"`,
    });
  }
  const offChoice = flagOffChoice(flag);
  const onChoices = flagOnChoices(flag);
  if (offChoice && onChoices.length) {
    const on = !flagIsOff(flag, effective);
    const mode =
      onChoices.length === 1
        ? `<span class="flag-mode-current" data-flag-mode-current="${attr(flag.key)}">${esc(flagValueText(flag, on ? onChoices[0].value : offChoice.value))}</span>`
        : `<div class="segmented" role="radiogroup" aria-label="${attr(label)}档位" data-flag-select="${attr(flag.key)}" data-flag-modes="${attr(flag.key)}">
            ${onChoices.map((choice) => `<button type="button" data-value="${attr(choice.value)}" aria-checked="${on && effective === choice.value}"${on ? "" : " disabled"}>${esc(choice.label)}</button>`).join("")}
          </div>`;
    return `<div class="flag-mode-control${onChoices.length === 1 ? " is-single" : ""}">
      ${mode}
      ${switchMarkup(on, { label, attrs: `data-flag-switch="${attr(flag.key)}"` })}
    </div>`;
  }
  if (choices.length) {
    return `<div class="segmented" role="radiogroup" aria-label="${attr(label)}" data-flag-select="${attr(flag.key)}">
      ${choices.map((choice) => `<button type="button" data-value="${attr(choice.value)}" aria-checked="${effective === choice.value}">${esc(choice.label)}</button>`).join("")}
    </div>`;
  }
  return switchMarkup(effective === "true", {
    label,
    attrs: `data-flag-switch="${attr(flag.key)}"`,
  });
}

/** 右栏详情：原弹层的全部信息就地重排（不开弹层）。
 *  tags / summary / 当前·默认·生效·存储·标识 / 前置与被依赖 chips / 控件 / 调参落点 / 说明。
 *  纯档位插件（没有关档）写明「没有单独开关、由谁控制」，不硬造假开关。 */
function flagDetailMarkup(flag) {
  const alwaysOn = Boolean(flag.alwaysOn);
  const locked = Boolean(flag.lockedBy);
  const label = flag.label || flag.key;
  const choices = Array.isArray(flag.choices) ? flag.choices : [];
  const offChoice = flagOffChoice(flag);
  const onChoices = flagOnChoices(flag);
  const modeOnly = !alwaysOn && choices.length > 0 && !offChoice;
  const parents = Array.isArray(flag.requires) ? flag.requires : [];
  const parentText = parents.map((key) => flagParentLabel(key)).join("、");
  const childKeys = flagChildrenKeys(flag.key);
  const group = alwaysOn ? { title: "始终开启" } : functionGroupOf(flag.key);
  const crumb = [flag.freq, group.title].filter(Boolean).map(esc).join(" · ");
  // 2026-11-29 右栏定稿 A 版：元信息双列紧凑，标签小字灰 + 值正字色；标识单独占一行。
  const rows = [
    ["当前", flagCurrentText(flag)],
    ["默认", alwaysOn ? "常开" : flagValueText(flag, flag.defaultValue)],
    ["生效", alwaysOn ? "始终生效" : flag.hot ? "改完即时生效" : "重启服务后生效"],
    ["存储", alwaysOn ? "不存储" : { 面板覆盖: "面板改过（agent-flags.json）", env: "环境变量", 默认: "出厂默认" }[flagStorageText(flag)]],
  ];
  const metaItems = rows
    .map(
      ([name, value], index) =>
        `<div class="flag-inline-item"><span class="flag-inline-label">${esc(name)}</span><span class="flag-inline-value"${index === 0 && !alwaysOn ? ` data-flag-current="${attr(flag.key)}"` : ""}>${esc(value)}</span></div>`,
    )
    .join("");
  const keyItem = alwaysOn
    ? ""
    : `<div class="flag-inline-item flag-inline-key"><span class="flag-inline-label">标识</span><code class="flag-inline-code">${esc(flag.key)}</code></div>`;
  // 锁定原因归依赖区垫底；补充说明只留档位 / 开关口径。
  const lockNote = locked
    ? `当前由「${flag.lockedByLabel || flagParentLabel(flag.lockedBy)}」关闭：显示关、拨不动；它自己的存储值保留，总闸重开后恢复。`
    : "";
  let note = "";
  if (!locked && modeOnly) {
    note = parents.length
      ? `这是档位选择，没有单独的「关」：功能本身随「${parentText}」关闭。`
      : "这是档位选择，没有单独的「关」：它决定的是做法，不是这个功能开不开。";
  } else if (!locked && !alwaysOn && offChoice) {
    note =
      String(offChoice.label) === "关"
        ? "开关决定这个插件开不开；打开后可以在下面选档位。"
        : `关 = 「${offChoice.label}」；打开后在下面选其余档位。`;
  }
  const controlLabel = alwaysOn
    ? ""
    : choices.length
      ? offChoice
        ? onChoices.length === 1
          ? "开关"
          : "开关 / 档位"
        : "档位"
      : "开关";
  const detailTags = flagBadges(flag);
  const settingsButton = alwaysOn ? "" : pluginSettingsButtonMarkup(flag.key);
  const settingsPanel = settingsButton ? pluginSettingsPanelMarkup(flag.key) : "";
  const inlinePolicy =
    !alwaysOn && flag.key === "TOOL_TIMEOUT_POLICY" && !settingsButton
      ? '<div class="flag-inline-tool-policy" data-tool-policy-inline></div>'
      : "";
  const depsBlock = alwaysOn
    ? ""
    : `<div class="flag-inline-deps">${flagDetailDepsMarkup(flag, childKeys)}${lockNote ? `<p class="flag-inline-lock">${esc(lockNote)}</p>` : ""}</div>`;
  const actionsBlock = alwaysOn
    ? ""
    : `<div class="flag-inline-actions">
        <div class="flag-inline-control"><span class="flag-inline-label">${esc(controlLabel)}</span><div class="flag-inline-control-body">${flagControlMarkup(flag)}</div></div>
        <div class="flag-inline-landing"><span class="flag-inline-label">调参落点</span><span class="flag-inline-landing-body">${settingsButton || '<span class="flag-inline-muted">仅本页</span>'}</span></div>
        ${inlinePolicy}
        ${settingsPanel}
      </div>`;
  return `<div class="flag-detail-pane-inner" data-flag-detail-key="${attr(flag.key)}">
    <div class="flag-inline-hero">
      <div class="flag-inline-crumb"><span class="flag-inline-dot" aria-hidden="true"></span>${crumb}</div>
      <div class="flag-inline-head">
        <h2 class="flag-inline-name">${esc(label)}</h2>
        ${detailTags}
      </div>
      <p class="flag-inline-summary">${esc(flag.summary || "")}</p>
    </div>
    <div class="flag-inline-meta">${metaItems}${keyItem}</div>
    ${actionsBlock}
    ${depsBlock}
    ${note ? `<p class="flag-inline-note">${esc(note)}</p>` : ""}
    ${locked && cascadeAvailable !== false ? '<button class="btn-primary flag-inline-enable-plan" type="button" data-flag-enable-plan>打开这些前置</button>' : ""}
  </div>`;
}

function paintFlagDetail(card) {
  const pane = card.querySelector("[data-flag-detail-panel]");
  if (!pane) return;
  const flag = selectedFlagKey ? flagByKey(selectedFlagKey) : null;
  if (!flag) {
    pane.innerHTML = '<p class="set-hint flag-inline-empty">从左边选一项看详情。</p>';
    return;
  }
  pane.innerHTML = flagDetailMarkup(flag);
  if (!flag.alwaysOn) wireFlagControls(pane);
  for (const chip of pane.querySelectorAll("[data-flag-jump]")) {
    chip.addEventListener("click", () => jumpToFlag(chip.dataset.flagJump || ""));
  }
  pane.querySelector("[data-flag-enable-plan]")?.addEventListener("click", () => void openEnablePlan(flag.key));
  // 还没探测过级联层：先按「在」把按钮画出来，policy 回话说关就当场摘掉。
  if (flag.lockedBy && cascadeAvailable === null) {
    void ensureCascadeAvailable().then((ok) => {
      if (!ok) pane.querySelector("[data-flag-enable-plan]")?.remove();
    });
  }
  const inlinePolicy = pane.querySelector("[data-tool-policy-inline]");
  if (inlinePolicy) void renderInlinePolicyPanel(inlinePolicy);
}

/** 这次会写几项：missing 里真要写值的 + 目标自身（目标自己是关的也得写开）。 */
function planWriteCount(plan) {
  const missing = Array.isArray(plan?.missing) ? plan.missing : [];
  return missing.filter((node) => node.willWrite).length + (plan?.target?.willWrite ? 1 : 0);
}

/** 前置那一行右半边：写不写值 + 要不要重启。 */
function planNeedNote(node) {
  const parts = [node.willWrite ? "将写值" : "只解锁，不改值"];
  if (node.hot === false) parts.push("重启后生效");
  return parts.join(" · ");
}

/** 待选档位的 <select>：默认落在第一个「不是关」的档（关档选了等于没开）。 */
function planChoicesMarkup(need) {
  const choices = Array.isArray(need?.choices) ? need.choices : [];
  const flag = flagByKey(need.key);
  const off = flag ? flagOffValue(flag) : null;
  const usable = choices.filter((choice) => (off === null ? !isOffValue(choice.value) : String(choice.value) !== String(off)));
  const pick = usable[0] || choices[0];
  return choices
    .map((choice) => `<option value="${attr(choice.value)}"${choice === pick ? " selected" : ""}>${esc(choice.label)}</option>`)
    .join("");
}

/** 锁态卡「打开这些前置」：先读计划，再在弹层里列清单 + 选档位，确认后一次写齐。
 *  openModal 只有一层（后开的直接换掉前一层），所以确认成功关一次就够了。 */
async function openEnablePlan(key) {
  if ((await ensureCascadeAvailable()) === false) return;
  let plan = null;
  try {
    const response = await request(`/api/v1/agent/flags/${encodeURIComponent(key)}/enable-plan`, { cache: "no-store" });
    if (response.status === 404) {
      cascadeAvailable = false;
      document.querySelector("[data-flag-enable-plan]")?.remove();
      toast("前置连开未启用");
      return;
    }
    if (!response.ok) {
      toast(`读不到前置：HTTP ${response.status}`);
      return;
    }
    plan = await response.json().catch(() => null);
  } catch (error) {
    if (error.message !== "forbidden") toast(`读不到前置：${error.message}`);
    return;
  }
  if (!plan || typeof plan !== "object") {
    toast("读不到前置");
    return;
  }
  const missing = Array.isArray(plan.missing) ? plan.missing : [];
  const revive = Array.isArray(plan.revive) ? plan.revive : [];
  const needsValue = Array.isArray(plan.needsValue) ? plan.needsValue : [];
  const writeCount = planWriteCount(plan);
  if (!missing.length && !revive.length && !needsValue.length && !plan.target?.willWrite) {
    toast("没有要打开的项");
    return;
  }
  const confirmText = `打开 ${writeCount} 项${revive.length ? `，其中 ${revive.length} 项会连带恢复` : ""}`;
  openModal("打开前置", (body) => {
    body.innerHTML = `
      <div class="flag-detail">
        ${missing.length ? `<p class="modal-desc">需要打开</p>
        <div class="flag-detail-meta">${missing.map((node) => `<div class="flag-detail-row"><span class="flag-detail-label">${esc(node.label)}</span><span class="flag-detail-value">${esc(planNeedNote(node))}</span></div>`).join("")}</div>` : ""}
        ${revive.length ? `<p class="modal-desc">会一起恢复</p>
        <div class="flag-detail-meta">${revive.map((node) => `<div class="flag-detail-row"><span class="flag-detail-label">${esc(node.label)}</span><span class="flag-detail-value">${esc(flagValueText(flagByKey(node.key), node.value))}</span></div>`).join("")}</div>` : ""}
        ${needsValue.length ? `<p class="modal-desc">需要选档位</p>
        <div class="flag-detail-meta">${needsValue.map((need) => `<div class="flag-detail-row"><span class="flag-detail-label">${esc(need.label)}</span><select class="modal-input" aria-label="${attr(need.label)}档位" data-plan-value="${attr(need.key)}">${planChoicesMarkup(need)}</select></div>`).join("")}</div>` : ""}
      </div>
      <div class="modal-actions">
        <button class="ghost" type="button" data-plan-cancel>取消</button>
        <button class="modal-primary" type="button" data-plan-confirm>${esc(confirmText)}</button>
      </div>`;
    body.querySelector("[data-plan-cancel]")?.addEventListener("click", closeModal);
    const confirmBtn = body.querySelector("[data-plan-confirm]");
    confirmBtn?.addEventListener("click", async () => {
      const values = {};
      for (const select of body.querySelectorAll("[data-plan-value]")) {
        if (select instanceof HTMLSelectElement) values[select.dataset.planValue] = select.value;
      }
      confirmBtn.disabled = true;
      try {
        const response = await request(`/api/v1/agent/flags/${encodeURIComponent(key)}/enable`, {
          method: "POST",
          body: JSON.stringify({ confirm: true, values }),
        });
        const data = await response.json().catch(() => ({}));
        if (response.status === 400 && data.error === "needs_value") {
          toast("还有档位没选");
          return;
        }
        if (response.status === 500 || data.error === "partial") {
          closeModal();
          await loadFlagsSettings();
          applySurfaces();
          toast(`写入中断，已保存 ${Array.isArray(data.changed) ? data.changed.length : 0} 项`);
          return;
        }
        if (!response.ok) {
          toast(data.message || `没打开：HTTP ${response.status}`);
          return;
        }
        closeModal();
        await loadFlagsSettings();
        applySurfaces();
        const openedCount = Array.isArray(data.changed) ? data.changed.length : writeCount;
        toast(data.alreadyOn || !openedCount ? "这些已经是开的" : `已打开 ${openedCount} 项`);
      } catch (error) {
        if (error.message !== "forbidden") toast(`没打开：${error.message}`);
      } finally {
        confirmBtn.disabled = false;
      }
    });
  });
}

/** 卡面 / 弹层共用的事件：拨杆、档位按钮；data-wired 防重复挂（父开关回读会整页重画）。 */
function wireFlagControls(root) {
  for (const sw of root.querySelectorAll("[data-flag-switch]")) {
    if (sw.dataset.wired === "1") continue;
    sw.dataset.wired = "1";
    sw.addEventListener("click", () => {
      if (sw.disabled) return;
      const key = sw.dataset.flagSwitch;
      const flag = flagByKey(key);
      const offChoice = flagOffChoice(flag);
      // 带关档的多档插件：开关只负责开 / 关，开时回到上次选过的档。
      if (offChoice) {
        const next = sw.getAttribute("aria-checked") === "true" ? offChoice.value : onChoiceValue(key, flag);
        void changeFlag(key, next, sw, null);
        return;
      }
      void changeFlag(key, sw.getAttribute("aria-checked") !== "true", sw);
    });
  }
  for (const seg of root.querySelectorAll("[data-flag-select]")) {
    for (const button of seg.querySelectorAll("button")) {
      if (button.dataset.wired === "1") continue;
      button.dataset.wired = "1";
      button.addEventListener("click", () => {
        if (button.disabled || button.getAttribute("aria-checked") === "true") return;
        void changeFlag(seg.dataset.flagSelect, button.dataset.value, null, seg);
      });
    }
    mountSegmented(seg);
  }
  // 数字型（2026-11-25 返工）：change（回车 / 失焦 / 步进钮）提交；回车只是把焦点移走，真正提交仍走 change。
  for (const input of root.querySelectorAll("[data-flag-number]")) {
    if (input.dataset.wired === "1") continue;
    input.dataset.wired = "1";
    input.addEventListener("change", () => commitFlagNumber(input));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        input.blur();
      }
    });
  }
}

/** 提交数字型开关。非整数就地拦下（不提交）并把输入框回填成当前值；留空 = 回到默认（PUT 空串，服务端口径）。
 *  越界这里只知道接口给的上下界（现在是 1–999999），真正的范围由服务端判：它回 400 时 toast 里是它给的说明，
 *  toggleFlag 的收尾会把输入框回填成当前值。数字没有「关」的语义，所以直接走 toggleFlag，不进连带关闭那套。 */
function commitFlagNumber(input) {
  if (input.disabled) return;
  const key = input.dataset.flagNumber;
  const flag = flagByKey(key);
  const row = state.flagsCache instanceof Map ? state.flagsCache.get(key) : null;
  if (!flag || !row) return;
  const current = String(row.effectiveValue ?? row.value ?? "") || String(row.defaultValue ?? "");
  // type=number 的框里打进非数字时浏览器会把 value 清成空串，并置 badInput——那不是「留空回到默认」。
  if (input.validity?.badInput) {
    toast("请填一个整数");
    input.value = current;
    return;
  }
  const raw = String(input.value ?? "").trim();
  if (raw === String(input.dataset.saved ?? current)) return;
  if (raw === "") {
    input.dataset.saved = "";
    void toggleFlag(key, "", input, null);
    return;
  }
  const parsed = Number(raw);
  const min = Number(flag.min ?? 1);
  const max = flag.max === undefined || flag.max === null ? null : Number(flag.max);
  if (!Number.isInteger(parsed) || parsed < min || (max !== null && parsed > max)) {
    toast(max !== null ? `请填 ${min}–${max} 的整数` : `请填不小于 ${min} 的整数`);
    input.value = current;
    return;
  }
  input.dataset.saved = String(parsed);
  void toggleFlag(key, String(parsed), input, null);
}

/** 把同一个键的所有控件（卡面 + 打开着的弹层）同步到同一个值。
 *  带关档的分段在关态禁用并藏起滑动高亮，不让人在关着时还能点档位。 */
function applyFlagControlValue(key, value) {
  const flag = flagByKey(key);
  const off = flagIsOff(flag, value);
  for (const sw of document.querySelectorAll(`[data-flag-switch="${key}"]`)) {
    sw.setAttribute("aria-checked", String(!off));
  }
  for (const seg of document.querySelectorAll(`[data-flag-select="${key}"]`)) {
    const gated = seg.hasAttribute("data-flag-modes");
    for (const button of seg.querySelectorAll("button")) {
      button.setAttribute("aria-checked", String(button.dataset.value === String(value)));
      if (gated) button.disabled = off;
    }
    const plate = seg.querySelector(":scope > .segmented-plate");
    if (plate) plate.style.display = off && gated ? "none" : "";
    if (!off) syncSegmented(seg);
  }
  // 打开着的弹层里「当前」那一行跟着改：切档后不必关掉再开一次才能看到新值。
  for (const node of document.querySelectorAll(`[data-flag-current="${key}"]`)) {
    node.textContent = flag ? flagValueText(flag, String(value)) : String(value);
  }
  // 左清单行的档位标签也跟着同一份数据重画（数字 / 纯档位行没有开关可拨）。
  if (flag) {
    for (const node of document.querySelectorAll(`[data-flag-row-pill="${key}"]`)) {
      node.textContent = flagRowPillText(flag);
      node.classList.toggle("is-locked", Boolean(flag.lockedBy));
    }
  }
  // 只有一档开态的多档（内部质检）在开关左边显示当前模式文字，关掉时要变成关档的标签。
  for (const node of document.querySelectorAll(`[data-flag-mode-current="${key}"]`)) {
    node.textContent = flag ? flagValueText(flag, String(value)) : String(value);
  }
  // 数字输入框跟着同一个值走（父开关回读、提交失败后的回填）。正在输入的那一个不动，别把人打的字冲掉。
  for (const input of document.querySelectorAll(`[data-flag-number="${key}"]`)) {
    // 被父关时 value 位置的 effectiveValue 是 "false"，数字框要显示它自己存的那个数。
    const shown = String(flag?.lockedBy ? flag.value : value ?? "") || String(flag?.defaultValue ?? "");
    if (input !== document.activeElement) input.value = shown;
    input.dataset.saved = shown;
  }
  rememberOnChoice(key, value, flag);
}

/* ── 插件页搜索（2026-11-24；2026-11-25 改显式 haystack）──────────
 * 输入即筛选，不持久化。每张卡的检索串 = 名字 / key / 说明 / 组名 / 父 key 与父名 / 子 key 与子名，
 * 渲染时一次算好（flagSearchIndex）；卡内设置面板里的链接文字、控件文字都不在里面。
 * 「工具与命令」组（settings-tool-policy.js 异步画）也参与：整组 textContent 现算，
 * 命中就整组显示（组标题一起），不命中整组连标题一起藏——与其它组同一套规则。
 * 查询串放模块里：flags 重画（父开关回读）后搜索框与筛选结果不丢。 */
let flagQuery = "";
/** key → 小写检索串；每次 renderFlagRows 重建。 */
let flagSearchIndex = new Map();

/** 谁依赖这个 key（只算上插件页的卡；会话页那 6 项没有卡可跳，不算）。 */
function flagChildrenKeys(key) {
  if (!(state.flagsCache instanceof Map)) return [];
  return [...state.flagsCache.values()]
    .filter((row) => row && row.surface !== "settings" && Array.isArray(row.requires) && row.requires.includes(key))
    .map((row) => row.key);
}

function flagSearchHaystack(flag, groupTitles) {
  const parents = Array.isArray(flag.requires) ? flag.requires : [];
  const related = [...parents, ...flagChildrenKeys(flag.key)].map((key) => `${key} ${flagParentLabel(key)}`);
  const titles = Array.isArray(groupTitles) ? groupTitles : [groupTitles];
  return [flag.label, flag.key, flag.summary, flag.freq, ...titles, ...related]
    .filter((part) => typeof part === "string" && part)
    .join(" ")
    .toLowerCase();
}

/** 搜索命中时忽略收起：行按检索串显隐，整组无命中连组头一起藏。
 *  「工具与命令」是异步插入的特殊组，现读整组文字判命中（不拿静态索引）。 */
function applyFlagFilter(card) {
  const query = flagQuery.trim().toLowerCase();
  let matched = 0;
  for (const group of card.querySelectorAll("[data-flag-list] > .flag-list-group")) {
    let shown = 0;
    for (const row of group.querySelectorAll("[data-flag-row]")) {
      const hit = !query || (flagSearchIndex.get(row.dataset.flagRow || "") || "").includes(query);
      row.hidden = !hit;
      if (hit) shown += 1;
    }
    group.hidden = shown === 0;
    if (shown) matched += 1;
  }
  const toolSection = card.querySelector("#tool-policy-section");
  if (toolSection) {
    const hit = !query || (toolSection.textContent || "").toLowerCase().includes(query);
    toolSection.hidden = !hit;
    if (hit) matched += 1;
    // 组是独立模块画的：搜索时无视它自己的收起平铺，清空后回到它记住的收起态。
    const body = toolSection.querySelector(".flag-list-body");
    if (body) {
      const collapsed = !query && toolSection.dataset.toolCollapsed === "1";
      body.classList.toggle("is-collapsed", collapsed);
      toolSection.querySelector("[data-tool-policy-toggle]")?.setAttribute("aria-expanded", String(!collapsed));
    }
  }
  const empty = card.querySelector("[data-flags-empty]");
  if (empty) empty.hidden = !query || matched > 0;
}

function renderFlagRows(card, flags, groups, sceneGroups = []) {
  card.replaceChildren();
  if (!flags.length) {
    card.innerHTML = `<div class="card flag-empty"><p class="set-hint">这台服务端没开放开关（AGENT_FLAGS_UI=false）。</p></div>`;
    return;
  }
  // 整份服务端行存在 state 里：父开关切换后要扫 requires 决定是否整页回读，
  // 也顺手让其它页的 ensureFlag 拿到 effective 口径。
  state.flagsCache = new Map(
    flags
      .filter((flag) => flag && typeof flag.key === "string")
      .map((flag) => [flag.key, flag]),
  );
  const visible = flags.filter((flag) => flag.surface !== "settings");
  // 本次进页的值基线只在第一次成功渲染时记一次：父开关拨动触发的整页回读不能重置基线，
  // 否则刚拨的那一行会立刻被当成"没改过"，「已改」闪一下就没。
  if (!flagBaseline.size) {
    for (const flag of visible) flagBaseline.set(flag.key, String(flag.value ?? ""));
  }
  // 点行时按 key 找完整行：服务端开关走 state.flagsCache，常开卡只有这份静态表。
  flagDetailByKey = new Map([
    ...visible.map((flag) => [flag.key, flag]),
    ...ALWAYS_ON_PLUGINS.map((flag) => [flag.key, flag]),
  ]);
  for (const flag of visible) rememberOnChoice(flag.key, flag.effectiveValue ?? flag.value, flag);
  flagGroupDefs = Array.isArray(groups) ? groups : [];
  flagSceneGroupDefs = Array.isArray(sceneGroups) ? sceneGroups : [];
  // 搜索索引（显式 haystack）：三个维度的组名都收进来，切维度后同一个词仍能命中。
  const funcTitleByKey = new Map();
  for (const group of flagGroupDefs) {
    for (const key of Array.isArray(group.keys) ? group.keys : []) funcTitleByKey.set(key, group.title);
  }
  const sceneTitleByKey = new Map();
  for (const group of flagSceneGroupDefs) {
    for (const key of Array.isArray(group.keys) ? group.keys : []) sceneTitleByKey.set(key, group.title);
  }
  flagSearchIndex = new Map();
  for (const flag of visible) {
    flagSearchIndex.set(
      flag.key,
      flagSearchHaystack(flag, [funcTitleByKey.get(flag.key), sceneTitleByKey.get(flag.key)].filter(Boolean)),
    );
  }
  for (const flag of ALWAYS_ON_PLUGINS) flagSearchIndex.set(flag.key, flagSearchHaystack(flag, "始终开启"));
  if (!selectedFlagKey || !flagByKey(selectedFlagKey)) {
    selectedFlagKey = visible[0]?.key || ALWAYS_ON_PLUGINS[0].key;
  }
  // 骨架：左列（搜索 + 维度切换 + 可滚动清单 + 工具组槽位）右栏（就地详情）。
  // 页面仍不套大卡：左右两块自己铺在设置页背景上。
  card.insertAdjacentHTML(
    "beforeend",
    `<div class="flag-workbench">
      <aside class="flag-list-panel" aria-label="插件清单">
        <div class="flag-list-top">
          <div class="flag-search">
            <label class="mem-a-search">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
              <input id="flags-search" type="search" spellcheck="false"
                placeholder="搜索插件 / 开关" aria-label="搜索插件与开关"
                value="${attr(flagQuery)}" />
            </label>
          </div>
          <div class="segmented slide flag-dim" role="radiogroup" aria-label="分组维度" data-flag-dim>
            ${[["func", "功能"], ["freq", "频率"], ["scene", "场景"], ["hot", "生效"], ["type", "类型"]]
              .map(([value, label]) => `<button type="button" data-flag-dim-value="${value}" aria-checked="${flagDim === value}">${label}</button>`)
              .join("")}
          </div>
        </div>
        <div class="flag-list-scroll">
          <div data-flag-list></div>
          <div class="set-hint flag-search-empty" data-flags-empty hidden>没有匹配的插件</div>
          <div class="flag-list-tool" data-flag-tool-slot></div>
        </div>
      </aside>
      <section class="flag-detail-pane" data-flag-detail-panel data-flag-detail-root aria-live="polite"></section>
    </div>`,
  );
  // 维度切换：记住所选，左列重排，右栏跟随当前选中项。
  // 单入单出（2026-12-14）：胶囊当场滑到位；左清单 + 右详情淡出 → 重画 → 淡入。
  const dimSeg = card.querySelector("[data-flag-dim]");
  for (const button of dimSeg?.querySelectorAll("button") || []) {
    button.addEventListener("click", () => {
      const next = button.dataset.flagDimValue || "";
      if (!FLAG_DIM_VALUES.includes(next) || next === flagDim) return;
      flagDim = next;
      saveFlagDim();
      syncFlagDimButtons(card);
      swapFade({
        content: [card.querySelector(".flag-list-scroll"), card.querySelector("[data-flag-detail-panel]")],
        swap: () => {
          paintFlagList(card, { resetScroll: true });
          paintFlagDetail(card);
        },
      });
    });
  }
  if (dimSeg) mountSegmented(dimSeg);
  // 左列事件委托：组头收起 / 行选中；开关与档位自己处理，不连带选中。
  const scroll = card.querySelector(".flag-list-scroll");
  scroll?.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const head = target.closest("[data-flag-group-toggle]");
    if (head) {
      // 就地切 class 做高度过渡：不重画左列，组体一直是同一批节点（同 partner-profile）。
      const dim = head.dataset.flagGroupDim || "";
      const key = head.dataset.flagGroupToggle || "";
      const body = head.parentElement?.querySelector(".flag-list-body");
      const next = !(body?.classList.contains("is-collapsed") ?? false);
      setFlagCollapsed(dim, key, next);
      body?.classList.toggle("is-collapsed", next);
      head.setAttribute("aria-expanded", String(!next));
      return;
    }
    if (target.closest("[data-flag-switch], [data-flag-select], [data-flag-settings]")) return;
    const row = target.closest("[data-flag-row]");
    // 点已选中的行不算切换（不做过渡）。
    if (row && row.dataset.flagRow !== selectedFlagKey) selectFlag(card, row.dataset.flagRow || "");
  });
  scroll?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest("[data-flag-switch], [data-flag-select], [data-flag-settings]")) return;
    const row = target.closest("[data-flag-row]");
    if (!row) return;
    event.preventDefault();
    if (row.dataset.flagRow !== selectedFlagKey) selectFlag(card, row.dataset.flagRow || "");
  });
  // 搜索：输入即筛选；flags 重画后按模块里的查询串恢复（不持久化、不动加载 / 保存）。
  const flagsSearch = card.querySelector("#flags-search");
  flagsSearch?.addEventListener("input", () => {
    flagQuery = flagsSearch.value;
    paintFlagList(card, { resetScroll: true });
  });
  // 卡内设置（2026-11-25）：事件委托挂在右栏容器上，只挂一次；展开 / 收起都在 plugin-settings.js。
  const detailPane = card.querySelector("[data-flag-detail-panel]");
  if (detailPane) wirePluginSettings(detailPane);
  syncFlagDimButtons(card);
  paintFlagList(card, { resetScroll: true });
  paintFlagDetail(card);
  // 工具异常处理（2026-11-24）：独立模块自己找位置，插进左列底部专用槽位；
  // 端点 404（总开关关）时画未启用占位卡。该组异步插入，插好后再跑一次过滤。
  void renderToolPolicySection(card).then(() => {
    if (card.isConnected) applyFlagFilter(card);
  });
}

async function toggleFlag(key, value, sw, seg) {
  const setBusy = (busy) => {
    if (sw) sw.disabled = busy;
    if (seg) for (const button of seg.querySelectorAll("button")) button.disabled = busy;
  };
  setBusy(true);
  try {
    const response = await request(`/api/v1/agent/flags/${encodeURIComponent(key)}`, {
      method: "PUT",
      body: JSON.stringify({ value: String(value) }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data.message || `没存成：HTTP ${response.status}`);
      return;
    }
    // 同一个键可能有卡面 + 弹层两份控件：统一由 applyFlagControlValue 同步。
    // 带关档的多档插件拨杆看的是「是否开」，不能只看 value === "true"（observe 也是开）。
    applyFlagControlValue(key, String(value));
    // 对话框的逐字浮现开关下一轮要立刻看到变化，不能等刷新：同步内存投影 + 缓存行。
    if (key === "CHAT_STREAM_REVEAL") state.chatRevealFlag = String(value) !== "false";
    // 工具块分页（2026-11-24）：关 = 回到展开全部、无「+N」的旧形态；排版时读模块变量，
    // 下一次交互 / 下一帧生效（已铺开的组不强行重排）。
    if (key === "TOOL_CHIP_PAGING") {
      state.toolChipPagingFlag = String(value) !== "false";
      setChipPagingEnabled(state.toolChipPagingFlag);
    }
    // 工具与命令（2026-11-24 M4 体验项）：总开关一动，工具组即时出现 / 消失。
    // 只重画这一组，不整页重画 flags——卡片墙的滚动位置与其它开关的显隐都不动。
    // 画完 / 摘完再跑一次搜索过滤，让新出现的组也按当前查询词显示。
    if (key === "TOOL_TIMEOUT_POLICY") {
      void refreshToolPolicySection({ enabled: !isOffValue(value) }).then(() => {
        const flagsCard = document.getElementById("flags-card");
        if (flagsCard) applyFlagFilter(flagsCard);
      });
      // 浮层里拨的：内嵌面板原地换成工具列表 / 「先打开开关」提示（同一个弹层入口）。
      const inlinePolicy = document.querySelector("[data-tool-policy-inline]");
      if (inlinePolicy instanceof HTMLElement) void renderInlinePolicyPanel(inlinePolicy);
    }
    // 自动归档拨杆同步进快照：下次进「会话」子页直接按它描，不再走一遍回填动画。
    if (key === "ARCHIVE_AUTO_ENABLED") archiveAutoSnapshot.enabled = String(value) === "true";
    if (state.flagsCache instanceof Map) {
      const row = state.flagsCache.get(key);
      state.flagsCache.set(key, {
        ...(row || { key }),
        value: String(value),
        effectiveValue: String(value),
        hot: data.hot !== false,
      });
      // 父开关一动，所有 requires 里带它的子卡都要改显示 / 锁态；整页回读一次最省心。
      const hasChildren = [...state.flagsCache.values()].some(
        (item) => Array.isArray(item.requires) && item.requires.includes(key),
      );
      if (hasChildren && document.getElementById("flags-card")) void loadFlagsSettings();
    }
    // 界面显隐注册表（2026-11-25）：新值已同步进 state.flagsCache，按它把声明式显隐重铺一遍——
    // 被关掉的那个入口当场收起来，不用等重进页面；缓存在这里可能还不存在（没进过插件页），
    // 那种情况 flagOn 全按开，相当于什么都不动。
    applySurfaces();
    // 「已改」是本次进页后才有的状态：缓存行更新完就地重画徽标，不用刷新整页。
    paintFlagTags(key);
    toast(data.hot ? "已保存，即时生效" : "已保存，重启服务后生效");
    // 数字型「留空回到默认」：本地缓存里只知道存的是空串，真值（默认值还是 env 里的值、还算不算面板覆盖）
    // 只有服务端知道，所以回读一次整页，别拿猜的值描卡。
    if (String(value) === "" && isNumberFlag(flagByKey(key))) void loadFlagsSettings();
  } catch (error) {
    if (error.message !== "forbidden") toast(`没存成：${error.message}`);
  } finally {
    setBusy(false);
    // 失败 / 关档 / 锁态都靠这次回填收口：先把忙态放开，再按当前真值重设禁用与高亮。
    const row = state.flagsCache instanceof Map ? state.flagsCache.get(key) : null;
    if (row) applyFlagControlValue(key, String(row.effectiveValue ?? row.value ?? ""));
  }
}

/* ── 父项连带关（B1a disable-plan / disable）──────────
 * 只有「这次是关」「有子项挂在这个键上」「级联层在」三件事同时成立才先看影响面；
 * 开、无子项、非关一律原样走 toggleFlag（这一层不碰 PUT 本身）。 */
async function changeFlag(key, value, sw, seg) {
  const flag = flagByKey(key);
  const turningOff = flagIsOff(flag, value);
  const hasChildren =
    state.flagsCache instanceof Map &&
    [...state.flagsCache.values()].some((item) => Array.isArray(item.requires) && item.requires.includes(key));
  if (!turningOff || !hasChildren) {
    void toggleFlag(key, value, sw, seg);
    return;
  }
  if ((await ensureCascadeAvailable()) === false) {
    void toggleFlag(key, value, sw, seg);
    return;
  }
  let plan = null;
  try {
    const response = await request(`/api/v1/agent/flags/${encodeURIComponent(key)}/disable-plan`, { cache: "no-store" });
    if (response.status === 404) {
      void toggleFlag(key, value, sw, seg);
      return;
    }
    if (!response.ok) {
      toast(`读不到影响面：HTTP ${response.status}`);
      return;
    }
    plan = await response.json().catch(() => null);
  } catch (error) {
    // 计划读不到就不动它：宁可没关，也不要静默连带关掉一串。
    if (error.message !== "forbidden") toast(`读不到影响面：${error.message}`);
    return;
  }
  if (!plan || typeof plan !== "object") {
    void toggleFlag(key, value, sw, seg);
    return;
  }
  if (plan.disableable === false) {
    toast("这一档没有『关』");
    return;
  }
  const affected = Array.isArray(plan.affected) ? plan.affected : [];
  if (!affected.length) {
    void toggleFlag(key, value, sw, seg);
    return;
  }
  const label = plan.label || flag?.label || key;
  const count = affected.length + 1;
  openModal(`关闭「${label}」`, (body) => {
    body.innerHTML = `
      <div class="flag-detail">
        <p class="modal-desc">这些会显示为关，存储值保留。</p>
        <div class="flag-detail-meta">${affected.map((item) => `<div class="flag-detail-row"><span class="flag-detail-label">${esc(item.label)}</span></div>`).join("")}</div>
      </div>
      <div class="modal-actions">
        <button class="ghost" type="button" data-plan-cancel>取消</button>
        <button class="modal-primary" type="button" data-plan-confirm>关闭 ${count} 项</button>
      </div>`;
    body.querySelector("[data-plan-cancel]")?.addEventListener("click", closeModal);
    const confirmBtn = body.querySelector("[data-plan-confirm]");
    confirmBtn?.addEventListener("click", async () => {
      confirmBtn.disabled = true;
      try {
        const response = await request(`/api/v1/agent/flags/${encodeURIComponent(key)}/disable`, {
          method: "POST",
          body: JSON.stringify({ confirm: true }),
        });
        const data = await response.json().catch(() => ({}));
        if (response.status === 500 || data.error === "partial") {
          closeModal();
          await loadFlagsSettings();
          applySurfaces();
          toast(`写入中断，已保存 ${Array.isArray(data.changed) ? data.changed.length : 0} 项`);
          return;
        }
        if (!response.ok) {
          toast(data.message || `没关成：HTTP ${response.status}`);
          return;
        }
        closeModal();
        await loadFlagsSettings();
        applySurfaces();
        toast(data.alreadyOff ? "这一项已经是关的" : `已关闭 ${count} 项`);
      } catch (error) {
        if (error.message !== "forbidden") toast(`没关成：${error.message}`);
      } finally {
        confirmBtn.disabled = false;
      }
    });
  });
}

/* ── 自动归档设置区（2026-11-13 对齐 ZCode §3）──────────
   设置→会话 独立区块：开关 ARCHIVE_AUTO_ENABLED + 天数 ARCHIVE_AUTO_DAYS（1-365）。
   读 GET /agent/flags 回填，改动 PUT /agent/flags/:key。两个键还没进服务端白名单
   （批A 未落地）时按缺省展示，保存会被 404 拒——toast 里看得到原因，不算静默失败。 */

const AUTO_ARCHIVE_DEFAULTS = { ARCHIVE_AUTO_ENABLED: "true", ARCHIVE_AUTO_DAYS: "30" };

/** 本页面进程内最后一次从服务端回读到的档位：进页先按它描，别等请求回来再翻一次。
 *  设置页每次进子页都重建 DOM，所以 `switchMarkup(false)` 那一版默认态只是占位；
 *  没有这份快照的话，从别的子页切回来时开关会"关 → 滑到开"走一遍过渡，看着像自己又开了一次。
 *  服务端仍是唯一真值：回读到不同的值就地纠正，纠正本身不带过渡（见 setSwitchChecked）。 */
const archiveAutoSnapshot = { enabled: null, days: null };

/** 把开关与天数画成同一份值（程序化回填：一律不滑）。 */
function paintArchiveAuto(switchEl, daysInput, enabled, daysRaw) {
  let days = Math.round(Number(daysRaw));
  if (!Number.isFinite(days) || days <= 0) days = 30;
  days = Math.min(365, Math.max(1, days));
  setSwitchChecked(switchEl, enabled === true || enabled === "true");
  daysInput.value = String(days);
  daysInput.defaultValue = String(days);
  syncArchiveAutoTip(days);
  archiveAutoSnapshot.enabled = enabled === true || enabled === "true";
  archiveAutoSnapshot.days = days;
}

/** 标签悬停文案（解释文字不常驻）：天数变化要跟着改 N。 */
function archiveAutoTip(days) {
  return `开启后，${days} 天没动静的普通对话与已结束的任务专线自动归档；总管、执事/群、置顶与运行中的不动。`;
}

/** 把天数文案挂到「自动归档」那一行的标签上（rowMarkup 生成的 data-tip 位）。 */
function syncArchiveAutoTip(days) {
  const label = document
    .querySelector("[data-archive-auto-switch]")
    ?.closest(".row")
    ?.querySelector(".row-label");
  label?.setAttribute("data-tip", archiveAutoTip(days));
}

async function loadAutoArchiveSettings() {
  const switchEl = document.querySelector("[data-archive-auto-switch]");
  const daysInput = document.getElementById("archive-auto-days");
  const hint = document.getElementById("archive-auto-hint");
  const hintWrap = document.getElementById("archive-auto-hint-wrap");
  if (!(switchEl instanceof HTMLElement) || !(daysInput instanceof HTMLInputElement)) return;
  const hadSnapshot = archiveAutoSnapshot.enabled !== null;
  const fallbackText = hadSnapshot ? "先按上次读到的值展示" : "先按默认展示";
  // 同一页面进程里再次进这一页：先按上次回读到的值描好，请求回来只做纠正。
  // 这一步必须早于 await——晚一步就是让"关"那版占位态先上屏、再滑成"开"。
  if (hadSnapshot) {
    paintArchiveAuto(switchEl, daysInput, archiveAutoSnapshot.enabled, archiveAutoSnapshot.days);
  }
  const values = { ...AUTO_ARCHIVE_DEFAULTS };
  const rows = new Map();
  let known = false;
  try {
    const response = await request("/api/v1/agent/flags", { cache: "no-store" });
    if (response.ok) {
      const data = await response.json().catch(() => ({}));
      known = true;
      for (const flag of Array.isArray(data.flags) ? data.flags : []) {
        if (flag?.key === "ARCHIVE_AUTO_ENABLED" || flag?.key === "ARCHIVE_AUTO_DAYS") {
          values[flag.key] = String(flag.value || AUTO_ARCHIVE_DEFAULTS[flag.key]);
          rows.set(flag.key, flag);
        }
      }
    } else if (hint) {
      hint.textContent = `读不到开关（HTTP ${response.status}），${fallbackText}。`;
    }
  } catch (error) {
    if (error.message === "forbidden") return;
    if (hint) hint.textContent = `读不到开关，${fallbackText}：${error.message}`;
  }
  // 提示行只装状态/错误：没话可说就整块（含分隔线）不占位
  if (hintWrap) hintWrap.hidden = !hint?.textContent;
  if (known) {
    paintArchiveAuto(switchEl, daysInput, values.ARCHIVE_AUTO_ENABLED === "true", values.ARCHIVE_AUTO_DAYS);
    const daysRow = rows.get("ARCHIVE_AUTO_DAYS");
    const locked = Boolean(daysRow?.lockedBy);
    daysInput.disabled = locked;
    daysInput.setAttribute("aria-disabled", String(locked));
    // 这页的全局 tooltip 会剥掉原生 title，说明挂 data-tip（悬停可见）。
    if (locked) {
      daysInput.setAttribute(
        "data-tip",
        `「${daysRow.lockedByLabel || daysRow.lockedBy}」关闭时，保留天数不生效；重新打开后按原值恢复。`,
      );
    } else {
      daysInput.removeAttribute("data-tip");
    }
  } else if (!hadSnapshot) {
    // 从来没读到过：按缺省展示，别让两个控件空着（2026-11-15 起自动归档缺省开）
    paintArchiveAuto(switchEl, daysInput, AUTO_ARCHIVE_DEFAULTS.ARCHIVE_AUTO_ENABLED === "true", AUTO_ARCHIVE_DEFAULTS.ARCHIVE_AUTO_DAYS);
  }
  // 读过就不回退：读失败时把已知的"开"改回"关"，比停在旧值更糟
}

async function saveAutoArchiveDays(input) {
  const previous = input.defaultValue || "30";
  let days = Math.round(Number(input.value));
  if (!Number.isFinite(days) || days <= 0) days = Number(previous) || 30;
  days = Math.min(365, Math.max(1, days));
  input.value = String(days);
  syncArchiveAutoTip(days);
  try {
    const response = await request("/api/v1/agent/flags/ARCHIVE_AUTO_DAYS", {
      method: "PUT",
      body: JSON.stringify({ value: String(days) }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data.message || `没存成：HTTP ${response.status}`);
      input.value = previous;
      syncArchiveAutoTip(Number(previous) || 30);
      return;
    }
    input.defaultValue = String(days);
    archiveAutoSnapshot.days = days;
    toast(data.hot === false ? "已保存，重启服务后生效" : "已保存，即时生效");
  } catch (error) {
    if (error.message !== "forbidden") toast(`没存成：${error.message}`);
    input.value = previous;
    syncArchiveAutoTip(Number(previous) || 30);
  }
}

export { AUTO_ARCHIVE_DEFAULTS, archiveAutoTip, loadAutoArchiveSettings, loadFlagsSettings, renderFlagRows, resetFlagBaseline, saveAutoArchiveDays, syncArchiveAutoTip, toggleFlag };
