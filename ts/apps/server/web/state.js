/**
 * 会话级前端状态（state）
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 原文件只有一个作用域、函数互调没有固定方向，拆开后模块之间必然互相 import（环）。
 * ESM 允许循环引用，前提是模块顶层求值时不向别的模块取值；本层把启动代码全放在入口
 * app.js 文末，各模块顶层只做声明、常量与事件监听注册。
 */

import { KEY_CONV } from "./dom.js";
import { readToken } from "./net.js";

/**
 * 空白任务页草稿（2026-12-08 起落 localStorage）：`{ projectId, projectName }`。
 * 只存"要建到哪个项目"，不存输入框正文（正文仍走 composer-drafts 的旧口径，空白页不存）。
 * 读不到 / 损坏 / 没有 projectId 一律当没有；刷新后靠它恢复任务页，而不是掉回总管新对话。
 */
const DRAFT_TASK_KEY = "lifediary.draftTask";

/** 建单草稿的按单 override（2026-12-08）：executor / model / providerId 都是可选字符串。 */
function readDraftOverride(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const key of ["executor", "model", "providerId"]) {
    const value = raw[key];
    if (typeof value === "string" && value.trim()) out[key] = value.trim();
  }
  return out;
}

function readStoredDraftTask() {
  try {
    const raw = localStorage.getItem(DRAFT_TASK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const projectId = typeof parsed?.projectId === "string" ? parsed.projectId.trim() : "";
    if (!projectId) return null;
    const name = typeof parsed.projectName === "string" ? parsed.projectName.trim() : "";
    const override = readDraftOverride(parsed?.override);
    const splitMode = parsed?.splitMode === true;
    const splitSuggestionId =
      typeof parsed?.splitSuggestionId === "string" ? parsed.splitSuggestionId.trim() : "";
    const splitRequirement =
      typeof parsed?.splitRequirement === "string" ? parsed.splitRequirement : "";
    const templateId =
      typeof parsed?.templateId === "string" ? parsed.templateId.trim() : "";
    const templateApplicationId =
      typeof parsed?.templateApplicationId === "string"
        ? parsed.templateApplicationId.trim()
        : "";
    return {
      projectId,
      projectName: name || projectId,
      ...(Object.keys(override).length ? { override } : {}),
      ...(splitMode ? { splitMode: true } : {}),
      ...(splitSuggestionId ? { splitSuggestionId } : {}),
      ...(splitRequirement ? { splitRequirement } : {}),
      ...(templateId ? { templateId } : {}),
      ...(templateApplicationId ? { templateApplicationId } : {}),
    };
  } catch {
    return null;
  }
}

const storedDraftTask = readStoredDraftTask();

const state = {
  token: readToken(),
  // 恢复出任务草稿时先占住对话屏：不能再去打开上一条会话（那会把草稿页顶掉）。
  conversationId: storedDraftTask ? "" : localStorage.getItem(KEY_CONV) || "",
  /* 会话种类（2026-11-06 C 批）：chief|worker|partner|task。2026-11-23 起普通助手（worker）退役：
     新建一律不再产生 worker 会话，首屏空态按总管算；历史 worker 会话仍可按回读的 chatKind 打开。
     2026-12-08：task = 空白任务页 / 任务专线（服务端建），不再借总管壳。 */
  chatKind: storedDraftTask ? "task" : localStorage.getItem(KEY_CONV) ? "" : "chief",
  // 服务连通（/healthz）与总管档案状态：两者共同决定绿色在线点，sending 不再参与
  serviceOk: false,
  chiefStatus: "active",
  // 执事缓存：头像 / 名字 / 状态都从这里取，避免每处再拉一遍
  partners: [],
  // 导航令牌：快速切会话时让旧的 open 响应作废，不允许把页面抢回去
  navToken: 0,
  // 已经完整画在屏幕上的会话（2026-11-30）：点同一条会话不该重读重画——
  // 执行中去点会把跑动中的过程冲成半截历史。openChat 用它判断「原地不动」。
  renderedConv: "",
  // 路由世代：每次真实路由切换 +1（含浏览器后退）；旧 open 即使回到同一 hash 也失效
  routeGen: 0,
  // go() 自己写入的 hash：下一次 hashchange 认领它，不再当成用户导航
  selfNavHash: "",
  // 正在 open 的执事（防双击；同一个执事并发只发一次）
  partnerOpening: new Set(),
  // 智能体目录（2026-12-12 P1）：/agent/chats 的统一行（普通会话 + 任务行按 lastAt 混排），
  // 侧栏与轨道浮卡唯一列表源。老服务端只有 tasks 键时由 directory-chats.js 映射。
  directoryChats: [],
  // ticket → conversation 查找表（route 旧深链 / 侧栏分组与任务状态用）：
  // 新服务端优先用过渡期 tasks 键的原始条目，缺失时从 directoryChats 兜底；侧栏不再读它。
  taskChats: [],
  // 侧栏目录分组（2026-12-12 P4）：组折叠 / 组内「查看更多」都是内存态，切会话不重置、
  // 刷新归零。chatGroupsOpen 缺省 = 展开（只有显式 false 是收起）。
  chatGroupsOpen: {},
  chatGroupsMore: {},
  // 派活执行器视图（2026-12-08）：GET /agent/executor 的缓存；tasks-executor-chip 刷新后写这里，
  // 任务空态（partners-status）读它取默认执行器头像，避免反向 import。null = 还没拉过。
  executorView: null,
  sending: false,
  stopRequested: false,
  stick: true,
  // 待发图片（2026-11-08 扫尾批 4a）：{mimeType, data(裸 base64)}，只存内存，切换会话/发出即清
  pendingImages: [],
  // 待发文件（2026-11-13 附件走路径）：{path, name, mimeType?, bytes?}，只存路径不存内容
  pendingFiles: [],
  // 能力投影（GET /agent/policy 的 attachments / fileAttachments / editResend / approvalMode / chatMap / chatBranch / chatProjectLabel）：
  // 关着时入口不渲染；审批形态决定审批卡显示倒计时还是「等待处理」
  capabilities: { attachments: true, fileAttachments: true, editResend: true, approvalMode: "async", chatMap: true, chatBranch: true, chatProjectLabel: true, groupAvatar: true, groupAttachments: true, chatKindTask: true, taskExecutorPicker: true, splitSuggest: true, taskTemplates: true, acceptanceInspector: false, retrospective: true, milestones: false },
  chats: [],
  // 已归档会话计数（GET /agent/chats 的 archived）；会话列表本身不返回它们
  archived: 0,
  query: "",
  // 任务单缓存（最多 200 张）：今日回顾、总管活跃单计数与会话内工作状态从这里派生；
  // 任务中心列表已拆（2026-12-12 P2），没有任何列表页读它。
  tickets: [],
  ticketsFetchedAt: 0,
  ticketsLoading: false,
  // 取消/重试开关（扫尾批 1 A1）：来自 GET /tickets 的 cancelEnabled；关时不渲染按钮。
  ticketsCancelEnabled: false,
  // 运行时开关投影：null = 还没拉过；Map(key → flag 行)。只拉一次 GET /api/v1/agent/flags。
  flagsCache: null,
  // 副会话入口（2026-11-17 批2）：花名册首次加载时读 PARTNER_SIDE_SESSIONS 写这里；
  // 缺省 false（读取失败 / 字段缺失按关处理），true 才在侧栏右键菜单里挂「选择会话」。
  sideSessionsEnabled: false,
  // 对话流逐字浮现（2026-11-13）：null = 开关还没回来，按默认开跑；false 走旧的整块渲染。
  chatRevealFlag: null,
  // 工具块分页展开（2026-11-24）：null = 开关还没回来，按默认开跑；
  // false 走旧形态（展开就是全部、跑动行没有「+N」）。
  toolChipPagingFlag: null,
  // 历史翻页状态（2026-11-13 按天分组·上滑加载）：只对当前会话有效，切会话即重置。
  // started=false 时滚动监听不触发；cursor=null 且 hasMore=false 表示已经到最早。
  history: { started: false, cursor: null, hasMore: false, loading: false, pages: 0, top: null },
  // 今日回顾当前看的那天（本地 YYYY-MM-DD）；空 = 还没进过页面
  reviewDay: "",
  // SSE 断点重放（2026-11-04 seq 方案）：当前会话已收到的最大事件序号。
  // 切会话/刷新即归零——那两种路径本来就走 /messages 全量回读，不需要补帧。
  maxSeq: 0,
  // 模型投影（批次五）：GET /agent/model 的最近一次结果，只做展示，不当缓存用
  modelCatalog: null,
  // 新会话屏选的模型（2026-11-19 会话级模型切换）：还没有 conversationId 时先记这里，
  // 第一条消息随建会话带上；不影响全局默认。
  pendingModel: null,
  // 空白任务页草稿（2026-12-05 新建任务去弹窗；2026-12-08 起落 localStorage）：
  // { projectId, projectName } | null。非空 = 当前屏是"还没有任务"的空白页，第一条文字
  // 消息发出时才 POST /agent/tasks。刷新 / 离开对话路由都保留；建单成功或明确切走
  // （openChat / startNewChat）才清（收口在 chat-open.js 的 discardDraftTask）。
  draftTask: storedDraftTask,
  // 设置页供应商投影（批次五）：GET /agent/providers
  providers: [],
  // 搜索源投影（2026-11-12 多供应商）：GET /agent/search-provider
  searchSources: [],
  searchVendors: [],
  // 模型页右栏当前状态（G1；2026-11-09 随供应商双栏从服务页拆到模型页）：
  // templates=模板选择 / form=编辑现有 / new=新建表单 / empty
  providerView: { mode: "empty", providerId: "", templateId: "" },
  // 套餐选择（2026-11-13）：模板 id + 选中的套餐 id；换模板时重置到第一档
  providerPlanTemplate: "",
  providerPlanId: "",
  // 密钥填写形态：api=界面直填（PUT /secret）；env=后端没有该接口时退回变量名手输
  providerSecretMode: "api",
  // 供应商级默认协议（2026-12-13）：openai-completions | openai-responses，跟随表单里的下拉
  providerDefaultApi: "openai-completions",
  // 供应商表单里的模型草稿（2026-11-05）：{ id, api, contextWindow, maxTokens, thinkingLevels }
  // api=null 表示跟随供应商默认；只在前端编辑，点「保存」才随供应商一起落盘。
  providerModels: [],
  // 侧栏项目面板（2026-11-06 起是总览，不再切「当前项目」）：
  // 项目列表每次打开现拉（同模型菜单口径），不在这里缓存。
  switcher: { workspace: null, subCount: 0, unavailable: false },
};

export { DRAFT_TASK_KEY, state };
