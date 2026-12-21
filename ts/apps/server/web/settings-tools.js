/**
 * 设置 → 注入 → 工具（2026-12-02 左清单右详情）
 *
 * 一页管所有模型可见工具：常驻（每轮带完整定义）还是按需（初始不进请求，
 * 模型要用先 tool_search 搜出来）。全局池存 `.data/tool-pool.json` 的按需名单；
 * 按人视图存 `partners.disabled_tools` / `promoted_tools`。
 *
 * 版式照插件页（2026-11-28 版E2）：左边维度切换 + 可收起分组 + 行内开关，
 * 右边点行就地看详情；不开弹层。维度：功能 / 池 / 频率 / 来源（频率依赖 TOOL_USAGE）。
 * 2026-12-02 二次收口：去掉搜索与批量保存，开关改动即时落盘；右栏不再内滚。
 *
 * **生效边界**：内核的 deferred 是工具注册期属性，全局池改动即时保存后仍必须重启服务
 * （重开 Harness）才换工具面；按人改动下一次请求生效（服务端既有口径）。
 *
 * 2026-11-26（用户口径）：按人也搬到这一页——顶部人员选择器，选「全局池」改池，
 * 选某个人给他三态（常驻 / 按需 / 关）；人设页不再管工具。
 */

import { swapFade, swapRegionFade } from "./content-swap.js";
import { el } from "./dom.js";
import { chevSvg } from "./icons.js";
import { attr, esc } from "./markdown.js";
import { request } from "./net.js";
import { fillPersonSelect, personSelectMarkup, wirePersonSelect } from "./person-select.js";
import { mountSegmented, sectionMarkup, switchMarkup, syncSegmented } from "./settings-atoms.js";
// 异常处理只做只读回显 + 打开插件页同一个弹层，不在这页做第二套保存逻辑。
import { loadToolPolicy, openToolPolicyModal, toolPolicyConfigurable, toolPolicyLine } from "./settings-tool-policy.js";
// 界面显隐注册表：频率维度依赖用量账，开关关着时整维不出现。
import { flagOn, loadSurfaceFlags } from "./surfaces.js";

const TOOL_POOL_PATH = "/api/v1/agent/tool-pool";

/** 唯一不能进按需池的工具：它是加载按需工具的唯一入口，服务端也会 400。 */
const LOCKED_TOOL = "tool_search";
const MCP_PREFIX = "mcp__";

const DIM_KEY = "lifediary.toolDim";
const COLLAPSE_KEY = "lifediary.toolCollapsed";
const DIM_VALUES = ["func", "pool", "freq", "source"];
/** 频率分档：账上真实调用 ≥10 次算常用，1–9 次算偶尔。 */
const FREQ_COMMON = 10;

const GROUP_DESC = {
	文件与命令: "读写文件、执行命令、在目录里找东西。",
	记忆: "记事、查记忆、会话考古。",
	派活与任务: "把活分出去、项目与例行规则、中途播报。",
	会话与任务: "会话 / 任务 / 提醒 / 后台任务的管理面。",
	资料与技能: "搜索、技能手册与技能建议。",
	执事与人设: "执事、群组、人设与偏好。",
	上下文与用量: "上下文开销、压缩与用量统计。",
	"外部 MCP": "本地 MCP 服务器注册进来的工具。",
	其他: "还没归组的工具。",
};

const POOL_TIP =
	"常驻 = 每轮请求都带完整定义，占固定前缀；按需 = 初始不带，模型要用先 tool_search 搜出来。" +
	"左边可以按功能 / 池 / 频率 / 来源分组，点一行看详情。" +
	"左上选「全局池」改所有人生效的候选名单，选某个人给他三态（常驻 / 按需 / 关），只影响他。" +
	"改动即时保存；全局按需名单是注册期属性，重启服务后生效，按人下一轮起生效。" +
	"不在全局池里的工具只能常驻或关。工具的名字、描述和参数是代码资产，这里不能改文案。";

/** 页面骨架：标题悬停讲口径 + 生效提示 + 左清单右详情；标题右侧只剩人员选择器。 */
function toolPoolMarkup() {
	return sectionMarkup(
		`<span data-tip="${attr(POOL_TIP)}">工具池</span>`,
		`<p class="set-hint" id="tool-pool-pending" hidden></p>
     <div class="tool-pool-host" id="tool-pool-card"><div class="use-loading">读取中…</div></div>`,
		"",
		`<span class="tool-pool-actions">
       ${personSelectMarkup("tool-pool-person", { allLabel: "全局池", ariaLabel: "按人查看工具" })}
     </span>`,
	);
}

/**
 * 页内状态。`configured` = 当前想用的按需名单；全局开关一改就落盘。
 * 服务端返回的 payload 只在页面加载时落进 state，画板只读 state。
 * `selected` = 右栏正在看哪一项；`dim` / `collapsed` 是左列的分组偏好（前者落 localStorage）。
 */
const state = {
	configured: new Set(),
	groups: [],
	usage: new Map(),
	tools: [],
	dim: readStoredDim(),
	collapsed: readCollapsed(),
	selected: "",
	/** 按人视图：空 id = 全局池；否则是 chief / 执事 id。 */
	person: {
		id: "",
		name: "",
		tools: [],
		disabled: new Set(),
		promoted: new Set(),
		loaded: false,
	},
};

/* ── 本地偏好：维度与组收起 ─────────────────────────────── */

function readStoredDim() {
	try {
		const stored = localStorage.getItem(DIM_KEY);
		return DIM_VALUES.includes(stored) ? stored : "func";
	} catch {
		return "func";
	}
}

function writeStored(key, value) {
	try {
		localStorage.setItem(key, value);
	} catch {
		/* 隐私模式 / 存储满：本次页面内照常工作，只是不记住。 */
	}
}

function readCollapsed() {
	try {
		const parsed = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || "{}");
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out = {};
		for (const [dim, groups] of Object.entries(parsed)) {
			if (groups && typeof groups === "object" && !Array.isArray(groups)) out[dim] = { ...groups };
		}
		return out;
	} catch {
		return {};
	}
}

function groupCollapsed(dim, key) {
	return state.collapsed[dim]?.[key] === true;
}

function setGroupCollapsed(dim, key, collapsed) {
	if (!key) return;
	state.collapsed[dim] = { ...(state.collapsed[dim] || {}), [key]: collapsed === true };
	writeStored(COLLAPSE_KEY, JSON.stringify(state.collapsed));
}

/** 频率维度依赖用量账；TOOL_USAGE 关着时不出现，存过的 freq 退回功能。 */
function currentDim() {
	if (state.dim === "freq" && !flagOn("TOOL_USAGE")) return "func";
	return DIM_VALUES.includes(state.dim) ? state.dim : "func";
}

function dimDefs() {
	const dims = [
		["func", "功能"],
		["pool", "池"],
	];
	if (flagOn("TOOL_USAGE")) dims.push(["freq", "频率"]);
	dims.push(["source", "来源"]);
	return dims;
}

/* ── 数据 ─────────────────────────────────────────────── */

/** 服务端已确认的按需名单：保存失败时回滚到这里，不拿本地乐观值当基线。 */
let lastSavedDeferred = [];

/** 把服务端 payload 落进 state（不动 DOM）。 */
function applyPayload(payload) {
	state.tools = Array.isArray(payload?.tools) ? payload.tools : [];
	state.groups = Array.isArray(payload?.groups) ? payload.groups : [];
	const deferred = Array.isArray(payload?.deferred) ? payload.deferred : [];
	state.configured = new Set(deferred);
	lastSavedDeferred = [...deferred];
}

function usageText(name) {
	const usage = state.usage.get(name);
	if (!usage) return "没用过";
	const count = Number(usage.count) || 0;
	const loads = Number(usage.loads) || 0;
	if (!count && !loads) return "没用过";
	return [count ? `用过 ${count} 次` : "", loads ? `搜出 ${loads} 次` : ""]
		.filter(Boolean)
		.join(" · ");
}

function freqOf(name) {
	const count = Number(state.usage.get(name)?.count) || 0;
	if (count >= FREQ_COMMON) return "common";
	if (count > 0) return "sometimes";
	return "never";
}

/* ── 行模型：全局池与按人视图共用一套读取 ───────────────── */

function personRowOf(name) {
	return state.person.tools.find((tool) => tool.name === name) || null;
}

function personStatusOf(name) {
	const row = personRowOf(name);
	const disabled = state.person.disabled.has(name);
	const deferred = row?.deferred === true;
	const promoted = state.person.promoted.has(name);
	return {
		disabled,
		deferred,
		promoted,
		resident: !disabled && (!deferred || promoted),
		demand: !disabled && deferred && !promoted,
	};
}

function globalRow(tool) {
	const demand = state.configured.has(tool.name);
	return {
		name: String(tool.name || ""),
		group: String(tool.group || "其他"),
		summary: String(tool.summary || "（没有摘要）"),
		description: String(tool.description || tool.summary || ""),
		parameters: tool.parameters ?? {},
		tokens: Number(tool.tokens) || 0,
		status: demand ? "demand" : "resident",
		deferred: demand,
		locked: tool.name === LOCKED_TOOL,
	};
}

function personRow(tool) {
	const name = String(tool.name || "");
	const status = personStatusOf(name);
	const catalog = state.tools.find((item) => item.name === name) || {};
	return {
		name,
		group: String(tool.group || catalog.group || "其他"),
		summary: String(catalog.summary || tool.summary || "（没有摘要）"),
		description: String(catalog.description || ""),
		parameters: catalog.parameters ?? {},
		tokens: Number(catalog.tokens) || 0,
		status: status.disabled ? "off" : status.demand ? "demand" : "resident",
		deferred: tool.deferred === true,
		locked: name === LOCKED_TOOL,
	};
}

function currentRows() {
	return state.person.id ? state.person.tools.map(personRow) : state.tools.map(globalRow);
}

function ensureSelection(rows) {
	if (!rows.length) {
		state.selected = "";
		return;
	}
	if (!rows.some((row) => row.name === state.selected)) state.selected = rows[0].name;
}

/* ── 分组 ─────────────────────────────────────────────── */

function toolGroupsModel() {
	const rows = currentRows();
	const dim = currentDim();
	const groups = [];
	if (dim === "pool") {
		const defs = [
			{ key: "resident", title: "常驻池", desc: "每轮请求都带完整定义" },
			{ key: "demand", title: "按需池", desc: "初始不带，模型要用先 tool_search 搜出来" },
		];
		if (state.person.id) defs.push({ key: "off", title: "已关闭", desc: "这个人和 tool_search 都用不了" });
		for (const def of defs) {
			const items = rows.filter((row) => row.status === def.key);
			if (items.length) groups.push({ ...def, items, dim });
		}
		return groups;
	}
	if (dim === "freq") {
		const defs = [
			{ key: "common", title: "常用", desc: `真实调用 ≥${FREQ_COMMON} 次`, match: "common" },
			{ key: "sometimes", title: "偶尔", desc: `真实调用 1–${FREQ_COMMON - 1} 次`, match: "sometimes" },
			{ key: "never", title: "没用过", desc: "账上还没有调用记录", match: "never" },
		];
		for (const def of defs) {
			const items = rows
				.filter((row) => freqOf(row.name) === def.match)
				.sort((a, b) => (Number(state.usage.get(b.name)?.count) || 0) - (Number(state.usage.get(a.name)?.count) || 0));
			if (items.length) groups.push({ key: def.key, title: def.title, desc: def.desc, items, dim });
		}
		return groups;
	}
	if (dim === "source") {
		const defs = [
			{ key: "builtin", title: "内置", desc: "随服务端注册的工具" },
			{ key: "mcp", title: "外部 MCP", desc: "本地 MCP 服务器注册的工具" },
		];
		for (const def of defs) {
			const items = rows.filter((row) => (row.name.startsWith(MCP_PREFIX) ? "mcp" : "builtin") === def.key);
			if (items.length) groups.push({ ...def, items, dim });
		}
		return groups;
	}
	const order = state.groups.length ? state.groups : ["其他"];
	const known = new Set(order);
	for (const title of order) {
		const items = rows.filter((row) => row.group === title);
		if (items.length) groups.push({ key: title, title, desc: GROUP_DESC[title] || "", items, dim: "func" });
	}
	const rest = rows.filter((row) => !known.has(row.group));
	if (rest.length) groups.push({ key: "other", title: "其他", desc: GROUP_DESC.其他 || "", items: rest, dim: "func" });
	return groups;
}

function groupMarkup(group) {
	const collapsed = groupCollapsed(group.dim, group.key);
	return `<section class="tool-list-group flag-list-group" data-tool-group="${attr(group.key)}" data-tool-group-dim="${attr(group.dim)}">
    <button class="flag-list-head" type="button" data-tool-group-toggle="${attr(group.key)}" data-tool-group-dim="${attr(group.dim)}" aria-expanded="${!collapsed}"${group.desc ? ` data-tip="${attr(group.desc)}"` : ""}>
      ${chevSvg("chev flag-list-chev")}
      <span class="flag-list-title">${esc(group.title)}</span>
      <span class="tool-group-count">${group.items.length}</span>
    </button>
    <div class="flag-list-body${collapsed ? " is-collapsed" : ""}">
      <div class="flag-list-inner">${group.items.map(rowMarkup).join("")}</div>
    </div>
  </section>`;
}

/* ── 行：名字 + 行尾开关 / 三态 ─────────────────────────── */

function globalSwitchMarkup(row) {
	if (row.locked) {
		return `<span class="flag-list-pill is-always" title="tool_search 是加载按需工具的唯一入口，不能进按需池">入口</span>`;
	}
	return switchMarkup(row.status === "resident", {
		label: `${row.name} 常驻`,
		attrs: `data-tool-switch="${attr(row.name)}" title="开 = 常驻（每轮带定义）；关 = 按需（先 tool_search）"`,
	});
}

function personTriMarkup(row) {
	if (row.locked) {
		return `<span class="flag-list-pill is-always" title="tool_search 是加载按需工具的唯一入口，不能关">入口</span>`;
	}
	const status = row.status;
	return `<div class="tool-pool-tri" role="radiogroup" aria-label="${attr(row.name)} 怎么用">
    <button type="button" data-tool-person-set="resident" aria-checked="${status === "resident"}" title="每轮都带完整定义">常驻</button>
    <button type="button" data-tool-person-set="demand" aria-checked="${status === "demand"}" ${
			row.deferred ? `title="初始不带，模型要用先 tool_search"` : `disabled title="不在全局按需池：只能常驻或关"`
		}>按需</button>
    <button type="button" data-tool-person-set="off" aria-checked="${status === "off"}" title="关掉：这个人和 tool_search 都用不了">关</button>
  </div>`;
}

function rowMarkup(row) {
	const selected = row.name === state.selected;
	const tail = state.person.id ? personTriMarkup(row) : globalSwitchMarkup(row);
	return `<div class="flag-list-row tool-list-row${selected ? " is-selected" : ""}" data-tool-row="${attr(row.name)}" role="button" tabindex="0" aria-pressed="${selected}" title="${attr(row.summary)}">
    <span class="flag-list-name tool-list-name">${esc(row.name)}</span>
    ${tail}
  </div>`;
}

/* ── 右栏详情 ─────────────────────────────────────────── */

const STATUS_TEXT = { resident: "常驻", demand: "按需", off: "关" };

/** 右栏折叠区状态：control（常驻/用法说明）、policy（异常处理）、desc（说明原文）、params（参数）。默认收起；切工具沿用当前状态。 */
const expandedFolds = new Set();
const FOLD_CONTROL = "control";
const FOLD_POLICY = "policy";
const FOLD_DESC = "desc";
const FOLD_PARAMS = "params";

function foldOpen(kind) {
	return expandedFolds.has(kind);
}

function foldBodyMarkup(kind, content) {
	return `<div class="tool-fold-body${foldOpen(kind) ? "" : " is-collapsed"}">
      <div class="tool-fold-inner">${content}</div>
    </div>`;
}

function foldMarkup(kind, title, content) {
	return `<div class="tool-fold" data-tool-fold="${kind}">
      <button class="tool-fold-head" type="button" data-tool-fold-toggle="${kind}" aria-expanded="${foldOpen(kind)}">
        <span class="tool-fold-title">${esc(title)}</span>
        ${chevSvg("chev tool-fold-chev")}
      </button>
      ${foldBodyMarkup(kind, content)}
    </div>`;
}

function toggleFold(head) {
	const kind = head.getAttribute("data-tool-fold-toggle") || "";
	if (!kind) return;
	const next = !foldOpen(kind);
	if (next) expandedFolds.add(kind);
	else expandedFolds.delete(kind);
	head.setAttribute("aria-expanded", String(next));
	head.closest("[data-tool-fold]")?.querySelector(".tool-fold-body")?.classList.toggle("is-collapsed", !next);
}

/** 常驻 / 用法控制行：标题 + 右侧控件 + chevron 同处一行；说明收进折叠区。 */
function controlFoldMarkup(row) {
	let label = "常驻";
	let control = "";
	let note = "";
	if (row.locked) {
		label = "用法";
		control = '<span class="flag-list-pill is-always">加载入口</span>';
		note = "tool_search 是加载按需工具的唯一入口：它自己始终常驻，也不能被关掉或放进按需池。";
	} else if (state.person.id) {
		const demandNote = row.deferred ? "" : "这项不在全局按需池，所以只能常驻或关；要按需，先去「全局池」把它移进候选。";
		label = "用法";
		control = personTriMarkup(row);
		note = `常驻 = 每轮带完整定义；按需 = 先 tool_search；关 = 这个人和 tool_search 都用不了。改动即时保存，下一轮起生效。${demandNote ? ` ${demandNote}` : ""}`;
	} else {
		control = switchMarkup(row.status === "resident", {
			label: `${row.name} 常驻`,
			attrs: `data-tool-switch="${attr(row.name)}"`,
		});
		note = "开 = 每轮请求都带完整定义；关 = 放进按需池，模型要用先 tool_search 搜出来。改动即时保存；全局按需名单是注册期属性，重启服务后生效。";
	}
	return `<div class="tool-fold" data-tool-fold="${FOLD_CONTROL}">
      <div class="tool-fold-head is-control" role="button" tabindex="0" data-tool-fold-toggle="${FOLD_CONTROL}" aria-expanded="${foldOpen(FOLD_CONTROL)}">
        <span class="tool-fold-title">${esc(label)}</span>
        <span class="tool-fold-control">${control}</span>
        ${chevSvg("chev tool-fold-chev")}
      </div>
      ${foldBodyMarkup(FOLD_CONTROL, `<p class="tool-detail-note">${esc(note)}</p>`)}
    </div>`;
}

/** 异常处理折叠卡：正文是策略摘要 + 原「调整/说明」弹层入口；无策略行时不渲染。 */
function policyFoldMarkup(row, policyLine) {
	if (!policyLine) return "";
	return foldMarkup(
		FOLD_POLICY,
		"异常处理",
		`<div class="tool-detail-policy-body">
        <span class="tool-detail-policy-text">${esc(policyLine)}</span>
        <button class="ghost is-mini" type="button" data-tool-policy-open="${attr(row.name)}">${toolPolicyConfigurable(row.name) ? "调整" : "说明"}</button>
      </div>`,
	);
}

function detailMarkup(row) {
	if (!row) {
		return '<p class="set-hint flag-inline-empty">从左边选一个工具看详情。</p>';
	}
	const policyLine = toolPolicyLine(row.name);
	// 按人改动即时落库，下一轮换工具面；全局池是注册期名单，仍要重启服务。
	const note = state.person.id ? "下一轮起生效" : "重启服务后";
	const meta = [
		["当前", STATUS_TEXT[row.status] || row.status],
		["生效", note],
		["开销", `${row.tokens.toLocaleString("zh-CN")} token`],
	];
	if (flagOn("TOOL_USAGE")) meta.push(["用量", usageText(row.name)]);
	meta.push(["来源", row.name.startsWith(MCP_PREFIX) ? "外部 MCP" : "内置"]);
	const metaItems = meta
		.map(
			([label, value]) =>
				`<div class="flag-inline-item"><span class="flag-inline-label">${esc(label)}</span><span class="flag-inline-value">${esc(value)}</span></div>`,
		)
		.join("");
	const full = String(row.description || row.summary || "").replace(/\*\*|__|`/g, "");
	const params = JSON.stringify(row.parameters ?? {}, null, 2);
	// 标题旁只留 MCP 徽标；状态 / 开销只在 meta 框里出现一次。
	const tags = row.name.startsWith(MCP_PREFIX)
		? '<span class="flag-tags"><span class="flag-tag accent">外部 MCP</span></span>'
		: "";
	return `<div class="flag-detail-pane-inner tool-detail-inner" data-tool-detail-key="${attr(row.name)}">
    <div class="flag-inline-hero tool-detail-hero">
      <div class="flag-inline-crumb"><span class="flag-inline-dot" aria-hidden="true"></span>${esc(row.group)}</div>
      <div class="flag-inline-head">
        <h2 class="flag-inline-name tool-detail-name">${esc(row.name)}</h2>
        ${tags}
      </div>
    </div>
    <div class="flag-inline-meta tool-detail-meta">${metaItems}</div>
    <div class="tool-detail-folds">
      ${controlFoldMarkup(row)}
      ${policyFoldMarkup(row, policyLine)}
      ${foldMarkup(FOLD_DESC, "说明原文", `<div class="tool-detail-desc">${esc(full)}</div>`)}
      ${foldMarkup(FOLD_PARAMS, "参数", `<pre class="tool-detail-params">${esc(params)}</pre>`)}
    </div>
  </div>`;
}

/* ── 画板 ─────────────────────────────────────────────── */

function workbenchMarkup() {
	const seg = dimDefs()
		.map(
			([value, label]) =>
				`<button type="button" data-tool-dim-value="${value}" aria-checked="${currentDim() === value}">${label}</button>`,
		)
		.join("");
	return `<div class="flag-workbench tool-workbench">
    <aside class="flag-list-panel" aria-label="工具清单">
      <div class="flag-list-top">
        <div class="segmented slide flag-dim" role="radiogroup" aria-label="分组维度" data-tool-dim>${seg}</div>
      </div>
      <div class="flag-list-scroll" data-tool-scroll>
        <div data-tool-list></div>
        <div class="set-hint flag-search-empty" data-tool-empty hidden>没有可显示的工具</div>
      </div>
    </aside>
    <section class="flag-detail-pane" data-tool-detail-panel aria-live="polite"></section>
  </div>`;
}

function ensureWorkbench(card) {
	if (card.querySelector("[data-tool-list]")) return;
	card.innerHTML = workbenchMarkup();
	const dimSeg = card.querySelector("[data-tool-dim]");
	for (const button of dimSeg?.querySelectorAll("button") || []) {
		button.addEventListener("click", () => {
			const next = button.dataset.toolDimValue || "";
			if (!DIM_VALUES.includes(next) || next === currentDim()) return;
			state.dim = next;
			writeStored(DIM_KEY, next);
			// 单入单出（2026-12-14）：胶囊当场滑到位；左清单 + 右详情淡出 → 重画 → 淡入。
			syncDimButtons(card);
			swapFade({
				content: [card.querySelector("[data-tool-scroll]"), card.querySelector("[data-tool-detail-panel]")],
				swap: () => {
					paintToolList(card, { resetScroll: true });
					paintToolDetail(card);
				},
			});
		});
	}
	if (dimSeg) mountSegmented(dimSeg);
}

function syncDimButtons(card) {
	const seg = card.querySelector("[data-tool-dim]");
	if (!seg) return;
	for (const button of seg.querySelectorAll("button")) {
		button.setAttribute("aria-checked", String(button.dataset.toolDimValue === currentDim()));
	}
	syncSegmented(seg);
}

function paintToolList(card, { resetScroll = false } = {}) {
	const list = card.querySelector("[data-tool-list]");
	const scroll = card.querySelector("[data-tool-scroll]");
	const empty = card.querySelector("[data-tool-empty]");
	if (!list) return;
	const keepTop = scroll ? scroll.scrollTop : 0;
	const groups = toolGroupsModel();
	list.innerHTML = groups.map(groupMarkup).join("");
	if (empty) empty.hidden = groups.length > 0;
	if (scroll) scroll.scrollTop = resetScroll ? 0 : keepTop;
}

function paintToolDetail(card) {
	const pane = card.querySelector("[data-tool-detail-panel]");
	if (!pane) return;
	const row = currentRows().find((item) => item.name === state.selected) || null;
	pane.innerHTML = detailMarkup(row);
}

function renderAll(card) {
	const rows = currentRows();
	ensureSelection(rows);
	ensureWorkbench(card);
	syncDimButtons(card);
	paintToolList(card);
	paintToolDetail(card);
}

function selectTool(card, name, { scroll = false } = {}) {
	if (!name) return;
	// 右栏不是独立滚动（滚的是 .set-scroll）：新详情画好后，页面滚动位置能保持就保持。
	// 单入单出（2026-12-14）：默认只淡右详情；但新详情更矮、页面滚不动那么远时整页都会跟着挪，
	// 这时升到整页淡出（swapRegionFade）——位置变化一律发生在不可见时。
	const scroller = document.getElementById("settings-scroll");
	const pane = card.querySelector("[data-tool-detail-panel]");
	const before = scroller ? scroller.scrollTop : 0;
	for (const row of card.querySelectorAll("[data-tool-row]")) {
		const selected = row.dataset.toolRow === name;
		row.classList.toggle("is-selected", selected);
		row.setAttribute("aria-pressed", String(selected));
	}
	const paint = () => {
		state.selected = name;
		paintToolDetail(card);
		if (scroller) scroller.scrollTop = Math.min(before, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
	};
	if (!scroller || !pane || scroll) {
		paint();
		if (scroll) card.querySelector(`[data-tool-row="${name}"]`)?.scrollIntoView?.({ block: "center", behavior: "smooth" });
		return;
	}
	const outsideMoves = () => {
		if (before <= 0) return false;
		// 同一个任务里「先画新详情量一次页面能滚多远、再画回旧的」：中间不经过绘制，用户看不到。
		const previous = state.selected;
		state.selected = name;
		paintToolDetail(card);
		const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
		state.selected = previous;
		paintToolDetail(card);
		scroller.scrollTop = before;
		return max < before;
	};
	swapRegionFade({ region: pane, root: el.settingsInner, moves: outsideMoves, swap: paint });
}

/* ── 全局池：开关即时保存 ───────────────────────────────── */

let globalSaveRunning = false;
let globalSaveQueued = false;

function sameToolNames(names, list) {
	return names.size === list.length && list.every((name) => names.has(name));
}

async function flushGlobalPool(card) {
	// 连续拨开关时只让一个请求在路上；最后一个请求发完后再补一次，服务端最终落的是最新名单。
	if (globalSaveRunning) {
		globalSaveQueued = true;
		return;
	}
	globalSaveRunning = true;
	try {
		for (;;) {
			globalSaveQueued = false;
			const snapshot = [...state.configured];
			if (!state.person.id) setPending("保存中…");
			let data;
			try {
				const response = await request(TOOL_POOL_PATH, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ deferred: snapshot }),
				});
				data = await response.json().catch(() => ({}));
				if (!response.ok || data.ok !== true) throw new Error(data.message || String(response.status));
			} catch (error) {
				state.configured = new Set(lastSavedDeferred);
				if (!state.person.id) renderAll(card);
				if (error.message !== "forbidden") setPending(`没存成：${error.message}`);
				return;
			}
			lastSavedDeferred = Array.isArray(data.deferred) ? [...data.deferred] : snapshot;
			// 请求期间又拨了开关：保留本地最新值，接着发下一趟。
			if (globalSaveQueued || !sameToolNames(state.configured, snapshot)) continue;
			state.configured = new Set(lastSavedDeferred);
			if (!state.person.id) {
				// 服务端确认值与刚才发的一致时不必重画：别把刚拨完的键盘焦点冲掉。
				if (!sameToolNames(state.configured, snapshot)) renderAll(card);
				// applied 为 null（还没开过 Harness）时 restartPending 也是 false，别因此把话说成"下一轮"。
				setPending(GLOBAL_POOL_SAVED_NOTE);
			}
			return;
		}
	} finally {
		globalSaveRunning = false;
	}
}

function toggleGlobalRow(card, name) {
	if (!name || name === LOCKED_TOOL) return;
	if (state.configured.has(name)) state.configured.delete(name);
	else state.configured.add(name);
	// 切池后行会换组：重画后把焦点送回这一行的开关，键盘连续操作不会掉回页面顶部。
	renderAll(card);
	card.querySelector(`[data-tool-switch="${name}"]`)?.focus();
	void flushGlobalPool(card);
}

/* ── 按人视图：三态即时保存 ─────────────────────────────── */

function setPending(text) {
	const pending = document.getElementById("tool-pool-pending");
	if (!pending) return;
	pending.hidden = !text;
	pending.textContent = text || "";
}

const GLOBAL_POOL_SAVED_NOTE = "已保存。全局按需名单是注册期属性：重启服务后生效（当前运行仍是旧名单）。";

function pendingTextOf(payload) {
	if (payload?.restartPending !== true) return "";
	return GLOBAL_POOL_SAVED_NOTE;
}

let personSaveToken = 0;

async function savePersonTools(previous) {
	if (!state.person.id) return;
	const token = ++personSaveToken;
	const personId = state.person.id;
	const card = document.getElementById("tool-pool-card");
	if (card) renderAll(card);
	try {
		const response = await request(
			`/api/v1/partners/${encodeURIComponent(state.person.id)}/tools`,
			{
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					disabled: [...state.person.disabled].sort(),
					promoted: [...state.person.promoted].sort(),
				}),
			},
		);
		const data = await response.json().catch(() => ({}));
		if (!response.ok || data.ok !== true) throw new Error(data.message || String(response.status));
		// 切了人 / 又点了更晚的三态：旧响应不能盖到新视图上。
		if (token !== personSaveToken || state.person.id !== personId) return;
		state.person.tools = Array.isArray(data.tools) ? data.tools : state.person.tools;
		state.person.disabled = new Set(Array.isArray(data.disabled) ? data.disabled : []);
		state.person.promoted = new Set(Array.isArray(data.promoted) ? data.promoted : []);
		if (card) renderAll(card);
		setPending("");
	} catch (error) {
		if (token !== personSaveToken || state.person.id !== personId) return;
		state.person.disabled = previous.disabled;
		state.person.promoted = previous.promoted;
		if (card) renderAll(card);
		if (error.message !== "forbidden") setPending(`没存成：${error.message}`);
	}
}

function setPersonTool(card, name, mode) {
	if (!state.person.id) return;
	// 先把点之前的名单留住：请求失败要回到那一份，不能把刚点出来的乐观值当基线。
	const previous = {
		disabled: new Set(state.person.disabled),
		promoted: new Set(state.person.promoted),
	};
	const row = personRowOf(name);
	const deferred = row?.deferred === true;
	if (mode === "off") {
		state.person.disabled.add(name);
		state.person.promoted.delete(name);
	} else {
		state.person.disabled.delete(name);
		if (mode === "demand") {
			state.person.promoted.delete(name);
		} else if (mode === "resident" && deferred) {
			state.person.promoted.add(name);
		} else {
			state.person.promoted.delete(name);
		}
	}
	void savePersonTools(previous);
	card.querySelector(`[data-tool-row="${name}"] [data-tool-person-set="${mode}"]`)?.focus();
}

/* ── 数据加载 ─────────────────────────────────────────── */

/** 当前视图有没有能先画的内容：全局看池，按人看这个人是否真读过（换人时 loaded 已被清掉）。 */
function hasToolCache() {
	if (state.person.id) return state.person.loaded;
	return state.tools.length > 0;
}

/** 没缓存可退时的失败面板；重试按钮由 wireToolPool 的委托统一接收。 */
function loadFailureMarkup(error, scope) {
	return `<div class="use-empty"><div class="use-empty-title">读取失败</div><div class="use-empty-hint">${esc(error.message)}</div><button class="ghost use-retry" type="button" data-tool-retry="${attr(scope)}">重试</button></div>`;
}

async function fetchToolPool() {
	const response = await request(TOOL_POOL_PATH, { cache: "no-store" });
	const data = await response.json().catch(() => ({}));
	if (!response.ok || data.ok !== true) throw new Error(data.message || String(response.status));
	return data;
}

/** 用量是旁路：读不到就当没有，绝不挡页面。 */
async function fetchToolUsage() {
	// TOOL_USAGE 关着：端点会 404、频率维度也不出现，这里连请求都不发。
	if (!flagOn("TOOL_USAGE")) return new Map();
	try {
		const response = await request("/api/v1/agent/tool-usage", { cache: "no-store" });
		if (!response.ok) return new Map();
		const data = await response.json().catch(() => ({}));
		const map = new Map();
		for (const row of Array.isArray(data?.tools) ? data.tools : []) {
			if (row && typeof row.name === "string") map.set(row.name, row);
		}
		return map;
	} catch {
		return new Map();
	}
}

let personLoadToken = 0;

async function loadPersonTools() {
	const card = document.getElementById("tool-pool-card");
	if (!card || !state.person.id) return;
	const personId = state.person.id;
	const token = ++personLoadToken;
	// 同一个人读过才拿旧清单先画；换人时 loaded 已清掉，只出读取行，绝不画上一个人的工具。
	const cached = state.person.loaded;
	if (cached) renderAll(card);
	else card.innerHTML = `<div class="use-loading">读取 ${esc(state.person.name || "这个人")} 的工具…</div>`;
	setPending("");
	try {
		const response = await request(
			`/api/v1/partners/${encodeURIComponent(personId)}/tools`,
			{ cache: "no-store" },
		);
		const data = await response.json().catch(() => ({}));
		if (!response.ok || data.ok !== true) throw new Error(data.message || String(response.status));
		// 连续切人：只认最后一次请求，慢响应不能盖掉当前人的工具面。
		if (token !== personLoadToken || state.person.id !== personId) return;
		state.person.tools = Array.isArray(data.tools) ? data.tools : [];
		state.person.disabled = new Set(Array.isArray(data.disabled) ? data.disabled : []);
		state.person.promoted = new Set(Array.isArray(data.promoted) ? data.promoted : []);
		state.person.loaded = true;
		renderAll(card);
	} catch (error) {
		if (token !== personLoadToken || state.person.id !== personId) return;
		if (error.message === "forbidden") return;
		if (cached) {
			renderAll(card);
			setPending(`刷新失败：${error.message}（显示的是上次读到的工具）`);
		} else {
			card.innerHTML = loadFailureMarkup(error, "person");
		}
	}
}

async function loadToolPool() {
	const card = document.getElementById("tool-pool-card");
	if (!card) return;
	// 有缓存就先画：切回本页不闪「读取中…」，后台刷新失败也不清空清单。
	const cached = hasToolCache();
	const viewPerson = state.person.id;
	if (cached) renderAll(card);
	else card.innerHTML = `<div class="use-loading">读取中…</div>`;
	try {
		// 先把 flags 拿到（缓存已有就不发请求）：频率维度与「要不要请求 /tool-usage」
		// 都在第一帧就按真实开关判，避免先画出一维再撤掉。
		await loadSurfaceFlags();
		const [payload, usage] = await Promise.all([
			fetchToolPool(),
			fetchToolUsage(),
			// 异常处理是旁路：端点 404（总开关关）或读失败都只让那一行不出现，不挡工具池本体。
			loadToolPolicy({ fresh: true }).catch(() => null),
		]);
		state.usage = usage;
		applyPayload(payload);
		// 按人视图：全局 payload 只当目录（描述/参数/token），工具状态以 /partners/:id/tools 为准。
		if (state.person.id) await loadPersonTools();
		else {
			setPending(pendingTextOf(payload));
			renderAll(card);
		}
	} catch (error) {
		if (error.message === "forbidden") return;
		// 请求期间切了视图：这是上一个视图的失败，别拿它盖掉当前视图。
		if (state.person.id !== viewPerson) return;
		if (cached) {
			renderAll(card);
			setPending(`刷新失败：${error.message}（显示的是上次读到的工具）`);
		} else {
			card.innerHTML = loadFailureMarkup(error, "pool");
		}
	}
}

/* ── 事件 ─────────────────────────────────────────────── */

function wireToolPool() {
	const card = document.getElementById("tool-pool-card");
	if (!card) return;

	card.addEventListener("click", (event) => {
		const target = event.target instanceof Element ? event.target : null;
		if (!target) return;
		// 无缓存失败面板的重试：按来源重跑整条读取，别让空卡片卡死。
		const retry = target.closest("[data-tool-retry]");
		if (retry && card.contains(retry)) {
			event.stopPropagation();
			if (retry.getAttribute("data-tool-retry") === "person") void loadPersonTools();
			else void loadToolPool();
			return;
		}
		// 异常处理「调整」：打开插件页同一个弹层，保存逻辑只有一份（2026-11-24 M4）。
		const policyOpen = target.closest("[data-tool-policy-open]");
		if (policyOpen && card.contains(policyOpen)) {
			event.stopPropagation();
			void openToolPolicyModal(policyOpen.getAttribute("data-tool-policy-open") || "");
			return;
		}
		// 按人三态（2026-11-26）：常驻 / 按需 / 关，即时保存，不触发选中。
		const personSet = target.closest("[data-tool-person-set]");
		if (personSet && card.contains(personSet)) {
			event.stopPropagation();
			const name = personSet.closest("[data-tool-row]")?.getAttribute("data-tool-row");
			const mode = personSet.getAttribute("data-tool-person-set");
			if (name && mode) setPersonTool(card, name, mode);
			return;
		}
		// 全局池开关：即时保存，不触发选中。
		const toolSwitch = target.closest("[data-tool-switch]");
		if (toolSwitch && card.contains(toolSwitch)) {
			event.stopPropagation();
			toggleGlobalRow(card, toolSwitch.getAttribute("data-tool-switch") || "");
			return;
		}
		// 右栏折叠头：上面的控件分支先走，这里只接标题行 / 控制行空白处。
		const foldHead = target.closest("[data-tool-fold-toggle]");
		if (foldHead && card.contains(foldHead)) {
			event.stopPropagation();
			toggleFold(foldHead);
			return;
		}
		// 组头收起：就地切 class 做高度过渡，不重画整列（同插件页）。
		const head = target.closest("[data-tool-group-toggle]");
		if (head && card.contains(head)) {
			const dim = head.getAttribute("data-tool-group-dim") || "";
			const key = head.getAttribute("data-tool-group-toggle") || "";
			const body = head.parentElement?.querySelector(".flag-list-body");
			const next = !(body?.classList.contains("is-collapsed") ?? false);
			setGroupCollapsed(dim, key, next);
			body?.classList.toggle("is-collapsed", next);
			head.setAttribute("aria-expanded", String(!next));
			return;
		}
		const row = target.closest("[data-tool-row]");
		// 点已选中的行不算切换（不做过渡）。
		if (row && card.contains(row) && row.dataset.toolRow !== state.selected) {
			selectTool(card, row.getAttribute("data-tool-row") || "");
		}
	});

	card.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		const target = event.target instanceof Element ? event.target : null;
		// 原生 button（开关 / 三态 / 组头 / 折叠按钮 / 策略按钮）自己会触发 click，委托里不重复处理。
		if (!target || target.closest("[data-tool-switch], [data-tool-person-set], [data-tool-group-toggle], button")) return;
		const foldHead = target.closest("[data-tool-fold-toggle]");
		if (foldHead) {
			event.preventDefault();
			toggleFold(foldHead);
			return;
		}
		const row = target.closest("[data-tool-row]");
		if (!row) return;
		event.preventDefault();
		if (row.dataset.toolRow !== state.selected) selectTool(card, row.getAttribute("data-tool-row") || "");
	});

	// 人员选择器（2026-11-26）：全局池 / 总管 / 各执事。切人只影响这一页的视图；
	// 按人的三态改动走 PUT /partners/:id/tools，即时生效。
	const personSelect = document.getElementById("tool-pool-person");
	if (personSelect) {
		// 从人设页「工具」链接过来时带一个一次性按人提示（2026-11-26）：读完即删。
		if (!state.person.id) {
			try {
				const wanted = sessionStorage.getItem("lifediary.toolPerson");
				if (wanted) {
					sessionStorage.removeItem("lifediary.toolPerson");
					state.person.id = wanted;
				}
			} catch {
				// sessionStorage 不可用：保持全局池
			}
		}
		wirePersonSelect(personSelect, (value, text) => {
			state.person.id = value;
			state.person.name = text || "";
			state.person.loaded = false;
			state.selected = "";
			setPending("");
			if (value) void loadPersonTools();
			else {
				const host = document.getElementById("tool-pool-card");
				if (host) renderAll(host);
			}
		});
		void fillPersonSelect(personSelect, state.person.id).then(() => {
			// 预选的人可能已经归档 / 被删：选择器回空时 state 也回全局池，
			// 否则会拿一个不存在的 id 去请求按人工具。
			if (!personSelect.value) {
				state.person.id = "";
				state.person.name = "";
			} else {
				state.person.name = personSelect.selectedOptions[0]?.textContent || state.person.name;
			}
			return loadToolPool();
		});
	} else {
		void loadToolPool();
	}
}

export { toolPoolMarkup, wireToolPool };
