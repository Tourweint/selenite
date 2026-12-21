/**
 * 任务单状态表 / 轮询节奏 / 展示文案
 *
 * 2026-11-13 从 web/app.js（25,467 行单文件）按职责拆出；正文是原文搬运，未改写行为。
 * 2026-12-15 档 4：随旧任务页 / 工作视图删除，退役无调用方的阶段条、验收项、
 * 打手固定表、旧排序与陈旧提示等旧导出；只留当前侧栏 / 任务中心 / 编排视图用到的表。
 */

/** [文案, 语气]；语气决定颜色，文案只用人话 */
const TASK_STATUS = {
  received: ["排队中", "idle"],
  planning: ["规划中", "run"],
  planned: ["待派发", "idle"],
  dispatching: ["派发中", "run"],
  reviewing: ["验收中", "run"],
  idle: ["等文件", "ask"],
  needs_you: ["等你回复", "ask"],
  done: ["已结束", "done"],
  failed: ["失败待看", "fail"],
  aborted: ["已中止", "fail"],
  canceled: ["已作废", "idle"],
};

/** 雇员对外只说「执行者」，类型作为后缀（L3 补齐 qoder 国际/国内、原生、总管） */
const EMPLOYEE_LABEL = {
  "pi-durable": "本机执行者",
  qoder: "Qoder",
  "qoder-intl": "Qoder",
  "qoder-cn": "QoderCN",
  codebuddy: "CodeBuddy",
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  doubao: "豆包 CLI",
  // 2026-12-09 一次性外部 CLI：展示名与执行器注册表一致。
  copilot: "Copilot CLI",
  pi: "Pi",
  amp: "Amp CLI",
  qwen: "Qwen Code",
  kimi: "Kimi Code",
  minimax: "MiniMax Code",
  mcp: "MCP",
  phone: "手机",
  native: "原生（旧）",
  pool: "进程外运行时",
  host: "进程内运行时",
  manager: "总管",
};

/**
 * 侧栏徽标口径：还在流程里的单（received/planning/planned/idle/dispatching/
 * reviewing/needs_you）——failed / done / aborted 都不算「正在跑的活」。
 */
const TASK_BADGE_STATUSES = new Set([
  "received",
  "planning",
  "planned",
  "idle",
  "dispatching",
  "reviewing",
  "needs_you",
]);

/** SSE 的「在等谁」映射成列表里的 status，用来做增量更新 */
const PHASE_STATUS = {
  accepted: "planning",
  planning: "planning",
  running: "dispatching",
  reviewing: "reviewing",
  done: "done",
  needs_you: "needs_you",
  failed: "failed",
  aborted: "aborted",
};

const TASKS_POLL_MS = 20000;
const BADGE_POLL_MS = 60000;

/**
 * 执行器展示名（2026-12-05 可插拔执行器）：优先票面快照的 `worker.label`
 * （自定义 CLI 的展示名只有票面知道），其次内置固定表，最后原样 id。
 * 第一个参数也兼容传整张票 / worker 对象，调用方不必先拼字符串。
 */
function employeeText(kind, worker = null) {
  if (kind && typeof kind === "object") {
    worker = kind;
    kind = worker.kind ?? worker.employee ?? "";
  }
  const label = typeof worker?.label === "string" ? worker.label.trim() : "";
  if (label) return label;
  if (!kind) return "";
  return EMPLOYEE_LABEL[kind] || String(kind);
}

export {
  BADGE_POLL_MS,
  EMPLOYEE_LABEL,
  PHASE_STATUS,
  TASKS_POLL_MS,
  TASK_BADGE_STATUSES,
  TASK_STATUS,
  employeeText,
};
